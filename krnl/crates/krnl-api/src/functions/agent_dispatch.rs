//! How an agent reaches the agent API: `POST /api/agent` (the route in hub/convex/http.ts), the local
//! MCP server (hub/server/handler.ts, with the protocol in krnl-mcp), and between them the one
//! dispatcher both go through (hub/convex/agentDispatch.ts), so every agent gets the same rules and
//! the same per-key limits.
//!
//! An agent is not the person the app was started for: it speaks as its own member, by its key, so
//! its calls run with no person signed in, as today's internal functions do.

use std::cell::Cell;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use krnl_core::{AppError, AppResult};
use krnl_mcp::{header_text, js_space, CallError, OAuthOperation, Principal};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::agent_api::{self, read_that_writes, template, Answered, Call, READ_ACTIONS};
use super::agent_limits::{self, Limit};
use super::js::{js_slice, js_trim};
use super::knowledge_transport;
use crate::rpc::{ActionCtx, Ctx, Identity};
use crate::storage::StorageCredential;
use crate::App;

/// TS: agentDispatch.ts:11 `AGENT_STATUS`.
fn agent_status(code: &str) -> u16 {
    match code {
        "bad_request" => 400,
        "unauthorized" => 401,
        "forbidden" => 403,
        "not_found" => 404,
        "conflict" => 409,
        "rate_limited" => 429,
        "timeout" => 504,
        _ => 400,
    }
}

/// TS: lib/access.ts:25
pub(crate) const REVOKED_CONNECTION: &str = "This connection was revoked or changed; reconnect the agent";

const SERVER_ERROR: &str = "Something went wrong on the server";

/// TS: agentDispatch.ts:25
const GITHUB: [&str; 3] = ["github_repos", "github_link", "github_import_issues"];
const RELEASES: [&str; 5] =
    ["release_products", "release_enable", "release_unlink", "release_drafts", "release_capture"];
const RICH: [&str; 6] =
    ["doc_read", "doc_write", "doc_restore", "knowledge_import", "knowledge_export", "knowledge_restore"];
/// lib/whatsTrue.ts `DOCS_TOOLS`, whose names `isDocsTool` asks about.
const DOCS_TOOLS: [&str; 6] = ["docs_list", "docs_get", "docs_check", "stale_list", "facts_get", "facts_usage"];

/// The calling Claude Code or Codex session, as the MCP server on a device sends it (liveSessions.ts `SESSION`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Session {
    pub cli: String,
    pub id: String,
    pub cwd: Option<String>,
}

/// One call, as the dispatcher is handed it.
pub struct Dispatch<'a> {
    pub token_hash: &'a str,
    pub agent: &'a str,
    pub action: &'a str,
    pub args: &'a Value,
    /// The keys of `args`, in the order the action sees them (`krnl_mcp::keys_as_run`), for a refusal
    /// that names several.
    pub arg_keys: Vec<String>,
    /// The OAuth connection an agent acts through, when it does.
    pub grant_token_hash: Option<&'a str>,
    pub session: Option<Session>,
}

/// What the dispatcher answers (TS `Reply`): a result, or the app's refusal with its HTTP status.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub enum Reply {
    Result(Value),
    Refused {
        code: String,
        message: String,
        status: u16,
        retry_after: Option<u64>,
    },
    /// Something other than the app refusing: today's dispatcher throws it on.
    Crashed,
}

fn refused(code: &str, message: impl Into<String>, status: u16) -> Reply {
    Reply::Refused { code: code.to_owned(), message: message.into(), status, retry_after: None }
}

/// A ConvexError as the dispatcher answers it. A path not ported yet answers 501, so an agent is told
/// plainly rather than seeing a crash. Anything else is a crash.
pub(crate) fn reply_of(e: AppError) -> Reply {
    match e {
        // Only the code and message reach the agent: the rest of a ConvexError's data, such as an
        // import conflict's docId and revision, stays behind. TS: agentDispatch.ts:129
        AppError::App { code, message } | AppError::AppWithData { code, message, .. } => {
            refused(code, message, agent_status(code))
        }
        AppError::Unported(what) => {
            tracing::warn!("agent API: reached {what}, which is not ported yet");
            refused("unported", AppError::Unported(what).to_string(), 501)
        }
        other => {
            tracing::error!("agent API: {other:#}");
            Reply::Crashed
        }
    }
}

/// TS: agentDispatch.ts:37 `limited`.
fn limited(retry_after: f64, reads: bool) -> Reply {
    let seconds = (retry_after / 1000.0).ceil().max(1.0) as u64;
    let message = format!(
        "Too many {}; try again in {seconds}s{}",
        if reads { "reads" } else { "calls" },
        if reads { ". Use the live feed instead of polling." } else { "" }
    );
    Reply::Refused { code: "rate_limited".into(), message, status: 429, retry_after: Some(seconds) }
}

/// Take one call from the key's budget, or say how long until there is one.
fn take(limit: Limit, token_hash: &str, reads: bool) -> Result<(), Reply> {
    agent_limits::limit(limit, token_hash).map_err(|wait| limited(wait, reads))
}

/// The kit's tool behind an action (TS `TOOL_OF`, a Map in which a later tool with the same action
/// wins).
fn tool_of(action: &str) -> Option<&'static krnl_mcp::Tool> {
    krnl_mcp::kit_tools().iter().rev().find(|t| t.action == action)
}

/// What a read-only workspace API key may call (KOB-144): reads, on every route, and checking in.
/// TS: agentDispatch.ts:31
fn read_only_may(action: &str, args: &Value) -> bool {
    action == "checkin"
        || ((READ_ACTIONS.contains(&action) || tool_of(action).is_some_and(|t| t.read_only))
            && !read_that_writes(action, args))
}

/// The person agent calls run as: nobody, as today's internal functions run.
fn nobody() -> Identity {
    Identity { token_identifier: String::new(), name: String::new(), email: String::new() }
}

/// TS: agentDispatch.ts:49 `dispatch`. Blocking: run it off the async threads.
pub fn dispatch(app: &App, d: &Dispatch) -> Reply {
    match dispatched(app, d, None) {
        Ok(reply) | Err(reply) => reply,
    }
}

/// The enrolled endpoint supplies the consenting membership for this relayed OAuth queue call.
pub(crate) fn dispatch_authority_queue(app: &App, d: &Dispatch, member: &str) -> Reply {
    match dispatched(app, d, Some(member)) {
        Ok(reply) | Err(reply) => reply,
    }
}

fn dispatched(app: &App, d: &Dispatch, authority_member: Option<&str>) -> Result<Reply, Reply> {
    let (token_hash, action) = (d.token_hash, d.action);
    // An agent acting through an OAuth connection: the connection must still be live for every call.
    if let Some(grant) = d.grant_token_hash {
        match app.store.read(|r| Ok(super::mcp_oauth::agent_grant_live(app, r, grant, token_hash))) {
            Ok(Ok(true)) => {}
            Ok(Ok(false)) => return Ok(refused("forbidden", REVOKED_CONNECTION, 403)),
            Ok(Err(e)) => return Err(reply_of(e)),
            Err(e) => return Err(reply_of(AppError::Internal(e))),
        }
    }
    // A misspelt field is refused before anything is done, never ignored (KOB-69).
    if let Some(tool) = tool_of(action) {
        if d.args.is_object() {
            let unknown = krnl_mcp::unknown_api_arguments(tool, d.arg_keys.iter().map(String::as_str));
            if !unknown.is_empty() {
                return Ok(refused("bad_request", krnl_mcp::unknown_arguments_error(tool, &unknown), 400));
            }
        }
    }
    if d.session.as_ref().is_some_and(|s| !super::live_sessions::valid_session_id(&s.id)) {
        return Ok(refused("bad_request", "session.id must be the CLI’s own session id", 400));
    }
    // Asked only once the call is within its limits, so a limited call runs nothing at all.
    let read_only_refusal = || -> Result<(), Reply> {
        if read_only_may(action, d.args) {
            return Ok(());
        }
        match app.store.read(|r| Ok(agent_api::read_only(r, token_hash))) {
            Ok(Ok(false)) => Ok(()),
            Ok(Ok(true)) => Err(refused(
                "forbidden",
                format!("level: this workspace API key is read-only, so it cannot use {action}"),
                403,
            )),
            Ok(Err(e)) => Err(reply_of(e)),
            Err(e) => Err(reply_of(AppError::Internal(e))),
        }
    };
    // TS: hub/convex/agentDispatch.ts:77 (answer)
    let answer = |result: AppResult<Value>| {
        let result = result.map_err(reply_of)?;
        if let Some(session) = &d.session {
            let nobody = nobody();
            let ctx = Ctx::new(app, &nobody);
            let (_, writes) = app
                .store
                .write_tracked(|w| {
                    super::live_sessions::seen(&ctx, w, token_hash, d.agent, session).map_err(anyhow::Error::from)
                })
                .map_err(|e| reply_of(crate::rpc::app_error(e)))?;
            match app.store.read(|r| app.topics.deps(r, &writes, None)) {
                Ok(topics) => app.hub.changed(&topics),
                Err(e) => tracing::error!("agent API: announcing {action}: {e:#}"),
            }
        }
        Ok(Reply::Result(result))
    };
    if matches!(action, "member_role" | "member_access") && crate::sync_host::shared_agent_policy(app, d) {
        read_only_refusal()?;
        take(Limit::AgentWrite, token_hash, false)?;
        let result = crate::sync_host::change_agent_member_policy(app, d);
        if result.is_err() {
            agent_limits::give_back(Limit::AgentWrite, token_hash);
        }
        return answer(result);
    }
    if action == "member_remove" && app.store.read(|r| Ok(crate::sync_host::is_hosted(app, r)?)).unwrap_or(false) {
        read_only_refusal()?;
        take(Limit::AgentWrite, token_hash, false)?;
        let result = crate::sync_host::remove_agent_member(app, d);
        if result.is_err() {
            agent_limits::give_back(Limit::AgentWrite, token_hash);
        }
        return answer(result);
    }
    if action == "db_import_sheet" {
        take(Limit::AgentWrite, token_hash, false)?;
        read_only_refusal()?;
        let nobody = nobody();
        let req = super::database_sheets::Request {
            token_hash,
            agent: d.agent,
            args: d.args,
            grant_token_hash: d.grant_token_hash,
            mcp_token_hash: None,
        };
        return answer(super::database_sheets::call(&ActionCtx::new(app, Some(&nobody)), &req));
    }
    if DOCS_TOOLS.contains(&action) {
        take(Limit::AgentRead, token_hash, true)?;
        let nobody = nobody();
        let ctx = ActionCtx::new(app, Some(&nobody));
        let caller =
            super::whats_true::agent::Caller { token_hash, agent: d.agent, grant_token_hash: d.grant_token_hash };
        return answer(super::whats_true::agent::agent_call(&ctx, &caller, action, d.args));
    }
    if GITHUB.contains(&action) {
        let reads = action == "github_repos";
        take(if reads { Limit::AgentRead } else { Limit::AgentWrite }, token_hash, reads)?;
        read_only_refusal()?;
        let nobody = nobody();
        let by = super::agent_caller::Caller {
            token_hash: token_hash.to_owned(),
            agent: d.agent.to_owned(),
            grant_token_hash: d.grant_token_hash.map(str::to_owned),
        };
        return answer(super::github_actions::agent_call(&ActionCtx::new(app, Some(&nobody)), &by, action, d.args));
    }
    if RELEASES.contains(&action) {
        let reads = action == "release_products" || action == "release_drafts";
        take(if reads { Limit::AgentRead } else { Limit::AgentWrite }, token_hash, reads)?;
        read_only_refusal()?;
        let nobody = nobody();
        let by = super::agent_caller::Caller {
            token_hash: token_hash.to_owned(),
            agent: d.agent.to_owned(),
            grant_token_hash: d.grant_token_hash.map(str::to_owned),
        };
        return answer(super::what_changed::agent_call(&ActionCtx::new(app, Some(&nobody)), &by, action, d.args));
    }
    if RICH.contains(&action) {
        let reads = action == "doc_read" || action == "knowledge_export";
        take(if reads { Limit::AgentRead } else { Limit::AgentWrite }, token_hash, false)?;
        read_only_refusal()?;
        let nobody = nobody();
        let ctx = ActionCtx::new(app, Some(&nobody));
        let req = knowledge_transport::Request {
            token_hash,
            agent: d.agent,
            action,
            args: d.args,
            grant_token_hash: d.grant_token_hash,
            mcp_token_hash: None,
        };
        return answer(knowledge_transport::call(&ctx, &req));
    }
    let nobody = nobody();
    let ctx = Ctx::new(app, &nobody).with_credential(StorageCredential {
        token_hash: token_hash.to_owned(),
        agent: d.agent.to_owned(),
        mcp: false,
        grant: d.grant_token_hash.map(str::to_owned),
    });
    if READ_ACTIONS.contains(&action) && !read_that_writes(action, d.args) {
        // Reads run in a snapshot and write nothing. Throttled per key, so a runaway poll loop cannot
        // use up the device.
        take(Limit::AgentRead, token_hash, true)?;
        let call = Call { token_hash, agent: d.agent, action, args: d.args, session: None };
        match app.store.read(|r| Ok(agent_api::handle_read(&ctx, r, &call))) {
            Ok(Ok(Answered::Done(v))) => return answer(Ok(v.into_inner())),
            Ok(Ok(Answered::NeedsMember)) => {}
            Ok(Err(e)) => return Ok(reply_of(e)),
            Err(e) => return Ok(reply_of(AppError::Internal(e))),
        }
    }
    read_only_refusal()?;
    // The limit is taken inside today's mutation, so a call that fails takes nothing: one taken here
    // is given back when the change does not happen.
    let limit = if action == "runner_poll" { Limit::RunnerPoll } else { Limit::AgentWrite };
    let took = Cell::new(false);
    let call = Call { token_hash, agent: d.agent, action, args: d.args, session: d.session.as_ref() };
    let ran = app.store.write_tracked(|w| {
        if let Some(member) = authority_member {
            let grant = d.grant_token_hash.ok_or_else(|| AppError::app("forbidden", REVOKED_CONNECTION))?;
            if super::mcp_oauth::authority_queue_agent(app, w, grant, member, d.agent)?
                .is_none_or(|agent| agent.token_hash != token_hash)
            {
                return Err(AppError::app("forbidden", REVOKED_CONNECTION).into());
            }
        }
        let budget = || match agent_limits::limit(limit, token_hash) {
            Ok(()) => {
                took.set(true);
                Ok(())
            }
            // TS: agentApi.ts:3122, which says no Retry-After.
            Err(wait) => {
                Err(AppError::app("rate_limited", format!("Too many calls; try again in {}s", (wait / 1000.0).ceil())))
            }
        };
        agent_api::handle_call(&ctx, w, &call, budget).map_err(anyhow::Error::from)
    });
    let (value, writes) = match ran {
        Ok(done) => done,
        Err(e) => {
            if took.get() {
                agent_limits::give_back(limit, token_hash);
            }
            return Ok(reply_of(match e.downcast::<AppError>() {
                Ok(app) => app,
                Err(other) => AppError::Internal(other),
            }));
        }
    };
    app.scheduler.wrote(&writes);
    // Open windows hear of what the agent changed, as they hear of a person's changes.
    match app.store.read(|r| app.topics.deps(r, &writes, None)) {
        Ok(topics) => app.hub.changed(&topics),
        Err(e) => tracing::error!("agent API: announcing {action}: {e:#}"),
    }
    // `summon` answers a refusal that wrote on the way as a result, which is still a refusal to the agent.
    // TS: agentDispatch.ts:120
    let value = value.into_inner();
    if action == "summon" {
        if let Some(e) = value.get("error") {
            let code = e["code"].as_str().unwrap_or_default();
            return Ok(refused(code, e["message"].as_str().unwrap_or_default(), agent_status(code)));
        }
    }
    Ok(Reply::Result(value))
}

/// Dispatch on a blocking thread.
async fn dispatch_off(app: Arc<App>, d: Owned) -> Reply {
    if let Some(reply) = crate::sync_host::forward_agent(&app, d.as_dispatch()).await {
        return reply;
    }
    tokio::task::spawn_blocking(move || dispatch(&app, &d.as_dispatch())).await.unwrap_or_else(|e| {
        tracing::error!("agent API: call panicked: {e}");
        Reply::Crashed
    })
}

/// A call that can move to another thread.
struct Owned {
    token_hash: String,
    agent: String,
    action: String,
    args: Value,
    arg_keys: Vec<String>,
    grant_token_hash: Option<String>,
    session: Option<Session>,
}

impl Owned {
    fn as_dispatch(&self) -> Dispatch<'_> {
        Dispatch {
            token_hash: &self.token_hash,
            agent: &self.agent,
            action: &self.action,
            args: &self.args,
            arg_keys: self.arg_keys.clone(),
            grant_token_hash: self.grant_token_hash.as_deref(),
            session: self.session.clone(),
        }
    }
}

/// keys.ts `sha256`: the hex digest of the text's UTF-8.
pub(crate) fn sha256_hex(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// `/^Bearer\s+(\S+)$/i` on the Authorization header.
pub(crate) fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let auth = header_text(headers, "authorization").unwrap_or_default();
    let rest = auth.get(..6).filter(|b| b.eq_ignore_ascii_case("bearer")).map(|_| &auth[6..])?;
    let token = rest.trim_start_matches(js_space);
    (token.len() < rest.len() && !token.is_empty() && !token.chars().any(js_space)).then(|| token.to_owned())
}

/// http.ts `sessionOf`: None when none is sent, Err when it is malformed.
fn session_of(raw: Option<&Value>) -> Result<Option<Session>, ()> {
    let Some(raw) = raw.filter(|v| !v.is_null()) else { return Ok(None) };
    let Value::Object(s) = raw else { return Err(()) };
    if s.keys().any(|k| !["cli", "id", "cwd"].contains(&k.as_str())) {
        return Err(());
    }
    let cli = s.get("cli").and_then(Value::as_str).filter(|c| *c == "claude" || *c == "codex").ok_or(())?;
    let id = s.get("id").and_then(Value::as_str).ok_or(())?;
    let cwd = match s.get("cwd") {
        None => None,
        Some(Value::String(c)) => Some(js_slice(c, 500).to_owned()),
        Some(_) => return Err(()),
    };
    Ok(Some(Session { cli: cli.to_owned(), id: id.to_owned(), cwd }))
}

fn json_reply(status: u16, body: &Value, retry_after: Option<u64>) -> Response {
    let mut res = Response::new(Body::from(krnl_mcp::js_text(body)));
    *res.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    res.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    if let Some(s) = retry_after {
        res.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(s));
    }
    res
}

fn api_error(status: u16, code: &str, message: &str) -> Response {
    json_reply(status, &json!({ "error": { "code": code, "message": message } }), None)
}

/// `POST /api/agent`. TS: http.ts:47
async fn agent_route(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(token) = bearer_token(&headers) else {
        return api_error(401, "unauthorized", "Send the key as \"Authorization: Bearer <key>\"");
    };
    // `req.json()`: the body's UTF-8, less a byte order mark, as JSON.
    let text = String::from_utf8_lossy(&body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let Ok(body) = serde_json::from_str::<Value>(text) else {
        return api_error(400, "bad_request", "Body must be JSON");
    };
    let b = body.as_object().cloned().unwrap_or_default();
    // A run's own token is its agent, so it may leave the name out; a device key must give one.
    let agent = b.get("agent");
    let (Some(Value::String(action)), true) = (b.get("action"), agent.is_none_or(Value::is_string)) else {
        return api_error(400, "bad_request", "Send { agent, action, args }");
    };
    let Ok(session) = session_of(b.get("session")) else {
        return api_error(400, "bad_request", "session must be { cli: \"claude\" or \"codex\", id, cwd? }");
    };
    let args = b.get("args").filter(|a| !a.is_null()).cloned().unwrap_or_else(|| json!({}));
    if !krnl_mcp::valid_argument_fields(&args) {
        return api_error(400, "bad_request", krnl_mcp::INVALID_ARGUMENT_FIELD);
    }
    // http.ts hands the arguments on through ctx.runAction, which sorts their keys.
    let arg_keys = args.as_object().map(|a| krnl_mcp::keys_as_run(a.keys())).unwrap_or_default();
    let call = Owned {
        token_hash: sha256_hex(&token),
        agent: agent.and_then(Value::as_str).unwrap_or_default().to_owned(),
        action: action.clone(),
        args,
        arg_keys,
        grant_token_hash: None,
        session,
    };
    match dispatch_off(app, call).await {
        Reply::Result(result) => json_reply(200, &json!({ "result": result }), None),
        Reply::Refused { code, message, status, retry_after } => {
            json_reply(status, &json!({ "error": { "code": code, "message": message } }), retry_after)
        }
        Reply::Crashed => api_error(500, "server_error", SERVER_ERROR),
    }
}

/// The local MCP server's backend: agents only, by their keys. TS: handler.ts:311
struct Agents {
    app: Arc<App>,
}

impl Agents {
    async fn read(
        &self,
        f: impl FnOnce(&krnl_store::Read) -> krnl_core::AppResult<Option<String>> + Send + 'static,
    ) -> Option<String> {
        let app = self.app.clone();
        let found = tokio::task::spawn_blocking(move || app.store.read(|r| Ok(f(r)))).await;
        match found {
            Ok(Ok(Ok(v))) => v,
            other => {
                tracing::error!("MCP: authenticating: {other:?}");
                None
            }
        }
    }

    /// One action through the dispatcher, its refusal as the error MCP shows the agent.
    async fn dispatch(&self, p: &Principal, action: &str, args: Map<String, Value>) -> Result<Value, CallError> {
        let Principal::Agent { token_hash, agent, grant_token_hash } = p else {
            return Err(CallError { code: None, message: SERVER_ERROR.into() });
        };
        let call = Owned {
            token_hash: token_hash.clone(),
            agent: agent.clone(),
            action: action.to_owned(),
            arg_keys: krnl_mcp::keys_as_run(args.keys()),
            args: Value::Object(args),
            grant_token_hash: grant_token_hash.clone(),
            session: None,
        };
        // handler.ts throws the refusal's message, with no code.
        match dispatch_off(self.app.clone(), call).await {
            Reply::Result(v) => Ok(v),
            Reply::Refused { message, .. } => Err(CallError { code: None, message }),
            Reply::Crashed => Err(CallError { code: None, message: SERVER_ERROR.into() }),
        }
    }

    /// handler.ts `knowledgePair`: the search and fetch ChatGPT's knowledge connectors call.
    async fn knowledge_pair(&self, p: &Principal, action: &str, args: &Map<String, Value>) -> Result<Value, CallError> {
        let crashed = || CallError { code: None, message: SERVER_ERROR.into() };
        if action == "search" {
            let mut a = Map::new();
            if let Some(q) = args.get("query") {
                a.insert("query".into(), q.clone());
            }
            a.insert("limit".into(), json!(20));
            let found = self.dispatch(p, "knowledge_search", a).await?;
            let hits = found.get("results").and_then(Value::as_array).ok_or_else(crashed)?;
            let results: Vec<Value> = hits
                .iter()
                .map(|hit| {
                    let mut o = Map::new();
                    o.insert("id".into(), json!(format!("{}:{}", template(hit.get("type")), template(hit.get("id")))));
                    for (from, to) in [("title", "title"), ("url", "url"), ("snippet", "text")] {
                        if let Some(v) = hit.get(from) {
                            o.insert(to.into(), v.clone());
                        }
                    }
                    Value::Object(o)
                })
                .collect();
            return Ok(json!({ "results": results }));
        }
        let mut a = Map::new();
        if let Some(id) = args.get("id") {
            a.insert("id".into(), id.clone());
        }
        let hit = self.dispatch(p, "knowledge_fetch", a).await?;
        let Value::Object(mut metadata) = hit else { return Err(crashed()) };
        let mut o = Map::new();
        for k in ["id", "title", "text", "url"] {
            if let Some(v) = metadata.remove(k) {
                o.insert(k.into(), v);
            }
        }
        o.insert("metadata".into(), Value::Object(metadata));
        Ok(Value::Object(o))
    }
}

/// The MCP server's backend: OAuth connections first, then agent keys, as handler.ts:310-357 serves them.
struct Connections {
    agents: Agents,
    /// mcpResource(), from the configuration this request is served with.
    resource: String,
    /// The caller's network address, which registration and exchanges are charged to. TS: handler.ts:267
    client_ip: Option<String>,
}

impl Connections {
    /// `f` in a read transaction off the async threads; a failure is logged and is `Err`.
    async fn read<T: Send + 'static>(
        &self,
        f: impl FnOnce(&krnl_store::Read) -> krnl_core::AppResult<T> + Send + 'static,
    ) -> Result<T, ()> {
        let app = self.agents.app.clone();
        match tokio::task::spawn_blocking(move || app.store.read(|r| Ok(f(r)))).await {
            Ok(Ok(Ok(v))) => Ok(v),
            Ok(Ok(Err(e))) => {
                tracing::error!("MCP: authenticating: {e}");
                Err(())
            }
            Ok(Err(e)) => {
                tracing::error!("MCP: authenticating: {e:#}");
                Err(())
            }
            Err(e) => {
                tracing::error!("MCP: authenticating: {e}");
                Err(())
            }
        }
    }
}

impl Connections {
    /// A person's tool call through their own connection. TS: handler.ts:343-356
    async fn person(&self, token_hash: &str, action: &str, args: Map<String, Value>) -> Result<Value, CallError> {
        if ["doc_read", "doc_write", "doc_restore", "knowledge_import", "knowledge_export"].contains(&action) {
            let (token_hash, action) = (token_hash.to_owned(), action.to_owned());
            return self
                .person_action(move |ctx| {
                    let args = Value::Object(args);
                    let req = knowledge_transport::Request {
                        token_hash: "",
                        agent: "",
                        action: &action,
                        args: &args,
                        grant_token_hash: None,
                        mcp_token_hash: Some(&token_hash),
                    };
                    knowledge_transport::call(ctx, &req)
                })
                .await;
        }
        // TS: hub/server/handler.ts:350
        if action == "db_import_sheet" {
            let token_hash = token_hash.to_owned();
            return self
                .person_action(move |ctx| {
                    let args = Value::Object(args);
                    let req = super::database_sheets::Request {
                        token_hash: "",
                        agent: "",
                        args: &args,
                        grant_token_hash: None,
                        mcp_token_hash: Some(&token_hash),
                    };
                    super::database_sheets::call(ctx, &req)
                })
                .await;
        }
        if DOCS_TOOLS.contains(&action) {
            let (token_hash, action) = (token_hash.to_owned(), action.to_owned());
            return self
                .person_action(move |ctx| {
                    super::whats_true::agent::person_call(ctx, &token_hash, &action, &Value::Object(args))
                })
                .await;
        }
        let writes = [
            "doc_metadata",
            "doc_move",
            "db_create",
            "db_property_add",
            "db_rows_add",
            "db_rows_update",
            "board_create",
            "board_add",
            "board_edit",
        ];
        // `args.markdown !== undefined || args.blocks !== undefined`
        let page_write = action == "db_row_page" && (args.contains_key("markdown") || args.contains_key("blocks"));
        if writes.contains(&action) || page_write {
            return self.as_person(token_hash, action, args, true).await;
        }
        if action == "search" || action == "fetch" {
            return self.person_knowledge_pair(token_hash, action, &args).await;
        }
        self.as_person(token_hash, action, args, false).await
    }

    /// agentApi:remoteRead, or agentApi:remoteCall when `write`, off the async threads, with the credential
    /// handler.ts gives a person's call (`{ tokenHash, agent: '', mcp: true }`).
    async fn as_person(
        &self,
        token_hash: &str,
        action: &str,
        args: Map<String, Value>,
        write: bool,
    ) -> Result<Value, CallError> {
        let app = self.agents.app.clone();
        let (token_hash, action, resource) = (token_hash.to_owned(), action.to_owned(), self.resource.clone());
        let ran = tokio::task::spawn_blocking(move || {
            let nobody = nobody();
            let ctx = Ctx::new(&app, &nobody).with_credential(StorageCredential {
                token_hash: token_hash.clone(),
                agent: String::new(),
                mcp: true,
                grant: None,
            });
            let args = Value::Object(args);
            if !write {
                return app.store.read(|r| {
                    agent_api::remote_read(&ctx, r, &token_hash, &action, &args, &resource)
                        .map(|v| v.into_inner())
                        .map_err(anyhow::Error::from)
                });
            }
            let (value, writes) = app.store.write_tracked(|w| {
                agent_api::remote_call(&ctx, w, &token_hash, &action, &args, &resource)
                    .map(|v| v.into_inner())
                    .map_err(anyhow::Error::from)
            })?;
            // Open windows hear of what the person changed through their connection.
            crate::scheduler::announce(&app, &writes);
            Ok(value)
        })
        .await;
        match ran {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(e)) => Err(person_error(crate::rpc::app_error(e))),
            Err(e) => {
                tracing::error!("MCP: a person's call panicked: {e}");
                Err(CallError { code: None, message: SERVER_ERROR.into() })
            }
        }
    }

    /// An internal action run for a person's call (`runAction(root, ...)` in handler.ts:343-349), off the
    /// async threads. Its queries and mutations run as no one, as today's internal functions run.
    async fn person_action(
        &self,
        f: impl FnOnce(&ActionCtx) -> krnl_core::AppResult<Value> + Send + 'static,
    ) -> Result<Value, CallError> {
        let app = self.agents.app.clone();
        let ran = tokio::task::spawn_blocking(move || {
            let nobody = nobody();
            f(&ActionCtx::new(&app, Some(&nobody)))
        })
        .await;
        match ran {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(e)) => Err(person_error(e)),
            Err(e) => {
                tracing::error!("MCP: a person's call panicked: {e}");
                Err(CallError { code: None, message: SERVER_ERROR.into() })
            }
        }
    }

    /// handler.ts:190-198 `knowledgePair`, over the person's reads.
    async fn person_knowledge_pair(
        &self,
        token_hash: &str,
        action: &str,
        args: &Map<String, Value>,
    ) -> Result<Value, CallError> {
        let crashed = || CallError { code: None, message: SERVER_ERROR.into() };
        if action == "search" {
            let mut a = Map::new();
            if let Some(q) = args.get("query") {
                a.insert("query".into(), q.clone());
            }
            a.insert("limit".into(), json!(20));
            let found = self.as_person(token_hash, "knowledge_search", a, false).await?;
            let hits = found.get("results").and_then(Value::as_array).ok_or_else(crashed)?;
            let results: Vec<Value> = hits
                .iter()
                .map(|hit| {
                    let mut o = Map::new();
                    o.insert("id".into(), json!(format!("{}:{}", template(hit.get("type")), template(hit.get("id")))));
                    for (from, to) in [("title", "title"), ("url", "url"), ("snippet", "text")] {
                        if let Some(v) = hit.get(from) {
                            o.insert(to.into(), v.clone());
                        }
                    }
                    Value::Object(o)
                })
                .collect();
            return Ok(json!({ "results": results }));
        }
        let mut a = Map::new();
        if let Some(id) = args.get("id") {
            a.insert("id".into(), id.clone());
        }
        let Value::Object(mut metadata) = self.as_person(token_hash, "knowledge_fetch", a, false).await? else {
            return Err(crashed());
        };
        let mut o = Map::new();
        for k in ["id", "title", "text", "url"] {
            if let Some(v) = metadata.remove(k) {
                o.insert(k.into(), v);
            }
        }
        o.insert("metadata".into(), Value::Object(metadata));
        Ok(Value::Object(o))
    }
}

/// What a person is told of a refusal: the app's code and message, which MCP shows them only for their own
/// input (bad_request), and nothing of a crash.
fn person_error(e: AppError) -> CallError {
    match e {
        AppError::App { code, message } | AppError::AppWithData { code, message, .. } => {
            CallError { code: Some(code.to_string()), message }
        }
        AppError::Unported(_) => CallError { code: Some("unported".into()), message: e.to_string() },
        other => {
            tracing::error!("MCP: a person's call: {other:#}");
            CallError { code: None, message: SERVER_ERROR.into() }
        }
    }
}

impl krnl_mcp::Backend for Connections {
    fn authenticate(
        &self,
        token: &str,
        headers: &HeaderMap,
    ) -> impl std::future::Future<Output = Option<Principal>> + Send {
        let token_hash = sha256_hex(token);
        let named = header_text(headers, "x-atlas-agent").unwrap_or_default();
        async move {
            let (hash, resource) = (token_hash.clone(), self.resource.clone());
            let connection = self.read(move |r| super::mcp_oauth::authenticate(r, &hash, &resource)).await.ok()?;
            if let Some(c) = connection {
                // A connection approved as an agent speaks as that agent, with the key made for it.
                if let Some(agent) = c.agent {
                    return Some(Principal::Agent {
                        token_hash: agent.token_hash,
                        agent: agent.name,
                        grant_token_hash: Some(token_hash),
                    });
                }
                // authenticate's validator: the scope is read or write.
                let scope = match c.scope.as_str() {
                    "read" => krnl_mcp::Scope::Read,
                    "write" => krnl_mcp::Scope::Write,
                    _ => return None,
                };
                return Some(Principal::OAuth {
                    grant_id: c.grant_id,
                    scope,
                    member_id: c.member_id,
                    workspace_id: c.workspace_id,
                    // authenticate answers the hash it was asked about.
                    token_hash: c.token_hash,
                });
            }
            // Not an OAuth token: an agent key works too, so a bot with no browser can connect.
            let hash = token_hash.clone();
            let label = self.agents.read(move |r| agent_api::agent_key_label(r, &hash)).await?;
            let named = js_slice(js_trim(&named), 60).to_owned();
            let agent = if !named.is_empty() && !named.contains(['<', '>', '\n']) { named } else { label };
            Some(Principal::Agent { token_hash, agent, grant_token_hash: None })
        }
    }

    async fn call(&self, principal: &Principal, action: &str, args: Map<String, Value>) -> Result<Value, CallError> {
        if let Principal::OAuth { token_hash, .. } = principal {
            return self.person(token_hash, action, args).await;
        }
        // The agent API decides everything an agent may do, with its own limits.
        if action == "search" || action == "fetch" {
            self.agents.knowledge_pair(principal, action, &args).await
        } else {
            self.agents.dispatch(principal, action, args).await
        }
    }

    async fn oauth(&self, operation: OAuthOperation, args: Map<String, Value>) -> Result<Value, ()> {
        let app = self.agents.app.clone();
        let (client_ip, resource) = (self.client_ip.clone(), self.resource.clone());
        let args = Value::Object(args);
        let ran = tokio::task::spawn_blocking(move || {
            let (value, writes) = app.store.write_tracked(|w| {
                match operation {
                    OAuthOperation::Register => super::mcp_oauth::register(w, client_ip.as_deref(), &args),
                    OAuthOperation::Exchange => super::mcp_oauth::exchange(w, client_ip.as_deref(), &args, &resource),
                }
                .map_err(anyhow::Error::from)
            })?;
            // A registration books its own removal a day on.
            crate::scheduler::announce(&app, &writes);
            Ok::<_, anyhow::Error>(value)
        })
        .await;
        match ran {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(e)) => {
                tracing::error!("MCP: {operation:?}: {e:#}");
                Err(())
            }
            Err(e) => {
                tracing::error!("MCP: {operation:?}: {e}");
                Err(())
            }
        }
    }
}

impl App {
    /// The MCP paths, answered at the configured origin (D7). TS: hub/server/handler.ts:307-309
    pub(crate) async fn mcp_route(self: Arc<Self>, req: Request) -> Response {
        // TS: hub/server/handler.ts:259-263 refuses HEAD before checking configuration.
        if req.method() == Method::HEAD {
            return (
                StatusCode::METHOD_NOT_ALLOWED,
                [(header::ALLOW, "GET, POST, PUT, DELETE, OPTIONS"), (header::CACHE_CONTROL, "no-store")],
            )
                .into_response();
        }
        serve_mcp(self, req).await
    }
}

/// `mcp_route`, for tests that hand it a request directly.
pub(super) async fn serve_mcp(app: Arc<App>, req: Request) -> Response {
    let Ok(origin) = app.mcp.origin() else {
        // handler.ts `json`: no-store, as every reply it makes.
        let mut res = json_reply(503, &json!({ "error": "Remote MCP is not configured" }), None);
        res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return res;
    };
    let peer = req.extensions().get::<axum::extract::ConnectInfo<std::net::SocketAddr>>().map(|c| c.0);
    let backend = Connections {
        agents: Agents { app },
        resource: format!("{origin}/api/mcp"),
        client_ip: crate::pair::client_address(peer),
    };
    let deps = krnl_mcp::Deps {
        origin: &origin,
        tools: krnl_mcp::remote_tools(),
        agent_tools: Some(krnl_mcp::agent_tools()),
        backend: &backend,
    };
    // TS: hub/server/handler.ts:359,482 falls through to the JSON 404 for an unknown MCP path.
    krnl_mcp::handle(req, &deps).await.unwrap_or_else(crate::no_route)
}

/// `/api/agent`, for krnl-api's router.
pub fn router() -> Router<Arc<App>> {
    // Today's server answers any other method on the route as a path it does not have.
    let not_found = || async { json_reply(404, &json!({ "error": "not_found" }), None) };
    Router::new().route("/api/agent", post(agent_route).fallback(not_found))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::functions::agent_api::tests::World;
    use axum::body::to_bytes;
    use tower::ServiceExt;

    pub(crate) async fn agent_tool(
        app: &Arc<App>,
        token: &str,
        agent: &str,
        action: &str,
        args: Value,
    ) -> (u16, Value) {
        super::super::github_management::tests::post(
            app,
            "/api/agent",
            Some(token),
            json!({ "agent": agent, "action": action, "args": args }),
        )
        .await
    }

    /// A current MCP client's tool call through the same router the core serves.
    pub(crate) async fn mcp_tool(
        app: &Arc<App>,
        token: &str,
        agent: Option<&str>,
        name: &str,
        args: Value,
    ) -> (u16, Value) {
        let port = app.port.get().copied().unwrap_or(0);
        let mut req = Request::post("/api/mcp")
            .header("host", format!("127.0.0.1:{port}"))
            .header("authorization", format!("Bearer {token}"))
            .header("accept", "application/json, text/event-stream")
            .header("content-type", "application/json")
            .header("mcp-protocol-version", krnl_mcp::MCP_VERSION)
            .header("mcp-method", "tools/call")
            .header("mcp-name", name);
        if let Some(agent) = agent {
            req = req.header("x-atlas-agent", agent);
        }
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {
            "name": name, "arguments": args, "_meta": {
                "io.modelcontextprotocol/protocolVersion": krnl_mcp::MCP_VERSION,
                "io.modelcontextprotocol/clientCapabilities": {}
            }
        } });
        let res = crate::router(app.clone()).oneshot(req.body(Body::from(body.to_string())).unwrap()).await.unwrap();
        let status = res.status().as_u16();
        let body = to_bytes(res.into_body(), 1 << 20).await.unwrap();
        (status, serde_json::from_slice(&body).unwrap())
    }

    pub(crate) fn mcp_result(status: u16, body: &Value) -> Result<Value, String> {
        assert_eq!(status, 200, "{body}");
        let text = body["result"]["content"][0]["text"].as_str().unwrap();
        if body["result"]["isError"] == true {
            Err(text.to_owned())
        } else {
            Ok(serde_json::from_str(text).unwrap())
        }
    }

    /// The agent's two transports use different error envelopes and give it the same tool result and wording.
    #[derive(Clone, Copy, Debug)]
    pub(crate) enum AgentRoute {
        Http,
        Mcp,
    }

    impl AgentRoute {
        pub(crate) async fn call(
            self,
            app: &Arc<App>,
            key: &str,
            name: &str,
            action: &str,
            args: Value,
        ) -> Result<Value, String> {
            match self {
                Self::Http => {
                    let (status, body) = agent_tool(app, key, name, action, args).await;
                    assert!(status < 500, "{action}: {status} {body}");
                    if status == 200 {
                        Ok(body.get("result").expect("agent tool result").clone())
                    } else {
                        Err(body["error"]["message"].as_str().unwrap().to_owned())
                    }
                }
                Self::Mcp => {
                    let (status, body) = mcp_tool(app, key, Some(name), action, args).await;
                    mcp_result(status, &body)
                }
            }
        }
    }

    // TS: hub/convex/agentDispatch.ts dispatch and whatChanged.ts:793-861. Argument
    // errors precede check-in and a valid scoped read cannot cross to another project.
    #[tokio::test]
    async fn unconfigured_release_tools_keep_argument_and_scope_checks_on_both_routes() {
        let w = World::new("release-route-guards");
        w.app.outbound.set_env(&[]);
        let studio = w.studio("Studio");
        let visible = w.project(&studio, "Visible");
        let hidden = w.project(&studio, "Outside the key");
        let (id, _) = w.key(&studio, "Release device");
        let key = w.raw_key("Release device");
        let agent = "codex@releases";
        for action in RELEASES {
            let needs = if action == "release_capture" {
                "Name the issue: its key, like KOB-3, or its id"
            } else {
                "Name the project: its name, key or id"
            };
            let (status, body) = agent_tool(&w.app, &key, agent, action, json!({})).await;
            assert_eq!(
                (status, &body["error"]),
                (400, &json!({ "code": "bad_request", "message": needs })),
                "{action}"
            );
            assert_eq!(AgentRoute::Mcp.call(&w.app, &key, agent, action, json!({})).await.unwrap_err(), needs);
        }
        let (status, body) = agent_tool(&w.app, &key, agent, "release_unlink", json!({ "project": visible })).await;
        assert_eq!((status, &body["error"]), (401, &json!({ "code": "unauthorized", "message": "Check in first" })));
        assert_eq!(agent_tool(&w.app, &key, agent, "checkin", json!({})).await.0, 200);

        let (status, body) = agent_tool(&w.app, &key, agent, "release_products", json!({ "project": visible })).await;
        let not_set_up = "Enable releases is not set up on this KRNL OS. Use Self-hosted what changed? instead.";
        assert_eq!((status, &body["error"]), (400, &json!({ "code": "not_configured", "message": not_set_up })));
        assert_eq!(
            AgentRoute::Mcp
                .call(&w.app, &key, agent, "release_products", json!({ "project": visible }))
                .await
                .unwrap_err(),
            not_set_up
        );

        w.patch(
            krnl_core::Table::ApiKeys,
            &id,
            json!({ "scope": { "projects": [visible], "level": "read", "expiresAt": 4.0e12 } }),
        );
        let args = json!({ "project": hidden });
        let (status, body) = agent_tool(&w.app, &key, agent, "release_drafts", args.clone()).await;
        let missing = format!("No project \"{hidden}\"");
        assert_eq!((status, &body["error"]), (404, &json!({ "code": "not_found", "message": missing })));
        assert_eq!(AgentRoute::Mcp.call(&w.app, &key, agent, "release_drafts", args).await.unwrap_err(), missing);
    }

    async fn mcp_request(app: &Arc<App>, method: &str, path: &str) -> (axum::http::response::Parts, Bytes) {
        let body = if method == "POST" { Body::from("grant_type=authorization_code") } else { Body::empty() };
        let req = Request::builder()
            .method(method)
            .uri(path)
            .header(header::HOST, "127.0.0.1:0")
            // The route gives each request an ID. Use a fixed one for header equality.
            .header("x-request-id", "mcp-test-request")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body)
            .unwrap();
        let (parts, body) = crate::router(app.clone()).oneshot(req).await.unwrap().into_parts();
        (parts, axum::body::to_bytes(body, 1 << 20).await.unwrap())
    }

    // TS: hub/convex/agentApi.test.ts:23 (invalid argument field names).
    #[tokio::test]
    async fn invalid_argument_fields_answer_a_client_error_before_dispatch() {
        let w = World::new("invalid-agent-argument-fields");
        for field in
            ["é".to_owned(), "$reserved".to_owned(), "__proto__".to_owned(), "a".repeat(1025), "a\u{001f}".to_owned()]
        {
            let body = json!({ "agent": "codex@test", "action": "done", "args": { "ids": [{ (field): "text" }] } });
            let mut headers = HeaderMap::new();
            headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer invalid"));
            let out = agent_route(State(w.app.clone()), headers, Bytes::from(body.to_string())).await;
            assert_eq!(out.status(), StatusCode::BAD_REQUEST);
            let body = axum::body::to_bytes(out.into_body(), 1024).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({ "error": { "code": "bad_request", "message": krnl_mcp::INVALID_ARGUMENT_FIELD } })
            );
        }
    }

    // TS: hub/convex/agentApi.test.ts (a lone surrogate is a JSON parse error).
    #[tokio::test]
    async fn a_lone_surrogate_is_an_agent_json_parse_error() {
        let w = World::new("invalid-agent-json-string");
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer invalid"));
        let bytes = Bytes::from_static(br#"{"action":"done","args":{"ids":[{"\ud800":"text"}]}}"#);
        let out = agent_route(State(w.app.clone()), headers, bytes).await;
        assert_eq!(out.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(out.into_body(), 1024).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap(),
            json!({ "error": { "code": "bad_request", "message": "Body must be JSON" } })
        );
    }

    // TS: hub/server/handler.ts:244-250 trims every trailing slash before hub/server/mcp.ts:165-174.
    #[tokio::test]
    async fn mcp_router_normalizes_trailing_slashes() {
        let w = World::new("mcp-routing-slashes");
        w.app.set_mcp_origin("http://127.0.0.1:5173");
        for path in krnl_mcp::PATHS {
            let (method, status) = match path {
                "/api/mcp" => ("GET", 401),
                "/api/mcp/register" => ("GET", 405),
                "/api/mcp/token" => ("POST", 400),
                "/api/mcp/authorize" => ("GET", 302),
                _ => ("GET", 200),
            };
            let (canonical, body) = mcp_request(&w.app, method, &format!("{path}?state=a%20b")).await;
            assert_eq!(canonical.status, status, "{path}");
            for suffix in ["/", "///"] {
                let (with_slash, other_body) =
                    mcp_request(&w.app, method, &format!("{path}{suffix}?state=a%20b")).await;
                assert_eq!(with_slash.status, canonical.status, "{path}{suffix}");
                assert_eq!(with_slash.headers, canonical.headers, "{path}{suffix}");
                assert_eq!(other_body, body, "{path}{suffix}");
            }
        }
    }

    // TS: hub/server/handler.ts:244-250,307,482 and hub/server/mcp.ts:164-174,217-218.
    #[tokio::test]
    async fn mcp_router_uses_the_effective_path_before_checking_configuration() {
        let w = World::new("mcp-routing-effective-path");
        w.app.set_mcp_origin("http://127.0.0.1:5173");
        for path in [
            "/api/mcp/./token",
            "/api/mcp/register/%2E%2e/token///",
            "/api/other/../mcp/token",
            "/api/rewritten?__path=mcp%2Ftoken%2F%2F",
            "/api/rewritten?%5F%5Fpath=mcp%2F.%2Ftoken",
            "/api/mcp/./token?__path=&__path=unknown",
        ] {
            let (res, body) = mcp_request(&w.app, "GET", path).await;
            assert_eq!(res.status, 405, "{path}");
            assert_eq!(res.headers[header::ALLOW], "POST", "{path}");
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({ "error": "method_not_allowed" }));
        }
        let (res, _) = mcp_request(&w.app, "GET", "/api/rewritten?__path=.well-known/oauth-authorization-server").await;
        assert_eq!(res.status, 200);
        let (res, _) = mcp_request(&w.app, "GET", "/api/mcp?__path=mcp/../unknown").await;
        assert_eq!(res.status, 404);
        let (res, _) = mcp_request(&w.app, "GET", "/api/mcp?__path=mcp/token/.").await;
        assert_eq!(res.status, 404);

        w.app.mcp.set(|_| None);
        for path in ["/api/mcp/../unknown", "/api/mcp?__path=unknown", "/api/mcp?__path=other/../mcp/token"] {
            let (res, body) = mcp_request(&w.app, "GET", path).await;
            assert_eq!(res.status, 404, "{path}");
            assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({ "error": "not_found" }));
        }
        for path in ["/api/other/../mcp/token", "/api/mcp?__path=mcp/../unknown"] {
            let (res, body) = mcp_request(&w.app, "GET", path).await;
            assert_eq!(res.status, 503, "{path}");
            assert_eq!(
                serde_json::from_slice::<Value>(&body).unwrap(),
                json!({ "error": "Remote MCP is not configured" })
            );
        }
    }

    // TS: hub/server/handler.ts:259-263,307-309,482 and hub/server/mcp.ts:165-174.
    #[tokio::test]
    async fn mcp_router_checks_configuration_before_rejecting_unknown_paths() {
        let w = World::new("mcp-routing-unknown");
        for (origin, status, error) in
            [(None, 503, "Remote MCP is not configured"), (Some("http://127.0.0.1:5173"), 404, "not_found")]
        {
            match origin {
                Some(origin) => w.app.set_mcp_origin(origin),
                None => w.app.mcp.set(|_| None),
            }
            for path in [
                "/api/mcp/other",
                "/.well-known/oauth-authorization-server/other",
                "/.well-known/oauth-protected-resource/api/mcp/other",
                "/.well-known/oauth-other",
            ] {
                let (res, body) = mcp_request(&w.app, "GET", path).await;
                assert_eq!(res.status, status, "{path}");
                assert_eq!(res.headers[header::CACHE_CONTROL], "no-store", "{path}");
                assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), json!({ "error": error }), "{path}");
            }
            let (res, body) = mcp_request(&w.app, "HEAD", "/.well-known/oauth-authorization-server/").await;
            assert_eq!(res.status, 405);
            assert_eq!(res.headers[header::ALLOW], "GET, POST, PUT, DELETE, OPTIONS");
            assert_eq!(res.headers[header::CACHE_CONTROL], "no-store");
            assert!(body.is_empty());
        }
    }

    fn auth(v: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, HeaderValue::from_str(v).unwrap());
        h
    }

    #[test]
    fn the_bearer_is_read_as_the_route_reads_it() {
        assert_eq!(bearer_token(&auth("Bearer abc")).as_deref(), Some("abc"));
        assert_eq!(bearer_token(&auth("bEaReR \t abc")).as_deref(), Some("abc"));
        for bad in ["Bearer", "Bearer ", "Bearerabc", "Bearer a b", "Basic abc", "Bear"] {
            assert_eq!(bearer_token(&auth(bad)), None, "{bad:?}");
        }
        assert_eq!(bearer_token(&HeaderMap::new()), None);
    }

    #[test]
    fn a_session_is_checked_as_sessionof_checks_it() {
        assert_eq!(session_of(None), Ok(None));
        assert_eq!(session_of(Some(&Value::Null)), Ok(None));
        let s = session_of(Some(&json!({ "cli": "codex", "id": "x", "cwd": "é".repeat(600) }))).unwrap().unwrap();
        assert_eq!(s.cwd.unwrap().chars().count(), 500);
        for bad in [
            json!([]),
            json!("claude"),
            json!({ "cli": "cursor", "id": "x" }),
            json!({ "cli": "claude" }),
            json!({ "cli": "claude", "id": "x", "cwd": null }),
            json!({ "cli": "claude", "id": "x", "extra": 1 }),
        ] {
            assert_eq!(session_of(Some(&bad)), Err(()), "{bad}");
        }
    }

    #[test]
    fn an_error_with_more_data_answers_its_code_and_message_only() {
        // TS: agentDispatch.ts:129 reads `code` and `message` from the ConvexError's data, nothing else.
        let conflict = AppError::AppWithData {
            code: "conflict",
            message: "The source already exists; read its current revision before replacing it".into(),
            data: vec![("docId", json!("k1")), ("revision", json!(2))],
        };
        assert_eq!(
            reply_of(conflict),
            refused("conflict", "The source already exists; read its current revision before replacing it", 409)
        );
        let odd = AppError::AppWithData { code: "teapot", message: "No".into(), data: vec![] };
        assert_eq!(reply_of(odd), refused("teapot", "No", 400));
    }

    #[test]
    fn a_limit_says_when_to_come_back() {
        let Reply::Refused { message, retry_after, status, .. } = limited(1500.0, true) else { panic!() };
        assert_eq!(message, "Too many reads; try again in 2s. Use the live feed instead of polling.");
        assert_eq!((retry_after, status), (Some(2), 429));
        let Reply::Refused { message, retry_after, .. } = limited(10.0, false) else { panic!() };
        assert_eq!((message.as_str(), retry_after), ("Too many calls; try again in 1s", Some(1)));
    }
}
