mod common;

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use anyhow::{ensure, Result};
use common::Device;
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
use krnl_core::{new_id, Table};
use krnl_identity::{DeviceId, Hash32};
use krnl_sync::net::framing::{
    AdmissionChannel, AdmissionKind, Direction, PageItem, PageRequest, Target, V2Admission, V2Host,
};
use krnl_sync::net::{Net, V2Node, SYNC_V2_ALPN};
use krnl_sync::store::{SyncDb, V2HistoryRoute, V2Link, V2Stream, V2_FRAME_BYTES, V2_ROUND_BYTES, V2_ROUND_ITEMS};
use tokio::sync::Notify;

struct Host {
    peer: (EndpointId, DeviceId),
    receipts: Arc<SyncDb>,
    interrupt_after_commit: AtomicBool,
    deny: AtomicBool,
}

fn endpoint(device: &Device) -> EndpointId {
    EndpointId::from_bytes(&device.endpoint_id()).unwrap()
}

impl Host {
    fn new(peer: &Device, receipts: Arc<SyncDb>) -> Self {
        Self {
            peer: (endpoint(peer), peer.device.id()),
            receipts,
            interrupt_after_commit: AtomicBool::new(false),
            deny: AtomicBool::new(false),
        }
    }
}

impl V2Host for Host {
    fn ready(&self) -> Result<()> {
        Ok(())
    }

    fn member(&self, endpoint: EndpointId) -> Result<DeviceId> {
        ensure!(self.peer.0 == endpoint, "peer is not a live member");
        Ok(self.peer.1)
    }

    fn authorize(&self, _: DeviceId, _: Direction, _: &Target) -> Result<()> {
        ensure!(!self.deny.load(Ordering::SeqCst), "route denied");
        Ok(())
    }

    fn committed(&self, _: DeviceId, target: &Target, hash: Hash32) -> Result<bool> {
        let key = match target {
            Target::Proof { .. } => format!("proof/{}", hex::encode(hash.0)),
            _ => hex::encode(hash.0),
        };
        Ok(self.receipts.kv_get(&key)?.is_some())
    }

    fn commit(&self, peer: DeviceId, target: &Target, item: &PageItem, staging: &SyncDb) -> Result<()> {
        match item {
            PageItem::Chunk(chunk) => {
                let complete = if chunk.offset == 0 && chunk.total == chunk.bytes.len() {
                    ensure!(
                        staging.v2_staged_chunk(peer, chunk.hash, 0)?.is_none(),
                        "a complete frame does not need encrypted staging"
                    );
                    chunk.bytes.clone()
                } else {
                    let mut complete = Vec::new();
                    while let Some(part) = staging.v2_staged_chunk(peer, chunk.hash, complete.len())? {
                        complete.extend_from_slice(&part.bytes);
                    }
                    complete
                };
                ensure!(
                    chunk.total == complete.len() && Hash32::of(&complete) == chunk.hash,
                    "unverified test payload"
                );
                if let Target::Proof { .. } = target {
                    self.receipts.kv_set("proof", &chunk.hash.0)?;
                    self.receipts.kv_set(&format!("proof/{}", hex::encode(chunk.hash.0)), b"accepted")?;
                } else {
                    self.receipts.kv_set(&hex::encode(chunk.hash.0), b"accepted")?;
                }
                ensure!(!self.interrupt_after_commit.swap(false, Ordering::SeqCst), "simulated lost commit ACK");
            }
            PageItem::Inventory { position, .. } => self.receipts.kv_set("inventory", &position.to_be_bytes())?,
            PageItem::Oversized { hash, .. } => self.receipts.kv_set(&hex::encode(hash.0), b"too large")?,
        }
        Ok(())
    }
}

#[derive(Default)]
struct Admission {
    entered: Arc<Notify>,
}

impl V2Admission for Admission {
    fn serve<'a>(
        &'a self,
        kind: AdmissionKind,
        _: EndpointId,
        channel: &'a mut AdmissionChannel,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            let data = channel.read().await?;
            self.entered.notify_one();
            if kind == AdmissionKind::Pair {
                if data == b"blocked" {
                    channel.read().await?;
                } else if data == b"delayed" {
                    tokio::time::sleep(std::time::Duration::from_secs(31)).await;
                }
            }
            channel.write(data).await
        })
    }
}

struct Pair {
    a: Device,
    b: Device,
    a_store: Arc<SyncDb>,
    b_store: Arc<SyncDb>,
    a_host: Arc<Host>,
    b_host: Arc<Host>,
    a_admission: Arc<Admission>,
}

fn db(device: &Device) -> Arc<SyncDb> {
    Arc::new(SyncDb::open(&device.dir.join("paged.db"), &device.device.sync_database_key()).unwrap())
}

impl Pair {
    fn new() -> Self {
        Self::with_db(db)
    }

    fn with_db(open: impl Fn(&Device) -> Arc<SyncDb>) -> Self {
        let a = Device::new("paged-a");
        let b = Device::new("paged-b");
        let a_store = open(&a);
        let b_store = open(&b);
        let a_host = Arc::new(Host::new(&b, a_store.clone()));
        let b_host = Arc::new(Host::new(&a, b_store.clone()));
        Self { a, b, a_store, b_store, a_host, b_host, a_admission: Arc::default() }
    }

    async fn nodes(&self) -> (V2Node, V2Node) {
        let a = V2Node::start(
            &self.a.device,
            self.a_store.clone(),
            Net::loopback(),
            self.a_host.clone(),
            self.a_admission.clone(),
        )
        .await
        .unwrap();
        let b = V2Node::start(
            &self.b.device,
            self.b_store.clone(),
            Net::loopback(),
            self.b_host.clone(),
            Arc::<Admission>::default(),
        )
        .await
        .unwrap();
        (a, b)
    }
}

fn control_request() -> PageRequest {
    PageRequest { targets: vec![Target::History(V2HistoryRoute::Control)], start_at: 0 }
}

fn keep_control(db: &SyncDb, body: &[u8]) -> Hash32 {
    let hash = Hash32::of(body);
    db.keep_v2_history(&V2HistoryRoute::Control, hash, body, None).unwrap();
    hash
}

#[tokio::test]
async fn simultaneous_pulls_commit_in_both_directions() {
    let pair = Pair::new();
    let (a, b) = pair.nodes().await;
    let from_a = keep_control(&pair.a_store, b"authored by A");
    let from_b = keep_control(&pair.b_store, b"authored by B");

    let (received_a, received_b) =
        tokio::join!(a.pull(b.addr(), control_request()), b.pull(a.addr(), control_request()));
    assert_eq!(received_a.unwrap().committed, 1);
    assert_eq!(received_b.unwrap().committed, 1);
    assert!(pair.a_store.kv_get(&hex::encode(from_b.0)).unwrap().is_some());
    assert!(pair.b_store.kv_get(&hex::encode(from_a.0)).unwrap().is_some());
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_silent_address_leaves_time_to_pull_from_a_reachable_peer() {
    use std::time::Duration;

    let pair = Pair::new();
    let (a, b) = pair.nodes().await;
    let silent = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let stale = iroh::EndpointAddr::new(a.addr().id).with_ip_addr(silent.local_addr().unwrap());
    let refused = tokio::time::timeout(Duration::from_secs(10), b.pull(stale, control_request()))
        .await
        .expect("a stale address should not spend the data deadline dialing");
    assert!(refused.unwrap_err().is::<tokio::time::error::Elapsed>());

    let hash = keep_control(&pair.a_store, b"reachable peer");
    assert_eq!(b.pull(a.addr(), control_request()).await.unwrap().committed, 1);
    assert!(pair.b_store.kv_get(&hex::encode(hash.0)).unwrap().is_some());
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_single_frame_replays_after_a_lost_ack_without_encrypted_staging() {
    let pair = Pair::new();
    let (a, b) = pair.nodes().await;
    let hash = keep_control(&pair.a_store, b"one frame");
    pair.b_host.interrupt_after_commit.store(true, Ordering::SeqCst);
    assert!(b.pull(a.addr(), control_request()).await.is_err());
    assert!(pair.b_store.kv_get(&hex::encode(hash.0)).unwrap().is_some());
    assert!(pair.b_store.v2_staged_chunk(pair.a.device.id(), hash, 0).unwrap().is_none());
    assert_eq!(b.pull(a.addr(), control_request()).await.unwrap().committed, 1);
    assert_eq!(b.pull(a.addr(), control_request()).await.unwrap().committed, 0);
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test]
async fn entries_only_progress_resumes_over_the_round_byte_and_item_caps() {
    // Count frames at the wire cap without timing hundreds of fixture disk commits.
    // The separate lost-ACK and reopen tests still use encrypted files.
    let pair = Pair::with_db(|device| {
        Arc::new(SyncDb::open(Path::new(":memory:"), &device.device.sync_database_key()).unwrap())
    });
    let (a, b) = pair.nodes().await;
    let large = vec![7; V2_ROUND_BYTES + V2_FRAME_BYTES];
    let first = keep_control(&pair.a_store, &large);
    let mut small = Vec::new();
    for n in 0..V2_ROUND_ITEMS + 5 {
        small.push(keep_control(&pair.a_store, &n.to_le_bytes()));
    }
    let end = b.pull(a.addr(), control_request()).await.unwrap();
    assert!(end.more && usize::from(end.committed) <= V2_ROUND_BYTES / V2_FRAME_BYTES);
    assert!(pair.b_store.kv_get(&hex::encode(first.0)).unwrap().is_none());
    let cursor = pair.a_store.v2_peer_cursor(pair.b.device.id(), &V2HistoryRoute::Control).unwrap();
    assert!(cursor.offset > 0 && cursor.offset < V2_ROUND_BYTES);
    let staged = pair.b_store.v2_staged_chunk(pair.a.device.id(), first, 0).unwrap().unwrap();
    assert!(staged.bytes.len() < V2_FRAME_BYTES);
    let second = b.pull(a.addr(), control_request()).await.unwrap();
    assert_eq!(usize::from(second.committed), V2_ROUND_ITEMS);
    assert!(second.more);
    let last = b.pull(a.addr(), control_request()).await.unwrap();
    assert!(!last.more && last.committed > 0);
    assert!(pair.b_store.kv_get(&hex::encode(first.0)).unwrap().is_some());
    assert!(pair.b_store.kv_get(&hex::encode(small.last().unwrap().0)).unwrap().is_some());
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test]
async fn proof_and_history_resume_from_encrypted_progress_after_lost_ack() {
    let pair = Pair::new();
    let (a, b) = pair.nodes().await;
    let body = vec![37; V2_FRAME_BYTES + 13];
    let hash = keep_control(&pair.a_store, &body);
    pair.b_host.interrupt_after_commit.store(true, Ordering::SeqCst);
    assert!(b.pull(a.addr(), control_request()).await.is_err());
    let partial = pair.a_store.v2_peer_cursor(pair.b.device.id(), &V2HistoryRoute::Control).unwrap();
    assert!(partial.offset > 0);
    assert!(pair.b_store.kv_get(&hex::encode(hash.0)).unwrap().is_some());
    assert!(pair.b_store.v2_staged_chunk(pair.a.device.id(), hash, 0).unwrap().is_some());

    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
    let a_db = db(&pair.a);
    let b_db = db(&pair.b);
    let a_host = Arc::new(Host::new(&pair.b, a_db.clone()));
    let b_host = Arc::new(Host::new(&pair.a, b_db.clone()));
    let a = V2Node::start(&pair.a.device, a_db.clone(), Net::loopback(), a_host, Arc::<Admission>::default())
        .await
        .unwrap();
    let b = V2Node::start(&pair.b.device, b_db.clone(), Net::loopback(), b_host, Arc::<Admission>::default())
        .await
        .unwrap();
    assert_eq!(b.pull(a.addr(), control_request()).await.unwrap().committed, 1);
    assert!(b_db.v2_staged_chunk(pair.a.device.id(), hash, 0).unwrap().is_none());

    let scope = Scope {
        workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
        place: Place::Workspace,
        feature: Feature::Issues,
        epoch: 1,
    };
    let stream = V2Stream { scope: scope.clone(), author: pair.a.device.id() };
    let proof = vec![51; V2_ROUND_BYTES + 17];
    let hash = Hash32::of(&proof);
    let link = V2Link { sequence: 1, hash, previous: None };
    a_db.keep_v2_history(&V2HistoryRoute::Batch(stream.clone()), hash, &proof, Some(link)).unwrap();
    a_db.accept_v2_head(&stream, link).unwrap();
    let request = |after, offset| PageRequest {
        targets: vec![
            Target::Inventory { scope: scope.clone(), after },
            Target::Proof { stream: stream.clone(), hash, offset },
        ],
        start_at: if offset == 0 { 0 } else { 1 },
    };
    assert!(b.pull(a.addr(), request(0, 0)).await.unwrap().more);
    let inventory = b_db.kv_get("inventory").unwrap().unwrap();
    let position = i64::from_be_bytes(inventory.as_slice().try_into().unwrap());
    assert!(b_db.v2_staged_chunk(pair.a.device.id(), hash, 0).unwrap().is_some());
    assert!(b_db.kv_get("proof").unwrap().is_none());
    b.shutdown().await.unwrap();
    let b_db = db(&pair.b);
    let b_host = Arc::new(Host::new(&pair.a, b_db.clone()));
    let b = V2Node::start(&pair.b.device, b_db.clone(), Net::loopback(), b_host, Arc::<Admission>::default())
        .await
        .unwrap();
    assert!(!b.pull(a.addr(), request(position, 0)).await.unwrap().more);
    assert_eq!(b_db.kv_get("proof").unwrap().unwrap().as_slice(), hash.0);

    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_completed_proof_does_not_strand_an_acknowledged_history_prefix() {
    let pair = Pair::new();
    let (a, b) = pair.nodes().await;
    let stream = V2Stream {
        scope: Scope {
            workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
            place: Place::Workspace,
            feature: Feature::Issues,
            epoch: 1,
        },
        author: pair.a.device.id(),
    };
    let route = V2HistoryRoute::Batch(stream.clone());
    let body = vec![85; V2_ROUND_BYTES + 17];
    let hash = Hash32::of(&body);
    pair.a_store.keep_v2_history(&route, hash, &body, Some(V2Link { sequence: 1, hash, previous: None })).unwrap();
    let history = || PageRequest { targets: vec![Target::History(route.clone())], start_at: 0 };
    let proof =
        || PageRequest { targets: vec![Target::Proof { stream: stream.clone(), hash, offset: 0 }], start_at: 0 };
    assert!(b.pull(a.addr(), history()).await.unwrap().more);
    assert!(pair.a_store.v2_peer_cursor(pair.b.device.id(), &route).unwrap().offset > 0);
    assert!(b.pull(a.addr(), proof()).await.unwrap().more);
    assert!(!b.pull(a.addr(), proof()).await.unwrap().more);
    assert!(pair.b_store.kv_get(&hex::encode(hash.0)).unwrap().is_none());
    assert!(b.pull(a.addr(), history()).await.unwrap().more);
    assert!(!b.pull(a.addr(), history()).await.unwrap().more);
    assert!(pair.b_store.kv_get(&hex::encode(hash.0)).unwrap().is_some());
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test]
async fn authorized_routes_share_the_round_and_a_denied_route_never_reaches_commit() {
    let pair = Pair::new();
    let (a, b) = pair.nodes().await;
    let control = keep_control(&pair.a_store, b"control");
    let scope = Scope {
        workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
        place: Place::Workspace,
        feature: Feature::Workspace,
        epoch: 1,
    };
    let key = V2HistoryRoute::Key(scope.clone(), pair.b.device.id());
    let key_hash = Hash32::of(b"key");
    pair.a_store.keep_v2_history(&key, key_hash, b"key", None).unwrap();
    let bad_key = V2HistoryRoute::Key(scope.clone(), pair.a.device.id());
    pair.a_store.keep_v2_history(&bad_key, key_hash, b"key", None).unwrap();
    let page = |route| PageRequest { targets: vec![Target::History(route)], start_at: 0 };
    pair.a_host.deny.store(true, Ordering::SeqCst);
    assert!(b.pull(a.addr(), control_request()).await.is_err());
    pair.a_host.deny.store(false, Ordering::SeqCst);
    assert!(b.pull(a.addr(), page(bad_key)).await.is_err());
    let blob = V2HistoryRoute::Blob(scope);
    let blob_hash = Hash32::of(b"manifest");
    pair.a_store.keep_v2_history(&blob, blob_hash, b"manifest", None).unwrap();
    assert!(pair.b_store.kv_get(&hex::encode(key_hash.0)).unwrap().is_none());
    let end = b
        .pull(
            a.addr(),
            PageRequest {
                targets: vec![Target::History(V2HistoryRoute::Control), Target::History(key), Target::History(blob)],
                start_at: 0,
            },
        )
        .await
        .unwrap();
    assert!(!end.more && end.committed == 3);
    assert!(pair.b_store.kv_get(&hex::encode(blob_hash.0)).unwrap().is_some());
    assert!(pair.b_store.kv_get(&hex::encode(control.0)).unwrap().is_some());
    assert!(pair.b_store.kv_get(&hex::encode(key_hash.0)).unwrap().is_some());
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}

#[tokio::test]
async fn overlength_frame_is_refused_and_cancelled_pairing_releases_its_round_slot() {
    let pair = Pair::new();
    let (a, b) = pair.nodes().await;
    let conn = b.endpoint().connect(a.addr(), SYNC_V2_ALPN).await.unwrap();
    let (mut send, _) = conn.open_bi().await.unwrap();
    send.write_all(&(V2_FRAME_BYTES as u32).to_be_bytes()).await.unwrap();
    assert!(matches!(
        conn.closed().await,
        iroh::endpoint::ConnectionError::ApplicationClosed(close) if close.error_code == 1u32.into()
    ));
    drop(conn);

    let b = Arc::new(b);
    let blocked = tokio::spawn({
        let b = b.clone();
        let peer = a.addr();
        async move {
            b.admit::<()>(peer, AdmissionKind::Pair, |channel| {
                Box::pin(async move {
                    channel.write(b"blocked".to_vec()).await?;
                    std::future::pending().await
                })
            })
            .await
        }
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), pair.a_admission.entered.notified()).await.unwrap();
    assert!(b.pull(a.addr(), control_request()).await.unwrap_err().to_string().contains("capacity"));
    blocked.abort();
    assert!(blocked.await.unwrap_err().is_cancelled());
    let resumed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let Ok(data) = b
                .admit(a.addr(), AdmissionKind::Join, |channel| {
                    Box::pin(async move {
                        channel.write(vec![7; V2_FRAME_BYTES - 128]).await?;
                        channel.read().await
                    })
                })
                .await
            {
                break data;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(resumed.len(), V2_FRAME_BYTES - 128);
    b.admit::<()>(a.addr(), AdmissionKind::Join, |channel| {
        Box::pin(async move {
            assert!(channel.write(vec![7; V2_FRAME_BYTES - 127]).await.is_err());
            anyhow::bail!("admission did not send a frame")
        })
    })
    .await
    .unwrap_err();
    a.shutdown().await.unwrap();
    Arc::try_unwrap(b).ok().unwrap().shutdown().await.unwrap();
}

#[tokio::test]
async fn pairing_confirmation_can_outlast_a_sync_round() {
    let pair = Pair::new();
    let (a, b) = pair.nodes().await;
    let confirmed = b
        .admit(a.addr(), AdmissionKind::Pair, |channel| {
            Box::pin(async move {
                channel.write(b"delayed".to_vec()).await?;
                channel.read().await
            })
        })
        .await
        .unwrap();
    assert_eq!(confirmed, b"delayed");
    a.shutdown().await.unwrap();
    b.shutdown().await.unwrap();
}
