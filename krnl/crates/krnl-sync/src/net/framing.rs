//! V2 pull rounds and explicitly bounded join/pair exchanges. The host owns policy, admission,
//! receipts, and application of signed records. Iroh supplies authenticated endpoint identities.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use anyhow::{bail, ensure, Context, Result};
use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::protocol::{AcceptError, ProtocolHandler};
use iroh::EndpointId;
use krnl_core::sync_types::Scope;
use krnl_identity::{DeviceId, Hash32};
use serde::{Deserialize, Serialize};
use tokio::time::{timeout, timeout_at, Instant};

use super::{CONFIRM, NOT_TAKEN, ROUND, TAKEN};
use crate::blob_transfer::{part_hash, BLOB_PART_BYTES, MAX_SIZE as MAX_BLOB_SIZE};
use crate::store::{
    SyncDb, V2Chunk, V2Cursor, V2Head, V2HistoryRoute, V2Stream, V2_CORE_STAGING_BYTES, V2_FRAME_BYTES,
    V2_PEER_STAGING_BYTES, V2_ROUND_BYTES, V2_ROUND_ITEMS,
};

#[path = "removed.rs"]
mod removed;

const FORMAT: u8 = 2;
const PART_BYTES: usize = V2_FRAME_BYTES - 128;
const DONE_BYTES: usize = 6;
// Eight ACKs and End/Done fit inside the existing 128-byte frame reserve.
const ACK_WINDOW: usize = 8;
const ACK_WINDOW_FRAME_BYTES: usize = 64 * 1024;
// A Pair slot was denied before the receiver accepted a stream or invoked its hook.
const ADMISSION_BUSY: u32 = 2;
const STAGE_RESERVATIONS: usize = V2_CORE_STAGING_BYTES / V2_PEER_STAGING_BYTES;
// The stage charges bytes plus per-part overhead. Normal senders finish one logical item
// before starting another and use full SQL parts except at the end of the item.
pub const MAX_LOGICAL_ITEM: usize = V2_PEER_STAGING_BYTES - 64 * 1024;

/// An authenticated peer sent a frame with the wrong checksum for the requested range.
#[derive(Debug)]
pub struct BadBlobPart {
    pub manifest: Hash32,
}

impl std::fmt::Display for BadBlobPart {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("attachment part differs from its exact request")
    }
}

impl std::error::Error for BadBlobPart {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Target {
    History(V2HistoryRoute),
    Inventory { scope: Scope, after: i64 },
    Proof { stream: V2Stream, hash: Hash32, offset: usize },
    BlobPart { scope: Scope, manifest: Hash32, offset: u64 },
}

impl Target {
    fn validate(&self) -> Result<()> {
        match self {
            Self::History(V2HistoryRoute::Control) => Ok(()),
            Self::History(V2HistoryRoute::Key(scope, _)) => scope.validate(),
            Self::History(V2HistoryRoute::Batch(stream)) => stream.scope.validate(),
            Self::History(V2HistoryRoute::Blob(scope)) => scope.validate(),
            Self::Inventory { scope, after } => {
                ensure!(*after >= 0, "invalid inventory continuation");
                scope.validate()
            }
            Self::Proof { stream, hash, offset } => {
                ensure!(*hash != Hash32([0; 32]) && *offset < MAX_LOGICAL_ITEM, "invalid proof continuation");
                stream.scope.validate()
            }
            Self::BlobPart { scope, manifest, offset } => {
                ensure!(
                    *manifest != Hash32([0; 32])
                        && *offset < MAX_BLOB_SIZE
                        && offset.is_multiple_of(BLOB_PART_BYTES as u64),
                    "invalid attachment part request"
                );
                scope.validate()
            }
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PageRequest {
    pub targets: Vec<Target>,
    pub start_at: u16,
}

impl PageRequest {
    pub(super) fn validate(&self) -> Result<()> {
        ensure!(
            !self.targets.is_empty()
                && self.targets.len() <= V2_ROUND_ITEMS
                && usize::from(self.start_at) < self.targets.len(),
            "invalid v2 page request"
        );
        self.targets.iter().try_for_each(Target::validate)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum PageItem {
    Chunk(V2Chunk),
    Inventory { position: i64, stream: V2Stream, sequence: u64, head: Option<Hash32> },
    Oversized { position: i64, hash: Hash32, total: usize },
}

impl PageItem {
    pub(super) fn against(&self, target: &Target) -> Result<()> {
        match self {
            Self::Inventory { position, stream, sequence, head } => {
                ensure!(
                    matches!(target, Target::Inventory { scope, after } if scope == &stream.scope && position > after),
                    "inventory item differs from its request"
                );
                V2Head::checked(*sequence, *head)?;
            }
            Self::Chunk(chunk) => {
                ensure!(
                    chunk.position > 0
                        && chunk.hash != Hash32([0; 32])
                        && (1..=PART_BYTES).contains(&chunk.bytes.len())
                        && chunk.total <= MAX_LOGICAL_ITEM
                        && chunk.offset.checked_add(chunk.bytes.len()).is_some_and(|end| end <= chunk.total),
                    "invalid v2 fragment"
                );
                ensure!(
                    matches!(target, Target::History(_))
                        || matches!(target, Target::Proof { hash, offset, .. } if *hash == chunk.hash && *offset == chunk.offset)
                        || matches!(target, Target::BlobPart { offset, .. } if chunk.offset == 0
                            && chunk.total == chunk.bytes.len() && chunk.total <= BLOB_PART_BYTES
                            && u64::try_from(chunk.position).ok() == Some(*offset / BLOB_PART_BYTES as u64 + 1)),
                    "v2 fragment differs from its request"
                );
            }
            Self::Oversized { position, hash, total } => {
                ensure!(
                    *position > 0
                        && *hash != Hash32([0; 32])
                        && *total > MAX_LOGICAL_ITEM
                        && *total <= V2_PEER_STAGING_BYTES
                        && (matches!(target, Target::History(_))
                            || matches!(target, Target::Proof { hash: expected, offset: 0, .. } if expected == hash)),
                    "invalid oversized v2 item"
                );
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Continuation {
    pub more: bool,
    pub next_route: u16,
    pub committed: u16,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Send,
    Receive,
}

#[derive(Debug)]
pub(crate) struct PayloadPending;

impl std::fmt::Display for PayloadPending {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("v2 replica is still activating")
    }
}

impl std::error::Error for PayloadPending {}

pub trait V2Host: Send + Sync + 'static {
    /// Written policy, baseline, and migrations are ready for this networking instance.
    fn ready(&self) -> Result<()>;
    /// Resolve authenticated QUIC endpoints against current live signed membership.
    fn member(&self, endpoint: EndpointId) -> Result<DeviceId>;
    /// Resolve a live endpoint or locate the exact effective removal of a former endpoint.
    /// Unknown endpoints fail before the transport reads a request.
    fn removed_peer(&self, endpoint: EndpointId) -> Result<Option<(DeviceId, Hash32)>> {
        self.member(endpoint).map(|_| None)
    }
    fn authorize(&self, peer: DeviceId, direction: Direction, target: &Target) -> Result<()>;
    fn authorize_endpoint(&self, endpoint: EndpointId, direction: Direction, target: &Target) -> Result<DeviceId> {
        self.ready()?;
        let peer = self.member(endpoint)?;
        self.authorize(peer, direction, target)?;
        Ok(peer)
    }
    fn blob_part(&self, _peer: DeviceId, _scope: &Scope, _manifest: Hash32, _offset: u64) -> Result<Vec<u8>> {
        bail!("v2 attachment byte reader is unavailable")
    }
    fn read_blob_window(&self, remote: EndpointId, _generation: u64, targets: &[Target]) -> Result<Vec<Vec<u8>>> {
        targets
            .iter()
            .map(|target| {
                let Target::BlobPart { scope, manifest, offset } = target else { bail!("expected attachment target") };
                let peer = self.authorize_endpoint(remote, Direction::Send, target)?;
                self.blob_part(peer, scope, *manifest, *offset)
            })
            .collect()
    }
    fn commit_blob_window(
        &self,
        remote: EndpointId,
        _generation: u64,
        targets: &[Target],
        bytes: &[Vec<u8>],
        staging: &SyncDb,
    ) -> Result<()> {
        for (target, bytes) in targets.iter().zip(bytes) {
            let peer = self.authorize_endpoint(remote, Direction::Receive, target)?;
            let item = super::attachments::blob_item(target, bytes.clone())?;
            self.commit(peer, target, &item, staging)?;
        }
        Ok(())
    }
    /// A durable, exact receipt for a complete item. Used when resuming after a lost ACK.
    fn committed(&self, peer: DeviceId, target: &Target, hash: Hash32) -> Result<bool>;
    /// On success, a complete item (or an explicit refusal or inventory cursor) is durably
    /// processed. A single-frame payload arrives in the item. Multi-frame payloads are
    /// in encrypted staging. This method must be idempotent.
    fn commit(&self, peer: DeviceId, target: &Target, item: &PageItem, staging: &SyncDb) -> Result<()>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdmissionKind {
    Join,
    Pair,
}

impl AdmissionKind {
    pub fn deadline(self) -> std::time::Duration {
        match self {
            Self::Join => ROUND,
            Self::Pair => CONFIRM + 3 * ROUND,
        }
    }

    pub(super) fn alpn(self) -> &'static [u8] {
        match self {
            Self::Join => super::JOIN_V2_ALPN,
            Self::Pair => super::PAIR_V2_ALPN,
        }
    }
}

pub trait V2Admission: Send + Sync + 'static {
    /// This listener uses Pair only for commands from enrolled devices.
    fn pair_is_command(&self) -> bool {
        false
    }

    fn serve<'a>(
        &'a self,
        kind: AdmissionKind,
        peer: EndpointId,
        channel: &'a mut AdmissionChannel,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
}

#[derive(Serialize, Deserialize)]
pub(super) enum Packet {
    Open {
        request: PageRequest,
        staged: Option<Resume>,
    },
    Data {
        route: u16,
        item: PageItem,
    },
    Ack(u16),
    End(Continuation),
    Admission(Vec<u8>),
    Done,
    Attachment {
        route: u16,
        hash: Hash32,
        #[serde(with = "attachment_bytes")]
        bytes: Vec<u8>,
    },
}

mod attachment_bytes {
    use serde::{de::Visitor, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bytes(bytes)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        struct Bytes;

        impl Visitor<'_> for Bytes {
            type Value = Vec<u8>;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("attachment bytes")
            }

            fn visit_bytes<E: serde::de::Error>(self, bytes: &[u8]) -> Result<Self::Value, E> {
                Ok(bytes.to_vec())
            }
        }

        deserializer.deserialize_byte_buf(Bytes)
    }
}

pub(super) struct Channel {
    pub(super) send: SendStream,
    recv: RecvStream,
    bytes: usize,
    items: usize,
}

impl Channel {
    pub(super) fn new(send: SendStream, recv: RecvStream) -> Self {
        Self { send, recv, bytes: V2_ROUND_BYTES, items: V2_ROUND_ITEMS }
    }

    fn check_length(&self, body: usize) -> Result<usize> {
        ensure!(
            (2..=V2_FRAME_BYTES - 4).contains(&body) && body + 4 <= self.bytes,
            "v2 frame or round byte limit exceeded"
        );
        Ok(body + 4)
    }

    fn charge_item(&mut self, packet: &Packet) -> Result<()> {
        if matches!(packet, Packet::Data { .. } | Packet::Admission(_) | Packet::Attachment { .. }) {
            ensure!(self.items > 0, "v2 round item limit exceeded");
            self.items -= 1;
        }
        Ok(())
    }

    pub(super) async fn write(&mut self, packet: Packet) -> Result<()> {
        self.write_paced(packet, None).await
    }

    pub(super) async fn write_paced(&mut self, packet: Packet, rate: Option<usize>) -> Result<()> {
        let body = postcard::to_stdvec(&(FORMAT, &packet))?;
        let size = self.check_length(body.len())?;
        ensure_admission_terminator(&packet, self.bytes - size)?;
        self.charge_item(&packet)?;
        self.bytes -= size;
        self.send.write_all(&(body.len() as u32).to_be_bytes()).await?;
        if let Some(bytes_per_second) = rate {
            let mut next = tokio::time::Instant::now();
            for chunk in body.chunks(4 * 1024) {
                tokio::time::sleep_until(next).await;
                let delay = std::time::Duration::from_secs_f64(chunk.len() as f64 / bytes_per_second as f64);
                next = tokio::time::Instant::now() + delay;
                self.send.write_all(chunk).await?;
            }
        } else {
            self.send.write_all(&body).await?;
        }
        Ok(())
    }

    pub(super) async fn read(&mut self) -> Result<Packet> {
        let mut prefix = [0; 4];
        self.recv.read_exact(&mut prefix).await?;
        let body = u32::from_be_bytes(prefix) as usize;
        self.bytes -= self.check_length(body)?;
        let mut buf = vec![0; body];
        self.recv.read_exact(&mut buf).await?;
        ensure!(buf[0] == FORMAT, "unsupported v2 frame format");
        let (packet, trailing): (Packet, _) = postcard::take_from_bytes(&buf[1..])?;
        ensure!(trailing.is_empty(), "trailing bytes in v2 frame");
        ensure_admission_terminator(&packet, self.bytes)?;
        self.charge_item(&packet)?;
        Ok(packet)
    }

    pub(super) fn reset_budget(&mut self) {
        self.bytes = V2_ROUND_BYTES;
        self.items = V2_ROUND_ITEMS;
    }

    pub(super) async fn read_ack(&mut self, expected: u16) -> Result<()> {
        ensure!(matches!(self.read().await?, Packet::Ack(n) if n == expected), "invalid v2 commit ACK");
        Ok(())
    }

    fn can_send_item(&self) -> bool {
        // Reserve room for this item's ACK plus End and Done.
        self.items > 0 && self.bytes >= V2_FRAME_BYTES + 128
    }
}

fn ensure_admission_terminator(packet: &Packet, remaining: usize) -> Result<()> {
    ensure!(
        !matches!(packet, Packet::Admission(_)) || remaining >= DONE_BYTES,
        "v2 admission has no bytes left for its terminator"
    );
    Ok(())
}

/// An authenticated join or pair exchange. Every message is bounded and charged to the round.
pub struct AdmissionChannel(Channel, Arc<RoundLease>);

impl AdmissionChannel {
    /// Hold the round slot through work that cannot be cancelled when the connection closes.
    pub fn spawn_blocking<T: Send + 'static>(
        &self,
        op: impl FnOnce() -> T + Send + 'static,
    ) -> tokio::task::JoinHandle<T> {
        let lease = self.1.clone();
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            op()
        })
    }

    pub async fn write(&mut self, bytes: Vec<u8>) -> Result<()> {
        ensure!(bytes.len() <= PART_BYTES, "v2 admission payload is too large");
        self.0.write(Packet::Admission(bytes)).await
    }

    pub async fn read(&mut self) -> Result<Vec<u8>> {
        let Packet::Admission(bytes) = self.0.read().await? else { bail!("expected v2 admission message") };
        ensure!(bytes.len() <= PART_BYTES, "v2 admission payload is too large");
        Ok(bytes)
    }
}

pub(super) struct Transport {
    pub(super) db: Arc<SyncDb>,
    pub(super) host: Arc<dyn V2Host>,
    pub(super) local: DeviceId,
    pub(super) slots: Arc<RoundSlots>,
    pub(super) staging_gate: Mutex<()>,
}

impl Transport {
    pub(super) async fn blocking<T: Send + 'static>(
        self: &Arc<Self>,
        lease: Option<&Arc<RoundLease>>,
        op: impl FnOnce(&Self) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let transport = self.clone();
        let lease = lease.cloned();
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            op(&transport)
        })
        .await?
    }

    fn authorize(&self, remote: EndpointId, direction: Direction, target: &Target) -> Result<DeviceId> {
        target.validate()?;
        let peer = self.host.authorize_endpoint(remote, direction, target)?;
        if let Target::History(V2HistoryRoute::Key(_, recipient)) = target {
            let receiving = if direction == Direction::Send { peer } else { self.local };
            ensure!(*recipient == receiving, "v2 key is wrapped to a different recipient");
        }
        Ok(peer)
    }

    fn next(
        &self,
        remote: EndpointId,
        target: &Target,
        staged: Option<&Resume>,
        continuation: Option<V2Cursor>,
    ) -> Result<Option<PageItem>> {
        let peer = match self.authorize(remote, Direction::Send, target) {
            Ok(peer) => peer,
            // A signed replica can exchange controls while installing its app
            // principal. It has no payload to serve yet.
            Err(error) if error.is::<PayloadPending>() => return Ok(None),
            Err(error) => return Err(error),
        };
        let chunk = match target {
            Target::History(route) => {
                let cursor = continuation.unwrap_or(self.db.v2_peer_cursor(peer, route)?);
                if continuation.is_none() && cursor.offset != 0 {
                    let item = self
                        .db
                        .v2_chunk(route, V2Cursor { offset: 1, ..cursor }, 1)?
                        .context("missing partial history item")?;
                    let offset = staged
                        .filter(|staged| staged.matches(target, &item))
                        .map_or(0, |staged| staged.next)
                        .min(cursor.offset);
                    self.db.v2_chunk_by_hash(route, item.hash, offset, PART_BYTES)?
                } else {
                    self.db.v2_chunk(route, cursor, PART_BYTES)?
                }
            }
            Target::Proof { stream, hash, offset } => {
                self.db.v2_chunk_by_hash(&V2HistoryRoute::Batch(stream.clone()), *hash, *offset, PART_BYTES)?
            }
            Target::BlobPart { scope, manifest, offset } => {
                let bytes = self.host.blob_part(peer, scope, *manifest, *offset)?;
                if bytes.is_empty() {
                    return Ok(None);
                }
                ensure!(bytes.len() <= BLOB_PART_BYTES, "attachment source exceeded its part budget");
                Some(V2Chunk {
                    position: i64::try_from(*offset / BLOB_PART_BYTES as u64 + 1)?,
                    hash: part_hash(*manifest, *offset, &bytes),
                    offset: 0,
                    total: bytes.len(),
                    bytes,
                })
            }
            Target::Inventory { scope, after } => {
                let item = self.db.v2_inventory(scope, *after, 1)?.pop().map(|row| PageItem::Inventory {
                    position: row.position,
                    stream: row.stream,
                    sequence: row.head.sequence,
                    head: row.head.hash,
                });
                self.authorize(remote, Direction::Send, target)?;
                return Ok(item);
            }
        };
        self.authorize(remote, Direction::Send, target)?;
        Ok(chunk.map(|chunk| {
            if chunk.total > MAX_LOGICAL_ITEM {
                PageItem::Oversized { position: chunk.position, hash: chunk.hash, total: chunk.total }
            } else {
                PageItem::Chunk(chunk)
            }
        }))
    }

    fn ack(&self, remote: EndpointId, target: &Target, cursor: Option<V2Cursor>) -> Result<()> {
        let peer = self.authorize(remote, Direction::Send, target)?;
        if let (Target::History(route), Some(cursor)) = (target, cursor) {
            self.db.ack_v2_cursor(peer, route, cursor)?;
        }
        Ok(())
    }

    async fn flush_acks(
        self: &Arc<Self>,
        channel: &mut Channel,
        lease: &Arc<RoundLease>,
        remote: EndpointId,
        targets: &[Target],
        sent: u16,
        pending: &mut Vec<(usize, V2Cursor)>,
    ) -> Result<()> {
        let mut expected = sent - pending.len() as u16;
        let mut latest = BTreeMap::new();
        let read = async {
            for (route, cursor) in pending.drain(..) {
                channel.read_ack(expected).await?;
                latest.insert(route, cursor);
                expected += 1;
            }
            Ok(())
        }
        .await;
        // Preserve the acknowledged prefix even if the peer closed before the
        // final ACK. Unacknowledged records replay from their durable receipt.
        if !latest.is_empty() {
            let acknowledged =
                latest.into_iter().map(|(route, cursor)| (targets[route].clone(), cursor)).collect::<Vec<_>>();
            self.blocking(Some(lease), move |t| {
                for (target, cursor) in acknowledged {
                    t.ack(remote, &target, Some(cursor))?;
                }
                Ok(())
            })
            .await?;
        }
        read
    }

    fn receive(&self, remote: EndpointId, target: &Target, item: &PageItem) -> Result<()> {
        let peer = self.authorize(remote, Direction::Receive, target)?;
        let PageItem::Chunk(chunk) = item else {
            return self.host.commit(peer, target, item, &self.db);
        };
        if let Target::BlobPart { manifest, offset, .. } = target {
            // The app owns the durable offset. Historical transport receipts can
            // outlive app staging and must not skip a newly requested range.
            if part_hash(*manifest, *offset, &chunk.bytes) != chunk.hash {
                return Err(BadBlobPart { manifest: *manifest }.into());
            }
            return self.host.commit(peer, target, item, &self.db);
        }
        let _gate = self.staging_gate.lock().unwrap();
        let mut stages = self.stages()?;
        if self.host.committed(peer, target, chunk.hash)? {
            if stages.iter().any(|(owner, stage)| *owner == peer && stage.matches(target, chunk)) {
                self.discard_stage(&mut stages, peer)?;
            }
            return Ok(());
        }
        if chunk.offset == 0 && chunk.total == chunk.bytes.len() {
            // A complete frame has no prefix to recover. Its durable receipt belongs
            // to the host commit, and a lost ACK can replay the complete frame.
            self.discard_stage(&mut stages, peer)?;
            return self.host.commit(peer, target, item, &self.db);
        }
        if !stages.iter().any(|(owner, stage)| *owner == peer && stage.matches(target, chunk)) {
            ensure!(chunk.offset == 0, "v2 transfer has no staged prefix");
            self.discard_stage(&mut stages, peer)?;
            if stages.len() == STAGE_RESERVATIONS {
                let active = self
                    .slots
                    .active
                    .lock()
                    .unwrap()
                    .iter()
                    .filter_map(|(endpoint, kind)| (*kind == RoundKind::Pull).then_some(*endpoint))
                    .collect::<Vec<_>>();
                let active =
                    active.into_iter().filter_map(|endpoint| self.host.member(endpoint).ok()).collect::<BTreeSet<_>>();
                let abandoned = stages
                    .iter()
                    .map(|(owner, _)| *owner)
                    .find(|owner| !active.contains(owner))
                    .context("all v2 staging reservations are active")?;
                self.discard_stage(&mut stages, abandoned)?;
            }
            // Save the identity first. After a crash the transfer can safely restart at zero
            // or repeat the last part, and reclamation can still find its encrypted bytes.
            stages.push((peer, Resume::new(target, chunk)));
            self.save_stages(&stages)?;
        }
        self.db.stage_v2_chunk(peer, chunk)?;
        let next = chunk.continuation().offset;
        if next != 0 {
            let index = stages.iter().position(|(owner, _)| *owner == peer).context("missing v2 stage")?;
            let mut entry = stages.remove(index);
            entry.1.next = entry.1.next.max(next);
            stages.push(entry);
            self.save_stages(&stages)?;
        } else {
            self.host.commit(peer, target, item, &self.db)?;
            self.discard_stage(&mut stages, peer)?;
        }
        Ok(())
    }

    fn stages(&self) -> Result<Vec<(DeviceId, Resume)>> {
        self.db
            .kv_get(STAGES)?
            .map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into))
            .unwrap_or_else(|| Ok(Vec::new()))
    }

    fn save_stages(&self, stages: &[(DeviceId, Resume)]) -> Result<()> {
        self.db.kv_set(STAGES, &serde_json::to_vec(stages)?)
    }

    fn discard_stage(&self, stages: &mut Vec<(DeviceId, Resume)>, peer: DeviceId) -> Result<()> {
        if let Some(index) = stages.iter().position(|(owner, _)| *owner == peer) {
            self.db.clear_v2_staged(peer, stages[index].1.hash)?;
            stages.remove(index);
            self.save_stages(stages)?;
        }
        Ok(())
    }

    fn request_resume(&self, remote: EndpointId, mut request: PageRequest) -> Result<(PageRequest, Option<Resume>)> {
        let peer = self.host.member(remote)?;
        let _gate = self.staging_gate.lock().unwrap();
        let staged = self.stages()?.into_iter().find(|(owner, _)| *owner == peer).map(|(_, stage)| stage);
        let staged = match staged {
            Some(stage) if self.db.v2_staged_chunk(peer, stage.hash, 0)?.is_some() => Some(stage),
            _ => None,
        };
        for target in &mut request.targets {
            if let Target::Proof { stream, hash, offset } = target {
                *offset = staged
                    .as_ref()
                    .filter(|stage| stage.route == ResumeRoute::Proof(stream.clone()) && stage.hash == *hash)
                    .map_or(0, |stage| stage.next);
            }
        }
        request.validate()?;
        Ok((request, staged))
    }

    async fn serve(self: &Arc<Self>, conn: &Connection, lease: &Arc<RoundLease>) -> Result<()> {
        // Leave time for End/Done and the close after the last acknowledged item.
        let yield_at = Instant::now() + ROUND * 3 / 4;
        let remote = conn.remote_id();
        let removal = self
            .blocking(Some(lease), move |t| {
                t.host.ready()?;
                t.host.removed_peer(remote)
            })
            .await?;
        if let Some(removal) = removal {
            return self.serve_removal(conn, lease, removal).await;
        }
        let (send, recv) = conn.accept_bi().await?;
        let mut channel = Channel::new(send, recv);
        let Packet::Open { request, staged } = channel.read().await? else { bail!("expected v2 page request") };
        request.validate()?;
        let PageRequest { mut targets, start_at } = request;
        // Scope inventory may announce several authors' batch streams. Keep
        // their cursors distinct and check signed authority for each frame.
        let all_batches = targets.iter().all(|target| matches!(target, Target::History(V2HistoryRoute::Batch(_))));
        let window_history = all_batches || matches!(targets.as_slice(), [Target::History(V2HistoryRoute::Control)]);
        let mut pending_acks = Vec::new();
        let mut exhausted = vec![false; targets.len()];
        let mut cursors = vec![None; targets.len()];
        let mut active = targets.len();
        let mut index = usize::from(start_at);
        let mut committed = 0;
        while active != 0 && channel.can_send_item() && (committed == 0 || Instant::now() < yield_at) {
            if !exhausted[index] {
                let target = targets[index].clone();
                let requested = target.clone();
                let cursor = cursors[index];
                let resume = staged.clone();
                if let Some(item) =
                    self.blocking(Some(lease), move |t| t.next(remote, &requested, resume.as_ref(), cursor)).await?
                {
                    item.against(&target)?;
                    // Anchor each batch page before prefetch. If fetching its
                    // next item stalls, at least this first ACK is durable.
                    let anchor = committed == 0 && matches!(target, Target::History(V2HistoryRoute::Batch(_)));
                    let windowed = window_history
                        && !anchor
                        && matches!(&item, PageItem::Chunk(chunk) if chunk.offset == 0
                            && chunk.total == chunk.bytes.len() && chunk.total <= ACK_WINDOW_FRAME_BYTES);
                    if !windowed && !pending_acks.is_empty() {
                        self.flush_acks(&mut channel, lease, remote, &targets, committed, &mut pending_acks).await?;
                        let recheck = target.clone();
                        self.blocking(Some(lease), move |t| t.authorize(remote, Direction::Send, &recheck)).await?;
                    }
                    let progress = progress(&mut targets[index], &item);
                    cursors[index] = progress.cursor;
                    channel.write(Packet::Data { route: index as u16, item }).await?;
                    if windowed {
                        pending_acks.push((index, progress.cursor.expect("a complete frame advances its cursor")));
                    } else {
                        ensure!(
                            matches!(channel.read().await?, Packet::Ack(n) if n == committed),
                            "invalid v2 commit ACK"
                        );
                        self.blocking(Some(lease), move |t| t.ack(remote, &target, progress.cursor)).await?;
                    }
                    committed += 1;
                    if pending_acks.len() == ACK_WINDOW {
                        self.flush_acks(&mut channel, lease, remote, &targets, committed, &mut pending_acks).await?;
                    }
                    if progress.partial {
                        continue;
                    }
                    if !progress.exhausted {
                        index = (index + 1) % targets.len();
                        continue;
                    }
                }
                exhausted[index] = true;
                active -= 1;
            }
            index = (index + 1) % targets.len();
        }
        if !pending_acks.is_empty() {
            self.flush_acks(&mut channel, lease, remote, &targets, committed, &mut pending_acks).await?;
        }
        channel.write(Packet::End(Continuation { more: active != 0, next_route: index as u16, committed })).await?;
        channel.send.finish()?;
        ensure!(matches!(channel.read().await?, Packet::Done), "v2 peer did not close the page");
        Ok(())
    }

    pub(super) async fn pull(
        self: &Arc<Self>,
        conn: &Connection,
        lease: &Arc<RoundLease>,
        request: PageRequest,
        deadline: Instant,
    ) -> Result<Continuation> {
        let mut checkpoint = None;
        match timeout_at(deadline, self.pull_page(conn, lease, request, &mut checkpoint)).await {
            Ok(result) => result,
            Err(elapsed) => {
                if let Some(progress) = checkpoint {
                    tracing::debug!(
                        path = selected_path(conn),
                        committed = progress.committed,
                        more = progress.more,
                        "bounded v2 sync pull"
                    );
                }
                conn.close(NOT_TAKEN.into(), b"page deadline");
                // Our receipts and fragments are durable. If the last ACK was lost,
                // the sender can replay from its earlier cursor against those receipts.
                checkpoint.ok_or_else(|| elapsed.into())
            }
        }
    }

    async fn pull_page(
        self: &Arc<Self>,
        conn: &Connection,
        lease: &Arc<RoundLease>,
        request: PageRequest,
        checkpoint: &mut Option<Continuation>,
    ) -> Result<Continuation> {
        request.validate()?;
        let remote = conn.remote_id();
        let (request, staged) = self.blocking(Some(lease), move |t| t.request_resume(remote, request)).await?;
        let (send, recv) = conn.open_bi().await?;
        let mut channel = Channel::new(send, recv);
        let mut targets = request.targets.clone();
        channel.write(Packet::Open { request, staged }).await?;
        let mut committed = 0;
        let mut reported = BTreeSet::new();
        let mut partial: Option<(u16, Hash32, V2Cursor)> = None;
        loop {
            match channel.read().await? {
                Packet::Data { route, item } => {
                    let target = targets.get_mut(usize::from(route)).context("v2 item names an unrequested route")?;
                    item.against(target)?;
                    let requested = target.clone();
                    let kind = match target {
                        Target::History(V2HistoryRoute::Control) => "control",
                        Target::History(V2HistoryRoute::Key(..)) => "scoped_key",
                        Target::History(V2HistoryRoute::Batch(_)) => "batch",
                        Target::History(V2HistoryRoute::Blob(_)) => "manifest",
                        Target::Inventory { .. } => "inventory",
                        Target::Proof { .. } => "proof",
                        Target::BlobPart { .. } => "attachment_part",
                    };
                    receive_progress(&mut partial, route, &item)?;
                    progress(target, &item);
                    self.blocking(Some(lease), move |t| t.receive(remote, &requested, &item)).await?;
                    if tracing::enabled!(tracing::Level::DEBUG) && reported.insert(kind) {
                        tracing::debug!(path = selected_path(conn), kind, "first durable v2 frame for route kind");
                    }
                    let next_route = if partial.is_some() { route } else { (route + 1) % targets.len() as u16 };
                    *checkpoint = Some(Continuation { more: true, next_route, committed: committed + 1 });
                    channel.write(Packet::Ack(committed)).await?;
                    committed += 1;
                }
                Packet::End(end) => {
                    ensure!(
                        end.committed == committed
                            && usize::from(end.next_route) < targets.len()
                            && (!end.more || committed > 0),
                        "invalid or empty v2 continuation"
                    );
                    let path = selected_path(conn);
                    channel.write(Packet::Done).await?;
                    channel.send.finish()?;
                    match conn.closed().await {
                        iroh::endpoint::ConnectionError::ApplicationClosed(close)
                            if close.error_code == TAKEN.into() =>
                        {
                            tracing::debug!(path, committed, more = end.more, "completed v2 sync pull");
                            return Ok(end);
                        }
                        other => bail!("v2 round did not finish: {other}"),
                    }
                }
                _ => bail!("unexpected v2 page frame"),
            }
        }
    }
}

fn selected_path(conn: &Connection) -> &'static str {
    conn.paths().iter().find(|path| path.is_selected()).map_or("unknown", |path| {
        if path.is_relay() {
            "relay"
        } else if path.is_ip() {
            "direct"
        } else {
            "other"
        }
    })
}

const STAGES: &str = "transport-stage-index/2";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
enum ResumeRoute {
    History(V2HistoryRoute),
    Proof(V2Stream),
    BlobPart(Scope, Hash32, u64),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Resume {
    route: ResumeRoute,
    position: i64,
    hash: Hash32,
    next: usize,
}

impl Resume {
    fn new(target: &Target, chunk: &V2Chunk) -> Self {
        let route = match target {
            Target::History(route) => ResumeRoute::History(route.clone()),
            Target::Proof { stream, .. } => ResumeRoute::Proof(stream.clone()),
            Target::BlobPart { scope, manifest, offset } => ResumeRoute::BlobPart(scope.clone(), *manifest, *offset),
            Target::Inventory { .. } => unreachable!("inventory has no fragments"),
        };
        Self { route, position: chunk.position, hash: chunk.hash, next: 0 }
    }

    fn matches(&self, target: &Target, chunk: &V2Chunk) -> bool {
        let other = Self::new(target, chunk);
        self.route == other.route && self.position == other.position && self.hash == other.hash
    }
}

fn receive_progress(partial: &mut Option<(u16, Hash32, V2Cursor)>, route: u16, item: &PageItem) -> Result<()> {
    if let Some((held_route, hash, cursor)) = *partial {
        ensure!(
            matches!(item, PageItem::Chunk(chunk)
            if held_route == route && chunk.hash == hash && chunk.position == cursor.position && chunk.offset == cursor.offset),
            "incomplete v2 item was interleaved"
        );
    }
    *partial = match item {
        PageItem::Chunk(chunk) if chunk.continuation().offset != 0 => {
            ensure!(chunk.bytes.len() == PART_BYTES, "short nonfinal v2 fragment");
            Some((route, chunk.hash, chunk.continuation()))
        }
        _ => None,
    };
    Ok(())
}

struct Progress {
    cursor: Option<V2Cursor>,
    partial: bool,
    exhausted: bool,
}

fn progress(target: &mut Target, item: &PageItem) -> Progress {
    let cursor = match item {
        PageItem::Inventory { position, .. } => {
            if let Target::Inventory { after, .. } = target {
                *after = *position;
            }
            None
        }
        PageItem::Chunk(chunk) => Some(chunk.continuation()),
        PageItem::Oversized { position, .. } => Some(V2Cursor { position: *position, offset: 0 }),
    };
    let partial = cursor.is_some_and(|cursor| cursor.offset != 0);
    if let (Target::Proof { offset, .. }, Some(cursor)) = (&mut *target, cursor) {
        *offset = cursor.offset;
    }
    Progress {
        cursor,
        partial,
        exhausted: matches!(target, Target::Proof { .. } | Target::BlobPart { .. }) && !partial,
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum RoundKind {
    Pull,
    Serve,
    Admission,
    Command,
}

/// Four rounds per core. Each peer can pull, serve and exchange one enrolled command
/// concurrently. Join and ordinary pairing keep an exclusive slot for that peer.
/// A blocking database step keeps its lease on cancellation until it has finished.
#[derive(Default)]
pub struct RoundSlots {
    active: Mutex<BTreeSet<(EndpointId, RoundKind)>>,
}

pub(super) struct RoundLease {
    slots: Arc<RoundSlots>,
    peer: EndpointId,
    kind: RoundKind,
}

/// The local slot was denied or a Pair peer reported its dedicated pre-handler refusal.
#[derive(Debug)]
pub struct AdmissionBusy;

impl std::fmt::Display for AdmissionBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("v2 round capacity exceeded")
    }
}

impl std::error::Error for AdmissionBusy {}

impl RoundSlots {
    pub(super) fn start(self: &Arc<Self>, peer: EndpointId, kind: RoundKind) -> Result<Arc<RoundLease>> {
        let mut active = self.active.lock().unwrap();
        let exclusive = if kind == RoundKind::Admission {
            active.iter().any(|(endpoint, _)| *endpoint == peer)
        } else {
            active.contains(&(peer, RoundKind::Admission))
        };
        if active.len() >= 4 || exclusive || !active.insert((peer, kind)) {
            return Err(AdmissionBusy.into());
        }
        Ok(Arc::new(RoundLease { slots: self.clone(), peer, kind }))
    }
}

impl Drop for RoundLease {
    fn drop(&mut self) {
        self.slots.active.lock().unwrap().remove(&(self.peer, self.kind));
    }
}

pub(super) struct Handler {
    pub(super) transport: Arc<Transport>,
    pub(super) admission: Option<(AdmissionKind, Arc<dyn V2Admission>)>,
}

impl Handler {
    async fn serve(&self, conn: &Connection, lease: &Arc<RoundLease>) -> Result<()> {
        let peer = conn.remote_id();
        if let Some((kind, hook)) = &self.admission {
            self.transport.blocking(Some(lease), |t| t.host.ready()).await?;
            let (send, recv) = conn.accept_bi().await?;
            let mut channel = AdmissionChannel(Channel::new(send, recv), lease.clone());
            hook.serve(*kind, peer, &mut channel).await?;
            channel.0.send.finish()?;
            ensure!(matches!(channel.0.read().await?, Packet::Done), "v2 admission did not finish");
            Ok(())
        } else {
            self.transport.serve(conn, lease).await
        }
    }
}

impl std::fmt::Debug for Handler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("V2Handler")
    }
}

impl ProtocolHandler for Handler {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let deadline = self.admission.as_ref().map_or(ROUND, |(kind, _)| kind.deadline());
        let is_pair = matches!(&self.admission, Some((AdmissionKind::Pair, _)));
        let kind = match &self.admission {
            Some((AdmissionKind::Pair, hook)) if hook.pair_is_command() => RoundKind::Command,
            Some(_) => RoundKind::Admission,
            None => RoundKind::Serve,
        };
        let lease = match self.transport.slots.start(conn.remote_id(), kind) {
            Ok(lease) => lease,
            Err(error) => {
                if is_pair {
                    tracing::debug!(
                        "v2 Pair with {} refused before admission: {error:#}",
                        conn.remote_id().fmt_short()
                    );
                    conn.close(ADMISSION_BUSY.into(), b"admission busy");
                } else {
                    tracing::debug!(peer = %conn.remote_id().fmt_short(), "v2 serve slot refused: {error:#}");
                    conn.close(NOT_TAKEN.into(), b"done");
                }
                return Ok(());
            }
        };
        let result = timeout(deadline, self.serve(&conn, &lease)).await;
        let code = match result {
            Ok(Ok(())) => TAKEN,
            Ok(Err(error)) => {
                tracing::debug!(peer = %conn.remote_id().fmt_short(), "v2 serving error: {error:#}");
                NOT_TAKEN
            }
            Err(_) => {
                tracing::debug!(peer = %conn.remote_id().fmt_short(), "v2 serve deadline elapsed");
                NOT_TAKEN
            }
        };
        conn.close(code.into(), b"done");
        Ok(())
    }
}

/// A command handle to a live node's endpoint and the same four round slots.
#[derive(Clone)]
pub struct CommandDialler {
    pub(super) endpoint: iroh::Endpoint,
    pub(super) slots: Arc<RoundSlots>,
}

impl CommandDialler {
    pub async fn admit<T>(
        &self,
        peer: iroh::EndpointAddr,
        exchange: impl for<'a> FnOnce(&'a mut AdmissionChannel) -> Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>,
    ) -> Result<T> {
        admission_with_slot(&self.endpoint, &self.slots, peer, AdmissionKind::Pair, RoundKind::Command, exchange).await
    }
}

/// Onboarding dialler for a fresh profile. The caller authenticates the remote endpoint from its
/// invite or pairing flow. The server admission adapter validates the flow before returning data.
pub async fn admission_round<T>(
    endpoint: &iroh::Endpoint,
    slots: &Arc<RoundSlots>,
    peer: iroh::EndpointAddr,
    kind: AdmissionKind,
    exchange: impl for<'a> FnOnce(&'a mut AdmissionChannel) -> Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>,
) -> Result<T> {
    admission_with_slot(endpoint, slots, peer, kind, RoundKind::Admission, exchange).await
}

async fn admission_with_slot<T>(
    endpoint: &iroh::Endpoint,
    slots: &Arc<RoundSlots>,
    peer: iroh::EndpointAddr,
    kind: AdmissionKind,
    slot: RoundKind,
    exchange: impl for<'a> FnOnce(&'a mut AdmissionChannel) -> Pin<Box<dyn Future<Output = Result<T>> + Send + 'a>>,
) -> Result<T> {
    let lease = slots.start(peer.id, slot)?;
    timeout(kind.deadline(), async {
        let conn = endpoint.connect(peer, kind.alpn()).await?;
        let opened = async {
            let (send, recv) = conn.open_bi().await?;
            let mut channel = AdmissionChannel(Channel::new(send, recv), lease);
            let value = exchange(&mut channel).await?;
            Ok::<_, anyhow::Error>((channel, value))
        }
        .await;
        let (mut channel, value) = opened.map_err(|error| {
            if kind == AdmissionKind::Pair
                && matches!(conn.close_reason(),
                Some(iroh::endpoint::ConnectionError::ApplicationClosed(close))
                    if close.error_code == ADMISSION_BUSY.into())
            {
                return AdmissionBusy.into();
            }
            error
        })?;
        // A completed exchange can have executed. The terminator and final close are never retried.
        channel.0.write(Packet::Done).await?;
        channel.0.send.finish()?;
        match conn.closed().await {
            iroh::endpoint::ConnectionError::ApplicationClosed(close) if close.error_code == TAKEN.into() => Ok(value),
            other => bail!("v2 admission did not finish: {other}"),
        }
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::SecretKey;

    struct Host;
    impl V2Host for Host {
        fn ready(&self) -> Result<()> {
            Ok(())
        }
        fn member(&self, endpoint: EndpointId) -> Result<DeviceId> {
            Ok(DeviceId(krnl_identity::crypto::SignPub(*endpoint.as_bytes())))
        }
        fn authorize(&self, _: DeviceId, _: Direction, _: &Target) -> Result<()> {
            Ok(())
        }
        fn blob_part(&self, _: DeviceId, _: &Scope, _: Hash32, offset: u64) -> Result<Vec<u8>> {
            Ok(vec![(offset / BLOB_PART_BYTES as u64) as u8; BLOB_PART_BYTES])
        }
        fn committed(&self, _: DeviceId, _: &Target, _: Hash32) -> Result<bool> {
            Ok(false)
        }
        fn commit(&self, _: DeviceId, _: &Target, _: &PageItem, _: &SyncDb) -> Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn attachment_stream_sends_a_full_window_before_the_durable_ack() {
        use krnl_core::sync_types::{Feature, Place, TypedRowId};
        use krnl_core::{new_id, Table};
        use std::path::Path;

        use super::super::{endpoint_builder, Net, V2Node, SYNC_V2_ALPN};

        let net = Net::loopback();
        let db = Arc::new(SyncDb::open(Path::new(":memory:"), &[8; 32]).unwrap());
        let control = b"control sent during attachment transfer";
        db.keep_v2_history(&V2HistoryRoute::Control, Hash32::of(control), control, None).unwrap();
        let device = krnl_identity::DeviceKeys::from_root(krnl_identity::DeviceRoot::generate());
        let node = V2Node::start(&device, db.clone(), net.clone(), Arc::new(Host), Arc::new(ProbeAdmission(db)))
            .await
            .unwrap();
        let client = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let connection = client.connect(node.addr(), b"krnl/blob/2").await.expect("dedicated attachment ALPN");
        let (send, recv) = connection.open_bi().await.unwrap();
        let mut wire = Channel::new(send, recv);
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
            place: Place::Workspace,
            feature: Feature::Docs,
            epoch: 1,
        };
        let manifest = Hash32([7; 32]);
        let targets = [0, BLOB_PART_BYTES as u64]
            .map(|offset| Target::BlobPart { scope: scope.clone(), manifest, offset })
            .to_vec();
        wire.write(Packet::Open { request: PageRequest { targets, start_at: 0 }, staged: None }).await.unwrap();

        for index in 0..2 {
            let data = timeout(std::time::Duration::from_secs(2), wire.read())
                .await
                .expect("the next attachment frame waited on an ACK")
                .unwrap();
            let Packet::Attachment { route, bytes, .. } = data else { panic!("expected attachment data") };
            assert_eq!(route, index);
            assert_eq!(bytes, vec![index as u8; BLOB_PART_BYTES]);
        }
        assert!(matches!(wire.read().await.unwrap(), Packet::End(Continuation { committed: 2, .. })));

        // Even with the file ACK held, the same endpoint can complete a row exchange.
        let row = client.connect(node.addr(), SYNC_V2_ALPN).await.unwrap();
        let (send, recv) = row.open_bi().await.unwrap();
        let mut rows = Channel::new(send, recv);
        rows.write(Packet::Open {
            request: PageRequest { targets: vec![Target::History(V2HistoryRoute::Control)], start_at: 0 },
            staged: None,
        })
        .await
        .unwrap();
        let response = timeout(std::time::Duration::from_secs(2), rows.read()).await.unwrap().unwrap();
        let Packet::Data { route: 0, item: PageItem::Chunk(chunk) } = response else {
            panic!("the row stream did not send its control");
        };
        assert_eq!(chunk.bytes, control);
        rows.write(Packet::Ack(0)).await.unwrap();
        assert!(matches!(rows.read().await.unwrap(), Packet::End(Continuation { committed: 1, .. })));
        rows.write(Packet::Done).await.unwrap();
        rows.send.finish().unwrap();
        assert!(matches!(row.closed().await,
            iroh::endpoint::ConnectionError::ApplicationClosed(close) if close.error_code == TAKEN.into()));
        wire.write(Packet::Ack(1)).await.unwrap();
        wire.write(Packet::Done).await.unwrap();
        wire.send.finish().unwrap();
        assert!(matches!(connection.closed().await,
            iroh::endpoint::ConnectionError::ApplicationClosed(close) if close.error_code == TAKEN.into()));
        node.shutdown().await.unwrap();
        client.close().await;
    }

    #[tokio::test]
    async fn complete_controls_can_cross_the_wire_before_the_first_ack() {
        check_ack_window(&[V2HistoryRoute::Control], false).await;
    }

    #[tokio::test]
    async fn complete_batches_cross_the_wire_before_ack_and_replay_the_unacknowledged_tail() {
        check_ack_window(&[V2HistoryRoute::Batch(test_stream())], true).await;
    }

    #[tokio::test]
    async fn multiple_authors_share_an_ack_window_without_sharing_cursors() {
        let first = test_stream();
        let second =
            V2Stream { scope: first.scope.clone(), author: DeviceId(krnl_identity::crypto::SignPub([10; 32])) };
        check_ack_window(&[V2HistoryRoute::Batch(first), V2HistoryRoute::Batch(second)], true).await;
    }

    fn test_stream() -> V2Stream {
        use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
        use krnl_core::{new_id, Table};

        V2Stream {
            scope: Scope {
                workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
                place: Place::Workspace,
                feature: Feature::Issues,
                epoch: 1,
            },
            author: DeviceId(krnl_identity::crypto::SignPub([9; 32])),
        }
    }

    async fn check_ack_window(routes: &[V2HistoryRoute], lose_last_ack: bool) {
        use std::path::Path;
        use std::time::Duration;

        use super::super::{endpoint_builder, Net, SYNC_V2_ALPN};
        use crate::store::V2Link;
        use iroh::protocol::Router;

        let db = Arc::new(SyncDb::open(Path::new(":memory:"), &[8; 32]).unwrap());
        let batch_frames =
            [(0, b"first".as_slice()), (routes.len() - 1, b"second".as_slice()), (0, b"third".as_slice())];
        let controls = [(0, b"first".as_slice()), (0, b"second".as_slice())];
        let frames = if lose_last_ack { batch_frames.as_slice() } else { controls.as_slice() };
        let mut previous = vec![None::<V2Link>; routes.len()];
        for &(index, payload) in frames {
            let route = &routes[index];
            let hash = Hash32::of(payload);
            let link = matches!(route, V2HistoryRoute::Batch(_)).then_some(V2Link {
                sequence: previous[index].map_or(1, |link| link.sequence + 1),
                hash,
                previous: previous[index].map(|link| link.hash),
            });
            db.keep_v2_history(route, hash, payload, link).unwrap();
            previous[index] = link;
        }
        let transport = Arc::new(Transport {
            db: db.clone(),
            host: Arc::new(Host),
            local: DeviceId(krnl_identity::crypto::SignPub([9; 32])),
            slots: Arc::default(),
            staging_gate: Mutex::new(()),
        });
        let net = Net::loopback();
        let endpoint = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let server = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let addr = server.addr();
        let router = Router::builder(server).accept(SYNC_V2_ALPN, Handler { transport, admission: None }).spawn();
        let conn = endpoint.connect(addr.clone(), SYNC_V2_ALPN).await.unwrap();
        let (send, recv) = conn.open_bi().await.unwrap();
        let mut channel = Channel::new(send, recv);
        let request = PageRequest { targets: routes.iter().cloned().map(Target::History).collect(), start_at: 0 };
        channel.write(Packet::Open { request: request.clone(), staged: None }).await.unwrap();
        let mut cursors = Vec::new();
        for (index, &(expected_route, expected)) in frames.iter().enumerate() {
            let frame = timeout(Duration::from_secs(3), channel.read())
                .await
                .expect("the next complete history frame waited for a network ACK")
                .unwrap();
            let Packet::Data { route, item: PageItem::Chunk(chunk) } = frame else {
                panic!("expected a complete history frame");
            };
            assert_eq!(usize::from(route), expected_route);
            assert_eq!(chunk.bytes.as_slice(), expected);
            cursors.push(chunk.continuation());
            if lose_last_ack && index == 0 {
                channel.write(Packet::Ack(0)).await.unwrap();
            }
        }

        let peer = DeviceId(krnl_identity::crypto::SignPub(*endpoint.id().as_bytes()));
        let assert_cursors = |count| {
            for (route_index, route) in routes.iter().enumerate() {
                let expected = frames[..count]
                    .iter()
                    .rposition(|&(index, _)| index == route_index)
                    .map_or(V2Cursor::default(), |position| cursors[position]);
                assert_eq!(db.v2_peer_cursor(peer, route).unwrap(), expected);
            }
        };
        assert_cursors(usize::from(lose_last_ack));
        let (conn, mut channel, committed) = if lose_last_ack {
            channel.write(Packet::Ack(1)).await.unwrap();
            channel.send.finish().unwrap();
            assert!(matches!(conn.closed().await,
                iroh::endpoint::ConnectionError::ApplicationClosed(close) if close.error_code == NOT_TAKEN.into()));
            assert_cursors(2);

            let conn = endpoint.connect(addr, SYNC_V2_ALPN).await.unwrap();
            let (send, recv) = conn.open_bi().await.unwrap();
            let mut channel = Channel::new(send, recv);
            channel.write(Packet::Open { request, staged: None }).await.unwrap();
            let Packet::Data { route: 0, item: PageItem::Chunk(retry) } = channel.read().await.unwrap() else {
                panic!("expected the unacknowledged history frame");
            };
            assert_eq!(retry.bytes.as_slice(), frames[2].1);
            channel.write(Packet::Ack(0)).await.unwrap();
            (conn, channel, 1)
        } else {
            channel.write(Packet::Ack(0)).await.unwrap();
            channel.write(Packet::Ack(1)).await.unwrap();
            (conn, channel, 2)
        };
        let Packet::End(end) = channel.read().await.unwrap() else { panic!("expected the page terminator") };
        assert_eq!(end.committed, committed);
        assert!(!end.more);
        assert_cursors(frames.len());
        channel.write(Packet::Done).await.unwrap();
        channel.send.finish().unwrap();
        assert!(matches!(conn.closed().await,
            iroh::endpoint::ConnectionError::ApplicationClosed(close) if close.error_code == TAKEN.into()));
        router.shutdown().await.unwrap();
        endpoint.close().await;
    }

    struct ProbeAdmission(Arc<SyncDb>);

    impl V2Admission for ProbeAdmission {
        fn pair_is_command(&self) -> bool {
            true
        }

        fn serve<'a>(
            &'a self,
            _: AdmissionKind,
            _: EndpointId,
            channel: &'a mut AdmissionChannel,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
            Box::pin(async move {
                let body = channel.read().await?;
                self.0.kv_set("probe admission executed", &body)?;
                if body == b"fail after execution" {
                    return Err(AdmissionBusy.into());
                }
                channel.write(body).await
            })
        }
    }

    #[tokio::test]
    async fn command_pair_shares_replication_slots_and_refuses_a_full_core_before_the_hook() {
        use super::super::{endpoint_builder, Net, PAIR_V2_ALPN};
        use iroh::protocol::Router;

        let path =
            std::env::temp_dir().join(format!("krnl-admission-{}", hex::encode(*krnl_identity::crypto::random32())));
        std::fs::create_dir(&path).unwrap();
        let db = Arc::new(SyncDb::open(&path.join("sync.db"), &[8; 32]).unwrap());
        let local = Arc::<RoundSlots>::default();
        let transport = Arc::new(Transport {
            db: db.clone(),
            host: Arc::new(Host),
            local: DeviceId(krnl_identity::crypto::SignPub([9; 32])),
            slots: Arc::default(),
            staging_gate: Mutex::new(()),
        });
        let net = Net::loopback();
        let endpoint = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let server = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let addr = server.addr();
        let router = Router::builder(server)
            .accept(
                PAIR_V2_ALPN,
                Handler {
                    transport: transport.clone(),
                    admission: Some((AdmissionKind::Pair, Arc::new(ProbeAdmission(db.clone())))),
                },
            )
            .spawn();
        let _remote_replication = transport.slots.start(endpoint.id(), RoundKind::Serve).unwrap();
        let _local_replication = local.start(addr.id, RoundKind::Pull).unwrap();
        let full: Vec<_> = (1..=3)
            .map(|n| {
                let peer = SecretKey::from_bytes(&[n; 32]).public();
                transport.slots.start(peer, RoundKind::Pull).unwrap()
            })
            .collect();
        let commands = CommandDialler { endpoint: endpoint.clone(), slots: local };
        let dial = |body: &'static [u8]| {
            commands.admit(addr.clone(), move |channel| {
                Box::pin(async move {
                    channel.write(body.to_vec()).await?;
                    channel.read().await
                })
            })
        };
        for _ in 0..5 {
            let error = dial(b"refused").await.unwrap_err();
            assert!(error.is::<AdmissionBusy>(), "{error:#}");
        }
        assert!(db.kv_get("probe admission executed").unwrap().is_none());
        drop(full);
        assert_eq!(dial(b"one command").await.unwrap(), b"one command");
        assert_eq!(db.kv_get("probe admission executed").unwrap().unwrap().as_slice(), b"one command");

        let error = dial(b"fail after execution").await.unwrap_err();
        assert!(!error.is::<AdmissionBusy>(), "{error:#}");
        assert_eq!(db.kv_get("probe admission executed").unwrap().unwrap().as_slice(), b"fail after execution");

        // A previous dialler sends these same frames without waiting for any new handshake.
        let conn = endpoint.connect(addr, PAIR_V2_ALPN).await.unwrap();
        let (send, recv) = conn.open_bi().await.unwrap();
        let mut previous = Channel::new(send, recv);
        previous.write(Packet::Admission(b"previous dialler".to_vec())).await.unwrap();
        assert!(matches!(previous.read().await.unwrap(), Packet::Admission(body) if body == b"previous dialler"));
        previous.write(Packet::Done).await.unwrap();
        previous.send.finish().unwrap();
        assert!(matches!(conn.closed().await,
            iroh::endpoint::ConnectionError::ApplicationClosed(close) if close.error_code == TAKEN.into()));
        router.shutdown().await.unwrap();
        endpoint.close().await;
    }

    #[tokio::test]
    async fn previous_pair_refusal_stays_ambiguous_to_a_new_dialler() {
        use super::super::{endpoint_builder, Net, PAIR_V2_ALPN};
        use iroh::protocol::Router;

        #[derive(Debug)]
        struct Previous;
        impl ProtocolHandler for Previous {
            async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
                conn.close(NOT_TAKEN.into(), b"done");
                Ok(())
            }
        }
        let net = Net::loopback();
        let endpoint = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let server = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let addr = server.addr();
        let router = Router::builder(server).accept(PAIR_V2_ALPN, Previous).spawn();
        let error = admission_round(&endpoint, &Arc::default(), addr, AdmissionKind::Pair, |channel| {
            Box::pin(async move {
                channel.write(b"call".to_vec()).await?;
                channel.read().await
            })
        })
        .await
        .unwrap_err();
        assert!(!error.is::<AdmissionBusy>(), "{error:#}");
        router.shutdown().await.unwrap();
        endpoint.close().await;
    }

    #[test]
    fn admission_flood_is_capped_at_one_per_peer_and_four_per_core() {
        let slots = Arc::new(RoundSlots::default());
        let peers = std::array::from_fn::<_, 5, _>(|n| SecretKey::from_bytes(&[(n + 1) as u8; 32]).public());
        let first = slots.start(peers[0], RoundKind::Command).unwrap();
        assert!(matches!(slots.start(peers[0], RoundKind::Command), Err(error) if error.is::<AdmissionBusy>()));
        assert!(slots.start(peers[0], RoundKind::Admission).is_err());
        let held = peers[1..4].iter().map(|peer| slots.start(*peer, RoundKind::Command).unwrap()).collect::<Vec<_>>();
        assert!(matches!(slots.start(peers[4], RoundKind::Command), Err(error) if error.is::<AdmissionBusy>()));
        drop((first, held));
        assert!(slots.start(peers[4], RoundKind::Command).is_ok());
    }

    #[test]
    fn four_endpoint_leases_include_cancelled_rounds_with_unfinished_work() {
        let slots = Arc::new(RoundSlots::default());
        let peers = std::array::from_fn::<_, 5, _>(|n| SecretKey::from_bytes(&[(n + 1) as u8; 32]).public());
        let mut active = peers[..4].iter().map(|peer| slots.start(*peer, RoundKind::Pull).unwrap()).collect::<Vec<_>>();
        assert!(slots.start(peers[0], RoundKind::Pull).is_err());
        assert!(slots.start(peers[0], RoundKind::Serve).is_err());
        assert!(slots.start(peers[4], RoundKind::Pull).is_err());
        let unfinished = active[0].clone();
        active.remove(0);
        assert!(slots.start(peers[4], RoundKind::Pull).is_err());
        drop(unfinished);
        assert!(slots.start(peers[4], RoundKind::Pull).is_ok());
    }

    #[test]
    fn data_validation_enforces_logical_limits_and_checked_offsets() {
        let target = Target::History(V2HistoryRoute::Control);
        let hash = Hash32([7; 32]);
        let chunk = |total, offset| PageItem::Chunk(V2Chunk { position: 1, hash, total, offset, bytes: vec![0; 1] });
        assert!(chunk(MAX_LOGICAL_ITEM, MAX_LOGICAL_ITEM - 1).against(&target).is_ok());
        assert!(chunk(MAX_LOGICAL_ITEM + 1, 0).against(&target).is_err());
        assert!(chunk(MAX_LOGICAL_ITEM, usize::MAX).against(&target).is_err());
        assert!(PageItem::Oversized { position: 1, hash, total: MAX_LOGICAL_ITEM + 1 }.against(&target).is_ok());
        assert!(PageItem::Oversized { position: 1, hash, total: V2_PEER_STAGING_BYTES + 1 }.against(&target).is_err());
    }

    #[test]
    fn admission_reserves_the_exact_done_frame_at_the_round_boundary() {
        let size = |packet: &Packet| postcard::to_stdvec(&(FORMAT, packet)).unwrap().len() + 4;
        assert_eq!(size(&Packet::Done), DONE_BYTES);
        let mut remaining = V2_ROUND_BYTES;
        for _ in 0..32 {
            let max = Packet::Admission(vec![0; PART_BYTES]);
            remaining -= size(&max);
            ensure_admission_terminator(&max, remaining).unwrap();
        }
        let accepted = Packet::Admission(vec![0; 3794]);
        assert_eq!(remaining - size(&accepted), DONE_BYTES);
        ensure_admission_terminator(&accepted, remaining - size(&accepted)).unwrap();
        let overflow = Packet::Admission(vec![0; 3799]);
        assert_eq!(remaining - size(&overflow), 1);
        assert!(ensure_admission_terminator(&overflow, remaining - size(&overflow)).is_err());
    }

    #[test]
    fn pairing_allows_human_confirmation_while_join_keeps_the_round_budget() {
        assert_eq!(AdmissionKind::Join.deadline(), ROUND);
        assert_eq!(AdmissionKind::Pair.deadline(), CONFIRM + 3 * ROUND);
        assert!(AdmissionKind::Pair.deadline() > std::time::Duration::from_secs(45));
    }

    #[test]
    fn receiver_will_not_interleave_incomplete_items() {
        let mut partial = None;
        let first = V2Chunk {
            position: 1,
            hash: Hash32([4; 32]),
            offset: 0,
            total: PART_BYTES + 1,
            bytes: vec![0; PART_BYTES],
        };
        receive_progress(&mut partial, 0, &PageItem::Chunk(first.clone())).unwrap();
        let last = V2Chunk { offset: PART_BYTES, bytes: vec![1], ..first };
        assert!(receive_progress(&mut partial, 1, &PageItem::Chunk(last.clone())).is_err());
        assert!(receive_progress(&mut partial, 0, &PageItem::Chunk(V2Chunk { hash: Hash32([9; 32]), ..last.clone() }))
            .is_err());
        receive_progress(&mut partial, 0, &PageItem::Chunk(last)).unwrap();
        assert!(partial.is_none());
    }

    #[test]
    fn a_damaged_attachment_frame_is_rejected_before_the_host_commit() {
        use krnl_core::{
            sync_types::{Feature, Place, TypedRowId},
            Table,
        };

        let path = std::env::temp_dir()
            .join(format!("krnl-bad-attachment-{}", hex::encode(*krnl_identity::crypto::random32())));
        std::fs::create_dir(&path).unwrap();
        let transport = Transport {
            db: Arc::new(SyncDb::open(&path.join("sync.db"), &[9; 32]).unwrap()),
            host: Arc::new(Host),
            local: DeviceId(krnl_identity::crypto::SignPub([9; 32])),
            slots: Arc::default(),
            staging_gate: Mutex::new(()),
        };
        let manifest = Hash32([4; 32]);
        let target = Target::BlobPart {
            scope: Scope {
                workspace: TypedRowId::new(Table::Workspaces, krnl_core::new_id(Table::Workspaces)).unwrap(),
                place: Place::Workspace,
                feature: Feature::Workspace,
                epoch: 1,
            },
            manifest,
            offset: 0,
        };
        let hash = part_hash(manifest, 0, b"right");
        let peer = SecretKey::from_bytes(&[8; 32]).public();
        let mut chunk = V2Chunk { position: 1, hash, offset: 0, total: 5, bytes: b"wrong".to_vec() };
        let error = transport.receive(peer, &target, &PageItem::Chunk(chunk.clone())).unwrap_err();
        assert!(error.to_string().contains("exact request"), "{error:#}");
        chunk.bytes.copy_from_slice(b"right");
        transport.receive(peer, &target, &PageItem::Chunk(chunk)).unwrap();
        drop(transport);
        for suffix in ["", "-wal", "-shm", ".krnl-lock"] {
            let file = path.join(format!("sync.db{suffix}"));
            if file.exists() {
                std::fs::remove_file(file).unwrap();
            }
        }
        std::fs::remove_dir(path).unwrap();
    }

    #[test]
    fn a_fifth_peer_reclaims_an_abandoned_full_item_reservation_after_reopen() {
        use krnl_core::{
            sync_types::{Feature, Place, TypedRowId},
            Table,
        };
        let path = std::env::temp_dir()
            .join(format!("krnl-staging-reclaim-{}", hex::encode(*krnl_identity::crypto::random32())));
        std::fs::create_dir(&path).unwrap();
        let open = || Transport {
            db: Arc::new(SyncDb::open(&path.join("sync.db"), &[8; 32]).unwrap()),
            host: Arc::new(Host),
            local: DeviceId(krnl_identity::crypto::SignPub([9; 32])),
            slots: Arc::default(),
            staging_gate: Mutex::new(()),
        };
        let route = Target::History(V2HistoryRoute::Control);
        let hash = Hash32([5; 32]);
        let bytes = || vec![7; PART_BYTES];
        let first =
            || PageItem::Chunk(V2Chunk { position: 1, hash, offset: 0, total: MAX_LOGICAL_ITEM, bytes: bytes() });
        let peers = std::array::from_fn::<_, 5, _>(|i| SecretKey::from_bytes(&[(i + 1) as u8; 32]).public());
        let transport = open();
        for &peer in &peers[..4] {
            transport.receive(peer, &route, &first()).unwrap();
        }
        drop(transport);
        let transport = open();
        let _active = transport.slots.start(peers[0], RoundKind::Pull).unwrap();
        let first_peer = transport.host.member(peers[0]).unwrap();
        let attachment = Target::BlobPart {
            scope: Scope {
                workspace: TypedRowId::new(Table::Workspaces, krnl_core::new_id(Table::Workspaces)).unwrap(),
                place: Place::Workspace,
                feature: Feature::Workspace,
                epoch: 1,
            },
            manifest: Hash32([6; 32]),
            offset: 0,
        };
        let bytes = vec![8; 16];
        let part = PageItem::Chunk(V2Chunk {
            position: 1,
            hash: part_hash(Hash32([6; 32]), 0, &bytes),
            offset: 0,
            total: bytes.len(),
            bytes,
        });
        transport.receive(peers[0], &attachment, &part).unwrap();
        assert!(transport.db.v2_staged_chunk(first_peer, hash, 0).unwrap().is_some());
        transport.receive(peers[4], &route, &first()).unwrap();
        let abandoned = transport.host.member(peers[1]).unwrap();
        assert!(transport.db.v2_staged_chunk(first_peer, hash, 0).unwrap().is_some());
        assert!(transport.db.v2_staged_chunk(abandoned, hash, 0).unwrap().is_none());
        let request = PageRequest { targets: vec![route.clone()], start_at: 0 };
        assert!(transport.request_resume(peers[1], request).unwrap().1.is_none());
        transport.receive(peers[1], &route, &first()).unwrap();
        assert!(transport.db.v2_staged_chunk(abandoned, hash, 0).unwrap().is_some());
        drop(transport);
        std::fs::remove_dir_all(path).unwrap();
    }
}
