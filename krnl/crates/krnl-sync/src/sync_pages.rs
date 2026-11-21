//! Indexed native v2 paging. Transport calls these with routes it has authorized for its peer.

use std::collections::BTreeSet;
use std::sync::Mutex;

use anyhow::{ensure, Result};
use krnl_core::sync_types::Scope;
use krnl_identity::DeviceId;

use crate::store::{
    SyncDb, V2Chunk, V2Cursor, V2HistoryRoute, V2InventoryItem, V2_FRAME_BYTES, V2_ROUND_BYTES, V2_ROUND_ITEMS,
};

const CHUNK_OVERHEAD: usize = 128;
const INVENTORY_BYTES: usize = 512;

/// A single budget shared by inventory, controls, keys, batches and blobs in one round. The
/// transport still checks the byte count of its outer frame before sending.
pub struct RoundBudget {
    bytes: usize,
    items: usize,
}

impl Default for RoundBudget {
    fn default() -> Self {
        Self { bytes: V2_ROUND_BYTES, items: V2_ROUND_ITEMS }
    }
}

impl RoundBudget {
    pub fn new(bytes: usize, items: usize) -> Result<Self> {
        ensure!(bytes <= V2_ROUND_BYTES && items <= V2_ROUND_ITEMS, "round exceeds sync limits");
        Ok(Self { bytes, items })
    }

    pub fn remaining(&self) -> (usize, usize) {
        (self.bytes, self.items)
    }

    fn chunk_limit(&self) -> usize {
        if self.items == 0 {
            return 0;
        }
        self.bytes.min(V2_FRAME_BYTES).saturating_sub(CHUNK_OVERHEAD)
    }

    fn charge(&mut self, bytes: usize, items: usize) {
        self.bytes -= bytes;
        self.items -= items;
    }
}

pub struct InventoryPage {
    pub items: Vec<V2InventoryItem>,
    pub after: i64,
    pub more: bool,
}

pub fn page_inventory(db: &SyncDb, scope: &Scope, after: i64, budget: &mut RoundBudget) -> Result<InventoryPage> {
    let count = budget.items.min(budget.bytes / INVENTORY_BYTES);
    let items = if count == 0 { Vec::new() } else { db.v2_inventory(scope, after, count)? };
    let after = items.last().map_or(after, |item| item.position);
    budget.charge(items.len() * INVENTORY_BYTES, items.len());
    let more = (count == 0 || items.len() == count) && !db.v2_inventory(scope, after, 1)?.is_empty();
    Ok(InventoryPage { items, after, more })
}

pub struct RoutePage {
    pub chunks: Vec<(usize, V2Chunk)>,
    pub cursors: Vec<V2Cursor>,
    pub next_route: usize,
    pub more: bool,
}

/// Cycle across authorized routes, one bounded fragment per turn. With more active routes than
/// a budget can serve, start at `next_route` in the next round to avoid starving the later ones.
pub fn page_routes(
    db: &SyncDb,
    routes: &[V2HistoryRoute],
    cursors: &[V2Cursor],
    start_at: usize,
    budget: &mut RoundBudget,
) -> Result<RoutePage> {
    ensure!(routes.len() == cursors.len() && routes.len() <= V2_ROUND_ITEMS, "invalid v2 page routes");
    ensure!(start_at < routes.len() || (routes.is_empty() && start_at == 0), "invalid v2 starting route");
    let mut page = RoutePage { chunks: Vec::new(), cursors: cursors.to_vec(), next_route: start_at, more: false };
    let mut exhausted = vec![false; routes.len()];
    let mut active = routes.len();
    while active > 0 {
        let limit = budget.chunk_limit();
        if limit == 0 {
            break;
        }
        let index = page.next_route;
        page.next_route = (index + 1) % routes.len();
        if exhausted[index] {
            continue;
        }
        match db.v2_chunk(&routes[index], page.cursors[index], limit)? {
            Some(chunk) => {
                budget.charge(chunk.bytes.len() + CHUNK_OVERHEAD, 1);
                page.cursors[index] = chunk.continuation();
                page.chunks.push((index, chunk));
            }
            None => {
                exhausted[index] = true;
                active -= 1;
            }
        }
    }
    for (index, route) in routes.iter().enumerate() {
        if !exhausted[index] && db.v2_has_history(route, page.cursors[index])? {
            page.more = true;
            break;
        }
    }
    Ok(page)
}

/// The caller holds a lease for the life of an authenticated round. Drop releases it on
/// completion, timeout or cancelled transport.
#[derive(Default)]
pub struct RoundGate {
    active: Mutex<BTreeSet<DeviceId>>,
}

pub struct RoundLease<'a> {
    gate: &'a RoundGate,
    peer: DeviceId,
}

impl RoundGate {
    pub fn start(&self, peer: DeviceId) -> Option<RoundLease<'_>> {
        let mut active = self.active.lock().unwrap();
        (active.len() < 4 && active.insert(peer)).then(|| RoundLease { gate: self, peer })
    }
}

impl Drop for RoundLease<'_> {
    fn drop(&mut self) {
        self.gate.active.lock().unwrap().remove(&self.peer);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{V2Link, V2Stream};
    use krnl_core::sync_types::{Feature, Place, TypedRowId};
    use krnl_core::{new_id, Table};
    use krnl_identity::{Hash32, SignPub};
    use std::path::PathBuf;

    struct TestDb(PathBuf);

    impl TestDb {
        fn new() -> Self {
            let name = krnl_identity::crypto::random32();
            let path = std::env::temp_dir().join(format!("krnl-v2-pages-{}", hex::encode(*name)));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn open(&self) -> SyncDb {
            SyncDb::open(&self.0.join("sync.db"), &[7; 32]).unwrap()
        }
    }

    impl Drop for TestDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn scope() -> Scope {
        Scope {
            workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
            place: Place::Workspace,
            feature: Feature::Issues,
            epoch: 1,
        }
    }

    fn peer(number: u8) -> DeviceId {
        DeviceId(SignPub([number; 32]))
    }

    #[test]
    fn control_only_backlog_beyond_old_message_limit_continues_after_restart() {
        let path = TestDb::new();
        let mut db = path.open();
        let route = V2HistoryRoute::Control;
        let bytes = vec![42; 4 * 1024 * 1024 + 11];
        let old_limit = 64 * 1024 * 1024;
        for i in 1..=16 {
            assert!(db.keep_v2_history(&route, Hash32([i; 32]), &bytes, None).unwrap());
        }
        assert!(16 * bytes.len() > old_limit);
        let mut cursor = V2Cursor::default();
        let mut received = 0;
        let mut splits = 0;
        loop {
            let mut budget = RoundBudget::default();
            let page = page_routes(&db, std::slice::from_ref(&route), &[cursor], 0, &mut budget).unwrap();
            assert!(!page.chunks.is_empty());
            for (_, chunk) in &page.chunks {
                assert!(chunk.bytes.len() + CHUNK_OVERHEAD <= V2_FRAME_BYTES);
                assert!(chunk.bytes.iter().all(|byte| *byte == 42));
                received += chunk.bytes.len();
            }
            cursor = page.cursors[0];
            db.ack_v2_cursor(peer(1), &route, cursor).unwrap();
            if !page.more {
                break;
            }
            if splits == 0 {
                assert!(cursor.offset > 0);
                drop(db);
                db = path.open();
                assert_eq!(db.v2_peer_cursor(peer(1), &route).unwrap(), cursor);
            }
            splits += 1;
        }
        assert!(splits > 1);
        assert_eq!(received, 16 * bytes.len());
    }

    #[test]
    fn bounded_inventory_and_payloads_share_one_budget_and_rotate_routes() {
        let path = TestDb::new();
        let db = path.open();
        let scope = scope();
        for i in 1..=30 {
            let stream = V2Stream { scope: scope.clone(), author: peer(i) };
            let hash = Hash32([i; 32]);
            let link = V2Link { sequence: 1, hash, previous: None };
            db.keep_v2_history(&V2HistoryRoute::Batch(stream.clone()), hash, &[i], Some(link)).unwrap();
            assert!(db.accept_v2_head(&stream, link).unwrap());
        }
        let mut budget = RoundBudget::new(4096, 4).unwrap();
        let inventory = page_inventory(&db, &scope, 0, &mut budget).unwrap();
        assert_eq!(inventory.items.len(), 4);
        assert!(inventory.more);
        assert_eq!(budget.remaining(), (2048, 0));
        let mut budget = RoundBudget::new(4096, 2).unwrap();
        let inventory = page_inventory(&db, &scope, inventory.after, &mut budget).unwrap();
        assert_eq!(inventory.items[0].stream.author, peer(5));

        let routes =
            [V2HistoryRoute::Control, V2HistoryRoute::Key(scope.clone(), peer(1)), V2HistoryRoute::Blob(scope)];
        for (index, route) in routes.iter().enumerate() {
            db.keep_v2_history(route, Hash32([index as u8 + 1; 32]), &[1; 40], None).unwrap();
        }
        let mut sizes = RoundBudget::new(512, 2).unwrap();
        let page = page_routes(&db, &routes, &[V2Cursor::default(); 3], 0, &mut sizes).unwrap();
        assert_eq!(page.chunks.iter().map(|(index, _)| *index).collect::<Vec<_>>(), [0, 1]);
        assert_eq!(sizes.remaining(), (176, 0));
        assert!(page.more);
        let page = page_routes(&db, &routes, &page.cursors, page.next_route, &mut RoundBudget::default()).unwrap();
        assert_eq!(page.chunks.iter().map(|(index, _)| *index).collect::<Vec<_>>(), [2]);
        assert!(!page.more);
    }

    #[test]
    fn round_gate_counts_unique_authenticated_peers_and_releases_on_drop() {
        let gate = RoundGate::default();
        let first = gate.start(peer(1)).unwrap();
        assert!(gate.start(peer(1)).is_none());
        let rest: Vec<_> = (2..=4).map(|i| gate.start(peer(i)).unwrap()).collect();
        assert!(gate.start(peer(5)).is_none());
        drop(first);
        assert!(gate.start(peer(5)).is_some());
        drop(rest);
        assert!(RoundBudget::new(V2_ROUND_BYTES + 1, 1).is_err());
        assert!(RoundBudget::new(4096, V2_ROUND_ITEMS + 1).is_err());
    }
}
