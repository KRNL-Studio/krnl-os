//! Native OS proof, separate from hosted account sign-in. There is no hosted counterpart to this
//! route. Only the ten-minute freshness and the `reauth` refusal come from hub/convex/lib/signIns.ts.
//! Proof is private to one App, never stored, exported, imported or refreshed by ordinary reads.

use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::Response;
use futures_util::FutureExt;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde_json::json;

use crate::rpc::Ctx;
use crate::App;

pub(crate) const PATH: &str = "/api/native/reauthenticate";
pub(crate) const FRESH: Duration = Duration::from_secs(600);
const CHALLENGE_LIMIT: Duration = Duration::from_secs(60);
// TS: hub/convex/lib/signIns.ts:6 SIGN_IN_AGAIN. The same words as hosted: the native dialog shows its own
// line for this refusal and offers OS authentication.
pub(crate) const REAUTH: &str = "Sign in again to confirm. Deleting needs a sign-in from the last 10 minutes.";

#[derive(Clone, Copy, Debug)]
struct Moment {
    monotonic: Duration,
    wall: SystemTime,
}

impl Moment {
    fn now() -> Result<Self, VerificationError> {
        #[cfg(test)]
        if let Some(now) = tests::sample() {
            return now;
        }
        let wall = SystemTime::now();
        Ok(Self { monotonic: continuous_time()?, wall })
    }

    // Both clocks must agree that proof is fresh. The continuous clock includes system sleep;
    // wall time also refuses observed rollback and large forward corrections.
    fn within(self, start: Self, limit: Duration) -> bool {
        self.monotonic.checked_sub(start.monotonic).is_some_and(|d| d <= limit)
            && self.wall.duration_since(start.wall).is_ok_and(|d| d <= limit)
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn continuous_time() -> Result<Duration, VerificationError> {
    // Apple CLOCK_MONOTONIC_RAW uses mach_continuous_time (including sleep). On Linux,
    // MONOTONIC_RAW excludes suspend; BOOTTIME is the suspend-inclusive clock instead.
    #[cfg(target_os = "macos")]
    let clock = nix::time::ClockId::from_raw(nix::libc::CLOCK_MONOTONIC_RAW);
    #[cfg(target_os = "linux")]
    let clock = nix::time::ClockId::CLOCK_BOOTTIME;
    let time = nix::time::clock_gettime(clock).map_err(|_| VerificationError::Unavailable)?;
    clock_duration(time.tv_sec(), time.tv_nsec())
}

#[cfg(any(test, target_os = "macos", target_os = "linux"))]
fn clock_duration(seconds: i64, nanos: i64) -> Result<Duration, VerificationError> {
    let seconds = u64::try_from(seconds).map_err(|_| VerificationError::Unavailable)?;
    let nanos = u32::try_from(nanos).ok().filter(|n| *n < 1_000_000_000).ok_or(VerificationError::Unavailable)?;
    Ok(Duration::new(seconds, nanos))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn continuous_time() -> Result<Duration, VerificationError> {
    Err(VerificationError::Unavailable)
}

/// An OS success captured at completion, not when an HTTP task eventually resumes. Only trusted
/// native Rust code may produce this value; the route accepts no proof or timestamp from a caller.
#[derive(Debug)]
pub struct Authenticated(Option<Moment>);

impl Authenticated {
    /// Call only after a fresh, interactive OS policy evaluation succeeds.
    pub fn now() -> Self {
        // A failed clock read produces an unusable receipt, never a fallback timestamp. Keeping
        // this opaque constructor infallible also preserves the native verifier's public API.
        Self(Moment::now().ok())
    }
}

/// Safe, bounded outcomes. Platform errors and OS credentials never enter HTTP responses or logs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerificationError {
    Unavailable,
    LinuxPolicyMissing,
    LinuxSessionUnavailable,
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
        let Ok(now) = Moment::now() else {
            self.cancelled.store(true, Ordering::Release);
            return Duration::ZERO;
        };
        if self.cancelled.load(Ordering::Acquire) || !now.within(self.started, self.limit) {
            self.cancelled.store(true, Ordering::Release);
            return Duration::ZERO;
        }
        let elapsed = now
            .monotonic
            .checked_sub(self.started.monotonic)
            .unwrap_or(self.limit)
            .max(now.wall.duration_since(self.started.wall).unwrap_or(self.limit));
        self.limit.saturating_sub(elapsed)
    }

    /// Check before prompting and while waiting. Late callbacks can never resurrect a challenge.
    pub fn is_cancelled(&self) -> bool {
        self.check().is_err()
    }

    /// Check liveness and report the reason when a worker observes cancellation or expiry.
    pub fn check(&self) -> Result<(), VerificationError> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(VerificationError::Cancelled);
        }
        let result = Moment::now()
            .and_then(|now| now.within(self.started, self.limit).then_some(()).ok_or(VerificationError::TimedOut));
        if result.is_err() {
            self.cancelled.store(true, Ordering::Release);
        }
        result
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
    #[cfg(test)]
    tests::after_profile_read();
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

    fn begin(&self) -> Result<Option<Pending<'_>>, VerificationError> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.pending {
            return Ok(None);
        }
        state.proof = None;
        let started = Moment::now()?;
        state.pending = true;
        Ok(Some(Pending { auth: self, challenge: Challenge { cancelled: Arc::default(), started, limit: self.limit } }))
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

/// Both deletion schedules call this with their real mutation Ctx and Read. No caller identity/time
/// or memoised viewer can grant OS freshness. Sample only after profile reads and lock acquisition.
pub(crate) fn require_recent(ctx: &Ctx<'_>, r: &Read) -> AppResult<()> {
    if ctx.app.remote_auth.is_remote() {
        let browser = ctx.browser.filter(|_| ctx.credential.is_none()).ok_or_else(reauth)?;
        return ctx
            .app
            .remote_auth
            .sessions
            .recent(browser, &ctx.identity.token_identifier)
            .then_some(())
            .ok_or_else(reauth);
    }
    require_recent_with(ctx, r, Moment::now)
}

#[cfg(test)]
fn require_recent_at(ctx: &Ctx<'_>, r: &Read, now: Moment) -> AppResult<()> {
    require_recent_with(ctx, r, || Ok(now))
}

fn require_recent_with(
    ctx: &Ctx<'_>,
    r: &Read,
    sample: impl FnOnce() -> Result<Moment, VerificationError>,
) -> AppResult<()> {
    if ctx.credential.is_some() || ctx.identity.token_identifier != ctx.app.identity.token_identifier {
        return Err(reauth());
    }
    let current = profile(ctx.app, r)?;
    let mut state = ctx.app.native_auth.state.lock().unwrap_or_else(|e| e.into_inner());
    let now = sample();
    if let Some(proof) = state.proof.as_mut() {
        if let Ok(now) = now {
            if Some(&proof.profile) == current.as_ref()
                && now.within(proof.at, FRESH)
                && now.wall >= proof.observed_wall
            {
                // Detect observed rollback too, without moving the successful authentication time.
                proof.observed_wall = now.wall;
                return Ok(());
            }
        }
    }
    // An observed expiry or profile change is final, even if the wall clock later moves back.
    state.proof = None;
    Err(reauth())
}

pub(crate) fn refusal(status: StatusCode, code: &str, message: &str) -> Response {
    crate::json_answer(status, json!({ "error": { "code": code, "message": message } }))
}

async fn read_profile(app: Arc<App>) -> Option<Profile> {
    tokio::task::spawn_blocking(move || app.store.read(|r| Ok(profile(&app, r)?))).await.ok()?.ok()?
}

pub(crate) async fn reauthenticate(State(app): State<Arc<App>>, req: Request) -> Response {
    if !crate::authorized(&app, req.headers()) {
        return refusal(StatusCode::UNAUTHORIZED, "unauthenticated", "Authenticate with this app's launch token.");
    }
    // Only the App's own person: a build that serves test people (crate::SERVES_TEST_PEOPLE) lets this
    // header past the host check, and proof would be the App's, not theirs.
    if req.headers().contains_key(crate::PERSON) {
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
    let pending = match app.native_auth.begin() {
        Ok(Some(pending)) => pending,
        Ok(None) => return refusal(StatusCode::CONFLICT, "busy", "OS authentication is already in progress."),
        Err(_) => {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "unavailable",
                "OS authentication is unavailable on this platform.",
            )
        }
    };
    let verify =
        AssertUnwindSafe(async { app.native_auth.verifier.verify(pending.challenge.clone()).await }).catch_unwind();
    let result = tokio::time::timeout(pending.challenge.remaining(), verify).await;
    let verified = match result {
        Ok(Ok(Ok(Authenticated(Some(at)))))
            if !pending.challenge.is_cancelled()
                && at.within(pending.challenge.started, app.native_auth.limit)
                && Moment::now().is_ok_and(|now| now.within(at, FRESH)) =>
        {
            at
        }
        Ok(Ok(Err(VerificationError::Unavailable))) => {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "unavailable",
                "OS authentication is unavailable on this platform.",
            );
        }
        Ok(Ok(Err(VerificationError::LinuxPolicyMissing))) => {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "linux_policy_missing",
                "The KRNL OS polkit policy is missing.",
            );
        }
        Ok(Ok(Err(VerificationError::LinuxSessionUnavailable))) => {
            return refusal(
                StatusCode::SERVICE_UNAVAILABLE,
                "linux_auth_session_unavailable",
                "System authentication is unavailable in this Linux session.",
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
    #[cfg(test)]
    tests::after_profile_read();
    if after.as_ref() != Some(&before) {
        return refusal(StatusCode::FORBIDDEN, "reauth", "The native profile changed. Authenticate again.");
    }
    // Only this live HTTP task can publish proof. Re-sample after the final profile read AND
    // mutex acquisition; a delayed read/lock must not publish an expired callback or challenge.
    let mut state = app.native_auth.state.lock().unwrap_or_else(|e| e.into_inner());
    if pending.challenge.cancelled.load(Ordering::Acquire)
        || !Moment::now().is_ok_and(|now| {
            now.within(pending.challenge.started, app.native_auth.limit) && now.within(verified, FRESH)
        })
    {
        return refusal(StatusCode::REQUEST_TIMEOUT, "reauth", "OS authentication timed out. Try again.");
    }
    state.proof = Some(Proof { profile: before, at: verified, observed_wall: verified.wall });
    drop(state);
    crate::json_answer(StatusCode::OK, json!({ "ok": true }))
}

#[cfg(test)]
mod tests;
