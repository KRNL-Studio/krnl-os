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
const POLICY_POLL: Duration = Duration::from_millis(20);

#[derive(Clone)]
pub struct AttachmentDialler {
    pub(super) endpoint: Endpoint,
    pub(super) transport: Arc<Transport>,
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
    /// A broken window leaves previously committed offsets unchanged. A later stream
    /// requests the app's offset even when the durable ACK did not reach the sender.
    pub async fn pull(&mut self, targets: Vec<Target>) -> Result<u16> {
        let request = PageRequest { targets, start_at: 0 };
        validate(&request)?;
        let transport = &self.dialler.transport;
        let generation = transport.db.capture_generation();
        let endpoint = self.dialler.endpoint.clone();
        let remote = self.conn.remote_id();
        self.channel.reset_budget();
        let channel = &mut self.channel;
        signed_window(&transport.db, generation, async {
            channel.write(Packet::Open { request: request.clone(), staged: None }).await?;
            let count = request.targets.len() as u16;
            let mut received = Vec::with_capacity(request.targets.len());
            for (index, target) in request.targets.iter().enumerate() {
                let Packet::Data { route, item } = channel.read().await? else {
                    bail!("attachment window ended before all requested parts");
                };
                let Target::BlobPart { manifest, offset, .. } = target else { unreachable!("validated window") };
                if route as usize != index || item.against(target).is_err() {
                    return Err(BadBlobPart { manifest: *manifest }.into());
                }
                let PageItem::Chunk(chunk) = item else { return Err(BadBlobPart { manifest: *manifest }.into()) };
                if part_hash(*manifest, *offset, &chunk.bytes) != chunk.hash {
                    return Err(BadBlobPart { manifest: *manifest }.into());
                }
                received.push(chunk.bytes);
            }
            ensure!(
                matches!(channel.read().await?, Packet::End(Continuation { more: false, next_route: 0, committed }) if committed == count),
                "attachment window has an invalid end"
            );
            transport
                .blocking(None, move |transport| {
                    ensure!(!endpoint.is_closed(), "attachment endpoint closed");
                    ensure_epoch(&transport.db, generation)?;
                    transport.host.commit_blob_window(remote, generation, &request.targets, &received, &transport.db)
                })
                .await?;
            ensure_epoch(&transport.db, generation)?;
            channel.write(Packet::Ack(count - 1)).await?;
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
            let wanted = request.targets.clone();
            let held = slot.clone();
            signed_window(&transport.db, generation, async {
                let ranges = transport
                    .blocking(None, move |transport| {
                        let _held = held;
                        ensure_epoch(&transport.db, generation)?;
                        transport.host.read_blob_window(remote, generation, &wanted)
                    })
                    .await?;
                ensure!(ranges.len() == request.targets.len(), "incomplete attachment source window");
                let count = ranges.len() as u16;
                for (index, (target, bytes)) in request.targets.into_iter().zip(ranges).enumerate() {
                    ensure_epoch(&transport.db, generation)?;
                    let item = blob_item(&target, bytes)?;
                    channel.write(Packet::Data { route: index as u16, item }).await?;
                }
                channel.write(Packet::End(Continuation { more: false, next_route: 0, committed: count })).await?;
                channel.read_ack(count - 1).await?;
                let path = if conn.paths().iter().any(|path| path.is_selected() && path.is_relay()) {
                    "relay"
                } else {
                    "direct"
                };
                tracing::debug!(path, parts = count, "durable attachment window acknowledged");
                Ok(())
            })
            .await?;
        }
    }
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
