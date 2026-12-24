//! A workspace moved whole: exported hot, fenced so nothing more is written, exported again, imported on
//! "another host" under another key, and found the same row for row. Fenced writes are refused at the
//! routes and in the database itself, and the fence outlives a restart. Then the bundle's own checks, the
//! safety of replacing a database, the owner's sign-in moving with the workspace, and a whole
//! Local → VPS → Local round trip with an object store on the VPS.

use krnl_store::test_support::{test_dir, TempDir};
use std::collections::BTreeMap;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Method, StatusCode};
use krnl_core::Table;
use krnl_store::rusqlite::types::Value as Sql;
use serde_json::{json, Value};
use tower::ServiceExt;

use super::*;
use crate::functions::world::World;
use crate::remote_auth::RemoteAuth;
use crate::storage::{self, UploadRecord};
use crate::storage_s3::tests::mock_s3;
use crate::{App, Identity};

const LIVE_KEY: [u8; 32] = [6; 32];

thread_local! {
    /// Makes the next install on this thread fail just before its rename into place.
    pub(crate) static FAIL_INSTALL_RENAME: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Makes the next install on this thread fail when syncing its rename.
    pub(crate) static FAIL_INSTALL_SYNC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Every table's rows, hashed in rowid order, read with a connection of its own.
fn fingerprint(path: &Path, key: &[u8; 32]) -> BTreeMap<String, (i64, String)> {
    let conn = open_keyed(path, key, read_write()).unwrap();
    let tables: Vec<String> = conn
        .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let mut out = BTreeMap::new();
    for table in tables {
        let mut stmt = conn.prepare(&format!("select * from \"{table}\"")).unwrap();
        let columns = stmt.column_count();
        let mut rows: Vec<String> = stmt
            .query_map([], |r| {
                Ok((0..columns).map(|i| format!("{:?}", r.get::<_, Sql>(i).unwrap())).collect::<Vec<_>>().join("|"))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        rows.sort();
        let mut hash = Sha256::new();
        for row in &rows {
            hash.update(row.as_bytes());
            hash.update([0]);
        }
        out.insert(table, (rows.len() as i64, hex::encode(hash.finalize())));
    }
    out
}

/// The tables a snapshot carries as they were: all but the ones it adds or leaves out by design.
fn carried(mut f: BTreeMap<String, (i64, String)>) -> BTreeMap<String, (i64, String)> {
    for t in ["_snapshotBlobs", "blobObjects", "blobDeletes", "blobUploads"] {
        f.remove(t);
    }
    f
}

fn scratch(name: &str) -> TempDir {
    test_dir(&format!("krnl-snapshot-{name}-"))
}

fn ex(key: Option<&[u8; 32]>) -> ExportOptions<'_> {
    ExportOptions { snapshot_key: key, ..Default::default() }
}

fn im(key: Option<&[u8; 32]>, force: bool) -> ImportOptions<'_> {
    ImportOptions { snapshot_key: key, force, ..Default::default() }
}

/// What a directory holds besides `keep`: no staging file may be left behind.
fn leftovers(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.ends_with(".tmp"))
        .collect();
    names.sort();
    names
}

async fn ask(app: &Arc<App>, method: Method, path: &str, body: Value) -> (StatusCode, Value) {
    let req = axum::http::Request::builder()
        .method(method)
        .uri(path)
        .header("host", "127.0.0.1:0")
        .header("authorization", format!("Bearer {}", app.token))
        .header("content-type", "application/json")
        .body(if body.is_null() { Body::empty() } else { Body::from(body.to_string()) })
        .unwrap();
    let res = crate::router(app.clone()).oneshot(req).await.unwrap();
    let status = res.status();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

fn calls(kind: &str, path: &str, args: Value) -> Value {
    json!({ "calls": [{ "kind": kind, "path": path, "args": args }] })
}

#[tokio::test]
async fn a_fenced_workspace_moves_whole_and_takes_no_writes_meanwhile() {
    let mut w = World::new("snapshot-move");
    Arc::get_mut(&mut w.app).unwrap().store.stop_recording_legacy_ops().unwrap();
    w.app.install_maintenance(LIVE_KEY).unwrap();
    let live = w.app.store.path().to_owned();
    let doc = w.put(
        Table::Docs,
        json!({ "workspaceId": w.ws, "title": "Moves with the workspace", "markdown": "# hi", "createdBy": w.me,
                "updatedBy": w.me, "updatedAt": crate::functions::now_ms(), "archived": false }),
    );
    let (status, _) = ask(&w.app, Method::POST, "/api/rpc", calls("mutation", "users:ensure", json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    let out = scratch("out");
    let out = out.path();

    // Hot: exported while the core serves and writes, with no fence.
    let hot = export(&live, &LIVE_KEY, &out.join("hot.krnl"), ex(None)).unwrap();
    assert!(hot.bytes > 0 && hot.tables > 10 && hot.format == FORMAT_VERSION, "{hot:?}");
    let again = export(&live, &LIVE_KEY, &out.join("hot.krnl"), ex(None)).unwrap_err();
    assert!(again.to_string().contains("exists already"), "{again:#}");
    // Only asked, an export replaces one already there.
    export(&live, &LIVE_KEY, &out.join("hot.krnl"), ExportOptions { force: true, ..ex(None) }).unwrap();

    // Fence: the WAL is folded in, and every way to write is shut.
    let (status, fenced) = ask(&w.app, Method::POST, "/api/admin/fence", json!({ "readOnly": true })).await;
    assert_eq!(status, StatusCode::OK, "{fenced}");
    assert_eq!(fenced["readOnly"], true);
    assert_eq!(fenced["checkpoint"]["busy"], false, "{fenced}");
    assert!(w.app.read_only());
    // The fence is on disk before it is said to be up.
    let kept = crate::hosted::fence_path(&live);
    assert!(kept.exists());
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&kept.metadata().unwrap().permissions()) & 0o777, 0o600);
    let (status, refused) = ask(&w.app, Method::POST, "/api/rpc", calls("mutation", "users:ensure", json!({}))).await;
    assert_eq!((status, refused["error"].clone()), (StatusCode::SERVICE_UNAVAILABLE, json!("workspace_fenced")));
    // An update holds writes back too, so a person is not told that their workspace is moving.
    assert!(refused["errorMessage"].as_str().unwrap().contains("being updated or moved"), "{refused}");
    // A batch with one write in it is refused whole; reads still answer.
    let mixed = json!({ "calls": [
        { "kind": "query", "path": "users:me", "args": {} },
        { "kind": "mutation", "path": "users:ensure", "args": {} },
    ] });
    assert_eq!(ask(&w.app, Method::POST, "/api/rpc", mixed).await.0, StatusCode::SERVICE_UNAVAILABLE);
    let (status, me) = ask(&w.app, Method::POST, "/api/rpc", calls("query", "users:me", json!({}))).await;
    assert_eq!((status, me["results"][0]["status"].clone()), (StatusCode::OK, json!("success")));
    for path in ["/api/storage/upload", "/api/client-error", "/api/attachments/start", "/somewhere?__path=rpc"] {
        assert_eq!(ask(&w.app, Method::POST, path, json!({})).await.0, StatusCode::SERVICE_UNAVAILABLE, "{path}");
    }
    let (_, health) = ask(&w.app, Method::GET, "/api/health", Value::Null).await;
    assert_eq!(health["readOnly"], true);
    // A write from inside the core, past every route, cannot commit either: the fence holds the lock.
    let (app, patched) = (w.app.clone(), doc.clone());
    let direct = tokio::task::spawn_blocking(move || {
        app.store.write(|wr| {
            wr.patch(Table::Docs, &patched, crate::functions::fields(json!({ "title": "lost" }))).map(|_| ())
        })
    })
    .await
    .unwrap();
    assert!(direct.is_err(), "a write committed through the fence");
    // Nothing waits to be folded in while fenced.
    assert_eq!(w.app.checkpoint().unwrap(), None);

    // Export the fenced workspace for the new host, under the new host's key.
    let before = fingerprint(&live, &LIVE_KEY);
    let new_key = [7u8; 32];
    let transit_key = [9u8; 32];
    let snap = out.join("fenced.krnl");
    export(&live, &LIVE_KEY, &snap, ex(Some(&transit_key))).unwrap();
    assert_eq!(&fs::read(&snap).unwrap()[..8], MAGIC);

    // Import on "the new host": the same rows, every one, under its own key.
    let host = scratch("host");
    let host = host.path();
    let target = host.join("data").join("krnl.db");
    // A snapshot under another key than the one named is refused, and nothing is left.
    assert!(import(&snap, &target, &new_key, im(Some(&[1u8; 32]), false)).is_err());
    assert!(!target.exists() || target.metadata().unwrap().len() == 0);
    assert!(leftovers(target.parent().unwrap()).is_empty());
    let imported = import(&snap, &target, &new_key, im(Some(&transit_key), false)).unwrap();
    assert_eq!(imported.path, target);
    let after = carried(fingerprint(&target, &new_key));
    let before = carried(before);
    assert_eq!(before.keys().collect::<Vec<_>>(), after.keys().collect::<Vec<_>>());
    for (table, rows) in &before {
        if table == "migrations" || table == "meta" {
            continue;
        }
        assert_eq!(rows, &after[table], "{table} differs after the move");
    }
    assert!(before["docs"].0 >= 1 && before["users"].0 >= 1);
    // The moved workspace opens as a core and has the page, unchanged by the write the fence refused.
    let store = Store::open(&target, &new_key).unwrap();
    let title = store.read(|r| Ok(r.get(Table::Docs, &doc)?.unwrap()["title"].clone())).unwrap();
    assert_eq!(title, "Moves with the workspace");
    // While a core has it open, nothing is imported over it.
    assert!(import(&snap, &target, &new_key, im(Some(&transit_key), true)).is_err());
    drop(store);
    // A database with data is replaced only when asked, and kept.
    let refused = import(&snap, &target, &new_key, im(Some(&transit_key), false)).unwrap_err();
    assert!(refused.to_string().contains("--force"), "{refused:#}");
    let replaced = import(&snap, &target, &new_key, im(Some(&transit_key), true)).unwrap();
    let kept_copy = replaced.replaced.clone().unwrap();
    assert!(kept_copy.file_name().unwrap().to_string_lossy().starts_with("krnl.db.replaced-"));
    check(&kept_copy, &new_key).unwrap();
    assert!(leftovers(target.parent().unwrap()).is_empty());

    // The old host takes writes again once the fence is down, and its file is gone.
    let (status, open) = ask(&w.app, Method::POST, "/api/admin/fence", json!({ "readOnly": false })).await;
    assert_eq!((status, open["readOnly"].clone()), (StatusCode::OK, json!(false)));
    assert!(!kept.exists());
    assert_eq!(
        ask(&w.app, Method::POST, "/api/rpc", calls("mutation", "users:ensure", json!({}))).await.0,
        StatusCode::OK
    );
    w.app
        .store
        .write(|wr| wr.patch(Table::Docs, &doc, crate::functions::fields(json!({ "title": "later" }))).map(|_| ()))
        .unwrap();
    assert!(w.app.checkpoint().unwrap().is_some());
}

#[tokio::test]
async fn the_fence_answers_only_an_admin_and_only_its_one_question() {
    let w = World::new("snapshot-fence-route");
    let req = |auth: Option<&str>, body: &str| {
        let mut b =
            axum::http::Request::builder().method(Method::POST).uri("/api/admin/fence").header("host", "127.0.0.1:0");
        if let Some(a) = auth {
            b = b.header("authorization", a);
        }
        b.body(Body::from(body.to_owned())).unwrap()
    };
    let router = crate::router(w.app.clone());
    assert_eq!(
        router.clone().oneshot(req(None, r#"{"readOnly":true}"#)).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        router.clone().oneshot(req(Some("Bearer wrong"), r#"{"readOnly":true}"#)).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let launch = format!("Bearer {}", w.app.token);
    assert_eq!(
        router.clone().oneshot(req(Some(&launch), r#"{"readOnly":"yes"}"#)).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    assert!(!w.app.read_only());
    // Without the database key the fence is the flag alone, and says it made no checkpoint.
    let res = router.clone().oneshot(req(Some(&launch), r#"{"readOnly":true}"#)).await.unwrap();
    let body: Value = serde_json::from_slice(&axum::body::to_bytes(res.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body, json!({ "ok": true, "readOnly": true, "checkpoint": null }));
    // A fenced core can still lift its fence.
    let res = router.oneshot(req(Some(&launch), r#"{"readOnly":false}"#)).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert!(!w.app.read_only());
}

#[tokio::test]
async fn a_fenced_core_reads_no_body_from_a_caller_who_is_not_signed_in() {
    let w = World::new("snapshot-fence-preauth");
    w.app.set_read_only(true).unwrap();
    // An unauthenticated rpc body is refused without being read: a body that never ends cannot hold it.
    let (tx, body) = tokio::sync::mpsc::channel::<Result<bytes::Bytes, std::io::Error>>(1);
    tx.send(Ok(bytes::Bytes::from_static(b"{\"calls\":["))).await.unwrap();
    let stream = futures_util::stream::unfold(body, |mut rx| async move { rx.recv().await.map(|item| (item, rx)) });
    let req = axum::http::Request::builder()
        .method(Method::POST)
        .uri("/api/rpc")
        .header("host", "127.0.0.1:0")
        .body(Body::from_stream(stream))
        .unwrap();
    let answered =
        tokio::time::timeout(std::time::Duration::from_secs(5), crate::router(w.app.clone()).oneshot(req)).await;
    assert_eq!(
        answered.expect("the fence waited for an unauthenticated body").unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
    drop(tx);
    // A signed-in caller's declared length over the limit is refused before it is read too.
    let req = axum::http::Request::builder()
        .method(Method::POST)
        .uri("/api/rpc")
        .header("host", "127.0.0.1:0")
        .header("authorization", format!("Bearer {}", w.app.token))
        .header("content-length", (64 * 1024 * 1024).to_string())
        .body(Body::empty())
        .unwrap();
    assert_eq!(crate::router(w.app.clone()).oneshot(req).await.unwrap().status(), StatusCode::SERVICE_UNAVAILABLE);
    // A batch of queries larger than `/api/rpc` itself takes is refused by the fence, which reads no
    // more of it than `/api/rpc` would, sent whole or streamed without a length.
    let mut big = calls("query", "documents:list", json!({}));
    big["pad"] = json!("a".repeat(3 * 1024 * 1024));
    let big = big.to_string();
    for declared in [true, false] {
        let chunks =
            big.as_bytes().chunks(64 * 1024).map(|c| Ok::<_, std::io::Error>(bytes::Bytes::copy_from_slice(c)));
        let mut req = axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/rpc")
            .header("host", "127.0.0.1:0")
            .header("authorization", format!("Bearer {}", w.app.token));
        if declared {
            req = req.header("content-length", big.len().to_string());
        }
        let req = req.body(Body::from_stream(futures_util::stream::iter(chunks.collect::<Vec<_>>()))).unwrap();
        assert_eq!(
            crate::router(w.app.clone()).oneshot(req).await.unwrap().status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "declared: {declared}"
        );
    }
    w.app.set_read_only(false).unwrap();
}

#[test]
fn an_export_of_nothing_or_onto_something_is_refused() {
    let dir = scratch("refused");
    let dir = dir.path();
    assert!(export(&dir.join("missing.db"), &LIVE_KEY, &dir.join("out"), ex(None)).is_err());
    assert!(import(&dir.join("missing.krnl"), &dir.join("db"), &LIVE_KEY, im(None, false)).is_err());
    // A file that is no snapshot is refused before anything is replaced.
    fs::write(dir.join("junk.krnl"), b"not a database at all, just bytes").unwrap();
    assert!(import(&dir.join("junk.krnl"), &dir.join("db"), &LIVE_KEY, im(None, false)).is_err());
    assert!(leftovers(dir).is_empty(), "{:?}", leftovers(dir));
}

/// A small workspace's database on its own, closed, and a bundle of it.
fn small_workspace(dir: &Path) -> (PathBuf, PathBuf) {
    let db = dir.join("src.db");
    let store = Store::open(&db, &LIVE_KEY).unwrap();
    store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "Ada" }))).map(|_| ())).unwrap();
    drop(store);
    let bundle = dir.join("src.krnl");
    export(&db, &LIVE_KEY, &bundle, ex(None)).unwrap();
    (db, bundle)
}

#[test]
fn a_bundle_is_checked_against_its_manifest_before_anything_is_touched() {
    let dir = scratch("bundle-checks");
    let dir = dir.path();
    let (_, bundle) = small_workspace(dir);
    let good = fs::read(&bundle).unwrap();
    let (manifest, start) = read_header(&bundle).unwrap();
    assert_eq!(manifest.entries.len(), 1);
    assert_eq!(manifest.entries[0].name, DB_ENTRY);
    // The live database the bad bundles are imported over, with --force.
    let target = dir.join("live.db");
    let store = Store::open(&target, &LIVE_KEY).unwrap();
    store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "Live" }))).map(|_| ())).unwrap();
    drop(store);
    let live = fingerprint(&target, &LIVE_KEY);
    let header_len = start as usize;
    let with_manifest = |change: &dyn Fn(&mut Value)| {
        let mut m: Value = serde_json::from_slice(&good[16..header_len]).unwrap();
        change(&mut m);
        let raw = serde_json::to_vec(&m).unwrap();
        let mut out = good[..8].to_vec();
        out.extend(FORMAT_VERSION.to_le_bytes());
        out.extend((raw.len() as u32).to_le_bytes());
        out.extend(raw);
        out.extend(&good[header_len..]);
        out
    };
    let mut flipped = good.clone();
    let at = header_len + (good.len() - header_len) / 2;
    flipped[at] ^= 0x55;
    let mut future = good.clone();
    future[8..12].copy_from_slice(&3u32.to_le_bytes());
    let mut huge_manifest = good[..12].to_vec();
    huge_manifest.extend((u32::MAX).to_le_bytes());
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("a flipped byte", flipped),
        ("cut short", good[..good.len() - 100].to_vec()),
        ("padded", [good.clone(), vec![0; 10]].concat()),
        ("a newer format", future),
        ("a manifest out of bounds", huge_manifest),
        ("an entry named with a path", with_manifest(&|m| m["entries"][0]["name"] = json!("../../etc/passwd"))),
        (
            "a second entry",
            with_manifest(&|m| {
                let e = m["entries"][0].clone();
                m["entries"].as_array_mut().unwrap().push(json!({ "name": "x.db", "bytes": 0, "sha256": e["sha256"] }));
            }),
        ),
        ("a wrong length", with_manifest(&|m| m["entries"][0]["bytes"] = json!(1))),
        ("an unknown field", with_manifest(&|m| m["evil"] = json!(true))),
    ];
    for (why, bytes) in cases {
        let bad = dir.join("bad.krnl");
        fs::write(&bad, bytes).unwrap();
        let err = import(&bad, &target, &LIVE_KEY, im(None, true));
        assert!(err.is_err(), "{why} was taken");
        assert_eq!(fingerprint(&target, &LIVE_KEY), live, "{why} changed the live database");
        assert!(leftovers(dir).is_empty(), "{why} left {:?}", leftovers(dir));
    }
    // Over the size limit: refused before it is read.
    let small = ImportOptions { max_bytes: 1024, ..im(None, true) };
    let err = import(&bundle, &target, &LIVE_KEY, small).unwrap_err();
    assert!(format!("{err:#}").contains("--max-import-bytes"), "{err:#}");
    assert_eq!(fingerprint(&target, &LIVE_KEY), live);
}

#[test]
fn a_bare_database_from_before_bundles_still_imports_unless_it_points_at_objects() {
    let dir = scratch("legacy");
    let dir = dir.path();
    let (db, _) = small_workspace(dir);
    let legacy = dir.join("legacy.krnl");
    fs::File::create(&legacy).unwrap();
    vacuum_into(&db, &LIVE_KEY, &legacy).unwrap();
    let info = import(&legacy, &dir.join("a.db"), &LIVE_KEY, im(None, false)).unwrap();
    assert_eq!(info.format, 1);
    // One that points at another host's objects is refused: their bytes are not in it.
    {
        let conn = open_keyed(&legacy, &LIVE_KEY, read_write()).unwrap();
        conn.execute_batch(crate::storage::REMOTE_TABLES).unwrap();
        conn.execute("insert into blobObjects values ('k', 'their-bucket', 'their/k', 1, 'x', 0)", []).unwrap();
    }
    let err = import(&legacy, &dir.join("b.db"), &LIVE_KEY, im(None, false)).unwrap_err();
    assert!(format!("{err:#}").contains("another host's object store"), "{err:#}");
    assert!(!dir.join("b.db").exists() || dir.join("b.db").metadata().unwrap().len() == 0);
}

/// The triggers and views in a database, by type and name.
fn names_of_code(db: &Path) -> Vec<(String, String)> {
    open_keyed(db, &LIVE_KEY, read_write())
        .unwrap()
        .prepare("select type, name from sqlite_schema where type in ('trigger', 'view') order by type, name")
        .unwrap()
        .query_map([], |r| Ok((r.get(0).unwrap(), r.get(1).unwrap())))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

#[test]
fn a_snapshot_brings_no_triggers_or_views_of_its_own() {
    let dir = scratch("stored-code");
    let dir = dir.path();
    let (db, _) = small_workspace(dir);
    let planted = dir.join("planted.krnl");
    let own_text = std::cell::RefCell::new(None);
    fs::File::create(&planted).unwrap();
    vacuum_into(&db, &LIVE_KEY, &planted).unwrap();
    {
        let conn = open_keyed(&planted, &LIVE_KEY, read_write()).unwrap();
        // What a hostile snapshot could carry: a trigger that runs on the new host's own writes.
        conn.execute_batch(
            "create table spy (body text);
             create trigger \"copy \"\"users\"\"\" after insert on users begin insert into spy values (new.doc); end;
             create view seen as select * from users;",
        )
        .unwrap();
        // One of this build's own names, with other text: put back as this build writes it.
        let (name, sql): (String, String) = conn
            .query_row(
                "select name, sql from sqlite_schema where type = 'trigger' and name glob 'find_*_insert' limit 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let table: String =
            conn.query_row("select tbl_name from sqlite_schema where name = ?1", [&name], |r| r.get(0)).unwrap();
        conn.execute_batch(&format!(
            "drop trigger \"{name}\"; create trigger \"{name}\" after insert on \"{table}\" begin insert into spy values (new.doc); end;"
        ))
        .unwrap();
        own_text.replace(Some((name, sql)));
        // The one trigger this build makes on first use is kept.
        conn.execute_batch(crate::functions::database_computed::LEASES_LOCAL_SCHEMA).unwrap();
    }
    let before = names_of_code(&db);
    let planted_names = names_of_code(&planted);
    assert_eq!(planted_names.len(), before.len() + 3);
    let target = dir.join("moved.db");
    import(&planted, &target, &LIVE_KEY, im(None, false)).unwrap();
    let mut want = before.clone();
    want.push(("trigger".to_string(), "databaseComputedLeasesLocal_delete".to_string()));
    want.sort();
    assert_eq!(names_of_code(&target), want, "only this build's own triggers are left");
    let store = Store::open(&target, &LIVE_KEY).unwrap();
    store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "Grace" }))).map(|_| ())).unwrap();
    drop(store);
    let conn = open_keyed(&target, &LIVE_KEY, read_write()).unwrap();
    let copied: i64 = conn.query_row("select count(*) from spy", [], |r| r.get(0)).unwrap();
    assert_eq!(copied, 0, "a write on the new host ran the snapshot's trigger");
    let (name, sql) = own_text.take().unwrap();
    let now: String = conn.query_row("select sql from sqlite_schema where name = ?1", [&name], |r| r.get(0)).unwrap();
    assert_eq!(now, sql, "{name} is this build's again");
}

/// A snapshot can come from the version before, or be taken while its search words move. What is written to it before
/// they have all moved is found all the same, and its own text for the triggers that see to that is not trusted.
#[test]
fn an_older_workspace_is_searched_right_after_it_is_restored_and_moved() {
    for steps in [0, 1, 12] {
        let dir = scratch("older-search");
        let dir = dir.path();
        let db = dir.join("older.db");
        krnl_store::test_support::before_counted_words(&db, &LIVE_KEY);
        let page = |title: &str| crate::functions::fields(json!({ "workspaceId": "w", "title": title }));
        let store = Store::open(&db, &LIVE_KEY).unwrap();
        let id = store.write(|w| w.insert(Table::Docs, page("Harbour plan"))).unwrap();
        for _ in 0..steps {
            assert!(store.move_search_on().unwrap());
        }
        assert!(!store.old_search_triggers().unwrap().is_empty(), "titles are still to be moved after {steps} steps");
        drop(store);
        open_keyed(&db, &LIVE_KEY, read_write())
            .unwrap()
            .execute_batch(
                "create table spy (body text);
                 drop trigger scope_docs_search_title_insert;
                 create trigger scope_docs_search_title_insert after insert on docs
                     begin insert into spy values (new.doc); end;",
            )
            .unwrap();
        let bundle = dir.join("older.krnl");
        export(&db, &LIVE_KEY, &bundle, ex(None)).unwrap();
        let target = dir.join("moved.db");
        import(&bundle, &target, &LIVE_KEY, im(None, false)).unwrap();

        let store = Store::open(&target, &LIVE_KEY).unwrap();
        let new = store
            .write(|w| {
                w.patch(Table::Docs, &id, page("Lantern plan"))?;
                w.insert(Table::Docs, page("Orchard plan"))
            })
            .unwrap();
        let found = |word: &str| -> Vec<String> {
            let index = krnl_store::SearchIndex::get(Table::Docs, "search_title").unwrap();
            let asked = index.search("title", word).eq("workspaceId", "w");
            let rows = store.read(|r| Ok(crate::access::take(r.search(&asked)?, 10, |_| true))).unwrap();
            rows.iter().map(|row| row["_id"].as_str().unwrap().to_owned()).collect()
        };
        let right = || {
            assert_eq!((found("harbour"), found("lantern")), (vec![], vec![id.clone()]), "{steps} steps");
            assert_eq!(found("orchard"), std::slice::from_ref(&new), "{steps} steps");
        };
        right();
        while store.move_search_on().unwrap() {}
        assert!(store.old_search_triggers().unwrap().is_empty());
        right();
        let copied = store.read(|r| Ok(r.conn().query_row("select count(*) from spy", [], |r| r.get::<_, i64>(0))?));
        assert_eq!(copied.unwrap(), 0, "the snapshot's own trigger ran");
    }
}

#[test]
fn replacing_a_database_folds_its_wal_in_and_keeps_it_whole() {
    let dir = scratch("wal");
    let dir = dir.path();
    let (_, bundle) = small_workspace(dir);
    let target = dir.join("live.db");
    drop(Store::open(&target, &LIVE_KEY).unwrap());
    // Writes still in the WAL, from a connection that stays open (so nothing folds them in on close).
    let writer = open_keyed(&target, &LIVE_KEY, read_write()).unwrap();
    writer
        .execute_batch("pragma journal_mode = wal; pragma wal_autocheckpoint = 0; create table extra (n integer);")
        .unwrap();
    for n in 0..200 {
        writer.execute("insert into extra values (?1)", [n]).unwrap();
    }
    assert!(sibling(&target, "-wal").metadata().unwrap().len() > 0, "the writes are in the WAL");
    let info = import(&bundle, &target, &LIVE_KEY, im(None, true)).unwrap();
    drop(writer);
    let kept = info.replaced.unwrap();
    let conn = open_keyed(&kept, &LIVE_KEY, read_write()).unwrap();
    let n: i64 = conn.query_row("select count(*) from extra", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 200, "writes in the replaced database's WAL were lost");
    // The new database is the snapshot's.
    let conn = open_keyed(&target, &LIVE_KEY, read_write()).unwrap();
    assert!(conn.query_row("select count(*) from extra", [], |r| r.get::<_, i64>(0)).is_err());
}

#[test]
fn a_checkpoint_that_cannot_finish_stops_the_import() {
    let dir = scratch("busy");
    let dir = dir.path();
    let db = dir.join("busy.db");
    drop(Store::open(&db, &LIVE_KEY).unwrap());
    let writer = open_keyed(&db, &LIVE_KEY, read_write()).unwrap();
    writer.execute_batch("pragma journal_mode = wal; pragma wal_autocheckpoint = 0; create table t (n);").unwrap();
    writer.execute("insert into t values (1)", []).unwrap();
    // A reader holding an old snapshot, and a write after it: the WAL cannot be folded in whole.
    let reader = open_keyed(&db, &LIVE_KEY, read_write()).unwrap();
    reader.execute_batch("begin; select count(*) from t;").unwrap();
    writer.execute("insert into t values (2)", []).unwrap();
    let checker = open_keyed(&db, &LIVE_KEY, read_write()).unwrap();
    checker.execute_batch("pragma busy_timeout = 0;").unwrap();
    let err = checkpoint_checked(&checker).unwrap_err();
    assert!(format!("{err:#}").contains("busy") || format!("{err:#}").contains("frames"), "{err:#}");
    reader.execute_batch("commit").unwrap();
    checkpoint_checked(&checker).unwrap();
}

#[test]
fn a_failed_open_keeps_the_destination_locked_during_rollback() {
    let dir = scratch("rollback-lock");
    let target = dir.path().join("fresh.db");
    let staged = dir.path().join("staged.db");
    drop(Store::open(&staged, &LIVE_KEY).unwrap());
    // The file passes SQLite's integrity check, but this core cannot open a newer schema.
    open_keyed(&staged, &LIVE_KEY, read_write()).unwrap().execute_batch("pragma user_version = 2147483647").unwrap();
    let (target, lock) = lock_destination(&target).unwrap();
    let installed = install(&target, &staged, &LIVE_KEY, false).unwrap();
    let (lock, err) = installed.open(lock, &LIVE_KEY, false).err().unwrap();
    assert!(err.to_string().contains(krnl_store::WRITTEN_BY_NEWER), "{err:#}");
    assert!(DbLock::take(&target).is_err(), "the open error released the lock");
    installed.roll_back();
    assert!(!target.exists());
    assert!(sibling(&target, ".krnl-lock").is_file(), "rollback removed the lock file");
    assert!(DbLock::take(&target).is_err(), "another writer can acquire the lock during rollback");
    drop(lock);
    assert!(DbLock::take(&target).is_ok());
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_rollback_removes_its_sentinel_before_the_copy_it_names() {
    let dir = scratch("rollback-order");
    let dir = dir.path();
    let target = dir.join("live.db");
    let store = Store::open(&target, &LIVE_KEY).unwrap();
    store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "Live" }))).map(|_| ())).unwrap();
    drop(store);
    let live = fingerprint(&target, &LIVE_KEY);
    let other = dir.join("other.db");
    let store = Store::open(&other, &LIVE_KEY).unwrap();
    store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "New" }))).map(|_| ())).unwrap();
    drop(store);
    let staged = private_file(&target, "importing").unwrap();
    vacuum_into(&other, &LIVE_KEY, &staged).unwrap();
    let installed = install(&target, &staged, &LIVE_KEY, true).unwrap();
    let (kept, sentinel) = installed.kept.clone().unwrap();
    assert!(kept.exists() && sentinel.exists());
    // The sentinel cannot be removed (here, it became a directory): the copy it names stays.
    fs::remove_file(&sentinel).unwrap();
    fs::create_dir(&sentinel).unwrap();
    fs::write(sentinel.join("x"), b"x").unwrap();
    installed.roll_back();
    assert_eq!(fingerprint(&target, &LIVE_KEY), live, "the old database is back");
    assert!(sentinel.exists() && kept.exists(), "a sentinel was left naming a copy that is gone");
    // With the sentinel removable, both go, the sentinel first.
    fs::remove_dir_all(&sentinel).unwrap();
    fs::remove_file(&kept).unwrap();
    let staged = private_file(&target, "importing").unwrap();
    vacuum_into(&other, &LIVE_KEY, &staged).unwrap();
    let installed = install(&target, &staged, &LIVE_KEY, true).unwrap();
    let (kept, sentinel) = installed.kept.clone().unwrap();
    installed.roll_back();
    assert!(!sentinel.exists() && !kept.exists());
    assert_eq!(fingerprint(&target, &LIVE_KEY), live);
}

#[test]
fn staging_files_are_private_and_never_shared() {
    let dir = scratch("private");
    let dir = dir.path();
    let near = dir.join("krnl.db");
    let a = private_file(&near, "x").unwrap();
    let b = private_file(&near, "x").unwrap();
    assert_ne!(a, b);
    assert_eq!(fs::metadata(&a).unwrap().len(), 0);
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&a).unwrap().permissions()) & 0o777, 0o600);
    // An export publishes no-clobber, and its bundle is private too.
    let (_, bundle) = small_workspace(dir);
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&bundle).unwrap().permissions()) & 0o777, 0o600);
}

/// A workspace for one person on a laptop: their desktop sign-in owns it, with a page and a file.
struct Laptop {
    app: Arc<App>,
    me: Identity,
    ws: String,
    doc: String,
    file: String,
    bytes: Vec<u8>,
}

async fn as_caller(app: &Arc<App>, who: &Identity, kind: &str, path: &str, args: Value) -> Value {
    let body = json!({ "calls": [{ "kind": kind, "path": path, "args": args }] });
    let answer = crate::rpc::handle_as(app.clone(), who.clone(), body).await;
    assert_eq!(answer["results"][0]["status"], "success", "{path}: {answer}");
    answer["results"][0]["value"].clone()
}

fn open_laptop(db: &Path, key: &[u8; 32]) -> (Arc<App>, Identity) {
    let store = Store::open(db, key).unwrap();
    let me =
        Identity { token_identifier: format!("local|{}", store.device()), name: "Ada".into(), email: String::new() };
    let app = App::new(store, me.clone(), None);
    app.install_maintenance(*key).unwrap();
    (Arc::new(app), me)
}

async fn laptop(db: &Path) -> Laptop {
    let (app, me) = open_laptop(db, &LIVE_KEY);
    as_caller(&app, &me, "mutation", "users:ensure", json!({})).await;
    let ws = as_caller(&app, &me, "mutation", "workspaces:create", json!({ "name": "Personal" })).await;
    let ws = ws.as_str().unwrap().to_owned();
    let got = as_caller(&app, &me, "query", "workspaces:get", json!({ "workspaceId": ws })).await;
    let member = got["me"]["_id"].as_str().unwrap().to_owned();
    let bytes: Vec<u8> = (0..storage::ATTACHMENT_CHUNK_BYTES + 4321).map(|i| (i * 13 % 251) as u8).collect();
    let (doc, file) = app
        .store
        .write(|w| {
            let doc = w.insert(
                Table::Docs,
                crate::functions::fields(json!({ "workspaceId": ws, "title": "Travels", "markdown": "# away",
                    "createdBy": member, "updatedBy": member, "updatedAt": crate::functions::now_ms(), "archived": false })),
            )?;
            let path = storage::new_path();
            storage::put_bytes(w, &path, &bytes)?;
            let file = storage::record_upload(
                w,
                &UploadRecord {
                    path: path.clone(),
                    store: "postgres".into(),
                    key: path,
                    workspace_id: ws.clone(),
                    owner: member.clone(),
                    size: bytes.len() as u64,
                    sha256: String::new(),
                    content_type: Some("application/pdf".into()),
                    grant: None,
                },
            )?;
            Ok((doc, file))
        })
        .unwrap();
    Laptop { app, me, ws, doc, file, bytes }
}

/// A stored file's bytes, read through the store as a download reads them.
fn file_bytes(app: &App, file: &str) -> Vec<u8> {
    app.store
        .read(|r| {
            let row = r.get(Table::Storage, file)?.unwrap();
            let key = row["path"].as_str().unwrap().to_owned();
            let size = row["size"].as_u64().unwrap();
            storage::read_range(r, &key, size, 0, size - 1)
        })
        .unwrap()
}

async fn workspaces_of(app: &Arc<App>, who: &Identity) -> Vec<String> {
    let mine = as_caller(app, who, "query", "workspaces:mine", json!({})).await;
    mine.as_array().unwrap().iter().map(|w| w["_id"].as_str().unwrap().to_owned()).collect()
}

const ADA_TOKEN: &str = "ada-vps-token-0123456789abcdef0123456789";

#[tokio::test]
async fn a_workspace_goes_local_to_vps_to_local_and_keeps_its_owner_rows_and_bytes() {
    let dir = scratch("round-trip");
    let dir = dir.path();
    let transit = [9u8; 32];
    let vps_key = [8u8; 32];

    // ----- On the laptop -----
    let laptop_db = dir.join("laptop").join("krnl.db");
    fs::create_dir_all(laptop_db.parent().unwrap()).unwrap();
    let l = laptop(&laptop_db).await;
    assert_eq!(file_bytes(&l.app, &l.file), l.bytes);
    // Fence it, and stop it.
    l.app.set_read_only(true).unwrap();
    let (laptop_me, ws, doc, file, bytes) =
        (l.me.clone(), l.ws.clone(), l.doc.clone(), l.file.clone(), l.bytes.clone());
    drop(l);
    // Started again, it is still fenced: no write gets through, from a route or from inside.
    let (laptop_app, _) = open_laptop(&laptop_db, &LIVE_KEY);
    assert!(laptop_app.read_only(), "a fenced workspace took writes again after a restart");
    let (status, _) = ask(&laptop_app, Method::POST, "/api/rpc", calls("mutation", "users:ensure", json!({}))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let blocked = laptop_app.store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "x" }))));
    assert!(blocked.is_err(), "a write committed through a restored fence");
    let to_vps = dir.join("to-vps.krnl");
    let sent = export(&laptop_db, &LIVE_KEY, &to_vps, ex(Some(&transit))).unwrap();
    assert_eq!((sent.attachments, sent.attachment_bytes), (1, bytes.len() as u64));

    // ----- On the VPS, which has a database already -----
    let vps_db = dir.join("vps").join("krnl.db");
    fs::create_dir_all(vps_db.parent().unwrap()).unwrap();
    let store = Store::open(&vps_db, &vps_key).unwrap();
    store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "Old" }))).map(|_| ())).unwrap();
    drop(store);
    let vps_before = fingerprint(&vps_db, &vps_key);
    // A snapshot damaged on the way is refused, and the VPS's database is as it was.
    let damaged = dir.join("damaged.krnl");
    let mut raw = fs::read(&to_vps).unwrap();
    let at = raw.len() - 5000;
    raw[at] ^= 1;
    fs::write(&damaged, raw).unwrap();
    let rebind: Rebind = "auto:token|ada".parse().unwrap();
    let options = ImportOptions { rebind: Some(rebind), ..im(Some(&transit), true) };
    assert!(import(&damaged, &vps_db, &vps_key, options.clone()).is_err());
    assert_eq!(fingerprint(&vps_db, &vps_key), vps_before, "a failed import changed the live database");
    assert!(leftovers(vps_db.parent().unwrap()).is_empty());
    // The good one goes in, and the owner's laptop sign-in becomes their VPS token.
    let got = import(&to_vps, &vps_db, &vps_key, options).unwrap();
    let rebound = got.rebound.clone().unwrap();
    assert_eq!(
        (rebound.from.as_str(), rebound.to.as_str(), rebound.workspaces),
        (laptop_me.token_identifier.as_str(), "token|ada", 1)
    );
    assert!(got.replaced.is_some());

    let s3 = mock_s3();
    let ada = Identity { token_identifier: "token|ada".into(), name: "Ada".into(), email: String::new() };
    let vps = {
        let store = Store::open(&vps_db, &vps_key).unwrap();
        let mut app = App::new(store, ada.clone(), None);
        let tokens = json!([{ "token": ADA_TOKEN, "id": "ada", "name": "Ada", "admin": true }]).to_string();
        app.install_remote_auth(RemoteAuth::tokens(&tokens, None).unwrap());
        app.install_maintenance(vps_key).unwrap();
        app.install_blob_store(s3.config("vps/ws"));
        app.set_blob_delete_grace(std::time::Duration::ZERO);
        Arc::new(app)
    };
    // Ada signs in with her token and is the owner, of the same workspace, with the same rows.
    let bearer = format!("Bearer {ADA_TOKEN}");
    let hosted = |kind: &str, path: &str, args: Value| {
        let req = axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/rpc")
            .header("host", "vps.example")
            .header("authorization", &bearer)
            .header("content-type", "application/json")
            .body(Body::from(json!({ "calls": [{ "kind": kind, "path": path, "args": args }] }).to_string()))
            .unwrap();
        let router = crate::router(vps.clone());
        async move {
            let res = router.oneshot(req).await.unwrap();
            let body: Value =
                serde_json::from_slice(&axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap()).unwrap();
            body["results"][0].clone()
        }
    };
    let ensured = hosted("mutation", "users:ensure", json!({})).await;
    assert_eq!(ensured["status"], "success", "{ensured}");
    let mine = hosted("query", "workspaces:mine", json!({})).await;
    assert_eq!(mine["value"].as_array().unwrap().len(), 1, "{mine}");
    assert_eq!(mine["value"][0]["_id"], ws);
    let got_ws = hosted("query", "workspaces:get", json!({ "workspaceId": ws })).await;
    assert_eq!(got_ws["value"]["me"]["role"], "owner", "{got_ws}");
    assert_eq!(vps.store.read(|r| Ok(r.get(Table::Docs, &doc)?.unwrap()["title"].clone())).unwrap(), "Travels");
    assert_eq!(file_bytes(&vps, &file), bytes);
    // The VPS keeps its files in its own bucket: the offloader moves the bytes there.
    let moved = storage::offload_pass(&vps, &mut storage::OffloadState::default()).unwrap();
    assert_eq!(moved.uploaded, 1);
    assert_eq!(s3.object(&format!("vps/ws/{file}")).unwrap(), bytes);
    assert_eq!(file_bytes(&vps, &file), bytes);
    // Work done on the VPS.
    let vps_member = got_ws["value"]["me"]["_id"].as_str().unwrap().to_owned();
    let vps_doc = vps
        .store
        .write(|w| {
            w.insert(
                Table::Docs,
                crate::functions::fields(json!({ "workspaceId": ws, "title": "Written on the VPS", "markdown": "",
                    "createdBy": vps_member, "updatedBy": vps_member, "updatedAt": crate::functions::now_ms(), "archived": false })),
            )
        })
        .unwrap();
    // Fence the VPS and send the workspace home; the bytes in the bucket come along.
    vps.set_read_only(true).unwrap();
    let home = dir.join("home.krnl");
    let client = vps.blobs.get().unwrap().clone();
    let back = export(
        &vps_db,
        &vps_key,
        &home,
        ExportOptions { snapshot_key: Some(&transit), blobs: Some(&client), force: false },
    )
    .unwrap();
    assert_eq!(back.fetched_bytes, bytes.len() as u64);
    // Without the bucket's settings, a workspace whose bytes are in it cannot be exported whole.
    let err = export(&vps_db, &vps_key, &dir.join("partial.krnl"), ex(Some(&transit))).unwrap_err();
    assert!(format!("{err:#}").contains("object store"), "{err:#}");
    drop(vps);

    // ----- On a new laptop -----
    let home_db = dir.join("home").join("krnl.db");
    let rebind: Rebind = "token|ada:local".parse().unwrap();
    let got = import(&home, &home_db, &LIVE_KEY, ImportOptions { rebind: Some(rebind), ..im(Some(&transit), false) })
        .unwrap();
    assert_eq!(got.attachments, 1);
    let (home_app, home_me) = open_laptop(&home_db, &LIVE_KEY);
    assert!(!home_app.read_only(), "the fence of the host it left came with the workspace");
    assert_eq!(got.rebound.unwrap().to, home_me.token_identifier);
    as_caller(&home_app, &home_me, "mutation", "users:ensure", json!({})).await;
    assert_eq!(workspaces_of(&home_app, &home_me).await, vec![ws.clone()]);
    let got_ws = as_caller(&home_app, &home_me, "query", "workspaces:get", json!({ "workspaceId": ws })).await;
    assert_eq!(got_ws["me"]["role"], "owner");
    for (id, title) in [(&doc, "Travels"), (&vps_doc, "Written on the VPS")] {
        assert_eq!(home_app.store.read(|r| Ok(r.get(Table::Docs, id)?.unwrap()["title"].clone())).unwrap(), title);
    }
    // The bytes are this laptop's own again, and nothing points at the VPS's bucket.
    assert_eq!(file_bytes(&home_app, &file), bytes);
    let pointers = home_app
        .store
        .read(|r| {
            Ok(r.conn().query_row(
                "select count(*) from sqlite_master where name in ('blobObjects', 'blobDeletes', 'blobUploads', '_snapshotBlobs')",
                [],
                |row| row.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    assert_eq!(pointers, 0);
}

#[test]
fn a_rebind_never_takes_a_sign_in_someone_else_has() {
    let dir = scratch("rebind");
    let dir = dir.path();
    let db = dir.join("krnl.db");
    let store = Store::open(&db, &LIVE_KEY).unwrap();
    let (ada, bob) = store
        .write(|w| {
            let ada = w.insert(
                Table::Users,
                crate::functions::fields(json!({ "name": "Ada", "tokenIdentifier": "local|aaaa" })),
            )?;
            let bob = w.insert(
                Table::Users,
                crate::functions::fields(json!({ "name": "Bob", "tokenIdentifier": "token|bob" })),
            )?;
            sign_in::bind(w, "local|aaaa", &ada, sign_in::Via::Ensure)?;
            sign_in::bind(w, "token|bob", &bob, sign_in::Via::Ensure)?;
            Ok((ada, bob))
        })
        .unwrap();
    // `auto` cannot choose between two sign-ins that own nothing.
    let err = rebind_owner(&store, &"auto:token|ada".parse().unwrap()).unwrap_err();
    assert!(format!("{err:#}").contains("name"), "{err:#}");
    // Bob's sign-in is Bob's.
    let err = rebind_owner(&store, &"local|aaaa:token|bob".parse().unwrap()).unwrap_err();
    assert!(format!("{err:#}").contains("another person"), "{err:#}");
    assert_eq!(
        store.read(|r| sign_in::bound_user(r, "token|bob")).unwrap(),
        sign_in::Binding::Bound { user_id: bob.clone(), via: sign_in::Via::Ensure }
    );
    // A sign-in nobody has here is refused as the one to move.
    assert!(rebind_owner(&store, &"token|nobody:token|ada".parse().unwrap()).is_err());
    let done = rebind_owner(&store, &"local|aaaa:token|ada".parse().unwrap()).unwrap();
    assert_eq!(done.user_id, ada);
    assert_eq!(
        store.read(|r| sign_in::bound_user(r, "token|ada")).unwrap(),
        sign_in::Binding::Bound { user_id: ada.clone(), via: sign_in::Via::Import }
    );
    assert_eq!(store.read(|r| sign_in::bound_user(r, "local|aaaa")).unwrap(), sign_in::Binding::Unbound);
    assert_eq!(
        store.read(|r| Ok(r.get(Table::Users, &ada)?.unwrap()["tokenIdentifier"].clone())).unwrap(),
        "token|ada"
    );
    for bad in ["token|ada", "auto:", "auto:nobody", "auto:token|", "local:token|x", "auto:evil|x"] {
        assert!(bad.parse::<Rebind>().is_err(), "{bad}");
    }
}

/// A closed workspace database at `dir/name` with one stored file's row and bytes; returns the database,
/// the file's row id and its key.
fn workspace_with_file(dir: &Path, name: &str, bytes: &[u8]) -> (PathBuf, String, String) {
    let db = dir.join(name);
    let store = Store::open(&db, &LIVE_KEY).unwrap();
    let (file, key) = store
        .write(|w| {
            let path = storage::new_path();
            storage::put_bytes(w, &path, bytes)?;
            let file = storage::record_upload(
                w,
                &UploadRecord {
                    path: path.clone(),
                    store: "postgres".into(),
                    key: path.clone(),
                    workspace_id: "ws".into(),
                    owner: "m".into(),
                    size: bytes.len() as u64,
                    sha256: String::new(),
                    content_type: None,
                    grant: None,
                },
            )?;
            Ok((file, path))
        })
        .unwrap();
    drop(store);
    (db, file, key)
}

fn sql(db: &Path, statement: &str, args: impl krnl_store::rusqlite::Params) {
    open_keyed(db, &LIVE_KEY, read_write()).unwrap().execute(statement, args).unwrap();
}

#[test]
fn an_export_or_import_missing_a_listed_files_bytes_is_refused() {
    let dir = scratch("inventory");
    let dir = dir.path();
    let bytes: Vec<u8> = (0..5000).map(|i| (i % 241) as u8).collect();
    let storage_table = Table::Storage.name();
    // A row whose bytes are gone: no bundle is published.
    let (db, _, key) = workspace_with_file(dir, "gone.db", &bytes);
    sql(&db, "delete from fileChunks where id = ?1", [&key]);
    let err = export(&db, &LIVE_KEY, &dir.join("gone.krnl"), ex(None)).unwrap_err();
    assert!(format!("{err:#}").contains("missing a stored file"), "{err:#}");
    assert!(!dir.join("gone.krnl").exists());
    // A row that records more bytes than are there.
    let (db, file, _) = workspace_with_file(dir, "short.db", &bytes);
    sql(&db, &format!("update {storage_table} set doc = json_set(doc, '$.size', 5001) where id = ?1"), [&file]);
    let err = export(&db, &LIVE_KEY, &dir.join("short.krnl"), ex(None)).unwrap_err();
    assert!(format!("{err:#}").contains("5000 bytes, not the 5001"), "{err:#}");
    // A row whose recorded hash the bytes do not match.
    let (db, file, _) = workspace_with_file(dir, "hash.db", &bytes);
    let wrong = hex::encode([7u8; 32]);
    sql(&db, &format!("update {storage_table} set doc = json_set(doc, '$.sha256', ?2) where id = ?1"), [&file, &wrong]);
    let err = export(&db, &LIVE_KEY, &dir.join("hash.krnl"), ex(None)).unwrap_err();
    assert!(format!("{err:#}").contains("do not match the hash"), "{err:#}");

    // A bare database from before bundles, missing a listed file's bytes, is not imported.
    let (db, _, key) = workspace_with_file(dir, "bare.db", &bytes);
    sql(&db, "delete from fileChunks where id = ?1", [&key]);
    let bare = dir.join("bare.krnl");
    fs::File::create(&bare).unwrap();
    vacuum_into(&db, &LIVE_KEY, &bare).unwrap();
    let err = import(&bare, &dir.join("bare-in.db"), &LIVE_KEY, im(None, false)).unwrap_err();
    assert!(format!("{err:#}").contains("missing a stored file"), "{err:#}");
    assert!(!dir.join("bare-in.db").exists() || dir.join("bare-in.db").metadata().unwrap().len() == 0);

    // A bundle whose own list agrees with its chunks but leaves out a file its rows list.
    let (db, _, key) = workspace_with_file(dir, "whole.db", &bytes);
    let bundle = dir.join("whole.krnl");
    export(&db, &LIVE_KEY, &bundle, ex(None)).unwrap();
    let staged = private_file(&dir.join("whole-in.db"), "importing").unwrap();
    let (format, _) = stage(&bundle, &staged, u64::MAX).unwrap();
    sql(&staged, "delete from fileChunks where id = ?1", [&key]);
    sql(&staged, "delete from _snapshotBlobs where key = ?1", [&key]);
    let err = prepare(&staged, &LIVE_KEY, format, &Pointers::None, None, false).unwrap_err();
    assert!(format!("{err:#}").contains("missing a stored file's bytes"), "{err:#}");
    // The bundle as exported imports, its file whole.
    let info = import(&bundle, &dir.join("whole-in.db"), &LIVE_KEY, im(None, false)).unwrap();
    assert_eq!((info.attachments, info.attachment_bytes), (1, 5000));
}

#[test]
fn an_export_onto_the_database_or_a_file_beside_it_is_refused_even_with_force() {
    let dir = scratch("onto-source");
    let dir = dir.path();
    let (db, _) = small_workspace(dir);
    let before = fingerprint(&db, &LIVE_KEY);
    for out in [
        db.clone(),
        dir.join("src.db-wal"),
        dir.join("src.db-shm"),
        dir.join("src.db-journal"),
        dir.join("src.db.fence"),
        dir.join("src.db.krnl-lock"),
        dir.join("src.db.importing"),
        dir.join(".").join("src.db"),
    ] {
        let err = export(&db, &LIVE_KEY, &out, ExportOptions { force: true, ..ex(None) }).unwrap_err();
        assert!(format!("{err:#}").contains("the database being exported"), "{}: {err:#}", out.display());
    }
    // A second name for the database (a hard link) is the database too.
    let link = dir.join("other-name.db");
    fs::hard_link(&db, &link).unwrap();
    let err = export(&db, &LIVE_KEY, &link, ExportOptions { force: true, ..ex(None) }).unwrap_err();
    assert!(format!("{err:#}").contains("the database being exported"), "{err:#}");
    assert_eq!(fingerprint(&db, &LIVE_KEY), before, "the source database changed");
    let aside = dir.join("hard-linked-source.krnl");
    let err = export(&db, &LIVE_KEY, &aside, ex(None)).unwrap_err();
    assert!(format!("{err:#}").contains("multiple hard links"), "{err:#}");
    fs::remove_file(&link).unwrap();
    // The database named through a symbolic link: the files named after the link (its `.krnl-lock`,
    // and an import's `.importing`) and those named after its target are all refused.
    #[cfg(unix)]
    {
        let via = dir.join("via-link.db");
        std::os::unix::fs::symlink(&db, &via).unwrap();
        for out in [
            dir.join("via-link.db"),
            dir.join("via-link.db.krnl-lock"),
            dir.join("via-link.db.importing"),
            dir.join("via-link.db-wal"),
            dir.join("src.db.krnl-lock"),
            dir.join("src.db.importing"),
        ] {
            let err = export(&via, &LIVE_KEY, &out, ExportOptions { force: true, ..ex(None) }).unwrap_err();
            assert!(format!("{err:#}").contains("the database being exported"), "{}: {err:#}", out.display());
        }
        // A link's lock file there already is refused by path too, and kept as it was.
        let lock = dir.join("via-link.db.krnl-lock");
        fs::write(&lock, b"").unwrap();
        assert!(export(&via, &LIVE_KEY, &lock, ExportOptions { force: true, ..ex(None) }).is_err());
        assert_eq!(fs::read(&lock).unwrap(), b"");
    }
    assert_eq!(fingerprint(&db, &LIVE_KEY), before, "the source database changed");
    // Another file still takes a forced export.
    let other = dir.join("elsewhere.krnl");
    fs::write(&other, b"old").unwrap();
    export(&db, &LIVE_KEY, &other, ExportOptions { force: true, ..ex(None) }).unwrap();
}

#[test]
fn staging_never_copies_more_than_an_import_takes() {
    let dir = scratch("bounded");
    let dir = dir.path();
    let (db, bundle) = small_workspace(dir);
    let bare = dir.join("bare.krnl");
    fs::File::create(&bare).unwrap();
    vacuum_into(&db, &LIVE_KEY, &bare).unwrap();
    for input in [&bare, &bundle] {
        let size = input.metadata().unwrap().len();
        let staged = private_file(&dir.join("t.db"), "importing").unwrap();
        let err = stage(input, &staged, size - 1).unwrap_err();
        assert!(format!("{err:#}").contains("--max-import-bytes"), "{err:#}");
        assert!(fs::metadata(&staged).unwrap().len() < size, "staging copied past the limit");
        fs::remove_file(&staged).unwrap();
        // The import refuses it too, and leaves nothing.
        let options = ImportOptions { max_bytes: size - 1, ..im(None, false) };
        assert!(import(input, &dir.join("t.db"), &LIVE_KEY, options).is_err());
        assert!(stage(input, &private_file(&dir.join("u.db"), "importing").unwrap(), size).is_ok());
    }
    assert!(!dir.join("t.db").exists() || dir.join("t.db").metadata().unwrap().len() == 0);
}

/// The files in `dir` an install leaves behind it: rollback copies and sentinels.
fn install_leftovers(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.contains(".replaced-") || n.ends_with(".importing") || n.ends_with(".tmp"))
        .collect();
    names.sort();
    names
}

#[test]
fn a_forced_import_cut_short_at_any_step_leaves_the_old_database_and_no_sentinel() {
    let dir = scratch("cut-short");
    let dir = dir.path();
    let (_, bundle) = small_workspace(dir);
    let target = dir.join("live.db");
    let store = Store::open(&target, &LIVE_KEY).unwrap();
    store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "Live" }))).map(|_| ())).unwrap();
    drop(store);
    let live = fingerprint(&target, &LIVE_KEY);
    for (step, flag) in [("before the rename", &FAIL_INSTALL_RENAME), ("after the rename", &FAIL_INSTALL_SYNC)] {
        flag.with(|f| f.set(true));
        let err = import(&bundle, &target, &LIVE_KEY, im(None, true)).unwrap_err();
        assert!(format!("{err:#}").contains("rolled back"), "{step}: {err:#}");
        assert_eq!(fingerprint(&target, &LIVE_KEY), live, "{step}: the old database is not in place");
        assert!(install_leftovers(dir).is_empty(), "{step}: {:?}", install_leftovers(dir));
        check_interrupted(&target).unwrap();
    }
    // A whole import keeps one rollback copy and no sentinel.
    let info = import(&bundle, &target, &LIVE_KEY, im(None, true)).unwrap();
    let kept = info.replaced.unwrap();
    assert_eq!(fingerprint(&kept, &LIVE_KEY), live);
    assert!(!import_sentinel(&target).exists());
}

#[test]
fn an_import_cut_short_by_a_crash_blocks_the_next_one_and_says_how_to_recover() {
    let dir = scratch("sentinel");
    let dir = dir.path();
    let (_, bundle) = small_workspace(dir);
    let target = dir.join("live.db");
    drop(Store::open(&target, &LIVE_KEY).unwrap());
    // What a crash between the rename and the commit leaves: the sentinel naming the kept copy.
    let kept = dir.join("live.db.replaced-1-abcd");
    fs::copy(&target, &kept).unwrap();
    fs::write(import_sentinel(&target), json!({ "rollback": kept.display().to_string() }).to_string()).unwrap();
    let before = fs::read(&target).unwrap();
    let err = import(&bundle, &target, &LIVE_KEY, im(None, true)).unwrap_err();
    let text = format!("{err:#}");
    assert!(text.contains("was interrupted") && text.contains(&kept.display().to_string()), "{text}");
    assert_eq!(fs::read(&target).unwrap(), before, "an import went ahead over an interrupted one");
    assert!(check_interrupted(&target).is_err());
    // Once the operator settles it, imports go ahead again.
    fs::remove_file(import_sentinel(&target)).unwrap();
    import(&bundle, &target, &LIVE_KEY, im(None, true)).unwrap();
}

#[test]
fn a_hosted_backends_legacy_files_are_carried_only_from_the_bucket_they_are_bound_to() {
    let dir = scratch("legacy-r2");
    let dir = dir.path();
    let s3 = mock_s3();
    let bytes: Vec<u8> = (0..3000).map(|i| (i * 7 % 253) as u8).collect();
    let sha = hex::encode(Sha256::digest(&bytes));
    s3.state.lock().unwrap().objects.insert("hosted/ws/legacy-file".into(), bytes.clone());
    // A row the hosted backend wrote: its bytes are in the bucket, and none are here.
    let legacy = |name: &str, bucket: Option<&str>| {
        let db = dir.join(name);
        let store = Store::open(&db, &LIVE_KEY).unwrap();
        let mut doc = json!({ "store": "r2", "key": "hosted/ws/legacy-file", "size": 3000, "sha256": sha,
            "workspaceId": "ws", "owner": "m" });
        if let Some(bucket) = bucket {
            doc["bucket"] = json!(bucket);
        }
        let id = store.write(|w| w.insert(Table::Storage, crate::functions::fields(doc))).unwrap();
        drop(store);
        (db, id)
    };
    let unbound = S3Client::new(s3.config("hosted"));
    let bound = {
        let mut config = s3.config("hosted");
        config.legacy_bucket = Some(s3.bucket.clone());
        S3Client::new(config)
    };
    let (db, id) = legacy("no-bucket.db", None);
    // Without an object store, or with one the rows are not bound to, nothing is published.
    let err = export(&db, &LIVE_KEY, &dir.join("a.krnl"), ex(None)).unwrap_err();
    assert!(format!("{err:#}").contains("KRNL_S3_LEGACY_BUCKET"), "{err:#}");
    let err =
        export(&db, &LIVE_KEY, &dir.join("a.krnl"), ExportOptions { blobs: Some(&unbound), ..ex(None) }).unwrap_err();
    assert!(format!("{err:#}").contains("KRNL_S3_LEGACY_BUCKET"), "{err:#}");
    assert!(!dir.join("a.krnl").exists());
    // Nor does a row naming this very bucket carry its bytes until the operator binds legacy rows.
    let (own, _) = legacy("own-bucket.db", Some(&s3.bucket));
    let err =
        export(&own, &LIVE_KEY, &dir.join("a.krnl"), ExportOptions { blobs: Some(&unbound), ..ex(None) }).unwrap_err();
    assert!(format!("{err:#}").contains("KRNL_S3_LEGACY_BUCKET"), "{err:#}");
    assert!(!dir.join("a.krnl").exists());
    // A row naming another bucket is refused even when legacy rows are bound.
    let (other, _) = legacy("other-bucket.db", Some("someone-elses"));
    let err =
        export(&other, &LIVE_KEY, &dir.join("b.krnl"), ExportOptions { blobs: Some(&bound), ..ex(None) }).unwrap_err();
    assert!(format!("{err:#}").contains("someone-elses"), "{err:#}");
    // Bound, the bytes come along, checked, and the row points into no bucket from then on.
    let out = dir.join("c.krnl");
    let info = export(&db, &LIVE_KEY, &out, ExportOptions { blobs: Some(&bound), ..ex(None) }).unwrap();
    assert_eq!(info.fetched_bytes, 3000);
    let target = dir.join("home.db");
    import(&out, &target, &LIVE_KEY, im(None, false)).unwrap();
    let store = Store::open(&target, &LIVE_KEY).unwrap();
    let row = store.read(|r| r.get(Table::Storage, &id)).unwrap().unwrap();
    assert_eq!(row["store"], "postgres");
    assert!(row.get("bucket").is_none());
    let got = store.read(|r| storage::read_range(r, "hosted/ws/legacy-file", 3000, 0, 2999)).unwrap();
    assert_eq!(got, bytes);
    drop(store);
    // A bare database still holding such a row is not imported: its bytes are not in it.
    let bare = dir.join("bare.krnl");
    fs::File::create(&bare).unwrap();
    vacuum_into(&db, &LIVE_KEY, &bare).unwrap();
    let err = import(&bare, &dir.join("bare-in.db"), &LIVE_KEY, im(None, false)).unwrap_err();
    assert!(format!("{err:#}").contains("hosted backend's bucket"), "{err:#}");
    // Wrong bytes in the bucket are caught by the row's hash.
    s3.state.lock().unwrap().objects.insert("hosted/ws/legacy-file".into(), vec![0; 3000]);
    let err =
        export(&db, &LIVE_KEY, &dir.join("d.krnl"), ExportOptions { blobs: Some(&bound), ..ex(None) }).unwrap_err();
    assert!(format!("{err:#}").contains("do not match the hash"), "{err:#}");
}

#[test]
fn a_snapshot_whose_parts_are_not_the_width_a_download_reads_is_refused() {
    let dir = scratch("chunk-width");
    let dir = dir.path();
    // The same bytes, size and hash, split at other places than a download reads them.
    let width = crate::storage::ATTACHMENT_CHUNK_BYTES;
    let rechunk = |name: &str, bytes: &[u8], parts: &[usize]| {
        let (db, _, key) = workspace_with_file(dir, name, bytes);
        let bundle = dir.join(format!("{name}.krnl"));
        export(&db, &LIVE_KEY, &bundle, ex(None)).unwrap();
        let staged = private_file(&dir.join(format!("{name}-in.db")), "importing").unwrap();
        let (format, _) = stage(&bundle, &staged, u64::MAX).unwrap();
        sql(&staged, "delete from fileChunks where id = ?1", [&key]);
        let mut at = 0;
        for (n, len) in parts.iter().enumerate() {
            let part = bytes[at..at + len].to_vec();
            sql(
                &staged,
                "insert into fileChunks (id, n, bytes) values (?1, ?2, ?3)",
                krnl_store::rusqlite::params![key, n as i64, part],
            );
            at += len;
        }
        assert_eq!(at, bytes.len());
        prepare(&staged, &LIVE_KEY, format, &Pointers::None, None, false)
    };
    let small: Vec<u8> = (0..5000).map(|i| (i % 241) as u8).collect();
    let err = rechunk("split", &small, &[2500, 2500]).unwrap_err();
    assert!(format!("{err:#}").contains("width"), "{err:#}");
    let large: Vec<u8> = (0..width + 10).map(|i| (i % 239) as u8).collect();
    let err = rechunk("wide", &large, &[width + 10]).unwrap_err();
    assert!(format!("{err:#}").contains("wider"), "{err:#}");
    let err = rechunk("narrow-first", &large, &[width - 1, 11]).unwrap_err();
    assert!(format!("{err:#}").contains("width"), "{err:#}");
    // Split where a download reads them, it is taken.
    rechunk("even", &large, &[width, 10]).unwrap();
}

#[test]
fn portable_capacity_counts_reservations_until_the_export_releases_them() {
    let reserved = AtomicU64::new(0);
    let free = || Some(EXPORT_SCRATCH_HEADROOM + 100);
    let mut first = ScratchReservation { reserved: &reserved, bytes: 0 };
    first.grow(60, free).unwrap();

    let mut second = ScratchReservation { reserved: &reserved, bytes: 0 };
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                assert!(second.grow(60, free).is_err());
                second.grow(40, free).unwrap();
            })
            .join()
            .unwrap();
    });
    assert_eq!(reserved.load(Ordering::Relaxed), 100);
    drop(first);
    second.grow(60, free).unwrap();
    drop(second);
    assert_eq!(reserved.load(Ordering::Relaxed), 0);
    let mut below_floor = ScratchReservation { reserved: &reserved, bytes: 0 };
    assert!(below_floor.grow(0, || Some(EXPORT_SCRATCH_HEADROOM - 1)).is_err());
}
