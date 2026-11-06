//! `POST /api/rpc`: up to 64 calls, each run on its own (a query in a snapshot, a mutation in its
//! own write transaction), answered in call order in today's shapes (wire notes, section 4).

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::Arc;

use anyhow::anyhow;
use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult};
use krnl_store::sign_in::{self, Binding};
use krnl_store::{Read, Scopes, Write};
use serde_json::{json, Value};

use crate::functions::{self, Run};
use crate::live::may_hear;
use crate::App;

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
    /// What the call has read about access, kept for the rest of the call.
    pub(crate) memo: crate::access::Memo,
}

impl<'a> Ctx<'a> {
    /// One call's context: each call has its own, so nothing it remembers outlives the call.
    pub fn new(app: &'a App, identity: &'a Identity) -> Ctx<'a> {
        Ctx { app, identity, memo: Default::default() }
    }

    /// The caller's `users` row, if they have one yet.
    pub fn user(&self, r: &Read) -> AppResult<Option<krnl_store::Doc>> {
        match sign_in::bound_user(r, &self.identity.token_identifier)? {
            Binding::Bound { user_id, .. } => Ok(r.get(krnl_core::Table::Users, &user_id)?),
            Binding::Unbound => Ok(None),
            Binding::Empty => crate::access::unique(
                r,
                krnl_core::Table::Users,
                &[("tokenIdentifier", json!(self.identity.token_identifier))],
            ),
        }
    }

    /// The caller with their memberships. Fails for a caller with no `users` row.
    pub fn viewer(&self, r: &Read) -> AppResult<Viewer> {
        let user = self.user(r)?.ok_or(AppError::Unauthenticated)?;
        crate::access::viewer_of(r, &user)
    }
}

/// What an action sees (Convex's `ActionCtx`): the app, and who called it, None for one the
/// scheduler runs. An action runs outside any transaction: each query and mutation it runs is a
/// transaction of its own, run as the caller, as `ctx.runQuery` and `ctx.runMutation` are.
pub struct ActionCtx<'a> {
    pub app: &'a App,
    identity: Option<&'a Identity>,
    writes: RefCell<Scopes>,
}

impl<'a> ActionCtx<'a> {
    pub(crate) fn new(app: &'a App, identity: Option<&'a Identity>) -> ActionCtx<'a> {
        ActionCtx { app, identity, writes: RefCell::default() }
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
        let (v, writes) = self.app.store.write_tracked(|w| f(w).map_err(anyhow::Error::from)).map_err(app_error)?;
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
/// bug, an outage) is also kept in the app's own error reports. TS: server/handler.ts:120
fn failed(app: &App, path: &str, e: &AppError) -> Done {
    if matches!(e, AppError::BadArgs(_) | AppError::Internal(_)) {
        functions::client_errors::report_server_error(app, path, e);
    }
    Done::Failed(result_of_error(path, e))
}

/// An `opId` as the handler takes it: `/^[A-Za-z0-9_-]{16,64}$/`.
fn op_id_ok(op: &str) -> bool {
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
    Query(Value, Scopes),
    Mutation(Value, Scopes),
    /// An action's answer and what its mutations wrote, each announced already as it committed.
    Action(Value, Scopes),
    Failed(Value),
}

/// A call is checked in the handler's order: its shape, then the function, then its `opId`.
fn run_call(app: &App, caller: &Identity, call: &Value) -> Done {
    let kind = call["kind"].as_str().unwrap_or_default();
    let Some(path) = call["path"].as_str().filter(|_| matches!(kind, "query" | "mutation" | "action")) else {
        return Done::Failed(json!({ "status": "error", "errorMessage": BAD_CALL }));
    };
    let args = call.get("args").cloned().unwrap_or(json!({}));
    let Some(f) = functions::find(path, kind) else {
        return Done::Failed(
            json!({ "status": "error", "errorMessage": format!("Could not find public function for '{path}'") }),
        );
    };
    let op_id = match call.get("opId") {
        None => None,
        Some(Value::String(op)) if kind == "mutation" && op_id_ok(op) => Some(op.as_str()),
        Some(_) => return Done::Failed(json!({ "status": "error", "errorMessage": BAD_CALL })),
    };
    let ctx = Ctx::new(app, caller);
    match f {
        Run::Query(q) => match app.store.read_tracked(|r| Ok(q(&ctx, r, args))) {
            Ok((Ok(v), reads)) => Done::Query(v.into_inner(), reads),
            Ok((Err(e), _)) => failed(app, path, &e),
            Err(e) => failed(app, path, &AppError::Internal(e)),
        },
        Run::Mutation(m) => {
            let owner = &caller.token_identifier;
            let ran = app.store.write_tracked(|w| {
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
                Err(e) => failed(app, path, &app_error(e)),
            }
        }
        // Answered as a mutation is: its value, and what its mutations wrote. TS: server/handler.ts:117
        Run::Action(a) => {
            let actx = ActionCtx::new(app, Some(caller));
            match a(&actx, args) {
                Ok(v) => Done::Action(v, actx.writes()),
                Err(e) => failed(app, path, &e),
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
    let scopes: BTreeMap<String, Vec<String>> =
        serde_json::from_str(&writes).map_err(|e| AppError::Internal(e.into()))?;
    let mut out = Scopes::default();
    for (s, tables) in scopes {
        for t in tables {
            out.add(s.clone(), crate::functions::table_name(&t));
        }
    }
    Ok(Some((serde_json::from_str(&result).map_err(|e| AppError::Internal(e.into()))?, out)))
}

fn keep_receipt(w: &Write, owner: &str, op: &str, path: &str, v: &Value) -> anyhow::Result<()> {
    let scopes = w.writes();
    let writes: BTreeMap<&String, Vec<&str>> = scopes.0.iter().map(|(s, t)| (s, t.iter().copied().collect())).collect();
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as f64;
    w.conn().execute(
        "insert into receipts (owner, op_id, path, result, writes, at) values (?1, ?2, ?3, ?4, ?5, ?6)",
        krnl_store::rusqlite::params![owner, op, path, v.to_string(), serde_json::to_string(&writes)?, now],
    )?;
    w.conn().execute("delete from receipts where at < ?1", [now - 24.0 * 3600.0 * 1000.0])?;
    Ok(())
}

/// Run a request's calls as the person the app was started for, and answer them.
pub async fn handle(app: Arc<App>, body: Value) -> Value {
    let me = app.identity.clone();
    handle_as(app, me, body).await
}

/// Run a request's calls as `caller` and answer them, then tell open windows what changed. Only the
/// HTTP route names a caller, from `lib.rs`'s `caller`, which only a test-identities build lets be
/// anyone else.
pub(crate) async fn handle_as(app: Arc<App>, caller: Identity, body: Value) -> Value {
    let caller = Arc::new(caller);
    let calls: Vec<Value> = body["calls"].as_array().map(|c| c.iter().take(64).cloned().collect()).unwrap_or_default();
    let tasks: Vec<_> = calls
        .into_iter()
        .map(|call| {
            let (app, caller) = (app.clone(), caller.clone());
            tokio::task::spawn_blocking(move || run_call(&app, &caller, &call))
        })
        .collect();
    let mut done = Vec::with_capacity(tasks.len());
    for t in tasks {
        done.push(t.await.unwrap_or_else(|e| {
            Done::Failed(result_of_error("rpc", &AppError::Internal(anyhow!("call panicked: {e}"))))
        }));
    }
    let app2 = app.clone();
    let results = tokio::task::spawn_blocking(move || answer(&app2, &caller, done)).await.unwrap_or_else(|e| {
        tracing::error!("answering: {e}");
        Vec::new()
    });
    json!({ "results": results, "receipts": true })
}

/// Turn scopes into topics: deps filtered by what the caller may hear as of now (so a workspace
/// made in this request is covered), writes in full. Writes are also announced to every socket.
fn answer(app: &App, caller: &Identity, done: Vec<Done>) -> Vec<Value> {
    let ctx = Ctx::new(app, caller);
    let out = app.store.read(|r| {
        let viewer = ctx.user(r).ok().flatten().map(|u| crate::access::viewer_of(r, &u));
        let (user, workspaces) = match viewer {
            Some(Ok(v)) => {
                (Some(v.user_id.clone()), v.memberships.keys().map(|w| (w.clone(), true)).collect::<BTreeMap<_, _>>())
            }
            _ => (None, BTreeMap::new()),
        };
        let hear = |home: &str| user.is_some() && may_hear(home, user.as_deref(), &workspaces);
        let mut results = Vec::with_capacity(done.len());
        for d in &done {
            results.push(match d {
                Done::Query(v, reads) => {
                    json!({ "status": "success", "value": v, "deps": app.topics.deps(r, reads, Some(&hear))? })
                }
                Done::Mutation(v, writes) => {
                    let topics = app.topics.deps(r, writes, None)?;
                    app.hub.changed(&topics);
                    json!({ "status": "success", "value": v, "writes": topics })
                }
                Done::Action(v, writes) => {
                    json!({ "status": "success", "value": v, "writes": app.topics.deps(r, writes, None)? })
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

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_core::{new_id, Hlc, Table};
    use krnl_store::sign_in::Via;
    use krnl_store::{Op, Store};

    fn app(name: &str) -> App {
        let dir =
            std::env::temp_dir().join(format!("krnl-sign-in-{}-{name}-{}", std::process::id(), new_id(Table::Users)));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("krnl.db"), &[10u8; 32]).unwrap();
        let identity =
            Identity { token_identifier: format!("local|{}", store.device()), name: "Me".into(), email: String::new() };
        App::new(store, identity, None)
    }

    fn user(app: &App) -> Option<krnl_store::Doc> {
        app.store.read(|r| Ok(Ctx::new(app, &app.identity).user(r).unwrap())).unwrap()
    }

    #[test]
    fn sign_in_follows_the_binding_and_a_missing_person_stays_missing() {
        let app = app("binding");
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
        let app = app("synced-token");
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
    fn a_database_with_no_bindings_uses_the_legacy_lookup() {
        let app = app("legacy");
        let me = app
            .store
            .write(|w| {
                w.insert(
                    Table::Users,
                    crate::functions::fields(json!({
                        "tokenIdentifier": app.identity.token_identifier, "name": "Me"
                    })),
                )
            })
            .unwrap();
        assert_eq!(app.store.read(|r| sign_in::bound_user(r, &app.identity.token_identifier)).unwrap(), Binding::Empty);
        assert_eq!(user(&app).unwrap()["_id"], me);
    }

    #[test]
    fn another_tokens_binding_stops_the_legacy_lookup() {
        let app = app("other-binding");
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
}
