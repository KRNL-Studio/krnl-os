//! Replay verified checkpoint data while the profile is closed.

use super::*;
use crate::backup::export::{Attachment, Snapshot};
use krnl_identity::{UserId, UserKeys};

impl V2Profile {
    /// This keeps the app profile closed. Only the signed snapshot's data is materialized.
    pub fn materialize_backup(
        &self,
        snapshot: &Snapshot,
        checkpoint: CheckpointRef,
        owner: UserId,
        publish_files: impl FnOnce(&Write<'_>, &State, &[Attachment]) -> Result<()>,
    ) -> Result<State> {
        let _gate = self.profile.busy.lock().unwrap();
        self.materialize_backup_locked(snapshot, checkpoint, owner, publish_files)
    }

    fn materialize_backup_locked(
        &self,
        snapshot: &Snapshot,
        checkpoint: CheckpointRef,
        owner: UserId,
        publish_files: impl FnOnce(&Write<'_>, &State, &[Attachment]) -> Result<()>,
    ) -> Result<State> {
        self.check_backup_restore_target_locked()?;
        let frontier = &snapshot.frontier;
        let state = replay(&frontier.workspace, snapshot.entries())?;
        let witness = state.controls.backup.as_ref().context("backup witness is missing")?;
        ensure!(witness.owner == owner, "recovery words do not match the backup owner");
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
        Ok(state)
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
        let state = self.materialize_backup_locked(snapshot, checkpoint, owner.id(), publish_files)?;
        self.db().kv_set(RECOVERY_FENCES, &postcard::to_stdvec(snapshot.fences())?)?;

        let change = Control::Backup(Box::new(krnl_identity::backup::Change::Recover {
            device: self.profile.card(owner.id(), device_name)?,
            checkpoint,
            cuts: snapshot.recovery_cuts(&state)?,
        }));
        drop(gate);
        self.stage_backup_control(change, owner, now_ms())
    }
}
