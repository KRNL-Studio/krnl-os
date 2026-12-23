//! Dev mode's loopback HTTP wrapper. TS: hub/convex/http.ts:285-385.
//! The current socket, Host, person and HEAD boundaries still apply. Calls run as nobody;
//! the token's current connection, member and site permissions supply their authority.
use std::net::SocketAddr;
use std::sync::Arc;

use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use krnl_core::{AppError, AppResult};
use krnl_store::Write;
use serde_json::{json, Value};

use super::database_form_limits::{limit, DEVMODE_FRAME};
use super::devmode::{self, pass};
use super::keys::{caller_key, sha256};
use super::{bearer_token, now_ms};
use crate::rpc::{Ctx, Identity};
use crate::{App, BASELINE_HEADERS};

/// Where the routes read ATLAS_DEVMODE_KEYS and ATLAS_PUBLIC_URL: the process environment, as
/// lib/devmodePass.ts reads `process.env` on every call.
type Env = dyn Fn(&str) -> Option<String> + Send + Sync;
/// The time the routes take a frame turn and sign a pass at: `Date.now()` in the TS.
type Clock = dyn Fn() -> f64 + Send + Sync;

pub(crate) fn router() -> Router<Arc<App>> {
    routes(Arc::new(|name: &str| std::env::var(name).ok()), Arc::new(now_ms))
}

/// The routes, given the environment and the clock: the process's for the app, fixtures in tests. Every path
/// under them is answered here, as hub/server answers every path it is sent (hub/server/vite.ts:24).
fn routes(env: Arc<Env>, now: Arc<Clock>) -> Router<Arc<App>> {
    let dispatch = move |State(app): State<Arc<App>>, request: Request| {
        let (env, now) = (env.clone(), now.clone());
        async move { dispatch(app, request, env, now).await }
    };
    let mut router = Router::new();
    for path in [
        "/api/devmode",
        "/api/devmode/",
        "/api/devmode/{*rest}",
        "/.well-known/devmode-jwks.json",
        "/.well-known/devmode-jwks.json/",
        "/.well-known/devmode-jwks.json/{*rest}",
    ] {
        router = router.route(path, any(dispatch.clone()));
    }
    router
}

// TS: hub/server/handler.ts:247 drops every trailing slash before routing; convex/http.ts:292,328,373 route
// one method on each exact path, and anything else is no route (handler.ts:482).
async fn dispatch(app: Arc<App>, request: Request, env: Arc<Env>, now: Arc<Clock>) -> Response {
    match (request.method().clone(), request.uri().path().trim_end_matches('/')) {
        (Method::GET, "/api/devmode/frame") => frame(app, request, now).await,
        (Method::POST, "/api/devmode/call") => call(app, request, env, now).await,
        (Method::GET, "/.well-known/devmode-jwks.json") => {
            match tokio::task::spawn_blocking(move || jwks(&app, &*env)).await {
                Ok(response) => response,
                Err(e) => failed(AppError::Internal(e.into())),
            }
        }
        _ => crate::no_route(),
    }
}

/// The key set this core signs passes with, as ATLAS_DEVMODE_KEYS takes it. The variable wins when set. A local
/// core without it uses its own, made the first time and kept in its database. A hosted one has none.
fn key_set(app: &App, env: &Env) -> anyhow::Result<Option<String>> {
    if let Some(raw) = pass::configured(env("ATLAS_DEVMODE_KEYS")) {
        return Ok(Some(raw));
    }
    if app.mode() != "local" {
        return Ok(None);
    }
    pass::local_keys(&app.store).map(Some)
}

// TS: http.ts:17 STATUS and :26 json. No blanket cache policy on call replies.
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

// TS: http.ts:296 frame headers.
fn page(status: u16, body: String, policy: String) -> Response {
    let mut response = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8".to_owned()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
            (header::REFERRER_POLICY, "no-referrer".to_owned()),
            (header::CONTENT_SECURITY_POLICY, policy),
        ],
        body,
    )
        .into_response();
    response
        .headers_mut()
        .extend(BASELINE_HEADERS.map(|(name, value)| (name, header::HeaderValue::from_static(value))));
    response
}

fn frame_html(theme: &str, extra: &str, content: &str) -> String {
    format!(
        r#"<!doctype html><html lang="en"{theme}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>KRNL OS dev mode</title><style>{}</style>{}</head><body class="embed">{content}</body></html>"#,
        *crate::theme::CONTROLS,
        crate::theme::style(extra)
    )
}

// TS: http.ts:292 GET /api/devmode/frame. The durable turn precedes the site lookup, even for missing sites.
async fn frame(app: Arc<App>, request: Request, now: Arc<Clock>) -> Response {
    let peer = request.extensions().get::<ConnectInfo<SocketAddr>>().map(|ConnectInfo(a)| *a);
    let key = caller_key(crate::pair::client_address(peer).as_deref());
    let theme = crate::theme::attribute();
    let extra = crate::theme::extra();
    let browser = request
        .headers()
        .get(header::ACCEPT)
        .is_some_and(|v| v.to_str().is_ok_and(|s| s.split(',').any(|t| t.trim().starts_with("text/html"))));
    let query = request.uri().query().unwrap_or_default().to_owned();
    let ran = tokio::task::spawn_blocking(move || -> AppResult<Response> {
        let turn = mutate(&app, |_, w| limit(w, &DEVMODE_FRAME, &key, 1.0, now()))?;
        let denied = "default-src 'none'; frame-ancestors 'none'";
        if let Err(retry) = turn {
            let mut response = page(429, "Too many requests. Wait a minute and try again.".into(), denied.into());
            response.headers_mut().insert(header::CONTENT_TYPE, header::HeaderValue::from_static("text/plain; charset=utf-8"));
            if let Ok(value) = format!("{:.0}", (retry / 1000.0).ceil()).parse() { response.headers_mut().insert(header::RETRY_AFTER, value); }
            return Ok(response);
        }
        let site = url::form_urlencoded::parse(query.as_bytes()).find(|(key, _)| key == "site").map(|(_, v)| v.into_owned()).unwrap_or_default();
        let site = app.store.read(|r| Ok(devmode::frame_site(r, &site)?)).map_err(crate::rpc::app_error)?;
        if site.is_null() {
            let message = "Dev mode is not set up for this site.";
            if !browser {
                return Ok(page(404, message.into(), denied.into()));
            }
            let policy = crate::theme::policy_with("frame-ancestors 'none'; base-uri 'none'; form-action 'none'", &extra);
            let body = format!("<main><h1>{message}</h1><p>To set it up, open the project in KRNL OS, choose Dev mode and add this site.</p></main>");
            return Ok(page(404, frame_html(&theme, &extra, &body), policy.to_str().unwrap().into()));
        }
        let data = krnl_mcp::js_text(&site).replace('<', "\\u003c");
        let html = frame_html(&theme, &extra, &format!(r#"<script type="application/json" id="krnl-site">{data}</script><script src="/devmode-frame.js"></script>"#));
        let origins = site.get("origins").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(" ");
        let policy = format!("default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors {origins}");
        Ok(page(200, html, policy))
    }).await;
    match ran {
        Ok(Ok(response)) => response,
        _ => (StatusCode::INTERNAL_SERVER_ERROR, "Server Error").into_response(),
    }
}

// TS: http.ts:328 POST /api/devmode/call. Check the bearer grammar before even reading the body.
async fn call(app: Arc<App>, request: Request, env: Arc<Env>, now: Arc<Clock>) -> Response {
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
    // TS: hub/server/handler.ts:468 reads the whole body, with no cap, before the route runs. A body that
    // cannot be read reaches no route there either: the request fails as a server error.
    let Ok(body) = axum::body::to_bytes(request.into_body(), usize::MAX).await else {
        return (StatusCode::INTERNAL_SERVER_ERROR, "Server Error").into_response();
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
            let mut response =
                reply(status(e.get("code").and_then(Value::as_str).unwrap_or_default()), json!({"error":e}));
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
        let raw = key_set(&app, &*env).map_err(AppError::Internal)?;
        let keys = pass::devmode_keys(raw.as_deref()).map_err(|e| AppError::Internal(e.into()))?;
        let Some(keys) = keys else {
            return Ok(error(503, "not_configured", "This KRNL OS does not issue dev mode passes yet"));
        };
        let who =
            |field: &str| result.get("result").and_then(|r| r.get(field)).and_then(Value::as_str).unwrap_or_default();
        let issuer = pass::pass_issuer(env("ATLAS_PUBLIC_URL").as_deref(), &request_url)
            .map_err(|e| AppError::Internal(e.into()))?;
        let result = pass::mint_pass(&keys, &issuer, who("origin"), who("member"), who("site"), now());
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

// TS: http.ts:373 GET /.well-known/devmode-jwks.json. Publish only the parser's explicit public projection.
fn jwks(app: &App, env: &Env) -> Response {
    let keys = key_set(app, env)
        .map_err(|e| e.to_string())
        .and_then(|raw| pass::devmode_keys(raw.as_deref()).map_err(|e| e.to_string()));
    match keys {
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
