//! The device history HTTP wrapper. TS: hub/convex/http.ts:90-165.
//! History's internal jobs retain validation, ownership, rate limits and all history semantics.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{FromRequest, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, post};
use axum::Router;
use krnl_core::AppError;
use serde_json::{json, Map, Value};

use crate::functions::js::{js_len, js_slice};
use crate::functions::{self, bearer_token, sha256_hex, Job};
use crate::App;

pub(crate) fn router() -> Router<Arc<App>> {
    // Other methods are missing routes, as with pairing.
    let not_found = || async { not_found() };
    Router::new()
        .route("/api/history", post(history).fallback(not_found))
        .route("/api/history/", post(history).fallback(not_found))
        .route("/api/history/{*rest}", any(slashes))
}

fn not_found() -> Response {
    reply(StatusCode::NOT_FOUND, json!({ "error": "not_found" }))
}

/// handler.ts:247 removes every trailing slash before it routes, so `/api/history//` is this route
/// too. Any other path under it is no route, as the app's fallback answers.
async fn slashes(State(app): State<Arc<App>>, req: Request) -> Response {
    if req.uri().path().trim_end_matches('/') != "/api/history" {
        return crate::static_ui(State(app), req).await;
    }
    if req.method() != Method::POST {
        return not_found();
    }
    let headers = req.headers().clone();
    match Bytes::from_request(req, &app).await {
        Ok(body) => history(State(app), headers, body).await,
        Err(refused) => refused.into_response(),
    }
}

fn reply(status: StatusCode, body: Value) -> Response {
    (status, [(header::CONTENT_TYPE, "application/json")], krnl_mcp::js_text(&body)).into_response()
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    reply(status, json!({ "error": { "code": code, "message": message } }))
}

/// An error that is not the app's, as the route sends it: its first line, at most 300 UTF-16 units.
fn bad_request(message: &str) -> Response {
    error(StatusCode::BAD_REQUEST, "bad_request", js_slice(message.split('\n').next().unwrap_or_default(), 300))
}

// TS: http.ts:142-160. This route exposes the mutation's first error line, unlike /api/rpc, so
// refused arguments read as checkArgs words them (hub/server/engine/runtime.ts:1011).
fn failed(e: AppError, path: &str) -> Response {
    match e {
        AppError::App { code, message } | AppError::AppWithData { code, message, .. } => {
            // TS: http.ts:17-24
            let status = match code {
                "bad_request" => StatusCode::BAD_REQUEST,
                "unauthorized" => StatusCode::UNAUTHORIZED,
                "forbidden" => StatusCode::FORBIDDEN,
                "not_found" => StatusCode::NOT_FOUND,
                "conflict" => StatusCode::CONFLICT,
                "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
                _ => StatusCode::BAD_REQUEST,
            };
            error(status, code, &message)
        }
        AppError::BadArgs(message) => bad_request(&format!("ArgumentValidationError: {message} (in {path})")),
        other => bad_request(&other.to_string()),
    }
}

/// The first object key `ctx.runMutation` cannot send, keys in sorted order: it writes the arguments
/// with convexToJson, which refuses such a name (convex/values validateObjectField) before the
/// function is called. A character outside the Basic Multilingual Plane is named whole, where
/// JavaScript names its first UTF-16 half.
fn unsendable(v: &Value) -> Option<String> {
    match v {
        Value::Array(items) => items.iter().find_map(unsendable),
        Value::Object(o) => o.iter().find_map(|(k, x)| {
            if js_len(k) > 1024 {
                Some(format!("Field name {k} exceeds maximum field name length 1024."))
            } else if k.starts_with('$') {
                Some(format!("Field name {k} starts with a '$', which is reserved."))
            } else if let Some(c) = k.chars().find(|c| !(' '..='~').contains(c)) {
                Some(format!(
                    "Field name {k} has invalid character '{c}': Field names can only contain non-control ASCII characters"
                ))
            } else {
                unsendable(x)
            }
        }),
        _ => None,
    }
}

// TS: http.ts:99-164. Bytes keeps the current native transport's body bound, as /api/agent does.
async fn history(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(token) = bearer_token(&headers) else {
        return error(StatusCode::UNAUTHORIZED, "unauthorized", "Send the key as \"Authorization: Bearer <key>\"");
    };
    let text = String::from_utf8_lossy(&body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let Ok(body) = serde_json::from_str::<Value>(text) else {
        return error(StatusCode::BAD_REQUEST, "bad_request", "Body must be JSON");
    };
    let op = body.get("op").filter(|v| !v.is_null()).cloned().unwrap_or(json!("ingest"));
    if op == "ingest" && !body.get("sessions").is_some_and(Value::is_array) {
        return error(StatusCode::BAD_REQUEST, "bad_request", "Send { sessions: [...] }");
    }
    let mut args = Map::new();
    args.insert("tokenHash".into(), json!(sha256_hex(&token)));
    let path = if op == "ingest" {
        // Checked above, without coercing a supplied session or its fields.
        args.insert("sessions".into(), body.get("sessions").cloned().unwrap_or(Value::Null));
        "history:ingestWithKey"
    } else {
        args.insert("op".into(), op);
        for field in ["limit", "idleMs", "written", "judged", "states", "reproject", "retopic"] {
            if let Some(value) = body.get(field) {
                args.insert(field.into(), value.clone());
            }
        }
        for field in ["claude", "jev"] {
            if let Some(value @ Value::Bool(_)) = body.get(field) {
                args.insert(field.into(), value.clone());
            }
        }
        "history:labelOp"
    };
    let args = Value::Object(args);
    if let Some(message) = unsendable(&args) {
        return bad_request(&message);
    }
    // An accepted mutation finishes and announces even when its HTTP caller goes away, as native
    // RPC writes do. Nothing here supplies the launch identity or registers an internal job publicly.
    let ran = tokio::task::spawn_blocking(move || {
        let Some(Job::Mutation(mutation)) = functions::job(path) else {
            unreachable!("{path} is a registered mutation")
        };
        let (result, writes) = app
            .store
            .write_tracked(|w| mutation(&app, w, args).map_err(anyhow::Error::from))
            .map_err(crate::rpc::app_error)?;
        crate::scheduler::announce(&app, &writes);
        Ok(result)
    })
    .await;
    match ran.unwrap_or_else(|e| Err(AppError::Internal(e.into()))) {
        Ok(result) => reply(StatusCode::OK, json!({ "result": result })),
        Err(e) => failed(e, path),
    }
}

#[cfg(test)]
mod tests;
