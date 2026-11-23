//! Connecting the KRNL OS GitHub App to a workspace and taking its webhook deliveries (docs/github.md): where to send
//! someone to install the App, the page GitHub sends them back to, and the webhook. With the App not configured (the
//! desktop today, D1) `github:connectUrl` says GitHub is not set up here yet, the page sends them home, and the
//! webhook answers 503. TS: hub/convex/github.ts:167-183, hub/convex/http.ts:215-281

use std::sync::Arc;

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use http_body_util::{BodyExt, LengthLimitError, Limited};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Read, Write};
use serde_json::{json, Value};

use super::agent_api::args::string_to_number;
use super::github::{project_args, save_installation, Installed};
use super::github_actions::NOT_SET_UP;
use super::github_connection::{self, SetupPhase};
use super::github_lib::{
    digest, gh, hosted_config, read_state, setup_cookie_value, sign_state, user_token, verify_setup_cookie,
    verify_signature, GitHubConfig, Init, State as Sent,
};
use super::github_management::managed;
use super::js::{js_number_text, js_slice};
use super::{now_ms, str_of, Functions, Run};
use crate::rpc::Ctx;
use crate::storage::encode_component;
use crate::App;

#[cfg(test)]
pub(crate) mod tests;

pub const FUNCTIONS: Functions = &[("github:connectUrl", Run::Mutation(connect_url))];

/// How long the link to install the App is good for. TS: github.ts:36 STATE_TTL
const STATE_TTL: f64 = 60.0 * 60_000.0;
const SETUP_COOKIE: &str = "krnl_github_setup";
/// TS: http.ts:219
pub(crate) const SETUP_PATH: &str = "/api/github/setup";
/// TS: http.ts:260
pub(crate) const WEBHOOK_PATH: &str = "/api/github/webhook";
/// The most pages of the person's installations the setup page reads. TS: http.ts:234
const INSTALLATION_PAGES: u32 = 5;
/// TS: http.ts:235 `per_page=100`
const PER_PAGE: usize = 100;
/// Vercel Functions reject request bodies above 4.5 MB before the TypeScript handler runs.
const WEBHOOK_MAX_BYTES: usize = 4_500_000;

/// Where to send someone to install the App on a GitHub account, carrying who they are.
// TS: github.ts:167-183 (connectUrl)
fn connect_url(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let project_id = project_args(a)?;
    let (project, me) = managed(ctx, w, &project_id, None)?;
    let Some(c) = hosted_config(ctx.app) else {
        return Err(AppError::app("bad_request", NOT_SET_UP));
    };
    let state = sign_state(
        &c.webhook_secret,
        &Sent {
            w: str_of(&project, "workspaceId").to_owned(),
            m: str_of(&me, "_id").to_owned(),
            p: project_id,
            exp: now_ms() + STATE_TTL,
            nonce: Some(crate::storage::new_path()),
        },
    );
    Ok(json!(format!(
        "https://github.com/apps/{}/installations/new?state={}",
        encode_component(&c.slug, false),
        encode_component(&state, false)
    )))
}

// TS: hub/convex/lib/github.ts:93 (githubSetupCookie). The core's origin is HTTP loopback.
pub(crate) fn setup_cookie(app: &App, url: &str) -> Option<HeaderValue> {
    let c = hosted_config(app)?;
    let url = url::Url::parse(url).ok()?;
    let (_, raw) = url.query_pairs().find(|(key, _)| key == "state")?;
    let state = read_state(&c.webhook_secret, Some(&raw), now_ms())?;
    state.nonce.as_ref()?;
    let session = app.store.read(|r| setup_session(app, r, &state)).ok()??;
    let proof = setup_cookie_value(&c.webhook_secret, &raw, &session);
    format!("{SETUP_COOKIE}={proof}; Path={SETUP_PATH}; Max-Age=3600; HttpOnly; SameSite=Lax").parse().ok()
}

// The local sign-in replaces WorkOS's session. The binding row changes on sign-in replacement,
// and the launch token changes whenever the App restarts.
fn setup_session(app: &App, r: &Read, state: &Sent) -> anyhow::Result<Option<String>> {
    let Some(binding) = r.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(app.identity.token_identifier))])?
    else {
        return Ok(None);
    };
    let Some(member) = r.get(Table::Members, &state.m)? else { return Ok(None) };
    if member.get("removed") == Some(&Value::Bool(true))
        || member.get("workspaceId").and_then(Value::as_str) != Some(&state.w)
        || binding.get("userId").is_none()
        || member.get("userId") != binding.get("userId")
    {
        return Ok(None);
    }
    Ok(Some(format!("{}:{}", app.token, str_of(&binding, "_id"))))
}

/// The routes. Today's server drops every trailing slash before it routes (hub/server/handler.ts:247), and answers
/// any other method, or any other path under them, as no route (handler.ts:482).
pub(crate) fn router() -> Router<Arc<App>> {
    let mut router = Router::new();
    for path in [SETUP_PATH, WEBHOOK_PATH] {
        for path in [path.to_owned(), format!("{path}/"), format!("{path}/{{*rest}}")] {
            router = router.route(&path, any(dispatch));
        }
    }
    router
}

async fn dispatch(State(app): State<Arc<App>>, req: Request) -> Response {
    match (req.method().clone(), req.uri().path().trim_end_matches('/')) {
        (Method::GET, SETUP_PATH) => setup(app, req).await,
        (Method::POST, WEBHOOK_PATH) => webhook(app, req).await,
        _ => crate::no_route(),
    }
}

// TS: http.ts:26 json.
fn reply(status: u16, body: &Value) -> Response {
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, [(header::CONTENT_TYPE, "application/json")], krnl_mcp::js_text(body)).into_response()
}

/// A request that failed for a reason that is not the route's, as a thrown http action is answered.
fn server_error(why: impl std::fmt::Display) -> Response {
    tracing::error!("GitHub: {why}");
    (StatusCode::INTERNAL_SERVER_ERROR, "Server Error").into_response()
}

/// `new Response(null, { status: 302, headers: { location } })`.
fn redirect(location: &str) -> Response {
    match HeaderValue::from_str(location) {
        Ok(location) => (StatusCode::FOUND, [(header::LOCATION, location)]).into_response(),
        Err(e) => server_error(e),
    }
}

/// TS: http.ts:267-270. Fetch joins repeated header values in arrival order.
fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    let values = headers.get_all(name);
    let mut values = values.iter();
    let mut text = values.next()?.as_bytes().iter().copied().map(char::from).collect::<String>();
    for value in values {
        text.push_str(", ");
        text.extend(value.as_bytes().iter().copied().map(char::from));
    }
    Some(text)
}

/// GitHub sends people back here after installing the App, with the signed state KRNL OS gave them, the
/// installation, and a code that speaks as them. The code is how KRNL OS knows the installation is theirs to
/// connect; without it anyone could claim one.
// TS: http.ts:215-256
async fn setup(app: Arc<App>, req: Request) -> Response {
    let query = req.uri().query().unwrap_or_default().to_owned();
    let cookie = req
        .headers()
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|h| h.split(';'))
        .filter_map(|part| part.trim().split_once('='))
        .find_map(|(key, value)| (key == SETUP_COOKIE).then_some(value))
        .unwrap_or_default()
        .to_owned();
    // Asking GitHub blocks, as every outbound call here does.
    match tokio::task::spawn_blocking(move || setup_answer(&app, &query, &cookie)).await {
        Ok(res) => res,
        Err(e) => server_error(e),
    }
}

fn setup_answer(app: &App, query: &str, cookie: &str) -> Response {
    // `url.searchParams.get(name)`: the first, decoded.
    let param = |name: &str| {
        url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
    };
    let c = hosted_config(app);
    let raw = param("state");
    let state = c.as_ref().and_then(|c| read_state(&c.webhook_secret, raw.as_deref(), now_ms()));
    // Changed on GitHub's side (a repository added or removed), or a stale link: nothing to do here.
    let (Some(c), Some(state), Some(raw)) = (c, state, raw) else { return redirect("/") };
    let session = app.store.read(|r| setup_session(app, r, &state)).ok().flatten();
    let Some(session) = session
        .filter(|session| state.nonce.is_some() && verify_setup_cookie(&c.webhook_secret, &raw, session, cookie))
    else {
        return redirect("/");
    };
    let back = |outcome: &str| redirect(&format!("/w/{}/p/{}/changelog?github={outcome}", state.w, state.p));
    // `Number(url.searchParams.get('installation_id'))`: Number(null) is 0.
    let installation_id = param("installation_id").map_or(0.0, |s| string_to_number(&s));
    let code = param("code").filter(|c| !c.is_empty());
    let safe = installation_id.fract() == 0.0 && installation_id.abs() <= 9_007_199_254_740_991.0;
    let Some(code) = code.filter(|_| safe && installation_id > 0.0) else { return back("failed") };
    let exchange = format!("{}/{}", state.nonce.as_deref().unwrap_or_default(), js_number_text(installation_id));
    let begin = app.store.write(|w| {
        if setup_session(app, w, &state)?.as_deref() != Some(session.as_str()) {
            return Ok(Some("signed-out"));
        }
        let member = w.get(Table::Members, &state.m)?.ok_or_else(AppError::forbidden)?;
        let project = crate::access::live_project(w, &state.p)?.ok_or_else(AppError::forbidden)?;
        if !crate::access::is_admin(&member) || str_of(&project, "workspaceId") != state.w {
            return Err(AppError::forbidden().into());
        }
        let mut status = github_connection::read(w, &state.p, &state.m)?;
        if status.exchange.as_deref() == Some(exchange.as_str()) {
            return Ok(Some(if status.phase == Some(SetupPhase::Connected) { "connected" } else { "interrupted" }));
        }
        status.exchange = Some(exchange.clone());
        status.phase = Some(SetupPhase::Started);
        status.changed_at = now_ms();
        status.save(w, &state.p, &state.m)?;
        Ok(None)
    });
    match begin {
        Ok(Some("signed-out")) => return redirect("/"),
        Ok(Some(outcome)) => return back(outcome),
        Ok(None) => {}
        Err(e) => return server_error(e),
    }
    let outcome = match connect(app, &c, &state, &session, installation_id, &code, &exchange) {
        Ok("connected") => return back("connected"),
        Ok(outcome) => outcome,
        Err(AppError::App { code: "github_connection_interrupted", .. }) => "interrupted",
        Err(e) => {
            tracing::error!("GitHub setup: {e}");
            if matches!(e, AppError::App { code: "conflict", .. }) {
                "taken"
            } else {
                "failed"
            }
        }
    };
    let finish = app.store.write_tracked(|w| {
        let mut status = github_connection::read(w, &state.p, &state.m)?;
        if status.matches(&exchange) {
            status.phase = matches!(outcome, "interrupted" | "signed-out").then_some(SetupPhase::Interrupted);
            if status.phase.is_none() {
                status.exchange = None;
            }
            status.save(w, &state.p, &state.m)?;
            if let Some(project) = w.get(Table::Projects, &state.p)? {
                w.announce(Table::Projects, &project)?;
            }
        }
        Ok(())
    });
    match finish {
        Ok(((), writes)) => {
            crate::scheduler::announce(app, &writes);
            if outcome == "signed-out" {
                redirect("/")
            } else {
                back(outcome)
            }
        }
        Err(e) => server_error(e),
    }
}

/// The `try` of the setup page: whether GitHub lists the installation as the person's, and saving it if so.
// TS: http.ts:231-251
fn connect(
    app: &App,
    c: &GitHubConfig,
    state: &Sent,
    session: &str,
    installation_id: f64,
    code: &str,
    exchange: &str,
) -> AppResult<&'static str> {
    // Reading a field of what GitHub answered throws a TypeError where that is not an object, and a value of the
    // wrong type fails saveInstallation's validator. Neither is a ConvexError, so the page says it failed.
    let thrown = |what: &str| AppError::Internal(anyhow::anyhow!("GitHub's list of installations has no {what}"));
    let token = user_token(&app.outbound, c, code)?;
    let mut found: Option<Value> = None;
    let mut page = 1;
    while page <= INSTALLATION_PAGES && found.is_none() {
        let path = format!("/user/installations?per_page={PER_PAGE}&page={page}");
        let r = gh(&app.outbound, &path, &token, Init::default())?;
        // `r.installations.find((i) => i.id === installationId)`
        let list = r.get("installations").and_then(Value::as_array).ok_or_else(|| thrown("installations"))?;
        for i in list {
            if i.is_null() {
                return Err(thrown("id"));
            }
            if i.get("id").and_then(Value::as_f64) == Some(installation_id) {
                found = Some(i.clone());
                break;
            }
        }
        if list.len() < PER_PAGE {
            break;
        }
        page += 1;
    }
    let Some(found) = found else { return Ok("not-yours") };
    // `found.account?.login ?? fallback`, which saveInstallation's `v.string()` then checks.
    let text = |key: &str, fallback: String| match found.get("account").and_then(|a| a.get(key)) {
        None | Some(Value::Null) => Ok(fallback),
        Some(Value::String(s)) => Ok(s.clone()),
        Some(_) => Err(thrown(key)),
    };
    let account = text("login", js_number_text(installation_id))?;
    let account_type = text("type", "User".to_owned())?;
    let installed = Installed {
        workspace_id: &state.w,
        member_id: &state.m,
        installation_id,
        account: &account,
        account_type: &account_type,
    };
    let (saved, writes) = app
        .store
        .write_tracked(|w| {
            if setup_session(app, w, state)?.as_deref() != Some(session) {
                return Ok(false);
            }
            let mut status = github_connection::read(w, &state.p, &state.m)?;
            if !status.matches(exchange) {
                return Err(AppError::app("github_connection_interrupted", github_connection::INTERRUPTED).into());
            }
            save_installation(w, &installed)?;
            status.phase = Some(SetupPhase::Connected);
            status.installation = None;
            status.save(w, &state.p, &state.m)?;
            Ok(true)
        })
        .map_err(crate::rpc::app_error)?;
    if saved {
        crate::scheduler::announce(app, &writes);
        Ok("connected")
    } else {
        Ok("signed-out")
    }
}

/// GitHub webhooks for the App. The bounded request text is read to verify the signature before parsing JSON.
// TS: http.ts:258-281
async fn webhook(app: Arc<App>, req: Request) -> Response {
    let secret = if app.github_desktop { None } else { app.outbound.env("GITHUB_WEBHOOK_SECRET") };
    let Some(secret) = secret.filter(|s| !s.is_empty()) else {
        return reply(503, &json!({ "error": { "code": "not_configured", "message": "GitHub is not set up" } }));
    };
    let headers = req.headers().clone();
    // `await req.text()`, which today's server reads once to hand the route a body and the route reads again:
    // UTF-8, less a byte order mark each time.
    let bytes = match Limited::new(req.into_body(), WEBHOOK_MAX_BYTES).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(e) if e.downcast_ref::<LengthLimitError>().is_some() => {
            return (StatusCode::PAYLOAD_TOO_LARGE, "FUNCTION_PAYLOAD_TOO_LARGE").into_response();
        }
        Err(e) => return server_error(e),
    };
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes[..]);
    let text = String::from_utf8_lossy(bytes);
    let body = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if !verify_signature(&secret, body, header_text(&headers, "x-hub-signature-256").as_deref()) {
        return reply(401, &json!({ "error": { "code": "unauthorized", "message": "Bad signature" } }));
    }
    let event = header_text(&headers, "x-github-event").unwrap_or_default();
    let delivery = header_text(&headers, "x-github-delivery").unwrap_or_default();
    if event == "ping" {
        return reply(200, &json!({ "result": "pong" }));
    }
    let Ok(payload) = serde_json::from_str::<Value>(body) else {
        return reply(400, &json!({ "error": { "code": "bad_request", "message": "Body must be JSON" } }));
    };
    let Some(d) = digest(&event, &payload, now_ms()).filter(|_| !delivery.is_empty()) else {
        return reply(202, &json!({ "result": "ignored" }));
    };
    let delivery = js_slice(&delivery, 100).to_owned();
    let fingerprint = krnl_identity::Hash32::of(body.as_bytes());
    let ran =
        tokio::task::spawn_blocking(move || crate::sync_host::ingest_verified_github(&app, &delivery, fingerprint, &d))
            .await;
    match ran {
        Ok(Ok(())) => reply(200, &json!({ "result": "ok" })),
        Ok(Err(e)) => server_error(e),
        Err(e) => server_error(e),
    }
}
