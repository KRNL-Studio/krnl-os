//! What KRNL Cloud's control plane asks a core on behalf of one person (docs/spaces.md, "The signed
//! statement"). These paths are on the private host only, and take no admin token: each request carries a
//! statement of who is asking, signed for this core, this request and one use. What that person may do is
//! decided by the same checks as for any call.
use std::collections::HashMap;
use std::sync::Mutex;

use axum::extract::Extension;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use krnl_core::{AppError, AppResult};
use krnl_mcp::CallError;
use krnl_store::Doc;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use super::*;
use crate::functions::spaces::cloud;
use crate::functions::{agent_dispatch, inbox, js::js_slice, mcp_oauth};
use crate::remote_auth::browser::{keyed_hash, mac};
use crate::rpc::app_error;

pub const STATEMENT: &str = "x-krnl-cloud-statement";
/// One tool call of an AI.
pub const CALL_PATH: &str = "/api/admin/space/call";
/// Whether the person can open one of some things here.
pub const HOLDS_PATH: &str = "/api/admin/space/holds";
/// The Inbox's reads and answers, and what an AI may do here, as the person.
pub const RPC_PATH: &str = "/api/admin/space/rpc";
/// Take over a connection made here before there were any to all spaces.
pub const MOVE_PATH: &str = "/api/admin/space/move";
/// The person turned an AI off here.
pub const END_PATH: &str = "/api/admin/space/end";
/// How long a statement is good for, in seconds.
pub const STATEMENT_LIFE: i64 = 30;
/// How far the two clocks may be apart, as for a workspace that wakes (krnl-cloud provisioning/sleep.rs).
const SKEW: i64 = 5;
/// An MCP request is at most 256 KiB, and JSON written again can only grow by its escapes.
const MAX_BODY: usize = 2 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Statement {
    /// The workspace it is for.
    pub aud: Uuid,
    /// The person, as WorkOS knows them, and the revision of their admission (`cloud_people`). The owner's is 0.
    pub sub: String,
    pub rev: i64,
    /// The AI that asks. None: the person does, from the app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai: Option<StatedAi>,
    /// The AI the person asks about. It is not asking.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub about: Option<StatedAi>,
    pub iat: i64,
    pub exp: i64,
    pub jti: String,
    /// `request_digest` of the request it came with.
    pub dig: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct StatedAi {
    pub id: String,
    pub turn: i64,
    /// Its OAuth client. The same app that connects again finds what its person let it do.
    pub client: String,
    pub name: String,
    pub write: bool,
    /// What is stricter than usual for it. Anything looser is ignored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
}

impl StatedAi {
    fn read(&self) -> cloud::Ai {
        cloud::Ai {
            id: self.id.clone(),
            turn: self.turn,
            client: self.client.clone(),
            name: js_slice(&self.name, 120).to_owned(),
            scope: if self.write { "write" } else { "read" },
            settings: self.settings.clone(),
        }
    }
}

/// Signs the statements for one core. The core keeps only the hash of its admin token, so the key is made
/// from that, and is worth nothing at any other.
#[derive(Clone)]
pub struct StatementKey(Zeroizing<[u8; 32]>);

impl StatementKey {
    pub fn of(admin_token: &str) -> Self {
        Self::from_hash(&Sha256::digest(admin_token.as_bytes()).into())
    }

    fn from_hash(admin_hash: &[u8; 32]) -> Self {
        Self(Zeroizing::new(keyed_hash(admin_hash, b"krnl-cloud statement/v1")))
    }

    pub fn sign(&self, statement: &Statement) -> String {
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(statement).expect("a statement is plain data"));
        let tag = mac(&self.0, &payload);
        format!("{payload}.{tag}")
    }

    fn open(&self, sealed: &str) -> Option<Statement> {
        let (payload, tag) = sealed.split_once('.')?;
        if !bool::from(mac(&self.0, payload).as_bytes().ct_eq(tag.as_bytes())) {
            return None;
        }
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()
    }
}

/// What ties a statement to one request. They are all POSTs.
pub fn request_digest(path: &str, body: &[u8]) -> String {
    let mut digest = Sha256::new();
    digest.update(format!("POST {path}\n"));
    digest.update(body);
    URL_SAFE_NO_PAD.encode(digest.finalize())
}

/// The statements this process has taken. One from before it started may have been used then.
pub(crate) struct Taken {
    since: i64,
    used: Mutex<HashMap<String, i64>>,
}

impl Default for Taken {
    fn default() -> Self {
        Self { since: seconds(), used: Mutex::default() }
    }
}

fn seconds() -> i64 {
    jiff::Timestamp::now().as_second()
}

impl Taken {
    fn take(&self, statement: &Statement, now: i64) -> bool {
        let life = statement.exp.checked_sub(statement.iat);
        if statement.iat < self.since
            || statement.iat > now + SKEW
            || statement.exp <= now
            || !life.is_some_and(|life| (1..=STATEMENT_LIFE).contains(&life))
        {
            return false;
        }
        let mut used = self.used.lock().unwrap_or_else(|e| e.into_inner());
        used.retain(|_, exp| *exp > now);
        used.insert(statement.jti.clone(), statement.exp).is_none()
    }
}

fn accepted(app: &App, sealed: &str, path: &str, body: &[u8], now: i64) -> Option<Statement> {
    let statement = StatementKey::from_hash(app.remote_auth.admin_hash()?).open(sealed)?;
    let meant = app.provisioned_workspace == Some(statement.aud)
        && bool::from(request_digest(path, body).as_bytes().ct_eq(statement.dig.as_bytes()));
    (meant && app.statements.take(&statement, now)).then_some(statement)
}

pub(super) fn routes(app: &Arc<App>) -> Router<Arc<App>> {
    Router::new()
        .route(CALL_PATH, post(call))
        .route(HOLDS_PATH, post(holds))
        .route(RPC_PATH, post(rpc))
        .route(MOVE_PATH, post(hand_over))
        .route(END_PATH, post(end))
        .route_layer(middleware::from_fn_with_state(app.clone(), stated))
}

async fn stated(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    if !private_host(&request) || request.uri().query().is_some() {
        return no_route();
    }
    let refused = || json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "statement" }));
    let (mut parts, body) = request.into_parts();
    let mut sent = parts.headers.get_all(STATEMENT).iter();
    let (Some(sealed), None) = (sent.next().and_then(|v| v.to_str().ok()), sent.next()) else { return refused() };
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else {
        return json_answer(StatusCode::PAYLOAD_TOO_LARGE, json!({ "error": "too_large" }));
    };
    let Some(statement) = accepted(&app, sealed, parts.uri.path(), &body, seconds()) else { return refused() };
    parts.extensions.insert(statement);
    next.run(Request::from_parts(parts, axum::body::Body::from(body))).await
}

/* ----------------------------------------------------------------- answers */

/// The answer, or why there is none, with the space's name as it is now.
fn answered(name: Option<String>, answer: std::result::Result<Value, CallError>) -> Response {
    let mut body = match answer {
        Ok(value) => json!({ "value": value }),
        Err(CallError { code, message }) => json!({ "error": { "code": code, "message": message } }),
    };
    body["name"] = json!(name);
    json_answer(StatusCode::OK, body)
}

fn person(statement: &Statement) -> Identity {
    Identity { token_identifier: format!("workos|{}", statement.sub), name: String::new(), email: String::new() }
}

/// Run `f` for the person, in this core's workspace as they have it, in one write transaction.
async fn writing(
    app: Arc<App>,
    statement: Statement,
    f: impl FnOnce(&Ctx, &krnl_store::Write, &crate::functions::spaces::Mine, &str) -> AppResult<Value> + Send + 'static,
) -> Response {
    let ran = tokio::task::spawn_blocking(move || {
        let _permit = app.shutdown.write_permit().ok_or_else(crate::rpc::stopping)?;
        let identity = person(&statement);
        let ctx = Ctx::new(&app, &identity);
        let resource = mcp_oauth::mcp_resource(&app)?;
        let ran = app.store.write_tracked(|w| {
            let mine = cloud::mine(&ctx, w, statement.aud, statement.rev)?;
            Ok((mine.space.name.clone(), f(&ctx, w, &mine, &resource)?))
        });
        let (answer, writes) = ran.map_err(app_error)?;
        crate::scheduler::announce(&app, &writes);
        Ok::<_, AppError>(answer)
    })
    .await;
    match ran {
        Ok(Ok((name, value))) => answered(Some(name), Ok(value)),
        Ok(Err(error)) => answered(None, Err(agent_dispatch::person_error(error))),
        Err(_) => json_answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "failed" })),
    }
}

fn missing() -> Response {
    json_answer(StatusCode::BAD_REQUEST, json!({ "error": "bad_request" }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    action: String,
    args: Map<String, Value>,
}

async fn call(
    State(app): State<Arc<App>>,
    Extension(statement): Extension<Statement>,
    Json(input): Json<Call>,
) -> Response {
    let Some(ai) = statement.ai.as_ref().map(StatedAi::read) else { return missing() };
    let caller =
        agent_dispatch::Stated { identity: person(&statement), workspace: statement.aud, revision: statement.rev, ai };
    let (name, answer) = agent_dispatch::stated_call(app, caller, &input.action, input.args).await;
    answered(name, answer)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Holds {
    ids: Vec<String>,
}

async fn holds(
    State(app): State<Arc<App>>,
    Extension(statement): Extension<Statement>,
    Json(input): Json<Holds>,
) -> Response {
    let ran = tokio::task::spawn_blocking(move || {
        let identity = person(&statement);
        let ctx = Ctx::new(&app, &identity);
        let read = |r: &krnl_store::Read| {
            let mine = cloud::mine(&ctx, r, statement.aud, statement.rev)?;
            let mut held = false;
            for id in input.ids.iter().take(20).filter(|_| mine.space.closed.is_none()) {
                held = held || crate::functions::spaces::holds(&ctx, r, &mine.member, id)?;
            }
            Ok((mine.space.name, held))
        };
        app.store.read(|r| Ok(read(r))).map_err(AppError::Internal)?
    })
    .await;
    match ran {
        Ok(Ok((name, held))) => answered(Some(name), Ok(json!(held))),
        Ok(Err(error)) => answered(None, Err(agent_dispatch::person_error(error))),
        Err(_) => json_answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "failed" })),
    }
}

/* --------------------------------------------------------------- the Inbox */

/// Everything the app may ask of a space it does not have open. The core holds this list, so a page in one
/// space reaches nothing else of another. The third is the argument that says what a call is about, which must
/// be something in the person's Inbox here, or the AI that the statement is about.
const FROM_ELSEWHERE: [(&str, &str, Option<&str>); 27] = [
    ("query", "workspaces:get", None),
    ("query", "approvals:list", None),
    ("query", "inbox:badgeCounts", None),
    ("query", "inbox:handoffs", None),
    ("query", "inbox:list", None),
    ("query", "inbox:snoozed", None),
    ("query", "runRequests:list", None),
    ("mutation", "inbox:closeHandoff", None),
    ("mutation", "inbox:markManyDone", None),
    ("mutation", "inbox:markManyRead", None),
    ("mutation", "inbox:reopenMany", None),
    ("mutation", "inbox:restoreDone", None),
    ("mutation", "inbox:snooze", None),
    ("mutation", "inbox:unsnooze", None),
    ("action", "approvals:decide", None),
    ("mutation", "runRequests:decide", None),
    ("query", "messages:channel", Some("channelId")),
    ("query", "messages:thread", Some("rootId")),
    ("mutation", "messages:deliver", Some("parentId")),
    ("query", "issues:get", Some("issueId")),
    ("query", "issues:activity", Some("issueId")),
    ("mutation", "issues:comment", Some("issueId")),
    ("mutation", "workQueue:review", Some("issueId")),
    ("query", "boardComments:list", Some("boardId")),
    ("mutation", "boardComments:reply", Some("threadId")),
    ("query", "permissions:get", Some("connectionId")),
    ("mutation", "permissions:set", Some("connectionId")),
];
/// Stands for this core's own workspace in an argument, which the app does not know the id of.
const HERE: &str = "$space";
/// Stands for the row of the AI the statement is about.
const AI: &str = "$ai";
const AT_ONCE: usize = 8;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Asked {
    calls: Vec<OneCall>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct OneCall {
    kind: String,
    path: String,
    args: Map<String, Value>,
}

impl OneCall {
    /// Why it is not run here, if it is not.
    fn refused(&self, ctx: &Ctx, r: &krnl_store::Read, me: &Doc) -> AppResult<Option<String>> {
        let named = |(kind, path, _): &&(&str, &str, _)| (self.kind.as_str(), self.path.as_str()) == (*kind, *path);
        let Some((_, _, about)) = FROM_ELSEWHERE.iter().find(named) else {
            // What the app hears of a name that no core has.
            return Ok(Some(format!("Could not find public function for '{}'", self.path)));
        };
        let Some(arg) = about else { return Ok(None) };
        let named = self.args.get(*arg).and_then(Value::as_str);
        if *arg == "connectionId" {
            return Ok((named != Some(AI)).then(|| NOT_THIS_AI.to_owned()));
        }
        let theirs = match named {
            Some(id) => inbox::is_about(ctx, r, me, arg, id)?,
            None => false,
        };
        // It does not say whether there is such a thing.
        Ok((!theirs).then(|| NOT_IN_INBOX.to_owned()))
    }
}

const NOT_IN_INBOX: &str = "That is not in your Inbox there now.";
const NOT_THIS_AI: &str = "Open that space to see its other connections.";

async fn rpc(
    State(app): State<Arc<App>>,
    Extension(statement): Extension<Statement>,
    Json(input): Json<Asked>,
) -> Response {
    // An AI asks through its tools, where its settings are checked.
    if statement.ai.is_some() || input.calls.len() > AT_ONCE {
        return json_answer(StatusCode::FORBIDDEN, json!({ "error": "not_offered" }));
    }
    let (state, stated) = (app.clone(), statement.clone());
    let mut calls = input.calls;
    let ready = tokio::task::spawn_blocking(move || {
        let identity = person(&stated);
        let ctx = Ctx::new(&state, &identity);
        let look = |r: &krnl_store::Read| {
            let mine = cloud::mine(&ctx, r, stated.aud, stated.rev)?;
            let refused =
                calls.iter().map(|call| call.refused(&ctx, r, &mine.member)).collect::<AppResult<Vec<_>>>()?;
            Ok::<_, AppError>((mine, refused))
        };
        let (mine, refused) = state.store.read(|r| Ok(look(r)))??;
        let mut row = None;
        if let Some(ai) = stated.about.as_ref().map(StatedAi::read) {
            let resource = mcp_oauth::mcp_resource(&state)?;
            let made = state.store.write(|w| Ok(cloud::settings_row(w, &mine, &ai, stated.rev, &resource)?));
            row = Some(made.map_err(app_error)?);
        }
        for value in calls.iter_mut().flat_map(|c| c.args.values_mut()) {
            match value.as_str() {
                Some(HERE) => *value = json!(mine.space.id),
                Some(AI) => *value = json!(row),
                _ => {}
            }
        }
        let mut each = refused.iter();
        calls.retain(|_| each.next().is_some_and(Option::is_none));
        Ok::<_, AppError>((mine.space, identity, calls, refused))
    })
    .await;
    let (space, identity, calls, refused) = match ready {
        Ok(Ok(ready)) => ready,
        Ok(Err(error)) => return answered(None, Err(agent_dispatch::person_error(error))),
        Err(_) => return json_answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "failed" })),
    };
    let mut ran = crate::rpc::handle_as(app, identity, json!({ "calls": calls })).await;
    let mut ran = ran["results"].as_array_mut().map(std::mem::take).unwrap_or_default().into_iter();
    let results = refused.into_iter().map(|refused| {
        let mut result = match refused {
            None => ran.next().unwrap_or_default(),
            Some(why) => json!({ "status": "error", "errorMessage": why }),
        };
        if let Some(result) = result.as_object_mut() {
            // The live topics are this core's own. The app listens to the space it has open.
            result.remove("deps");
            result.remove("writes");
        }
        result
    });
    let results: Vec<Value> = results.collect();
    json_answer(StatusCode::OK, json!({ "name": space.name, "value": results, "closed": space.closed }))
}

/* ------------------------------------------------------------ connections */

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct HandOver {
    pub grant: String,
    pub step: HandStep,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HandStep {
    /// Only what its person needs to see before they say yes.
    Look,
    Take,
    /// The control plane has it. Until then this core goes on with it.
    Done,
}

async fn hand_over(
    State(app): State<Arc<App>>,
    Extension(statement): Extension<Statement>,
    Json(input): Json<HandOver>,
) -> Response {
    let about = statement.about.as_ref().map(StatedAi::read);
    if statement.ai.is_some() || (input.step == HandStep::Done) != about.is_some() {
        return missing();
    }
    let revision = statement.rev;
    writing(app, statement, move |ctx, w, mine, _| match about {
        Some(ai) => cloud::handed_over(ctx, w, mine, &input.grant, &ai, revision),
        None if input.step == HandStep::Look => cloud::look(ctx, w, mine, &input.grant),
        None => cloud::hand_over(ctx, w, mine, &input.grant),
    })
    .await
}

/// Not through `writing`: someone who has left may still have a row here to end.
async fn end(State(app): State<Arc<App>>, Extension(statement): Extension<Statement>) -> Response {
    let Some(ai) = statement.about.clone() else { return missing() };
    let ran = tokio::task::spawn_blocking(move || {
        let _permit = app.shutdown.write_permit().context("stopping")?;
        let identity = person(&statement);
        let ctx = Ctx::new(&app, &identity);
        let ((), writes) = app.store.write_tracked(|w| Ok(cloud::end(&ctx, w, &ai.id, ai.turn)?))?;
        crate::scheduler::announce(&app, &writes);
        anyhow::Ok(())
    })
    .await;
    match ran {
        Ok(Ok(())) => answered(None, Ok(Value::Null)),
        _ => json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "failed" })),
    }
}

#[cfg(test)]
mod tests;
