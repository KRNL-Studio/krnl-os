//! Same-machine recovery for the desktop. Keep the database key and all local state.
//! There is no bundle, object store, owner change or writer handover.

use super::*;

pub fn needs_upgrade(lock: &DbLock, key: &[u8; 32]) -> Result<bool> {
    let reader = open_keyed(lock.path(), key, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    krnl_store::needs_upgrade(&reader)
}

/// Count committed pages still in the write-ahead log as well as the main file.
pub fn database_bytes(db: &Path, key: &[u8; 32]) -> Result<u64> {
    let reader = open_keyed(db, key, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let pages: u64 = reader.query_row("pragma page_count", [], |row| row.get(0))?;
    let size = reader.query_row("pragma cipher_page_size", [], |row| row.get::<_, String>(0))?.parse::<u64>()?;
    Ok(db.metadata()?.len().max(pages.saturating_mul(size)))
}

pub fn verify(path: &Path, key: &[u8; 32]) -> Result<()> {
    ensure!(path.symlink_metadata()?.is_file(), "expected a regular backup file");
    let (_, tables) = check_database(path, key)?;
    ensure!(tables > 0, "the backup has no tables");
    Ok(())
}

/// Publish only a complete, verified file. The desktop serialises copies for this home.
pub fn take(db: &Path, key: &[u8; 32], target: &Path) -> Result<()> {
    let staged = private_file(target, "backup")?;
    let result = (|| {
        vacuum_into(db, key, &staged)?;
        verify(&staged, key)?;
        fsync_file(&staged)?;
        ensure!(!target.try_exists()?, "backup already exists");
        fs::rename(&staged, target)?;
        sync_dir(&dir_of(target))
    })();
    remove_with_sidecars(&staged);
    result
}

/// The old database may be unreadable, so even a checkpoint can fail. Keep its raw files
/// together under the database and copy locks. The usual import marker blocks a restart
/// between detaching the old journals and publishing the checked file.
pub fn restore(lock: DbLock, key: &[u8; 32], source: &Path) -> Result<PathBuf> {
    let db = lock.path();
    lock.check_interrupted()?;
    let _offline = copy_lock(db, true)?;
    ensure!(
        !crate::hosted::fence_path(db).try_exists()?
            && !crate::moves::pending(db)
            && crate::moves::moved_to(db).is_none(),
        "this home is paused or has moved"
    );
    krnl_store::require_single_database_link(db)?;
    let staged = private_file(db, "restoring")?;
    let result = (|| {
        let mut out = fs::OpenOptions::new().write(true).open(&staged)?;
        std::io::copy(&mut fs::File::open(source)?, &mut out)?;
        out.sync_all()?;
        drop(out);
        verify(&staged, key)?;
        let kept = sibling(db, &format!(".replaced-{}", jiff::Timestamp::now().as_nanosecond()));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&kept)?;
        let original = kept.join(db.file_name().context("missing database name")?);
        let journals = ["-wal", "-shm", "-journal"];
        for suffix in std::iter::once("").chain(journals) {
            let from = sibling(db, suffix);
            if !suffix.is_empty() && !from.try_exists()? {
                continue;
            }
            let to = sibling(&original, suffix);
            fs::copy(from, &to)?;
            fsync_file(&to)?;
        }
        sync_dir(&kept)?;
        let marker = import_sentinel(db);
        write_durably(&marker, &serde_json::to_vec(&json!({ "rollback": original }))?)?;
        for suffix in journals {
            remove_if_there(&sibling(db, suffix))?;
        }
        fs::rename(&staged, db)?;
        sync_dir(&dir_of(db))?;
        remove_if_there(&marker)?;
        sync_dir(&dir_of(db))?;
        Ok(original)
    })();
    remove_with_sidecars(&staged);
    result
}
