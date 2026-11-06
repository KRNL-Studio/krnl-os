//! Self-update from KRNL's signed releases, in the desktop app's own release format (T10): a
//! manifest in Tauri's dynamic format at one fixed address names, for each platform, an archive
//! and its minisign signature, made with `tauri signer sign --app-version` and checked here
//! against the public key compiled in.
//!
//! krnld takes a release only when its version is above the running one, its archive is signed by
//! that key for that same version, and the `krnld` inside says it is that version. It then puts it
//! in place the way `install` does: a new file beside the old one, renamed over it, so a krnld
//! running from the old one keeps its own binary and a failure part way changes nothing.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, Context};
use base64::Engine;
use semver::Version;
use serde::Deserialize;

use crate::daemon::{Daemon, Held};

/// Where krnld's releases are announced: `krnld.json`, an asset of the rolling `updates` release
/// of the public repository that holds KRNL's release files and no source (GATE-RELEASES).
pub const MANIFEST_URL: &str = "https://github.com/KRNL-Studio/krnl-releases/releases/download/updates/krnld.json";

/// The public half of KRNL's release signing key as `tauri signer generate` writes it, base64 of
/// a minisign public key. It is the desktop app's (`plugins.updater.pubkey` in
/// krnl-desktop/tauri.conf.json): one key signs both. Until GATE-RELEASES it is the throwaway key
/// AD5013C8512025C4 (krnl-desktop/src/update.rs says what that means), and the real one replaces
/// it here and in tauri.conf.json together.
pub const PUBLIC_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEFENTAxM0M4NTEyMDI1QzQKUldURUpTQlJ5Qk5RcmRmTlFvTVZxa0hFeVhqMldNUUdRbEtVWDRXQVFLSDUyOG5Gd0xYcUxmNE4K";

/// How often a service's krnld looks for a release, and how many seconds after it starts it
/// first looks (at random in that range, so machines started together do not all ask at once),
/// as the runner does for its kit.
const EVERY: Duration = Duration::from_secs(6 * 3600);
const FIRST: std::ops::Range<u64> = 30..90;

const MANIFEST_MAX: usize = 1 << 20;
const ARCHIVE_MAX: usize = 256 << 20;

/// Where releases are announced, and the key they must be signed with.
#[derive(Debug, Clone)]
pub struct Source {
    pub manifest: String,
    pub key: String,
}

impl Source {
    /// KRNL's own releases.
    pub fn krnl() -> Source {
        Source { manifest: MANIFEST_URL.into(), key: PUBLIC_KEY.into() }
    }
}

/// A release above the running krnld, with this machine's archive.
#[derive(Debug, Clone)]
pub struct Release {
    pub version: Version,
    pub notes: Option<String>,
    url: String,
    signature: String,
}

#[derive(Deserialize)]
struct Manifest {
    version: String,
    #[serde(default)]
    notes: Option<String>,
    platforms: BTreeMap<String, Platform>,
}

#[derive(Deserialize)]
struct Platform {
    url: String,
    signature: String,
}

/// This krnld's version.
pub fn running() -> Version {
    Version::parse(env!("CARGO_PKG_VERSION")).expect("krnld's own version is semver")
}

/// This machine's name in a manifest: Tauri's `<os>-<arch>`.
pub fn platform() -> anyhow::Result<String> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        other => bail!("krnld has no releases for {other}"),
    };
    let arch = match std::env::consts::ARCH {
        a @ ("x86_64" | "aarch64") => a,
        other => bail!("krnld has no releases for {other}"),
    };
    Ok(format!("{os}-{arch}"))
}

/// The release `source` announces for this machine, if it is above `running`.
pub async fn check(source: &Source, running: &Version) -> anyhow::Result<Option<Release>> {
    let manifest = get(&source.manifest, MANIFEST_MAX).await?;
    newer(&manifest, running, &platform()?)
}

fn newer(manifest: &[u8], running: &Version, platform: &str) -> anyhow::Result<Option<Release>> {
    let m: Manifest = serde_json::from_slice(manifest).context("the release manifest is not one krnld can read")?;
    let version = Version::parse(m.version.trim_start_matches('v'))
        .with_context(|| format!("the release manifest's version {:?} is not a version", m.version))?;
    if version <= *running {
        return Ok(None);
    }
    let p = m.platforms.get(platform).with_context(|| format!("krnld {version} has no build for {platform}"))?;
    Ok(Some(Release { version, notes: m.notes, url: p.url.clone(), signature: p.signature.clone() }))
}

impl Release {
    /// The new krnld: its archive downloaded, the signature checked, and `krnld` read out of it.
    pub async fn fetch(&self, source: &Source) -> anyhow::Result<Vec<u8>> {
        let archive = get(&self.url, ARCHIVE_MAX).await?;
        verify(&archive, &self.signature, &source.key, &self.version)?;
        unpack(&archive)
    }
}

async fn get(url: &str, max: usize) -> anyhow::Result<Vec<u8>> {
    // reqwest's rustls brings no cryptography of its own here; it uses ring, as russh does.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder()
        .user_agent(concat!("krnld/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(300))
        .build()?;
    let mut r = client.get(url).send().await.with_context(|| format!("could not reach {url}"))?;
    if !r.status().is_success() {
        bail!("{url} answered {}", r.status());
    }
    let mut body = Vec::new();
    while let Some(chunk) = r.chunk().await.with_context(|| format!("could not read {url}"))? {
        if body.len() + chunk.len() > max {
            bail!("{url} is larger than the {max} bytes krnld takes from it");
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Checks that `signature` (a `.sig` file's text, as a manifest gives it) is `key`'s over
/// `archive`, made for `version`. The version is in the signature's trusted comment, which the
/// signature covers. The manifest itself is not signed, so without that an old release could be
/// announced again as a newer one.
fn verify(archive: &[u8], signature: &str, key: &str, version: &Version) -> anyhow::Result<()> {
    let text = |b64: &str, what: &str| -> anyhow::Result<String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .with_context(|| format!("the release's {what} is not base64"))?;
        String::from_utf8(bytes).with_context(|| format!("the release's {what} is not text"))
    };
    let key = minisign_verify::PublicKey::decode(&text(key, "key")?).map_err(|e| anyhow!("bad release key: {e}"))?;
    let sig = minisign_verify::Signature::decode(&text(signature, "signature")?)
        .map_err(|e| anyhow!("the release's signature is not a minisign signature: {e}"))?;
    key.verify(archive, &sig, true).map_err(|_| anyhow!("the release is not signed by KRNL's release key"))?;
    let signed = sig
        .trusted_comment()
        .split('\t')
        .find_map(|field| field.strip_prefix("version:"))
        .context("the release's signature does not say which version it is for")?;
    match Version::parse(signed.trim_start_matches('v')) {
        Ok(v) if v == *version => Ok(()),
        _ => bail!("the release's signature is for version {signed}, not {version}"),
    }
}

/// The `krnld` in a release archive: a gzipped tar holding that one file, as
/// `tar -czf krnld-<version>-<target>.tar.gz -C <folder> krnld` makes it.
fn unpack(archive: &[u8]) -> anyhow::Result<Vec<u8>> {
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(archive));
    let mut found = None;
    for entry in tar.entries().context("the release archive is not a gzipped tar")? {
        let mut entry = entry.context("the release archive is damaged")?;
        let kind = entry.header().entry_type();
        if kind == tar::EntryType::XGlobalHeader {
            continue;
        }
        let path = entry.path()?.into_owned();
        if !(path == Path::new("krnld") || path == Path::new("./krnld")) || !kind.is_file() || found.is_some() {
            bail!("the release archive holds {} as well as krnld", path.display());
        }
        let mut binary = Vec::new();
        (&mut entry).take(ARCHIVE_MAX as u64 + 1).read_to_end(&mut binary)?;
        if binary.len() > ARCHIVE_MAX {
            bail!("the krnld in the release archive is larger than {ARCHIVE_MAX} bytes");
        }
        found = Some(binary);
    }
    found.context("the release archive has no krnld in it")
}

/// Puts `binary` in place of the krnld at `exe`, as `install` does: written to a new file beside
/// it, checked to run here and to say it is `version`, then renamed over it.
pub fn put(exe: &Path, binary: &[u8], version: &Version) -> anyhow::Result<()> {
    let dir = exe.parent().context("krnld's folder")?;
    let new = dir.join(format!(".krnld-new-{}-{}", std::process::id(), uuid::Uuid::now_v7().simple()));
    let done = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&new)
            .with_context(|| format!("could not write beside {}", exe.display()))?;
        f.write_all(binary)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o755))?;
        f.sync_all()?;
        drop(f);
        let out = run_version(&new)?;
        let said = String::from_utf8_lossy(&out.stdout);
        if !out.status.success() || said.trim() != format!("krnld {version}") {
            bail!(
                "the new krnld does not run here as krnld {version}: it said {:?} {:?}",
                said.trim(),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        std::fs::rename(&new, exe).with_context(|| format!("could not put the new krnld at {}", exe.display()))?;
        std::fs::File::open(dir)?.sync_all()?;
        Ok(())
    })();
    if done.is_err() {
        let _ = std::fs::remove_file(&new);
    }
    done
}

/// Runs `krnld version` with the file just written. Another thread's fork in this process may
/// still hold it open for writing for a moment, which Linux refuses to run (ETXTBSY), so it tries
/// again briefly.
fn run_version(exe: &Path) -> anyhow::Result<std::process::Output> {
    for _ in 0..50 {
        match std::process::Command::new(exe).arg("version").output() {
            Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) => std::thread::sleep(Duration::from_millis(100)),
            out => return out.context("could not run the new krnld"),
        }
    }
    bail!("could not run the new krnld: it stayed busy")
}

/// Keeps a service's krnld current. It looks for a release a minute or so after starting and
/// every 6 hours after. A release found is fetched and checked at once, and put in place once no
/// session is running: a session never ends for it, and none starts while it goes in. Returns the
/// version now at `exe` and the hold that keeps sessions from starting, for the caller to exit on
/// so the service manager starts the new krnld.
pub async fn keep_current(daemon: &Arc<Daemon>, source: &Source, exe: &Path) -> (Version, Held) {
    let first = rand::Rng::gen_range(&mut rand::thread_rng(), FIRST);
    tokio::time::sleep(Duration::from_secs(first)).await;
    loop {
        match take(daemon, source, exe).await {
            Ok(Some(done)) => return done,
            Ok(None) => tracing::debug!("krnld {} is the newest release", running()),
            Err(e) => tracing::warn!("krnld could not update itself: {e:#}"),
        }
        tokio::time::sleep(EVERY).await;
    }
}

/// Takes a release newer than this krnld, if there is one, as `keep_current` describes.
pub async fn take(daemon: &Arc<Daemon>, source: &Source, exe: &Path) -> anyhow::Result<Option<(Version, Held)>> {
    let Some(release) = check(source, &running()).await? else { return Ok(None) };
    let binary = release.fetch(source).await?;
    tracing::info!("krnld {} is out; it goes in once no session is running", release.version);
    let held = daemon.hold_when_idle().await;
    let (exe, version) = (exe.to_path_buf(), release.version.clone());
    tokio::task::spawn_blocking(move || put(&exe, &binary, &version)).await??;
    Ok(Some((release.version, held)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(version: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "version": version, "notes": "n", "pub_date": "2026-11-06T00:00:00Z",
            "platforms": { "linux-x86_64": { "url": "u", "signature": "s" } },
        }))
        .unwrap()
    }

    #[test]
    fn only_a_version_above_the_running_one_is_taken() {
        let running = Version::parse("0.2.0").unwrap();
        for old in ["0.1.9", "0.2.0", "v0.2.0", "0.2.0-rc.1"] {
            assert!(newer(&manifest(old), &running, "linux-x86_64").unwrap().is_none(), "{old}");
        }
        let r = newer(&manifest("v0.2.1"), &running, "linux-x86_64").unwrap().unwrap();
        assert_eq!(r.version, Version::parse("0.2.1").unwrap());
        let e = newer(&manifest("0.3.0"), &running, "darwin-aarch64").unwrap_err();
        assert!(e.to_string().contains("no build for darwin-aarch64"), "{e}");
        assert!(newer(&manifest("latest"), &running, "linux-x86_64").is_err());
    }

    fn archive(entries: &[(&str, &[u8], tar::EntryType)]) -> Vec<u8> {
        let mut b = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (path, data, kind) in entries {
            let mut h = tar::Header::new_gnu();
            h.set_entry_type(*kind);
            h.set_size(data.len() as u64);
            h.set_mode(0o755);
            b.append_data(&mut h, path, *data).unwrap();
        }
        b.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn an_archive_gives_its_one_krnld_and_nothing_else() {
        let file = tar::EntryType::Regular;
        assert_eq!(unpack(&archive(&[("krnld", b"new", file)])).unwrap(), b"new");
        assert_eq!(unpack(&archive(&[("./krnld", b"new", file)])).unwrap(), b"new");
        for bad in [
            archive(&[("krnld", b"new", file), ("README", b"x", file)]),
            archive(&[("krnld", b"new", file), ("krnld", b"again", file)]),
            archive(&[("bin/krnld", b"new", file)]),
            archive(&[("krnld", b"", tar::EntryType::Symlink)]),
            archive(&[]),
            b"not an archive".to_vec(),
        ] {
            assert!(unpack(&bad).is_err());
        }
    }

    #[test]
    fn the_release_key_is_a_minisign_key_and_the_desktop_apps() {
        let text = String::from_utf8(base64::engine::general_purpose::STANDARD.decode(PUBLIC_KEY).unwrap()).unwrap();
        minisign_verify::PublicKey::decode(&text).unwrap();
        let conf = concat!(env!("CARGO_MANIFEST_DIR"), "/../krnl-desktop/tauri.conf.json");
        let conf: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(conf).unwrap()).unwrap();
        let theirs = conf.pointer("/plugins/updater/pubkey").expect("the desktop app pins a release key");
        assert_eq!(theirs, PUBLIC_KEY, "krnld and the desktop app trust one release key");
    }
}
