//! The KRNL Cloud dashboard and its SQLCipher control records.

mod billing;
mod db;
mod device;
mod email;
mod gateway;
mod health;
mod invites;
mod lifecycle;
mod onboarding;
mod ops;
pub mod policy;
pub mod providers;
mod provisioning;

use std::collections::HashMap;
use std::env;
use std::fmt::Write as _;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit};
use anyhow::{bail, ensure, Context, Result};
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
use uuid::Uuid;
use zeroize::Zeroizing;

use db::{Admission, AuthFlow, ControlDb, InviteSource, NewSession, NewWorkspace, Plan, Reservation, WorkspaceAttempt};

pub use invites::run_invite_command;
pub use ops::run_ops_command;
pub use providers::escrow::run_escrow_command;
pub use provisioning::bring_in::run_bring_in_command;

const FLOW_COOKIE: &str = "__Host-krnl_cloud_flow";
const SESSION_COOKIE: &str = "__Host-krnl_cloud_session";
const COOKIE_ATTRS: &str = "Path=/; Secure; SameSite=Lax";
const FLOW_SECS: u64 = 10 * 60;
const SESSION_SECS: u64 = 24 * 60 * 60;
const INVITE_ONLY: &str = "KRNL Cloud is invite-only for now";
const VERIFY_EMAIL: &str = "Verify your email address to reserve a workspace";
const CONTACT_SUPPORT: &str = r#"<p>Contact <a href="mailto:support@krnl.studio">support@krnl.studio</a>.</p>"#;

type HttpResult<T> = std::result::Result<T, StatusCode>;

pub struct Config {
    pub listen: SocketAddr,
    gateway: gateway::Config,
    callback: Url,
    logout_return: Url,
    auth: DashboardAuth,
    database: DatabaseConfig,
    billing: Option<Arc<billing::Billing>>,
    provisioning: Option<Arc<provisioning::Worker>>,
    email_sender: Option<email::Resend>,
    cookie_key: Zeroizing<[u8; 32]>,
    admission: Admission,
    /// `KRNL_CLOUD_INIT=1`: the first start, which may make a new, empty control database.
    init: bool,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        Self::read(|name| env::var(name).ok())?
            .with_stock_provisioning(|name| env::var_os(name).map(|value| value.into_string().unwrap_or_default()))
    }

    fn with_stock_provisioning(self, get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        match providers::escrow::BucketEscrow::read(&get)? {
            Some(escrow) if self.billing.is_some() => self.with_configured_provisioning(Arc::new(escrow), get),
            _ => Ok(self),
        }
    }

    fn read(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let required = |name| required(&get, name);
        let database = DatabaseConfig::read(&get)?;
        let cookie_key = config_key(&get, "KRNL_CLOUD_COOKIE_KEY_HEX")?;
        ensure!(database.key != cookie_key, "the cloud database and cookie keys must be different");
        let callback = parse_callback(&required("KRNL_CLOUD_CALLBACK_URL")?)?;
        let logout_return = parse_logout_return(&required("KRNL_CLOUD_LOGOUT_RETURN_URL")?, &callback)?;
        let billing = billing::Billing::read(&get, &callback)?;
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
            auth: DashboardAuth::new(
                AuthKitConfig {
                    client_id: required("KRNL_CLOUD_WORKOS_CLIENT_ID")?,
                    api_key: required("KRNL_WORKOS_API_KEY")?,
                },
                required("KRNL_CLOUD_WORKOS_ISSUER")?,
            )?,
            database,
            billing,
            provisioning: None,
            email_sender: email::Resend::read(&get),
            cookie_key,
            admission: match get("KRNL_CLOUD_SIGNUP").as_deref() {
                None | Some("invite") => Admission::Invite,
                Some("open") => Admission::Open,
                Some(_) => anyhow::bail!("KRNL_CLOUD_SIGNUP must be invite or open"),
            },
            init: read_init(&get)?,
        })
    }

    /// Enable the workspace worker with an independent, durable recovery escrow.
    pub fn with_provisioning_escrow(
        self,
        escrow: Arc<impl providers::secrets::KeyEscrow + providers::r2::CredentialEscrow + 'static>,
    ) -> Result<Self> {
        self.with_configured_provisioning(escrow, |key| env::var(key).ok())
    }

    fn with_configured_provisioning(
        mut self,
        escrow: Arc<impl providers::secrets::KeyEscrow + providers::r2::CredentialEscrow + 'static>,
        get: impl Fn(&str) -> Option<String>,
    ) -> Result<Self> {
        ensure!(self.billing.is_some(), "KRNL Cloud provisioning requires billing");
        let issuer = required(&get, "KRNL_CLOUD_WORKOS_ISSUER")?;
        let client = required(&get, "KRNL_CLOUD_WORKOS_CLIENT_ID")?;
        let audience = get("KRNL_CLOUD_WORKOS_AUDIENCE");
        ensure!(
            audience.as_ref().is_none_or(|value| !value.is_empty() && value.trim() == value),
            "KRNL_CLOUD_WORKOS_AUDIENCE is invalid"
        );
        self.provisioning = Some(Arc::new(provisioning::Worker::read(
            self.gateway.base_domain(),
            self.callback.origin().ascii_serialization(),
            issuer,
            AuthKitConfig::default_jwks_url(&client),
            audience,
            escrow,
            &get,
        )?));
        Ok(self)
    }
}

fn required(get: impl Fn(&str) -> Option<String>, name: &str) -> Result<String> {
    get(name).filter(|v| !v.is_empty()).with_context(|| format!("{name} is required"))
}

fn config_key(get: impl Fn(&str) -> Option<String>, name: &str) -> Result<Zeroizing<[u8; 32]>> {
    let text = Zeroizing::new(required(get, name)?);
    let mut key = Zeroizing::new([0; 32]);
    hex::decode_to_slice(text.as_bytes(), key.as_mut())
        .map_err(|_| anyhow::anyhow!("{name} needs 32 random bytes in hex"))?;
    ensure!(*key != [0; 32], "{name} needs 32 random bytes in hex");
    Ok(key)
}

#[derive(Clone)]
struct DatabaseConfig {
    path: PathBuf,
    key: Zeroizing<[u8; 32]>,
}

impl DatabaseConfig {
    fn read(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        Ok(Self { path: required(&get, "KRNL_CLOUD_DB_PATH")?.into(), key: config_key(get, "KRNL_CLOUD_DB_KEY_HEX")? })
    }

    fn open(&self) -> Result<ControlDb> {
        ControlDb::open(&self.path, &self.key)
    }

    /// Refuses a missing or empty control database unless `init` says this is the first start. A
    /// machine started on a fresh or unmounted volume would otherwise serve an empty control plane:
    /// every workspace host would answer "Workspace not found." and sign-ins would make new accounts.
    /// The answer is true when `init` is set but the database is already there: the setting was left on.
    fn check_existing(&self, init: bool) -> Result<bool> {
        let new = krnl_keys::database_is_new(&self.path)?;
        ensure!(
            !new || init,
            "refusing to start: there is no control database at {path}. KRNL Cloud does not make an empty one \
             on its own. If the volume should hold it, check it is mounted there, or put a verified backup from \
             the operations bucket at that path (docs/cloud-rollback.md). For the very first start only, set \
             KRNL_CLOUD_INIT=1, and unset it once the control plane is running",
            path = self.path.display()
        );
        let left_on = init && !new;
        if left_on {
            tracing::warn!(
                "KRNL_CLOUD_INIT=1 is set, but the control database is already there. Unset it: a machine that \
                 later starts on the wrong volume with it set would make a new, empty database there"
            );
        }
        Ok(left_on)
    }
}

/// `KRNL_CLOUD_INIT`: 1 on the first start only, otherwise unset.
fn read_init(get: impl Fn(&str) -> Option<String>) -> Result<bool> {
    match get("KRNL_CLOUD_INIT").as_deref() {
        None => Ok(false),
        Some("1") => Ok(true),
        Some(_) => bail!("KRNL_CLOUD_INIT must be 1 on the first start, or unset"),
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
    ops: ops::Operations,
    billing: Option<Arc<billing::Billing>>,
    provisioning: Option<Arc<provisioning::Worker>>,
    gateway: Arc<gateway::Gateway>,
    auth: DashboardAuth,
    callback: Url,
    logout_return: Url,
    origin: String,
    flow_key: Zeroizing<[u8; 32]>,
    session_key: Zeroizing<[u8; 32]>,
    csrf_key: Zeroizing<[u8; 32]>,
    refresh_cipher: Aes256Gcm,
    refresh_locks: RefreshLocks,
    /// Digests of the desktop app's codes and grants (device.rs).
    device_key: Zeroizing<[u8; 32]>,
    /// Seals workspace tokens for the gateway alone (device.rs).
    gateway_cipher: Aes256Gcm,
    /// Invite-only, or open to anyone with a verified email (`KRNL_CLOUD_SIGNUP`).
    admission: Admission,
}

impl Dashboard {
    fn new(config: Config) -> Result<Self> {
        let derive = |purpose: &str| Zeroizing::new(keyed_hash(&config.cookie_key, purpose.as_bytes()));
        let refresh_key = derive("krnl-cloud refresh/v1");
        let gateway_key = derive("krnl-cloud gateway/v1");
        let mut ops = ops::Operations::new(ops::Config::from_env()?);
        config.database.check_existing(config.init)?;
        let db = config.database.open()?;
        if let Some(billing) = &config.billing {
            billing.pin_environment(&db)?;
        }
        ops.start_backup_worker(&config.database)?;
        ops.start_alert_worker(&db)?;
        Ok(Self {
            db,
            ops,
            billing: config.billing,
            provisioning: config.provisioning,
            gateway: Arc::new(gateway::Gateway::new(config.gateway)),
            origin: config.callback.origin().ascii_serialization(),
            callback: config.callback,
            logout_return: config.logout_return,
            auth: config.auth,
            flow_key: derive("krnl-cloud flow/v1"),
            session_key: derive("krnl-cloud session/v1"),
            csrf_key: derive("krnl-cloud csrf/v1"),
            refresh_cipher: Aes256Gcm::new((&*refresh_key).into()),
            refresh_locks: Mutex::default(),
            device_key: derive("krnl-cloud device/v1"),
            gateway_cipher: Aes256Gcm::new((&*gateway_key).into()),
            admission: config.admission,
        })
    }

    /// Why a signed-in owner cannot reserve a workspace.
    fn closed(&self) -> &'static str {
        match self.admission {
            Admission::Invite => INVITE_ONLY,
            Admission::Open => VERIFY_EMAIL,
        }
    }

    fn lifecycle_environment(&self) -> HttpResult<&'static str> {
        self.provisioning
            .as_ref()
            .and(self.billing.as_ref())
            .map(|billing| billing.environment)
            .ok_or(StatusCode::SERVICE_UNAVAILABLE)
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
        let refresh = self.refresh_session(digest, session, None).await?;
        db_result(self.db.run(move |conn| db::keep_refresh(conn, digest, refresh.session)).await)?
            .ok_or(StatusCode::UNAUTHORIZED)
    }

    fn refresh_lock(&self, digest: [u8; 32]) -> HttpResult<Arc<tokio::sync::Mutex<()>>> {
        let mut locks = self.refresh_locks.lock().map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        Ok(locks.entry(digest).or_default().clone())
    }

    async fn refresh_session(
        &self,
        digest: [u8; 32],
        session: db::Session,
        organisation: Option<&str>,
    ) -> HttpResult<gateway::Refresh> {
        let result = self.refresh_material(digest, session, organisation).await;
        if matches!(result, Err(StatusCode::UNAUTHORIZED)) {
            db_result(self.db.run(move |conn| db::logout(conn, digest, now())).await)?;
        }
        result
    }

    /// The refresh token sealed under `digest`, opened.
    fn open_refresh(&self, digest: &[u8; 32], sealed: &[u8]) -> HttpResult<Zeroizing<Vec<u8>>> {
        let invalid = StatusCode::UNAUTHORIZED;
        let (nonce, ciphertext) = sealed.split_first_chunk::<12>().ok_or(invalid)?;
        Ok(Zeroizing::new(
            self.refresh_cipher.decrypt(nonce.into(), Payload { msg: ciphertext, aad: digest }).map_err(|_| invalid)?,
        ))
    }

    /// Refresh the WorkOS session sealed under `digest` (a dashboard session's or a device grant's), and seal
    /// the rotated refresh token again. The caller keeps it, or ends what it belongs to on UNAUTHORIZED.
    async fn refresh_material(
        &self,
        digest: [u8; 32],
        session: db::Session,
        organisation: Option<&str>,
    ) -> HttpResult<gateway::Refresh> {
        let result = async {
            let invalid = StatusCode::UNAUTHORIZED;
            let material = self.open_refresh(&digest, &session.refresh_ciphertext)?;
            let identity =
                self.auth.refresh(std::str::from_utf8(&material).map_err(|_| invalid)?, organisation).await.map_err(
                    |error| {
                        match error {
                            // WorkOS can refuse access to this organisation alone.
                            DashboardAuthError::OrganisationDenied => StatusCode::FORBIDDEN,
                            DashboardAuthError::Refused => invalid,
                            DashboardAuthError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
                        }
                    },
                )?;
            let refresh = Zeroizing::new(identity.refresh_token);
            if identity.subject != session.subject || identity.sid != session.sid {
                return Err(invalid);
            }
            let ciphertext = self.seal_refresh(&digest, refresh.as_bytes())?;
            Ok(gateway::Refresh {
                session: db::RefreshedSession {
                    access_until: identity.access_until,
                    ciphertext,
                    verified_email: identity.verified_email.as_deref().and_then(invites::normalise_email),
                },
                access_token: identity.access_token,
                org_id: identity.org_id,
            })
        }
        .await;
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

pub fn router(mut config: Config) -> Result<Router> {
    let provisioning = config.provisioning.clone();
    let email_sender = config.email_sender.take();
    let dashboard_url = config.callback.join("/")?;
    let state = Arc::new(Dashboard::new(config)?);
    if let Some(billing) = &state.billing {
        tokio::runtime::Handle::try_current()
            .context("KRNL Cloud billing requires a Tokio runtime")?
            .spawn(billing.clone().run(state.db.clone(), provisioning, state.gateway.clone()));
    }
    if let Some(sender) = email_sender {
        tokio::runtime::Handle::try_current().context("KRNL Cloud email requires a Tokio runtime")?.spawn(email::run(
            state.db.clone(),
            dashboard_url,
            sender,
        ));
    }
    Ok(dashboard_router(state))
}

fn dashboard_router(state: Arc<Dashboard>) -> Router {
    let dashboard = Router::new()
        .route("/", get(dashboard))
        .route("/invite", get(invite_landing))
        .route("/invite.js", get(invite_script))
        .route("/signup", get(signup).post(invited_signup))
        .route("/login", get(login))
        .route("/reauth", get(reauth))
        .route(CALLBACK, get(callback))
        .route("/logout", post(logout))
        .route("/workspaces", post(create_workspace))
        .route("/workspaces/{id}/status", get(workspace_status))
        .route("/workspaces/{id}/open", get(gateway::open_workspace).post(gateway::issue_handoff))
        .route("/workspaces/{id}/manage", get(lifecycle::manage::page_for))
        .route("/workspaces/{id}/delete", post(lifecycle::removal::request))
        .route("/workspaces/{id}/export", post(lifecycle::export::request))
        .route("/workspaces/{id}/exports/{export_id}", get(lifecycle::export::status))
        .route("/workspaces/{id}/exports/{export_id}/download", get(lifecycle::export::download))
        .route("/workspace-open.js", get(gateway::open_script))
        .route("/workspace-manage.js", get(lifecycle::manage::script))
        .route(krnl_api::cloud_device::AUTHORIZE, get(device::authorize_page).post(device::authorize))
        .route(krnl_api::cloud_device::TOKEN, post(device::token))
        .route(krnl_api::cloud_device::WORKSPACES, get(device::workspaces))
        .route("/api/device/workspaces/{id}/token", post(device::workspace_token))
        .route(krnl_api::cloud_device::SIGN_OUT, post(device::sign_out))
        .route("/devices/{id}/revoke", post(device::revoke_page))
        .route("/api/operator/ops", get(ops::status))
        .route("/api/operator/workspaces/{id}/telemetry", post(ops::record_telemetry))
        .layer(DefaultBodyLimit::max(8 * 1024))
        .merge(billing::routes())
        .layer(middleware::from_fn_with_state(state.clone(), dashboard_boundary))
        .with_state(state.clone());
    Router::new()
        .fallback_service(dashboard)
        .layer(middleware::from_fn_with_state(state.clone(), gateway::route_host))
        .layer(middleware::from_fn_with_state(state.clone(), health::check))
        .layer(middleware::from_fn_with_state(state, ops::boundary))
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
    let referrer = if matches!(req.uri().path(), "/signup" | "/login" | "/reauth" | CALLBACK) {
        "no-referrer"
    } else {
        "same-origin"
    };
    // Chromium checks form-action again on the redirect from the sign-out form.
    let path = req.uri().path();
    let csp = match path {
        "/" => "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://api.workos.com/user_management/sessions/logout",
        "/invite" => "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'self'; connect-src 'self'",
        // The form's navigation goes on to WorkOS and, when WorkOS signs the person in at once, back here and
        // on to the app's loopback address: Chromium checks form-action at each redirect.
        krnl_api::cloud_device::AUTHORIZE => "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://api.workos.com http://127.0.0.1:* http://[::1]:*",
        _ => "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    };
    let service = match path {
        "/" => Some("customer"),
        path if path.starts_with("/workspaces/") && path.ends_with("/checkout") => Some("checkout"),
        _ => None,
    };
    let csp = match (state.billing.as_ref(), service) {
        (Some(billing), Some(service)) => HeaderValue::from_str(&format!("{csp}{}", billing.form_targets(service)))
            .expect("billing form targets are validated origins"),
        _ => HeaderValue::from_static(csp),
    };
    let mut res = if allowed { next.run(req).await } else { StatusCode::MISDIRECTED_REQUEST.into_response() };
    if res.status() == StatusCode::SERVICE_UNAVAILABLE && res.body().is_end_stream() {
        res = (StatusCode::SERVICE_UNAVAILABLE, "KRNL Cloud is temporarily unavailable. Try again in a moment.")
            .into_response();
    }
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static(referrer));
    headers.entry(header::CONTENT_SECURITY_POLICY).or_insert(csp);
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
    redirect_to_sign_in(&state, method, true).await
}

async fn login(State(state): State<Arc<Dashboard>>, method: Method) -> HttpResult<Response> {
    redirect_to_sign_in(&state, method, false).await
}

async fn reauth(State(state): State<Arc<Dashboard>>, headers: HeaderMap) -> HttpResult<Response> {
    state.account(session_digest(&state, &headers)?).await?;
    let (url, cookie) = start_sign_in(&state, false, None, true, None).await?;
    Ok(([(header::SET_COOKIE, cookie)], Redirect::to(url.as_str())).into_response())
}

async fn invite_landing() -> Html<String> {
    page(&format!(
        r#"<h1>KRNL Cloud invitation</h1><p id="invite-status" role="status">Opening your invitation…</p>
{CONTACT_SUPPORT}<noscript><p>Enable JavaScript to open this invitation.</p></noscript>
<script src="/invite.js" defer></script>"#
    ))
}

async fn invite_script() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8")], include_str!("invite.js"))
}

#[derive(Deserialize)]
struct InviteForm {
    invite: String,
}

async fn invited_signup(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Json(form): Json<InviteForm>,
) -> HttpResult<Response> {
    if !headers.contains_key(header::ORIGIN) || !request_origin_allowed(&headers, |origin| origin == state.origin) {
        return Err(StatusCode::FORBIDDEN);
    }
    let invite = invites::digest(&form.invite).ok_or(StatusCode::BAD_REQUEST)?;
    let (url, cookie) = start_sign_in(&state, true, Some(invite), false, None).await?;
    Ok(([(header::SET_COOKIE, cookie)], Json(url.as_str())).into_response())
}

async fn redirect_to_sign_in(state: &Dashboard, method: Method, signup: bool) -> HttpResult<Response> {
    if method != Method::GET {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let (url, cookie) = start_sign_in(state, signup, None, false, None).await?;
    let mut response = Redirect::to(url.as_str()).into_response();
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    Ok(response)
}

async fn start_sign_in(
    state: &Dashboard,
    signup: bool,
    invite_digest: Option<[u8; 32]>,
    reauth: bool,
    device: Option<String>,
) -> HttpResult<(Url, HeaderValue)> {
    let token = random_token();
    let digest = keyed_hash(&state.flow_key, token.as_bytes());
    let (oauth_state, verifier) = (random_token(), random_token());
    let mut url = state.auth.authorization_url(&state.callback, &oauth_state, &verifier, signup);
    if reauth {
        url.query_pairs_mut().append_pair("max_age", "0");
    }
    let flow = AuthFlow { verifier, invite_digest, device };
    db_result(state.db.run(move |conn| db::start_flow(conn, digest, oauth_state, flow, now())).await)?;
    Ok((url, http_only_cookie(FLOW_COOKIE, &token, COOKIE_ATTRS, FLOW_SECS)))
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
        let flow = db_result(state.db.run(move |conn| db::consume_flow(conn, digest, &oauth_state)).await)?
            .ok_or(StatusCode::BAD_REQUEST)?;
        Ok((code, flow))
    }
    .await;
    let (result, consumed) = match flow {
        Ok((code, flow)) => match flow.device.as_deref() {
            Some(device) => (device::finish(&state, code.as_deref(), &flow.verifier, device).await, true),
            None => (finish_sign_in(&state, &headers, code.as_deref(), flow).await, true),
        },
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
    flow: AuthFlow,
) -> HttpResult<Response> {
    let code = code.filter(|code| (1..=1024).contains(&code.len())).ok_or(StatusCode::BAD_REQUEST)?;
    let identity = state.auth.exchange(code, &flow.verifier).await.map_err(|error| match error {
        DashboardAuthError::Refused | DashboardAuthError::OrganisationDenied => StatusCode::UNAUTHORIZED,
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
                    invite_digest: flow.invite_digest,
                    verified_email: identity.verified_email.as_deref().and_then(invites::normalise_email),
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
    #[serde(rename = "csrf_token")]
    _csrf_token: Option<String>,
    invite: Option<String>,
}

async fn create_workspace(State(state): State<Arc<Dashboard>>, request: Request) -> HttpResult<Response> {
    let headers = request.headers().clone();
    let digest = session_digest(&state, &headers)?;
    let is_form = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.split(';').next() == Some("application/x-www-form-urlencoded"));
    if is_form {
        if !request_origin_allowed(&headers, |origin| origin == state.origin) {
            return Err(StatusCode::FORBIDDEN);
        }
    } else {
        state.check_csrf(&digest, &headers, headers.get("x-csrf-token").and_then(|v| v.to_str().ok()))?;
    }
    state.account(digest).await?;
    let payload = if is_form {
        let body = axum::body::Bytes::from_request(request, &state).await.map_err(|error| error.status())?;
        let mut tokens =
            url::form_urlencoded::parse(&body).filter_map(|(key, value)| (key == "csrf_token").then_some(value));
        let token = match (tokens.next(), tokens.next()) {
            (Some(token), None) => Some(token),
            _ => None,
        };
        state.check_csrf(&digest, &headers, token.as_deref())?;
        let form_request = Request::builder()
            .method(Method::POST)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(axum::body::Body::from(body))
            .expect("valid form request");
        Form::<WorkspaceRequest>::from_request(form_request, &state)
            .await
            .map(|Form(form)| form)
            .map_err(|_| StatusCode::BAD_REQUEST)
    } else {
        Json::<WorkspaceRequest>::from_request(request, &state)
            .await
            .map(|Json(body)| body)
            .map_err(|error| error.status())
    };
    let invite = payload.as_ref().map_or(InviteSource::Unusable, |payload| match payload.invite.as_deref() {
        Some(secret) => invites::digest(secret).map_or(InviteSource::Unusable, InviteSource::Provided),
        None => InviteSource::Session,
    });
    let admission = state.admission;
    let attempt =
        db_result(state.db.run(move |conn| db::record_workspace_attempt(conn, digest, invite, admission, now)).await)?;
    let invited = match attempt {
        WorkspaceAttempt::Allowed => true,
        WorkspaceAttempt::InviteRequired => false,
        WorkspaceAttempt::SignedOut => return Err(StatusCode::UNAUTHORIZED),
        WorkspaceAttempt::Limited => {
            return Ok(workspace_error(
                is_form,
                StatusCode::TOO_MANY_REQUESTS,
                "Too many reservation attempts. Try again in a minute.",
            ));
        }
    };
    let result = match new_workspace(payload?) {
        Ok(new) if invited => {
            db_result(state.db.run(move |conn| db::reserve_workspace(conn, digest, invite, admission, new)).await)
        }
        Ok(_) => Ok(Reservation::InviteRequired),
        Err(status) => Err(status),
    };
    Ok(match result {
        Ok(Reservation::Created(_)) if is_form => Redirect::to("/").into_response(),
        Ok(Reservation::Created(workspace)) => (StatusCode::CREATED, Json(workspace)).into_response(),
        Ok(Reservation::Taken) => workspace_error(is_form, StatusCode::CONFLICT, "That slug is taken."),
        Ok(Reservation::HoldLimit) => {
            workspace_error(is_form, StatusCode::CONFLICT, "You already have three active workspace holds.")
        }
        Ok(Reservation::SignedOut) => workspace_error(is_form, StatusCode::UNAUTHORIZED, "Sign in to continue."),
        Ok(Reservation::InviteRequired) => workspace_error(is_form, StatusCode::FORBIDDEN, state.closed()),
        Ok(Reservation::Busy) => workspace_error(
            is_form,
            StatusCode::SERVICE_UNAVAILABLE,
            "Too many workspaces are waiting for checkout. Try again in an hour.",
        ),
        Err(StatusCode::UNPROCESSABLE_ENTITY) => workspace_error(
            is_form,
            StatusCode::UNPROCESSABLE_ENTITY,
            "Check the display name, slug and number of seats.",
        ),
        Err(status) => workspace_error(is_form, status, "The workspace reservation failed."),
    })
}

fn workspace_error(is_form: bool, status: StatusCode, message: &str) -> Response {
    if !is_form {
        return status.into_response();
    }
    let support = if status == StatusCode::FORBIDDEN { CONTACT_SUPPORT } else { "" };
    (status, page(&format!(r#"<h1>{message}</h1>{support}<p><a href="/">Back to your workspaces</a></p>"#)))
        .into_response()
}

fn new_workspace(payload: WorkspaceRequest) -> HttpResult<NewWorkspace> {
    let display_name = payload.display_name.trim();
    if display_name.is_empty()
        || display_name.chars().count() > 120
        || display_name.chars().any(char::is_control)
        || !payload.plan.accepts(payload.seats)
    {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let slug = db::normalise_slug(&payload.slug).ok_or(StatusCode::UNPROCESSABLE_ENTITY)?;
    Ok(NewWorkspace { display_name: display_name.to_owned(), slug, plan: payload.plan, seats: payload.seats })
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

#[derive(Deserialize)]
struct DashboardQuery {
    before: Option<String>,
}

async fn dashboard(
    State(state): State<Arc<Dashboard>>,
    headers: HeaderMap,
    Query(query): Query<DashboardQuery>,
) -> HttpResult<Html<String>> {
    let digest = session_digest(&state, &headers);
    let account = match digest {
        Ok(digest) => state.account(digest).await.map(|owner| (digest, owner)),
        Err(error) => Err(error),
    };
    let (digest, owner) = match account {
        Ok(account) => account,
        Err(StatusCode::UNAUTHORIZED) => {
            return Ok(page(&match state.admission {
                Admission::Invite => {
                    format!(r#"<h1>{INVITE_ONLY}</h1>{CONTACT_SUPPORT}<p><a href="/login">Sign in</a></p>"#)
                }
                Admission::Open => format!(
                    r#"<h1>KRNL Cloud</h1>
<p>Your KRNL OS workspace, hosted for you. Your first workspace starts with a {}-day free trial.</p>
<p><a href="/signup">Create an account</a> or <a href="/login">sign in</a>.</p>"#,
                    policy::TRIAL_DAYS
                ),
            }));
        }
        Err(error) => return Err(error),
    };
    let before = query.before.as_deref().map(Uuid::parse_str).transpose().map_err(|_| StatusCode::BAD_REQUEST)?;
    let admission = state.admission;
    let (mut workspaces, invited, devices, trial) = db_result(
        state
            .db
            .run(move |conn| {
                let now = now();
                let workspaces = db::workspaces(conn, &owner, before, now)?;
                let invited = db::may_reserve(conn, digest, admission, now)?;
                let devices = device::listed(conn, &owner)?;
                let trial = !db::trial_claimed(conn, &owner)?;
                Ok((workspaces, invited, devices, trial))
            })
            .await,
    )?;
    let csrf = state.csrf_token(&digest);
    // Only on the first page: an older page alone cannot tell where the owner is.
    let getting_started =
        if before.is_none() { onboarding::section(&workspaces, invited, trial) } else { String::new() };
    let has_older = workspaces.len() > db::WORKSPACE_PAGE_SIZE;
    workspaces.truncate(db::WORKSPACE_PAGE_SIZE);
    let mut navigation = String::new();
    if before.is_some() {
        navigation.push_str(r#"<p><a href="/">Newest workspaces</a></p>"#);
    }
    if has_older {
        let last = workspaces.last().expect("a full page");
        write!(navigation, r#"<p><a href="/?before={}">Older workspaces</a></p>"#, last.id)
            .expect("writing to a string");
    }
    let mut list = String::new();
    for workspace in workspaces {
        let name = escape_html(&workspace.display_name);
        let slug = escape_html(workspace.slug.as_deref().unwrap_or_default());
        let status = match workspace.status.as_str() {
            "provisioning" => "Provisioning",
            "ready" => "Ready",
            "needs_attention" => "Needs attention",
            "pending_checkout" => "Pending checkout",
            "reservation_expired" => "Reservation expired",
            other => other,
        };
        let status = escape_html(status);
        let mut action = gateway::open_link(&workspace);
        action.push_str(&lifecycle::manage::link(&workspace));
        if state.billing.is_some() && workspace.checkout_available {
            write!(action, r#" <a href="/workspaces/{}/checkout">Review checkout</a>"#, workspace.id)
                .expect("writing to a string");
        }
        if state.billing.is_some() && workspace.billing_portal_available {
            action.push_str(&billing::portal_form(&workspace.id, &csrf));
        }
        write!(list, r#"<li><a href="/workspaces/{}/status">{name}</a> {slug} · {status}{action}</li>"#, workspace.id)
            .expect("writing to a string");
    }
    let workspaces = if list.is_empty() { "<p>No workspaces yet.</p>".into() } else { format!("<ul>{list}</ul>") };
    let reservation = if invited {
        format!(
            r#"<h2>Reserve a workspace</h2>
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
</form>"#
        )
    } else {
        format!("<p>{}</p>{CONTACT_SUPPORT}", state.closed())
    };
    let devices = device::section(&devices, &csrf);
    Ok(page(&format!(
        r#"<h1>Your workspaces</h1>{getting_started}{workspaces}{navigation}{reservation}{devices}
<form action="/logout" method="post">
<input type="hidden" name="csrf_token" value="{csrf}">
<button type="submit">Sign out</button>
</form>"#
    )))
}

#[cfg(test)]
mod tests;
