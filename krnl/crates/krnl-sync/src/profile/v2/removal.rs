//! Author a signed cut and its replacement epochs from one accepted frontier.
use super::*;
use crate::scope::v2_stream;
use crate::store::{RemovalIntent, RemovalRotation, V2_ROUND_ITEMS};

mod access;
mod reduction;

pub use access::MemberAccessChange;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RemovalTarget {
    Member(UserId),
    Device(DeviceId),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::profile) enum Stage {
    Drafted,
    Prepared,
    Published,
}

impl V2Profile {
    /// The pinned owner's device takes the exact accepted cuts, retires the affected epochs,
    /// and publishes wraps for the remaining readers. The selector runs under the sync gate
    /// so the app can resolve and authorize a target against the same signed state.
    pub fn author_removal(&self, select: impl FnOnce(&State) -> Result<RemovalTarget>) -> Result<Hash32> {
        self.author_removal_at(select, |_| Ok(()))
    }

    pub(in crate::profile) fn author_removal_at(
        &self,
        select: impl FnOnce(&State) -> Result<RemovalTarget>,
        checkpoint: impl Fn(Stage) -> Result<()>,
    ) -> Result<Hash32> {
        let hashes = self.author_removals_at(|state| Ok(vec![select(state)?]), checkpoint)?;
        Ok(hashes[0])
    }

    /// Resolve a batch at one frontier and publish all removals and replacement epochs together.
    pub fn author_removals(&self, select: impl FnOnce(&State) -> Result<Vec<RemovalTarget>>) -> Result<Vec<Hash32>> {
        self.author_removals_at(select, |_| Ok(()))
    }

    pub(in crate::profile) fn author_removals_at(
        &self,
        select: impl FnOnce(&State) -> Result<Vec<RemovalTarget>>,
        checkpoint: impl Fn(Stage) -> Result<()>,
    ) -> Result<Vec<Hash32>> {
        self.author_membership_ends_at(|state| Ok((select(state)?, Vec::new())), checkpoint)
    }

    /// End human and app agent memberships at one signed frontier.
    pub fn author_membership_ends(
        &self,
        select: impl FnOnce(&State) -> Result<(Vec<RemovalTarget>, Vec<TypedRowId>)>,
    ) -> Result<Vec<Hash32>> {
        self.author_membership_ends_at(select, |_| Ok(()))
    }

    fn author_membership_ends_at(
        &self,
        select: impl FnOnce(&State) -> Result<(Vec<RemovalTarget>, Vec<TypedRowId>)>,
        checkpoint: impl Fn(Stage) -> Result<()>,
    ) -> Result<Vec<Hash32>> {
        let _gate = self.profile.busy.lock().unwrap();
        let (state, log) = self.graph()?;
        let mut log = log.as_ref().clone();
        self.reconcile()?;
        let (targets, agents) = select(&state)?;
        let local = self.profile.device.id();
        let controls = state.shared_controls().context("shared policy is unavailable")?;
        ensure!(
            controls.authority.is_some_and(|authority| authority.device == local)
                && state.live_device(&local).is_some_and(|(_, member)| member.role == Role::Owner)
                && state.waiting.is_empty()
                && self.is_active(&state)?,
            "removal requires the active pinned owner's device"
        );
        let mut hashes = Vec::new();
        let mut retired_devices = BTreeSet::new();
        let mut retired_people = BTreeSet::new();
        let at = now_ms();
        let following = state.follow_all(&self.profile.device, at);
        let mut entries = following.merges;
        let mut parents = following.parents;
        let mut removals = Vec::new();
        for target in targets {
            if let Some(hash) = target.removed_by(&state)? {
                hashes.push(hash);
                continue;
            }
            let devices = target.devices(&state);
            ensure!(!devices.contains(&local), "hand off authority before removing its device");
            ensure!(devices.is_disjoint(&retired_devices), "duplicate removal target");
            if let RemovalTarget::Member(user) = target {
                ensure!(retired_people.insert(user), "duplicate removal target");
            }
            let cuts = self.snapshot_removal_cuts(&devices)?;
            retired_devices.extend(devices);
            let removal =
                SignedEntry::sign(Some(state.workspace), parents, at, &target.body(cuts), &self.profile.device);
            let hash = removal.hash();
            parents = vec![hash];
            hashes.push(hash);
            removals.push((target, hash));
            entries.push(removal);
        }
        let mut retired_agents = BTreeSet::new();
        let mut predecessor = controls.head.context("missing signed control head")?;
        for agent in agents {
            ensure!(agent.table() == Table::Members, "retired agent must name a member row");
            if controls.retired_agents.contains_key(agent.id()) {
                continue;
            }
            ensure!(retired_agents.insert(agent.clone()), "duplicate retirement target");
            let signed = SignedEntry::sign_control(
                state.workspace,
                parents,
                at,
                &ControlRecord { predecessor, change: Control::RetireAgent { member: agent.id().into() } },
                &self.profile.device,
            );
            predecessor = signed.hash();
            parents = vec![predecessor];
            entries.push(signed);
        }
        if retired_agents.is_empty() && removals.is_empty() {
            return Ok(hashes);
        }

        let workspace = TypedRowId::new(
            Table::Workspaces,
            controls.bootstrap.as_ref().context("missing workspace bootstrap")?.workspace_row.clone(),
        )?;
        let mut scopes = Vec::new();
        for previous in controls.policies.values().filter(|policy| {
            retired_people.iter().any(|user| policy.grants.contains_key(user))
                || retired_devices
                    .iter()
                    .any(|device| state.scope_right(device, &policy.address, policy.epoch).is_some())
        }) {
            let mut policy = previous.clone();
            policy.epoch = policy.epoch.checked_add(1).context("scope epoch overflow")?;
            policy.grants.retain(|user, _| !retired_people.contains(user));
            scopes.push(scope_at(&workspace, &policy.address, policy.epoch)?);
            // The preceding membership record already carries the exact cuts for retired devices.
            // Policy validation only requires separate cuts for editors still live at its frontier.
            let signed = SignedEntry::sign_control(
                state.workspace,
                parents,
                at,
                &ControlRecord { predecessor, change: Control::SetPolicy { policy, cuts: vec![] } },
                &self.profile.device,
            );
            predecessor = signed.hash();
            parents = vec![predecessor];
            entries.push(signed);
        }

        let proposed = replay_removal(&state.workspace, &mut log, &entries)?;
        for (target, hash) in removals {
            ensure!(target.removed_by(&proposed)? == Some(hash), "signed removal was refused");
        }
        ensure!(
            proposed.shared_controls().is_some_and(|controls| controls.head == Some(predecessor)),
            "signed rotation was refused"
        );
        let rotations = self.prepare_rotations(&proposed, &log, scopes)?;
        checkpoint(Stage::Drafted)?;
        self.publish_retirement(RemovalIntent { entries, rotations }, checkpoint)?;
        Ok(hashes)
    }

    fn prepare_rotations(
        &self,
        proposed: &State,
        log: &BTreeMap<Hash32, Entry>,
        scopes: Vec<Scope>,
    ) -> Result<Vec<RemovalRotation>> {
        let mut rotations = Vec::new();
        for scope in scopes {
            if !proposed.devices.keys().any(|device| v2_key_reader(proposed, &scope, *device)) {
                continue;
            }
            ensure!(!self.key_conflicted(&scope)?, "scope epoch has competing keys; rotate to a new epoch");
            let key = self.scope_key_for_publication(proposed, log, &scope)?;
            let mut wraps = Vec::new();
            let mut cursor = None;
            loop {
                let page = wrap_v2_page(proposed, log, &key, &self.profile.device, cursor, 64)?;
                for (recipient, wrap) in page.records {
                    if !self.db().v2_has_history(&V2HistoryRoute::Key(scope.clone(), recipient), Default::default())? {
                        wraps.push((recipient, wrap));
                    }
                }
                cursor = page.continuation;
                if cursor.is_none() {
                    break;
                }
            }
            rotations.push(RemovalRotation { scope, wraps });
        }
        Ok(rotations)
    }

    fn publish_retirement(&self, intent: RemovalIntent, checkpoint: impl Fn(Stage) -> Result<()>) -> Result<()> {
        self.profile.store.write(|_| self.db().prepare_v2_removal(&intent))?;
        checkpoint(Stage::Prepared)?;
        self.resume_removal()?;
        checkpoint(Stage::Published)?;
        self.reconcile()
    }

    fn snapshot_removal_cuts(&self, devices: &BTreeSet<DeviceId>) -> Result<Vec<Cut>> {
        let mut cuts = Vec::new();
        let mut cursor = 0;
        loop {
            let page = self.db().v2_stream_page(cursor, V2_ROUND_ITEMS)?;
            for (position, stream) in &page {
                cursor = *position;
                if !devices.contains(&stream.author) {
                    continue;
                }
                let head = self.db().v2_accepted_head(stream)?;
                // An absent cut on a retired device already means the exact empty prefix.
                if let Some(hash) = head.hash {
                    cuts.push(Cut {
                        device: stream.author,
                        stream: v2_stream(&stream.scope),
                        seq: head.sequence,
                        head: hash,
                    });
                }
            }
            if page.len() < V2_ROUND_ITEMS {
                break;
            }
        }
        cuts.sort_unstable_by(|a, b| (&a.device, &a.stream).cmp(&(&b.device, &b.stream)));
        Ok(cuts)
    }

    /// Recover even when the original response was lost. This runs under the profile gate
    /// before subsequent graph changes. Only this transaction exposes the new signed frontier.
    pub(super) fn resume_removal(&self) -> Result<()> {
        let Some(intent) = self.db().pending_v2_removal()? else { return Ok(()) };
        let workspace = self.workspace()?;
        let mut log = self.profile.opened()?;
        let proposed = replay_removal(&workspace, &mut log, &intent.entries)?;
        let mut keys = Vec::new();
        for rotation in &intent.rotations {
            let scope = &rotation.scope;
            let slot = route_key("scope-key/2", scope)?;
            if self.db().kv_get(&slot)?.is_some() {
                continue;
            }
            let epoch = make_v2_epoch_key(&proposed, &log, scope, &self.profile.device)?;
            let key = epoch.batch_key();
            let secret = format!("batch-key/2/{}", hex::encode(key.id().0));
            keys.push((slot, secret, V2BatchKey::new(scope.clone(), key.secret_bytes())?));
        }
        self.profile.store.write(|_| {
            self.db().publish_v2_removal(&intent, &keys)?;
            *self.profile.opened.lock().unwrap() = None;
            Ok(())
        })
    }
}

fn replay_removal(
    workspace: &WorkspaceId,
    log: &mut BTreeMap<Hash32, Entry>,
    entries: &[SignedEntry],
) -> Result<State> {
    use crate::net::framing::MAX_LOGICAL_ITEM;

    for signed in entries {
        ensure!(postcard::to_stdvec(signed)?.len() <= MAX_LOGICAL_ITEM, "signed removal exceeds the transport limit");
        log.insert(signed.hash(), signed.open()?);
    }
    replay_opened(workspace, log)
}

impl RemovalTarget {
    fn removed_by(self, state: &State) -> Result<Option<Hash32>> {
        match self {
            Self::Member(user) => {
                let member = state.members.get(&user).context("unknown signed member")?;
                Ok(member
                    .removed
                    .then(|| state.removals.get(&user).and_then(|hashes| hashes.last()).copied())
                    .flatten())
            }
            Self::Device(device) => Ok(state.devices.get(&device).context("unknown signed device")?.removed_by),
        }
    }

    fn devices(self, state: &State) -> BTreeSet<DeviceId> {
        state
            .devices
            .iter()
            .filter_map(|(&id, device)| {
                let matches = match self {
                    Self::Member(user) => device.card.user == user,
                    Self::Device(target) => id == target,
                };
                (matches && state.live_device(&id).is_some()).then_some(id)
            })
            .collect()
    }

    fn body(self, cuts: Vec<Cut>) -> Body {
        match self {
            Self::Member(user) => Body::Remove { user, cuts },
            Self::Device(device) => Body::RemoveDevice { device, cuts },
        }
    }
}

impl V2Profile {
    pub(super) fn removal_for_endpoint(&self, endpoint: iroh::EndpointId) -> Result<Option<(DeviceId, Hash32)>> {
        let _gate = self.profile.busy.lock().unwrap();
        let (state, _) = self.graph()?;
        ensure!(state.live_device(&self.profile.device.id()).is_some(), "local device is no longer enrolled");
        let device = state.device_by_endpoint(endpoint.as_bytes()).context("unknown authenticated endpoint")?;
        let id = device.card.device;
        if state.live_device(&id).is_some() {
            return Ok(None);
        }
        let removed = device.removed_by.context("peer has no effective signed removal")?;
        Ok(Some((id, removed)))
    }
}
