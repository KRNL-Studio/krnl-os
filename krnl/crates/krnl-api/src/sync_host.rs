//! Application boundary for the signed v2 profile. Inactive profiles never open a sync endpoint.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Deref;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};

use anyhow::{ensure, Context, Result};
use iroh::{EndpointAddr, EndpointId};
use krnl_core::sync_types::{Change, Feature, Field, Place, Scope, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::{
    Body, Control, ControlFeature, ControlPlace, ControlRecord, Hash32, PolicyAddress, Role, ScopeRight, SignedEntry,
    State,
};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::{Action, AuthorityPin};
use krnl_store::{Doc, Read, Scopes, Store, Write};
use krnl_sync::net::framing::V2Admission;
use krnl_sync::net::{framing::CommandDialler, Net, V2Node};
use krnl_sync::profile::welcome_v2::Onboarding;
use krnl_sync::profile::{now_ms, CaptureSnapshot, Profile, ProfilePolicy, PullProgress, V2Profile};
use krnl_sync::scope::v2_address;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::functions::{database_computed, database_shared, doc_content, doc_move_in, github, knowledge};
use crate::rpc::Ctx;
use crate::{scheduler, sync_authority, App, Identity};

pub(crate) mod admission;
mod bulk_roles;
mod member_access;
pub(crate) mod membership_projection;
mod removal;
pub(crate) use policy_commands::account::{due as run_shared_account_due, AccountRequest, JOB as SHARED_ACCOUNT_JOB};
pub(crate) use policy_commands::agent::{change_agent_member_policy, shared_agent_policy};
pub(crate) use policy_commands::agent_merge::{merge as run_agent_merge, JOB as AGENT_MERGE_JOB};
pub(crate) use removal::agent::remove_agent_member;

const DIRTY_PAGE: u32 = 128;
const CAPTURE_PROJECTION: &str = "sync:capture-projection/2";
const PENDING_CHANGE: &str = "sync:pending-member-change/2";
const ROLE_PATH: &str = "members:setRole";
const ACCESS_PATH: &str = "members:setAccess";
const IMPORT_PATH: &str = "knowledge:importDocument";
const RELEASE_PATH: &str = "runs:release";
const RELEASE_DEVICE_PATH: &str = "runs:releaseDevice";
const SCOPED_LEVELS: [(ControlFeature, &str); 4] = [
    (ControlFeature::Boards, "boards"),
    (ControlFeature::Chat, "chat"),
    (ControlFeature::Docs, "docs"),
    (ControlFeature::Issues, "issues"),
];

#[derive(Default, Serialize, Deserialize)]
struct MemberChange {
    entries: Vec<SignedEntry>,
    keys: Vec<Scope>,
}

/// The one app-store owner for the selected profile mode.
pub struct AppStore(StoreOwner);

enum StoreOwner {
    Standalone(Box<Store>),
    Shared { profile: Arc<Profile>, sync_dir: PathBuf },
}

impl AppStore {
    pub(crate) fn standalone(store: Store) -> Self {
        Self(StoreOwner::Standalone(Box::new(store)))
    }

    pub(crate) fn profile(profile: Arc<Profile>, sync_dir: PathBuf) -> Self {
        Self(StoreOwner::Shared { profile, sync_dir })
    }
}

impl Deref for AppStore {
    type Target = Store;

    fn deref(&self) -> &Store {
        match &self.0 {
            StoreOwner::Standalone(store) => store,
            StoreOwner::Shared { profile, .. } => &profile.store,
        }
    }
}

#[derive(Default)]
pub(crate) struct Slot(Mutex<Weak<SyncHost>>);

/// Prepared application profile. The lifecycle owner keeps this handle while the profile is open.
/// Preparation installs the signed precommit check before the shell allows shared writes.
pub struct SyncHost {
    app: Weak<App>,
    profile: Arc<Profile>,
    sync_dir: PathBuf,
    sync: Arc<V2Profile>,
    policy: Arc<Policy>,
    node: tokio::sync::Mutex<Option<V2Node>>,
    command_dialler: Mutex<Option<CommandDialler>>,
    membership: Mutex<()>,
    account_requests: tokio::sync::Mutex<()>,
    sealing: Mutex<()>,
    attachment_transfer: Arc<tokio::sync::Semaphore>,
    #[cfg(not(any(test, feature = "test-identities")))]
    attachment_manifests: Arc<tokio::sync::Semaphore>,
    command_peers: Mutex<BTreeMap<EndpointId, EndpointAddr>>,
    hosted_backup_allowed: bool,
}

impl SyncHost {
    #[cfg(test)]
    pub(crate) async fn hold_endpoint(&self) -> impl Drop + '_ {
        self.node.lock().await
    }

    /// Install the application policy on the profile built with `App::with_sync`.
    /// Prepare before enrollment or recovery. Preparing alone binds no network socket.
    pub fn prepare(app: &Arc<App>) -> Result<Arc<Self>> {
        Self::prepare_with_hosted_backup(app, true)
    }

    pub(crate) fn prepare_with_hosted_backup(app: &Arc<App>, hosted_backup_allowed: bool) -> Result<Arc<Self>> {
        let mut slot = app.sync.0.lock().unwrap();
        ensure!(slot.upgrade().is_none(), "this App already has a sync profile");
        let StoreOwner::Shared { profile, sync_dir } = &app.store.0 else {
            anyhow::bail!("sync is disabled for this App")
        };
        let profile = profile.clone();
        let policy = Arc::new(Policy {
            app: Arc::downgrade(app),
            profile: Arc::downgrade(&profile),
            pending: Mutex::new(Publication::default()),
            attachment_hashes: Mutex::default(),
        });
        let sync = Arc::new(V2Profile::new(profile.clone(), policy.clone()));
        let host = Arc::new(Self {
            app: Arc::downgrade(app),
            profile,
            sync_dir: sync_dir.clone(),
            sync,
            policy,
            node: Default::default(),
            command_dialler: Default::default(),
            membership: Default::default(),
            account_requests: Default::default(),
            sealing: Default::default(),
            attachment_transfer: Arc::new(tokio::sync::Semaphore::new(1)),
            #[cfg(not(any(test, feature = "test-identities")))]
            attachment_manifests: Arc::new(tokio::sync::Semaphore::new(1)),
            command_peers: Default::default(),
            hosted_backup_allowed,
        });
        *slot = Arc::downgrade(&host);
        drop(slot);
        backup_authority::install(&host);
        membership_projection::recover_terminal(&host)?;
        Ok(host)
    }

    /// Identity and membership primitives for the lifecycle owner's enrollment flow.
    pub fn profile(&self) -> &Profile {
        &self.profile
    }

    /// Baseline and onboarding primitives for the lifecycle owner's enrollment flow.
    pub fn enrollment(&self) -> &V2Profile {
        &self.sync
    }

    /// Start the enrolled profile's service with the shell's authenticated join/pair handler.
    /// Call before exposing the API for an enrolled profile. The shell owns peer scheduling and
    /// retries using `pull_next`, and awaits `stop` before releasing its profile lock.
    pub async fn start(self: &Arc<Self>, net: Net, admission: Arc<dyn V2Admission>) -> Result<EndpointAddr> {
        let mut node = self.node.lock().await;
        if let Some(node) = node.as_ref() {
            return Ok(node.addr());
        }
        let host = self.clone();
        tokio::task::spawn_blocking(move || {
            let status = host.sync.recover()?;
            ensure!(matches!(status, Onboarding::Active | Onboarding::CatchingUp), "profile is not enrolled for sync");
            host.policy.publish(Scopes::default())?;
            if status == Onboarding::Active {
                let app = host.app.upgrade().context("sync App has closed")?;
                let _membership = host.membership.lock().unwrap();
                host.finish_member_change(&app)?;
                if let Err(error) = host.resume_authority_handoffs(&app) {
                    tracing::warn!(%error, "pending authority handoff will need to be resumed");
                }
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        let started = self.sync.start(net, admission).await?;
        let address = started.addr();
        *self.command_dialler.lock().unwrap() = Some(started.command_dialler());
        *node = Some(started);
        Ok(address)
    }

    /// Complete shutdown of the hosted transport. The profile remains available for local recovery.
    pub async fn stop(&self) -> Result<()> {
        let mut node = self.node.lock().await;
        *self.command_dialler.lock().unwrap() = None;
        if let Some(node) = node.take() {
            node.shutdown().await?;
        }
        Ok(())
    }

    /// Pull one bounded signed round. The service validates the presented endpoint against the
    /// current membership graph. The shell serializes its retry scheduling and supplies addresses.
    pub async fn pull_next(self: &Arc<Self>, peer: EndpointAddr) -> Result<PullProgress> {
        let node = self.node.lock().await;
        let progress = self.sync.pull_next(node.as_ref().context("sync transport is stopped")?, peer.clone()).await?;
        self.command_peers.lock().unwrap().insert(peer.id, peer);
        let host = self.clone();
        tokio::task::spawn_blocking(move || host.policy.publish(Scopes::default())).await??;
        Ok(progress)
    }

    /// Seal one complete application transaction. Repeat until it returns None, using the
    /// shell's usual scheduler budget. A transient failure leaves a durable scan checkpoint.
    pub fn seal_next(&self) -> Result<Option<usize>> {
        let _sealing = self.sealing.lock().unwrap();
        let settled = match self.settle_next_issue_number_page() {
            Ok(settled) => settled,
            Err(error) => {
                tracing::warn!("issue number settlement remains pending: {error:#}");
                false
            }
        };
        let sealed = self.sync.seal_outbox()?;
        #[cfg(not(any(test, feature = "test-identities")))]
        if self.queue_attachment_manifests() {
            return Ok(sealed.or(settled.then_some(0)));
        }
        let attachments = match self.publish_local_attachments() {
            Ok(remaining) => remaining,
            Err(error) => {
                tracing::warn!("attachment manifests remain pending: {error:#}");
                false
            }
        };
        Ok(sealed.or((attachments || settled).then_some(0)))
    }

    fn finish_member_change(&self, app: &App) -> Result<()> {
        let pending = app.store.read(|r| {
            Ok(r.conn()
                .query_row("select value from meta where key = ?1", [PENDING_CHANGE], |row| row.get::<_, String>(0))
                .optional()?)
        })?;
        if let Some(pending) = pending {
            let pending: MemberChange = serde_json::from_str(&pending)?;
            self.sync.retain_controls(&pending.entries)?;
            for scope in &pending.keys {
                self.sync.publish_keys(scope)?;
            }
            self.policy.publish(Scopes::default())?;
            app.store.write(|w| {
                w.conn().execute("delete from meta where key = ?1", [PENDING_CHANGE])?;
                Ok(())
            })?;
        }
        self.finish_removal_batch(app)?;
        self.finish_policy_change(app)
    }

    /// Execute one typed authority RPC from the endpoint authenticated by the peer transport.
    /// The adapter must pass the connection's TLS peer ID, never an ID from the request body.
    /// The signed graph resolves the caller and the pin, and current API rights gate replay too.
    pub fn authority_rpc(
        &self,
        peer: EndpointId,
        request_id: [u8; 16],
        epoch: u64,
        command: AuthorityCommand,
    ) -> AppResult<serde_json::Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let local = self.profile.device.id().0 .0;
        let committed = self
            .with_native_authority(|state| {
                let (pin, workspace) = authority(state)?;
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (principal, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
                let address = PolicyAddress {
                    place: ControlPlace::Project(command.project().to_owned()),
                    feature: ControlFeature::Workspace,
                };
                let policy = state.controls.policies.get(&address).ok_or_else(AppError::forbidden)?;
                ensure!(
                    state.scope_right(&device.card.device, &address, policy.epoch) == Some(ScopeRight::Edit),
                    AppError::forbidden()
                );
                let identity = Identity {
                    token_identifier: format!("sync-peer|{}", hex::encode(device.card.device.0 .0)),
                    name: String::new(),
                    email: String::new(),
                };
                let ctx = Ctx::new(&app, &identity);
                let command = command.into_github();
                let resource = command.resource(workspace)?;
                let parameters = serde_json::to_value(&command)?;
                sync_authority::execute(
                    &app.store,
                    local,
                    sync_authority::Request {
                        workspace: pin.workspace,
                        epoch,
                        id: request_id,
                        resource: &resource,
                        action: Action::Control,
                        parameters: &parameters,
                    },
                    |read, _| {
                        ensure!(
                            read.get(Table::Users, user)?
                                .is_some_and(|row| { !crate::functions::js::truthy(row.get("deletion")) }),
                            AppError::Unauthenticated
                        );
                        Ok(sync_authority::Authorized { pin, claimant: device.card.device.0 .0 })
                    },
                    |read, _, _| {
                        let member = peer_member(read, workspace, user)?;
                        ensure!(member.get("role") == Some(&json!(role_name(role))), AppError::Unauthenticated);
                        command.authorize(&ctx, read, workspace, Some(&member))?;
                        Ok(())
                    },
                    |write, _| {
                        let member = peer_member(write, workspace, user)?;
                        Ok(command.apply(&ctx, write, workspace, Some(&member), &[])?)
                    },
                )
            })
            .map_err(|error| match error.downcast::<AppError>() {
                Ok(error) => error,
                Err(error) => {
                    tracing::warn!("sync authority refused command: {error:#}");
                    authority_unavailable()
                }
            })?;
        scheduler::announce(&app, &committed.writes);
        Ok(committed.receipt.reply.result)
    }
}

// Use the hosted RPC path only after an established profile has installed its app baseline.
pub(crate) fn is_hosted(app: &App, read: &Read) -> AppResult<bool> {
    Ok(matches!(app.store.0, StoreOwner::Shared { .. }) && doc_content::active_sync_manifest(read)?.is_some())
}

pub(crate) fn move_document(ctx: &Ctx, w: &Write, args: Value) -> AppResult<Value> {
    if !is_hosted(ctx.app, w)? {
        return crate::functions::standalone_document_move(ctx, w, args);
    }
    let host = ctx.app.sync.0.lock().unwrap().upgrade().ok_or_else(authority_unavailable)?;
    let manifest = doc_content::active_sync_manifest(w)?.ok_or_else(authority_unavailable)?;
    let snapshot = host.profile.current_capture().ok_or_else(authority_unavailable)?;
    host.policy.check_capture_projection(w, snapshot.projection())?;
    let state = snapshot.state();
    ensure_app(state.waiting.is_empty(), authority_unavailable())?;
    let (principal, user) = state.shared_principal(&host.profile.device.id()).ok_or(AppError::Unauthenticated)?;
    ensure_app(
        state.member(&principal).is_some()
            && ctx.user(w)?.as_ref().and_then(|row| row.get("_id")).and_then(Value::as_str) == Some(user),
        AppError::Unauthenticated,
    )?;
    let checked = std::cell::RefCell::new(Vec::<Scope>::with_capacity(2));
    knowledge::move_in_signed_scope(ctx, w, args, &|place| {
        let scope = doc_scope(w, state, &manifest.workspace, place)?;
        let mut checked = checked.borrow_mut();
        // The leaf resolves origin and destination before it mutates either audience.
        if checked.len() == 1 && checked[0] != scope {
            return Err(knowledge_moves::MovePlan::refusal(checked[0].clone(), scope));
        }
        if checked.len() < 2 {
            checked.push(scope.clone());
        }
        Ok(scope)
    })
}

fn ensure_app(condition: bool, error: AppError) -> AppResult<()> {
    if condition {
        Ok(())
    } else {
        Err(error)
    }
}

fn signed_state(profile: &Profile, workspace: &TypedRowId) -> Result<State> {
    let entries = profile.entries()?;
    let mut roots = BTreeSet::new();
    for signed in &entries {
        let Ok(entry) = signed.open() else { continue };
        if let Some(control) = entry.control {
            if matches!(control.change, Control::Bootstrap(pin) if pin.workspace_row == workspace.id()) {
                roots.extend(entry.workspace);
            }
        }
    }
    ensure!(roots.len() == 1, "expected one signed workspace bootstrap");
    let state = krnl_identity::replay(&roots.pop_first().expect("one root"), &entries)?;
    ensure!(
        state.controls.bootstrap.as_ref().is_some_and(|pin| pin.workspace_row == workspace.id()),
        "signed scope policy is not ready"
    );
    Ok(state)
}

fn doc_scope(read: &Read, state: &State, workspace: &TypedRowId, location: &crate::access::Place) -> AppResult<Scope> {
    feature_scope(read, state, workspace, location, Feature::Docs)
}

fn feature_scope(
    read: &Read,
    state: &State,
    workspace: &TypedRowId,
    location: &crate::access::Place,
    feature: Feature,
) -> AppResult<Scope> {
    let controls = state.shared_controls().ok_or_else(authority_unavailable)?;
    let project = location.project_id.as_ref().map(|id| TypedRowId::new(Table::Projects, id.clone())).transpose()?;
    let mut place = project.map_or(Place::Workspace, Place::Project);
    let mut restricted = None;
    let mut next = location.folder_id.clone();
    for _ in 0..32 {
        let Some(id) = next else { break };
        let folder = TypedRowId::new(Table::Folders, id)?;
        let row = read.get(Table::Folders, folder.id())?.ok_or_else(authority_unavailable)?;
        ensure_app(
            row.get("workspaceId").and_then(Value::as_str) == Some(workspace.id())
                && row.get("projectId").and_then(Value::as_str) == location.project_id.as_deref()
                && location.project_id.is_some(),
            AppError::forbidden(),
        )?;
        next = row.get("parentId").and_then(Value::as_str).map(str::to_owned);
        if restricted.is_none()
            && (row.get("restrictedTo").is_some_and(|value| !value.is_null())
                || controls.policies.keys().any(|address| {
                    matches!(
                        &address.place, ControlPlace::RestrictedFolder(id) if id == folder.id()
                    )
                }))
        {
            restricted = Some(Place::RestrictedFolder(folder));
        }
    }
    ensure_app(next.is_none(), AppError::forbidden())?;
    if let Some(restricted) = restricted {
        place = restricted;
    }
    let mut scope = Scope { workspace: workspace.clone(), place, feature, epoch: 1 };
    scope.epoch = controls.policies.get(&v2_address(&scope)).ok_or_else(authority_unavailable)?.epoch;
    Ok(scope)
}

pub(crate) async fn dispatch_rpc(app: Arc<App>, caller: Identity, body: Value) -> Value {
    let calls = crate::rpc::calls_of(&body);
    let is_signed_call = |call: &Value| {
        matches!(
            (call["kind"].as_str(), call["path"].as_str()),
            (
                Some("mutation"),
                Some(
                    removal::PATH
                        | removal::batch::PATH
                        | RELEASE_PATH
                        | RELEASE_DEVICE_PATH
                        | knowledge_moves::MOVE_PATH
                        | places::PATH
                        | release_feeds::SET_PATH
                )
            ) | (
                Some("action"),
                Some(
                    IMPORT_PATH
                        | github_import::IMPORT_PATH
                        | github_link::LINK_PATH
                        | release_links::LINK
                        | release_links::UNLINK
                )
            )
        ) || call["kind"] == "mutation"
            && call["path"].as_str().is_some_and(|path| {
                policy_commands::PolicyIntent::of(path).is_some()
                    || AccountRequest::from_path(path).is_some()
                    || crate::functions::QueueIntent::from_path(path).is_some()
            })
            || release_feeds::is_project_purge(call)
            || runner_move::is_host_move(call)
    };
    if !calls.iter().any(is_signed_call) {
        return crate::rpc::handle_as(app, caller, body).await;
    }
    let host = app.sync.0.lock().unwrap().upgrade();
    let shared = app.store.read(|read| Ok(is_hosted(&app, read)?)).unwrap_or(false);
    let Some(host) = host.filter(|_| shared) else {
        return crate::rpc::handle_as(app, caller, body).await;
    };

    let mut signed = Vec::new();
    let mut normal = Vec::new();
    for (index, call) in calls.into_iter().enumerate() {
        if is_signed_call(&call) {
            signed.push((index, call));
        } else {
            normal.push((index, call));
        }
    }
    let mut results = vec![Value::Null; signed.len() + normal.len()];
    let remaining = json!({"calls": normal.iter().map(|(_, call)| call).collect::<Vec<_>>()});
    let answers = crate::rpc::handle_as(app, caller.clone(), remaining).await;
    if let Some(answers) = answers["results"].as_array() {
        for ((index, _), answer) in normal.into_iter().zip(answers) {
            results[index] = answer.clone();
        }
    }
    for (index, call) in signed {
        let op = match call.get("opId") {
            None => None,
            Some(Value::String(op)) if policy_commands::valid_op_id(op) => Some(op.clone()),
            Some(_) => {
                results[index] = json!({"status": "error", "errorMessage": "Bad call"});
                continue;
            }
        };
        let host = host.clone();
        let caller = caller.clone();
        let path = call["path"].as_str().expect("selected signed call").to_owned();
        if path == knowledge_moves::MOVE_PATH {
            results[index] = host.move_from_rpc(caller, call, op.as_deref()).await;
            continue;
        }
        let args = call.get("args").cloned().unwrap_or_else(|| json!({}));
        if let Some(intent) = AccountRequest::from_path(&path) {
            results[index] = host
                .account_request(caller, intent, op.as_deref(), args)
                .await
                .unwrap_or_else(|error| error.to_result());
            continue;
        }
        if matches!(path.as_str(), removal::PATH | removal::batch::PATH) {
            results[index] = match tokio::task::spawn_blocking(move || {
                if path == removal::batch::PATH {
                    host.remove_shared_members(&caller, args, op.as_deref())
                } else {
                    host.remove_shared_member(&caller, args, op.as_deref())
                }
            })
            .await
            {
                Ok(Ok(value)) => json!({"status":"success", "value":value, "writes":[]}),
                Ok(Err(error)) => error.to_result(),
                Err(error) => AppError::Internal(error.into()).to_result(),
            };
            continue;
        }
        let command = match path.as_str() {
            IMPORT_PATH => Some(authority_transport::Command::Import { args: args.clone() }),
            github_import::IMPORT_PATH => Some(authority_transport::Command::GithubImport { args: args.clone() }),
            github_link::LINK_PATH => Some(authority_transport::Command::GithubLink { args: args.clone() }),
            release_links::LINK | release_links::UNLINK => Some(authority_transport::Command::ReleaseLink {
                args: args.clone(),
                unlink: path == release_links::UNLINK,
            }),
            release_feeds::SET_PATH => Some(authority_transport::Command::ReleaseProject {
                operation: release_feeds::Operation::SetFeed,
                args: args.clone(),
            }),
            release_feeds::PURGE_PATH => Some(authority_transport::Command::ReleaseProject {
                operation: release_feeds::Operation::PurgeProject,
                args: args.clone(),
            }),
            RELEASE_PATH | RELEASE_DEVICE_PATH => {
                Some(authority_transport::Command::Release { args: args.clone(), all: path == RELEASE_DEVICE_PATH })
            }
            places::PATH => Some(authority_transport::Command::CreateProject { args: args.clone() }),
            runner_move::PATH => Some(authority_transport::Command::RunnerHostMove { args: args.clone() }),
            path => match policy_commands::PolicyIntent::of(path) {
                Some(intent) => Some(authority_transport::Command::Policy { intent, op: op.clone(), args }),
                None => crate::functions::QueueIntent::from_path(path)
                    .map(|intent| authority_transport::Command::Queue { args, intent }),
            },
        }
        .expect("registered signed call");
        let legacy_host_move = match &command {
            authority_transport::Command::RunnerHostMove { args } => {
                args["authority"]["requestId"].as_str().map(|id| format!("runner-host-move/1/{id}"))
            }
            _ => None,
        };
        let release_operation = match &command {
            authority_transport::Command::ReleaseLink { args, unlink: true } => match args.get("operationId") {
                None => None,
                Some(Value::String(id))
                    if policy_commands::valid_op_id(id) && op.as_ref().is_none_or(|old| old == id) =>
                {
                    Some(id.as_str())
                }
                _ => {
                    results[index] = AppError::BadArgs("Invalid release operation ID".into()).to_result();
                    continue;
                }
            },
            _ => None,
        };
        let request =
            op.as_deref().or(release_operation).or(legacy_host_move.as_deref()).map_or_else(rand::random, |op| {
                krnl_identity::Hash32::of(op.as_bytes()).0[..16].try_into().expect("16-byte request ID")
            });
        results[index] = host.forward_command(caller, command, request).await.unwrap_or_else(|error| error.to_result());
    }
    json!({"results": results, "receipts": true})
}

fn member_receipt(read: &Read, owner: &str, op: &str, expected: &str) -> Result<bool> {
    let path = read
        .conn()
        .query_row("select path from receipts where owner = ?1 and op_id = ?2", (owner, op), |row| {
            row.get::<_, String>(0)
        })
        .optional()?;
    if let Some(path) = path {
        ensure!(
            path == expected,
            AppError::app("bad_request", "This operation id was already used for a different change.")
        );
        Ok(true)
    } else {
        Ok(false)
    }
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::Owner => "owner",
        Role::Admin => "admin",
        Role::Member => "member",
        Role::Guest => "guest",
    }
}

fn project_grants(w: &Write, state: &State, workspace: &str, member: &str, user: krnl_identity::UserId) -> Result<()> {
    let mut levels = BTreeMap::<&str, Doc>::new();
    let device = state
        .devices
        .values()
        .find(|device| device.card.user == user && state.live_device(&device.card.device).is_some());
    for (address, policy) in &state.controls.policies {
        let ControlPlace::Project(project) = &address.place else { continue };
        let Some((_, name)) = SCOPED_LEVELS.iter().find(|(feature, _)| *feature == address.feature) else { continue };
        let right = device.and_then(|device| state.scope_right(&device.card.device, address, policy.epoch));
        let level = match right {
            Some(ScopeRight::Edit) => "edit",
            Some(ScopeRight::View) => "view",
            None => "none",
        };
        levels.entry(project).or_default().insert((*name).to_owned(), json!(level));
    }
    for (project, levels) in levels {
        let existing = project_grant(w, member, project)?;
        let previous = existing.as_ref().map_or_else(|| json!(crate::access::Perms::NONE), |row| row["perms"].clone());
        let mut next = previous.clone();
        for (field, level) in levels {
            next[&field] = level;
        }
        if previous == next {
            continue;
        }
        if let Some(row) = existing {
            let id = crate::functions::str_of(&row, "_id");
            if crate::access::Perms::of(&next)?.any() {
                w.patch(Table::Grants, id, crate::functions::fields(json!({"perms": next})))?;
            } else {
                w.delete(Table::Grants, id)?;
            }
        } else {
            membership_projection::insert_grant(w, workspace, member, project, next)?;
        }
    }
    Ok(())
}

fn project_memberships(
    w: &Write,
    state: &State,
    workspace: &str,
    removal_times: &BTreeMap<krnl_identity::Hash32, u64>,
) -> Result<()> {
    w.project_locally(|w| {
        for (user, row) in &state.controls.bindings {
            let signed = state.member(user);
            let Some(member) = membership_projection::find_or_create(w, workspace, row, signed)? else {
                continue;
            };
            let id = crate::functions::str_of(&member, "_id");
            let ended = membership_projection::apply_retirement(w, state, *user, &member, removal_times)?;
            if signed.is_none()
                && state.members.get(user).is_some_and(|member| {
                    member.removed && state.controls.account_erasures.contains(&(*user, member.admitted_by))
                })
            {
                crate::functions::redact_removed_account(w, id)?;
            }
            if let Some(signed) = signed {
                let role = json!(role_name(signed.role));
                let mut patch = Doc::new();
                if member.get("role") != Some(&role) {
                    patch.insert("role".into(), role);
                }
                if ended || member.get("removed") == Some(&Value::Bool(true)) {
                    patch.insert("removed".into(), Value::Null);
                }
                if !patch.is_empty() {
                    w.patch(Table::Members, id, patch)?;
                }
                if !member_access::project(w, state, workspace, id, *user)? {
                    project_grants(w, state, workspace, id, *user)?;
                }
            }
        }
        for (agent, hash) in &state.controls.retired_agents {
            if let Some((into, _)) = state.controls.agent_aliases.get(agent) {
                crate::functions::project_signed_agent_alias(w, workspace, agent, into)?;
            }
            let at = *removal_times.get(hash).context("signed agent retirement time is missing")?;
            crate::functions::project_signed_agent_retirement(w, workspace, agent, at)?;
        }
        Ok(())
    })
}

fn signed_user(state: &State, row: &str) -> AppResult<krnl_identity::UserId> {
    state
        .controls
        .bindings
        .iter()
        .find_map(|(user, binding)| (binding == row).then_some(*user))
        .ok_or_else(|| AppError::app("unavailable", "This member has no signed principal"))
}

fn trial_member_change<T>(ctx: &Ctx, actor: &str, change: impl FnOnce(&Write) -> Result<T>) -> Result<T> {
    #[derive(Debug)]
    struct TrialComplete;
    impl std::fmt::Display for TrialComplete {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("authorized shared member change trial")
        }
    }
    impl std::error::Error for TrialComplete {}

    let mut result = None;
    // Roll back the normal API mutation: the accepted signed record owns the permission write.
    let trial: Result<()> = ctx.app.store.write(|w| {
        ensure!(
            ctx.user(w)?.as_ref().and_then(|user| user.get("_id")).and_then(Value::as_str) == Some(actor),
            AppError::Unauthenticated
        );
        result = Some(w.project_locally(change)?);
        Err(TrialComplete.into())
    });
    match trial {
        Err(error) if error.is::<TrialComplete>() => result.context("missing authorized member change"),
        result => result.and_then(|()| anyhow::bail!("shared member trial unexpectedly committed")),
    }
}

fn check_role_change(ctx: &Ctx, workspace: &str, actor: &str, args: Value) -> Result<(String, Role)> {
    trial_member_change(ctx, actor, |w| {
        crate::functions::validate_member_role(ctx, w, args.clone())?;
        let (member, user) = human_target(w, workspace, &args)?;
        let role = match crate::functions::str_of(&member, "role") {
            "owner" => Role::Owner,
            "admin" => Role::Admin,
            "member" => Role::Member,
            "guest" => Role::Guest,
            _ => anyhow::bail!("invalid authorized member role"),
        };
        Ok((user, role))
    })
}

fn human_target(read: &Read, workspace: &str, args: &Value) -> Result<(Doc, String)> {
    let member = read
        .get(Table::Members, args["memberId"].as_str().context("validated member ID")?)?
        .filter(|member| member.get("workspaceId").and_then(Value::as_str) == Some(workspace))
        .ok_or_else(AppError::forbidden)?;
    let user = member
        .get("userId")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::app("unavailable", "Only people have signed access"))?
        .to_owned();
    Ok((member, user))
}

fn project_grant(read: &Read, member: &str, project: &str) -> AppResult<Option<Doc>> {
    crate::access::unique(read, Table::Grants, &[("memberId", json!(member)), ("projectId", json!(project))])
}

fn peer_member(read: &Read, workspace: &str, user: &str) -> AppResult<Doc> {
    crate::access::unique(
        read,
        Table::Members,
        &[("workspaceId", serde_json::json!(workspace)), ("userId", serde_json::json!(user))],
    )?
    .filter(|row| {
        row.get("kind").and_then(serde_json::Value::as_str) == Some("human")
            && row.get("removed").and_then(serde_json::Value::as_bool) != Some(true)
    })
    .ok_or(AppError::Unauthenticated)
}

fn authority_unavailable() -> AppError {
    AppError::app("unavailable", "The shared workspace authority is unavailable")
}

fn authority(state: &State) -> Result<(AuthorityPin, &str)> {
    let controls = state.shared_controls().ok_or_else(authority_unavailable)?;
    let pin = controls.authority.ok_or_else(authority_unavailable)?;
    let bootstrap = controls.bootstrap.as_ref().ok_or_else(authority_unavailable)?;
    Ok((
        AuthorityPin { workspace: (state.workspace.0).0, device: pin.device.0 .0, epoch: pin.epoch },
        &bootstrap.workspace_row,
    ))
}

/// Commands whose effects need no external GitHub data or credential from the caller.
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum AuthorityCommand {
    Unlink { project: String, repo: u64, row: String },
    SetAutomation { project: String, repo: u64, row: String, automation: bool },
    DismissStray { project: String, repo: u64, row: String },
}

impl AuthorityCommand {
    fn project(&self) -> &str {
        match self {
            Self::Unlink { project, .. } | Self::SetAutomation { project, .. } | Self::DismissStray { project, .. } => {
                project
            }
        }
    }

    fn into_github(self) -> github::authority::Mutation {
        use github::authority::Mutation;
        match self {
            Self::Unlink { project, repo, row } => Mutation::Unlink { project, repo, row },
            Self::SetAutomation { project, repo, row, automation } => {
                Mutation::SetAutomation { project, repo, row, automation }
            }
            Self::DismissStray { project, repo, row } => Mutation::DismissStray { project, repo, row },
        }
    }
}

struct Policy {
    app: Weak<App>,
    profile: Weak<Profile>,
    pending: Mutex<Publication>,
    attachment_hashes: Mutex<std::collections::VecDeque<(String, crate::storage::SyncBlobHash)>>,
}

#[derive(Default)]
struct Publication {
    writes: Scopes,
    projection: Option<Hash32>,
    settlement_pin: Option<AuthorityPin>,
}

impl ProfilePolicy for Policy {
    fn computed_cell(&self, read: &Read<'_>, candidate: &Doc, key: &str) -> Result<bool> {
        computed_cell(read, candidate, key)
    }

    fn attachment_scope(&self, read: &Read, storage: &TypedRowId) -> Option<Scope> {
        self.local_attachment_scope(read, storage, None).ok().flatten()
    }

    fn capture_attachment_scope(&self, read: &Read, state: &State, storage: &TypedRowId) -> Option<Scope> {
        self.local_attachment_scope(read, storage, Some(state)).ok().flatten()
    }

    fn read_blob_part(
        &self,
        read: &Read,
        blob: &krnl_sync::blob_transfer::VerifiedBlob<'_>,
        offset: u64,
        size: usize,
    ) -> Result<Vec<u8>> {
        crate::storage::read_sync_blob_part(read, blob.manifest().storage.id(), offset, size)
    }

    fn read_blob_window_parts(
        &self,
        read: &Read<'_>,
        blob: &krnl_sync::blob_transfer::VerifiedBlob<'_>,
        offset: u64,
        count: usize,
    ) -> Result<Vec<Vec<u8>>> {
        crate::storage::read_sync_blob_window(read, blob.manifest().storage.id(), offset, count)
    }

    fn stage_blob_window(
        &self,
        store: &Store,
        state: &State,
        windows: &[krnl_sync::profile::VerifiedBlobWindow<'_>],
        fence: &krnl_sync::profile::BlobPolicyFence<'_>,
    ) -> Result<()> {
        self.stage_attachment_window(store, state, windows, fence)
    }

    fn stage_blob_part(
        &self,
        store: &Store,
        blob: &krnl_sync::blob_transfer::VerifiedBlob<'_>,
        offset: u64,
        bytes: &[u8],
    ) -> Result<()> {
        self.stage_attachment(store, blob, Some((offset, bytes)))?;
        Ok(())
    }

    fn check_capture_projection(&self, read: &Read<'_>, projection: Hash32) -> Result<()> {
        let projected: Option<String> = read
            .conn()
            .prepare_cached("select value from meta where key = ?1")?
            .query_row([CAPTURE_PROJECTION], |row| row.get(0))
            .optional()?;
        ensure!(projected.as_deref() == Some(&projection.hex()), "signed capture policy has not been projected");
        Ok(())
    }

    fn committed(&self, writes: Scopes) {
        if let Err(error) = self.publish(writes) {
            tracing::error!("sync projections remain pending: {error:#}");
        }
    }
}

fn computed_cell(read: &Read<'_>, candidate: &Doc, key: &str) -> Result<bool> {
    let Some(database) = candidate.get("databaseId").and_then(serde_json::Value::as_str) else {
        return Ok(false);
    };
    let database = read.get(Table::Databases, database)?;
    Ok(database
        .as_ref()
        .and_then(|database| database.get("properties"))
        .and_then(serde_json::Value::as_array)
        .is_some_and(|properties| {
            properties.iter().any(|property| {
                property.get("id").and_then(serde_json::Value::as_str) == Some(key)
                    && property.get("type").is_some_and(database_shared::computed)
            })
        }))
}

impl Policy {
    fn publish(&self, writes: Scopes) -> Result<()> {
        let (Some(app), Some(profile)) = (self.app.upgrade(), self.profile.upgrade()) else { return Ok(()) };
        let mut pending = self.pending.lock().unwrap();
        pending.writes.merge(writes);
        let mut settlement_workspace = None;
        let mut projected = None;
        if let Some(manifest) = app.store.read(|r| Ok(doc_content::active_sync_manifest(r)?))? {
            let snapshot = profile.capture_snapshot()?.context("signed scope policy is not ready")?;
            let state = snapshot.state();
            ensure!(
                state.controls.bootstrap.as_ref().is_some_and(|pin| pin.workspace_row == manifest.workspace.id()),
                "signed scope policy belongs to another workspace"
            );
            if state.waiting.is_empty() && state.shared_controls().is_some() {
                let (pin, workspace) = authority(state)?;
                if pin.device == profile.device.id().0 .0 {
                    if pending.settlement_pin != Some(pin) {
                        app.store.write(|w| number_settlement::seed(w, workspace))?;
                        pending.settlement_pin = Some(pin);
                    }
                    settlement_workspace = Some(manifest.workspace.clone());
                }
                let projection = snapshot.projection();
                if pending.projection != Some(projection) {
                    let (_, writes) = app.store.write_tracked(|w| {
                        project_policy(w, state, profile.device.id(), snapshot.removal_times())?;
                        w.conn().execute(
                            "insert or replace into meta (key, value) values (?1, ?2)",
                            (CAPTURE_PROJECTION, projection.hex()),
                        )?;
                        Ok(())
                    })?;
                    pending.writes.merge(writes);
                    pending.projection = Some(projection);
                }
            }
            projected = Some((manifest.workspace, snapshot));
        }
        loop {
            if app.store.read(|read| Ok(read.pending_sync_dirty_v2(1)?.is_empty()))? {
                break;
            }
            let (_, writes) = app.store.write_tracked(|w| {
                let dirty = w.pending_sync_dirty_v2(DIRTY_PAGE)?;
                if let Some(workspace) = &settlement_workspace {
                    number_settlement::enqueue(w, workspace.id(), &dirty)?;
                }
                refresh(
                    w,
                    &dirty,
                    projected.as_ref().map(|(workspace, snapshot)| (workspace, snapshot.as_ref())),
                    profile.device.id(),
                    &app,
                )
            })?;
            pending.writes.merge(writes);
        }
        scheduler::announce(&app, &std::mem::take(&mut pending.writes));
        Ok(())
    }
}

fn project_policy(
    w: &Write,
    state: &State,
    local: krnl_identity::DeviceId,
    removal_times: &BTreeMap<krnl_identity::Hash32, u64>,
) -> Result<()> {
    let (pin, workspace) = authority(state)?;
    if let Some((device, _)) = state.live_device(&krnl_identity::DeviceId(krnl_identity::SignPub(pin.device))) {
        if pin.device == local.0 .0 && pin.epoch == 1 {
            w.activate_authority(pin, local.0 .0)?;
        }
        crate::functions::release_feeds::remember_release_authority_label(w, workspace, &device.card.name)?;
    }
    project_memberships(w, state, workspace, removal_times)?;
    w.project_locally(|w| membership_projection::retire_local_device(w, state, workspace, local, removal_times))?;
    folder_access::project_folders(w, state, workspace)
}

fn project_dirty_agent_aliases(
    w: &Write,
    state: &State,
    workspace: &str,
    dirty: &[(i64, TypedRowId)],
    removal_times: &BTreeMap<Hash32, u64>,
) -> Result<()> {
    let aliases = &state.controls.agent_aliases;
    if aliases.is_empty() {
        return Ok(());
    }
    w.project_locally(|w| {
        for (_, row) in dirty {
            match row.table() {
                Table::Issues => {
                    let Some(issue) = w.get(Table::Issues, row.id())? else { continue };
                    let target = issue.get("assigneeId").and_then(Value::as_str).and_then(|id| aliases.get(id));
                    if let Some((target, _)) =
                        target.filter(|_| !matches!(crate::functions::str_of(&issue, "status"), "done" | "canceled"))
                    {
                        w.patch(
                            Table::Issues,
                            row.id(),
                            crate::functions::fields(json!({"assigneeId":target,"claim":null})),
                        )?;
                    }
                }
                Table::Members => {
                    if let Some((target, hash)) = aliases.get(row.id()) {
                        crate::functions::project_signed_agent_alias(w, workspace, row.id(), target)?;
                        let at = *removal_times.get(hash).context("signed alias retirement time is missing")?;
                        crate::functions::project_signed_agent_retirement(w, workspace, row.id(), at)?;
                    } else if let Some(member) = w.get(Table::Members, row.id())? {
                        let target = member
                            .get("agent")
                            .and_then(|agent| agent["hostId"].as_str())
                            .and_then(|id| aliases.get(id));
                        if let Some((target, _)) = target {
                            let mut agent = member["agent"].clone();
                            agent["hostId"] = json!(target);
                            w.patch(Table::Members, row.id(), crate::functions::fields(json!({"agent":agent})))?;
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(())
    })
}

fn refresh(
    w: &Write,
    dirty: &[(i64, TypedRowId)],
    signed: Option<(&TypedRowId, &CaptureSnapshot)>,
    local: krnl_identity::DeviceId,
    app: &App,
) -> Result<()> {
    if let Some((workspace, snapshot)) = signed {
        let state = snapshot.state();
        if state.waiting.is_empty() && state.shared_controls().is_some() {
            project_dirty_agent_aliases(w, state, workspace.id(), dirty, snapshot.removal_times())?;
        }
        for (_, row) in dirty.iter().filter(|(_, row)| row.table() == Table::Folders) {
            folder_access::project_folder(w, state, workspace.id(), row.id())?;
        }
    }
    if dirty.iter().any(|(_, row)| row.table() == Table::Runs) {
        w.project_locally(|w| {
            for (_, row) in dirty.iter().filter(|(_, row)| row.table() == Table::Runs) {
                if let Some(run) = w.get(Table::Runs, row.id())? {
                    crate::functions::project_retired_run(w, &run)?;
                }
            }
            Ok(())
        })?;
        if signed.is_some_and(|(_, snapshot)| {
            snapshot
                .state()
                .shared_controls()
                .and_then(|controls| controls.authority)
                .is_some_and(|pin| pin.device == local)
        }) {
            let ctx = Ctx::new(app, &app.identity);
            for (_, row) in dirty.iter().filter(|(_, row)| row.table() == Table::Runs) {
                if let Some(run) = w.get(Table::Runs, row.id())? {
                    crate::functions::reconcile_run_mentions(&ctx, w, &run)?;
                }
            }
        }
    }
    let mut docs = BTreeSet::new();
    let mut changed_content = BTreeSet::new();
    w.project_locally(|w| {
        if dirty
            .iter()
            .any(|(_, row)| matches!(row.table(), Table::Databases | Table::DatabaseRows | Table::DatabaseViews))
        {
            database_computed::sync_projection::refresh_dirty(w, dirty)?;
        }
        for (generation, row) in dirty {
            match row.table() {
                Table::Databases | Table::DatabaseRows | Table::DatabaseViews => continue,
                Table::Docs => {
                    docs.insert(row.id().to_owned());
                }
                Table::DocUpdates => {
                    if let Some(update) = w.get(Table::DocUpdates, row.id())? {
                        if let Some(doc) = update.get("docId").and_then(serde_json::Value::as_str) {
                            changed_content.insert(doc.to_owned());
                        }
                    }
                    for operation in w.accepted_operations_v2(row)? {
                        if let Change::Set { field: Field::Column(field), value } = operation.operation.change {
                            if let Some(doc) = value.as_str().filter(|_| field == "docId") {
                                changed_content.insert(doc.to_owned());
                            }
                        }
                    }
                }
                _ => {}
            }
            w.acknowledge_sync_dirty_v2(*generation)?;
        }
        let mut placements = Vec::new();
        docs.extend(changed_content.iter().cloned());
        for id in docs {
            if let Some(row) = w.get(Table::Docs, &id)? {
                if has_placement_history(w, &id)? {
                    placements.push(crate::access::Place::of(&row));
                }
                knowledge::project_shared_metadata(w, &id)?;
                if let Some(content) = doc_content::live_content(w, &id)? {
                    doc_move_in::doc_projection::project(w, &id, &content.doc)?;
                } else if changed_content.contains(&id) {
                    w.patch(
                        Table::Docs,
                        &id,
                        crate::functions::fields(json!({
                            "markdown": "", "blocks": null, "searchTail": null,
                        })),
                    )?;
                    knowledge::refresh_links_for(w, &id, "", None)?;
                }
            } else {
                drop_doc_links(w, &id)?;
            }
        }
        if let Some((workspace, snapshot)) = signed {
            let resolve = |place: &crate::access::Place| doc_scope(w, snapshot.state(), workspace, place);
            let mut seen = BTreeSet::new();
            for mut location in placements {
                let mut parent = location.row_id.clone();
                for _ in 0..32 {
                    let Some(id) = parent else { break };
                    let Some(row) = w.get(Table::Docs, &id)? else { break };
                    location = crate::access::Place::of(&row);
                    parent = row.get("parentId").and_then(Value::as_str).map(str::to_owned);
                }
                let scope = resolve(&location)?;
                if seen.insert(scope.clone()) {
                    knowledge::project_shared_placements(w, &location, &scope, &resolve)?;
                }
            }
        }
        Ok(())
    })
}

fn has_placement_history(read: &Read, id: &str) -> Result<bool> {
    let row = TypedRowId::new(Table::Docs, id.to_owned())?;
    Ok(read.accepted_operations_v2(&row)?.iter().any(|op| match &op.operation.change {
        Change::Set { field: Field::Column(field), .. } | Change::Clear { field: Field::Column(field) } => {
            field.starts_with("syncPlacementV1:")
        }
        _ => false,
    }))
}

fn drop_doc_links(w: &Write, id: &str) -> Result<()> {
    // Projection rows have no sync origin. Delete them through the store to track invalidations.
    let mut query = w.conn().prepare_cached(
        "select id from docLinks where (ix_fromId_t = 4 and ix_fromId_v = ?1)
                                   or (ix_toId_t = 4 and ix_toId_v = ?1)",
    )?;
    let ids = query.query_map([id], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    for id in ids {
        w.delete(Table::DocLinks, &id)?;
    }
    Ok(())
}

#[cfg(any(test, feature = "test-identities"))]
pub(crate) mod testing;
#[cfg(test)]
mod tests;

mod authority_transport;
mod backup_authority;
mod blobs;
pub use blobs::AttachmentStatus;
mod folder_access;
mod github_import;
mod github_link;
mod github_webhook;
pub(crate) use github_webhook::ingest_verified_github;
mod knowledge_import;
mod knowledge_moves;
mod number_settlement;
mod places;
mod policy_commands;
mod release_feeds;
mod release_links;
pub(crate) use release_links::SignedReleaseAction;
mod authority_handoff;
mod runner_binding;
mod runner_forward;
mod runner_handoff;
mod runner_move;
mod work_queue;
pub(crate) use runner_forward::forward as forward_agent;
