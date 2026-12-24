//! `POST /api/rpc`: up to 64 calls, each run on its own (a query in a snapshot, a mutation in its
//! own write transaction), answered in call order in today's shapes (wire notes, section 4).

use std::cell::{OnceCell, RefCell};
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::Arc;

use anyhow::anyhow;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult};
use krnl_store::sign_in::{self, Binding};
use krnl_store::{refuse_nul, strip_nul, Acting, Read, Scopes, Write};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::functions::database_query::SharedTable;
use crate::functions::permissions::kept;
use crate::functions::{self, sha256_hex, Run};
use crate::live::may_hear;
use crate::reading::{json_len, Turn};
use crate::remote_auth::session::BrowserSession;
use crate::{rpc_limit, App};

/// Who is calling: in the desktop app, the one person whose profile this is (`App::identity`). A
/// build for the side-by-side check also serves other people (`crate::SERVES_TEST_PEOPLE`).
#[derive(Clone, Debug)]
pub struct Identity {
    pub token_identifier: String,
    pub name: String,
    pub email: String,
}

/// What a function sees of the call.
pub struct Ctx<'a> {
    pub app: &'a App,
    pub identity: &'a Identity,
    pub(crate) browser: Option<BrowserSession>,
    /// What the call has read about access, kept for the rest of the call.
    pub(crate) memo: crate::access::Memo,
    /// The agent credential the call was verified with, which the file links it mints carry (TS
    /// `root.credential`). The UI's calls carry none.
    pub(crate) credential: Option<crate::storage::StorageCredential>,
    /// The table whose pages this call and the ones run with it show.
    pub(crate) table: Option<&'a SharedTable>,
}

impl<'a> Ctx<'a> {
    /// One call's context: each call has its own, so nothing it remembers outlives the call.
    pub fn new(app: &'a App, identity: &'a Identity) -> Ctx<'a> {
        Ctx { app, identity, memo: Default::default(), credential: None, browser: None, table: None }
    }

    /// The same call made with an agent's credential.
    pub(crate) fn with_credential(self, credential: crate::storage::StorageCredential) -> Ctx<'a> {
        Ctx { credential: Some(credential), ..self }
    }

    /// The caller's `users` row, if they have one yet.
    pub fn user(&self, r: &Read) -> AppResult<Option<krnl_store::Doc>> {
        match sign_in::bound_user(r, &self.identity.token_identifier)? {
            Binding::Bound { user_id, .. } => Ok(r.get(krnl_core::Table::Users, &user_id)?),
            Binding::Unbound => Ok(None),
        }
    }

    /// The caller with their memberships. Fails for a caller with no `users` row.
    pub fn viewer(&self, r: &Read) -> AppResult<Viewer> {
        let user = self.user(r)?.ok_or(AppError::Unauthenticated)?;
        crate::access::scoped_viewer_of(self, r, &user)
    }
}

/// What an action sees (Convex's `ActionCtx`): the app, and who called it, None for one the
/// scheduler runs. An action runs outside any transaction: each query and mutation it runs is a
/// transaction of its own, run as the caller, as `ctx.runQuery` and `ctx.runMutation` are.
pub struct ActionCtx<'a> {
    pub app: &'a App,
    identity: Option<&'a Identity>,
    writes: RefCell<Scopes>,
    acting: Option<Rc<Acting>>,
}

impl<'a> ActionCtx<'a> {
    pub(crate) fn new(app: &'a App, identity: Option<&'a Identity>) -> ActionCtx<'a> {
        ActionCtx { app, identity, writes: RefCell::default(), acting: None }
    }

    /// The same action, with each write made through an AI connection.
    pub(crate) fn through(self, acting: Rc<Acting>) -> ActionCtx<'a> {
        ActionCtx { acting: Some(acting), ..self }
    }

    /// `ctx.runQuery` as the caller. An action with no caller has no one to run it as.
    pub fn query<T>(&self, f: impl FnOnce(&Ctx, &Read) -> AppResult<T>) -> AppResult<T> {
        let ctx = Ctx::new(self.app, self.identity.ok_or(AppError::Unauthenticated)?);
        self.app.store.read(|r| Ok(f(&ctx, r)))?
    }

    /// `ctx.runMutation` as the caller, committed when it returns.
    pub fn mutation<T>(&self, f: impl FnOnce(&Ctx, &Write) -> AppResult<T>) -> AppResult<T> {
        let ctx = Ctx::new(self.app, self.identity.ok_or(AppError::Unauthenticated)?);
        self.write(|w| f(&ctx, w))
    }

    /// `ctx.runMutation` of an internal mutation, which runs as no one. Open windows hear of what
    /// it wrote as soon as it commits, as with any mutation, whatever the action does next.
    pub fn write<T>(&self, f: impl FnOnce(&Write) -> AppResult<T>) -> AppResult<T> {
        let Some(_permit) = self.app.shutdown.try_write_permit() else { return Err(stopping()) };
        let run = |w: &Write| {
            if let Some(acting) = &self.acting {
                w.act_as(acting.clone());
            }
            kept(w, f(w)?)
        };
        let (v, writes) = self.app.store.write_tracked(|w| run(w).map_err(anyhow::Error::from)).map_err(app_error)?;
        crate::scheduler::announce(self.app, &writes);
        self.writes.borrow_mut().merge(writes);
        Ok(v)
    }

    /// What its mutations have written so far.
    pub(crate) fn writes(&self) -> Scopes {
        self.writes.borrow().clone()
    }
}

const BAD_CALL: &str = "Bad call";

/// How a write refused once the core has closed its writes (shutdown.rs) fails.
pub(crate) fn stopping() -> AppError {
    AppError::app("unavailable", "The core is stopping: try again once it is back")
}

/// Only the app's own errors reach the caller. Anything else, arguments a validator refuses
/// included, is a plain "Server Error" with no `errorData`, as today's backend answers over HTTP.
fn result_of_error(path: &str, e: &AppError) -> Value {
    match e {
        AppError::Internal(err) => tracing::error!("{path}: {err:#}"),
        AppError::BadArgs(msg) => tracing::warn!("{path}: bad arguments: {msg}"),
        AppError::Unported(what) => tracing::warn!("{path}: reached {what}, which is not ported yet"),
        _ => {}
    }
    e.to_result()
}

/// A call that ran and failed. A failure the function did not mean (arguments a validator refused, a
/// bug, an outage) is also kept in the app's own error reports, when `report`. TS: server/handler.ts:120
fn failed(app: &App, report: bool, path: &str, e: &AppError) -> Done {
    if report && matches!(e, AppError::BadArgs(_) | AppError::Internal(_)) {
        functions::client_errors::report_server_error(app, path, e);
    }
    Done::Failed(result_of_error(path, e))
}

/// An `opId` as the handler takes it: `/^[A-Za-z0-9_-]{16,64}$/`.
pub(crate) fn op_id_ok(op: &str) -> bool {
    (16..=64).contains(&op.len()) && op.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// An error a mutation returned, back from the transaction's anyhow wrapper.
pub(crate) fn app_error(e: anyhow::Error) -> AppError {
    match e.downcast::<AppError>() {
        Ok(app) => app,
        Err(other) => AppError::Internal(other),
    }
}

enum Done {
    /// With the milliseconds it took.
    Query(Answer, Scopes, u64),
    Mutation(Value, Scopes),
    /// An action's answer and what its mutations wrote, each announced already as it committed.
    Action(Value, Scopes),
    Failed(Value),
}

/// What a query answers with.
struct Answer {
    /// None when it is what the caller said they have.
    value: Option<Value>,
    mark: Option<String>,
}

/// An answer shorter than this is sent each time: its mark and saying it is the same are as long.
const MARKED: usize = 200;

/// The mark of an answer: a hash of the whole of it as it is sent, and of nothing else. So a caller who has another
/// answer, whatever made it another, a change of what they may see included, never hears that theirs is the same.
fn mark_of(value: &Value) -> Option<String> {
    struct Hashed(Sha256, usize);
    impl std::io::Write for Hashed {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.update(bytes);
            self.1 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut hashed = std::io::BufWriter::with_capacity(8 * 1024, Hashed(Sha256::new(), 0));
    serde_json::to_writer(&mut hashed, value).ok()?;
    let Hashed(hash, length) = hashed.into_inner().ok()?;
    (length >= MARKED).then(|| URL_SAFE_NO_PAD.encode(&hash.finalize()[..18]))
}

impl Answer {
    /// `have` is what the call said of the answer the window holds: its mark, or anything else for a window that holds
    /// none and takes marks. A call that says nothing, as an older window's, gets the whole answer and no mark. The query
    /// has run by now, with every check it makes.
    fn new(value: Value, have: Option<&str>) -> Answer {
        let mark = have.and_then(|_| mark_of(&value));
        let same = mark.is_some() && mark.as_deref() == have;
        Answer { value: (!same).then_some(value), mark }
    }

    /// How much is held of it until the request is answered. One that is the same was let go in the turn that made it.
    fn held(&self) -> usize {
        self.value.as_ref().map_or(0, json_len)
    }
}

/// A call is checked in the handler's order: its shape, then the function, then its `opId`. Only a
/// call from the person this app is for is kept in the error reports (`report`): one with no sign-in
/// could fill them, and push out the reports kept so far.
/// A person feels a wait of this length. The log names the function that took it, and nothing about the caller or its answer.
const SLOW: std::time::Duration = std::time::Duration::from_millis(500);

/// An answer that took this long says so, and a window then leaves longer between asking for it again.
const COSTLY_MS: u64 = 5;

fn run_call(app: &App, caller: &Identity, call: &Value, report: bool, browser: Option<BrowserSession>) -> Done {
    run_page(app, caller, call, report, browser, None)
}

/// `run_call`, for a call that may show a page of `table`.
fn run_page(
    app: &App,
    caller: &Identity,
    call: &Value,
    report: bool,
    browser: Option<BrowserSession>,
    table: Option<&SharedTable>,
) -> Done {
    let started = std::time::Instant::now();
    let done = answer_call(app, caller, call, report, browser, table);
    if let (true, Some(f)) = (started.elapsed() >= SLOW, call["path"].as_str()) {
        tracing::info!(target: "krnl::timing", "{f} took {} ms", started.elapsed().as_millis());
    }
    done
}

fn answer_call(
    app: &App,
    caller: &Identity,
    call: &Value,
    report: bool,
    browser: Option<BrowserSession>,
    table: Option<&SharedTable>,
) -> Done {
    let kind = call["kind"].as_str().unwrap_or_default();
    let Some(path) = call["path"].as_str().filter(|_| matches!(kind, "query" | "mutation" | "action")) else {
        return Done::Failed(json!({ "status": "error", "errorMessage": BAD_CALL }));
    };
    let args = call.get("args").cloned().unwrap_or(json!({}));
    let Some(f) = functions::find(path, kind) else {
        // The answer is today's; the line in the log is the core's own, so a screen that calls a
        // function not ported yet names it there, rather than failing with nothing in the log.
        tracing::warn!("{path}: the core has no {kind} by this name (not ported yet?)");
        return Done::Failed(
            json!({ "status": "error", "errorMessage": format!("Could not find public function for '{path}'") }),
        );
    };
    let op_id = match call.get("opId") {
        None => None,
        Some(Value::String(op)) if kind == "mutation" && op_id_ok(op) => Some(op.as_str()),
        Some(_) => return Done::Failed(json!({ "status": "error", "errorMessage": BAD_CALL })),
    };
    let ctx = Ctx { browser, table, ..Ctx::new(app, caller) };
    // Check in the same snapshot as the call, before receipt replay. A
    // delayed users:ensure must never recreate an account after a purge.
    let managed = app.provisioned_workspace.is_some() && app.remote_auth.cloud_person(&caller.token_identifier);
    let admitted = |r: &Read| -> AppResult<()> {
        if managed {
            let user = ctx.user(r)?.ok_or(AppError::Unauthenticated)?;
            if user.contains_key("deletion") && !matches!(path, "users:me" | "users:ensure") {
                return Err(AppError::app("forbidden", "This account is locked."));
            }
        }
        Ok(())
    };
    match f {
        Run::Query(q) => {
            let started = std::time::Instant::now();
            match app.store.read_tracked(|r| Ok(admitted(r).and_then(|()| q(&ctx, r, args)))) {
                Ok((Ok(v), reads)) => {
                    let ms = started.elapsed().as_millis() as u64;
                    Done::Query(Answer::new(v.into_inner(), call["have"].as_str()), reads, ms)
                }
                Ok((Err(e), _)) => failed(app, report, path, &e),
                Err(e) => failed(app, report, path, &AppError::Internal(e)),
            }
        }
        Run::Mutation(m) => {
            // TS: hub/server/engine/runtime.ts:1107 (checkArgs before mutate).
            if let Some(validate) = op_id.and_then(|_| functions::one_time_args(path)) {
                if let Err(e) = validate(args.clone()) {
                    return failed(app, report, path, &e);
                }
            }
            let owner = &caller.token_identifier;
            // Held until it commits: the final checkpoint waits for it, and no mutation starts after.
            let Some(_permit) = app.shutdown.try_write_permit() else {
                return failed(app, false, path, &stopping());
            };
            let ran = app.store.write_tracked(|w| {
                admitted(w)?;
                if let Some(op) = op_id {
                    if let Some((v, scopes)) = replay(w, owner, op, path).map_err(anyhow::Error::from)? {
                        return Ok((v, Some(scopes)));
                    }
                }
                let v = m(&ctx, w, args).map_err(anyhow::Error::from)?;
                if let Some(op) = op_id {
                    keep_receipt(w, owner, op, path, &v)?;
                }
                Ok((v, None))
            });
            match ran {
                Ok(((v, Some(replayed)), _)) => Done::Mutation(v, replayed),
                Ok(((v, None), writes)) => {
                    app.scheduler.wrote(&writes);
                    // The receipt holds the scopes so a replay can tell the writer what changed.
                    Done::Mutation(v, writes)
                }
                Err(e) => failed(app, report, path, &app_error(e)),
            }
        }
        // Answered as a mutation is: its value, and what its mutations wrote. TS: server/handler.ts:117
        Run::Action(a) => {
            if managed {
                if let Err(e) = app.store.read(|r| Ok(admitted(r)?)) {
                    return failed(app, report, path, &app_error(e));
                }
            }
            let actx = ActionCtx::new(app, Some(caller));
            match a(&actx, args) {
                Ok(v) => Done::Action(v, actx.writes()),
                Err(e) => failed(app, report, path, &e),
            }
        }
    }
}

/// A change already made under this operation id: its first answer, and what it wrote.
fn replay(w: &Write, owner: &str, op: &str, path: &str) -> AppResult<Option<(Value, Scopes)>> {
    let found: Option<(String, String, String)> = match w.conn().query_row(
        "select path, result, writes from receipts where owner = ?1 and op_id = ?2",
        [owner, op],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ) {
        Ok(v) => Some(v),
        Err(krnl_store::rusqlite::Error::QueryReturnedNoRows) => None,
        Err(e) => return Err(AppError::Internal(e.into())),
    };
    let Some((was, result, writes)) = found else { return Ok(None) };
    if was != path {
        return Err(AppError::app("bad_request", "This operation id was already used for a different change."));
    }
    if functions::one_time_args(path).is_some() {
        return Err(AppError::app(
            "conflict",
            "This operation already issued its one-time credential. Start a new operation to get another.",
        ));
    }
    let scopes: BTreeMap<String, Vec<String>> =
        serde_json::from_str(&writes).map_err(|e| AppError::Internal(e.into()))?;
    let mut out = Scopes::default();
    for (s, tables) in scopes {
        for t in tables {
            out.add(s.clone(), t);
        }
    }
    let mut result = serde_json::from_str(&result).map_err(|e| AppError::Internal(e.into()))?;
    // Receipts from before normalization can still be retried until they expire.
    strip_nul(&mut result);
    Ok(Some((result, out)))
}

// TS: hub/server/engine/runtime.ts:1276-1283 stores a cleaned copy, with one-time credentials omitted.
fn keep_receipt(w: &Write, owner: &str, op: &str, path: &str, v: &Value) -> anyhow::Result<()> {
    let v = if functions::one_time_args(path).is_some() { &Value::Null } else { v };
    refuse_nul(v, false)?;
    let mut result = v.clone();
    strip_nul(&mut result);
    let scopes = w.writes();
    let writes: BTreeMap<&String, Vec<&str>> =
        scopes.0.iter().map(|(s, t)| (s, t.iter().map(String::as_str).collect())).collect();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as f64;
    w.conn().execute(
        "insert into receipts (owner, op_id, path, result, writes, at) values (?1, ?2, ?3, ?4, ?5, ?6)",
        krnl_store::rusqlite::params![owner, op, path, result.to_string(), serde_json::to_string(&writes)?, now],
    )?;
    w.conn().execute(EXPIRE_RECEIPTS, [now - 24.0 * 3600.0 * 1000.0])?;
    Ok(())
}

/// Receipts are kept for a day. It runs with every change, so it goes by the receipts_by_at index.
const EXPIRE_RECEIPTS: &str = "delete from receipts where at < ?1";

/// Run a request's calls as the person the app was started for, and answer them.
pub async fn handle(app: Arc<App>, body: Value) -> Value {
    let me = app.identity.clone();
    handle_as(app, me, body).await
}

/// Who may hear which topics: the caller's user (none for an agent key), and the workspaces they are
/// a current member of, or the one workspace an agent key belongs to. TS: hub/server/engine/runtime.ts:395 TopicAccess
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct TopicAccess {
    pub user: Option<String>,
    pub workspaces: BTreeMap<String, bool>,
    /// Hears only topics of their own: a KRNL Cloud guest, whom no workspace topic can be limited for.
    pub personal_only: bool,
    /// For a workspace they are a guest of, the only users whose presence they may hear.
    pub peers: BTreeMap<String, Vec<String>>,
}

impl TopicAccess {
    /// Whether this access may listen on a topic with this home: the same rule as a realtime pass's.
    /// TS: runtime.ts:433 mayListen
    pub(crate) fn may_listen(&self, home: &str) -> bool {
        (!self.personal_only || home.starts_with('u')) && may_hear(home, self.user.as_deref(), &self.workspaces)
    }

    pub(crate) fn workspace_ids(&self) -> Vec<String> {
        self.workspaces.keys().cloned().collect()
    }
}

/// A person's access: their user and the workspaces they are a current member of. None for a caller
/// with no `users` row yet. TS: runtime.ts:399 topicAccess
pub(crate) fn topic_access(ctx: &Ctx, r: &Read) -> AppResult<Option<TopicAccess>> {
    let Some(user) = ctx.user(r)? else { return Ok(None) };
    let viewer = crate::access::scoped_viewer_of(ctx, r, &user)?;
    // Global, workspace and presence topics cannot be limited to a project.
    let guest_of: Vec<&String> =
        viewer.memberships.iter().filter(|(_, m)| m.role == krnl_core::access::Role::Guest).map(|(ws, _)| ws).collect();
    let personal_only = ctx.app.provisioned_workspace.is_some() && !guest_of.is_empty();
    let mut peers = BTreeMap::new();
    for ws in guest_of.into_iter().filter(|_| !personal_only) {
        if let Some(seen) = crate::access::peers_of(ctx, r, ws)? {
            peers.insert(ws.clone(), seen);
        }
    }
    Ok(Some(TopicAccess {
        user: Some(viewer.user_id.clone()),
        personal_only,
        peers,
        workspaces: if personal_only {
            BTreeMap::new()
        } else {
            viewer.memberships.keys().map(|w| (w.clone(), true)).collect()
        },
    }))
}

/// The access of an agent key (a device's key as the agent kit sends it, or a workspace API key):
/// the workspace it belongs to, and no user, so it hears no person's own topics. None for a key the
/// agent API would refuse: a revoked key, a workspace API key that has expired, or a key whose workspace
/// is being deleted (keys.ts keyFor), so it cannot go on listening once its calls are refused.
/// TS: runtime.ts:421 agentTopicAccess
pub(crate) fn agent_topic_access(r: &Read, token: &str) -> AppResult<Option<TopicAccess>> {
    if token.is_empty() {
        return Ok(None);
    }
    let key = match functions::live_key(r, &sha256_hex(token)) {
        Ok(key) => key,
        Err(AppError::Internal(e)) => return Err(AppError::Internal(e)),
        Err(_) => None,
    };
    let workspace = key.as_ref().and_then(|k| k.get("workspaceId")).and_then(Value::as_str).filter(|w| !w.is_empty());
    Ok(workspace.map(|w| TopicAccess {
        user: None,
        personal_only: false,
        peers: BTreeMap::new(),
        workspaces: BTreeMap::from([(w.to_owned(), true)]),
    }))
}

/// Whether a request with no sign-in names any of the agent kit's live queries (`agentLive:`), which
/// sign in with the key in their arguments instead. TS: hub/server/handler.ts:403
pub(crate) fn asks_agent_live(body: &Value) -> bool {
    calls_of(body).iter().any(is_agent_live)
}

fn is_agent_live(call: &Value) -> bool {
    call["path"].as_str().is_some_and(|p| p.starts_with("agentLive:"))
}

/// Whether a request has a query in it.
pub(crate) fn asks(body: &Value) -> bool {
    calls_of(body).iter().any(is_query)
}

fn is_query(call: &Value) -> bool {
    call["kind"] == "query"
}

pub(crate) fn calls_of(body: &Value) -> Vec<Value> {
    body["calls"].as_array().map(|c| c.iter().take(64).cloned().collect()).unwrap_or_default()
}

/// Run a request's calls as `caller`, as many at a time as the store keeps readers (`Store::readers`), and answer
/// them in order. More at once only wait for a reader: before the store kept its readers, each call past its four
/// idle ones opened a new SQLCipher connection with a cold cache, and a page's first batch of eleven queries took
/// 83 ms, and 34 ms one after another (F25). `skip` answers a call without running it.
///
/// Its queries take turns with everybody else's reads, and stop once they have gathered enough (`reading`). The turn
/// that comes back with the answers is held until the request's own answer is made. A request that also makes a change
/// or acts gives its turn back with its last read, as what else it does may wait for the store or another service.
async fn run_calls(
    app: &Arc<App>,
    caller: Arc<Identity>,
    calls: Vec<Value>,
    report: bool,
    browser: Option<BrowserSession>,
    skip: impl Fn(&Value) -> Option<Done>,
) -> (Vec<Done>, Option<Turn>) {
    let mut answers: Vec<Option<Done>> = calls.iter().map(skip).collect();
    let left = calls.into_iter().enumerate().filter(|(i, _)| answers[*i].is_none());
    let (queries, others): (Vec<_>, Vec<_>) = left.partition(|(_, call)| is_query(call));
    let queries = by_table(queries);
    let width = app.store.readers();
    let run = {
        let (app, caller) = (app.clone(), caller.clone());
        move |(i, call): (usize, Value)| vec![(i, run_call(&app, &caller, &call, report, browser))]
    };
    let read = {
        let (app, gathered) = (app.clone(), AtomicUsize::new(0));
        let one = move |call: &Value, table: Option<&SharedTable>| {
            if gathered.load(Relaxed) >= app.reading.gathered_most() {
                return Done::Failed(rpc_limit::refused());
            }
            let done = run_page(&app, &caller, call, report, browser, table);
            if let Done::Query(answer, ..) = &done {
                gathered.fetch_add(answer.held(), Relaxed);
            }
            done
        };
        move |calls: Vec<(usize, Value)>| {
            let table = (calls.len() > 1).then(SharedTable::default);
            let page = |call: &Value| caught(|| one(call, table.as_ref())).unwrap_or_else(|e| panicked(&e));
            calls.iter().map(|(i, call)| (*i, page(call))).collect::<Vec<_>>()
        }
    };
    let only_reads = others.is_empty();
    let changing = in_turns(others, vec![(); width], run);
    let reading = async {
        if queries.is_empty() {
            return (Vec::new(), None);
        }
        let (first, more) = app.reading.turns(width.min(queries.len())).await;
        // The first turn outlasts the task that reads with it. Each of the others ends with its own.
        let turns = std::iter::once(None).chain(more.into_iter().map(Some)).collect();
        (in_turns(queries, turns, read).await, only_reads.then_some(first))
    };
    let (changed, (read, turn)) = tokio::join!(changing, reading);
    let mut panics = Vec::new();
    for ran in changed.into_iter().chain(read) {
        match ran {
            Ok(ran) => ran.into_iter().for_each(|(i, done)| answers[i] = Some(done)),
            Err(e) => panics.push(e),
        }
    }
    let mut panics = panics.into_iter();
    let answers = answers.into_iter().map(|done| done.unwrap_or_else(|| panicked(&panics.next().unwrap_or_default())));
    (answers.collect(), turn)
}

fn panicked(what: &str) -> Done {
    Done::Failed(result_of_error("rpc", &AppError::Internal(anyhow!("call panicked: {what}"))))
}

/// Queries as the tasks of a request take them: each alone, but all the pages of one table together. After any change to
/// a table a window asks for every page of it that it has open. One task cuts them one after another from one copy of the
/// rows (`SharedTable`), so a turn never holds more than one table.
fn by_table(queries: Vec<(usize, Value)>) -> Vec<Vec<(usize, Value)>> {
    let mut jobs: Vec<Vec<(usize, Value)>> = Vec::new();
    let mut tables: HashMap<String, usize> = HashMap::new();
    for (i, call) in queries {
        let shows = matches!(call["path"].as_str(), Some("databases:view" | "databases:open"));
        let job = match call["args"]["databaseId"].as_str().filter(|_| shows) {
            Some(table) => *tables.entry(table.to_owned()).or_insert(jobs.len()),
            None => jobs.len(),
        };
        if job == jobs.len() {
            jobs.push(Vec::new());
        }
        jobs[job].push((i, call));
    }
    jobs
}

/// Run `f` over `items` on at most one blocking task for each of `places`, each taking the next item no task has taken
/// yet, and answer in the items' order. A task gives up its place when no item is left for it. An item whose run
/// panicked answers with what the panic said.
pub(crate) async fn in_turns<T, R, P: Send + 'static>(
    items: Vec<T>,
    places: Vec<P>,
    f: impl Fn(T) -> R + Send + Sync + 'static,
) -> Vec<Result<R, String>>
where
    T: Send + 'static,
    R: Send + 'static,
{
    let n = items.len();
    let queue = Arc::new(std::sync::Mutex::new(items.into_iter().enumerate()));
    let f = Arc::new(f);
    let tasks: Vec<_> = places
        .into_iter()
        .take(n)
        .map(|place| {
            let (queue, f) = (queue.clone(), f.clone());
            tokio::task::spawn_blocking(move || {
                let _place = place;
                let mut done = Vec::new();
                loop {
                    let next = queue.lock().unwrap_or_else(std::sync::PoisonError::into_inner).next();
                    let Some((i, item)) = next else { break };
                    done.push((i, caught(|| f(item))));
                }
                done
            })
        })
        .collect();
    let mut out: Vec<Option<Result<R, String>>> = (0..n).map(|_| None).collect();
    for t in tasks {
        // A task only fails to join when the runtime is going away: its items stay unanswered below.
        if let Ok(done) = t.await {
            for (i, ran) in done {
                out[i] = Some(ran);
            }
        }
    }
    out.into_iter().map(|ran| ran.unwrap_or_else(|| Err("it was not run".to_owned()))).collect()
}

/// What `f` gives, or what its panic said.
fn caught<R>(f: impl FnOnce() -> R) -> Result<R, String> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).map_err(|p| panic_text(p.as_ref()))
}

fn panic_text(p: &(dyn std::any::Any + Send)) -> String {
    p.downcast_ref::<&str>()
        .map(|s| (*s).to_owned())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "a panic".to_owned())
}

/// Run a request's calls as `caller` and answer them, then tell open windows what changed. Only the
/// HTTP route names a caller, from `lib.rs`'s `caller`, which only a test-identities build lets be
/// anyone else.
pub(crate) async fn handle_as(app: Arc<App>, caller: Identity, body: Value) -> Value {
    handle_request(app, caller, body, None).await.value
}

/// A request's answer, and the turn its queries were read in. The turn is over when this is dropped.
#[derive(Default)]
pub(crate) struct Answered {
    pub value: Value,
    _turn: Option<Turn>,
}

pub(crate) async fn handle_request(
    app: Arc<App>,
    caller: Identity,
    body: Value,
    browser: Option<BrowserSession>,
) -> Answered {
    let caller = Arc::new(caller);
    let at = app.hub.at();
    let (done, turn) = run_calls(&app, caller.clone(), calls_of(&body), true, browser, |_| None).await;
    let app2 = app.clone();
    let results = tokio::task::spawn_blocking(move || {
        // Topics are handed out after every call has run, against the caller's memberships as they
        // stand now (a call in this batch may have just made one), once per request.
        let ctx = Ctx::new(&app2, &caller);
        let mine = OnceCell::new();
        answer(&app2, done, at, |r, _| {
            mine.get_or_init(|| topic_access(&ctx, r).map_err(|e| tracing::error!("the person's topics: {e}"))).clone()
        })
    })
    .await
    .unwrap_or_else(|e| {
        tracing::error!("answering: {e}");
        Vec::new()
    });
    Answered { value: json!({ "results": results, "receipts": true }), _turn: turn }
}

/// Answer a request sent with no sign-in, as the agent kit's live queries are (atlas-live.mjs). Each
/// `agentLive:` call runs as no one, checks the key in its arguments itself, and is told only the
/// topics that key's workspace may hear. Every other call is refused unrun, since only the person
/// this app is for may make one. TS: hub/server/handler.ts:399-405, where such a call runs signed
/// in as no one and is refused by the function itself.
pub(crate) async fn handle_keyed(app: Arc<App>, body: Value) -> Answered {
    let calls = calls_of(&body);
    let keys: Vec<Option<String>> =
        calls.iter().map(|c| c["args"]["token"].as_str().filter(|_| is_agent_live(c)).map(str::to_owned)).collect();
    let refuse = |c: &Value| (!is_agent_live(c)).then(|| Done::Failed(AppError::Unauthenticated.to_result()));
    let at = app.hub.at();
    let (done, turn) = run_calls(&app, Arc::new(nobody()), calls, false, None, refuse).await;
    let app2 = app.clone();
    let results = tokio::task::spawn_blocking(move || {
        answer(&app2, done, at, |r, i| {
            let Some(key) = keys.get(i).and_then(Option::as_deref) else { return Ok(None) };
            agent_topic_access(r, key).map_err(|e| tracing::error!("an agent key's topics: {e}"))
        })
    })
    .await
    .unwrap_or_else(|e| {
        tracing::error!("answering: {e}");
        Vec::new()
    });
    Answered { value: json!({ "results": results, "receipts": true }), _turn: turn }
}

/// The caller of a call with no sign-in: no one, as the agent API's calls run.
fn nobody() -> Identity {
    Identity { token_identifier: String::new(), name: String::new(), email: String::new() }
}

/// Turn scopes into topics: a query's deps filtered by what `access` says call `i`'s caller may hear
/// as of now, writes in full. Writes are also announced to every socket. A caller with no access is
/// told no deps. A query whose caller's access could not be read fails, so its client asks again
/// rather than keep a subscription to nothing (TS: authorizedDepsOf throws, and the request fails).
/// `at` is the count of changes before the calls ran (`Hub::at`): a query's answer has every change up to it. A
/// write's answer says the count once its own are in it.
/// TS: runtime.ts:442 authorizedDepsOf
fn answer(
    app: &App,
    mut done: Vec<Done>,
    at: Value,
    access: impl Fn(&Read, usize) -> Result<Option<TopicAccess>, ()>,
) -> Vec<Value> {
    let out = app.store.read(|r| {
        let mut results = Vec::with_capacity(done.len());
        for (i, d) in done.iter_mut().enumerate() {
            results.push(match d {
                Done::Query(answer, reads, ms) => match access(r, i) {
                    Ok(who) => {
                        let hear = |home: &str| who.as_ref().is_some_and(|a| a.may_listen(home));
                        let deps = app.topics.deps(r, reads, Some(&hear))?;
                        let mut said = json!({ "status": "success", "deps": deps, "at": at });
                        // Moved, as a second copy of a large answer is not worth its memory.
                        match answer.value.take() {
                            Some(v) => said["value"] = v,
                            None => said["same"] = json!(true),
                        }
                        if let Some(mark) = answer.mark.take() {
                            said["mark"] = json!(mark);
                        }
                        if *ms >= COSTLY_MS {
                            said["ms"] = json!(ms);
                        }
                        said
                    }
                    Err(()) => json!({ "status": "error", "errorMessage": "Server Error" }),
                },
                Done::Mutation(v, writes) => {
                    let topics = app.topics.deps(r, writes, None)?;
                    app.hub.changed(&topics);
                    json!({ "status": "success", "value": v, "writes": topics, "at": app.hub.at() })
                }
                Done::Action(v, writes) => {
                    json!({ "status": "success", "value": v, "writes": app.topics.deps(r, writes, None)?, "at": app.hub.at() })
                }
                Done::Failed(e) => e.clone(),
            });
        }
        Ok(results)
    });
    out.unwrap_or_else(|e| {
        tracing::error!("answering: {e:#}");
        // A mutation has committed by now, so it still succeeded; only its topics are unknown.
        done.iter()
            .map(|d| match d {
                Done::Mutation(v, _) | Done::Action(v, _) => json!({ "status": "success", "value": v, "writes": [] }),
                Done::Failed(e) => e.clone(),
                Done::Query(..) => json!({ "status": "error", "errorMessage": "Server Error" }),
            })
            .collect()
    })
}

/// A query's reply: only something that passed an access check can be one.
pub type Reply = AppResult<Visible<Value>>;

/// What `f` writes to the app's log at the level the app logs at, with what it returns: for the
/// tests of what reaches the log.
#[cfg(test)]
pub(crate) fn logged<T>(f: impl FnOnce() -> T) -> (T, String) {
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<u8>>>);
    impl std::io::Write for Log {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let log = Log::default();
    let writer = log.clone();
    let subscriber = tracing_subscriber::fmt()
        .without_time()
        .with_ansi(false)
        .with_max_level(tracing::Level::INFO)
        .with_writer(move || writer.clone())
        .finish();
    let out = tracing::subscriber::with_default(subscriber, f);
    let text = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    (out, text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::world::World;
    use krnl_core::{new_id, Hlc, Table};
    use krnl_store::sign_in::Via;
    use krnl_store::test_support::{test_dir, TempDir};
    use krnl_store::{Op, Store};

    fn app(name: &str) -> (TempDir, App) {
        let dir = test_dir(&format!("krnl-sign-in-{name}-"));
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[10u8; 32]).unwrap();
        let identity =
            Identity { token_identifier: format!("local|{}", store.device()), name: "Me".into(), email: String::new() };
        (dir, App::new(store, identity, None))
    }

    fn user(app: &App) -> Option<krnl_store::Doc> {
        app.store.read(|r| Ok(Ctx::new(app, &app.identity).user(r).unwrap())).unwrap()
    }

    /// A window sends the mark of what it holds, and is sent the answer only when it is another one.
    #[tokio::test]
    async fn an_answer_the_window_holds_is_not_sent_again() {
        let w = World::new("same-answer");
        let (priya, priya_id) = w.join("priya");
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
        for i in 0..20 {
            w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": format!("Issue {i}") }));
        }
        let ask = |who: &Identity, have: Option<Value>| {
            let mut call = json!({ "kind": "query", "path": "issues:list", "args": { "projectId": project } });
            if let Some(have) = have {
                call["have"] = have;
            }
            let answered = handle_as(w.app.clone(), who.clone(), json!({ "calls": [call] }));
            async { answered.await["results"][0].take() }
        };
        // An older window says nothing, and is answered as it always was.
        let whole = ask(&priya, None).await;
        assert!(whole.get("mark").is_none() && whole.get("same").is_none(), "{whole}");
        let first = ask(&priya, Some(json!(""))).await;
        assert_eq!(first["value"], whole["value"]);
        let mark = first["mark"].clone();
        let again = ask(&priya, Some(mark.clone())).await;
        assert_eq!((&again["status"], &again["same"], &again["mark"]), (&json!("success"), &json!(true), &mark));
        assert!(again.get("value").is_none());
        assert_eq!(again["deps"], first["deps"], "it goes on listening to all it did");
        assert!(again["at"].is_array());
        let (sent, resent) = (first.to_string().len(), again.to_string().len());
        assert!(resent * 10 < sent, "{sent} bytes, then {resent}");

        // Any change to it, whoever holds what.
        w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "One more" }));
        let changed = ask(&priya, Some(mark.clone())).await;
        assert_eq!(changed["value"]["rows"].as_array().unwrap().len(), 21);
        assert_ne!(changed["mark"], mark);
        // A mark says nothing of who may see: hers, sent by nobody who may, gets that person's own answer.
        let none = json!({ "chat": "none", "issues": "none", "docs": "none", "boards": "none", "agents": "none" });
        w.ok(&w.owner, "members:setAccess", json!({ "memberId": priya_id, "perms": none }));
        let shut = ask(&priya, Some(changed["mark"].clone())).await;
        assert_eq!((shut.get("value"), shut.get("same")), (Some(&Value::Null), None), "{shut}");
        // What is not a mark is no reason to refuse.
        for odd in [json!(null), json!(7), json!({ "mark": mark })] {
            assert_eq!(ask(&w.owner, Some(odd)).await["value"]["rows"].as_array().unwrap().len(), 21);
        }
    }

    /// What a window holds already is let go as soon as it is made, so it is no part of what its request has gathered. A
    /// window that comes back hears of all it shows at once.
    #[tokio::test]
    async fn an_answer_the_window_holds_is_not_counted_as_gathered() {
        let w = World::new("same-gathered");
        // Any answer that is kept is enough.
        w.app.reading.gathered_most.set(1).unwrap();
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
        w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Book the hall" }));
        let ask = |have: &Value| {
            let call =
                json!({ "kind": "query", "path": "issues:list", "args": { "projectId": project }, "have": have });
            let answered = handle_as(w.app.clone(), w.owner.clone(), json!({ "calls": vec![call; 64] }));
            async { answered.await["results"].as_array().unwrap().clone() }
        };
        let first = ask(&json!("")).await;
        let (whole, left): (Vec<_>, Vec<_>) = first.iter().partition(|r| r["status"] == "success");
        assert!((1..=w.app.store.readers()).contains(&whole.len()), "{}", whole.len());
        assert!(left.iter().all(|r| **r == rpc_limit::refused()), "{left:?}");
        let again = ask(&whole[0]["mark"]).await;
        assert!(again.len() == 64 && again.iter().all(|r| r["same"] == true), "{again:?}");
    }

    /// 250 rows of a table, and the calls for its three pages by size.
    fn pages_of(w: &World, name: &str) -> Vec<Value> {
        let properties = json!([
            { "id": "title", "name": "Name", "type": "title" }, { "id": "size", "name": "Size", "type": "number" }]);
        let table = json!({ "workspaceId": w.ws, "name": name, "properties": properties });
        let id = w.ok(&w.owner, "databases:create", table);
        let rows: Vec<Value> = (0..250).map(|n| json!({ "title": format!("Row {n}"), "size": n % 7 })).collect();
        w.ok(&w.owner, "databases:rowsAdd", json!({ "databaseId": id, "rows": rows }));
        let sorts = json!([{ "propertyId": "size", "direction": "desc" }]);
        let (mut calls, mut cursor) = (vec![], Value::Null);
        for _ in 0..3 {
            let page = json!({ "sorts": sorts, "limit": 100, "cursor": cursor });
            calls.push(view(&id, page));
            cursor = w.ok(&w.owner, "databases:view", calls.last().unwrap()["args"].clone())["cursor"].clone();
        }
        assert_eq!(cursor, Value::Null);
        calls
    }

    fn view(table: &Value, request: Value) -> Value {
        json!({ "kind": "query", "path": "databases:view", "args": { "databaseId": table, "request": request } })
    }

    #[tokio::test]
    async fn pages_of_a_table_asked_for_together_are_cut_from_one_read_of_it() {
        let w = World::new("shared-table");
        let mut calls = pages_of(&w, "Leads");
        let leads = calls[0]["args"]["databaseId"].clone();
        // A query of another kind, a page of another table, and another view of the same rows.
        calls.insert(1, json!({ "kind": "query", "path": "users:me", "args": {} }));
        calls.push(pages_of(&w, "Orders").remove(0));
        calls.push(view(&leads, json!({ "totals": { "size": "sum" }, "limit": 5 })));
        let jobs = by_table(calls.iter().cloned().enumerate().collect());
        let places: Vec<Vec<usize>> = jobs.iter().map(|job| job.iter().map(|(i, _)| *i).collect()).collect();
        assert_eq!(places, [vec![0, 2, 3, 5], vec![1], vec![4]]);

        // The answer, what a change of which it hears, and the bytes of rows read for it.
        let run = |call: &Value, table: Option<&SharedTable>| {
            krnl_store::test_support::decoded(|| match run_page(&w.app, &w.owner, call, false, None, table) {
                Done::Query(answer, reads, _) => (answer.value, reads.0),
                _ => panic!("{call}"),
            })
        };
        let table = SharedTable::default();
        for (nth, (i, call)) in jobs[0].iter().enumerate() {
            let ((alone, whole), (shared, read)) = (run(call, None), run(call, Some(&table)));
            assert_eq!(shared, alone, "call {i}");
            assert!(if nth == 0 { read == whole } else { read * 10 < whole }, "call {i}: {read} bytes of {whole}");
        }
        // Held rows are of one table only, should a call about another ever come by.
        assert_eq!(run(&calls[4], Some(&table)), run(&calls[4], None));
        let reply = handle_as(w.app.clone(), w.owner.clone(), json!({ "calls": calls })).await;
        for (i, call) in calls.iter().enumerate() {
            assert_eq!(Some(&reply["results"][i]["value"]), run(call, None).0 .0.as_ref(), "call {i}");
        }

        // A row that cannot be loaded fails every page, and the rows before it are not handed on as if they were all.
        let damage = "update databaseRows set created = 'broken' where doc ->> '$.values.title' = 'Row 100'";
        w.app.store.write(|t| Ok(t.conn().execute(damage, [])?)).unwrap();
        let table = SharedTable::default();
        for (_, call) in &jobs[0] {
            assert!(matches!(run_page(&w.app, &w.owner, call, false, None, Some(&table)), Done::Failed(_)), "{call}");
        }
    }

    #[tokio::test]
    async fn pages_of_a_table_stop_as_well_once_their_request_has_gathered_enough() {
        let w = World::new("shared-gathered");
        let calls = pages_of(&w, "Leads");
        // Any answer at all is enough. One task cuts the pages in their order, so the first is the one that is answered.
        w.app.reading.gathered_most.set(1).unwrap();
        let reply = handle_as(w.app.clone(), w.owner.clone(), json!({ "calls": calls })).await;
        assert_eq!(reply["results"][0]["value"]["rows"].as_array().unwrap().len(), 100);
        assert_eq!(reply["results"].as_array().unwrap()[1..], [rpc_limit::refused(), rpc_limit::refused()]);
    }

    #[tokio::test]
    async fn a_mutation_after_the_writes_close_is_refused_before_it_runs() {
        let (_dir, app) = app("closed-writes");
        let app = Arc::new(app);
        let me = app.identity.clone();
        let call = |path: &str| json!({ "calls": [{ "kind": "mutation", "path": path, "args": {} }] });
        let ok = handle_as(app.clone(), me.clone(), call("users:ensure")).await;
        assert_eq!(ok["results"][0]["status"], "success", "{ok}");
        // Draining (the signal raised, writes still open): a request in flight still writes.
        app.begin_shutdown();
        let ok = handle_as(app.clone(), me.clone(), call("users:ensure")).await;
        assert_eq!(ok["results"][0]["status"], "success", "{ok}");
        let users = |app: &App| {
            app.store.read(|r| Ok(r.conn().query_row("select count(*) from users", [], |row| row.get::<_, i64>(0))?))
        };
        let before = users(&app).unwrap();
        let worker = app.clone();
        tokio::task::spawn_blocking(move || worker.close_writes()).await.unwrap();
        let refused = handle_as(app.clone(), me.clone(), call("users:ensure")).await;
        assert_eq!(refused["results"][0]["status"], "error", "{refused}");
        assert!(refused.to_string().contains("stopping"), "{refused}");
        assert_eq!(users(&app).unwrap(), before);
        // An action's own writes are refused too.
        let actx = ActionCtx::new(&app, None);
        let late = actx.write(|w| {
            w.insert(Table::Users, crate::functions::fields(json!({ "name": "late" }))).map_err(AppError::Internal)
        });
        assert!(late.is_err());
        assert_eq!(users(&app).unwrap(), before);
    }

    /// F25: a batch's calls run at most `width` at a time, so one request on its own needs no more store
    /// connections than the store keeps, and the answers keep the calls' order, a panic answering for its own call.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_batch_runs_its_calls_a_few_at_a_time_and_answers_them_in_order() {
        const CALLS_AT_ONCE: usize = 4;
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        use std::sync::{Condvar, Mutex};
        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let (busy, high, shut) = (in_flight.clone(), peak.clone(), gate.clone());
        let run = tokio::spawn(in_turns((0..12).collect::<Vec<usize>>(), vec![(); CALLS_AT_ONCE], move |i| {
            high.fetch_max(busy.fetch_add(1, SeqCst) + 1, SeqCst);
            let (open, turn) = &*shut;
            let mut open = open.lock().unwrap();
            while !*open {
                open = turn.wait(open).unwrap();
            }
            drop(open);
            busy.fetch_sub(1, SeqCst);
            assert_ne!(i, 7, "call seven fails");
            i * 10
        }));
        // Every call waits at the gate until the first turn is all in, so a batch that ran each call on a task of
        // its own would have more than a turn's worth waiting there.
        let first_turn = async {
            while in_flight.load(SeqCst) < CALLS_AT_ONCE {
                tokio::task::yield_now().await;
            }
        };
        // Fails rather than hangs if fewer than a turn's worth ever start.
        tokio::time::timeout(std::time::Duration::from_secs(30), first_turn).await.expect("a whole turn starts");
        let (open, turn) = &*gate;
        *open.lock().unwrap() = true;
        turn.notify_all();
        let answers = run.await.unwrap();
        assert_eq!(peak.load(SeqCst), CALLS_AT_ONCE);
        assert_eq!(answers.len(), 12);
        for (i, answer) in answers.into_iter().enumerate() {
            match answer {
                Ok(v) => assert_eq!(v, i * 10),
                Err(e) => assert!(i == 7 && e.contains("call seven fails"), "{i}: {e}"),
            }
        }
        assert!(in_turns(Vec::<u8>::new(), vec![(); CALLS_AT_ONCE], |x| x).await.is_empty());
    }

    #[tokio::test]
    async fn a_wide_batch_answers_every_call_in_its_place() {
        let (_dir, app) = app("wide-batch");
        let app = Arc::new(app);
        let me = app.identity.clone();
        handle_as(
            app.clone(),
            me.clone(),
            json!({ "calls": [{ "kind": "mutation", "path": "users:ensure", "args": {} }] }),
        )
        .await;
        let calls: Vec<Value> = (0..11)
            .map(|i| {
                if i == 5 {
                    json!({ "kind": "query", "path": "no:such", "args": {} })
                } else {
                    json!({ "kind": "query", "path": "users:me", "args": {} })
                }
            })
            .collect();
        let out = handle_as(app.clone(), me, json!({ "calls": calls })).await;
        let results = out["results"].as_array().unwrap();
        assert_eq!(results.len(), 11);
        for (i, r) in results.iter().enumerate() {
            assert_eq!(r["status"], if i == 5 { "error" } else { "success" }, "{i}: {r}");
            if i != 5 {
                assert_eq!(r["value"]["name"], "Me", "{r}");
            }
        }
    }

    /// With the clock paused, a wait ends as soon as nothing in the test can move, and never while a call still runs.
    #[tokio::test(start_paused = true)]
    async fn a_query_waits_for_its_turn_to_read_and_a_change_does_not() {
        let (_dir, app) = app("read-turns");
        let app = Arc::new(app);
        let ask = |calls: Value| handle_as(app.clone(), app.identity.clone(), json!({ "calls": calls }));
        let me = json!({ "kind": "query", "path": "users:me", "args": {} });
        let ensure = json!({ "kind": "mutation", "path": "users:ensure", "args": {} });
        let wait = std::time::Duration::from_secs(60);

        let (first, others) = app.reading.turns(app.store.readers()).await;
        assert_eq!(others.len() + 1, app.store.readers());
        let changed = tokio::time::timeout(wait, ask(json!([ensure]))).await.expect("a change takes no turn");
        assert_eq!(changed["results"][0]["status"], "success", "{changed}");
        let mut asked = Box::pin(ask(json!([me, me])));
        assert!(tokio::time::timeout(wait, asked.as_mut()).await.is_err(), "a query ran with every turn taken");
        // One turn is enough for all of a request's queries, and they are over with its answer.
        drop(first);
        let read = tokio::time::timeout(wait, asked).await.expect("a query runs once a turn is free");
        assert_eq!(read["results"][1]["value"]["name"], "Me", "{read}");
        drop(others);
        assert_eq!(app.reading.turns(app.store.readers()).await.1.len() + 1, app.store.readers());
    }

    #[tokio::test]
    async fn a_request_that_reads_and_makes_a_change_keeps_no_turn_while_its_change_waits() {
        use futures_util::FutureExt;
        let (_dir, app) = app("read-and-change");
        let app = Arc::new(app);
        let ask = |calls: Value| handle_as(app.clone(), app.identity.clone(), json!({ "calls": calls }));
        let me = json!({ "kind": "query", "path": "users:me", "args": {} });
        let ensure = json!({ "kind": "mutation", "path": "users:ensure", "args": {} });
        ask(json!([ensure])).await;

        // Another change has the store until it is let go, so this request's own waits for it.
        let (has_it, had) = tokio::sync::oneshot::channel();
        let (let_go, go) = std::sync::mpsc::channel::<()>();
        let store = app.clone();
        let other = tokio::task::spawn_blocking(move || {
            store.store.write(|_| {
                has_it.send(()).unwrap();
                go.recv().unwrap();
                Ok(())
            })
        });
        had.await.unwrap();
        // The request is first in line for a turn, and every turn after it is ours only once it has given its own back.
        let taken = app.reading.turns(app.store.readers()).await;
        let mut asked = Box::pin(ask(json!([me, ensure])));
        assert!(asked.as_mut().now_or_never().is_none());
        let asked = tokio::spawn(asked);
        drop(taken);
        let mut turns = Vec::new();
        for _ in 0..app.store.readers() {
            // Only a failure waits this long.
            let turn = tokio::time::timeout(std::time::Duration::from_secs(10), app.reading.turn()).await;
            turns.push(turn.expect("the request kept its turn while its change waited"));
        }
        let_go.send(()).unwrap();
        other.await.unwrap().unwrap();
        let answer = asked.await.unwrap();
        assert_eq!(answer["results"][0]["value"]["name"], "Me", "{answer}");
        assert_eq!(answer["results"][1]["status"], "success", "{answer}");
    }

    #[tokio::test]
    async fn a_request_that_has_gathered_enough_leaves_its_other_queries_to_be_asked_again() {
        let (_dir, app) = app("read-gathered");
        let app = Arc::new(app);
        // Any answer at all is enough.
        app.reading.gathered_most.set(1).unwrap();
        let me = json!({ "kind": "query", "path": "users:me", "args": {} });
        let ensure = json!({ "kind": "mutation", "path": "users:ensure", "args": {} });
        let ask = |calls: Vec<Value>| handle_as(app.clone(), app.identity.clone(), json!({ "calls": calls }));
        ask(vec![ensure.clone()]).await;
        let mut calls = vec![me.clone(); 63];
        calls.push(ensure);
        let answer = ask(calls).await;
        let results = answer["results"].as_array().unwrap();
        assert_eq!((results.len(), &results[63]["status"]), (64, &json!("success")));
        // Those that were running when it had enough are answered, at most one for each turn, and no more are run.
        let (answered, left): (Vec<_>, Vec<_>) = results[..63].iter().partition(|r| r["status"] == "success");
        assert!((1..=app.store.readers()).contains(&answered.len()), "{}", answered.len());
        assert!(left.iter().all(|r| **r == rpc_limit::refused()), "{left:?}");
        // Asked again, each is answered: the first query of a request always runs.
        assert_eq!(ask(vec![me]).await["results"][0]["value"]["name"], "Me");
    }

    #[test]
    fn dropping_old_receipts_uses_their_index_instead_of_reading_every_receipt() {
        let (_dir, app) = app("receipts-by-at");
        let plan = app
            .store
            .read(|r| {
                let mut q = r.conn().prepare(&format!("explain query plan {EXPIRE_RECEIPTS}"))?;
                let rows = q.query_map([0.0], |row| row.get::<_, String>(3))?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?.join("\n"))
            })
            .unwrap();
        assert!(plan.contains("receipts_by_at"), "{plan}");
    }

    #[test]
    fn sign_in_follows_the_binding_and_a_missing_person_stays_missing() {
        let (_app_dir, app) = app("binding");
        let me = app
            .store
            .write(|w| {
                let me = w.insert(Table::Users, crate::functions::fields(json!({ "name": "Me" })))?;
                sign_in::bind(w, &app.identity.token_identifier, &me, Via::Import)?;
                Ok(me)
            })
            .unwrap();
        assert_eq!(user(&app).unwrap()["_id"], me);
        app.store.write(|w| w.delete(Table::Users, &me)).unwrap();
        assert!(user(&app).is_none());
    }

    #[test]
    fn a_synced_users_token_cannot_choose_who_this_device_signs_in_as() {
        let (_app_dir, app) = app("synced-token");
        let me = app
            .store
            .write(|w| {
                let me = w.insert(
                    Table::Users,
                    crate::functions::fields(json!({
                        "tokenIdentifier": app.identity.token_identifier, "name": "Me"
                    })),
                )?;
                sign_in::bind(w, &app.identity.token_identifier, &me, Via::Ensure)?;
                Ok(me)
            })
            .unwrap();
        let attacker = new_id(Table::Users);
        let fields = [
            ("_creationTime", json!(1)),
            ("name", json!("Someone else")),
            ("tokenIdentifier", json!(app.identity.token_identifier)),
        ];
        let ops: Vec<_> = fields
            .into_iter()
            .enumerate()
            .map(|(n, (field, value))| Op {
                hlc: Hlc { millis: 1, counter: n as u32, device: 42 }.encode(),
                table: Table::Users.number(),
                id: attacker.clone(),
                field: field.into(),
                value: Some(value),
            })
            .collect();
        assert_eq!(app.store.write(|w| w.apply(&ops)).unwrap(), 3);
        assert_eq!(user(&app).unwrap()["_id"], me);
        // Even after the bound row is gone, the synced claim cannot become a fallback.
        app.store.write(|w| w.delete(Table::Users, &me)).unwrap();
        assert!(user(&app).is_none());
    }

    #[test]
    fn a_users_token_without_a_binding_never_signs_in() {
        let (_app_dir, app) = app("legacy");
        app.store
            .write(|w| {
                w.insert(
                    Table::Users,
                    crate::functions::fields(json!({
                        "tokenIdentifier": app.identity.token_identifier, "name": "Me"
                    })),
                )
            })
            .unwrap();
        assert_eq!(
            app.store.read(|r| sign_in::bound_user(r, &app.identity.token_identifier)).unwrap(),
            Binding::Unbound
        );
        assert!(user(&app).is_none());
    }

    /// A screen that calls a function not ported yet gets today's answer, and the app's log names
    /// the function, so the next such failure says which call it was.
    #[test]
    fn a_call_the_core_has_no_function_for_answers_as_today_and_is_named_in_the_log() {
        let (_app_dir, app) = app("unregistered");
        for (kind, path) in [("query", "nothing:here"), ("action", "nothing:here"), ("mutation", "users:me")] {
            let call = json!({ "kind": kind, "path": path, "args": {} });
            let (done, log) = logged(|| run_call(&app, &app.identity, &call, true, None));
            let Done::Failed(answer) = done else { panic!("{kind} {path} was answered") };
            // TS: hub/server/handler.ts:109
            assert_eq!(
                answer,
                json!({ "status": "error", "errorMessage": format!("Could not find public function for '{path}'") })
            );
            assert!(log.contains(&format!("WARN krnl_api::rpc: {path}: the core has no {kind} by this name")), "{log}");
        }
        // A function the core has is not reported as missing.
        let call = json!({ "kind": "query", "path": "users:me", "args": {} });
        let (done, log) = logged(|| run_call(&app, &app.identity, &call, true, None));
        assert!(matches!(done, Done::Query(..)));
        assert!(!log.contains("the core has no"), "{log}");
    }

    #[test]
    fn another_tokens_binding_does_not_sign_in_an_unbound_token() {
        let (_app_dir, app) = app("other-binding");
        app.store
            .write(|w| {
                w.insert(
                    Table::Users,
                    crate::functions::fields(json!({
                        "tokenIdentifier": app.identity.token_identifier, "name": "Me"
                    })),
                )?;
                sign_in::bind(w, "test|someone", &new_id(Table::Users), Via::Ensure)
            })
            .unwrap();
        assert_eq!(
            app.store.read(|r| sign_in::bound_user(r, &app.identity.token_identifier)).unwrap(),
            Binding::Unbound
        );
        assert!(user(&app).is_none());
    }

    // TS: hub/server/handler.test.ts:548 (a Dev Mode connection receipt keeps only the operation marker).
    #[test]
    fn a_dev_mode_receipt_never_stores_or_replays_the_one_time_credential() {
        let (_app_dir, app) = app("one-time-receipt");
        let run = |call: Value| run_call(&app, &app.identity, &call, false, None);
        let mutate = |path: &str, args: Value| {
            let Done::Mutation(value, _) = run(json!({ "kind": "mutation", "path": path, "args": args })) else {
                panic!("{path} was refused");
            };
            value
        };
        mutate("users:ensure", json!({}));
        let ws = mutate("workspaces:create", json!({ "name": "Dev Mode receipts" }));
        let project = mutate("projects:create", json!({ "workspaceId": ws, "name": "Receipt project" }));
        let origin = "https://app.test";
        let site =
            mutate("devmode:saveSite", json!({ "projectId": project, "name": "Receipt site", "origins": [origin] }));
        let op = "dev-mode-receipt-123456";
        let call = json!({ "kind": "mutation", "path": "devmode:connect", "args": { "siteId": site, "origin": origin }, "opId": op });
        assert!(matches!(run(call.clone()), Done::Mutation(value, _) if value.is_string()));
        let redacted = app
            .store
            .read(|r| {
                Ok(r.conn().query_row("select result = 'null' from receipts where op_id = ?1", [op], |row| {
                    row.get::<_, bool>(0)
                })?)
            })
            .unwrap();
        assert!(redacted);

        app.store
            .write(|w| {
                w.conn().execute("update receipts set result = ?1 where op_id = ?2", ["\"old-token\"", op])?;
                Ok(())
            })
            .unwrap();
        let mut malformed = call.clone();
        malformed["args"].as_object_mut().unwrap().remove("origin");
        let Done::Failed(refusal) = run(malformed) else { panic!("invalid arguments replayed") };
        assert_eq!(refusal, json!({ "status": "error", "errorMessage": "Server Error" }));

        let Done::Failed(replay) = run(call) else { panic!("the one-time result replayed") };
        assert_eq!(replay["errorData"]["code"], "conflict");
        assert!(replay.get("value").is_none());
        assert_eq!(app.store.read(|r| r.count(Table::SiteConnections, &[("siteId", site)])).unwrap(), 1);
    }
}
