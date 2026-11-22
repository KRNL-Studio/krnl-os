//! Retire edit streams and rotate keys when a signed scope grant is lowered.
use super::*;
use krnl_identity::{ScopeCut, ScopePolicy};

impl V2Profile {
    /// Apply a set of updates to existing scope policies when at least one grant is lowered.
    /// The selector must authorize the caller and return current policies with updated grants.
    /// Unchanged or increasing-only edits return false, leaving normal grants to their caller.
    pub fn author_scope_reduction(&self, select: impl FnOnce(&State) -> Result<Vec<ScopePolicy>>) -> Result<bool> {
        let _gate = self.profile.busy.lock().unwrap();
        let (state, log) = self.graph()?;
        let mut log = log.as_ref().clone();
        self.reconcile()?;
        let selected = select(&state)?;
        let controls = state.shared_controls().context("shared policy is unavailable")?;
        let mut changes = BTreeMap::new();
        let mut lowers = false;
        for next in selected {
            let previous = controls.policies.get(&next.address).context("unknown signed scope")?;
            if next.grants == previous.grants {
                continue;
            }
            lowers |= previous.grants.iter().any(|(user, right)| next.grants.get(user) < Some(right));
            ensure!(changes.insert(next.address.clone(), next).is_none(), "duplicate scope change");
        }
        if !lowers {
            return Ok(false);
        }
        let local = self.profile.device.id();
        ensure!(
            controls.authority.is_some_and(|authority| authority.device == local)
                && state.live_device(&local).is_some_and(|(_, member)| member.role.can_admin())
                && state.waiting.is_empty()
                && self.is_active(&state)?,
            "scope reduction requires the active authority device"
        );
        let workspace = TypedRowId::new(
            Table::Workspaces,
            controls.bootstrap.as_ref().context("missing workspace bootstrap")?.workspace_row.clone(),
        )?;
        let at = now_ms();
        let following = state.follow_all(&self.profile.device, at);
        let mut entries = following.merges;
        let mut parents = following.parents;
        let mut predecessor = controls.head.context("missing signed scope head")?;
        let mut scopes = Vec::new();
        for (address, mut policy) in changes {
            policy.epoch = controls.policies[&address].epoch.checked_add(1).context("scope epoch overflow")?;
            let mut cuts = Vec::new();
            for stream in state.retiring_edit_streams(&policy) {
                let scope = scope_at(&workspace, &address, stream.epoch)?;
                let head = self.db().v2_accepted_head(&V2Stream { scope, author: stream.device })?;
                cuts.push(ScopeCut { stream, sequence: head.sequence, head: head.hash.unwrap_or(Hash32([0; 32])) });
            }
            scopes.push(scope_at(&workspace, &address, policy.epoch)?);
            let signed = SignedEntry::sign_control(
                state.workspace,
                parents,
                at,
                &ControlRecord { predecessor, change: Control::SetPolicy { policy, cuts } },
                &self.profile.device,
            );
            predecessor = signed.hash();
            parents = vec![predecessor];
            entries.push(signed);
        }
        let proposed = replay_removal(&state.workspace, &mut log, &entries)?;
        ensure!(
            proposed.shared_controls().is_some_and(|controls| controls.head == Some(predecessor)),
            "signed scope reduction was refused"
        );
        let rotations = self.prepare_rotations(&proposed, &log, scopes)?;
        self.publish_retirement(RemovalIntent { entries, rotations }, |_| Ok(()))?;
        Ok(true)
    }
}
