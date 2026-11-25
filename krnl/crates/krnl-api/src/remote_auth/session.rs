//! How a browser signs in to a hosted core and stays signed in, with nothing it can leak but a short-lived
//! token.
//!
//! - `GET /auth/sign-in` is a plain page (no script) with one field. `POST /auth/sign-in` takes the static
//!   token typed there (`--auth-mode token`), checks it, and answers with a session cookie,
//!   `__Host-krnl_session` (`Secure; HttpOnly; SameSite=Lax; Path=/`, no `Domain`, so no sibling host can
//!   plant or shadow it; `SameSite=None` when the dashboard below is on another site, so a browser keeps
//!   the cookie its cross-site fetch sets), and the readable hint `krnl_signed_in=1` the UI's first script looks for, then
//!   sends the browser to `/`. Only a core told it is reached over plain http on this machine
//!   (`--public-origin http://127.0.0.1:...`, `localhost` or `[::1]`: local development) names it
//!   `krnl_session`, without `Secure`. A request carrying the session cookie
//!   more than once is no session.
//! - `POST /auth/session` with `{ "token": ... }` does the same for any token this core verifies, a static
//!   token or a WorkOS access token: it is how KRNL Cloud's sign-in (WorkOS AuthKit, run by the control
//!   plane) hands a browser to the workspace's core once WorkOS has signed the person in. The cookie it
//!   sets never outlives the token it was made from. The dashboard may be on another origin of the same
//!   site when it is configured (`--workos-allowed-origin` / `KRNL_WORKOS_ALLOWED_ORIGIN`): that one exact
//!   origin, and no other, is answered with credentialed CORS here (a preflight included).
//! - `POST /api/auth/token` (JSON, from the page's own origin) trades the cookie for `{ user, accessToken,
//!   expiresAt }`: an access token good for ten minutes and no longer than the session, which the UI sends
//!   as its bearer token (hub/desktop/authkit.tsx). `POST /api/auth/signout` ends the session.
//!
//! The cookie signs in nothing else: every other route still needs a bearer token, so no page on another
//! site can make a browser's request count as its person's. A sign-in or session request that a browser
//! says came from another site (`Origin`, `Sec-Fetch-Site`) is refused. Sessions are held in memory: a
//! restart signs every browser out.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::Verified;
use crate::{json_answer, App};

/// What a session's access token starts with.
pub(crate) const ACCESS_PREFIX: &str = "krnls1.";
/// The session cookie on plain-http local development only (`cookie_name`).
pub(crate) const COOKIE: &str = "krnl_session";
/// The session cookie everywhere else: the `__Host-` prefix makes the browser refuse it unless it is
/// `Secure`, `Path=/` and has no `Domain`.
pub(crate) const HOST_COOKIE: &str = "__Host-krnl_session";
pub(crate) const HINT: &str = "krnl_signed_in";
/// How long a session lasts at most, and an access token.
const SESSION_SECONDS: u64 = 12 * 60 * 60;
const ACCESS_SECONDS: u64 = 10 * 60;
/// The most sessions held; past it the one ending soonest is dropped.
const MAX_SESSIONS: usize = 10_000;

pub(crate) const SIGN_IN: &str = "/auth/sign-in";
pub(crate) const SESSION: &str = "/auth/session";
pub(crate) const TOKEN: &str = "/api/auth/token";
pub(crate) const SIGN_OUT: &str = "/api/auth/signout";

struct Live {
    verified: Verified,
    expires: u64,
}

/// The sessions this core holds, by their id's hash, and the key its access tokens are signed with.
pub(crate) struct Sessions {
    key: [u8; 32],
    live: Mutex<HashMap<[u8; 32], Live>>,
}

impl Default for Sessions {
    fn default() -> Self {
        let mut key = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut key);
        Sessions { key, live: Mutex::default() }
    }
}

fn now() -> u64 {
    jiff::Timestamp::now().as_second().max(0) as u64
}

fn hash(id: &str) -> [u8; 32] {
    Sha256::digest(id.as_bytes()).into()
}

fn mac(key: &[u8; 32], message: &str) -> String {
    let mut m = Hmac::<Sha256>::new_from_slice(key).expect("any key length");
    m.update(message.as_bytes());
    URL_SAFE_NO_PAD.encode(m.finalize().into_bytes())
}

/// Every value of cookie `name` in a request's `Cookie` headers.
fn cookies<'h>(headers: &'h HeaderMap, name: &str) -> Vec<&'h str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .filter(|(n, _)| *n == name)
        .map(|(_, v)| v.trim())
        .collect()
}

/// The value of cookie `name` in a request's `Cookie` headers, when it is there exactly once: a cookie
/// sent twice (one of them planted by another host) names no session.
pub(crate) fn cookie<'h>(headers: &'h HeaderMap, name: &str) -> Option<&'h str> {
    match cookies(headers, name).as_slice() {
        [one] => Some(one),
        _ => None,
    }
}

/// Whether this core is reached over plain http on this machine, as its public origin says: local
/// development only. A public origin of `http://` on any other host still gets the `__Host-`, `Secure`
/// cookie: a session cookie is never sent in the clear across a network.
pub(crate) fn insecure(app: &App) -> bool {
    app.public_origin.get().is_some_and(plain_http_loopback)
}

/// `http://` on a loopback host (`localhost`, `127.0.0.1`, `[::1]`).
pub(crate) fn plain_http_loopback(origin: &url::Url) -> bool {
    origin.scheme() == "http" && origin.host_str().is_some_and(super::is_loopback)
}

/// The session cookie's name on this core (`HOST_COOKIE`, or `COOKIE` on plain http).
pub(crate) fn cookie_name(app: &App) -> &'static str {
    if insecure(app) {
        COOKIE
    } else {
        HOST_COOKIE
    }
}

impl Sessions {
    /// A new session for `verified`, ending in `SESSION_SECONDS` or when its sign-in does: its id (the
    /// cookie's value) and when it ends.
    pub(crate) fn create(&self, mut verified: Verified) -> (String, u64) {
        let now = now();
        let expires = verified.expires_at.map_or(now + SESSION_SECONDS, |e| e.min(now + SESSION_SECONDS));
        verified.expires_at = Some(expires);
        let mut raw = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut raw);
        let id = URL_SAFE_NO_PAD.encode(raw);
        let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        live.retain(|_, s| s.expires > now);
        if live.len() >= MAX_SESSIONS {
            if let Some(soonest) = live.iter().min_by_key(|(_, s)| s.expires).map(|(k, _)| *k) {
                live.remove(&soonest);
            }
        }
        live.insert(hash(&id), Live { verified, expires });
        (id, expires)
    }

    fn by_hash(&self, id_hash: &[u8; 32]) -> Option<(Verified, u64)> {
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        live.get(id_hash).filter(|s| s.expires > now()).map(|s| (s.verified.clone(), s.expires))
    }

    /// Whether the session `id_hash` has not ended.
    pub(crate) fn live(&self, id_hash: &[u8; 32]) -> bool {
        self.by_hash(id_hash).is_some()
    }

    /// The session a request's cookie names, if it is live.
    pub(crate) fn by_cookie(&self, headers: &HeaderMap, name: &str) -> Option<([u8; 32], Verified, u64)> {
        let id = cookie(headers, name).filter(|v| (20..=100).contains(&v.len()))?;
        let id_hash = hash(id);
        self.by_hash(&id_hash).map(|(v, e)| (id_hash, v, e))
    }

    pub(crate) fn end(&self, headers: &HeaderMap, name: &str) {
        let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        for id in cookies(headers, name) {
            live.remove(&hash(id));
        }
    }

    /// An access token for the session `id_hash`, ending in `ACCESS_SECONDS` or with the session.
    pub(crate) fn access_token(&self, id_hash: &[u8; 32], session_ends: u64) -> (String, u64) {
        let exp = (now() + ACCESS_SECONDS).min(session_ends);
        let body = format!("{ACCESS_PREFIX}{}.{exp}", hex::encode(id_hash));
        let sig = mac(&self.key, &body);
        (format!("{body}.{sig}"), exp)
    }

    /// Who an access token signs in: its signature good, not run out, and its session not ended.
    pub(crate) fn verify_access(&self, token: &str) -> Option<Verified> {
        let rest = token.strip_prefix(ACCESS_PREFIX)?;
        let mut parts = rest.split('.');
        let (id, exp, sig) = (parts.next()?, parts.next()?, parts.next()?);
        if parts.next().is_some() {
            return None;
        }
        let want = mac(&self.key, &format!("{ACCESS_PREFIX}{id}.{exp}"));
        if !bool::from(want.as_bytes().ct_eq(sig.as_bytes())) {
            return None;
        }
        let exp: u64 = exp.parse().ok()?;
        if exp <= now() {
            return None;
        }
        let id_hash: [u8; 32] = hex::decode(id).ok()?.try_into().ok()?;
        let (mut verified, ends) = self.by_hash(&id_hash)?;
        verified.expires_at = Some(exp.min(ends));
        Some(verified)
    }
}

// ----- The routes -----

/// Whether a browser says this request came from this core's own pages: `Sec-Fetch-Site` same-origin
/// (or `none`, typed by the person), and an `Origin`, if any, naming this host or the public origin.
fn same_origin(app: &App, headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if !matches!(site, "same-origin" | "none") {
            return false;
        }
    }
    let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) else { return true };
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let public = app.public_origin.get().map(|o| o.origin().ascii_serialization());
    origin == format!("https://{host}") || origin == format!("http://{host}") || public.as_deref() == Some(origin)
}

/// The dashboard origin `--workos-allowed-origin` names, if any: the one other origin `/auth/session`
/// answers, with credentials.
pub(crate) fn allowed_dashboard<'h>(app: &App, headers: &'h HeaderMap) -> Option<&'h str> {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())?;
    let allowed = app.session_origin.get()?;
    (origin == allowed.as_str()).then_some(origin)
}

/// Checks a `--workos-allowed-origin`: one exact `https://host[:port]` (or `http://` on a loopback host).
pub fn parse_allowed_origin(text: &str) -> anyhow::Result<String> {
    let url = crate::storage::parse_public_origin(text)
        .map_err(|e| anyhow::anyhow!("{}", e.to_string().replace("--public-origin", "--workos-allowed-origin")))?;
    let host = url.host_str().unwrap_or_default();
    anyhow::ensure!(
        url.scheme() == "https" || super::is_loopback(host),
        "--workos-allowed-origin must be https:// (or http:// on this machine)"
    );
    Ok(url.origin().ascii_serialization())
}

/// Marks `res` readable, with credentials, by the allowed dashboard `origin`, and only by it.
fn dashboard_cors(mut res: Response, origin: &str) -> Response {
    let h = res.headers_mut();
    if let Ok(v) = HeaderValue::from_str(origin) {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
        h.insert(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
    }
    h.append(header::VARY, HeaderValue::from_static("Origin"));
    res
}

/// Whether origins `a` and `b` are guaranteed to be the same site without a Public Suffix List:
/// identical scheme and identical host. Any different host (including a public suffix and its
/// subdomain such as `fly.dev` vs `ws.fly.dev`, or sibling subdomains) is treated as cross-site so
/// the browser never discards the session cookie on a credentialed fetch.
fn same_site(a: &url::Url, b: &url::Url) -> bool {
    let (Some(x), Some(y)) = (a.host_str(), b.host_str()) else { return false };
    a.scheme() == b.scheme() && x.eq_ignore_ascii_case(y)
}

/// Whether the dashboard that hands browsers sessions (`--workos-allowed-origin`) is another site than
/// this core's public origin (or this core has none to tell by): its fetch's answer sets the session
/// cookie, and a browser keeps a cookie a cross-site fetch sets only when it is `SameSite=None; Secure`.
pub(crate) fn cross_site_dashboard(app: &App) -> bool {
    let Some(dashboard) = app.session_origin.get().and_then(|o| url::Url::parse(o).ok()) else { return false };
    !app.public_origin.get().is_some_and(|public| same_site(public, &dashboard))
}

/// The cookies' attributes: `SameSite=Lax`, unless a dashboard on another site sets them
/// (`cross_site_dashboard`), when `SameSite=None` (always with `Secure`, which `None` needs).
fn cookie_attrs(app: &App) -> &'static str {
    if insecure(app) {
        "Path=/; SameSite=Lax"
    } else if cross_site_dashboard(app) {
        "Path=/; Secure; SameSite=None"
    } else {
        "Path=/; Secure; SameSite=Lax"
    }
}

fn session_cookies(app: &App, id: &str, expires: u64) -> [HeaderValue; 2] {
    let age = expires.saturating_sub(now());
    let (name, attrs) = (cookie_name(app), cookie_attrs(app));
    [
        HeaderValue::from_str(&format!("{name}={id}; {attrs}; HttpOnly; Max-Age={age}"))
            .expect("a session cookie is ASCII"),
        HeaderValue::from_str(&format!("{HINT}=1; {attrs}; Max-Age={age}")).expect("the hint cookie is ASCII"),
    ]
}

fn cleared_cookies(app: &App) -> [HeaderValue; 2] {
    let (name, attrs) = (cookie_name(app), cookie_attrs(app));
    [
        HeaderValue::from_str(&format!("{name}=; {attrs}; HttpOnly; Max-Age=0")).expect("ASCII"),
        HeaderValue::from_str(&format!("{HINT}=; {attrs}; Max-Age=0")).expect("ASCII"),
    ]
}

fn with_cookies(mut res: Response, cookies: [HeaderValue; 2]) -> Response {
    for c in cookies {
        res.headers_mut().append(header::SET_COOKIE, c);
    }
    res
}

const PAGE_CSP: &str =
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

fn page(status: StatusCode, app: &App, note: &str) -> Response {
    let form = if app.remote_auth.mode() == super::AuthMode::Token {
        r#"<form method="post" action="/auth/sign-in">
  <label for="token">Access token</label>
  <input id="token" name="token" type="password" autocomplete="current-password" required minlength="32" autofocus>
  <button type="submit">Sign in</button>
</form>"#
    } else {
        "<p>This workspace signs in through KRNL Cloud. Open it from your KRNL Cloud dashboard, which signs you in here.</p>"
    };
    let note = if note.is_empty() { String::new() } else { format!("<p role=\"alert\">{note}</p>") };
    let html = format!(
        r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · KRNL OS</title>
<style>
body{{font:16px/1.5 system-ui,sans-serif;max-width:24rem;margin:15vh auto;padding:0 1rem;color:#111;background:#fff}}
@media (prefers-color-scheme:dark){{body{{color:#eee;background:#111}}input{{background:#222;color:#eee}}}}
label,input,button{{display:block;width:100%;box-sizing:border-box}} input,button{{padding:.6rem;margin:.4rem 0 1rem;font:inherit}}
[role=alert]{{color:#b00020}}
</style></head>
<body><h1>Sign in</h1>{note}{form}</body></html>"#
    );
    let mut res = (status, html).into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(PAGE_CSP));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    res
}

/// `/signin` on a hosted core: to `/auth/sign-in`, with no query carried over.
pub(crate) async fn to_sign_in() -> Response {
    (StatusCode::SEE_OTHER, [(header::LOCATION, SIGN_IN), (header::CACHE_CONTROL, "no-store")]).into_response()
}

/// `GET /auth/sign-in`, the page; `POST`, its form.
pub(crate) async fn sign_in(State(app): State<Arc<App>>, req: Request) -> Response {
    if req.method() == Method::GET || req.method() == Method::HEAD {
        return page(StatusCode::OK, &app, "");
    }
    if req.method() != Method::POST {
        return crate::no_route();
    }
    if !same_origin(&app, req.headers()) {
        return page(StatusCode::FORBIDDEN, &app, "Sign in from this page.");
    }
    let Ok(body) = axum::body::to_bytes(req.into_body(), 8 * 1024).await else {
        return page(StatusCode::BAD_REQUEST, &app, "That did not arrive whole. Try again.");
    };
    let token: Option<String> =
        url::form_urlencoded::parse(&body).find(|(k, _)| k == "token").map(|(_, v)| v.trim().to_owned());
    let verified = match token.as_deref().filter(|t| !t.starts_with(ACCESS_PREFIX)) {
        Some(token) => app.remote_auth.verify_sign_in(token).await,
        None => None,
    };
    let Some(verified) = verified else {
        return page(StatusCode::UNAUTHORIZED, &app, "That token does not sign anyone in here.");
    };
    let (id, expires) = app.remote_auth.sessions.create(verified);
    let res = (StatusCode::SEE_OTHER, [(header::LOCATION, "/"), (header::CACHE_CONTROL, "no-store")]).into_response();
    with_cookies(res, session_cookies(&app, &id, expires))
}

/// `POST /auth/session` with `{ "token": ... }`: a session for the person a token signs in.
/// The configured dashboard origin (`allowed_dashboard`) may call it across origins, with credentials:
/// its preflight is answered, and so is its POST, for that exact origin only.
pub(crate) async fn session(State(app): State<Arc<App>>, req: Request) -> Response {
    let dashboard = allowed_dashboard(&app, req.headers()).map(str::to_owned);
    if req.method() == Method::OPTIONS {
        let Some(origin) = dashboard else { return crate::no_route() };
        let mut res = StatusCode::NO_CONTENT.into_response();
        let h = res.headers_mut();
        h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("POST, OPTIONS"));
        h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("content-type"));
        h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
        return dashboard_cors(res, &origin);
    }
    if req.method() != Method::POST {
        return crate::no_route();
    }
    if dashboard.is_none() && !same_origin(&app, req.headers()) {
        return json_answer(StatusCode::FORBIDDEN, json!({ "error": "forbidden" }));
    }
    let answer = session_post(&app, req).await;
    match &dashboard {
        Some(origin) => dashboard_cors(answer, origin),
        None => answer,
    }
}

async fn session_post(app: &App, req: Request) -> Response {
    let Ok(body) = axum::body::to_bytes(req.into_body(), 16 * 1024).await else {
        return json_answer(StatusCode::BAD_REQUEST, json!({ "error": "bad_request" }));
    };
    let token = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v["token"].as_str().map(str::to_owned));
    let verified = match token.as_deref().filter(|t| !t.starts_with(ACCESS_PREFIX)) {
        Some(token) => app.remote_auth.verify_sign_in(token).await,
        None => None,
    };
    let Some(verified) = verified else {
        return json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" }));
    };
    let user = user_json(&verified);
    let (id, expires) = app.remote_auth.sessions.create(verified);
    with_cookies(
        json_answer(StatusCode::OK, json!({ "ok": true, "user": user, "expiresAt": expires * 1000 })),
        session_cookies(app, &id, expires),
    )
}

fn user_json(v: &Verified) -> Value {
    let (first, last) = v.identity.name.split_once(' ').unwrap_or((v.identity.name.as_str(), ""));
    json!({
        "id": v.identity.token_identifier,
        "email": v.identity.email,
        "firstName": first,
        "lastName": if last.is_empty() { Value::Null } else { json!(last) },
        "profilePictureUrl": Value::Null,
    })
}

/// A JSON request from this core's own pages: what `/api/auth/*` takes, so a form on another site
/// cannot reach it.
fn own_json(app: &App, headers: &HeaderMap) -> bool {
    let json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| t.trim().to_ascii_lowercase().starts_with("application/json"));
    json && same_origin(app, headers)
}

/// `POST /api/auth/token`: the session's person and a new access token, or `{ user: null }`.
pub(crate) async fn token(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if !own_json(&app, &headers) {
        return json_answer(StatusCode::FORBIDDEN, json!({ "user": null, "error": "forbidden" }));
    }
    let name = cookie_name(&app);
    let Some((id_hash, verified, ends)) = app.remote_auth.sessions.by_cookie(&headers, name) else {
        let res = json_answer(StatusCode::UNAUTHORIZED, json!({ "user": null, "error": "unauthenticated" }));
        let sent = !cookies(&headers, name).is_empty();
        return if sent { with_cookies(res, cleared_cookies(&app)) } else { res };
    };
    let (access, exp) = app.remote_auth.sessions.access_token(&id_hash, ends);
    json_answer(StatusCode::OK, json!({ "user": user_json(&verified), "accessToken": access, "expiresAt": exp * 1000 }))
}

/// `POST /api/auth/signout`: the session ends and its cookies are cleared.
pub(crate) async fn sign_out(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if !own_json(&app, &headers) {
        return json_answer(StatusCode::FORBIDDEN, json!({ "error": "forbidden" }));
    }
    app.remote_auth.sessions.end(&headers, cookie_name(&app));
    with_cookies(json_answer(StatusCode::OK, json!({ "user": null })), cleared_cookies(&app))
}

/// Whether a request carries a live session: the UI's hint cookie is set only for one.
pub(crate) fn has_session(app: &App, headers: &HeaderMap) -> bool {
    app.remote_auth.sessions.by_cookie(headers, cookie_name(app)).is_some()
}
