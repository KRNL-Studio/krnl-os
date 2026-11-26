//! Fill legacy history after bind. Prune and compact under the offline database lock.

use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use krnl_store::{DbLock, Store};

use crate::{snapshot, App};

impl App {
    /// Backfill after the listener binds. Until then the old journal remains available for reads.
    pub fn start_legacy_history_backfill(self: &Arc<Self>) {
        let app = self.clone();
        self.shutdown.track(tokio::spawn(async move {
            let start = Instant::now();
            let mut batches = 0;
            while !app.shutdown.is_set() {
                let worker = app.clone();
                let result = tokio::task::spawn_blocking(move || -> Result<Option<bool>> {
                    let _work = worker.shutdown.blocking_work();
                    let Some(_permit) = worker.shutdown.write_permit() else { return Ok(Some(false)) };
                    let _transition = worker.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
                    if !worker.store.legacy_history_pending()? {
                        return Ok(Some(false));
                    }
                    if worker.read_only() {
                        return Ok(None);
                    }
                    worker.store.backfill_legacy_history_batch().map(Some)
                })
                .await;
                match result {
                    Ok(Ok(Some(true))) => {
                        batches += 1;
                        tokio::task::yield_now().await;
                    }
                    Ok(Ok(Some(false))) => {
                        if batches != 0 && !app.shutdown.is_set() {
                            tracing::info!(
                                batches,
                                elapsed_ms = start.elapsed().as_millis(),
                                "legacy history backfill complete"
                            );
                        }
                        break;
                    }
                    Ok(Ok(None)) => tokio::select! {
                        () = app.shutdown.signaled() => break,
                        () = tokio::time::sleep(Duration::from_secs(1)) => {}
                    },
                    other => {
                        tracing::error!("could not backfill legacy history: {other:?}");
                        break;
                    }
                }
            }
        }));
    }
}

/// Both offline commands use the same lock and check the original and resolved marker names.
fn lock_offline(db: &Path) -> Result<(PathBuf, DbLock, File)> {
    let lock = DbLock::take(db)?;
    lock.check_interrupted()?;
    let resolved = lock.path().to_owned();
    ensure!(
        !super::fence_path(db).try_exists()? && !super::fence_path(&resolved).try_exists()?,
        "the workspace is fenced"
    );
    ensure!(!krnl_keys::database_is_new(&resolved)?, "no workspace database at {}", resolved.display());
    let copies = snapshot::copy_lock(&resolved, true)?;
    Ok((resolved, lock, copies))
}

/// Prune in committed transactions while the process lock excludes other workspace openers.
pub fn prune_workspace_ops(db: &Path, key: &[u8; 32], confirm_single_writer: bool) -> Result<u64> {
    ensure!(confirm_single_writer, "prune-ops requires --confirm-single-writer");
    let (db, lock, _copies) = lock_offline(db)?;
    let store = Store::open_locked(lock, &db, key)?;
    let mut deleted = 0;
    loop {
        let batch = store.prune_legacy_ops_batch(confirm_single_writer)?;
        if batch.deleted == 0 {
            return Ok(deleted);
        }
        let next = deleted + batch.deleted as u64;
        if next / 10_000 > deleted / 10_000 {
            tracing::info!(deleted = next, "legacy operations pruned");
        }
        deleted = next;
    }
}

/// Repack a stopped workspace. Keep temporary SQLite data in memory for SQLCipher.
pub fn vacuum_workspace(db: &Path, key: &[u8; 32]) -> Result<(u64, u64)> {
    let (db, lock, _copies) = lock_offline(db)?;
    let dir = db.parent().context("the database has no parent directory")?;
    let conn = snapshot::open_keyed(&db, key, snapshot::read_write())?;
    conn.execute_batch("pragma synchronous = FULL; pragma main.cache_size = -8192; pragma temp_store = memory;")?;
    snapshot::checkpoint_checked(&conn)?;
    let before = db.metadata()?.len();

    let stage = CompactionStage::take(&db)?;
    let staged = &stage.file;
    // A link costs no additional data blocks. Otherwise the install needs room for a copy.
    let rollback = if fs::hard_link(&db, staged).is_ok() {
        fs::remove_file(staged)?;
        0
    } else {
        before
    };
    let page_count: u64 = conn.query_row("pragma page_count", [], |row| row.get(0))?;
    let free_pages: u64 = conn.query_row("pragma freelist_count", [], |row| row.get(0))?;
    // SQLCipher returns its page size as text.
    let page_bytes: u64 = conn
        .query_row("pragma cipher_page_size", [], |row| row.get::<_, String>(0))?
        .parse()
        .context("invalid SQLCipher page size")?;
    let estimated = page_count.saturating_sub(free_pages).saturating_mul(page_bytes);
    snapshot::check_compaction_space(dir, estimated.saturating_add(rollback), snapshot::available_bytes(dir))?;

    let mut file = OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut file, 0o600);
    drop(file.open(staged)?);
    let placed = (|| -> Result<u64> {
        conn.execute("vacuum into ?1", [staged.to_str().context("the staged path is not UTF-8")?])?;
        drop(conn);
        File::open(staged)?.sync_all()?;
        let installed = snapshot::install_compacted(&db, staged, key)?;
        let _lock = match installed.open(lock, key, true) {
            Ok(store) => store.into_lock(),
            Err((_lock, err)) => {
                installed.roll_back();
                return Err(err.context("the compacted file could not be opened as a workspace and was rolled back"));
            }
        };
        if let Some(old) = installed.commit()? {
            fs::remove_file(&old).with_context(|| format!("removing {}", old.display()))?;
            snapshot::sync_dir(dir)?;
        }
        Ok(db.metadata()?.len())
    })();
    Ok((before, placed?))
}

/// A workspace-specific staging directory. Only a directory this command owns may be reaped.
struct CompactionStage {
    dir: PathBuf,
    owner: PathBuf,
    file: PathBuf,
}

impl CompactionStage {
    fn take(db: &Path) -> Result<Self> {
        let dir = snapshot::sibling(db, ".krnl-compacting");
        let owner = dir.join("krnl-os-vacuum-v1");
        let file = dir.join("workspace.db");
        #[cfg(unix)]
        let created = std::os::unix::fs::DirBuilderExt::mode(&mut fs::DirBuilder::new(), 0o700).create(&dir);
        #[cfg(not(unix))]
        let created = fs::create_dir(&dir);
        match created {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                ensure!(dir.symlink_metadata()?.is_dir(), "{} is not a compaction directory", dir.display());
            }
            Err(e) => return Err(e.into()),
        }
        if owner.try_exists()? {
            ensure!(
                owner.symlink_metadata()?.is_dir() && fs::read_dir(&owner)?.next().is_none(),
                "{} is not a compaction directory",
                dir.display()
            );
        } else {
            // A process may have stopped immediately after making the empty directory.
            ensure!(fs::read_dir(&dir)?.next().is_none(), "{} is not an empty compaction directory", dir.display());
            fs::create_dir(&owner)?;
            snapshot::sync_dir(&dir)?;
            snapshot::sync_dir(db.parent().context("the database has no parent directory")?)?;
        }
        let stage = Self { dir, owner, file };
        for suffix in ["", "-wal", "-journal", "-shm"] {
            snapshot::remove_if_there(&snapshot::sibling(&stage.file, suffix))?;
        }
        Ok(stage)
    }
}

impl Drop for CompactionStage {
    fn drop(&mut self) {
        snapshot::remove_with_sidecars(&self.file);
        // Leave the marker in place if the staged file or a SQLite sidecar could not be removed.
        if fs::read_dir(&self.dir)
            .is_ok_and(|mut entries| entries.all(|entry| entry.is_ok_and(|entry| entry.path() == self.owner)))
            && fs::remove_dir(&self.owner).is_ok()
        {
            fs::remove_dir(&self.dir).ok();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_store::test_support::test_dir;

    #[test]
    fn vacuum_checks_free_space_for_the_staged_file_and_rollback_copy() {
        let before = 700 * 1024 * 1024;
        let need = before + 64 * 1024 * 1024;
        let path = Path::new("/fixture");
        let error = snapshot::check_compaction_space(path, before, Some(need - 1)).unwrap_err().to_string();
        assert!(error.contains(&format!("compaction needs {need}")));
        snapshot::check_compaction_space(path, before, Some(need)).unwrap();
    }

    #[test]
    fn vacuum_preserves_the_file_for_a_wrong_key_and_an_interrupted_import() {
        let dir = test_dir("vacuum-refused-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        drop(Store::open(&db, &key).unwrap());
        let before = std::fs::read(&db).unwrap();
        assert!(vacuum_workspace(&db, &[7; 32]).is_err());
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let marker = crate::snapshot::import_sentinel(&db);
        std::fs::write(&marker, b"{}").unwrap();
        let error = vacuum_workspace(&db, &key).unwrap_err().to_string();
        assert!(error.contains("was interrupted"), "{error}");
        assert_eq!(std::fs::read(&db).unwrap(), before);
        assert_eq!(std::fs::read(&marker).unwrap(), b"{}");
    }

    #[test]
    fn vacuum_rolls_back_if_the_compacted_file_cannot_open_as_a_workspace() {
        let dir = test_dir("vacuum-rollback-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        let store = Store::open(&db, &key).unwrap();
        store
            .write(|w| {
                w.conn().execute("insert into migrations values ('future/unknown', 1)", [])?;
                Ok(())
            })
            .unwrap();
        drop(store);
        drop(snapshot::copy_lock(&db, true).unwrap());
        let before = std::fs::read(&db).unwrap();
        let file_names = || {
            std::fs::read_dir(dir.path())
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect::<std::collections::BTreeSet<_>>()
        };
        let existing = file_names();
        let error = vacuum_workspace(&db, &key).unwrap_err();
        assert!(format!("{error:#}").contains("future/unknown"), "{error:#}");
        assert!(error.to_string().contains("rolled back"), "{error:#}");
        assert_eq!(std::fs::read(&db).unwrap(), before);
        assert_eq!(file_names(), existing);
    }

    #[cfg(unix)]
    #[test]
    fn offline_maintenance_refuses_a_writer_opened_through_a_symlink() {
        let dir = test_dir("vacuum-symlink-");
        let db = dir.path().join("workspace.db");
        let alias = dir.path().join("alias.db");
        let key = [6; 32];
        drop(Store::open(&db, &key).unwrap());
        std::os::unix::fs::symlink(&db, &alias).unwrap();
        let writer = Store::open(&alias, &key).unwrap();
        assert_eq!(writer.path(), krnl_keys::real_path(&db).unwrap());
        assert!(vacuum_workspace(&db, &key).unwrap_err().to_string().contains(krnl_store::ALREADY_OPEN));
        assert!(prune_workspace_ops(&db, &key, true).unwrap_err().to_string().contains(krnl_store::ALREADY_OPEN));
        writer.write(|w| w.insert(krnl_core::Table::Issues, Default::default())).unwrap();
    }

    #[test]
    fn offline_maintenance_excludes_snapshot_copy_and_respects_the_persisted_fence() {
        let dir = test_dir("vacuum-copy-fence-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        drop(Store::open(&db, &key).unwrap());
        let before = fs::read(&db).unwrap();
        let copy = snapshot::copy_lock(&db, false).unwrap();
        assert!(vacuum_workspace(&db, &key).unwrap_err().to_string().contains("snapshot copy"));
        assert!(prune_workspace_ops(&db, &key, true).unwrap_err().to_string().contains("snapshot copy"));
        drop(copy);
        fs::write(super::super::fence_path(&db), b"{}").unwrap();
        assert!(vacuum_workspace(&db, &key).unwrap_err().to_string().contains("fenced"));
        assert!(prune_workspace_ops(&db, &key, true).unwrap_err().to_string().contains("fenced"));
        assert_eq!(fs::read(&db).unwrap(), before);
    }

    #[test]
    fn vacuum_retries_after_abandoned_staging_and_keeps_the_result_encrypted() {
        let dir = test_dir("vacuum-retry-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        let store = Store::open(&db, &key).unwrap();
        let id = store.write(|w| w.insert(krnl_core::Table::Issues, Default::default())).unwrap();
        drop(store);
        let staging = snapshot::sibling(&db, ".krnl-compacting");
        fs::create_dir(&staging).unwrap();
        fs::create_dir(staging.join("krnl-os-vacuum-v1")).unwrap();
        let staged = staging.join("workspace.db");
        for suffix in ["", "-journal", "-wal", "-shm"] {
            fs::write(snapshot::sibling(&staged, suffix), b"abandoned").unwrap();
        }
        vacuum_workspace(&db, &key).unwrap();
        assert!(!staging.exists());
        for suffix in ["", "-journal", "-wal", "-shm"] {
            assert!(!snapshot::sibling(&staged, suffix).exists());
        }
        assert!(Store::open(&db, &[7; 32]).is_err());
        let plain = krnl_store::rusqlite::Connection::open(&db).unwrap();
        assert!(plain.query_row("select count(*) from sqlite_master", [], |row| row.get::<_, usize>(0)).is_err());
        drop(plain);
        let store = Store::open(&db, &key).unwrap();
        assert!(store.read(|r| r.get(krnl_core::Table::Issues, &id)).unwrap().is_some());
    }

    #[test]
    fn vacuum_preserves_a_directory_it_did_not_create() {
        let dir = test_dir("vacuum-unowned-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        drop(Store::open(&db, &key).unwrap());
        let staging = snapshot::sibling(&db, ".krnl-compacting");
        fs::create_dir(&staging).unwrap();
        let other = staging.join("workspace.db");
        fs::write(&other, b"other workspace").unwrap();
        assert!(vacuum_workspace(&db, &key).is_err());
        assert_eq!(fs::read(&other).unwrap(), b"other workspace");
    }
}
