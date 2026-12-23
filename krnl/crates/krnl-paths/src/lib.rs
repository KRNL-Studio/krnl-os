//! Checks for private folders, trusted files and the desktop core's socket.

use std::fs;
use std::io;
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;

#[cfg(unix)]
use anyhow::{bail, Context};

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

/// Refuses a file whose contents another user could choose: it, or a link on the way to it,
/// belongs to someone other than this user or root, it can be written by other users, or a
/// folder on its path could be redirected (see `trusted_path`). A missing file is `NotFound`.
#[cfg(unix)]
pub fn trusted_file(file: &Path) -> io::Result<()> {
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

/// Checks that no other user can change where `path` leads, so it is safe to open again later by
/// name. Every folder on the way, and every link followed, belongs to this user or to root. A
/// folder others may write to must be sticky (like /tmp), so they cannot rename what is not
/// theirs. A folder only this user's own group may write to is allowed, as systems that give each
/// user a group of their own make them.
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

/// Whether the socket at `path` is safe to send this home's key through, saying why not.
#[cfg(unix)]
pub fn check_socket(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::FileTypeExt;
    if !path.is_absolute() {
        bail!("the core's socket {} is not an absolute path", path.display());
    }
    trusted_file(path).with_context(|| format!("the core's socket {} is not usable", path.display()))?;
    no_one_else_writes(path.parent().context("a socket's path has a folder")?)
        .with_context(|| format!("the core's socket {} is not usable", path.display()))?;
    let meta = std::fs::metadata(path).with_context(|| format!("cannot read {}", path.display()))?;
    if !meta.file_type().is_socket() {
        bail!("{} is not a socket", path.display());
    }
    Ok(())
}

/// Check the existing folder before the app creates a private socket folder inside it.
#[cfg(unix)]
pub fn check_socket_parent(folder: &Path) -> anyhow::Result<()> {
    if !folder.is_absolute() {
        bail!("the core's socket folder {} is not an absolute path", folder.display());
    }
    trusted_path(folder)?;
    no_one_else_writes(folder)
}

/// Every folder on the real path to `folder` belongs to this account or root, and only its owner can
/// write to it, unless it is root's and sticky (/tmp), where no one can move what another made.
#[cfg(unix)]
fn no_one_else_writes(folder: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let real = std::fs::canonicalize(folder).with_context(|| format!("cannot read {}", folder.display()))?;
    for at in real.ancestors() {
        let meta = std::fs::metadata(at).with_context(|| format!("cannot read {}", at.display()))?;
        if meta.uid() != uid() && meta.uid() != 0 {
            bail!("{} belongs to another account", at.display());
        }
        let sticky_root = meta.uid() == 0 && meta.mode() & 0o1000 != 0;
        if meta.mode() & 0o022 != 0 && !sticky_root {
            bail!("{} can be changed by other accounts", at.display());
        }
    }
    Ok(())
}
