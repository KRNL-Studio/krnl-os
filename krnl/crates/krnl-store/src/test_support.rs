use std::collections::HashMap;
use std::io::Write as _;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{ensure, Result};
use rusqlite::Connection;

use crate::{connect, migrate, DbLock, Store};

type Templates = HashMap<[u8; 32], Arc<[u8]>>;
static TEMPLATES: OnceLock<Mutex<Templates>> = OnceLock::new();

impl Store {
    /// Open a disposable test fixture. A new file starts with this build's migrated schema.
    /// Every fixture then opens through the real store, with its own device ID, WAL and data.
    /// Use `Store::open` for tests that need to exercise the first migration of a fresh file.
    pub fn open_for_test(path: &Path, key: &[u8; 32]) -> Result<Self> {
        let lock = DbLock::take(path)?;
        if !path.try_exists()? {
            let template = template(key)?;
            let directory = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
            let mut file = tempfile::NamedTempFile::new_in(directory)?;
            file.write_all(&template)?;
            // The credential migration generates a device-local key. Replace the template's
            // key while the copy is still private so two stores cannot unseal each other's credentials.
            let conn = connect(file.path(), key)?;
            let updated =
                conn.execute("update productSealingKey set secret = randomblob(32) where singleton = 1", [])?;
            ensure!(updated == 1, "test database template is missing its product sealing key");
            checkpoint_and_close(conn)?;
            file.persist_noclobber(path)?;
        }
        Self::open_locked(lock, path, key)
    }
}

fn template(key: &[u8; 32]) -> Result<Arc<[u8]>> {
    // Serialize the initial schema builds so SQLite's global allocator is not contended
    // while it reparses DDL. Copying the resulting bytes takes place outside this lock.
    let mut templates = TEMPLATES.get_or_init(Mutex::default).lock().unwrap();
    if let Some(bytes) = templates.get(key) {
        return Ok(bytes.clone());
    }
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("template.db");
    let conn = connect(&path, key)?;
    migrate(&conn)?;
    // The normal open creates the device ID. The private copy gets a new product sealing key.
    checkpoint_and_close(conn)?;
    let bytes = Arc::<[u8]>::from(std::fs::read(path)?);
    templates.insert(*key, bytes.clone());
    Ok(bytes)
}

fn checkpoint_and_close(conn: Connection) -> Result<()> {
    let (busy, remaining): (i64, i64) =
        conn.query_row("pragma wal_checkpoint(truncate)", [], |row| Ok((row.get(0)?, row.get(1)?)))?;
    ensure!(busy == 0 && remaining == 0, "test database checkpoint did not finish");
    conn.close().map_err(|(_, error)| error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sealing_key(store: &Store) -> [u8; 32] {
        store.read(|r| Ok(r.conn().query_row("select secret from productSealingKey", [], |row| row.get(0))?)).unwrap()
    }

    #[test]
    fn test_stores_are_independent_and_use_the_supplied_key() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.db");
        let b = dir.path().join("b.db");
        let key = [7; 32];
        let first = Store::open_for_test(&a, &key).unwrap();
        let second = Store::open_for_test(&b, &key).unwrap();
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
        assert!(Store::open_for_test(&a, &[8; 32]).is_err());
        let reopened = Store::open_for_test(&a, &key).unwrap();
        assert_eq!(reopened.device(), device);
        assert_eq!(sealing_key(&reopened), first_sealing_key);
        assert_eq!(find(&reopened), 1);
    }
}
