use std::io::Write;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use anyhow::{ensure, Result};
use rusqlite::backup::{Backup, StepResult};
use rusqlite::Connection;

use crate::{configure_connection, connect_with_sync, migrate, DbLock, Store, SyncMode};

pub use tempfile::TempDir;

/// Create a test directory that is removed on drop. Set KRNL_KEEP_TEST_DIRS=1 to inspect it afterwards.
pub fn test_dir(prefix: &str) -> TempDir {
    test_dir_in(prefix, &std::env::temp_dir())
}

/// Create a test directory under a caller-selected root, for fixtures that need more space.
pub fn test_dir_in(prefix: &str, root: &Path) -> TempDir {
    std::fs::create_dir_all(root).expect("create test directory root");
    let keep = std::env::var_os("KRNL_KEEP_TEST_DIRS").is_some_and(|value| value == "1");
    make_test_dir(prefix, root, keep)
}

fn make_test_dir(prefix: &str, root: &Path, keep: bool) -> TempDir {
    tempfile::Builder::new().prefix(prefix).disable_cleanup(keep).tempdir_in(root).expect("create test directory")
}

const TEMPLATE_KEY: [u8; 32] = [6; 32];
static TEMPLATE_BYTES: OnceLock<Vec<u8>> = OnceLock::new();
static BACKUP_TEMPLATE: Mutex<Option<Connection>> = Mutex::new(None);

impl Store {
    /// Open a disposable fixture using the supplied encryption key and without disk syncs.
    /// A new file starts with this build's migrated schema and its own device and sealing key.
    /// Use `Store::open` to exercise production migrations or durability.
    pub fn open_for_test(path: &Path, key: &[u8; 32]) -> Result<Self> {
        let lock = DbLock::take(path)?;
        let fresh = !path.try_exists()?;
        let use_cached_template = key == &TEMPLATE_KEY;
        if fresh {
            create_fixture_file(path, use_cached_template)?;
        }
        let opened = Self::try_open_with(lock, path, key, SyncMode::Off, || {
            let mut conn = connect_with_sync(path, key, SyncMode::Off)?;
            if fresh {
                if !use_cached_template {
                    backup_template(&mut conn, &mut BACKUP_TEMPLATE.lock().unwrap())?;
                }
                conn.execute("insert into productSealingKey values (1, randomblob(32))", [])?;
            } else {
                migrate(&conn)?;
            }
            Ok(conn)
        });
        opened.map_err(|(_lock, error)| {
            if fresh {
                // SQLite closes the writer and its sidecars before the new file is removed.
                let _ = std::fs::remove_file(path);
            }
            error
        })
    }
}

fn create_fixture_file(path: &Path, use_cached_template: bool) -> Result<()> {
    let directory = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    if use_cached_template {
        file.write_all(template_bytes(directory)?)?;
    }
    file.persist_noclobber(path)?;
    Ok(())
}

fn template_bytes(directory: &Path) -> Result<&'static [u8]> {
    if let Some(bytes) = TEMPLATE_BYTES.get() {
        return Ok(bytes);
    }
    // Only the first default-key fixture needs a backup. A failed setup can be retried.
    let mut template = BACKUP_TEMPLATE.lock().unwrap();
    if let Some(bytes) = TEMPLATE_BYTES.get() {
        return Ok(bytes);
    }
    let path = tempfile::NamedTempFile::new_in(directory)?.into_temp_path();
    let mut conn = connect_with_sync(&path, &TEMPLATE_KEY, SyncMode::Off)?;
    backup_template(&mut conn, &mut template)?;
    // Put every page in the main file, leaving it ready to open in WAL mode.
    let (busy, pages, written): (i64, i64, i64) =
        conn.query_row("pragma wal_checkpoint(truncate)", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    ensure!(busy == 0 && pages == written, "test database template still has uncheckpointed WAL frames");
    conn.close().map_err(|(_, error)| error)?;
    let bytes = std::fs::read(&path)?;
    Ok(TEMPLATE_BYTES.get_or_init(|| bytes))
}

fn backup_template(dest: &mut Connection, template: &mut Option<Connection>) -> Result<()> {
    if template.is_none() {
        let conn = Connection::open_in_memory()?;
        // SQLCipher needs the same page size and codec reserve on both sides of a page copy.
        // This key only configures the in-memory source. The destination has the caller's key.
        configure_connection(&conn, &[0; 32], SyncMode::Off)?;
        migrate(&conn)?;
        conn.execute("delete from productSealingKey", [])?;
        *template = Some(conn);
    }
    let backup = Backup::new(template.as_ref().unwrap(), dest)?;
    ensure!(matches!(backup.step(-1)?, StepResult::Done), "test database template copy did not finish");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_directories_are_removed_during_unwind_and_can_be_kept() {
        let root = tempfile::tempdir().unwrap();
        let dir = make_test_dir("krnl-cleanup-", root.path(), false);
        let path = dir.path().to_owned();
        std::fs::write(path.join("fixture"), b"data").unwrap();
        let result = std::panic::catch_unwind(move || {
            let _dir = dir;
            panic!("test failure");
        });
        assert!(result.is_err());
        assert!(!path.exists());

        let kept = make_test_dir("krnl-kept-", root.path(), true);
        let path = kept.path().join("fixture");
        std::fs::write(&path, b"data").unwrap();
        drop(kept);
        assert_eq!(std::fs::read(path).unwrap(), b"data");
    }

    fn sealing_key(store: &Store) -> [u8; 32] {
        store.read(|r| Ok(r.conn().query_row("select secret from productSealingKey", [], |row| row.get(0))?)).unwrap()
    }

    #[test]
    fn the_cached_template_copies_exactly_and_uses_the_default_key() {
        let dir = tempfile::tempdir().unwrap();
        let raw_path = dir.path().join("template.db");
        create_fixture_file(&raw_path, true).unwrap();
        assert_eq!(std::fs::read(&raw_path).unwrap(), template_bytes(dir.path()).unwrap());
        assert!(connect_with_sync(&raw_path, &[7; 32], SyncMode::Off).is_err());
        let raw = connect_with_sync(&raw_path, &TEMPLATE_KEY, SyncMode::Off).unwrap();
        assert_eq!(raw.query_row("select count(*) from productSealingKey", [], |row| row.get::<_, u32>(0)).unwrap(), 0);

        // Each fixture makes its own device id and sealing key.
        let first_path = dir.path().join("first.db");
        let second_path = dir.path().join("second.db");
        let first = Store::open_for_test(&first_path, &TEMPLATE_KEY).unwrap();
        let second = Store::open_for_test(&second_path, &TEMPLATE_KEY).unwrap();
        assert_ne!(first.device(), second.device());
        assert_ne!(sealing_key(&first), sealing_key(&second));
    }

    #[test]
    fn test_stores_are_independent_and_use_the_supplied_key() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.db");
        let b = dir.path().join("b.db");
        let key = [7; 32];
        let other_key = [8; 32];
        let first = Store::open_for_test(&a, &key).unwrap();
        let second = Store::open_for_test(&b, &other_key).unwrap();
        let device = first.device().to_owned();
        assert_ne!(device, second.device());
        let first_sealing_key = sealing_key(&first);
        assert_ne!(first_sealing_key, sealing_key(&second));
        first.write(|w| Ok(w.conn().execute("insert into meta values ('test-only', 'first')", [])?)).unwrap();
        let find = |store: &Store| {
            store
                .read(|r| {
                    Ok(r.conn()
                        .query_row("select count(*) from meta where key = 'test-only'", [], |r| r.get::<_, u32>(0))?)
                })
                .unwrap()
        };
        assert_eq!(find(&second), 0);
        drop(first);
        assert!(Store::open_for_test(&a, &other_key).is_err());
        let reopened = Store::open_for_test(&a, &key).unwrap();
        assert_eq!(reopened.device(), device);
        assert_eq!(sealing_key(&reopened), first_sealing_key);
        assert_eq!(find(&reopened), 1);
        drop(second);
        assert!(Store::open(&b, &[0; 32]).is_err());
        let production = Store::open(&b, &other_key).unwrap();
        assert_eq!(find(&production), 0);
    }

    #[test]
    fn only_fixture_connections_disable_syncs() {
        let (_dir, path) = crate::temp_db("fixture-sync");
        let key = [7; 32];
        let sync = |store: &Store| {
            let pragma = |conn: &Connection| conn.pragma_query_value(None, "synchronous", |row| row.get::<_, i64>(0));
            (store.read(|r| Ok(pragma(r.conn())?)).unwrap(), pragma(&store.writer.lock().unwrap()).unwrap())
        };
        let store = Store::open_for_test(&path, &key).unwrap();
        assert_eq!(sync(&store), (0, 0));
        drop(store);
        let store = Store::open(&path, &key).unwrap();
        assert_eq!(sync(&store), (2, 2));
    }
}
