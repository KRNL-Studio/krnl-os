//! A dev mode connection a browser hands to the app's own window (docs/devmode.md, The local app). The dev
//! mode frame on a site opens `/connect/devmode` in the person's browser. That browser has no launch token
//! and must never get one, so it cannot approve anything. The page there asks the core to show the request
//! in the app's window, where the person is signed in, and waits. Approving there makes the browser's dev
//! mode token for that site and address (`devmode:connect`, as the app's person), which the waiting page
//! collects once and gives to the frame that opened it.
//!
//! It is the MCP hand-off's pattern (the parent module), and shares its checks: one request waits at a
//! time, for ten minutes; the browser polls with its own capability, compared in constant time, which never
//! appears in the window's address; only the app's window, with the launch token, reads or answers the
//! request. An answer can be read again for a minute, so a lost reply does not lose it, and is then
//! forgotten. The popup only starts a request for the frame that opened it (hub/src/devmode/ConnectDevmode.tsx),
//! but the core cannot tell, so the person's approval in the window is the gate, as for MCP.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, Table};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{Mutex, MutexGuard, Semaphore};
use url::Url;

use super::{gone, is_json, is_json_object, matches_poll, not_window, origin_refusal, Lifetime, Opener};
use crate::functions::devmode::{connect, connect_info};
use crate::functions::keys::new_secret;
use crate::functions::mcp_oauth::is_secret;
use crate::native_auth::refusal;
use crate::rpc::ActionCtx;
use crate::App;

pub(crate) const PATH: &str = "/api/native/devmode-handoff";
/// As long as the approval popup keeps a request through sign-in (hub/src/devmode/connectRequest.ts).
const LIFE: Duration = Duration::from_secs(600);
/// How long an answer waits for the browser that asked. It polls every second.
const DELIVERY: Duration = Duration::from_secs(60);
const BODY: usize = 4096;
const BODY_TIMEOUT: Duration = Duration::from_secs(5);
/// Unauthenticated starts read their body and check the site at most this many at a time, as for MCP.
const START_READS: usize = 4;
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_COMPLETED: usize = 16;
// As for MCP: a header, which navigation and cross-origin no-CORS fetches cannot send.
pub(crate) const POLL_HEADER: &str = "x-krnl-devmode-poll";

const NO_SHELL: &str = "This KRNL OS has no app window to approve dev mode in. Sign in here instead.";
const NO_WINDOW: &str = "Open KRNL OS, then press Connect on the site again.";
const INVALID: &str = "This request is not valid. Open dev mode on the site again and press Connect.";
const GONE: &str = "This request has ended. Press Connect on the site again.";

struct Pending {
    /// The browser's capability. It never appears in desktop navigation.
    id: String,
    /// Binds the window's page to this request. Reading it still requires the launch token.
    review: String,
    site: String,
    origin: String,
    lifetime: Lifetime,
}

enum Answer {
    /// The browser's dev mode token for the site and address it asked about.
    Token(String),
    Denied,
}

struct Completed {
    id: String,
    review: String,
    answer: Answer,
    lifetime: Lifetime,
}

#[derive(Default)]
struct Requests {
    waiting: Option<Pending>,
    completed: Vec<Completed>,
}

impl Requests {
    fn forget_expired(&mut self) {
        if self.waiting.as_ref().is_some_and(|p| p.lifetime.expired()) {
            self.waiting = None;
        }
        self.completed.retain(|c| !c.lifetime.expired());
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
    /// Whether the app's window is there to approve a request in.
    pub(crate) fn has_window(&self) -> bool {
        self.opener.is_some()
    }

    pub(crate) fn install<F: std::future::Future<Output = bool> + Send + 'static>(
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
        .route(&format!("{PATH}/{{review}}/done"), post(done))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    site: String,
    origin: String,
}

/// The shape the frame sends (hub/src/devmode/connectRequest.ts parseDevmodeRequest): a site's id, and an
/// origin written as its own origin.
fn well_formed(start: &Start) -> bool {
    is_id_of(&start.site, Table::Sites)
        && Url::parse(&start.origin).is_ok_and(|u| u.origin().ascii_serialization() == start.origin)
}

/// What the window shows for a request, or None when the site has no such address or the app's person is
/// not in its workspace (`devmode:connectInfo`).
fn info(app: &App, site: &str, origin: &str) -> Result<Option<Value>, AppError> {
    ActionCtx::new(app, Some(&app.identity)).query(|ctx, r| {
        let shown = connect_info(ctx, r, json!({ "siteId": site, "origin": origin }))?.into_inner();
        Ok((!shown.is_null()).then_some(shown))
    })
}

/// POST, from the approval popup in a browser, unauthenticated: show this request in the app's window.
async fn start(State(app): State<Arc<App>>, req: Request) -> Response {
    // First, so a server or a core started by hand always answers the same way and the popup signs in there.
    if app.devmode_handoff.opener.is_none() {
        return refusal(StatusCode::SERVICE_UNAVAILABLE, "no_window", NO_SHELL);
    }
    if let Some(refused) = origin_refusal(&app, req.headers(), true) {
        return refused;
    }
    if !is_json(req.headers()) {
        return refusal(StatusCode::UNSUPPORTED_MEDIA_TYPE, "bad_request", "Send the request as JSON.");
    }
    let Ok(permit) = app.devmode_handoff.start_reads.clone().try_acquire_owned() else {
        return refusal(StatusCode::SERVICE_UNAVAILABLE, "busy", "Too many requests are arriving. Try again.");
    };
    let body = match tokio::time::timeout(BODY_TIMEOUT, axum::body::to_bytes(req.into_body(), BODY)).await {
        Ok(Ok(body)) => body,
        Ok(Err(_)) => return refusal(StatusCode::PAYLOAD_TOO_LARGE, "bad_request", INVALID),
        Err(_) => return refusal(StatusCode::REQUEST_TIMEOUT, "bad_request", INVALID),
    };
    let Some(asked) = is_json_object(&body).then(|| serde_json::from_slice::<Start>(&body).ok()).flatten() else {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", INVALID);
    };
    if !well_formed(&asked) {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", INVALID);
    }
    let known = {
        let app = app.clone();
        let (site, origin) = (asked.site.clone(), asked.origin.clone());
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            info(&app, &site, &origin)
        })
        .await
    };
    match known {
        Ok(Ok(Some(_))) => {}
        Ok(Ok(None)) => return refusal(StatusCode::BAD_REQUEST, "bad_request", INVALID),
        _ => return failed(),
    }
    let id = new_secret("");
    let review = new_secret("");
    {
        let mut slot = app.devmode_handoff.slot().await;
        if slot.waiting.is_some() {
            return refusal(StatusCode::CONFLICT, "busy", "Finish the dev mode request already open in KRNL OS first.");
        }
        if slot.completed.len() == MAX_COMPLETED {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "busy",
                "Recent requests are still being answered. Try again shortly.",
            );
        }
        slot.waiting = Some(Pending {
            id: id.clone(),
            review: review.clone(),
            site: asked.site,
            origin: asked.origin,
            lifetime: Lifetime::new(LIFE),
        });
    }
    // The fragment carries the review ID, never the browser's capability. Finish opening, or clear the
    // slot, even if the browser leaves.
    let opened = tokio::spawn(async move {
        let opener = app.devmode_handoff.opener.as_deref().expect("checked before reserving");
        let path = format!("/connect/devmode#review-devmode={review}");
        if matches!(tokio::time::timeout(OPEN_TIMEOUT, opener(path)).await, Ok(true)) {
            return true;
        }
        let mut slot = app.devmode_handoff.slot().await;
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

/// GET, from the browser: waiting, then the answer, which the same capability can read until its delivery
/// window ends.
async fn state(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if let Some(refused) = origin_refusal(&app, &headers, false) {
        return refused;
    }
    let mut secrets = headers.get_all(POLL_HEADER).iter();
    let Some(id) = secrets.next().and_then(|v| v.to_str().ok()).filter(|v| is_secret(v, "")) else { return gone() };
    if secrets.next().is_some() {
        return gone();
    }
    let slot = app.devmode_handoff.slot().await;
    if slot.waiting.as_ref().is_some_and(|p| matches_poll(&p.id, id)) {
        return crate::json_answer(StatusCode::OK, json!({ "state": "waiting" }));
    }
    match slot.completed.iter().find(|c| matches_poll(&c.id, id)).map(|c| &c.answer) {
        Some(Answer::Token(token)) => crate::json_answer(StatusCode::OK, json!({ "state": "done", "token": token })),
        Some(Answer::Denied) => crate::json_answer(StatusCode::OK, json!({ "state": "denied" })),
        None => gone(),
    }
}

/// GET, from the app's window: the request waiting for an answer, or null.
async fn current(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if let Some(refused) = not_window(&app, &headers).or_else(|| origin_refusal(&app, &headers, false)) {
        return refused;
    }
    let slot = app.devmode_handoff.slot().await;
    crate::json_answer(
        StatusCode::OK,
        slot.waiting
            .as_ref()
            .map_or(Value::Null, |p| json!({ "review": p.review, "site": p.site, "origin": p.origin })),
    )
}

#[derive(Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case", deny_unknown_fields)]
enum Done {
    Approve {},
    Deny {},
}

/// POST, from the app's window, once: approve, which makes the token as the app's person, or deny.
async fn done(State(app): State<Arc<App>>, Path(review): Path<String>, req: Request) -> Response {
    if let Some(refused) = not_window(&app, req.headers()).or_else(|| origin_refusal(&app, req.headers(), false)) {
        return refused;
    }
    if !is_json(req.headers()) {
        return refusal(StatusCode::UNSUPPORTED_MEDIA_TYPE, "bad_request", "Send the decision as JSON.");
    }
    let Ok(body) = axum::body::to_bytes(req.into_body(), BODY).await else {
        return refusal(StatusCode::PAYLOAD_TOO_LARGE, "bad_request", "Send the decision as JSON.");
    };
    let Some(decision) = is_json_object(&body).then(|| serde_json::from_slice::<Done>(&body).ok()).flatten() else {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", "Send the decision as JSON.");
    };
    tokio::task::spawn_blocking(move || finish(&app, &review, decision, |p| p.lifetime.expired()))
        .await
        .unwrap_or_else(|_| failed())
}

/// `expired` is the request's clock, which tests pin.
fn finish(app: &App, review: &str, decision: Done, expired: impl Fn(&Pending) -> bool) -> Response {
    let mut slot = app.devmode_handoff.requests.blocking_lock();
    slot.forget_expired();
    if slot.completed.iter().any(|c| c.review == review) {
        return refusal(StatusCode::CONFLICT, "answered", "This request has been answered already.");
    }
    let Some(pending) = slot.waiting.as_ref().filter(|p| p.review == review) else {
        return refusal(StatusCode::NOT_FOUND, "gone", GONE);
    };
    let answer = match decision {
        Done::Deny {} => Answer::Denied,
        Done::Approve {} => {
            // The slot is held while the token is made, so the request cannot be answered twice meanwhile.
            // A request that ends first fails the transaction, so no connection is left that nobody holds.
            // A refusal (no edit access, too many connections) leaves it waiting: the window says why, and
            // the person can still cancel.
            let ended = || AppError::app("gone", GONE);
            let made = ActionCtx::new(app, Some(&app.identity)).mutation(|ctx, w| {
                if expired(pending) {
                    return Err(ended());
                }
                let token = connect(ctx, w, json!({ "siteId": pending.site, "origin": pending.origin }))?;
                match token {
                    Value::String(token) if !expired(pending) => Ok(token),
                    Value::String(_) => Err(ended()),
                    _ => Err(anyhow::anyhow!("devmode:connect gave no token").into()),
                }
            });
            match made {
                Ok(token) => Answer::Token(token),
                Err(AppError::App { code: "gone", .. }) => {
                    slot.waiting = None;
                    return refusal(StatusCode::NOT_FOUND, "gone", GONE);
                }
                Err(AppError::App { code, message }) => return refusal(StatusCode::BAD_REQUEST, code, &message),
                Err(_) => return failed(),
            }
        }
    };
    let Pending { id, review, .. } = slot.waiting.take().expect("locked request");
    slot.completed.push(Completed { id, review, answer, lifetime: Lifetime::new(DELIVERY) });
    crate::json_answer(StatusCode::OK, json!({ "ok": true }))
}

fn failed() -> Response {
    tracing::warn!("could not complete a dev mode connection review");
    refusal(StatusCode::INTERNAL_SERVER_ERROR, "unavailable", "KRNL OS could not finish this request. Try again.")
}

#[cfg(test)]
mod tests;
