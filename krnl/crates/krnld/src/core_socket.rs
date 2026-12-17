//! The KRNL OS app's core on this computer, reached through its own Unix socket.
//!
//! The desktop app's core listens on a port of 127.0.0.1, which any account on the computer may bind
//! while the app is closed. So a home that is the app's own core (`coreSocket` in its config, which the
//! app sets when it pairs krnld) is never reached over TCP: every request to it, the live socket and a
//! run's tools go through the core's socket in the app's private folder.
//!
//! Before each use krnld checks that no other account could have put that socket there or can move
//! it: it is a socket, it and every link on the way belong to this account (or root), and no folder on
//! its path can be changed by another account (`paths::trusted_file`). That check lets a folder's group
//! write to it when the group is this account's own, and on macOS every account shares one (`staff`),
//! so here no folder on the socket's real path may be written by its group or others at all, unless it
//! is root's and sticky, as /tmp is (`no_one_else_writes`). Then nothing can swap the socket between
//! the check and the connection. A socket file is made by the process that listens on it, so one that
//! passes was made by a program of this account's own, the same account that can read the device key
//! anyway. A connection krnld opens itself (the live socket's) also checks who listens, through the
//! kernel. If any check fails, nothing is sent.

use std::path::Path;

use anyhow::{bail, Context};

/// Whether the socket at `path` is safe to send this home's key through, saying why not.
pub fn check(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::FileTypeExt;
    if !path.is_absolute() {
        bail!("the core's socket {} is not an absolute path", path.display());
    }
    crate::paths::trusted_file(path).with_context(|| format!("the core's socket {} is not usable", path.display()))?;
    no_one_else_writes(path).with_context(|| format!("the core's socket {} is not usable", path.display()))?;
    let meta = std::fs::metadata(path).with_context(|| format!("cannot read {}", path.display()))?;
    if !meta.file_type().is_socket() {
        bail!("{} is not a socket", path.display());
    }
    Ok(())
}

/// Every folder on the real path to `path` belongs to this account or root, and only its owner can
/// write to it, unless it is root's and sticky (/tmp), where no one can move what another made.
fn no_one_else_writes(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let folder = path.parent().context("a socket's path has a folder")?;
    let real = std::fs::canonicalize(folder).with_context(|| format!("cannot read {}", folder.display()))?;
    for at in real.ancestors() {
        let meta = std::fs::metadata(at).with_context(|| format!("cannot read {}", at.display()))?;
        if meta.uid() != crate::paths::uid() && meta.uid() != 0 {
            bail!("{} belongs to another account", at.display());
        }
        let sticky_root = meta.uid() == 0 && meta.mode() & 0o1000 != 0;
        if meta.mode() & 0o022 != 0 && !sticky_root {
            bail!("{} can be changed by other accounts", at.display());
        }
    }
    Ok(())
}

/// A connection to the core's socket, once `check` passes and the program listening on it is known to
/// run as this account.
pub async fn connect(path: &Path) -> anyhow::Result<tokio::net::UnixStream> {
    check(path)?;
    let io = tokio::net::UnixStream::connect(path)
        .await
        .with_context(|| format!("KRNL OS does not answer at {}", path.display()))?;
    let owner = io.peer_cred().with_context(|| format!("could not tell who listens at {}", path.display()))?;
    if owner.uid() != crate::paths::uid() {
        bail!("the socket at {} belongs to another account", path.display());
    }
    Ok(io)
}

/// `builder`, sending every request through `socket` when the home has one. The caller checks the
/// socket before each request (`check`).
pub fn client(builder: reqwest::ClientBuilder, socket: Option<&Path>) -> reqwest::ClientBuilder {
    match socket {
        Some(path) => builder.unix_socket(path),
        None => builder,
    }
}

/// Whether a home at `url` may be reached through a socket: only this computer's own KRNL OS over
/// plain http. A home elsewhere is reached over https, where TLS names the server.
pub fn may_have_socket(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| u.scheme() == "http" && crate::homes::is_loopback(&u))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn folder(name: &str) -> std::path::PathBuf {
        let id = uuid::Uuid::now_v7().simple().to_string();
        let dir = std::env::temp_dir().join(format!("krnld-cs-{name}-{}", &id[20..]));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::canonicalize(dir).unwrap()
    }

    #[tokio::test]
    async fn only_a_socket_of_this_accounts_in_a_folder_no_one_else_can_change_passes() {
        let dir = folder("check");
        let socket = dir.join("core.sock");
        assert!(check(&socket).is_err(), "a missing socket passed");
        let _listener = tokio::net::UnixListener::bind(&socket).unwrap();
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        check(&socket).unwrap();
        connect(&socket).await.unwrap();
        assert!(check(Path::new("core.sock")).is_err(), "a relative path passed");

        // A plain file is not a socket.
        let file = dir.join("core.file");
        std::fs::write(&file, "").unwrap();
        assert!(check(&file).unwrap_err().to_string().contains("is not a socket"));

        // A folder any account may write to, and which is not sticky, could have its socket swapped.
        let open = dir.join("open");
        std::fs::create_dir(&open).unwrap();
        let swapped = open.join("core.sock");
        let _other = tokio::net::UnixListener::bind(&swapped).unwrap();
        std::fs::set_permissions(&swapped, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o777)).unwrap();
        let e = check(&swapped).unwrap_err();
        assert!(format!("{e:#}").contains("can be changed by other users"), "{e:#}");
        assert!(connect(&swapped).await.is_err());

        // Nor may its group write to it, even this account's own group: on macOS every account is in it.
        let shared = dir.join("shared");
        std::fs::create_dir(&shared).unwrap();
        std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o700)).unwrap();
        let in_shared = shared.join("core.sock");
        let _third = tokio::net::UnixListener::bind(&in_shared).unwrap();
        std::fs::set_permissions(&in_shared, std::fs::Permissions::from_mode(0o600)).unwrap();
        check(&in_shared).unwrap();
        std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o770)).unwrap();
        let e = check(&in_shared).unwrap_err();
        assert!(format!("{e:#}").contains("can be changed by other accounts"), "{e:#}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_this_computers_own_core_over_http_may_have_a_socket() {
        for yes in ["http://127.0.0.1:4001", "http://localhost:9", "http://[::1]:3"] {
            assert!(may_have_socket(yes), "{yes}");
        }
        for no in ["https://127.0.0.1:4001", "https://os.krnl.studio", "http://192.0.2.1:80", "not a url"] {
            assert!(!may_have_socket(no), "{no}");
        }
    }
}
