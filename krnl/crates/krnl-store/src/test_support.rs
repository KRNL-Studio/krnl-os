use std::collections::HashMap;
use std::io::Write as _;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{ensure, Result};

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
    // Capture schema and the migration ledger alone. The normal open creates the device ID.
    let (busy, remaining): (i64, i64) =
        conn.query_row("pragma wal_checkpoint(truncate)", [], |row| Ok((row.get(0)?, row.get(1)?)))?;
    ensure!(busy == 0 && remaining == 0, "test database template checkpoint did not finish");
    conn.close().map_err(|(_, error)| error)?;
    let bytes = Arc::<[u8]>::from(std::fs::read(path)?);
    templates.insert(*key, bytes.clone());
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let reopened = Store::open(&a, &key).unwrap();
        assert_eq!(reopened.device(), device);
        assert_eq!(find(&reopened), 1);
    }
}
