//! Native GitHub App Device Flow. Device codes and unconfirmed tokens are transient.
//! A confirmed token pair is one OS keychain record, bound to the local user and App.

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
use super::github_connection::INTERRUPTED;
use super::github_management::managed;
use super::str_of;
use crate::outbound::Outbound;
use crate::rpc::{ActionCtx, Ctx};
use crate::App;

mod transport;
pub(crate) use transport::api;
use transport::{oauth, OAuth, OAuthError, ENDPOINT};

#[cfg(test)]
pub(crate) mod tests;

#[cfg(feature = "test-identities")]
mod h4_github;

pub(crate) const PATH: &str = "/api/native/github";
const VERIFY_URL: &str = "https://github.com/login/device";
const INSTALL_URL: &str = "https://github.com/apps/atlas-krnl/installations/new";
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

#[derive(Clone, Copy, Debug, PartialEq)]
enum Problem {
    Disabled,
    Denied,
    Expired,
    Failed,
    WrongAccount,
    Interrupted,
}

impl Problem {
    fn error(self) -> AppError {
        let (code, message) = match self {
            Self::Disabled => ("github_device_disabled", "Device Flow is disabled for the KRNL OS GitHub App."),
            Self::Denied => ("github_device_denied", "You declined the GitHub sign-in request."),
            Self::Expired => ("github_device_expired", "The GitHub code expired. Start a new sign-in."),
            Self::Failed => ("github_device_failed", "GitHub sign-in could not finish. Start a new sign-in."),
            Self::Interrupted => ("github_connection_interrupted", INTERRUPTED),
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

#[derive(PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Owner {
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

    pub(super) fn check(&self, ctx: &Ctx, r: &Read) -> AppResult<()> {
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
    client_id: String,
    account: Account,
    // Set to None in the same entry before spending a refresh token. A crash, ambiguous
    // exchange or failure to save its replacement leaves a durable reconnect state.
    pair: Option<Pair>,
    #[serde(default)]
    refreshing: bool,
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

pub(crate) struct Device {
    client_id: String,
    keychain: Box<dyn Keychain>,
    open_browser: fn(&'static str) -> bool,
    // Also serializes refresh, account confirmation, disconnect and credential-backed actions.
    flow: Mutex<Option<Flow>>,
}

impl Device {
    pub(crate) fn new(
        client_id: &str,
        keychain: impl Keychain + 'static,
        open_browser: fn(&'static str) -> bool,
    ) -> Option<Self> {
        let client_id = client_id.trim();
        if client_id.is_empty() || !client_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.') {
            return None;
        }
        Some(Self { client_id: client_id.into(), keychain: Box::new(keychain), open_browser, flow: Mutex::default() })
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

    fn flow_marker(&self, owner: &Owner) -> String {
        format!("github-device-flow/1:{}:{}", owner.user, self.client_id)
    }

    fn set_flow_marker(&self, ctx: &ActionCtx, owner: &Owner, active: bool) -> AppResult<()> {
        let key = self.flow_marker(owner);
        ctx.mutation(|ctx, w| {
            owner.check(ctx, w)?;
            if active {
                w.conn().execute("insert or ignore into meta (key,value) values (?1,'unfinished')", [&key])
            } else {
                w.conn().execute("delete from meta where key = ?1", [&key])
            }
            .map_err(anyhow::Error::from)?;
            Ok(())
        })
    }

    fn idle(&self, ctx: &ActionCtx, owner: &Owner) -> AppResult<Value> {
        let active: bool = ctx.query(|ctx, r| {
            owner.check(ctx, r)?;
            Ok(r.conn()
                .query_row("select exists(select 1 from meta where key = ?1)", [self.flow_marker(owner)], |row| {
                    row.get(0)
                })
                .map_err(anyhow::Error::from)?)
        })?;
        match self.record() {
            Ok(Some(record)) if record.owner == *owner && record.client_id == self.client_id => {
                if active || record.refreshing {
                    return Ok(json!({ "state": "reconnect", "login": record.account.login, "interrupted": true }));
                }
                let connected = record.pair.is_some_and(|pair| pair.refresh_until > now());
                Ok(json!({ "state": if connected { "connected" } else { "reconnect" }, "login": record.account.login }))
            }
            Ok(_) if active => Ok(json!({ "state": "reconnect", "interrupted": true })),
            Ok(Some(_)) | Err(AppError::App { code: "github_reconnect", .. }) => Ok(json!({ "state": "reconnect" })),
            Ok(None) => Ok(json!({ "state": "disconnected" })),
            Err(e) => Err(e),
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
        let project = owner.project.clone();
        let id = hex::encode(rand::random::<[u8; 16]>());
        {
            let mut slot = self.flow.lock().expect("GitHub state");
            if let Some(existing) =
                Self::flow_for(&mut slot, &owner)?.filter(|flow| !matches!(flow.step, Step::Failed(_)))
            {
                return Ok(existing.view());
            }
            self.set_flow_marker(ctx, &owner.owner, true)?;
            *slot = Some(Flow { id: id.clone(), target: owner, step: Step::Starting });
        }

        let step = match oauth(
            &ctx.app.outbound,
            "https://github.com/login/device/code",
            &[("client_id", &self.client_id), ("scope", "offline_access")],
            TIMEOUT,
        ) {
            Ok(reply) => Code::from_reply(reply).map_or(Step::Failed(Problem::Failed), Step::Waiting),
            Err(OAuthError::Disabled) => Step::Failed(Problem::Disabled),
            Err(OAuthError::Interrupted) => Step::Failed(Problem::Interrupted),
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
        // Only an exchange with an uncertain reply leaves the durable marker.
        // A known challenge awaiting the person's approval stays in memory.
        if !matches!(flow.step, Step::Failed(Problem::Interrupted)) {
            self.set_flow_marker(ctx, &flow.target.owner, false)?;
        }
        Ok(flow.view())
    }

    fn poll(&self, ctx: &ActionCtx, owner: Target, id: &str) -> AppResult<Value> {
        let (device_code, user, deadline, interval) = {
            let mut slot = self.flow.lock().expect("GitHub state");
            let Some(flow) = slot.as_mut().filter(|flow| flow.id == id && flow.target == owner) else {
                return Ok(json!({ "state": "cancelled" }));
            };
            flow.expire();
            match &mut flow.step {
                Step::Waiting(code) if !code.polling && Instant::now() >= code.next_poll => {
                    self.set_flow_marker(ctx, &owner.owner, true)?;
                    code.polling = true;
                    (code.device.clone(), code.user.clone(), code.deadline, code.interval)
                }
                Step::Failed(Problem::Expired) => {
                    self.set_flow_marker(ctx, &owner.owner, false)?;
                    return Ok(flow.view());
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
                    ("client_id", &self.client_id),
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
                    Ok(Record {
                        owner: owner.owner,
                        client_id: self.client_id.clone(),
                        account,
                        pair: Some(pair),
                        refreshing: false,
                    })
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
            Err(OAuthError::Interrupted) => Step::Failed(Problem::Interrupted),
        };
        self.finish(ctx, &owner.project, id, step)
    }

    fn command(&self, ctx: &ActionCtx, owner: Target, cmd: Command) -> AppResult<Value> {
        match cmd {
            Command::Start => return self.start(ctx, owner),
            Command::Poll { id } => return self.poll(ctx, owner, &id),
            _ => {}
        }
        let mut slot = self.flow.lock().expect("GitHub state");
        match cmd {
            Command::Status => {
                if let Some(flow) = Self::flow_for(&mut slot, &owner)? {
                    if matches!(flow.step, Step::Failed(Problem::Expired)) {
                        self.set_flow_marker(ctx, &owner.owner, false)?;
                    }
                    return Ok(flow.view());
                }
            }
            Command::Disconnect => {
                let current = target(ctx, &owner.project)?;
                if current != owner {
                    return Err(AppError::forbidden());
                }
                self.keychain.remove().map_err(keychain_error)?;
                self.set_flow_marker(ctx, &owner.owner, false)?;
                *slot = None;
                return Ok(json!({ "state": "disconnected" }));
            }
            Command::Cancel { id } => {
                if slot.as_ref().is_some_and(|f| f.id == id && f.target == owner) {
                    self.set_flow_marker(ctx, &owner.owner, false)?;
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
            Command::Install => self.open(INSTALL_URL)?,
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
                        if previous.owner == owner.owner
                            && previous.client_id == self.client_id
                            && previous.account.id != record.account.id =>
                    {
                        self.set_flow_marker(ctx, &owner.owner, false)?;
                        flow.step = Step::Failed(Problem::WrongAccount);
                        return Ok(flow.view());
                    }
                    Ok(_) => {}
                    // A broken entry can be removed with Disconnect before retrying.
                    Err(e) => return Err(e),
                }
                self.save(record)?;
                self.set_flow_marker(ctx, &owner.owner, false)?;
                let connected = json!({ "state": "connected", "login": record.account.login });
                *slot = None;
                return Ok(connected);
            }
            Command::Start | Command::Poll { .. } => unreachable!(),
        }
        self.idle(ctx, &owner.owner)
    }

    fn open(&self, url: &'static str) -> AppResult<()> {
        if (self.open_browser)(url) {
            Ok(())
        } else {
            Err(AppError::app("github_browser_failed", "KRNL OS could not open your browser."))
        }
    }

    pub(super) fn with_token<T>(
        &self,
        ctx: &ActionCtx,
        project: &str,
        action: impl FnOnce(&str, &Owner) -> AppResult<T>,
    ) -> AppResult<T> {
        let _serial = self.flow.lock().expect("GitHub state");
        let owner = target(ctx, project)?.owner;
        let mut record =
            self.record()?.filter(|r| r.owner == owner && r.client_id == self.client_id).ok_or_else(reconnect)?;
        let mut pair = record.pair.take().ok_or_else(reconnect)?;
        let at = now();
        if pair.refresh_until <= at {
            return Err(reconnect());
        }
        if pair.access_until <= at.saturating_add(REFRESH_MARGIN) {
            record.refreshing = true;
            self.save(&record)?;
            let swapped = oauth(
                &ctx.app.outbound,
                ENDPOINT,
                &[("client_id", &self.client_id), ("grant_type", "refresh_token"), ("refresh_token", &pair.refresh)],
                TIMEOUT,
            );
            let reply = match swapped {
                Ok(reply) => reply,
                Err(OAuthError::Interrupted) => return Err(reconnect()),
                Err(_) => {
                    record.refreshing = false;
                    self.save(&record)?;
                    return Err(reconnect());
                }
            };
            pair = reply.pair().map_err(|_| reconnect())?;
            let account = read_account(&ctx.app.outbound, &pair.access, TIMEOUT).map_err(|_| reconnect())?;
            record.refreshing = false;
            if account.id != record.account.id || target(ctx, project)?.owner != owner {
                self.save(&record)?;
                return Err(reconnect());
            }
            record.account = account;
            record.pair = Some(pair);
            self.save(&record)?;
            pair = record.pair.take().expect("saved pair");
        }
        let result = action(&pair.access, &owner);
        if matches!(&result, Err(AppError::App { code: "github_reconnect", .. })) {
            self.save(&record)?;
        }
        result
    }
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
    Poll { id: String },
    Open { id: String },
    Confirm { id: String },
    Cancel { id: String },
    Disconnect,
    Install,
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
