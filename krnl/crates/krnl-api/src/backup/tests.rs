//! Backups against the mock S3 (storage_s3/tests.rs): made, checked and marked; tried again while the
//! store is down; pruned to the newest few; restored whole; and a damaged one refused.

use krnl_store::test_support::{test_dir, TempDir};
use std::fs;
use std::sync::Arc;
use std::time::Duration;

use krnl_core::Table;
use krnl_store::{rusqlite::params, Store};
use serde_json::json;

use super::*;
use crate::functions::world::World;
use crate::storage;
use crate::storage_s3::tests::{mock_s3, MockS3, Together, NEVER};

const KEY: [u8; 32] = [4; 32];

thread_local! {
    /// The free bytes a restore on this thread sees beside the database, when set.
    pub(crate) static FREE_BYTES: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    /// Files that occupy part of the capacity above until the restore removes them.
    pub(super) static OCCUPIED: std::cell::RefCell<Vec<PathBuf>> = const { std::cell::RefCell::new(Vec::new()) };
    /// Simulate a binary compiled without the pager module.
    pub(super) static MISSING_DBPAGE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Runs once on this thread, in the next backup, after its time is taken and before its copy.
    pub(crate) static BEFORE_COPY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

fn scratch(name: &str) -> TempDir {
    test_dir(&format!("krnl-backup-{name}-"))
}

/// Retries without the real waits.
fn quick(retain: usize) -> BackupConfig {
    BackupConfig { backoff: Duration::from_millis(1), ..BackupConfig::new(Duration::from_secs(3600), retain).unwrap() }
}

fn database(dir: &Path, names: &[&str]) -> PathBuf {
    let db = dir.join("krnl.db");
    let store = Store::open(&db, &KEY).unwrap();
    store
        .write(|w| {
            for name in names {
                w.insert(Table::Users, crate::functions::fields(json!({ "name": name })))?;
            }
            Ok(())
        })
        .unwrap();
    db
}

fn names(db: &Path) -> Vec<String> {
    let store = Store::open(db, &KEY).unwrap();
    let rows: Vec<String> = store
        .read(|r| {
            Ok(r.conn()
                .prepare("select json_extract(doc, '$.name') from users order by 1")?
                .query_map([], |row| row.get(0))?
                .collect::<std::result::Result<_, _>>()?)
        })
        .unwrap_or_default();
    rows
}

fn client(s3: &MockS3) -> S3Client {
    S3Client::new(s3.config("vps/ws"))
}

fn local_attachment(db: &Path, key: &str, bytes: &[u8]) {
    let store = Store::open(db, &KEY).unwrap();
    store
        .write(|w| {
            storage::put_bytes(w, key, bytes)?;
            w.insert(
                Table::Storage,
                crate::functions::fields(json!({
                    "key": key, "size": bytes.len(), "name": "test.txt", "contentType": "text/plain",
                    "sha256": hex::encode(Sha256::digest(bytes)),
                })),
            )?;
            Ok(())
        })
        .unwrap();
}

#[test]
fn the_settings_keep_a_backup_job_sane() {
    assert!(BackupConfig::new(Duration::from_secs(59), 3).is_err());
    assert!(BackupConfig::new(Duration::from_secs(60), 0).is_err());
    let config = BackupConfig::new(Duration::from_secs(600), 3).unwrap();
    assert_eq!(config.window(), Duration::from_secs(2400));
}

#[test]
fn a_backup_is_uploaded_checked_and_marked_under_the_workspace_prefix() {
    let dir = scratch("made");
    let dir = dir.path();
    let db = database(dir, &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let info = backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    assert!(info.object.starts_with("vps/ws/backups/") && info.object.ends_with(V2_SUFFIX), "{info:?}");
    assert_eq!(info.format, 2);
    assert!(info.database_bytes.unwrap() > info.bytes);
    let stored = s3.object(&info.object).unwrap();
    assert_eq!(stored.len() as u64, info.bytes);
    assert!(stored.starts_with(format::MAGIC));
    assert!(!stored.windows(b"SQLite format 3\0".len()).any(|w| w == b"SQLite format 3\0"));
    let marker: BackupInfo = serde_json::from_slice(&s3.object(&format!("{}.ok", info.object)).unwrap()).unwrap();
    assert_eq!(marker, BackupInfo { pruned: 0, ..info.clone() });
    assert_eq!(verified(&client).unwrap(), vec![info.object.clone()]);
    // The staging copy is gone.
    let left: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(left.is_empty());
}

#[test]
fn a_v2_backup_waits_for_a_running_backfill_chunk() {
    let dir = scratch("copy-mid-backfill");
    let db = database(dir.path(), &["Ada"]);
    let store = Store::open(&db, &KEY).unwrap();
    let s3 = mock_s3();
    let client = client(&s3);
    let chunk = snapshot::try_backfill_lock(store.path()).unwrap().unwrap();
    let (ready, wait) = std::sync::mpsc::channel();
    let info = std::thread::scope(|scope| {
        let backup = scope.spawn(|| {
            snapshot::COPY_WAITING_FOR_BACKFILL.with(|signal| signal.set(Some(ready)));
            backup_to(&db, &KEY, &client, &quick(3))
        });
        let reached = wait.recv_timeout(Duration::from_secs(10));
        let offline_refused = snapshot::copy_lock(store.path(), true).is_err();
        let written = store.write(|w| {
            w.insert(Table::Users, crate::functions::fields(json!({ "name": "Grace" })))?;
            Ok(())
        });
        drop(chunk);
        reached.unwrap();
        assert!(offline_refused);
        written.unwrap();
        backup.join().unwrap().unwrap()
    });
    assert_eq!(info.format, 2);
    let restored = dir.path().join("restored.db");
    assert_eq!(restore_latest(&client, &restored, &KEY, false).unwrap().object, info.object);
    assert_eq!(names(&restored), ["Ada", "Grace"]);
}

#[test]
fn a_changed_multipart_upload_does_not_get_a_marker_or_prune_the_last_complete_backup() {
    let dir = scratch("changed-multipart");
    let db = database(dir.path(), &["Ada"]);
    let s3 = mock_s3();
    let mut config = s3.config("vps/ws");
    config.multipart_threshold = 256;
    config.part_bytes = 256;
    let client = S3Client::new(config);
    let older = legacy_backup(&db, &client, &s3, "19691231T235959000Z-00000000");
    s3.state.lock().unwrap().corrupt_completion = true;
    let keep_one = BackupConfig { attempts: 1, ..quick(1) };
    let err = backup_at(&db, &KEY, &client, &keep_one, jiff::Timestamp::UNIX_EPOCH).unwrap_err();
    assert!(format!("{err:#}").contains("does not match its hash"), "{err:#}");
    assert!(s3.log().iter().any(|request| request.starts_with("POST ") && request.contains("?uploadId=")));
    let uploaded = s3.keys().into_iter().find(|object| object.ends_with(V2_SUFFIX)).unwrap();
    assert!(s3.object(&format!("{uploaded}{MARKER}")).is_none());
    assert_eq!(verified(&client).unwrap(), vec![older.object.clone()]);
    let destination = scratch("changed-multipart-restore");
    let target = destination.path().join("krnl.db");
    assert_eq!(restore_latest(&client, &target, &KEY, false).unwrap().object, older.object);
    assert_eq!(names(&target), vec!["Ada"]);
}

#[test]
fn a_store_that_is_down_for_a_moment_is_tried_again_and_one_that_stays_down_gets_no_marker() {
    let dir = scratch("retry");
    let dir = dir.path();
    let db = database(dir, &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    s3.state.lock().unwrap().fail_next = 2;
    let info = backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    assert!(s3.object(&format!("{}.ok", info.object)).is_some());
    // Down for longer than every try: no marker, so no backup anyone will count or restore.
    s3.state.lock().unwrap().fail_next = 1000;
    let err = backup_to(&db, &KEY, &client, &quick(3)).unwrap_err();
    assert!(format!("{err:#}").contains("failed 4 times"), "{err:#}");
    s3.state.lock().unwrap().fail_next = 0;
    assert_eq!(verified(&client).unwrap(), vec![info.object]);
}

#[test]
fn only_the_newest_backups_are_kept() {
    let dir = scratch("prune");
    let dir = dir.path();
    let db = database(dir, &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    // An upload that never got its marker, older than everything after it: pruned with the old ones.
    let stray = "vps/ws/backups/20000101T000000000Z-00000000.krnl-db".to_owned();
    client.put(&stray, Bytes::from_static(b"half a backup")).unwrap();
    let cutoff = jiff::Timestamp::now();
    let oldest = legacy_backup(&db, &client, &s3, "20000101T000000001Z-00000000");
    let mut made = vec![oldest];
    for second in 0..4 {
        let at = cutoff.checked_add(jiff::SignedDuration::from_secs(second)).unwrap();
        made.push(backup_at(&db, &KEY, &client, &quick(2), at).unwrap());
    }
    assert_eq!(made.iter().map(|m| m.pruned).sum::<usize>(), 3);
    let kept = verified(&client).unwrap();
    assert_eq!(kept, vec![made[4].object.clone(), made[3].object.clone()]);
    let mut keys = s3.keys();
    keys.retain(|k| k.starts_with("vps/ws/backups/"));
    let mut want: Vec<String> = kept.iter().flat_map(|k| [k.clone(), format!("{k}.ok")]).collect();
    want.sort();
    assert_eq!(keys, want, "an old backup, marker or stray upload was left");
    // Another workspace's backups in the same bucket are not this one's to prune.
    let other = S3Client::new(s3.config("vps/other"));
    backup_to(&db, &KEY, &other, &quick(1)).unwrap();
    backup_to(&db, &KEY, &client, &quick(2)).unwrap();
    assert_eq!(verified(&other).unwrap().len(), 1);
}

#[test]
fn pruning_asks_for_each_kept_marker_once_and_for_none_before_there_is_anything_to_delete() {
    let dir = scratch("prune-requests");
    let db = database(dir.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let (mut asked, mut seen) = (Vec::new(), 0);
    for second in 0..5 {
        backup_at(&db, &KEY, &client, &quick(3), jiff::Timestamp::from_second(second).unwrap()).unwrap();
        let log = s3.log().split_off(seen);
        seen += log.len();
        // The next page of a listing is asked for by a name, which may be a marker's.
        let marker = |line: &str| line.contains(".krnl-db.zenc.ok") && !line.contains("list-type");
        let of_markers = |method: &str| log.iter().filter(|line| line.starts_with(method) && marker(line)).count();
        asked.push((of_markers("HEAD"), of_markers("GET"), of_markers("DELETE")));
    }
    assert_eq!(asked, [(0, 0, 0), (0, 0, 0), (0, 3, 0), (0, 3, 1), (0, 3, 1)]);
}

#[test]
fn overlapping_workspace_prefixes_keep_separate_backup_sets() {
    let root = scratch("overlapping-prefixes");
    let parent = root.path().join("parent");
    let child = root.path().join("child");
    fs::create_dir(&parent).unwrap();
    fs::create_dir(&child).unwrap();
    let parent_db = database(&parent, &["Parent"]);
    let child_db = database(&child, &["Child"]);
    let s3 = mock_s3();
    let parent = S3Client::new(s3.config("ws1"));
    let child = S3Client::new(s3.config("ws1/backups/ws1x"));
    let first = jiff::Timestamp::UNIX_EPOCH;
    let second = jiff::Timestamp::from_second(1).unwrap();
    let child_backup = backup_at(&child_db, &KEY, &child, &quick(2), first).unwrap();
    let child_newer = backup_at(&child_db, &KEY, &child, &quick(2), second).unwrap();
    let parent_backup = backup_at(&parent_db, &KEY, &parent, &quick(1), first).unwrap();
    let parent_newer = backup_at(&parent_db, &KEY, &parent, &quick(1), second).unwrap();
    assert_eq!(verified(&parent).unwrap(), vec![parent_newer.object.clone()]);
    assert_eq!(verified(&child).unwrap(), vec![child_newer.object.clone(), child_backup.object]);
    assert!(s3.object(&parent_backup.object).is_none());
    assert!(s3.object(&format!("{}{}", child_newer.object, MARKER)).is_some());
    let fresh = root.path().join("restored.db");
    assert_eq!(restore_latest(&parent, &fresh, &KEY, false).unwrap().object, parent_newer.object);
    assert_eq!(names(&fresh), vec!["Parent"]);
}

#[test]
fn the_newest_backup_restores_whole_and_a_damaged_one_is_refused() {
    let dir = scratch("restore");
    let dir = dir.path();
    let db = database(dir, &["Ada", "Bob"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let info = backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    // Onto a new machine.
    let restore_new_dir = scratch("restore-new");
    let fresh = restore_new_dir.path().join("data").join("krnl.db");
    let got = restore_latest(&client, &fresh, &KEY, false).unwrap();
    assert_eq!(got.object, info.object);
    assert_eq!(names(&fresh), vec!["Ada", "Bob"]);
    // Over a database with data: only with force, and the old one is kept.
    let restore_over_dir = scratch("restore-over");
    let busy = database(restore_over_dir.path(), &["Zed"]);
    let refused = restore_latest(&client, &busy, &KEY, false).unwrap_err();
    assert!(refused.to_string().contains("--force"), "{refused:#}");
    restore_latest(&client, &busy, &KEY, true).unwrap();
    assert_eq!(names(&busy), vec!["Ada", "Bob"]);
    // Damaged in the bucket: refused by its hash, and the database there is as it was.
    let restore_damaged_dir = scratch("restore-damaged");
    let target = database(restore_damaged_dir.path(), &["Kept"]);
    {
        let mut mock = s3.state.lock().unwrap();
        let bytes = mock.objects.get_mut(&info.object).unwrap();
        let at = bytes.len() / 2;
        bytes[at] ^= 1;
    }
    let err = restore_latest(&client, &target, &KEY, true).unwrap_err();
    assert!(format!("{err:#}").contains("hash"), "{err:#}");
    assert_eq!(names(&target), vec!["Kept"]);
    // Under another key: refused before anything is replaced.
    s3.state.lock().unwrap().objects.clear();
    backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    let err = restore_latest(&client, &target, &[5; 32], true).unwrap_err();
    assert!(format!("{err:#}").contains("backup authentication failed"), "{err:#}");
    assert_eq!(names(&target), vec!["Kept"]);
}

/// Publish exactly the v1 SQLCipher file and marker that older builds wrote.
fn legacy_backup(db: &Path, client: &S3Client, s3: &MockS3, name: &str) -> BackupInfo {
    let legacy = PrivateFile::new(db, "legacy-test").unwrap();
    snapshot::vacuum_into(db, &KEY, &legacy.0).unwrap();
    let checked = snapshot::check(&legacy.0, &KEY).unwrap();
    let object = format!("{}{name}{V1_SUFFIX}", backups_prefix(client));
    let marker = json!({
        "object": object,
        "bytes": checked.bytes,
        "sha256": checked.sha256,
        "userVersion": checked.user_version,
        "createdAt": 0
    });
    let mut mock = s3.state.lock().unwrap();
    mock.objects.insert(format!("{object}{MARKER}"), serde_json::to_vec(&marker).unwrap());
    mock.objects.insert(object, fs::read(&legacy.0).unwrap());
    serde_json::from_value(marker).unwrap()
}

#[test]
fn legacy_backups_still_restore() {
    let source = scratch("legacy");
    let db = database(source.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let info = legacy_backup(&db, &client, &s3, "20000101T000000001Z-00000000");
    s3.state.lock().unwrap().ignore_range = true;
    let dest = source.path().join("restored.db");
    assert_eq!(restore_latest(&client, &dest, &KEY, false).unwrap(), info);
    assert_eq!(info.format, 1);
    assert_eq!(names(&dest), vec!["Ada"]);
}

#[test]
fn restore_without_the_pager_refuses_v2_before_downloading_or_falling_back() {
    let dir = scratch("missing-pager");
    let db = database(dir.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let legacy = legacy_backup(&db, &client, &s3, "19691231T235959000Z-00000000");
    backup_at(&db, &KEY, &client, &quick(2), jiff::Timestamp::UNIX_EPOCH).unwrap();
    let before_restore = s3.log().len();
    let target = dir.path().join("restored.db");
    MISSING_DBPAGE.set(true);
    let auto = restore_latest(&client, &target, &KEY, false);
    MISSING_DBPAGE.set(false);
    let err = auto.unwrap_err();
    assert!(format!("{err:#}").contains("SQLITE_ENABLE_DBPAGE_VTAB"), "{err:#}");
    assert!(!target.exists());
    let list = format!("GET /{}?", s3.bucket);
    assert!(s3.log()[before_restore..].iter().all(|entry| entry.starts_with(&list) && entry.contains("list-type=2")));
    let options = RestoreOptions { backup: Some(legacy.object.clone()), ..RestoreOptions::default() };
    MISSING_DBPAGE.set(true);
    let chosen = restore(&client, &target, &KEY, &options);
    MISSING_DBPAGE.set(false);
    assert_eq!(chosen.unwrap().object, legacy.object);
    assert_eq!(names(&target), vec!["Ada"]);
}

#[test]
fn a_store_that_ignores_range_streams_the_full_v2_backup_once() {
    let source = scratch("full-response");
    let db = database(source.path(), &["Ada"]);
    {
        let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
        conn.execute_batch(
            "create table fixture (payload blob);
             with recursive rows(n) as (values(1) union all select n+1 from rows where n<10)
             insert into fixture select randomblob(1048576) from rows;",
        )
        .unwrap();
    }
    let s3 = mock_s3();
    let client = client(&s3);
    let older = legacy_backup(&db, &client, &s3, "20000101T000000001Z-00000000");
    s3.state.lock().unwrap().ignore_range = true;
    let info = backup_to(&db, &KEY, &client, &quick(1)).unwrap();
    assert!(info.bytes > TRANSFER_BYTES);
    let before_restore = s3.log().len();
    let dest = source.path().join("restored.db");
    assert_eq!(restore_latest(&client, &dest, &KEY, false).unwrap().object, info.object);
    assert!(s3.object(&older.object).is_none());
    let get = format!("GET /{}/{}", s3.bucket, info.object);
    assert_eq!(s3.log()[before_restore..].iter().filter(|entry| **entry == get).count(), 1);
    assert_eq!(names(&dest), vec!["Ada"]);
}

fn publish_object(s3: &MockS3, mut info: BackupInfo, bytes: Vec<u8>) {
    info.bytes = bytes.len() as u64;
    info.sha256 = hex::encode(Sha256::digest(&bytes));
    let mut mock = s3.state.lock().unwrap();
    mock.objects.insert(format!("{}{MARKER}", info.object), serde_json::to_vec(&info).unwrap());
    mock.objects.insert(info.object, bytes);
}

fn frame_offsets(bytes: &[u8]) -> Vec<usize> {
    let mut offsets = vec![format::HEADER];
    while *offsets.last().unwrap() < bytes.len() {
        let offset = *offsets.last().unwrap();
        let length = u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
        offsets.push(offset + 4 + length);
    }
    assert_eq!(offsets.last(), Some(&bytes.len()));
    offsets
}

#[test]
fn the_test_build_supports_sqlite_dbpage() {
    check_dbpage().unwrap();
    Connection::open_in_memory().unwrap().prepare("select data from sqlite_dbpage").unwrap();
}

#[test]
fn bundled_sqlcipher_includes_the_wal_reset_fix() {
    let conn = krnl_store::open_sqlite(Path::new(":memory:"), OpenFlags::default()).unwrap();
    let cipher: String = conn.query_row("pragma cipher_version", [], |row| row.get(0)).unwrap();
    let version: Vec<u32> = cipher.split_whitespace().next().unwrap().split('.').map(|n| n.parse().unwrap()).collect();
    assert!(version.as_slice() >= [4, 14, 0].as_slice(), "SQLCipher {cipher}");
    assert!(krnl_store::rusqlite::version_number() >= 3_051_003);
}

/// RUSTSEC-2026-0459 (CVE-2026-119375): SQLite before 3.54.0 can hand back uninitialised page cache memory
/// when it opens a database with a `-wal` file of another page size. The store opens its own files, but a
/// restore or a move opens files from elsewhere.
#[test]
fn bundled_sqlcipher_has_the_sqlite_wal_page_size_fix() {
    let version = krnl_store::rusqlite::version_number();
    assert!(version >= 3_054_000, "SQLite {}", krnl_store::rusqlite::version());
}

#[test]
fn the_path_based_producer_refuses_a_newer_schema_without_pruning() {
    let dir = scratch("newer-schema");
    let db = database(dir.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let cfg = quick(1);
    let older = backup_at(&db, &KEY, &client, &cfg, jiff::Timestamp::UNIX_EPOCH).unwrap();
    let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
    let before = s3.keys();
    let requests = s3.log();
    for (sql, detail) in [
        ("pragma user_version = 1001", "schema 1001"),
        ("pragma user_version = 1000; insert into migrations values ('future/new-schema', 0)", "future/new-schema"),
    ] {
        conn.execute_batch(sql).unwrap();
        let err = backup_to(&db, &KEY, &client, &cfg).unwrap_err();
        let reason = format!("{err:#}");
        assert!(reason.contains(krnl_store::WRITTEN_BY_NEWER) && reason.contains(detail), "{reason}");
        assert_eq!(s3.log(), requests);
        assert_eq!(s3.keys(), before);
    }
    let restored = dir.path().join("restored.db");
    assert_eq!(restore_latest(&client, &restored, &KEY, false).unwrap().object, older.object);
    assert_eq!(names(&restored), vec!["Ada"]);
}

#[test]
fn v2_refuses_tampering_even_with_a_matching_marker() {
    let source = scratch("tamper");
    let db = database(source.path(), &["Ada"]);
    {
        let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
        conn.execute_batch(
            "create table extra (id integer primary key, data blob); insert into extra values (51, zeroblob(3145728));",
        )
        .unwrap();
    }
    let s3 = mock_s3();
    let client = client(&s3);
    let info = backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    let bytes = s3.object(&info.object).unwrap();
    let offsets = frame_offsets(&bytes);
    let (first, second, third) = (offsets[0], offsets[1], offsets[2]);
    let footer = offsets[offsets.len() - 2];
    let last_data = offsets[offsets.len() - 3];
    let mut flipped = bytes.clone();
    flipped[second + 5] ^= 1;
    let mut appended = bytes.clone();
    appended.push(0);
    let reordered = [&bytes[..first], &bytes[second..third], &bytes[first..second], &bytes[third..]].concat();
    let duplicated = [&bytes[..second], &bytes[first..second], &bytes[third..]].concat();
    let another = backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    let other_bytes = s3.object(&another.object).unwrap();
    let other_offsets = frame_offsets(&other_bytes);
    let spliced = [&bytes[..first], &other_bytes[other_offsets[0]..other_offsets[1]], &bytes[second..]].concat();
    let target = source.path().join("existing.db");
    {
        let store = Store::open(&target, &KEY).unwrap();
        store.write(|w| w.insert(Table::Users, crate::functions::fields(json!({"name": "Kept"})))).unwrap();
    }
    let untouched = fs::read(&target).unwrap();
    let refuse = |client: &S3Client, object: String, case: &str, reason: &str| {
        let options = RestoreOptions { force: true, backup: Some(object), ..Default::default() };
        let err = restore(client, &target, &KEY, &options).unwrap_err();
        assert!(format!("{err:#}").contains(reason), "{case}: {err:#}");
        assert_eq!(fs::read(&target).unwrap(), untouched, "{case}");
        snapshot::check_interrupted(&target).unwrap();
        assert!(fs::read_dir(source.path()).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")));
    };
    for (case, content, reason) in [
        ("flipped frame", flipped, "authentication failed"),
        ("truncated footer", bytes[..bytes.len() - 1].to_vec(), "cut short"),
        ("missing footer", bytes[..footer].to_vec(), "cut short"),
        ("missing last data frame", bytes[..last_data].to_vec(), "cut short"),
        ("appended byte", appended, "extra bytes"),
        ("reordered frames", reordered, "authentication failed"),
        ("duplicated frame", duplicated, "authentication failed"),
        ("spliced frame", spliced, "authentication failed"),
    ] {
        publish_object(&s3, info.clone(), content);
        refuse(&client, info.object.clone(), case, reason);
    }
    // Recompute both public size fields after removing the last chunk. The size in the header is authenticated.
    let mut shortened = [&bytes[..last_data], &bytes[footer..]].concat();
    let mut changed_size = info.clone();
    let database_bytes = ((offsets.len() - 3) * format::CHUNK) as u64;
    shortened[40..format::HEADER].copy_from_slice(&database_bytes.to_be_bytes());
    changed_size.database_bytes = Some(database_bytes);
    publish_object(&s3, changed_size, shortened);
    refuse(&client, info.object.clone(), "rewritten database length", "authentication failed");

    let other_bucket = mock_s3();
    assert_ne!(other_bucket.bucket, s3.bucket);
    publish_object(&other_bucket, info.clone(), bytes.clone());
    refuse(&self::client(&other_bucket), info.object.clone(), "wrong bucket", "authentication failed");

    let other = S3Client::new(s3.config("vps/other"));
    let mut moved = info;
    moved.object = moved.object.replacen(&backups_prefix(&client), &backups_prefix(&other), 1);
    let moved_object = moved.object.clone();
    publish_object(&s3, moved, bytes);
    refuse(&other, moved_object, "wrong workspace prefix", "authentication failed");
    assert_eq!(names(&target), vec!["Kept"]);
}

#[test]
fn restore_requires_the_header_marker_and_suffix_to_agree() {
    let source = scratch("format-mismatch");
    let db = database(source.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let legacy = legacy_backup(&db, &client, &s3, "20000101T000000001Z-00000000");
    let modern = backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    let legacy_bytes = s3.object(&legacy.object).unwrap();
    let modern_bytes = s3.object(&modern.object).unwrap();
    let legacy_marker = BackupInfo { object: modern.object.clone(), format: 1, database_bytes: None, ..modern.clone() };
    let legacy_suffix = BackupInfo { object: legacy.object, ..modern.clone() };
    let dest = source.path().join("refused.db");
    for (info, bytes) in [(legacy_marker, modern_bytes.clone()), (legacy_suffix, modern_bytes), (modern, legacy_bytes)]
    {
        let options = RestoreOptions { backup: Some(info.object.clone()), ..Default::default() };
        publish_object(&s3, info, bytes);
        let err = restore(&client, &dest, &KEY, &options).unwrap_err();
        assert!(format!("{err:#}").contains("the backup header and format disagree"), "{err:#}");
        assert!(!dest.exists());
        snapshot::check_interrupted(&dest).unwrap();
    }
}

#[test]
fn a_copy_reads_each_page_of_a_small_database_once() {
    let dir = scratch("one-read");
    let db = database(dir.path(), &["Ada"]);
    // More than a maintenance connection usually holds in memory, with an index, so that the check goes over it twice.
    snapshot::open_keyed(&db, &KEY, snapshot::read_write())
        .unwrap()
        .execute_batch(
            "create table filler (id integer primary key, body blob);
             insert into filler (body) with recursive n(i) as (select 1 union all select i + 1 from n where i < 4000)
             select randomblob(3000) from n;
             create index filler_body on filler (substr(body, 1, 8));",
        )
        .unwrap();
    let source = pages::Source::open(&db, &KEY).unwrap();
    let pages = source.bytes / 4096;
    assert!(pages * 4096 > 10 * 1024 * 1024);
    let read = source.pages_read();
    let mut in_all = 0;
    source
        .stream(|_| {
            in_all = read();
            Ok(())
        })
        .unwrap();
    assert!((pages..pages + 16).contains(&in_all), "{in_all} reads of {pages} pages");
}

#[test]
fn staging_repairs_a_stale_database_size_before_committing_the_header() {
    let dir = scratch("stale-header");
    let db = database(dir.path(), &["Ada"]);
    let source = pages::Source::open(&db, &KEY).unwrap();
    let expected_bytes = source.bytes;
    let staged = PrivateFile::new(&db, "stale-header").unwrap();
    let mut first = true;
    pages::stage(&staged.0, &KEY, |consume| {
        source.stream(|chunk| {
            if !std::mem::take(&mut first) {
                return consume(chunk);
            }
            let mut chunk = chunk.to_vec();
            // SQLite ignores this size while the file change counter and version-valid-for differ.
            chunk[24..28].copy_from_slice(&2u32.to_be_bytes());
            chunk[28..32].copy_from_slice(&1u32.to_be_bytes());
            chunk[92..96].copy_from_slice(&1u32.to_be_bytes());
            consume(&chunk)
        })
    })
    .unwrap();
    assert_eq!(snapshot::check(&staged.0, &KEY).unwrap().bytes, expected_bytes);
    assert_eq!(names(&staged.0), vec!["Ada"]);
}

#[test]
fn staging_rejects_invalid_header_versions_and_reserve_size_before_writing_pages() {
    let dir = scratch("invalid-header");
    let db = database(dir.path(), &["Ada"]);
    for (offset, value, reason) in
        [(18, 3, "file format versions"), (19, 0, "file format versions"), (20, 48, "SQLCipher reserve size")]
    {
        let source = pages::Source::open(&db, &KEY).unwrap();
        let staged = PrivateFile::new(&db, "invalid-header").unwrap();
        let err = pages::stage(&staged.0, &KEY, |consume| {
            source.stream(|chunk| {
                let mut chunk = chunk.to_vec();
                chunk[offset] = value;
                consume(&chunk)
            })
        })
        .unwrap_err();
        assert!(format!("{err:#}").contains(reason), "{err:#}");
        assert_eq!(staged.0.metadata().unwrap().len(), 0);
    }
}

#[test]
fn a_workspace_with_a_different_reserve_cannot_displace_a_restorable_backup() {
    use krnl_store::rusqlite::ffi;

    let dir = scratch("reserve-mismatch");
    let good = database(dir.path(), &["Kept"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let first = jiff::Timestamp::UNIX_EPOCH;
    let older = backup_at(&good, &KEY, &client, &quick(1), first).unwrap();
    let extended = dir.path().join("extended-reserve.db");
    {
        let conn = Connection::open(&extended).unwrap();
        conn.execute_batch(&format!("pragma key = \"x'{}'\"", hex::encode(KEY))).unwrap();
        let mut reserve = 96i32;
        // The open connection and the input/output int stay alive for the file-control call.
        let result = unsafe {
            ffi::sqlite3_file_control(
                conn.handle(),
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_RESERVE_BYTES,
                std::ptr::from_mut(&mut reserve).cast(),
            )
        };
        assert_eq!(result, ffi::SQLITE_OK);
        conn.execute_batch("create table fixture (value text); insert into fixture values ('readable');").unwrap();
    }
    drop(Store::open(&extended, &KEY).unwrap());
    let conn = snapshot::open_keyed(&extended, &KEY, snapshot::read_write()).unwrap();
    let reserve = conn
        .query_row("select data from sqlite_dbpage where pgno = 1", [], |row| Ok(row.get_ref(0)?.as_blob()?[20]))
        .unwrap();
    assert_eq!(reserve, 96);
    let later = jiff::Timestamp::from_second(1).unwrap();
    let err = backup_at(&extended, &KEY, &client, &quick(1), later).unwrap_err();
    assert!(format!("{err:#}").contains("different SQLCipher reserve size (96 bytes"), "{err:#}");
    assert_eq!(verified(&client).unwrap(), vec![older.object.clone()]);
    assert_eq!(s3.keys().len(), 2, "the incompatible backup was uploaded");
    let fresh = dir.path().join("restored.db");
    assert_eq!(restore_latest(&client, &fresh, &KEY, false).unwrap().object, older.object);
    assert_eq!(names(&fresh), vec!["Kept"]);
}

#[test]
fn a_writer_and_passive_checkpoint_between_chunks_preserve_the_pinned_snapshot() {
    let dir = scratch("wal-scan");
    let db = database(dir.path(), &["Ada"]);
    let writer = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
    writer
        .execute_batch(
            "pragma journal_mode = wal; pragma wal_autocheckpoint = 0;
             create table records (note text, payload blob);
             insert into records values ('before', zeroblob(3145728));",
        )
        .unwrap();
    let source = pages::Source::open(&db, &KEY).unwrap();
    assert!(source.bytes > format::CHUNK as u64);
    let staged = PrivateFile::new(&db, "wal-scan").unwrap();
    let mut chunks = 0;
    pages::stage(&staged.0, &KEY, |consume| {
        source.stream(|chunk| {
            consume(chunk)?;
            chunks += 1;
            if chunks == 1 {
                writer.execute("update records set note = 'after', payload = zeroblob(4194304)", [])?;
                let (log, copied): (i64, i64) =
                    writer.query_row("pragma wal_checkpoint(passive)", [], |r| Ok((r.get(1)?, r.get(2)?)))?;
                assert!(copied > 0 && copied < log, "checkpoint copied {copied} of {log} frames");
            }
            Ok(())
        })
    })
    .unwrap();
    assert!(chunks > 1);
    snapshot::check(&staged.0, &KEY).unwrap();
    let staged = snapshot::open_keyed(&staged.0, &KEY, snapshot::read_write()).unwrap();
    let record = |conn: &Connection| {
        conn.query_row("select note, length(payload) from records", [], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .unwrap()
    };
    assert_eq!(record(&staged), ("before".into(), 3145728));
    assert_eq!(record(&writer), ("after".into(), 4194304));
}

#[test]
fn v2_keeps_page_identity_and_committed_wal_rows_when_pages_spill() {
    let source = scratch("physical");
    let db = database(source.path(), &["Ada"]);
    let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
    conn.execute_batch(
        "pragma journal_mode = wal; pragma wal_autocheckpoint = 0;
         create table records (value text, payload blob);
         insert into records(rowid, value, payload) values (916, 'wal data', zeroblob(12582912));",
    )
    .unwrap();
    let mut wal = db.as_os_str().to_owned();
    wal.push("-wal");
    assert!(Path::new(&wal).metadata().unwrap().len() > 0);
    let s3 = mock_s3();
    let client = client(&s3);
    let info = backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    assert!(info.database_bytes.unwrap() > 8 * format::CHUNK as u64);
    let dest = source.path().join("restored.db");
    restore_latest(&client, &dest, &KEY, false).unwrap();
    let restored = snapshot::open_keyed(&dest, &KEY, snapshot::read_write()).unwrap();
    assert_eq!(
        restored
            .query_row("select rowid, length(payload) from records where value='wal data'", [], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })
            .unwrap(),
        (916, 12582912)
    );
    let mut check = restored.prepare("pragma cipher_integrity_check").unwrap();
    let failures: Vec<String> = check.query_map([], |row| row.get(0)).unwrap().collect::<Result<_, _>>().unwrap();
    assert!(failures.is_empty(), "{failures:?}");
}

#[test]
fn a_backup_with_a_valid_hash_and_a_corrupt_index_is_refused_before_install() {
    let source = scratch("corrupt-index");
    let db = database(source.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let mut info = legacy_backup(&db, &client, &s3, "20000101T000000001Z-00000000");
    let damaged = source.path().join("damaged.db");
    fs::write(&damaged, &s3.state.lock().unwrap().objects[&info.object]).unwrap();
    {
        let conn = snapshot::open_keyed(&damaged, &KEY, snapshot::read_write()).unwrap();
        conn.execute_batch(
            "create table fixture (a, b);
             insert into fixture values ('in the index', 'missing from the index');
             create index fixture_index on fixture(a);
             pragma writable_schema = on;
             update sqlite_schema set sql = 'create index fixture_index on fixture(b)' where name = 'fixture_index';",
        )
        .unwrap();
    }
    // The database opens with its key and only a full check detects the mismatched index.
    let conn = snapshot::open_keyed(&damaged, &KEY, snapshot::read_write()).unwrap();
    let quick: String = conn.query_row("pragma quick_check", [], |row| row.get(0)).unwrap();
    assert_eq!(quick, "ok");
    drop(conn);
    let bytes = fs::read(damaged).unwrap();
    info.bytes = bytes.len() as u64;
    info.sha256 = hex::encode(Sha256::digest(&bytes));
    {
        let mut mock = s3.state.lock().unwrap();
        mock.objects.insert(format!("{}{MARKER}", info.object), serde_json::to_vec(&info).unwrap());
        mock.objects.insert(info.object, bytes);
    }
    let destination = scratch("keep-live");
    let target = database(destination.path(), &["Kept"]);
    let before = fs::read(&target).unwrap();
    let err = restore_latest(&client, &target, &KEY, true).unwrap_err();
    assert!(format!("{err:#}").contains("fails integrity_check"), "{err:#}");
    assert_eq!(fs::read(&target).unwrap(), before);
    assert_eq!(names(&target), vec!["Kept"]);
    snapshot::check_interrupted(&target).unwrap();
}

#[test]
fn an_empty_backup_with_a_matching_marker_cannot_replace_a_workspace() {
    let s3 = mock_s3();
    let client = client(&s3);
    let object = format!("{}20000101T000000001Z-00000000.krnl-db", backups_prefix(&client));
    let info = BackupInfo {
        object: object.clone(),
        format: 1,
        database_bytes: None,
        bytes: 0,
        sha256: hex::encode(Sha256::digest([])),
        user_version: 1000,
        created_at: 0,
        recovery_checks: 0,
        pruned: 0,
        changes: None,
    };
    {
        let mut mock = s3.state.lock().unwrap();
        mock.objects.insert(format!("{object}{MARKER}"), serde_json::to_vec(&info).unwrap());
        mock.objects.insert(object, Vec::new());
    }
    let destination = scratch("empty-target");
    let target = database(destination.path(), &["Kept"]);
    let err = restore_latest(&client, &target, &KEY, true).unwrap_err();
    assert!(format!("{err:#}").contains("opens without a key"), "{err:#}");
    assert_eq!(names(&target), vec!["Kept"]);
}

#[test]
fn failure_after_the_rename_rolls_back_a_fresh_or_forced_restore() {
    let source = scratch("rollback-source");
    let db = database(source.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    backup_to(&db, &KEY, &client, &quick(3)).unwrap();
    for force in [false, true] {
        let destination = scratch("rollback-target");
        let target = if force { database(destination.path(), &["Kept"]) } else { destination.path().join("krnl.db") };
        snapshot::tests::FAIL_INSTALL_SYNC.with(|f| f.set(true));
        let err = restore_latest(&client, &target, &KEY, force).unwrap_err();
        assert!(format!("{err:#}").contains("rolled back"), "{err:#}");
        if force {
            assert_eq!(names(&target), vec!["Kept"]);
        } else {
            assert!(!target.exists());
        }
        snapshot::check_interrupted(&target).unwrap();
        assert!(fs::read_dir(destination.path())
            .unwrap()
            .all(|entry| matches!(entry.unwrap().file_name().to_str(), Some("krnl.db" | "krnl.db.krnl-lock"))));
    }
}

#[test]
fn a_hosted_core_backs_up_only_with_an_object_store_and_its_key() {
    let w = crate::functions::world::World::new("backup-app");
    let s3 = mock_s3();
    assert!(w.app.install_backups(quick(2)).is_err());
    w.app.install_blob_store(s3.config("app/ws"));
    assert!(w.app.install_backups(quick(2)).is_err(), "backups without the database key");
    assert!(backup_once(&w.app, &quick(2)).is_err());
    w.app.install_maintenance([6; 32]).unwrap();
    w.app.install_backups(quick(2)).unwrap();
    // Made while the core has its database open and is writing to it.
    w.put(
        Table::Docs,
        json!({ "workspaceId": w.ws, "title": "Backed up", "markdown": "", "createdBy": w.me,
        "updatedBy": w.me, "updatedAt": crate::functions::now_ms(), "archived": false }),
    );
    let app: &Arc<crate::App> = &w.app;
    let info = backup_once(app, &quick(2)).unwrap();
    assert!(info.object.starts_with("app/ws/backups/"));
    let app_restore_dir = scratch("app-restore");
    let restored = app_restore_dir.path().join("krnl.db");
    restore_latest(&S3Client::new(s3.config("app/ws")), &restored, &[6; 32], false).unwrap();
    let store = Store::open(&restored, &[6; 32]).unwrap();
    let titles: Vec<String> = store
        .read(|r| {
            Ok(r.conn()
                .prepare("select json_extract(doc, '$.title') from docs")?
                .query_map([], |row| row.get(0))?
                .collect::<std::result::Result<_, _>>()?)
        })
        .unwrap();
    assert!(titles.contains(&"Backed up".to_owned()), "{titles:?}");
}

fn scheduled_workspace(name: &str) -> (World, MockS3) {
    let w = World::new(name);
    let s3 = mock_s3();
    w.app.install_blob_store(s3.config("vps/ws"));
    w.app.install_maintenance([6; 32]).unwrap();
    (w, s3)
}

fn first_backup_workspace() -> (World, MockS3, FirstBackup) {
    let (w, s3) = scheduled_workspace("first-verified");
    w.app.install_backups(quick(2)).unwrap();
    let first = first_verified(&w.app, || Ok(())).unwrap();
    (w, s3, first)
}

#[test]
fn first_verified_backup_reuses_the_cached_receipt_after_reading_the_object() {
    let (w, s3, first) = first_backup_workspace();
    let before = s3.log().len();
    let repeated = first_verified(&w.app, || Ok(())).unwrap();
    assert_eq!(repeated.reference, first.reference);
    assert_eq!(repeated.created_at, first.created_at);
    let log = s3.log();
    assert!(log[before..].iter().any(|request| request == &format!("GET /{}/{}", s3.bucket, first.reference)));
    assert!(log[before..].iter().all(|request| !request.starts_with("PUT ")));
}

#[test]
fn first_verified_backup_revalidates_a_receipt_written_without_local_checksum() {
    let (w, s3, first) = first_backup_workspace();
    w.app
        .store
        .write(|w| {
            w.conn().execute(
                "UPDATE meta SET value = json_remove(value, '$.verification') WHERE key = ?1",
                [FIRST_VERIFIED],
            )?;
            Ok(())
        })
        .unwrap();

    assert_eq!(first_verified(&w.app, || Ok(())).unwrap().reference, first.reference);
    assert_eq!(s3.log().iter().filter(|request| request.starts_with("PUT ")).count(), 2);

    // A rewritten marker can match damaged bytes without authenticating the archive.
    let client = w.app.blobs.get().unwrap();
    let mut info = read_marker(client, &first.reference).unwrap();
    {
        let mut mock = s3.state.lock().unwrap();
        let backup = mock.objects.get_mut(&first.reference).unwrap();
        backup[0] ^= 1;
        info.sha256 = hex::encode(Sha256::digest(backup));
        mock.objects.insert(format!("{}{MARKER}", first.reference), serde_json::to_vec(&info).unwrap());
    }
    assert_ne!(first_verified(&w.app, || Ok(())).unwrap().reference, first.reference);
}

#[test]
fn first_verified_backup_replaces_a_missing_or_damaged_object() {
    for damage in ["missing", "size", "hash"] {
        let (w, s3, first) = first_backup_workspace();
        let client = w.app.blobs.get().unwrap();
        match damage {
            "missing" => client.delete(&first.reference).unwrap(),
            "size" => {
                s3.state.lock().unwrap().objects.get_mut(&first.reference).unwrap().pop().unwrap();
            }
            "hash" => s3.state.lock().unwrap().objects.get_mut(&first.reference).unwrap()[0] ^= 1,
            _ => unreachable!(),
        }

        let replacement = first_verified(&w.app, || Ok(())).unwrap();
        assert_ne!(replacement.reference, first.reference, "{damage}");
        let info = read_marker(client, &replacement.reference).unwrap();
        let stored = s3.object(&replacement.reference).unwrap();
        assert_eq!(info.bytes, stored.len() as u64);
        assert_eq!(info.sha256, hex::encode(Sha256::digest(&stored)));
        assert_eq!(info.created_at, replacement.created_at);
        assert_eq!(first_verified(&w.app, || Ok(())).unwrap().reference, replacement.reference);
    }
}

#[test]
fn first_verified_backup_fails_closed_on_a_transient_store_error() {
    let (w, s3, first) = first_backup_workspace();
    let keys = s3.keys();
    let before = s3.log().len();
    s3.state.lock().unwrap().fail_head_once = Some(first.reference.clone());
    let error = first_verified(&w.app, || Ok(())).err().unwrap();
    assert!(error.to_string().contains("503"), "{error:#}");
    assert_eq!(s3.keys(), keys);
    assert!(s3.log()[before..].iter().all(|request| !request.starts_with("PUT ")));
    assert_eq!(first_verified(&w.app, || Ok(())).unwrap().reference, first.reference);
}

#[test]
fn scheduled_backups_skip_unchanged_data_and_see_writes_from_jobs_and_offload() {
    let (w, s3) = scheduled_workspace("backup-changes");
    let conn = snapshot::open_keyed(w.app.store.path(), &[6; 32], snapshot::read_write()).unwrap();
    conn.execute_batch(crate::storage::REMOTE_TABLES).unwrap();
    let config = quick(3);
    let mut backups = ScheduledBackups::default();
    let now = Instant::now();
    assert!(backups.tick(&w.app, &config, now).unwrap().is_some());
    let requests = s3.log();
    w.app.store.write(|_| Ok(())).unwrap();
    assert!(backups.tick(&w.app, &config, now + config.interval).unwrap().is_none());
    assert_eq!(s3.log(), requests);

    w.put(Table::Users, json!({ "name": "Ada" }));
    assert!(backups.tick(&w.app, &config, now + config.interval * 2).unwrap().is_some());

    let job = w
        .app
        .store
        .write(|tx| Ok(crate::scheduler::run_at(tx, 0.0, "schedulerTest:count", json!({ "key": "backed-up-job" }))?))
        .unwrap();
    assert!(backups.tick(&w.app, &config, now + config.interval * 3).unwrap().is_some());
    crate::scheduler::run_due(&w.app, 1.0).unwrap();
    assert_eq!(
        w.app.store.read(|r| Ok(r.get(Table::ScheduledFunctions, &job)?.unwrap()["state"]["kind"].clone())).unwrap(),
        "success"
    );
    assert!(backups.tick(&w.app, &config, now + config.interval * 4).unwrap().is_some());

    client(&s3).put("vps/ws/k", Bytes::from_static(b"abc")).unwrap();
    conn.execute("insert into blobObjects values ('k', ?1, 'vps/ws/k', 3, 'x', 0)", [&s3.bucket]).unwrap();
    snapshot::checkpoint_checked(&conn).unwrap();
    assert!(backups.tick(&w.app, &config, now + config.interval * 5).unwrap().is_some());
    assert!(backups.tick(&w.app, &config, now + config.interval * 6).unwrap().is_none());
}

#[test]
fn a_backup_holds_everything_until_the_last_check_that_found_no_change() {
    let (w, s3) = scheduled_workspace("backup-held");
    let config = quick(3);
    let mut backups = ScheduledBackups::default();
    let now = Instant::now();
    w.app.pinned_now_ms.set(5_000_000.0).unwrap();
    assert_eq!(w.app.backed_up_at.load(Ordering::Relaxed), 0);
    assert!(backups.tick(&w.app, &config, now).unwrap().is_some());
    assert_eq!(w.app.backed_up_at.swap(0, Ordering::Relaxed), 5_000);
    assert!(backups.tick(&w.app, &config, now + config.interval).unwrap().is_none());
    assert_eq!(
        w.app.backed_up_at.swap(0, Ordering::Relaxed),
        5_000,
        "nothing changed, so the last copy still holds it"
    );

    // Uploaded, but it does not read back as it was sent.
    w.put(Table::Users, json!({ "name": "Ada" }));
    s3.state.lock().unwrap().wrong_range = true;
    assert!(backups.tick(&w.app, &config, now + config.interval * 2).is_err());
    assert_eq!(w.app.backed_up_at.load(Ordering::Relaxed), 0);
}

#[test]
fn a_failed_scheduled_upload_is_retried_on_the_next_tick() {
    let (w, s3) = scheduled_workspace("backup-failed-upload");
    let config = quick(3);
    let mut backups = ScheduledBackups::default();
    let now = Instant::now();
    let first = backups.tick(&w.app, &config, now).unwrap().unwrap();
    w.put(Table::Users, json!({ "name": "Ada" }));
    s3.state.lock().unwrap().fail_next = 1000;
    assert!(backups.tick(&w.app, &config, now + config.interval).is_err());
    s3.state.lock().unwrap().fail_next = 0;
    assert_eq!(verified(&client(&s3)).unwrap(), vec![first.object]);
    assert!(backups.tick(&w.app, &config, now + config.interval * 2).unwrap().is_some());
    assert!(backups.tick(&w.app, &config, now + config.interval * 3).unwrap().is_none());
}

#[test]
fn a_bucket_that_refuses_deletes_still_records_the_backup_and_does_not_upload_it_again() {
    let (w, s3) = scheduled_workspace("backup-refused-prune");
    let config = quick(1);
    let mut backups = ScheduledBackups::default();
    let now = Instant::now();
    let first = backups.tick(&w.app, &config, now).unwrap().unwrap();
    w.put(Table::Users, json!({ "name": "Ada" }));
    s3.state.lock().unwrap().refuse_deletes = true;
    // Written and marked, so it counts, though the older one could not be pruned.
    let second = backups.tick(&w.app, &config, now + config.interval).unwrap().unwrap();
    assert_eq!(second.pruned, 0);
    assert_eq!(verified(&client(&s3)).unwrap(), vec![second.object.clone(), first.object]);
    // Nothing changed since: no third full copy.
    assert!(backups.tick(&w.app, &config, now + config.interval * 2).unwrap().is_none());
    s3.state.lock().unwrap().refuse_deletes = false;
    w.put(Table::Users, json!({ "name": "Grace" }));
    let third = backups.tick(&w.app, &config, now + config.interval * 3).unwrap().unwrap();
    assert_eq!(verified(&client(&s3)).unwrap(), vec![third.object]);
}

#[test]
fn a_scheduled_backup_is_due_after_a_day_or_a_restart() {
    let (w, _) = scheduled_workspace("backup-age");
    let config = quick(3);
    let mut backups = ScheduledBackups::default();
    let now = Instant::now();
    assert!(backups.tick(&w.app, &config, now).unwrap().is_some());
    assert!(backups.tick(&w.app, &config, now + MAX_BACKUP_AGE - config.interval).unwrap().is_none());
    // The next look would come too late.
    let almost = now + MAX_BACKUP_AGE - config.interval + Duration::from_secs(1);
    assert!(backups.tick(&w.app, &config, almost).unwrap().is_some());
    drop(backups);
    let mut restarted = ScheduledBackups::default();
    let after_restart = now + MAX_BACKUP_AGE + config.interval;
    assert!(restarted.tick(&w.app, &config, after_restart).unwrap().is_some());
    assert!(restarted.tick(&w.app, &config, after_restart + config.interval).unwrap().is_none());
}

#[test]
fn a_write_after_sampling_the_version_is_seen_at_the_next_tick() {
    let (w, _) = scheduled_workspace("backup-racing-write");
    let config = quick(3);
    let mut backups = ScheduledBackups::default();
    let now = Instant::now();
    let app = w.app.clone();
    BEFORE_COPY.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move || {
            app.store.write(|tx| tx.insert(Table::Users, crate::functions::fields(json!({ "name": "Ada" })))).unwrap();
        }));
    });
    assert!(backups.tick(&w.app, &config, now).unwrap().is_some());
    assert!(backups.tick(&w.app, &config, now + config.interval).unwrap().is_some());
    assert!(backups.tick(&w.app, &config, now + config.interval * 2).unwrap().is_none());
}

/// Two verified backups of one database: the older with Ada alone, the newer with Bob added.
fn two_backups(dir: &Path, s3: &MockS3) -> (PathBuf, S3Client, BackupInfo, BackupInfo) {
    let db = database(dir, &["Ada"]);
    let client = client(s3);
    let older = backup_to(&db, &KEY, &client, &quick(5)).unwrap();
    std::thread::sleep(Duration::from_millis(5));
    {
        let store = Store::open(&db, &KEY).unwrap();
        store
            .write(|w| w.insert(Table::Users, crate::functions::fields(json!({ "name": "Bob" }))).map(|_| ()))
            .unwrap();
    }
    let newer = backup_to(&db, &KEY, &client, &quick(5)).unwrap();
    assert_eq!(verified(&client).unwrap(), vec![newer.object.clone(), older.object.clone()]);
    (db, client, older, newer)
}

/// One unreadable marker among the newest backups (a stray upload, a half-written marker) is not
/// a recovery point. It no longer fails every backup after it, and the older backups are pruned.
#[test]
fn a_damaged_marker_does_not_stop_pruning_or_fail_the_backup() {
    let dir = scratch("bad-marker");
    let db = database(dir.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let older = backup_to(&db, &KEY, &client, &quick(1)).unwrap();
    let stray = format!("{}29991231T235959999Z-0123456789abcdef{V2_SUFFIX}", backups_prefix(&client));
    {
        let mut mock = s3.state.lock().unwrap();
        mock.objects.insert(stray.clone(), b"not a backup".to_vec());
        mock.objects.insert(format!("{stray}{MARKER}"), b"not a marker".to_vec());
    }
    let newer = backup_to(&db, &KEY, &client, &quick(1)).unwrap();
    assert_eq!(newer.pruned, 1);
    assert!(s3.object(&older.object).is_none());
    assert_eq!(verified(&client).unwrap(), vec![stray, newer.object]);
}

#[test]
fn a_damaged_newest_backup_is_passed_over_for_the_newest_that_is_whole() {
    let s3 = mock_s3();
    let fallback_dir = scratch("fallback");
    let (_, client, older, newer) = two_backups(fallback_dir.path(), &s3);
    // The newest is cut short in the bucket: its size there is not its marker's.
    s3.state.lock().unwrap().objects.get_mut(&newer.object).unwrap().truncate(4096);
    let fallback_new_dir = scratch("fallback-new");
    let fresh = fallback_new_dir.path().join("krnl.db");
    let got = restore_latest(&client, &fresh, &KEY, false).unwrap();
    assert_eq!(got.object, older.object);
    assert_eq!(names(&fresh), vec!["Ada"]);
    // Every backup damaged: nothing is restored, and each one's reason is said.
    let mut mock = s3.state.lock().unwrap();
    mock.objects.get_mut(&older.object).unwrap()[1000] ^= 1;
    drop(mock);
    let fallback_none_dir = scratch("fallback-none");
    let target = database(fallback_none_dir.path(), &["Kept"]);
    let err = restore_latest(&client, &target, &KEY, true).unwrap_err();
    let text = format!("{err:#}");
    assert!(text.contains(&newer.object) && text.contains(&older.object), "{text}");
    assert!(text.contains("bytes of the backup, not the") && text.contains("does not match its hash"), "{text}");
    assert_eq!(names(&target), vec!["Kept"]);
}

/// A store that fails to answer once about the newest backup says nothing about that backup: the
/// restore stops rather than bring back the older one, and run again it restores the newest.
#[test]
fn a_store_error_on_the_newest_backup_stops_the_restore_instead_of_taking_an_older_one() {
    let s3 = mock_s3();
    let dir = scratch("store-error");
    let (_, client, _older, newer) = two_backups(dir.path(), &s3);
    let fresh_dir = scratch("store-error-new");
    let fresh = fresh_dir.path().join("krnl.db");
    s3.state.lock().unwrap().fail_head_once = Some(newer.object.clone());
    let err = restore_latest(&client, &fresh, &KEY, false).unwrap_err();
    let text = format!("{err:#}");
    assert!(text.contains("503") && text.contains("no older backup was tried"), "{text}");
    assert!(!fresh.exists() || fresh.metadata().unwrap().len() == 0);
    assert_eq!(restore_latest(&client, &fresh, &KEY, false).unwrap().object, newer.object);
    assert_eq!(names(&fresh), vec!["Ada", "Bob"]);
}

#[test]
fn a_store_error_on_an_attachment_of_the_newest_backup_stops_the_restore() {
    let dir = scratch("attachment-store-error");
    let dir = dir.path();
    let s3 = mock_s3();
    let db = database(dir, &["Ada"]);
    let client = client(&s3);
    let config = BackupConfig { attempts: 1, ..quick(2) };
    backup_at(&db, &KEY, &client, &config, jiff::Timestamp::UNIX_EPOCH).unwrap();
    let attachment = "vps/ws/k";
    client.put(attachment, Bytes::from_static(b"abc")).unwrap();
    {
        let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
        conn.execute_batch(crate::storage::REMOTE_TABLES).unwrap();
        conn.execute("insert into blobObjects values ('k', ?1, ?2, 3, 'x', 0)", [&s3.bucket, attachment]).unwrap();
    }
    let newer = backup_at(&db, &KEY, &client, &config, jiff::Timestamp::from_second(1).unwrap()).unwrap();
    // The newest backup is whole, but the store does not answer once while its stored file is checked.
    s3.state.lock().unwrap().fail_head_once = Some(attachment.into());
    let fresh_dir = scratch("attachment-store-error-new");
    let fresh = fresh_dir.path().join("krnl.db");
    let err = restore_latest(&client, &fresh, &KEY, false).unwrap_err();
    let text = format!("{err:#}");
    assert!(text.contains("no older backup was tried"), "{text}");
    assert!(!fresh.exists() || fresh.metadata().unwrap().len() == 0);
    assert_eq!(restore_latest(&client, &fresh, &KEY, false).unwrap().object, newer.object);
}

#[test]
fn a_missing_or_short_attachment_cannot_displace_the_last_complete_backup() {
    let dir = scratch("gone-object");
    let dir = dir.path();
    let s3 = mock_s3();
    let db = database(dir, &["Ada"]);
    let client = client(&s3);
    let config = BackupConfig { attempts: 1, ..quick(1) };
    let older = backup_at(&db, &KEY, &client, &config, jiff::Timestamp::UNIX_EPOCH).unwrap();
    let later = jiff::Timestamp::from_second(1).unwrap();
    let attachment = "vps/ws/k";
    {
        let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
        conn.execute_batch(crate::storage::REMOTE_TABLES).unwrap();
        conn.execute("insert into blobObjects values ('k', ?1, ?2, 3, 'x', 0)", [&s3.bucket, attachment]).unwrap();
    }
    let before = s3.keys();
    let err = backup_at(&db, &KEY, &client, &config, later).unwrap_err();
    assert!(format!("{err:#}").contains("no longer holds"), "{err:#}");
    assert_eq!(s3.keys(), before);
    client.put(attachment, Bytes::from_static(b"ab")).unwrap();
    let before = s3.keys();
    let err = backup_at(&db, &KEY, &client, &config, later).unwrap_err();
    assert!(format!("{err:#}").contains("holds at another size"), "{err:#}");
    assert_eq!(s3.keys(), before);
    let gone_object_new_dir = scratch("gone-object-new");
    let fresh = gone_object_new_dir.path().join("krnl.db");
    assert_eq!(restore_latest(&client, &fresh, &KEY, false).unwrap().object, older.object);
    client.put(attachment, Bytes::from_static(b"abc")).unwrap();
    let newer = backup_at(&db, &KEY, &client, &config, later).unwrap();
    assert_eq!(newer.pruned, 1);
    let gone_object_again_dir = scratch("gone-object-again");
    let again = gone_object_again_dir.path().join("krnl.db");
    assert_eq!(restore_latest(&client, &again, &KEY, false).unwrap().object, newer.object);
}

#[test]
fn invalid_local_chunk_layouts_cannot_displace_a_readable_attachment() {
    let dir = scratch("local-chunks");
    let db = database(dir.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let bytes = vec![42; 5000];
    let key = "complete";
    local_attachment(&db, key, &bytes);
    let cfg = BackupConfig { attempts: 1, ..quick(1) };
    let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
    // A partially uploaded file without a completed storage row need not be downloadable.
    conn.execute("insert into fileChunks values ('uploading', 7, x'01')", []).unwrap();
    let older = backup_at(&db, &KEY, &client, &cfg, jiff::Timestamp::UNIX_EPOCH).unwrap();
    let later = jiff::Timestamp::from_second(1).unwrap();
    let before = s3.keys();
    for (first, second, reason) in [(0, 1, "part of another width"), (0, 2, "missing a part")] {
        conn.execute("delete from fileChunks where id = ?1", [key]).unwrap();
        conn.execute("insert into fileChunks values (?1, ?2, ?3)", params![key, first, &bytes[..2500]]).unwrap();
        conn.execute("insert into fileChunks values (?1, ?2, ?3)", params![key, second, &bytes[2500..]]).unwrap();
        let err = backup_at(&db, &KEY, &client, &cfg, later).unwrap_err();
        assert!(format!("{err:#}").contains(reason), "{err:#}");
        assert_eq!(s3.keys(), before);
    }
    drop(conn);
    let legacy = legacy_backup(&db, &client, &s3, "19700101T000002000Z-00000000");
    let restored = dir.path().join("restored.db");
    let explicit = RestoreOptions { backup: Some(legacy.object), ..RestoreOptions::default() };
    let err = restore(&client, &restored, &KEY, &explicit).unwrap_err();
    assert!(format!("{err:#}").contains("missing a part"), "{err:#}");
    assert_eq!(restore_latest(&client, &restored, &KEY, false).unwrap().object, older.object);
    let store = Store::open(&restored, &KEY).unwrap();
    let got = store.read(|r| storage::read_range(r, key, bytes.len() as u64, 0, bytes.len() as u64 - 1)).unwrap();
    assert_eq!(got, bytes);
}

#[test]
fn remote_verification_releases_the_wal_reader_and_retries_one_object_at_a_time() {
    let dir = scratch("remote-checkpoint");
    let db = database(dir.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let first = "vps/ws/first";
    let second = "vps/ws/second";
    let digest = hex::encode(Sha256::digest(b"abc"));
    {
        let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
        conn.execute_batch(storage::REMOTE_TABLES).unwrap();
        for (key, object) in [("first", first), ("second", second)] {
            conn.execute(
                "insert into blobObjects values (?1, ?2, ?3, 3, ?4, 0)",
                params![key, s3.bucket, object, digest],
            )
            .unwrap();
            client.put(object, Bytes::from_static(b"abc")).unwrap();
        }
    }
    let checkpoint = Arc::new(Mutex::new(None));
    {
        let mut mock = s3.state.lock().unwrap();
        mock.fail_head_once = Some(second.into());
        let (db, checkpoint) = (db.clone(), checkpoint.clone());
        mock.before_head = Some(Box::new(move || {
            let can_backfill = snapshot::try_backfill_lock(&db).unwrap().is_some();
            let writer = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
            writer.execute_batch("create table written_during_remote_check (n integer)").unwrap();
            let frames: (i64, i64) =
                writer.query_row("pragma wal_checkpoint(PASSIVE)", [], |r| Ok((r.get(1)?, r.get(2)?))).unwrap();
            *checkpoint.lock().unwrap() = Some((can_backfill, frames));
        }));
    }
    let config = BackupConfig { attempts: 2, ..quick(1) };
    backup_at(&db, &KEY, &client, &config, jiff::Timestamp::UNIX_EPOCH).unwrap();
    let (can_backfill, (wal, folded)) = checkpoint.lock().unwrap().unwrap();
    assert!(can_backfill, "backup held the copy lock during remote verification");
    assert!(wal > 0);
    assert_eq!(wal, folded, "backup reader stopped the WAL checkpoint");
    let requests = s3.log();
    for (key, count) in [(first, 1), (second, 2)] {
        let head = format!("HEAD /{}/{key}", s3.bucket);
        assert_eq!(requests.iter().filter(|request| **request == head).count(), count);
    }
    let restored = dir.path().join("restored.db");
    restore_latest(&client, &restored, &KEY, false).unwrap();
    let conn = snapshot::open_keyed(&restored, &KEY, snapshot::read_write()).unwrap();
    let changed: bool = conn
        .query_row("select exists (select 1 from sqlite_schema where name = 'written_during_remote_check')", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert!(!changed);
}

#[test]
fn old_markers_do_not_count_as_checked_recovery_points() {
    let dir = scratch("unchecked-markers");
    let db = database(dir.path(), &["Ada"]);
    let s3 = mock_s3();
    let client = client(&s3);
    let oldest = legacy_backup(&db, &client, &s3, "19691231T235959000Z-00000000");
    let unchecked = backup_at(&db, &KEY, &client, &quick(2), jiff::Timestamp::UNIX_EPOCH).unwrap();
    // The previous writer could mark an object without checking local attachment layout.
    let marker_key = format!("{}{MARKER}", unchecked.object);
    let mut marker: serde_json::Value = serde_json::from_slice(&s3.object(&marker_key).unwrap()).unwrap();
    marker.as_object_mut().unwrap().remove("recoveryChecks");
    marker["recoveryChecked"] = json!(true);
    client.put(&marker_key, Bytes::from(serde_json::to_vec(&marker).unwrap())).unwrap();
    let first = backup_at(&db, &KEY, &client, &quick(2), jiff::Timestamp::from_second(1).unwrap()).unwrap();
    assert_eq!(first.pruned, 0);
    assert_eq!(verified(&client).unwrap(), vec![first.object.clone(), unchecked.object, oldest.object]);
    let second = backup_at(&db, &KEY, &client, &quick(2), jiff::Timestamp::from_second(2).unwrap()).unwrap();
    assert_eq!(second.pruned, 2);
    assert_eq!(verified(&client).unwrap(), vec![second.object, first.object]);
}

#[test]
fn a_chosen_backup_is_restored_or_refused_and_none_larger_than_allowed_is_downloaded() {
    let s3 = mock_s3();
    let chosen_dir = scratch("chosen");
    let (_, client, older, newer) = two_backups(chosen_dir.path(), &s3);
    // The older one, by its key, over the newer's database.
    let chosen_new_dir = scratch("chosen-new");
    let fresh = chosen_new_dir.path().join("krnl.db");
    let options = RestoreOptions { backup: Some(older.object.clone()), ..RestoreOptions::default() };
    assert_eq!(restore(&client, &fresh, &KEY, &options).unwrap().object, older.object);
    assert_eq!(names(&fresh), vec!["Ada"]);
    // A key that is no verified backup here is refused, and nothing is touched.
    let chosen_unknown_dir = scratch("chosen-unknown");
    let target = database(chosen_unknown_dir.path(), &["Kept"]);
    for wrong in ["vps/ws/backups/nope.krnl-db".to_owned(), format!("{}.ok", newer.object), "other/x".to_owned()] {
        let options = RestoreOptions { force: true, backup: Some(wrong.clone()), ..RestoreOptions::default() };
        let err = restore(&client, &target, &KEY, &options).unwrap_err();
        assert!(format!("{err:#}").contains("not a verified backup"), "{wrong}: {err:#}");
    }
    // A chosen backup that fails its checks is not swapped for another.
    s3.state.lock().unwrap().objects.get_mut(&newer.object).unwrap()[1000] ^= 1;
    let options = RestoreOptions { force: true, backup: Some(newer.object.clone()), ..RestoreOptions::default() };
    assert!(restore(&client, &target, &KEY, &options).is_err());
    assert_eq!(names(&target), vec!["Kept"]);
    // Larger than a restore takes: refused before a byte is written.
    let chosen_small_dir = scratch("chosen-small");
    let small = chosen_small_dir.path().join("krnl.db");
    let options = RestoreOptions { max_bytes: older.bytes - 1, ..RestoreOptions::default() };
    let err = restore(&client, &small, &KEY, &options).unwrap_err();
    assert!(format!("{err:#}").contains("--max-import-bytes"), "{err:#}");
    assert!(!small.exists() || small.metadata().unwrap().len() == 0);
    let staged: Vec<_> = fs::read_dir(small.parent().unwrap())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(staged.is_empty(), "a refused restore left its download behind");
}

#[test]
fn the_offloader_is_told_of_a_backup_in_progress_and_lists_again_after_one() {
    let gc = BackupGc::default();
    let mut listings = 0;
    // Cached oldest = 10: delete at 5 is allowed (10 > 5), delete at 15 is withheld (10 <= 15).
    assert!(gc.allow_delete(5, || {
        listings += 1;
        Ok(Some(10))
    }));
    // Within the TTL the listing stands without calling list() again.
    assert!(!gc.allow_delete(15, || {
        listings += 1;
        Ok(Some(99))
    }));
    assert_eq!(listings, 1);
    // While a backup that started at 50 is running, deletes at >= 50 are withheld without listing,
    // and the prior cached listing was cleared immediately when the backup began.
    gc.began(50);
    assert!(!gc.allow_delete(50, || {
        listings += 1;
        Ok(None)
    }));
    assert_eq!(listings, 1);
    // A listing that races with a backup ending is never cached or trusted.
    assert!(!gc.allow_delete(5, || {
        listings += 1;
        gc.ended();
        Ok(None)
    }));
    assert_eq!(listings, 2);
    // After ended(), the next delete lists fresh; a failed listing withholds deletion and is not cached.
    assert!(!gc.allow_delete(5, || {
        listings += 1;
        anyhow::bail!("down")
    }));
    assert!(gc.allow_delete(5, || {
        listings += 1;
        Ok(None)
    }));
    assert_eq!(listings, 4);
}

#[test]
fn a_forced_restore_counts_the_database_it_replaces_in_the_room_it_needs() {
    let dir = scratch("restore-room");
    let dir = dir.path();
    for d in ["source", "dest"] {
        fs::create_dir_all(dir.join(d)).unwrap();
    }
    let s3 = mock_s3();
    let client = client(&s3);
    let source = database(&dir.join("source"), &["Backed up"]);
    let info = backup_to(&source, &KEY, &client, &quick(3)).unwrap();
    // A live database at the destination, larger than the room left over after the download alone.
    let db = database(&dir.join("dest"), &["Live"]);
    let live_size = db.metadata().unwrap().len();
    assert!(live_size > 0);
    let need = restore_need(info.database_bytes.unwrap(), 0) + info.bytes;
    // Room for the download but not for a copy of the database replaced: refused, nothing changed.
    FREE_BYTES.with(|f| f.set(Some(need + live_size / 2)));
    let options = RestoreOptions { force: true, ..RestoreOptions::default() };
    let err = restore(&client, &db, &KEY, &options).unwrap_err();
    assert!(format!("{err:#}").contains("bytes free"), "{err:#}");
    assert_eq!(names(&db), vec!["Live".to_owned()]);
    // An empty destination needs no such room.
    let empty = dir.join("empty").join("krnl.db");
    restore(&client, &empty, &KEY, &RestoreOptions::default()).unwrap();
    assert_eq!(names(&empty), vec!["Backed up".to_owned()]);
    // With the room, the forced restore goes ahead.
    FREE_BYTES.with(|f| f.set(Some(need + live_size)));
    restore(&client, &db, &KEY, &options).unwrap();
    assert_eq!(names(&db), vec!["Backed up".to_owned()]);
    FREE_BYTES.with(|f| f.set(None));
}

/// The restore drill of docs/fly.md, end to end against the mock S3: a machine on a fresh volume
/// refuses to start, the newest backup is restored onto it, and then it starts with the data back.
#[test]
fn the_restore_drill_brings_the_newest_backup_back_onto_a_fresh_volume() {
    let s3 = mock_s3();
    let old_dir = scratch("drill-old");
    let (_, client, _, newest) = two_backups(old_dir.path(), &s3);
    let fresh_dir = scratch("drill-fresh");
    let fresh = fresh_dir.path().join("data").join("krnl.db");
    let refused = crate::hosted::check_new_workspace(&fresh, true, false).unwrap_err();
    assert!(refused.to_string().contains("backup restore"), "{refused:#}");
    // `serve --restore` keeps the lock in the store it starts with.
    fs::create_dir_all(fresh.parent().unwrap()).unwrap();
    let lock = krnl_store::DbLock::take(&fresh).unwrap();
    let (got, store) = restore_locked(&client, lock, &fresh, &KEY, &RestoreOptions::default(), true, None).unwrap();
    assert_eq!(got.object, newest.object);
    assert!(store.records_legacy_ops());
    assert!(krnl_store::DbLock::take(&fresh).is_err());
    crate::hosted::check_new_workspace(&fresh, true, false).unwrap();
    drop(store);
    assert_eq!(names(&fresh), vec!["Ada", "Bob"]);
}

#[test]
fn restore_for_serving_keeps_legacy_history_pending_until_the_worker_runs() {
    let s3 = mock_s3();
    let client = client(&s3);
    let home = scratch("defer-history-source");
    let source = home.path().join("krnl.db");
    let store = Store::open_with_legacy_ops(&source, &KEY).unwrap();
    let issue = store.write(|w| w.insert(Table::Issues, Default::default())).unwrap();
    store.write(|w| w.delete(Table::Issues, &issue)).unwrap();
    drop(store);
    crate::hosted::confirm_workspace_single_writer(&source, &KEY).unwrap();
    let lock = krnl_store::DbLock::take(&source).unwrap();
    drop(Store::open_for_serving(lock, &source, &KEY, true).unwrap());
    backup_to(&source, &KEY, &client, &quick(3)).unwrap();

    let dest = scratch("defer-history-target");
    let db = dest.path().join("krnl.db");
    let lock = krnl_store::DbLock::take(&db).unwrap();
    let (_, store) = restore_locked(&client, lock, &db, &KEY, &RestoreOptions::default(), true, None).unwrap();
    assert!(store.legacy_history_pending().unwrap());
    assert!(store.read(|r| r.tombstoned(&issue)).unwrap());
    assert!(store.backfill_legacy_history_batch().unwrap());
    assert!(!store.legacy_history_pending().unwrap());
    assert!(store.read(|r| r.tombstoned(&issue)).unwrap());
}

#[cfg(unix)]
#[test]
fn hosted_export_rejects_same_filesystem_with_or_without_configured_scratch() {
    let dir = scratch("same-export-filesystem");
    let db = dir.path().join("workspace.db");
    std::fs::File::create(&db).unwrap();
    for scratch in [None, Some(dir.path().to_owned())] {
        let error = export_scratch(&db, scratch.clone(), true).unwrap_err();
        assert!(error.to_string().contains("separate filesystem"));
        assert!(export_scratch(&db, scratch, false).is_ok());
    }
}

#[test]
fn bring_in_reclaims_interrupted_download_and_decode_before_reserving_space() {
    let dir = scratch("restore-retry");
    let s3 = mock_s3();
    let client = client(&s3);
    let source = database(dir.path(), &["Original"]);
    let info = backup_to(&source, &KEY, &client, &quick(3)).unwrap();
    let db = dir.path().join("empty.db");
    let lock = krnl_store::DbLock::take(&db).unwrap();
    let scratch = RestoreScratch::take(&lock).unwrap();
    let encoded = snapshot::private_file(&scratch.marker, "backup-read").unwrap();
    let staged = snapshot::private_file(&scratch.marker, "restoring").unwrap();
    let schema = snapshot::private_file(&staged, "schema").unwrap();
    let schema_lock = snapshot::sibling(&schema, ".krnl-lock");
    drop(krnl_store::DbLock::take(&schema).unwrap());
    assert!(schema_lock.exists());
    drop(scratch);
    drop(lock);
    let journal = snapshot::sibling(&staged, "-wal");
    for path in [&encoded, &staged, &journal] {
        fs::write(path, [1; 1024]).unwrap();
    }
    let other = snapshot::private_file(&source, "restoring").unwrap();
    let keep = dir.path().join(".empty.db.restoring-not-a-nonce.tmp");
    fs::write(&keep, b"unrelated").unwrap();
    // The destination has exactly one restore's capacity after reclaiming abandoned files.
    let need = restore_need(info.database_bytes.unwrap(), 0) + info.bytes;
    FREE_BYTES.with(|f| f.set(Some(need)));
    OCCUPIED.with_borrow_mut(|paths| paths.extend([encoded.clone(), staged.clone(), journal.clone()]));
    assert_eq!(free_bytes(dir.path()), Some(need - 3072));
    restore_latest(&client, &db, &KEY, false).unwrap();
    OCCUPIED.with_borrow_mut(Vec::clear);
    FREE_BYTES.with(|f| f.set(None));
    assert!(!encoded.exists() && !staged.exists() && !journal.exists());
    assert!(!schema.exists() && !schema_lock.exists());
    assert!(other.exists() && keep.exists());
    assert_eq!(names(&db), ["Original"]);
}

#[test]
fn bring_in_cleanup_leaves_live_database_alone() {
    let dir = scratch("bring-in-cleanup");
    let db = dir.path().join("new.db");
    let path = snapshot::private_file(&db, "restoring").unwrap();
    let live = Store::open(&path, &KEY).unwrap();
    live.write(|w| {
        w.insert(Table::Users, crate::functions::fields(json!({"name":"Kept"})))?;
        Ok(())
    })
    .unwrap();
    assert!(krnl_store::DbLock::take(&path).is_err());
    let other = dir.path().join("different.db");
    let other_staged = snapshot::private_file(&other, "restoring").unwrap();
    let guard = krnl_store::DbLock::take(&db).unwrap();
    assert!(krnl_store::DbLock::take(&db).is_err());
    RestoreScratch::take(&guard).unwrap();
    assert!(other_staged.exists());
    assert!(path.exists(), "cleanup unlinked an open database and its name lock");
    drop(live);
    assert_eq!(names(&path), ["Kept"]);
}

#[test]
fn bring_in_distinct_destinations_retain_other_restores() {
    check_distinct_restores("one.db".into(), "two.db".into());
}

#[cfg(target_os = "linux")]
#[test]
fn bring_in_distinct_bytes_with_the_same_lossy_name() {
    use std::os::unix::ffi::OsStringExt;
    let db = |tag| std::ffi::OsString::from_vec(vec![b'w', tag, b'.', b'd', b'b']);
    assert_eq!(db(0xfa).to_string_lossy(), db(0xfb).to_string_lossy());
    check_distinct_restores(db(0xfa), db(0xfb));
}

fn check_distinct_restores(a: std::ffi::OsString, b: std::ffi::OsString) {
    let dir = scratch("bring-in-two-restores");
    let (one, guard_one) = snapshot::lock_destination(&dir.path().join(a)).unwrap();
    let (two, guard_two) = snapshot::lock_destination(&dir.path().join(b)).unwrap();
    assert_ne!(one, two);
    assert!(krnl_store::DbLock::take(&one).is_err());
    assert!(krnl_store::DbLock::take(&two).is_err());
    let second = RestoreScratch::take(&guard_two).unwrap();
    let pending = snapshot::private_file(&second.marker, "backup-read").unwrap();
    std::fs::write(&pending, b"download").unwrap();
    RestoreScratch::take(&guard_one).unwrap();
    assert!(pending.exists(), "first restore unlinked another locked destination's download");
    drop(guard_two);
}

#[test]
fn bring_in_restore_refuses_a_live_owned_candidate() {
    let dir = scratch("locked-candidate");
    let db = dir.path().join("workspace.db");
    let lock = krnl_store::DbLock::take(&db).unwrap();
    let scratch = RestoreScratch::take(&lock).unwrap();
    let file = snapshot::private_file(&scratch.marker, "restoring").unwrap();
    drop(scratch);
    let live = Store::open(&file, &KEY).unwrap();
    assert!(RestoreScratch::take(&lock).is_err());
    assert!(file.is_file());
    assert!(krnl_store::DbLock::take(&file).is_err());
    drop(live);
}

#[cfg(unix)]
#[test]
fn bring_in_copy_locks_are_private() {
    use std::os::unix::fs::PermissionsExt;
    let dir = scratch("private-locks");
    let db = dir.path().join("workspace.db");
    let _name = krnl_store::DbLock::take(&db).unwrap();
    let _copy = snapshot::copy_lock(&db, false).unwrap();
    for entry in fs::read_dir(dir.path()).unwrap() {
        assert_eq!(entry.unwrap().metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }
}

/// A database that names `count` stored files, each there in the bucket, and the names.
fn with_stored_files(dir: &Path, s3: &MockS3, count: usize) -> (PathBuf, Vec<String>) {
    let db = database(dir, &["Ada"]);
    let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
    conn.execute_batch(storage::REMOTE_TABLES).unwrap();
    let objects: Vec<String> = (0..count).map(|i| format!("vps/ws/file{i:04}")).collect();
    for object in &objects {
        conn.execute("insert into blobObjects values (?1, ?2, ?1, 3, 'x', 0)", [object, &s3.bucket]).unwrap();
        s3.state.lock().unwrap().objects.insert(object.clone(), b"abc".to_vec());
    }
    (db, objects)
}

/// How often the bucket was asked about each stored file it was asked about.
fn asked(s3: &MockS3) -> std::collections::BTreeMap<String, usize> {
    let mut asked = std::collections::BTreeMap::new();
    for line in s3.log() {
        if let Some(object) = line.strip_prefix(&format!("HEAD /{}/", s3.bucket)).filter(|o| o.contains("/file")) {
            *asked.entry(object.to_owned()).or_default() += 1;
        }
    }
    asked
}

#[test]
fn a_backup_asks_about_eight_stored_files_at_once_and_about_each_one_time() {
    let dir = scratch("eight-at-once");
    let s3 = mock_s3();
    let (db, objects) = with_stored_files(dir.path(), &s3, 40);
    // Two files may share an object.
    let conn = snapshot::open_keyed(&db, &KEY, snapshot::read_write()).unwrap();
    conn.execute("insert into blobObjects values ('shared', ?1, ?2, 3, 'x', 0)", [&s3.bucket, &objects[0]]).unwrap();
    drop(conn);
    let client = client(&s3);
    let together = Together::new(8);
    s3.state.lock().unwrap().heads_together = Some(together.clone());
    let config = BackupConfig { attempts: 1, ..quick(1) };
    let made = backup_at(&db, &KEY, &client, &config, jiff::Timestamp::now()).unwrap();
    assert_eq!(together.most.load(Ordering::SeqCst), 8);
    assert_eq!(asked(&s3), objects.into_iter().map(|object| (object, 1)).collect());
    assert_eq!(verified(&client).unwrap(), [made.object]);
}

#[test]
fn one_bad_stored_file_among_many_stops_the_backup_wherever_it_is() {
    let config = BackupConfig { attempts: 1, ..quick(1) };
    for (bad, short) in [0, 7, 8, 20, 39].into_iter().flat_map(|bad| [(bad, false), (bad, true)]) {
        let dir = scratch("one-bad-file");
        let s3 = mock_s3();
        let (db, objects) = with_stored_files(dir.path(), &s3, 40);
        {
            let mut mock = s3.state.lock().unwrap();
            mock.objects.remove(&objects[bad]);
            if short {
                mock.objects.insert(objects[bad].clone(), b"ab".to_vec());
            }
        }
        let before = s3.keys();
        let err = backup_at(&db, &KEY, &client(&s3), &config, jiff::Timestamp::now()).unwrap_err();
        let err = format!("{err:#}");
        let reason = if short { "holds at another size" } else { "no longer holds" };
        assert!(err.contains(&objects[bad]) && err.contains(reason), "{err}");
        assert_eq!(s3.keys(), before);
        assert!(!s3.log().iter().any(|line| line.starts_with("PUT ") || line.starts_with("POST ")), "nothing was sent");
    }
}

#[test]
fn a_stored_file_the_bucket_does_not_answer_for_is_asked_about_again_and_then_stops_the_backup() {
    let dir = scratch("no-answer-for-a-file");
    let s3 = mock_s3();
    let (db, objects) = with_stored_files(dir.path(), &s3, 40);
    let client = client(&s3);
    let config = BackupConfig { attempts: 3, ..quick(1) };
    s3.state.lock().unwrap().fail_head_once = Some(objects[20].clone());
    let made = backup_at(&db, &KEY, &client, &config, jiff::Timestamp::now()).unwrap();
    assert_eq!(asked(&s3), objects.iter().enumerate().map(|(i, o)| (o.clone(), 1 + usize::from(i == 20))).collect());

    // Down for longer than every try. Nothing is sent, and the backup before it stays the newest.
    s3.state.lock().unwrap().fail_next = 1000;
    let requests = s3.log().len();
    let err = backup_at(&db, &KEY, &client, &config, jiff::Timestamp::now()).unwrap_err();
    assert!(format!("{err:#}").contains("checking a backup attachment failed 3 times"), "{err:#}");
    assert!(s3.log()[requests..].iter().all(|line| line.starts_with("HEAD ")));
    s3.state.lock().unwrap().fail_next = 0;
    assert_eq!(verified(&client).unwrap(), [made.object]);
}

/// Lets nobody on before eight have come.
#[derive(Default)]
struct EightHere(Mutex<usize>, std::sync::Condvar);

impl EightHere {
    fn wait(&self) {
        let mut here = self.0.lock().unwrap();
        *here += 1;
        self.1.notify_all();
        let (here, waited) = self.1.wait_timeout_while(here, NEVER, |here| *here < 8).unwrap();
        drop(here);
        assert!(!waited.timed_out(), "too few checks were made at once");
    }
}

fn forty_files() -> snapshot::AttachmentChecks {
    (0..40).map(|i| (format!("file{i:04}"), i)).collect()
}

#[test]
fn each_stored_file_is_checked_once_and_none_is_fine() {
    for count in [0, 1, 7, 8, 9, 40] {
        let files: snapshot::AttachmentChecks = forty_files().into_iter().take(count).collect();
        let seen = Mutex::new(Vec::new());
        check_each(&files, |object, size| {
            seen.lock().unwrap().push((object.to_owned(), size));
            Ok(())
        })
        .unwrap();
        let mut seen = seen.into_inner().unwrap();
        seen.sort();
        assert_eq!(seen, files.into_iter().collect::<Vec<_>>());
    }
}

#[test]
fn no_other_stored_file_is_begun_after_an_error() {
    thread_local! {
        /// Dropped when its thread ends.
        static ENDS: std::cell::RefCell<Option<std::sync::mpsc::Sender<()>>> = const { std::cell::RefCell::new(None) };
    }
    let (ends, ended) = std::sync::mpsc::channel();
    let (ends, ended) = (Mutex::new(Some(ends)), Mutex::new(ended));
    let eight_here = EightHere::default();
    let begun = std::sync::atomic::AtomicUsize::new(0);
    let err = check_each(&forty_files(), |object, _| {
        begun.fetch_add(1, Ordering::SeqCst);
        eight_here.wait();
        if object == "file0003" {
            ENDS.set(ends.lock().unwrap().take());
            bail!("the bucket lost it");
        }
        // The others are answered once the thread with the error has ended.
        assert_eq!(ended.lock().unwrap().recv_timeout(NEVER), Err(std::sync::mpsc::RecvTimeoutError::Disconnected));
        Ok(())
    })
    .unwrap_err();
    assert_eq!(err.to_string(), "the bucket lost it");
    assert_eq!(begun.into_inner(), 8);
}

#[test]
fn a_check_that_panics_is_an_error_wherever_it_is_and_whatever_the_others_say() {
    for bad in [0, 20, 39] {
        let err = check_each(&forty_files(), |_, size| {
            assert_ne!(size, bad, "the test's own");
            Ok(())
        })
        .unwrap_err();
        assert_eq!(err.to_string(), "the check of a stored file panicked");
    }
    // One error, and a panic in every other thread.
    let eight_here = EightHere::default();
    let checked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        check_each(&forty_files(), |_, size| {
            eight_here.wait();
            assert_eq!(size, 3, "the test's own");
            bail!("the bucket lost it")
        })
    }));
    assert!(checked.expect("an error and not a panic").is_err());
}
