//! Reserve a signed checkpoint and bind the owner's confirmation to that exact copy.

use super::*;
use crate::backup::client::{Floors, ServiceError};
use crate::backup::format::Reference;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryPreview {
    pub checkpoint: Reference,
    pub checkpoint_at: u64,
    pub can_declare_loss: bool,
}

impl RecoveryPreview {
    fn from_entry(entry: &CheckpointEntry, lease: &Lease) -> Self {
        Self {
            checkpoint: entry.receipt.checkpoint,
            checkpoint_at: entry.receipt.at_ms,
            can_declare_loss: entry.manifest.control_generation == lease.receipt.generation
                && entry.manifest.head.0 == lease.receipt.successor.0,
        }
    }
}

impl Journal {
    fn begin<T: Transport>(target: Target, activation: Hash32, pin: SignPub) -> Self {
        Self {
            target,
            activation,
            pin,
            request: Client::<T>::new_recovery_request(),
            owner: None,
            reviewed: None,
            challenge: None,
            lease: None,
            finalizing: None,
            finalized: false,
        }
    }

    fn expired(&self, now: u64) -> bool {
        self.finalizing.is_none()
            && (self.lease.as_ref().is_some_and(|lease| lease.expires_at() <= now)
                || (self.lease.is_none()
                    && self.challenge.as_ref().is_some_and(|challenge| challenge.expires_at() <= now)))
    }

    pub(super) async fn reserve<T: Transport>(
        sync: &V2Profile,
        client: &Client<T>,
        trust: RestoreTrust,
        owner: &UserKeys,
    ) -> Result<Self> {
        sync.check_backup_restore_target()?;
        let RestoreTrust { activation, pin } = trust;
        let target = client.target();
        let saved = sync.restore_journal()?.map(|bytes| serde_json::from_slice::<Self>(&bytes)).transpose()?;
        let mut journal = match saved {
            Some(saved) if saved.expired(now_ms()) => Self::begin::<T>(target, activation, pin),
            Some(saved) if saved.target == target && saved.pin == pin && saved.activation == activation => saved,
            Some(saved) if saved.lease.is_some() || saved.finalizing.is_some() => {
                anyhow::bail!("backup kit differs from this staged restore");
            }
            _ => Self::begin::<T>(target, activation, pin),
        };
        ensure!(journal.owner.is_none_or(|saved| saved == owner.id()), "wrong recovery words");
        if journal.challenge.is_none() {
            journal.challenge = Some(client.challenge(journal.request, now_ms()).await?);
            journal.save(sync)?;
        }
        if journal.lease.is_none() {
            let challenge = journal.challenge.as_ref().context("restore challenge is missing")?;
            journal.lease = Some(
                client
                    .reserve(journal.request, challenge, owner, sync.restore_device(), now_ms(), Floors::default())
                    .await?,
            );
            journal.owner = Some(owner.id());
            journal.save(sync)?;
        }
        Ok(journal)
    }

    pub(super) async fn checkpoint<T: Transport>(
        &self,
        sync: &V2Profile,
        client: &Client<T>,
    ) -> Result<CheckpointEntry> {
        if let Some(stage) = &self.finalizing {
            return Ok(stage.entry.clone());
        }
        let lease = self.lease.as_ref().context("restore reservation is missing")?;
        let fresh = sync.restore_device();
        let read: Result<CheckpointEntry> = async {
            client.verify_recovery_chain(lease, fresh, self.activation).await?;
            let status = client.status(fresh, Some(lease), Floors::default()).await?;
            ensure!(status.receipt() == &lease.receipt, "reserved backup control head changed");
            let entry = status.checkpoints().first().context("there is no complete backup checkpoint")?;
            ensure!(Some(entry.receipt.checkpoint.into()) == lease.checkpoint, "reserved backup checkpoint changed");
            Ok(entry.clone())
        }
        .await;
        if let Err(error) = &read {
            if error
                .downcast_ref::<ServiceError>()
                .is_some_and(|service| matches!(service.error.as_str(), "expired" | "stale_state"))
            {
                // No native proposal exists yet. The next preview can request a fresh lease.
                Self::begin::<T>(self.target, self.activation, self.pin).save(sync)?;
            }
        }
        read
    }
}

/// Previewing may reserve the latest checkpoint, but it sends no authority-changing request.
pub async fn preview<T: Transport>(
    sync: &V2Profile,
    client: &Client<T>,
    trust: RestoreTrust,
    words: &RecoveryWords,
) -> Result<RecoveryPreview> {
    let mut journal = Journal::reserve(sync, client, trust, &UserKeys::from_words(words)).await?;
    let entry = journal.checkpoint(sync, client).await?;
    journal.reviewed = Some(entry.receipt.checkpoint);
    journal.save(sync)?;
    Ok(RecoveryPreview::from_entry(&entry, journal.lease.as_ref().context("restore reservation is missing")?))
}

/// A verified historical checkpoint. This never proposes a control successor.
pub struct ReadOnlyCheckpoint {
    pub snapshot: Snapshot,
    pub reference: krnl_identity::backup::CheckpointRef,
    pub at_ms: u64,
}

pub async fn open_read_only<T: Transport>(
    sync: &V2Profile,
    client: &Client<T>,
    trust: RestoreTrust,
    words: &RecoveryWords,
    reviewed: Reference,
) -> Result<ReadOnlyCheckpoint> {
    let activation = trust.activation;
    let pin = trust.pin;
    let owner = UserKeys::from_words(words);
    let journal = Journal::reserve(sync, client, trust, &owner).await?;
    ensure!(journal.finalizing.is_none(), "writable recovery has already started");
    let entry = journal.checkpoint(sync, client).await?;
    ensure!(entry.receipt.checkpoint == reviewed, "the confirmed backup checkpoint changed");
    ensure!(journal.reviewed == Some(reviewed), "review the signed backup checkpoint before opening a copy");
    let lease = journal.lease.as_ref().context("restore reservation is missing")?;
    ensure!(
        entry.manifest.control_generation < lease.receipt.generation,
        "the checkpoint is not behind the signed control head"
    );
    let ciphertext = client.download(&entry, sync.restore_device(), Some(lease)).await?;
    let target = client.target();
    let reference = reviewed.into();
    let snapshot = Snapshot::open(target, words, reference, &ciphertext)?;
    let state = krnl_identity::replay(&target.workspace, snapshot.entries())?;
    let witness = state.controls.backup.context("backup witness is missing")?;
    ensure!(
        witness.activation == activation && witness.receipt_key == pin && witness.owner == owner.id(),
        "backup checkpoint differs from the kit or witnessed owner"
    );
    Ok(ReadOnlyCheckpoint { snapshot, reference, at_ms: entry.receipt.at_ms })
}
