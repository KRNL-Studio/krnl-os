//! The allowlisted Dev mode routes on the dedicated publication hostname.
use super::*;
use crate::access::Level;
use crate::devmode_handoff::{self, CONNECTION_PREFIX};
use crate::public_ingress::{self, RequestContext};
use axum::http::{HeaderMap, Uri};
use krnl_core::id::is_id_of;
use krnl_core::Table;

const FRAME: &str = "/api/devmode/frame";
const FRAME_SCRIPT: &str = "/devmode-frame.js";
const CALL: &str = "/api/devmode/call";
const JWKS: &str = "/.well-known/devmode-jwks.json";
const CALL_LIMIT: usize = 64 * 1024;
pub(crate) use shots::{Tickets, SHOT, SHOT_PROOF};
#[path = "member/shots.rs"]
mod shots;

pub(crate) fn body_limit(method: &Method, uri: &Uri) -> Option<usize> {
    match (method, uri.path(), uri.query()) {
        (&Method::GET, FRAME, Some(query)) if site_id(query).is_some() => Some(0),
        (&Method::GET, FRAME_SCRIPT | JWKS, None) => Some(0),
        (&Method::POST, CALL, None) => Some(CALL_LIMIT),
        (&Method::POST, SHOT, None) => Some(shots::LIMIT),
        _ => None,
    }
}

fn site_id(query: &str) -> Option<&str> {
    query.strip_prefix("site=").filter(|v| is_id_of(v, Table::Sites))
}

pub(crate) async fn serve(app: Arc<App>, request: Request) -> Response {
    let Some(context) = request.extensions().get::<RequestContext>().cloned() else {
        return crate::no_route();
    };
    match (request.method(), request.uri().path(), request.uri().query()) {
        (&Method::GET, FRAME, Some(query)) => match site_id(query) {
            Some(id) => frame(app, context, id.to_owned()).await,
            None => crate::no_route(),
        },
        (&Method::GET, FRAME_SCRIPT, None) => frame_script(&app).await,
        (&Method::GET, JWKS, None) => {
            let Some(_active) = context.enter() else { return public_ingress::unavailable() };
            reply(200, app.devmode_signing.as_ref().map_or_else(|| json!({"keys":[]}), |keys| keys.jwks.clone()))
        }
        (&Method::POST, CALL, None) => call(app, context, request).await,
        (&Method::POST, SHOT, None) => shots::upload(app, context, request).await,
        _ => crate::no_route(),
    }
}

async fn frame(app: Arc<App>, context: RequestContext, site_id: String) -> Response {
    tokio::task::spawn_blocking(move || -> AppResult<Response> {
        let mut active = None;
        let turn = mutate(&app, |_, w| {
            active = context.enter();
            if active.is_none() {
                return Ok(None);
            }
            limit(w, &DEVMODE_FRAME, &caller_key(Some(&context.client().to_string())), 1.0, now_ms()).map(Some)
        })?;
        drop(active);
        let Some(turn) = turn else { return Ok(public_ingress::unavailable()) };
        let denied = "default-src 'none'; frame-ancestors 'none'";
        if let Err(retry) = turn {
            let mut response = page(429, "Too many requests. Wait a minute and try again.".into(), denied.into());
            if let Ok(value) = format!("{:.0}", (retry / 1000.0).ceil()).parse() {
                response.headers_mut().insert(header::RETRY_AFTER, value);
            }
            return Ok(response);
        }
        app.store
            .read(|r| {
                let Some(_active) = context.enter() else { return Ok(public_ingress::unavailable()) };
                let site = devmode::member_frame_site(r, context.workspace(), &site_id)?;
                if site.is_null() {
                    return Ok(page(404, "Dev mode is not set up for this site.".into(), denied.into()));
                }
                Ok(frame_page(&site))
            })
            .map_err(crate::rpc::app_error)
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_else(public_ingress::unavailable)
}

async fn frame_script(app: &App) -> Response {
    let Some(ui) = &app.ui else { return public_ingress::unavailable() };
    let Ok(bytes) = tokio::fs::read(ui.join("devmode-frame.js")).await else { return public_ingress::unavailable() };
    let mut response = ([(header::CONTENT_TYPE, "application/javascript; charset=utf-8")], bytes).into_response();
    response
        .headers_mut()
        .extend(BASELINE_HEADERS.map(|(name, value)| (name, header::HeaderValue::from_static(value))));
    response
}

fn connection(headers: &HeaderMap) -> Option<&str> {
    let token = devmode_handoff::bearer(headers)?;
    devmode_handoff::is_secret(token.strip_prefix(CONNECTION_PREFIX)?).then_some(token)
}

fn signed_out() -> Response {
    error(401, "unauthorized", "Connect dev mode again")
}

async fn call(app: Arc<App>, context: RequestContext, request: Request) -> Response {
    if !devmode_handoff::origin_matches(request.headers(), &context) {
        return error(403, "forbidden", "Send this request from the Dev mode frame");
    }
    let Some(token) = connection(request.headers()) else { return signed_out() };
    let issuer = context.profile().origin();
    let hash = devmode::connection_hash(token, Some(&issuer));
    if !devmode_handoff::is_json(request.headers()) {
        return error(400, "bad_request", "Body must be JSON");
    }
    let Ok(body) = axum::body::to_bytes(request.into_body(), CALL_LIMIT).await else {
        return error(413, "bad_request", "Dev mode calls are limited to 64 KiB");
    };
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return error(400, "bad_request", "Body must be JSON");
    };
    let (Some(origin), Some(action)) = (body["origin"].as_str(), body["action"].as_str()) else {
        return error(400, "bad_request", "Send { origin, action, args }");
    };
    let (origin, action) = (origin.to_owned(), action.to_owned());
    let args = body["args"].clone();

    let call = tokio::task::spawn_blocking(move || -> AppResult<Response> {
        let ctx = Ctx::new(&app, &app.identity);
        let mut active = None;
        let (response, writes) = app.store.write_tracked(|w| {
            active = context.enter();
            if active.is_none() {
                return Ok(public_ingress::unavailable());
            }
            if devmode::member_connection(&ctx, w, context.workspace(), &hash, &origin, Level::View)?.is_none() {
                return Ok(signed_out());
            }
            let result = match action.as_str() {
                "hello" | "pins" => devmode::frame_read(&ctx, w, &hash, &origin, &action, &args)?,
                "pass" => devmode::frame_pass(&ctx, w, &hash, &origin)?,
                "upload" => {
                    let Some((connection, site, me)) =
                        devmode::member_connection(&ctx, w, context.workspace(), &hash, &origin, Level::Edit)?
                    else {
                        return Ok(error(403, "forbidden", "You can see pins here but not add them"));
                    };
                    return Ok(context.profile().devmode_shots.mint(&hash, &origin, &connection, &site, &me));
                }
                _ => devmode::frame_write(&ctx, w, &hash, &origin, &action, &args)?,
            };
            if let Some(response) = refusal(&result) {
                return Ok(response);
            }
            if action != "pass" {
                return Ok(reply(200, result));
            }
            let Some(keys) = &app.devmode_signing else {
                return Ok(error(503, "not_configured", "This KRNL OS does not issue dev mode passes yet"));
            };
            let who = |field| result["result"][field].as_str().unwrap_or_default();
            Ok(reply(200, json!({"result":pass::mint_pass(keys, &issuer, who("origin"), who("member"), who("site"), now_ms())})))
        }).map_err(crate::rpc::app_error)?;
        drop(active);
        crate::scheduler::announce(&app, &writes);
        Ok(response)
    }).await;
    match call {
        Ok(Ok(response)) => response,
        Ok(Err(e)) => failed(e),
        Err(e) => failed(AppError::Internal(e.into())),
    }
}
