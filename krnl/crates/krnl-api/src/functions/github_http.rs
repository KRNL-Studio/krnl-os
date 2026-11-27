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
use super::github_ingest::ingest;
use super::github_lib::{
    digest, gh, hosted_config, read_state, setup_cookie_value, sign_state, user_token, verify_setup_cookie,
    verify_signature, GitHubConfig, Init, State as Sent,
};
use super::github_management::managed;
use super::js::{js_number_text, js_slice};
use super::{now_ms, str_of, Functions, Run};
use crate::remote_auth::session;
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

// TS: hub/convex/lib/github.ts:93 (githubSetupCookie). `headers` are the connectUrl request's.
pub(crate) async fn setup_cookie(app: &Arc<App>, url: &str, headers: &HeaderMap) -> Option<(HeaderValue, Browser)> {
    let c = hosted_config(app)?;
    let url = url::Url::parse(url).ok()?;
    let (_, raw) = url.query_pairs().find(|(key, _)| key == "state")?;
    let state = read_state(&c.webhook_secret, Some(&raw), now_ms())?;
    state.nonce.as_ref()?;
    let browser = browser(app, headers).await.ok()?;
    // The caller connectUrl answered must be the one the session cookie names.
    if let Browser::Hosted(current) = &browser {
        if crate::remote_auth::verified_caller(headers)
            .is_none_or(|v| v.identity.token_identifier != current.verified.identity.token_identifier)
        {
            return None;
        }
    }
    let session = app.store.read(|r| setup_session(app, r, &state, &browser)).ok()??;
    let proof = setup_cookie_value(&c.webhook_secret, &raw, &session);
    // TS: `secure`, which is every origin but plain http on this machine.
    let secure = if app.remote_auth.is_remote() && !session::insecure(app) { "; Secure" } else { "" };
    let cookie = format!("{SETUP_COOKIE}={proof}; Path={SETUP_PATH}; Max-Age=3600; HttpOnly; SameSite=Lax{secure}")
        .parse()
        .ok()?;
    Some((cookie, browser))
}

/// The sign-in a browser holds: the desktop's own, or, on a hosted core, the session its cookie names and who
/// that session is for.
pub(crate) enum Browser {
    Local,
    Hosted(session::Current),
}

impl Browser {
    pub(crate) fn with_renewed_cookie(&self, app: &App, headers: &HeaderMap, answer: Response) -> Response {
        match self {
            Self::Local => answer,
            Self::Hosted(current) => current.with_renewed_cookie(app, headers, answer),
        }
    }
}

async fn browser(app: &Arc<App>, headers: &HeaderMap) -> Result<Browser, Response> {
    if !app.remote_auth.is_remote() {
        return Ok(Browser::Local);
    }
    session::current(app, headers).await.map(Browser::Hosted)
}

// The local sign-in replaces WorkOS's session. On the desktop the binding row changes on sign-in replacement, and
// the launch token changes whenever the App restarts. On a hosted core it is the browser's session, which ends at
// sign-out.
fn setup_session(app: &App, r: &Read, state: &Sent, browser: &Browser) -> anyhow::Result<Option<String>> {
    let (user_id, session) = match browser {
        Browser::Hosted(current) => {
            let token_identifier = &current.verified.identity.token_identifier;
            let Some(user) = crate::access::unique(r, Table::Users, &[("tokenIdentifier", json!(token_identifier))])
                .map_err(|e| anyhow::anyhow!("{e}"))?
            else {
                return Ok(None);
            };
            (json!(str_of(&user, "_id")), format!("{token_identifier}:{}", hex::encode(current.id_hash)))
        }
        Browser::Local => {
            let token = &app.identity.token_identifier;
            let Some(binding) = r.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(token))])? else {
                return Ok(None);
            };
            let Some(user_id) = binding.get("userId").cloned() else { return Ok(None) };
            (user_id, format!("{}:{}", app.token, str_of(&binding, "_id")))
        }
    };
    let Some(member) = r.get(Table::Members, &state.m)? else { return Ok(None) };
    if member.get("removed") == Some(&Value::Bool(true))
        || member.get("workspaceId").and_then(Value::as_str) != Some(&state.w)
        || member.get("userId") != Some(&user_id)
    {
        return Ok(None);
    }
    Ok(Some(session))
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
    let query = req.uri().query().unwrap_or_default();
    // `url.searchParams.get(name)`: the first, decoded.
    let param = |name: &str| {
        url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == name).map(|(_, v)| v.into_owned())
    };
    let (Some(c), Some(raw)) = (hosted_config(&app), param("state")) else { return redirect("/") };
    // A change on GitHub's side or a stale link has no setup to finish.
    let Some(state) = read_state(&c.webhook_secret, Some(&raw), now_ms()).filter(|s| s.nonce.is_some()) else {
        return redirect("/");
    };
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
    if cookie.is_empty() {
        return redirect("/");
    }
    let browser = match browser(&app, req.headers()).await {
        Ok(browser) => browser,
        Err(_) if !app.remote_auth.has_authkit() => return redirect("/"),
        Err(answer) => return answer,
    };
    // `Number(url.searchParams.get('installation_id'))`: Number(null) is 0.
    let installation_id = param("installation_id").map_or(0.0, |s| string_to_number(&s));
    let code = param("code").filter(|c| !c.is_empty());
    // Asking GitHub blocks, as every outbound call here does.
    let core = app.clone();
    match tokio::task::spawn_blocking(move || {
        let answer = setup_answer(&core, c, state, (&raw, &cookie), &browser, installation_id, code);
        (answer, browser)
    })
    .await
    {
        Ok((answer, browser)) => browser.with_renewed_cookie(&app, req.headers(), answer),
        Err(e) => server_error(e),
    }
}

fn setup_answer(
    app: &App,
    c: GitHubConfig,
    state: Sent,
    proof: (&str, &str),
    browser: &Browser,
    installation_id: f64,
    code: Option<String>,
) -> Response {
    let (raw, cookie) = proof;
    let session = app.store.read(|r| setup_session(app, r, &state, browser)).ok().flatten();
    let Some(session) = session.filter(|session| verify_setup_cookie(&c.webhook_secret, raw, session, cookie)) else {
        return redirect("/");
    };
    let back = |outcome: &str| redirect(&format!("/w/{}/p/{}/changelog?github={outcome}", state.w, state.p));
    let safe = installation_id.fract() == 0.0 && installation_id.abs() <= 9_007_199_254_740_991.0;
    let Some(code) = code.filter(|_| safe && installation_id > 0.0) else { return back("failed") };
    match connect(app, &c, &state, browser, &session, installation_id, &code) {
        Ok("signed-out") => redirect("/"),
        Ok(outcome) => back(outcome),
        Err(e) => {
            tracing::error!("GitHub setup: {e}");
            let taken = matches!(e, AppError::App { code: "conflict", .. });
            back(if taken { "taken" } else { "failed" })
        }
    }
}

/// The `try` of the setup page: whether GitHub lists the installation as the person's, and saving it if so.
// TS: http.ts:231-251
fn connect(
    app: &App,
    c: &GitHubConfig,
    state: &Sent,
    browser: &Browser,
    session: &str,
    installation_id: f64,
    code: &str,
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
            // TS: githubSessionActive, asked again before saving.
            let live = match browser {
                Browser::Local => true,
                Browser::Hosted(current) => app.remote_auth.sessions.live(&current.id_hash),
            };
            if !live || setup_session(app, w, state, browser)?.as_deref() != Some(session) {
                return Ok(false);
            }
            save_installation(w, &installed)?;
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
    let ran = tokio::task::spawn_blocking(move || {
        let ((), writes) = app
            .store
            .write_tracked(|w| ingest(w, &delivery, &d).map_err(anyhow::Error::from))
            .map_err(crate::rpc::app_error)?;
        crate::scheduler::announce(&app, &writes);
        Ok::<_, AppError>(())
    })
    .await;
    match ran {
        Ok(Ok(())) => reply(200, &json!({ "result": "ok" })),
        Ok(Err(e)) => server_error(e),
        Err(e) => server_error(e),
    }
}
