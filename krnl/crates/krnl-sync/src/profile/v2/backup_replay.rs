//! The recovery staging profile uses the normal baseline, history and app reducers while closed.

use krnl_identity::backup::{CheckpointRef, ControlReceipt};
use krnl_identity::{SignPub, UserKeys};
use krnl_store::sync_authority_store::AuthorityPin;
use krnl_store::sync_seed::BackupFence;
use krnl_store::Write;

use super::*;
use crate::backup::client::Locator;
use crate::backup::export::{Attachment, Snapshot};
use crate::backup::Proposal;

const STAGING: &str = "backup/restore-replay/1";
const RECOVERY_FENCES: &str = "backup/restore-fences/1";

#[derive(Serialize, Deserialize)]
struct Stage {
    workspace: WorkspaceId,
    head: Hash32,
    checkpoint: CheckpointRef,
    attachments: Vec<(TypedRowId, Scope)>,
    rotate: Vec<Scope>,
}

impl V2Profile {
    fn backup_stage(&self) -> Result<Option<Stage>> {
        self.db().kv_get(STAGING)?.map(|bytes| Ok(postcard::from_bytes(&bytes)?)).transpose()
    }

    // This only admits the exact signed checkpoint chain, while the new key is still
    // unenrolled. Once the recovery receipt is published, the ordinary policy applies.
    pub(super) fn backup_can_replay(&self, state: &State) -> Result<bool> {
        if self.profile.workspace()?.is_some() {
            return Ok(false);
        }
        Ok(self.backup_stage()?.is_some_and(|stage| {
            state.workspace == stage.workspace
                && state.controls.head == Some(stage.head)
                && state.live_device(&self.profile.device.id()).is_none()
        }))
    }

    pub(super) fn backup_attachment_scopes(&self, state: &State) -> Result<BTreeMap<TypedRowId, Scope>> {
        if !self.backup_can_replay(state)? {
            return Ok(BTreeMap::new());
        }
        Ok(self.backup_stage()?.context("backup replay stage disappeared")?.attachments.into_iter().collect())
    }

    /// The shell owns the unopened staging database and must keep it private during this call.
    /// An existing baseline or any workspace history is accepted only on an exact resume.
    pub fn check_backup_restore_target(&self) -> Result<()> {
        let _gate = self.profile.busy.lock().unwrap();
        self.check_backup_restore_target_locked()
    }

    fn check_backup_restore_target_locked(&self) -> Result<()> {
        if self.backup_stage()?.is_some() {
            return Ok(());
        }
        ensure!(
            self.profile.workspace()?.is_none()
                && self.db().kv_get(MODE)?.is_none()
                && self.onboarding().pending_welcome()?.is_none()
                && self.db().entries()?.is_empty(),
            "restore requires an empty profile"
        );
        self.profile.store.read(|read| {
            no_other_workspace(read.conn(), None)?;
            ensure!(read.baseline_progress_v2()?.is_none(), "restore requires an empty profile baseline");
            Ok(())
        })
    }

    pub fn recovery_fences(&self) -> Result<Vec<BackupFence>> {
        self.db()
            .kv_get(RECOVERY_FENCES)?
            .map(|bytes| Ok(postcard::from_bytes(&bytes)?))
            .transpose()
            .map(Option::unwrap_or_default)
    }

    pub fn replay_backup(
        &self,
        snapshot: &Snapshot,
        checkpoint: CheckpointRef,
        owner: &UserKeys,
        device_name: &str,
        publish_files: impl FnOnce(&Write<'_>, &State, &[Attachment]) -> Result<()>,
    ) -> Result<Proposal> {
        let gate = self.profile.busy.lock().unwrap();
        self.check_backup_restore_target_locked()?;
        let frontier = &snapshot.frontier;
        let state = replay(&frontier.workspace, snapshot.entries())?;
        let witness = state.controls.backup.as_ref().context("backup witness is missing")?;
        ensure!(witness.owner == owner.id(), "recovery words do not match the backup owner");
        let authority = state.controls.authority.context("backup authority is missing")?;
        let pin = WelcomeV2::from_state(&state, authority.device)?;
        ensure!(state.live_device(&self.profile.device.id()).is_none(), "restore requires a fresh device key");

        if let Some(saved) = self.backup_stage()? {
            ensure!(
                saved.workspace == frontier.workspace
                    && saved.head == frontier.control_head
                    && saved.checkpoint == checkpoint
                    && self.profile.workspace()?.is_none(),
                "this staging profile is for a different or completed restore"
            );
        } else {
            let stage = Stage {
                workspace: frontier.workspace,
                head: frontier.control_head,
                checkpoint,
                attachments: snapshot
                    .attachments()
                    .iter()
                    .map(|file| (file.manifest.body.storage.clone(), file.manifest.body.scope.clone()))
                    .collect(),
                rotate: state
                    .controls
                    .policies
                    .values()
                    .filter(|policy| {
                        state.sealing_to().any(|(id, _)| state.scope_right(id, &policy.address, policy.epoch).is_some())
                    })
                    .map(|policy| scope_at(&pin.workspace_row, &policy.address, policy.epoch))
                    .collect::<Result<_>>()?,
            };
            self.db().kv_set_all(&[
                (STAGING, &postcard::to_stdvec(&stage)?),
                (MODE, &postcard::to_stdvec(&frontier.workspace)?),
            ])?;
        }

        for entry in snapshot.entries() {
            self.keep_control(frontier.workspace, entry)?;
        }
        ensure!(self.graph()?.0.controls.head == Some(frontier.control_head), "staged backup graph differs");
        let (manifest, pages) = snapshot.baseline()?;
        self.profile.store.write(|write| {
            WelcomeOnboarding::begin_pinned_baseline(write, &pin, &manifest, BaselineTargetV2::Replica, sha256)?;
            Ok(())
        })?;
        for page in &pages {
            self.profile.store.write(|write| {
                write.install_baseline_page_v2(pin.baseline.0, page, sha256)?;
                Ok(())
            })?;
        }
        for secret in snapshot.keys() {
            let key = secret.batch_key()?;
            let slot = route_key("scope-key/2", key.scope())?;
            let material = format!("batch-key/2/{}", hex::encode(key.id().0));
            ensure!(
                self.db().kv_get(&slot)?.is_none_or(|saved| saved.as_slice() == key.id().0),
                "backup contains competing scoped epoch keys"
            );
            self.db().kv_set_all(&[(&slot, &key.id().0), (&material, key.secret_bytes())])?;
        }
        // The exact accepted sequence was authenticated by Snapshot::open and bounded
        // by the checkpoint format. Live peer pending quotas still apply on receive.
        for accepted in snapshot.history() {
            self.db().keep_v2_history(
                &V2HistoryRoute::Batch(accepted.stream.clone()),
                accepted.link.hash,
                &postcard::to_stdvec(&accepted.batch)?,
                Some(accepted.link),
            )?;
        }
        while self.reconcile_work()? {}
        ensure!(self.db().backup_stream_heads()? == frontier.streams, "backup history did not pass native admission");
        self.profile.store.write(|write| {
            for file in snapshot.attachments() {
                let body = &file.manifest.body;
                ensure!(
                    crate::backup::attachments::claim_scope(write, &state, &body.claim, &body.storage)? == body.scope,
                    "restored file does not match its admitted attachment claim"
                );
            }
            publish_files(write, &state, snapshot.attachments())
        })?;
        self.db().kv_set(RECOVERY_FENCES, &postcard::to_stdvec(snapshot.fences())?)?;

        let change = Control::Backup(Box::new(krnl_identity::backup::Change::Recover {
            device: self.profile.card(owner.id(), device_name)?,
            checkpoint,
            cuts: snapshot.recovery_cuts(&state)?,
        }));
        drop(gate);
        self.stage_backup_control(change, owner, now_ms())
    }

    /// Publication still leaves app capture closed while the host rotates the affected epochs.
    pub fn record_backup_recovery(&self, proposal: &Proposal, pin: SignPub, receipt: &ControlReceipt) -> Result<()> {
        ensure!(
            self.backup_stage()?.is_some() && receipt.kind == krnl_identity::backup::ReceiptKind::Recover,
            "no matching staged backup recovery"
        );
        self.publish_backup_control(proposal, pin, receipt)?;
        Ok(())
    }
}

impl V2Profile {
    pub(crate) fn restore_journal(&self) -> Result<Option<zeroize::Zeroizing<Vec<u8>>>> {
        self.db().kv_get("backup/restore-journal/1")
    }

    pub(crate) fn save_restore_journal(&self, bytes: &[u8]) -> Result<()> {
        self.db().kv_set("backup/restore-journal/1", bytes)
    }

    pub(crate) fn restore_device(&self) -> &krnl_identity::DeviceKeys {
        &self.profile.device
    }

    pub(crate) fn restore_state(&self) -> Result<State> {
        Ok(self.graph()?.0)
    }

    fn checked_recovery_state(&self, state: &State) -> Result<Stage> {
        let stage = self.backup_stage()?.context("backup restore stage is missing")?;
        let controls = state.shared_controls().context("backup recovery policy is unavailable")?;
        let local = self.profile.device.id();
        ensure!(
            stage.workspace == state.workspace
                && controls.authority.is_some_and(|pin| pin.device == local)
                && controls.backup.as_ref().is_some_and(|witness| witness.enabled() && witness.recovered)
                && state.live_device(&local).is_some(),
            "backup recovery has no verified local authority"
        );
        Ok(stage)
    }

    pub(super) fn backup_rotation_allowed(&self, state: &State, scope: &Scope) -> Result<bool> {
        if self.backup_stage()?.is_none() || self.profile.workspace()?.is_some() {
            return Ok(false);
        }
        let stage = self.checked_recovery_state(state)?;
        Ok(stage.rotate.iter().any(|retired| {
            scope.workspace == retired.workspace
                && scope.place == retired.place
                && scope.feature == retired.feature
                && retired.epoch.checked_add(1) == Some(scope.epoch)
        }))
    }

    pub(crate) fn backup_rotations(&self) -> Result<Vec<(Scope, Option<Control>)>> {
        let state = self.restore_state()?;
        let stage = self.checked_recovery_state(&state)?;
        stage
            .rotate
            .into_iter()
            .map(|mut scope| {
                let mut policy = state
                    .controls
                    .policies
                    .get(&v2_address(&scope))
                    .context("backup recovery scope is missing")?
                    .clone();
                let old_epoch = scope.epoch;
                scope.epoch = old_epoch.checked_add(1).context("backup scope epoch exhausted")?;
                ensure!(
                    policy.epoch == old_epoch || policy.epoch == scope.epoch,
                    "backup recovery scope epoch differs"
                );
                let change = (policy.epoch == old_epoch).then(|| {
                    policy.epoch = scope.epoch;
                    // Recovery already signed an exact cut for each retired accepted stream.
                    Control::SetPolicy { policy, cuts: vec![] }
                });
                Ok((scope, change))
            })
            .collect()
    }

    pub(crate) fn activate_backup_restore(
        &self,
        locator: &Locator,
        project_owner: impl FnOnce(&Write<'_>, &State) -> Result<()>,
    ) -> Result<()> {
        let _gate = self.profile.busy.lock().unwrap();
        let (state, _) = self.graph()?;
        let pin = WelcomeV2::from_state(&state, self.profile.device.id())?;
        let rotations = self.backup_rotations()?;
        ensure!(self.pending_backup_control()?.is_none(), "backup recovery control is still pending");
        for (scope, change) in rotations {
            ensure!(change.is_none(), "backup recovery scope has not been rotated");
            let route = V2HistoryRoute::Key(scope.clone(), self.profile.device.id());
            ensure!(
                self.db().kv_get(&route_key("scope-key/2", &scope)?)?.is_some()
                    && self.db().v2_has_history(&route, Default::default())?,
                "backup recovery scope key is missing"
            );
        }
        self.profile.store.write(|tx| {
            ensure!(
                tx.baseline_matches_policy_v2(pin.baseline.0, &pin.workspace_row, pin.origin.as_ref())?
                    && matches!(tx.sync_row_state_v2(&pin.workspace_row)?, SyncRowStateV2::Live(_))
                    && matches!(tx.sync_row_state_v2(&pin.user_row)?, SyncRowStateV2::Live(_)),
                "backup baseline cannot activate"
            );
            tx.activate_baseline_v2(pin.baseline.0, self.profile.device.id().0 .0)?;
            sign_in::bind(tx, &self.profile.token, pin.user_row.id(), Via::Sync)?;
            let authority = state.controls.authority.context("backup recovery authority is missing")?;
            tx.adopt_backup_authority(
                AuthorityPin { workspace: state.workspace.0 .0, device: authority.device.0 .0, epoch: authority.epoch },
                &self.recovery_fences()?,
            )?;
            project_owner(tx, &state)
        })?;
        let activation = state.controls.backup.as_ref().context("backup recovery witness is missing")?.activation;
        self.pin_backup_restore(pin.workspace, locator, activation)?;
        self.reconcile()
    }
}
