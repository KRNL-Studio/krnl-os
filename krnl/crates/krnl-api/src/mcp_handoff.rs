//! An MCP connection request a browser hands to the app's own window. There is no hosted counterpart to
//! these routes (krnl/DECISIONS.md, 21 Nov 2026). An MCP client sends the person to `/api/mcp/authorize`
//! in their default browser, which has no launch token and must never get one. So the connect page there
//! asks the core to show the request in the app's window, where the person is signed in, and waits for
//! the answer: the address to send the browser back to the client with.
//!
//! One request waits at a time, for ten minutes, under a random id compared in constant time. Only a page
//! of this core's own origin can start one, the answer must go to the request's registered redirect, and
//! the browser reads it once.

use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use axum::extract::{Path, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use krnl_core::{AppError, AppResult};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::sync::{Mutex, MutexGuard};
use url::Url;

use crate::functions::js::js_len;
use crate::functions::keys::new_secret;
use crate::functions::mcp_config::{known_scopes, valid_redirect};
use crate::functions::mcp_oauth::{consent, is_secret};
use crate::native_auth::refusal;
use crate::rpc::ActionCtx;
use crate::App;

pub(crate) const PATH: &str = "/api/native/mcp-handoff";
/// As long as a connect page keeps a request it is sent back with (hub/src/agents/mcpRequest.ts).
const LIFE: Duration = Duration::from_secs(600);
/// The request's search, written as JSON.
const START_BODY: usize = 32 * 1024;
const DONE_BODY: usize = 4096;
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);
// A navigation or a cross-origin no-CORS fetch cannot send this header. In particular, neither
// can consume an answer by navigating to a polling URL.
const POLL_HEADER: &str = "x-krnl-mcp-poll";

const NO_SHELL: &str = "Open this request in the KRNL OS app. This copy of KRNL OS has no window to show it in.";
const NO_WINDOW: &str = "Open KRNL OS, then start the connection again from your MCP client.";
const INVALID: &str = "This connection request is invalid. Start the connection again from your MCP client.";
const GONE: &str = "This request has ended. Start the connection again from your MCP client.";

/// How the shell shows one of this core's pages, named by its relative URL, in the app's window,
/// brought to the front. False when it has no window to show it in.
type Opened = Pin<Box<dyn Future<Output = bool> + Send>>;
type Opener = dyn Fn(String) -> Opened + Send + Sync;

struct Pending {
    /// The browser's capability. It never appears in desktop navigation.
    id: String,
    /// Binds the app's page to this request. Reading it still requires the launch token.
    review: String,
    search: String,
    args: Map<String, Value>,
    state: Option<String>,
    started: Instant,
    wall: SystemTime,
    /// The address the person's answer sends the browser to, once they have answered.
    outcome: Option<String>,
}

impl Pending {
    /// Both clocks must agree it is fresh: the monotonic one may stop while the computer sleeps, and the
    /// wall clock may move back.
    fn expired(&self) -> bool {
        self.started.elapsed() >= LIFE || !SystemTime::now().duration_since(self.wall).is_ok_and(|d| d < LIFE)
    }

    fn is(&self, id: &str) -> bool {
        bool::from(subtle::ConstantTimeEq::ct_eq(id.as_bytes(), self.id.as_bytes()))
    }
}

#[derive(Default)]
pub(crate) struct Handoff {
    opener: Option<Box<Opener>>,
    pending: Mutex<Option<Pending>>,
}

impl Handoff {
    pub(crate) fn install<F: Future<Output = bool> + Send + 'static>(
        &mut self,
        opener: impl Fn(String) -> F + Send + Sync + 'static,
    ) {
        self.opener = Some(Box::new(move |path| Box::pin(opener(path))));
        *self.pending.get_mut() = None;
    }

    async fn slot(&self) -> MutexGuard<'_, Option<Pending>> {
        let mut slot = self.pending.lock().await;
        forget_expired(&mut slot);
        slot
    }
}

fn forget_expired(slot: &mut Option<Pending>) {
    if slot.as_ref().is_some_and(Pending::expired) {
        *slot = None;
    }
}

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new()
        .route(PATH, post(start).get(current))
        .route(&format!("{PATH}/{{id}}"), get(state))
        .route(&format!("{PATH}/{{id}}/done"), post(done))
}

// TS: hub/src/agents/mcpRequest.ts:14-49 parseMcpAuthorizationRequest
fn parse_request(search: &str) -> Option<(Map<String, Value>, Option<String>)> {
    if js_len(search) > 8192 {
        return None;
    }
    let query = search.strip_prefix('?').unwrap_or(search);
    let pairs: Vec<_> = url::form_urlencoded::parse(query.as_bytes()).collect();
    let mut keys = BTreeSet::new();
    if !pairs.iter().all(|(key, _)| keys.insert(key.as_ref())) {
        return None;
    }
    let param = |name: &str| pairs.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_ref());
    let client_id = param("client_id").unwrap_or_default();
    let redirect = param("redirect_uri").unwrap_or_default();
    let challenge = param("code_challenge").unwrap_or_default();
    let scope = param("scope").unwrap_or("read");
    let state = param("state");
    if !is_secret(client_id, "atlas_client_")
        || !valid_redirect(redirect)
        || !is_secret(challenge, "")
        || param("response_type") != Some("code")
        || param("code_challenge_method") != Some("S256")
        || known_scopes(Some(scope)).is_none()
        || state.is_some_and(|state| js_len(state) > 1024)
    {
        return None;
    }
    let resource = param("resource").unwrap_or_default();
    if !resource.is_empty() {
        let url = Url::parse(resource).ok()?;
        if !valid_redirect(resource)
            || url.path().trim_end_matches('/') != "/api/mcp"
            || url.query().is_some_and(|q| !q.is_empty())
        {
            return None;
        }
    }
    let Value::Object(args) = json!({
        "clientId": client_id,
        "redirectUri": redirect,
        "resource": resource,
        "challenge": challenge,
        "responseType": "code",
        "challengeMethod": "S256",
        "requestedScope": scope,
    }) else {
        unreachable!()
    };
    Some((args, state.map(str::to_owned)))
}

// TS: hub/src/agents/mcpRequest.ts:79-96 mcpCallback
fn callback(redirect: &str, state: Option<&str>, code: Option<&str>, issuer: &str) -> AppResult<String> {
    let mut url = Url::parse(redirect).map_err(|_| AppError::app("bad_request", INVALID))?;
    let fixed: Vec<_> = url
        .query_pairs()
        .into_owned()
        .filter(|(key, _)| !matches!(key.as_str(), "code" | "error" | "state" | "iss"))
        .collect();
    {
        let mut query = url.query_pairs_mut();
        query.clear().extend_pairs(fixed);
        query.append_pair(if code.is_some() { "code" } else { "error" }, code.unwrap_or("access_denied"));
        if let Some(state) = state {
            query.append_pair("state", state);
        }
        query.append_pair("iss", issuer);
    }
    Ok(url.into())
}

fn check_origin(app: &App, headers: &HeaderMap, required: bool) -> Result<(), &'static str> {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let origin = origins.next();
    let own = app.mcp.origin()?;
    let authority = own.split_once("://").map(|(_, authority)| authority);
    let host = headers.get(header::HOST).and_then(|value| value.to_str().ok());
    let trusted = match origin {
        Some(origin) => origin == own.as_str() && origins.next().is_none(),
        None => !required,
    };
    if trusted && authority == host && headers.get_all("sec-fetch-site").iter().all(|site| site == "same-origin") {
        Ok(())
    } else {
        Err("Open this request from the page KRNL OS showed you.")
    }
}

fn origin_refusal(app: &App, headers: &HeaderMap, required: bool) -> Option<Response> {
    check_origin(app, headers, required).err().map(|message| refusal(StatusCode::FORBIDDEN, "forbidden", message))
}

fn is_json(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|c| c.to_str().ok())
        .is_some_and(|c| c.split(';').next().unwrap_or_default().trim().eq_ignore_ascii_case("application/json"))
}

fn is_json_object(body: &[u8]) -> bool {
    body.iter().copied().find(|b| !b.is_ascii_whitespace()) == Some(b'{')
}

/// The refusal for a caller that is not the app's own window (its launch token, as the person this app is
/// for), or None for the window.
fn not_window(app: &App, headers: &HeaderMap) -> Option<Response> {
    if !crate::authorized(app, headers) {
        return Some(refusal(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "Authenticate with this app's launch token.",
        ));
    }
    // Only the App's own person, as for OS authentication (native_auth.rs).
    if headers.contains_key(crate::PERSON) {
        return Some(refusal(StatusCode::FORBIDDEN, "forbidden", "Use this native profile's own window."));
    }
    None
}

fn gone() -> Response {
    crate::json_answer(StatusCode::NOT_FOUND, json!({ "state": "gone" }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    search: String,
}

/// POST, from the connect page in a browser, unauthenticated: show this request in the app's window.
async fn start(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Some(refused) = origin_refusal(&app, req.headers(), true) {
        return refused;
    }
    if !is_json(req.headers()) {
        return refusal(StatusCode::UNSUPPORTED_MEDIA_TYPE, "bad_request", "Send the request as JSON.");
    }
    if app.mcp_handoff.opener.is_none() {
        return refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable", NO_SHELL);
    }
    let Ok(body) = axum::body::to_bytes(req.into_body(), START_BODY).await else {
        return refusal(StatusCode::PAYLOAD_TOO_LARGE, "bad_request", INVALID);
    };
    if !is_json_object(&body) {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", INVALID);
    }
    let Ok(Start { search }) = serde_json::from_slice(&body) else {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", INVALID);
    };
    let Some((args, state)) = parse_request(&search) else {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", INVALID);
    };
    let id = new_secret("");
    let review = new_secret("");
    {
        let mut slot = app.mcp_handoff.slot().await;
        if slot.is_some() {
            return refusal(StatusCode::CONFLICT, "busy", "Finish the connection already open in KRNL OS first.");
        }
        *slot = Some(Pending {
            id: id.clone(),
            review: review.clone(),
            search,
            args,
            state,
            started: Instant::now(),
            wall: SystemTime::now(),
            outcome: None,
        });
    }
    // The fragment carries a separate review ID so desktop navigation cannot log the browser's
    // polling capability. Finish opening or clear the slot even if the browser leaves.
    let opening_id = id.clone();
    let opened = tokio::spawn(async move {
        let opener = app.mcp_handoff.opener.as_deref().expect("checked before reserving");
        if matches!(
            tokio::time::timeout(OPEN_TIMEOUT, opener(format!("/connect/mcp#review-mcp={review}"))).await,
            Ok(true)
        ) {
            return true;
        }
        let mut slot = app.mcp_handoff.slot().await;
        if slot.as_ref().is_some_and(|p| p.is(&opening_id) && p.outcome.is_none()) {
            *slot = None;
        }
        false
    });
    if opened.await.unwrap_or(false) {
        crate::json_answer(StatusCode::OK, json!({ "ok": true, "id": id }))
    } else {
        refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable", NO_WINDOW)
    }
}

/// GET, from the connect page in a browser, unauthenticated: whether the person has answered. The answer
/// is given once, and the request is forgotten then.
async fn state(State(app): State<Arc<App>>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    if let Some(refused) = origin_refusal(&app, &headers, false) {
        return refused;
    }
    if headers.get(POLL_HEADER).is_none_or(|value| value != "1") {
        return gone();
    }
    let mut slot = app.mcp_handoff.slot().await;
    let Some(pending) = slot.as_ref().filter(|p| p.is(&id)) else { return gone() };
    let Some(to) = pending.outcome.clone() else {
        return crate::json_answer(StatusCode::OK, json!({ "state": "waiting" }));
    };
    *slot = None;
    crate::json_answer(StatusCode::OK, json!({ "state": "done", "to": to }))
}

/// GET, from the app's window: the request waiting for an answer, or null.
async fn current(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if let Some(refused) = not_window(&app, &headers) {
        return refused;
    }
    if let Some(refused) = origin_refusal(&app, &headers, false) {
        return refused;
    }
    let slot = app.mcp_handoff.slot().await;
    let waiting = slot.as_ref().filter(|p| p.outcome.is_none());
    crate::json_answer(
        StatusCode::OK,
        waiting.map_or(Value::Null, |p| json!({ "id": p.id, "review": p.review, "search": p.search })),
    )
}

#[derive(Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case", deny_unknown_fields)]
enum Done {
    Approve { selection: Map<String, Value> },
    Deny {},
}

/// The window answers once, using the parked OAuth details and the person's choices.
async fn done(State(app): State<Arc<App>>, Path(id): Path<String>, req: Request) -> Response {
    if let Some(refused) = not_window(&app, req.headers()).or_else(|| origin_refusal(&app, req.headers(), false)) {
        return refused;
    }
    if !is_json(req.headers()) {
        return refusal(StatusCode::UNSUPPORTED_MEDIA_TYPE, "bad_request", "Send the decision as JSON.");
    }
    let Ok(body) = axum::body::to_bytes(req.into_body(), DONE_BODY).await else {
        return refusal(StatusCode::PAYLOAD_TOO_LARGE, "bad_request", "Send the decision as JSON.");
    };
    if !is_json_object(&body) {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", "Send the decision as JSON.");
    }
    let Ok(decision) = serde_json::from_slice::<Done>(&body) else {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", "Send the decision as JSON.");
    };
    tokio::task::spawn_blocking(move || finish(&app, &id, decision)).await.unwrap_or_else(|_| finish_failed())
}

fn finish(app: &App, id: &str, decision: Done) -> Response {
    let mut slot = app.mcp_handoff.pending.blocking_lock();
    forget_expired(&mut slot);
    let Some(pending) = slot.as_mut().filter(|p| p.is(id)) else {
        return refusal(StatusCode::NOT_FOUND, "gone", GONE);
    };
    if pending.outcome.is_some() {
        return refusal(StatusCode::CONFLICT, "answered", "This request has been answered already.");
    }
    let Ok(issuer) = app.mcp.origin() else { return finish_failed() };
    let redirect = pending.args["redirectUri"].as_str().expect("validated redirect");
    let state = pending.state.as_deref();
    let outcome = match decision {
        Done::Deny {} => callback(redirect, state, None, &issuer),
        Done::Approve { mut selection } => {
            if pending.args.keys().any(|key| selection.contains_key(key)) {
                return refusal(StatusCode::BAD_REQUEST, "bad_request", "Send only the workspace and access choices.");
            }
            selection.extend(pending.args.clone());
            // The slot is held through the consent transaction and publication of the reply. If the
            // request expires while consent is running, an error rolls back the transaction.
            ActionCtx::new(app, Some(&app.identity)).mutation(|ctx, w| {
                if pending.expired() {
                    return Err(AppError::app("gone", GONE));
                }
                let reply = consent(ctx, w, Value::Object(selection))?;
                let code = reply["code"].as_str().ok_or_else(|| anyhow::anyhow!("missing MCP authorisation code"))?;
                let to = callback(redirect, state, Some(code), &issuer)?;
                if pending.expired() {
                    return Err(AppError::app("gone", GONE));
                }
                Ok(to)
            })
        }
    };
    match outcome {
        Ok(to) => {
            pending.outcome = Some(to);
            crate::json_answer(StatusCode::OK, json!({ "ok": true }))
        }
        Err(AppError::App { code: "gone", .. }) => refusal(StatusCode::NOT_FOUND, "gone", GONE),
        Err(AppError::App { code, message }) => refusal(StatusCode::BAD_REQUEST, code, &message),
        Err(AppError::Unauthenticated) => {
            refusal(StatusCode::UNAUTHORIZED, "unauthenticated", "Sign in to review access.")
        }
        Err(AppError::BadArgs(_)) => refusal(StatusCode::BAD_REQUEST, "bad_request", "Choose a workspace and access."),
        Err(_) => finish_failed(),
    }
}

fn finish_failed() -> Response {
    tracing::warn!("could not complete MCP connection review");
    refusal(StatusCode::INTERNAL_SERVER_ERROR, "unavailable", "KRNL OS could not finish this connection. Try again.")
}

#[cfg(test)]
mod tests;
