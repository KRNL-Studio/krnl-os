//! Host adapter for the separately opted-in signed workspace backup service.

pub(crate) mod acknowledgements;
mod attachments;
pub mod keys;
pub(crate) mod recovered_copy;
mod restore;
pub(crate) mod schedule;
mod transport;

use anyhow::{ensure, Context, Result};
use krnl_identity::backup::{Change, ControlReceipt, OptIn};
use krnl_identity::{Control, DeviceId, Domain, Hash32, RecoveryWords, Sig, SignPub, State, UserKeys, WorkspaceId};
use krnl_sync::backup::client::{CheckpointReceipt, Client, Locator, ServiceError, Status, Transport};
use krnl_sync::backup::format::{parse_hex, BackupKeys};
use krnl_sync::backup::Proposal;
use krnl_sync::profile::now_ms;

use crate::sync_host::SyncHost;

pub use transport::HostedTransport;

/// The release build receives the receipt verification key independently of the HTTPS service.
/// An unprovisioned build has no default key and cannot enable or read hosted backup.
pub fn receipt_pin() -> Result<SignPub> {
    let pin =
        option_env!("KRNL_BACKUP_RECEIPT_PUBLIC_KEY").context("this build is not configured for hosted backup")?;
    Ok(SignPub(parse_hex(pin).context("invalid hosted backup receipt pin")?))
}

pub struct BackupHost<'a, T> {
    host: &'a SyncHost,
    client: Client<T>,
    pin: SignPub,
}

impl<'a> BackupHost<'a, HostedTransport> {
    pub fn hosted(host: &'a SyncHost, locator: Locator, workspace: WorkspaceId) -> Result<Self> {
        Ok(Self::new(host, HostedTransport, locator, workspace, receipt_pin()?))
    }
}

impl<'a, T: Transport> BackupHost<'a, T> {
    pub fn new(host: &'a SyncHost, transport: T, locator: Locator, workspace: WorkspaceId, pin: SignPub) -> Self {
        Self { host, client: Client::new(transport, locator, workspace, pin), pin }
    }

    fn state(&self) -> Result<Option<State>> {
        let profile = self.host.profile();
        if profile.workspace()?.is_none() {
            return Ok(None);
        }
        let state = profile.state()?;
        ensure!(state.workspace == self.client.target().workspace, "backup is for a different workspace");
        Ok(Some(state))
    }

    fn local_witness_matches(&self, state: &State) -> Result<bool> {
        let Some(witness) = state.controls.backup.as_ref().filter(|witness| witness.enabled()) else {
            return Ok(false);
        };
        ensure!(
            witness.receipt.backup_id.0 == self.client.target().backup_id.0 && witness.receipt_key == self.pin,
            "backup locator or trusted receipt key does not match this workspace"
        );
        Ok(true)
    }

    fn published(&self, proposal: &Proposal) -> Result<Option<ControlReceipt>> {
        let Some(state) = self.state()? else { return Ok(None) };
        let receipt = state
            .controls
            .backup
            .as_ref()
            .filter(|witness| {
                witness.receipt_key == self.pin && witness.receipt.backup_id.0 == self.client.target().backup_id.0
            })
            .map(|witness| &witness.receipt)
            .filter(|receipt| receipt.successor == proposal.successor() && receipt.request_id == proposal.request_id);
        if let Some(receipt) = receipt {
            self.host.enrollment().publish_backup_control(proposal, self.pin, receipt)?;
        }
        Ok(receipt.cloned())
    }

    pub async fn activate(
        &self,
        words: &RecoveryWords,
        acknowledgements: Vec<(DeviceId, Sig)>,
    ) -> Result<ControlReceipt> {
        let state = self.state()?.context("enable device sync before enabling backup")?;
        let device = &self.host.profile().device;
        let predecessor = state.controls.head.context("backup requires a signed sync control head")?;
        ensure!(
            state.controls.authority.is_some_and(|pin| pin.device == device.id()),
            "turn on backup from the sync authority"
        );
        let owner = UserKeys::from_words(words);
        ensure!(
            state.member(&owner.id()).is_some_and(|member| member.role == krnl_identity::Role::Owner),
            "backup words do not belong to this workspace"
        );
        let sync = self.host.enrollment();
        let proposal = if let Some(pending) = sync.pending_backup_control()? {
            let record = pending.transition()?;
            ensure!(
                matches!(record.change, Control::Backup(change) if matches!(change.as_ref(), Change::Activate(opt)
                    if opt.backup_id.0 == self.client.target().backup_id.0 && opt.receipt_key == self.pin)),
                "another backup control is pending"
            );
            pending
        } else {
            let mut opt_in =
                OptIn { backup_id: Hash32(self.client.target().backup_id.0), receipt_key: self.pin, acknowledgements };
            let signature =
                device.sign(Domain::BackupAcknowledgement, &opt_in.acknowledgement_bytes(state.workspace, predecessor));
            opt_in.acknowledgements.push((device.id(), signature));
            sync.stage_backup_control(Control::Backup(Box::new(Change::Activate(opt_in))), &owner, now_ms())?
        };
        sync.remember_backup_locator(self.client.locator())?;
        if let Some(receipt) = self.published(&proposal)? {
            return Ok(receipt);
        }
        let intent = sync.backup_control_intent(&proposal)?;
        let receipt = self.client.activate(&proposal, &intent, &owner, device).await?;
        sync.publish_backup_control(&proposal, self.pin, &receipt)?;
        Ok(receipt)
    }

    pub async fn commit_control(&self, change: Control, handoff_proof: Option<Sig>) -> Result<ControlReceipt> {
        let sync = self.host.enrollment();
        let device = &self.host.profile().device;
        let state = self.state()?.context("backup workspace is missing")?;
        ensure!(self.local_witness_matches(&state)?, "backup is off");
        if let Some(pending) = sync.pending_backup_control()? {
            if pending.transition()?.change == change {
                if let Some(receipt) = self.published(&pending)? {
                    return Ok(receipt);
                }
            }
        }
        let proposal = sync.stage_backup_control(change, device, now_ms())?;
        let intent = sync.backup_control_intent(&proposal)?;
        let receipt = self.client.commit_control(&proposal, &intent, device, handoff_proof).await?;
        sync.publish_backup_control(&proposal, self.pin, &receipt)?;
        Ok(receipt)
    }

    pub async fn disable(&self, words: &RecoveryWords) -> Result<ControlReceipt> {
        let sync = self.host.enrollment();
        let state = self.state()?.context("backup workspace is missing")?;
        let owner = UserKeys::from_words(words);
        let witness = state.controls.backup.as_ref().context("backup is off")?;
        ensure!(
            witness.owner == owner.id()
                && witness.receipt_key == self.pin
                && witness.receipt.backup_id.0 == self.client.target().backup_id.0,
            "backup words or locator do not match this workspace"
        );
        if !witness.enabled() {
            if let Some(pending) = sync.pending_backup_control()? {
                self.published(&pending)?;
            }
            sync.forget_backup_locator()?;
            return Ok(witness.receipt.clone());
        }
        let proposal = sync.stage_backup_control(Control::Backup(Box::new(Change::Disable)), &owner, now_ms())?;
        let intent = sync.backup_control_intent(&proposal)?;
        let receipt = self.client.disable(&proposal, &intent, &owner).await?;
        sync.publish_backup_control(&proposal, self.pin, &receipt)?;
        sync.forget_backup_locator()?;
        Ok(receipt)
    }

    /// Off profiles return before calling the transport. A newer service head must be
    /// caught up through native sync before even the checkpoint floor can be advanced.
    pub async fn refresh(&self) -> Result<Option<Status>> {
        let Some(state) = self.state()? else { return Ok(None) };
        if !self.local_witness_matches(&state)? {
            return Ok(None);
        }
        let sync = self.host.enrollment();
        let status = self.client.status(&self.host.profile().device, None, sync.backup_floors()?).await?;
        sync.remember_backup_status(&status)?;
        Ok(Some(status))
    }

    /// The staged ciphertext and all request IDs are retained in the encrypted sync store.
    /// A verified changed base or control head supersedes an uncommitted stage.
    pub async fn checkpoint(&self, keys: &BackupKeys) -> Result<Option<CheckpointReceipt>> {
        let Some(status) = self.refresh().await? else { return Ok(None) };
        let sync = self.host.enrollment();
        let device = &self.host.profile().device;
        let latest = status.checkpoints().first();
        let base = latest.map(|entry| entry.receipt.checkpoint.into());
        if let Some(pending) = sync.pending_backup_upload()? {
            let manifest = &pending.ciphertext.manifest;
            let staged_point = manifest.reference()?;
            let same_head = manifest.head.0 == status.receipt().successor.0
                && manifest.control_generation == status.receipt().generation;
            if same_head && base == Some(staged_point) {
                let receipt = &latest.expect("matching checkpoint receipt").receipt;
                sync.finish_backup_upload(receipt)?;
                return Ok(Some(receipt.clone()));
            }
            if same_head && base == pending.base() {
                match self.client.upload(&pending, device, sync.backup_floors()?).await {
                    Ok(receipt) => {
                        sync.finish_backup_upload(&receipt)?;
                        return Ok(Some(receipt));
                    }
                    Err(error)
                        if error.downcast_ref::<ServiceError>().is_some_and(|error| error.error == "expired") => {}
                    Err(error) => return Err(error),
                }
            }
            sync.discard_backup_upload(manifest.upload_id)?;
        }
        let (ciphertext, outbox) = sync.capture_backup(self.client.target(), base, keys, |read, state| {
            attachments::capture(read, state, device)
        })?;
        let staged = sync.stage_backup_upload(base, ciphertext, outbox)?;
        let receipt = self.client.upload(&staged, device, sync.backup_floors()?).await?;
        sync.finish_backup_upload(&receipt)?;
        Ok(Some(receipt))
    }
}

#[cfg(test)]
mod tests;
