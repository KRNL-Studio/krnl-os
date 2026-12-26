//! What a core serving other machines needs besides its callers' sign-in (remote_auth.rs): the browser
//! origins it answers (CORS), and the writer fence that stops every write while the workspace moves to
//! another host (`POST /api/admin/fence`).
//!
//! # The fence
//!
//! Fencing sets a flag every mutating request is refused on with a 503 `workspace_fenced`, pauses the
//! scheduler and the offloader, checkpoints the WAL into the database file (`wal_checkpoint(TRUNCATE)`),
//! and then holds the database's write lock (`begin immediate` on a connection of its own) until the
//! fence is lifted. So a write from anywhere, a route the flag does not cover included, cannot commit:
//! a snapshot taken after the fence (`snapshot-export`) is the last state of the workspace, and nothing
//! written here after it can be lost by the move.
//!
//! The fence outlives the process: putting it up first writes `{db}.fence` (mode 0600, fsynced, and its
//! directory too) before the request is answered, and `App::new` reads it back before anything else
//! runs, so a fenced core that restarts comes back read-only, its scheduler and offloader held, and
//! takes writes again only when an admin takes the fence down (`{ "readOnly": false }`), which removes
//! the file first. A copy whose workspace has moved to another core (`{db}.moved`, moves.rs) is fenced
//! whatever the file says, and its fence cannot be taken down.
//!
//! While fenced, a request that may write is refused before its body is read, unless it is signed in: an
//! `/api/rpc` body is read (2 MiB at most, as `/api/rpc` takes) only for a signed-in caller, to see whether it only asks.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use anyhow::{Context, Result};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use krnl_store::rusqlite::Connection;
use serde_json::{json, Value};

use crate::{json_answer, App};

mod ops;
pub use ops::{confirm_workspace_single_writer, prune_workspace_ops, vacuum_workspace};
pub mod provisioning;

// ----- CORS -----

/// The browser origins a hosted core answers: `--cors-origin` / `KRNL_CORS_ORIGINS`.
#[derive(Default, Debug, Clone)]
pub struct Cors {
    origins: Vec<String>,
    any: bool,
}

impl Cors {
    /// Each origin is `scheme://host[:port]`, or `*` for any origin (answered without credentials).
    pub fn new(origins: impl IntoIterator<Item = String>) -> Result<Cors> {
        let mut cors = Cors::default();
        for origin in origins {
            let origin = origin.trim().trim_end_matches('/').to_owned();
            if origin.is_empty() {
                continue;
            }
            if origin == "*" {
                cors.any = true;
                continue;
            }
            let url = url::Url::parse(&origin).with_context(|| format!("CORS origin {origin:?} is not a URL"))?;
            anyhow::ensure!(
                matches!(url.scheme(), "http" | "https" | "tauri")
                    && url.host_str().is_some()
                    && url.path() == "/"
                    && url.query().is_none(),
                "CORS origin {origin:?} must be scheme://host[:port]"
            );
            cors.origins.push(url.origin().ascii_serialization());
        }
        Ok(cors)
    }

    pub fn is_empty(&self) -> bool {
        !self.any && self.origins.is_empty()
    }

    fn allows(&self, origin: &str) -> bool {
        self.any || self.origins.iter().any(|o| o == origin)
    }
}

const EXPOSED: &str = "x-request-id, retry-after, content-range, content-disposition, content-length";
const METHODS: &str = "GET, POST, PUT, PATCH, DELETE, OPTIONS";

/// Request headers a preflight may ask for: a header name's characters, and no more than 40 of them.
fn requested_headers(headers: &HeaderMap) -> String {
    let asked = headers.get(header::ACCESS_CONTROL_REQUEST_HEADERS).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let names: Vec<&str> = asked
        .split(',')
        .map(str::trim)
        .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        .take(40)
        .collect();
    if names.is_empty() {
        "authorization, content-type, x-request-id".into()
    } else {
        names.join(", ")
    }
}

/// Answers a preflight from an allowed origin, and marks every answer to one as readable by it.
/// `/auth/session` is left to its own handler (remote_auth/session.rs `session`): only the one dashboard
/// origin may call it, with credentials, so no wider rule here may answer its preflight or mark its
/// answers (a `*`, or another allowed origin, would replace that single origin).
pub(crate) async fn cors(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    if app.cors.is_empty() || req.uri().path() == crate::remote_auth::session::SESSION {
        return next.run(req).await;
    }
    let origin = req.headers().get(header::ORIGIN).and_then(|o| o.to_str().ok()).map(str::to_owned);
    let allowed = origin.filter(|o| app.cors.allows(o)).and_then(|o| HeaderValue::from_str(&o).ok());
    let Some(origin) = allowed else {
        let mut res = next.run(req).await;
        res.headers_mut().append(header::VARY, HeaderValue::from_static("Origin"));
        return res;
    };
    let allow_origin = if app.cors.any { HeaderValue::from_static("*") } else { origin };
    let mark = |h: &mut HeaderMap, any: bool| {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, allow_origin.clone());
        h.append(header::VARY, HeaderValue::from_static("Origin"));
        if !any {
            h.insert(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
        }
    };
    if req.method() == Method::OPTIONS && req.headers().contains_key(header::ACCESS_CONTROL_REQUEST_METHOD) {
        let mut res = StatusCode::NO_CONTENT.into_response();
        let h = res.headers_mut();
        mark(h, app.cors.any);
        h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static(METHODS));
        if let Ok(v) = HeaderValue::from_str(&requested_headers(req.headers())) {
            h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, v);
        }
        h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
        return res;
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    // An answer that is already public to every site (the dev mode scripts) stays that way, without
    // credentials, whatever this core's own list of origins.
    if h.get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_some_and(|v| v == "*") {
        h.append(header::VARY, HeaderValue::from_static("Origin"));
        return res;
    }
    mark(h, app.cors.any);
    h.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, HeaderValue::from_static(EXPOSED));
    res
}

// ----- Behind a reverse proxy -----

/// Where KRNL Cloud's gateway names the caller to a workspace's core. The gateway removes every
/// `x-original-` header from a request before it sets this one.
pub const CLOUD_CALLER: &str = "x-original-caller";

/// The header a trusted proxy names its caller in (krnl-serve `--trust-proxy-header`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyHeader {
    /// The last `X-Forwarded-For` entry (the one the proxy itself added; any before it were sent by the
    /// caller and prove nothing), else `X-Real-IP`. For Caddy or nginx in front of the core.
    XForwardedFor,
    /// `Fly-Client-IP`, which Fly's proxy sets on every request, overwriting any the caller sent. On
    /// Fly the last `X-Forwarded-For` entry is the app's own address, not the caller's.
    FlyClientIp,
    /// `CLOUD_CALLER`. Only a Cloud workspace's core reads it, so no setting names it.
    KrnlCloud,
}

impl std::str::FromStr for ProxyHeader {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<ProxyHeader> {
        match s.trim().to_ascii_lowercase().as_str() {
            "x-forwarded-for" => Ok(ProxyHeader::XForwardedFor),
            "fly-client-ip" => Ok(ProxyHeader::FlyClientIp),
            other => anyhow::bail!("--trust-proxy-header must be x-forwarded-for or fly-client-ip, not {other:?}"),
        }
    }
}

/// A block of peer addresses taken as the proxy, written `ADDR/BITS` (or a bare address).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProxyNet {
    net: std::net::IpAddr,
    bits: u8,
}

impl std::str::FromStr for ProxyNet {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<ProxyNet> {
        let s = s.trim();
        let (addr, bits) = s.split_once('/').unwrap_or((s, ""));
        let net: std::net::IpAddr =
            addr.parse().with_context(|| format!("--trusted-proxy {s:?} is not ADDRESS/BITS"))?;
        let max = if net.is_ipv4() { 32 } else { 128 };
        let bits = if bits.is_empty() {
            max
        } else {
            bits.parse::<u8>()
                .ok()
                .filter(|b| *b <= max)
                .with_context(|| format!("--trusted-proxy {s:?}: bad prefix"))?
        };
        let net = ProxyNet { net, bits };
        anyhow::ensure!(
            net.network() == net.net,
            "--trusted-proxy {s:?} has bits set past its prefix (did you mean {}/{bits}?)",
            net.network()
        );
        Ok(net)
    }
}

impl ProxyNet {
    /// `ip` with every bit past this block's prefix cleared.
    fn masked(&self, ip: std::net::IpAddr) -> std::net::IpAddr {
        use std::net::IpAddr::{V4, V6};
        let mask = |len: u32| if self.bits == 0 { 0 } else { u128::MAX << (len - u32::from(self.bits)) };
        match ip {
            V4(ip) => V4((u32::from(ip) & mask(32) as u32).into()),
            V6(ip) => V6((u128::from(ip) & mask(128)).into()),
        }
    }

    fn network(&self) -> std::net::IpAddr {
        self.masked(self.net)
    }

    /// Whether `ip` is in this block. An IPv4 address a dual-stack socket reports as `::ffff:a.b.c.d` is
    /// taken as the IPv4 address it is.
    pub fn contains(&self, ip: std::net::IpAddr) -> bool {
        let ip = ip.to_canonical();
        ip.is_ipv4() == self.net.is_ipv4() && self.masked(ip) == self.network()
    }
}

/// Which peers are a reverse proxy, and which header of theirs names the caller (krnl-serve
/// `--trust-proxy`, `--trust-proxy-header`, `--trusted-proxy`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustProxy {
    pub header: ProxyHeader,
    pub peers: Vec<ProxyNet>,
}

impl TrustProxy {
    /// A proxy on this machine (Caddy), naming its caller in `X-Forwarded-For`: `--trust-proxy` alone.
    pub fn loopback() -> TrustProxy {
        TrustProxy {
            header: ProxyHeader::XForwardedFor,
            peers: vec!["127.0.0.0/8".parse().expect("a block"), "::1/128".parse().expect("a block")],
        }
    }

    /// What this core trusts: its operator's setting, else KRNL Cloud's gateway if it holds a Cloud
    /// workspace. The peers are those docs/fly.md gives for a core on Fly ("Callers' addresses").
    fn of(app: &App) -> Option<&TrustProxy> {
        static CLOUD: LazyLock<TrustProxy> = LazyLock::new(|| TrustProxy {
            header: ProxyHeader::KrnlCloud,
            peers: vec!["0.0.0.0/0".parse().expect("a block")],
        });
        app.trust_proxy.get().or_else(|| app.provisioned_workspace.map(|_| &*CLOUD))
    }

    fn trusts(&self, peer: std::net::IpAddr) -> bool {
        self.peers.iter().any(|n| n.contains(peer))
    }
}

/// The caller a trusted proxy names in `header`.
pub(crate) fn forwarded_ip(headers: &HeaderMap, header: ProxyHeader) -> Option<std::net::IpAddr> {
    let only = |name| {
        let mut all = headers.get_all(name).iter();
        let (one, None) = (all.next()?, all.next()) else { return None };
        one.to_str().ok()
    };
    let text = match header {
        ProxyHeader::XForwardedFor => {
            let forwarded = headers
                .get_all("x-forwarded-for")
                .iter()
                .filter_map(|v| v.to_str().ok())
                .flat_map(|v| v.split(','))
                .map(str::trim)
                .rfind(|v| !v.is_empty());
            let real = || headers.get("x-real-ip").and_then(|v| v.to_str().ok()).map(str::trim);
            forwarded.or_else(real)?
        }
        // Exactly one: Fly's proxy sets it once. Two means something else is in the path.
        ProxyHeader::FlyClientIp => only("fly-client-ip")?.trim(),
        // One IPv6 caller usually has a whole /64, so its addresses count as one.
        ProxyHeader::KrnlCloud => {
            let ip = only(CLOUD_CALLER)?.parse::<std::net::IpAddr>().ok()?.to_canonical();
            return Some(if ip.is_ipv6() { ProxyNet { net: ip, bits: 64 }.network() } else { ip });
        }
    };
    text.parse::<std::net::IpAddr>()
        .ok()
        .or_else(|| text.parse::<std::net::SocketAddr>().ok().map(|a| a.ip()))
        .or_else(|| text.trim_start_matches('[').split(']').next().and_then(|t| t.parse().ok()))
}

/// With `--trust-proxy`, or on a Cloud workspace's core, a request from a trusted peer (the proxy) carries
/// the address the proxy names as its caller's, so every per-address limit (realtime sockets, rpc, pairing)
/// counts each caller on their own instead of all of them as the proxy. Any other peer is taken as it is,
/// whatever it sends.
pub(crate) async fn forwarded_client(State(app): State<Arc<App>>, mut req: Request, next: Next) -> Response {
    use axum::extract::ConnectInfo;
    if let Some(trust) = TrustProxy::of(&app) {
        let peer = req.extensions().get::<ConnectInfo<std::net::SocketAddr>>().map(|c| c.0);
        if let Some(peer) = peer.filter(|p| trust.trusts(p.ip())) {
            if let Some(ip) = forwarded_ip(req.headers(), trust.header) {
                req.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::new(ip, peer.port())));
            }
        }
    }
    next.run(req).await
}

// ----- A new volume -----

/// A hosted core (`hosted`) never makes an empty workspace on its own: a machine that comes up on a
/// fresh or unmounted volume would otherwise serve a blank one, and its first backup would be of that.
/// It starts on a database with data, or with no database only when told this is a new workspace
/// (`init`, krnl-serve `--init` / KRNL_INIT=1). A core for one person makes its database as it always has.
/// Returns whether the database is new. Hold its lock when using this to start the core.
pub fn check_new_workspace(db: &std::path::Path, hosted: bool, init: bool) -> Result<bool> {
    let new = krnl_keys::database_is_new(db)?;
    anyhow::ensure!(
        !new || !hosted || init,
        "refusing to start: there is no database at {db}. A hosted core does not make an empty workspace on its own. \
         If the volume should hold one, check it is mounted there. To bring one back, run `krnl-serve backup restore --db {db}` \
         or `krnl-serve snapshot import --in FILE --db {db}` first. For a new workspace, start once with --init (KRNL_INIT=1)",
        db = db.display()
    );
    Ok(new)
}

// ----- The fence -----

/// The writer fence's state (see the module's documentation).
#[derive(Default)]
pub(crate) struct Fence {
    /// `{db}.fence`, where the fence is kept across restarts.
    state: std::sync::OnceLock<PathBuf>,
    on: AtomicBool,
    /// The connection holding the database's write lock while fenced.
    held: Mutex<Option<Connection>>,
    /// The key to open that connection with (`App::install_maintenance`). Without it the fence is only
    /// the flag, and no checkpoint is made.
    key: std::sync::OnceLock<[u8; 32]>,
    /// Held across a whole change of the fence (`set_read_only`): the file on disk, the flag and the held
    /// write lock change together, so two requests racing (one up, one down) never leave the disk saying
    /// one thing and the flag another.
    pub(crate) transition: Mutex<()>,
    /// A fenced core cannot save a first-backup receipt in SQLite.
    pub(crate) import_backup: Mutex<Option<(Option<i64>, crate::backup::BackupInfo)>>,
    /// The final backup made behind this fence (`backup::final_once`).
    pub(crate) final_backup: Mutex<Option<crate::backup::BackupInfo>>,
    /// Whoever asks for the final backup waits here first, and a caller who hangs up leaves the queue.
    pub(crate) final_turn: Arc<tokio::sync::Mutex<()>>,
}

impl Fence {
    /// Whether the fence has the database's write lock, so that nothing at all can write.
    pub(crate) fn locked(&self) -> bool {
        self.held.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }
}

impl Fence {
    /// The time now, if the fence has the database's write lock. The lock stays the fence's while this reads
    /// the clock, so every write has ended and the next one begins later. None: no fence, or one without its lock.
    pub(crate) fn time_between_writes(&self) -> Option<jiff::Timestamp> {
        let held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        held.is_some().then(jiff::Timestamp::now)
    }
}

/// What a checkpoint did: SQLite's `(busy, log, checkpointed)` frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Checkpoint {
    pub busy: bool,
    pub log_frames: i64,
    pub checkpointed_frames: i64,
}

impl Checkpoint {
    fn json(&self) -> Value {
        json!({ "busy": self.busy, "logFrames": self.log_frames, "checkpointedFrames": self.checkpointed_frames })
    }
}

/// Where a database's fence is kept.
pub fn fence_path(db: &std::path::Path) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(".fence");
    PathBuf::from(name)
}

/// Write the fence's file durably: a private temporary file, fsynced, renamed into place, and the
/// directory fsynced.
pub(crate) fn persist_fence(path: &std::path::Path) -> Result<()> {
    let at = jiff::Timestamp::now().to_string();
    persist_private(path, "fence", json!({ "readOnly": true, "at": at }).to_string().as_bytes())
}

pub(crate) fn persist_private(path: &Path, tag: &str, bytes: &[u8]) -> Result<()> {
    use std::io::Write as _;
    let tmp = crate::snapshot::private_file(path, tag)?;
    let written = (|| {
        let mut f = std::fs::OpenOptions::new().write(true).open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path)?;
        crate::snapshot::sync_dir(&path.parent().map_or_else(
            || PathBuf::from("."),
            |p| {
                if p.as_os_str().is_empty() {
                    PathBuf::from(".")
                } else {
                    p.to_owned()
                }
            },
        ))
    })();
    if written.is_err() {
        std::fs::remove_file(&tmp).ok();
    }
    written.with_context(|| format!("keeping {tag} in {}", path.display()))
}

fn clear_fence(path: &std::path::Path) -> Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e).with_context(|| format!("removing {}", path.display())),
    }
    let dir = path.parent().filter(|p| !p.as_os_str().is_empty()).map_or_else(|| PathBuf::from("."), |p| p.to_owned());
    crate::snapshot::sync_dir(&dir)
}

/// Why the fence did not go up: nothing was changed.
#[derive(Debug)]
pub(crate) struct BackupRunning;

impl std::fmt::Display for BackupRunning {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("A backup is running. Try again in a few minutes.")
    }
}

impl std::error::Error for BackupRunning {}

/// How long the fence waits for the database. Tests make it wait in vain.
const BUSY_MS: u64 = if cfg!(test) { 1_000 } else { 10_000 };

fn maintenance_connection(path: &Path, key: &[u8; 32]) -> Result<Connection> {
    let conn = krnl_store::open_sqlite(path, Default::default())?;
    conn.execute_batch(&format!("pragma key = \"x'{}'\";", hex::encode(key)))?;
    conn.query_row("select count(*) from sqlite_master", [], |r| r.get::<_, i64>(0))
        .context("the database key does not open this file")?;
    conn.busy_timeout(std::time::Duration::from_millis(BUSY_MS))?;
    Ok(conn)
}

fn checkpoint_on(conn: &Connection) -> Result<Checkpoint> {
    Ok(conn.query_row("pragma wal_checkpoint(TRUNCATE)", [], |r| {
        Ok(Checkpoint { busy: r.get::<_, i64>(0)? != 0, log_frames: r.get(1)?, checkpointed_frames: r.get(2)? })
    })?)
}

impl App {
    /// Read the fence kept for this database (`App::new` calls it first thing): a fenced database comes
    /// back fenced, by the flag; `install_maintenance` then holds its write lock too.
    pub(crate) fn restore_fence(&self) {
        let path = fence_path(self.store.path());
        // A copy whose workspace moved to another core (moves.rs) stays read-only, fence file or not.
        let fenced = path.exists() || crate::moves::moved_path(self.store.path()).exists();
        self.fence.state.set(path).ok();
        if fenced {
            self.fence.on.store(true, Ordering::SeqCst);
            tracing::warn!(
                "[fence] this workspace was fenced before it stopped: it is read-only until an admin lifts the fence"
            );
        }
    }

    /// Let the fence and `checkpoint` open the database: krnl-serve gives the key it opened it with. A
    /// fence restored from before a restart takes the database's write lock now.
    pub fn install_maintenance(&self, key: [u8; 32]) -> Result<()> {
        self.fence.key.set(key).ok();
        if self.read_only() {
            self.hold_fence()?;
        }
        Ok(())
    }

    /// The database key `install_maintenance` was given.
    pub(crate) fn maintenance_key(&self) -> Option<[u8; 32]> {
        self.fence.key.get().copied()
    }

    /// Fold the WAL in and take the database's write lock for the fence. Nothing without the key.
    fn hold_fence(&self) -> Result<Option<Checkpoint>> {
        let Some(key) = self.fence.key.get() else {
            tracing::warn!("[fence] fenced by flag only: this core was not given its database key");
            return Ok(None);
        };
        let mut held = self.fence.held.lock().unwrap_or_else(|e| e.into_inner());
        if held.is_some() {
            return Ok(None);
        }
        let conn = maintenance_connection(self.store.path(), key)?;
        // The store's writer waits meanwhile, so the changes sent since the last whole backup can still be
        // completed behind the fence (backup/changes.rs).
        let done = self.store.folding_log(&conn, || {
            let done = checkpoint_on(&conn)?;
            anyhow::ensure!(!done.busy, "the WAL could not be folded in for the fence: the database is busy");
            conn.execute_batch("begin immediate").context("taking the database's write lock")?;
            Ok(done)
        })?;
        *held = Some(conn);
        tracing::info!("[fence] the workspace is read-only; {done:?}");
        Ok(Some(done))
    }

    /// Whether the workspace is fenced: every write refused.
    pub fn read_only(&self) -> bool {
        self.fence.on.load(Ordering::SeqCst)
    }

    /// Fold the WAL into the database file. None without `install_maintenance`. Blocks.
    pub fn checkpoint(&self) -> Result<Option<Checkpoint>> {
        let Some(key) = self.fence.key.get() else { return Ok(None) };
        let held = self.fence.held.lock().unwrap_or_else(|e| e.into_inner());
        if held.is_some() {
            // Fenced: the WAL was folded in as the fence went up, and nothing has been written since.
            return Ok(None);
        }
        Ok(Some(checkpoint_on(&maintenance_connection(self.store.path(), key)?)?))
    }

    /// Put the fence up or take it down. Blocks: putting it up waits for a write in progress. The fence
    /// is kept on disk before it is said to be up, and removed from disk before it comes down.
    /// A backup reads the database for minutes and would keep the lock from the fence, so it is refused
    /// with `BackupRunning` until that ends. A fence that cannot go up leaves the workspace writable.
    pub fn set_read_only(&self, on: bool) -> Result<Option<Checkpoint>> {
        let _transition = self.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
        if !on {
            if self.provisioned_workspace.is_some() && self.read_only() {
                // An older core could leave a fence up without its lock.
                self.hold_fence()?;
            }
            self.lift_fence()?;
            return Ok(None);
        }
        let was_up = self.read_only();
        let _no_backup = if was_up { None } else { Some(self.backup_gc.idle().ok_or(BackupRunning)?) };
        persist_fence(&self.fence_file())?;
        self.fence.on.store(true, Ordering::SeqCst);
        let held = self.hold_fence();
        if held.is_err() && !was_up {
            if let Err(still_up) = self.drop_fence() {
                tracing::error!("[fence] the workspace stays read-only: {still_up:#}");
            }
        }
        held
    }

    fn fence_file(&self) -> PathBuf {
        self.fence.state.get().cloned().unwrap_or_else(|| fence_path(self.store.path()))
    }

    fn lift_fence(&self) -> Result<()> {
        if self.provisioned_workspace.is_some() && self.read_only() {
            let held = self.fence.held.lock().unwrap_or_else(|e| e.into_inner());
            let conn = held.as_ref().context("a cloud release requires the database write lock")?;
            let pending = provisioning::release_import(self, conn)?;
            let state = self.fence_file();
            clear_fence(&state)?;
            if let Some(seed) = pending {
                if let Err(error) = provisioning::complete_import(conn, &seed) {
                    if !conn.is_autocommit() {
                        conn.execute_batch("ROLLBACK; BEGIN IMMEDIATE")?;
                    }
                    persist_fence(&state)?;
                    return Err(error);
                }
            }
        }
        self.drop_fence()
    }

    fn drop_fence(&self) -> Result<()> {
        let state = self.fence_file();
        clear_fence(&state)?;
        self.fence.import_backup.lock().unwrap_or_else(|e| e.into_inner()).take();
        self.fence.final_backup.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(conn) = self.fence.held.lock().unwrap_or_else(|e| e.into_inner()).take() {
            conn.execute_batch("rollback").ok();
        }
        // No new sign-out can race this drain while we hold the transition lock.
        if let Err(error) = self.remote_auth.sessions.unfenced(&self.store) {
            persist_fence(&state)?;
            self.hold_fence()?;
            return Err(error);
        }
        self.fence.on.store(false, Ordering::SeqCst);
        self.scheduler.wake.notify_one();
        self.offload_wake.notify_one();
        tracing::info!("[fence] the workspace takes writes again");
        Ok(())
    }

    /// Whether the fence on disk and the flag agree (tests: after racing changes).
    #[cfg(test)]
    pub(crate) fn fence_consistent(&self) -> bool {
        let _transition = self.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
        let state = self.fence.state.get().cloned().unwrap_or_else(|| fence_path(self.store.path()));
        let held = self.fence.held.lock().unwrap_or_else(|e| e.into_inner()).is_some();
        let on = self.read_only();
        state.exists() == on && (self.fence.key.get().is_none() || held == on)
    }
}

/// A write refused by the fence. A copy that moved away says where it went, since trying again here will
/// never work (moves.rs).
fn fenced(app: &App) -> Response {
    let moved = app.moved_to();
    let message = match &moved {
        Some(m) if !m.name.is_empty() => {
            format!("This copy moved to {}. It is read-only here, so open the workspace there to change it.", m.name)
        }
        Some(_) => "This copy moved to another home. It is read-only here.".to_owned(),
        None => {
            "This workspace is being updated or moved, and is read-only until that ends. Try again in a few minutes."
                .to_owned()
        }
    };
    json_answer(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({
            "error": "workspace_fenced",
            "code": "workspace_fenced",
            "status": "error",
            "errorMessage": message,
            "movedTo": moved,
        }),
    )
}

/// The routes a fenced core still answers whatever their method: none of them writes to the database.
const FENCED_ALLOWED: [&str; 13] = [
    ADMIN_FENCE,
    // A move runs with the fence up: none of these writes to the database (moves.rs).
    crate::moves::STATE,
    crate::moves::EXPORT,
    crate::moves::IMPORT,
    crate::moves::SUMMARY,
    crate::moves::MARK,
    "/api/realtime-token",
    "/api/health",
    "/healthz",
    crate::remote_auth::session::SIGN_IN,
    crate::remote_auth::session::SESSION,
    crate::remote_auth::session::TOKEN,
    crate::remote_auth::session::SIGN_OUT,
];
pub(crate) const ADMIN_FENCE: &str = "/api/admin/fence";
/// The most of an `/api/rpc` body a fenced core reads to see whether it only asks: what `/api/rpc`
/// itself takes (axum's default body limit, 2 MiB). A larger body would be refused there anyway,
/// so reading more only lets a caller make the core hold it.
const RPC_BODY_LIMIT: usize = 2 * 1024 * 1024;

/// While fenced: a request that may write is refused, except an `/api/rpc` batch of queries only.
pub(crate) async fn fence(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    if !app.read_only() || matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS) {
        return next.run(req).await;
    }
    let path = req.uri().path().trim_end_matches('/').to_owned();
    // A rewritten route (`__path`) is not looked into: refused.
    let rewritten = req.uri().query().is_some_and(|q| q.contains("__path"));
    if rewritten {
        return fenced(&app);
    }
    if let Some(moved) = crate::remote_auth::session::moved_mcp(&app, &path) {
        return moved;
    }
    if FENCED_ALLOWED.contains(&path.as_str()) {
        return next.run(req).await;
    }
    if path == "/api/rpc" {
        // Only a signed-in caller's body is read at all; anyone else is refused before it is buffered.
        if !crate::signed_in(&app, req.headers()) {
            return fenced(&app);
        }
        let declared = req
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok());
        if declared.is_some_and(|n| n > RPC_BODY_LIMIT) {
            return fenced(&app);
        }
        let (parts, body) = req.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, RPC_BODY_LIMIT).await else { return fenced(&app) };
        let calls: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        let only_queries =
            calls["calls"].as_array().is_some_and(|calls| calls.iter().all(|c| c["kind"].as_str() == Some("query")));
        if !only_queries {
            return fenced(&app);
        }
        return next.run(Request::from_parts(parts, Body::from(bytes))).await;
    }
    fenced(&app)
}

/// Whether the caller may use the admin routes: a hosted caller marked admin, the admin token
/// (`KRNL_ADMIN_TOKEN`), or, on a core for one person, its launch token.
pub(crate) fn is_admin(app: &App, headers: &HeaderMap) -> bool {
    if app.remote_auth.is_remote()
        && crate::signed_in(app, headers)
        && crate::remote_auth::verified_caller(headers).is_some_and(|v| v.is_admin)
    {
        return true;
    }
    if crate::authorized(app, headers) {
        return true;
    }
    has_admin_token(app, headers)
}

fn has_admin_token(app: &App, headers: &HeaderMap) -> bool {
    crate::functions::bearer_token(headers).is_some_and(|t| app.remote_auth.is_admin_token(&t))
}

/// `GET /api/admin/fence`: `{ readOnly }`. `POST` with `{ "readOnly": true | false }` puts the fence up or
/// takes it down, and answers what the checkpoint did.
pub(crate) async fn admin_fence(State(app): State<Arc<App>>, req: Request) -> Response {
    if !is_admin(&app, req.headers()) {
        return json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" }));
    }
    if req.method() == Method::GET {
        return json_answer(StatusCode::OK, json!({ "ok": true, "readOnly": app.read_only() }));
    }
    if req.method() != Method::POST {
        return crate::no_route();
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 4096).await else {
        return json_answer(StatusCode::BAD_REQUEST, json!({ "error": "bad_request" }));
    };
    let Some(on) = serde_json::from_slice::<Value>(&bytes).ok().and_then(|v| v["readOnly"].as_bool()) else {
        return json_answer(
            StatusCode::BAD_REQUEST,
            json!({ "error": "bad_request", "errorMessage": "Send { \"readOnly\": true | false }" }),
        );
    };
    if !on {
        if let Some(moved) = app.moved_to() {
            return json_answer(
                StatusCode::CONFLICT,
                json!({
                    "error": "moved",
                    "readOnly": true,
                    "movedTo": moved,
                    "errorMessage": format!("This copy moved to {}. It stays read-only, so the workspace is only written in one place.", moved.name),
                }),
            );
        }
    }
    let worker = app.clone();
    match tokio::task::spawn_blocking(move || worker.set_read_only(on)).await {
        Ok(Ok(done)) => json_answer(
            StatusCode::OK,
            json!({ "ok": true, "readOnly": app.read_only(), "checkpoint": done.map(|d| d.json()) }),
        ),
        Ok(Err(error)) if error.is::<BackupRunning>() => json_answer(
            StatusCode::CONFLICT,
            json!({ "error": "busy", "readOnly": app.read_only(), "errorMessage": error.to_string() }),
        ),
        other => {
            tracing::error!("[fence] could not change the fence: {other:?}");
            json_answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "server", "readOnly": app.read_only() }))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use axum::extract::ConnectInfo;
    use tower::ServiceExt as _;

    async fn seen_as(app: &Arc<crate::App>, peer: &str, headers: &[(&str, &str)]) -> String {
        let echo = axum::Router::new()
            .route(
                "/",
                axum::routing::get(
                    |ConnectInfo(a): ConnectInfo<std::net::SocketAddr>| async move { a.ip().to_string() },
                ),
            )
            .layer(axum::middleware::from_fn_with_state(app.clone(), super::forwarded_client));
        let mut req = axum::http::Request::builder().uri("/");
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let mut req = req.body(axum::body::Body::empty()).unwrap();
        req.extensions_mut().insert(ConnectInfo(peer.parse::<std::net::SocketAddr>().unwrap()));
        let res = echo.oneshot(req).await.unwrap();
        String::from_utf8(axum::body::to_bytes(res.into_body(), 1024).await.unwrap().to_vec()).unwrap()
    }

    #[tokio::test]
    async fn only_a_trusted_loopback_proxy_names_the_caller() {
        let w = crate::functions::world::World::new("trust-proxy");
        let app = w.app.clone();
        let xff = [("x-forwarded-for", "6.6.6.6, 203.0.113.9")];
        // Not trusted: the proxy's own address, whatever the headers say.
        assert_eq!(seen_as(&app, "127.0.0.1:5000", &xff).await, "127.0.0.1");
        app.set_trust_proxy(super::TrustProxy::loopback());
        // Trusted: the last address the proxy added, not one the caller made up before it.
        assert_eq!(seen_as(&app, "127.0.0.1:5000", &xff).await, "203.0.113.9");
        assert_eq!(seen_as(&app, "[::1]:5000", &[("x-real-ip", "2001:db8::7")]).await, "2001:db8::7");
        assert_eq!(seen_as(&app, "127.0.0.1:5000", &[("x-forwarded-for", "not an address")]).await, "127.0.0.1");
        // A peer that is not on this machine is never a trusted proxy.
        assert_eq!(seen_as(&app, "198.51.100.4:5000", &xff).await, "198.51.100.4");
        // So callers behind the proxy each get their own share of the socket limits.
        let a = app.sockets.take(Some("203.0.113.9".parse().unwrap()), true);
        let b = app.sockets.take(Some("203.0.113.10".parse().unwrap()), true);
        assert!(a.is_some() && b.is_some());
    }

    #[tokio::test]
    async fn behind_fly_only_fly_client_ip_from_a_trusted_peer_names_the_caller() {
        let w = crate::functions::world::World::new("trust-fly");
        let app = w.app.clone();
        app.set_trust_proxy(super::TrustProxy {
            header: "Fly-Client-IP".parse().unwrap(),
            peers: vec!["172.16.0.0/12".parse().unwrap()],
        });
        let fly = [("fly-client-ip", "203.0.113.9"), ("x-forwarded-for", "203.0.113.9, 66.241.124.1")];
        // From the proxy: Fly-Client-IP, not the last X-Forwarded-For entry (the app's own address).
        assert_eq!(seen_as(&app, "172.16.3.4:5000", &fly).await, "203.0.113.9");
        // The same seen through a dual-stack socket.
        assert_eq!(seen_as(&app, "[::ffff:172.16.3.4]:5000", &fly).await, "203.0.113.9");
        // From anywhere else the header is ignored: a caller cannot name itself someone else.
        assert_eq!(seen_as(&app, "198.51.100.4:5000", &fly).await, "198.51.100.4");
        assert_eq!(seen_as(&app, "[fdaa:0:1::2]:5000", &fly).await, "fdaa:0:1::2");
        assert_eq!(seen_as(&app, "127.0.0.1:5000", &fly).await, "127.0.0.1");
        // X-Forwarded-For alone is not read in this mode, and two Fly-Client-IP headers are not believed.
        assert_eq!(seen_as(&app, "172.16.3.4:5000", &[("x-forwarded-for", "6.6.6.6")]).await, "172.16.3.4");
        let twice = [("fly-client-ip", "6.6.6.6"), ("fly-client-ip", "203.0.113.9")];
        assert_eq!(seen_as(&app, "172.16.3.4:5000", &twice).await, "172.16.3.4");
        assert_eq!(seen_as(&app, "172.16.3.4:5000", &[("fly-client-ip", "junk")]).await, "172.16.3.4");
    }

    /// A core of a Cloud workspace, as krnl-serve makes one from its workspace id.
    fn cloud_core(name: &str) -> crate::functions::world::World {
        let mut w = crate::functions::world::World::new(name);
        Arc::get_mut(&mut w.app).unwrap().set_provisioned_workspace(Some(uuid::Uuid::from_u128(42)));
        w
    }

    #[tokio::test]
    async fn a_cloud_core_counts_each_caller_the_gateway_names() {
        let w = cloud_core("cloud-callers");
        for (named, counted) in [
            ("203.0.113.9", "203.0.113.9"),
            ("203.0.113.10", "203.0.113.10"),
            ("::ffff:203.0.113.9", "203.0.113.9"),
            // One IPv6 caller has a whole /64.
            ("2001:db8:1:2::5", "2001:db8:1:2::"),
            ("2001:db8:1:2:ffff::9", "2001:db8:1:2::"),
            ("2001:db8:1:3::5", "2001:db8:1:3::"),
        ] {
            let named = [("x-original-caller", named), ("x-forwarded-for", "198.51.100.1")];
            assert_eq!(seen_as(&w.app, "172.16.3.4:5000", &named).await, counted);
            assert_eq!(seen_as(&w.app, "[::ffff:172.16.3.4]:5000", &named).await, counted);
        }
    }

    #[tokio::test]
    async fn a_cloud_core_counts_the_peer_unless_one_good_address_is_named() {
        let w = cloud_core("cloud-peers");
        let caller = "x-original-caller";
        for headers in [
            &[][..],
            &[(caller, "203.0.113.9"), (caller, "203.0.113.10")],
            &[(caller, "203.0.113.9, 203.0.113.10")],
            &[(caller, "203.0.113.9:443")],
            &[(caller, "junk")],
            &[(caller, "")],
            &[("x_original_caller", "203.0.113.9")],
            &[("x-forwarded-for", "203.0.113.9"), ("x-real-ip", "203.0.113.9"), ("fly-client-ip", "203.0.113.9")],
        ] {
            assert_eq!(seen_as(&w.app, "172.16.3.4:5000", headers).await, "172.16.3.4", "{headers:?}");
        }
        let named = [(caller, "203.0.113.9")];
        assert_eq!(seen_as(&w.app, "[fdaa:0:1::2]:5000", &named).await, "fdaa:0:1::2");
    }

    #[tokio::test]
    async fn only_a_cloud_core_with_no_trust_setting_reads_the_gateways_header() {
        use super::{ProxyHeader, TrustProxy};
        let named = [("x-original-caller", "203.0.113.9"), ("x-forwarded-for", "198.51.100.1")];
        let own = crate::functions::world::World::new("own-core");
        for peer in ["172.16.3.4", "127.0.0.1"] {
            assert_eq!(seen_as(&own.app, &format!("{peer}:5000"), &named).await, peer);
        }
        // Its operator's setting is the only one it follows, and that setting cannot name this header.
        own.app.set_trust_proxy(TrustProxy::loopback());
        assert_eq!(seen_as(&own.app, "127.0.0.1:5000", &named).await, "198.51.100.1");
        assert_eq!(seen_as(&own.app, "127.0.0.1:5000", &named[..1]).await, "127.0.0.1");
        for name in ["x-original-caller", "krnl-cloud", "krnlcloud"] {
            assert!(name.parse::<ProxyHeader>().is_err(), "{name}");
        }
        // The same setting on a Cloud core comes first.
        let cloud = cloud_core("cloud-trust");
        cloud.app.set_trust_proxy(TrustProxy::loopback());
        assert_eq!(seen_as(&cloud.app, "127.0.0.1:5000", &named).await, "198.51.100.1");
        assert_eq!(seen_as(&cloud.app, "172.16.3.4:5000", &named).await, "172.16.3.4");
    }

    #[test]
    fn proxy_blocks_and_headers_parse_strictly() {
        use super::{ProxyHeader, ProxyNet};
        let net: ProxyNet = "10.1.0.0/16".parse().unwrap();
        assert!(net.contains("10.1.200.3".parse().unwrap()));
        assert!(!net.contains("10.2.0.1".parse().unwrap()));
        assert!(!net.contains("::1".parse().unwrap()));
        let all: ProxyNet = "0.0.0.0/0".parse().unwrap();
        assert!(all.contains("198.51.100.4".parse().unwrap()) && all.contains("::ffff:1.2.3.4".parse().unwrap()));
        assert!(!all.contains("fdaa::2".parse().unwrap()), "an IPv4 block never takes an IPv6 peer");
        let six: ProxyNet = "fdaa::/16".parse().unwrap();
        assert!(six.contains("fdaa:0:1::2".parse().unwrap()) && !six.contains("fdab::1".parse().unwrap()));
        let one: ProxyNet = "192.0.2.7".parse().unwrap();
        assert!(one.contains("192.0.2.7".parse().unwrap()) && !one.contains("192.0.2.8".parse().unwrap()));
        for bad in ["10.1.2.3/16", "10.0.0.0/33", "::/129", "nope/8", "10.0.0.0/x", ""] {
            assert!(bad.parse::<ProxyNet>().is_err(), "{bad}");
        }
        assert_eq!("X-Forwarded-For".parse::<ProxyHeader>().unwrap(), ProxyHeader::XForwardedFor);
        assert_eq!(" fly-client-ip ".parse::<ProxyHeader>().unwrap(), ProxyHeader::FlyClientIp);
        assert!("forwarded".parse::<ProxyHeader>().is_err());
    }

    #[test]
    fn a_hosted_core_does_not_make_an_empty_workspace_unless_told_to() {
        let dir = std::env::temp_dir().join(format!("krnl-new-volume-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("krnl.db");
        let err = super::check_new_workspace(&db, true, false).unwrap_err().to_string();
        assert!(err.contains("--init") && err.contains("backup restore") && err.contains("mounted"), "{err}");
        assert!(!db.exists(), "nothing was made in its place");
        // An empty file is no better than none.
        std::fs::write(&db, b"").unwrap();
        assert!(super::check_new_workspace(&db, true, false).is_err());
        // Told it is new, or a core for one person: as before.
        super::check_new_workspace(&db, true, true).unwrap();
        super::check_new_workspace(&db, false, false).unwrap();
        // A database with data starts, told or not.
        std::fs::write(&db, b"data").unwrap();
        super::check_new_workspace(&db, true, false).unwrap();
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn racing_fence_changes_leave_the_disk_the_flag_and_the_lock_in_step() {
        let w = crate::functions::world::World::new("fence-race");
        w.app.install_maintenance([6; 32]).unwrap();
        let app: Arc<crate::App> = w.app.clone();
        for round in 0..8 {
            let threads: Vec<_> = (0..8)
                .map(|i| {
                    let app = app.clone();
                    std::thread::spawn(move || {
                        for j in 0..6 {
                            app.set_read_only((i + j + round) % 2 == 0).unwrap();
                        }
                    })
                })
                .collect();
            for t in threads {
                t.join().unwrap();
            }
            assert!(app.fence_consistent(), "round {round}: the fence file, flag and lock disagree");
        }
        app.set_read_only(false).unwrap();
        assert!(!app.read_only() && app.fence_consistent());
    }
}
