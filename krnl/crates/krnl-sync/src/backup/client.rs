//! Signed hosted backup requests. The host supplies a bounded HTTPS transport at the pinned
//! origin. The protocol has no hosted login and never follows redirects.

use std::future::Future;

use anyhow::{ensure, Context, Result};
use krnl_identity::backup::{CheckpointRef, ControlReceipt, ReceiptKind, MAX_COUNTER};
use krnl_identity::log::BackupIntent;
use krnl_identity::{DeviceKeys, Domain, Hash32, Sig, SignPub, UserKeys, WorkspaceId};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::format::{canonical, parse_hex, sha256, Ciphertext, Hex, Manifest, Reference, Target, PART_BYTES};
use super::Proposal;

const REQUEST_BYTES: usize = 64 * 1024;
const RESPONSE_BYTES: usize = 256 * 1024;
pub const HOSTED_ORIGIN: &str = "https://os.krnl.studio";
const JSON: &str = "application/json";
const OCTETS: &str = "application/octet-stream";

pub type RequestId = Hex<16>;

fn request_id() -> RequestId {
    Hex(krnl_identity::crypto::random32()[..16].try_into().expect("16 random bytes"))
}

pub struct Locator(Zeroizing<[u8; 32]>);

impl Locator {
    pub fn generate() -> Self {
        Self(krnl_identity::crypto::random32())
    }

    pub fn from_kit(value: &str) -> Result<Self> {
        let value = value.strip_prefix("krnl-backup-v1:").context("invalid backup locator version")?;
        Ok(Self(Zeroizing::new(parse_hex(value)?)))
    }

    pub fn kit_value(&self) -> Zeroizing<String> {
        Zeroizing::new(format!("krnl-backup-v1:{}", hex::encode(*self.0)))
    }

    pub(super) fn from_raw(bytes: Zeroizing<[u8; 32]>) -> Self {
        Self(bytes)
    }

    pub(super) fn raw_bytes(&self) -> &[u8; 32] {
        &self.0
    }

    pub fn backup_id(&self) -> Hex<32> {
        Hex(sha256(self.0.as_ref()))
    }

    fn path(&self, operation: &str) -> Zeroizing<String> {
        Zeroizing::new(format!("/api/backup/v1/{}/{operation}", hex::encode(*self.0)))
    }
}

#[derive(Clone, Copy)]
pub enum Method {
    Post,
    Put,
}

pub struct HttpRequest {
    pub method: Method,
    pub path: Zeroizing<String>,
    pub content_type: &'static str,
    pub part_signature: Option<(RequestId, Hex<64>)>,
    pub body: Vec<u8>,
    pub response_limit: usize,
}

pub struct HttpResponse {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
}

/// Send to a fixed trusted HTTPS origin, without redirect, cookies or profile credentials.
/// Enforce the supplied response limit while reading the stream. The path, headers and body
/// contain private backup material, so this adapter must keep them out of diagnostics.
pub trait Transport: Send + Sync {
    fn send(&self, request: HttpRequest) -> impl Future<Output = Result<HttpResponse>> + Send;
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServiceError {
    pub error: String,
    pub message: String,
}

impl std::fmt::Display for ServiceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.error)
    }
}

impl std::error::Error for ServiceError {}

#[derive(Clone, Copy)]
enum SigningKey<'a> {
    Device(&'a DeviceKeys),
    Owner(&'a UserKeys),
}

impl SigningKey<'_> {
    fn request(self, value: &[u8]) -> Hex<64> {
        Hex(match self {
            Self::Device(key) => key.sign(Domain::BackupRequest, value),
            Self::Owner(key) => key.sign(Domain::BackupRequest, value),
        }
        .0)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Envelope {
    request_id: RequestId,
    data: Value,
    signature: Hex<64>,
    proof: Option<Hex<64>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum WireKind {
    Activate,
    Control,
    Recover,
    Disable,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireControl {
    kind: WireKind,
    workspace: Hex<32>,
    backup_id: Hex<32>,
    predecessor: Hex<32>,
    successor: Hex<32>,
    generation: u64,
    #[serde(deserialize_with = "Option::deserialize")]
    authority_key: Option<Hex<32>>,
    #[serde(deserialize_with = "Option::deserialize")]
    checkpoint: Option<Reference>,
    at_ms: u64,
    request_id: RequestId,
    signature: Hex<64>,
}

impl From<WireControl> for ControlReceipt {
    fn from(wire: WireControl) -> Self {
        Self {
            kind: match wire.kind {
                WireKind::Activate => ReceiptKind::Activate,
                WireKind::Control => ReceiptKind::Control,
                WireKind::Recover => ReceiptKind::Recover,
                WireKind::Disable => ReceiptKind::Disable,
            },
            workspace: WorkspaceId(Hash32(wire.workspace.0)),
            backup_id: Hash32(wire.backup_id.0),
            predecessor: Hash32(wire.predecessor.0),
            successor: Hash32(wire.successor.0),
            generation: wire.generation,
            authority: wire.authority_key.map(|key| SignPub(key.0)),
            checkpoint: wire.checkpoint.map(Into::into),
            at_ms: wire.at_ms,
            request_id: wire.request_id.0,
            signature: Sig(wire.signature.0),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckpointReceipt {
    pub workspace: Hex<32>,
    pub backup_id: Hex<32>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub predecessor: Option<Reference>,
    pub checkpoint: Reference,
    pub head: Hex<32>,
    pub control_generation: u64,
    pub at_ms: u64,
    pub request_id: RequestId,
    pub signature: Hex<64>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CheckpointEntry {
    pub manifest: Manifest,
    pub receipt: CheckpointReceipt,
}

pub struct Status {
    receipt: ControlReceipt,
    checkpoints: Vec<CheckpointEntry>,
}

impl Status {
    pub fn receipt(&self) -> &ControlReceipt {
        &self.receipt
    }

    pub fn checkpoints(&self) -> &[CheckpointEntry] {
        &self.checkpoints
    }
}

#[derive(Clone, Copy, Default)]
pub struct Floors {
    pub control: Option<(u64, Hash32)>,
    pub checkpoint: Option<CheckpointRef>,
}

impl Floors {
    fn check(self, control: &ControlReceipt, checkpoint: Option<CheckpointRef>) -> Result<()> {
        if let Some((generation, head)) = self.control {
            ensure!(
                control.generation > generation || (control.generation == generation && control.successor == head),
                "hosted backup control floor would roll back"
            );
        }
        if let Some(floor) = self.checkpoint {
            ensure!(
                checkpoint.is_some_and(|p| p.generation > floor.generation || p == floor),
                "hosted backup checkpoint floor would roll back"
            );
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Challenge {
    nonce: Hex<32>,
    expires_at: u64,
    state_hash: Hex<32>,
    signature: Hex<64>,
}

impl Challenge {
    pub(super) fn expires_at(&self) -> u64 {
        self.expires_at
    }
}

#[derive(Deserialize, Serialize)]
pub struct Lease {
    id: RequestId,
    expires_at: u64,
    authority: SignPub,
    pub receipt: ControlReceipt,
    pub checkpoint: Option<CheckpointRef>,
}

impl Lease {
    pub fn expires_at(&self) -> u64 {
        self.expires_at
    }
}

#[derive(Deserialize, Serialize)]
pub struct Upload {
    #[serde(deserialize_with = "Option::deserialize")]
    base: Option<Reference>,
    pub ciphertext: Ciphertext,
    part_ids: Vec<RequestId>,
    commit_id: RequestId,
}

impl Upload {
    pub fn new(base: Option<CheckpointRef>, ciphertext: Ciphertext) -> Result<Self> {
        ciphertext.verify_parts()?;
        let part_ids = ciphertext.parts.iter().map(|_| request_id()).collect();
        let upload = Self { base: base.map(Into::into), ciphertext, part_ids, commit_id: request_id() };
        upload.validate()?;
        Ok(upload)
    }

    pub fn base(&self) -> Option<CheckpointRef> {
        self.base.map(Into::into)
    }

    fn validate(&self) -> Result<()> {
        self.ciphertext.verify_parts()?;
        let generation = self.base.map_or(0, |base| base.generation);
        ensure!(
            generation.checked_add(1) == Some(self.ciphertext.manifest.generation)
                && self.part_ids.len() == self.ciphertext.parts.len(),
            "invalid staged backup upload"
        );
        Ok(())
    }
}

const UPLOAD_PENDING: &str = "backup/upload-pending/1";
const PENDING_OUTBOX: &str = "backup/pending-outbox/1";
const COMPLETED_OUTBOX: &str = "backup/completed-outbox/1";
const CHECKPOINT_FLOOR: &str = "backup/checkpoint-floor/1";

/// The profile gate serializes journal updates with native control publication.
pub(crate) struct Journal<'a>(pub &'a crate::store::SyncDb);

impl Journal<'_> {
    pub fn pending(&self) -> Result<Option<Upload>> {
        self.0
            .kv_get(UPLOAD_PENDING)?
            .map(|bytes| {
                let staged: Upload = postcard::from_bytes(&bytes)?;
                staged.validate()?;
                Ok(staged)
            })
            .transpose()
    }

    pub fn stage(&self, upload: &Upload, outbox: u64) -> Result<()> {
        ensure!(self.pending()?.is_none(), "another backup upload is already staged");
        upload.validate()?;
        self.0.kv_set_all(&[(UPLOAD_PENDING, &postcard::to_stdvec(upload)?), (PENDING_OUTBOX, &outbox.to_le_bytes())])
    }

    pub fn floor(&self) -> Result<Option<CheckpointReceipt>> {
        self.0.kv_get(CHECKPOINT_FLOOR)?.map(|bytes| Ok(postcard::from_bytes(&bytes)?)).transpose()
    }

    pub fn remember(&self, receipt: &CheckpointReceipt) -> Result<()> {
        if let Some(previous) = self.floor()? {
            ensure!(
                previous == *receipt || previous.checkpoint.generation < receipt.checkpoint.generation,
                "backup checkpoint floor would roll back"
            );
        }
        self.0.kv_set(CHECKPOINT_FLOOR, &postcard::to_stdvec(receipt)?)
    }

    pub fn has_pending(&self) -> Result<bool> {
        self.0.kv_has(UPLOAD_PENDING)
    }

    pub fn completed_outbox(&self) -> Result<u64> {
        self.0
            .kv_get(COMPLETED_OUTBOX)?
            .map(|bytes| Ok(u64::from_le_bytes(bytes.as_slice().try_into()?)))
            .transpose()
            .map(Option::unwrap_or_default)
    }

    pub fn remember_completed(&self, receipt: &CheckpointReceipt) -> Result<()> {
        self.remember(receipt)?;
        if let Some(outbox) = self.0.kv_get(PENDING_OUTBOX)? {
            self.0.kv_set(COMPLETED_OUTBOX, &outbox)?;
        }
        Ok(())
    }

    pub fn disable(&self) -> Result<()> {
        self.0.kv_delete(UPLOAD_PENDING)?;
        self.0.kv_delete(PENDING_OUTBOX)?;
        self.0.kv_delete(COMPLETED_OUTBOX)?;
        self.0.kv_delete(CHECKPOINT_FLOOR)
    }

    pub fn clear(&self, upload_id: Hex<16>) -> Result<()> {
        let Some(staged) = self.pending()? else { return Ok(()) };
        ensure!(staged.ciphertext.manifest.upload_id == upload_id, "another backup upload is staged");
        self.0.kv_delete(UPLOAD_PENDING)?;
        self.0.kv_delete(PENDING_OUTBOX)
    }
}

impl Upload {
    pub(crate) fn verify_receipt(&self, target: Target, key: SignPub, receipt: &CheckpointReceipt) -> Result<()> {
        verify_checkpoint(target, key, &self.ciphertext.manifest, receipt)?;
        ensure!(
            receipt.request_id == self.commit_id && receipt.predecessor == self.base,
            "hosted backup checkpoint receipt is for a different request or base"
        );
        Ok(())
    }
}

fn verify_checkpoint(
    target: Target,
    key: SignPub,
    manifest: &Manifest,
    receipt: &CheckpointReceipt,
) -> Result<CheckpointRef> {
    let point = manifest.reference()?;
    ensure!(
        receipt.workspace.0 == target.workspace.0 .0
            && receipt.backup_id == target.backup_id
            && CheckpointRef::from(receipt.checkpoint) == point
            && receipt.head == manifest.head
            && receipt.control_generation == manifest.control_generation
            && receipt.at_ms <= MAX_COUNTER
            && receipt.predecessor.map_or(Some(1), |p| p.generation.checked_add(1)) == Some(point.generation),
        "hosted backup checkpoint receipt bindings differ"
    );
    let mut unsigned = serde_json::to_value(receipt)?;
    unsigned.as_object_mut().expect("receipt object").remove("signature");
    key.verify(Domain::BackupCheckpointReceipt, &canonical(&unsigned)?, &Sig(receipt.signature.0))?;
    Ok(point)
}

pub struct Client<T> {
    transport: T,
    locator: Locator,
    target: Target,
    receipt_key: SignPub,
}

impl<T: Transport> Client<T> {
    pub fn new(transport: T, locator: Locator, workspace: WorkspaceId, receipt_key: SignPub) -> Self {
        let target = Target { workspace, backup_id: locator.backup_id() };
        Self { transport, locator, target, receipt_key }
    }

    pub fn locator(&self) -> &Locator {
        &self.locator
    }

    pub fn target(&self) -> Target {
        self.target
    }

    fn signature(
        &self,
        operation: &str,
        id: RequestId,
        data: &Value,
        key: SigningKey<'_>,
        proof: Option<SigningKey<'_>>,
    ) -> Result<(Hex<64>, Option<Hex<64>>)> {
        let raw_locator = Hex(*self.locator.0);
        let value = Zeroizing::new(canonical(&(raw_locator, operation, id, data))?);
        Ok((key.request(&value), proof.map(|signer| signer.request(&value))))
    }

    async fn send(&self, request: HttpRequest, content_type: &str) -> Result<Vec<u8>> {
        let limit = request.response_limit;
        let response =
            self.transport.send(request).await.map_err(|_| anyhow::anyhow!("hosted backup transport unavailable"))?;
        ensure!(response.body.len() <= limit, "hosted backup response exceeds byte limit");
        let media = response.content_type.split(';').next().unwrap_or_default();
        if response.status != 200 {
            ensure!(
                (400..=599).contains(&response.status) && media == JSON,
                "unexpected hosted backup status {}",
                response.status
            );
            return Err(serde_json::from_slice::<ServiceError>(&response.body)?.into());
        }
        ensure!(media == content_type, "unexpected hosted backup response content type");
        Ok(response.body)
    }

    async fn post(&self, operation: &str, data: &impl Serialize, expected: &str, limit: usize) -> Result<Vec<u8>> {
        let body = serde_json::to_vec(data)?;
        ensure!(body.len() <= REQUEST_BYTES, "hosted backup request exceeds byte limit");
        self.send(
            HttpRequest {
                method: Method::Post,
                path: self.locator.path(operation),
                content_type: JSON,
                part_signature: None,
                body,
                response_limit: limit,
            },
            expected,
        )
        .await
    }

    async fn call<R: DeserializeOwned>(
        &self,
        operation: &str,
        id: RequestId,
        data: Value,
        key: SigningKey<'_>,
        proof: Option<SigningKey<'_>>,
    ) -> Result<R> {
        let (signature, proof) = self.signature(operation, id, &data, key, proof)?;
        let request = Envelope { request_id: id, data, signature, proof };
        Ok(serde_json::from_slice(&self.post(operation, &request, JSON, RESPONSE_BYTES).await?)?)
    }

    fn control_receipt(&self, wire: WireControl) -> Result<ControlReceipt> {
        let receipt = ControlReceipt::from(wire);
        ensure!(
            receipt.workspace == self.target.workspace && receipt.backup_id.0 == self.target.backup_id.0,
            "hosted backup control receipt belongs to another backup"
        );
        receipt.verify(self.receipt_key)?;
        Ok(receipt)
    }

    fn verified_successor(
        &self,
        proposal: &Proposal,
        intent: &BackupIntent,
        receipt: WireControl,
    ) -> Result<ControlReceipt> {
        let receipt = self.control_receipt(receipt)?;
        ensure!(
            intent.receipt_key == self.receipt_key
                && intent.backup_id == receipt.backup_id
                && receipt.request_id == proposal.request_id
                && receipt.predecessor == proposal.transition()?.predecessor
                && receipt.successor == proposal.successor()
                && receipt.kind == intent.kind
                && receipt.generation == intent.generation
                && receipt.authority == intent.authority
                && receipt.checkpoint == intent.checkpoint,
            "hosted backup receipt does not witness the staged successor"
        );
        Ok(receipt)
    }

    pub async fn activate(
        &self,
        proposal: &Proposal,
        intent: &BackupIntent,
        owner: &UserKeys,
        authority: &DeviceKeys,
    ) -> Result<ControlReceipt> {
        ensure!(
            intent.kind == ReceiptKind::Activate
                && intent.receipt_key == self.receipt_key
                && intent.backup_id.0 == self.target.backup_id.0
                && intent.owner == owner.id()
                && intent.authority == Some(authority.id().0),
            "backup activation does not match the native opt-in"
        );
        let reply: ControlReply = self
            .call(
                "activate",
                Hex(proposal.request_id),
                json!({
                    "workspace": Hex(self.target.workspace.0.0), "ownerKey": Hex(owner.id().0.0),
                    "authorityKey": Hex(authority.id().0.0), "receiptKey": Hex(self.receipt_key.0),
                    "predecessor": Hex(proposal.transition()?.predecessor.0), "successor": Hex(proposal.successor().0),
                }),
                SigningKey::Owner(owner),
                Some(SigningKey::Device(authority)),
            )
            .await?;
        self.verified_successor(proposal, intent, reply.receipt)
    }

    fn control_data(&self, proposal: &Proposal, intent: &BackupIntent) -> Result<Value> {
        ensure!(
            intent.kind == ReceiptKind::Control
                && intent.receipt_key == self.receipt_key
                && intent.backup_id.0 == self.target.backup_id.0,
            "backup control does not match the native transition"
        );
        let next = intent.authority.context("backup control lacks its resulting authority")?;
        Ok(json!({
            "predecessor": Hex(proposal.transition()?.predecessor.0), "successor": Hex(proposal.successor().0),
            "generation": intent.generation, "nextAuthorityKey": Hex(next.0),
        }))
    }

    /// The successor signs these canonical request bytes under Domain::BackupRequest on its own
    /// device. The current authority needs only the resulting signature to commit the handoff.
    pub fn handoff_message(&self, proposal: &Proposal, intent: &BackupIntent) -> Result<Zeroizing<Vec<u8>>> {
        let data = self.control_data(proposal, intent)?;
        Ok(Zeroizing::new(canonical(&(Hex(*self.locator.0), "control/commit", Hex(proposal.request_id), data))?))
    }

    pub async fn commit_control(
        &self,
        proposal: &Proposal,
        intent: &BackupIntent,
        authority: &DeviceKeys,
        next_proof: Option<Sig>,
    ) -> Result<ControlReceipt> {
        let data = self.control_data(proposal, intent)?;
        let next = intent.authority.context("backup control lacks its resulting authority")?;
        ensure!((next != authority.id().0) == next_proof.is_some(), "backup handoff proof presence differs");
        if let Some(proof) = next_proof {
            next.verify(Domain::BackupRequest, &self.handoff_message(proposal, intent)?, &proof)?;
        }
        let id = Hex(proposal.request_id);
        let (signature, _) = self.signature("control/commit", id, &data, SigningKey::Device(authority), None)?;
        let envelope = Envelope { request_id: id, data, signature, proof: next_proof.map(|sig| Hex(sig.0)) };
        let reply: ControlReply =
            serde_json::from_slice(&self.post("control/commit", &envelope, JSON, RESPONSE_BYTES).await?)?;
        self.verified_successor(proposal, intent, reply.receipt)
    }

    pub async fn disable(
        &self,
        proposal: &Proposal,
        intent: &BackupIntent,
        owner: &UserKeys,
    ) -> Result<ControlReceipt> {
        ensure!(
            intent.kind == ReceiptKind::Disable
                && intent.owner == owner.id()
                && intent.receipt_key == self.receipt_key
                && intent.backup_id.0 == self.target.backup_id.0,
            "backup disable does not match the native transition"
        );
        let reply: ControlReply = self
            .call(
                "disable",
                Hex(proposal.request_id),
                json!({
                    "predecessor": Hex(proposal.transition()?.predecessor.0), "successor": Hex(proposal.successor().0),
                    "generation": intent.generation,
                }),
                SigningKey::Owner(owner),
                None,
            )
            .await?;
        self.verified_successor(proposal, intent, reply.receipt)
    }

    fn reservation(authority: &DeviceKeys, lease: Option<&Lease>) -> Result<Option<RequestId>> {
        if let Some(lease) = lease {
            ensure!(lease.authority == authority.id().0, "backup reservation belongs to another device");
        }
        Ok(lease.map(|lease| lease.id))
    }

    pub async fn status(&self, authority: &DeviceKeys, lease: Option<&Lease>, floors: Floors) -> Result<Status> {
        let reservation = Self::reservation(authority, lease)?;
        let wire: StatusReply = self
            .call("status", request_id(), json!({"reservationId":reservation}), SigningKey::Device(authority), None)
            .await?;
        let receipt = self.control_receipt(wire.receipt)?;
        ensure!(
            lease.map_or(receipt.authority == Some(authority.id().0), |lease| lease.receipt == receipt),
            "hosted backup authority was superseded"
        );
        ensure!(wire.checkpoints.len() <= 2, "hosted backup status includes too many checkpoints");
        let mut points = Vec::new();
        for entry in &wire.checkpoints {
            let point = verify_checkpoint(self.target, self.receipt_key, &entry.manifest, &entry.receipt)?;
            ensure!(
                entry.receipt.control_generation < receipt.generation
                    || (entry.receipt.control_generation == receipt.generation
                        && entry.receipt.head.0 == receipt.successor.0),
                "hosted checkpoint is ahead of the control head"
            );
            points.push(point);
        }
        if let [latest, previous] = points.as_slice() {
            ensure!(
                wire.checkpoints[0].receipt.predecessor == Some((*previous).into())
                    && latest.generation > previous.generation,
                "hosted backup checkpoints are out of order"
            );
        }
        let point = points.first().copied();
        if let Some(lease) = lease {
            ensure!(lease.checkpoint == point, "hosted backup reservation checkpoint changed");
        }
        floors.check(&receipt, point)?;
        Ok(Status { receipt, checkpoints: wire.checkpoints })
    }

    pub async fn receipts_after(
        &self,
        authority: &DeviceKeys,
        lease: Option<&Lease>,
        cursor: Option<(u64, Hash32)>,
        activation: Hash32,
    ) -> Result<Vec<ControlReceipt>> {
        let reservation = Self::reservation(authority, lease)?;
        let wire: ReceiptsReply = self
            .call(
                "receipts",
                request_id(),
                json!({
                    "reservationId": reservation, "afterGeneration": cursor.map_or(0, |(generation, _)| generation),
                }),
                SigningKey::Device(authority),
                None,
            )
            .await?;
        ensure!(wire.receipts.len() <= 128, "hosted backup receipt page exceeds limit");
        let mut previous = cursor;
        let mut verified = Vec::new();
        for wire in wire.receipts {
            let receipt = self.control_receipt(wire)?;
            if let Some((generation, hash)) = previous {
                ensure!(
                    generation.checked_add(1) == Some(receipt.generation)
                        && receipt.predecessor == hash
                        && receipt.kind != ReceiptKind::Activate,
                    "hosted backup receipt chain is not contiguous"
                );
            } else {
                ensure!(
                    receipt.kind == ReceiptKind::Activate && receipt.generation == 1 && receipt.successor == activation,
                    "hosted backup does not match the kit activation anchor"
                );
            }
            previous = Some((receipt.generation, receipt.successor));
            verified.push(receipt);
        }
        Ok(verified)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ControlReply {
    receipt: WireControl,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StatusReply {
    receipt: WireControl,
    checkpoints: Vec<CheckpointEntry>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReceiptsReply {
    receipts: Vec<WireControl>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Started {
    upload_id: RequestId,
    digest: Hex<32>,
    expires_at: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PartReply {
    upload_id: RequestId,
    index: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CheckpointReply {
    receipt: CheckpointReceipt,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChallengeReply {
    challenge: Challenge,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReserveReply {
    reservation_id: RequestId,
    expires_at: u64,
    receipt: WireControl,
    #[serde(deserialize_with = "Option::deserialize")]
    checkpoint: Option<Reference>,
}

pub struct VerifiedLease<'a>(&'a Lease);

impl<T: Transport> Client<T> {
    async fn commit_checkpoint(&self, upload: &Upload, authority: &DeviceKeys) -> Result<CheckpointReceipt> {
        let manifest = &upload.ciphertext.manifest;
        let point = manifest.reference()?;
        let reply: CheckpointReply = self
            .call(
                "checkpoint/commit",
                upload.commit_id,
                json!({"uploadId": manifest.upload_id, "digest": Hex(point.digest.0)}),
                SigningKey::Device(authority),
                None,
            )
            .await?;
        upload.verify_receipt(self.target, self.receipt_key, &reply.receipt)?;
        Ok(reply.receipt)
    }

    /// Retry the exact staged bytes and request IDs. Check for a lost commit reply before
    /// re-uploading, because a completed upload is no longer writable.
    pub async fn upload(&self, upload: &Upload, authority: &DeviceKeys, floors: Floors) -> Result<CheckpointReceipt> {
        upload.validate()?;
        let manifest = &upload.ciphertext.manifest;
        let point = manifest.reference()?;
        ensure!(
            floors.checkpoint.is_none_or(|floor| point == floor || point.generation > floor.generation)
                && floors.control.is_none_or(|(generation, hash)| {
                    manifest.control_generation == generation && manifest.head.0 == hash.0
                }),
            "staged upload is behind the verified backup floor"
        );
        match self.commit_checkpoint(upload, authority).await {
            Ok(receipt) => return Ok(receipt),
            Err(error)
                if error
                    .downcast_ref::<ServiceError>()
                    .is_some_and(|error| matches!(error.error.as_str(), "not_found" | "upload_incomplete")) => {}
            Err(error) => return Err(error),
        }
        let start: Started = self
            .call(
                "upload/start",
                manifest.upload_id,
                json!({"base": upload.base, "manifest": manifest}),
                SigningKey::Device(authority),
                None,
            )
            .await?;
        ensure!(
            start.upload_id == manifest.upload_id
                && start.digest.0 == point.digest.0
                && start.expires_at <= MAX_COUNTER,
            "hosted backup upload start bindings differ"
        );
        for (index, (part, &id)) in upload.ciphertext.parts.iter().zip(&upload.part_ids).enumerate() {
            let descriptor = manifest.parts[index];
            let data = json!({"uploadId": manifest.upload_id, "index": index, "size": descriptor.size, "sha256": descriptor.sha256});
            let (signature, _) = self.signature("upload/part", id, &data, SigningKey::Device(authority), None)?;
            let operation = format!("upload/{}/{index}", hex::encode(manifest.upload_id.0));
            let response = self
                .send(
                    HttpRequest {
                        method: Method::Put,
                        path: self.locator.path(&operation),
                        content_type: OCTETS,
                        part_signature: Some((id, signature)),
                        body: part.clone(),
                        response_limit: RESPONSE_BYTES,
                    },
                    JSON,
                )
                .await?;
            let reply: PartReply = serde_json::from_slice(&response)?;
            ensure!(
                reply.upload_id == manifest.upload_id && reply.index == index,
                "hosted backup part acknowledgement differs"
            );
        }
        self.commit_checkpoint(upload, authority).await
    }

    pub async fn download(
        &self,
        entry: &CheckpointEntry,
        authority: &DeviceKeys,
        lease: Option<&Lease>,
    ) -> Result<Ciphertext> {
        let point = verify_checkpoint(self.target, self.receipt_key, &entry.manifest, &entry.receipt)?;
        let reservation = Self::reservation(authority, lease)?;
        let mut parts = Vec::new();
        for (index, descriptor) in entry.manifest.parts.iter().enumerate() {
            let data = json!({"reservationId": reservation, "checkpoint": Reference::from(point), "index": index});
            let id = request_id();
            let (signature, proof) = self.signature("download", id, &data, SigningKey::Device(authority), None)?;
            let signed = Envelope { request_id: id, data, signature, proof };
            let bytes = self
                .post("download", &signed, OCTETS, PART_BYTES)
                .await
                .with_context(|| format!("checkpoint part {index} could not be downloaded"))?;
            descriptor.verify(&bytes).with_context(|| format!("checkpoint part {index} did not verify"))?;
            parts.push(bytes);
        }
        Ok(Ciphertext { manifest: entry.manifest.clone(), parts })
    }

    /// Persist this ID before requesting a challenge. Its reserve request uses the same ID.
    pub fn new_recovery_request() -> RequestId {
        request_id()
    }

    fn verify_challenge(&self, id: RequestId, challenge: &Challenge, now_ms: u64) -> Result<()> {
        ensure!(
            (now_ms..=MAX_COUNTER).contains(&challenge.expires_at) && now_ms < challenge.expires_at,
            "hosted backup challenge expired"
        );
        let signed =
            canonical(&(Hex(*self.locator.0), id, challenge.nonce, challenge.expires_at, challenge.state_hash))?;
        self.receipt_key.verify(Domain::BackupChallenge, &signed, &Sig(challenge.signature.0))
    }

    pub async fn challenge(&self, id: RequestId, now_ms: u64) -> Result<Challenge> {
        let bytes = self.post("recovery/challenge", &json!({"requestId": id}), JSON, RESPONSE_BYTES).await?;
        let reply: ChallengeReply = serde_json::from_slice(&bytes)?;
        self.verify_challenge(id, &reply.challenge, now_ms)?;
        Ok(reply.challenge)
    }

    pub async fn reserve(
        &self,
        id: RequestId,
        challenge: &Challenge,
        owner: &UserKeys,
        fresh: &DeviceKeys,
        now_ms: u64,
        floors: Floors,
    ) -> Result<Lease> {
        // The service resolves exact reserve retries before checking challenge expiry.
        self.verify_challenge(id, challenge, 0)?;
        let reply: ReserveReply = self
            .call(
                "recovery/reserve",
                id,
                json!({
                    "challenge": challenge, "nextAuthorityKey": Hex(fresh.id().0.0),
                }),
                SigningKey::Owner(owner),
                Some(SigningKey::Device(fresh)),
            )
            .await?;
        let receipt = self.control_receipt(reply.receipt)?;
        ensure!(
            reply.reservation_id == id
                && reply.expires_at > now_ms
                && reply.expires_at <= MAX_COUNTER
                && receipt.authority.is_some(),
            "hosted backup recovery reservation differs or expired"
        );
        let state =
            canonical(&(Hex(receipt.workspace.0 .0), receipt.generation, Hex(receipt.successor.0), reply.checkpoint))?;
        ensure!(
            sha256(&state) == challenge.state_hash.0,
            "hosted backup reservation does not open the challenge commitment"
        );
        let checkpoint = reply.checkpoint.map(Into::into);
        floors.check(&receipt, checkpoint)?;
        Ok(Lease { id, expires_at: reply.expires_at, authority: fresh.id().0, receipt, checkpoint })
    }

    pub async fn verify_recovery_chain<'a>(
        &self,
        lease: &'a Lease,
        fresh: &DeviceKeys,
        activation: Hash32,
    ) -> Result<VerifiedLease<'a>> {
        let mut cursor = None;
        loop {
            let receipts = self.receipts_after(fresh, Some(lease), cursor, activation).await?;
            let last = receipts.last().context("hosted backup receipt chain ended before the reserved head")?;
            if last == &lease.receipt {
                return Ok(VerifiedLease(lease));
            }
            ensure!(
                last.generation < lease.receipt.generation,
                "hosted backup receipt chain exceeds the reserved head"
            );
            cursor = Some((last.generation, last.successor));
        }
    }

    /// Call after the native host has verified and replayed the reserved checkpoint locally.
    pub async fn finalize(
        &self,
        lease: &VerifiedLease<'_>,
        entry: &CheckpointEntry,
        proposal: &Proposal,
        intent: &BackupIntent,
        owner: &UserKeys,
    ) -> Result<ControlReceipt> {
        self.finalize_staged(lease.0, entry, proposal, intent, owner).await
    }

    // The restore journal persists preparation after verifying the chain and replaying
    // the checkpoint. It must be able to repeat finalize after the lease loses read access.
    pub(super) async fn finalize_staged(
        &self,
        lease: &Lease,
        entry: &CheckpointEntry,
        proposal: &Proposal,
        intent: &BackupIntent,
        owner: &UserKeys,
    ) -> Result<ControlReceipt> {
        let checkpoint = verify_checkpoint(self.target, self.receipt_key, &entry.manifest, &entry.receipt)?;
        ensure!(
            Some(checkpoint) == lease.checkpoint
                && entry.manifest.head.0 == lease.receipt.successor.0
                && entry.manifest.control_generation == lease.receipt.generation,
            "latest hosted backup checkpoint is behind the reserved control head"
        );
        ensure!(
            intent.kind == ReceiptKind::Recover
                && intent.owner == owner.id()
                && intent.authority == Some(lease.authority)
                && intent.checkpoint == Some(checkpoint)
                && intent.generation == lease.receipt.generation + 1
                && proposal.transition()?.predecessor == lease.receipt.successor
                && intent.receipt_key == self.receipt_key
                && intent.backup_id.0 == self.target.backup_id.0,
            "backup recovery does not match the reserved native frontier"
        );
        let reply: ControlReply = self.call("recovery/finalize", Hex(proposal.request_id), json!({
            "reservationId":lease.id, "checkpoint": Reference::from(checkpoint), "predecessor": Hex(lease.receipt.successor.0),
            "successor": Hex(proposal.successor().0), "generation": intent.generation,
        }), SigningKey::Owner(owner), None).await?;
        self.verified_successor(proposal, intent, reply.receipt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::format::{self, BackupKeys};
    use crate::profile::now_ms;
    use krnl_identity::backup::{Change, OptIn};
    use krnl_identity::log::testkit::{new_device, Log, Person};
    use krnl_identity::{AuthorityEpoch, Bootstrap, Control, ControlRecord, SignedCard, SignedEntry};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{Ipv4Addr, TcpStream};
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    struct HostedTest {
        process: Child,
        port: u16,
        receipt_key: SignPub,
    }

    impl HostedTest {
        fn start() -> Result<Self> {
            let hub = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../hub");
            let process = Command::new("node")
                .current_dir(hub)
                .args(["--import", "tsx", "--input-type=module", "-e", include_str!("../../tests/backup-service.mjs")])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()?;
            let mut running = Self { process, port: 0, receipt_key: SignPub([0; 32]) };
            let mut output = String::new();
            BufReader::new(running.process.stdout.as_mut().context("missing hosted test stdout")?)
                .read_line(&mut output)?;
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Ready {
                port: u16,
                receipt_key: Hex<32>,
            }
            let ready: Ready = serde_json::from_str(&output).context("hosted backup test fixture did not start")?;
            running.port = ready.port;
            running.receipt_key = SignPub(ready.receipt_key.0);
            Ok(running)
        }
    }

    impl Drop for HostedTest {
        fn drop(&mut self) {
            drop(self.process.stdin.take());
            let _ = self.process.wait();
        }
    }

    struct Loopback {
        port: u16,
        lose_commit: AtomicBool,
    }

    impl Transport for Loopback {
        async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
            let commit = request.path.ends_with("/checkpoint/commit");
            let port = self.port;
            let response = tokio::task::spawn_blocking(move || {
                let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))?;
                stream.set_read_timeout(Some(Duration::from_secs(10)))?;
                stream.set_write_timeout(Some(Duration::from_secs(10)))?;
                let method = match request.method { Method::Post => "POST", Method::Put => "PUT" };
                write!(
                    stream, "{} {} HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    method, request.path.as_str(), request.content_type, request.body.len(),
                )?;
                if let Some((id, signature)) = request.part_signature {
                    write!(stream, "X-KRNL-Backup-Request-Id: {}\r\nX-KRNL-Backup-Signature: {}\r\n", hex::encode(id.0), hex::encode(signature.0))?;
                }
                stream.write_all(b"\r\n")?;
                stream.write_all(&request.body)?;
                let mut response = BufReader::new(stream);
                let mut status = String::new();
                response.read_line(&mut status)?;
                let status: u16 = status.split_whitespace().nth(1).context("missing test status")?.parse()?;
                let mut content_type = String::new();
                let mut length: Option<usize> = None;
                loop {
                    let mut header = String::new();
                    ensure!(response.read_line(&mut header)? > 0, "truncated test HTTP headers");
                    if header == "\r\n" { break; }
                    let (field, value) = header.split_once(':').context("invalid test HTTP header")?;
                    if field.eq_ignore_ascii_case("content-type") {
                        content_type = value.trim().into();
                    }
                    if field.eq_ignore_ascii_case("content-length") {
                        length = Some(value.trim().parse()?);
                    }
                }
                let length = length.context("missing test content length")?;
                ensure!(length <= request.response_limit, "oversized test response");
                let mut body = vec![0; length];
                response.read_exact(&mut body)?;
                Ok::<_, anyhow::Error>(HttpResponse { status, content_type, body })
            }).await??;
            if commit && response.status == 200 && self.lose_commit.swap(false, Ordering::SeqCst) {
                anyhow::bail!("simulated lost commit response");
            }
            Ok(response)
        }
    }

    #[test]
    fn backup_wire_and_journal_encodings_match_reference_vectors() -> Result<()> {
        let recovery_vector = format!("{}art", "abandon ".repeat(23));
        let words = krnl_identity::RecoveryWords::parse(&recovery_vector)?;
        let owner = UserKeys::from_words(&words);
        let workspace = WorkspaceId(Hash32([0x11; 32]));
        let client = Client::new(
            Loopback { port: 0, lose_commit: AtomicBool::new(false) },
            Locator(Zeroizing::new([0x22; 32])),
            workspace,
            owner.id().0,
        );
        let id = Hex([0x33; 16]);
        let data = json!({
            "workspace": Hex(workspace.0.0), "ownerKey": Hex(owner.id().0.0), "authorityKey": Hex([0x44; 32]),
            "receiptKey": Hex([0x55; 32]), "predecessor": Hex([0x66; 32]), "successor": Hex([0x77; 32]),
        });
        let (signature, proof) = client.signature("activate", id, &data, SigningKey::Owner(&owner), None)?;
        let envelope = Envelope { request_id: id, data, signature, proof };
        assert_eq!(
            hex::encode(sha256(&canonical(&envelope)?)),
            "791c692574410cb65c8e4f7f57d46123439943545aaab1582fd7ea899419751f"
        );

        let mut receipt = ControlReceipt {
            kind: ReceiptKind::Recover,
            workspace,
            backup_id: Hash32(client.target().backup_id.0),
            predecessor: Hash32([0x66; 32]),
            successor: Hash32([0x77; 32]),
            generation: 2,
            authority: Some(SignPub([0x44; 32])),
            checkpoint: Some(CheckpointRef { generation: 4, digest: Hash32([0x88; 32]) }),
            at_ms: 1234,
            request_id: id.0,
            signature: Sig([0; 64]),
        };
        receipt.signature = owner.sign(Domain::BackupControlReceipt, &receipt.signing_bytes());
        assert_eq!(
            hex::encode(sha256(&receipt.signing_bytes())),
            "98495f158655cff023fb5f0259387656217e23d96fe7b4e0d7d13ca6610eab47"
        );
        let record = SignedEntry::from_backup_receipt(owner.id().0, receipt.clone())?;
        assert_eq!(
            hex::encode(sha256(&postcard::to_stdvec(&record)?)),
            "577708560065d04bb2c93b836f27e8b5facda42e4f224096d615c90b62a943b9"
        );

        let transition = SignedEntry::sign_witnessed_control(
            workspace,
            vec![receipt.predecessor],
            1234,
            &ControlRecord { predecessor: receipt.predecessor, change: Control::Backup(Box::new(Change::Disable)) },
            &owner,
        )?;
        let proposal = Proposal { entries: vec![transition], request_id: id.0 };
        assert_eq!(
            hex::encode(sha256(&postcard::to_stdvec(&proposal)?)),
            "fc6d8039dcf23b2d7c7746e380dece1eb475b41186925baca6963f640ec637fb"
        );

        let chunk = vec![9u8];
        let upload = Upload {
            base: None,
            ciphertext: Ciphertext {
                manifest: Manifest {
                    version: 1,
                    upload_id: id,
                    generation: 1,
                    control_generation: 2,
                    head: Hex([0x44; 32]),
                    parts: vec![format::Part::from_bytes(&chunk)],
                },
                parts: vec![chunk],
            },
            part_ids: vec![Hex([0x55; 16])],
            commit_id: Hex([0x66; 16]),
        };
        assert_eq!(
            hex::encode(sha256(&postcard::to_stdvec(&upload)?)),
            "076f934897c85851b862b752ca6d9f5afb1622aa8cbfeae11bb5e4adae1f1c85"
        );
        let checkpoint = CheckpointReceipt {
            workspace: Hex(workspace.0.0),
            backup_id: client.target().backup_id,
            predecessor: None,
            checkpoint: upload.ciphertext.manifest.reference()?.into(),
            head: Hex([0x44; 32]),
            control_generation: 2,
            at_ms: 1234,
            request_id: upload.commit_id,
            signature: Hex(parse_hex("2f929bb641e072f25dc16bcdbe7806ef7df2e8f4f419b2ab1cbb84812adf825f4525cc9a43ae4aeca374148e1cdf2fd896da944d065d7412957be7937f59fc05")?),
        };
        upload.verify_receipt(client.target(), owner.id().0, &checkpoint)?;
        let challenge = Challenge {
            nonce: Hex([0x99; 32]),
            expires_at: 1234,
            state_hash: Hex(parse_hex("65a02ce0e763bd4168da36e8defa4c300cfe597ea82db5d87fa6031e245c9c9b")?),
            signature: Hex(parse_hex("99f674c314f003e545548ba7230e47ffabed41b3a51610786904738f9bc17245713fa5c421b1e5fcfb653fd68ee8a5067d6f8072c36be512f044fe32153e660f")?),
        };
        client.verify_challenge(id, &challenge, 1233)?;
        assert!(client.verify_challenge(id, &challenge, 1234).unwrap_err().to_string().contains("expired"));
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires local Postgres and the checkout's hub test dependencies"]
    async fn backup_transport_matches_hosted_receipts_uploads_leases_and_cas() -> Result<()> {
        let server = HostedTest::start()?;
        let (keys, words) = UserKeys::create();
        let owner = Person { keys, device: new_device(), name: "Backup tester" };
        let mut log = Log::new(&owner);
        for change in [
            Control::Bootstrap(Bootstrap {
                workspace_row: "m5700000000000000000000000001vwg".into(),
                origin: None,
                baseline: Hash32([5; 32]),
                authority: owner.device.id(),
                protocol_floor: 2,
            }),
            Control::BindPrincipal { user: owner.keys.id(), user_row: "m1700000000000000000000000001vky".into() },
        ] {
            let state = log.state();
            log.entries.push(SignedEntry::sign_control(
                log.ws,
                state.heads,
                now_ms(),
                &ControlRecord { predecessor: state.controls.head.unwrap_or(log.ws.0), change },
                &owner.device,
            ));
        }
        let client = Client::new(
            Loopback { port: server.port, lose_commit: AtomicBool::new(true) },
            Locator::generate(),
            log.ws,
            server.receipt_key,
        );
        let state = log.state();
        let mut opt_in = OptIn {
            backup_id: Hash32(client.target().backup_id.0),
            receipt_key: server.receipt_key,
            acknowledgements: vec![],
        };
        opt_in.acknowledgements.push((
            owner.device.id(),
            owner.device.sign(
                Domain::BackupAcknowledgement,
                &opt_in.acknowledgement_bytes(log.ws, state.controls.head.unwrap()),
            ),
        ));
        let activation =
            Proposal::prepare(&state, Control::Backup(Box::new(Change::Activate(opt_in))), &owner.keys, now_ms())?;
        let intent = activation.preview(&state, &log.entries)?;
        let receipt = client.activate(&activation, &intent, &owner.keys, &owner.device).await?;
        assert_eq!(client.activate(&activation, &intent, &owner.keys, &owner.device).await?, receipt);
        log.entries.extend(activation.verified_entries(&state, &log.entries, server.receipt_key, &receipt)?);
        let stale = receipt.clone();
        let standby = new_device();
        let state = log.state();
        let enrolled = Proposal::prepare(
            &state,
            Control::Backup(Box::new(Change::Enrol(SignedCard::new(&standby, owner.keys.id(), "Standby")))),
            &owner.device,
            now_ms(),
        )?;
        let intent = enrolled.preview(&state, &log.entries)?;
        let receipt = client.commit_control(&enrolled, &intent, &owner.device, None).await?;
        log.entries.extend(enrolled.verified_entries(&state, &log.entries, server.receipt_key, &receipt)?);
        let state = log.state();
        let floor = Floors { control: Some((receipt.generation, receipt.successor)), checkpoint: None };
        assert!(crate::backup::require_current_authority(&state, owner.device.id(), Some(&stale), true)
            .unwrap_err()
            .to_string()
            .contains("stale"));
        let plaintext = b"test replay payload";
        let ciphertext = format::encrypt(
            client.target(),
            None,
            receipt.generation,
            receipt.successor,
            &BackupKeys::generate(&words, log.ws),
            b"test private manifest",
            plaintext,
        )?;
        let upload = Upload::new(None, ciphertext)?;
        let folder = std::env::temp_dir().join(format!("krnl-backup-upload-{}", hex::encode(request_id().0)));
        std::fs::create_dir_all(&folder)?;
        let db_path = folder.join("sync.db");
        let db_key = krnl_identity::crypto::random32();
        let db = crate::store::SyncDb::open(&db_path, &db_key)?;
        Journal(&db).stage(&upload, 0)?;
        assert!(client.upload(&upload, &owner.device, floor).await.unwrap_err().to_string().contains("unavailable"));
        drop(db);
        let db = crate::store::SyncDb::open(&db_path, &db_key)?;
        let retry = Journal(&db).pending()?.context("staged upload did not survive interruption")?;
        let checkpoint = client.upload(&retry, &owner.device, floor).await?;
        assert_eq!(client.upload(&retry, &owner.device, floor).await?, checkpoint);
        Journal(&db).remember(&checkpoint)?;
        Journal(&db).clear(retry.ciphertext.manifest.upload_id)?;
        assert_eq!(Journal(&db).floor()?, Some(checkpoint.clone()));
        assert!(Journal(&db).pending()?.is_none());

        let id = Client::<Loopback>::new_recovery_request();
        let token = client.challenge(id, now_ms()).await?;
        let fresh = new_device();
        let lease = client.reserve(id, &token, &owner.keys, &fresh, now_ms(), floor).await?;
        assert_eq!(
            client.reserve(id, &token, &owner.keys, &fresh, now_ms(), floor).await?.expires_at(),
            lease.expires_at()
        );
        let other_id = Client::<Loopback>::new_recovery_request();
        let other_token = client.challenge(other_id, now_ms()).await?;
        let contender = new_device();
        let error = client
            .reserve(other_id, &other_token, &owner.keys, &contender, now_ms(), floor)
            .await
            .err()
            .context("a second restore reserved the same head")?;
        assert_eq!(error.downcast_ref::<ServiceError>().context("missing hosted refusal")?.error, "recovery_busy");
        let confirmed = client.verify_recovery_chain(&lease, &fresh, activation.successor()).await?;
        let status = client.status(&fresh, Some(&lease), floor).await?;
        let entry = &status.checkpoints[0];
        let read = client.download(entry, &fresh, Some(&lease)).await?;
        assert_eq!(format::decrypt(client.target(), &words, &read)?.payload.as_slice(), plaintext);
        let recover = Proposal::prepare(
            &state,
            Control::Backup(Box::new(Change::Recover {
                device: SignedCard::new(&fresh, owner.keys.id(), "Recovered"),
                checkpoint: checkpoint.checkpoint.into(),
                cuts: vec![],
            })),
            &owner.keys,
            now_ms(),
        )?;
        let recovery_intent = recover.preview(&state, &log.entries)?;
        let handoff = Proposal::prepare(
            &state,
            Control::AdvanceAuthority(AuthorityEpoch { device: standby.id(), epoch: 2 }),
            &owner.device,
            now_ms(),
        )?;
        let handoff_intent = handoff.preview(&state, &log.entries)?;
        let proof = standby.sign(Domain::BackupRequest, &client.handoff_message(&handoff, &handoff_intent)?);
        let (recovered, handed_off) = tokio::join!(
            client.finalize(&confirmed, entry, &recover, &recovery_intent, &owner.keys),
            client.commit_control(&handoff, &handoff_intent, &owner.device, Some(proof)),
        );
        let (proposal, new_authority, receipt) = match (recovered, handed_off) {
            (Ok(receipt), Err(_)) => (&recover, &fresh, receipt),
            (Err(_), Ok(receipt)) => (&handoff, &standby, receipt),
            result => anyhow::bail!("expected one CAS winner, got {result:?}"),
        };
        log.entries.extend(proposal.verified_entries(&state, &log.entries, server.receipt_key, &receipt)?);
        assert_eq!(log.state().controls.authority.unwrap().device, new_authority.id());
        let error = client.status(&owner.device, None, floor).await.err().context("superseded authority was served")?;
        assert_eq!(error.downcast_ref::<ServiceError>().context("missing hosted refusal")?.error, "invalid_signature");
        assert!(crate::backup::require_current_authority(&log.state(), owner.device.id(), Some(&receipt), false)
            .unwrap_err()
            .to_string()
            .contains("superseded"));
        let state = log.state();
        if receipt.kind == ReceiptKind::Recover {
            assert!(crate::backup::require_current_authority(&state, fresh.id(), Some(&receipt), false)
                .unwrap_err()
                .to_string()
                .contains("indeterminate"));
        }
        let disable = Proposal::prepare(&state, Control::Backup(Box::new(Change::Disable)), &owner.keys, now_ms())?;
        let intent = disable.preview(&state, &log.entries)?;
        let terminal = client.disable(&disable, &intent, &owner.keys).await?;
        assert_eq!(client.disable(&disable, &intent, &owner.keys).await?, terminal);
        log.entries.extend(disable.verified_entries(&state, &log.entries, server.receipt_key, &terminal)?);
        assert!(!log.state().controls.backup.unwrap().enabled());
        let error =
            client.status(new_authority, None, Floors::default()).await.err().context("disabled locator was served")?;
        assert_eq!(error.downcast_ref::<ServiceError>().context("missing hosted refusal")?.error, "disabled");
        let replacement = Client::new(
            Loopback { port: server.port, lose_commit: AtomicBool::new(false) },
            Locator::generate(),
            log.ws,
            server.receipt_key,
        );
        let state = log.state();
        let mut opt_in = OptIn {
            backup_id: Hash32(replacement.target().backup_id.0),
            receipt_key: server.receipt_key,
            acknowledgements: vec![],
        };
        let acknowledgement = opt_in.acknowledgement_bytes(log.ws, state.controls.head.unwrap());
        for device in [&owner.device, &standby, &fresh] {
            if state.live_device(&device.id()).is_some() {
                opt_in
                    .acknowledgements
                    .push((device.id(), device.sign(Domain::BackupAcknowledgement, &acknowledgement)));
            }
        }
        let enable_again =
            Proposal::prepare(&state, Control::Backup(Box::new(Change::Activate(opt_in))), &owner.keys, now_ms())?;
        let intent = enable_again.preview(&state, &log.entries)?;
        let receipt = replacement.activate(&enable_again, &intent, &owner.keys, new_authority).await?;
        log.entries.extend(enable_again.verified_entries(&state, &log.entries, server.receipt_key, &receipt)?);
        assert_eq!(log.state().controls.backup.unwrap().activation, enable_again.successor());
        assert_eq!(receipt.generation, 1);
        Journal(&db).disable()?;
        assert!(Journal(&db).floor()?.is_none());
        Ok(())
    }
}
