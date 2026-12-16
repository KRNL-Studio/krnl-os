//! An MCP connection request a browser hands to the app's own window. There is no hosted counterpart to
//! these routes (krnl/DECISIONS.md, 21 Nov 2026). An MCP client sends the person to `/api/mcp/authorize`
//! in their default browser, which has no launch token and must never get one. So the connect page there
//! asks the core to show the request in the app's window, where the person is signed in, and waits for
//! the answer: the address to send the browser back to the client with.
//!
//! One registered request waits at a time, for ten minutes. A browser polls with a separate capability,
//! compared in constant time. Answers can be read again until their delivery window ends.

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
use krnl_core::{AppError, AppResult, Table};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::sync::{Mutex, MutexGuard, Semaphore};
use url::Url;

use crate::functions::js::js_len;
use crate::functions::keys::new_secret;
use crate::functions::mcp_config::{known_scopes, valid_redirect};
use crate::functions::mcp_oauth::{code_for, consent, handoff_request_valid, is_secret, CODE_LIFE};
use crate::functions::now_ms;
use crate::native_auth::refusal;
use crate::rpc::ActionCtx;
use crate::App;

pub(crate) const PATH: &str = "/api/native/mcp-handoff";
/// As long as a connect page keeps a request it is sent back with (hub/src/agents/mcpRequest.ts).
const LIFE: Duration = Duration::from_secs(600);
/// The request's search, written as JSON.
const START_BODY: usize = 32 * 1024;
const DONE_BODY: usize = 4096;
const START_READS: usize = 4;
const BODY_TIMEOUT: Duration = Duration::from_secs(5);
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_COMPLETED: usize = 16;
// The browser keeps this capability in a header, which navigation and cross-origin no-CORS fetches cannot send.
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
    lifetime: Lifetime,
}

impl Pending {
    fn expired(&self) -> bool {
        self.lifetime.expired()
    }
}

struct Lifetime {
    started: Instant,
    wall: SystemTime,
    duration: Duration,
}

impl Lifetime {
    fn new(duration: Duration) -> Self {
        Self { started: Instant::now(), wall: SystemTime::now(), duration }
    }

    /// Both clocks must agree it is fresh: the monotonic one may stop while the computer sleeps, and the
    /// wall clock may move back.
    fn expired(&self) -> bool {
        self.started.elapsed() >= self.duration
            || !SystemTime::now().duration_since(self.wall).is_ok_and(|d| d < self.duration)
    }
}

fn matches_poll(secret: &str, given: &str) -> bool {
    bool::from(subtle::ConstantTimeEq::ct_eq(secret.as_bytes(), given.as_bytes()))
}

struct Delivery {
    to: String,
    code_id: Option<String>,
    lifetime: Lifetime,
}

struct Completed {
    id: String,
    review: String,
    args: Map<String, Value>,
    delivery: Delivery,
}

#[derive(Default)]
struct Requests {
    waiting: Option<Pending>,
    completed: Vec<Completed>,
}

impl Requests {
    fn forget_expired(&mut self) {
        if self.waiting.as_ref().is_some_and(Pending::expired) {
            self.waiting = None;
        }
        self.completed.retain(|p| !p.delivery.lifetime.expired());
    }
}

pub(crate) struct Handoff {
    opener: Option<Box<Opener>>,
    requests: Mutex<Requests>,
    start_reads: Arc<Semaphore>,
}

impl Default for Handoff {
    fn default() -> Self {
        Self { opener: None, requests: Mutex::default(), start_reads: Arc::new(Semaphore::new(START_READS)) }
    }
}

impl Handoff {
    pub(crate) fn install<F: Future<Output = bool> + Send + 'static>(
        &mut self,
        opener: impl Fn(String) -> F + Send + Sync + 'static,
    ) {
        self.opener = Some(Box::new(move |path| Box::pin(opener(path))));
        *self.requests.get_mut() = Requests::default();
    }

    async fn slot(&self) -> MutexGuard<'_, Requests> {
        let mut slot = self.requests.lock().await;
        slot.forget_expired();
        slot
    }
}

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new()
        .route(PATH, post(start).get(current))
        .route(&format!("{PATH}/poll"), get(state))
        .route(&format!("{PATH}/{{review}}/done"), post(done).get(collection_status))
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
    let Ok(permit) = app.mcp_handoff.start_reads.clone().try_acquire_owned() else {
        return refusal(StatusCode::SERVICE_UNAVAILABLE, "busy", "Too many requests are arriving. Try again.");
    };
    let body = match tokio::time::timeout(BODY_TIMEOUT, axum::body::to_bytes(req.into_body(), START_BODY)).await {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => return refusal(StatusCode::PAYLOAD_TOO_LARGE, "bad_request", INVALID),
        Err(_) => return refusal(StatusCode::REQUEST_TIMEOUT, "bad_request", INVALID),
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
    let validated = {
        let app = app.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            ActionCtx::new(&app, Some(&app.identity))
                .query(|_, r| handoff_request_valid(&app, r, &args))
                .map(|valid| (valid, args))
        })
        .await
    };
    let args = match validated {
        Ok(Ok((true, args))) => args,
        Ok(Ok((false, _))) => return refusal(StatusCode::BAD_REQUEST, "bad_request", INVALID),
        _ => return finish_failed(),
    };
    let id = new_secret("");
    let review = new_secret("");
    {
        let mut slot = app.mcp_handoff.slot().await;
        if slot.waiting.is_some() {
            return refusal(StatusCode::CONFLICT, "busy", "Finish the connection already open in KRNL OS first.");
        }
        if slot.completed.len() == MAX_COMPLETED {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "busy",
                "Recent connections are still being delivered. Try again shortly.",
            );
        }
        slot.waiting = Some(Pending {
            id: id.clone(),
            review: review.clone(),
            search,
            args,
            state,
            lifetime: Lifetime::new(LIFE),
        });
    }
    // The fragment carries a separate review ID so desktop navigation cannot log the browser's
    // polling capability. Finish opening or clear the slot even if the browser leaves.
    let review_path = review.clone();
    let opened = tokio::spawn(async move {
        // In a task of its own, so an opener that panics frees the slot like one that fails,
        // instead of leaving it taken, and every new start refused, for the request's lifetime.
        let shell = app.clone();
        let shown = tokio::spawn(async move {
            let opener = shell.mcp_handoff.opener.as_deref().expect("checked before reserving");
            tokio::time::timeout(OPEN_TIMEOUT, opener(format!("/connect/mcp#review-mcp={review_path}"))).await
        });
        if matches!(shown.await, Ok(Ok(true))) {
            return true;
        }
        let mut slot = app.mcp_handoff.slot().await;
        if slot.waiting.as_ref().is_some_and(|p| p.review == review) {
            slot.waiting = None;
        }
        false
    });
    if opened.await.unwrap_or(false) {
        crate::json_answer(StatusCode::OK, json!({ "ok": true, "id": id }))
    } else {
        refusal(StatusCode::SERVICE_UNAVAILABLE, "unavailable", NO_WINDOW)
    }
}

/// GET, from the browser: the same answer can be read until its delivery window ends.
async fn state(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if let Some(refused) = origin_refusal(&app, &headers, false) {
        return refused;
    }
    let mut secrets = headers.get_all(POLL_HEADER).iter();
    let Some(id) = secrets.next().and_then(|v| v.to_str().ok()).filter(|v| is_secret(v, "")) else { return gone() };
    if secrets.next().is_some() {
        return gone();
    }
    {
        let slot = app.mcp_handoff.slot().await;
        if slot.waiting.as_ref().is_some_and(|p| matches_poll(&p.id, id)) {
            return crate::json_answer(StatusCode::OK, json!({ "state": "waiting" }));
        }
        if !slot.completed.iter().any(|p| matches_poll(&p.id, id)) {
            return gone();
        }
    }
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || deliver(&app, &id)).await.unwrap_or_else(|_| finish_failed())
}

fn deliver(app: &App, id: &str) -> Response {
    let mut slot = app.mcp_handoff.requests.blocking_lock();
    slot.forget_expired();
    let Some(i) = slot.completed.iter().position(|p| matches_poll(&p.id, id)) else { return gone() };
    let answer = &slot.completed[i];
    // Check the live registration on each delivery too. It may have changed after the person answered.
    let response = ActionCtx::new(app, Some(&app.identity)).query(|_, r| {
        if !handoff_request_valid(app, r, &answer.args)? || answer.delivery.lifetime.expired() {
            return Ok(None);
        }
        Ok(Some(crate::json_answer(StatusCode::OK, json!({ "state": "done", "to": answer.delivery.to }))))
    });
    match response {
        Ok(Some(response)) => response,
        Ok(None) => {
            slot.completed.swap_remove(i);
            gone()
        }
        Err(_) => finish_failed(),
    }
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
    crate::json_answer(
        StatusCode::OK,
        slot.waiting.as_ref().map_or(Value::Null, |p| json!({ "review": p.review, "search": p.search })),
    )
}

#[derive(Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case", deny_unknown_fields)]
enum Done {
    Approve { selection: Map<String, Value> },
    Deny {},
    Discard {},
}

/// The window answers once, using the parked OAuth details and the person's choices.
async fn done(State(app): State<Arc<App>>, Path(review): Path<String>, req: Request) -> Response {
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
    tokio::task::spawn_blocking(move || finish(&app, &review, decision, Pending::expired))
        .await
        .unwrap_or_else(|_| finish_failed())
}

fn finish(app: &App, review: &str, decision: Done, expired: impl Fn(&Pending) -> bool) -> Response {
    let mut slot = app.mcp_handoff.requests.blocking_lock();
    slot.forget_expired();
    if slot.completed.iter().any(|p| p.review == review) {
        return refusal(StatusCode::CONFLICT, "answered", "This request has been answered already.");
    }
    let Some(pending) = slot.waiting.as_ref().filter(|p| p.review == review) else {
        return refusal(StatusCode::NOT_FOUND, "gone", GONE);
    };
    if matches!(decision, Done::Discard {}) {
        slot.waiting = None;
        return crate::json_answer(StatusCode::OK, json!({ "ok": true }));
    }
    let Ok(issuer) = app.mcp.origin() else { return finish_failed() };
    let redirect = pending.args["redirectUri"].as_str().expect("validated redirect");
    let state = pending.state.as_deref();
    let action = ActionCtx::new(app, Some(&app.identity));
    let ended = || AppError::app("gone", GONE);
    let outcome = match decision {
        Done::Discard {} => unreachable!(),
        Done::Deny {} => action.query(|_, r| {
            if !handoff_request_valid(app, r, &pending.args)? || expired(pending) {
                return Err(ended());
            }
            let to = callback(redirect, state, None, &issuer)?;
            Ok(Delivery { to, code_id: None, lifetime: Lifetime::new(CODE_LIFE) })
        }),
        Done::Approve { mut selection } => {
            if pending.args.keys().any(|key| selection.contains_key(key)) {
                return refusal(StatusCode::BAD_REQUEST, "bad_request", "Send only the workspace and access choices.");
            }
            selection.extend(pending.args.clone());
            // The slot is held through the consent transaction and publication of the reply. If the
            // request expires while consent is running, an error rolls back the transaction.
            action.mutation(|ctx, w| {
                if expired(pending) || !handoff_request_valid(app, w, &pending.args)? {
                    return Err(ended());
                }
                let reply = consent(ctx, w, Value::Object(selection))?;
                let code = reply["code"].as_str().ok_or_else(|| anyhow::anyhow!("missing MCP authorisation code"))?;
                let to = callback(redirect, state, Some(code), &issuer)?;
                let row = code_for(w, code)?.ok_or_else(|| anyhow::anyhow!("missing MCP authorisation code row"))?;
                let code_id = crate::functions::str_of(&row, "_id").to_owned();
                let until = row["expiresAt"].as_f64().ok_or_else(|| anyhow::anyhow!("missing MCP code expiry"))?;
                let remaining = (until - now_ms()).clamp(0.0, CODE_LIFE.as_millis() as f64);
                let lifetime = Lifetime::new(Duration::from_millis(remaining as u64));
                if expired(pending) || lifetime.expired() {
                    return Err(ended());
                }
                Ok(Delivery { to, code_id: Some(code_id), lifetime })
            })
        }
    };
    match outcome {
        Ok(delivery) => {
            let Pending { id, review, args, .. } = slot.waiting.take().expect("locked request");
            slot.completed.push(Completed { id, review, args, delivery });
            crate::json_answer(StatusCode::OK, json!({ "ok": true }))
        }
        Err(AppError::App { code: "gone", .. }) => {
            slot.waiting = None;
            refusal(StatusCode::NOT_FOUND, "gone", GONE)
        }
        Err(AppError::App { code, message }) => refusal(StatusCode::BAD_REQUEST, code, &message),
        Err(AppError::Unauthenticated) => {
            refusal(StatusCode::UNAUTHORIZED, "unauthenticated", "Sign in to review access.")
        }
        Err(AppError::BadArgs(_)) => refusal(StatusCode::BAD_REQUEST, "bad_request", "Choose a workspace and access."),
        Err(_) => finish_failed(),
    }
}

/// The app has its approval already. A successful code exchange confirms that the client collected it.
async fn collection_status(State(app): State<Arc<App>>, Path(review): Path<String>, headers: HeaderMap) -> Response {
    if let Some(refused) = not_window(&app, &headers).or_else(|| origin_refusal(&app, &headers, false)) {
        return refused;
    }
    let code_id = app
        .mcp_handoff
        .slot()
        .await
        .completed
        .iter()
        .find(|p| p.review == review)
        .and_then(|p| p.delivery.code_id.clone());
    let Some(code_id) = code_id else { return gone() };
    tokio::task::spawn_blocking(move || match app.store.read(|r| r.get(Table::McpCodes, &code_id)) {
        Ok(Some(code)) => {
            let state = if code.contains_key("usedAt") { "connected" } else { "approved" };
            crate::json_answer(StatusCode::OK, json!({ "state": state }))
        }
        Ok(None) => gone(),
        Err(_) => finish_failed(),
    })
    .await
    .unwrap_or_else(|_| finish_failed())
}

fn finish_failed() -> Response {
    tracing::warn!("could not complete MCP connection review");
    refusal(StatusCode::INTERNAL_SERVER_ERROR, "unavailable", "KRNL OS could not finish this connection. Try again.")
}

/// The same hand-off for a dev mode connection.
pub(crate) mod devmode;

#[cfg(test)]
mod tests;
