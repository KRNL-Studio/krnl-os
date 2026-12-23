use super::*;
use crate::tests::Scratch;
use krnl_store::{open_encrypted_connection, rusqlite::Connection, Store};

const START: u64 = 1_790_000_000_000;

fn home(name: &str) -> (Scratch, Backups, Connection) {
    let dir = Scratch::new(name);
    let db = dir.path().join("krnl.db");
    let key = krnl_keys::database_key(&KeySource::Hex(krnl_keys::new_hex_key()), false).unwrap();
    let writer = open_encrypted_connection(&db, &key).unwrap();
    writer.execute_batch("create table balances (amount integer); insert into balances values (10), (20)").unwrap();
    (dir, Backups::new(&db, key), writer)
}

fn total(conn: &Connection) -> i64 {
    conn.query_row("select sum(amount) from balances", [], |row| row.get(0)).unwrap()
}

#[test]
fn restart_and_wake_use_the_last_verified_time() -> Result<()> {
    let (_dir, mut first, _writer) = home("daily");
    assert_eq!(first.run(Request::Tick, START)?.verified, Some(START));
    let mut next = Backups::new(&first.db, first.key);
    assert_eq!(next.run(Request::Tick, START + DAY - 1)?.verified, Some(START));
    assert_eq!(next.files()?.len(), 1);
    assert_eq!(next.run(Request::Tick, START + DAY)?.verified, Some(START + DAY));
    let wake = START + DAY * 6;
    assert_eq!(next.run(Request::Tick, wake)?.verified, Some(wake));
    assert_eq!(next.files()?.len(), 3);
    let manual = wake + 100;
    next.run(Request::Now, manual)?;
    assert_eq!(next.run(Request::Tick, wake + DAY)?.verified, Some(manual));
    Ok(())
}

#[test]
fn only_verified_copies_count_towards_seven() -> Result<()> {
    let (_dir, mut backups, _writer) = home("retention");
    for i in 0..7 {
        backups.take(START + i)?;
    }
    let files = backups.files()?;
    let newest = &files[0].1;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(newest.metadata()?.permissions().mode() & 0o777, 0o600);
        assert_eq!(newest.parent().unwrap().metadata()?.permissions().mode() & 0o777, 0o700);
    }
    fs::write(newest, b"damaged")?;
    let mut restarted = Backups::new(&backups.db, backups.key);
    let status = restarted.run(Request::Tick, START + 7)?;
    assert_eq!(status.latest, Some(START + 6));
    assert_eq!(status.verified, Some(START + 5));
    assert_eq!(restarted.files()?, files);
    restarted.take(START + 8)?;
    assert!(files[6].1.exists());
    restarted.take(START + 9)?;
    assert!(!files[6].1.exists());
    assert_eq!(restarted.files()?.iter().filter(|(_, p)| local::verify(p, &backups.key).is_ok()).count(), 7);
    Ok(())
}

#[test]
fn a_failed_copy_cannot_displace_the_last_good_one() -> Result<()> {
    let (_dir, mut backups, writer) = home("last-good");
    backups.take(START)?;
    let last = backups.files()?[0].1.clone();
    for i in 1..10 {
        fs::write(last.with_file_name(format!("home-{}.db", START + i)), b"broken")?;
    }
    drop(writer);
    fs::write(&backups.db, b"broken database")?;
    assert!(backups.run(Request::Tick, START + DAY).is_err());
    local::verify(&last, &backups.key)?;
    assert_eq!(backups.files()?.len(), 10);
    Ok(())
}

#[test]
fn a_blocked_directory_leaves_the_live_database_writable() -> Result<()> {
    let (_dir, mut backups, writer) = home("blocked");
    fs::write(directory(&backups.db), b"occupied")?;
    assert!(backups.take(START).is_err());
    writer.execute("insert into balances values (1)", [])?;
    assert_eq!(total(&writer), 31);
    Ok(())
}

#[test]
fn restore_while_stopped_keeps_the_original_and_only_committed_writes() -> Result<()> {
    let (_dir, mut backups, writer) = home("restore");
    let keys = KeySource::Hex(hex::encode(backups.key));
    let lock = DbLock::take(&backups.db)?;
    writer.execute_batch("begin immediate; update balances set amount = amount - 5 where amount = 10")?;
    backups.take(START)?;
    writer.execute_batch("update balances set amount = amount + 5 where amount = 20; commit")?;
    let copy = backups.files()?[0].1.clone();
    let name = copy.file_name().unwrap().to_str().unwrap();
    assert!(!fs::read(&copy)?.starts_with(b"SQLite format 3"));
    assert!(local::verify(&copy, &[0; 32]).is_err());
    assert!(restore(&backups.db, &keys, name).is_err());
    writer.execute("insert into balances values (1)", [])?;
    drop(writer);
    drop(lock);
    let old = fs::read(&backups.db)?;
    let bad = "home-1790000000001.db";
    fs::write(copy.with_file_name(bad), b"broken")?;
    assert!(restore(&backups.db, &keys, bad).is_err());
    assert!(restore(&backups.db, &keys, "../home-1790000000000.db").is_err());
    assert_eq!(fs::read(&backups.db)?, old);
    let kept = restore(&backups.db, &keys, name)?;
    assert_eq!(fs::read(&kept)?, old);
    assert_eq!(total(&open_encrypted_connection(&kept, &backups.key)?), 31);
    let restored = open_encrypted_connection(&backups.db, &backups.key)?;
    assert_eq!(total(&restored), 30);
    assert_eq!(restored.query_row("select min(amount) from balances", [], |r| r.get::<_, i64>(0))?, 10);
    local::verify(&copy, &backups.key)?;
    Ok(())
}

#[test]
fn restore_can_set_aside_an_unreadable_database_and_its_journal() -> Result<()> {
    let (_dir, mut backups, writer) = home("journal");
    backups.take(START)?;
    drop(writer);
    let db = &backups.db;
    let name = format!("home-{START}.db");
    let keys = KeySource::Hex(hex::encode(backups.key));
    fs::write(db, b"damaged")?;
    fs::write(db.with_file_name("krnl.db-wal"), b"old journal")?;
    let fence = krnl_api::hosted::fence_path(db);
    fs::write(&fence, b"paused")?;
    assert!(restore(db, &keys, &name).is_err());
    fs::remove_file(fence)?;
    let kept = restore(db, &keys, &name)?;
    assert_eq!(fs::read(&kept)?, b"damaged");
    assert_eq!(fs::read(kept.with_file_name("krnl.db-wal"))?, b"old journal");
    assert!(!db.with_file_name("krnl.db-wal").exists());
    local::verify(db, &backups.key)?;
    Ok(())
}

#[test]
fn an_existing_schema_is_saved_before_the_store_upgrades_it() -> Result<()> {
    let dir = Scratch::new("upgrade");
    let db = dir.path().join("krnl.db");
    let keys = KeySource::Hex(krnl_keys::new_hex_key());
    let key = krnl_keys::database_key(&keys, false)?;
    let store = Store::open(&db, &key)?;
    store.write(|w| Ok(w.conn().execute_batch("pragma user_version = 2")?))?;
    drop(store);
    let opened = crate::open_database(&db, &keys, std::time::Instant::now()).unwrap();
    let copies = Backups::new(&db, key).files()?;
    assert_eq!(copies.len(), 1);
    let saved = open_encrypted_connection(&copies[0].1, &key)?;
    assert_eq!(krnl_store::check_schema_compatibility(&saved)?, 2);
    assert!(opened.store.read(|r| Ok(!krnl_store::needs_upgrade(r.conn())?))?);
    drop(opened);
    drop(crate::open_database(&db, &keys, std::time::Instant::now()).unwrap());
    assert_eq!(Backups::new(&db, key).files()?, copies);
    Ok(())
}

#[test]
fn a_copy_that_opens_but_fails_integrity_never_reaches_retention() -> Result<()> {
    let (_dir, mut backups, writer) = home("integrity");
    for i in 0..7 {
        backups.take(START + i)?;
    }
    let before = backups.files()?;
    writer.execute_batch(
        "create table checks (n integer check(n > 0));
        pragma ignore_check_constraints = on;
        insert into checks values (0)",
    )?;
    assert!(backups.take(START + DAY).is_err());
    assert_eq!(backups.files()?, before);
    assert_eq!(total(&writer), 30);
    Ok(())
}

#[test]
fn only_the_local_windows_get_the_backup_command() {
    use tauri::{ipc::RuntimeCapability, utils::acl::capability::CapabilityFile};
    let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
        panic!("expected one capability");
    };
    assert!(!cap.local);
    assert_eq!(cap.windows, ["main-*"]);
    assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
    assert_eq!(cap.permissions.len(), 1);
    assert_eq!(cap.permissions[0].identifier().get(), "allow-local-backup");
}

#[test]
fn a_failed_copy_is_tried_again_in_an_hour_not_five_minutes() {
    assert_eq!(pause(false), Duration::from_secs(300));
    assert_eq!(pause(true), Duration::from_secs(3600));
}

#[test]
fn cost_counts_every_copy_but_only_good_copies_use_the_budget() -> Result<()> {
    let (_dir, mut backups, _writer) = home("budget");
    let empty = backups.run(Request::Status, START)?;
    assert_eq!((empty.count, empty.bytes), (0, 0));
    let one = backups.run(Request::Now, START)?;
    let bytes = backups.files()?[0].1.metadata()?.len();
    assert_eq!((one.count, one.bytes), (1, bytes));
    backups.budget = 3 * bytes;
    for i in 1..=3 {
        backups.take(START + i)?;
    }
    let files = backups.files()?;
    assert_eq!(files.iter().map(|f| f.0).collect::<Vec<_>>(), [START + 3, START + 2, START + 1]);
    assert_eq!((backups.status.count, backups.status.bytes), (3, 3 * bytes));
    fs::write(&files[0].1, b"broken")?;
    backups.take(START + 4)?;
    assert_eq!((backups.status.count, backups.status.bytes), (4, 3 * bytes + 6));
    assert!(files[2].1.exists());

    backups.budget = 1;
    backups.take(START + 5)?;
    let status = backups.run(Request::Status, START + 5)?;
    assert_eq!((status.count, status.bytes), (3, 2 * bytes + 6));
    assert_eq!(backups.files()?.iter().map(|f| f.0).collect::<Vec<_>>(), [START + 5, START + 4, START + 3]);
    assert_eq!(fs::read(&files[0].1)?, b"broken");
    Ok(())
}

#[test]
fn a_changed_time_rechecks_the_copy_even_when_the_length_matches() -> Result<()> {
    let (_dir, mut backups, _writer) = home("modified");
    backups.take(START)?;
    backups.take(START + 1)?;
    let files = backups.files()?;
    let latest = &files[0].1;
    fs::write(latest, vec![0; latest.metadata()?.len() as usize])?;
    fs::File::options().write(true).open(latest)?.set_modified(UNIX_EPOCH + Duration::from_millis(START))?;
    let status = backups.run(Request::Status, START + 2)?;
    assert_eq!(status.latest, Some(START + 1));
    assert_eq!(status.verified, Some(START));
    backups.budget = 1;
    backups.take(START + 3)?;
    assert!(files[1].1.exists());
    assert!(latest.exists());
    Ok(())
}

#[test]
fn restart_and_retention_reuse_checks_but_restore_always_reads_the_copy() -> Result<()> {
    let (_dir, mut backups, writer) = home("reuse");
    backups.take(START)?;
    drop(writer);
    let copy = backups.files()?[0].1.clone();
    let record = directory(&backups.db).join(".verified");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(record.metadata()?.permissions().mode() & 0o777, 0o600);
    }
    // A deliberately indistinguishable file shows which operations read the contents.
    let meta = copy.metadata()?;
    fs::write(&copy, vec![0; meta.len() as usize])?;
    fs::File::options().write(true).open(&copy)?.set_modified(meta.modified()?)?;
    let keys = KeySource::Hex(hex::encode(backups.key));
    let mut restart = Backups::new(&backups.db, backups.key);
    assert_eq!(restart.run(Request::Tick, START + 1)?.verified, Some(START));
    assert!(restore(&backups.db, &keys, copy.file_name().unwrap().to_str().unwrap()).is_err());
    restart.take(START + DAY)?;
    let newest = restart.files()?[0].1.clone();
    fs::remove_file(newest)?;
    assert_eq!(restart.run(Request::Status, START + DAY)?.verified, Some(START));
    let saved = fs::read(&record)?;
    fs::remove_file(&record)?;
    assert_eq!(restart.run(Request::Status, START + DAY)?.verified, None);
    let mut damaged = saved;
    damaged[0] ^= 1;
    fs::write(&record, damaged)?;
    assert_eq!(restart.run(Request::Status, START + DAY)?.verified, None);
    Ok(())
}

#[test]
fn a_different_key_cannot_reuse_a_verified_record() -> Result<()> {
    let (_dir, mut backups, _writer) = home("key-changed");
    backups.take(START)?;
    let mut changed = Backups::new(&backups.db, [0; 32]);
    assert_eq!(changed.run(Request::Status, START)?.verified, None);
    Ok(())
}

#[test]
fn insufficient_space_stops_before_staging_and_explains_the_failure() -> Result<()> {
    let (_dir, mut backups, writer) = home("space");
    writer
        .execute_batch("pragma journal_mode = wal; create table extra (n integer); insert into balances values (1)")?;
    let bytes = local::database_bytes(&backups.db, &backups.key)?;
    let pages: u64 = writer.query_row("pragma page_count", [], |r| r.get(0))?;
    let page_size = writer.query_row("pragma cipher_page_size", [], |r| r.get::<_, String>(0))?.parse::<u64>()?;
    assert_eq!(bytes, pages * page_size);
    assert!(bytes > backups.db.metadata()?.len());
    const FREE: u64 = 128 * 1024;
    backups.available = |dir| {
        assert!(dir.ends_with("backups"));
        Some(FREE)
    };
    backups.margin = FREE - bytes + 1;
    let error = backups.run(Request::Tick, START).err().unwrap();
    assert_eq!(Failure::from_error(&error), Failure::Space);
    let notice = crate::startup::notice(&upgrade_error(error).into(), None);
    assert!(notice.message.contains("Not enough disk space"));
    assert!(notice.message.contains("before upgrading"));
    assert_eq!(backups.run(Request::Status, START)?.failure, Some(Failure::Space));
    assert_eq!(fs::read_dir(directory(&backups.db))?.count(), 0);
    assert!(!backups.db.with_added_extension("krnl-copy-lock").exists());
    assert_eq!(total(&writer), 31);
    backups.margin -= 1;
    let success = backups.run(Request::Now, START + 1)?;
    assert_eq!(success.failure, None);
    assert_eq!(success.count, 1);
    backups.available = |_| Some(0);
    assert!(backups.run(Request::Now, START + 2).is_err());
    assert_eq!(backups.files()?.len(), 1);
    Ok(())
}

#[test]
fn a_disk_that_cannot_report_free_space_still_gets_its_copy() -> Result<()> {
    let (_dir, mut backups, _writer) = home("unknown-space");
    backups.available = |_| None;
    let status = backups.run(Request::Now, START)?;
    assert_eq!((status.count, status.failure), (1, None));
    Ok(())
}
