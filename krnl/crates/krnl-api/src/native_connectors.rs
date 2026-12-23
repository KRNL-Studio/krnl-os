//! The connectors sidecar on the desktop: `POST /api/native/connectors`, for Settings, Connectors.
//!
//! The desktop shell installs a host (krnl-desktop `connectors`), which keeps the connectors' settings
//! and keys in the OS keychain and runs the sidecar (`packages/connectors`, `krnl-connectors host`) as a
//! supervised child. This route is the page's way to it: the launch token only, the person this core
//! is for only, and nothing that comes back carries a secret. A core with no host installed (the hosted
//! core, `krnl-serve`) answers 404 `not_found`, and the page hides the section.
//!
//! The one thing done here rather than in the host is the sidecar's way into the core: a workspace API
//! key of its own (`keys:createWorkspaceKey`), write access to one project, made when a connector is
//! first set up and again when the project changes or the key was revoked or is near its end. The key
//! goes to the host and the keychain, never to the page, and the key it replaces is revoked. A key near
//! its end is also renewed without a setup (`renew_if_due`), so connectors set up once keep working.
//!
//! Commands run one at a time (`Installed::turn`): two saves at once would each make a key, and the
//! one the host kept second would leave the first live and unrevoked.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use axum::extract::{Request as HttpRequest, State};
use axum::http::StatusCode;
use axum::response::Response;
use krnl_core::{AppError, AppResult, Table};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::access::{live_project, require_member};
use crate::functions::{keys, now_ms, str_of};
use crate::rpc::{ActionCtx, Ctx};
use crate::App;

pub const PATH: &str = "/api/native/connectors";
/// A setup is a few fields and keys. Anything longer is refused unread.
const MAX_BODY: usize = 64 * 1024;
const KEY_NAME: &str = "Connectors";
/// A workspace key lasts a year at most (keys.rs `KEY_MAX_DAYS`).
const KEY_DAYS: f64 = 365.0;
/// A key with less than this left is replaced at the next setup.
const RENEW_WITHIN_MS: f64 = 30.0 * 24.0 * 60.0 * 60_000.0;

/// What the page asks. Not `Debug`: a setup carries the keys a person typed.
#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase")]
pub enum Command {
    Status,
    #[serde(rename_all = "camelCase")]
    Save {
        workspace_id: String,
        project_id: String,
        connector: String,
        enabled: bool,
        #[serde(default)]
        config: Value,
        /// Only the keys typed this time. One left out keeps what the keychain has.
        #[serde(default)]
        secrets: BTreeMap<String, String>,
    },
    Enable {
        connector: String,
        enabled: bool,
    },
    Sync {
        #[serde(default)]
        connector: Option<String>,
    },
    Remove {
        connector: String,
    },
    /// Downloads Node.js for connectors again, after a download that failed.
    InstallNode,
}

/// The sidecar's workspace key as the host holds it: which key, never the key.
#[derive(Clone, Debug, PartialEq)]
pub struct Held {
    pub workspace_id: String,
    pub project_id: String,
    pub key_id: String,
}

/// A workspace key made for the sidecar. Not `Debug`.
pub struct Credential {
    pub key_id: String,
    pub key: String,
    pub expires_at: f64,
}

/// A connector set up from the page, checked by the host before it keeps it.
pub struct Setup {
    pub workspace_id: String,
    pub project_id: String,
    /// The project's name, for the page to show.
    pub project_name: String,
    pub connector: String,
    pub enabled: bool,
    pub config: Value,
    pub secrets: BTreeMap<String, String>,
    /// A new workspace key, when the one held cannot be used for this setup.
    pub credential: Option<Credential>,
}

pub enum HostRequest {
    Status,
    Save(Setup),
    /// A new workspace key for the workspace and project held, whose key nears its end. The host
    /// answers with the key it replaced as `release`.
    Renew(Credential),
    Enable {
        connector: String,
        enabled: bool,
    },
    Sync {
        connector: Option<String>,
    },
    Remove {
        connector: String,
    },
    /// Downloads Node.js for connectors again, after a download that failed.
    InstallNode,
}

/// What the host answers: the page's reply, and a workspace key it no longer uses, to revoke.
pub struct HostReply {
    pub value: Value,
    pub release: Option<String>,
}

impl From<Value> for HostReply {
    fn from(value: Value) -> Self {
        HostReply { value, release: None }
    }
}

/// An error the page shows as it is: its message names fields, never values.
#[derive(Debug)]
pub struct HostError {
    pub code: &'static str,
    pub message: String,
}

impl HostError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        HostError { code, message: message.into() }
    }
}

pub type HostFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, HostError>> + Send + 'a>>;

/// The desktop's side: the keychain and the sidecar.
pub trait ConnectorsHost: Send + Sync + 'static {
    /// The workspace key the sidecar holds now, if any.
    fn held(&self) -> HostFuture<'_, Option<Held>>;
    fn handle(&self, request: HostRequest) -> HostFuture<'_, HostReply>;
}

/// The installed host, and the lock each command holds from its first look to its last write.
#[derive(Clone)]
pub(crate) struct Installed {
    host: Arc<dyn ConnectorsHost>,
    turn: Arc<tokio::sync::Mutex<()>>,
}

impl App {
    /// Serve Settings, Connectors from `host`. Only the desktop shell calls this, before serving.
    pub fn install_connectors(&mut self, host: Arc<dyn ConnectorsHost>) {
        self.connectors = Some(Installed { host, turn: Arc::default() });
    }
}

/// When a workspace key ends (its `scope.expiresAt`), or 0 if it says nothing.
fn key_ends(key: &krnl_store::Doc) -> f64 {
    key.get("scope").and_then(|s| s.get("expiresAt")).and_then(Value::as_f64).unwrap_or(0.0)
}

/// The person this core is for, and nobody else: the local identity, signed in.
fn local_person(ctx: &Ctx, r: &krnl_store::Read) -> AppResult<()> {
    if ctx.identity.token_identifier != format!("local|{}", ctx.app.store.device()) {
        return Err(AppError::forbidden());
    }
    ctx.user(r)?.ok_or(AppError::Unauthenticated)?;
    Ok(())
}

/// Checks the setup's workspace and project, and makes a workspace key when the one held will not do.
fn prepare(
    ctx: &ActionCtx,
    held: Option<&Held>,
    workspace_id: &str,
    project_id: &str,
) -> AppResult<(String, Option<Credential>)> {
    if !krnl_core::id::is_id_of(workspace_id, Table::Workspaces)
        || !krnl_core::id::is_id_of(project_id, Table::Projects)
    {
        return Err(AppError::app("bad_request", "Choose a workspace and a project."));
    }
    ctx.mutation(|ctx, w| {
        local_person(ctx, w)?;
        let me = require_member(ctx, w, workspace_id)?;
        if str_of(&me, "role") != "owner" {
            return Err(AppError::app("forbidden", "Only an owner of this workspace can set up connectors."));
        }
        let project = live_project(w, project_id)?
            .filter(|p| str_of(p, "workspaceId") == workspace_id)
            .ok_or_else(|| AppError::app("bad_request", "That project is not in this workspace."))?;
        let project_name = str_of(&project, "name").to_owned();
        let usable = held.filter(|h| h.workspace_id == workspace_id && h.project_id == project_id).is_some_and(|h| {
            w.get(Table::ApiKeys, &h.key_id).ok().flatten().is_some_and(|k| {
                str_of(&k, "workspaceId") == workspace_id
                    && k.get("revoked") != Some(&Value::Bool(true))
                    && key_ends(&k) - now_ms() > RENEW_WITHIN_MS
            })
        });
        if usable {
            return Ok((project_name, None));
        }
        // An agent keeps its name after its key is revoked, so a later key takes the next free name.
        for n in 1..=20 {
            let name = if n == 1 { KEY_NAME.to_owned() } else { format!("{KEY_NAME} {n}") };
            let args = json!({
                "workspaceId": workspace_id, "name": name, "projectIds": [project_id], "level": "write", "days": KEY_DAYS,
            });
            match keys::create_workspace_key(ctx, w, args) {
                Ok(made) => {
                    let credential = Credential {
                        key_id: str_of_value(&made, "id"),
                        key: str_of_value(&made, "key"),
                        expires_at: now_ms() + KEY_DAYS * 24.0 * 60.0 * 60_000.0,
                    };
                    return Ok((project_name, Some(credential)));
                }
                Err(AppError::App { code: "conflict", .. }) => continue,
                Err(e) => return Err(e),
            }
        }
        Err(AppError::app("conflict", "Every name for the connectors' agent is taken. Rename an agent called Connectors."))
    })
}

fn str_of_value(v: &Value, field: &str) -> String {
    v.get(field).and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// Revokes a workspace key the sidecar no longer uses. Best effort: a key already gone is fine.
fn release(ctx: &ActionCtx, key_id: &str) -> AppResult<()> {
    let result = ctx.mutation(|ctx, w| {
        let Some(key) = w.get(Table::ApiKeys, key_id)? else { return Ok(()) };
        keys::disconnect_key(ctx, w, &key)
    });
    if let Err(error) = result {
        tracing::warn!(%error, "could not revoke the connectors' old workspace key");
    }
    Ok(())
}

/// Runs `f` on a blocking thread, as the local person.
async fn blocking<T: Send + 'static>(
    app: &Arc<App>,
    f: impl FnOnce(&ActionCtx) -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    let app = app.clone();
    tokio::task::spawn_blocking(move || f(&ActionCtx::new(&app, Some(&app.identity))))
        .await
        .unwrap_or_else(|_| Err(AppError::app("connectors_failed", "Connectors could not answer. Try again.")))
}

fn host_error(e: HostError) -> AppError {
    AppError::app(e.code, e.message)
}

/// Whether the held key is live and ends within `RENEW_WITHIN_MS`. A key a person revoked stays
/// revoked: only a setup makes another.
fn ending(r: &krnl_store::Read, held: &Held) -> AppResult<bool> {
    let Some(key) = r.get(Table::ApiKeys, &held.key_id)? else { return Ok(false) };
    Ok(str_of(&key, "workspaceId") == held.workspace_id
        && key.get("revoked") != Some(&Value::Bool(true))
        && key_ends(&key) - now_ms() <= RENEW_WITHIN_MS)
}

/// Gives the host a new key for the same workspace and project when the held one nears its end, and
/// revokes whichever key is left unused. The caller holds `Installed::turn`.
async fn renew(app: &Arc<App>, host: &dyn ConnectorsHost) -> AppResult<()> {
    let Some(held) = host.held().await.map_err(host_error)? else { return Ok(()) };
    let kept = held.clone();
    if !blocking(app, move |ctx| ctx.query(|_, r| ending(r, &kept))).await? {
        return Ok(());
    }
    let (_, credential) =
        blocking(app, move |ctx| prepare(ctx, Some(&held), &held.workspace_id, &held.project_id)).await?;
    let Some(credential) = credential else { return Ok(()) };
    let made = credential.key_id.clone();
    match host.handle(HostRequest::Renew(credential)).await {
        Ok(reply) => {
            if let Some(old) = reply.release.filter(|old| *old != made) {
                blocking(app, move |ctx| release(ctx, &old)).await?;
            }
            Ok(())
        }
        Err(e) => {
            blocking(app, move |ctx| release(ctx, &made)).await?;
            Err(host_error(e))
        }
    }
}

/// Renews the sidecar's workspace key once it is within `RENEW_WITHIN_MS` of its end. The desktop calls
/// this when it starts and twice a day after, so connectors keep working past the key's year.
pub async fn renew_if_due(app: &Arc<App>) {
    let Some(installed) = app.connectors.clone() else { return };
    let _turn = installed.turn.lock().await;
    if let Err(error) = renew(app, &*installed.host).await {
        tracing::warn!(%error, "could not renew the connectors' workspace key");
    }
}

async fn run(app: Arc<App>, installed: Installed, command: Command) -> Result<Value, AppError> {
    // Every command is the local person's own.
    blocking(&app, |ctx| ctx.query(local_person)).await?;
    // One command at a time, from reading what the host holds to revoking what it let go.
    let _turn = installed.turn.lock().await;
    let host = installed.host.clone();
    let request = match command {
        Command::Status => {
            // A key near its end is renewed while the page looks. A failure leaves the old key in use.
            if let Err(error) = renew(&app, &*host).await {
                tracing::warn!(%error, "could not renew the connectors' workspace key");
            }
            HostRequest::Status
        }
        Command::Enable { connector, enabled } => HostRequest::Enable { connector, enabled },
        Command::Sync { connector } => HostRequest::Sync { connector },
        Command::Remove { connector } => HostRequest::Remove { connector },
        Command::InstallNode => HostRequest::InstallNode,
        Command::Save { workspace_id, project_id, connector, enabled, config, secrets } => {
            let held = host.held().await.map_err(host_error)?;
            let (ws, pj, kept) = (workspace_id.clone(), project_id.clone(), held.clone());
            let (project_name, credential) = blocking(&app, move |ctx| prepare(ctx, kept.as_ref(), &ws, &pj)).await?;
            let made = credential.as_ref().map(|c| c.key_id.clone());
            let setup =
                Setup { workspace_id, project_id, project_name, connector, enabled, config, secrets, credential };
            let reply = host.handle(HostRequest::Save(setup)).await;
            // The key made for a setup the host refused is never used: revoke it. The one a new key
            // replaced is revoked once the host keeps the new one.
            let revoke = match (&reply, made) {
                (Err(_), Some(made)) => Some(made),
                (Ok(_), Some(_)) => held.map(|h| h.key_id),
                _ => None,
            };
            if let Some(key_id) = revoke {
                blocking(&app, move |ctx| release(ctx, &key_id)).await?;
            }
            return reply.map(|r| r.value).map_err(host_error);
        }
    };
    let reply = host.handle(request).await.map_err(host_error)?;
    if let Some(key_id) = reply.release {
        blocking(&app, move |ctx| release(ctx, &key_id)).await?;
    }
    Ok(reply.value)
}

pub(crate) async fn handle(State(app): State<Arc<App>>, request: HttpRequest) -> Response {
    let Some(installed) = app.connectors.clone() else { return crate::no_route() };
    let headers = request.headers();
    if !crate::authorized(&app, headers) || headers.contains_key(crate::PERSON) {
        return answer(Err(AppError::Unauthenticated));
    }
    let command = axum::body::to_bytes(request.into_body(), MAX_BODY)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Command>(&bytes).ok());
    let Some(command) = command else {
        return answer(Err(AppError::app("bad_request", "Invalid connectors request.")));
    };
    // Never log a request here: a setup carries keys.
    answer(run(app, installed, command).await)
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
                _ => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "connectors_failed",
                    "Connectors could not answer. Try again.".into(),
                ),
            };
            crate::json_answer(status, json!({ "error": { "code": code, "message": message } }))
        }
    }
}

#[cfg(test)]
mod tests;
