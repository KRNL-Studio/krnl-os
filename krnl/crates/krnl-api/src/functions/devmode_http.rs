//! Dev mode's loopback HTTP wrapper. TS: hub/convex/http.ts:293-387.
//! The current socket, Host, person and HEAD boundaries still apply. Calls run as nobody;
//! the token's current connection, member and site permissions supply their authority.
use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, FromRequest, Request, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use krnl_core::{AppError, AppResult};
use krnl_store::Write;
use serde_json::{json, Value};

use super::devmode::{self, pass};
use super::keys::{caller_key, sha256};
use super::{bearer_token, database_form_limits, now_ms};
use crate::rpc::{Ctx, Identity};
use crate::App;

pub(crate) fn router() -> Router<Arc<App>> {
    let missing = || async { reply(404, json!({"error":"not_found"})) };
    Router::new()
        .route("/api/devmode/frame", get(frame).fallback(missing))
        .route("/api/devmode/frame/", get(frame).fallback(missing))
        .route("/api/devmode/call", post(call).fallback(missing))
        .route("/api/devmode/call/", post(call).fallback(missing))
        .route("/.well-known/devmode-jwks.json", get(jwks).fallback(missing))
        .route("/.well-known/devmode-jwks.json/", get(jwks).fallback(missing))
}

// TS: http.ts:18 STATUS and :27 json. No blanket cache policy on call replies.
fn status(code: &str) -> u16 {
    match code {
        "bad_request" => 400,
        "unauthorized" => 401,
        "forbidden" => 403,
        "not_found" => 404,
        "conflict" => 409,
        "rate_limited" => 429,
        _ => 400,
    }
}
fn reply(status: u16, body: Value) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        [(header::CONTENT_TYPE, "application/json")],
        krnl_mcp::js_text(&body),
    )
        .into_response()
}
fn error(status: u16, code: &str, message: &str) -> Response {
    reply(status, json!({"error":{"code":code,"message":message}}))
}
fn failed(e: AppError) -> Response {
    match e {
        AppError::App { code, message } | AppError::AppWithData { code, message, .. } => {
            error(status(code), code, &message)
        }
        // Neither key data nor an internal error is logged or returned to the caller.
        _ => error(500, "server_error", "Something went wrong on the server"),
    }
}

fn nobody() -> Identity {
    Identity { token_identifier: String::new(), name: String::new(), email: String::new() }
}

// Each source internal mutation commits separately. Only committed domain changes are announced.
fn mutate<T>(app: &App, run: impl FnOnce(&Ctx, &Write) -> AppResult<T>) -> AppResult<T> {
    let identity = nobody();
    let ctx = Ctx::new(app, &identity);
    let (value, writes) =
        app.store.write_tracked(|w| run(&ctx, w).map_err(anyhow::Error::from)).map_err(crate::rpc::app_error)?;
    crate::scheduler::announce(app, &writes);
    Ok(value)
}

// TS: http.ts:297 frame headers, with BASELINE_HEADERS from shared/securityHeaders.ts:80.
fn page(status: u16, body: String, policy: String) -> Response {
    (StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), [
        (header::CONTENT_TYPE, "text/html; charset=utf-8".to_owned()),
        (header::CACHE_CONTROL, "no-store".to_owned()),
        (header::REFERRER_POLICY, "no-referrer".to_owned()),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
        (header::HeaderName::from_static("permissions-policy"), "accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()".to_owned()),
        (header::STRICT_TRANSPORT_SECURITY, "max-age=31536000; includeSubDomains".to_owned()),
        (header::CONTENT_SECURITY_POLICY, policy),
    ], body).into_response()
}

// TS: http.ts:293 GET /api/devmode/frame. The durable turn precedes the site lookup, even for missing sites.
async fn frame(State(app): State<Arc<App>>, request: Request) -> Response {
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|ConnectInfo(a)| *a);
    let key = caller_key(crate::pair::client_address(peer).as_deref());
    let query = request.uri().query().unwrap_or_default().to_owned();
    let ran = tokio::task::spawn_blocking(move || -> AppResult<Response> {
        let now = now_ms();
        #[cfg(test)]
        let now = app.devmode_config.frame_now.unwrap_or(now);
        let (ok, retry) = mutate(&app, |_, w| database_form_limits::devmode_frame(w, &key, now))?;
        let denied = "default-src 'none'; frame-ancestors 'none'";
        if !ok {
            let mut response = page(429, "Too many requests. Wait a minute and try again.".into(), denied.into());
            response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("text/plain; charset=utf-8"));
            if let Ok(value) = format!("{:.0}", (retry / 1000.0).ceil()).parse() { response.headers_mut().insert(header::RETRY_AFTER, value); }
            return Ok(response);
        }
        let site = url::form_urlencoded::parse(query.as_bytes()).find(|(key, _)| key == "site").map(|(_, v)| v.into_owned()).unwrap_or_default();
        let site = app.store.read(|r| Ok(devmode::frame_site(r, &site)?)).map_err(crate::rpc::app_error)?;
        if site.is_null() { return Ok(page(404, "Dev mode is not set up for this site.".into(), denied.into())); }
        let data = krnl_mcp::js_text(&site).replace('<', "\\u003c");
        let html = format!("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"robots\" content=\"noindex\"><title>KRNL OS dev mode</title></head><body><script type=\"application/json\" id=\"krnl-site\">{data}</script><script src=\"/devmode-frame.js\"></script></body></html>");
        let origins = site["origins"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(" ");
        let policy = format!("default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors {origins}");
        Ok(page(200, html, policy))
    }).await;
    match ran {
        Ok(Ok(response)) => response,
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "Server Error").into_response(),
    }
}

// TS: http.ts:329 POST /api/devmode/call. Check the bearer grammar before even reading the body.
async fn call(State(app): State<Arc<App>>, request: Request) -> Response {
    let Some(token) = bearer_token(request.headers())
        .filter(|t| t.len() > 9 && t.get(..9).is_some_and(|p| p.eq_ignore_ascii_case("krnl_dev_")))
    else {
        return error(401, "unauthorized", "Connect dev mode first");
    };
    let request_url = if request.uri().scheme().is_some() {
        request.uri().to_string()
    } else {
        format!("http://{}{}", krnl_mcp::header_text(request.headers(), "host").unwrap_or_default(), request.uri())
    };
    // Retain the native JSON extractor's existing bound, after the source's bearer gate.
    let body = match Bytes::from_request(request, &app).await {
        Ok(body) => body,
        Err(e) => return e.into_response(),
    };
    let text = String::from_utf8_lossy(&body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let Ok(body) = serde_json::from_str::<Value>(text) else {
        return error(400, "bad_request", "Body must be JSON");
    };
    let (Some(origin), Some(action)) =
        (body.get("origin").and_then(Value::as_str), body.get("action").and_then(Value::as_str))
    else {
        return error(400, "bad_request", "Send { origin, action, args }");
    };
    let (origin, action) = (origin.to_owned(), action.to_owned());
    let args = body.get("args").filter(|v| !v.is_null()).cloned().unwrap_or(json!({}));
    let ran = tokio::task::spawn_blocking(move || -> AppResult<Response> {
        let hash = sha256(&token);
        let result = match action.as_str() {
            "pass" => mutate(&app, |ctx, w| devmode::frame_pass(ctx, w, &hash, &origin))?,
            "hello" | "pins" => {
                let identity = nobody();
                let ctx = Ctx::new(&app, &identity);
                app.store
                    .read(|r| Ok(devmode::frame_read(&ctx, r, &hash, &origin, &action, &args)?))
                    .map_err(crate::rpc::app_error)?
            }
            _ => mutate(&app, |ctx, w| devmode::frame_write(ctx, w, &hash, &origin, &action, &args))?,
        };
        if let Some(e) = result.get("error") {
            let mut response = reply(status(e["code"].as_str().unwrap_or_default()), json!({"error":e}));
            if let Some(retry) = result.get("retryAfter").and_then(Value::as_f64).filter(|n| *n != 0.0) {
                if let Ok(value) = format!("{:.0}", (retry / 1000.0).ceil()).parse() {
                    response.headers_mut().insert(header::RETRY_AFTER, value);
                }
            }
            return Ok(response);
        }
        if action != "pass" {
            return Ok(reply(200, json!({"result":result.get("result").unwrap_or(&Value::Null)})));
        }
        // framePass has already committed access/budget/lastUsedAt before any key is loaded.
        let keys = pass::configured_keys(&app).map_err(|e| AppError::Internal(e.into()))?;
        let Some(keys) = keys else {
            return Ok(error(503, "not_configured", "This KRNL OS does not issue dev mode passes yet"));
        };
        let who = &result["result"];
        let issuer = pass::pass_issuer(&app, &request_url).map_err(|e| AppError::Internal(e.into()))?;
        let result = pass::mint_pass(
            &keys,
            &issuer,
            who["origin"].as_str().unwrap_or_default(),
            who["member"].as_str().unwrap_or_default(),
            who["site"].as_str().unwrap_or_default(),
            now_ms(),
        );
        let mut response = reply(200, json!({"result":result}));
        response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
        Ok(response)
    })
    .await;
    match ran {
        Ok(Ok(response)) => response,
        Ok(Err(e)) => failed(e),
        Err(e) => failed(AppError::Internal(e.into())),
    }
}

// TS: http.ts:374 GET /.well-known/devmode-jwks.json. Publish only the parser's explicit public projection.
async fn jwks(State(app): State<Arc<App>>) -> Response {
    match pass::configured_keys(&app) {
        Ok(keys) => {
            let mut response = reply(200, keys.map_or_else(|| json!({"keys":[]}), |k| k.jwks));
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, header::HeaderValue::from_static("public, max-age=300"));
            response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, header::HeaderValue::from_static("*"));
            response
        }
        Err(_) => {
            let mut response = reply(503, json!({"error":"Dev mode keys are not set up correctly"}));
            response.headers_mut().insert(header::CACHE_CONTROL, header::HeaderValue::from_static("no-store"));
            response
        }
    }
}

#[cfg(test)]
mod tests;
