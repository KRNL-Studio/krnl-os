//! hub/server/files-r2.test.ts, for the sweep's steps this device has: files there are stored in R2 and
//! here in `fileChunks`, so a file's bytes are checked in its chunks rather than in the fake bucket.

use krnl_core::{new_id, Table};
use krnl_store::rusqlite::params;

use super::*;
use crate::functions::agent_api::tests::World;

struct Sweep {
    w: World,
    ws: String,
}

fn fixture(name: &str) -> Sweep {
    let w = World::new(name);
    let ws = w.studio("Sweep").ws;
    Sweep { w, ws }
}

impl Sweep {
    /// A stored file with its bytes, as an upload leaves it: its id and its bytes' key.
    fn stored(&self, bytes: &[u8]) -> (String, String) {
        let path = storage::new_path();
        let id = self.w.put(
            Table::Storage,
            json!({ "path": path, "size": bytes.len(), "sha256": "", "contentType": "text/plain", "workspaceId": self.ws }),
        );
        let sql = "insert into fileChunks (id, n, bytes) values (?1, 0, ?2)";
        self.w.app.store.write(|w| Ok(w.conn().execute(sql, params![path, bytes])?)).unwrap();
        (id, path)
    }

    /// TS: files-r2.test.ts:97 age, using the local arrival time.
    fn age(&self, id: &str) {
        let arrived = now_ms() - ORPHAN_AFTER_MS as f64 - 60_000.0;
        let sql = "update _storage set local_arrival = ?1 where id = ?2";
        self.w.app.store.write(|w| Ok(w.conn().execute(sql, params![arrived, id])?)).unwrap();
    }

    fn claim(&self, table: Table, id: &str) -> String {
        self.w
            .put(table, json!({ "workspaceId": self.ws, "storageId": id, "name": "a.png", "contentType": "image/png" }))
    }

    fn sweep(&self) -> Value {
        sweep(&ActionCtx::new(&self.w.app, None), json!({})).unwrap()
    }

    fn here(&self, id: &str) -> bool {
        self.w.app.store.read(|r| r.get(Table::Storage, id)).unwrap().is_some()
    }

    fn chunks(&self, path: &str) -> i64 {
        let sql = "select count(*) from fileChunks where id = ?1";
        self.w.app.store.read(|r| Ok(r.conn().query_row(sql, [path], |row| row.get(0))?)).unwrap()
    }

    fn nonces(&self) -> Vec<String> {
        let sql = "select nonce from fileUploadNonces order by nonce";
        self.w
            .app
            .store
            .read(|r| {
                let mut stmt = r.conn().prepare(sql)?;
                let found = stmt.query_map([], |row| row.get(0))?;
                Ok(found.collect::<krnl_store::rusqlite::Result<_>>()?)
            })
            .unwrap()
    }
}

#[test]
fn synced_metadata_gets_a_full_day_here_and_requires_local_bytes() {
    let s = fixture("sweep-local-arrival");
    let source = World::new("sweep-source");
    let id = new_id(Table::Storage);
    let path = storage::new_path();
    source
        .app
        .store
        .write(|w| {
            w.insert_moved(Table::Storage, &id, 1.0, json!({"path": path, "size": 0}).as_object().unwrap().clone())
        })
        .unwrap();
    let (ops, _) = source.app.store.ops_since(0, 1000).unwrap();
    let ops: Vec<_> = ops.into_iter().filter(|op| op.id == id).collect();
    s.w.app.store.write(|w| w.apply(&ops)).unwrap();

    let arrival = || {
        s.w.app
            .store
            .read(|r| {
                Ok(r.conn()
                    .query_row("select local_arrival from _storage where id = ?1", [&id], |row| row.get::<_, f64>(0))?)
            })
            .unwrap()
    };
    let arrived = arrival();
    assert!(arrived > now_ms() - ORPHAN_AFTER_MS as f64);
    assert_eq!(s.sweep()["released"], 0);
    s.age(&id);
    assert_eq!(s.sweep()["released"], 0);
    assert!(s.here(&id));

    s.w.app.store.write(|w| storage::put_bytes(w, &path, &[])).unwrap();
    s.w.app
        .store
        .write(|w| {
            // A later field must leave the local timer alone.
            w.conn().execute("update _storage set local_arrival = ?1 where id = ?2", params![arrived, id])?;
            w.patch(Table::Storage, &id, json!({"contentType": "text/plain"}).as_object().unwrap().clone())?;
            Ok(())
        })
        .unwrap();
    assert_eq!(arrival(), arrived);
    assert_eq!(s.sweep()["released"], 0);
    s.age(&id);
    assert_eq!(s.sweep()["released"], 1);
    assert!(!s.here(&id));

    let (legacy, _) = s.stored(b"legacy");
    s.w.app
        .store
        .write(|w| {
            Ok(w.conn().execute("update _storage set created = 1, local_arrival = null where id = ?1", [&legacy])?)
        })
        .unwrap();
    assert_eq!(s.sweep()["released"], 0);
    assert!(s.here(&legacy));
}

// TS: hub/server/files-r2.test.ts:275
#[test]
fn unclaimed_files_older_than_a_day_are_released_with_their_bytes_and_claimed_files_are_kept() {
    let s = fixture("sweep-unclaimed");
    let (stray, stray_bytes) = s.stored(b"stray");
    let (kept, kept_bytes) = s.stored(b"kept");
    s.claim(Table::DocMedia, &kept);
    s.age(&stray);
    s.age(&kept);
    assert_eq!(s.sweep(), json!({ "released": 1, "objectsRemoved": 0, "intentsCleared": 0 }));
    assert!(!s.here(&stray));
    assert_eq!(s.chunks(&stray_bytes), 0);
    assert!(s.here(&kept));
    assert_eq!(s.chunks(&kept_bytes), 1);
}

// TS: hub/server/files-r2.test.ts:287
#[test]
fn an_issue_keeps_its_screenshots_and_a_board_its_images_through_the_sweep() {
    let s = fixture("sweep-claims");
    let (screenshot, _) = s.stored(b"screenshot");
    let (image, _) = s.stored(b"image");
    s.claim(Table::IssueMedia, &screenshot);
    s.claim(Table::BoardMedia, &image);
    s.age(&screenshot);
    s.age(&image);
    assert_eq!(s.sweep()["released"], 0);
    assert!(s.here(&screenshot) && s.here(&image));
}

// TS: hub/server/files-r2.test.ts:300, its first half: the second is a delete's R2 note (step 2).
#[test]
fn removing_an_attachment_releases_its_file_and_bytes_through_the_sweep() {
    let s = fixture("sweep-removed");
    let (attached, bytes) = s.stored(b"attached then removed");
    let claim = s.claim(Table::DocMedia, &attached);
    s.w.app.store.write(|w| w.delete(Table::DocMedia, &claim).map(|_| ())).unwrap();
    s.age(&attached);
    s.sweep();
    assert!(!s.here(&attached));
    assert_eq!(s.chunks(&bytes), 0);
}

/// The cutoff and the batch: a file younger than a day stays, and fifty go a run, oldest first.
#[test]
fn a_run_releases_at_most_fifty_files_a_day_old_oldest_first() {
    let s = fixture("sweep-batch");
    let (young, _) = s.stored(b"young");
    let old: Vec<String> = (0..51).map(|_| s.stored(b"old").0).collect();
    for (i, id) in old.iter().enumerate() {
        let arrived = now_ms() - ORPHAN_AFTER_MS as f64 - 60_000.0 * (60.0 - i as f64);
        let sql = "update _storage set local_arrival = ?1 where id = ?2";
        s.w.app.store.write(|w| Ok(w.conn().execute(sql, params![arrived, id])?)).unwrap();
    }
    assert_eq!(s.sweep()["released"], 50);
    let left: Vec<&String> = old.iter().filter(|id| s.here(id)).collect();
    assert_eq!(left, [&old[50]]);
    assert_eq!(s.sweep()["released"], 1);
    assert!(s.here(&young));
    assert_eq!(s.sweep()["released"], 0);
}

/// Step 4: an upload link lives an hour, and its nonce is kept for two.
#[test]
fn upload_nonces_older_than_two_hours_are_deleted() {
    let s = fixture("sweep-nonces");
    let sql = "insert into fileUploadNonces (nonce, created) values (?1, ?2)";
    for (nonce, hours) in [("expired", 2.5), ("recent", 1.5), ("new", 0.0)] {
        let created = now_ms() - hours * 60.0 * 60_000.0;
        s.w.app.store.write(|w| Ok(w.conn().execute(sql, params![nonce, created])?)).unwrap();
    }
    s.sweep();
    assert_eq!(s.nonces(), ["new", "recent"]);
}

/// Registered: the five-minute runs sweep first, as /api/jobs does (hub/server/handler.ts:421).
#[test]
fn the_five_minute_runs_sweep_first() {
    let s = fixture("sweep-periodic");
    let (stray, _) = s.stored(b"stray");
    s.age(&stray);
    assert_eq!(crate::functions::PERIODIC.first(), Some(&"files:sweep"));
    crate::scheduler::run_periodic(&s.w.app);
    assert!(!s.here(&stray));
}

#[test]
fn shared_orphans_do_not_consume_the_standalone_sweep_batch() {
    let shared = fixture("sweep-shared-orphans");
    shared
        .w
        .app
        .store
        .write(|w| crate::functions::doc_content::tests::activate_shared_baseline(w, &shared.ws, None, [], [4; 32]))
        .unwrap();

    let (shared_id, shared_bytes) = shared.stored(b"unseen shared claim");
    shared.age(&shared_id);
    let local = Sweep { ws: new_id(Table::Workspaces), w: shared.w };
    let (local_id, local_bytes) = local.stored(b"standalone orphan");
    local.age(&local_id);
    assert_eq!(local.sweep()["released"], 1);
    assert!(local.here(&shared_id));
    assert_eq!(local.chunks(&shared_bytes), 1);
    assert!(!local.here(&local_id));
    assert_eq!(local.chunks(&local_bytes), 0);
}
