//! Where krnld keeps its socket and its state on each platform.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The longest path a Unix socket can have. `sun_path` holds 104 bytes on macOS and 108 on Linux,
/// and the last of them ends the path.
pub const SOCKET_ROOM: usize = if cfg!(target_os = "macos") { 103 } else { 107 };

#[derive(Debug, Clone)]
pub struct Dirs {
    pub socket: PathBuf,
    pub state: PathBuf,
}

impl Dirs {
    /// Everything under one folder, for tests and for running a second krnld beside the first.
    /// The socket goes elsewhere when the folder's path is too long for it (`socket_in`).
    pub fn under(root: &Path) -> Dirs {
        Dirs { socket: socket_in(root), state: root.join("state") }
    }

    /// The defaults: the runtime folder for the socket and the state folder for sessions on
    /// Linux; one folder under Application Support on macOS.
    pub fn for_user() -> anyhow::Result<Dirs> {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        if cfg!(target_os = "macos") {
            let home = home.ok_or_else(|| anyhow::anyhow!("HOME is not set"))?;
            return Ok(Dirs::under(&home.join("Library/Application Support/KRNL")));
        }
        if cfg!(windows) {
            let local = std::env::var_os("LOCALAPPDATA").ok_or_else(|| anyhow::anyhow!("LOCALAPPDATA is not set"))?;
            return Ok(Dirs::under(&PathBuf::from(local).join("KRNL")));
        }
        let state = match std::env::var_os("XDG_STATE_HOME").filter(|v| !v.is_empty()) {
            Some(dir) => PathBuf::from(dir).join("krnl"),
            None => home.ok_or_else(|| anyhow::anyhow!("HOME is not set"))?.join(".local/state/krnl"),
        };
        let runtime = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).or_else(|| {
            let dir = PathBuf::from(format!("/run/user/{}", uid()));
            dir.is_dir().then_some(dir)
        });
        let socket = match runtime {
            Some(dir) => dir.join("krnl/krnld.sock"),
            None => state.join("krnld.sock"),
        };
        Ok(Dirs { socket, state })
    }
}

/// The socket of a krnld kept in `root`: `root/krnld.sock`, unless that path is longer than a
/// Unix socket's can be (`SOCKET_ROOM`). Then it is `/tmp/krnl-<uid>/<hash>.sock`, where the hash
/// is of `root`'s absolute path, so the daemon and every client given the same `--dir` work out
/// the same socket, with nothing to read or write first. /tmp, not the temp folder, as TMPDIR
/// differs between a service and a shell. It is safe to share: the daemon makes the folder this
/// user's alone, and refuses one that is a link or another user's (`private_dir`, from
/// `daemon::listen`), and a client talks only to a krnld this user runs (`client::connect_local`).
fn socket_in(root: &Path) -> PathBuf {
    #[cfg(unix)]
    {
        // The absolute path decides, so a `--dir` given from another folder, or with a `.` or a
        // trailing slash in it, finds the same socket.
        let whole = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
        let whole: PathBuf = whole.components().collect();
        if whole.join("krnld.sock").as_os_str().len() > SOCKET_ROOM {
            return short_socket(&whole);
        }
    }
    root.join("krnld.sock")
}

/// `/tmp/krnl-<uid>/<hash>.sock` for the absolute folder `whole`: 16 hex digits of its SHA-256,
/// which a different folder shares by chance once in 2^64.
#[cfg(unix)]
fn short_socket(whole: &Path) -> PathBuf {
    use sha2::{Digest, Sha256};
    use std::os::unix::ffi::OsStrExt;
    let hash = Sha256::digest(whole.as_os_str().as_bytes());
    PathBuf::from(format!("/tmp/krnl-{}/{}.sock", uid(), hex::encode(&hash[..8])))
}

/// Opens `file` (made if need be, this user's alone) and waits until this process holds its
/// lock, which lasts until the file is closed.
#[cfg(unix)]
pub fn lock(file: &Path) -> io::Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::os::unix::io::AsRawFd;
    let held = fs::OpenOptions::new().create(true).truncate(false).write(true).mode(0o600).open(file)?;
    // SAFETY: flock(2) on a descriptor we own; the lock goes when `held` is closed.
    if unsafe { libc::flock(held.as_raw_fd(), libc::LOCK_EX) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(held)
}

#[cfg(unix)]
pub fn uid() -> u32 {
    // SAFETY: getuid(2) cannot fail and touches no memory.
    unsafe { libc::getuid() }
}

#[cfg(not(unix))]
pub fn uid() -> u32 {
    0
}

/// Makes `dir` if need be and makes it this user's alone (mode 0700). Refuses a folder that is
/// a link or belongs to someone else, and a path that another user could redirect (see
/// `trusted_path`), so krnld's state and socket cannot be moved or read.
pub fn private_dir(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = fs::symlink_metadata(dir)?;
        if !meta.file_type().is_dir() {
            return refuse(dir, "is a link or a file, not a folder");
        }
        if meta.uid() != uid() {
            return refuse(dir, "belongs to another user");
        }
        if let Some(parent) = std::path::absolute(dir)?.parent() {
            trusted_path(parent)?;
        }
        if meta.mode() & 0o777 != 0o700 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

#[cfg(unix)]
fn refuse(path: &Path, why: &str) -> io::Result<()> {
    Err(io::Error::new(io::ErrorKind::PermissionDenied, format!("{} {why}", path.display())))
}

/// Checks that no other user can change where `path` leads, so it is safe to open again later by
/// name. Every folder on the way, and every link followed, belongs to this user or to root. A
/// folder others may write to must be sticky (like /tmp), so they cannot rename what is not
/// theirs. A folder only this user's own group may write to is allowed, as systems that give each
/// user a group of their own make them.
/// Refuses a file whose contents another user could choose: it, or a link on the way to it,
/// belongs to someone other than this user or root, it can be written by other users, or a
/// folder on its path could be redirected (see `trusted_path`). A missing file is `NotFound`.
#[cfg(unix)]
pub(crate) fn trusted_file(file: &Path) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    // SAFETY: getgid(2) cannot fail and touches no memory.
    let my_group = unsafe { libc::getgid() };
    let mut at = std::path::absolute(file)?;
    for _ in 0..40 {
        let folder = at.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("/"));
        trusted_path(&folder)?;
        let meta = fs::symlink_metadata(&at)?;
        if meta.uid() != uid() && meta.uid() != 0 {
            return refuse(&at, "belongs to another user");
        }
        if meta.file_type().is_symlink() {
            at = folder.join(fs::read_link(&at)?);
            continue;
        }
        if meta.mode() & 0o002 != 0 || (meta.mode() & 0o020 != 0 && meta.gid() != my_group) {
            return refuse(&at, "can be changed by other users");
        }
        return Ok(());
    }
    refuse(file, "goes through too many links")
}

#[cfg(unix)]
fn trusted_path(path: &Path) -> io::Result<()> {
    use std::ffi::OsString;
    use std::os::unix::fs::MetadataExt;
    use std::path::Component;

    fn parts(path: &Path) -> Vec<OsString> {
        let mut out: Vec<OsString> = path
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s.to_os_string()),
                Component::ParentDir => Some("..".into()),
                _ => None,
            })
            .collect();
        out.reverse();
        out
    }
    // SAFETY: getgid(2) cannot fail and touches no memory.
    let (me, my_group) = (uid(), unsafe { libc::getgid() });
    let check_folder = |at: &Path| -> io::Result<()> {
        let meta = fs::symlink_metadata(at)?;
        if meta.uid() != me && meta.uid() != 0 {
            return refuse(at, "belongs to another user");
        }
        let others_write = meta.mode() & 0o002 != 0 || (meta.mode() & 0o020 != 0 && meta.gid() != my_group);
        if others_write && meta.mode() & 0o1000 == 0 {
            return refuse(at, "can be changed by other users");
        }
        Ok(())
    };
    let mut at = PathBuf::from("/");
    check_folder(&at)?;
    let mut todo = parts(path);
    let mut links = 0;
    while let Some(part) = todo.pop() {
        if part == ".." {
            at.pop();
            continue;
        }
        let next = at.join(&part);
        let meta = fs::symlink_metadata(&next)?;
        if meta.file_type().is_symlink() {
            if meta.uid() != me && meta.uid() != 0 {
                return refuse(&next, "is a link another user made");
            }
            links += 1;
            if links > 40 {
                return refuse(path, "goes through too many links");
            }
            let target = fs::read_link(&next)?;
            if target.is_absolute() {
                at = PathBuf::from("/");
            }
            todo.extend(parts(&target));
            continue;
        }
        if !meta.is_dir() {
            return refuse(&next, "is not a folder");
        }
        check_folder(&next)?;
        at = next;
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn temp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("krnld-paths-{name}-{}-{:x}", std::process::id(), rand::random::<u64>()))
    }

    /// A folder under the temp folder whose path is `len` bytes long, or a little longer when the
    /// temp folder's own path leaves no room. Nothing is made.
    fn long(len: usize) -> PathBuf {
        let base = temp("long");
        let pad = len.saturating_sub(base.as_os_str().len() + 1).max(1);
        base.join("d".repeat(pad))
    }

    #[test]
    fn a_short_folder_keeps_its_socket_inside() {
        let dirs = Dirs::under(Path::new("/srv/k"));
        assert_eq!((dirs.socket, dirs.state), (PathBuf::from("/srv/k/krnld.sock"), PathBuf::from("/srv/k/state")));
    }

    #[test]
    fn a_long_folder_has_its_socket_where_one_fits() {
        let root = long(120);
        assert!(root.join("krnld.sock").as_os_str().len() > SOCKET_ROOM, "the folder is too long for a socket");
        let dirs = Dirs::under(&root);
        assert!(dirs.socket.as_os_str().len() <= SOCKET_ROOM, "{} fits", dirs.socket.display());
        let mine = PathBuf::from(format!("/tmp/krnl-{}", uid()));
        assert_eq!(dirs.socket.parent(), Some(mine.as_path()), "in this user's own folder");
        assert_eq!(dirs.state, root.join("state"), "the state stays in the folder");
        assert_eq!(Dirs::under(&root).socket, dirs.socket, "it is worked out alike every time");
        assert_ne!(Dirs::under(&long(120)).socket, dirs.socket, "another folder has another socket");
    }

    #[test]
    fn a_long_folder_named_another_way_has_the_same_socket() {
        let root = long(120);
        let socket = Dirs::under(&root).socket;
        let mut slashed = root.clone().into_os_string();
        slashed.push("/");
        assert_eq!(Dirs::under(Path::new(&slashed)).socket, socket, "with a trailing slash");
        let dotted = root.parent().unwrap().join(".").join(root.file_name().unwrap());
        assert_eq!(Dirs::under(&dotted).socket, socket, "with a . in it");
    }

    #[test]
    fn a_private_folder_is_made_owner_only() {
        let dir = temp("open");
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        private_dir(&dir).unwrap();
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_link_is_refused_as_a_private_folder() {
        let (target, link) = (temp("target"), temp("link"));
        fs::create_dir_all(&target).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert_eq!(private_dir(&link).unwrap_err().kind(), io::ErrorKind::PermissionDenied);
        assert_ne!(fs::metadata(&target).unwrap().permissions().mode() & 0o777, 0o700, "the target is untouched");
        fs::remove_file(&link).unwrap();
        fs::remove_dir_all(&target).unwrap();
    }

    #[test]
    fn a_folder_inside_one_others_could_rename_is_refused() {
        let shared = temp("shared");
        fs::create_dir_all(&shared).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o777)).unwrap();
        let err = private_dir(&shared.join("krnl")).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "{err}");
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o1777)).unwrap();
        private_dir(&shared.join("krnl")).expect("a sticky shared folder, like /tmp, is fine");
        fs::remove_dir_all(&shared).unwrap();
    }

    #[test]
    fn a_folder_reached_through_a_link_is_checked_where_the_link_leads() {
        let (open, link) = (temp("open"), temp("via"));
        fs::create_dir_all(&open).unwrap();
        fs::set_permissions(&open, fs::Permissions::from_mode(0o777)).unwrap();
        std::os::unix::fs::symlink(&open, &link).unwrap();
        let err = private_dir(&link.join("krnl")).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied, "{err}");
        fs::set_permissions(&open, fs::Permissions::from_mode(0o700)).unwrap();
        private_dir(&link.join("krnl")).expect("a link this user made to a folder of theirs is fine");
        fs::remove_file(&link).unwrap();
        fs::remove_dir_all(&open).unwrap();
    }
}
