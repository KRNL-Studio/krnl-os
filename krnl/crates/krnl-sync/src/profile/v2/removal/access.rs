//! Sign a role and its app grants, scope policies, and cut points in one frontier entry.
use super::*;
use krnl_identity::{MemberGrants, PolicyUpdate, Role, ScopeCut, ScopePolicy};

pub struct MemberAccessChange {
    pub user: UserId,
    pub role: Option<Role>,
    pub grants: MemberGrants,
    pub policies: Vec<ScopePolicy>,
    pub operation: Option<Hash32>,
}

impl V2Profile {
    pub fn author_member_access(
        &self,
        select: impl FnOnce(&State) -> Result<Option<MemberAccessChange>>,
    ) -> Result<()> {
        self.author_member_access_at(select, |_| Ok(()))
    }

    pub(in crate::profile) fn author_member_access_at(
        &self,
        select: impl FnOnce(&State) -> Result<Option<MemberAccessChange>>,
        checkpoint: impl Fn(Stage) -> Result<()>,
    ) -> Result<()> {
        let _gate = self.profile.busy.lock().unwrap();
        let (state, log) = self.graph()?;
        let mut log = log.as_ref().clone();
        self.reconcile()?;
        let Some(change) = select(&state)? else { return Ok(()) };
        let controls = state.shared_controls().context("shared policy is unavailable")?;
        let local = self.profile.device.id();
        ensure!(
            controls.authority.is_some_and(|authority| authority.device == local)
                && state.live_device(&local).is_some_and(|(_, member)| member.role.can_admin())
                && state.waiting.is_empty()
                && self.is_active(&state)?,
            "access changes require the active authority device"
        );
        let workspace = TypedRowId::new(
            Table::Workspaces,
            controls.bootstrap.as_ref().context("missing workspace bootstrap")?.workspace_row.clone(),
        )?;
        let mut policies = Vec::new();
        let mut scopes = Vec::new();
        for mut policy in change.policies {
            let address = &policy.address;
            let previous = controls.policies.get(address).context("unknown signed scope")?;
            if previous.grants == policy.grants {
                continue;
            }
            let mut cuts = Vec::new();
            if previous.grants.iter().any(|(user, right)| policy.grants.get(user) < Some(right)) {
                policy.epoch = previous.epoch.checked_add(1).context("scope epoch overflow")?;
                for stream in state.retiring_edit_streams(&policy) {
                    let scope = scope_at(&workspace, address, stream.epoch)?;
                    let head = self.db().v2_accepted_head(&V2Stream { scope, author: stream.device })?;
                    cuts.push(ScopeCut { stream, sequence: head.sequence, head: head.hash.unwrap_or(Hash32([0; 32])) });
                }
            }
            scopes.push(scope_at(&workspace, address, policy.epoch)?);
            policies.push(PolicyUpdate { policy, cuts });
        }

        let at = now_ms();
        let following = state.follow_all(&self.profile.device, at);
        let record = ControlRecord {
            predecessor: controls.head.context("missing signed scope head")?,
            change: Control::SetMemberAccess {
                user: change.user,
                role: change.role,
                grants: change.grants,
                policies,
                operation: change.operation,
            },
        };
        let signed = SignedEntry::sign_control(state.workspace, following.parents, at, &record, &self.profile.device);
        let hash = signed.hash();
        let entries: Vec<_> = following.merges.into_iter().chain([signed]).collect();
        let proposed = replay_removal(&state.workspace, &mut log, &entries)?;
        ensure!(
            proposed.shared_controls().is_some_and(|controls| controls.head == Some(hash))
                && change
                    .role
                    .is_none_or(|role| proposed.member(&change.user).is_some_and(|member| member.role == role)),
            "signed access change was refused"
        );
        let rotations = self.prepare_rotations(&proposed, &log, scopes)?;
        checkpoint(Stage::Drafted)?;
        self.publish_retirement(RemovalIntent { entries, rotations }, checkpoint)
    }
}
