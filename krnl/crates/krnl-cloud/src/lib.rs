//! The KRNL Cloud dashboard and its SQLCipher control records.

mod db;
mod gateway;
pub mod policy;

use std::collections::HashMap;
use std::env;
use std::fmt::Write as _;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit};
use anyhow::{ensure, Context, Result};
use axum::body::HttpBody;
use axum::extract::{DefaultBodyLimit, FromRequest, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use axum::{Form, Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use krnl_api::remote_auth::browser::{cookie, http_only_cookie, keyed_hash, random_token, request_origin_allowed};
use krnl_api::remote_auth::{AuthKitConfig, DashboardAuth, DashboardAuthError, CALLBACK};
use serde::Deserialize;
use subtle::ConstantTimeEq;
use url::{Position, Url};
use zeroize::Zeroizing;

use db::{ControlDb, NewSession, NewWorkspace, Plan, Reservation};

const FLOW_COOKIE: &str = "__Host-krnl_cloud_flow";
const SESSION_COOKIE: &str = "__Host-krnl_cloud_session";
const COOKIE_ATTRS: &str = "Path=/; Secure; SameSite=Lax";
const FLOW_SECS: u64 = 10 * 60;
const SESSION_SECS: u64 = 24 * 60 * 60;

type HttpResult<T> = std::result::Result<T, StatusCode>;

pub struct Config {
    pub listen: SocketAddr,
    gateway: gateway::Config,
    callback: Url,
    logout_return: Url,
    auth: DashboardAuth,
    db_path: PathBuf,
    db_key: Zeroizing<[u8; 32]>,
    cookie_key: Zeroizing<[u8; 32]>,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        Self::read(|name| env::var(name).ok())
    }

    fn read(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let required = |name| get(name).filter(|v| !v.is_empty()).with_context(|| format!("{name} is required"));
        let key = |name| -> Result<Zeroizing<[u8; 32]>> {
            let text = Zeroizing::new(required(name)?);
            let mut key = Zeroizing::new([0; 32]);
            hex::decode_to_slice(text.as_bytes(), key.as_mut())
                .map_err(|_| anyhow::anyhow!("{name} needs 32 random bytes in hex"))?;
            ensure!(*key != [0; 32], "{name} needs 32 random bytes in hex");
            Ok(key)
        };
        let db_key = key("KRNL_CLOUD_DB_KEY_HEX")?;
        let cookie_key = key("KRNL_CLOUD_COOKIE_KEY_HEX")?;
        ensure!(db_key != cookie_key, "the cloud database and cookie keys must be different");
        let callback = parse_callback(&required("KRNL_CLOUD_CALLBACK_URL")?)?;
        let logout_return = parse_logout_return(&required("KRNL_CLOUD_LOGOUT_RETURN_URL")?, &callback)?;
        let gateway = gateway::Config::new(
            required("KRNL_CLOUD_BASE_DOMAIN")?,
            &callback,
            get("KRNL_CLOUD_TRUSTED_FLY_PROXIES").as_deref(),
        )?;
        Ok(Self {
            listen: get("KRNL_CLOUD_LISTEN")
                .unwrap_or_else(|| "127.0.0.1:8080".into())
                .parse()
                .context("KRNL_CLOUD_LISTEN must be a socket address")?,
            gateway,
            callback,
            logout_return,
            auth: DashboardAuth::new(AuthKitConfig {
                client_id: required("KRNL_CLOUD_WORKOS_CLIENT_ID")?,
                api_key: required("KRNL_WORKOS_API_KEY")?,
            })?,
            db_path: required("KRNL_CLOUD_DB_PATH")?.into(),
            db_key,
            cookie_key,
        })
    }
}

fn parse_callback(text: &str) -> Result<Url> {
    let error = "KRNL_CLOUD_CALLBACK_URL must be an exact HTTPS URL ending in /auth/callback";
    let url = Url::parse(text).context(error)?;
    ensure!(
        url.as_str() == text
            && url.scheme() == "https"
            && url.has_host()
            && url.path() == CALLBACK
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        error
    );
    Ok(url)
}

fn parse_logout_return(text: &str, callback: &Url) -> Result<Url> {
    let error = "KRNL_CLOUD_LOGOUT_RETURN_URL must be an exact HTTPS URL on the dashboard origin";
    let url = Url::parse(text).context(error)?;
    ensure!(
        url.as_str() == text
            && url.scheme() == "https"
            && url.origin() == callback.origin()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        error
    );
    Ok(url)
}

type RefreshLocks = Mutex<HashMap<[u8; 32], Arc<tokio::sync::Mutex<()>>>>;

struct Dashboard {
    db: ControlDb,
    gateway: gateway::Gateway,
    auth: DashboardAuth,
    callback: Url,
    logout_return: Url,
    origin: String,
    flow_key: Zeroizing<[u8; 32]>,
    session_key: Zeroizing<[u8; 32]>,
    csrf_key: Zeroizing<[u8; 32]>,
    refresh_cipher: Aes256Gcm,
    refresh_locks: RefreshLocks,
}

impl Dashboard {
    fn new(config: Config) -> Result<Self> {
        let derive = |purpose: &str| Zeroizing::new(keyed_hash(&config.cookie_key, purpose.as_bytes()));
        let refresh_key = derive("krnl-cloud refresh/v1");
        Ok(Self {
            db: ControlDb::open(&config.db_path, &config.db_key)?,
            gateway: gateway::Gateway::new(config.gateway),
            origin: config.callback.origin().ascii_serialization(),
            callback: config.callback,
            logout_return: config.logout_return,
            auth: config.auth,
            flow_key: derive("krnl-cloud flow/v1"),
            session_key: derive("krnl-cloud session/v1"),
            csrf_key: derive("krnl-cloud csrf/v1"),
            refresh_cipher: Aes256Gcm::new((&*refresh_key).into()),
            refresh_locks: Mutex::default(),
        })
    }

    async fn account(&self, digest: [u8; 32]) -> HttpResult<String> {
        if let Some(owner) = db_result(self.db.run(move |conn| db::session_owner(conn, digest, now())).await)? {
            return Ok(owner);
        }
        // WorkOS can rotate refresh tokens. Only one request refreshes a session at a time.
        let lock = self.refresh_lock(digest)?;
        let _guard = lock.lock().await;
        let session = db_result(self.db.run(move |conn| db::session(conn, digest, now())).await)?
            .ok_or(StatusCode::UNAUTHORIZED)?;
        if session.access_until > now() {
            return Ok(session.account);
        }
        let refresh = self.refresh_session(digest, session).await?;
        db_result(
            self.db.run(move |conn| db::keep_refresh(conn, digest, refresh.access_until, refresh.ciphertext)).await,
        )?
        .ok_or(StatusCode::UNAUTHORIZED)
    }

    fn refresh_lock(&self, digest: [u8; 32]) -> HttpResult<Arc<tokio::sync::Mutex<()>>> {
        let mut locks = self.refresh_locks.lock().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        Ok(locks.entry(digest).or_default().clone())
    }

    async fn refresh_session(&self, digest: [u8; 32], session: db::Session) -> HttpResult<gateway::Refresh> {
        let result = async {
            let invalid = StatusCode::UNAUTHORIZED;
            let (nonce, ciphertext) = session.refresh_ciphertext.split_first_chunk::<12>().ok_or(invalid)?;
            let material = Zeroizing::new(
                self.refresh_cipher
                    .decrypt(nonce.into(), Payload { msg: ciphertext, aad: &digest })
                    .map_err(|_| invalid)?,
            );
            let identity =
                self.auth.refresh(std::str::from_utf8(&material).map_err(|_| invalid)?).await.map_err(|error| {
                    match error {
                        DashboardAuthError::Refused => invalid,
                        DashboardAuthError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
                    }
                })?;
            let refresh = Zeroizing::new(identity.refresh_token);
            if identity.subject != session.subject || identity.sid != session.sid {
                return Err(invalid);
            }
            let ciphertext = self.seal_refresh(&digest, refresh.as_bytes())?;
            Ok(gateway::Refresh {
                access_until: identity.access_until,
                ciphertext,
                access_token: identity.access_token,
            })
        }
        .await;
        if matches!(result, Err(StatusCode::UNAUTHORIZED)) {
            db_result(self.db.run(move |conn| db::logout(conn, digest, now())).await)?;
        }
        result
    }

    fn csrf_token(&self, digest: &[u8; 32]) -> String {
        URL_SAFE_NO_PAD.encode(keyed_hash(&self.csrf_key, digest))
    }

    fn check_csrf(&self, digest: &[u8; 32], headers: &HeaderMap, token: Option<&str>) -> HttpResult<()> {
        let valid = request_origin_allowed(headers, |origin| origin == self.origin)
            && self.csrf_token(digest).as_bytes().ct_eq(token.unwrap_or_default().as_bytes()).into();
        if valid {
            Ok(())
        } else {
            Err(StatusCode::FORBIDDEN)
        }
    }

    fn seal_refresh(&self, digest: &[u8; 32], refresh: &[u8]) -> HttpResult<Vec<u8>> {
        let mut nonce = [0; 12];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut nonce);
        let sealed = self
            .refresh_cipher
            .encrypt((&nonce).into(), Payload { msg: refresh, aad: digest })
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        let mut envelope = nonce.to_vec();
        envelope.extend(sealed);
        Ok(envelope)
    }
}

/// WorkOS's signed auth_time records active authentication even after an SSO redirect or refresh.
pub fn require_fresh_sign_in(authenticated_at: Option<i64>, now: i64, max_age: Duration) -> HttpResult<()> {
    let fresh = authenticated_at
        .filter(|&at| at >= 0)
        .and_then(|at| now.checked_sub(at))
        .and_then(|age| u64::try_from(age).ok())
        .is_some_and(|age| Duration::from_secs(age) <= max_age);
    if fresh {
        Ok(())
    } else {
        Err(StatusCode::UNAUTHORIZED)
    }
}

pub fn router(config: Config) -> Result<Router> {
    let state = Arc::new(Dashboard::new(config)?);
    let dashboard = Router::new()
        .route("/", get(dashboard))
        .route("/signup", get(signup))
        .route("/login", get(login))
        .route(CALLBACK, get(callback))
        .route("/logout", post(logout))
        .route("/workspaces", post(create_workspace))
        .route("/workspaces/{id}/status", get(workspace_status))
        .route("/workspaces/{id}/open", get(gateway::open_workspace).post(gateway::issue_handoff))
        .route("/workspace-open.js", get(gateway::open_script))
        .layer(DefaultBodyLimit::max(8 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), dashboard_boundary))
        .with_state(state.clone());
    Ok(Router::new().fallback_service(dashboard).layer(middleware::from_fn_with_state(state, gateway::route_host)))
}

async fn dashboard_boundary(State(state): State<Arc<Dashboard>>, req: Request, next: Next) -> Response {
    let expected = &state.callback[Position::BeforeHost..Position::AfterPort];
    let mut hosts = req.headers().get_all(header::HOST).iter();
    let host = hosts.next();
    let authority = req.uri().authority();
    let matches = |host: &str| host.eq_ignore_ascii_case(expected);
    let allowed = (host.is_some() || authority.is_some())
        && hosts.next().is_none()
        && host.is_none_or(|host| host.to_str().is_ok_and(matches))
        && authority.is_none_or(|authority| matches(authority.as_str()));
    // A form submitted from a no-referrer page carries a null Origin in Chromium.
    let referrer =
        if matches!(req.uri().path(), "/signup" | "/login" | CALLBACK) { "no-referrer" } else { "same-origin" };
    // Chromium checks form-action again on the redirect from the sign-out form.
    let csp = if req.uri().path() == "/" {
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://api.workos.com/user_management/sessions/logout"
    } else {
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    };
    let mut res = if allowed { next.run(req).await } else { StatusCode::MISDIRECTED_REQUEST.into_response() };
    if res.status() == StatusCode::SERVICE_UNAVAILABLE && res.body().is_end_stream() {
        res = (StatusCode::SERVICE_UNAVAILABLE, "KRNL Cloud is temporarily unavailable. Try again in a moment.")
            .into_response();
    }
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static(referrer));
    headers.entry(header::CONTENT_SECURITY_POLICY).or_insert(HeaderValue::from_static(csp));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    res
}

fn now() -> i64 {
    jiff::Timestamp::now().as_second()
}

fn db_result<T>(result: Result<T>) -> HttpResult<T> {
    result.map_err(|_| {
        tracing::error!("cloud control database operation failed");
        StatusCode::SERVICE_UNAVAILABLE
    })
}

fn cookie_digest(headers: &HeaderMap, name: &str, key: &[u8; 32]) -> Option<[u8; 32]> {
    let token = cookie(headers, name)?;
    (token.len() == 43 && token.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')))
        .then(|| keyed_hash(key, token.as_bytes()))
}

fn session_digest(state: &Dashboard, headers: &HeaderMap) -> HttpResult<[u8; 32]> {
    cookie_digest(headers, SESSION_COOKIE, &state.session_key).ok_or(StatusCode::UNAUTHORIZED)
}

async fn signup(State(state): State<Arc<Dashboard>>, method: Method) -> HttpResult<Response> {
    start_sign_in(&state, method, true).await
}

async fn login(State(state): State<Arc<Dashboard>>, method: Method) -> HttpResult<Response> {
    start_sign_in(&state, method, false).await
}

async fn start_sign_in(state: &Dashboard, method: Method, signup: bool) -> HttpResult<Response> {
    if method != Method::GET {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let token = random_token();
    let digest = keyed_hash(&state.flow_key, token.as_bytes());
    let (oauth_state, verifier) = (random_token(), random_token());
    let url = state.auth.authorization_url(&state.callback, &oauth_state, &verifier, signup);
    db_result(
        state
            .db
            .run(move |conn| {
                let now = now();
                db::start_flow(conn, digest, oauth_state, verifier, now, now + FLOW_SECS as i64)
            })
            .await,
    )?;
    let mut response = Redirect::to(url.as_str()).into_response();
    response.headers_mut().insert(header::SET_COOKIE, http_only_cookie(FLOW_COOKIE, &token, COOKIE_ATTRS, FLOW_SECS));
    Ok(response)
}

#[derive(Deserialize)]
struct CallbackQuery {
    code: Option<String>,
    state: String,
}

async fn callback(
    State(state): State<Arc<Dashboard>>,
    method: Method,
    headers: HeaderMap,
    query: Result<Query<CallbackQuery>, axum::extract::rejection::QueryRejection>,
) -> Response {
    if method != Method::GET {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let flow = async {
        let digest = cookie_digest(&headers, FLOW_COOKIE, &state.flow_key).ok_or(StatusCode::BAD_REQUEST)?;
        let Query(CallbackQuery { code, state: oauth_state }) = query.map_err(|_| StatusCode::BAD_REQUEST)?;
        let verifier = db_result(state.db.run(move |conn| db::consume_flow(conn, digest, &oauth_state)).await)?
            .ok_or(StatusCode::BAD_REQUEST)?;
        Ok((code, verifier))
    }
    .await;
    let (result, consumed) = match flow {
        Ok((code, verifier)) => (finish_sign_in(&state, &headers, code.as_deref(), &verifier).await, true),
        Err(status) => (Err(status), false),
    };
    let mut response = match result {
        Ok(response) => response,
        Err(status) => {
            (status, page(r#"<h1>Sign-in failed</h1><p><a href="/login">Try again</a></p>"#)).into_response()
        }
    };
    if consumed {
        response.headers_mut().append(header::SET_COOKIE, http_only_cookie(FLOW_COOKIE, "", COOKIE_ATTRS, 0));
    }
    response
}

async fn finish_sign_in(
    state: &Dashboard,
    headers: &HeaderMap,
    code: Option<&str>,
    verifier: &str,
) -> HttpResult<Response> {
    let code = code.filter(|code| (1..=1024).contains(&code.len())).ok_or(StatusCode::BAD_REQUEST)?;
    let identity = state.auth.exchange(code, verifier).await.map_err(|error| match error {
        DashboardAuthError::Refused => StatusCode::UNAUTHORIZED,
        DashboardAuthError::Unavailable => StatusCode::BAD_GATEWAY,
    })?;
    let token = random_token();
    let digest = keyed_hash(&state.session_key, token.as_bytes());
    let refresh = Zeroizing::new(identity.refresh_token);
    let ciphertext = state.seal_refresh(&digest, refresh.as_bytes())?;
    let prior = session_digest(state, headers).ok();
    db_result(
        state
            .db
            .run(move |conn| {
                let now = now();
                let session = NewSession {
                    digest,
                    sid: identity.sid,
                    access_until: identity.access_until,
                    refresh_ciphertext: ciphertext,
                    authenticated_at: identity.authenticated_at,
                    expires_at: now + SESSION_SECS as i64,
                };
                db::start_session(conn, &identity.subject, session, prior, now)
            })
            .await,
    )?;
    let mut response = Redirect::to("/").into_response();
    response
        .headers_mut()
        .insert(header::SET_COOKIE, http_only_cookie(SESSION_COOKIE, &token, COOKIE_ATTRS, SESSION_SECS));
    Ok(response)
}

#[derive(Deserialize)]
struct LogoutForm {
    csrf_token: String,
}

async fn logout(State(state): State<Arc<Dashboard>>, request: Request) -> HttpResult<Response> {
    let digest = session_digest(&state, request.headers())?;
    if let Some(token) = request.headers().get("x-csrf-token") {
        state.check_csrf(&digest, request.headers(), token.to_str().ok())?;
    } else {
        let headers = request.headers().clone();
        let Form(form) = Form::<LogoutForm>::from_request(request, &state).await.map_err(|_| StatusCode::FORBIDDEN)?;
        state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
    }
    let sid = db_result(state.db.run(move |conn| db::logout(conn, digest, now())).await)?;
    let url = sid.map(|sid| DashboardAuth::logout_url(&sid, &state.logout_return));
    let mut response = Redirect::to(url.as_deref().unwrap_or("/")).into_response();
    response.headers_mut().insert(header::SET_COOKIE, http_only_cookie(SESSION_COOKIE, "", COOKIE_ATTRS, 0));
    Ok(response)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkspaceRequest {
    display_name: String,
    slug: String,
    plan: Plan,
    seats: u32,
    csrf_token: Option<String>,
}

async fn create_workspace(State(state): State<Arc<Dashboard>>, request: Request) -> HttpResult<Response> {
    let headers = request.headers().clone();
    let digest = session_digest(&state, &headers)?;
    state.account(digest).await?;
    let is_form = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(';').next() == Some("application/x-www-form-urlencoded"));
    let payload = if is_form {
        let Form(form) =
            Form::<WorkspaceRequest>::from_request(request, &state).await.map_err(|_| StatusCode::BAD_REQUEST)?;
        state.check_csrf(&digest, &headers, form.csrf_token.as_deref())?;
        form
    } else {
        state.check_csrf(&digest, &headers, headers.get("x-csrf-token").and_then(|v| v.to_str().ok()))?;
        Json::<WorkspaceRequest>::from_request(request, &state).await.map_err(|error| error.status())?.0
    };
    let result = reserve_workspace(&state, digest, payload).await;
    if !is_form {
        return result.map(|workspace| (StatusCode::CREATED, Json(workspace)).into_response());
    }
    Ok(match result {
        Ok(_) => Redirect::to("/").into_response(),
        Err(status) => {
            let message = match status {
                StatusCode::CONFLICT => "That slug is taken.",
                StatusCode::UNPROCESSABLE_ENTITY => "Check the display name, slug and number of seats.",
                _ => "The workspace reservation failed.",
            };
            (status, page(&format!(r#"<h1>{message}</h1><p><a href="/">Back to your workspaces</a></p>"#)))
                .into_response()
        }
    })
}

async fn reserve_workspace(
    state: &Dashboard,
    digest: [u8; 32],
    payload: WorkspaceRequest,
) -> HttpResult<db::Workspace> {
    let display_name = payload.display_name.trim();
    if display_name.is_empty()
        || display_name.chars().count() > 120
        || display_name.chars().any(char::is_control)
        || !payload.plan.accepts(payload.seats)
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let slug = db::normalise_slug(&payload.slug).ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
    let new = NewWorkspace { display_name: display_name.to_owned(), slug, plan: payload.plan, seats: payload.seats };
    match db_result(state.db.run(move |conn| db::reserve_workspace(conn, digest, new)).await)? {
        Reservation::Created(workspace) => Ok(workspace),
        Reservation::Taken => Err(StatusCode::CONFLICT),
        Reservation::SignedOut => Err(StatusCode::UNAUTHORIZED),
    }
}

async fn workspace_status(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> HttpResult<Json<db::Workspace>> {
    let owner = state.account(session_digest(&state, &headers)?).await?;
    let workspace = db_result(state.db.run(move |conn| db::workspace_status(conn, &owner, &id, now())).await)?
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(Json(workspace))
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn page(content: &str) -> Html<String> {
    Html(format!(
        r#"<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>KRNL Cloud</title><main>{content}</main></html>"#
    ))
}

async fn dashboard(State(state): State<Arc<Dashboard>>, headers: HeaderMap) -> HttpResult<Html<String>> {
    let digest = session_digest(&state, &headers);
    let account = match digest {
        Ok(digest) => state.account(digest).await.map(|owner| (digest, owner)),
        Err(error) => Err(error),
    };
    let (digest, owner) = match account {
        Ok(account) => account,
        Err(StatusCode::UNAUTHORIZED) => {
            return Ok(page(r#"<h1>KRNL Cloud</h1><p><a href="/signup">Sign up</a> <a href="/login">Sign in</a></p>"#));
        }
        Err(error) => return Err(error),
    };
    let workspaces = db_result(state.db.run(move |conn| db::workspaces(conn, &owner, now())).await)?;
    let csrf = state.csrf_token(&digest);
    let mut list = String::new();
    for workspace in workspaces {
        let name = escape_html(&workspace.display_name);
        let slug = escape_html(workspace.slug.as_deref().unwrap_or_default());
        let status = match workspace.status.as_str() {
            "pending_checkout" => "Pending checkout",
            "reservation_expired" => "Reservation expired",
            other => other,
        };
        let status = escape_html(status);
        let action = gateway::open_link(&workspace);
        write!(list, r#"<li><a href="/workspaces/{}/status">{name}</a> {slug} · {status}{action}</li>"#, workspace.id)
            .expect("writing to a string");
    }
    let workspaces = if list.is_empty() { "<p>No workspaces yet.</p>".into() } else { format!("<ul>{list}</ul>") };
    Ok(page(&format!(
        r#"<h1>Your workspaces</h1>{workspaces}
<h2>Reserve a workspace</h2>
<form action="/workspaces" method="post">
<input type="hidden" name="csrf_token" value="{csrf}">
<p><label>Display name <input name="display_name" required maxlength="120"></label></p>
<p><label>Slug <input name="slug" required minlength="3" maxlength="40"></label></p>
<fieldset><legend>Plan</legend>
<label><input type="radio" name="plan" value="solo" checked> Solo</label>
<label><input type="radio" name="plan" value="team"> Team</label>
</fieldset>
<p><label>Seats <input name="seats" type="number" min="1" value="1" required></label></p>
<button type="submit">Reserve workspace</button>
</form>
<form action="/logout" method="post">
<input type="hidden" name="csrf_token" value="{csrf}">
<button type="submit">Sign out</button>
</form>"#
    )))
}

#[cfg(test)]
mod tests;
