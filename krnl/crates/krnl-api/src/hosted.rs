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
//! the file first.
//!
//! While fenced, a request that may write is refused before its body is read, unless it is signed in: an
//! `/api/rpc` body is read (32 MiB at most) only for a signed-in caller, to see whether it only asks.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use krnl_store::rusqlite::Connection;
use serde_json::{json, Value};

use crate::{json_answer, App};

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

/// The caller a trusted proxy names: the last address of `X-Forwarded-For` (the one the proxy itself
/// added; any before it were sent by the caller and prove nothing), else `X-Real-IP`.
pub(crate) fn forwarded_ip(headers: &HeaderMap) -> Option<std::net::IpAddr> {
    let forwarded = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .rfind(|v| !v.is_empty());
    let real = || headers.get("x-real-ip").and_then(|v| v.to_str().ok()).map(str::trim);
    let text = forwarded.or_else(real)?;
    text.parse::<std::net::IpAddr>()
        .ok()
        .or_else(|| text.parse::<std::net::SocketAddr>().ok().map(|a| a.ip()))
        .or_else(|| text.trim_start_matches('[').split(']').next().and_then(|t| t.parse().ok()))
}

/// With `--trust-proxy`, a request from a loopback peer (the proxy on this machine) carries the address
/// the proxy names as its caller's, so every per-address limit (realtime sockets, rpc, pairing) counts
/// each caller on their own instead of all of them as the proxy. Any other peer is taken as it is.
pub(crate) async fn forwarded_client(State(app): State<Arc<App>>, mut req: Request, next: Next) -> Response {
    use axum::extract::ConnectInfo;
    if app.trust_proxy.load(Ordering::SeqCst) {
        let peer = req.extensions().get::<ConnectInfo<std::net::SocketAddr>>().map(|c| c.0);
        if let Some(peer) = peer.filter(|p| p.ip().is_loopback()) {
            if let Some(ip) = forwarded_ip(req.headers()) {
                req.extensions_mut().insert(ConnectInfo(std::net::SocketAddr::new(ip, peer.port())));
            }
        }
    }
    next.run(req).await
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
    transition: Mutex<()>,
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
fn persist_fence(path: &std::path::Path) -> Result<()> {
    use std::io::Write as _;
    let tmp = crate::snapshot::private_file(path, "fence")?;
    let written = (|| {
        let mut f = std::fs::OpenOptions::new().write(true).open(&tmp)?;
        let at = jiff::Timestamp::now().to_string();
        f.write_all(json!({ "readOnly": true, "at": at }).to_string().as_bytes())?;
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
    written.with_context(|| format!("keeping the fence in {}", path.display()))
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

fn maintenance_connection(path: &PathBuf, key: &[u8; 32]) -> Result<Connection> {
    let conn = Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
    conn.execute_batch(&format!("pragma key = \"x'{}'\";", hex::encode(key)))?;
    conn.query_row("select count(*) from sqlite_master", [], |r| r.get::<_, i64>(0))
        .context("the database key does not open this file")?;
    conn.execute_batch("pragma busy_timeout = 10000;")?;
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
        let fenced = path.exists();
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
        let conn = maintenance_connection(&self.store.path().to_owned(), key)?;
        let done = checkpoint_on(&conn)?;
        anyhow::ensure!(!done.busy, "the WAL could not be folded in for the fence: the database is busy");
        conn.execute_batch("begin immediate").context("taking the database's write lock")?;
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
        Ok(Some(checkpoint_on(&maintenance_connection(&self.store.path().to_owned(), key)?)?))
    }

    /// Put the fence up or take it down. Blocks: putting it up waits for a write in progress. The fence
    /// is kept on disk before it is said to be up, and removed from disk before it comes down.
    pub fn set_read_only(&self, on: bool) -> Result<Option<Checkpoint>> {
        let _transition = self.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
        let state = self.fence.state.get().cloned().unwrap_or_else(|| fence_path(self.store.path()));
        if !on {
            let mut held = self.fence.held.lock().unwrap_or_else(|e| e.into_inner());
            clear_fence(&state)?;
            if let Some(conn) = held.take() {
                conn.execute_batch("rollback").ok();
            }
            self.fence.on.store(false, Ordering::SeqCst);
            self.scheduler.wake.notify_one();
            self.offload_wake.notify_one();
            tracing::info!("[fence] the workspace takes writes again");
            return Ok(None);
        }
        persist_fence(&state)?;
        self.fence.on.store(true, Ordering::SeqCst);
        self.hold_fence()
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

fn fenced() -> Response {
    json_answer(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({
            "error": "workspace_fenced",
            "code": "workspace_fenced",
            "status": "error",
            "errorMessage": "This workspace is read-only while it moves to another server. Try again in a moment.",
        }),
    )
}

/// The routes a fenced core still answers whatever their method: none of them writes to the database.
const FENCED_ALLOWED: [&str; 8] = [
    ADMIN_FENCE,
    "/api/realtime-token",
    "/api/health",
    "/healthz",
    crate::remote_auth::session::SIGN_IN,
    crate::remote_auth::session::SESSION,
    crate::remote_auth::session::TOKEN,
    crate::remote_auth::session::SIGN_OUT,
];
pub(crate) const ADMIN_FENCE: &str = "/api/admin/fence";
/// The most of an `/api/rpc` body a fenced core reads to see whether it only asks.
const RPC_BODY_LIMIT: usize = 32 * 1024 * 1024;

/// While fenced: a request that may write is refused, except an `/api/rpc` batch of queries only.
pub(crate) async fn fence(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    if !app.read_only() || matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS) {
        return next.run(req).await;
    }
    let path = req.uri().path().trim_end_matches('/').to_owned();
    // A rewritten route (`__path`) is not looked into: refused.
    let rewritten = req.uri().query().is_some_and(|q| q.contains("__path"));
    if rewritten {
        return fenced();
    }
    if FENCED_ALLOWED.contains(&path.as_str()) {
        return next.run(req).await;
    }
    if path == "/api/rpc" {
        // Only a signed-in caller's body is read at all; anyone else is refused before it is buffered.
        if !crate::signed_in(&app, req.headers()) {
            return fenced();
        }
        let declared = req
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<usize>().ok());
        if declared.is_some_and(|n| n > RPC_BODY_LIMIT) {
            return fenced();
        }
        let (parts, body) = req.into_parts();
        let Ok(bytes) = axum::body::to_bytes(body, RPC_BODY_LIMIT).await else { return fenced() };
        let calls: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        let only_queries =
            calls["calls"].as_array().is_some_and(|calls| calls.iter().all(|c| c["kind"].as_str() == Some("query")));
        if !only_queries {
            return fenced();
        }
        return next.run(Request::from_parts(parts, Body::from(bytes))).await;
    }
    fenced()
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
    let worker = app.clone();
    match tokio::task::spawn_blocking(move || worker.set_read_only(on)).await {
        Ok(Ok(done)) => json_answer(
            StatusCode::OK,
            json!({ "ok": true, "readOnly": app.read_only(), "checkpoint": done.map(|d| d.json()) }),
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
        app.set_trust_proxy(true);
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
