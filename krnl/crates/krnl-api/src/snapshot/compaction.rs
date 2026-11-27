//! Offline compaction reuses the snapshot replacement lock and rename. Its rollback file is
//! disposable after commit and can be moved back without allocating another copy.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{ensure, Context, Result};
use krnl_store::{require_single_database_link, DatabaseFileId, DbLock, Store};
use serde::{Deserialize, Serialize};

use super::{
    available_bytes, check, check_compaction_space, check_interrupted, dir_of, file_sha256, fsync_file,
    import_sentinel, name_replacement, open_keyed, remove_if_there, sibling, sync_dir,
};

const PROTOCOL: &str = "krnl-compaction-v1";

#[derive(Deserialize, Serialize)]
struct Note {
    kind: String,
    rollback: PathBuf,
    before: u64,
    after: u64,
    backup: u64,
}

pub(crate) struct Stage {
    db: PathBuf,
    dir: PathBuf,
    owner: PathBuf,
    file: PathBuf,
    partial: PathBuf,
    rollback: PathBuf,
    note_tmp: PathBuf,
    committed: PathBuf,
    sentinel: PathBuf,
    can_reap: bool,
}

impl Stage {
    pub(crate) fn take(db: &Path, lock: &mut DbLock, key: &[u8; 32]) -> Result<Self> {
        let dir = sibling(db, ".krnl-compacting");
        let mut stage = Self {
            db: db.to_owned(),
            owner: dir.join("krnl-os-vacuum-v1"),
            file: dir.join("workspace.db"),
            partial: dir.join("rollback.tmp"),
            rollback: dir.join("rollback.db"),
            note_tmp: dir.join("note.tmp"),
            committed: dir.join("committed"),
            sentinel: import_sentinel(db),
            dir,
            can_reap: false,
        };
        if stage.sentinel.symlink_metadata().is_ok() {
            let Some(note) = stage.read_note()? else {
                check_interrupted(db)?;
                anyhow::bail!("the compaction marker changed while it was read");
            };
            ensure!(stage.owned()?, "the interrupted compaction has no owned staging directory");
            // Authenticate the file recovery will keep, even if the replacement was damaged.
            let source = stage.recovery_source(&note)?;
            drop(open_keyed(source, key, krnl_store::rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?);
            stage.recover(&note, lock)?;
        } else {
            check_interrupted(db)?;
            stage.ensure_owned()?;
            // A previous process may have unlinked the sentinel without syncing the directory.
            sync_dir(&dir_of(db))?;
        }
        stage.can_reap = true;
        stage.clear_files()?;
        require_single_database_link(db)?;
        Ok(stage)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.file
    }

    pub(crate) fn can_link(&self) -> Result<bool> {
        #[cfg(test)]
        if force_copy() {
            return Ok(false);
        }
        if fs::hard_link(&self.db, &self.file).is_ok() {
            remove_if_there(&self.file)?;
            return Ok(true);
        }
        Ok(false)
    }

    pub(crate) fn install(&mut self, lock: &mut DbLock, key: &[u8; 32], use_link: bool) -> Result<()> {
        // Both databases are closed and the old WAL has been folded in.
        fsync_file(&self.db)?;
        fsync_file(&self.file)?;
        let want = check(&self.file, key)?.sha256;
        let before = DatabaseFileId::read(&self.db)?;
        let after = DatabaseFileId::read(&self.file)?;
        ensure!(before.volume == after.volume && before != after, "invalid compaction file identities");
        if !use_link || fs::hard_link(&self.db, &self.partial).is_err() {
            let dir = dir_of(&self.db);
            check_compaction_space(&dir, self.db.metadata()?.len(), available_bytes(&dir))?;
            #[cfg(test)]
            if cut_is("copy-in-progress") {
                fs::write(&self.partial, b"partial")?;
                cut("copy-in-progress");
            }
            fs::copy(&self.db, &self.partial).context("making the compaction rollback copy")?;
        }
        cut("rollback-temporary");
        fsync_file(&self.partial)?;
        fs::rename(&self.partial, &self.rollback)?;
        sync_dir(&self.dir)?;
        cut("rollback-durable");
        let backup = DatabaseFileId::read(&self.rollback)?;
        ensure!(backup.volume == before.volume && backup != after, "invalid compaction rollback identity");
        let note = Note {
            kind: PROTOCOL.into(),
            rollback: self.rollback.clone(),
            before: before.index,
            after: after.index,
            backup: backup.index,
        };
        use std::io::Write;
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&self.note_tmp)?;
        file.write_all(&serde_json::to_vec(&note)?)?;
        file.sync_all()?;
        drop(file);
        self.can_reap = false;
        fs::rename(&self.note_tmp, &self.sentinel)?;
        cut("marker-published");
        sync_dir(&dir_of(&self.db))?;
        cut("marker-durable");
        let installed = (|| {
            #[cfg(test)]
            if cut_is("rename-error") {
                anyhow::bail!("injected disk space error before rename");
            }
            name_replacement(&self.db, &self.file)?;
            cut("replacement-durable");
            #[cfg(test)]
            if cut_is("rollback-rename") || cut_is("rollback-named") {
                anyhow::bail!("injected validation failure");
            }
            lock.protect_replacement()?;
            let (_, got) = file_sha256(&self.db)?;
            ensure!(got == want, "the installed database differs from the one staged");
            Ok(())
        })();
        if let Err(err) = installed {
            self.recover(&note, lock).context("restoring the original compaction database")?;
            self.can_reap = true;
            return Err(err.context("the compaction was rolled back"));
        }
        Ok(())
    }

    pub(crate) fn finish(mut self, lock: DbLock, key: &[u8; 32]) -> Result<DbLock> {
        match Store::try_open_compacted(lock, key) {
            Ok(store) => {
                let lock = store.into_lock();
                fsync_file(&self.db)?;
                let marker = fs::OpenOptions::new().write(true).create_new(true).open(&self.committed)?;
                marker.sync_all()?;
                sync_dir(&self.dir)?;
                cut("commit-durable");
                self.remove_marker()?;
                self.can_reap = true;
                Ok(lock)
            }
            Err((mut lock, err)) => {
                let note = self.read_note()?.context("the compaction marker is missing")?;
                self.recover(&note, &mut lock).context("restoring the original compaction database")?;
                self.can_reap = true;
                drop(self);
                Err(err.context("the compacted file could not be opened as a workspace and was rolled back"))
            }
        }
    }

    fn read_note(&self) -> Result<Option<Note>> {
        let meta = self.sentinel.symlink_metadata()?;
        if !meta.is_file() || meta.len() > 64 * 1024 {
            return Ok(None);
        }
        Ok(serde_json::from_slice::<Note>(&fs::read(&self.sentinel)?)
            .ok()
            .filter(|note| note.kind == PROTOCOL && note.rollback == self.rollback))
    }

    fn recovery_source(&self, note: &Note) -> Result<&Path> {
        let live = DatabaseFileId::read(&self.db)?;
        if self.committed.try_exists()? {
            ensure!(
                self.committed.symlink_metadata()?.is_file() && live.index == note.after,
                "the committed compaction database changed"
            );
            return Ok(&self.db);
        }
        if live.index == note.after {
            require_single_database_link(&self.db)?;
            ensure!(self.rollback.symlink_metadata()?.is_file(), "the compaction rollback is not a regular file");
            let backup = DatabaseFileId::read(&self.rollback)?;
            ensure!(backup.volume == live.volume && backup.index == note.backup, "the compaction rollback changed");
            Ok(&self.rollback)
        } else {
            // Either the first rename never happened, or a previous recovery already put it back.
            ensure!(live.index == note.before || live.index == note.backup, "the workspace changed during compaction");
            Ok(&self.db)
        }
    }

    fn recover(&self, note: &Note, lock: &mut DbLock) -> Result<()> {
        if self.recovery_source(note)? == self.rollback {
            for suffix in ["-wal", "-shm", "-journal"] {
                remove_if_there(&sibling(&self.db, suffix))?;
            }
            fs::rename(&self.rollback, &self.db).context("putting back the compaction rollback")?;
            cut("rollback-named");
            sync_dir(&dir_of(&self.db))?;
            sync_dir(&self.dir)?;
            cut("rollback-rename");
            lock.protect_replacement()?;
        } else {
            sync_dir(&self.dir)?;
            sync_dir(&dir_of(&self.db))?;
        }
        self.remove_marker()
    }

    fn remove_marker(&self) -> Result<()> {
        remove_if_there(&self.sentinel)?;
        cut("marker-unlinked");
        sync_dir(&dir_of(&self.db))
    }

    fn owned(&self) -> Result<bool> {
        Ok(self.dir.symlink_metadata()?.is_dir()
            && self.owner.symlink_metadata().is_ok_and(|meta| meta.is_dir())
            && fs::read_dir(&self.owner)?.next().is_none())
    }

    fn ensure_owned(&self) -> Result<()> {
        #[cfg(unix)]
        let created = std::os::unix::fs::DirBuilderExt::mode(&mut fs::DirBuilder::new(), 0o700).create(&self.dir);
        #[cfg(not(unix))]
        let created = fs::create_dir(&self.dir);
        match created {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        ensure!(self.dir.symlink_metadata()?.is_dir(), "{} is not a compaction directory", self.dir.display());
        if !self.owned()? {
            // A process can stop after mkdir but before adding the owner marker.
            ensure!(
                fs::read_dir(&self.dir)?.next().is_none(),
                "{} is not an empty compaction directory",
                self.dir.display()
            );
            fs::create_dir(&self.owner)?;
            sync_dir(&self.dir)?;
        }
        sync_dir(&dir_of(&self.db))
    }

    fn clear_files(&self) -> Result<()> {
        for file in [&self.file, &self.rollback] {
            for suffix in ["", "-wal", "-shm", "-journal"] {
                remove_if_there(&sibling(file, suffix))?;
            }
        }
        for path in [&self.partial, &self.note_tmp, &self.committed] {
            remove_if_there(path)?;
        }
        sync_dir(&self.dir)
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        if self.can_reap && self.clear_files().is_ok() && fs::remove_dir(&self.owner).is_ok() {
            let _ = fs::remove_dir(&self.dir);
        }
    }
}

#[cfg(test)]
pub(crate) fn cut_is(point: &str) -> bool {
    std::env::var("KRNL_TEST_COMPACTION_CUT").as_deref() == Ok(point)
}

#[cfg(test)]
fn force_copy() -> bool {
    std::env::var_os("KRNL_TEST_COMPACTION_CUT").is_some()
}

pub(super) fn cut(_point: &str) {
    #[cfg(test)]
    if cut_is(_point) {
        // Tests run this in a child process so destructors cannot tidy up the crash.
        #[cfg(unix)]
        unsafe {
            assert_eq!(nix::libc::kill(nix::libc::getpid(), nix::libc::SIGKILL), 0);
            // Wait for delivery rather than racing the signal with a normal exit.
            loop {
                nix::libc::pause();
            }
        }
        #[cfg(not(unix))]
        std::process::exit(77);
    }
}
