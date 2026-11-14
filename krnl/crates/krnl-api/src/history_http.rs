//! The device history HTTP wrapper. TS: hub/convex/http.ts:90-165.
//! History's internal jobs retain validation, ownership, rate limits and all history semantics.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use krnl_core::AppError;
use serde_json::{json, Map, Value};

use crate::functions::js::js_slice;
use crate::functions::{self, bearer_token, sha256_hex, Job};
use crate::App;

pub(crate) fn router() -> Router<Arc<App>> {
    // handler.ts:247 removes a trailing slash; other methods are missing routes, as with pairing.
    let not_found = || async { reply(404, json!({ "error": "not_found" })) };
    Router::new()
        .route("/api/history", post(history).fallback(not_found))
        .route("/api/history/", post(history).fallback(not_found))
}

fn reply(status: u16, body: Value) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, [(header::CONTENT_TYPE, "application/json")], krnl_mcp::js_text(&body)).into_response()
}

fn error(status: u16, code: &str, message: &str) -> Response {
    reply(status, json!({ "error": { "code": code, "message": message } }))
}

// TS: http.ts:146-162. This route exposes the mutation's first error line, unlike /api/rpc.
fn failed(e: AppError) -> Response {
    match e {
        AppError::App { code, message } | AppError::AppWithData { code, message, .. } => {
            let status = match code {
                "bad_request" => 400,
                "unauthorized" => 401,
                "forbidden" => 403,
                "not_found" => 404,
                "conflict" => 409,
                "rate_limited" => 429,
                _ => 400,
            };
            error(status, code, &message)
        }
        other => {
            let message = other.to_string();
            error(400, "bad_request", js_slice(message.split('\n').next().unwrap_or_default(), 300))
        }
    }
}

// TS: http.ts:99-164. Bytes keeps the current native transport's body bound, as /api/agent does.
async fn history(State(app): State<Arc<App>>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(token) = bearer_token(&headers) else {
        return error(401, "unauthorized", "Send the key as \"Authorization: Bearer <key>\"");
    };
    let text = String::from_utf8_lossy(&body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let Ok(body) = serde_json::from_str::<Value>(text) else {
        return error(400, "bad_request", "Body must be JSON");
    };
    let op = body.get("op").filter(|v| !v.is_null()).cloned().unwrap_or(json!("ingest"));
    if op == "ingest" && !body.get("sessions").is_some_and(Value::is_array) {
        return error(400, "bad_request", "Send { sessions: [...] }");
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
    // An accepted mutation finishes and announces even when its HTTP caller goes away, as native
    // RPC writes do. Nothing here supplies the launch identity or registers an internal job publicly.
    let ran = tokio::task::spawn_blocking(move || {
        let Some(Job::Mutation(mutation)) = functions::job(path) else {
            return Err(AppError::Internal(anyhow::anyhow!("Internal history mutation is unavailable")));
        };
        let (result, writes) = app
            .store
            .write_tracked(|w| mutation(&app, w, Value::Object(args)).map_err(anyhow::Error::from))
            .map_err(crate::rpc::app_error)?;
        crate::scheduler::announce(&app, &writes);
        Ok(result)
    })
    .await;
    match ran.unwrap_or_else(|e| Err(AppError::Internal(e.into()))) {
        Ok(result) => reply(200, json!({ "result": result })),
        Err(e) => failed(e),
    }
}

#[cfg(test)]
mod tests;
