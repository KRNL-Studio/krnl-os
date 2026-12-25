//! KRNL OS's API on this device. It speaks the protocol the React UI already speaks to today's
//! TypeScript backend (`/api/rpc`, `/api/realtime-token`, the Phoenix websocket), so the UI runs on
//! it unchanged. It listens on 127.0.0.1 only, on a port picked at launch, and answers only a
//! caller holding the token made at launch, which the desktop window is given and nothing else is.
//!
//! A core hosted for other machines (krnl-serve `--auth-mode token | workos`, on a VPS or KRNL Cloud)
//! listens where it is told, verifies each caller's own bearer token instead (remote_auth.rs), answers
//! the browser origins it is configured with, and can be fenced read-only for a move (hosted.rs).

pub mod access;
#[cfg(test)]
mod agent_keys_tests;
pub mod agent_kit;
mod attachments;
pub mod backup;
pub mod cloud_device;
pub mod functions;
mod history_http;
pub mod hosted;
pub mod inbox_history;
pub mod live;
mod mcp_handoff;
pub mod moves;
pub mod native_auth;
pub mod native_connectors;
pub mod outbound;
mod pair;
mod pictures;
pub mod presence;
#[cfg(unix)]
pub mod public_ingress;
mod reading;
pub mod realtime;
pub mod remote_auth;
pub mod rpc;
mod rpc_limit;
pub mod scheduler;
pub mod shutdown;
pub mod snapshot;
pub mod storage;
pub mod storage_s3;
mod test_jobs;
pub mod theme;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{RawQuery, Request, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use krnl_store::Store;
use rand::RngCore;
use serde_json::{json, Value};

pub use functions::mcp_oauth::rules as mcp_rules;
pub use rpc::Identity;

#[cfg(all(feature = "test-identities", not(debug_assertions)))]
compile_error!("krnl-api must not be built with test-identities in release builds");

/// Only a debug build for local tests can serve more than one test identity.
pub const SERVES_TEST_PEOPLE: bool = cfg!(feature = "test-identities");
/// Whether this build can send GitHub's requests to a local stand-in (the `github-stub` feature). The
/// desktop app refuses to compile with it.
pub const GITHUB_STUB: bool = cfg!(feature = "github-stub");

const PERSON: &str = "x-krnl-person";

const ONE_PERSON: &str =
    "This core serves one person: build krnl-serve with --features test-identities to sign others in";

/// Who a request is from: the person the app was started for, or (in a build that serves test
/// people) the one its `x-krnl-person` header names, by lower-case letters as today's backend takes
/// them. None for a header this build cannot honour, so no request is answered as the wrong person.
fn caller(app: &App, headers: &HeaderMap) -> Option<Identity> {
    if app.remote_auth.is_remote() {
        // A hosted caller is who remote_auth verified, and only that.
        if headers.contains_key(PERSON) {
            return None;
        }
        return remote_auth::verified_caller(headers).map(|v| v.identity);
    }
    let Some(person) = headers.get(PERSON) else { return Some(app.identity.clone()) };
    let letters =
        person.to_str().ok().filter(|p| (1..=20).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_lowercase()))?;
    if !SERVES_TEST_PEOPLE {
        return None;
    }
    // TS: hub/server/auth.ts identify(), "dev:<letters>": named by its letters, with no email.
    Some(Identity {
        token_identifier: format!("test|{letters}"),
        name: letters[..1].to_uppercase() + &letters[1..],
        email: String::new(),
    })
}

/// Call first in `main`. glibc gives each thread that meets contention a heap of its own and keeps
/// what it frees there, so after the blocking pool has built a few large answers the core holds
/// memory it no longer uses: 366 MB after the 10,000-row bench, against 58 MB with two heaps. Two
/// are plenty for one person's requests.
pub fn limit_heaps() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        extern "C" {
            fn mallopt(param: std::ffi::c_int, value: std::ffi::c_int) -> std::ffi::c_int;
        }
        const M_ARENA_MAX: std::ffi::c_int = -8;
        // SAFETY: mallopt only sets a tuning value in glibc's allocator.
        unsafe {
            mallopt(M_ARENA_MAX, 2);
        }
    }
}

/// Give the system back the memory that is free. glibc keeps what is freed below a block still in use, so
/// one look round a large workspace left the core holding 125 MB, of which 97 MB was free. The scheduler
/// calls this with its periodic jobs, and each whole backup at its end. Other allocators do it by themselves.
pub(crate) fn give_back_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        extern "C" {
            fn malloc_trim(pad: usize) -> std::ffi::c_int;
        }
        // SAFETY: malloc_trim takes the allocator's own locks and touches only memory that is free.
        unsafe {
            malloc_trim(0);
        }
    }
}

pub struct Secrets {
    /// Signs realtime passes.
    pub realtime: [u8; 32],
    /// Keys the topic names.
    pub topic: [u8; 32],
}

impl Secrets {
    pub fn random() -> Self {
        let mut s = Secrets { realtime: [0; 32], topic: [0; 32] };
        rand::rngs::OsRng.fill_bytes(&mut s.realtime);
        rand::rngs::OsRng.fill_bytes(&mut s.topic);
        s
    }

    /// The secrets of a core on `store`. Realtime passes are signed with a secret of this database's own,
    /// derived from its key and its device id (`Store::derive_secret`), so a pass handed out before a restart
    /// still holds after it until it runs out: a window left open across a restart, or a server's deploy, can
    /// join again with the pass it has, and its client then asks again for what it shows. A pass from another
    /// database fails, even one opened with the same key. The topic secret is new on each launch, so the
    /// topics a window had are not announced on again: the queries it asks again name the new ones.
    pub fn of(store: &Store) -> Self {
        let label = format!("{REALTIME_PASS_LABEL}:{}", store.device());
        Secrets { realtime: store.derive_secret(&label), ..Secrets::random() }
    }
}

/// The label of the secret realtime passes are signed with (`Secrets::of`).
const REALTIME_PASS_LABEL: &str = "realtime-pass";

pub struct App {
    pub store: Store,
    pub secrets: Secrets,
    pub topics: live::Topics,
    pub hub: live::Hub,
    pub presence: presence::Presence,
    /// The bearer token the UI must send. Made at launch, held in memory only.
    pub token: String,
    pub identity: Identity,
    /// The built UI (hub/dist-desktop), if this core serves it.
    pub ui: Option<PathBuf>,
    /// The key this install signs the device kit in its UI with (`agent_kit`).
    pub(crate) kit_key: agent_kit::KitKey,
    #[cfg(unix)]
    pub(crate) public_forms: std::sync::Mutex<Option<std::sync::Weak<public_ingress::Profile>>>,
    /// The port, once bound: requests for any other host are refused.
    pub port: std::sync::OnceLock<u16>,
    /// When the program started, for the first-answer timing in the log.
    pub started: std::time::Instant,
    /// What error reports keep between calls (`functions::client_errors`).
    pub(crate) errors: functions::client_errors::Reporting,
    /// Each caller's calls this minute (`rpc_limit`).
    pub(crate) rpc_limit: rpc_limit::RpcLimit,
    /// How much is read at once, and how much of it is held (`reading`).
    pub(crate) reading: reading::Reading,
    /// Smaller copies of stored pictures, held for the pages that ask again (`pictures`).
    pub(crate) pictures: Arc<pictures::Pictures>,
    /// Runs the functions scheduled for later (`scheduler`).
    pub(crate) scheduler: scheduler::Scheduler,
    /// Every stored file's size, read at most every 30 seconds, for the storage ceiling (`storage`).
    pub(crate) stored_total: storage::StoredTotal,
    /// Fresh OS authentication belongs only to this running native profile.
    native_auth: native_auth::NativeAuth,
    github_desktop: bool,
    github_device: Option<functions::github_device::Device>,
    /// Settings, Connectors on the desktop (`native_connectors`): the shell's keychain and sidecar.
    connectors: Option<native_connectors::Installed>,
    /// The network and the configuration other services need (`outbound`): a route table in tests.
    pub outbound: outbound::Outbound,
    /// Where MCP's address comes from (D7): the process environment, or the address the app was given
    /// (`set_mcp_origin`). Never a request's `Host`.
    pub(crate) mcp: functions::mcp_config::Config,
    /// The MCP connection request a browser handed to the app's window (`mcp_handoff`), and the shell's way
    /// to show it there.
    pub(crate) mcp_handoff: mcp_handoff::Handoff,
    /// The dev mode connection a browser handed to the app's window (`mcp_handoff::devmode`).
    pub(crate) devmode_handoff: mcp_handoff::devmode::Handoff,
    /// How callers are told apart when the core is hosted (`install_remote_auth`); the launch token alone
    /// by default.
    pub remote_auth: remote_auth::RemoteAuth,
    /// The browser origins a hosted core answers (`set_cors`).
    pub(crate) cors: hosted::Cors,
    /// Host names a hosted core answers for; any when empty (`set_allowed_hosts`).
    pub(crate) allowed_hosts: Vec<String>,
    /// The writer fence (hosted.rs).
    pub(crate) fence: hosted::Fence,
    /// The object store stored files' bytes move to, if one is configured (`install_blob_store`).
    pub(crate) blobs: std::sync::OnceLock<Arc<storage_s3::S3Client>>,
    pub(crate) offload_wake: tokio::sync::Notify,
    pub(crate) offloader_started: std::sync::atomic::AtomicBool,
    /// How long an object no stored file names stays in the bucket (`set_blob_delete_grace`), in ms.
    pub(crate) blob_delete_grace_ms: std::sync::atomic::AtomicU64,
    /// The encrypted backup job's settings, if it runs (`install_backups`).
    pub(crate) backups: std::sync::OnceLock<backup::BackupConfig>,
    /// What the offloader knows of the backups before it deletes an object (backup.rs `BackupGc`).
    pub(crate) backup_gc: backup::BackupGc,
    pub(crate) scheduled_backups: std::sync::Mutex<backup::ScheduledBackups>,
    /// What the job that sends changes between backups knows (`changes`).
    pub(crate) backup_changes: std::sync::Mutex<backup::changes::Changes>,
    /// When everything written was last known to be in a backup or sent after one, in seconds. 0: not since
    /// this start.
    pub(crate) changes_sent_at: std::sync::atomic::AtomicI64,
    /// When the newest verified backup was last known to be enough: it holds everything, or what was written since is
    /// sent (backup/changes.rs `whole_is_enough`). In seconds. 0: not since this start.
    pub(crate) backed_up_at: std::sync::atomic::AtomicI64,
    /// The ID read from a provisioned workspace's database before serving.
    pub(crate) provisioned_workspace: Option<uuid::Uuid>,
    /// The signed statements of KRNL Cloud's control plane this process has taken.
    pub(crate) statements: hosted::provisioning::Taken,
    #[cfg(any(test, feature = "export-testkit"))]
    pub(crate) shared_export_scratch_for_test: bool,
    /// The origin a hosted core is reached at (`set_public_origin`), for the links it makes.
    pub(crate) public_origin: std::sync::OnceLock<url::Url>,
    /// The one other origin (a KRNL Cloud dashboard) that may hand a browser a session at
    /// `/auth/session` across origins (`set_session_origin`, session.rs).
    pub(crate) session_origin: std::sync::OnceLock<String>,
    /// Which peers are a reverse proxy, and the header of theirs that names the real caller (krnl-serve
    /// `--trust-proxy`, hosted.rs `forwarded_client`). None: every peer is taken as it is, but on a Cloud core
    /// (`TrustProxy::of`).
    pub(crate) trust_proxy: std::sync::OnceLock<hosted::TrustProxy>,
    /// The signal every long-lived part of the core stops on (shutdown.rs).
    pub shutdown: shutdown::Shutdown,
    /// Realtime sockets open, by person or caller address, for the upgrade limits (`websocket`).
    pub(crate) sockets: SocketLimits,
    /// A workspace moving in or out (moves.rs).
    pub(crate) moves: moves::Moves,
    /// The address this core was at before its port moved, when it moved (`set_moved_from`).
    moved_from: std::sync::OnceLock<String>,
    #[cfg(test)]
    pub(crate) pinned_now_ms: std::sync::OnceLock<f64>,
}

/// The most realtime sockets a core holds open, and (on a hosted core) the most from one address,
/// or for one signed-in person.
const MAX_SOCKETS: usize = 2048;
const MAX_SOCKETS_PER_ADDRESS: usize = 64;
/// How long a hosted core's socket may stay open without a good realtime pass.
const SOCKET_AUTH_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);

/// Whose share a socket counts in. On a hosted core a signed-in person's sockets count for the person, up to
/// the limit, so people behind one address do not share one. All others count for their address.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Place {
    Address(Option<std::net::IpAddr>),
    Person(String),
}

type OpenSockets = std::sync::Mutex<std::collections::HashMap<Place, usize>>;

/// The realtime sockets open, by place, and the limits on them (tests narrow them).
pub(crate) struct SocketLimits {
    open: Arc<OpenSockets>,
    pub(crate) max: std::sync::atomic::AtomicUsize,
    pub(crate) per_address: std::sync::atomic::AtomicUsize,
    pub(crate) auth_deadline_ms: std::sync::atomic::AtomicU64,
}

impl Default for SocketLimits {
    fn default() -> Self {
        SocketLimits {
            open: Arc::default(),
            max: MAX_SOCKETS.into(),
            per_address: MAX_SOCKETS_PER_ADDRESS.into(),
            auth_deadline_ms: (SOCKET_AUTH_DEADLINE.as_millis() as u64).into(),
        }
    }
}

/// One socket's place under the limits, held from the upgrade until it closes.
pub(crate) struct SocketSlot {
    open: Arc<OpenSockets>,
    place: Place,
    per_person: usize,
}

impl SocketLimits {
    fn take(&self, addr: Option<std::net::IpAddr>, per_address: bool) -> Option<SocketSlot> {
        use std::sync::atomic::Ordering::Relaxed;
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let total: usize = open.values().sum();
        let place = Place::Address(addr);
        let mine = open.get(&place).copied().unwrap_or(0);
        let limit = self.per_address.load(Relaxed);
        if total >= self.max.load(Relaxed) || (per_address && mine >= limit) {
            return None;
        }
        *open.entry(place.clone()).or_default() += 1;
        Some(SocketSlot { open: self.open.clone(), place, per_person: limit })
    }

    fn auth_deadline(&self) -> std::time::Duration {
        std::time::Duration::from_millis(self.auth_deadline_ms.load(std::sync::atomic::Ordering::Relaxed))
    }
}

impl SocketSlot {
    /// Count this socket for `user`, whose good pass it has shown. Past their limit it stays where it is: a
    /// socket already taken is never refused here.
    pub(crate) fn signed_in(&mut self, user: &str) {
        let person = Place::Person(user.to_owned());
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        if open.get(&person).copied().unwrap_or(0) >= self.per_person {
            return;
        }
        *open.entry(person.clone()).or_default() += 1;
        give_back(&mut open, &std::mem::replace(&mut self.place, person));
    }
}

fn give_back(open: &mut std::collections::HashMap<Place, usize>, place: &Place) {
    if let Some(n) = open.get_mut(place) {
        *n -= 1;
        if *n == 0 {
            open.remove(place);
        }
    }
}

impl Drop for SocketSlot {
    fn drop(&mut self) {
        give_back(&mut self.open.lock().unwrap_or_else(|e| e.into_inner()), &self.place);
    }
}

impl App {
    pub fn new(store: Store, identity: Identity, ui: Option<PathBuf>) -> Self {
        let secrets = Secrets::of(&store);
        let mut token = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut token);
        let kit_key = agent_kit::KitKey::from_seed(&store.derive_secret(agent_kit::KEY_LABEL));
        let app = App {
            reading: reading::Reading::new(store.readers()),
            pictures: Arc::default(),
            store,
            topics: live::Topics::new(secrets.topic),
            secrets,
            hub: live::Hub::default(),
            presence: presence::Presence::new(),
            token: hex::encode(token),
            identity,
            ui,
            kit_key,
            #[cfg(unix)]
            public_forms: Default::default(),
            port: std::sync::OnceLock::new(),
            started: std::time::Instant::now(),
            errors: Default::default(),
            rpc_limit: Default::default(),
            scheduler: Default::default(),
            stored_total: Default::default(),
            native_auth: Default::default(),
            github_desktop: false,
            github_device: None,
            connectors: None,
            outbound: Default::default(),
            mcp: Default::default(),
            mcp_handoff: Default::default(),
            devmode_handoff: Default::default(),
            remote_auth: Default::default(),
            cors: Default::default(),
            allowed_hosts: Vec::new(),
            fence: Default::default(),
            blobs: Default::default(),
            offload_wake: Default::default(),
            offloader_started: Default::default(),
            blob_delete_grace_ms: std::sync::atomic::AtomicU64::new(storage::DEFAULT_DELETE_GRACE.as_millis() as u64),
            backups: Default::default(),
            backup_gc: Default::default(),
            scheduled_backups: Default::default(),
            backup_changes: Default::default(),
            changes_sent_at: Default::default(),
            backed_up_at: Default::default(),
            provisioned_workspace: None,
            statements: Default::default(),
            #[cfg(any(test, feature = "export-testkit"))]
            shared_export_scratch_for_test: false,
            public_origin: Default::default(),
            session_origin: Default::default(),
            trust_proxy: Default::default(),
            shutdown: Default::default(),
            sockets: Default::default(),
            moves: Default::default(),
            moved_from: Default::default(),
            #[cfg(test)]
            pinned_now_ms: std::sync::OnceLock::new(),
        };
        // A fence kept from before a restart is in force before anything else runs (hosted.rs).
        app.restore_fence();
        app
    }

    /// Install the ID read from the workspace database during hosted startup.
    #[cfg(any(test, feature = "export-testkit"))]
    pub fn allow_shared_export_scratch_for_test(&mut self) {
        self.shared_export_scratch_for_test = true;
    }

    pub(crate) fn now_ms(&self) -> f64 {
        #[cfg(test)]
        if let Some(at) = self.pinned_now_ms.get() {
            return *at;
        }
        functions::now_ms()
    }

    pub fn set_provisioned_workspace(&mut self, id: Option<uuid::Uuid>) {
        self.provisioned_workspace = id;
        if let Err(e) = hosted::provisioning::read_guests(self) {
            tracing::error!("[auth] the guests could not be read back, so none signs in: {e:#}");
        }
    }

    /// Make file links for `origin` (krnl-serve `--public-origin`, storage.rs `parse_public_origin`).
    /// Install before serving this App.
    pub fn set_public_origin(&self, origin: url::Url) {
        self.public_origin.set(origin).ok();
    }

    /// Let the dashboard at `origin` (krnl-serve `--workos-allowed-origin`, checked by
    /// `remote_auth::session::parse_allowed_origin`) establish browser sessions across origins.
    pub fn set_session_origin(&self, origin: String) {
        self.session_origin.set(origin).ok();
    }

    /// Take the address a trusted proxy names as the caller's, for the per-address limits (krnl-serve
    /// `--trust-proxy`: Caddy on this machine, or Fly's proxy). Set once, before serving.
    pub fn set_trust_proxy(&self, trust: hosted::TrustProxy) {
        self.trust_proxy.set(trust).ok();
    }

    /// The public origin set with `set_public_origin`, as text.
    pub fn public_origin_text(&self) -> Option<String> {
        self.public_origin.get().map(|o| o.origin().ascii_serialization())
    }

    /// Keep objects nobody names in the bucket this long before deleting them (storage.rs).
    pub fn set_blob_delete_grace(&self, grace: std::time::Duration) {
        self.blob_delete_grace_ms.store(grace.as_millis() as u64, std::sync::atomic::Ordering::SeqCst);
    }

    pub(crate) fn blob_delete_grace(&self) -> std::time::Duration {
        std::time::Duration::from_millis(self.blob_delete_grace_ms.load(std::sync::atomic::Ordering::SeqCst))
    }

    /// Back the database up to the object store on `config`'s schedule (backup.rs). Needs the object
    /// store (`install_blob_store`) and the key (`install_maintenance`). Install before serving.
    pub fn install_backups(&self, config: backup::BackupConfig) -> anyhow::Result<()> {
        anyhow::ensure!(self.blobs.get().is_some(), "backups need an object store (KRNL_BLOB_BACKEND=s3)");
        anyhow::ensure!(self.maintenance_key().is_some(), "backups need the database key");
        backup::check_dbpage()?;
        if config.changes.is_some() {
            self.store.watch_pages()?;
        }
        self.backups.set(config).ok();
        Ok(())
    }

    /// A job that stopped half way leaves nothing to trust: it starts again with a whole backup.
    pub(crate) fn changes(&self) -> std::sync::MutexGuard<'_, backup::changes::Changes> {
        self.backup_changes.lock().unwrap_or_else(|poisoned| {
            self.backup_changes.clear_poison();
            let mut state = poisoned.into_inner();
            *state = Default::default();
            state
        })
    }

    /// Verify callers with `auth` (remote_auth.rs) rather than by the launch token alone. Install before
    /// sharing or serving this App.
    pub fn install_remote_auth(&mut self, auth: remote_auth::RemoteAuth) {
        self.remote_auth = auth;
        if let Err(e) = hosted::provisioning::read_guests(self) {
            tracing::error!("[auth] the guests could not be read back, so none signs in: {e:#}");
        }
        // A hosted core's browser sessions are kept in the database (remote_auth/session.rs): read them
        // back. A fenced core only reads.
        if self.remote_auth.is_remote() {
            let auth = &self.remote_auth;
            if let Err(e) = auth.sessions.attach(&self.store, !self.read_only(), &|token| auth.configured(token)) {
                tracing::error!("[auth] browser sessions could not be read back, so none is kept: {e:#}");
            }
        }
        // A token core's device tokens (remote_auth/invites.rs): read back, or none signs in.
        if self.remote_auth.mode() == remote_auth::AuthMode::Token {
            if let Err(e) = self.remote_auth.invites.attach(&self.store, !self.read_only()) {
                tracing::error!("[auth] device tokens could not be read back, so none signs in: {e:#}");
            }
        }
    }

    /// Answer browsers at `cors`'s origins. Install before sharing or serving this App.
    pub fn set_cors(&mut self, cors: hosted::Cors) {
        self.cors = cors;
    }

    /// In a hosted mode, answer only requests for these host names (`Host`, without a port, any case).
    pub fn set_allowed_hosts(&mut self, hosts: Vec<String>) {
        self.allowed_hosts =
            hosts.into_iter().map(|h| h.trim().to_ascii_lowercase()).filter(|h| !h.is_empty()).collect();
    }

    /// Keep stored files' bytes in `config`'s bucket (storage_s3.rs) once they have been stored here.
    /// Install before serving this App; the offloader starts with `serve_on`.
    pub fn install_blob_store(&self, config: storage_s3::S3Config) {
        let client = Arc::new(storage_s3::S3Client::new(config));
        // Found again by this database only, as SQLite names it to the store's own reads.
        let named = self.store.read(|r| Ok(r.conn().path().map(PathBuf::from))).ok().flatten();
        storage_s3::register(&named.unwrap_or_else(|| self.store.path().to_owned()), client.clone());
        self.blobs.set(client).ok();
    }

    /// `local` for the desktop's one person, `hosted` when callers are verified by remote_auth.
    pub fn mode(&self) -> &'static str {
        if self.remote_auth.is_remote() {
            "hosted"
        } else {
            "local"
        }
    }

    fn home_auth(&self) -> &'static str {
        match self.remote_auth.mode() {
            remote_auth::AuthMode::Token => "token",
            _ if remote_auth::desktop::enabled(self) => "workos",
            _ => "unavailable",
        }
    }

    /// The name of a server's one workspace, for the people at its door. A server that holds several names
    /// none of them to a stranger, and a core for one person has no door. KRNL OS's own site opens with what KRNL
    /// OS is, however few workspaces it holds.
    fn only_workspace(&self) -> Option<String> {
        if !self.remote_auth.is_remote() || self.is_site() {
            return None;
        }
        let only = self.store.read(|r| match r.count(krnl_core::Table::Workspaces, &[])? {
            1 => r.first(krnl_core::Table::Workspaces, &[]),
            _ => Ok(None),
        });
        only.ok().flatten().and_then(|w| w.get("name").and_then(Value::as_str).map(str::to_owned))
    }

    /// Whether this core answers for KRNL OS's own site, whose public pages outlive any workspace on it.
    pub(crate) fn is_site(&self) -> bool {
        self.public_origin_text().as_deref() == Some(NEW_ORIGIN)
    }

    /// The address MCP clients reach this core at (D7): the issuer and audience every OAuth connection is
    /// bound to, and the address pairing hands out. The desktop gives its loopback address,
    /// `http://127.0.0.1:<port>`, as `ATLAS_MCP_DEV_ORIGIN` names a development origin on main; a core never
    /// given one reads `ATLAS_PUBLIC_URL` and `ATLAS_MCP_DEV_ORIGIN` from its environment, as main does, and
    /// with neither answers 503 on the MCP paths. Connections made at one address end if it changes.
    pub fn set_mcp_origin(&self, origin: &str) {
        self.mcp.serve_at(origin);
    }

    /// The desktop found the port it used last taken and now listens at a new address, so the MCP connections
    /// and device configs made at `origin` no longer reach it. `/api/config` says so, and the UI tells the
    /// person to reconnect their clients (M10). Set once, before serving.
    pub fn set_moved_from(&self, origin: &str) {
        let _ = self.moved_from.set(origin.to_owned());
    }

    /// Install a trusted OS verifier before sharing or serving this App. Headless Apps have none.
    /// This Rust-only boundary clears proof; no request or runtime setting can install a verifier.
    pub fn install_native_verifier(&mut self, verifier: impl native_auth::Verifier + 'static) {
        self.native_auth = native_auth::NativeAuth::with_verifier(verifier);
    }

    /// Enable native GitHub for this locked local profile. Only the desktop shell calls this. A personal
    /// access token always works. Device Flow uses the public Client ID the build was given, or KRNL
    /// OS's own OAuth App when it was given none (and the App's slug, for a GitHub App not called
    /// `atlas-krnl`).
    pub fn install_github_device(
        &mut self,
        public_client_id: Option<&str>,
        app_slug: Option<&str>,
        entry: krnl_keys::GitHubEntry,
        open_browser: fn(&str) -> bool,
    ) {
        use functions::github_device::{client_id_for, Device};
        self.github_desktop = true;
        self.github_device = Some(Device::new(Some(client_id_for(public_client_id)), app_slug, entry, open_browser));
    }

    /// The desktop's GitHub against a local stand-in at `base`, with its credential kept in memory: for
    /// checking the GitHub dialog in a browser (`krnl-serve --github-stub`). `client_id` None checks a build
    /// made without the App's Client ID.
    #[cfg(feature = "github-stub")]
    pub fn install_github_stub(&mut self, base: &str, client_id: Option<&str>) -> anyhow::Result<()> {
        self.outbound.stub_github(base)?;
        self.github_desktop = true;
        let keychain = functions::github_device::MemoryKeychain::default();
        self.github_device = Some(functions::github_device::Device::new(client_id, None, keychain, |_| true));
        Ok(())
    }

    /// A desktop window (`label`) gained focus (`true`), or lost it or closed. The GitHub poller slows to a check
    /// every half hour after a while with no window in front, and catches up when one is back
    /// (`functions::github_poll`).
    pub fn github_window_focus(&self, label: &str, focused: bool) {
        if let Some(device) = &self.github_device {
            device.poll.focus(label, focused, functions::now_ms());
        }
    }

    /// Install the shell's way to show one of this core's pages, named by its relative URL, in the app's
    /// window, brought to the front; false when it cannot open the page. Install before sharing or serving this
    /// App. An MCP connection request or a dev mode approval a browser opens is shown there (`mcp_handoff`);
    /// with none installed, as in a core started by hand, the browser is told to open the request in the app.
    pub fn install_window_opener<F: std::future::Future<Output = bool> + Send + 'static>(
        &mut self,
        opener: impl Fn(String) -> F + Send + Sync + 'static,
    ) {
        let opener = Arc::new(opener);
        let shared = opener.clone();
        self.mcp_handoff.install(move |path| shared(path));
        self.devmode_handoff.install(move |path| opener(path));
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")
}

/// The launch token: the app's own window, as the person this app is for. A hosted core has no window, so
/// no caller is it there.
fn authorized(app: &App, headers: &HeaderMap) -> bool {
    !app.remote_auth.is_remote() && launch_token(headers, app)
}

/// Any signed-in caller: the launch token on a core for one person, or a caller remote_auth verified (it
/// stands the launch token in for them, which no request from outside may send itself).
fn signed_in(app: &App, headers: &HeaderMap) -> bool {
    launch_token(headers, app)
}

fn launch_token(headers: &HeaderMap, app: &App) -> bool {
    bearer(headers).is_some_and(|t| bool::from(subtle::ConstantTimeEq::ct_eq(t.as_bytes(), app.token.as_bytes())))
}

/// The answer to a request to `/api/rpc`, which stays open (`reading`) until it is sent. Its turn to read is over once
/// the text is made.
fn rpc_answer(answered: rpc::Answered, open: Option<reading::Open>) -> Response {
    let text = answered.value.to_string().into_bytes();
    drop(answered);
    let headers = [(header::CACHE_CONTROL, "no-store"), (header::CONTENT_TYPE, "application/json")];
    (headers, Body::from(reading::body_of(text, open))).into_response()
}

fn json_answer(status: StatusCode, body: Value) -> Response {
    (status, [(header::CACHE_CONTROL, "no-store")], Json(body)).into_response()
}

// TS: hub/server/handler.ts:225 (health). The core checks its own store.
async fn health(State(app): State<Arc<App>>, req: Request) -> Response {
    let deep = url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "deep")
        .is_some_and(|(_, value)| value == "1");
    if deep {
        let secret = app.outbound.env("CRON_SECRET").filter(|s| !s.is_empty());
        if secret
            .as_deref()
            .zip(bearer(req.headers()))
            .is_none_or(|(want, got)| !bool::from(subtle::ConstantTimeEq::ct_eq(want.as_bytes(), got.as_bytes())))
        {
            return json_answer(StatusCode::FORBIDDEN, json!({"error":"forbidden"}));
        }
    }
    let commit = app
        .outbound
        .env("VERCEL_GIT_COMMIT_SHA")
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.trim().to_owned())
        .or_else(|| option_env!("KRNL_BUILD_COMMIT").map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned));
    let started = std::time::Instant::now();
    let checked = app.clone();
    let check = tokio::task::spawn_blocking(move || {
        checked.store.read(|r| Ok(r.conn().query_row("select 1", [], |row| row.get::<_, i64>(0))?))
    });
    if !matches!(tokio::time::timeout(std::time::Duration::from_secs(3), check).await, Ok(Ok(Ok(1)))) {
        tracing::error!("[health] database check failed");
        return json_answer(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"ok":false,"ready":false,"database":"unreachable","commit":commit,"mode":app.mode(),"readOnly":app.read_only(),"version":env!("CARGO_PKG_VERSION")}),
        );
    }
    // Ready for traffic: the database answers and the core is not on its way out.
    let ready = !app.shutdown.is_set();
    if !ready && req.uri().path() == "/healthz" {
        return json_answer(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"ok":true,"ready":false,"database":"ok","mode":app.mode(),"readOnly":app.read_only(),"version":env!("CARGO_PKG_VERSION")}),
        );
    }
    let mut value = json!({
        "ok": true,
        "ready": ready,
        "database": "ok",
        "ms": started.elapsed().as_millis(),
        "commit": commit,
        "mode": app.mode(),
        "readOnly": app.read_only(),
        "moved": app.moved_to().is_some(),
        "version": env!("CARGO_PKG_VERSION"),
        "blobs": if app.blobs.get().is_some() { "s3" } else { "sqlite" },
    });
    if req.uri().path() == "/healthz" {
        if remote_auth::desktop::enabled(&app) {
            value["deviceProof"] = json!("v2");
        }
        value["homeAuth"] = json!(app.home_auth());
        // The clock of a machine that slept can be behind. KRNL Cloud waits until it is right.
        value["now"] = json!((app.now_ms() / 1000.0) as i64);
    }
    // TS: hub/server/handler.ts:242-243. A hosted core with a problem in its configuration is not ok, and says
    // what to fix (functions/config_check.rs). A local core has nothing to check.
    let mut status = StatusCode::OK;
    if deep {
        let config = functions::config_check::problems(app.mode() == "hosted", &|name| app.outbound.env(name));
        if !config.is_empty() {
            value["ok"] = json!(false);
            status = StatusCode::SERVICE_UNAVAILABLE;
        }
        value["config"] = json!(config);
    }
    if SERVES_TEST_PEOPLE {
        value["people"] = json!(true);
    }
    json_answer(status, value)
}

/// A request naming a person this build cannot answer as.
fn no_such_person() -> Response {
    let why = if SERVES_TEST_PEOPLE { "x-krnl-person takes 1 to 20 lower-case letters" } else { ONE_PERSON };
    json_answer(StatusCode::BAD_REQUEST, json!({ "status": "error", "errorMessage": why }))
}

async fn rpc(
    State(app): State<Arc<App>>,
    browser: Option<axum::Extension<remote_auth::session::BrowserSession>>,
    // Set when the core is served with its callers' addresses (`serve`); a router built without them has none.
    peer: Option<axum::Extension<axum::extract::ConnectInfo<std::net::SocketAddr>>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    // Refused before anything runs, so the client knows no write in the batch happened. A signed-in
    // caller is counted by their account, anyone else by network address. TS: hub/server/handler.ts:383-388
    let caller_of =
        |who: Option<&str>| rpc_limit::rpc_caller(who, pair::client_address(peer.as_ref().map(|p| p.0 .0)).as_deref());
    let limited = |who: Option<&str>, body: &Value| {
        let calls = rpc::calls_of(body).len().max(1);
        let caller = caller_of(who);
        let wait = app.rpc_limit.take(&caller, calls as u64, app.rpc_limit.now(), app.rpc_limit.limit()).err()?;
        let refused = vec![rpc_limit::refused(); calls];
        let mut answer = json_answer(StatusCode::TOO_MANY_REQUESTS, json!({ "results": refused }));
        answer.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(wait));
        Some(answer)
    };
    if !signed_in(&app, &headers) {
        // With no sign-in at all, the agent kit's live queries may still run: they sign in with the
        // device key in their arguments (rpc.rs handle_keyed). A sign-in that is wrong is refused
        // whole, as today's backend refuses one it cannot verify. TS: hub/server/handler.ts:374-407
        if functions::bearer_token(&headers).is_none() {
            let body: Value = serde_json::from_slice(&body).unwrap_or(json!({ "calls": [] }));
            if rpc::asks_agent_live(&body) {
                if let Some(refused) = limited(None, &body) {
                    return refused;
                }
                let open = app.reading.open(&caller_of(None)).await;
                return match tokio::spawn(rpc::handle_keyed(app.clone(), body)).await {
                    Ok(answer) => rpc_answer(answer, Some(open)),
                    Err(e) => {
                        tracing::error!("rpc: {e}");
                        json_answer(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            json!({ "status": "error", "errorMessage": "Server Error" }),
                        )
                    }
                };
            }
        }
        return json_answer(
            StatusCode::UNAUTHORIZED,
            json!({ "status": "error", "errorMessage": "Unauthenticated", "code": "unauthenticated" }),
        );
    }
    let Some(caller) = caller(&app, &headers) else { return no_such_person() };
    let body: Value = serde_json::from_slice(&body).unwrap_or(json!({ "calls": [] }));
    if let Some(refused) = limited(Some(&caller.token_identifier), &body) {
        return refused;
    }
    let setup_calls: Vec<_> = body["calls"]
        .as_array()
        .into_iter()
        .flatten()
        .take(64)
        .enumerate()
        .filter_map(|(i, call)| (call["path"] == "github:connectUrl").then_some(i))
        .collect();
    let open = match rpc::asks(&body) {
        true => Some(app.reading.open(&caller_of(Some(&caller.token_identifier))).await),
        false => None,
    };
    // Its own task, so a window that closes mid-write still has the write announced to the others.
    let answer = match tokio::spawn(rpc::handle_request(app.clone(), caller, body, browser.map(|b| b.0))).await {
        Ok(a) => a,
        Err(e) => {
            tracing::error!("rpc: {e}");
            return json_answer(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "status": "error", "errorMessage": "Server Error" }),
            );
        }
    };
    static FIRST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if !FIRST.swap(true, std::sync::atomic::Ordering::Relaxed) {
        tracing::info!(target: "krnl::timing", "first answer at {} ms", app.started.elapsed().as_millis());
    }
    let setup = setup_calls.into_iter().rev().find_map(|i| {
        let result = &answer.value["results"][i];
        (result["status"] == "success").then(|| result["value"].as_str()).flatten()
    });
    let cookie = match setup {
        Some(url) => functions::github_http::setup_cookie(&app, url, &headers).await,
        None => None,
    };
    let mut response = rpc_answer(answer, open);
    if let Some((cookie, browser)) = cookie {
        response.headers_mut().append(header::SET_COOKIE, cookie);
        response = browser.with_renewed_cookie(&app, &headers, response);
    }
    response
}

/// A pass to listen on the realtime socket: for the person this app is for, or for an agent key (the
/// agent kit's device key, or a workspace API key), when it is sent in place of the launch token. It
/// names the workspaces the caller is a current member of, or the key's one workspace and no user.
/// TS: hub/server/handler.ts:449-462
async fn realtime_token(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    device: Option<axum::Extension<remote_auth::desktop::DeviceId>>,
) -> Response {
    enum Who {
        Person(Identity),
        Key(String),
    }
    let who = if signed_in(&app, &headers) {
        match caller(&app, &headers) {
            Some(person) => Who::Person(person),
            None => return no_such_person(),
        }
    } else {
        match functions::bearer_token(&headers).filter(|t| t.starts_with("atlas")) {
            Some(key) => Who::Key(key),
            None => return json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" })),
        }
    };
    let a = app.clone();
    let cloud = app.provisioned_workspace.is_some();
    let team = cloud && app.remote_auth.workos_org().is_some();
    // Every person who signs in here can be shut out at once. The app's own window signs nobody in, and
    // an agent key's pass is checked this way only where people come and go through KRNL Cloud.
    let versioned = team || (matches!(who, Who::Person(_)) && (app.remote_auth.is_remote() || device.is_some()));
    let cloud_person = match &who {
        Who::Person(p) => cloud && app.remote_auth.cloud_person(&p.token_identifier),
        Who::Key(_) => false,
    };
    let found = tokio::task::spawn_blocking(move || {
        // Take the pass version before reading access so a concurrent change
        // can only invalidate the pass, never extend its rights.
        // Register before the database read. A concurrent deletion either retires
        // this version or is already visible to the read. Never revive an old pass.
        let device = device.map(|axum::Extension(d)| {
            let version = a.hub.admit_device(&d.id, d.session);
            (d.id, version, d.session)
        });
        let admissions = versioned.then(|| a.hub.admissions.borrow());
        a.store.read(|r| {
            if let Some((id, _, session)) = &device {
                let exists: bool =
                    r.conn()
                        .query_row("select exists(select 1 from desktopGrants where id=?1)", [id], |row| row.get(0))?;
                if !exists || !a.remote_auth.sessions.live(session) {
                    a.hub.revoke_devices(std::slice::from_ref(id));
                    return Ok(None);
                }
            }
            let access = match &who {
                Who::Person(person) => rpc::topic_access(&rpc::Ctx::new(&a, person), r),
                Who::Key(key) => rpc::agent_topic_access(r, key),
            };
            Ok(access.map_err(|e| anyhow::anyhow!("{e}"))?.map(|access| {
                let version = admissions.as_ref().map(|a| a.version(access.user.as_deref()));
                (access, version, device.map(|(id, v, _)| (id, v)))
            }))
        })
    })
    .await;
    match found {
        Ok(Ok(Some((access, version, device)))) => {
            let personal = access.personal_only || (team && access.workspaces.is_empty());
            json_answer(
                StatusCode::OK,
                realtime::hosted_pass(
                    &app.secrets.realtime,
                    access.user.as_deref(),
                    &access.workspace_ids(),
                    remote_auth::verified_caller(&headers).and_then(|v| v.expires_at),
                    realtime::Limits { version, device, cloud_person, personal, peers: access.peers },
                ),
            )
        }
        Ok(Ok(None)) => json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" })),
        other => {
            tracing::error!("realtime pass: {other:?}");
            json_answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "server" }))
        }
    }
}

/// Public: where the agent kit (atlas-live.mjs) listens for changes. Here that is this core itself, at
/// the origin the request named (local_only has checked it), with the key the desktop UI is built
/// with (hub/vite.desktop.config.ts). TS: hub/server/handler.ts:455-456, which answers any method.
/// A token core also says it has invites (`invites: true`), which no other core and not legacy says.
async fn config(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    // A hosted core is usually behind a proxy that ends TLS.
    let https = app.remote_auth.is_remote()
        && headers.get("x-forwarded-proto").and_then(|h| h.to_str().ok()).is_some_and(|p| p.trim() == "https");
    let scheme = if https { "https" } else { "http" };
    let mut body = json!({ "realtime": { "url": format!("{scheme}://{host}"), "key": "local" } });
    // Only a desktop core whose port moved says so (`set_moved_from`); every other answer is today's.
    if let Some(from) = app.moved_from.get() {
        body["movedFrom"] = json!(from);
    }
    // A token core has invites and devices for its admin (remote_auth/invites.rs). The UI asks for those
    // routes only where this says so, so no other core is sent a request it answers with 404.
    if app.remote_auth.mode() == remote_auth::AuthMode::Token {
        body["invites"] = json!(true);
    } else if remote_auth::desktop::enabled(&app) {
        body["desktopGrants"] = json!(true);
    }
    // How Connect in dev mode is approved here, so the dev mode frame and page can say it before anyone presses
    // it (hub/src/devmode): in the app's window; by signing in, in the browser (a server); or not at all until
    // the app is open, on a core for one person with no window, such as krnl-serve started by hand, where a
    // browser cannot sign in (mcp_handoff/devmode.rs). The hosted web app answers "sign-in".
    body["devmodeHandoff"] = json!(match (app.devmode_handoff.has_window(), app.remote_auth.mode()) {
        (true, _) => "window",
        (false, remote_auth::AuthMode::Local) => "app",
        (false, _) => "sign-in",
    });
    // The one way a signed-out browser gets in (hub/src/lib/wayIn.ts), so the sign-in page offers no other.
    body["signIn"] = json!(match app.remote_auth.mode() {
        remote_auth::AuthMode::Local => "app",
        remote_auth::AuthMode::Token => "token",
        remote_auth::AuthMode::Workos if app.remote_auth.has_authkit() => "account",
        remote_auth::AuthMode::Workos => "cloud",
    });
    if let Some(name) = app.only_workspace() {
        body["workspace"] = json!(name);
    }
    json_answer(StatusCode::OK, body)
}

/// The realtime socket. A pass, not the launch token, says what it may hear, so an agent kit with a
/// pass for its key's workspace (`realtime_token`) listens here as the UI does.
/// Upgrades are bounded: at most `MAX_SOCKETS` open, each message at most `realtime::MAX_MESSAGE`, and on a
/// hosted core `MAX_SOCKETS_PER_ADDRESS` from one address (or for one person) and none past `SOCKET_AUTH_DEADLINE` without a
/// good pass. None are taken once the core is shutting down.
async fn websocket(
    State(app): State<Arc<App>>,
    peer: Option<axum::Extension<axum::extract::ConnectInfo<std::net::SocketAddr>>>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if app.shutdown.is_set() {
        return json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "stopping" }));
    }
    let hosted = app.remote_auth.is_remote();
    if !hosted && !local_socket_origin(app.port.get().copied().unwrap_or(0), &headers) {
        return json_answer(StatusCode::FORBIDDEN, json!({ "error": "wrong_origin" }));
    }
    let addr = peer.map(|p| p.0 .0.ip());
    let Some(mut slot) = app.sockets.take(addr, hosted) else {
        let mut res = json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": "too_many_sockets" }));
        res.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("5"));
        return res;
    };
    let vsn = realtime::Vsn::of_query(query.as_deref());
    let deadline = hosted.then(|| app.sockets.auth_deadline());
    // Clients only send passes, heartbeats and small presence beats. Without a cap the library
    // takes a 64 MiB message, which is then parsed whole, before any pass is checked.
    let ws = ws.max_message_size(realtime::MAX_MESSAGE).max_frame_size(realtime::MAX_MESSAGE);
    ws.on_upgrade(move |socket| async move {
        // The place taken above is held for the socket's life (an upgrade that fails gives it back).
        let slot = &mut slot;
        realtime::socket_until(app.clone(), socket, vsn, deadline, hosted.then_some(slot)).await
    })
}

/// Whether a socket opened on a core for one person comes from the app itself. A browser sends any page's
/// own origin with a websocket upgrade, and the upgrade is not held back by CORS, so without this any site
/// the person visits could hold this core's sockets open (and take every place `MAX_SOCKETS` allows). The
/// desktop window is always `http://127.0.0.1:{port}` (or `localhost`, which the Host check also takes);
/// krnld, the agent kit and other programs send no `Origin` at all. Anything else, `null` (an opaque
/// sandbox frame) and a repeated `Origin` are refused.
fn local_socket_origin(port: u16, headers: &HeaderMap) -> bool {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    match (origins.next(), origins.next()) {
        (None, _) => true,
        (Some(origin), None) => origin
            .to_str()
            .is_ok_and(|o| o == format!("http://127.0.0.1:{port}") || o == format!("http://localhost:{port}")),
        _ => false,
    }
}

async fn rest_broadcast(State(app): State<Arc<App>>, headers: HeaderMap, body: axum::body::Bytes) -> Response {
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    realtime::rest_broadcast(&app, bearer(&headers), &body).into_response()
}

/// What every response carries, whatever else it says about itself. TS: hub/shared/securityHeaders.ts:81
/// BASELINE_HEADERS, which the form pages and the dev mode frame add to their own narrower policy.
pub(crate) const BASELINE_HEADERS: [(header::HeaderName, &str); 3] = [
    (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    (
        header::HeaderName::from_static("permissions-policy"),
        "accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()",
    ),
    (header::STRICT_TRANSPORT_SECURITY, "max-age=31536000; includeSubDomains"),
];

/// The headers today's site sends (hub/shared/securityHeaders.ts:92 vercelHeaderRules), with the
/// websocket on this port allowed in `connect-src` and no Supabase.
fn security_headers(port: u16, hosted_host: Option<&str>) -> Vec<(header::HeaderName, String)> {
    let connect = match hosted_host {
        // A hosted core's websocket is at its own public host, through whatever proxy is in front.
        Some(host) => format!("connect-src 'self' wss://{host} ws://{host}"),
        None => format!("connect-src 'self' ws://127.0.0.1:{port} ws://localhost:{port}"),
    };
    let csp = [
        "default-src 'self'".to_string(),
        "script-src 'self'".into(),
        "style-src 'self' 'unsafe-inline'".into(),
        "img-src 'self' data: blob: https:".into(),
        "font-src 'self' data:".into(),
        connect,
        "media-src 'self' blob: data: https:".into(),
        "frame-src 'self'".into(),
        "worker-src 'self' blob:".into(),
        "manifest-src 'self'".into(),
        "object-src 'none'".into(),
        "base-uri 'self'".into(),
        "form-action 'self'".into(),
        "frame-ancestors 'self'".into(),
    ]
    .join("; ");
    let mut headers = vec![
        (header::CONTENT_SECURITY_POLICY, csp),
        (header::X_FRAME_OPTIONS, "SAMEORIGIN".into()),
        (header::REFERRER_POLICY, "strict-origin-when-cross-origin".into()),
    ];
    headers.extend(BASELINE_HEADERS.map(|(name, value)| (name, value.to_owned())));
    headers
}

/// Where the Intelligent UI's widget sandbox is served from. TS: hub/src/components/intelligent-ui/widgetBridge.ts
/// WIDGET_SANDBOX_PATH (the file is hub/public/widget-sandbox.html).
pub(crate) const WIDGET_SANDBOX_PATH: &str = "/widget-sandbox.html";

/// The sandbox document's own policy, the same as the `<meta>` it carries. TS: widgetBridge.ts WIDGET_CSP
pub(crate) const WIDGET_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

/// What the sandbox is sent with, and the only Content-Security-Policy it may have: the site's says
/// `script-src 'self'`, and two policies are both enforced, so under it the sandbox's inline runtime never
/// starts. `frame-ancestors 'self'` keeps other sites from framing it, and `sandbox allow-scripts` keeps it in
/// an opaque origin even when it is opened on its own. TS: widgetBridge.ts WIDGET_SANDBOX_RESPONSE_HEADERS
fn widget_sandbox_headers() -> [(header::HeaderName, String); 5] {
    [
        (header::CONTENT_SECURITY_POLICY, format!("{WIDGET_CSP}; frame-ancestors 'self'; sandbox allow-scripts")),
        (header::X_FRAME_OPTIONS, "SAMEORIGIN".into()),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".into()),
        (header::REFERRER_POLICY, "no-referrer".into()),
        (header::CACHE_CONTROL, "no-cache".into()),
    ]
}

/// Whether a path is another spelling of the sandbox's: the same name once percent-escapes are decoded,
/// case is folded and empty and `.` segments are dropped, but not the exact path itself.
fn is_widget_sandbox_alias(path: &str) -> bool {
    if path == WIDGET_SANDBOX_PATH {
        return false;
    }
    let decoded = url::form_urlencoded::parse(format!("x={}", path.replace('+', "%2B")).as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    let name: Vec<String> =
        decoded.split(['/', '\\']).filter(|seg| !seg.is_empty() && *seg != ".").map(str::to_ascii_lowercase).collect();
    name == [WIDGET_SANDBOX_PATH.trim_start_matches('/')]
}

/// The widget sandbox: the file, with its own headers and never the site's policy or the session hint, or a
/// 404 when this build has none (the app shell in its place would run the app inside a widget's frame).
async fn widget_sandbox(root: &Path, method: &Method) -> Response {
    let Ok(bytes) = tokio::fs::read(root.join(WIDGET_SANDBOX_PATH.trim_start_matches('/'))).await else {
        return missing_asset(method);
    };
    let mut res = Response::new(Body::from(bytes));
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    for (k, v) in widget_sandbox_headers() {
        h.insert(k, HeaderValue::from_str(&v).expect("a header value"));
    }
    // The baseline's other two hold here as everywhere; nosniff is already among the sandbox's own.
    for (k, v) in BASELINE_HEADERS {
        if !h.contains_key(&k) {
            h.insert(k, HeaderValue::from_static(v));
        }
    }
    res
}

/// An /api path no route answers. TS: hub/server/handler.ts:492, with its `json` (:78-79).
pub(crate) fn no_route() -> Response {
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")],
        "{\"error\":\"not_found\"}",
    )
        .into_response()
}

fn content_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "webmanifest" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

// TS: hub/server/handler.ts:256 missing-asset
fn missing_asset(method: &Method) -> Response {
    let body = if *method == Method::HEAD { "" } else { "Not found" };
    (
        StatusCode::NOT_FOUND,
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8"), (header::CACHE_CONTROL, "no-store")],
        body,
    )
        .into_response()
}

fn is_versioned_asset(path: &str) -> bool {
    path.starts_with("/assets/") || path.starts_with("/devmode/v/")
}

/// The loader other sites include, the overlay and frame it loads (`/devmode.js`, `/devmode-overlay.js`,
/// `/devmode-frame.js`), and the released overlays under `/devmode/v/`.
fn is_devmode_script(path: &str) -> bool {
    path.starts_with("/devmode/v/") || matches!(path, "/devmode.js" | "/devmode-overlay.js" | "/devmode-frame.js")
}

// TS: hub/vercel.json:49-56. Dev mode's unversioned scripts change with each deploy, so a site that
// includes them waits at most five minutes for a new one.
fn cache_control(path: &str, immutable: bool, tagged: bool) -> &'static str {
    if immutable {
        "public, max-age=31536000, immutable"
    } else if is_devmode_script(path) {
        "public, max-age=300"
    } else if tagged {
        // The browser keeps it and still asks each time, so a new version is used at once.
        "no-cache"
    } else {
        "no-store"
    }
}

/// The ETag of a file as it is sent: a hash of those bytes, as `mark_of` makes of an answer (rpc.rs). So its
/// compressed copy has another, and neither is ever taken for the other.
fn tag_of(bytes: &[u8]) -> String {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine as _;
    use sha2::{Digest as _, Sha256};
    format!("\"{}\"", URL_SAFE_NO_PAD.encode(&Sha256::digest(bytes)[..18]))
}

/// Whether the browser says it holds the file with this ETag. A proxy that repacks an answer marks its ETag as weak
/// (`W/`), which still names these bytes.
fn holds(headers: &HeaderMap, tag: &str) -> bool {
    let named = headers.get_all(header::IF_NONE_MATCH).iter().filter_map(|v| v.to_str().ok());
    named.flat_map(|v| v.split(',')).map(str::trim).any(|t| t == "*" || t.strip_prefix("W/").unwrap_or(t) == tag)
}

/// Whether the browser takes Brotli.
fn takes_brotli(headers: &HeaderMap) -> bool {
    headers.get_all(header::ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(
        |coding| {
            let mut parts = coding.split(';').map(str::trim);
            parts.next().is_some_and(|name| name.eq_ignore_ascii_case("br"))
                && !parts.any(|p| p.strip_prefix("q=").and_then(|q| q.parse::<f32>().ok()) == Some(0.0))
        },
    )
}

/// The file as the image's build compressed it (`<file>.br`, hub/scripts/compress.mjs), so this machine never does that work.
/// The desktop app has no such files.
async fn compressed(file: &Path, headers: &HeaderMap) -> Option<Vec<u8>> {
    if !takes_brotli(headers) {
        return None;
    }
    let mut name = file.as_os_str().to_owned();
    name.push(".br");
    tokio::fs::read(PathBuf::from(name)).await.ok()
}

/// The UI: a file if there is one, a 404 for a missing asset or dev mode overlay version (the UI
/// reloads on it), and the app shell for every other path, as client-side routes.
async fn static_ui(State(app): State<Arc<App>>, req: Request) -> Response {
    if req.extensions().get::<FromNormalizedApiPath>().is_some() {
        return no_route();
    }
    let path = req.uri().path();
    let pinned = is_versioned_asset(path);
    let Some(root) = &app.ui else {
        return if pinned { missing_asset(req.method()) } else { (StatusCode::NOT_FOUND, "Not found").into_response() };
    };
    if path.starts_with("/api/") {
        return (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")], "Not found").into_response();
    }
    if path == WIDGET_SANDBOX_PATH {
        return widget_sandbox(root, req.method()).await;
    }
    // Any other spelling of it (another case, doubled or trailing slashes, `.` segments, percent-escapes) is
    // never the sandbox under the site's policy, a session hint, or the app shell: it is not there.
    if is_widget_sandbox_alias(path) {
        return missing_asset(req.method());
    }
    let rel = path.trim_start_matches('/');
    // Plain names only: no `..`, no dot files, and nothing Windows reads as a drive or a separator.
    let safe = !rel.contains(['\\', ':'])
        && rel.split('/').all(|seg| !seg.starts_with('.'))
        && Path::new(rel).components().all(|c| matches!(c, std::path::Component::Normal(_)));
    let file = root.join(rel);
    // TS: hub/vercel.json:25-26,54 and hub/server/vite.ts:72-83. Built assets and the released dev mode
    // overlays never change, so they are cached for a year, and one that is missing is a 404: the app
    // shell in its place would be cached as the script.
    let (file, immutable) = if safe && !rel.is_empty() && file.is_file() {
        (file, pinned)
    } else if pinned || path.starts_with("/agent/") {
        // A device kit file that is not there is not there: the app shell in its place would reach a
        // device as a script or a manifest, and a manifest that is HTML only says "not signed".
        return missing_asset(req.method());
    } else {
        (root.join("index.html"), false)
    };
    let shell = file == root.join("index.html");
    // Someone still signed in on a server the workspace has left is sent on like anyone else: the app would only
    // open the copy that stayed behind, or nothing at all.
    let left = || app.moved_to().is_some_and(|moved| !moved.url.is_empty());
    let session =
        !app.remote_auth.is_remote() || (remote_auth::session::has_session(&app, req.headers()) && !(shell && left()));
    // The signed-out root can show the landing page before the hub even starts. On a token
    // home serve the form in place of the shell, keeping the query out of a second URL.
    // On a server the workspace has left, every page of it says where that page is now. The public pages
    // were never the workspace's, so they stay.
    if !session && shell && matches!(*req.method(), Method::GET | Method::HEAD) {
        let back = req.uri().path_and_query().map_or("/", |path| path.as_str());
        let public = PUBLIC_PAGES.contains(&path.trim_end_matches('/')) || (path == "/" && app.is_site());
        if let Some(moved) = remote_auth::session::moved_page(&app, back).filter(|_| !public) {
            return moved;
        }
        if app.home_auth() == "token" {
            return remote_auth::session::token_page(&app, back);
        }
    }
    // Anyone else with no session gets the home page at the root: its first screen is already in the HTML and
    // it loads none of the app (hub/home.html). An older UI has no such file and starts from the shell, and a
    // server with one workspace opens at the way into it instead.
    let home = root.join("home.html");
    let file = if !session && path == "/" && home.is_file() && app.only_workspace().is_none() { home } else { file };
    let small = compressed(&file, req.headers()).await;
    let encoded = small.is_some();
    let bytes = match small {
        Some(bytes) => bytes,
        None => match tokio::fs::read(&file).await {
            Ok(bytes) => bytes,
            Err(_) => {
                return if pinned { missing_asset(req.method()) } else { StatusCode::NOT_FOUND.into_response() };
            }
        },
    };
    // The canvas's files keep their names from one version to the next, and every canvas that opens asks for them all.
    let tag = (path.starts_with("/canvas/") && !shell).then(|| tag_of(&bytes));
    // An answer to HEAD has no body to save, and axum would give a 304 to one the length 0, which is not the file's.
    let held = *req.method() == Method::GET && tag.as_deref().is_some_and(|tag| holds(req.headers(), tag));
    let mut res = Response::new(if held { Body::empty() } else { Body::from(bytes) });
    if held {
        *res.status_mut() = StatusCode::NOT_MODIFIED;
    }
    let h = res.headers_mut();
    h.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    // What describes a body goes with one. The rest is sent either way, as the browser puts it on the copy it holds.
    if encoded && !held {
        h.insert(header::CONTENT_ENCODING, HeaderValue::from_static("br"));
    }
    if !held {
        h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type(&file)));
    }
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control(path, immutable, tag.is_some())));
    if let Some(tag) = tag.and_then(|tag| HeaderValue::from_str(&tag).ok()) {
        h.insert(header::ETAG, tag);
    }
    // TS: hub/server/vite.ts:99-100. Other sites add dev mode's scripts with crossorigin="anonymous" and an
    // integrity hash, which needs this; Vercel sends it for every static file.
    if is_devmode_script(path) {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    }
    let hosted_host = app
        .remote_auth
        .is_remote()
        .then(|| req.headers().get(header::HOST).and_then(|h| h.to_str().ok()))
        .flatten()
        .filter(|h| h.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']')))
        .map(str::to_owned);
    for (k, v) in security_headers(app.port.get().copied().unwrap_or(0), hosted_host.as_deref()) {
        if let Ok(v) = HeaderValue::from_str(&v) {
            h.insert(k, v);
        }
    }
    // Tells the UI's first script there is a session, so `/` opens the app, not the landing page: on a
    // core for one person its window always has one; a hosted core's visitor only once they have signed
    // in (remote_auth/session.rs), so nobody signed out is sent into an app that cannot answer them.
    if file.extension().is_some_and(|e| e == "html") && session {
        let hint = if app.remote_auth.is_remote() {
            "krnl_signed_in=1; Path=/; Secure; SameSite=Lax"
        } else {
            "krnl_signed_in=1; Path=/; SameSite=Strict"
        };
        h.insert(header::SET_COOKIE, HeaderValue::from_static(hint));
    }
    res
}

/// KRNL OS's old name. Its pages moved to `NEW_ORIGIN`; what devices paired before the move call is still
/// answered there, since a redirect would drop their `Authorization` header (docs/go-live.md, "Domains").
const OLD_HOST: &str = "atlas.krnl.studio";
/// KRNL OS's own site: its first page is the home page (`only_workspace`).
const NEW_ORIGIN: &str = "https://os.krnl.studio";
/// The policies, the prices, the guides and the download (hub/src/pages/legal): the same for everyone, signed
/// in or not, whatever workspace a server holds.
const PUBLIC_PAGES: [&str; 11] = [
    "/contact",
    "/docs",
    "/docs/billing",
    "/docs/export",
    "/download",
    "/dpa",
    "/pricing",
    "/privacy",
    "/refunds",
    "/security",
    "/terms",
];
/// Only ever a redirect to `NEW_ORIGIN`, of every path (a Vercel domain redirect, docs/go-live.md "Domains").
const WWW_HOST: &str = "www.os.krnl.studio";

// TS: hub/vercel.json:11-17, `/((?!api/|agent/|canvas/|assets/|connect/|callback|\.well-known/).*)` on the
// old host, permanently (308), with the query kept. Every path on the www host, as Vercel redirects it.
fn old_host_redirect(name: &str, uri: &Uri) -> Option<Response> {
    let www = name.eq_ignore_ascii_case(WWW_HOST);
    if !www && !name.eq_ignore_ascii_case(OLD_HOST) {
        return None;
    }
    let rest = uri.path().strip_prefix('/').unwrap_or(uri.path());
    // Also kept here, unlike legacy: the realtime socket `/api/config` points devices at, and the health
    // probe the desktop runs before it trusts a remote home. Both answer the old host directly.
    let kept = ["api/", "agent/", "canvas/", "assets/", "connect/", "callback", ".well-known/", "realtime/"];
    if !www && (rest == "healthz" || kept.iter().any(|p| rest.starts_with(p))) {
        return None;
    }
    let query = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    let location = HeaderValue::from_str(&format!("{NEW_ORIGIN}/{rest}{query}")).ok()?;
    Some((StatusCode::PERMANENT_REDIRECT, [(header::LOCATION, location)]).into_response())
}

/// What a hosted core says to a request for a name it was not told to answer for. The name asked for is
/// what shows a person their own mistake, so it is repeated, but only when it looks like one.
fn wrong_host(name: &str) -> String {
    let plain = (1..=253).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'[' | b']'));
    let asked = if plain { name } else { "that address" };
    format!(
        "Wrong host. This KRNL OS server was asked for {asked}, and it is not set up to answer for it.\n\n\
         If you run this server, check two things:\n\
         - The name it was set up with: --domain in setup.sh, or KRNL_ALLOWED_HOSTS.\n\
         - Your own proxy, if you have one: it must pass on the Host header.\n"
    )
}

/// Only this machine, by this port's own name: a web page that rebinds a name to 127.0.0.1 still
/// sends its own name as the host and is refused.
async fn local_only(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    let port = app.port.get().copied().unwrap_or(0);
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    if app.remote_auth.is_remote() {
        // A hosted core is reached by its public name, and every caller carries its own sign-in, so the
        // name is checked only against the hosts it was told to answer for, if any.
        // A platform's health check (Fly's) asks by the machine's own address, so `GET /healthz`, which
        // says only whether the core is up, is answered by any name.
        let name =
            host.rsplit_once(':').filter(|(_, p)| p.bytes().all(|b| b.is_ascii_digit())).map_or(host, |(n, _)| n);
        let probe = matches!(*req.method(), Method::GET | Method::HEAD) && req.uri().path() == "/healthz";
        if !probe && !app.allowed_hosts.is_empty() && !app.allowed_hosts.iter().any(|h| h.eq_ignore_ascii_case(name)) {
            return (StatusCode::FORBIDDEN, wrong_host(name)).into_response();
        }
        if let Some(moved) = old_host_redirect(name, req.uri()) {
            return moved;
        }
    } else if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
        return (StatusCode::FORBIDDEN, "Wrong host").into_response();
    }
    // A build that serves one person refuses a request naming anyone, on every route and method, so
    // none is ever answered as the app's own person by mistake.
    if !SERVES_TEST_PEOPLE && req.headers().contains_key(PERSON) {
        return no_such_person();
    }
    next.run(req).await
}

// A normalized API request gets the API's fallback when no route matches.
#[derive(Clone)]
struct FromNormalizedApiPath;

// TS: hub/server/requestLog.ts:10-18. The caller's own id when it looks like one, else Vercel's, else
// a new one. `Headers.get` joins a repeated header with ", ", which never looks like one.
fn request_id_of(headers: &HeaderMap) -> String {
    let good = |name: &str| {
        let mut values = headers.get_all(name).iter();
        let value = values.next()?.to_str().ok()?;
        let looks_like_one = (8..=100).contains(&value.len())
            && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'));
        (values.next().is_none() && looks_like_one).then(|| value.to_owned())
    };
    good("x-request-id").or_else(|| good("x-vercel-id")).unwrap_or_else(storage::new_path)
}

fn api_path(path: &str) -> bool {
    path.starts_with("/api/") || path.starts_with("/.well-known/")
}

// TS: hub/server/handler.ts:200-210. Include refusals before the request reaches its effective route.
async fn request_id(mut req: Request, next: Next) -> Response {
    let path = EffectivePath::of(req.uri());
    let api = [req.uri().path(), path.route.as_str(), path.url.path()].into_iter().any(api_path);
    let versioned = is_versioned_asset(req.uri().path());
    let id = (api || versioned).then(|| request_id_of(req.headers()));
    req.extensions_mut().insert(path);
    let mut res = next.run(req).await;
    let names_request = api || res.status() == StatusCode::NOT_FOUND;
    if let Some(id) = id.filter(|_| names_request).and_then(|id| HeaderValue::from_str(&id).ok()) {
        res.headers_mut().insert(header::HeaderName::from_static("x-request-id"), id);
    }
    res
}

fn is_mcp_path(path: &str) -> bool {
    path == "/api/mcp" || path.starts_with("/api/mcp/") || path.starts_with("/.well-known/oauth-")
}

fn needs_normalized_path(path: &str) -> bool {
    is_mcp_path(path) || matches!(path.trim_end_matches('/'), "/api/pair" | "/api/health")
}

// TS: hub/server/handler.ts:244-250,307. The rewrite selects the route; URL.pathname is
// normalized separately for handlers that inspect the request URI.
#[derive(Clone)]
struct EffectivePath {
    url: url::Url,
    route: String,
}

impl EffectivePath {
    fn of(uri: &Uri) -> Self {
        let mut url = url::Url::parse("http://localhost").expect("valid base for parsing a pathname");
        url.set_path(uri.path());
        let rewritten = uri.query().and_then(|query| {
            url::form_urlencoded::parse(query.as_bytes())
                .find(|(key, _)| key == "__path")
                .filter(|(_, path)| !path.is_empty())
                .map(|(_, path)| {
                    let prefix = if path.starts_with(".well-known/") { "/" } else { "/api/" };
                    format!("{prefix}{path}")
                })
        });
        let route = rewritten.as_deref().unwrap_or_else(|| url.path()).trim_end_matches('/').to_owned();
        Self { url, route }
    }

    fn redispatch(&mut self, raw: &str) -> bool {
        if ![self.route.as_str(), raw, self.url.path()].into_iter().any(needs_normalized_path) {
            return false;
        }
        if self.route != self.url.path() {
            self.url.set_path(&self.route);
        }
        true
    }
}

/// The cloud gateway reserves the hosted sign-in routes for its own session handoff.
/// Refuse alternate spellings here so they cannot fall through to the upstream router.
pub fn is_hosted_sign_in_alias(uri: &Uri) -> bool {
    use remote_auth::session::{SESSION, SIGN_IN};
    let reserved = |path: &str| matches!(path, "/signin" | SIGN_IN | SESSION | remote_auth::CALLBACK);
    let raw = uri.path();
    if reserved(raw) {
        return false;
    }
    let mut effective = EffectivePath::of(uri);
    if effective.redispatch(raw) && reserved(effective.url.path()) {
        return true;
    }
    // Also refuse escaped spellings and redundant separators of these reserved routes.
    normalise_path_alias(&mut effective.url, raw).is_some_and(reserved)
}

fn is_api_path_alias(uri: &Uri, matches: impl Fn(&str) -> bool) -> bool {
    let EffectivePath { mut url, route } = EffectivePath::of(uri);
    let paths = [uri.path(), route.as_str()];
    paths
        .iter()
        .any(|path| normalise_path_alias(&mut url, path).is_some_and(|path| matches(path.trim_end_matches('/'))))
}

fn normalise_path_alias<'a>(url: &'a mut url::Url, raw: &str) -> Option<&'a str> {
    let decoded = percent_encoding::percent_decode_str(raw).decode_utf8().ok()?;
    let mut path = String::new();
    for segment in decoded.split(['/', '\\']).filter(|segment| !segment.is_empty()) {
        path.push('/');
        path.push_str(segment);
    }
    url.set_path(&path);
    Some(url.path())
}

// TS: hub/server/handler.ts:245-251,308. The parsed pathname or the rewrite selects the route.
// Setting URL.pathname then normalizes the path again for the protocol handler's endpoint lookup.
async fn normalize_api_path(State(app): State<Arc<App>>, mut req: Request, next: Next) -> Response {
    let mut effective: EffectivePath = req.extensions_mut().remove().unwrap_or_else(|| EffectivePath::of(req.uri()));
    let raw = req.uri().path();
    let path = effective.route.as_str();
    // TS: hub/server/handler.ts:244-263. The missing-asset exception uses the effective path,
    // and HEAD is refused before an API request reaches any route.
    if path == "/api/missing-asset" {
        return missing_asset(req.method());
    }
    if req.method() == Method::HEAD
        && [path, raw]
            .iter()
            .any(|p| is_mcp_path(p) || p.starts_with("/api/") || p.starts_with("/.well-known/devmode-jwks.json"))
    {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "GET, POST, PUT, DELETE, OPTIONS"), (header::CACHE_CONTROL, "no-store")],
        )
            .into_response();
    }
    let mcp = is_mcp_path(path);
    if !effective.redispatch(raw) {
        return next.run(req).await;
    }
    let path = effective.url.path();
    if raw != path {
        let mut parts = req.uri().clone().into_parts();
        // Only the pathname changes here. The authorize endpoint handles its own query.
        let target = req.uri().query().map_or_else(|| path.to_owned(), |query| format!("{path}?{query}"));
        parts.path_and_query = Some(target.parse().expect("valid pathname and request query"));
        *req.uri_mut() = Uri::from_parts(parts).expect("valid request URI with normalized pathname");
    }
    if mcp {
        return app.mcp_route(req).await;
    }
    req.extensions_mut().insert(FromNormalizedApiPath);
    next.run(req).await
}

pub fn router(app: Arc<App>) -> Router {
    let mut routes = Router::new()
        .route("/api/rpc", post(rpc))
        .route("/api/realtime-token", post(realtime_token))
        .route(native_auth::PATH, post(native_auth::reauthenticate))
        .route("/api/config", any(config))
        .route("/api/client-error", post(functions::client_errors::handle))
        // TS: hub/server/handler.ts:420-421. A GET of the upload path is a download like any other.
        .route("/api/storage/upload", post(storage::handle_upload).get(storage::serve_file))
        .route("/api/storage/{*path}", get(storage::serve_file))
        .route("/api/attachments/{*path}", any(attachments::handle))
        .route(functions::workspace_import::PATH, post(functions::workspace_import::handle))
        .route("/api/health", axum::routing::any(health))
        .route("/healthz", get(health))
        .route("/realtime/v1/websocket", any(websocket))
        .route("/realtime/v1/api/broadcast", post(rest_broadcast))
        .merge(functions::agent_router())
        .merge(functions::form_router())
        .merge(functions::devmode_router())
        .merge(history_http::router())
        .merge(pair::router())
        .merge(agent_kit::router())
        .merge(mcp_handoff::router())
        .merge(mcp_handoff::devmode::router())
        .merge(test_jobs::router())
        .merge(functions::whats_true::events::router())
        .merge(functions::github_http::router())
        .fallback(static_ui);
    if app.provisioned_workspace.is_some() {
        routes = routes.route("/api/support", post(functions::support::visit));
    }
    if app.provisioned_workspace.is_none() {
        routes = routes
            .route(hosted::ADMIN_FENCE, any(hosted::admin_fence))
            .route(moves::STATE, any(moves::state))
            .route(moves::EXPORT, any(moves::export))
            .route(moves::IMPORT, any(moves::import))
            .route(moves::SUMMARY, any(moves::summary_route))
            .route(moves::MARK, any(moves::mark));
    }
    if app.github_desktop {
        routes = routes.route(functions::github_device::PATH, post(functions::github_device::handle));
    }
    if app.connectors.is_some() {
        routes = routes.route(native_connectors::PATH, post(native_connectors::handle));
    }
    if app.remote_auth.is_remote() {
        use remote_auth::session;
        routes = routes
            // The UI's own sign-in page (`/signin`, the desktop's email code) has nothing to sign in
            // with on a hosted core: the browser is sent to the core's sign-in.
            .route("/signin", any(session::to_sign_in))
            .route(session::SIGN_IN, any(session::sign_in))
            .route(remote_auth::authkit::CALLBACK, any(remote_auth::authkit::callback))
            .route(session::SESSION, any(session::session))
            .route(session::TOKEN, post(session::token))
            .route(session::SIGN_OUT, post(session::sign_out));
        if remote_auth::desktop::enabled(&app) {
            routes = routes.merge(remote_auth::desktop::routes(app.clone()));
        }
        if app.remote_auth.mode() == remote_auth::AuthMode::Token {
            use remote_auth::invites;
            routes = routes
                .route(invites::PAGE, get(invites::page))
                .route(invites::REDEEM, any(invites::redeem))
                .route(invites::ADMIN_INVITES, any(invites::admin_invites))
                .route(&format!("{}/{{id}}", invites::ADMIN_INVITES), any(invites::admin_invite))
                .route(invites::ADMIN_DEVICES, any(invites::admin_devices))
                .route(&format!("{}/{{id}}", invites::ADMIN_DEVICES), any(invites::admin_device));
        }
    }
    // Outermost last: request ids, CORS (so a preflight is answered as it is), the host check, the hosted
    // sign-in, the writer fence, then the path normalization the routes see.
    let inner = Router::new()
        .fallback_service(routes.with_state(app.clone()))
        .layer(middleware::from_fn_with_state(app.clone(), normalize_api_path))
        .layer(middleware::from_fn_with_state(app.clone(), hosted::fence));
    let inner = if app.remote_auth.is_remote() {
        inner.layer(middleware::from_fn_with_state(app.clone(), remote_auth::layer))
    } else {
        inner
    };
    let public = inner
        .layer(middleware::from_fn_with_state(app.clone(), local_only))
        .layer(middleware::from_fn_with_state(app.clone(), hosted::cors))
        .layer(middleware::from_fn(crate::theme::layer))
        .layer(middleware::from_fn(request_id))
        .layer(middleware::from_fn_with_state(app.clone(), hosted::forwarded_client));
    hosted::provisioning::router(app, public)
}

/// Listen on 127.0.0.1 (`port` 0 picks a free one) and serve until the task is dropped. The app's
/// scheduled functions start running too, once.
pub async fn serve(app: Arc<App>, port: u16) -> anyhow::Result<(u16, tokio::task::JoinHandle<()>)> {
    serve_on(app, bind(port).await?)
}

/// A listener on 127.0.0.1 (`port` 0 picks a free one), for `serve_on`. Binding before the app is made
/// lets the app be told its own address first (`App::set_mcp_origin`).
pub async fn bind(port: u16) -> anyhow::Result<tokio::net::TcpListener> {
    Ok(tokio::net::TcpListener::bind(("127.0.0.1", port)).await?)
}

/// A listener on `addr` (krnl-serve `--listen`): `0.0.0.0:8080` for a hosted core.
pub async fn bind_addr(addr: std::net::SocketAddr) -> anyhow::Result<tokio::net::TcpListener> {
    Ok(tokio::net::TcpListener::bind(addr).await?)
}

/// `serve` on a listener already bound. Runs inside the core's async runtime.
pub fn serve_on(
    app: Arc<App>,
    listener: tokio::net::TcpListener,
) -> anyhow::Result<(u16, tokio::task::JoinHandle<()>)> {
    serve_on_until(app, listener, std::future::pending())
}

/// `serve_on` until `shutdown` resolves or the app shuts down (`App::begin_shutdown`, which `shutdown`
/// resolving also starts): then no new connection is taken, the realtime sockets, the scheduler and
/// the offloader are told to stop, and the task ends once the requests in flight have been answered
/// (krnl-serve bounds how long it waits, with `App::finish_shutdown`). By then no copy of the router, in a
/// connection or a request, still holds the app. Work that holds the app outside the router (a realtime
/// socket, a scheduled action) is what `App::finish_shutdown` waits for.
pub fn serve_on_until(
    app: Arc<App>,
    listener: tokio::net::TcpListener,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> anyhow::Result<(u16, tokio::task::JoinHandle<()>)> {
    let port = listener.local_addr()?.port();
    app.port.set(port).ok();
    scheduler::start(&app);
    functions::support::monitor(&app);
    storage::start_offloader(&app);
    functions::github_poll::start(&app);
    // axum's graceful shutdown ends once each connection has been answered, which is just before that
    // connection's task drops its copy of the router, and the router holds the app. So the router is
    // wrapped with a sender that is dropped after it, wherever a copy goes, and the task ends only once
    // the last sender has gone.
    let (serving, mut released) = tokio::sync::mpsc::channel::<()>(1);
    let router = Router::new().fallback_service(router(app.clone())).layer(axum::Extension(Serving(serving)));
    let stopping = async move {
        tokio::select! {
            _ = shutdown => app.begin_shutdown(),
            _ = app.shutdown.signaled() => {}
        }
    };
    let task = tokio::spawn(async move {
        // Each request carries its caller's address, for the per-client limits (POST /api/pair).
        let router = router.into_make_service_with_connect_info::<std::net::SocketAddr>();
        if let Err(e) = axum::serve(listener, router).with_graceful_shutdown(stopping).await {
            tracing::error!("server stopped: {e}");
        }
        // No one sends: this resolves once every copy of the router, and with it each hold on the app,
        // has been dropped.
        released.recv().await;
    });
    Ok((port, task))
}

/// Held by every copy of the served router, and dropped after the router in it (axum's `AddExtension`
/// drops what it wraps first), for `serve_on_until` to wait on.
#[derive(Clone)]
struct Serving(#[allow(dead_code)] tokio::sync::mpsc::Sender<()>);

/// Serve the core on a Unix socket as well, until it shuts down: the desktop app's socket for krnld on
/// this computer. Only this account can reach a socket in a folder of its own, so a krnld that reaches the
/// core this way knows it is this core, whatever holds the TCP port. Call it after `serve_on_until`, which
/// gives the core its port.
///
/// A request through it is answered as one to the core's own address from this computer. No browser can
/// reach a Unix socket, so the Host check that stops DNS rebinding (`local_only`) has nothing to stop here,
/// and a krnld paired while the core had another port still reaches it.
#[cfg(unix)]
pub fn serve_unix(app: Arc<App>, listener: tokio::net::UnixListener) -> tokio::task::JoinHandle<()> {
    let core = app.clone();
    let router = router(app.clone()).layer(middleware::map_request(move |mut req: Request| {
        let port = core.port.get().copied().unwrap_or(0);
        async move {
            if let Ok(host) = HeaderValue::from_str(&format!("127.0.0.1:{port}")) {
                req.headers_mut().insert(header::HOST, host);
            }
            let here = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, 0));
            req.extensions_mut().insert(axum::extract::ConnectInfo(here));
            req
        }
    }));
    // As in serve_on_until, wait for every connection to let go of the core before a move.
    let (serving, mut released) = tokio::sync::mpsc::channel::<()>(1);
    let router = Router::new().fallback_service(router).layer(axum::Extension(Serving(serving)));
    tokio::spawn(async move {
        let stopping = async move { app.shutdown.signaled().await };
        if let Err(e) = axum::serve(listener, router).with_graceful_shutdown(stopping).await {
            tracing::error!("the core's socket stopped: {e}");
        }
        released.recv().await;
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_store::test_support::{test_dir, TempDir};

    ctor::declarative::ctor! {
        #[ctor(unsafe)]
        fn configure_sqlite_for_unit_tests() {
            // SAFETY: This runs in the unit test executable before the test harness.
            unsafe { krnl_store::test_support::disable_sqlite_memory_accounting() };
            krnl_store::test_support::allow_many_open_files();
        }
    }

    fn app(name: &str) -> (TempDir, App) {
        let dir = test_dir(&format!("krnl-caller-{name}-"));
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[3u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|me".into(), name: "Me".into(), email: "me@example.com".into() };
        (dir, App::new(store, me, None))
    }

    #[test]
    fn a_realtime_pass_still_holds_after_the_core_restarts_on_the_same_database() {
        // A window left open across a restart joins again with the pass it holds (F04): the new launch has to
        // take it, while a core on another database refuses it, even one opened with the same key.
        let (dir, first) = app("pass-restart");
        let pass = realtime::pass(&first.secrets.realtime, Some("me"), &["w1".to_owned()], None);
        let token = pass["pass"]["token"].as_str().unwrap().to_owned();
        let topic = first.secrets.topic;
        drop(first);
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[3u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|me".into(), name: "Me".into(), email: String::new() };
        let again = App::new(store, me, None);
        let claims = realtime::verify(&again.secrets.realtime, &token).expect("the restarted core takes its own pass");
        assert_eq!(claims.user.as_deref(), Some("me"));
        assert_ne!(again.secrets.topic, topic, "the topic secret is still new on each launch");
        let other_dir = test_dir("krnl-caller-pass-other-");
        let other = Store::open_for_test(&other_dir.path().join("krnl.db"), &[3u8; 32]).unwrap();
        let other = App::new(
            other,
            Identity { token_identifier: "local|me".into(), name: "Me".into(), email: String::new() },
            None,
        );
        assert!(realtime::verify(&other.secrets.realtime, &token).is_none(), "another database's core refuses it");
    }

    fn naming(person: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(PERSON, HeaderValue::from_str(person).unwrap());
        h
    }

    #[test]
    fn a_request_naming_no_one_is_from_the_apps_own_person() {
        let (_app_dir, app) = app("own");
        assert_eq!(caller(&app, &HeaderMap::new()).unwrap().token_identifier, "local|me");
    }

    #[test]
    fn a_person_who_is_not_letters_is_answered_as_no_one() {
        let (_app_dir, app) = app("letters");
        for bad in ["", "Bea", "bea1", "b ea", "abcdefghijklmnopqrstu"] {
            assert!(caller(&app, &naming(bad)).is_none(), "{bad:?}");
        }
    }

    #[cfg(not(feature = "test-identities"))]
    #[test]
    fn this_build_answers_no_one_else() {
        let (_dir, app) = app("one");
        assert!(caller(&app, &naming("bea")).is_none());
    }

    /// An app being served, whose own person has signed in, so it has a realtime pass to give. It
    /// keeps the port it was first served on as its own, so it is served once.
    struct Served {
        app: Arc<App>,
        port: u16,
        task: tokio::task::JoinHandle<()>,
        _dir: TempDir,
    }

    impl Drop for Served {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn served(name: &str) -> Served {
        let (_dir, app) = app(name);
        let app = Arc::new(app);
        let me = functions::fields(json!({ "tokenIdentifier": "local|me", "name": "Me" }));
        app.store
            .write(|w| {
                let user = w.insert(krnl_core::Table::Users, me)?;
                krnl_store::sign_in::bind(w, "local|me", &user, krnl_store::sign_in::Via::Ensure)
            })
            .unwrap();
        let (port, task) = serve(app.clone(), 0).await.unwrap();
        Served { app, port, task, _dir }
    }

    /// One request, by hand: the status it was answered with, and the body.
    async fn send(served: &Served, method: &str, path: &str, person: &[&str]) -> (u16, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let port = served.port;
        let named: String = person.iter().map(|p| format!("{PERSON}: {p}\r\n")).collect();
        let body = if method == "POST" { r#"{"calls":[]}"# } else { "" };
        let request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\n{named}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            served.app.token,
            body.len()
        );
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        let body = out.split_once("\r\n\r\n").map(|(_, b)| b.to_owned()).unwrap_or_default();
        (out[9..12].parse().unwrap(), body)
    }

    /// Once serving has ended, no connection still holds the app, so the database is free to open again,
    /// as a core that restarts on the same folder does. Each round leaves connections open after their
    /// answer, for the shutdown to close: that is when axum's shutdown ends just before a connection's
    /// task lets go of the router.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn once_serving_has_ended_no_connection_holds_the_app() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for round in 0..100 {
            let (_dir, app) = app("let-go");
            let app = Arc::new(app);
            let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
            let (port, task) = serve_on_until(app.clone(), bind(0).await.unwrap(), async {
                stopped.await.ok();
            })
            .unwrap();
            let mut open = Vec::new();
            for _ in 0..4 {
                let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                let request = format!("GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
                s.write_all(request.as_bytes()).await.unwrap();
                // Wait for the whole answer, so the connection is idle, not mid-request.
                let mut answer = Vec::new();
                let mut chunk = [0u8; 4096];
                while !answered(&answer) {
                    // A bound on a hang, should a change break this: an answer here takes milliseconds.
                    let n = tokio::time::timeout(std::time::Duration::from_secs(10), s.read(&mut chunk))
                        .await
                        .expect("the answer never came")
                        .unwrap();
                    assert!(n > 0, "round {round}: the connection closed before its answer");
                    answer.extend_from_slice(&chunk[..n]);
                }
                open.push(s);
            }
            stop.send(()).ok();
            // As above: a copy of the router that is never let go would otherwise hang the test.
            tokio::time::timeout(std::time::Duration::from_secs(10), task)
                .await
                .unwrap_or_else(|_| panic!("round {round}: serving never ended"))
                .unwrap();
            let left = app.finish_shutdown(tokio::time::Instant::now() + std::time::Duration::from_secs(10)).await;
            assert!(left.is_empty(), "round {round}: {left:?}");
            assert_eq!(Arc::strong_count(&app), 1, "round {round}: something served still holds the app");
            drop(open);
        }
    }

    /// Whether `bytes` hold a whole HTTP answer with a `content-length`.
    fn answered(bytes: &[u8]) -> bool {
        let text = String::from_utf8_lossy(bytes);
        let Some((head, body)) = text.split_once("\r\n\r\n") else { return false };
        let length = head
            .lines()
            .find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("content-length")))
            .and_then(|(_, v)| v.trim().parse::<usize>().ok());
        length.is_some_and(|length| body.len() >= length)
    }

    async fn status_of(served: &Served, path: &str, person: &[&str]) -> u16 {
        send(served, "POST", path, person).await.0
    }

    // TS: hub/server/handler-platform.test.ts:43-57. Each caller is limited before anything runs.
    #[tokio::test]
    async fn rpc_limits_each_caller_before_running_anything() {
        let served = served("rpc-limit").await;
        served.app.rpc_limit.ceiling.set(2).unwrap();
        // Keep all three requests in the same minute.
        served.app.rpc_limit.pinned_now.set(30_000.0).unwrap();
        assert_eq!(status_of(&served, "/api/rpc", &[]).await, 200);
        assert_eq!(status_of(&served, "/api/rpc", &[]).await, 200);
        let (status, body) = send(&served, "POST", "/api/rpc", &[]).await;
        assert_eq!(status, 429);
        let refused: Value = serde_json::from_str(body.trim()).unwrap_or_else(|_| {
            // A chunked body: the JSON is its one chunk.
            serde_json::from_str(body.lines().find(|l| l.starts_with('{')).unwrap()).unwrap()
        });
        let one = json!({ "status": "error", "errorMessage": "Too many requests. Wait a moment and try again.", "code": "rate_limited" });
        assert_eq!(refused, json!({ "results": [one] }));
        // The realtime pass and other routes are not counted with it.
        assert_eq!(status_of(&served, "/api/realtime-token", &[]).await, 200);
    }

    /// With the clock paused, a wait ends as soon as nothing in the test can move, and never while a call still runs.
    #[tokio::test(start_paused = true)]
    async fn a_request_that_reads_is_open_until_its_answer_is_sent_and_a_change_never_waits_for_one() {
        use tower::ServiceExt;
        let (_dir, app) = app("read-open");
        let app = Arc::new(app);
        app.port.set(12345).unwrap();
        let ask = |kind: &str, path: &str| {
            let request = Request::post("/api/rpc")
                .header("host", "127.0.0.1:12345")
                .header("authorization", format!("Bearer {}", app.token))
                .header("content-type", "application/json")
                .body(Body::from(json!({ "calls": [{ "kind": kind, "path": path, "args": {} }] }).to_string()));
            let router = router(app.clone());
            async move { router.oneshot(request.unwrap()).await.unwrap() }
        };
        let wait = std::time::Duration::from_secs(60);
        assert_eq!(ask("mutation", "users:ensure").await.status(), 200);
        // Answers that nobody has taken yet.
        let mut unsent = Vec::new();
        for _ in 0..reading::OPEN_PER_CALLER {
            unsent.push(ask("query", "users:me").await);
        }
        let mut next = Box::pin(ask("query", "users:me"));
        assert!(tokio::time::timeout(wait, next.as_mut()).await.is_err(), "one more answer was made");
        let changed = tokio::time::timeout(wait, ask("mutation", "users:ensure")).await;
        assert_eq!(changed.expect("a change waits for no answer").status(), 200);
        let sent = axum::body::to_bytes(unsent.pop().unwrap().into_body(), usize::MAX).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&sent).unwrap()["results"][0]["value"]["name"], "Me");
        drop(sent);
        assert_eq!(next.await.status(), 200);
    }

    /// The answer's head for a GET of `path` with `extra` header lines.
    async fn head_of(served: &Served, path: &str, extra: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {}\r\n{extra}Connection: close\r\n\r\n",
            served.port, served.app.token
        );
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", served.port)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        out.split_once("\r\n\r\n").map(|(head, _)| head.to_ascii_lowercase()).unwrap_or_default()
    }

    fn request_id_in(head: &str) -> Option<&str> {
        head.lines().find_map(|line| line.strip_prefix("x-request-id: "))
    }

    // TS: hub/server/requestLog.ts:10-18, handler.ts:200-210.
    #[tokio::test]
    async fn an_api_answer_names_its_request() {
        let app = served("routes-request-id").await;
        // The caller's own id, when it looks like one.
        let head = head_of(&app, "/api/health", "X-Request-Id: abc.DEF_12:3-4\r\n").await;
        assert_eq!(request_id_in(&head), Some("abc.def_12:3-4"));
        // Else Vercel's.
        let head =
            head_of(&app, "/api/health", "X-Request-Id: short\r\nX-Vercel-Id: bom1::abcd-1700000000000-1234\r\n").await;
        assert_eq!(request_id_in(&head), Some("bom1::abcd-1700000000000-1234"));
        // Else a new one: too short, a character outside the set, over 100, or sent twice.
        let long = "a".repeat(101);
        for extra in [
            String::new(),
            "X-Request-Id: 1234567\r\n".to_owned(),
            "X-Request-Id: has a space in it\r\n".to_owned(),
            format!("X-Request-Id: {long}\r\n"),
            "X-Request-Id: abcdefgh1\r\nX-Request-Id: abcdefgh2\r\n".to_owned(),
        ] {
            let head = head_of(&app, "/api/health", &extra).await;
            let id = request_id_in(&head).unwrap_or_else(|| panic!("no id for {extra:?}: {head}"));
            assert_eq!(id.len(), 36, "{extra:?}");
            assert_eq!(id.as_bytes()[14], b'4', "{extra:?}");
        }
        // A refusal names its request too, and so does a path under /.well-known.
        assert!(request_id_in(&head_of(&app, "/api/no-such-route", "").await).is_some());
        assert!(request_id_in(&head_of(&app, "/.well-known/oauth-authorization-server", "").await).is_some());
        // The app shell has no request id. Missing assets get one through the handler.
        assert_eq!(request_id_in(&head_of(&app, "/", "").await), None);
        assert!(request_id_in(&head_of(&app, "/assets/missing.js", "").await).is_some());
    }

    // TS: hub/server/vite.ts:72-83. Versioned overlays have the same file policy as assets.
    #[tokio::test]
    async fn a_missing_devmode_overlay_returns_a_plain_uncached_404() {
        use axum::body::Body;
        use tower::ServiceExt;

        let (_with_ui_dir, mut with_ui) = app("routes-overlay");
        let ui = test_dir("krnl-caller-routes-overlay-");
        std::fs::write(ui.path().join("index.html"), "App shell").unwrap();
        with_ui.ui = Some(ui.path().to_owned());
        let (_headless_dir, headless) = app("routes-overlay-headless");
        for app in [with_ui, headless] {
            let router = router(Arc::new(app));
            for method in [Method::GET, Method::HEAD] {
                let req = Request::builder()
                    .method(method.clone())
                    .uri("/devmode/v/never-built/overlay.js")
                    .header("host", "127.0.0.1:0")
                    .header("x-request-id", "overlay-missing-1")
                    .body(Body::empty())
                    .unwrap();
                let res = router.clone().oneshot(req).await.unwrap();
                assert_eq!(res.status(), StatusCode::NOT_FOUND);
                assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
                assert_eq!(res.headers()["x-request-id"], "overlay-missing-1");
                let expected = if method == Method::HEAD { "" } else { "Not found" };
                assert_eq!(axum::body::to_bytes(res.into_body(), 100).await.unwrap(), expected);
            }
        }
    }

    // A device fetching a kit file that is not there gets a 404, never the app shell; a core on this computer
    // vouches for the kit in its own UI folder with its own key; a hosted core does not.
    #[tokio::test]
    async fn the_agent_kit_is_signed_by_this_install_and_a_missing_file_is_a_404() {
        use axum::body::Body;
        use base64::Engine as _;
        use tower::ServiceExt;

        let ui_dir = test_dir("krnl-kit-ui-");
        let ui = ui_dir.path();
        std::fs::write(ui.join("index.html"), "App shell").unwrap();
        std::fs::create_dir_all(ui.join("agent")).unwrap();
        std::fs::write(ui.join("agent/kit-files.json"), r#"["atlas-kit.mjs","setup-helper.sh"]"#).unwrap();
        std::fs::write(ui.join("agent/atlas-kit.mjs"), "export {};\n").unwrap();
        std::fs::write(ui.join("agent/setup-helper.sh"), "echo hi\n").unwrap();
        let fetch = |router: Router, path: &'static str| async move {
            let req = Request::builder().uri(path).header("host", "127.0.0.1:0").body(Body::empty()).unwrap();
            let res = router.oneshot(req).await.unwrap();
            let (status, headers) = (res.status(), res.headers().clone());
            (status, headers, axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap())
        };

        let (_app_dir, mut first) = app("agent-kit");
        first.ui = Some(ui.to_path_buf());
        let local = router(Arc::new(first));
        for missing in ["/agent/kit.json", "/agent/kit.sig", "/agent/atlas-gone.mjs", "/agent/"] {
            let (status, headers, body) = fetch(local.clone(), missing).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{missing}");
            assert_eq!(headers[header::CACHE_CONTROL], "no-store");
            assert_eq!(body, "Not found", "{missing}");
        }
        // Other paths are still the app's own routes.
        assert_eq!(fetch(local.clone(), "/issues/KOB-1").await.2, "App shell");

        let (status, _, public) = fetch(local.clone(), "/agent/kit-local.pub").await;
        assert_eq!(status, StatusCode::OK);
        let (_, headers, json) = fetch(local.clone(), "/agent/kit-local.json").await;
        assert_eq!(headers[header::CACHE_CONTROL], "no-store");
        let (_, _, sig) = fetch(local.clone(), "/agent/kit-local.sig").await;
        let b64 = base64::engine::general_purpose::STANDARD;
        let spki = b64.decode(std::str::from_utf8(&public).unwrap().trim()).unwrap();
        let sig = b64.decode(std::str::from_utf8(&sig).unwrap().trim()).unwrap();
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &spki[12..]).verify(&json, &sig).unwrap();
        let doc: Value = serde_json::from_slice(&json).unwrap();
        assert_eq!(doc["files"].as_object().unwrap().len(), 2);

        // The key is this install's: the same database key gives the same key after a restart, another does not.
        let (_same_dir, same) = app("agent-kit");
        assert_eq!(same.kit_key.public(), std::str::from_utf8(&public).unwrap().trim());
        let other_dir = test_dir("krnl-caller-agent-kit-other-");
        let other_store = Store::open_for_test(&other_dir.path().join("krnl.db"), &[9u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|me".into(), name: "Me".into(), email: "me@example.com".into() };
        assert_ne!(App::new(other_store, me, None).kit_key.public(), same.kit_key.public());

        // A hosted core's devices check KRNL OS's own signature: it vouches for nothing itself.
        let (_hosted_dir, mut hosted) = app("agent-kit-hosted");
        hosted.ui = Some(ui.to_path_buf());
        let tokens = json!([{ "token": "t".repeat(40), "id": "ada", "name": "Ada", "admin": true }]).to_string();
        hosted.install_remote_auth(remote_auth::RemoteAuth::tokens(&tokens, None).unwrap());
        let hosted = router(Arc::new(hosted));
        for path in ["/agent/kit-local.pub", "/agent/kit-local.json", "/agent/kit-local.sig"] {
            assert_ne!(fetch(hosted.clone(), path).await.0, StatusCode::OK, "{path}");
        }
    }

    // TS: hub/server/vite.ts:85-101 and hub/vercel.json:49-56. A released overlay is the committed file byte for
    // byte (the hash its loader pins), sent as legacy sends it; the unversioned scripts are cached five minutes.
    #[tokio::test]
    async fn devmode_scripts_are_the_committed_bytes_with_legacys_headers() {
        use axum::body::Body;
        use base64::Engine as _;
        use sha2::{Digest, Sha384};
        use tower::ServiceExt;

        let hub = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../hub");
        let manifest: Value =
            serde_json::from_str(&std::fs::read_to_string(hub.join("src/devmode/releases.json")).unwrap()).unwrap();
        let versions = manifest["versions"].as_object().unwrap();
        assert!(!versions.is_empty());
        let ui_dir = test_dir("krnl-devmode-ui-");
        let ui = ui_dir.path();
        std::fs::write(ui.join("index.html"), "App shell").unwrap();
        std::fs::write(ui.join("devmode.js"), "loader").unwrap();
        for version in versions.keys() {
            let to = ui.join("devmode/v").join(version);
            std::fs::create_dir_all(&to).unwrap();
            std::fs::copy(hub.join("public/devmode/v").join(version).join("overlay.js"), to.join("overlay.js"))
                .unwrap();
        }
        let (_app_dir, mut app) = app("devmode-bytes");
        app.ui = Some(ui.to_path_buf());
        app.set_cors(crate::hosted::Cors::new(["https://app.krnl.studio".to_owned()]).unwrap());
        let router = router(Arc::new(app));
        let get = |path: String| {
            let router = router.clone();
            async move {
                let req = Request::builder().uri(path).header("host", "127.0.0.1:0").body(Body::empty()).unwrap();
                let res = router.oneshot(req).await.unwrap();
                let (status, headers) = (res.status(), res.headers().clone());
                (status, headers, axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap())
            }
        };
        for (version, release) in versions {
            let (status, headers, body) = get(format!("/devmode/v/{version}/overlay.js")).await;
            assert_eq!(status, StatusCode::OK, "{version}");
            let committed = std::fs::read(hub.join("public/devmode/v").join(version).join("overlay.js")).unwrap();
            assert_eq!(&body[..], &committed[..], "{version}");
            let integrity =
                format!("sha384-{}", base64::engine::general_purpose::STANDARD.encode(Sha384::digest(&body)));
            assert_eq!(release["integrity"], integrity, "{version}");
            assert_eq!(headers[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
            assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=31536000, immutable");
            assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        }
        let (status, headers, body) = get("/devmode.js".into()).await;
        assert_eq!((status, &body[..]), (StatusCode::OK, &b"loader"[..]));
        assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=300");
        assert_eq!(headers[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        // An origin on this core's own list still gets the public answer, without credentials.
        let req = Request::builder()
            .uri("/devmode.js")
            .header("host", "127.0.0.1:0")
            .header("origin", "https://app.krnl.studio")
            .body(Body::empty())
            .unwrap();
        let res = router.clone().oneshot(req).await.unwrap();
        assert_eq!(res.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
        assert!(!res.headers().contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS));
        // Nothing else is marked readable by every site.
        let (_, headers, _) = get("/".into()).await;
        assert_eq!(headers[header::CACHE_CONTROL], "no-store");
        assert!(!headers.contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
    }

    // The UI travels compressed where the build left a compressed copy, and only to a browser that takes it.
    #[tokio::test]
    async fn the_ui_travels_compressed_to_a_browser_that_takes_it() {
        use axum::body::Body;
        use tower::ServiceExt;

        let ui_dir = test_dir("krnl-compressed-ui-");
        let ui = ui_dir.path();
        std::fs::create_dir_all(ui.join("assets")).unwrap();
        for (name, text) in [
            ("index.html", "App shell"),
            ("index.html.br", "shell, small"),
            ("assets/a.js", "script"),
            ("assets/a.js.br", "script, small"),
            ("assets/b.js", "no copy"),
        ] {
            std::fs::write(ui.join(name), text).unwrap();
        }
        let (_app_dir, mut app) = app("compressed-ui");
        app.ui = Some(ui.to_path_buf());
        let router = router(Arc::new(app));
        let get = |path: &'static str, takes: Option<&'static str>| {
            let router = router.clone();
            async move {
                let mut req = Request::builder().uri(path).header("host", "127.0.0.1:0");
                if let Some(takes) = takes {
                    req = req.header(header::ACCEPT_ENCODING, takes);
                }
                let res = router.oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
                let headers = res.headers().clone();
                let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
                let coding = headers.get(header::CONTENT_ENCODING).map(|v| v.to_str().unwrap().to_owned());
                (headers, coding, String::from_utf8(body.to_vec()).unwrap())
            }
        };
        let small = Some("br".to_owned());
        let (headers, coding, body) = get("/assets/a.js", Some("gzip, deflate, br, zstd")).await;
        assert_eq!((coding, body.as_str()), (small.clone(), "script, small"));
        assert_eq!(headers[header::CONTENT_TYPE], "text/javascript; charset=utf-8");
        assert_eq!(headers[header::CACHE_CONTROL], "public, max-age=31536000, immutable");
        // A cache between them must not give one browser's copy to another.
        assert_eq!(headers[header::VARY], "accept-encoding");
        let (_, coding, body) = get("/w/1/today", Some("br;q=1.0, gzip")).await;
        assert_eq!((coding, body.as_str()), (small, "shell, small"));
        for takes in [None, Some("gzip"), Some("br;q=0, gzip"), Some("br;q=0.0"), Some("brotli")] {
            let (headers, coding, body) = get("/assets/a.js", takes).await;
            assert_eq!((coding, body.as_str()), (None, "script"), "{takes:?}");
            assert_eq!(headers[header::VARY], "accept-encoding");
        }
        let (_, coding, body) = get("/assets/b.js", Some("br")).await;
        assert_eq!((coding, body.as_str()), (None, "no copy"));
    }

    // The canvas's files are asked about each time a canvas opens, and sent only when the browser holds others.
    #[tokio::test]
    async fn a_canvas_file_is_sent_again_only_when_it_is_another_one() {
        use tower::ServiceExt;

        let ui_dir = test_dir("krnl-canvas-ui-");
        let ui = ui_dir.path();
        for folder in ["canvas", "assets"] {
            std::fs::create_dir_all(ui.join(folder)).unwrap();
        }
        for (name, text) in [
            ("index.html", "App shell"),
            ("assets/a.js", "script"),
            ("canvas/index.html", "Canvas"),
            ("canvas/app.js", "canvas script"),
            ("canvas/app.js.br", "canvas script, small"),
        ] {
            std::fs::write(ui.join(name), text).unwrap();
        }
        let (_app_dir, mut app) = app("canvas-files");
        app.ui = Some(ui.to_path_buf());
        let router = router(Arc::new(app));
        let ask = |method: Method, path: &'static str, takes: &'static str, held: Option<String>| {
            let router = router.clone();
            async move {
                let mut req = Request::builder().method(method).uri(path).header("host", "127.0.0.1:0");
                req = req.header(header::ACCEPT_ENCODING, takes);
                if let Some(held) = held {
                    req = req.header(header::IF_NONE_MATCH, held);
                }
                let res = router.oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
                let (status, headers) = (res.status(), res.headers().clone());
                let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
                (status, headers, String::from_utf8(body.to_vec()).unwrap())
            }
        };
        let get = |path, takes, held: Option<&str>| ask(Method::GET, path, takes, held.map(str::to_owned));
        let tag = |headers: &HeaderMap| headers[header::ETAG].to_str().unwrap().to_owned();

        let mut tags = Vec::new();
        for (path, takes, text) in [
            ("/canvas/app.js", "gzip", "canvas script"),
            ("/canvas/app.js", "br", "canvas script, small"),
            ("/canvas/index.html", "br", "Canvas"),
        ] {
            let (status, sent, body) = get(path, takes, None).await;
            assert_eq!((status, body.as_str()), (StatusCode::OK, text));
            assert_eq!(sent[header::CACHE_CONTROL], "no-cache");
            assert_eq!(sent[header::VARY], "accept-encoding");
            let own = tag(&sent);
            assert!(own.starts_with('"') && own.ends_with('"'), "a strong one: {own}");
            for named in [own.clone(), format!("W/{own}"), format!("\"other\", {own}"), "*".into()] {
                let (status, mut headers, body) = get(path, takes, Some(&named)).await;
                assert_eq!((status, body.as_str()), (StatusCode::NOT_MODIFIED, ""), "{path} {named}");
                // Its policies, its cookie and what a cache goes by are those of the whole answer. The length that
                // axum gives it is not sent: hyper leaves it out of a 304.
                headers.remove(header::CONTENT_LENGTH);
                let mut whole = sent.clone();
                for of_a_body in [header::CONTENT_TYPE, header::CONTENT_ENCODING, header::CONTENT_LENGTH] {
                    whole.remove(&of_a_body);
                }
                assert_eq!(headers, whole, "{path} {named}");
            }
            let (status, headers, _) = ask(Method::HEAD, path, takes, Some(own.clone())).await;
            assert_eq!((status, &headers), (StatusCode::OK, &sent), "{path}");
            assert_eq!(get(path, takes, Some("\"other\"")).await.0, StatusCode::OK);
            tags.push(own);
        }
        for (name, value) in security_headers(0, None) {
            assert_eq!(get("/canvas/app.js", "br", Some(&tags[1])).await.1[&name], value, "{name}");
        }
        // One encoding's copy is not the other's.
        let (status, headers, body) = get("/canvas/app.js", "br", Some(&tags[0])).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "canvas script, small"));
        assert_eq!(headers[header::CONTENT_ENCODING], "br");
        let (status, headers, body) = get("/canvas/app.js", "gzip", Some(&tags[1])).await;
        assert_eq!((status, body.as_str()), (StatusCode::OK, "canvas script"));
        assert!(!headers.contains_key(header::CONTENT_ENCODING));

        // After an upgrade the next request has the new file.
        std::fs::write(ui.join("canvas/app.js"), "canvas script 2").unwrap();
        std::fs::write(ui.join("canvas/app.js.br"), "canvas script 2, small").unwrap();
        for (takes, old, text) in [("gzip", &tags[0], "canvas script 2"), ("br", &tags[1], "canvas script 2, small")] {
            let (status, headers, body) = get("/canvas/app.js", takes, Some(old)).await;
            assert_eq!((status, body.as_str()), (StatusCode::OK, text));
            assert_ne!(&tag(&headers), old);
        }

        // The app shell is never kept, also in the place of a canvas file that is not there, and no other file changes.
        for (path, text, cache) in [
            ("/canvas/gone.js", "App shell", "no-store"),
            ("/", "App shell", "no-store"),
            ("/assets/a.js", "script", "public, max-age=31536000, immutable"),
        ] {
            let (status, headers, body) = get(path, "br", Some("*")).await;
            assert_eq!((status, body.as_str()), (StatusCode::OK, text), "{path}");
            assert_eq!(headers[header::CACHE_CONTROL], cache, "{path}");
            assert!(!headers.contains_key(header::ETAG), "{path}");
        }
    }

    // TS: hub/server/handler-platform.test.ts:109,168 (health and the deep check).
    #[tokio::test]
    async fn health_reports_store_reachability_and_requires_the_cron_secret_for_deep_checks() {
        use axum::body::Body;
        use tower::ServiceExt;

        let (_dir, app) = app("routes-health");
        let app = Arc::new(app);
        app.outbound.set_env(&[("CRON_SECRET", "test-cron"), ("VERCEL_GIT_COMMIT_SHA", "test-commit")]);
        let router = router(app);
        let ask = |query: &str, auth: &str| {
            let request = Request::builder()
                .uri(format!("/api/health{query}"))
                .header("host", "127.0.0.1:0")
                .header("authorization", auth)
                .body(Body::empty())
                .unwrap();
            let router = router.clone();
            async move {
                let res = router.oneshot(request).await.unwrap();
                let status = res.status();
                let bytes = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
                (status, serde_json::from_slice::<Value>(&bytes).unwrap())
            }
        };
        let (status, value) = ask("", "").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(value["database"], "ok");
        assert!(value["ms"].is_u64());
        assert_eq!(value["commit"], "test-commit");
        assert_eq!(ask("/", "").await.0, StatusCode::OK);
        assert_eq!(ask("?deep=1", "").await, (StatusCode::FORBIDDEN, json!({"error":"forbidden"})));
        assert_eq!(ask("?deep=1", "Bearer test-cron").await.1["config"], json!([]));
    }

    #[tokio::test]
    async fn rewritten_routes_and_early_responses_name_the_request() {
        use tower::ServiceExt;
        let (_dir, app) = app("rewritten-request-id");
        let app = Arc::new(app);
        let routes = router(app);
        for (method, target, host, status) in [
            (Method::POST, "/rewritten?__path=mcp%2Ftoken", "localhost:0", None),
            (Method::HEAD, "/rewritten?__path=mcp%2Ftoken", "localhost:0", Some(405)),
            (Method::HEAD, "/rewritten?__path=missing-asset", "localhost:0", Some(404)),
            (Method::GET, "/rewritten?__path=pair", "foreign.test", Some(403)),
        ] {
            let req = Request::builder()
                .method(method)
                .uri(target)
                .header(header::HOST, host)
                .header("x-request-id", "effective-route-test")
                .body(Body::empty())
                .unwrap();
            let res = routes.clone().oneshot(req).await.unwrap();
            if let Some(status) = status {
                assert_eq!(res.status(), status, "{target}");
            }
            assert_eq!(res.headers()["x-request-id"], "effective-route-test");
        }
    }

    // TS: hub/server/handler.ts:242-243. A hosted core's deep check lists what is wrong with its configuration,
    // and is not ok until it is fixed (functions/config_check.rs has the problems themselves).
    #[tokio::test]
    async fn hosted_deep_health_lists_configuration_problems() {
        use tower::ServiceExt;
        let (_dir, mut hosted) = app("deep-health-hosted");
        let tokens = json!([{ "token": "t".repeat(40), "id": "ada", "name": "Ada", "admin": true }]).to_string();
        hosted.install_remote_auth(remote_auth::RemoteAuth::tokens(&tokens, None).unwrap());
        let hosted = Arc::new(hosted);
        let routes = router(hosted.clone());
        let ask = || {
            let req = Request::builder()
                .uri("/api/health?deep=1")
                .header(header::HOST, "127.0.0.1:0")
                .header(header::AUTHORIZATION, "Bearer test-cron")
                .body(Body::empty())
                .unwrap();
            let routes = routes.clone();
            async move {
                let res = routes.oneshot(req).await.unwrap();
                let status = res.status();
                let bytes = axum::body::to_bytes(res.into_body(), 4096).await.unwrap();
                (status, serde_json::from_slice::<Value>(&bytes).unwrap())
            }
        };

        hosted.outbound.set_env(&[("CRON_SECRET", "test-cron"), ("ATLAS_PUBLIC_URL", "http://os.krnl.studio")]);
        let (status, value) = ask().await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(value["ok"], false);
        assert_eq!(value["database"], "ok");
        let config: Vec<String> = serde_json::from_value(value["config"].clone()).unwrap();
        assert_eq!(config.len(), 2, "{config:?}");
        assert!(config[0].starts_with("ATLAS_PUBLIC_URL must be an https address"));
        assert!(config[1].starts_with("ATLAS_DEVMODE_KEYS is not set"));

        let keys = functions::config_check::tests_key_set();
        hosted.outbound.set_env(&[
            ("CRON_SECRET", "test-cron"),
            ("ATLAS_PUBLIC_URL", "https://os.krnl.studio"),
            ("ATLAS_DEVMODE_KEYS", &keys),
        ]);
        let (status, value) = ask().await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(value["ok"], true);
        assert_eq!(value["config"], json!([]));
    }

    #[tokio::test]
    async fn unauthenticated_deep_health_is_forbidden() {
        use tower::ServiceExt;
        let (_dir, app) = app("deep-health");
        let routes = router(Arc::new(app));
        for path in ["/api/health?deep=1", "/rewritten?__path=health&deep=1"] {
            let req = Request::builder().uri(path).header(header::HOST, "localhost:0").body(Body::empty()).unwrap();
            let res = routes.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN);
            let bytes = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(), json!({ "error": "forbidden" }));
        }
    }

    // TS: hub/server/vite.ts serves released overlays as static files with a plain missing response.
    #[tokio::test]
    async fn a_missing_overlay_version_does_not_serve_the_app_shell() {
        let ui = test_dir("krnl-overlay-test-");
        std::fs::write(ui.path().join("index.html"), "App shell").unwrap();
        let (_app_dir, mut app) = app("missing-overlay");
        app.ui = Some(ui.path().to_owned());
        let req = Request::builder().uri("/devmode/v/missing/overlay.js").body(Body::empty()).unwrap();
        let response = static_ui(State(Arc::new(app)), req).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body = axum::body::to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(&body[..], b"Not found");
    }

    /// One GET over a real socket: the status, every header as sent (a name lowercased, in order), and the body.
    async fn fetch(port: u16, path: &str) -> (u16, Vec<(String, String)>, String) {
        fetch_as(port, "GET", path).await
    }

    async fn fetch_as(port: u16, method: &str, path: &str) -> (u16, Vec<(String, String)>, String) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        s.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        let (head, body) = out.split_once("\r\n\r\n").unwrap();
        let headers = head
            .lines()
            .skip(1)
            .filter_map(|l| l.split_once(": "))
            .map(|(k, v)| (k.to_ascii_lowercase(), v.to_owned()))
            .collect();
        (out[9..12].parse().unwrap(), headers, body.to_owned())
    }

    fn all<'a>(headers: &'a [(String, String)], name: &str) -> Vec<&'a str> {
        headers.iter().filter(|(k, _)| k == name).map(|(_, v)| v.as_str()).collect()
    }

    // TS: hub/src/components/intelligent-ui/widgetBridge.ts WIDGET_SANDBOX_RESPONSE_HEADERS. The sandbox is sent with
    // its own policy alone, the very one the hub names and the file's <meta> carries; the app shell keeps the site's,
    // whose `frame-src 'self'` lets it frame the sandbox. A build without the file answers 404, never the app shell.
    #[tokio::test]
    async fn the_widget_sandbox_is_served_with_its_own_policy_and_never_the_sites() {
        let hub = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../hub");
        let bridge = std::fs::read_to_string(hub.join("src/components/intelligent-ui/widgetBridge.ts")).unwrap();
        let page = std::fs::read_to_string(hub.join("public/widget-sandbox.html")).unwrap();
        let named = bridge.split("export const WIDGET_CSP =").nth(1).unwrap().split('"').nth(1).unwrap();
        assert_eq!(named, WIDGET_CSP);
        assert!(bridge.contains(&format!("export const WIDGET_SANDBOX_PATH = '{WIDGET_SANDBOX_PATH}';")));
        assert!(page.contains(&format!(r#"<meta http-equiv="Content-Security-Policy" content="{WIDGET_CSP}">"#)));
        let block = bridge
            .split("export const WIDGET_SANDBOX_RESPONSE_HEADERS = {")
            .nth(1)
            .unwrap()
            .split("} as const;")
            .next()
            .unwrap();
        let hubs: Vec<(String, String)> = block
            .lines()
            .filter_map(|l| l.trim().trim_end_matches(',').split_once(": "))
            .map(|(k, v)| {
                let v = v.trim_matches(|c| c == '\'' || c == '`').replace("${WIDGET_CSP}", WIDGET_CSP);
                (k.trim_matches('\'').to_ascii_lowercase(), v)
            })
            .collect();
        let ours: Vec<(String, String)> =
            widget_sandbox_headers().into_iter().map(|(k, v)| (k.as_str().to_owned(), v)).collect();
        assert_eq!(hubs, ours);

        let ui = test_dir("krnl-widget-sandbox-");
        std::fs::write(ui.path().join("index.html"), "App shell").unwrap();
        std::fs::write(ui.path().join("widget-sandbox.html"), &page).unwrap();
        let (_app_dir, mut app) = app("widget-sandbox");
        app.ui = Some(ui.path().to_owned());
        let (port, task) = serve(Arc::new(app), 0).await.unwrap();

        for (method, path) in
            [("GET", WIDGET_SANDBOX_PATH), ("GET", "/widget-sandbox.html?v=2"), ("HEAD", WIDGET_SANDBOX_PATH)]
        {
            let (status, headers, body) = fetch_as(port, method, path).await;
            assert_eq!(status, 200, "{method} {path}");
            assert_eq!(body, if method == "HEAD" { "" } else { page.as_str() }, "{method} {path}");
            assert_eq!(all(&headers, "content-type"), ["text/html; charset=utf-8"]);
            for (name, value) in &ours {
                assert_eq!(all(&headers, name), [value.as_str()], "{name}");
            }
            let csp = all(&headers, "content-security-policy")[0];
            assert!(!csp.contains("script-src 'self'") && !csp.contains("allow-same-origin"), "{csp}");
            assert!(all(&headers, "set-cookie").is_empty());
            assert_eq!(all(&headers, "permissions-policy").len(), 1);
        }

        // No other spelling of the path is the sandbox, the app shell, or anything with the site's policy.
        let aliases = [
            "/WIDGET-SANDBOX.HTML",
            "/Widget-Sandbox.html",
            "//widget-sandbox.html",
            "/widget-sandbox.html/",
            "/./widget-sandbox.html",
            "/widget%2Dsandbox.html",
            "/widget-sandbox%2Ehtml?v=1",
        ];
        for method in ["GET", "HEAD"] {
            for alias in aliases {
                let (status, headers, body) = fetch_as(port, method, alias).await;
                assert_eq!(status, 404, "{method} {alias}");
                assert_eq!(body, if method == "HEAD" { "" } else { "Not found" }, "{method} {alias}");
                assert!(all(&headers, "content-security-policy").is_empty(), "{method} {alias}");
                assert!(all(&headers, "set-cookie").is_empty(), "{method} {alias}");
            }
        }
        // A name that only looks like it is the app shell as before.
        assert_eq!(fetch(port, "/widget-sandbox.htmlx").await.2, "App shell");

        let (status, headers, body) = fetch(port, "/").await;
        assert_eq!((status, body.as_str()), (200, "App shell"));
        let site = all(&headers, "content-security-policy");
        assert_eq!(site.len(), 1);
        assert!(site[0].contains("frame-src 'self'") && site[0].contains("script-src 'self'"), "{}", site[0]);
        assert_eq!(all(&headers, "x-frame-options"), ["SAMEORIGIN"]);

        std::fs::remove_file(ui.path().join("widget-sandbox.html")).unwrap();
        let mut missing = vec![];
        for (method, path) in
            [("GET", WIDGET_SANDBOX_PATH), ("HEAD", WIDGET_SANDBOX_PATH), ("GET", "/WIDGET-SANDBOX.HTML")]
        {
            missing.push((method, fetch_as(port, method, path).await));
        }
        task.abort();
        for (method, (status, headers, body)) in missing {
            assert_eq!(status, 404, "{method}");
            assert_eq!(body, if method == "HEAD" { "" } else { "Not found" }, "{method}");
            assert!(all(&headers, "content-security-policy").is_empty());
            assert!(all(&headers, "set-cookie").is_empty());
        }
    }

    // TS: hub/server/handler.ts:244-263. Normalize and rewrite paths before deciding HEAD.
    #[tokio::test]
    async fn head_uses_the_effective_api_path() {
        let app = served("routes-head-effective").await;
        for path in [
            "/.well-known/oauth-authorization-server",
            "/other/../api/health",
            "/rewritten?__path=mcp%2Ftoken",
            "/rewritten?__path=pair%2F%2F",
            "/api/health",
        ] {
            assert_eq!(send(&app, "HEAD", path, &[]).await, (405, String::new()), "{path}");
        }
        assert_eq!(send(&app, "HEAD", "/api/rewritten?__path=missing-asset", &[]).await, (404, String::new()));
    }

    /// The status a websocket upgrade is answered with, sending `origins` as its `Origin` headers.
    async fn upgrade_status(port: u16, origins: &[&str]) -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let origin: String = origins.iter().map(|o| format!("Origin: {o}\r\n")).collect();
        let request = format!(
            "GET /realtime/v1/websocket?apikey=local&vsn=2.0.0 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{origin}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
        );
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        let mut head = [0u8; 12];
        s.read_exact(&mut head).await.unwrap();
        std::str::from_utf8(&head[9..12]).unwrap().parse().unwrap()
    }

    #[tokio::test]
    async fn a_local_socket_is_opened_only_by_the_app_or_a_program() {
        let app = served("socket-origin").await;
        let port = app.port;
        let own = format!("http://127.0.0.1:{port}");
        let named = format!("http://localhost:{port}");
        assert_eq!(upgrade_status(port, &[]).await, 101);
        assert_eq!(upgrade_status(port, &[&own]).await, 101);
        assert_eq!(upgrade_status(port, &[&named]).await, 101);
        let other_port = format!("http://127.0.0.1:{}", port.wrapping_add(1));
        for origins in [
            &["https://evil.example"][..],
            &["null"],
            &[&other_port],
            &["https://127.0.0.1"],
            &[&own, "https://evil.example"],
            &[&own, &own],
        ] {
            assert_eq!(upgrade_status(port, origins).await, 403, "{origins:?}");
        }
    }

    /// The status of a GET of `/healthz` asking for `host`, over `io`.
    #[cfg(unix)]
    async fn healthz_status<S>(mut io: S, host: &str) -> u16
    where
        S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let request = format!("GET /healthz HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
        io.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        io.read_to_string(&mut out).await.unwrap();
        out[9..12].parse().unwrap()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_cores_socket_answers_as_the_core_whatever_host_it_is_asked_for() {
        let app = served("unix").await;
        let path = app._dir.path().join("core.sock");
        let task = serve_unix(app.app.clone(), tokio::net::UnixListener::bind(&path).unwrap());
        let tcp = || tokio::net::TcpStream::connect(("127.0.0.1", app.port));
        let unix = || tokio::net::UnixStream::connect(&path);
        let own = format!("127.0.0.1:{}", app.port);
        // Over TCP only the core's own name is answered, against DNS rebinding.
        assert_eq!(healthz_status(tcp().await.unwrap(), &own).await, 200);
        assert_eq!(healthz_status(tcp().await.unwrap(), "127.0.0.1:1").await, 403);
        // No browser reaches the socket: a krnld paired at an older port is answered as this core.
        for host in [own.as_str(), "127.0.0.1:1", "evil.example"] {
            assert_eq!(healthz_status(unix().await.unwrap(), host).await, 200, "{host}");
        }
        // It stops with the core.
        app.app.begin_shutdown();
        tokio::time::timeout(std::time::Duration::from_secs(10), task).await.unwrap().unwrap();
    }

    #[cfg(not(feature = "test-identities"))]
    #[tokio::test]
    async fn this_build_refuses_a_request_naming_anyone_on_every_route() {
        let app = served("routes-one").await;
        assert_eq!(status_of(&app, "/api/realtime-token", &[]).await, 200);
        for path in ["/api/rpc", "/api/realtime-token", "/api/health", "/realtime/v1/api/broadcast"] {
            for person in [&["bea"][..], &[""], &["me"], &["bea", "cal"]] {
                assert_eq!(status_of(&app, path, person).await, 400, "{path} {person:?}");
            }
        }
        for (method, path) in [("GET", "/api/health"), ("HEAD", "/api/health"), ("HEAD", "/api/rpc")] {
            assert_eq!(send(&app, method, path, &["bea"]).await.0, 400, "{method} {path}");
        }
    }

    #[cfg(feature = "test-identities")]
    #[tokio::test]
    async fn a_realtime_pass_is_for_the_person_named() {
        // Bea has not signed in: she gets no pass, and in particular not the app's own person's.
        let app = served("routes-people").await;
        assert_eq!(status_of(&app, "/api/realtime-token", &[]).await, 200);
        assert_eq!(status_of(&app, "/api/realtime-token", &["bea"]).await, 401);
        assert_eq!(status_of(&app, "/api/realtime-token", &[""]).await, 400);
        assert_eq!(status_of(&app, "/api/rpc", &["bea"]).await, 200);
        // Once she has, her pass is hers: her user, and her workspace only.
        let (bea, ws) = app
            .app
            .store
            .write(|w| {
                let bea = w.insert(
                    krnl_core::Table::Users,
                    functions::fields(json!({ "tokenIdentifier": "test|bea", "name": "Bea" })),
                )?;
                krnl_store::sign_in::bind(w, "test|bea", &bea, krnl_store::sign_in::Via::Ensure)?;
                let ws = w.insert(
                    krnl_core::Table::Workspaces,
                    functions::fields(json!({ "name": "Bea's", "color": "#000", "createdBy": bea })),
                )?;
                w.insert(
                    krnl_core::Table::Members,
                    functions::fields(
                        json!({ "workspaceId": ws, "kind": "human", "userId": bea, "name": "Bea", "role": "owner" }),
                    ),
                )?;
                Ok((bea, ws))
            })
            .unwrap();
        let (status, body) = send(&app, "POST", "/api/realtime-token", &["bea"]).await;
        assert_eq!(status, 200);
        let pass: Value = serde_json::from_str(&body).unwrap();
        let claims = realtime::verify(&app.app.secrets.realtime, pass["pass"]["token"].as_str().unwrap()).unwrap();
        assert_eq!(claims.user.as_deref(), Some(bea.as_str()));
        assert_eq!(claims.workspaces.into_keys().collect::<Vec<_>>(), vec![ws]);
    }

    #[cfg(feature = "test-identities")]
    #[test]
    fn each_person_named_is_a_person_of_their_own() {
        let (_app_dir, app) = app("people");
        let bea = caller(&app, &naming("bea")).unwrap();
        assert_eq!((bea.token_identifier.as_str(), bea.name.as_str(), bea.email.as_str()), ("test|bea", "Bea", ""));
        assert_ne!(caller(&app, &naming("cal")).unwrap().token_identifier, bea.token_identifier);
    }
}
