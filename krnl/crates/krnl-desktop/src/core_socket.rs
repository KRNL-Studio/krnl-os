//! The core's own Unix socket, for krnld on this computer (`krnld pair --core-socket`, docs/krnld.md).
//!
//! The core listens on a port of 127.0.0.1, which any account on the computer may take while the app
//! is closed. The socket is in a folder only this account can open, so a krnld that reaches the core
//! through it knows it is this app's core, and never sends the device key to anything else. It sits in
//! krnld's folder beside the database when that path is safe and fits, or in a private runtime
//! folder. The app gives krnld its path (local_runner.rs).
//! Off Unix there is none. The app runs no krnld there.

use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;
use std::sync::Arc;

use krnl_api::App;

/// The core's socket, bound for as long as the app runs.
#[cfg(unix)]
pub struct Bound {
    path: PathBuf,
    listener: std::os::unix::net::UnixListener,
}

/// There is no socket off Unix.
#[cfg(not(unix))]
pub enum Bound {}

impl Bound {
    pub fn path(&self) -> &Path {
        #[cfg(unix)]
        return &self.path;
        #[cfg(not(unix))]
        match *self {}
    }

    /// Serves `app` on the socket until it shuts down. A move makes a new core, which is served on the
    /// same socket again, so krnld's path never changes while the app runs.
    pub fn serve(&self, app: &Arc<App>) -> Option<tokio::task::JoinHandle<()>> {
        #[cfg(unix)]
        {
            let listener = self.listener.try_clone().and_then(|l| {
                l.set_nonblocking(true)?;
                tokio::net::UnixListener::from_std(l)
            });
            match listener {
                Ok(l) => Some(krnl_api::serve_unix(app.clone(), l)),
                Err(error) => {
                    tracing::warn!(%error, "the core cannot serve on {}", self.path.display());
                    None
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = app;
            match *self {}
        }
    }
}

/// The core's socket for the database at `db`, bound, or none: off Unix, or when it cannot be made. Then
/// krnld cannot reach this core until it can, as it never falls back to TCP.
pub fn bind_for(db: &Path) -> Option<Bound> {
    #[cfg(unix)]
    {
        for path in paths_for(db) {
            match bind(&path) {
                Ok(bound) => return Some(bound),
                Err(error) => tracing::debug!("cannot bind {}: {error:#}", path.display()),
            }
        }
        tracing::warn!("krnld cannot reach this core: no usable socket path");
        None
    }
    #[cfg(not(unix))]
    {
        let _ = db;
        None
    }
}

/// Try beside the database first. A socket needs a short path, with no parent another account
/// could change. The alternatives keep the same name for this database across launches.
#[cfg(unix)]
fn paths_for(db: &Path) -> impl Iterator<Item = PathBuf> {
    use sha2::Digest;
    let dir = db.parent().unwrap_or(Path::new(".")).join("krnld");
    let digest = sha2::Sha256::digest(dir.as_os_str().as_encoded_bytes());
    let name = format!("{}-core.sock", hex::encode(&digest[..8]));
    let private = format!("krnl-{}", krnl_paths::uid());
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    let mut bases = vec![std::env::temp_dir(), PathBuf::from("/tmp")];
    if let Some(runtime) = runtime {
        bases.insert(0, runtime);
    }
    bases.dedup();
    let short = bases.into_iter().map(move |base| base.join(&private).join(&name));
    std::iter::once(dir.join("core.sock")).chain(short).filter(|p| p.is_absolute() && p.as_os_str().len() <= 100)
}

/// Binds the socket at `path`, in a folder of this account's own that only it can open (700), and
/// readable and writable by this account alone (600). The last launch's socket is replaced. Anything
/// else in its place, or a folder that is a link or another account's, is refused.
#[cfg(unix)]
pub fn bind(path: &Path) -> anyhow::Result<Bound> {
    use anyhow::{bail, Context};
    use std::io::ErrorKind;
    use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};

    let uid = krnl_paths::uid();
    let dir = path.parent().context("the core's socket has no folder")?;
    // Check the existing parents before changing anything in the socket folder.
    krnl_paths::check_socket_parent(dir.parent().context("the socket folder has no parent")?)?;
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Err(e) if e.kind() != ErrorKind::AlreadyExists => {
            return Err(e).with_context(|| format!("could not make {}", dir.display()));
        }
        _ => {}
    }
    let meta = std::fs::symlink_metadata(dir).with_context(|| format!("cannot read {}", dir.display()))?;
    if !meta.is_dir() {
        bail!("{} is not a folder", dir.display());
    }
    if meta.uid() != uid {
        bail!("{} belongs to another account", dir.display());
    }
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
        .with_context(|| format!("could not make {} private", dir.display()))?;
    match std::fs::symlink_metadata(path) {
        // The last launch's: nothing listens on it now, as this database is open only here.
        Ok(m) if m.file_type().is_socket() && m.uid() == uid => {
            std::fs::remove_file(path).with_context(|| format!("could not remove {}", path.display()))?;
        }
        Ok(_) => bail!("{} is in the way of the core's socket", path.display()),
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e).with_context(|| format!("cannot read {}", path.display())),
    }
    let listener = std::os::unix::net::UnixListener::bind(path)
        .with_context(|| format!("could not listen on {}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .with_context(|| format!("could not make {} private", path.display()))?;
    krnl_paths::check_socket(path)?;
    Ok(Bound { path: path.to_owned(), listener })
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};

    use super::*;

    /// A short folder of the test's own, as a socket's whole path must fit in 104 bytes on macOS.
    struct Short(PathBuf);

    impl Short {
        fn new(name: &str) -> Short {
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
            let dir = PathBuf::from(format!("/tmp/kcs-{name}-{}-{nanos}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
            Short(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Short {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn mode(path: &Path) -> u32 {
        std::fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_group_writable_parent_moves_the_socket_to_a_private_folder() {
        let dir = Short::new("share");
        let share = dir.path().join("share");
        let data = share.join("app");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700)).unwrap();
        let db = data.join("krnl.db");
        let beside = data.join("krnld/core.sock");

        std::fs::set_permissions(&share, std::fs::Permissions::from_mode(0o755)).unwrap();
        let first = bind_for(&db).unwrap();
        assert_eq!(first.path(), beside);
        krnl_paths::check_socket(first.path()).unwrap();
        drop(first);

        std::fs::set_permissions(&share, std::fs::Permissions::from_mode(0o775)).unwrap();
        let next = bind_for(&db).unwrap();
        assert!(!next.path().starts_with(&share), "{}", next.path().display());
        assert!(krnl_paths::check_socket(&beside).is_err());
        krnl_paths::check_socket(next.path()).unwrap();
        assert_eq!(mode(&share), 0o775);
        assert_eq!(mode(next.path().parent().unwrap()), 0o700);
        assert_eq!(mode(next.path()), 0o600);
        std::os::unix::net::UnixStream::connect(next.path()).unwrap();
        std::fs::remove_file(next.path()).unwrap();
    }

    #[test]
    fn long_paths_have_a_short_stable_alternative_for_each_database() {
        let path_for = |db: &Path| paths_for(db).next().unwrap();
        assert_eq!(path_for(Path::new("/d/krnl.db")), Path::new("/d/krnld/core.sock"));
        let long = PathBuf::from(format!("/tmp/{}/krnl.db", "x".repeat(120)));
        let short = path_for(&long);
        assert!(short.as_os_str().len() <= 100, "{}", short.display());
        assert!(short.to_string_lossy().ends_with("-core.sock"));
        // The same database always has the same socket, and another one another.
        assert_eq!(path_for(&long), short);
        assert_ne!(path_for(&PathBuf::from(format!("/tmp/{}/krnl.db", "y".repeat(120)))), short);
    }

    #[test]
    fn only_this_account_can_reach_the_socket_and_the_last_launchs_is_replaced() {
        let dir = Short::new("bind");
        let path = dir.path().join("krnld").join("core.sock");
        let first = bind(&path).unwrap();
        assert!(std::fs::symlink_metadata(&path).unwrap().file_type().is_socket());
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&dir.path().join("krnld")), 0o700);
        std::os::unix::net::UnixStream::connect(&path).unwrap();
        // The next launch, with the last one's socket left behind.
        drop(first);
        let again = bind(&path).unwrap();
        std::os::unix::net::UnixStream::connect(again.path()).unwrap();
        // A folder that was open to others is made private again.
        drop(again);
        std::fs::set_permissions(dir.path().join("krnld"), std::fs::Permissions::from_mode(0o777)).unwrap();
        bind(&path).unwrap();
        assert_eq!(mode(&dir.path().join("krnld")), 0o700);
    }

    #[test]
    fn anything_else_in_the_sockets_place_is_refused() {
        let dir = Short::new("way");
        let path = dir.path().join("krnld").join("core.sock");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "not a socket").unwrap();
        let e = bind(&path).err().unwrap();
        assert!(e.to_string().contains("is in the way"), "{e:#}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "not a socket");

        // A folder that is a link to another is refused, whoever made it.
        let elsewhere = dir.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let linked = dir.path().join("linked");
        std::os::unix::fs::symlink(&elsewhere, &linked).unwrap();
        let e = bind(&linked.join("core.sock")).err().unwrap();
        assert!(e.to_string().contains("is not a folder"), "{e:#}");
        assert!(!elsewhere.join("core.sock").exists());
    }
}
