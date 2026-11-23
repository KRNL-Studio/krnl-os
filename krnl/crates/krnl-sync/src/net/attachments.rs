//! Attachment windows use their own authenticated stream and capacity. The receiver
//! requests exact offsets from its app store and acknowledges only durable windows.

use super::framing::{BadBlobPart, Channel, Continuation, Packet, PageItem, PageRequest, Target, Transport};
use super::{CancelPull, NOT_TAKEN, TAKEN, V2_DIAL};
use crate::blob_transfer::{part_hash, BLOB_PART_BYTES};
use crate::store::{SyncDb, V2Chunk};
use anyhow::{bail, ensure, Result};
use iroh::{
    endpoint::{Connection, ConnectionError},
    protocol::{AcceptError, ProtocolHandler},
    Endpoint, EndpointAddr,
};
use std::{future::Future, sync::Arc, time::Duration};
use tokio::{sync::Semaphore, time::timeout};

pub(super) const ALPN: &[u8] = b"krnl/blob/2";
/// One maximum window carries 3.75 MiB on the wire.
pub const ATTACHMENT_WINDOW_PARTS: usize = 16;
const WINDOW_TIMEOUT: Duration = Duration::from_secs(150);
// Keep headroom for controls on the public relay connection while sustaining
// at least 70% of its measured 45.6 KiB/s bulk ceiling.
const PUBLIC_RELAY_BYTES_PER_SECOND: usize = 38 * 1024;
const RELAY_REQUEST_GAP: Duration = Duration::from_millis(400);
const POLICY_POLL: Duration = Duration::from_millis(20);

#[derive(Clone)]
pub struct AttachmentDialler {
    pub(super) endpoint: Endpoint,
    pub(super) transport: Arc<Transport>,
    pub(super) public_relay: bool,
}

impl AttachmentDialler {
    pub fn is_closed(&self) -> bool {
        self.endpoint.is_closed()
    }

    pub async fn open(&self, peer: EndpointAddr) -> Result<AttachmentSession> {
        let conn = timeout(V2_DIAL, self.endpoint.connect(peer, ALPN)).await??;
        let mut cancel = CancelPull(Some(&conn));
        let (send, recv) = timeout(V2_DIAL, conn.open_bi()).await??;
        cancel.0 = None;
        drop(cancel);
        Ok(AttachmentSession { channel: Channel::new(send, recv), conn, dialler: self.clone() })
    }
}

pub struct AttachmentSession {
    channel: Channel,
    conn: Connection,
    dialler: AttachmentDialler,
}

impl AttachmentSession {
    /// Keep a shorter durable interval on a slow relay without changing the
    /// protocol's absolute window bound or the direct stream capacity.
    pub fn window_parts(&self) -> usize {
        if self.paces_relay() {
            1
        } else {
            ATTACHMENT_WINDOW_PARTS
        }
    }

    fn paces_relay(&self) -> bool {
        self.dialler.public_relay && selected_relay(&self.conn)
    }

    /// A broken window leaves previously committed offsets unchanged. A later stream
    /// requests the app's offset even when the durable ACK did not reach the sender.
    pub async fn pull(&mut self, targets: Vec<Target>) -> Result<u16> {
        let request = PageRequest { targets, start_at: 0 };
        validate(&request)?;
        let transport = &self.dialler.transport;
        let generation = transport.db.capture_generation();
        let endpoint = self.dialler.endpoint.clone();
        let remote = self.conn.remote_id();
        let relay = self.paces_relay();
        self.channel.reset_budget();
        let channel = &mut self.channel;
        signed_window(&transport.db, generation, async {
            if relay {
                // Both QUIC connections share the endpoint's relay connection.
                // Leave time for queued small row/control frames between bursts.
                tokio::time::sleep(RELAY_REQUEST_GAP).await;
            }
            let started = std::time::Instant::now();
            channel.write(Packet::Open { request: request.clone(), staged: None }).await?;
            let count = request.targets.len() as u16;
            let split = split_point(request.targets.len());
            let (first, remaining) = request.targets.split_at(split);
            let first_bytes = receive_parts(channel, first, 0).await?;
            let (last_targets, last_bytes) = if remaining.is_empty() {
                (first, first_bytes)
            } else {
                // Keep receiving while the app writes the durable half. Wait
                // for that write even if the wire ends in the second half.
                let (staged, received) = tokio::join!(
                    commit_parts(transport, endpoint.clone(), remote, generation, first.to_vec(), first_bytes),
                    receive_parts(channel, remaining, split),
                );
                staged?;
                (remaining, received?)
            };
            ensure!(
                matches!(channel.read().await?, Packet::End(Continuation { more: false, next_route: 0, committed }) if committed == count),
                "attachment window has an invalid end"
            );
            let rx_ms = started.elapsed().as_millis();
            let stage_started = std::time::Instant::now();
            commit_parts(transport, endpoint, remote, generation, last_targets.to_vec(), last_bytes).await?;
            ensure_epoch(&transport.db, generation)?;
            channel.write(Packet::Ack(count - 1)).await?;
            tracing::debug!(parts = count, rx_ms, stage_ms = stage_started.elapsed().as_millis(),
                "attachment window received and staged");
            Ok(count)
        })
        .await
    }

    pub async fn finish(mut self) -> Result<()> {
        self.channel.reset_budget();
        timeout(V2_DIAL, async {
            self.channel.write(Packet::Done).await?;
            self.channel.send.finish()?;
            match self.conn.closed().await {
                ConnectionError::ApplicationClosed(close) if close.error_code == TAKEN.into() => Ok(()),
                other => bail!("attachment stream did not close cleanly: {other}"),
            }
        })
        .await?
    }
}

impl Drop for AttachmentSession {
    fn drop(&mut self) {
        self.conn.close(NOT_TAKEN.into(), b"attachment stream stopped");
    }
}

pub(super) struct Handler {
    pub(super) transport: Arc<Transport>,
    pub(super) slots: Arc<Semaphore>,
    pub(super) public_relay: bool,
}

impl std::fmt::Debug for Handler {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AttachmentHandler")
    }
}

impl ProtocolHandler for Handler {
    async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
        let Ok(slot) = self.slots.clone().try_acquire_owned() else {
            conn.close(NOT_TAKEN.into(), b"attachment capacity");
            return Ok(());
        };
        let result = self.serve(&conn, Arc::new(slot)).await;
        let code = match result {
            Ok(()) => TAKEN,
            Err(error) => {
                tracing::debug!(peer = %conn.remote_id().fmt_short(), "attachment stream closed: {error:#}");
                NOT_TAKEN
            }
        };
        conn.close(code.into(), b"attachment stream done");
        Ok(())
    }
}

impl Handler {
    async fn serve(&self, conn: &Connection, slot: Arc<tokio::sync::OwnedSemaphorePermit>) -> Result<()> {
        let remote = conn.remote_id();
        let held = slot.clone();
        timeout(
            V2_DIAL,
            self.transport.blocking(None, move |transport| {
                let _held = held;
                transport.host.member(remote)?;
                Ok(())
            }),
        )
        .await??;
        let (send, recv) = timeout(V2_DIAL, conn.accept_bi()).await??;
        let mut channel = Channel::new(send, recv);
        loop {
            channel.reset_budget();
            let request = match timeout(WINDOW_TIMEOUT, channel.read()).await?? {
                Packet::Open { request, staged: None } => request,
                Packet::Done => return Ok(()),
                _ => bail!("expected an exact attachment window request"),
            };
            validate(&request)?;
            let transport = &self.transport;
            let generation = transport.db.capture_generation();
            signed_window(&transport.db, generation, async {
                let load = |targets: Vec<Target>| {
                    let held = slot.clone();
                    async move {
                        transport
                            .blocking(None, move |transport| {
                                let _held = held;
                                ensure_epoch(&transport.db, generation)?;
                                transport.host.read_blob_window(remote, generation, &targets)
                            })
                            .await
                    }
                };
                let split = split_point(request.targets.len());
                let (first, remaining) = request.targets.split_at(split);
                let preparing = std::time::Instant::now();
                let first_bytes = load(first.to_vec()).await?;
                let prepare_ms = preparing.elapsed().as_millis();
                let rate = (self.public_relay && selected_relay(conn)).then_some(PUBLIC_RELAY_BYTES_PER_SECOND);
                let first_frames = send_parts(&mut channel, &transport.db, generation, first, 0, first_bytes, rate);
                if remaining.is_empty() {
                    first_frames.await?;
                } else {
                    // Prefetch at most the unused half of the same window.
                    let (_, second_bytes) = tokio::try_join!(first_frames, load(remaining.to_vec()))?;
                    send_parts(&mut channel, &transport.db, generation, remaining, split, second_bytes, rate).await?;
                }
                let count = request.targets.len() as u16;
                channel.write(Packet::End(Continuation { more: false, next_route: 0, committed: count })).await?;
                channel.read_ack(count - 1).await?;
                let path = if selected_relay(conn) { "relay" } else { "direct" };
                tracing::debug!(
                    path,
                    parts = count,
                    prepare_ms,
                    paced = rate.is_some(),
                    "durable attachment window acknowledged"
                );
                Ok(())
            })
            .await?;
        }
    }
}

fn selected_relay(conn: &Connection) -> bool {
    conn.paths().iter().any(|path| path.is_selected() && path.is_relay())
}

/// The relay uses short windows. A full direct window can overlap its
/// halves without increasing the outstanding payload or the ACK count.
fn split_point(count: usize) -> usize {
    if count == ATTACHMENT_WINDOW_PARTS {
        count / 2
    } else {
        count
    }
}

async fn receive_parts(channel: &mut Channel, targets: &[Target], start: usize) -> Result<Vec<Vec<u8>>> {
    let mut received = Vec::with_capacity(targets.len());
    for (index, target) in targets.iter().enumerate() {
        let Packet::Attachment { route, hash, bytes } = channel.read().await? else {
            bail!("attachment window ended before all requested parts");
        };
        let Target::BlobPart { manifest, offset, .. } = target else { unreachable!("validated window") };
        if route as usize != start + index
            || !(1..=BLOB_PART_BYTES).contains(&bytes.len())
            || part_hash(*manifest, *offset, &bytes) != hash
        {
            return Err(BadBlobPart { manifest: *manifest }.into());
        }
        received.push(bytes);
    }
    Ok(received)
}

async fn commit_parts(
    transport: &Arc<Transport>,
    endpoint: Endpoint,
    remote: iroh::EndpointId,
    generation: u64,
    targets: Vec<Target>,
    parts: Vec<Vec<u8>>,
) -> Result<()> {
    transport
        .blocking(None, move |transport| {
            ensure!(!endpoint.is_closed(), "attachment endpoint closed");
            ensure_epoch(&transport.db, generation)?;
            transport.host.commit_blob_window(remote, generation, &targets, &parts, &transport.db)
        })
        .await
}

async fn send_parts(
    channel: &mut Channel,
    db: &SyncDb,
    generation: u64,
    targets: &[Target],
    start: usize,
    bytes: Vec<Vec<u8>>,
    rate: Option<usize>,
) -> Result<()> {
    ensure!(targets.len() == bytes.len(), "incomplete attachment source window");
    for (index, (target, bytes)) in targets.iter().zip(bytes).enumerate() {
        ensure_epoch(db, generation)?;
        channel.write_paced(frame(target, (start + index) as u16, bytes)?, rate).await?;
    }
    Ok(())
}

fn frame(target: &Target, route: u16, bytes: Vec<u8>) -> Result<Packet> {
    let Target::BlobPart { manifest, offset, .. } = target else { bail!("attachment window requires a range") };
    ensure!((1..=BLOB_PART_BYTES).contains(&bytes.len()), "invalid attachment range length");
    Ok(Packet::Attachment { route, hash: part_hash(*manifest, *offset, &bytes), bytes })
}

pub(super) fn blob_item(target: &Target, bytes: Vec<u8>) -> Result<PageItem> {
    let Target::BlobPart { manifest, offset, .. } = target else { bail!("attachment window requires a byte range") };
    let item = PageItem::Chunk(V2Chunk {
        position: (*offset / BLOB_PART_BYTES as u64 + 1) as i64,
        hash: part_hash(*manifest, *offset, &bytes),
        offset: 0,
        total: bytes.len(),
        bytes,
    });
    item.against(target)?;
    Ok(item)
}

fn validate(request: &PageRequest) -> Result<()> {
    request.validate()?;
    ensure!(
        request.start_at == 0
            && request.targets.len() <= ATTACHMENT_WINDOW_PARTS
            && request.targets.iter().all(|target| matches!(target, Target::BlobPart { .. })),
        "invalid attachment window request"
    );
    Ok(())
}

fn ensure_epoch(db: &SyncDb, generation: u64) -> Result<()> {
    ensure!(db.capture_generation() == generation, "attachment signed policy changed during the window");
    Ok(())
}

async fn signed_window<T>(db: &SyncDb, generation: u64, action: impl Future<Output = Result<T>>) -> Result<T> {
    let changed = async {
        let mut ticks = tokio::time::interval(POLICY_POLL);
        loop {
            ticks.tick().await;
            ensure_epoch(db, generation)?;
        }
    };
    timeout(WINDOW_TIMEOUT, async {
        tokio::select! {
            biased;
            error = changed => error,
            result = action => result,
        }
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::net::{endpoint_builder, Net};
    use krnl_core::{
        sync_types::{Feature, Place, Scope, TypedRowId},
        Table,
    };
    use krnl_identity::{crypto::SignPub, DeviceId, DeviceKeys, DeviceRoot, Hash32, Role, SignedEntry, UserId};
    use std::{
        path::Path,
        sync::atomic::{AtomicBool, Ordering},
        sync::Mutex,
    };

    #[derive(Default)]
    struct DurablePrefix(Mutex<Vec<u64>>);

    impl super::super::framing::V2Host for DurablePrefix {
        fn ready(&self) -> Result<()> {
            Ok(())
        }
        fn member(&self, endpoint: iroh::EndpointId) -> Result<DeviceId> {
            Ok(DeviceId(SignPub(*endpoint.as_bytes())))
        }
        fn authorize(&self, _: DeviceId, _: super::super::framing::Direction, _: &Target) -> Result<()> {
            Ok(())
        }
        fn committed(&self, _: DeviceId, _: &Target, _: Hash32) -> Result<bool> {
            Ok(false)
        }
        fn commit(&self, _: DeviceId, target: &Target, _: &PageItem, _: &SyncDb) -> Result<()> {
            let Target::BlobPart { offset, .. } = target else { bail!("blob expected") };
            let mut prefix = self.0.lock().unwrap();
            ensure!(*offset == (prefix.len() * BLOB_PART_BYTES) as u64, "durable range was refetched");
            prefix.push(*offset);
            Ok(())
        }
    }

    #[derive(Debug, Default)]
    struct InterruptedSource(AtomicBool);

    impl ProtocolHandler for InterruptedSource {
        async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
            let result = self.serve(&conn).await;
            conn.close(if result.is_ok() { TAKEN } else { NOT_TAKEN }.into(), b"fixture complete");
            Ok(())
        }
    }

    impl InterruptedSource {
        async fn serve(&self, conn: &Connection) -> Result<()> {
            let initial = !self.0.swap(true, Ordering::AcqRel);
            let (send, recv) = conn.accept_bi().await?;
            let mut wire = Channel::new(send, recv);
            for (index, offset) in (if initial { vec![0, 2] } else { vec![2] }).into_iter().enumerate() {
                wire.reset_budget();
                let Packet::Open { request, .. } = wire.read().await? else { bail!("missing probe request") };
                let [first, second] = request.targets.as_slice() else { bail!("two parts expected") };
                ensure!(
                    matches!(first, Target::BlobPart { offset: start, .. } if *start == (offset * BLOB_PART_BYTES) as u64),
                    "a resumed request did not start after the durable prefix"
                );
                wire.write(frame(first, 0, vec![0; BLOB_PART_BYTES])?).await?;
                if initial && index == 1 {
                    // Send a real prefix of the window before closing the stream.
                    wire.send.finish()?;
                    let _ = wire.send.stopped().await;
                    bail!("intentional mid-window disconnect");
                }
                wire.write(frame(second, 1, vec![0; BLOB_PART_BYTES])?).await?;
                wire.write(Packet::End(Continuation { committed: 2, more: false, next_route: 0 })).await?;
                wire.read_ack(1).await?;
            }
            wire.reset_budget();
            ensure!(matches!(wire.read().await?, Packet::Done), "missing final message");
            Ok(())
        }
    }

    #[tokio::test]
    async fn an_interrupted_attachment_window_reopens_at_the_durable_offset() {
        let net = Net::loopback();
        let recorder = Arc::new(DurablePrefix::default());
        let endpoint = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let dialler = AttachmentDialler {
            endpoint: endpoint.clone(),
            public_relay: false,
            transport: Arc::new(Transport {
                db: Arc::new(SyncDb::open(Path::new(":memory:"), &[3; 32]).unwrap()),
                host: recorder.clone(),
                local: DeviceId(SignPub(*endpoint.id().as_bytes())),
                slots: Arc::default(),
                staging_gate: Mutex::default(),
            }),
        };
        let source = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let address = source.addr();
        let router = iroh::protocol::Router::builder(source).accept(ALPN, InterruptedSource::default()).spawn();
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, krnl_core::new_id(Table::Workspaces)).unwrap(),
            place: Place::Workspace,
            feature: Feature::Docs,
            epoch: 1,
        };
        let targets = |first: usize| {
            (first..first + 2)
                .map(|index| Target::BlobPart {
                    scope: scope.clone(),
                    manifest: Hash32([7; 32]),
                    offset: (index * BLOB_PART_BYTES) as u64,
                })
                .collect()
        };
        let mut first = dialler.open(address.clone()).await.unwrap();
        assert_eq!(first.pull(targets(0)).await.unwrap(), 2);
        assert!(first.pull(targets(2)).await.is_err());
        assert_eq!(*recorder.0.lock().unwrap(), [0, BLOB_PART_BYTES as u64]);
        drop(first);

        let mut resumed = dialler.open(address).await.unwrap();
        let next = recorder.0.lock().unwrap().len();
        assert_eq!(resumed.pull(targets(next)).await.unwrap(), 2);
        resumed.finish().await.unwrap();
        assert_eq!(recorder.0.lock().unwrap().len(), 4);
        router.shutdown().await.unwrap();
        endpoint.close().await;
    }

    #[tokio::test]
    async fn signed_policy_change_cancels_a_waiting_attachment_window() {
        let db = SyncDb::open(Path::new(":memory:"), &[5; 32]).unwrap();
        let generation = db.capture_generation();
        let entry = SignedEntry::sign(
            None,
            Vec::new(),
            1,
            &krnl_identity::log::Body::SetRole { user: UserId(SignPub([9; 32])), role: Role::Member },
            &DeviceKeys::from_root(DeviceRoot::generate()),
        );
        let change = async {
            tokio::time::sleep(Duration::from_millis(30)).await;
            db.add_entry(&entry).unwrap();
        };
        let window = signed_window::<()>(&db, generation, std::future::pending());
        let (_, stopped) = timeout(Duration::from_secs(1), async { tokio::join!(change, window) }).await.unwrap();
        assert!(stopped.unwrap_err().to_string().contains("signed policy changed"));
    }

    #[derive(Debug, Default)]
    struct CutAfterHalf(AtomicBool);

    impl ProtocolHandler for CutAfterHalf {
        async fn accept(&self, conn: Connection) -> Result<(), AcceptError> {
            let interrupted = !self.0.swap(true, Ordering::AcqRel);
            let result = self.serve_half(&conn, interrupted).await;
            conn.close(if result.is_ok() { TAKEN } else { NOT_TAKEN }.into(), b"fixture end");
            Ok(())
        }
    }

    impl CutAfterHalf {
        async fn serve_half(&self, conn: &Connection, interrupted: bool) -> Result<()> {
            let (send, recv) = conn.accept_bi().await?;
            let mut wire = Channel::new(send, recv);
            let Packet::Open { request, .. } = wire.read().await? else { bail!("expected a window") };
            let expected = if interrupted { 0 } else { 8 * BLOB_PART_BYTES as u64 };
            ensure!(
                matches!(request.targets.first(), Some(Target::BlobPart { offset, .. }) if *offset == expected),
                "resume requested the durable half again"
            );
            ensure!(request.targets.len() == if interrupted { 16 } else { 8 }, "wrong window size");
            for (route, target) in request.targets.iter().take(8).enumerate() {
                wire.write(frame(target, route as u16, vec![0; BLOB_PART_BYTES])?).await?;
            }
            if interrupted {
                wire.send.finish()?;
                let _ = wire.send.stopped().await;
                bail!("source disconnected mid-window");
            }
            wire.write(Packet::End(Continuation { committed: 8, more: false, next_route: 0 })).await?;
            wire.read_ack(7).await?;
            wire.reset_budget();
            ensure!(matches!(wire.read().await?, Packet::Done), "missing stream end");
            Ok(())
        }
    }

    #[tokio::test]
    async fn midwindow_disconnect_keeps_the_committed_half_without_an_ack() {
        let net = Net::loopback();
        let recorder = Arc::new(DurablePrefix::default());
        let endpoint = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let dialler = AttachmentDialler {
            endpoint: endpoint.clone(),
            public_relay: false,
            transport: Arc::new(Transport {
                db: Arc::new(SyncDb::open(Path::new(":memory:"), &[3; 32]).unwrap()),
                host: recorder.clone(),
                local: DeviceId(SignPub(*endpoint.id().as_bytes())),
                slots: Arc::default(),
                staging_gate: Mutex::default(),
            }),
        };
        let source = endpoint_builder(&net).unwrap().bind().await.unwrap();
        let address = source.addr();
        let router = iroh::protocol::Router::builder(source).accept(ALPN, CutAfterHalf::default()).spawn();
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, krnl_core::new_id(Table::Workspaces)).unwrap(),
            place: Place::Workspace,
            feature: Feature::Docs,
            epoch: 1,
        };
        let targets = |first: usize, end: usize| {
            (first..end)
                .map(|index| Target::BlobPart {
                    scope: scope.clone(),
                    manifest: Hash32([7; 32]),
                    offset: (index * BLOB_PART_BYTES) as u64,
                })
                .collect()
        };
        let mut interrupted = dialler.open(address.clone()).await.unwrap();
        assert!(interrupted.pull(targets(0, 16)).await.is_err());
        drop(interrupted);
        let durable = recorder.0.lock().unwrap().len();
        assert_eq!(durable, 8);

        let mut resumed = dialler.open(address).await.unwrap();
        assert_eq!(resumed.pull(targets(durable, 16)).await.unwrap(), 8);
        resumed.finish().await.unwrap();
        assert_eq!(recorder.0.lock().unwrap().len(), 16);
        router.shutdown().await.unwrap();
        endpoint.close().await;
    }
}
