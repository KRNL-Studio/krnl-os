//! Where krnld keeps its socket and its state on each platform.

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
