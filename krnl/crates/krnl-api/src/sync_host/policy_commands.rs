//! Keep an authority receipt with its validated policy publication plan. The
//! next command, startup or handoff completes that plan before using the ledger.
use anyhow::{ensure, Result};
use iroh::EndpointId;
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::{DeviceId, Hash32, PolicyAddress, Role, ScopePolicy, ScopeRight, State, UserId};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::{Action, AuthorityPin, Command, Refusal};
use krnl_store::{Read, Scopes};
use krnl_sync::profile::RemovalTarget;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    authority, authority_unavailable, bulk_roles, folder_access, member_access, member_receipt, peer_member, removal,
    role_name, MemberChange, SyncHost, ACCESS_PATH, ROLE_PATH,
};
use crate::rpc::Ctx;
use crate::App;

pub(crate) mod account;
pub(crate) mod agent;
pub(crate) mod agent_merge;

const PENDING: &str = "sync:pending-policy-receipt/1";
const RESOURCE: &[u8] = b"workspace-policy/1";

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum PolicyIntent {
    Role,
    RoleMany,
    ProjectAccess,
    FolderAccess,
    Leave,
}

impl PolicyIntent {
    pub(super) fn of(path: &str) -> Option<Self> {
        match path {
            ROLE_PATH => Some(Self::Role),
            bulk_roles::PATH => Some(Self::RoleMany),
            ACCESS_PATH => Some(Self::ProjectAccess),
            folder_access::PATH => Some(Self::FolderAccess),
            removal::LEAVE_PATH => Some(Self::Leave),
            _ => None,
        }
    }

    fn path(self) -> &'static str {
        match self {
            Self::Role => ROLE_PATH,
            Self::RoleMany => bulk_roles::PATH,
            Self::ProjectAccess => ACCESS_PATH,
            Self::FolderAccess => folder_access::PATH,
            Self::Leave => removal::LEAVE_PATH,
        }
    }
}

pub(super) fn valid_op_id(op: &str) -> bool {
    (16..=64).contains(&op.len()) && op.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

struct Caller<'a> {
    workspace: &'a str,
    row: &'a str,
    device: DeviceId,
    person: UserId,
    role: Role,
}

/// Policy grants are keyed by binary person IDs. Store them as ordered pairs
/// in the JSON journal so none can be mistaken for a JSON property name.
#[derive(Serialize, Deserialize)]
pub(super) struct SavedPolicy {
    address: PolicyAddress,
    epoch: u64,
    grants: Vec<(UserId, ScopeRight)>,
}

impl From<ScopePolicy> for SavedPolicy {
    fn from(policy: ScopePolicy) -> Self {
        Self { address: policy.address, epoch: policy.epoch, grants: policy.grants.into_iter().collect() }
    }
}

impl From<SavedPolicy> for ScopePolicy {
    fn from(policy: SavedPolicy) -> Self {
        Self { address: policy.address, epoch: policy.epoch, grants: policy.grants.into_iter().collect() }
    }
}

#[derive(Serialize, Deserialize)]
enum Effect {
    Member(member_access::MemberPolicy),
    FolderGrant(MemberChange),
    BulkRoles(MemberChange),
    AgentMerge(MemberChange),
    FolderReduction(Vec<SavedPolicy>),
    Leave(UserId),
    AccountEnd { user: UserId, admission: Hash32, scheduled: Hash32 },
}

#[derive(Serialize, Deserialize)]
struct Pending {
    pin: AuthorityPin,
    operation: Hash32,
    effect: Effect,
}

/// Accepted targets let a replay recheck owner-only authority without treating
/// an already-skipped owner in the requested list as a successful change.
#[derive(Serialize, Deserialize)]
pub(super) struct PermissionReply {
    result: Value,
    targets: Vec<UserId>,
    owner_required: bool,
}

impl PermissionReply {
    pub(super) fn new(result: Value, targets: Vec<UserId>, owner_required: bool) -> Self {
        Self { result, targets, owner_required }
    }

    pub(super) fn authorized(self, state: &State, role: Role) -> Result<Value> {
        ensure!(
            role == Role::Owner
                || (!self.owner_required
                    && !self
                        .targets
                        .iter()
                        .any(|user| state.member(user).is_some_and(|member| member.role == Role::Owner))),
            AppError::forbidden()
        );
        Ok(self.result)
    }
}

fn policy_command(
    pin: AuthorityPin,
    person: UserId,
    op: Option<&str>,
    path: &str,
    canonical: &Value,
) -> Result<(Hash32, Command<'static>)> {
    let claimant = person.0 .0;
    let operation = if let Some(op) = op {
        Hash32::of(&serde_json::to_vec(&(RESOURCE, pin.workspace, claimant, op))?)
    } else {
        Hash32(rand::random())
    };
    let command = Command {
        request: operation.0[..16].try_into().expect("policy request ID"),
        claimant,
        intent: Hash32::of(&serde_json::to_vec(&(RESOURCE, path, canonical))?).0,
        resource: RESOURCE,
        action: Action::Control,
    };
    Ok((operation, command))
}

fn save_plan(app: &App, command: &Command<'_>, pending: Pending, reply: Value) -> Result<Value> {
    app.store.write(|w| {
        let receipt = w.execute_authority(pending.pin, command, |w, _| {
            w.conn()
                .execute("insert into meta (key,value) values (?1,?2)", (PENDING, serde_json::to_string(&pending)?))?;
            Ok(reply)
        })?;
        Ok(receipt.reply.result)
    })
}

fn refused(error: anyhow::Error) -> AppError {
    match error.downcast_ref::<Refusal>() {
        Some(Refusal::RequestConflict) => {
            AppError::app("bad_request", "This operation id was already used for a different change.")
        }
        Some(Refusal::Unavailable) => authority_unavailable(),
        _ => crate::rpc::app_error(error),
    }
}

fn authorize<'a>(
    read: &Read,
    state: &'a State,
    device: DeviceId,
    workspace: &'a str,
    intent: PolicyIntent,
    args: &Value,
) -> Result<Caller<'a>> {
    let (person, row) = state.shared_principal(&device).ok_or(AppError::Unauthenticated)?;
    let role = state.member(&person).ok_or(AppError::Unauthenticated)?.role;
    ensure!(peer_member(read, workspace, row)?["role"] == role_name(role), AppError::Unauthenticated);
    ensure!(matches!(intent, PolicyIntent::Leave) || role.can_admin(), AppError::forbidden());
    if matches!(intent, PolicyIntent::Role) && role != Role::Owner {
        let owner = match args["memberId"].as_str() {
            Some(id) => read.get(Table::Members, id)?.is_some_and(|row| row["role"] == "owner"),
            None => false,
        };
        ensure!(!owner && args["role"] != "owner", AppError::forbidden());
    }
    if matches!(intent, PolicyIntent::FolderAccess) {
        folder_access::authorize_scope(state, device, args)?;
    }
    Ok(Caller { workspace, row, device, person, role })
}

fn legacy_receipt(app: &App, state: &State, caller: &Caller<'_>, path: &str, op: &str) -> Result<()> {
    let local_owner = &app.identity.token_identifier;
    let mut owners: Vec<_> = state
        .devices
        .values()
        .filter(|device| device.card.user == caller.person)
        .map(|device| {
            let prefix = if path == removal::LEAVE_PATH { "signed-leave" } else { "signed-control" };
            format!("{prefix}:{}", hex::encode(device.card.device.0 .0))
        })
        .collect();
    app.store.read(|r| {
        let identity = Ctx::new(app, &app.identity).user(r)?;
        if identity.is_some_and(|identity| identity["_id"] == caller.row) {
            owners.push(local_owner.clone());
        }
        for owner in owners {
            let old = Hash32::of(format!("krnl/member-access/3/{owner}/{path}/{op}").as_bytes());
            ensure!(
                !state.controls.access_operations.contains(&old) && !member_receipt(r, &owner, op, path)?,
                AppError::app("conflict", "Refresh the workspace before trying this older policy change again")
            );
        }
        Ok(())
    })
}

impl SyncHost {
    fn plan_policy_change(
        &self,
        app: &App,
        state: &State,
        caller: &Caller<'_>,
        intent: PolicyIntent,
        args: Value,
        operation: Hash32,
    ) -> Result<(Effect, Value)> {
        let ctx = Ctx::new(app, &app.identity).with_signed_user(caller.row);
        if matches!(intent, PolicyIntent::RoleMany) {
            let (change, reply) = self.draft_bulk_roles(state, &ctx, caller.workspace, caller.row, args, operation)?;
            return Ok((Effect::BulkRoles(change), serde_json::to_value(reply)?));
        }
        let effect = match intent {
            PolicyIntent::RoleMany => unreachable!("handled above"),
            PolicyIntent::Role | PolicyIntent::ProjectAccess => {
                Ok(Effect::Member(member_access::plan(state, &ctx, caller.workspace, caller.row, intent.path(), args)?))
            }
            PolicyIntent::FolderAccess => {
                let changes =
                    folder_access::folder_policies(state, &ctx, caller.workspace, caller.row, caller.device, args)?;
                let reduces = changes.iter().any(|(_, policy)| {
                    state.controls.policies[&policy.address]
                        .grants
                        .iter()
                        .any(|(user, right)| policy.grants.get(user) < Some(right))
                });
                if reduces {
                    Ok(Effect::FolderReduction(changes.into_iter().map(|(_, policy)| policy.into()).collect()))
                } else {
                    Ok(Effect::FolderGrant(self.draft_folder_access(state, changes)?))
                }
            }
            PolicyIntent::Leave => {
                let local = self.profile.device.id();
                app.store.read(|r| {
                    let member = crate::functions::validate_leave(&ctx, r, args)?;
                    ensure!(member["workspaceId"] == caller.workspace, AppError::forbidden());
                    ensure!(
                        caller.device != local
                            && state.devices.get(&local).is_none_or(|device| device.card.user != caller.person),
                        AppError::app("unavailable", "Hand off authority before leaving this workspace")
                    );
                    ensure!(
                        state.live_device(&local).is_some_and(|(_, member)| member.role == Role::Owner),
                        authority_unavailable()
                    );
                    Ok(Effect::Leave(caller.person))
                })
            }
        }?;
        Ok((effect, Value::Null))
    }

    pub(super) fn stage_policy_change(
        &self,
        app: &App,
        peer: EndpointId,
        epoch: u64,
        intent: PolicyIntent,
        op: Option<&str>,
        mut args: Value,
    ) -> AppResult<Value> {
        if op.is_some_and(|op| !valid_op_id(op)) {
            return Err(AppError::BadArgs("Invalid operation ID".into()));
        }
        args.sort_all_objects();
        self.sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                let local = self.profile.device.id();
                ensure!(pin.device == local.0 .0 && pin.epoch == epoch, authority_unavailable());
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?.card.device;
                let caller = app.store.read(|r| authorize(r, state, device, workspace, intent, &args))?;
                let (operation, command) = policy_command(pin, caller.person, op, intent.path(), &args)?;
                let answer = |reply| {
                    if matches!(intent, PolicyIntent::RoleMany) {
                        serde_json::from_value::<PermissionReply>(reply)?.authorized(state, caller.role)
                    } else {
                        Ok(reply)
                    }
                };
                if let Some(saved) = app.store.read(|r| r.authority_receipt(pin.workspace, &command))? {
                    return answer(saved.reply.result);
                }
                if let Some(op) = op {
                    legacy_receipt(app, state, &caller, intent.path(), op)?;
                }
                let (effect, reply) = self.plan_policy_change(app, state, &caller, intent, args, operation)?;
                answer(save_plan(app, &command, Pending { pin, operation, effect }, reply)?)
            })
            .map_err(refused)
    }

    pub(super) fn finish_policy_change(&self, app: &App) -> Result<()> {
        let pending: Option<String> = app.store.read(|r| {
            Ok(r.conn().query_row("select value from meta where key=?1", [PENDING], |r| r.get(0)).optional()?)
        })?;
        let Some(pending) = pending else { return Ok(()) };
        let Pending { pin, operation, effect } = serde_json::from_str(&pending)?;
        // Finish any prepared scope rotations before looking for this operation
        // on the signed frontier.
        self.sync.recover()?;
        self.sync.with_active_policy(|state| {
            ensure!(authority(state)?.0 == pin && pin.device == self.profile.device.id().0 .0, authority_unavailable());
            Ok(())
        })?;
        match effect {
            Effect::Member(plan) => self.sync.author_member_access(|state| {
                Ok((!state.controls.access_operations.contains(&operation)).then(|| plan.signed(operation)))
            })?,
            Effect::FolderGrant(change) | Effect::BulkRoles(change) | Effect::AgentMerge(change) => {
                self.sync.retain_controls(&change.entries)?;
                for scope in &change.keys {
                    self.sync.publish_keys(scope)?;
                }
            }
            Effect::FolderReduction(policies) => {
                self.sync.author_scope_reduction(|_| Ok(policies.into_iter().map(Into::into).collect()))?;
            }
            Effect::AccountEnd { user, admission, scheduled } => {
                self.publish_account_erasure(app, user, admission, scheduled)?;
            }
            Effect::Leave(person) => {
                self.sync.author_removals(|state| {
                    Ok(state.member(&person).map(|_| RemovalTarget::Member(person)).into_iter().collect())
                })?;
            }
        }
        self.policy.publish(Scopes::default())?;
        app.store.write(|w| {
            let removed = w.conn().execute("delete from meta where key=?1 and value=?2", (PENDING, pending))?;
            ensure!(removed == 1, "a different signed policy publication replaced this one");
            Ok(())
        })
    }

    pub(super) fn signed_policy_change(
        &self,
        peer: EndpointId,
        epoch: u64,
        intent: PolicyIntent,
        op: Option<String>,
        args: Value,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _membership = self.membership.lock().unwrap();
        self.finish_member_change(&app)?;
        let reply = self.stage_policy_change(&app, peer, epoch, intent, op.as_deref(), args)?;
        self.finish_member_change(&app)?;
        Ok(reply)
    }
}
