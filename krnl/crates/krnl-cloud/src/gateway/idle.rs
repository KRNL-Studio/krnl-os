//! Whether a request is somebody using the workspace, and what it gets while the workspace is asleep.
use super::*;
use crate::provisioning::sleep::InUse;
use axum::body::{to_bytes, Body};
use std::time::Duration;

/// The app sends this with what its timers ask for while nobody is at the window (hub/src/lib/attention.ts).
const BACKGROUND: &str = "x-krnl-background";
/// Tells the app and the opening page that the workspace is asleep or waking, not broken.
pub(crate) const ASLEEP: &str = "x-krnl-asleep";
/// A paired computer and an open AI session each say hello every few minutes, for as long as they are on.
const HELLOS: [&str; 2] = ["runner_poll", "heartbeat"];
const HELLO_BYTES: usize = 8 * 1024;

/// A timer's request, by its headers and address. Live updates are one: a tab nobody looks at keeps its socket
/// open, and without a socket it posts its presence instead.
fn is_timer(req: &Request) -> bool {
    let path = req.uri().path();
    req.headers().contains_key(BACKGROUND)
        || is_health(req)
        || path == "/api/realtime-token"
        || path.starts_with("/realtime/")
}

fn is_health(req: &Request) -> bool {
    matches!(req.uri().path().trim_end_matches('/'), "/healthz" | "/api/health")
}

/// An agent call names its action in its body, so read a small one.
async fn is_hello(req: Request) -> crate::HttpResult<(Request, bool)> {
    let length = one(req.headers(), "content-length").and_then(|length| length.parse::<usize>().ok());
    if req.uri().path() != "/api/agent" || length.is_none_or(|length| length > HELLO_BYTES) {
        return Ok((req, false));
    }
    #[derive(serde::Deserialize)]
    struct Call {
        action: String,
    }
    let (parts, body) = req.into_parts();
    let bytes = tokio::time::timeout(Duration::from_secs(10), to_bytes(body, HELLO_BYTES))
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let hello = serde_json::from_slice::<Call>(&bytes).is_ok_and(|call| HELLOS.contains(&call.action.as_str()));
    Ok((Request::from_parts(parts, Body::from(bytes)), hello))
}

/// Hold a person's request until the workspace is awake. A timer's request neither wakes it nor counts as use.
pub(super) async fn awake(
    state: &Dashboard,
    target: &Target,
    req: Request,
    using: Option<InUse>,
    html: bool,
) -> std::result::Result<(Request, Option<InUse>), Response> {
    let Some(using) = using else { return Ok((req, None)) };
    let (req, hello) = if (using.sleeps(&state.trials) || using.asleep) && !is_timer(&req) {
        is_hello(req).await.map_err(IntoResponse::into_response)?
    } else {
        (req, false)
    };
    let asleep = using.asleep;
    if hello || is_timer(&req) {
        using.ignore();
        return match asleep {
            false => Ok((req, None)),
            true if is_health(&req) => Err(resting()),
            true => Err(waking(60)),
        };
    }
    if asleep {
        let worker = state.provisioning.as_ref().expect("a use is counted by the worker");
        // Whoever opens a page sees one at once. It asks again, and that request waits here for the workspace.
        if html && worker.power.wakes_well(&target.id) {
            let (worker, db, id) = (worker.clone(), state.db.clone(), target.id.clone());
            tokio::spawn(async move { worker.wake(&db, &id).await });
            return Err(crate::ui::waking(&state.origin, false));
        }
        if !worker.wake(&state.db, &target.id).await {
            return Err(if html { crate::ui::waking(&state.origin, true) } else { waking(5) });
        }
    }
    Ok((req, Some(using)))
}

/// A sleeping workspace is well: whoever uses it gets an answer. The desktop app asks this before it opens one.
fn resting() -> Response {
    let headers = [(header::CACHE_CONTROL.as_str(), "no-store"), (ASLEEP, "1")];
    let version = env!("CARGO_PKG_VERSION");
    (headers, axum::Json(serde_json::json!({"ok": true, "ready": true, "asleep": true, "version": version})))
        .into_response()
}

/// Nothing was sent to the workspace, so any request may be repeated.
pub(crate) fn waking(retry_after: u32) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [
            (header::RETRY_AFTER, HeaderValue::from(retry_after)),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (header::HeaderName::from_static(ASLEEP), HeaderValue::from_static("1")),
        ],
        axum::Json(serde_json::json!({"error": {
            "code": "waking", "message": "The workspace was asleep and is waking. Try again in a few seconds."
        }})),
    )
        .into_response()
}
