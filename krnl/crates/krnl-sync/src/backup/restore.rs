//! Verified download and restartable recovery on a private native staging profile.

use anyhow::{ensure, Context, Result};
use krnl_identity::{Hash32, RecoveryWords, SignPub, State, UserKeys};
use krnl_store::Write;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::client::{Challenge, CheckpointEntry, Client, Floors, Lease, RequestId, Transport};
use super::export::{Attachment, Snapshot};
use super::format::Target;
use super::Proposal;
use crate::profile::{now_ms, V2Profile};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    target: Target,
    activation: Hash32,
    pin: SignPub,
    request: RequestId,
    challenge: Option<Challenge>,
    lease: Option<Lease>,
    finalizing: Option<Finalizing>,
    finalized: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Finalizing {
    entry: CheckpointEntry,
    proposal: Proposal,
}

impl Journal {
    fn save(&self, sync: &V2Profile) -> Result<()> {
        sync.save_restore_journal(&Zeroizing::new(serde_json::to_vec(self)?))
    }
}

pub struct RestoreTrust {
    pub pin: SignPub,
    pub activation: Hash32,
}

/// Caller holds the staging profile's lifecycle lock and keeps its local API closed until
/// success. Call again with the same kit and profile after interruption. Words are never
/// persisted. The same request, lease and proposal are reused across finalize retries.
pub async fn restore<T: Transport>(
    sync: &V2Profile,
    client: &Client<T>,
    trust: RestoreTrust,
    words: &RecoveryWords,
    device_name: &str,
    project: (
        impl FnOnce(&Write<'_>, &State, &[Attachment]) -> Result<()>,
        impl FnOnce(&Write<'_>, &State) -> Result<()>,
    ),
) -> Result<()> {
    sync.check_backup_restore_target()?;
    let RestoreTrust { pin, activation } = trust;
    let target = client.target();
    let saved = sync.restore_journal()?.map(|bytes| serde_json::from_slice::<Journal>(&bytes)).transpose()?;
    let mut journal = match saved {
        Some(saved) if saved.target == target && saved.pin == pin && saved.activation == activation => saved,
        Some(saved) if saved.lease.is_some() || saved.finalizing.is_some() => {
            anyhow::bail!("backup kit differs from this staged restore");
        }
        _ => {
            // A request that did not acquire a reservation may have used a mistyped kit.
            let stage = Journal {
                target,
                activation,
                pin,
                request: Client::<T>::new_recovery_request(),
                challenge: None,
                lease: None,
                finalizing: None,
                finalized: false,
            };
            stage.save(sync)?;
            stage
        }
    };
    let owner = UserKeys::from_words(words);
    let fresh = sync.restore_device();
    if journal.challenge.is_none() {
        journal.challenge = Some(client.challenge(journal.request, now_ms()).await?);
        journal.save(sync)?;
    }
    if journal.lease.is_none() {
        let challenge = journal.challenge.as_ref().context("restore challenge is missing")?;
        journal.lease =
            Some(client.reserve(journal.request, challenge, &owner, fresh, now_ms(), Floors::default()).await?);
        journal.save(sync)?;
    }
    let lease = journal.lease.as_ref().context("restore reservation is missing")?;
    if journal.finalizing.is_none() {
        client.verify_recovery_chain(lease, fresh, activation).await?;
        let status = client.status(fresh, Some(lease), Floors::default()).await?;
        let entry = status.checkpoints().first().context("there is no complete backup checkpoint")?;
        let point = lease.checkpoint.context("there is no reserved backup checkpoint")?;
        ensure!(
            entry.manifest.control_generation == lease.receipt.generation
                && entry.manifest.head.0 == lease.receipt.successor.0,
            "latest backup is behind the witnessed head and cannot be opened for writing"
        );
        let ciphertext = client.download(entry, fresh, Some(lease)).await?;
        let snapshot = Snapshot::open(target, words, point, &ciphertext)?;
        let current = krnl_identity::replay(&target.workspace, snapshot.entries())?;
        let witness = current.controls.backup.as_ref().context("backup witness is missing")?;
        ensure!(
            witness.activation == activation && witness.receipt_key == pin && witness.receipt == lease.receipt,
            "backup checkpoint differs from the kit or witnessed control head"
        );
        let proposal = sync.replay_backup(&snapshot, point, &owner, device_name, project.0)?;
        journal.finalizing = Some(Finalizing { entry: entry.clone(), proposal });
        journal.save(sync)?;
    }
    if !journal.finalized {
        let stage = journal.finalizing.as_ref().context("backup checkpoint replay is incomplete")?;
        // Local publication may already have committed if the previous launch stopped
        // between recording the receipt and advancing this journal.
        let state = sync.restore_state()?;
        let receipt = if let Some(witness) = state.controls.backup.as_ref().filter(|witness| {
            witness.receipt.kind == krnl_identity::backup::ReceiptKind::Recover
                && witness.receipt.successor == stage.proposal.successor()
                && witness.receipt.request_id == stage.proposal.request_id
        }) {
            ensure!(witness.owner == owner.id(), "wrong recovery words");
            witness.receipt.clone()
        } else {
            let intent = sync.backup_control_intent(&stage.proposal)?;
            // Replaying the exact request also works after a finalized lease stops
            // accepting reads. The signed receipt is checked against the native proposal.
            client.finalize_staged(lease, &stage.entry, &stage.proposal, &intent, &owner).await?
        };
        sync.record_backup_recovery(&stage.proposal, pin, &receipt)?;
        journal.finalized = true;
        journal.save(sync)?;
    }

    let current = sync.restore_state()?;
    let witness = current.controls.backup.as_ref().context("backup witness is missing")?;
    ensure!(witness.owner == owner.id(), "wrong recovery words");
    if let Some(proposal) = sync.pending_backup_control()? {
        if proposal.successor() == witness.receipt.successor && proposal.request_id == witness.receipt.request_id {
            sync.publish_backup_control(&proposal, pin, &witness.receipt)?;
        }
    }
    for (scope, change) in sync.backup_rotations()? {
        if let Some(change) = change {
            let proposal = sync.stage_backup_control(change, fresh, now_ms())?;
            let intent = sync.backup_control_intent(&proposal)?;
            let receipt = client.commit_control(&proposal, &intent, fresh, None).await?;
            sync.publish_backup_control(&proposal, pin, &receipt)?;
        }
        sync.publish_keys(&scope)?;
    }
    let status = client.status(fresh, None, sync.backup_floors()?).await?;
    sync.remember_backup_status(&status)?;
    sync.activate_backup_restore(client.locator(), project.1)
}
