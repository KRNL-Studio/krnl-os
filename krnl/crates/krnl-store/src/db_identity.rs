use std::collections::BTreeSet;
use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;
use std::sync::Mutex;

use anyhow::{bail, ensure, Context, Result};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct DatabaseFileId {
    pub volume: u64,
    pub index: u64,
}

impl DatabaseFileId {
    pub fn read(path: &Path) -> Result<Self> {
        Ok(path_info(path)?.0)
    }
}

/// An atomic replacement cannot update the other names of an inode.
pub fn require_single_database_link(path: &Path) -> Result<()> {
    let (_, links) = path_info(path)?;
    ensure!(links == 1, "{} has multiple hard links", path.display());
    Ok(())
}

pub(crate) struct IdentityLock {
    pub id: DatabaseFileId,
    handle: Option<File>,
}

// On Unix, closing any descriptor on an inode releases this process's SQLite POSIX locks.
// Detect a same-process alias before opening a competing descriptor.
static ACTIVE: Mutex<BTreeSet<DatabaseFileId>> = Mutex::new(BTreeSet::new());

impl IdentityLock {
    pub fn take(path: &Path, create: bool, protected: &[Self]) -> Result<Option<Self>> {
        let mut active = ACTIVE.lock().unwrap();
        let before = match path_info(path) {
            Ok((id, _)) => {
                if protected.iter().any(|lock| lock.id == id) {
                    return Ok(None);
                }
                ensure!(!active.contains(&id), "{} {}", path.display(), crate::ALREADY_OPEN);
                Some(id)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound && create => None,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let mut options = OpenOptions::new();
        options.read(true).write(true).create_new(before.is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            // Match SQLCipher's creation mode. The process umask still applies.
            options.mode(0o644);
        }
        let file = options.open(path)?;
        let (id, _) = info(&file)?;
        ensure!(before.is_none_or(|expected| expected == id), "{} changed while it was locked", path.display());
        match lock(&file) {
            Ok(true) => {
                active.insert(id);
                Ok(Some(Self { id, handle: Some(file) }))
            }
            Ok(false) => bail!("{} {}", path.display(), crate::ALREADY_OPEN),
            Err(error) => Err(error).with_context(|| format!("locking the file at {}", path.display())),
        }
    }
}

impl Drop for IdentityLock {
    fn drop(&mut self) {
        let mut active = ACTIVE.lock().unwrap();
        // Unlock before the close, so a child process that holds a copy of the descriptor (as one
        // started from another thread does until it runs its program) does not keep the lock.
        if let Some(file) = self.handle.take() {
            unlock(&file).ok();
        }
        active.remove(&self.id);
    }
}

#[cfg(unix)]
fn info(file: &File) -> io::Result<(DatabaseFileId, u64)> {
    Ok(unix_info(file.metadata()?))
}

#[cfg(unix)]
fn path_info(path: &Path) -> io::Result<(DatabaseFileId, u64)> {
    Ok(unix_info(path.metadata()?))
}

#[cfg(unix)]
fn unix_info(meta: std::fs::Metadata) -> (DatabaseFileId, u64) {
    use std::os::unix::fs::MetadataExt;
    (DatabaseFileId { volume: meta.dev(), index: meta.ino() }, meta.nlink())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn lock(file: &File) -> io::Result<bool> {
    // flock is independent of SQLite's POSIX byte-range locks.
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(std::fs::TryLockError::WouldBlock) => Ok(false),
        Err(std::fs::TryLockError::Error(e)) => Err(e),
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn unlock(file: &File) -> io::Result<()> {
    file.unlock()
}

/// The byte `lock` takes on Darwin, of the given lock type.
#[cfg(target_os = "macos")]
fn ofd_range(kind: libc::c_short) -> libc::flock {
    libc::flock { l_start: 1 << 62, l_len: 1, l_pid: 0, l_type: kind, l_whence: libc::SEEK_SET as _ }
}

#[cfg(target_os = "macos")]
fn lock(file: &File) -> io::Result<bool> {
    use std::os::fd::AsRawFd;

    // On Darwin flock conflicts with SQLite's low byte-range locks. An open-file-description
    // lock on a high byte leaves those alone and survives closes of SQLite's descriptors.
    let range = ofd_range(libc::F_WRLCK);
    // The descriptor and range both remain valid for this synchronous call.
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_OFD_SETLK, &range) } == 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    if matches!(error.raw_os_error(), Some(libc::EACCES | libc::EAGAIN)) {
        Ok(false)
    } else {
        Err(error)
    }
}

#[cfg(target_os = "macos")]
fn unlock(file: &File) -> io::Result<()> {
    use std::os::fd::AsRawFd;

    let range = ofd_range(libc::F_UNLCK);
    // The descriptor and range both remain valid for this synchronous call. Only this open file's
    // own lock goes: SQLite's byte-range locks belong to the process, not to it.
    if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_OFD_SETLK, &range) } == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn info(file: &File) -> io::Result<(DatabaseFileId, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
    let mut data = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    // The handle lives for the call and Win32 fills the structure on success.
    let success = unsafe { GetFileInformationByHandle(file.as_raw_handle(), data.as_mut_ptr()) };
    if success == 0 {
        return Err(io::Error::last_os_error());
    }
    let data = unsafe { data.assume_init() };
    let index = (u64::from(data.nFileIndexHigh) << 32) | u64::from(data.nFileIndexLow);
    Ok((DatabaseFileId { volume: u64::from(data.dwVolumeSerialNumber), index }, u64::from(data.nNumberOfLinks)))
}

#[cfg(windows)]
fn path_info(path: &Path) -> io::Result<(DatabaseFileId, u64)> {
    info(&File::open(path)?)
}

#[cfg(windows)]
fn lock(file: &File) -> io::Result<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::ERROR_LOCK_VIOLATION;
    use windows_sys::Win32::Storage::FileSystem::{LockFileEx, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY};
    use windows_sys::Win32::System::IO::{OVERLAPPED, OVERLAPPED_0, OVERLAPPED_0_0};
    // One byte well above SQLite's locking range and maximum database size.
    let mut range = OVERLAPPED {
        Anonymous: OVERLAPPED_0 { Anonymous: OVERLAPPED_0_0 { Offset: 0, OffsetHigh: 1 << 30 } },
        ..Default::default()
    };
    let success = unsafe {
        LockFileEx(file.as_raw_handle(), LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &mut range)
    };
    if success != 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
        Ok(false)
    } else {
        Err(error)
    }
}

// Windows passes a handle to a child process only when it is made inheritable, which this one is not,
// so the close releases the lock as before.
#[cfg(windows)]
fn unlock(_file: &File) -> io::Result<()> {
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt as _;

    #[test]
    fn database_creation_matches_sqlcipher_under_group_writable_umask() {
        const CHILD: &str = "KRNL_TEST_DB_CREATION_MODE_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let status = std::process::Command::new("sh")
                .args(["-c", r#"umask 0002; exec "$@""#, "sh"])
                .arg(std::env::current_exe().unwrap())
                .args(["--exact", "db_identity::tests::database_creation_matches_sqlcipher_under_group_writable_umask"])
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let dir = crate::test_support::test_dir("db-mode-");
        let sqlite = dir.path().join("sqlite.db");
        let workspace = dir.path().join("workspace.db");
        drop(crate::connect(&sqlite, &[3; 32]).unwrap());
        drop(crate::Store::open(&workspace, &[3; 32]).unwrap());
        let mode = |path: &Path| path.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&sqlite), 0o644);
        assert_eq!(mode(&workspace), mode(&sqlite));
    }
}
