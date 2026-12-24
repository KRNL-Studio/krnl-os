//! Fill legacy history and move the search words after bind. Prune and compact under the offline database lock.

#[cfg(test)]
use std::fs;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use krnl_store::{DbLock, SearchMove, Store};

use crate::{snapshot, App};

impl App {
    /// Backfill after the listener binds. Until then the old journal remains available for reads.
    pub fn start_legacy_history_backfill(self: &Arc<Self>) {
        self.work_through("legacy history backfill", false, backfill_chunk);
    }

    /// Move an older workspace's search words to the tables this version searches (`Store::move_search_on`), once the
    /// listener is bound. Searches answer from the old ones until then, and a read-only workspace is left as it is: a
    /// release that is taken back while the fence is up finds nothing changed.
    pub fn start_moving_search(self: &Arc<Self>) {
        self.work_through("moving the search words", true, |store, read_only| {
            search_chunk(store, read_only, snapshot::available_bytes(&snapshot::dir_of(store.path())))
        });
    }

    /// Run `next` in the background until it says there is no more to do. With `rest` it waits after each step for as
    /// long as the step took, so half of the time is left for everybody else's writes.
    fn work_through(self: &Arc<Self>, what: &'static str, rest: bool, next: fn(&Store, bool) -> Result<Option<bool>>) {
        let app = self.clone();
        self.shutdown.track(tokio::spawn(async move {
            if let Err(err) = run_backfill(what, &app.shutdown, || {
                let worker = app.clone();
                async move {
                    let start = Instant::now();
                    let done = tokio::task::spawn_blocking(move || {
                        let _work = worker.shutdown.blocking_work();
                        let Some(_permit) = worker.shutdown.write_permit() else { return Ok(Some(false)) };
                        let _transition = worker.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
                        next(&worker.store, worker.read_only())
                    })
                    .await??;
                    if rest && done == Some(true) {
                        tokio::time::sleep(start.elapsed().min(Duration::from_secs(1))).await;
                    }
                    Ok(done)
                }
            })
            .await
            {
                tracing::error!("{what} failed: {err:#}");
            }
        }));
    }
}

fn backfill_chunk(store: &Store, read_only: bool) -> Result<Option<bool>> {
    if !store.legacy_history_pending()? {
        return Ok(Some(false));
    }
    chunk(store, read_only, Store::backfill_legacy_history_batch)
}

/// The room to leave on the disk. The new words of a workspace of half a gigabyte take a tenth of this at first, and
/// then the old ones make way.
const ROOM: u64 = 128 << 20;

fn search_chunk(store: &Store, read_only: bool, room: Option<u64>) -> Result<Option<bool>> {
    let Some(next) = store.next_search_move()? else { return Ok(Some(false)) };
    if !read_only && !matches!(next, SearchMove::Clear(_)) && room.is_some_and(|left| left < ROOM) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::StorageFull,
            format!("less than {} MB free, so search stays as it was", ROOM >> 20),
        )
        .into());
    }
    chunk(store, read_only, Store::move_search_on)
}

/// One step of work, or None when it has to wait.
fn chunk(store: &Store, read_only: bool, step: fn(&Store) -> Result<bool>) -> Result<Option<bool>> {
    if read_only {
        return Ok(None);
    }
    // The pending check's read transaction has ended. Pause while a copy pins the WAL.
    let Some(_copy_guard) = snapshot::try_backfill_lock(store.path())? else { return Ok(None) };
    step(store).map(Some)
}

async fn run_backfill<Fut: std::future::Future<Output = Result<Option<bool>>> + Send>(
    what: &'static str,
    shutdown: &crate::shutdown::Shutdown,
    mut next: impl FnMut() -> Fut,
) -> Result<()> {
    let start = Instant::now();
    let mut batches = 0;
    let initial = Duration::from_secs(1);
    let mut retry = initial;
    while !shutdown.is_set() {
        let wait = match next().await {
            Ok(Some(true)) => {
                batches += 1;
                retry = initial;
                tokio::task::yield_now().await;
                continue;
            }
            Ok(Some(false)) => {
                if batches != 0 && !shutdown.is_set() {
                    tracing::info!(batches, elapsed_ms = start.elapsed().as_millis(), "{what} complete");
                }
                break;
            }
            Ok(None) => initial,
            Err(err) if temporary_storage_error(&err) => {
                let wait = retry;
                retry = (retry * 2).min(Duration::from_secs(30));
                tracing::warn!(seconds = wait.as_secs(), "retrying {what}: {err:#}");
                wait
            }
            Err(err) => return Err(err),
        };
        tokio::select! {
            () = shutdown.signaled() => break,
            () = tokio::time::sleep(wait) => {}
        }
    }
    Ok(())
}

fn temporary_storage_error(err: &anyhow::Error) -> bool {
    use krnl_store::rusqlite::{Error, ErrorCode};
    use std::io::{Error as IoError, ErrorKind};

    err.chain().any(|err| {
        matches!(
            err.downcast_ref::<Error>(),
            Some(Error::SqliteFailure(code, _))
                if matches!(code.code, ErrorCode::DiskFull | ErrorCode::SystemIoFailure | ErrorCode::CannotOpen
                    | ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
        ) || err.downcast_ref::<IoError>().is_some_and(|e| {
            matches!(
                e.kind(),
                ErrorKind::StorageFull | ErrorKind::Interrupted | ErrorKind::WouldBlock | ErrorKind::TimedOut
            )
        })
    })
}

/// Both offline commands use the same lock and check the original and resolved marker names.
fn lock_offline(db: &Path) -> Result<(PathBuf, DbLock, snapshot::CopyLock)> {
    let lock = DbLock::take(db)?;
    let resolved = lock.path().to_owned();
    ensure!(
        !super::fence_path(db).try_exists()? && !super::fence_path(&resolved).try_exists()?,
        "the workspace is fenced"
    );
    ensure!(!krnl_keys::database_is_new(&resolved)?, "no workspace database at {}", resolved.display());
    let copies = snapshot::copy_lock(&resolved, true)?;
    Ok((resolved, lock, copies))
}

/// Record the operator's confirmation before a legacy workspace can stop recording.
pub fn confirm_workspace_single_writer(db: &Path, key: &[u8; 32]) -> Result<()> {
    let (db, lock, _copies) = lock_offline(db)?;
    lock.check_interrupted()?;
    krnl_store::require_single_database_link(&db)?;
    Store::confirm_hosted_single_writer(lock, &db, key)
}

/// Prune in committed transactions while the process lock excludes other workspace openers.
pub fn prune_workspace_ops(db: &Path, key: &[u8; 32], confirm_single_writer: bool) -> Result<u64> {
    ensure!(confirm_single_writer, "prune-ops requires --confirm-single-writer");
    let (db, lock, _copies) = lock_offline(db)?;
    lock.check_interrupted()?;
    krnl_store::require_single_database_link(&db)?;
    let store = Store::open_for_pruning(lock, &db, key)?;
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
    let requested = db;
    let (db, mut lock, _copies) = lock_offline(db)?;
    let requested_parent = requested.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let requested_name = requested.file_name().context("the database has no file name")?;
    // Relative paths and symlinked directories can name the same marker. An alias to the
    // database file can have a separate marker of its own, which still blocks recovery.
    if krnl_keys::real_path(requested_parent)?.join(requested_name) != db {
        snapshot::check_interrupted(requested)?;
    }
    let mut stage = snapshot::compaction::Stage::take(&db, &mut lock, key)?;
    let dir = db.parent().context("the database has no parent directory")?;
    let conn = snapshot::open_keyed(&db, key, snapshot::read_write())?;
    conn.execute_batch("pragma synchronous = FULL; pragma main.cache_size = -8192; pragma temp_store = memory;")?;
    snapshot::checkpoint_checked(&conn)?;
    let before = db.metadata()?.len();

    let use_link = stage.can_link()?;
    let rollback = if use_link { 0 } else { before };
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
    drop(file.open(stage.path())?);
    conn.execute("vacuum into ?1", [stage.path().to_str().context("the staged path is not UTF-8")?])?;
    drop(conn);
    stage.install(&mut lock, key, use_link)?;
    let _lock = stage.finish(lock, key)?;
    Ok((before, db.metadata()?.len()))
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
    #[cfg(unix)]
    #[test]
    fn offline_maintenance_cannot_open_an_inode_held_through_a_hard_link() {
        let dir = test_dir("vacuum-hardlink-");
        let db = dir.path().join("workspace.db");
        let alias = dir.path().join("alias.db");
        let key = [6; 32];
        drop(Store::open(&db, &key).unwrap());
        fs::hard_link(&db, &alias).unwrap();
        let writer = Store::open(&alias, &key).unwrap();
        for error in [vacuum_workspace(&db, &key).unwrap_err(), prune_workspace_ops(&db, &key, true).unwrap_err()] {
            assert!(error.to_string().contains(krnl_store::ALREADY_OPEN), "{error:#}");
        }
        let copy = dir.path().join("copy.db");
        assert!(snapshot::vacuum_into(&db, &key, &copy).unwrap_err().to_string().contains("multiple hard links"));
        assert!(compaction_child_process(&db, "busy").success());
        writer.write(|w| w.insert(krnl_core::Table::Issues, Default::default())).unwrap();
        drop(writer);
        for error in [vacuum_workspace(&db, &key).unwrap_err(), prune_workspace_ops(&db, &key, true).unwrap_err()] {
            assert!(error.to_string().contains("multiple hard links"), "{error:#}");
        }
        assert!(krnl_store::DatabaseFileId::read(&db).unwrap() == krnl_store::DatabaseFileId::read(&alias).unwrap());
    }

    #[test]
    fn compaction_child() {
        let Some(path) = std::env::var_os("KRNL_TEST_COMPACTION_CHILD_DB") else { return };
        let result = vacuum_workspace(Path::new(&path), &[6; 32]);
        if snapshot::compaction::cut_is("busy") {
            assert!(result.unwrap_err().to_string().contains(krnl_store::ALREADY_OPEN));
        } else if snapshot::compaction::cut_is("rename-error") {
            let error = result.unwrap_err();
            assert!(format!("{error:#}").contains("injected disk space error before rename"), "{error:#}");
        } else {
            panic!("child passed the requested point: {result:?}");
        }
    }

    #[test]
    fn vacuum_recovers_after_process_death_during_publication_and_rollback() {
        for point in [
            "copy-in-progress",
            "rollback-temporary",
            "rollback-durable",
            "marker-published",
            "marker-durable",
            "replacement-named",
            "replacement-durable",
            "rollback-named",
            "rollback-rename",
            "commit-durable",
            "marker-unlinked",
        ] {
            let dir = test_dir("vacuum-crash-");
            let db = dir.path().join("workspace.db");
            let key = [6; 32];
            let store = Store::open(&db, &key).unwrap();
            let id = store.write(|w| w.insert(krnl_core::Table::Issues, Default::default())).unwrap();
            drop(store);
            let status = compaction_child_process(&db, point);
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                assert_eq!(status.signal(), Some(nix::libc::SIGKILL), "{point}: {status}");
            }
            #[cfg(not(unix))]
            assert_eq!(status.code(), Some(77), "{point}: {status}");
            if point == "replacement-durable" {
                // Recovery must be able to authenticate the rollback if the installed copy cannot open.
                fs::write(&db, b"damaged replacement").unwrap();
            }
            vacuum_workspace(&db, &key).unwrap_or_else(|err| panic!("{point}: {err:#}"));
            assert!(!snapshot::import_sentinel(&db).exists(), "{point}");
            assert!(!snapshot::sibling(&db, ".krnl-compacting").exists(), "{point}");
            let store = Store::open(&db, &key).unwrap();
            assert!(store.read(|r| r.get(krnl_core::Table::Issues, &id)).unwrap().is_some(), "{point}");
        }
    }

    fn compaction_child_process(db: &Path, point: &str) -> std::process::ExitStatus {
        std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "hosted::ops::tests::compaction_child", "--nocapture"])
            .env("KRNL_TEST_COMPACTION_CHILD_DB", db)
            .env("KRNL_TEST_COMPACTION_CUT", point)
            .status()
            .unwrap()
    }

    #[test]
    fn vacuum_keeps_the_original_inode_on_a_linkless_rename_error() {
        let dir = test_dir("vacuum-space-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        drop(Store::open(&db, &key).unwrap());
        let before = fs::read(&db).unwrap();
        let identity = krnl_store::DatabaseFileId::read(&db).unwrap();
        assert!(compaction_child_process(&db, "rename-error").success());
        assert!(identity == krnl_store::DatabaseFileId::read(&db).unwrap());
        assert_eq!(fs::read(&db).unwrap(), before);
        assert!(!snapshot::import_sentinel(&db).exists());
        assert!(!snapshot::sibling(&db, ".krnl-compacting").exists());
        drop(Store::open(&db, &key).unwrap());
    }

    #[test]
    fn prune_requires_a_pure_hosted_history_and_a_valid_cursor() {
        use krnl_core::Table;

        for (case, refusal) in [
            ("hosted", None),
            ("desktop", Some("opened locally")),
            ("reused-sequence", Some("below the backfill cursor")),
        ] {
            let dir = test_dir("prune-mode-");
            let db = dir.path().join("workspace.db");
            let key = [6; 32];
            let legacy = Store::open(&db, &key).unwrap();
            for _ in 0..4 {
                legacy.write(|w| w.insert(Table::Issues, Default::default())).unwrap();
            }
            drop(legacy);
            confirm_workspace_single_writer(&db, &key).unwrap();
            assert!(prune_workspace_ops(&db, &key, true).unwrap_err().to_string().contains("compact mode"));
            let hosted = || Store::open_for_serving(DbLock::take(&db).unwrap(), &db, &key, true).unwrap();
            drop(hosted());
            assert_eq!(prune_workspace_ops(&db, &key, true).unwrap(), 4);

            let deleted = if case == "desktop" {
                let store = Store::open(&db, &key).unwrap();
                let id = store
                    .write(|w| {
                        let id = w.insert(Table::Issues, Default::default())?;
                        w.delete(Table::Issues, &id)?;
                        Ok(id)
                    })
                    .unwrap();
                assert!(store.read(|r| r.tombstoned(&id)).unwrap());
                Some(id)
            } else {
                if case == "reused-sequence" {
                    // A pre-fix journal could start at sequence one after a complete prune.
                    let store = hosted();
                    store
                        .write(|w| {
                            w.conn().execute(
                                "insert into ops values (1, 'fixture', ?1, 'deleted', '_deleted', 'true')",
                                [Table::Issues.number()],
                            )?;
                            Ok(())
                        })
                        .unwrap();
                }
                None
            };

            let store = hosted();
            let before = store.retained_ops_for_test(0, 20).unwrap();
            drop(store);
            let next = prune_workspace_ops(&db, &key, true);
            if let Some(message) = refusal {
                let error = next.unwrap_err();
                assert!(error.to_string().contains(message), "{case}: {error:#}");
            } else {
                assert_eq!(next.unwrap(), 0);
            }
            let store = hosted();
            assert_eq!(store.retained_ops_for_test(0, 20).unwrap(), before);
            if let Some(id) = deleted {
                assert!(store.records_legacy_ops());
                assert!(store.read(|r| r.tombstoned(&id)).unwrap());
            }
        }
    }

    #[test]
    fn an_export_arriving_mid_backfill_waits_and_completes() {
        let dir = test_dir("copy-mid-backfill-");
        let db = dir.path().join("workspace.db");
        let bundle = dir.path().join("snapshot.krnl");
        let key = [6; 32];
        let store = Store::open_for_serving(DbLock::take(&db).unwrap(), &db, &key, true).unwrap();
        let chunk = snapshot::try_backfill_lock(store.path()).unwrap().unwrap();
        let (ready, wait) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let export = scope.spawn(|| {
                snapshot::COPY_WAITING_FOR_BACKFILL.with(|signal| signal.set(Some(ready)));
                snapshot::export(&db, &key, &bundle, Default::default())
            });
            let reached = wait.recv_timeout(Duration::from_secs(10));
            let offline_refused = snapshot::copy_lock(store.path(), true).is_err();
            drop(chunk);
            reached.unwrap();
            assert!(offline_refused);
            export.join().unwrap().unwrap();
        });
        assert!(bundle.is_file());
    }

    #[test]
    fn backfill_releases_read_transactions_and_waits_for_snapshot_copies() {
        let dir = test_dir("hosted-backfill-copy-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        let store = Store::open_with_legacy_ops(&db, &key).unwrap();
        store.write(|w| w.insert(krnl_core::Table::Issues, Default::default())).unwrap();
        drop(store);
        confirm_workspace_single_writer(&db, &key).unwrap();
        let store = Store::open_for_serving(DbLock::take(&db).unwrap(), &db, &key, true).unwrap();
        let copy = snapshot::copy_lock(&db, false).unwrap();
        assert!(store.legacy_history_pending().unwrap());
        assert_eq!(backfill_chunk(&store, false).unwrap(), None);
        assert!(store.legacy_history_pending().unwrap());
        drop(copy);
        assert_eq!(backfill_chunk(&store, false).unwrap(), Some(true));
        // The next owner can copy, and a checkpoint can truncate the WAL while the worker is idle.
        let _copy = snapshot::copy_lock(&db, false).unwrap();
        let conn = snapshot::open_keyed(&db, &key, snapshot::read_write()).unwrap();
        snapshot::checkpoint_checked(&conn).unwrap();
        assert_eq!(backfill_chunk(&store, false).unwrap(), Some(false));
    }

    #[test]
    fn the_search_words_move_only_when_nothing_is_in_the_way() {
        let dir = test_dir("hosted-search-move-");
        let db = dir.path().join("workspace.db");
        krnl_store::test_support::before_counted_words(&db, &[6; 32]);
        let store = Store::open(&db, &[6; 32]).unwrap();
        let (room, little) = (Some(ROOM), Some(ROOM - 1));
        // The fence, a copy, then too little room.
        assert_eq!(search_chunk(&store, true, room).unwrap(), None);
        let copy = snapshot::copy_lock(&db, false).unwrap();
        assert_eq!(search_chunk(&store, false, room).unwrap(), None);
        drop(copy);
        let wait = search_chunk(&store, false, little).unwrap_err();
        assert!(temporary_storage_error(&wait), "{wait:#}");
        assert_eq!(store.next_search_move().unwrap(), Some(SearchMove::Begin));

        // Clearing an old table gives room, so it does not wait for any.
        let mut cleared = 0;
        while let Some(next) = store.next_search_move().unwrap() {
            let clears = matches!(next, SearchMove::Clear(_));
            cleared += usize::from(clears);
            assert_eq!(search_chunk(&store, false, if clears { little } else { room }).unwrap(), Some(true));
        }
        assert!(cleared > 0);
        assert_eq!(search_chunk(&store, false, little).unwrap(), Some(false));
    }

    // A child process started while a copy or a backfill chunk holds its locks keeps copies of them until
    // it runs its program. Their end must still let the other side and offline maintenance in.
    #[cfg(unix)]
    #[test]
    fn finished_copies_and_chunks_let_each_other_in_while_a_child_process_holds_their_descriptors() {
        let dir = test_dir("hosted-copy-fork-");
        let db = dir.path().join("workspace.db");
        let copy = snapshot::copy_lock(&db, false).unwrap();
        let child = krnl_store::test_support::ForkedChild::start();
        drop(copy);
        let chunk = snapshot::try_backfill_lock(&db).unwrap();
        let offline = snapshot::copy_lock(&db, true).map(drop);
        drop(child);
        assert!(chunk.is_some(), "the finished copy still held the backfill lock");
        offline.unwrap();

        let child = krnl_store::test_support::ForkedChild::start();
        drop(chunk);
        let next = snapshot::try_backfill_lock(&db).unwrap().map(drop);
        drop(child);
        assert!(next.is_some(), "the finished chunk still held the backfill lock");
    }

    #[tokio::test]
    async fn backfill_retries_a_transient_sqlite_disk_full_error() {
        let shutdown = crate::shutdown::Shutdown::default();
        let mut attempts = 0;
        run_backfill("backfill", &shutdown, || {
            attempts += 1;
            use krnl_store::rusqlite::{ffi, Error};
            let attempt = attempts;
            async move {
                match attempt {
                    1 => Err(Error::SqliteFailure(ffi::Error::new(ffi::SQLITE_FULL), None).into()),
                    2 => Ok(Some(true)),
                    _ => Ok(Some(false)),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(attempts, 3);
    }
}
