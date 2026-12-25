//! The KRNL Cloud dashboard and its SQLCipher control records.

mod ais;
mod billing;
mod db;
mod device;
mod door;
mod email;
mod gateway;
mod health;
mod invites;
mod lifecycle;
mod limits;
mod onboarding;
mod ops;
mod people;
pub mod policy;
pub mod providers;
mod provisioning;
mod ui;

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
use axum::routing::{any, get, post};
use axum::{Form, Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use krnl_api::remote_auth::browser::{cookie, http_only_cookie, keyed_hash, random_token, request_origin_allowed};
use krnl_api::remote_auth::{AuthKitConfig, DashboardAuth, DashboardAuthError, CALLBACK};
use krnl_store::rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use subtle::ConstantTimeEq;
use url::{Position, Url};
use uuid::Uuid;
use zeroize::Zeroizing;

use billing::trial::{TrialOffer, Trials};
use db::{Admission, AuthFlow, ControlDb, InviteSource, NewSession, NewWorkspace, Plan, Reservation, WorkspaceAttempt};

use ui::{page, FieldError};

pub use billing::run_comp_command;
pub use invites::run_invite_command;
pub use ops::run_ops_command;
pub use providers::escrow::run_escrow_command;
pub use provisioning::bring_in::run_bring_in_command;

const FLOW_COOKIE: &str = "__Host-krnl_cloud_flow";
const SESSION_COOKIE: &str = "__Host-krnl_cloud_session";
const COOKIE_ATTRS: &str = "Path=/; Secure; SameSite=Lax";
const FLOW_SECS: u64 = 10 * 60;
/// The plan someone pressed before signing up, which the form then starts on.
const PLAN_COOKIE: &str = "__Host-krnl_cloud_plan";
const PLAN_SECS: u64 = 60 * 60;
/// How long a sign-in lasts unused. WorkOS is asked again every few minutes of use, and can end it then.
const SESSION_SECS: i64 = 30 * 24 * 60 * 60;
/// The most a browser keeps a cookie for. The database says when the sign-in ends.
const SESSION_COOKIE_SECS: u64 = 400 * 24 * 60 * 60;
const RESERVATIONS_CLOSED: &str = "You cannot reserve a workspace with this account.";
const VERIFY_EMAIL: &str = "Verify your email address to reserve a workspace";
const CONTACT_SUPPORT: &str = r#"<p>Contact <a href="mailto:support@krnl.studio">support@krnl.studio</a>.</p>"#;

type HttpResult<T> = std::result::Result<T, StatusCode>;

pub struct Config {
    pub listen: SocketAddr,
    /// The tunnel from Cloudflare, when there is one.
    pub door: Option<door::Door>,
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
    trials: Trials,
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
            door: door::Door::read(&get)?,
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
            trials: {
                // Without billing no worker runs to set a trial up or to end it.
                let trials = Trials::read(&get)?;
                let billed = get("KRNL_CLOUD_DODO_MODE").is_some();
                Trials { open: trials.open && billed, seats: trials.seats && billed, ..trials }
            },
            init: read_init(&get)?,
        })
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
    sender: Option<email::Resend>,
    /// Digests of the desktop app's codes and grants (device.rs).
    device_key: Zeroizing<[u8; 32]>,
    /// Seals workspace tokens for the gateway alone (device.rs).
    gateway_cipher: Aes256Gcm,
    /// Invite-only, or open to anyone with a verified email (`KRNL_CLOUD_SIGNUP`).
    admission: Admission,
    /// Where a trial starts, and how many we carry (`KRNL_CLOUD_TRIAL`).
    trials: Trials,
    /// How calls for people reach the cores (ais/core.rs).
    cores: ais::Cores,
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
            sender: config.email_sender,
            device_key: derive("krnl-cloud device/v1"),
            gateway_cipher: Aes256Gcm::new((&*gateway_key).into()),
            admission: config.admission,
            trials: config.trials,
            cores: ais::Cores::new()?,
        })
    }

    /// Why a signed-in owner cannot reserve a workspace.
    fn closed(&self) -> &'static str {
        match self.admission {
            Admission::Invite => RESERVATIONS_CLOSED,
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
                name: identity.name,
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

pub fn router(config: Config) -> Result<Router> {
    let provisioning = config.provisioning.clone();
    let email_sender = config.email_sender.clone();
    let dashboard_url = config.callback.join("/")?;
    let state = Arc::new(Dashboard::new(config)?);
    if let Some(billing) = &state.billing {
        tokio::runtime::Handle::try_current()
            .context("KRNL Cloud billing requires a Tokio runtime")?
            .spawn(billing.clone().run(state.db.clone(), provisioning, state.gateway.clone()));
        tokio::spawn(billing::seat::run(state.db.clone(), state.trials.seats, billing.environment));
    }
    if let Some(worker) = &state.provisioning {
        // Also with the setting off: it wakes whatever sleeps.
        tokio::runtime::Handle::try_current()
            .context("KRNL Cloud provisioning requires a Tokio runtime")?
            .spawn(provisioning::sleep::run(state.db.clone(), worker.clone(), state.gateway.clone(), state.trials));
        state.ops.start_vitals_worker(state.db.clone(), worker.clone())?;
    }
    if let Some(sender) = email_sender {
        tokio::runtime::Handle::try_current().context("KRNL Cloud email requires a Tokio runtime")?.spawn(email::run(
            state.db.clone(),
            dashboard_url,
            sender,
        ));
    }
    people::start(&state);
    ais::start(&state);
    Ok(dashboard_router(state))
}

fn dashboard_router(state: Arc<Dashboard>) -> Router {
    let pages = limits::Limit::new(&state.gateway, limits::PAGES);
    let apex = ui::public::apex(&state, &pages);
    let public = pages.apply(
        ui::public::pages("", state.admission)
            .route("/", get(dashboard))
            .route("/confirm-account", get(people::account::explain))
            .route("/invite", get(invite_landing))
            .route("/invite.js", get(invite_script)),
    );
    let sign_in = limits::Limit::new(&state.gateway, limits::STARTS).apply(
        Router::new()
            .route("/signup", get(signup).post(invited_signup))
            .route("/login", get(login))
            .route("/reauth", get(reauth).post(people::account::begin)),
    );
    let authorise = limits::Limit::new(&state.gateway, limits::STARTS).apply(
        Router::new().route(krnl_api::cloud_device::AUTHORIZE, get(device::authorize_page).post(device::authorize)),
    );
    let connect = limits::Limit::new(&state.gateway, limits::STARTS)
        .apply(Router::new().route("/connect/mcp", get(ais::review).post(ais::reviewed)));
    // Many people's AIs can share one address, so these allow more than a sign-in does.
    let mcp = |paths: &[&'static str]| paths.iter().fold(Router::new(), |r, path| r.route(path, any(ais::serve)));
    let (tools, tokens): (Vec<_>, Vec<_>) = krnl_mcp::PATHS.iter().partition(|path| **path == "/api/mcp");
    let tokens = limits::Limit::new(&state.gateway, limits::PAGES).apply(mcp(&tokens));
    let dashboard = public
        .merge(sign_in)
        .merge(authorise)
        .merge(connect)
        .merge(mcp(&tools))
        .merge(tokens)
        .route(CALLBACK, get(callback))
        .route("/logout", post(logout))
        .route("/keep-account", post(people::account::keep))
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
        .route("/workspace-status.js", get(ui::status_script))
        .route(krnl_api::cloud_device::TOKEN, post(device::token))
        .route(krnl_api::cloud_device::WORKSPACES, get(device::workspaces))
        .route("/api/device/workspaces/{id}/token", post(device::workspace_token))
        .route(krnl_api::cloud_device::SIGN_OUT, post(device::sign_out))
        .route("/devices/{id}/revoke", post(device::revoke_page))
        .route("/api/operator/ops", get(ops::status))
        .route("/api/operator/workspaces/{id}/telemetry", post(ops::record_telemetry))
        .layer(DefaultBodyLimit::max(8 * 1024))
        .merge(billing::routes())
        .fallback(ui::public::missing)
        .layer(middleware::from_fn_with_state(state.clone(), dashboard_boundary))
        .with_state(state.clone());
    Router::new()
        .fallback_service(dashboard)
        .layer(middleware::from_fn_with_state((state.clone(), apex), gateway::route_host))
        .layer(middleware::from_fn(krnl_api::theme::layer))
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
    let path = req.uri().path();
    let csp = match path {
        "/invite" => "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'self'; connect-src 'self'",
        _ => "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    };
    let browser = ui::wants_html(&req) && !path.starts_with("/api/") && !path.starts_with("/webhooks/");
    let mut res = if allowed { next.run(req).await } else { StatusCode::MISDIRECTED_REQUEST.into_response() };
    if res.status() == StatusCode::SERVICE_UNAVAILABLE && res.body().is_end_stream() {
        res = (StatusCode::SERVICE_UNAVAILABLE, "KRNL Cloud is temporarily unavailable. Try again in a moment.")
            .into_response();
    }
    let status = res.status();
    if browser
        && (status.is_client_error() || status.is_server_error())
        && (res.body().is_end_stream()
            || res.headers().get(header::CONTENT_TYPE).is_some_and(|t| t.as_bytes().starts_with(b"text/plain")))
    {
        let (mut parts, _) = res.into_parts();
        parts.headers.remove(header::CONTENT_LENGTH);
        parts.headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
        res = Response::from_parts(parts, axum::body::Body::from(ui::error(status).0));
    }
    secure_response(res, referrer, csp)
}

fn secure_response(mut res: Response, referrer: &'static str, csp: &'static str) -> Response {
    let stylesheet = res.headers().get(header::CONTENT_TYPE).is_some_and(|v| v == "text/css; charset=utf-8");
    let font = res.headers().get(header::CONTENT_TYPE).is_some_and(|v| v == "font/woff2");
    let cache = match res.status().is_success() {
        true if stylesheet => "public, max-age=300",
        true if font => "public, max-age=604800",
        _ => "no-store",
    };
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    headers.entry(header::REFERRER_POLICY).or_insert(HeaderValue::from_static(referrer));
    let html = headers.get(header::CONTENT_TYPE).is_some_and(|v| v.as_bytes().starts_with(b"text/html"));
    let policy = headers.entry(header::CONTENT_SECURITY_POLICY).or_insert(HeaderValue::from_static(csp));
    if html {
        // Keep the page's own script, connection and form restrictions, including hand-off and billing.
        *policy = HeaderValue::from_str(&format!(
            "style-src-elem 'self'{}; font-src 'self'; {}",
            krnl_api::theme::hash(&krnl_api::theme::extra()),
            policy.to_str().expect("ASCII policy")
        ))
        .expect("valid page policy");
    }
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

#[derive(Deserialize)]
struct SignupQuery {
    plan: Option<String>,
}

async fn signup(
    State(state): State<Arc<Dashboard>>,
    method: Method,
    Query(query): Query<SignupQuery>,
) -> HttpResult<Response> {
    let mut response = redirect_to_sign_in(&state, method, true).await?;
    if let Some(plan @ ("solo" | "team")) = query.plan.as_deref() {
        response.headers_mut().append(header::SET_COOKIE, http_only_cookie(PLAN_COOKIE, plan, COOKIE_ATTRS, PLAN_SECS));
    }
    Ok(response)
}

async fn login(State(state): State<Arc<Dashboard>>, method: Method) -> HttpResult<Response> {
    redirect_to_sign_in(&state, method, false).await
}

async fn reauth(State(state): State<Arc<Dashboard>>, headers: HeaderMap) -> HttpResult<Response> {
    state.account(session_digest(&state, &headers)?).await?;
    let (url, cookie) = start_sign_in(&state, false, None, true, None, None).await?;
    Ok(([(header::SET_COOKIE, cookie)], Redirect::to(url.as_str())).into_response())
}

async fn invite_landing() -> Html<String> {
    page(
        "Open your link",
        &format!(
            r#"<p id="invite-status" role="status">Opening your link…</p>
{CONTACT_SUPPORT}<noscript><p>Enable JavaScript to open this link.</p></noscript>
<script src="/invite.js" defer></script>"#
        ),
    )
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
    let team = form.invite.strip_prefix("team-");
    let invite = invites::digest(team.unwrap_or(&form.invite)).ok_or(StatusCode::BAD_REQUEST)?;
    let (url, cookie) = start_sign_in(&state, team.is_none(), Some(invite), false, None, None).await?;
    Ok(([(header::SET_COOKIE, cookie)], Json(url.as_str())).into_response())
}

async fn redirect_to_sign_in(state: &Dashboard, method: Method, signup: bool) -> HttpResult<Response> {
    if method != Method::GET {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let (url, cookie) = start_sign_in(state, signup, None, false, None, None).await?;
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
    account_check: Option<String>,
) -> HttpResult<(Url, HeaderValue)> {
    let joining = invite_digest.is_some() && !signup;
    start_flow(state, signup, reauth, AuthFlow { joining, invite_digest, device, account_check, ..Default::default() })
        .await
}

async fn start_flow(
    state: &Dashboard,
    signup: bool,
    reauth: bool,
    mut flow: AuthFlow,
) -> HttpResult<(Url, HeaderValue)> {
    let token = random_token();
    let digest = keyed_hash(&state.flow_key, token.as_bytes());
    let oauth_state = random_token();
    flow.verifier = random_token();
    let mut url = state.auth.authorization_url(&state.callback, &oauth_state, &flow.verifier, signup);
    if reauth {
        url.query_pairs_mut().append_pair("max_age", "0");
    }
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
            (status, page("Sign-in failed", r#"<p role="alert">We could not complete your sign-in.</p><p class="primary"><a href="/login">Try again</a></p>"#)).into_response()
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
    if let Some(check) = flow.account_check {
        return people::account::verified(state, check, identity.subject, identity.authenticated_at).await;
    }
    let joined = if flow.joining {
        Some(
            people::accept(
                state,
                flow.invite_digest.ok_or(StatusCode::FORBIDDEN)?,
                &identity.subject,
                identity.verified_email.as_deref(),
            )
            .await?,
        )
    } else {
        None
    };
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
                    invite_digest: flow.invite_digest.filter(|_| !flow.joining),
                    verified_email: identity.verified_email.as_deref().and_then(invites::normalise_email),
                    sid: identity.sid,
                    access_until: identity.access_until,
                    refresh_ciphertext: ciphertext,
                    authenticated_at: identity.authenticated_at,
                    expires_at: now + SESSION_SECS,
                };
                db::start_session(conn, &identity.subject, session, prior, now)
            })
            .await,
    )?;
    let destination = match (joined, flow.connect, flow.open) {
        (Some(id), ..) => format!("/workspaces/{id}/open"),
        (None, Some(query), _) => format!("/connect/mcp?{query}"),
        (None, None, Some(open)) => open,
        (None, None, None) => "/".into(),
    };
    let mut response = Redirect::to(&destination).into_response();
    response
        .headers_mut()
        .insert(header::SET_COOKIE, http_only_cookie(SESSION_COOKIE, &token, COOKIE_ATTRS, SESSION_COOKIE_SECS));
    Ok(response)
}

#[derive(Deserialize)]
struct LogoutForm {
    csrf_token: String,
}

async fn logout(State(state): State<Arc<Dashboard>>, request: Request) -> HttpResult<Response> {
    let digest = session_digest(&state, request.headers())?;
    let is_form = if let Some(token) = request.headers().get("x-csrf-token") {
        state.check_csrf(&digest, request.headers(), token.to_str().ok())?;
        false
    } else {
        let headers = request.headers().clone();
        let Form(form) = Form::<LogoutForm>::from_request(request, &state).await.map_err(|_| StatusCode::FORBIDDEN)?;
        state.check_csrf(&digest, &headers, Some(&form.csrf_token))?;
        true
    };
    let sid = db_result(state.db.run(move |conn| db::logout(conn, digest, now())).await)?;
    let url = sid.map(|sid| DashboardAuth::logout_url(&sid, &state.logout_return));
    let mut response = match url.as_deref().map(|url| (url, Url::parse(url))) {
        Some((_, Ok(url))) if is_form => provider_page(&url, "Continue to sign out"),
        target => Redirect::to(target.map_or("/", |(url, _)| url)).into_response(),
    };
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
    /// The button pressed. Without a trial on offer there is only one, and it has no name.
    start: Option<StartWith>,
    terms_version: Option<u32>,
    privacy_version: Option<u32>,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum StartWith {
    Trial,
    Plan,
    /// The Personal space of a Team seat.
    Seat,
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
            .map(|Form(mut form)| {
                // The page hides the number of seats for Solo, and a browser still sends it.
                if form.plan == Plan::Solo {
                    form.seats = policy::SOLO_SEATS;
                }
                form
            })
            .map_err(|_| StatusCode::BAD_REQUEST)
    } else {
        Json::<WorkspaceRequest>::from_request(request, &state)
            .await
            .map(|Json(body)| body)
            .map_err(|error| error.status())
    };
    let invite = payload.as_ref().map_or(InviteSource::Unusable, |payload| match payload.invite.as_deref() {
        Some(secret) => match invites::digest(secret) {
            Some(digest) if is_form => InviteSource::Form(digest),
            Some(digest) => InviteSource::Provided(digest),
            None => InviteSource::Unusable,
        },
        None => InviteSource::Session,
    });
    let admission = state.admission;
    let trials = state.trials;
    let (attempt, trial) = db_result(
        state
            .db
            .run(move |conn| {
                let attempt = db::record_workspace_attempt(conn, digest, invite, admission, now)?;
                Ok((attempt, trial_offer(conn, &trials, digest, now())?))
            })
            .await,
    )?;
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
    let payload = payload?;
    let seat = payload.start == Some(StartWith::Seat);
    let start = if seat || payload.start == Some(StartWith::Trial) {
        let versions = ui::checkout_versions();
        if (payload.terms_version, payload.privacy_version) != (Some(versions.0), Some(versions.1)) {
            return Ok(workspace_error(
                is_form,
                StatusCode::CONFLICT,
                "The Terms or the Privacy Policy have changed. Go back, read them and start again.",
            ));
        }
        let billing = state.billing.as_ref().ok_or(StatusCode::NOT_FOUND)?;
        Some(billing::trial::Start { seat, trials, environment: billing.environment, versions })
    } else {
        None
    };
    let retry = |status: StatusCode, trial, error: Option<FieldError>| {
        if !is_form {
            return status.into_response();
        }
        if seat {
            let retry = error.map(|error| (payload.slug.as_str(), error));
            let form = ui::personal_space(state.gateway.base_domain(), &state.csrf_token(&digest), retry);
            return (status, ui::sheet("Your Personal space", &form)).into_response();
        }
        if !invited {
            return workspace_error(is_form, status, state.closed());
        }
        let form = ui::reservation(
            state.gateway.base_domain(),
            &state.csrf_token(&digest),
            trial,
            payload.plan,
            Some((&payload, error)),
        );
        (status, ui::sheet("Name your workspace", &form)).into_response()
    };
    let result = match new_workspace(&payload) {
        // A second click can arrive after the first used up the invite. It still finds the trial it started.
        Ok(new) if invited || start.is_some() => {
            let reserve = move |conn: &mut _| db::reserve_workspace(conn, digest, invite, admission, new, start, now);
            db_result(state.db.run(reserve).await)
        }
        Ok(_) => Ok(Reservation::InviteRequired),
        Err(error) => return Ok(retry(StatusCode::UNPROCESSABLE_ENTITY, trial, Some(error))),
    };
    Ok(match result {
        Ok(Reservation::Created(workspace)) if is_form => {
            // The dashboard says what comes after a reservation. A set-up has a page that says when it is ready.
            let held = workspace.status == "pending_checkout";
            Redirect::to(&if held { "/".to_owned() } else { ui::status_path(&workspace.id) }).into_response()
        }
        Ok(Reservation::Created(workspace)) => (StatusCode::CREATED, Json(workspace)).into_response(),
        Ok(Reservation::Taken) => retry(StatusCode::CONFLICT, trial, Some(FieldError::Taken)),
        Ok(Reservation::TrialRefused(offer)) => retry(StatusCode::CONFLICT, offer, None),
        Ok(Reservation::SeatRefused) => workspace_error(
            is_form,
            StatusCode::CONFLICT,
            "A Personal space comes with a seat in a paid team, one for each person.",
        ),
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
        Err(status) => workspace_error(is_form, status, "The workspace reservation failed."),
    })
}

/// What a new workspace of the person signed in here can start with.
fn trial_offer(conn: &Connection, trials: &Trials, digest: [u8; 32], now: i64) -> Result<TrialOffer> {
    let Some(owner) = db::session_owner(conn, digest, now)? else { return Ok(TrialOffer::None) };
    billing::trial::offer(conn, trials, &owner, db::session_email(conn, digest)?.as_deref(), now)
}

fn workspace_error(is_form: bool, status: StatusCode, message: &str) -> Response {
    if !is_form {
        return status.into_response();
    }
    let support = if status == StatusCode::FORBIDDEN { CONTACT_SUPPORT } else { "" };
    (
        status,
        page(
            "Could not reserve a workspace",
            &format!(
                r#"<p role="alert">{}</p>{support}<p><a href="/">Back to your workspaces</a></p>"#,
                escape_html(message)
            ),
        ),
    )
        .into_response()
}

fn new_workspace(payload: &WorkspaceRequest) -> Result<NewWorkspace, FieldError> {
    let display_name = payload.display_name.trim();
    if display_name.is_empty() || display_name.chars().count() > 120 || display_name.chars().any(char::is_control) {
        return Err(FieldError::Name);
    }
    if !payload.plan.accepts(payload.seats) {
        return Err(FieldError::Seats);
    }
    let slug = db::normalise_slug(&payload.slug).ok_or(FieldError::Slug)?;
    Ok(NewWorkspace { display_name: display_name.to_owned(), slug, plan: payload.plan, seats: payload.seats })
}

async fn workspace_status(
    State(state): State<Arc<Dashboard>>,
    Path(id): Path<String>,
    request: Request,
) -> HttpResult<Response> {
    let digest = session_digest(&state, request.headers())?;
    let owner = state.account(digest).await?;
    let html = ui::wants_html(&request);
    let clock = now();
    let workspace = db_result(
        state
            .db
            .run(move |conn| {
                let mut workspace = db::workspace_status(conn, &owner, &id, clock)?;
                if let Some(w) = workspace.as_mut().filter(|w| html && w.status == "pending_checkout") {
                    w.comp = billing::matching_comp(conn, digest, &id, clock)?.map(|grant| grant.term);
                }
                Ok(workspace)
            })
            .await,
    )?
    .ok_or(StatusCode::NOT_FOUND)?;
    let response = if html {
        let mut page = ui::status_page(&state, &workspace, &state.csrf_token(&digest), clock).into_response();
        if gateway::waiting(&workspace) {
            let policy = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; script-src 'self'; connect-src 'self'";
            page.headers_mut().insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(policy));
        }
        page
    } else {
        Json(workspace).into_response()
    };
    Ok(([(header::VARY, "Accept")], response).into_response())
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Chromium applies form-action to every redirect after a form submission. End the POST here so
/// the provider can redirect through other hosts. Only pass a URL we built or validated. A parsed
/// web URL cannot start with a quote, which the refresh would read as its own delimiter.
fn provider_page(url: &Url, label: &str) -> Response {
    if !matches!(url.scheme(), "https" | "http") {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let html = ui::continuation(url, label);
    ([(header::REFERRER_POLICY, "no-referrer")], html).into_response()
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
        Err(StatusCode::UNAUTHORIZED) => return Ok(ui::public::landing(&state, "")),
        Err(error) => return Err(error),
    };
    let plan = if cookie(&headers, PLAN_COOKIE).is_some_and(|plan| plan == "team") { Plan::Team } else { Plan::Solo };
    owner_dashboard(&state, digest, owner, query, plan).await
}

async fn owner_dashboard(
    state: &Dashboard,
    digest: [u8; 32],
    owner: String,
    query: DashboardQuery,
    plan: Plan,
) -> HttpResult<Html<String>> {
    let before = query.before.as_deref().map(Uuid::parse_str).transpose().map_err(|_| StatusCode::BAD_REQUEST)?;
    let (admission, trials) = (state.admission, state.trials);
    let csrf = state.csrf_token(&digest);
    let form_token = csrf.clone();
    let dashboard = db_result(
        state
            .db
            .run(move |conn| {
                let now = now();
                // Sign-out can win the race between authentication and loading the dashboard.
                let email = conn
                    .query_row(
                        "SELECT verified_email FROM dashboard_sessions
                         WHERE digest = ?1 AND expires_at > ?2 AND access_until > ?2",
                        (digest, now),
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()?;
                let Some(email) = email else { return Ok(None) };
                let mut workspaces = db::workspaces(conn, &owner, before, now)?;
                for w in workspaces.iter_mut().filter(|w| w.owned && w.status == "pending_checkout") {
                    w.comp = billing::matching_comp(conn, digest, &w.id, now)?.map(|grant| grant.term);
                }
                let invited = db::may_reserve(conn, digest, admission, now)?;
                let devices = device::listed(conn, &owner)?;
                let trial = billing::trial::offer(conn, &trials, &owner, email.as_deref(), now)?;
                let seat = billing::seat::offer(conn, trials.seats, &owner, now)?;
                let cancellations = people::account::forms(conn, &owner, now, &form_token)?;
                Ok(Some((workspaces, invited, devices, trial, seat, email, cancellations, now)))
            })
            .await,
    )?;
    let Some((mut workspaces, invited, devices, trial, seat, email, cancellations, clock)) = dashboard else {
        return Ok(ui::public::landing(state, ""));
    };
    let has_older = workspaces.len() > db::WORKSPACE_PAGE_SIZE;
    workspaces.truncate(db::WORKSPACE_PAGE_SIZE);
    // Only on the first page: an older page alone cannot tell where the owner is.
    let getting_started = if before.is_none() {
        onboarding::section(&workspaces, invited, trial, state.billing.is_some())
    } else {
        String::new()
    };
    let mut navigation = String::new();
    if before.is_some() {
        navigation.push_str(r#"<p><a href="/">Newest workspaces</a></p>"#);
    }
    if has_older {
        let last = workspaces.last().expect("a full page");
        write!(navigation, r#"<p><a href="/?before={}">Older workspaces</a></p>"#, last.id)
            .expect("writing to a string");
    }
    let empty = workspaces.is_empty();
    // A new owner has one thing to do, so the page is about that.
    let first = empty && before.is_none() && invited;
    let workspaces = if first {
        String::new()
    } else if empty {
        let none = if before.is_some() { "No older workspaces." } else { "No workspaces yet." };
        format!(r#"<p class="empty">{none}</p>"#)
    } else {
        ui::cards(state, &workspaces, &csrf, clock)
    };
    let reservation = if invited {
        let form = ui::reservation(state.gateway.base_domain(), &csrf, trial, plan, None);
        let title = if trial == TrialOffer::Open { "Start your free trial" } else { "Reserve a workspace" };
        if first {
            format!(r#"<section aria-label="{title}">{form}</section>"#)
        } else {
            let open = if matches!(trial, TrialOffer::Granted(..)) { " open" } else { "" };
            format!(r#"<details class="more"{open}><summary>{title}</summary>{form}</details>"#)
        }
    } else if seat {
        // What they may open is offered above, so nothing here says that they may not.
        String::new()
    } else {
        format!(r#"<section><p>{}</p>{CONTACT_SUPPORT}</section>"#, state.closed())
    };
    // Put the guide beside the first form and before later forms, in keyboard order.
    let setup = if empty { reservation + &getting_started } else { getting_started + &reservation };
    let personal = if seat {
        let form = ui::personal_space(state.gateway.base_domain(), &csrf, None);
        format!(
            r#"<section aria-labelledby="personal-space"><h2 id="personal-space">Your Personal space</h2>{form}</section>"#
        )
    } else {
        String::new()
    };
    let devices = device::section(&devices, &csrf);
    Ok(ui::dashboard(
        if first { "Name your workspace" } else { "Your workspaces" },
        email.as_deref(),
        &csrf,
        &format!(r#"{cancellations}{workspaces}{navigation}<div class="setup">{personal}{setup}</div>{devices}"#),
    ))
}

#[cfg(test)]
mod tests;
