//! Where krnld keeps its socket and its state on each platform.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Dirs {
    pub socket: PathBuf,
    pub state: PathBuf,
}

impl Dirs {
    /// Everything under one folder, for tests and for running a second krnld beside the first.
    pub fn under(root: &Path) -> Dirs {
        Dirs { socket: root.join("krnld.sock"), state: root.join("state") }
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
/// a link or belongs to someone else, so krnld's state and socket cannot be redirected or read.
pub fn private_dir(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let meta = fs::symlink_metadata(dir)?;
        let refuse =
            |why: &str| Err(io::Error::new(io::ErrorKind::PermissionDenied, format!("{} {why}", dir.display())));
        if !meta.file_type().is_dir() {
            return refuse("is a link or a file, not a folder");
        }
        if meta.uid() != uid() {
            return refuse("belongs to another user");
        }
        if meta.mode() & 0o777 != 0o700 {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
        }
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
}
