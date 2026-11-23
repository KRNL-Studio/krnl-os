//! Build one signed role record and its complete set of scope cuts.
use anyhow::{ensure, Context, Result};
use krnl_identity::{Hash32, MemberRoleChange, PolicyUpdate, ScopeCut, ScopePolicy, UserId};
use krnl_sync::keys::v2_key_reader;
use krnl_sync::store::{SyncDb, V2Stream};

use super::*;

pub(super) const PATH: &str = "members:setRoleMany";

struct BulkRole {
    role: Role,
    change: MemberRoleChange,
}

/// Accepted targets let a replay recheck owner-only authority without treating
/// an already-skipped owner in the requested list as a successful change.
#[derive(Serialize, Deserialize)]
pub(super) struct SavedReply {
    result: Value,
    targets: Vec<UserId>,
    owner_required: bool,
}

impl SavedReply {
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

impl SyncHost {
    pub(super) fn draft_bulk_roles(
        &self,
        state: &State,
        ctx: &Ctx,
        workspace: &str,
        actor: &str,
        args: Value,
        operation: Hash32,
    ) -> Result<(MemberChange, SavedReply)> {
        ensure!(args["workspaceId"] == workspace, AppError::forbidden());
        let (reply, changes) = trial_member_change(ctx, actor, |w| {
            Ok(crate::functions::validate_role_batch(ctx, w, args, |target, role| {
                let row = target["userId"]
                    .as_str()
                    .ok_or_else(|| AppError::app("unavailable", "This member has no signed principal"))?;
                let user = signed_user(state, row)?;
                let before = state.member(&user).ok_or_else(|| AppError::not_found("Member"))?.role;
                member_access::check_authority_role(state, user, before, role)?;
                Ok(BulkRole {
                    role,
                    change: MemberRoleChange { user, before, grants: member_access::role_grants(state, user) },
                })
            })?)
        })?;

        let reply = SavedReply {
            result: reply,
            targets: changes.iter().map(|change| change.change.user).collect(),
            owner_required: changes
                .iter()
                .any(|change| change.role == Role::Owner || change.change.before == Role::Owner),
        };
        let Some(role) = changes.first().map(|change| change.role) else {
            return Ok((MemberChange::default(), reply));
        };
        let workspace = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
        let members: Vec<_> = changes.into_iter().map(|change| change.change).collect();
        let policies = ctx.app.store.read(|r| bulk_policies(r, state, role, &members))?;
        let (policies, keys) = self.draft_role_cuts(state, &workspace, policies)?;

        let at = now_ms();
        let following = state.follow_all(&self.profile.device, at);
        let entry = SignedEntry::sign_control(
            state.workspace,
            following.parents,
            at,
            &ControlRecord {
                predecessor: state.controls.head.ok_or_else(authority_unavailable)?,
                change: Control::SetMemberRoles { members, role, policies, operation },
            },
            &self.profile.device,
        );
        ensure!(
            entry.bytes.len() + 128 <= krnl_sync::net::framing::MAX_LOGICAL_ITEM,
            AppError::app(
                "bad_request",
                "This role change covers too many signed scopes. Select fewer people and try again."
            )
        );
        let head = entry.hash();
        let entries: Vec<_> = following.merges.into_iter().chain([entry]).collect();
        let mut log = self.profile.entries()?;
        log.extend(entries.iter().cloned());
        let proposed = krnl_identity::replay(&state.workspace, &log)?;
        ensure!(
            proposed.shared_controls().is_some_and(|controls| controls.head == Some(head)),
            "signed role batch was refused"
        );
        let keys = keys
            .into_iter()
            .filter(|scope| proposed.devices.keys().any(|device| v2_key_reader(&proposed, scope, *device)))
            .collect();
        Ok((MemberChange { entries, keys }, reply))
    }

    fn draft_role_cuts(
        &self,
        state: &State,
        workspace: &TypedRowId,
        policies: BTreeMap<PolicyAddress, ScopePolicy>,
    ) -> Result<(Vec<PolicyUpdate>, Vec<Scope>)> {
        let mut updates = Vec::new();
        let mut keys = Vec::new();
        let mut db = None;
        for (address, mut policy) in policies {
            let previous = &state.controls.policies[&address];
            let mut cuts = Vec::new();
            if previous.grants.iter().any(|(user, right)| policy.grants.get(user) < Some(right)) {
                policy.epoch = previous.epoch.checked_add(1).context("scope epoch overflow")?;
                let retiring = state.retiring_edit_streams(&policy);
                if !retiring.is_empty() && db.is_none() {
                    // This runs inside the active profile gate. Read the same durable accepted
                    // heads that single-role retirement uses, without advancing them.
                    db = Some(SyncDb::open(&self.sync_dir.join("sync.db"), &self.profile.device.sync_database_key())?);
                }
                for stream in retiring {
                    let scope = policy_scope(workspace, &address, stream.epoch)?;
                    let accepted = db
                        .as_ref()
                        .expect("retiring streams require a database")
                        .v2_accepted_head(&V2Stream { scope, author: stream.device })?;
                    cuts.push(ScopeCut {
                        stream,
                        sequence: accepted.sequence,
                        head: accepted.hash.unwrap_or(Hash32([0; 32])),
                    });
                }
            }
            keys.push(policy_scope(workspace, &address, policy.epoch)?);
            updates.push(PolicyUpdate { policy, cuts });
        }
        Ok((updates, keys))
    }
}

fn bulk_policies(
    read: &Read,
    state: &State,
    role: Role,
    members: &[MemberRoleChange],
) -> Result<BTreeMap<PolicyAddress, ScopePolicy>> {
    let mut policies = BTreeMap::new();
    for member in members {
        for change in member_access::effective_policies(read, state, member.user, role, &member.grants)? {
            let address = change.address;
            let policy = policies.entry(address.clone()).or_insert_with(|| state.controls.policies[&address].clone());
            if let Some(right) = change.grants.get(&member.user) {
                policy.grants.insert(member.user, *right);
            } else {
                policy.grants.remove(&member.user);
            }
        }
    }
    Ok(policies)
}

fn policy_scope(workspace: &TypedRowId, address: &PolicyAddress, epoch: u64) -> Result<Scope> {
    let place = match &address.place {
        ControlPlace::Workspace => Place::Workspace,
        ControlPlace::Project(id) => Place::Project(TypedRowId::new(Table::Projects, id.clone())?),
        ControlPlace::RestrictedFolder(id) => Place::RestrictedFolder(TypedRowId::new(Table::Folders, id.clone())?),
    };
    Ok(Scope { workspace: workspace.clone(), place, feature: folder_access::folder_feature(address.feature), epoch })
}
