//! The desktop's GitHub credential (docs/github.md, "Sign in on the desktop"). Two ways in:
//! - Device Flow on KRNL OS's own GitHub App, when the build was given its public Client ID.
//!   Device codes and unconfirmed tokens are transient; a confirmed, expiring token pair is kept.
//! - A personal access token the person pasted, which needs no KRNL OS infrastructure at all.
//!
//! Either is one OS keychain record, bound to the local user. Nothing else reads it: every
//! request that speaks to GitHub as this person goes through `Device::with_credential`.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{Request as HttpRequest, State};
use axum::http::StatusCode;
use axum::response::Response;
use krnl_core::{AppError, AppResult};
use krnl_keys::{GitHubEntry, GitHubKeychainError};
use krnl_store::Read;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::github::project_args;
use super::github_management::managed;
use super::str_of;
use crate::outbound::Outbound;
use crate::rpc::{ActionCtx, Ctx};
use crate::App;

mod transport;
pub(crate) use transport::api;
use transport::{oauth, OAuth, OAuthError, ENDPOINT};

#[cfg(test)]
mod tests;

pub(crate) const PATH: &str = "/api/native/github";
const VERIFY_URL: &str = "https://github.com/login/device";
/// The App KRNL OS's own builds sign in with, when a build names no other (`KRNL_GITHUB_APP_SLUG`).
pub const DEFAULT_APP_SLUG: &str = "atlas-krnl";
/// KRNL OS's own OAuth App, registered on the KRNL-Studio organisation with Device Flow on and
/// expiring user tokens. A Client ID is public: Device Flow needs no secret, and neither does
/// refreshing a token that Device Flow issued. A build given `KRNL_GITHUB_APP_CLIENT_ID` uses that
/// instead.
pub const DEFAULT_CLIENT_ID: &str = "Ov23lir7k88ivS78wafV";
const APP_UNAVAILABLE: &str = "One-click GitHub sign-in is not in this build: the Client ID it was built with (KRNL_GITHUB_APP_CLIENT_ID) is not a GitHub Client ID. Use a personal access token instead.";
pub(crate) const TIMEOUT: Duration = Duration::from_secs(10);
const REFRESH_MARGIN: u64 = 60;
const MAX_FLOW_SECONDS: u64 = 900;

pub(crate) trait Keychain: Send + Sync {
    fn load(&self) -> Result<Option<String>, GitHubKeychainError>;
    fn save(&self, record: &str) -> Result<(), GitHubKeychainError>;
    fn remove(&self) -> Result<(), GitHubKeychainError>;
}

impl Keychain for GitHubEntry {
    fn load(&self) -> Result<Option<String>, GitHubKeychainError> {
        self.load()
    }

    fn save(&self, record: &str) -> Result<(), GitHubKeychainError> {
        self.save(record)
    }

    fn remove(&self) -> Result<(), GitHubKeychainError> {
        self.remove()
    }
}

/// A keychain that forgets on exit, for `krnl-serve --github-stub` only.
#[cfg(feature = "github-stub")]
#[derive(Default)]
pub(crate) struct MemoryKeychain(Mutex<Option<String>>);

#[cfg(feature = "github-stub")]
impl Keychain for MemoryKeychain {
    fn load(&self) -> Result<Option<String>, GitHubKeychainError> {
        Ok(self.0.lock().expect("stub keychain").clone())
    }

    fn save(&self, record: &str) -> Result<(), GitHubKeychainError> {
        *self.0.lock().expect("stub keychain") = Some(record.to_owned());
        Ok(())
    }

    fn remove(&self) -> Result<(), GitHubKeychainError> {
        *self.0.lock().expect("stub keychain") = None;
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Problem {
    Disabled,
    Denied,
    Expired,
    Failed,
    WrongAccount,
}

impl Problem {
    fn error(self) -> AppError {
        let (code, message) = match self {
            Self::Disabled => ("github_device_disabled", "Device Flow is turned off for KRNL OS's GitHub app."),
            Self::Denied => ("github_device_denied", "You declined the GitHub sign-in request."),
            Self::Expired => ("github_device_expired", "The GitHub code expired. Start a new sign-in."),
            Self::Failed => ("github_device_failed", "GitHub sign-in could not finish. Start a new sign-in."),
            Self::WrongAccount => (
                "github_wrong_account",
                "GitHub approved a different account. Use the connected account, or disconnect it first.",
            ),
        };
        AppError::app(code, message)
    }
}

fn keychain_error(e: GitHubKeychainError) -> AppError {
    match e {
        GitHubKeychainError::Unavailable => AppError::app(
            "github_keychain_unavailable",
            "The system keychain is unavailable. KRNL OS cannot save or use a GitHub connection.",
        ),
        GitHubKeychainError::Refused => AppError::app(
            "github_keychain_locked",
            "The system keychain refused access. Unlock it or allow access, then try again.",
        ),
    }
}

pub(crate) fn reconnect() -> AppError {
    AppError::app("github_reconnect", "Reconnect your GitHub account on this device.")
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Owner {
    device: String,
    user: String,
}

impl Owner {
    fn current(ctx: &Ctx, r: &Read) -> AppResult<Self> {
        let device = ctx.app.store.device();
        if ctx.identity.token_identifier != format!("local|{device}") {
            return Err(AppError::forbidden());
        }
        let user = ctx.user(r)?.ok_or(AppError::Unauthenticated)?;
        Ok(Self { device: device.to_owned(), user: str_of(&user, "_id").to_owned() })
    }

    pub(crate) fn check(&self, ctx: &Ctx, r: &Read) -> AppResult<()> {
        if *self != Self::current(ctx, r)? {
            return Err(AppError::forbidden());
        }
        Ok(())
    }
}

#[derive(PartialEq, Eq)]
struct Target {
    owner: Owner,
    project: String,
}

/// Rechecked after polling and before accepting or using a credential.
fn target(ctx: &ActionCtx, project: &str) -> AppResult<Target> {
    ctx.query(|ctx, r| {
        managed(ctx, r, project, None)?;
        Ok(Target { owner: Owner::current(ctx, r)?, project: project.to_owned() })
    })
}

#[derive(Serialize, Deserialize)]
struct Account {
    id: u64,
    login: String,
}

#[derive(Serialize, Deserialize)]
struct Pair {
    access: String,
    access_until: u64,
    refresh: String,
    refresh_until: u64,
}

#[derive(Serialize, Deserialize)]
struct Record {
    owner: Owner,
    account: Account,
    #[serde(flatten)]
    via: Via,
}

/// How the record speaks to GitHub. A record written before tokens existed has no `kind` and
/// reads as an App sign-in, as it was.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Via {
    /// A personal access token. None once GitHub refused it: the person pastes a new one.
    Token { kind: TokenTag, token: Option<String> },
    /// A user token pair from Device Flow on the App with this Client ID.
    App {
        client_id: String,
        // Set to None in the same entry before spending a refresh token. A crash, ambiguous
        // exchange or failure to save its replacement leaves a durable reconnect state.
        pair: Option<Pair>,
    },
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum TokenTag {
    Token,
}

/// How the credential an action was given reaches repositories: a GitHub App user token through the
/// App's installations, a personal access token or an OAuth App token through the repositories the
/// account can reach (`/user/repos`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    App,
    Token,
}

/// The credential handed to an action for one call. The caller never stores or logs it.
pub(crate) struct Credential<'a> {
    pub(crate) token: &'a str,
    pub(crate) kind: Kind,
}

impl Record {
    fn app(owner: Owner, client_id: &str, account: Account, pair: Pair) -> Self {
        Self { owner, account, via: Via::App { client_id: client_id.to_owned(), pair: Some(pair) } }
    }

    #[cfg(test)]
    fn pair(&mut self) -> Option<&mut Pair> {
        match &mut self.via {
            Via::App { pair, .. } => pair.as_mut(),
            Via::Token { .. } => None,
        }
    }
}

struct Code {
    device: String,
    user: String,
    deadline: Deadline,
    interval: Duration,
    next_poll: Instant,
    polling: bool,
}

#[derive(Clone, Copy)]
struct Deadline {
    monotonic: Instant,
    wall: SystemTime,
}

impl Deadline {
    fn after(delay: Duration) -> Self {
        Self { monotonic: Instant::now() + delay, wall: SystemTime::now() + delay }
    }

    fn remaining(self) -> Duration {
        self.monotonic
            .saturating_duration_since(Instant::now())
            .min(self.wall.duration_since(SystemTime::now()).unwrap_or_default())
    }
}

enum Step {
    Starting,
    Waiting(Code),
    Confirm(Record, Deadline),
    Failed(Problem),
}

struct Flow {
    id: String,
    target: Target,
    step: Step,
}

impl Flow {
    fn expire(&mut self) {
        let deadline = match &self.step {
            Step::Waiting(code) => code.deadline,
            Step::Confirm(_, deadline) => *deadline,
            _ => return,
        };
        if deadline.remaining().is_zero() {
            self.step = Step::Failed(Problem::Expired);
        }
    }

    fn view(&self) -> Value {
        let mut state = match &self.step {
            Step::Starting => json!({ "state": "starting" }),
            Step::Waiting(code) => json!({ "state": "waiting", "userCode": code.user, "verificationUri": VERIFY_URL }),
            Step::Confirm(record, _) => json!({ "state": "confirm", "login": record.account.login }),
            Step::Failed(problem) => {
                let AppError::App { code, message } = problem.error() else { unreachable!() };
                json!({ "state": "failed", "code": code, "message": message })
            }
        };
        state["flowId"] = json!(self.id);
        state
    }
}

/// The App this build signs in with by Device Flow: KRNL OS's own OAuth App, or a GitHub App when
/// the build was given one's Client ID.
struct AppSignIn {
    client_id: String,
    /// Where a GitHub App is installed. An OAuth App has no installations, so it has none.
    install_url: Option<String>,
}

/// Whether `client_id` belongs to a GitHub App (`Iv23…`, or `Iv1.…` for an older one) rather than an
/// OAuth App (`Ov23…`, or 20 hex digits for an older one). The two reach repositories differently. A
/// GitHub App user token reaches only the App's installations. An OAuth App token, granted the
/// `repo` scope, reaches what the account can, through `/user/repos`, as a personal access token does.
fn is_github_app(client_id: &str) -> bool {
    client_id.starts_with("Iv")
}

/// The Client ID the desktop signs in with: the one the build was given, or KRNL OS's own.
pub(crate) fn client_id_for(built: Option<&str>) -> &str {
    built.map(str::trim).filter(|id| !id.is_empty()).unwrap_or(DEFAULT_CLIENT_ID)
}

/// How a token issued for `client_id` reaches repositories.
fn kind_of(client_id: &str) -> Kind {
    if is_github_app(client_id) {
        Kind::App
    } else {
        Kind::Token
    }
}

impl AppSignIn {
    fn new(client_id: Option<&str>, slug: Option<&str>) -> Option<Self> {
        let client_id = client_id?.trim();
        if client_id.is_empty() || !client_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.') {
            return None;
        }
        let slug = match slug.map(str::trim).filter(|s| !s.is_empty()) {
            None => DEFAULT_APP_SLUG,
            Some(s) if s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') => s,
            // The Client ID still signs in. Only the install link needs the slug, so fall back to KRNL OS's own.
            Some(_) => {
                tracing::warn!("KRNL_GITHUB_APP_SLUG is not a GitHub App slug; using {DEFAULT_APP_SLUG}");
                DEFAULT_APP_SLUG
            }
        };
        let install_url = is_github_app(client_id).then(|| format!("https://github.com/apps/{slug}/installations/new"));
        Some(Self { client_id: client_id.to_owned(), install_url })
    }

    /// What Device Flow asks for. A GitHub App's permissions are set on the App, so it asks only for
    /// a refresh token. An OAuth App asks for `repo` (read pull requests, checks and issues, and merge
    /// in private repositories too) and a refresh token, even if the app's own expiry setting is off.
    fn scope(&self) -> &'static str {
        if is_github_app(&self.client_id) {
            "offline_access"
        } else {
            "repo offline_access"
        }
    }
}

pub(crate) struct Device {
    app: Option<AppSignIn>,
    keychain: Box<dyn Keychain>,
    open_browser: fn(&str) -> bool,
    // Also serializes refresh, account confirmation, disconnect and credential-backed actions.
    flow: Mutex<Option<Flow>>,
    /// Asks GitHub what changed in the connected repositories, with this credential (github_poll.rs).
    pub(crate) poll: super::github_poll::Poller,
}

impl Device {
    /// The desktop's GitHub. Without a valid Client ID only the personal access token path is offered.
    pub(crate) fn new(
        client_id: Option<&str>,
        slug: Option<&str>,
        keychain: impl Keychain + 'static,
        open_browser: fn(&str) -> bool,
    ) -> Self {
        Self {
            app: AppSignIn::new(client_id, slug),
            keychain: Box::new(keychain),
            open_browser,
            flow: Mutex::default(),
            poll: Default::default(),
        }
    }

    fn app(&self) -> AppResult<&AppSignIn> {
        self.app.as_ref().ok_or_else(|| AppError::app("github_app_unavailable", APP_UNAVAILABLE))
    }

    /// Whether this build can use `record` for `owner`: a token always, an App pair only with this App.
    fn usable(&self, record: &Record, owner: &Owner) -> bool {
        record.owner == *owner
            && match &record.via {
                Via::Token { .. } => true,
                Via::App { client_id, .. } => self.app.as_ref().is_some_and(|app| app.client_id == *client_id),
            }
    }

    fn record(&self) -> AppResult<Option<Record>> {
        self.keychain
            .load()
            .map_err(keychain_error)?
            .map(|safe| serde_json::from_str(&safe).map_err(|_| reconnect()))
            .transpose()
    }

    fn save(&self, record: &Record) -> AppResult<()> {
        let encoded = serde_json::to_string(record).map_err(|_| Problem::Failed.error())?;
        self.keychain.save(&encoded).map_err(keychain_error)
    }

    fn idle(&self, owner: &Owner) -> AppResult<Value> {
        let mut view = match self.record() {
            Ok(Some(record)) if self.usable(&record, owner) => {
                let (connected, via) = match &record.via {
                    Via::Token { token, .. } => (token.is_some(), "token"),
                    Via::App { pair, .. } => (pair.as_ref().is_some_and(|pair| pair.refresh_until > now()), "app"),
                };
                let state = if connected { "connected" } else { "reconnect" };
                json!({ "state": state, "login": record.account.login, "via": via })
            }
            Ok(Some(_)) | Err(AppError::App { code: "github_reconnect", .. }) => json!({ "state": "reconnect" }),
            Ok(None) => json!({ "state": "disconnected" }),
            Err(e) => return Err(e),
        };
        self.describe(&mut view);
        Ok(view)
    }

    /// Says which ways in this build offers, and exactly why one is missing.
    fn describe(&self, view: &mut Value) {
        view["appSignIn"] = json!(self.app.is_some());
        view["appInstall"] = json!(self.app.as_ref().is_some_and(|app| app.install_url.is_some()));
        if self.app.is_none() {
            view["appSignInUnavailable"] = json!(APP_UNAVAILABLE);
        }
    }

    fn flow_for<'a>(slot: &'a mut Option<Flow>, target: &Target) -> AppResult<Option<&'a Flow>> {
        let Some(flow) = slot.as_mut() else { return Ok(None) };
        flow.expire();
        if flow.target == *target {
            return Ok(Some(flow));
        }
        if !matches!(flow.step, Step::Failed(_)) {
            return Err(AppError::app("github_device_busy", "A GitHub sign-in is already open in another project."));
        }
        Ok(None)
    }

    fn start(&self, ctx: &ActionCtx, owner: Target) -> AppResult<Value> {
        let app = self.app()?;
        let client_id = app.client_id.as_str();
        let project = owner.project.clone();
        let id = hex::encode(rand::random::<[u8; 16]>());
        {
            let mut slot = self.flow.lock().expect("GitHub state");
            if let Some(existing) =
                Self::flow_for(&mut slot, &owner)?.filter(|flow| !matches!(flow.step, Step::Failed(_)))
            {
                return Ok(existing.view());
            }
            *slot = Some(Flow { id: id.clone(), target: owner, step: Step::Starting });
        }

        let step = match oauth(
            &ctx.app.outbound,
            "https://github.com/login/device/code",
            &[("client_id", client_id), ("scope", app.scope())],
            TIMEOUT,
        ) {
            Ok(reply) => Code::from_reply(reply).map_or(Step::Failed(Problem::Failed), Step::Waiting),
            Err(OAuthError::Disabled) => Step::Failed(Problem::Disabled),
            Err(_) => Step::Failed(Problem::Failed),
        };
        self.finish(ctx, &project, &id, step)
    }

    fn finish(&self, ctx: &ActionCtx, project: &str, id: &str, step: Step) -> AppResult<Value> {
        let mut slot = self.flow.lock().expect("GitHub state");
        let Some(flow) = slot.as_mut().filter(|flow| flow.id == id) else {
            return Ok(json!({ "state": "cancelled" }));
        };
        let still_allowed = target(ctx, project);
        if !still_allowed.as_ref().is_ok_and(|current| *current == flow.target) {
            *slot = None;
            return Err(still_allowed.err().unwrap_or_else(AppError::forbidden));
        }
        flow.expire();
        if !matches!(flow.step, Step::Failed(_)) {
            flow.step = step;
            flow.expire();
        }
        Ok(flow.view())
    }

    fn poll(&self, ctx: &ActionCtx, owner: Target, id: &str) -> AppResult<Value> {
        let client_id = self.app()?.client_id.as_str();
        let (device_code, user, deadline, interval) = {
            let mut slot = self.flow.lock().expect("GitHub state");
            let Some(flow) = slot.as_mut().filter(|flow| flow.id == id && flow.target == owner) else {
                return Ok(json!({ "state": "cancelled" }));
            };
            flow.expire();
            match &mut flow.step {
                Step::Waiting(code) if !code.polling && Instant::now() >= code.next_poll => {
                    code.polling = true;
                    (code.device.clone(), code.user.clone(), code.deadline, code.interval)
                }
                _ => return Ok(flow.view()),
            }
        };

        let timeout = TIMEOUT.min(deadline.remaining());
        let result = if timeout.is_zero() {
            Err(OAuthError::Expired)
        } else {
            oauth(
                &ctx.app.outbound,
                ENDPOINT,
                &[
                    ("client_id", client_id),
                    ("device_code", &device_code),
                    ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ],
                timeout,
            )
        };
        let step = match result {
            Ok(reply) => {
                let still_waiting = self
                    .flow
                    .lock()
                    .expect("GitHub state")
                    .as_ref()
                    .is_some_and(|flow| flow.id == id && matches!(flow.step, Step::Waiting(_)));
                if !still_waiting {
                    return Ok(json!({ "state": "cancelled" }));
                }
                let verified = reply.pair().and_then(|pair| {
                    let timeout = TIMEOUT.min(deadline.remaining());
                    if timeout.is_zero() {
                        return Err(Problem::Expired.error());
                    }
                    let account = read_account(&ctx.app.outbound, &pair.access, timeout)?;
                    Ok(Record::app(owner.owner, client_id, account, pair))
                });
                verified.map_or(Step::Failed(Problem::Failed), |record| Step::Confirm(record, deadline))
            }
            Err(OAuthError::Pending | OAuthError::SlowDown(_) | OAuthError::Retry) => {
                let interval = match result {
                    Err(OAuthError::SlowDown(advertised)) => (interval + Duration::from_secs(5)).max(advertised),
                    Err(OAuthError::Retry) => interval.saturating_mul(2).min(Duration::from_secs(MAX_FLOW_SECONDS)),
                    _ => interval,
                };
                let next_poll = Instant::now() + interval;
                Step::Waiting(Code { device: device_code, user, deadline, interval, next_poll, polling: false })
            }
            Err(OAuthError::Denied) => Step::Failed(Problem::Denied),
            Err(OAuthError::Expired) => Step::Failed(Problem::Expired),
            Err(OAuthError::Disabled) => Step::Failed(Problem::Disabled),
            Err(OAuthError::Failed) => Step::Failed(Problem::Failed),
        };
        self.finish(ctx, &owner.project, id, step)
    }

    fn command(&self, ctx: &ActionCtx, owner: Target, cmd: Command) -> AppResult<Value> {
        match cmd {
            Command::Start => return self.start(ctx, owner),
            Command::Poll { id } => return self.poll(ctx, owner, &id),
            Command::UseToken { token } => return self.use_token(ctx, owner, &token),
            Command::PollStatus => return self.poll.status(ctx, &owner.project, super::now_ms()),
            Command::PollNow => {
                self.poll.kick();
                return self.poll.status(ctx, &owner.project, super::now_ms());
            }
            _ => {}
        }
        let mut slot = self.flow.lock().expect("GitHub state");
        match cmd {
            Command::Status => {
                if let Some(flow) = Self::flow_for(&mut slot, &owner)? {
                    return Ok(flow.view());
                }
            }
            Command::Disconnect => {
                let current = target(ctx, &owner.project)?;
                if current != owner {
                    return Err(AppError::forbidden());
                }
                self.keychain.remove().map_err(keychain_error)?;
                *slot = None;
                return Ok(json!({ "state": "disconnected" }));
            }
            Command::Cancel { id } => {
                if slot.as_ref().is_some_and(|f| f.id == id && f.target == owner) {
                    *slot = None;
                }
            }
            Command::Open { id } => {
                let Some(flow) = slot.as_mut().filter(|f| f.id == id && f.target == owner) else {
                    return Ok(json!({ "state": "cancelled" }));
                };
                flow.expire();
                if matches!(flow.step, Step::Waiting(_)) {
                    self.open(VERIFY_URL)?;
                }
                return Ok(flow.view());
            }
            Command::Install => {
                let install = self.app()?.install_url.as_deref().ok_or_else(|| {
                    AppError::app(
                        "github_no_install",
                        "KRNL OS signs in with an OAuth App, which has nothing to install.",
                    )
                })?;
                self.open(install)?
            }
            Command::Confirm { id } => {
                let Some(flow) = slot.as_mut().filter(|f| f.id == id && f.target == owner) else {
                    return Ok(json!({ "state": "cancelled" }));
                };
                flow.expire();
                let Step::Confirm(record, _) = &flow.step else { return Ok(flow.view()) };
                if target(ctx, &owner.project)? != owner {
                    *slot = None;
                    return Err(AppError::forbidden());
                }
                match self.record() {
                    Ok(Some(previous))
                        if self.usable(&previous, &owner.owner) && previous.account.id != record.account.id =>
                    {
                        flow.step = Step::Failed(Problem::WrongAccount);
                        return Ok(flow.view());
                    }
                    Ok(_) => {}
                    // A broken entry can be removed with Disconnect before retrying.
                    Err(e) => return Err(e),
                }
                self.save(record)?;
                let connected = json!({ "state": "connected", "login": record.account.login });
                *slot = None;
                self.poll.kick();
                return Ok(connected);
            }
            Command::Start
            | Command::Poll { .. }
            | Command::UseToken { .. }
            | Command::PollStatus
            | Command::PollNow => unreachable!(),
        }
        self.idle(&owner.owner)
    }

    /// Saves a personal access token once GitHub says whose it is. It replaces a sign-in of the same
    /// account, and refuses another account's until that one is disconnected.
    fn use_token(&self, ctx: &ActionCtx, owner: Target, token: &str) -> AppResult<Value> {
        let token = token.trim();
        if !valid_token(token) {
            return Err(AppError::app(
                "github_token_invalid",
                "That is not a GitHub personal access token. Paste a fine-grained token: it starts with github_pat_.",
            ));
        }
        let account = read_account(&ctx.app.outbound, token, TIMEOUT).map_err(|e| match e {
            AppError::App { code: "github_reconnect", .. } => AppError::app(
                "github_token_refused",
                "GitHub did not accept that token. Check it was copied whole and has not expired.",
            ),
            other => other,
        })?;
        let mut slot = self.flow.lock().expect("GitHub state");
        if target(ctx, &owner.project)? != owner {
            return Err(AppError::forbidden());
        }
        if let Some(previous) = self.record()? {
            if self.usable(&previous, &owner.owner) && previous.account.id != account.id {
                return Err(Problem::WrongAccount.error());
            }
        }
        let login = account.login.clone();
        let via = Via::Token { kind: TokenTag::Token, token: Some(token.to_owned()) };
        self.save(&Record { owner: owner.owner, account, via })?;
        *slot = None;
        self.poll.kick();
        let mut view = json!({ "state": "connected", "login": login, "via": "token" });
        self.describe(&mut view);
        Ok(view)
    }

    fn open(&self, url: &str) -> AppResult<()> {
        if (self.open_browser)(url) {
            Ok(())
        } else {
            Err(AppError::app("github_browser_failed", "KRNL OS could not open your browser."))
        }
    }

    /// The one way to speak to GitHub as the person signed in on this device. It checks that the
    /// caller still manages `project`, refreshes an App token pair that is about to expire, and hands
    /// `action` the credential for this call only. When the action answers `github_reconnect` (GitHub
    /// refused the credential), the record is left needing a new sign-in. Calls are serialised, so a
    /// refresh token is never spent twice.
    pub(crate) fn with_credential<T>(
        &self,
        ctx: &ActionCtx,
        project: &str,
        action: impl FnOnce(Credential<'_>, &Owner) -> AppResult<T>,
    ) -> AppResult<T> {
        let _serial = self.flow.lock().expect("GitHub state");
        let owner = target(ctx, project)?.owner;
        let mut record = self.record()?.filter(|r| self.usable(r, &owner)).ok_or_else(reconnect)?;
        let client_id = match &mut record.via {
            Via::Token { token, .. } => {
                let secret = token.clone().ok_or_else(reconnect)?;
                let result = action(Credential { token: &secret, kind: Kind::Token }, &owner);
                if matches!(&result, Err(AppError::App { code: "github_reconnect", .. })) {
                    *token = None;
                    self.save(&record)?;
                }
                return result;
            }
            Via::App { client_id, .. } => client_id.clone(),
        };
        let taken = match &mut record.via {
            Via::App { pair, .. } => pair.take(),
            Via::Token { .. } => None,
        };
        let mut pair = taken.ok_or_else(reconnect)?;
        let at = now();
        if pair.refresh_until <= at {
            return Err(reconnect());
        }
        if pair.access_until <= at.saturating_add(REFRESH_MARGIN) {
            self.save(&record)?;
            pair = oauth(
                &ctx.app.outbound,
                ENDPOINT,
                &[("client_id", &client_id), ("grant_type", "refresh_token"), ("refresh_token", &pair.refresh)],
                TIMEOUT,
            )
            .map_err(|_| reconnect())?
            .pair()
            .map_err(|_| reconnect())?;
            let account = read_account(&ctx.app.outbound, &pair.access, TIMEOUT).map_err(|_| reconnect())?;
            if account.id != record.account.id || target(ctx, project)?.owner != owner {
                return Err(reconnect());
            }
            let saved = Record::app(owner, &client_id, account, pair);
            self.save(&saved)?;
            let Record { owner, account, via: Via::App { pair: Some(fresh), .. } } = saved else { unreachable!() };
            return self.act_with_pair(record_without_pair(owner, account, client_id), fresh, action);
        }
        self.act_with_pair(record_without_pair(owner, record.account, client_id), pair, action)
    }

    /// `with_credential` for long work, such as the poller's many requests: the lock is held only while the
    /// credential is read (and refreshed), so the GitHub settings never wait on a slow network. When GitHub
    /// refuses the token, it is forgotten only if the device still holds that same one: a sign-in made while
    /// the action ran stays.
    pub(crate) fn with_credential_unlocked<T>(
        &self,
        ctx: &ActionCtx,
        project: &str,
        action: impl FnOnce(Credential<'_>, &Owner) -> AppResult<T>,
    ) -> AppResult<T> {
        let (token, kind, owner) =
            self.with_credential(ctx, project, |c, owner| Ok((c.token.to_owned(), c.kind, owner.clone())))?;
        let result = action(Credential { token: &token, kind }, &owner);
        if matches!(&result, Err(AppError::App { code: "github_reconnect", .. })) {
            self.forget(&owner, &token)?;
        }
        result
    }

    /// Leaves the record needing a new sign-in, if it still holds `refused`.
    fn forget(&self, owner: &Owner, refused: &str) -> AppResult<()> {
        let _serial = self.flow.lock().expect("GitHub state");
        let Some(mut record) = self.record()?.filter(|r| self.usable(r, owner)) else { return Ok(()) };
        let spent = match &mut record.via {
            Via::Token { token, .. } if token.as_deref() == Some(refused) => {
                *token = None;
                true
            }
            Via::App { pair, .. } if pair.as_ref().is_some_and(|p| p.access == refused) => {
                *pair = None;
                true
            }
            _ => false,
        };
        if spent {
            self.save(&record)?;
        }
        Ok(())
    }

    /// Whether a credential-backed call or a sign-in step holds the lock right now.
    #[cfg(test)]
    pub(crate) fn busy(&self) -> bool {
        self.flow.try_lock().is_err()
    }

    /// Runs `action` with an App access token, which reaches repositories as its App does. The record
    /// passed in has no pair: it is what is saved if GitHub refuses the token, so the next call asks
    /// for a new sign-in.
    fn act_with_pair<T>(
        &self,
        spent: Record,
        pair: Pair,
        action: impl FnOnce(Credential<'_>, &Owner) -> AppResult<T>,
    ) -> AppResult<T> {
        let kind = match &spent.via {
            Via::App { client_id, .. } => kind_of(client_id),
            Via::Token { .. } => Kind::Token,
        };
        let result = action(Credential { token: &pair.access, kind }, &spent.owner);
        if matches!(&result, Err(AppError::App { code: "github_reconnect", .. })) {
            self.save(&spent)?;
        }
        result
    }
}

fn record_without_pair(owner: Owner, account: Account, client_id: String) -> Record {
    Record { owner, account, via: Via::App { client_id, pair: None } }
}

/// A fine-grained personal access token (`github_pat_`) or a classic one (`ghp_`), as GitHub writes
/// them. Anything else is refused before it is sent anywhere.
fn valid_token(token: &str) -> bool {
    let body = token.strip_prefix("github_pat_").or_else(|| token.strip_prefix("ghp_"));
    body.is_some_and(|b| (20..=250).contains(&b.len()) && b.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'))
}

impl Code {
    fn from_reply(reply: OAuth) -> Option<Self> {
        let response = reply.0;
        let verified = response["verification_uri"].as_str()? == VERIFY_URL;
        let device = response["device_code"].as_str()?;
        let user = response["user_code"].as_str()?;
        let lifetime = response["expires_in"].as_u64()?.min(MAX_FLOW_SECONDS);
        if !verified
            || device.is_empty()
            || user.len() != 9
            || user.as_bytes()[4] != b'-'
            || !user.bytes().enumerate().all(|(i, b)| i == 4 || b.is_ascii_uppercase() || b.is_ascii_digit())
            || lifetime == 0
        {
            return None;
        }
        let issued = response["interval"].as_u64().unwrap_or(5).max(1);
        let interval = Duration::from_secs(issued.min(MAX_FLOW_SECONDS));
        Some(Self {
            device: device.to_owned(),
            user: user.to_owned(),
            deadline: Deadline::after(Duration::from_secs(lifetime)),
            interval,
            next_poll: Instant::now() + interval,
            polling: false,
        })
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

fn read_account(out: &Outbound, token: &str, timeout: Duration) -> AppResult<Account> {
    let value = api(out, "/user", token, timeout)?;
    let account: Account = serde_json::from_value(value).map_err(|_| Problem::Failed.error())?;
    if account.id == 0
        || account.login.is_empty()
        || account.login.len() > 100
        || !account.login.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'[' | b']'))
    {
        return Err(Problem::Failed.error());
    }
    Ok(account)
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    Status,
    Start,
    Poll {
        id: String,
    },
    Open {
        id: String,
    },
    Confirm {
        id: String,
    },
    Cancel {
        id: String,
    },
    Disconnect,
    Install,
    UseToken {
        token: String,
    },
    /// When the poller last read each of the project's repositories, and why it is paused (github_poll.rs).
    PollStatus,
    /// Read GitHub now, then answer as `PollStatus`.
    PollNow,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    project_id: String,
    command: Command,
}

pub(crate) async fn handle(State(app): State<Arc<App>>, request: HttpRequest) -> Response {
    if app.github_device.is_none() {
        return crate::no_route();
    }
    let headers = request.headers();
    if !crate::authorized(&app, headers) || headers.contains_key(crate::PERSON) {
        return answer(Err(AppError::Unauthenticated));
    }
    let result = axum::body::to_bytes(request.into_body(), 4096)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Input>(&bytes).ok());
    let Some(Input { project_id, command }) = result else {
        return answer(Err(AppError::app("bad_request", "Invalid GitHub request.")));
    };
    if project_args(json!({ "projectId": project_id })).is_err() {
        return answer(Err(AppError::app("bad_request", "Invalid project.")));
    }
    // Do not log a request, OAuth error or upstream body at this boundary.
    let result = tokio::task::spawn_blocking(move || {
        let ctx = ActionCtx::new(&app, Some(&app.identity));
        let owner = target(&ctx, &project_id)?;
        app.github_device.as_ref().expect("native GitHub").command(&ctx, owner, command)
    })
    .await
    .unwrap_or_else(|_| Err(Problem::Failed.error()));
    answer(result)
}

fn answer(result: AppResult<Value>) -> Response {
    match result {
        Ok(value) => crate::json_answer(StatusCode::OK, value),
        Err(error) => {
            let (status, code, message) = match error {
                AppError::App { code, message } => {
                    let status = match code {
                        "forbidden" => StatusCode::FORBIDDEN,
                        "not_found" => StatusCode::NOT_FOUND,
                        _ => StatusCode::BAD_REQUEST,
                    };
                    (status, code, message)
                }
                AppError::Unauthenticated => (StatusCode::UNAUTHORIZED, "unauthenticated", "Unauthenticated".into()),
                _ => (StatusCode::INTERNAL_SERVER_ERROR, "github_device_failed", Problem::Failed.error().to_string()),
            };
            crate::json_answer(status, json!({ "error": { "code": code, "message": message } }))
        }
    }
}
