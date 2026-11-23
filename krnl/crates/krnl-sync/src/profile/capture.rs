//! The local app writer uses an immutable view of the verified control log.
use super::v2::{SourceIntent, MODE, SOURCE_INTENT};
use super::{welcome_v2::WelcomeOnboarding, *};
use anyhow::{ensure, Context};
use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
use krnl_core::Table;
use krnl_identity::{ControlFeature, ControlPlace};

pub struct CaptureSnapshot {
    generation: u64,
    state: Arc<State>,
    ready_scopes: BTreeSet<Scope>,
    projection: Hash32,
    removal_times: BTreeMap<Hash32, u64>,
}

impl CaptureSnapshot {
    pub(super) fn new(
        generation: u64,
        state: Arc<State>,
        log: &BTreeMap<Hash32, Entry>,
        local: DeviceId,
    ) -> Result<Self> {
        let mut ready_scopes = BTreeSet::new();
        if let Some(controls) = state.shared_controls() {
            let bootstrap = controls.bootstrap.as_ref().context("missing signed bootstrap")?;
            let workspace = TypedRowId::new(Table::Workspaces, bootstrap.workspace_row.clone())?;
            for policy in controls.policies.values() {
                let place = match &policy.address.place {
                    ControlPlace::Workspace => Place::Workspace,
                    ControlPlace::Project(id) => Place::Project(TypedRowId::new(Table::Projects, id.clone())?),
                    ControlPlace::RestrictedFolder(id) => {
                        Place::RestrictedFolder(TypedRowId::new(Table::Folders, id.clone())?)
                    }
                };
                let feature = match policy.address.feature {
                    ControlFeature::Workspace => Feature::Workspace,
                    ControlFeature::Chat => Feature::Chat,
                    ControlFeature::Issues => Feature::Issues,
                    ControlFeature::Docs => Feature::Docs,
                    ControlFeature::Boards => Feature::Boards,
                };
                let scope = Scope { workspace: workspace.clone(), place, feature, epoch: policy.epoch };
                if matches!(crate::scope::v2_scope_needs_rotation(&state, log, &scope), Ok(false)) {
                    ready_scopes.insert(scope);
                }
            }
        }
        let retired_local = state.devices.get(&local).and_then(|device| device.removed_by);
        let removal_times = state
            .removals
            .values()
            .flatten()
            .chain(state.controls.retired_agents.values())
            .copied()
            .chain(retired_local)
            .filter_map(|hash| Some((hash, log.get(&hash)?.at_ms)))
            .collect();
        let projection = projection_id(&state, local)?;
        Ok(Self { generation, state, ready_scopes, projection, removal_times })
    }

    pub fn state(&self) -> &State {
        &self.state
    }

    pub fn projection(&self) -> Hash32 {
        self.projection
    }

    pub fn removal_times(&self) -> &BTreeMap<Hash32, u64> {
        &self.removal_times
    }

    pub(super) fn generation(&self) -> u64 {
        self.generation
    }

    pub(super) fn needs_rotation(&self, scope: &Scope) -> bool {
        !self.ready_scopes.contains(scope)
    }
}

/// Bind the app projection to the signed facts it materializes. Log merges and
/// baseline envelope pins can change the capture frontier without changing these facts.
fn projection_id(state: &State, local: DeviceId) -> Result<Hash32> {
    let controls = &state.controls;
    let members: Vec<_> = controls
        .bindings
        .keys()
        .filter_map(|user| state.member(user).map(|member| (user, member.role, member.admitted_by)))
        .collect();
    let authority_device =
        controls.authority.and_then(|pin| state.live_device(&pin.device)).map(|(device, _)| &device.card.name);
    let local_removal = state.devices.get(&local).and_then(|device| device.removed_by);
    let facts = (
        state.workspace,
        &controls.bootstrap,
        controls.authority,
        authority_device,
        &controls.bindings,
        &controls.policies,
        &controls.member_grants,
        members,
        &state.removals,
        &controls.retired_agents,
        &controls.agent_aliases,
        local_removal,
    );
    Ok(Hash32::of(&postcard::to_stdvec(&facts)?))
}

impl Profile {
    /// Read an already prepared view. Safe inside the app writer.
    pub fn current_capture(&self) -> Option<Arc<CaptureSnapshot>> {
        let cached = self.capture.lock().unwrap();
        if cached.0 != self.db.capture_generation() {
            return None;
        }
        cached.1.clone()
    }

    /// Refresh outside the app writer and publish only a self-consistent durable generation.
    pub fn capture_snapshot(&self) -> Result<Option<Arc<CaptureSnapshot>>> {
        let generation = self.db.capture_generation();
        {
            let cached = self.capture.lock().unwrap();
            if cached.0 == generation {
                return Ok(cached.1.clone());
            }
        }
        ensure!(!self.db.has_pending_v2_removal()?, "signed removal is awaiting publication");
        let pin = if let Some(bytes) = self.db.kv_get(MODE)? {
            Some((postcard::from_bytes(&bytes)?, Vec::new()))
        } else if let Some(bytes) = self.db.kv_get(SOURCE_INTENT)? {
            let intent: SourceIntent = postcard::from_bytes(&bytes)?;
            Some((intent.workspace, intent.entries))
        } else {
            WelcomeOnboarding::pending_workspace(&self.db)?.map(|workspace| (workspace, Vec::new()))
        };
        let snapshot = pin
            .map(|(workspace, pending)| {
                if pending.is_empty() {
                    let (state, entries) = self.with_opened(|log| Ok((log.state(workspace)?, log.entries.clone())))?;
                    return CaptureSnapshot::new(generation, state, &entries, self.device.id());
                }
                let mut entries = self.opened()?;
                for entry in pending {
                    entries.insert(entry.hash(), entry.open()?);
                }
                let state = Arc::new(replay_opened(&workspace, &entries)?);
                CaptureSnapshot::new(generation, state, &entries, self.device.id())
            })
            .transpose()?
            .map(Arc::new);
        let mut cached = self.capture.lock().unwrap();
        ensure!(generation == self.db.capture_generation(), "signed capture policy changed during preparation");
        let previous = std::mem::replace(&mut *cached, (generation, snapshot.clone()));
        drop(cached);
        drop(previous);
        Ok(snapshot)
    }
}
