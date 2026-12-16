//! In-process checks of what a move compares and how a waiting copy is put in place (moves.rs). The
//! whole move, between two krnl-serve processes, is in tests/move_workspace.rs.

use krnl_core::Table;
use krnl_store::test_support::test_dir;
use krnl_store::{DbLock, Store};
use serde_json::json;

use super::{check_url, install_pending, moved_path, moved_to, parse_key, receive_copy, summary, MovedTo};
use crate::functions::fields;
use crate::functions::world::World;

fn summary_of(w: &World) -> super::Summary {
    w.app.store.read(|r| summary(r.conn())).unwrap()
}

#[test]
fn the_summary_follows_every_row_and_file_but_not_the_sign_in() {
    let w = World::new("move-summary");
    let first = summary_of(&w);
    assert_eq!(first.tables["workspaces"], 1);
    assert!(!first.tables.contains_key("deviceSignIns"), "a move gives the owner another sign-in");
    // The same database answers the same.
    assert_eq!(summary_of(&w), first);

    // A new sign-in on the person's row is not a difference.
    let me = w.ok(&w.owner, "users:me", json!({}))["_id"].as_str().unwrap().to_owned();
    w.app.store.write(|x| x.patch(Table::Users, &me, fields(json!({ "tokenIdentifier": "token|rohit" })))).unwrap();
    assert_eq!(summary_of(&w), first);

    // A changed row is.
    w.app.store.write(|x| x.patch(Table::Workspaces, &w.ws, fields(json!({ "name": "Renamed" })))).unwrap();
    let renamed = summary_of(&w);
    assert_ne!(renamed.content_hash, first.content_hash);
    assert_eq!(renamed.tables, first.tables);

    // And so is a stored file's bytes, even at the same size.
    let file = |bytes: &'static [u8]| {
        w.app
            .store
            .write(|x| {
                x.conn().execute("delete from fileChunks where id = 'k1'", [])?;
                crate::storage::put_bytes(x, "k1", bytes)
            })
            .unwrap();
    };
    w.app
        .store
        .write(|x| {
            x.insert(Table::Storage, fields(json!({ "key": "k1", "size": 5, "contentType": "text/plain" }))).map(drop)
        })
        .unwrap();
    file(b"hello");
    let one = summary_of(&w);
    assert_eq!((one.files, one.file_bytes), (1, 5));
    file(b"jello");
    let other = summary_of(&w);
    assert_eq!((other.files, other.file_bytes), (1, 5));
    assert_ne!(one.content_hash, other.content_hash);
}

#[test]
fn a_waiting_copy_that_does_not_open_leaves_the_database_as_it_was() {
    let dir = test_dir("krnl-move-install-");
    let db = dir.path().join("krnl.db");
    let key = [7u8; 32];
    {
        let store = Store::open_for_test(&db, &key).unwrap();
        store.write(|x| x.insert(Table::Workspaces, fields(json!({ "name": "Kept" }))).map(drop)).unwrap();
    }
    // Nothing waiting: nothing happens.
    let (lock, done) = install_pending(DbLock::take(&db).unwrap(), &key, false);
    assert!(!done.unwrap());
    // A copy that is not a database.
    std::fs::write(super::incoming_path(&db), b"not a database").unwrap();
    std::fs::write(moved_path(&db), b"{}").unwrap();
    let (lock, done) = install_pending(lock, &key, false);
    assert!(done.is_err());
    assert!(!super::pending(&db), "a copy that failed is not tried again on every start");
    assert!(moved_to(&db).is_some(), "the copy here is still the one that moved away");
    drop(lock);
    let store = Store::open_for_test(&db, &key).unwrap();
    let names: Vec<String> = store
        .read(|r| Ok(r.conn().query_row("select doc ->> '$.name' from workspaces", [], |row| row.get(0))?))
        .map(|n| vec![n])
        .unwrap();
    assert_eq!(names, ["Kept"]);
    // And it came up fenced, as a moved copy must.
    assert!(crate::hosted::fence_path(&db).exists());
}

#[test]
fn a_marker_is_read_strictly_and_a_damaged_one_still_says_moved() {
    let dir = test_dir("krnl-move-marker-");
    let db = dir.path().join("krnl.db");
    assert_eq!(moved_to(&db), None);
    let marker = MovedTo { url: "https://vps.example".into(), name: "VPS".into(), at: "2026-12-05T00:00:00Z".into() };
    std::fs::write(moved_path(&db), serde_json::to_vec(&marker).unwrap()).unwrap();
    assert_eq!(moved_to(&db), Some(marker));
    std::fs::write(moved_path(&db), b"{ damaged").unwrap();
    assert!(moved_to(&db).is_some());

    assert_eq!(check_url("https://vps.example/some/path"), Some("https://vps.example".into()));
    assert_eq!(check_url("http://127.0.0.1:4100"), Some("http://127.0.0.1:4100".into()));
    for bad in ["javascript:alert(1)", "file:///etc/passwd", "vps.example", ""] {
        assert_eq!(check_url(bad), None, "{bad}");
    }
    assert!(parse_key(&"ab".repeat(32)).is_some());
    for bad in ["ab".repeat(31), "zz".repeat(32), String::new()] {
        assert!(parse_key(&bad).is_none(), "{bad}");
    }
}

#[test]
fn a_moved_copy_comes_back_fenced_whatever_its_fence_file_says() {
    let w = World::new("move-restore");
    let db = w.app.store.path().to_owned();
    std::fs::write(moved_path(&db), b"{}").unwrap();
    // As App::new reads it.
    w.app.restore_fence();
    assert!(w.app.read_only());
}

/// A body that sends `first` and then nothing, without ending: a mover that stopped sending.
fn stalled_body(first: &'static [u8]) -> axum::body::Body {
    use futures_util::StreamExt as _;
    let chunk =
        futures_util::stream::once(async move { Ok::<_, std::io::Error>(axum::body::Bytes::from_static(first)) });
    axum::body::Body::from_stream(chunk.chain(futures_util::stream::pending()))
}

fn uploads_in(dir: &std::path::Path) -> usize {
    std::fs::read_dir(dir)
        .unwrap()
        .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().contains("move-upload"))
        .count()
}

#[tokio::test(start_paused = true)]
async fn a_mover_that_stops_sending_is_given_up_and_leaves_no_partial_copy() {
    let dir = test_dir("krnl-move-upload-");
    let db = dir.path().join("krnl.db");
    let idle = std::time::Duration::from_secs(120);

    // It stops after the first chunk: given up once nothing has come for `idle`, not held for ever
    // (which kept every other export and import here answering busy).
    let (upload, received) = tokio::time::timeout(idle * 10, receive_copy(&db, stalled_body(b"part"), 10, idle))
        .await
        .expect("a stalled copy is given up")
        .unwrap();
    assert!(received.unwrap_err().to_string().contains("nothing arrived"));
    assert_eq!(uploads_in(dir.path()), 1);
    drop(upload);
    assert_eq!(uploads_in(dir.path()), 0);

    // The request is dropped part way: its partial copy goes with it.
    let mut copy = Box::pin(receive_copy(&db, stalled_body(b"part"), 10, idle));
    assert!(tokio::time::timeout(std::time::Duration::from_secs(1), &mut copy).await.is_err());
    assert_eq!(uploads_in(dir.path()), 1);
    drop(copy);
    assert_eq!(uploads_in(dir.path()), 0);
}
