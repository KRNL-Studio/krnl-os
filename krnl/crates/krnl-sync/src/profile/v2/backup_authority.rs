//! Stable execution eligibility for one native singleton operation.

use krnl_identity::{AuthorityEpoch, Domain, Sig};
use krnl_store::sync_authority_store::{AuthorityPin, AuthorityTransfer};

use super::*;
use crate::backup::client::{Floors, Journal, Locator, Status};

const KIT_ACKNOWLEDGED: &str = "backup/kit-acknowledged/1";
const LOCATOR: &str = "backup/authority-locator/1";

impl V2Profile {
    pub fn backup_locator(&self) -> Result<Option<Locator>> {
        self.db().kv_get(LOCATOR)?.map(|value| Locator::from_kit(std::str::from_utf8(&value)?)).transpose()
    }

    pub fn remember_backup_locator(&self, locator: &Locator) -> Result<()> {
        self.db().kv_set(LOCATOR, locator.kit_value().as_bytes())
    }

    pub(super) fn pin_backup_restore(
        &self,
        workspace: WorkspaceId,
        locator: &Locator,
        activation: Hash32,
    ) -> Result<()> {
        self.db().kv_set_all(&[
            ("workspace", &postcard::to_stdvec(&workspace)?),
            (LOCATOR, locator.kit_value().as_bytes()),
            (KIT_ACKNOWLEDGED, &activation.0),
        ])
    }

    /// The last complete checkpoint remains visible when a control advance needs a new one.
    pub fn backup_checkpoint_progress(&self) -> Result<(u64, Option<u64>, bool)> {
        let _gate = self.profile.busy.lock().unwrap();
        let journal = Journal(self.db());
        let floor = journal.floor()?;
        let obsolete = match floor.as_ref() {
            Some(receipt) => self.graph()?.0.controls.head != Some(Hash32(receipt.head.0)),
            None => false,
        };
        Ok((journal.completed_outbox()?, floor.map(|receipt| receipt.at_ms), obsolete || journal.has_pending()?))
    }

    pub fn backup_kit_pending(&self, activation: Hash32) -> Result<bool> {
        Ok(self.db().kv_get(KIT_ACKNOWLEDGED)?.is_none_or(|saved| saved.as_slice() != activation.0))
    }

    pub fn acknowledge_backup_kit(&self, activation: Hash32) -> Result<()> {
        let _gate = self.profile.busy.lock().unwrap();
        let (state, _) = self.graph()?;
        let controls = state.shared_controls().context("backup policy is unavailable")?;
        ensure!(
            controls.authority.is_some_and(|authority| authority.device == self.profile.device.id())
                && controls.backup.as_ref().is_some_and(|w| w.enabled() && w.activation == activation),
            "the recovery kit is for a different backup activation"
        );
        self.db().kv_set(KIT_ACKNOWLEDGED, &activation.0)
    }

    pub fn forget_backup_locator(&self) -> Result<()> {
        self.db().kv_delete(LOCATOR)
    }

    /// Read the committed V2 pin without resuming work that might need the application writer.
    pub fn backup_state(&self) -> Result<Option<State>> {
        let Some(pin) = self.db().kv_get(MODE)? else { return Ok(None) };
        let workspace = postcard::from_bytes(&pin)?;
        Ok(Some(replay_opened(&workspace, &self.profile.opened()?)?))
    }

    pub fn backup_authority_required(&self) -> Result<bool> {
        if self.pending_backup_control()?.is_some() {
            return Ok(true);
        }
        Ok(self.backup_state()?.and_then(|state| state.controls.backup).is_some_and(|w| w.enabled() || w.recovered))
    }

    /// Check a newly authenticated status inside the same policy guard as the effect.
    /// When the app writer is already held, waiting for another thread's policy lock
    /// could deadlock against publication. Refuse that execution and let the caller retry.
    pub fn with_backup_authority<R>(
        &self,
        app_writer: Option<&krnl_store::Write<'_>>,
        status: impl FnOnce(&State, Floors) -> Result<Option<Status>>,
        effect: impl FnOnce(&State) -> Result<R>,
    ) -> Result<R> {
        let _gate = if app_writer.is_some() {
            self.profile.busy.try_lock().map_err(|_| krnl_store::sync_authority_store::Refusal::Unavailable)?
        } else {
            self.profile.busy.lock().unwrap()
        };
        let state = if app_writer.is_some() {
            ensure!(self.db().pending_v2_removal()?.is_none(), krnl_store::sync_authority_store::Refusal::Unavailable);
            self.backup_state()?.context("backup authority policy is unavailable")?
        } else {
            self.finish_new_place()?;
            self.graph()?.0
        };
        let controls = state.shared_controls().context("backup authority policy is unavailable")?;
        ensure!(state.waiting.is_empty(), "v2 policy is not ready for authority work");
        if app_writer.is_none() {
            ensure!(self.is_active(&state)?, "v2 policy is not ready for shared writes");
            self.reconcile()?;
        }
        let enabled = controls.backup.as_ref().filter(|w| w.enabled());
        if enabled.is_none() && self.pending_backup_control()?.is_some() {
            anyhow::bail!("backup activation is pending");
        }
        let status = if let Some(witness) = enabled {
            let floors = Floors {
                control: Some((witness.receipt.generation, witness.receipt.successor)),
                checkpoint: Journal(self.db()).floor()?.map(|receipt| receipt.checkpoint.into()),
            };
            status(&state, floors)?
        } else {
            None
        };
        let reconciled = if controls.backup.as_ref().is_some_and(|w| w.recovered) {
            let authority = controls.authority.context("backup authority is unavailable")?;
            let pin =
                AuthorityPin { workspace: state.workspace.0 .0, device: authority.device.0 .0, epoch: authority.epoch };
            match app_writer {
                Some(write) => write.backup_authority_reconciled(pin)?,
                None => self.profile.store.read(|read| read.backup_authority_reconciled(pin))?,
            }
        } else {
            false
        };
        crate::backup::require_current_authority(
            &state,
            self.profile.device.id(),
            status.as_ref().map(Status::receipt),
            reconciled,
        )?;
        effect(&state)
    }
}

impl V2Profile {
    // Follow only accepted controls. A rotation after recovery leaves the authority
    // epoch unchanged and does not change the identity of the retiring device.
    fn backup_recovery_pins(&self) -> Result<(AuthorityPin, AuthorityPin)> {
        let (state, log) = self.graph()?;
        let controls = state.shared_controls().context("backup recovery policy is unavailable")?;
        let authority = controls.authority.context("backup recovery authority is missing")?;
        let pin =
            |a: AuthorityEpoch| AuthorityPin { workspace: state.workspace.0 .0, epoch: a.epoch, device: a.device.0 .0 };
        let mut head = controls.head.context("backup recovery head is missing")?;
        while let Some(record) = log.get(&head).and_then(|entry| entry.control.as_ref()) {
            if matches!(&record.change, Control::Backup(change) if matches!(change.as_ref(), krnl_identity::backup::Change::Recover { .. }))
            {
                let previous = replay_at(&state.workspace, &log, &[record.predecessor])?
                    .and_then(|past| past.controls.authority)
                    .context("backup predecessor authority is missing")?;
                ensure!(
                    previous.epoch.checked_add(1) == Some(authority.epoch),
                    "backup recovery is no longer the current authority epoch"
                );
                return Ok((pin(previous), pin(authority)));
            }
            head = record.predecessor;
        }
        anyhow::bail!("no accepted backup recovery")
    }

    /// A surviving, trusted predecessor can export proof after its ledger has definitive
    /// outcomes for all work. The retirement is durable before signing the exported ledger.
    pub fn backup_authority_retirement(&self) -> Result<(Vec<u8>, Sig)> {
        let _gate = self.profile.busy.lock().unwrap();
        let (from, to) = self.backup_recovery_pins()?;
        ensure!(from.device == self.profile.device.id().0 .0, "this device is not the retiring authority");
        let transfer = self.profile.store.write(|tx| {
            tx.drain_or_confirm_authority_retirement(from)?;
            tx.retire_authority(from, to)?;
            tx.authority_transfer(from, to)
        })?;
        let bytes = serde_json::to_vec(&transfer)?;
        let signature = self.profile.device.sign(Domain::BackupAuthorityRetirement, &bytes);
        Ok((bytes, signature))
    }

    /// An explicit transfer from a trusted predecessor can reconcile the closed ledger.
    /// In total loss there is no predecessor proof and the execution fence stays closed.
    pub fn reconcile_backup_authority(&self, bytes: &[u8], signature: &Sig) -> Result<()> {
        let _gate = self.profile.busy.lock().unwrap();
        let (from, to) = self.backup_recovery_pins()?;
        ensure!(to.device == self.profile.device.id().0 .0, "this device is not the recovered authority");
        krnl_identity::SignPub(from.device).verify(Domain::BackupAuthorityRetirement, bytes, signature)?;
        let transfer: AuthorityTransfer = serde_json::from_slice(bytes)?;
        self.profile.store.write(|tx| tx.reconcile_backup_authority(from, to, &transfer))
    }
}
