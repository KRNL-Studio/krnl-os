//! Browser sign-in with WorkOS AuthKit, run by this core itself: OAuth 2.0's authorization code flow
//! with PKCE, as WorkOS documents it (https://workos.com/docs/reference/authkit/authentication). A
//! WorkOS core does this once it is given its WorkOS client (`--workos-client-id`, `KRNL_WORKOS_API_KEY`)
//! and its public origin (`--public-origin`), which the redirect URI is made from.
//!
//! - `GET /auth/sign-in` makes a state value and a PKCE verifier, keeps both in a cookie for ten minutes
//!   (`__Host-krnl_oauth`: `Secure; HttpOnly; SameSite=Lax; Path=/`), and sends the browser to WorkOS's
//!   `/user_management/authorize` with the state, the verifier's S256 challenge and `provider=authkit`.
//! - WorkOS sends the browser back to `GET /auth/callback?code=...&state=...`, which is the redirect URI
//!   (`--public-origin` + `/auth/callback`; it must be listed in the WorkOS dashboard). The state must be
//!   the cookie's, exactly, and the cookie is cleared whatever happens, so a callback is used once and only
//!   in the browser that started it. The code and verifier are exchanged at `/user_management/authenticate`
//!   with the client id and API key, and the access token that comes back is checked like any other: the
//!   JWKS, then the tenant and role rules (remote_auth.rs). It must be for the user WorkOS names in the
//!   same answer, whose email, and whether it is verified, come from that answer too (an access token
//!   carries neither). A token for another organization is traded once, with the refresh token, for one
//!   for this core's organization, which WorkOS gives only to its members.
//! - The browser is then given the session cookie (session.rs), and the session keeps the refresh token.
//!   `POST /api/auth/token` refreshes the WorkOS access token when the one held runs out, and a refresh
//!   WorkOS refuses ends the session.
//!
//! WorkOS is reached only through `WorkosApi`, so the tests put a fake in its place.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::Url;

use super::browser::{cookie, http_only_cookie, random_token};
use super::session::{self, WorkosLink};
use super::{presented_token_ok, AuthKitConfig, Verified, Workos, WorkosConfig};
use crate::functions::users::local_part;
use crate::App;

/// WorkOS's API.
pub(crate) const API: &str = "https://api.workos.com";
/// Where WorkOS sends the browser back to.
pub const CALLBACK: &str = "/auth/callback";
/// The cookie that holds a sign-in's state and PKCE verifier, and how long it lasts.
const FLOW_COOKIE: &str = "krnl_oauth";
const FLOW_HOST_COOKIE: &str = "__Host-krnl_oauth";
const FLOW_SECONDS: u64 = 600;
/// The most of WorkOS's answer read.
const ANSWER_LIMIT: usize = 256 * 1024;

/// What WorkOS answers: its HTTP status and JSON body.
pub type Answer<'a> = Pin<Box<dyn Future<Output = anyhow::Result<(u16, Value)>> + Send + 'a>>;

/// How this core reaches WorkOS: one call, `POST /user_management/authenticate` with a JSON body.
pub trait WorkosApi: Send + Sync {
    fn authenticate(&self, body: Value) -> Answer<'_>;
}

/// WorkOS over the network.
struct Http {
    url: Url,
}

impl WorkosApi for Http {
    fn authenticate(&self, body: Value) -> Answer<'_> {
        Box::pin(async move {
            let headers = vec![
                ("content-type".to_owned(), "application/json".to_owned()),
                ("accept".to_owned(), "application/json".to_owned()),
            ];
            let response = tokio::time::timeout(Duration::from_secs(10), async {
                let body = bytes::Bytes::from(body.to_string());
                let response = crate::storage_s3::exchange(&self.url, "POST", &headers, body).await?;
                crate::storage_s3::read_whole(response, ANSWER_LIMIT).await
            })
            .await
            .map_err(|_| anyhow::anyhow!("WorkOS did not answer in time"))??;
            Ok((response.status, serde_json::from_slice(&response.body).unwrap_or(Value::Null)))
        })
    }
}

/// A core's WorkOS client, and how it reaches WorkOS.
pub(crate) struct AuthKit {
    config: AuthKitConfig,
    pub(crate) api: Arc<dyn WorkosApi>,
}

impl AuthKit {
    pub(crate) fn new(config: AuthKitConfig) -> AuthKit {
        let url = Url::parse(&format!("{API}/user_management/authenticate")).expect("WorkOS's URL");
        AuthKit { config, api: Arc::new(Http { url }) }
    }

    /// The WorkOS API key, for this core's other calls to WorkOS's API (account_deletion.rs). A secret: never
    /// print it.
    pub(crate) fn api_key(&self) -> &str {
        &self.config.api_key
    }
}

/// Why WorkOS did not sign someone in.
#[derive(Debug)]
pub(crate) enum Failure {
    /// WorkOS refused (a 4xx other than 408 or 429), or what it gave back is not a sign-in here: the code or
    /// refresh token is no good.
    Refused(String),
    /// This grant cannot access the requested organisation.
    OrganisationDenied(String),
    /// WorkOS could not be reached, failed, or asked to be called less often (429): worth trying again.
    Unavailable(String),
}

/// Who WorkOS signed in, and what their session keeps.
pub(crate) struct SignedIn {
    pub(crate) verified: Verified,
    pub(crate) link: WorkosLink,
    pub(crate) auth_time: Option<u64>,
    /// WorkOS says the email in `verified` is the person's own.
    pub(crate) email_verified: bool,
}

/// One call to WorkOS's authenticate endpoint with `grant`, and the client's id and key: its answer on
/// a 200.
async fn call(kit: &AuthKit, mut grant: Value) -> Result<Value, Failure> {
    let organisation_scoped = grant.get("organization_id").is_some();
    grant["client_id"] = json!(kit.config.client_id);
    grant["client_secret"] = json!(kit.config.api_key);
    match kit.api.authenticate(grant).await {
        Ok((200, answer)) => Ok(answer),
        Ok((status, answer)) if (400..500).contains(&status) && !matches!(status, 408 | 429) => {
            let code = answer["error"].as_str().or(answer["code"].as_str()).unwrap_or("refused");
            let why = format!("WorkOS answered {status} ({})", code.chars().take(64).collect::<String>());
            if organisation_scoped
                && !["error", "code"].iter().any(|key| answer[*key] == "invalid_grant")
                && ["error", "code"].iter().any(|key| answer[*key] == "organization_not_authorized")
            {
                return Err(Failure::OrganisationDenied(why));
            }
            Err(Failure::Refused(why))
        }
        Ok((status, _)) => Err(Failure::Unavailable(format!("WorkOS answered {status}"))),
        Err(e) => Err(Failure::Unavailable(format!("{e:#}"))),
    }
}

/// Verify the token and require it to name the same subject as the response user.
async fn checked_answer<'a>(verifier: &Workos, answer: &'a Value) -> Result<(Verified, Value, &'a str), Failure> {
    let refused = |why: &str| Failure::Refused(why.to_owned());
    let access =
        answer["access_token"].as_str().filter(|v| presented_token_ok(v)).ok_or_else(|| refused("no access token"))?;
    let refresh = answer["refresh_token"]
        .as_str()
        .filter(|r| (1..=4096).contains(&r.len()))
        .ok_or_else(|| refused("no refresh token"))?;
    let (verified, claims) =
        verifier.verify_with_claims(access).await.map_err(|_| refused("the access token is not a sign-in here"))?;
    let id = answer["user"]["id"].as_str().ok_or_else(|| refused("no user"))?;
    if claims["sub"].as_str() != Some(id) {
        return Err(refused("the access token is for another user"));
    }
    Ok((verified, claims, refresh))
}

fn session_id(claims: &Value) -> Option<&str> {
    claims["sid"].as_str().filter(|v| (1..=256).contains(&v.len()))
}

fn display_name(user: &Value) -> String {
    let text = |field: &str| user[field].as_str().unwrap_or_default().trim();
    format!("{} {}", text("first_name"), text("last_name")).trim().to_owned()
}

/// WorkOS's answer as a sign-in here, including profile and session details the core uses.
async fn accept(app: &App, answer: &Value) -> Result<SignedIn, Failure> {
    let verifier = app.remote_auth.workos.as_ref().ok_or_else(|| Failure::Refused("no WorkOS verifier".into()))?;
    let (mut verified, claims, refresh) = checked_answer(verifier, answer).await?;
    let user = &answer["user"];
    let email = user["email"].as_str().unwrap_or_default().trim().to_owned();
    let name = display_name(user);
    if !email.is_empty() {
        verified.identity.email = email.clone();
    }
    if !name.is_empty() {
        verified.identity.name = name;
    } else if verified.identity.name.is_empty() {
        verified.identity.name = email.clone();
    }
    let email_verified = !email.is_empty() && user["email_verified"] == json!(true);
    let link = WorkosLink {
        refresh: refresh.to_owned(),
        sid: session_id(&claims).map(str::to_owned),
        access_until: verified.expires_at.unwrap_or_default(),
    };
    // Only the signed claim records active authentication. A new access token can follow silent SSO.
    Ok(SignedIn { verified, link, email_verified, auth_time: claims["auth_time"].as_u64() })
}

/// A new WorkOS access token for a session's refresh token.
pub(crate) async fn refresh(app: &App, refresh: &str) -> Result<SignedIn, Failure> {
    let Some(kit) = app.remote_auth.authkit.as_ref() else {
        return Err(Failure::Refused("this core has no WorkOS client".into()));
    };
    let answer = kit.refresh(refresh, app.remote_auth.workos_org()).await?;
    accept(app, &answer).await
}

/// Where WorkOS ends a person's WorkOS session, so the next sign-in asks who they are again.
pub(crate) fn logout_url(sid: &str, return_to: Option<&Url>) -> String {
    let mut url = Url::parse(&format!("{API}/user_management/sessions/logout")).expect("WorkOS's URL");
    let mut query = url.query_pairs_mut();
    query.append_pair("session_id", sid);
    if let Some(return_to) = return_to {
        query.append_pair("return_to", return_to.as_str());
    }
    drop(query);
    url.to_string()
}

/// OAuth PKCE S256 challenge for a verifier.
fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

impl AuthKit {
    fn authorization_url(&self, redirect: &str, state: &str, verifier: &str, screen_hint: Option<&str>) -> Url {
        let mut url = Url::parse(&format!("{API}/user_management/authorize")).expect("WorkOS's URL");
        let mut query = url.query_pairs_mut();
        query
            .append_pair("response_type", "code")
            .append_pair("client_id", &self.config.client_id)
            .append_pair("redirect_uri", redirect)
            .append_pair("provider", "authkit")
            .append_pair("state", state)
            .append_pair("code_challenge", &pkce_challenge(verifier))
            .append_pair("code_challenge_method", "S256");
        if let Some(hint) = screen_hint {
            query.append_pair("screen_hint", hint);
        }
        drop(query);
        url
    }

    async fn exchange_code(&self, code: &str, verifier: &str) -> Result<Value, Failure> {
        call(self, json!({ "grant_type": "authorization_code", "code": code, "code_verifier": verifier })).await
    }

    async fn refresh(&self, refresh: &str, organization: Option<&str>) -> Result<Value, Failure> {
        let mut grant = json!({ "grant_type": "refresh_token", "refresh_token": refresh });
        if let Some(org) = organization {
            grant["organization_id"] = json!(org);
        }
        call(self, grant).await
    }
}

/// AuthKit for the account dashboard, which has no tenant role or membership boundary.
pub struct DashboardAuth {
    kit: AuthKit,
    verifier: Workos,
}

/// The verified subject and server-side material from a dashboard sign-in.
pub struct DashboardIdentity {
    pub subject: String,
    pub org_id: Option<String>,
    pub verified_email: Option<String>,
    pub name: String,
    pub sid: String,
    pub access_until: i64,
    pub access_token: zeroize::Zeroizing<String>,
    pub refresh_token: String,
    pub authenticated_at: Option<i64>,
}

#[derive(Debug)]
pub enum DashboardAuthError {
    Refused,
    OrganisationDenied,
    Unavailable,
}

impl From<Failure> for DashboardAuthError {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Refused(_) => Self::Refused,
            Failure::OrganisationDenied(_) => Self::OrganisationDenied,
            Failure::Unavailable(_) => Self::Unavailable,
        }
    }
}

impl DashboardAuth {
    /// Bind verification to the client's JWKS and the deployment's exact issuer.
    pub fn new(config: AuthKitConfig, issuer: String) -> anyhow::Result<Self> {
        config.validate()?;
        let jwks = Url::parse(&AuthKitConfig::default_jwks_url(&config.client_id))?;
        let valid_issuer = Url::parse(&issuer).is_ok_and(|url| {
            url.scheme() == "https"
                && url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
                && (url.as_str() == issuer || (url.path() == "/" && url.as_str().strip_suffix('/') == Some(&issuer)))
        });
        anyhow::ensure!(valid_issuer, "KRNL_CLOUD_WORKOS_ISSUER must be an exact HTTPS URL");
        Ok(Self {
            kit: AuthKit::new(config),
            verifier: Workos::new(WorkosConfig::new(jwks, issuer), Default::default()),
        })
    }

    #[cfg(feature = "workos-testkit")]
    pub fn with_test_provider(mut self, api: Arc<dyn WorkosApi>, jwks: Vec<u8>) -> Self {
        self.kit.api = api;
        self.verifier.fixture_jwks = Some(jwks);
        self
    }

    pub fn authorization_url(&self, redirect: &Url, state: &str, verifier: &str, signup: bool) -> Url {
        let hint = if signup { "sign-up" } else { "sign-in" };
        self.kit.authorization_url(redirect.as_str(), state, verifier, Some(hint))
    }

    pub async fn exchange(&self, code: &str, verifier: &str) -> Result<DashboardIdentity, DashboardAuthError> {
        let answer = self.kit.exchange_code(code, verifier).await?;
        self.accept(&answer).await
    }

    pub async fn refresh(
        &self,
        refresh: &str,
        organization: Option<&str>,
    ) -> Result<DashboardIdentity, DashboardAuthError> {
        let answer = self.kit.refresh(refresh, organization).await?;
        self.accept(&answer).await
    }

    pub fn logout_url(sid: &str, return_to: &Url) -> String {
        logout_url(sid, Some(return_to))
    }

    async fn accept(&self, answer: &Value) -> Result<DashboardIdentity, DashboardAuthError> {
        let (verified, claims, refresh) = checked_answer(&self.verifier, answer).await?;
        let client_id = self.kit.config.client_id.as_str();
        let audience_ok = match claims.get("aud") {
            None => true,
            Some(Value::String(aud)) => aud == client_id,
            Some(Value::Array(auds)) => auds.iter().any(|aud| aud.as_str() == Some(client_id)),
            _ => false,
        };
        if claims["client_id"].as_str() != Some(client_id) || !audience_ok || claims.get("act").is_some() {
            return Err(DashboardAuthError::Refused);
        }
        let sid = session_id(&claims).ok_or(DashboardAuthError::Refused)?;
        let access_until = verified
            .expires_at
            .and_then(|exp| i64::try_from(exp).ok())
            .filter(|&exp| exp > jiff::Timestamp::now().as_second())
            .ok_or(DashboardAuthError::Refused)?;
        Ok(DashboardIdentity {
            subject: answer["user"]["id"].as_str().expect("checked subject").to_owned(),
            org_id: claims["org_id"].as_str().map(str::to_owned),
            // Someone with no name is called what stands before the @, whether or not the address is verified.
            name: Some(display_name(&answer["user"]))
                .filter(|name| !name.is_empty())
                .or_else(|| local_part(answer["user"]["email"].as_str()?.trim()))
                .unwrap_or_default(),
            verified_email: answer["user"]["email"]
                .as_str()
                .filter(|_| answer["user"]["email_verified"] == json!(true))
                .map(str::to_owned),
            sid: sid.to_owned(),
            access_until,
            access_token: zeroize::Zeroizing::new(answer["access_token"].as_str().expect("checked token").to_owned()),
            refresh_token: refresh.to_owned(),
            authenticated_at: claims["auth_time"].as_i64(),
        })
    }
}

fn flow_cookie_name(app: &App) -> &'static str {
    if session::insecure(app) {
        FLOW_COOKIE
    } else {
        FLOW_HOST_COOKIE
    }
}

fn flow_cookie(app: &App, value: &str, age: u64) -> HeaderValue {
    let attrs = if session::insecure(app) { "Path=/; SameSite=Lax" } else { "Path=/; Secure; SameSite=Lax" };
    let name = flow_cookie_name(app);
    http_only_cookie(name, value, attrs, age)
}

/// The redirect URI: the public origin's `/auth/callback`.
fn redirect_uri(app: &App) -> Option<String> {
    Some(format!("{}{CALLBACK}", app.public_origin.get()?.origin().ascii_serialization()))
}

/// `GET /auth/sign-in` on a core with a WorkOS client: on to WorkOS, with a new state and verifier.
pub(crate) fn start(app: &App, kit: &AuthKit, again: bool) -> Response {
    let Some(redirect) = redirect_uri(app) else {
        tracing::error!("[auth] AuthKit sign-in needs --public-origin, which the redirect URI is made from");
        return session::page(StatusCode::INTERNAL_SERVER_ERROR, app, "Sign-in is not set up on this server yet.");
    };
    let (state, verifier) = (random_token(), random_token());
    let mut url = kit.authorization_url(&redirect, &state, &verifier, None);
    if again {
        url.query_pairs_mut().append_pair("max_age", "0");
    }
    let mut res = StatusCode::SEE_OTHER.into_response();
    let h = res.headers_mut();
    h.insert(header::LOCATION, HeaderValue::from_str(url.as_str()).expect("a URL is ASCII"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.append(header::SET_COOKIE, flow_cookie(app, &format!("{state}.{verifier}"), FLOW_SECONDS));
    res
}

/// `GET /auth/callback`: where WorkOS sends the browser back. The flow's cookie goes, whatever happens.
pub(crate) async fn callback(State(app): State<Arc<App>>, req: Request) -> Response {
    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return crate::no_route();
    }
    let Some(kit) = app.remote_auth.authkit.as_ref() else { return crate::no_route() };
    let mut res = finish(&app, kit, req.headers(), req.uri().query().unwrap_or_default()).await;
    res.headers_mut().append(header::SET_COOKIE, flow_cookie(&app, "", 0));
    res
}

async fn finish(app: &Arc<App>, kit: &AuthKit, headers: &HeaderMap, query: &str) -> Response {
    let again = |status: StatusCode, note: &str| session::page(status, app, note);
    let params: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
    let param = |name: &str| params.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    if let Some(error) = param("error") {
        tracing::info!(
            "[auth] WorkOS sent the browser back without a sign-in: {}",
            error.chars().take(64).collect::<String>()
        );
        return again(StatusCode::UNAUTHORIZED, "The sign-in was cancelled or refused.");
    }
    // The state WorkOS hands back must be the one this browser's cookie holds: a callback made anywhere
    // else (one another person started, say) signs no one in.
    let flow = cookie(headers, flow_cookie_name(app)).and_then(|v| v.split_once('.'));
    let state = param("state").unwrap_or_default();
    let matches = flow.is_some_and(|(want, _)| {
        !want.is_empty() && want.len() == state.len() && bool::from(want.as_bytes().ct_eq(state.as_bytes()))
    });
    let (Some((_, verifier)), true) = (flow, matches) else {
        return again(StatusCode::BAD_REQUEST, "This sign-in ran out or was started somewhere else.");
    };
    let code = param("code").filter(|c| (1..=1024).contains(&c.len())).unwrap_or_default();
    if code.is_empty() {
        return again(StatusCode::BAD_REQUEST, "WorkOS sent no sign-in back.");
    }
    if app.read_only() {
        return again(StatusCode::SERVICE_UNAVAILABLE, session::MOVING);
    }
    let signed = async {
        let mut answer = kit.exchange_code(code, verifier).await?;
        // A person in several organizations may come back signed in to another one: their refresh token
        // asks for this core's, which WorkOS gives only if they are a member of it.
        if let Some(org) = app.remote_auth.workos_org() {
            if answer["organization_id"].as_str() != Some(org) {
                let refresh = answer["refresh_token"].as_str().unwrap_or_default().to_owned();
                answer = kit.refresh(&refresh, Some(org)).await?;
            }
        }
        accept(app, &answer).await
    }
    .await;
    let signed = match signed {
        Ok(signed) => signed,
        Err(Failure::Refused(why) | Failure::OrganisationDenied(why)) => {
            tracing::info!("[auth] an AuthKit sign-in was refused: {why}");
            return again(StatusCode::UNAUTHORIZED, "That account does not sign in to this workspace.");
        }
        Err(Failure::Unavailable(why)) => {
            tracing::warn!("[auth] could not finish an AuthKit sign-in: {why}");
            return again(StatusCode::BAD_GATEWAY, "WorkOS could not be reached. Try again in a moment.");
        }
    };
    let replacing = cookie(headers, session::cookie_name(app)).map(session::hash);
    let created = session::blocking(app, move |app| {
        if signed.email_verified {
            let token = &signed.verified.identity.token_identifier;
            if let Some(user) =
                crate::snapshot::bind_by_verified_email(&app.store, token, &signed.verified.identity.email)?
            {
                tracing::info!(
                    "[auth] {token} is now the sign-in of {user}, the one person here with its verified email"
                );
            }
        }
        let made_from = session::MadeFrom::AuthKit(signed.link);
        app.remote_auth.sessions.create(app, signed.verified, made_from, signed.auth_time, replacing)
    })
    .await;
    match created {
        Ok((id, until)) => super::desktop::after_login(app, headers, session::signed_in_redirect(app, &id, until)),
        Err(e) => {
            tracing::error!("[auth] could not keep a session: {e:#}");
            again(StatusCode::SERVICE_UNAVAILABLE, "The sign-in could not be kept. Try again in a moment.")
        }
    }
}
