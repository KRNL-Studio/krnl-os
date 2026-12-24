//! On a Mac an update goes into the .app folder that is there: only its `Contents` are swapped for the new ones.
//!
//! The updater swaps the whole .app folder. The path stays the same and the folder does not, and the Dock remembers
//! an app it keeps by the folder itself: after a restart into the update it showed KRNL OS twice, the kept icon and the
//! one that runs. A folder that stays is still the app the Dock knows.
//!
//! The swap is one step (`renamex_np` with `RENAME_SWAP`), so there is no moment without an app. Whatever stops it
//! before that step leaves the app as it was, and the caller then lets the updater do it its own way: that one asks
//! for an administrator where the app is not this person's to change, and moves the folders on a disk that cannot swap.
//!
//! It is given only bytes whose signature and version the updater has checked (`Update::download`).

use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::SystemTime;

use anyhow::{bail, Context, Result};
use rustix::fs::{renameat_with, RenameFlags, CWD};

/// A folder for the new app until it is in place, and for the old one's `Contents` after. It goes when dropped.
struct Staging(PathBuf);

impl Staging {
    /// On the app's own disk, where a rename works: in the temporary folder, or else beside the app.
    fn beside(app: &Path) -> Result<Self> {
        let disk = std::fs::symlink_metadata(app).context("reading the app's folder")?.dev();
        let on_it = |dir: &PathBuf| dir.metadata().is_ok_and(|m| m.dev() == disk);
        let root = [Some(std::env::temp_dir()), app.parent().map(Path::to_path_buf)].into_iter().flatten().find(on_it);
        let dir = root.context("no folder on the app's disk to unpack in")?;
        let dir = dir.join(format!("krnl-os-update-{}", uuid::Uuid::new_v4()));
        std::fs::DirBuilder::new().mode(0o700).create(&dir).with_context(|| format!("making {}", dir.display()))?;
        Ok(Self(dir))
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0) {
            tracing::warn!(target: "krnl::update", "update: could not remove {}: {error}", self.0.display());
        }
    }
}

/// The app this process runs from, or an error when it does not run from one.
pub fn this_app() -> Result<PathBuf> {
    let app = tauri_plugin_updater::extract_path_from_executable(&tauri::utils::platform::current_exe()?)?;
    if app.extension().is_none_or(|e| e != "app") {
        bail!("{} is not an app", app.display());
    }
    Ok(app)
}

/// Put the app in `package`, a `.app.tar.gz`, into `app`'s own folder.
pub fn install(app: &Path, package: &[u8]) -> Result<()> {
    if !std::fs::symlink_metadata(app).context("reading the app's folder")?.is_dir() {
        bail!("{} is not a folder", app.display());
    }
    let staging = Staging::beside(app)?;
    tar::Archive::new(flate2::read::GzDecoder::new(package)).unpack(&staging.0).context("unpacking the update")?;
    let new = the_app_in(&staging.0)?;
    let contents = app.join("Contents");
    renameat_with(CWD, new.join("Contents"), CWD, &contents, RenameFlags::EXCHANGE).context("swapping the contents")?;
    settle(app);
    Ok(())
}

/// The one app a package holds, whole enough to open.
fn the_app_in(dir: &Path) -> Result<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        found.push(entry?.path());
    }
    let [app] = &found[..] else { bail!("the update holds {} things, not one app", found.len()) };
    // `file_type` of what is there, not of what a link leads to.
    let whole =
        |path: &Path, dir: bool| std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() == dir && !m.is_symlink());
    if app.extension().is_none_or(|e| e != "app")
        || !whole(app, true)
        || !whole(&app.join("Contents/MacOS"), true)
        || !whole(&app.join("Contents/Info.plist"), false)
    {
        bail!("the update does not hold a whole app");
    }
    Ok(app.clone())
}

/// What the folder says of itself: changed just now, so the system reads the new version from it, and no longer
/// "downloaded from the internet", which was said of what it held before. Neither stops the new app from opening.
fn settle(app: &Path) {
    let _ = Command::new("/usr/bin/xattr").args(["-d", "com.apple.quarantine"]).arg(app).output();
    if let Err(error) = std::fs::File::open(app).and_then(|dir| dir.set_modified(SystemTime::now())) {
        tracing::warn!(target: "krnl::update", "update: could not mark {} as changed: {error}", app.display());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::Scratch;
    use std::os::unix::fs::PermissionsExt;

    /// An app of version `version`, as a build leaves it.
    fn app(dir: &Path, version: &str) -> PathBuf {
        let app = dir.join("KRNL OS.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/Info.plist"), version).unwrap();
        let program = app.join("Contents/MacOS/krnl-desktop");
        std::fs::write(&program, version).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        app
    }

    /// A package as a release has it, of the folder `name` in `dir`.
    fn package(dir: &Path, name: &str) -> Vec<u8> {
        let mut archive = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        archive.append_dir_all(name, dir.join(name)).unwrap();
        archive.into_inner().unwrap().finish().unwrap()
    }

    fn version(app: &Path) -> String {
        std::fs::read_to_string(app.join("Contents/Info.plist")).unwrap()
    }

    fn left_behind() -> Vec<PathBuf> {
        let all = std::fs::read_dir(std::env::temp_dir()).unwrap().filter_map(|e| Some(e.ok()?.path()));
        all.filter(|p| p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("krnl-os-update-"))).collect()
    }

    #[test]
    fn the_apps_folder_stays_the_same_one_and_holds_the_new_version() {
        let scratch = Scratch::new("in-place");
        let (old, new) = (scratch.path().join("old"), scratch.path().join("new"));
        let installed = app(&old, "0.0.1");
        app(&new, "0.0.2");
        std::fs::write(installed.join("Contents/only-in-the-old"), "x").unwrap();
        let long_ago = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        std::fs::File::open(&installed).unwrap().set_modified(long_ago).unwrap();
        let folder = std::fs::metadata(&installed).unwrap().ino();

        install(&installed, &package(&new, "KRNL OS.app")).unwrap();

        assert_eq!(std::fs::metadata(&installed).unwrap().ino(), folder, "the Dock would show the app twice");
        assert_eq!(version(&installed), "0.0.2");
        assert!(!installed.join("Contents/only-in-the-old").exists());
        assert_ne!(std::fs::metadata(&installed).unwrap().modified().unwrap(), long_ago);
        let mode = std::fs::metadata(installed.join("Contents/MacOS/krnl-desktop")).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o755);
        assert_eq!(std::fs::read_dir(&old).unwrap().count(), 1, "nothing is left beside the app");
    }

    #[test]
    fn a_package_that_is_not_one_whole_app_changes_nothing() {
        let scratch = Scratch::new("in-place-refused");
        let installed = app(&scratch.path().join("old"), "0.0.1");
        let other = scratch.path().join("other");
        std::fs::create_dir_all(other.join("KRNL OS.app/Contents")).unwrap();
        std::fs::create_dir_all(other.join("folder")).unwrap();
        let mut cut = package(&other, "folder");
        cut.truncate(cut.len() / 2);
        for bytes in [package(&other, "KRNL OS.app"), package(&other, "folder"), cut, b"not a package".to_vec()] {
            install(&installed, &bytes).unwrap_err();
            assert_eq!(version(&installed), "0.0.1");
        }
    }

    /// An administrator's app: the caller lets the updater ask for the password.
    #[test]
    fn an_app_that_is_not_this_persons_to_change_is_left_whole() {
        let scratch = Scratch::new("in-place-denied");
        let (old, new) = (scratch.path().join("old"), scratch.path().join("new"));
        let installed = app(&old, "0.0.1");
        app(&new, "0.0.2");
        std::fs::set_permissions(&installed, std::fs::Permissions::from_mode(0o555)).unwrap();
        let refused = install(&installed, &package(&new, "KRNL OS.app"));
        std::fs::set_permissions(&installed, std::fs::Permissions::from_mode(0o755)).unwrap();
        refused.unwrap_err();
        assert_eq!(version(&installed), "0.0.1");
    }

    #[test]
    fn nothing_is_left_in_the_temporary_folder() {
        let scratch = Scratch::new("in-place-tidy");
        let installed = app(&scratch.path().join("old"), "0.0.1");
        let staging = Staging::beside(&installed).unwrap();
        assert!(left_behind().contains(&staging.0));
        assert_eq!(std::fs::metadata(&staging.0).unwrap().permissions().mode() & 0o777, 0o700);
        let dir = staging.0.clone();
        drop(staging);
        assert!(!dir.exists());
    }

    /// A program that does not run from an app has none to change.
    #[test]
    fn a_program_outside_an_app_is_not_one() {
        this_app().unwrap_err();
    }
}
