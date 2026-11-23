//! An encrypted checkpoint contains only the pinned baseline, accepted sync history and the
//! material needed to verify and replay that frontier. It never contains a profile database.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Change, Field, Scope, TypedRowId, FORMAT};
use krnl_core::Table;
use krnl_identity::backup::CheckpointRef;
use krnl_identity::{replay, CutStream, DeviceId, Hash32, RecoveryWords, ScopeCut, SignedEntry, State};
use krnl_store::sync_seed::{BackupFence, BaselineManifestV2, BaselineOriginV2, BaselinePageV2};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use super::format::{self, BackupKeys, Ciphertext, Target};
use crate::blob_transfer::SignedBlobManifest;
use crate::keys::KeyId;
use crate::profile::welcome_v2::{check_native_owner_fields, validate_historical_member};
use crate::scope::{v2_address, v2_export_operation};
use crate::seal::{V2Batch, V2BatchKey};
use crate::store::{V2Head, V2Link, V2Stream};

const PRIVATE_FORMAT: u16 = 1;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frontier {
    pub workspace: krnl_identity::WorkspaceId,
    pub workspace_row: TypedRowId,
    pub owner_row: TypedRowId,
    pub control_head: Hash32,
    pub control_generation: u64,
    pub log_heads: Vec<Hash32>,
    pub outbox_head: u64,
    pub baseline: Hash32,
    pub streams: Vec<(V2Stream, V2Head)>,
    pub cuts: Vec<ScopeCut>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct PrivateManifest {
    format: u16,
    replay_format: u16,
    frontier: Frontier,
    payload_size: usize,
    payload_digest: [u8; 32],
    payload_parts: Vec<format::Part>,
    attachments: Vec<SignedBlobManifest>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attachment {
    pub manifest: SignedBlobManifest,
    pub bytes: Vec<u8>,
}

impl Drop for Attachment {
    fn drop(&mut self) {
        self.bytes.zeroize();
    }
}

#[derive(Deserialize, Serialize)]
pub struct ReplayKey {
    scope: Scope,
    id: KeyId,
    secret: [u8; 32],
}

impl ReplayKey {
    pub(crate) fn from_batch_key(key: &V2BatchKey) -> Self {
        Self { scope: key.scope().clone(), id: key.id(), secret: *key.secret_bytes() }
    }

    pub fn batch_key(&self) -> Result<V2BatchKey> {
        let key = V2BatchKey::new(self.scope.clone(), &self.secret)?;
        ensure!(key.id() == self.id, "backup scope key ID mismatch");
        Ok(key)
    }
}

impl Drop for ReplayKey {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

#[derive(Serialize, Deserialize)]
pub struct AcceptedBatch {
    pub stream: V2Stream,
    pub link: V2Link,
    pub batch: V2Batch,
}

#[derive(Serialize, Deserialize)]
struct ReplayPayload {
    entries: Vec<SignedEntry>,
    // The store's baseline uses JSON values, which postcard deliberately does not decode.
    baseline_json: Vec<u8>,
    history: Vec<AcceptedBatch>,
    keys: Vec<ReplayKey>,
    attachments: Vec<Attachment>,
    fences: Vec<BackupFence>,
}

impl Drop for ReplayPayload {
    fn drop(&mut self) {
        self.baseline_json.zeroize();
    }
}

pub struct Snapshot {
    pub frontier: Frontier,
    payload: ReplayPayload,
}

pub(crate) struct CapturedApp {
    pub baseline: (BaselineManifestV2, Vec<BaselinePageV2>),
    pub attachments: Vec<Attachment>,
    pub fences: Vec<BackupFence>,
    pub outbox_head: u64,
}

impl Snapshot {
    pub(crate) fn from_capture(
        state: &State,
        entries: Vec<SignedEntry>,
        streams: Vec<(V2Stream, V2Head)>,
        history: Vec<AcceptedBatch>,
        keys: Vec<ReplayKey>,
        app: CapturedApp,
    ) -> Result<Self> {
        let controls = state.shared_controls().context("backup policy is incomplete")?;
        let pin = controls.bootstrap.as_ref().context("backup workspace is not pinned")?;
        let witness = controls.backup.as_ref().filter(|w| w.enabled()).context("backup is not enabled")?;
        let owner = controls.bindings.get(&witness.owner).context("backup owner is not bound")?;
        let frontier = Frontier {
            workspace: state.workspace,
            workspace_row: TypedRowId::new(Table::Workspaces, pin.workspace_row.clone())?,
            owner_row: TypedRowId::new(Table::Users, owner.clone())?,
            control_head: witness.receipt.successor,
            control_generation: witness.receipt.generation,
            log_heads: state.heads.clone(),
            outbox_head: app.outbox_head,
            baseline: pin.baseline,
            streams,
            cuts: controls.cuts.values().cloned().collect(),
        };
        let payload = ReplayPayload {
            entries,
            baseline_json: serde_json::to_vec(&app.baseline)?,
            history,
            keys,
            attachments: app.attachments,
            fences: app.fences,
        };
        Ok(Self { frontier, payload })
    }

    pub fn entries(&self) -> &[SignedEntry] {
        &self.payload.entries
    }

    pub fn baseline(&self) -> Result<(BaselineManifestV2, Vec<BaselinePageV2>)> {
        Ok(serde_json::from_slice(&self.payload.baseline_json)?)
    }

    pub fn history(&self) -> &[AcceptedBatch] {
        &self.payload.history
    }

    pub fn keys(&self) -> &[ReplayKey] {
        &self.payload.keys
    }

    pub fn attachments(&self) -> &[Attachment] {
        &self.payload.attachments
    }

    pub fn fences(&self) -> &[BackupFence] {
        &self.payload.fences
    }

    /// The exact signed stream boundaries for the devices a recovery will retire.
    pub fn recovery_cuts(&self, state: &State) -> Result<Vec<ScopeCut>> {
        ensure!(
            state.workspace == self.frontier.workspace && state.controls.head == Some(self.frontier.control_head),
            "checkpoint is behind the witnessed recovery frontier"
        );
        let mut cuts = Vec::new();
        for (stream, head) in &self.frontier.streams {
            let address =
                CutStream { address: v2_address(&stream.scope), epoch: stream.scope.epoch, device: stream.author };
            if state.live_device(&stream.author).is_some() && !state.controls.cuts.contains_key(&address) {
                cuts.push(ScopeCut {
                    stream: address,
                    sequence: head.sequence,
                    head: head.hash.context("missing stream head")?,
                });
            }
        }
        Ok(cuts)
    }

    pub(crate) fn encrypt(self, target: Target, base: Option<CheckpointRef>, keys: &BackupKeys) -> Result<Ciphertext> {
        self.verify(target)?;
        let payload = Zeroizing::new(postcard::to_stdvec(&self.payload)?);
        let control_head = self.frontier.control_head;
        let control_generation = self.frontier.control_generation;
        let manifest = PrivateManifest {
            format: PRIVATE_FORMAT,
            replay_format: FORMAT,
            frontier: self.frontier,
            payload_size: payload.len(),
            payload_digest: format::sha256(&payload),
            payload_parts: payload.chunks(format::PAYLOAD_BYTES).map(format::Part::from_bytes).collect(),
            attachments: self.payload.attachments.iter().map(|attachment| attachment.manifest.clone()).collect(),
        };
        let manifest = Zeroizing::new(postcard::to_stdvec(&manifest)?);
        format::encrypt(target, base, control_generation, control_head, keys, &manifest, &payload)
    }

    /// Verify the exact hosted checkpoint reference and the entire private snapshot before
    /// handing it to the native restore/admission path.
    pub fn open(
        target: Target,
        words: &RecoveryWords,
        expected: CheckpointRef,
        ciphertext: &Ciphertext,
    ) -> Result<Self> {
        ensure!(ciphertext.manifest.reference()? == expected, "backup checkpoint reference mismatch");
        let format::Plaintext { manifest, payload } = format::decrypt(target, words, ciphertext)?;
        let (manifest, rest) = postcard::take_from_bytes::<PrivateManifest>(&manifest)?;
        ensure!(
            rest.is_empty() && manifest.format == PRIVATE_FORMAT && manifest.replay_format == FORMAT,
            "unsupported private backup format"
        );
        ensure!(
            manifest.frontier.control_head.0 == ciphertext.manifest.head.0
                && manifest.frontier.control_generation == ciphertext.manifest.control_generation,
            "private backup control frontier mismatch"
        );
        ensure!(
            manifest.payload_size == payload.len()
                && manifest.payload_digest == format::sha256(&payload)
                && manifest.payload_parts.len() + 1 == ciphertext.parts.len()
                && manifest
                    .payload_parts
                    .iter()
                    .copied()
                    .eq(payload.chunks(format::PAYLOAD_BYTES).map(format::Part::from_bytes)),
            "backup replay payload mismatch"
        );
        let (payload, rest) = postcard::take_from_bytes::<ReplayPayload>(&payload)?;
        ensure!(rest.is_empty(), "trailing bytes in backup payload");
        ensure!(
            manifest.attachments.iter().eq(payload.attachments.iter().map(|attachment| &attachment.manifest)),
            "private backup attachment list mismatch"
        );
        let snapshot = Self { frontier: manifest.frontier, payload };
        snapshot.verify(target)?;
        Ok(snapshot)
    }

    fn verify(&self, target: Target) -> Result<()> {
        let frontier = &self.frontier;
        ensure!(frontier.workspace == target.workspace, "backup belongs to another workspace");
        let state = replay(&frontier.workspace, self.entries())?;
        let controls = state.shared_controls().context("backup contains an unresolved signed policy")?;
        let bootstrap = controls.bootstrap.as_ref().context("backup bootstrap is missing")?;
        let witness = controls.backup.as_ref().filter(|w| w.enabled()).context("backup opt-in is absent")?;
        ensure!(
            state.waiting.is_empty()
                && witness.receipt.backup_id.0 == target.backup_id.0
                && controls.head == Some(frontier.control_head)
                && witness.receipt.generation == frontier.control_generation
                && state.heads == frontier.log_heads
                && bootstrap.workspace_row == frontier.workspace_row.id()
                && bootstrap.baseline == frontier.baseline
                && controls.bindings.get(&witness.owner).is_some_and(|row| row == frontier.owner_row.id())
                && controls.cuts.values().eq(&frontier.cuts),
            "backup does not match its signed native frontier"
        );
        let (baseline, pages) = self.baseline()?;
        ensure!(
            baseline.digest(format::sha256)? == frontier.baseline.0
                && baseline.workspace == frontier.workspace_row
                && baseline.import.as_ref().map(|origin| (origin.archive_sha256, origin.importer_plan))
                    == bootstrap.origin.as_ref().map(|origin| (origin.archive_sha256, origin.importer_plan))
                && pages.len() == baseline.pages.len(),
            "backup baseline does not match signed pins"
        );
        let mut rows = BTreeSet::new();
        let mut native_owner = false;
        let historical_users = pages
            .iter()
            .flat_map(|page| &page.rows)
            .filter(|row| row.origin == BaselineOriginV2::Imported && row.row.table() == Table::Users)
            .map(|row| &row.row)
            .collect::<BTreeSet<_>>();
        for (index, (page, digest)) in pages.iter().zip(&baseline.pages).enumerate() {
            ensure!(
                page.index as usize == index && page.digest(format::sha256)? == *digest,
                "backup baseline page mismatch"
            );
            for row in &page.rows {
                ensure!(rows.insert(&row.row), "duplicate backup baseline row");
                if row.row.table() == Table::Members && row.origin == BaselineOriginV2::Imported {
                    ensure!(bootstrap.origin.is_some(), "historical member has no signed import pin");
                    validate_historical_member(&frontier.workspace_row, row, |user| {
                        Ok(historical_users.contains(user))
                    })?;
                    continue;
                }
                // Current native baselines preserve the original owner's member ID.
                // The public name and human kind are safe only on that signed projection.
                if row.row.table() == Table::Members
                    && row.operations.iter().any(|op| {
                        matches!(&op.change, Change::Set { field: Field::Column(name), .. }
                        if matches!(name.as_str(), "kind" | "name"))
                    })
                {
                    ensure!(!native_owner, "backup repeats the native owner projection");
                    check_native_owner_fields(&state, &frontier.workspace_row, row)?;
                    native_owner = true;
                    continue;
                }

                ensure!(
                    row.operations.iter().all(|op| match row.row.table() {
                        Table::Storage => match &op.change {
                            Change::Delete => true,
                            Change::Set { field: Field::Column(name), .. } => matches!(
                                name.as_str(),
                                "_creationTime" | "workspaceId" | "size" | "sha256" | "contentType"
                            ),
                            _ => false,
                        },
                        Table::Members => match &op.change {
                            Change::Delete => true,
                            Change::Set { field: Field::Column(name), .. } =>
                                matches!(name.as_str(), "_creationTime" | "workspaceId" | "userId" | "role"),
                            _ => false,
                        },
                        _ => v2_export_operation(row.row.table(), op).as_ref() == Some(op),
                    }),
                    "pinned baseline contains device-local data"
                );
            }
        }
        let log =
            self.entries().iter().map(|entry| Ok((entry.hash(), entry.open()?))).collect::<Result<BTreeMap<_, _>>>()?;
        let mut heads = BTreeMap::<_, V2Head>::new();
        let mut keys = BTreeMap::new();
        for key in self.keys() {
            key.batch_key()?;
            ensure!(keys.insert(key.id, key).is_none(), "duplicate replay key");
        }
        for accepted in self.history() {
            let head = heads.entry(&accepted.stream).or_default();
            let checked =
                accepted.batch.authenticate(&state, &log).map_err(|why| anyhow::anyhow!("backup history: {why:?}"))?;
            ensure!(
                checked.stream() == accepted.stream
                    && checked.link() == accepted.link
                    && accepted.link.sequence == head.sequence + 1
                    && accepted.link.previous == head.hash,
                "backup history has a broken signed stream"
            );
            checked
                .open_payload(|scope, id| {
                    keys.get(&id).filter(|key| &key.scope == scope).and_then(|key| key.batch_key().ok())
                })
                .map_err(|why| anyhow::anyhow!("backup history: {why:?}"))?;
            *head = V2Head::checked(accepted.link.sequence, Some(accepted.link.hash))?;
        }
        ensure!(
            heads.into_iter().eq(frontier.streams.iter().map(|(stream, head)| (stream, *head))),
            "backup accepted heads mismatch"
        );
        let mut attachments = BTreeSet::new();
        let authority: DeviceId = controls.authority.context("backup authority is missing")?.device;
        for attachment in self.attachments() {
            let body = &attachment.manifest.body;
            ensure!(attachments.insert(&body.storage), "duplicate backup attachment");
            ensure!(
                attachment.bytes.len() as u64 == body.size && format::sha256(&attachment.bytes) == body.sha256,
                "backup attachment length or digest mismatch"
            );
            attachment.manifest.authorize(&state, &log, authority, authority, |_, _| Ok(Some(body.scope.clone())))?;
        }
        ensure!(
            self.fences().windows(2).all(|pair| pair[0].resource < pair[1].resource)
                && self.fences().iter().all(|f| !f.resource.is_empty() && f.reservation.fence.generation > 0),
            "invalid backup authority fences"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_identity::WorkspaceId;

    #[test]
    fn backup_private_manifest_and_payload_match_binary_vectors() -> Result<()> {
        let head = Hash32([0x44; 32]);
        let manifest = PrivateManifest {
            format: 1,
            replay_format: 2,
            frontier: Frontier {
                workspace: WorkspaceId(Hash32([0x11; 32])),
                workspace_row: TypedRowId::new(Table::Workspaces, "m5700000000000000000000000001vwg".into())?,
                owner_row: TypedRowId::new(Table::Users, "m1700000000000000000000000001vky".into())?,
                control_head: head,
                control_generation: 7,
                log_heads: vec![head],
                outbox_head: 23,
                baseline: Hash32([0x55; 32]),
                streams: vec![],
                cuts: vec![],
            },
            payload_size: 3,
            payload_digest: format::sha256(b"abc"),
            payload_parts: vec![format::Part::from_bytes(b"abc")],
            attachments: vec![],
        };
        assert_eq!(
            hex::encode(format::sha256(&postcard::to_stdvec(&manifest)?)),
            "9e07c8d20ebcc5a8fa5e235f46d0c18a3bcb4e7e713823232b20f42062595e84",
        );
        let payload = ReplayPayload {
            entries: vec![],
            baseline_json: b"[]".to_vec(),
            history: vec![],
            keys: vec![],
            attachments: vec![],
            fences: vec![],
        };
        assert_eq!(postcard::to_stdvec(&payload)?, b"\x00\x02[]\x00\x00\x00\x00");
        Ok(())
    }
}
