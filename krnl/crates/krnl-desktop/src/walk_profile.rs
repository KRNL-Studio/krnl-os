//! The Mac walk bundle's launch arguments and private filesystem namespace.

use std::ffi::{OsStr, OsString};
#[cfg(unix)]
use std::fs;
#[cfg(target_os = "macos")]
use std::fs::File;
#[cfg(unix)]
use std::path::Path;
#[cfg(any(unix, feature = "smoke"))]
use std::path::PathBuf;

#[cfg(unix)]
use anyhow::Context;
use anyhow::{bail, ensure, Result};
use krnl_keys::WalkProfile;

pub const BUNDLE_ID: &str = "studio.krnl.os.walk";
#[cfg(target_os = "macos")]
const ROOT: &str = ".krnl-os-walk";
#[cfg(unix)]
const INGRESS_DIR: &str = "ingress";

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Options {
    pub sync: bool,
    pub tunnel: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Launch {
    Standard,
    Walk(WalkProfile, Options),
    Remove(WalkProfile),
    #[cfg(feature = "smoke")]
    Headless(WalkProfile, PathBuf),
}

/// Reserve the options even in a normal bundle. A typo in the name or a conflicting database,
/// import or smoke option must never turn a walk into an ordinary launch.
pub fn parse(args: &[OsString]) -> Result<Launch> {
    let is_profile_option = |arg: &OsStr| {
        let arg = arg.as_encoded_bytes();
        [b"--profile".as_slice(), b"--remove-profile", b"--walk-headless", b"--walk-sync", b"--walk-tunnel"]
            .into_iter()
            .any(|option| arg.strip_prefix(option).is_some_and(|rest| rest.is_empty() || rest.starts_with(b"=")))
    };
    if !args.iter().any(|arg| is_profile_option(arg)) {
        return Ok(Launch::Standard);
    }

    let profile = |name: &OsStr| WalkProfile::parse(name.to_str().unwrap_or_default());
    match args {
        [flag, name] if flag == "--remove-profile" => Ok(Launch::Remove(profile(name)?)),
        #[cfg(feature = "smoke")]
        [flag, name, headless, home] if flag == "--profile" && headless == "--walk-headless" => {
            Ok(Launch::Headless(profile(name)?, PathBuf::from(home)))
        }
        [flag, name, rest @ ..] if flag == "--profile" => {
            let profile = profile(name)?;
            let options = match rest {
                [] => Options::default(),
                [sync] if sync == "--walk-sync" => Options { sync: true, tunnel: false },
                [sync, tunnel] if sync == "--walk-sync" && tunnel == "--walk-tunnel" => {
                    Options { sync: true, tunnel: true }
                }
                _ => bail!("use --profile NAME [--walk-sync [--walk-tunnel]] without other options"),
            };
            Ok(Launch::Walk(profile, options))
        }
        _ => bail!("use --profile NAME or --remove-profile NAME, with a name matching walk-[a-z0-9-]{{1,32}}"),
    }
}

/// The production app and the walk bundle differ at the OS level, before Tauri or AppKit start.
pub fn check_bundle(launch: &Launch, id: Option<&str>, has_associations: bool) -> Result<()> {
    let walk_bundle = id == Some(BUNDLE_ID);
    match launch {
        Launch::Standard => ensure!(!walk_bundle, "the KRNL OS Walk bundle needs an explicit --profile walk-NAME"),
        Launch::Walk(..) | Launch::Remove(_) => {
            ensure!(walk_bundle, "use the separately signed KRNL OS Walk bundle for a walk profile");
            ensure!(!has_associations, "the KRNL OS Walk bundle must have no URL or file associations");
        }
        #[cfg(feature = "smoke")]
        Launch::Headless(..) => {}
    }
    Ok(())
}

pub fn title(profile: Option<&WalkProfile>) -> String {
    profile.map_or_else(|| "KRNL OS".into(), |profile| format!("KRNL OS · Walk profile {}", profile.name()))
}

#[cfg(target_os = "macos")]
pub struct Active {
    pub data: PathBuf,
    // A lock on the directory itself, held while there is an app or core using the profile.
    _held: File,
}

/// Make or open a private directory without first following an existing symlink.
#[cfg(unix)]
fn private_dir(path: &Path) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let meta = path.symlink_metadata()?;
            ensure!(meta.is_dir() && meta.mode() & 0o077 == 0, "{} must be a private directory", path.display());
            Ok(())
        }
        Err(error) => Err(error).with_context(|| format!("making {}", path.display())),
    }
}

#[cfg(unix)]
pub fn ingress_paths(data: &Path) -> Result<(PathBuf, PathBuf)> {
    let config = data.join("public-ingress.json");
    let meta = config.symlink_metadata().context("the walk profile needs its own public-ingress.json")?;
    use std::os::unix::fs::MetadataExt;
    ensure!(meta.is_file() && meta.nlink() == 1, "walk ingress config must be a regular, unlinked file");
    let directory = data.join(INGRESS_DIR);
    private_dir(&directory)?;
    Ok((config, directory))
}

#[cfg(target_os = "macos")]
fn lock_dir(path: &Path, busy: &str) -> Result<File> {
    let file = File::open(path).with_context(|| format!("opening directory {}", path.display()))?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => bail!("{busy}"),
        Err(std::fs::TryLockError::Error(error)) => Err(error).with_context(|| format!("locking {}", path.display())),
    }
}

#[cfg(target_os = "macos")]
fn root(home: &Path) -> Result<(PathBuf, File)> {
    ensure!(home.is_absolute(), "the Mac account's home must be an absolute path");
    let root = home.canonicalize().context("finding the Mac account's home")?.join(ROOT);
    private_dir(&root)?;
    // Keep the root stable while taking a profile lock or deleting a profile. Once open, each
    // profile holds only its own lock, so other names can open and close independently.
    let lock = lock_dir(&root, "another walk profile is being opened or removed, try again")?;
    Ok((root, lock))
}

#[cfg(target_os = "macos")]
fn lock_profile(data: &Path) -> Result<File> {
    lock_dir(data, "this walk profile is already open")
}

/// Reject database aliases, sidecars and any other entries that could lead outside the walk.
#[cfg(target_os = "macos")]
fn check_tree(data: &Path, device: u64, socket: &Path) -> Result<()> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    for entry in data.read_dir()? {
        let entry = entry?;
        let path = entry.path();
        let meta = entry.metadata()?; // DirEntry::metadata does not follow symlinks.
        ensure!(
            meta.dev() == device
                && (meta.is_dir()
                    || (meta.nlink() == 1 && (meta.is_file() || (path == socket && meta.file_type().is_socket())))),
            "{} is linked outside the walk profile or is a special file",
            path.display()
        );
        if meta.is_dir() {
            check_tree(&path, device, socket)?;
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn acquire(home: &Path, profile: &WalkProfile) -> Result<Active> {
    use std::os::unix::fs::MetadataExt;
    let (root, _root_lock) = root(home)?;
    let data = root.join(profile.name());
    private_dir(&data)?;
    let device = root.metadata()?.dev();
    ensure!(data.symlink_metadata()?.dev() == device, "{} must be on the walk profile's filesystem", data.display());
    let held = lock_profile(&data)?;
    check_tree(&data, device, &data.join(INGRESS_DIR).join("public.sock"))?;
    Ok(Active { data, _held: held })
}

#[cfg(target_os = "macos")]
pub fn remove(
    home: &Path,
    profile: &WalkProfile,
    remove_keys: impl FnOnce(&WalkProfile, &Path) -> Result<()>,
) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let (root, _root_lock) = root(home)?;
    let data = root.join(profile.name());
    match data.symlink_metadata() {
        Ok(meta) => {
            ensure!(
                meta.is_dir() && meta.dev() == root.metadata()?.dev(),
                "{} must be a walk directory",
                data.display()
            );
            let _held = lock_profile(&data)?;
            check_tree(&data, meta.dev(), &data.join(INGRESS_DIR).join("public.sock"))?;
            fs::remove_dir_all(&data).with_context(|| format!("removing {}", data.display()))?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).with_context(|| format!("looking at {}", data.display())),
    }
    // Keep the root lock through credential deletion. If the keychain refuses, the same command
    // can retry with this same canonical account even after the profile's directory is gone.
    remove_keys(profile, &data.join("krnl.db"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(args: &[&str]) -> Vec<OsString> {
        args.iter().map(OsString::from).collect()
    }

    #[test]
    fn only_explicit_valid_arguments_select_or_remove_a_walk() {
        let profile = || WalkProfile::parse("walk-42-rc").unwrap();
        assert_eq!(parse(&[]).unwrap(), Launch::Standard);
        assert_eq!(parse(&args(&["--windows", "3"])).unwrap(), Launch::Standard);
        assert_eq!(parse(&args(&["--profile", "walk-42-rc"])).unwrap(), Launch::Walk(profile(), Options::default()));
        assert_eq!(parse(&args(&["--remove-profile", "walk-42-rc"])).unwrap(), Launch::Remove(profile()));
        assert_eq!(
            parse(&args(&["--profile", "walk-42-rc", "--walk-sync", "--walk-tunnel"])).unwrap(),
            Launch::Walk(profile(), Options { sync: true, tunnel: true })
        );
        for bad in [
            &["--profile"][..],
            &["--profile", "default"],
            &["--remove-profile", "default"],
            &["--profile", "walk-"],
            &["--profile", "walk-../default"],
            &["--profile", "walk-A"],
            &["--remove-profile=walk-x"],
            &["--profile=walk-x"],
            &["--profile", "walk-x", "--profile", "walk-y"],
            &["--profile", "walk-x", "--db", "elsewhere.db"],
            &["--profile", "walk-x", "--import", "default.zip"],
            &["--profile", "walk-x", "--smoke", "smoke-a"],
            &["--remove-profile", "walk-x", "--profile", "walk-y"],
            &["--walk-headless", "/tmp"],
            &["--walk-sync"],
            &["--profile", "walk-x", "--walk-tunnel"],
            &["--profile", "walk-x", "--walk-sync", "--walk-sync"],
            &["--profile", "walk-x", "--walk-sync", "--public-ingress", "other.json"],
        ] {
            assert!(parse(&args(bad)).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn the_companion_requires_an_explicit_profile_and_cannot_register_associations() {
        let standard = Launch::Standard;
        assert!(check_bundle(&standard, None, false).is_ok());
        assert!(check_bundle(&standard, Some("studio.krnl.os"), true).is_ok());
        assert!(check_bundle(&standard, Some(BUNDLE_ID), false).is_err());
        let profile = || WalkProfile::parse("walk-id").unwrap();
        for launch in [Launch::Walk(profile(), Options::default()), Launch::Remove(profile())] {
            assert!(check_bundle(&launch, Some(BUNDLE_ID), false).is_ok());
            assert!(check_bundle(&launch, Some(BUNDLE_ID), true).is_err());
            assert!(check_bundle(&launch, Some("studio.krnl.os"), false).is_err());
            assert!(check_bundle(&launch, None, false).is_err());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn walk_refuses_existing_aliases_without_opening_their_targets() {
        use std::os::unix::fs::symlink;
        let scratch = crate::tests::Scratch::new("walk-aliases");
        let home = scratch.path();
        let default = home.join("default");
        fs::create_dir(&default).unwrap();
        fs::write(default.join("krnl.db"), "sentinel").unwrap();

        let profile = WalkProfile::parse("walk-alias").unwrap();
        let root = home.join(ROOT);
        symlink(&default, &root).unwrap();
        assert!(acquire(home, &profile).is_err());
        fs::remove_file(&root).unwrap();
        let data = acquire(home, &profile).unwrap().data.clone();
        for name in ["krnl.db", "krnl.db-wal", "krnl.db.port", "startup.log", "desktop.log"] {
            let path = data.join(name);
            symlink(default.join("krnl.db"), &path).unwrap();
            assert!(acquire(home, &profile).is_err());
            assert!(remove(home, &profile, |_, _| panic!("an alias reached key removal")).is_err());
            fs::remove_file(&path).unwrap();
        }
        let hardlink = data.join("krnl.db");
        fs::hard_link(default.join("krnl.db"), &hardlink).unwrap();
        assert!(acquire(home, &profile).is_err());
        assert!(remove(home, &profile, |_, _| panic!("a hard link reached key removal")).is_err());
        assert_eq!(fs::read_to_string(default.join("krnl.db")).unwrap(), "sentinel");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn removal_only_removes_the_named_closed_profile_and_can_retry() {
        let scratch = crate::tests::Scratch::new("walk-remove");
        let home = scratch.path();
        let profile = WalkProfile::parse("walk-one").unwrap();
        let sibling = WalkProfile::parse("walk-two").unwrap();
        let default = home.join("default");
        fs::create_dir(&default).unwrap();
        let one = acquire(home, &profile).unwrap();
        let two = acquire(home, &sibling).unwrap();
        let first = one.data.clone();
        fs::write(first.join("krnl.db"), "fixture").unwrap();
        let sync = first.join("krnl.db.sync");
        fs::create_dir(&sync).unwrap();
        fs::write(sync.join("sync.db"), "fixture").unwrap();
        fs::write(first.join("public-ingress.json"), "{}").unwrap();
        let (_, ingress) = ingress_paths(&first).unwrap();
        fs::write(ingress.join("connector.conf"), "fixture").unwrap();
        assert!(remove(home, &profile, |_, _| panic!("an open walk reached key removal")).is_err());
        assert!(first.join("krnl.db").is_file());
        drop(one);

        let keys = |named: &WalkProfile, db: &Path| {
            assert_eq!(named.name(), "walk-one");
            assert_eq!(db, first.join("krnl.db"));
            assert!(!first.exists());
            assert!(two.data.is_dir());
            assert!(default.is_dir());
            Ok(())
        };
        assert!(remove(home, &profile, |named, db| {
            keys(named, db)?;
            bail!("simulated keychain refusal")
        })
        .is_err());
        remove(home, &profile, keys).unwrap();
    }
}
