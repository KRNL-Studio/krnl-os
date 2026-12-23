//! Node.js for connectors, downloaded the first time a connector is turned on. The app stays small,
//! and a computer without Node still runs connectors. One release is pinned here, with the SHA-256
//! of each file from nodejs.org's SHASUMS256.txt (its signature checked against Node's release keys
//! when the pin was made). A download that does not match is thrown away, so nothing but that exact
//! file ever runs. Only the `node` program is kept: the sidecar needs nothing else from the release.
//!
//! The program goes in `<data>/node/v<VERSION>/`, made in a staging folder and moved into place
//! whole, so a download cut short leaves nothing that looks installed.

use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

/// The pinned release: Node 22 LTS, as CI runs the sidecar on. Bump it with the hashes below, from
/// https://nodejs.org/dist/v<VERSION>/SHASUMS256.txt after checking that file's signature.
pub(crate) const VERSION: &str = "22.23.5";

/// Where releases come from.
pub(crate) const NODEJS_ORG: &str = "https://nodejs.org/dist";

/// Larger than any of the files below (the biggest, Windows x64's node.exe, is about 87 MB).
const MAX_BYTES: u64 = 160 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    /// A `.tar.gz` whose `<top>/bin/node` is the program.
    TarGz,
    /// The program itself (Node publishes a bare node.exe for Windows).
    Exe,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Release {
    pub version: &'static str,
    /// The file's path under `<base>/v<version>/`.
    pub file: &'static str,
    pub sha256: &'static str,
    pub kind: Kind,
}

const fn release(file: &'static str, sha256: &'static str, kind: Kind) -> Release {
    Release { version: VERSION, file, sha256, kind }
}

/// (target_os, target_arch, release).
const RELEASES: &[(&str, &str, Release)] = &[
    (
        "macos",
        "aarch64",
        release(
            "node-v22.23.5-darwin-arm64.tar.gz",
            "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d",
            Kind::TarGz,
        ),
    ),
    (
        "macos",
        "x86_64",
        release(
            "node-v22.23.5-darwin-x64.tar.gz",
            "c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422",
            Kind::TarGz,
        ),
    ),
    (
        "linux",
        "x86_64",
        release(
            "node-v22.23.5-linux-x64.tar.gz",
            "c54118104acc524633b5abe106bbf44a53126ec8b4e5fa105cb92b5d7de8a1a1",
            Kind::TarGz,
        ),
    ),
    (
        "linux",
        "aarch64",
        release(
            "node-v22.23.5-linux-arm64.tar.gz",
            "8bd3dc69eee8f3f226315a80d7d1d4faccf217a4c8fae500168ac2e38f3bdba3",
            Kind::TarGz,
        ),
    ),
    (
        "windows",
        "x86_64",
        release("win-x64/node.exe", "247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a", Kind::Exe),
    ),
    (
        "windows",
        "aarch64",
        release("win-arm64/node.exe", "c2eaa48231229b966bfef21554df203221862a9fc94ec2a6908aad5eaa6c0ba0", Kind::Exe),
    ),
];

/// The release for `os` and `arch`, if Node publishes one this app downloads.
pub(crate) fn release_for(os: &str, arch: &str) -> Option<Release> {
    RELEASES.iter().find(|(o, a, _)| *o == os && *a == arch).map(|(_, _, r)| *r)
}

/// The release for this computer.
pub(crate) fn this_computer() -> Option<Release> {
    release_for(std::env::consts::OS, std::env::consts::ARCH)
}

/// Where a download comes from. Tests point `base` at a stand-in.
#[derive(Clone, Debug)]
pub(crate) struct Source {
    pub base: String,
    pub release: Option<Release>,
}

impl Default for Source {
    fn default() -> Self {
        Source { base: NODEJS_ORG.to_owned(), release: this_computer() }
    }
}

/// Where a download is, for Settings.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Progress {
    Idle,
    Running { received: u64, total: Option<u64> },
    Failed(String),
}

const PROGRAM: &str = if cfg!(windows) { "node.exe" } else { "node" };

/// The version's folder under `root` that holds `program`, if `program` is one of this app's own.
pub(crate) fn version_folder(root: &Path, program: &Path) -> Option<PathBuf> {
    let folder = root.join(program.strip_prefix(root).ok()?.components().next()?);
    folder.file_name()?.to_str()?.starts_with('v').then_some(folder)
}

/// The downloaded program under `root` (`<data>/node`), whether or not it is there yet.
pub(crate) fn program(root: &Path, version: &str) -> PathBuf {
    let dir = root.join(format!("v{version}"));
    if cfg!(windows) {
        dir.join(PROGRAM)
    } else {
        dir.join("bin").join(PROGRAM)
    }
}

pub(crate) const OFFLINE: &str =
    "KRNL OS could not reach nodejs.org to download Node.js. Check your internet connection, then try again.";
pub(crate) const MISMATCH: &str =
    "The Node.js download did not match its published checksum, so KRNL OS threw it away. Try again.";

fn disk(e: std::io::Error) -> String {
    format!("KRNL OS could not save Node.js on this computer ({e}).")
}

/// The client a download uses: the system's proxy and roots, HTTPS only for an https:// base, and no
/// limit on the whole transfer, only on each wait.
pub(crate) fn client(base: &str) -> reqwest::Client {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .user_agent(concat!("krnl-desktop/", env!("CARGO_PKG_VERSION")))
        .https_only(base.starts_with("https://"))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .build()
        .expect("the HTTP client builds with fixed settings")
}

/// Downloads `source`'s release into `root` and answers its program. A program already there is
/// answered as it is. `progress` hears the bytes received and the size, when the server says.
/// An error is a sentence for Settings.
pub(crate) async fn fetch(
    http: &reqwest::Client,
    source: &Source,
    root: &Path,
    progress: impl Fn(u64, Option<u64>),
) -> Result<PathBuf, String> {
    let Some(release) = source.release else {
        return Err("KRNL OS cannot download Node.js for this kind of computer.".into());
    };
    let target = program(root, release.version);
    if target.is_file() {
        return Ok(target);
    }
    tokio::fs::create_dir_all(root).await.map_err(disk)?;
    let part = root.join(".download.part");
    let staging = root.join(".staging");
    let url = format!("{}/v{}/{}", source.base.trim_end_matches('/'), release.version, release.file);
    let mut response = http.get(&url).send().await.map_err(|e| {
        if e.is_connect() || e.is_timeout() {
            OFFLINE.to_owned()
        } else {
            "KRNL OS could not download Node.js. Try again.".to_owned()
        }
    })?;
    if !response.status().is_success() {
        return Err(format!(
            "nodejs.org did not send Node.js {} (HTTP {}). Try again later.",
            release.version,
            response.status().as_u16()
        ));
    }
    let total = response.content_length();
    if total.is_some_and(|t| t > MAX_BYTES) {
        return Err(MISMATCH.into());
    }
    let mut file = tokio::fs::File::create(&part).await.map_err(disk)?;
    let mut hash = Sha256::new();
    let mut received = 0u64;
    progress(0, total);
    loop {
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(&part).await;
                return Err(if e.is_timeout() || e.is_connect() || e.is_body() {
                    "The Node.js download stopped part way. Check your internet connection, then try again.".into()
                } else {
                    "KRNL OS could not download Node.js. Try again.".into()
                });
            }
        };
        received += chunk.len() as u64;
        if received > MAX_BYTES {
            drop(file);
            let _ = tokio::fs::remove_file(&part).await;
            return Err(MISMATCH.into());
        }
        hash.update(&chunk);
        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            let _ = tokio::fs::remove_file(&part).await;
            return Err(disk(e));
        }
        progress(received, total);
    }
    file.flush().await.map_err(disk)?;
    drop(file);
    if hex::encode(hash.finalize()) != release.sha256 {
        let _ = tokio::fs::remove_file(&part).await;
        return Err(MISMATCH.into());
    }
    let (from, into, version) = (part.clone(), root.to_owned(), release.version);
    let placed = tokio::task::spawn_blocking(move || place(&from, &into, &staging, release, version))
        .await
        .unwrap_or_else(|_| Err("KRNL OS could not unpack Node.js. Try again.".into()));
    let _ = tokio::fs::remove_file(&part).await;
    placed
}

/// Takes the program out of the checked download at `part` and moves it into place under `root`,
/// then removes any other version downloaded before.
fn place(part: &Path, root: &Path, staging: &Path, release: Release, version: &str) -> Result<PathBuf, String> {
    let _ = std::fs::remove_dir_all(staging);
    let staged = program(staging, version);
    std::fs::create_dir_all(staged.parent().expect("a program has a folder")).map_err(disk)?;
    match release.kind {
        Kind::Exe => {
            crate::executable::copy(part, &staged).map_err(disk)?;
        }
        Kind::TarGz => {
            let top = release.file.strip_suffix(".tar.gz").unwrap_or(release.file);
            let wanted = Path::new(top).join("bin").join("node");
            let archive = std::fs::File::open(part).map_err(disk)?;
            let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive));
            let unpacked = "KRNL OS could not unpack Node.js. Try again.";
            let mut found = false;
            for entry in tar.entries().map_err(|_| unpacked.to_owned())? {
                let mut entry = entry.map_err(|_| unpacked.to_owned())?;
                let is_program = entry.header().entry_type().is_file()
                    && entry.path().map_err(|_| unpacked.to_owned())?.as_ref() == wanted.as_path();
                if !is_program {
                    continue;
                }
                crate::executable::write(&staged, |out| std::io::copy(&mut entry, out).map(|_| ())).map_err(
                    |e| match e.kind() {
                        std::io::ErrorKind::InvalidData | std::io::ErrorKind::UnexpectedEof => unpacked.to_owned(),
                        _ => disk(e),
                    },
                )?;
                found = true;
                break;
            }
            if !found {
                let _ = std::fs::remove_dir_all(staging);
                return Err(unpacked.into());
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755)).map_err(disk)?;
    }
    // On disk before it is moved into place, so a power cut cannot leave an empty program that
    // looks installed.
    // Windows needs write access to flush. On Linux a writable handle could leak across a fork.
    std::fs::OpenOptions::new()
        .read(cfg!(target_os = "linux"))
        .write(cfg!(not(target_os = "linux")))
        .open(&staged)
        .and_then(|f| f.sync_all())
        .map_err(disk)?;
    let final_dir = root.join(format!("v{version}"));
    let _ = std::fs::remove_dir_all(&final_dir);
    std::fs::rename(staging.join(format!("v{version}")), &final_dir).map_err(disk)?;
    let _ = std::fs::remove_dir_all(staging);
    // Versions pinned before this one are not used again.
    for entry in std::fs::read_dir(root).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('v') && name != format!("v{version}") && entry.path().is_dir() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
    Ok(program(root, version))
}

#[cfg(test)]
pub(crate) mod tests;
