//! How errors reach `record` (KOB-39). A port of hub/server/clientErrors.ts: the endpoint the page's
//! error boundaries send to, and the hook that reports an RPC call which failed with a server error.
//! Reporting never gets in the way: whatever goes wrong here is logged and dropped.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use krnl_core::AppError;
use serde_json::Value;

use super::scrub::without_numbers;
use super::{record, Report};
use crate::functions::js::{js_len, js_trim};
use crate::functions::now_ms;
use crate::rpc::Ctx;
use crate::{App, Identity};

/// Reports per minute from one person (or from anyone not signed in). TS: server/clientErrors.ts:12
pub const CLIENT_ERRORS_PER_MINUTE: u32 = 10;
/// A report is a message and a path. Anything larger is not one. TS: server/clientErrors.ts:14
const BODY_LIMIT: usize = 4096;
/// The same server error is reported once in this long. TS: server/clientErrors.ts:71
const HOLD_MS: f64 = 30_000.0;
/// However many different server errors there are, only so many are written a minute.
/// TS: server/clientErrors.ts:75
pub const SERVER_REPORTS_PER_MINUTE: u32 = 30;
const MINUTE_MS: f64 = 60_000.0;

/// What reporting keeps between calls, in memory as today's server instance keeps it: each caller's
/// count this minute, and the server errors held back.
#[derive(Default)]
pub struct Reporting {
    /// Per caller, the minute and the reports in it. Today's server counts them in Postgres
    /// (server/rpcLimit.ts `takeRpcCalls`) so every instance shares one count; here there is one.
    calls: Mutex<HashMap<String, (f64, u32)>>,
    held: Mutex<Held>,
}

#[derive(Default)]
struct Held {
    /// Per error, when it was last reported and how many repeats have been held back since.
    recent: HashMap<String, (f64, u64)>,
    /// The minute's start, and how many have been written in it.
    minute: (f64, u32),
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Reporting {
    /// Count one report against the caller's minute: Err with the seconds until the next minute
    /// when that is more than `limit`. TS: server/rpcLimit.ts:17
    fn take(&self, caller: &str, now: f64, limit: u32) -> Result<(), u64> {
        let window = (now / MINUTE_MS).floor() * MINUTE_MS;
        let mut calls = lock(&self.calls);
        let count = calls.entry(caller.to_owned()).or_insert((window, 0));
        *count = if count.0 == window { (window, count.1 + 1) } else { (window, 1) };
        if count.1 <= limit {
            Ok(())
        } else {
            Err(((window + MINUTE_MS - now) / 1000.0).ceil().max(1.0) as u64)
        }
    }
}

fn empty(status: StatusCode) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")]).into_response()
}

/// `POST /api/client-error`: `{ message, route, workspaceId? }` from the page, held to a small limit.
/// Today's endpoint keeps a report from anyone, signed in or not. Here only the app's own page sends
/// one, with the launch token it sends every call with; a report without the token is refused and
/// nothing is kept, so no other program on this machine can fill the table or push a row out.
pub(crate) async fn handle(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    if !crate::signed_in(&app, &headers) {
        return empty(StatusCode::UNAUTHORIZED);
    }
    let identity = crate::caller(&app, &headers);
    let text = String::from_utf8_lossy(&body).into_owned();
    tokio::task::spawn_blocking(move || answer(&app, identity.as_ref(), &text, now_ms())).await.unwrap_or_else(|e| {
        tracing::error!("[client-errors] could not record a report: {e}");
        empty(StatusCode::INTERNAL_SERVER_ERROR)
    })
}

/// The endpoint's answer to one report. TS: server/clientErrors.ts:23
pub(crate) fn answer(app: &App, identity: Option<&Identity>, text: &str, now: f64) -> Response {
    let caller = identity.map_or_else(|| "err:anonymous".to_owned(), |i| format!("err:u:{}", i.token_identifier));
    if let Err(retry_after) = app.errors.take(&caller, now, CLIENT_ERRORS_PER_MINUTE) {
        let headers = [(header::CACHE_CONTROL, "no-store".to_owned()), (header::RETRY_AFTER, retry_after.to_string())];
        return (StatusCode::TOO_MANY_REQUESTS, headers).into_response();
    }
    if js_len(text) > BODY_LIMIT {
        return empty(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let body: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    let (Some(message), Some(route)) =
        (body.get("message").and_then(Value::as_str), body.get("route").and_then(Value::as_str))
    else {
        return empty(StatusCode::BAD_REQUEST);
    };
    if js_trim(message).is_empty() {
        return empty(StatusCode::BAD_REQUEST);
    }
    let workspace_id = body.get("workspaceId").and_then(Value::as_str);
    // The core's own line, not today's: what took a page or panel down, in the app's log as well as
    // in the table, cleaned as the table keeps it.
    tracing::warn!(
        "[client-errors] the page failed at {}: {}",
        super::clean_route(route),
        super::clean_message(message)
    );
    let report = Report { source: "browser", message, route, workspace_id, commit: None, count: 1 };
    let ctx = identity.map(|i| Ctx::new(app, i));
    match app.store.write(|w| record(w, ctx.as_ref(), &report).map_err(anyhow::Error::from)) {
        Ok(()) => empty(StatusCode::NO_CONTENT),
        Err(e) => {
            tracing::error!("[client-errors] could not record a report: {e:#}");
            empty(StatusCode::INTERNAL_SERVER_ERROR)
        }
    }
}

/// Report an RPC call that failed with an error the function did not mean to throw: arguments a
/// validator refused, a bug, an outage. Never fails: a report that cannot be written is logged.
pub(crate) fn report_server_error(app: &App, path: &str, error: &AppError) {
    report_at(app, path, &format!("{error:#}"), now_ms());
}

/// What tells one held-back server error from another: the function and the text with its numbers
/// read as one. A digest, not the text, because the text of a refused argument quotes the argument
/// whole, and up to 200 of them are kept.
pub(super) fn held_key(path: &str, text: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("{path}\n{}", without_numbers(text)).as_bytes());
    format!("{path}\n{digest:x}")
}

/// The same server error can happen on every call for a while. It is reported once in a while, with
/// how many were held back, so a bad build writes a row a minute and not a row a call.
/// TS: server/clientErrors.ts:80
pub(crate) fn report_at(app: &App, path: &str, text: &str, now: f64) {
    let key = held_key(path, text);
    let count = {
        let mut held = lock(&app.errors.held);
        let last = held.recent.get(&key).copied();
        if let Some((at, _)) = last.filter(|(at, _)| now - at < HOLD_MS) {
            held.recent.insert(key, (at, last.map_or(0, |(_, n)| n) + 1));
            return;
        }
        if now - held.minute.0 >= MINUTE_MS {
            held.minute = (now, 0);
        }
        if held.minute.1 >= SERVER_REPORTS_PER_MINUTE {
            return;
        }
        held.minute.1 += 1;
        if held.recent.len() >= 200 {
            held.recent.clear();
        }
        held.recent.insert(key, (now, 0));
        1 + last.map_or(0, |(_, n)| n)
    };
    let report = Report { source: "server", message: text, route: path, workspace_id: None, commit: None, count };
    if let Err(e) = app.store.write(|w| record(w, None, &report).map_err(anyhow::Error::from)) {
        tracing::error!("[client-errors] could not record a server error: {e:#}");
    }
}
