//! Native OS proof, separate from hosted account sign-in. There is no hosted counterpart to this
//! route. Only the ten-minute freshness and `reauth` contract come from hub/convex/lib/signIns.ts.
//! Proof is private to one App, never stored, exported, imported or refreshed by ordinary reads.

use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use futures_util::FutureExt;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde_json::json;

use crate::rpc::Ctx;
use crate::App;

const PATH: &str = "/api/native/reauthenticate";
const FRESH: Duration = Duration::from_secs(600);
const CHALLENGE_LIMIT: Duration = Duration::from_secs(60);
const REAUTH: &str = "Authenticate with your operating system again to confirm. Deleting needs OS authentication from the last 10 minutes.";

#[derive(Clone, Copy, Debug)]
struct Moment {
    monotonic: Instant,
    wall: SystemTime,
}

impl Moment {
    fn now() -> Self {
        Self { monotonic: Instant::now(), wall: SystemTime::now() }
    }

    // Instant alone excludes sleep on some platforms. Wall time alone can move backwards.
    fn within(self, start: Self, limit: Duration) -> bool {
        self.monotonic.checked_duration_since(start.monotonic).is_some_and(|d| d <= limit)
            && self.wall.duration_since(start.wall).is_ok_and(|d| d <= limit)
    }
}

/// An OS success captured at completion, not when an HTTP task eventually resumes. Only trusted
/// native Rust code may produce this value; the route accepts no proof or timestamp from a caller.
#[derive(Debug)]
pub struct Authenticated(Moment);

impl Authenticated {
    /// Call only after a fresh, interactive OS policy evaluation succeeds.
    pub fn now() -> Self {
        Self(Moment::now())
    }
}

/// Safe, bounded outcomes. Platform errors and OS credentials never enter HTTP responses or logs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerificationError {
    Unavailable,
    Cancelled,
    Failed,
    TimedOut,
}

/// Cancellation and a fixed deadline for one OS operation. A native worker must invalidate its
/// context and finish when cancelled, including if the HTTP future has been dropped.
#[derive(Clone)]
pub struct Challenge {
    cancelled: Arc<AtomicBool>,
    started: Moment,
    limit: Duration,
}

impl Challenge {
    fn remaining(&self) -> Duration {
        let now = Moment::now();
        if self.is_cancelled() {
            return Duration::ZERO;
        }
        let elapsed = now
            .monotonic
            .saturating_duration_since(self.started.monotonic)
            .max(now.wall.duration_since(self.started.wall).unwrap_or(self.limit));
        self.limit.saturating_sub(elapsed)
    }

    /// Check before prompting and while waiting. Late callbacks can never resurrect a challenge.
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire) || !Moment::now().within(self.started, self.limit)
    }
}

/// Trusted native installation only. Implementations must cancel on `Challenge::is_cancelled`,
/// serialize any retiring OS contexts, and return only a safe result across threads. No provider
/// selection is exposed to HTTP, environment variables, device credentials or test-identities.
pub trait Verifier: Send + Sync {
    fn verify(
        &self,
        challenge: Challenge,
    ) -> Pin<Box<dyn Future<Output = Result<Authenticated, VerificationError>> + Send>>;
}

struct Unavailable;
impl Verifier for Unavailable {
    fn verify(&self, _: Challenge) -> Pin<Box<dyn Future<Output = Result<Authenticated, VerificationError>> + Send>> {
        Box::pin(async { Err(VerificationError::Unavailable) })
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Profile {
    subject: String,
    binding: Doc,
    user: Doc,
}

/// Read the actual local binding, not a synced tokenIdentifier or a caller-supplied user id.
fn profile(app: &App, r: &Read) -> AppResult<Option<Profile>> {
    let subject = &app.identity.token_identifier;
    if *subject != format!("local|{}", app.store.device()) {
        return Ok(None);
    }
    let krnl_store::sign_in::Binding::Bound { user_id, .. } = krnl_store::sign_in::bound_user(r, subject)? else {
        return Ok(None);
    };
    let Some(binding) = r.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(subject))])? else {
        return Ok(None);
    };
    let Some(user) = r.get(Table::Users, &user_id)? else { return Ok(None) };
    Ok(Some(Profile { subject: subject.clone(), binding, user }))
}

struct Proof {
    profile: Profile,
    at: Moment,
    observed_wall: SystemTime,
}

#[derive(Default)]
struct StateData {
    pending: bool,
    proof: Option<Proof>,
}

pub(crate) struct NativeAuth {
    verifier: Arc<dyn Verifier>,
    state: Mutex<StateData>,
    limit: Duration,
}

impl Default for NativeAuth {
    fn default() -> Self {
        Self::with_verifier(Unavailable)
    }
}

impl NativeAuth {
    pub(crate) fn with_verifier(verifier: impl Verifier + 'static) -> Self {
        Self { verifier: Arc::new(verifier), state: Mutex::default(), limit: CHALLENGE_LIMIT }
    }

    fn begin(&self) -> Option<Pending<'_>> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.pending {
            return None;
        }
        state.proof = None;
        state.pending = true;
        Some(Pending {
            auth: self,
            challenge: Challenge { cancelled: Arc::default(), started: Moment::now(), limit: self.limit },
        })
    }
}

/// Owned by the request, never by an OS callback or a detached task. Dropping an HTTP task clears
/// the slot and cancels the worker. Providers serialize retiring contexts before any next prompt.
struct Pending<'a> {
    auth: &'a NativeAuth,
    challenge: Challenge,
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.challenge.cancelled.store(true, Ordering::Release);
        self.auth.state.lock().unwrap_or_else(|e| e.into_inner()).pending = false;
    }
}

fn reauth() -> AppError {
    AppError::app("reauth", REAUTH)
}

/// Later account_deletion::schedule and workspace_deletion::schedule must call this with their
/// real mutation Ctx and Read. No caller identity/time or memoised viewer can grant OS freshness.
#[allow(dead_code)] // Consumers are the future native account/workspace deletion schedule mutations.
pub(crate) fn require_recent(ctx: &Ctx<'_>, r: &Read) -> AppResult<()> {
    require_recent_at(ctx, r, Moment::now())
}

fn require_recent_at(ctx: &Ctx<'_>, r: &Read, now: Moment) -> AppResult<()> {
    if ctx.credential.is_some() || ctx.identity.token_identifier != ctx.app.identity.token_identifier {
        return Err(reauth());
    }
    let current = profile(ctx.app, r)?;
    let mut state = ctx.app.native_auth.state.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(proof) = state.proof.as_mut() {
        if Some(&proof.profile) == current.as_ref() && now.within(proof.at, FRESH) && now.wall >= proof.observed_wall {
            // Detect observed rollback too, without moving the successful authentication time.
            proof.observed_wall = now.wall;
            return Ok(());
        }
    }
    // An observed expiry or profile change is final, even if the wall clock later moves back.
    state.proof = None;
    Err(reauth())
}

fn refusal(status: StatusCode, code: &str, message: &str) -> Response {
    crate::json_answer(status, json!({ "error": { "code": code, "message": message } }))
}

fn origin_ok(headers: &HeaderMap) -> bool {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    let Some(origin) = origins.next() else { return true };
    origins.next().is_none()
        && origin
            .to_str()
            .ok()
            .zip(headers.get(header::HOST).and_then(|h| h.to_str().ok()))
            .is_some_and(|(origin, host)| origin == format!("http://{host}"))
}

/// Also covers the existing outer host/HEAD middleware, method refusals and extractor limits.
/// Other routes retain their existing headers and behaviour.
pub(crate) async fn no_store(req: Request, next: Next) -> Response {
    let native = req.uri().path() == PATH;
    let mut response = next.run(req).await;
    if native {
        response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

async fn read_profile(app: Arc<App>) -> Option<Profile> {
    tokio::task::spawn_blocking(move || app.store.read(|r| Ok(profile(&app, r)?))).await.ok()?.ok()?
}

pub(crate) async fn reauthenticate(State(app): State<Arc<App>>, req: Request) -> Response {
    if !crate::authorized(&app, req.headers()) {
        return refusal(StatusCode::UNAUTHORIZED, "unauthenticated", "Authenticate with this app's launch token.");
    }
    if req.headers().contains_key(crate::PERSON) || !origin_ok(req.headers()) {
        return refusal(StatusCode::FORBIDDEN, "forbidden", "Use this native profile's own window.");
    }
    let Ok(body) = axum::body::to_bytes(req.into_body(), 1024).await else {
        return refusal(StatusCode::PAYLOAD_TOO_LARGE, "bad_request", "Send only an empty JSON object.");
    };
    if !serde_json::from_slice::<serde_json::Value>(&body)
        .ok()
        .is_some_and(|v| v.as_object().is_some_and(|o| o.is_empty()))
    {
        return refusal(StatusCode::BAD_REQUEST, "bad_request", "Send only an empty JSON object.");
    }
    let Some(before) = read_profile(app.clone()).await else {
        return refusal(StatusCode::FORBIDDEN, "reauth", "Open a valid local native profile before OS authentication.");
    };
    // No store read/lock survives into the OS prompt.
    let Some(pending) = app.native_auth.begin() else {
        return refusal(StatusCode::CONFLICT, "busy", "OS authentication is already in progress.");
    };
    let verify =
        AssertUnwindSafe(async { app.native_auth.verifier.verify(pending.challenge.clone()).await }).catch_unwind();
    let result = tokio::time::timeout(pending.challenge.remaining(), verify).await;
    let verified = match result {
        Ok(Ok(Ok(verified)))
            if !pending.challenge.is_cancelled()
                && verified.0.within(pending.challenge.started, app.native_auth.limit)
                && Moment::now().within(verified.0, FRESH) =>
        {
            verified
        }
        Ok(Ok(Err(VerificationError::Unavailable))) => {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "unavailable",
                "OS authentication is unavailable on this platform.",
            );
        }
        Err(_) | Ok(Ok(Err(VerificationError::TimedOut))) => {
            return refusal(StatusCode::REQUEST_TIMEOUT, "reauth", "OS authentication timed out. Try again.");
        }
        _ => return refusal(StatusCode::FORBIDDEN, "reauth", "OS authentication did not complete. Try again."),
    };
    let Ok(after) = tokio::time::timeout(pending.challenge.remaining(), read_profile(app.clone())).await else {
        return refusal(StatusCode::REQUEST_TIMEOUT, "reauth", "OS authentication timed out. Try again.");
    };
    if after.as_ref() != Some(&before) || pending.challenge.is_cancelled() {
        return refusal(StatusCode::FORBIDDEN, "reauth", "The native profile changed. Authenticate again.");
    }
    // Only this live HTTP task can publish proof. Cancellation during either await leaves none.
    app.native_auth.state.lock().unwrap_or_else(|e| e.into_inner()).proof =
        Some(Proof { profile: before, at: verified.0, observed_wall: verified.0.wall });
    crate::json_answer(StatusCode::OK, json!({ "ok": true }))
}

#[cfg(test)]
mod tests;
