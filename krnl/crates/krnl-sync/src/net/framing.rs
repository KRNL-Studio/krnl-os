//! V2 pull rounds and explicitly bounded join/pair exchanges. The host owns policy, admission,
//! receipts, and application of signed records. Iroh supplies authenticated endpoint identities.

use std::collections::BTreeSet;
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
use tokio::time::timeout;

use super::{NOT_TAKEN, ROUND, TAKEN};
use crate::store::{
    SyncDb, V2Chunk, V2Cursor, V2Head, V2HistoryRoute, V2Stream, V2_FRAME_BYTES, V2_PEER_STAGING_BYTES, V2_ROUND_BYTES,
    V2_ROUND_ITEMS,
};

const FORMAT: u8 = 2;
const PART_BYTES: usize = V2_FRAME_BYTES - 128;
// The stage charges bytes plus per-part overhead. Normal senders finish one logical item
// before starting another and use full SQL parts except at the end of the item.
pub const MAX_LOGICAL_ITEM: usize = V2_PEER_STAGING_BYTES - 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Target {
    History(V2HistoryRoute),
    Inventory { scope: Scope, after: i64 },
    Proof { stream: V2Stream, hash: Hash32, offset: usize },
}

impl Target {
    fn validate(&self) -> Result<()> {
        match self {
            Self::History(V2HistoryRoute::Control) => Ok(()),
            Self::History(V2HistoryRoute::Key(scope, _)) => scope.validate(),
            Self::History(V2HistoryRoute::Batch(stream)) => stream.scope.validate(),
            // A13 supplies the authorized attachment transfer handler here.
            Self::History(V2HistoryRoute::Blob(_)) => bail!("v2 attachment transfer handler is unavailable"),
            Self::Inventory { scope, after } => {
                ensure!(*after >= 0, "invalid inventory continuation");
                scope.validate()
            }
            Self::Proof { stream, hash, offset } => {
                ensure!(*hash != Hash32([0; 32]) && *offset < MAX_LOGICAL_ITEM, "invalid proof continuation");
                stream.scope.validate()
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
    fn validate(&self) -> Result<()> {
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
    fn against(&self, target: &Target) -> Result<()> {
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
                        || matches!(target, Target::Proof { hash, offset, .. } if *hash == chunk.hash && *offset == chunk.offset),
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

pub trait V2Host: Send + Sync + 'static {
    /// Written policy, baseline, and migrations are ready for this networking instance.
    fn ready(&self) -> Result<()>;
    /// Resolve authenticated QUIC endpoints against current live signed membership.
    fn member(&self, endpoint: EndpointId) -> Result<DeviceId>;
    fn authorize(&self, peer: DeviceId, direction: Direction, target: &Target) -> Result<()>;
    /// A durable, exact receipt for a complete item. Used when resuming after a lost ACK.
    fn committed(&self, peer: DeviceId, target: &Target, hash: Hash32) -> Result<bool>;
    /// On success, a complete item (or an explicit refusal or inventory cursor) is durably
    /// processed. For chunks the payload is in encrypted staging. This method must be idempotent.
    fn commit(&self, peer: DeviceId, target: &Target, item: &PageItem, staging: &SyncDb) -> Result<()>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdmissionKind {
    Join,
    Pair,
}

impl AdmissionKind {
    pub(super) fn alpn(self) -> &'static [u8] {
        match self {
            Self::Join => super::JOIN_V2_ALPN,
            Self::Pair => super::PAIR_V2_ALPN,
        }
    }
}

pub trait V2Admission: Send + Sync + 'static {
    fn serve<'a>(
        &'a self,
        kind: AdmissionKind,
        peer: EndpointId,
        channel: &'a mut AdmissionChannel,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>>;
}

#[derive(Serialize, Deserialize)]
enum Packet {
    Open(PageRequest),
    Data { route: u16, item: PageItem },
    Ack(u16),
    End(Continuation),
    Admission(Vec<u8>),
    Done,
}

struct Channel {
    send: SendStream,
    recv: RecvStream,
    bytes: usize,
    items: usize,
}

impl Channel {
    fn new(send: SendStream, recv: RecvStream) -> Self {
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
        if matches!(packet, Packet::Data { .. } | Packet::Admission(_)) {
            ensure!(self.items > 0, "v2 round item limit exceeded");
            self.items -= 1;
        }
        Ok(())
    }

    async fn write(&mut self, packet: Packet) -> Result<()> {
        let body = postcard::to_stdvec(&(FORMAT, &packet))?;
        let size = self.check_length(body.len())?;
        self.charge_item(&packet)?;
        self.bytes -= size;
        self.send.write_all(&(body.len() as u32).to_be_bytes()).await?;
        self.send.write_all(&body).await?;
        Ok(())
    }

    async fn read(&mut self) -> Result<Packet> {
        let mut prefix = [0; 4];
        self.recv.read_exact(&mut prefix).await?;
        let body = u32::from_be_bytes(prefix) as usize;
        self.bytes -= self.check_length(body)?;
        let mut buf = vec![0; body];
        self.recv.read_exact(&mut buf).await?;
        ensure!(buf[0] == FORMAT, "unsupported v2 frame format");
        let (packet, trailing): (Packet, _) = postcard::take_from_bytes(&buf[1..])?;
        ensure!(trailing.is_empty(), "trailing bytes in v2 frame");
        self.charge_item(&packet)?;
        Ok(packet)
    }

    fn can_send_item(&self) -> bool {
        // Reserve room for this item's ACK plus End and Done.
        self.items > 0 && self.bytes >= V2_FRAME_BYTES + 128
    }
}

/// An authenticated join or pair exchange. Every message is bounded and charged to the round.
pub struct AdmissionChannel(Channel);

impl AdmissionChannel {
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
        self.host.ready()?;
        let peer = self.host.member(remote)?;
        if let Target::History(V2HistoryRoute::Key(_, recipient)) = target {
            let receiving = if direction == Direction::Send { peer } else { self.local };
            ensure!(*recipient == receiving, "v2 key is wrapped to a different recipient");
        }
        self.host.authorize(peer, direction, target)?;
        Ok(peer)
    }

    fn next(&self, remote: EndpointId, target: &Target) -> Result<Option<PageItem>> {
        let peer = self.authorize(remote, Direction::Send, target)?;
        let chunk = match target {
            Target::History(route) => self.db.v2_chunk(route, self.db.v2_peer_cursor(peer, route)?, PART_BYTES)?,
            Target::Proof { stream, hash, offset } => {
                self.db.v2_chunk_by_hash(&V2HistoryRoute::Batch(stream.clone()), *hash, *offset, PART_BYTES)?
            }
            Target::Inventory { scope, after } => {
                return Ok(self.db.v2_inventory(scope, *after, 1)?.pop().map(|row| PageItem::Inventory {
                    position: row.position,
                    stream: row.stream,
                    sequence: row.head.sequence,
                    head: row.head.hash,
                }));
            }
        };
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

    fn receive(&self, remote: EndpointId, target: &Target, item: &PageItem) -> Result<()> {
        let peer = self.authorize(remote, Direction::Receive, target)?;
        if let PageItem::Chunk(chunk) = item {
            let proof = matches!(target, Target::Proof { .. }).then(|| proof_stage_key(peer, chunk.hash));
            if !self.host.committed(peer, target, chunk.hash)? {
                self.db.stage_v2_chunk(peer, chunk)?;
                let offset = chunk.continuation().offset;
                if offset != 0 {
                    if let Some(key) = proof {
                        self.db.kv_set(&key, &(offset as u64).to_be_bytes())?;
                    }
                    return Ok(());
                }
                self.host.commit(peer, target, item, &self.db)?;
            }
            self.db.clear_v2_staged(peer, chunk.hash)?;
            if let Some(key) = proof {
                self.db.kv_delete(&key)?;
            }
        } else {
            self.host.commit(peer, target, item, &self.db)?;
        }
        Ok(())
    }

    fn resume_proofs(&self, remote: EndpointId, mut request: PageRequest) -> Result<PageRequest> {
        let peer = self.host.member(remote)?;
        for target in &mut request.targets {
            if let Target::Proof { hash, offset, .. } = target {
                if let Some(bytes) = self.db.kv_get(&proof_stage_key(peer, *hash))? {
                    let stored = usize::try_from(u64::from_be_bytes(bytes.as_slice().try_into()?))?;
                    *offset = (*offset).max(stored);
                }
            }
        }
        request.validate()?;
        Ok(request)
    }

    async fn serve(self: &Arc<Self>, conn: &Connection, lease: &Arc<RoundLease>) -> Result<()> {
        let remote = conn.remote_id();
        self.blocking(Some(lease), move |t| {
            t.host.ready()?;
            t.host.member(remote)?;
            Ok(())
        })
        .await?;
        let (send, recv) = conn.accept_bi().await?;
        let mut channel = Channel::new(send, recv);
        let Packet::Open(request) = channel.read().await? else { bail!("expected v2 page request") };
        request.validate()?;
        let PageRequest { mut targets, start_at } = request;
        let mut exhausted = vec![false; targets.len()];
        let mut active = targets.len();
        let mut index = usize::from(start_at);
        let mut committed = 0;
        while active != 0 && channel.can_send_item() {
            if !exhausted[index] {
                let target = targets[index].clone();
                let requested = target.clone();
                if let Some(item) = self.blocking(Some(lease), move |t| t.next(remote, &requested)).await? {
                    item.against(&target)?;
                    let progress = progress(&mut targets[index], &item);
                    channel.write(Packet::Data { route: index as u16, item }).await?;
                    ensure!(matches!(channel.read().await?, Packet::Ack(n) if n == committed), "invalid v2 commit ACK");
                    self.blocking(Some(lease), move |t| t.ack(remote, &target, progress.cursor)).await?;
                    committed += 1;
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
    ) -> Result<Continuation> {
        request.validate()?;
        let remote = conn.remote_id();
        let request = self.blocking(Some(lease), move |t| t.resume_proofs(remote, request)).await?;
        let (send, recv) = conn.open_bi().await?;
        let mut channel = Channel::new(send, recv);
        let mut targets = request.targets.clone();
        channel.write(Packet::Open(request)).await?;
        let mut committed = 0;
        loop {
            match channel.read().await? {
                Packet::Data { route, item } => {
                    let target = targets.get_mut(usize::from(route)).context("v2 item names an unrequested route")?;
                    item.against(target)?;
                    let requested = target.clone();
                    progress(target, &item);
                    self.blocking(Some(lease), move |t| t.receive(remote, &requested, &item)).await?;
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
                    channel.write(Packet::Done).await?;
                    channel.send.finish()?;
                    match conn.closed().await {
                        iroh::endpoint::ConnectionError::ApplicationClosed(close)
                            if close.error_code == TAKEN.into() =>
                        {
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

fn proof_stage_key(peer: DeviceId, hash: Hash32) -> String {
    format!("proof-stage/2/{}/{}", hex::encode(peer.0 .0), hex::encode(hash.0))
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
    Progress { cursor, partial, exhausted: matches!(target, Target::Proof { .. }) && !partial }
}

/// One gate per core, shared by sync and admission on the same endpoint. A blocking
/// database step keeps its lease on cancellation until it has finished.
#[derive(Default)]
pub struct RoundSlots {
    active: Mutex<BTreeSet<EndpointId>>,
}

pub(super) struct RoundLease {
    slots: Arc<RoundSlots>,
    peer: EndpointId,
}

impl RoundSlots {
    pub(super) fn start(self: &Arc<Self>, peer: EndpointId) -> Result<Arc<RoundLease>> {
        let mut active = self.active.lock().unwrap();
        ensure!(active.len() < 4 && active.insert(peer), "v2 round capacity exceeded");
        Ok(Arc::new(RoundLease { slots: self.clone(), peer }))
    }
}

impl Drop for RoundLease {
    fn drop(&mut self) {
        self.slots.active.lock().unwrap().remove(&self.peer);
    }
}

pub(super) struct Handler {
    pub(super) transport: Arc<Transport>,
    pub(super) admission: Option<(AdmissionKind, Arc<dyn V2Admission>)>,
}

impl Handler {
    async fn serve(&self, conn: &Connection) -> Result<()> {
        let peer = conn.remote_id();
        let lease = self.transport.slots.start(peer)?;
        if let Some((kind, hook)) = &self.admission {
            self.transport.blocking(Some(&lease), |t| t.host.ready()).await?;
            let (send, recv) = conn.accept_bi().await?;
            let mut channel = AdmissionChannel(Channel::new(send, recv));
            hook.serve(*kind, peer, &mut channel).await?;
            channel.0.send.finish()?;
            ensure!(matches!(channel.0.read().await?, Packet::Done), "v2 admission did not finish");
            Ok(())
        } else {
            self.transport.serve(conn, &lease).await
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
        let result = timeout(ROUND, self.serve(&conn)).await;
        let code = match result {
            Ok(Ok(())) => TAKEN,
            Ok(Err(error)) => {
                tracing::debug!("v2 round with {} ended: {error:#}", conn.remote_id().fmt_short());
                NOT_TAKEN
            }
            Err(_) => NOT_TAKEN,
        };
        conn.close(code.into(), b"done");
        Ok(())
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
    let _lease = slots.start(peer.id)?;
    timeout(ROUND, async {
        let conn = endpoint.connect(peer, kind.alpn()).await?;
        let (send, recv) = conn.open_bi().await?;
        let mut channel = AdmissionChannel(Channel::new(send, recv));
        let value = exchange(&mut channel).await?;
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

    #[test]
    fn four_endpoint_leases_include_cancelled_rounds_with_unfinished_work() {
        let slots = Arc::new(RoundSlots::default());
        let peers = std::array::from_fn::<_, 5, _>(|n| SecretKey::from_bytes(&[(n + 1) as u8; 32]).public());
        let mut active = peers[..4].iter().map(|peer| slots.start(*peer).unwrap()).collect::<Vec<_>>();
        assert!(slots.start(peers[0]).is_err());
        assert!(slots.start(peers[4]).is_err());
        let unfinished = active[0].clone();
        active.remove(0);
        assert!(slots.start(peers[4]).is_err());
        drop(unfinished);
        assert!(slots.start(peers[4]).is_ok());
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
}
