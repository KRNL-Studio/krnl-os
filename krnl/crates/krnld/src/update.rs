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
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context};
use base64::Engine;
use semver::Version;
use serde::Deserialize;

use crate::daemon::{Daemon, Held};

/// Where krnld's releases are announced: a file in the public releases repository (GATE-RELEASES).
pub const MANIFEST_URL: &str =
    "https://raw.githubusercontent.com/KRNL-Studio/krnl-os-releases/refs/heads/main/updates/krnld.json";

/// The public half of KRNL's release signing key as `tauri signer generate` writes it, base64 of
/// a minisign public key. It is the desktop app's (`plugins.updater.pubkey` in
/// krnl-desktop/tauri.conf.json): one key signs both. It is KRNL's release key, minisign key
/// 0D5AD7D70F58B556 (krnl-desktop/src/update.rs says where its private half is kept).
pub const PUBLIC_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDBENUFEN0Q3MEY1OEI1NTYKUldSV3RWZ1AxOWRhRFJYVFdzUU04bzE4L2pFYW0xY2gvM3JCSStDNXNLU2JhY21rMWpYQ0QzT2UK";

/// How often a service's krnld looks for a release, and how many seconds after it starts it
/// first looks (at random in that range, so machines started together do not all ask at once),
/// as the runner does for its kit.
const EVERY: Duration = Duration::from_secs(6 * 3600);
const FIRST: std::ops::Range<u64> = 30..90;

const MANIFEST_MAX: usize = 1 << 20;
const ARCHIVE_MAX: usize = 256 << 20;
/// How much an archive may unpack to: one krnld and its tar headers.
const UNPACKED_MAX: u64 = ARCHIVE_MAX as u64 + (1 << 20);
/// How long a new krnld has to say its version.
const VERSION_WAIT: Duration = Duration::from_secs(30);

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

    /// Whether the manifest is on this machine or its own network: a test's server, or one a
    /// person gave with `--from`. Such a source may lead anywhere. A public one may lead only to
    /// public addresses over https, so a manifest someone changed, which nothing signs, cannot
    /// make krnld ask anything on this machine or its network.
    fn private(&self) -> bool {
        reqwest::Url::parse(&self.manifest).is_ok_and(|u| local(&u))
    }
}

/// Whether `url` names this machine or its own network, by its address or as `localhost`,
/// whatever its scheme.
fn local(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else { return false };
    match host.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>() {
        Ok(ip) => !global(ip),
        Err(_) => {
            let name = host.trim_end_matches('.').to_ascii_lowercase();
            name == "localhost" || name.ends_with(".localhost")
        }
    }
}

/// Whether `url` is https at a public address, as far as its name says: a name's addresses are
/// checked when it is looked up (`PublicOnly`).
fn public(url: &reqwest::Url) -> bool {
    url.scheme() == "https" && url.host_str().is_some() && !local(url)
}

/// Whether `ip` is reachable on the internet: not this machine, a private or shared network
/// (Tailscale's 100.64/10 among them), link-local, multicast, documentation or reserved.
fn global(ip: IpAddr) -> bool {
    fn v4(ip: Ipv4Addr) -> bool {
        let [a, b, c, _] = ip.octets();
        !(ip.is_unspecified()
            || ip.is_loopback()
            || ip.is_private()
            || ip.is_link_local()
            || ip.is_broadcast()
            || ip.is_documentation()
            || ip.is_multicast()
            || a == 0
            || (a == 100 && b & 0xc0 == 64)
            || (a == 192 && b == 0 && c == 0)
            || (a == 198 && b & 0xfe == 18)
            || a >= 240)
    }
    fn v6(ip: Ipv6Addr) -> bool {
        if let Some(mapped) = ip.to_ipv4_mapped() {
            return v4(mapped);
        }
        let s = ip.segments();
        !(ip.is_unspecified()
            || ip.is_loopback()
            || ip.is_multicast()
            || s[0] & 0xfe00 == 0xfc00
            || s[0] & 0xffc0 == 0xfe80
            || s[0] & 0xffc0 == 0xfec0
            || (s[0] == 0x2001 && s[1] == 0x0db8)
            || (s[0] == 0x64 && s[1] == 0xff9b))
    }
    match ip {
        IpAddr::V4(ip) => v4(ip),
        IpAddr::V6(ip) => v6(ip),
    }
}

/// Looks names up as usual, keeping only public addresses (`global`).
struct PublicOnly;

impl reqwest::dns::Resolve for PublicOnly {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let host = name.as_str().to_owned();
            let all: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            let kept: Vec<SocketAddr> = all.into_iter().filter(|a| global(a.ip())).collect();
            if kept.is_empty() {
                return Err(format!("{host} has no public address").into());
            }
            Ok(Box::new(kept.into_iter()) as reqwest::dns::Addrs)
        })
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
    let manifest = get(&source.manifest, MANIFEST_MAX, source.private()).await?;
    newer(&manifest, running, &platform()?)
}

fn newer(manifest: &[u8], running: &Version, platform: &str) -> anyhow::Result<Option<Release>> {
    let m: Manifest = serde_json::from_slice(manifest).context("the release manifest is not one krnld can read")?;
    let version = Version::parse(unprefixed(&m.version))
        .with_context(|| format!("the release manifest's version {:?} is not a version", m.version))?;
    // Precedence, so a build of the same version (`0.2.0+other`) is not newer.
    if version.cmp_precedence(running) != std::cmp::Ordering::Greater {
        return Ok(None);
    }
    let p = m.platforms.get(platform).with_context(|| format!("krnld {version} has no build for {platform}"))?;
    Ok(Some(Release { version, notes: m.notes, url: p.url.clone(), signature: p.signature.clone() }))
}

impl Release {
    /// The new krnld: its archive downloaded, the signature checked, and `krnld` read out of it.
    pub async fn fetch(&self, source: &Source) -> anyhow::Result<Vec<u8>> {
        let archive = get(&self.url, ARCHIVE_MAX, source.private()).await?;
        verify(&archive, &self.signature, &source.key, &self.version)?;
        unpack(&archive)
    }
}

/// `url`'s body, up to `max` bytes. Unless the source is `private`, `url` and every address it
/// redirects to must be public (`Source::private`).
async fn get(url: &str, max: usize, private: bool) -> anyhow::Result<Vec<u8>> {
    // reqwest's rustls brings no cryptography of its own here; it uses ring, as russh does.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut client = reqwest::Client::builder()
        .user_agent(concat!("krnld/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(300));
    if !private {
        let parsed = reqwest::Url::parse(url).with_context(|| format!("{url} is not an address"))?;
        if !public(&parsed) {
            bail!("{url} is not a public https address, so krnld does not fetch it for a public release source");
        }
        // No proxy either: a proxy looks names up itself, past `PublicOnly`.
        client = client.no_proxy().dns_resolver(PublicOnly).redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10 {
                attempt.error("it redirected more than 10 times")
            } else if public(attempt.url()) {
                attempt.follow()
            } else {
                let to = attempt.url().to_string();
                attempt.error(format!("it redirected to {to}, which is not a public https address"))
            }
        }));
    }
    let client = client.build()?;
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
    match Version::parse(unprefixed(signed)) {
        Ok(v) if v == *version => Ok(()),
        _ => bail!("the release's signature is for version {signed}, not {version}"),
    }
}

/// A version as a manifest or signature writes it, with or without one `v` before it.
fn unprefixed(v: &str) -> &str {
    v.strip_prefix('v').unwrap_or(v)
}

/// The `krnld` in a release archive: a gzipped tar holding that one file, as
/// `tar -czf krnld-<version>-<target>.tar.gz -C <folder> krnld` makes it.
fn unpack(archive: &[u8]) -> anyhow::Result<Vec<u8>> {
    unpack_within(archive, UNPACKED_MAX)
}

/// `unpack`, reading no more than `max` bytes of unpacked tar. Entries are read raw: a pax or
/// long-name header is passed over unread and changes nothing, so none is ever held in memory,
/// and `krnld` is the plain name in the file's own header.
fn unpack_within(archive: &[u8], max: u64) -> anyhow::Result<Vec<u8>> {
    let mut unpacked = flate2::read::GzDecoder::new(archive).take(max);
    let found = (|| {
        let mut tar = tar::Archive::new(&mut unpacked);
        let mut found = None;
        for entry in tar.entries().context("the release archive is not a gzipped tar")?.raw(true) {
            let mut entry = entry.context("the release archive is damaged")?;
            let kind = entry.header().entry_type();
            if matches!(kind, tar::EntryType::XGlobalHeader | tar::EntryType::XHeader) {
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
    })();
    if found.is_err() && unpacked.limit() == 0 {
        bail!("the release archive unpacks to more than {max} bytes");
    }
    found
}

/// How the new krnld's file is named until it takes the old one's place.
const NEW: &str = ".krnld-new-";

/// On a Mac, gives the service's definition what this version adds to it (`service::link_to_app`). For a krnld
/// that an older one is about to put in its place, and that it runs to hear its version (`put`): the one moment
/// before launchd starts the new file, when macOS looks at the agent again and may tell the person about it.
pub fn before_taking_over(exe: &Path) -> anyhow::Result<()> {
    let new = exe.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(NEW));
    match exe.parent() {
        Some(dir) if new && cfg!(target_os = "macos") => crate::service::link_to_app(dir),
        _ => Ok(()),
    }
}

/// Puts `binary` in place of the krnld at `exe`, as `install` does: written to a new file beside
/// it, checked to run here and to say it is `version`, then renamed over it.
pub fn put(exe: &Path, binary: &[u8], version: &Version) -> anyhow::Result<()> {
    put_if(exe, binary, version, |new, exe| std::fs::rename(new, exe).map(|()| true)).map(|_| ())
}

fn put_if(
    exe: &Path,
    binary: &[u8],
    version: &Version,
    commit: impl FnOnce(&Path, &Path) -> std::io::Result<bool>,
) -> anyhow::Result<bool> {
    let dir = exe.parent().context("krnld's folder")?;
    only_mine(dir)?;
    let new = dir.join(format!("{NEW}{}-{}", std::process::id(), uuid::Uuid::now_v7().simple()));
    let done = (|| {
        // Only this account may open it, from the start: the folder may be one others write in.
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&new)
            .with_context(|| format!("could not write beside {}", exe.display()))?;
        f.write_all(binary)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o755))?;
        f.sync_all()?;
        drop(f);
        let out = run_version(&new)?;
        let said = String::from_utf8_lossy(&out.stdout);
        if !out.status.success() || said.trim() != format!("krnld {version}") {
            bail!("the new krnld does not run here as krnld {version}: it said {:?} and {}", said.trim(), out.status);
        }
        if !commit(&new, exe).with_context(|| format!("could not put the new krnld at {}", exe.display()))? {
            return Ok(false);
        }
        // The new krnld is in place now, so a folder that cannot be synced is not a failed update.
        if let Err(e) = std::fs::File::open(dir).and_then(|d| d.sync_all()) {
            tracing::warn!("could not sync {}: {e}", dir.display());
        }
        Ok(true)
    })();
    if !matches!(done, Ok(true)) {
        let _ = std::fs::remove_file(&new);
    }
    done
}

/// What `krnld version` said, and how it exited.
struct Said {
    status: std::process::ExitStatus,
    stdout: Vec<u8>,
}

/// Refuses a folder another account could change: one it owns, or one others may write in
/// without the sticky bit. There they could rename a file of their own over the new krnld
/// between its check and its rename.
fn only_mine(dir: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(dir).with_context(|| format!("could not read {}", dir.display()))?;
    // SAFETY: geteuid has no preconditions and cannot fail.
    let me = unsafe { libc::geteuid() };
    let theirs = m.uid() != me && m.uid() != 0;
    let shared = m.mode() & 0o022 != 0 && m.mode() & 0o1000 == 0;
    if theirs || shared {
        bail!(
            "krnld is in {}, which other accounts can change, so it does not update itself there; \
             put krnld in a folder only you can write in",
            dir.display()
        );
    }
    Ok(())
}

/// Runs `krnld version` with the file just written, giving it `VERSION_WAIT` to exit. Another
/// thread's fork in this process may still hold the file open for writing for a moment, which
/// Linux refuses to run (ETXTBSY), so it tries again briefly. What it says goes to a file, not a
/// pipe, since something it starts could hold a pipe open for ever.
fn run_version(exe: &Path) -> anyhow::Result<Said> {
    use std::io::{Seek, SeekFrom};
    use std::process::Stdio;
    let said = exe.with_extension("said");
    let out = std::fs::OpenOptions::new().read(true).write(true).create_new(true).mode(0o600).open(&said);
    let _ = std::fs::remove_file(&said);
    let mut out = out.with_context(|| format!("could not write beside {}", exe.display()))?;
    for _ in 0..50 {
        let started = std::process::Command::new(exe)
            .arg("version")
            .stdin(Stdio::null())
            .stdout(out.try_clone()?)
            .stderr(Stdio::null())
            .spawn();
        let mut child = match started {
            Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            started => started.context("could not run the new krnld")?,
        };
        let deadline = Instant::now() + VERSION_WAIT;
        while child.try_wait()?.is_none() {
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                bail!("the new krnld did not say its version within {} seconds", VERSION_WAIT.as_secs());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let status = child.wait()?;
        let mut stdout = Vec::new();
        out.seek(SeekFrom::Start(0))?;
        (&mut out).take(64 << 10).read_to_end(&mut stdout)?;
        return Ok(Said { status, stdout });
    }
    bail!("could not run the new krnld: it stayed busy")
}

/// When a service's krnld looks for a release: `first` after it starts (at random in that range,
/// in seconds), then `every`; a failed update is tried again `retry_after` later, `retries` times,
/// before it waits for the next scheduled check. TS: atlas-runner.mjs scheduleKitChecks,
/// KIT_EVERY_MS, KIT_RETRY_MS and KIT_RETRIES
#[derive(Debug, Clone)]
pub struct Schedule {
    pub first: std::ops::Range<u64>,
    pub every: Duration,
    pub retry_after: Duration,
    pub retries: u32,
}

impl Default for Schedule {
    fn default() -> Schedule {
        Schedule { first: FIRST, every: EVERY, retry_after: Duration::from_secs(5 * 60), retries: 3 }
    }
}

/// What a service's krnld does about the releases it finds (KOB-246): whether its scheduled checks
/// take one, and the Update presses in KRNL OS (agents.requestKitUpdate) its runner has been told
/// of. A press is acted on whatever `auto` says, and once: the newest press handled is kept in the
/// state folder, so a press made while krnld was down is acted on when it starts, and none twice
/// across a restart.
pub struct Updates {
    /// `"autoUpdate"` in the runner's config: false makes the scheduled checks only say a release
    /// is out.
    auto: bool,
    /// TS: REQUEST_FILE, `kit-request`.
    file: std::path::PathBuf,
    request: Arc<std::sync::Mutex<UpdateRequest>>,
    retry_save: tokio::sync::Notify,
    pressed: tokio::sync::Notify,
    /// How many new presses there have been, so one taken while a release waits still restarts
    /// the retries. TS: retryKit's `attempts = 0` on each press
    presses: std::sync::atomic::AtomicU64,
    /// TS: `pendingKit.pressed`: a release found after a press is waiting for the running work
    /// to end, and new runs wait until it is in.
    holding: std::sync::atomic::AtomicBool,
}

#[derive(Default)]
struct UpdateRequest {
    /// TS: savedRequest. A negative timestamp on disk is pending; a positive one was handled.
    saved: f64,
    /// TS: unsavedRequest. The latest press received while the file could not be written.
    unsaved: f64,
    /// The check finished but its positive marker could not be written yet.
    acknowledge: bool,
}

impl Updates {
    /// The updates of the krnld whose state folder is `state`.
    pub fn new(state: &Path, auto: bool) -> Updates {
        let file = state.join("update-request");
        let saved = std::fs::read_to_string(&file)
            .ok()
            .and_then(|t| t.trim().parse::<f64>().ok())
            .filter(|n| n.is_finite())
            .unwrap_or(0.0);
        let updates = Updates {
            auto,
            file,
            request: Arc::new(std::sync::Mutex::new(UpdateRequest { saved, ..UpdateRequest::default() })),
            retry_save: tokio::sync::Notify::new(),
            pressed: tokio::sync::Notify::new(),
            presses: std::sync::atomic::AtomicU64::new(0),
            holding: std::sync::atomic::AtomicBool::new(false),
        };
        if saved < 0.0 {
            updates.pressed.notify_one();
        }
        updates
    }

    /// Updates that keep no press, for a check made once.
    fn unkept(auto: bool) -> Updates {
        Updates {
            auto,
            file: std::path::PathBuf::new(),
            request: Arc::default(),
            retry_save: tokio::sync::Notify::new(),
            pressed: tokio::sync::Notify::new(),
            presses: std::sync::atomic::AtomicU64::new(0),
            holding: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Someone pressed Update in KRNL OS at `at` (from the device key, through runner_poll or
    /// runnerWatch): check now and take a release, whatever `auto` says. Returns whether this
    /// press is new; one already handled changes nothing. TS: atlas-runner.mjs updateRequested
    pub fn requested(&self, at: f64) -> bool {
        let mut request = self.request.lock().unwrap_or_else(|e| e.into_inner());
        if !at.is_finite() || at <= request.saved.abs() || at < request.unsaved {
            return false;
        }
        request.unsaved = at;
        request.acknowledge = false;
        let persisted = self.save_press(&mut request);
        if !persisted {
            self.retry_save.notify_one();
        }
        persisted
    }

    fn save_press(&self, request: &mut UpdateRequest) -> bool {
        if let Err(e) = self.save(-request.unsaved) {
            tracing::debug!("could not save the Update press in {}: {e}", self.file.display());
            return false;
        }
        request.saved = -request.unsaved;
        request.unsaved = 0.0;
        self.presses.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.pressed.notify_one();
        true
    }

    async fn retry_marker(&self) -> std::convert::Infallible {
        loop {
            self.retry_save.notified().await;
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let mut request = self.request.lock().unwrap_or_else(|e| e.into_inner());
                if request.unsaved != 0.0 && !self.save_press(&mut request) {
                    continue;
                }
                if !request.acknowledge || self.save_acknowledgement(&mut request) {
                    break;
                }
            }
        }
    }

    fn save(&self, at: f64) -> std::io::Result<()> {
        crate::runner::write_private(&self.file, at.to_string().as_bytes())?;
        if let Some(parent) = self.file.parent() {
            std::fs::File::open(parent)?.sync_all()?;
        }
        Ok(())
    }

    /// A check or install only acknowledges the press it processed. A newer one stays pending.
    fn acknowledge(&self, generation: u64) {
        let mut request = self.request.lock().unwrap_or_else(|e| e.into_inner());
        if request.saved >= 0.0
            || request.unsaved > 0.0
            || generation != self.presses.load(std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        if !self.save_acknowledgement(&mut request) {
            request.acknowledge = true;
            self.retry_save.notify_one();
        }
    }

    fn save_acknowledgement(&self, request: &mut UpdateRequest) -> bool {
        if let Err(e) = self.save(-request.saved) {
            tracing::debug!("could not acknowledge the Update press in {}: {e}", self.file.display());
            return false;
        }
        request.saved = -request.saved;
        request.acknowledge = false;
        true
    }

    /// Whether new runs wait: a release found after a press, waiting for the running work to end.
    /// TS: `pendingKit?.pressed` in the runner's claim loop
    pub fn holds_runs(&self) -> bool {
        self.holding.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Holds new runs back while a pressed-for release waits to go in, or lets them be claimed
    /// again.
    pub fn hold_runs(&self, hold: bool) {
        self.holding.store(hold, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Why a check is made. TS: checkKit's `mode`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// The scheduled check: it takes a release only with `auto`.
    Scheduled,
    /// Someone pressed Update: it takes one, and new runs wait for it.
    Pressed,
    /// A failed update tried again: it takes one.
    Retry,
}

/// Keeps a service's krnld current. It looks for a release a minute or so after starting and
/// every 6 hours after, and at once when someone presses Update. A release found is fetched and
/// checked at once, and put in place once no session is running and no run is still being
/// started or reported (`Daemon::work`): a session never ends for it, and none starts while it goes
/// in. With automatic updates off, a scheduled check only says a release is out. A failed update
/// is tried again in 5 minutes, up to 3 times. Returns the version now at `exe` and the hold that
/// keeps sessions from starting, for the caller to exit on so the service manager starts the new
/// krnld.
pub async fn keep_current(daemon: &Arc<Daemon>, source: &Source, exe: &Path, updates: &Updates) -> (Version, Held) {
    keep_current_on(daemon, source, exe, updates, &Schedule::default()).await
}

/// `keep_current` on another schedule, for tests.
pub async fn keep_current_on(
    daemon: &Arc<Daemon>,
    source: &Source,
    exe: &Path,
    updates: &Updates,
    schedule: &Schedule,
) -> (Version, Held) {
    tokio::select! {
        complete = check_for_updates(daemon, source, exe, updates, schedule) => complete,
        never = updates.retry_marker() => match never {},
    }
}

async fn check_for_updates(
    daemon: &Arc<Daemon>,
    source: &Source,
    exe: &Path,
    updates: &Updates,
    schedule: &Schedule,
) -> (Version, Held) {
    let first = if schedule.first.is_empty() {
        schedule.first.start
    } else {
        rand::Rng::gen_range(&mut rand::thread_rng(), schedule.first.clone())
    };
    let mut scheduled = tokio::time::Instant::now() + Duration::from_secs(first);
    let mut retry: Option<(tokio::time::Instant, Mode)> = None;
    let mut retries = 0;
    loop {
        let retry_at = retry.map(|(at, _)| at);
        let mut mode = tokio::select! {
            () = tokio::time::sleep_until(scheduled) => {
                scheduled = tokio::time::Instant::now() + schedule.every;
                Mode::Scheduled
            }
            () = async { tokio::time::sleep_until(retry_at.unwrap_or(scheduled)).await }, if retry_at.is_some() => {
                retry.take().map_or(Mode::Retry, |(_, mode)| mode)
            }
            () = updates.pressed.notified() => {
                retries = 0;
                retry = None;
                Mode::Pressed
            }
        };
        let apply = mode != Mode::Scheduled || updates.auto;
        let pressed_retry = retry.filter(|(_, mode)| *mode == Mode::Pressed).map(|(at, _)| at);
        // A press while the release waits to go in makes `mode` Pressed, and restarts the retries.
        let presses = updates.presses.load(std::sync::atomic::Ordering::SeqCst);
        let taken = take_as(daemon, source, exe, updates, &mut mode, apply, pressed_retry).await;
        if mode == Mode::Pressed && updates.presses.load(std::sync::atomic::Ordering::SeqCst) != presses {
            retries = 0;
        }
        match taken {
            Ok(Some(done)) => return done,
            // A scheduled check leaves a retry waiting as it is: one that only said a release is
            // out has not taken it. TS: retryKit's timer is cleared only by the check it starts.
            Ok(None) if mode == Mode::Scheduled => {}
            Ok(None) => {
                retries = 0;
                retry = None;
            }
            Err(e) => {
                tracing::warn!("krnld could not update itself: {e:#}");
                if !apply || (mode == Mode::Scheduled && retry.is_some()) {
                    continue;
                }
                if retries >= schedule.retries {
                    if mode == Mode::Pressed {
                        updates.acknowledge(presses);
                        updates.hold_runs(false);
                    }
                    retries = 0;
                    retry = None;
                    tracing::info!("krnld update: giving up until the next scheduled check");
                } else {
                    retries += 1;
                    tracing::info!("krnld update: trying again in {} minutes", schedule.retry_after.as_secs() / 60);
                    let again = if mode == Mode::Pressed { Mode::Pressed } else { Mode::Retry };
                    retry = Some((tokio::time::Instant::now() + schedule.retry_after, again));
                }
            }
        }
    }
}

/// Takes a release newer than this krnld, if there is one, as `keep_current` describes.
pub async fn take(daemon: &Arc<Daemon>, source: &Source, exe: &Path) -> anyhow::Result<Option<(Version, Held)>> {
    take_as(daemon, source, exe, &Updates::unkept(true), &mut Mode::Retry, true, None).await
}

/// One check, as `keep_current` makes it for `mode`. Unless `apply`, a release found is only said
/// to be out. A press while the release waits to go in makes `mode` Pressed, and checks again for
/// a newer one. TS: atlas-runner.mjs checkKit and kitWhenIdle
async fn take_as(
    daemon: &Arc<Daemon>,
    source: &Source,
    exe: &Path,
    updates: &Updates,
    mode: &mut Mode,
    apply: bool,
    pressed_retry: Option<tokio::time::Instant>,
) -> anyhow::Result<Option<(Version, Held)>> {
    use std::sync::atomic::Ordering::SeqCst;

    let mut seen = updates.presses.load(SeqCst);
    let running = running();
    let Some(mut release) = check(source, &running).await? else {
        if *mode == Mode::Pressed {
            updates.acknowledge(seen);
            updates.hold_runs(false);
        }
        tracing::debug!("krnld {running} is the newest release");
        return Ok(None);
    };
    if !apply {
        tracing::info!(
            "krnld {} is out (this is {running}); automatic updates are off, so it waits for Update in KRNL OS",
            release.version
        );
        return Ok(None);
    }
    let mut binary = release.fetch(source).await?;
    updates.hold_runs(*mode == Mode::Pressed);
    let new_runs_wait = if *mode == Mode::Pressed { "; new runs wait until then" } else { "" };
    tracing::info!("krnld {} is out; it goes in once no session is running{new_runs_wait}", release.version);
    let held = loop {
        let retry_due = async {
            if let Some(at) = pressed_retry {
                tokio::time::sleep_until(at).await;
            }
        };
        let candidate = tokio::select! {
            biased;
            // TS: the kit retry timer runs even while a scheduled kit waits for running work.
            // Leave the retry in the outer loop so it can fetch the latest release.
            () = retry_due, if *mode == Mode::Scheduled && pressed_retry.is_some() => return Ok(None),
            () = updates.pressed.notified() => None,
            held = daemon.hold_when_idle() => Some(held),
        };
        let latest = updates.presses.load(SeqCst);
        if let Some(held) = candidate {
            if *mode == Mode::Scheduled && pressed_retry.is_some() && latest == seen {
                return Ok(None);
            }
            if latest == seen {
                break held;
            }
        } else if latest == seen && *mode == Mode::Pressed {
            continue;
        }
        // TS: checkKit and kitWhenIdle. Refresh before applying, even if the daemon became
        // idle at the same time as the next press arrived.
        seen = latest;
        *mode = Mode::Pressed;
        updates.hold_runs(true);
        if let Some(newer) = check(source, &release.version).await? {
            let downloaded = newer.fetch(source).await?;
            tracing::info!("krnld {} is out too, and goes in in place of {}", newer.version, release.version);
            (binary, release) = (downloaded, newer);
        }
        tracing::info!("Update pressed in KRNL OS: new runs wait until krnld {} is in", release.version);
    };
    let request = updates.request.clone();
    let generation = {
        let marker = request.lock().unwrap_or_else(|e| e.into_inner());
        if marker.unsaved > 0.0 || updates.presses.load(SeqCst) != seen {
            updates.hold_runs(false);
            return Ok(None);
        }
        marker.saved.abs()
    };
    let (exe, version) = (exe.to_path_buf(), release.version.clone());
    let put_in = tokio::task::spawn_blocking(move || {
        put_if(&exe, &binary, &version, |new, exe| {
            let marker = request.lock().unwrap_or_else(|e| e.into_inner());
            if marker.unsaved > 0.0 || marker.saved.abs() != generation {
                return Ok(false);
            }
            std::fs::rename(new, exe).map(|()| true)
        })
    })
    .await
    .map_err(anyhow::Error::from);
    match put_in.and_then(|result| result) {
        Ok(true) => {}
        result => {
            updates.hold_runs(false);
            drop(held);
            return result.map(|_| None);
        }
    }
    if *mode == Mode::Pressed {
        updates.acknowledge(seen);
    }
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
        for old in ["0.1.9", "0.2.0", "v0.2.0", "0.2.0-rc.1", "0.2.0+older-build"] {
            assert!(newer(&manifest(old), &running, "linux-x86_64").unwrap().is_none(), "{old}");
        }
        let r = newer(&manifest("v0.2.1"), &running, "linux-x86_64").unwrap().unwrap();
        assert_eq!(r.version, Version::parse("0.2.1").unwrap());
        let e = newer(&manifest("0.3.0"), &running, "darwin-aarch64").unwrap_err();
        assert!(e.to_string().contains("no build for darwin-aarch64"), "{e}");
        assert!(newer(&manifest("latest"), &running, "linux-x86_64").is_err());
        assert!(newer(&manifest("vv0.2.1"), &running, "linux-x86_64").is_err());
    }

    #[test]
    fn a_public_source_leads_only_to_public_https_addresses() {
        let url = |u: &str| reqwest::Url::parse(u).unwrap();
        for ok in [
            MANIFEST_URL,
            "https://objects.githubusercontent.com/x",
            "https://1.1.1.1/x",
            "https://[2606:4700::1111]/x",
        ] {
            assert!(public(&url(ok)), "{ok}");
        }
        for no in [
            "http://github.com/x",
            "https://localhost/x",
            "https://a.localhost./x",
            "https://127.0.0.1:8080/admin/reset",
            "https://2130706433/x",
            "https://0.0.0.0/x",
            "https://10.1.2.3/x",
            "https://172.16.0.1/x",
            "https://192.168.1.1/x",
            "https://100.101.102.103/x",
            "https://169.254.169.254/latest/meta-data",
            "https://[::1]/x",
            "https://[::ffff:127.0.0.1]/x",
            "https://[fd7a:115c:a1e0::1]/x",
            "https://[fe80::1]/x",
            "https://[fec0::1]/x",
            "file:///etc/passwd",
        ] {
            assert!(!public(&url(no)), "{no}");
        }
        assert!(!Source::krnl().private());
        let source = |manifest: &str| Source { manifest: manifest.into(), key: String::new() };
        assert!(source("http://127.0.0.1:9/krnld.json").private());
        assert!(source("http://localhost:9/krnld.json").private());
        assert!(!source("http://releases.example.com/krnld.json").private());
    }

    #[tokio::test]
    async fn a_public_source_never_reaches_an_address_on_this_machine() {
        let release = Release {
            version: Version::parse("99.0.0").unwrap(),
            notes: None,
            url: "http://127.0.0.1:1/admin/reset".into(),
            signature: String::new(),
        };
        for source in
            [Source::krnl(), Source { manifest: "http://releases.example.com/krnld.json".into(), key: String::new() }]
        {
            let e = release.fetch(&source).await.unwrap_err();
            assert!(e.to_string().contains("not a public https address"), "{e}");
        }
    }

    #[test]
    fn krnld_updates_itself_only_in_a_folder_no_other_account_can_change() {
        let dir = std::env::temp_dir().join(format!("krnld-update-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir(&dir).unwrap();
        let mode = |m: u32| std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(m)).unwrap();
        for (m, ok) in [(0o700, true), (0o755, true), (0o1777, true), (0o775, false), (0o777, false)] {
            mode(m);
            assert_eq!(only_mine(&dir).is_ok(), ok, "{m:o}");
        }
        mode(0o777);
        let e = put(&dir.join("krnld"), b"anything", &Version::new(9, 0, 0)).unwrap_err();
        assert!(e.to_string().contains("other accounts can change"), "{e}");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir(&dir).unwrap();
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
            archive(&[("././@LongLink", b"krnld", tar::EntryType::GNULongName), ("evil", b"new", file)]),
            archive(&[]),
            b"not an archive".to_vec(),
        ] {
            assert!(unpack(&bad).is_err());
        }
    }

    #[test]
    fn a_pax_header_changes_nothing_that_is_taken() {
        let (file, pax) = (tar::EntryType::Regular, tar::EntryType::XHeader);
        let renamed = archive(&[("PaxHeaders/krnld", b"17 path=bin/evil\n", pax), ("krnld", b"new", file)]);
        assert_eq!(unpack(&renamed).unwrap(), b"new");
        let named = archive(&[("PaxHeaders/evil", b"14 path=krnld\n", pax), ("evil", b"new", file)]);
        assert!(unpack(&named).is_err());
    }

    #[test]
    fn an_archive_that_unpacks_past_its_bound_is_refused_unread() {
        let file = tar::EntryType::Regular;
        let huge = vec![b'9'; 2 << 20];
        let a = archive(&[("PaxHeaders/krnld", &huge, tar::EntryType::XHeader), ("krnld", b"new", file)]);
        let e = unpack_within(&a, 1 << 20).unwrap_err();
        assert!(e.to_string().contains("unpacks to more than"), "{e}");
        assert_eq!(unpack_within(&archive(&[("krnld", b"new", file)]), 1 << 20).unwrap(), b"new");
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
