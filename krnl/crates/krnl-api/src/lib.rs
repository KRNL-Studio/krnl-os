//! KRNL OS's API on this device. It speaks the protocol the React UI already speaks to today's
//! TypeScript backend (`/api/rpc`, `/api/realtime-token`, the Phoenix websocket), so the UI runs on
//! it unchanged. It listens on 127.0.0.1 only, on a port picked at launch, and answers only a
//! caller holding the token made at launch, which the desktop window is given and nothing else is.

pub mod access;
#[cfg(test)]
mod agent_keys_tests;
mod attachments;
#[cfg(unix)]
mod devmode_handoff;
pub mod functions;
mod history_http;
pub mod live;
mod mcp_handoff;
pub mod native_auth;
pub mod outbound;
mod pair;
pub mod presence;
#[cfg(unix)]
pub mod public_ingress;
pub mod realtime;
pub mod rpc;
mod rpc_limit;
pub mod scheduler;
mod side_by_side;
pub mod storage;
pub mod sync_authority;
pub mod sync_control;
pub mod sync_host;

pub mod backup_host;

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

pub use rpc::Identity;

/// Whether this build serves people besides the one it was started for, each named by an
/// `x-krnl-person` header beside the launch token, as today's backend serves `Bearer dev:<letters>`.
/// Only for the side-by-side check: krnl-serve built with `--features test-identities`. The desktop
/// app never is: krnl-desktop fails to compile if it is on. Nothing at run time can turn it on.
pub const SERVES_TEST_PEOPLE: bool = cfg!(feature = "test-identities");

const PERSON: &str = "x-krnl-person";

const ONE_PERSON: &str =
    "This core serves one person: build krnl-serve with --features test-identities to sign others in";

/// Who a request is from: the person the app was started for, or (in a build that serves test
/// people) the one its `x-krnl-person` header names, by lower-case letters as today's backend takes
/// them. None for a header this build cannot honour, so no request is answered as the wrong person.
fn caller(app: &App, headers: &HeaderMap) -> Option<Identity> {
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
}

pub struct App {
    pub store: sync_host::AppStore,
    pub secrets: Secrets,
    pub topics: live::Topics,
    pub hub: live::Hub,
    pub presence: presence::Presence,
    /// The bearer token the UI must send. Made at launch, held in memory only.
    pub token: String,
    pub identity: Identity,
    /// The built UI (hub/dist-desktop), if this core serves it.
    pub ui: Option<PathBuf>,
    #[cfg(unix)]
    pub(crate) public_forms: std::sync::Mutex<Option<std::sync::Weak<public_ingress::Profile>>>,
    #[cfg(unix)]
    pub(crate) devmode_signing: Option<functions::devmode::pass::DevmodeKeys>,
    /// The port, once bound: requests for any other host are refused.
    pub port: std::sync::OnceLock<u16>,
    /// When the program started, for the first-answer timing in the log.
    pub started: std::time::Instant,
    /// What error reports keep between calls (`functions::client_errors`).
    pub(crate) errors: functions::client_errors::Reporting,
    /// Each caller's calls this minute (`rpc_limit`).
    pub(crate) rpc_limit: rpc_limit::RpcLimit,
    /// Runs the functions scheduled for later (`scheduler`).
    pub(crate) scheduler: scheduler::Scheduler,
    /// Every stored file's size, read at most every 30 seconds, for the storage ceiling (`storage`).
    pub(crate) stored_total: storage::StoredTotal,
    /// Fresh OS authentication belongs only to this running native profile.
    native_auth: native_auth::NativeAuth,
    github_desktop: bool,
    github_device: Option<functions::github_device::Device>,
    /// The network and the configuration other services need (`outbound`): a route table in tests.
    pub outbound: outbound::Outbound,
    /// Where MCP's address comes from (D7): the process environment, or the address the app was given
    /// (`set_mcp_origin`). Never a request's `Host`.
    pub(crate) mcp: functions::mcp_config::Config,
    /// The MCP connection request a browser handed to the app's window (`mcp_handoff`), and the shell's way
    /// to show it there.
    pub(crate) mcp_handoff: mcp_handoff::Handoff,
    pub(crate) sync: sync_host::Slot,
    #[cfg(any(test, feature = "test-identities"))]
    test_sync: std::sync::Mutex<Option<Arc<sync_host::SyncHost>>>,
}

impl App {
    pub fn new(store: Store, identity: Identity, ui: Option<PathBuf>) -> Self {
        #[cfg(feature = "test-identities")]
        if std::env::var_os("KRNL_TEST_SYNC_PROFILE").is_some_and(|value| value == "1") {
            let (dir, root) = sync_host::testing::profile_root(&store).expect("open test sync root");
            return Self::with_sync(store, identity, ui, &dir, root).expect("open test sync profile");
        }
        Self::with_store(sync_host::AppStore::standalone(store), identity, ui)
    }

    /// Build the App for an explicitly opted-in sync profile. The shell owns the opened
    /// Store and transfers it here, so API writes and sync share one lock and one clock.
    pub fn with_sync(
        store: Store,
        identity: Identity,
        ui: Option<PathBuf>,
        dir: &Path,
        root: krnl_identity::DeviceRoot,
    ) -> anyhow::Result<Self> {
        #[cfg(unix)]
        let signing = functions::devmode::pass::device_keys(&root.to_bytes());
        let profile = krnl_sync::profile::Profile::open(dir, root, store)?;
        let app = Self::with_store(sync_host::AppStore::profile(Arc::new(profile), dir.to_owned()), identity, ui);
        #[cfg(unix)]
        let app = Self { devmode_signing: Some(signing), ..app };
        Ok(app)
    }

    fn with_store(store: sync_host::AppStore, identity: Identity, ui: Option<PathBuf>) -> Self {
        let secrets = Secrets::random();
        let mut token = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut token);
        App {
            store,
            topics: live::Topics::new(secrets.topic),
            secrets,
            hub: live::Hub::default(),
            presence: presence::Presence::new(),
            token: hex::encode(token),
            identity,
            ui,
            #[cfg(unix)]
            public_forms: Default::default(),
            #[cfg(unix)]
            devmode_signing: None,
            port: std::sync::OnceLock::new(),
            started: std::time::Instant::now(),
            errors: Default::default(),
            rpc_limit: Default::default(),
            scheduler: Default::default(),
            stored_total: Default::default(),
            native_auth: Default::default(),
            github_desktop: false,
            github_device: None,
            outbound: Default::default(),
            mcp: Default::default(),
            mcp_handoff: Default::default(),
            sync: Default::default(),
            #[cfg(any(test, feature = "test-identities"))]
            test_sync: Default::default(),
        }
    }

    /// The address MCP clients reach this core at (D7): the issuer and audience every OAuth connection is
    /// bound to, and the address pairing hands out. The desktop gives its loopback address,
    /// `http://127.0.0.1:<port>`, as `ATLAS_MCP_DEV_ORIGIN` names a development origin on main; a core never
    /// given one reads `ATLAS_PUBLIC_URL` and `ATLAS_MCP_DEV_ORIGIN` from its environment, as main does, and
    /// with neither answers 503 on the MCP paths. Connections made at one address end if it changes.
    pub fn set_mcp_origin(&self, origin: &str) {
        self.mcp.serve_at(origin);
    }

    /// Install a trusted OS verifier before sharing or serving this App. Headless Apps have none.
    /// This Rust-only boundary clears proof; no request or runtime setting can install a verifier.
    pub fn install_native_verifier(&mut self, verifier: impl native_auth::Verifier + 'static) {
        self.native_auth = native_auth::NativeAuth::with_verifier(verifier);
    }

    /// Enable native GitHub sign-in for this locked local profile. Only the desktop shell calls this.
    pub fn install_github_device(
        &mut self,
        public_client_id: Option<&str>,
        entry: krnl_keys::GitHubEntry,
        open_browser: fn(&'static str) -> bool,
    ) {
        self.github_desktop = true;
        self.github_device =
            public_client_id.and_then(|id| functions::github_device::Device::new(id, entry, open_browser));
    }

    /// Install the shell's way to show one of this core's pages, named by its relative URL, in the app's
    /// window, brought to the front; false when it cannot open the page. Install before sharing or serving this
    /// App. An MCP connection request a browser opens is shown there (`mcp_handoff`); with none installed,
    /// as in a core started by hand, the browser is told to open the request in the app.
    pub fn install_window_opener<F: std::future::Future<Output = bool> + Send + 'static>(
        &mut self,
        opener: impl Fn(String) -> F + Send + Sync + 'static,
    ) {
        self.mcp_handoff.install(opener);
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ")
}

fn authorized(app: &App, headers: &HeaderMap) -> bool {
    bearer(headers).is_some_and(|t| bool::from(subtle::ConstantTimeEq::ct_eq(t.as_bytes(), app.token.as_bytes())))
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
    let check = tokio::task::spawn_blocking(move || {
        app.store.read(|r| Ok(r.conn().query_row("select 1", [], |row| row.get::<_, i64>(0))?))
    });
    if !matches!(tokio::time::timeout(std::time::Duration::from_secs(3), check).await, Ok(Ok(Ok(1)))) {
        tracing::error!("[health] database check failed");
        return json_answer(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({"ok":false,"database":"unreachable","commit":commit}),
        );
    }
    let mut value = json!({"ok":true,"database":"ok","ms":started.elapsed().as_millis(),"commit":commit});
    if deep {
        value["config"] = json!([]);
    }
    if SERVES_TEST_PEOPLE {
        value["people"] = json!(true);
    }
    json_answer(StatusCode::OK, value)
}

/// A request naming a person this build cannot answer as.
fn no_such_person() -> Response {
    let why = if SERVES_TEST_PEOPLE { "x-krnl-person takes 1 to 20 lower-case letters" } else { ONE_PERSON };
    json_answer(StatusCode::BAD_REQUEST, json!({ "status": "error", "errorMessage": why }))
}

async fn rpc(
    State(app): State<Arc<App>>,
    // Set when the core is served with its callers' addresses (`serve`); a router built without them has none.
    peer: Option<axum::Extension<axum::extract::ConnectInfo<std::net::SocketAddr>>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    // Refused before anything runs, so the client knows no write in the batch happened. A signed-in
    // caller is counted by their account, anyone else by network address. TS: hub/server/handler.ts:383-388
    let limited = |who: Option<&str>, body: &Value| {
        let calls = rpc::calls_of(body).len().max(1);
        let ip = pair::client_address(peer.as_ref().map(|p| p.0 .0));
        let caller = rpc_limit::rpc_caller(who, ip.as_deref());
        let wait = app.rpc_limit.take(&caller, calls as u64, functions::now_ms(), app.rpc_limit.limit()).err()?;
        let refused = json!({ "status": "error", "errorMessage": rpc_limit::TOO_MANY, "code": "rate_limited" });
        let mut answer = json_answer(StatusCode::TOO_MANY_REQUESTS, json!({ "results": vec![refused; calls] }));
        answer.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from(wait));
        Some(answer)
    };
    if !authorized(&app, &headers) {
        // With no sign-in at all, the agent kit's live queries may still run: they sign in with the
        // device key in their arguments (rpc.rs handle_keyed). A sign-in that is wrong is refused
        // whole, as today's backend refuses one it cannot verify. TS: hub/server/handler.ts:374-407
        if functions::bearer_token(&headers).is_none() {
            let body: Value = serde_json::from_slice(&body).unwrap_or(json!({ "calls": [] }));
            if rpc::asks_agent_live(&body) {
                if let Some(refused) = limited(None, &body) {
                    return refused;
                }
                return match tokio::spawn(rpc::handle_keyed(app.clone(), body)).await {
                    Ok(answer) => json_answer(StatusCode::OK, answer),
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
    // Its own task, so a window that closes mid-write still has the write announced to the others.
    let answer = match tokio::spawn(sync_host::dispatch_rpc(app.clone(), caller, body)).await {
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
        let result = &answer["results"][i];
        (result["status"] == "success").then(|| result["value"].as_str()).flatten()
    });
    let cookie = setup.and_then(|url| functions::github_http::setup_cookie(&app, url));
    let mut response = json_answer(StatusCode::OK, answer);
    if let Some(cookie) = cookie {
        response.headers_mut().append(header::SET_COOKIE, cookie);
    }
    response
}

/// A pass to listen on the realtime socket: for the person this app is for, or for an agent key (the
/// agent kit's device key, or a workspace API key), when it is sent in place of the launch token. It
/// names the workspaces the caller is a current member of, or the key's one workspace and no user.
/// TS: hub/server/handler.ts:449-462
async fn realtime_token(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    enum Who {
        Person(Identity),
        Key(String),
    }
    let who = if authorized(&app, &headers) {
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
    let found = tokio::task::spawn_blocking(move || {
        a.store.read(|r| {
            let access = match &who {
                Who::Person(person) => rpc::topic_access(&rpc::Ctx::new(&a, person), r),
                Who::Key(key) => rpc::agent_topic_access(r, key),
            };
            access.map_err(|e| anyhow::anyhow!("{e}"))
        })
    })
    .await;
    match found {
        Ok(Ok(Some(access))) => json_answer(
            StatusCode::OK,
            realtime::pass(&app.secrets.realtime, access.user.as_deref(), &access.workspace_ids()),
        ),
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
async fn config(headers: HeaderMap) -> Response {
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    json_answer(StatusCode::OK, json!({ "realtime": { "url": format!("http://{host}"), "key": "local" } }))
}

/// The realtime socket. A pass, not the launch token, says what it may hear, so an agent kit with a
/// pass for its key's workspace (`realtime_token`) listens here as the UI does.
async fn websocket(State(app): State<Arc<App>>, RawQuery(query): RawQuery, ws: WebSocketUpgrade) -> Response {
    let vsn = realtime::Vsn::of_query(query.as_deref());
    ws.on_upgrade(move |socket| realtime::socket(app, socket, vsn))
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
fn security_headers(port: u16) -> Vec<(header::HeaderName, String)> {
    let csp = [
        "default-src 'self'".to_string(),
        "script-src 'self'".into(),
        "style-src 'self' 'unsafe-inline'".into(),
        "img-src 'self' data: blob: https:".into(),
        "font-src 'self' data:".into(),
        format!("connect-src 'self' ws://127.0.0.1:{port} ws://localhost:{port}"),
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
    } else if pinned {
        return missing_asset(req.method());
    } else {
        (root.join("index.html"), false)
    };
    let Ok(bytes) = tokio::fs::read(&file).await else {
        return if pinned { missing_asset(req.method()) } else { StatusCode::NOT_FOUND.into_response() };
    };
    let mut res = Response::new(Body::from(bytes));
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type(&file)));
    h.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static(if immutable { "public, max-age=31536000, immutable" } else { "no-store" }),
    );
    for (k, v) in security_headers(app.port.get().copied().unwrap_or(0)) {
        if let Ok(v) = HeaderValue::from_str(&v) {
            h.insert(k, v);
        }
    }
    if file.extension().is_some_and(|e| e == "html") {
        // Tells the UI's first script there is a session, so `/` opens the app, not the landing page.
        h.insert(header::SET_COOKIE, HeaderValue::from_static("krnl_signed_in=1; Path=/; SameSite=Strict"));
    }
    res
}

/// Only this machine, by this port's own name: a web page that rebinds a name to 127.0.0.1 still
/// sends its own name as the host and is refused.
async fn local_only(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    let port = app.port.get().copied().unwrap_or(0);
    let host = req.headers().get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or_default();
    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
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
}

// TS: hub/server/handler.ts:245-251,308. The parsed pathname or the rewrite selects the route.
// Setting URL.pathname then normalizes the path again for the protocol handler's endpoint lookup.
async fn normalize_api_path(State(app): State<Arc<App>>, mut req: Request, next: Next) -> Response {
    let EffectivePath { mut url, route } =
        req.extensions_mut().remove().unwrap_or_else(|| EffectivePath::of(req.uri()));
    let raw = req.uri().path();
    let path = route.as_str();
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
    if ![path, raw, url.path()].into_iter().any(needs_normalized_path) {
        return next.run(req).await;
    }

    if path != url.path() {
        let path = path.to_owned();
        url.set_path(&path);
    }
    let path = url.path();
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
        .route("/api/health", axum::routing::any(health))
        .route("/realtime/v1/websocket", any(websocket))
        .route("/realtime/v1/api/broadcast", post(rest_broadcast))
        .merge(functions::agent_router())
        .merge(functions::form_router())
        .merge(functions::devmode_router())
        .merge(history_http::router())
        .merge(pair::router())
        .merge(mcp_handoff::router())
        .merge(side_by_side::router())
        .merge(functions::whats_true::events::router())
        .merge(functions::github_http::router())
        .fallback(static_ui);
    #[cfg(feature = "test-identities")]
    {
        routes = routes.merge(sync_host::testing::router());
    }
    if app.github_desktop {
        routes = routes.route(functions::github_device::PATH, post(functions::github_device::handle));
    }
    Router::new()
        .fallback_service(routes.with_state(app.clone()))
        .layer(middleware::from_fn_with_state(app.clone(), normalize_api_path))
        .layer(middleware::from_fn_with_state(app, local_only))
        .layer(middleware::from_fn(request_id))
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

/// `serve` on a listener already bound. Runs inside the core's async runtime.
pub fn serve_on(
    app: Arc<App>,
    listener: tokio::net::TcpListener,
) -> anyhow::Result<(u16, tokio::task::JoinHandle<()>)> {
    let port = listener.local_addr()?.port();
    app.port.set(port).ok();
    scheduler::start(&app);
    let router = router(app);
    let task = tokio::spawn(async move {
        // Each request carries its caller's address, for the per-client limits (POST /api/pair).
        let router = router.into_make_service_with_connect_info::<std::net::SocketAddr>();
        if let Err(e) = axum::serve(listener, router).await {
            tracing::error!("server stopped: {e}");
        }
    });
    Ok((port, task))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(name: &str) -> App {
        let dir = std::env::temp_dir().join(format!("krnl-caller-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open(&dir.join("krnl.db"), &[3u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|me".into(), name: "Me".into(), email: "me@example.com".into() };
        App::new(store, me, None)
    }

    fn naming(person: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(PERSON, HeaderValue::from_str(person).unwrap());
        h
    }

    #[test]
    fn a_request_naming_no_one_is_from_the_apps_own_person() {
        let app = app("own");
        assert_eq!(caller(&app, &HeaderMap::new()).unwrap().token_identifier, "local|me");
    }

    #[test]
    fn a_person_who_is_not_letters_is_answered_as_no_one() {
        let app = app("letters");
        for bad in ["", "Bea", "bea1", "b ea", "abcdefghijklmnopqrstu"] {
            assert!(caller(&app, &naming(bad)).is_none(), "{bad:?}");
        }
    }

    #[cfg(not(feature = "test-identities"))]
    #[test]
    fn this_build_answers_no_one_else() {
        assert!(caller(&app("one"), &naming("bea")).is_none());
    }

    /// An app being served, whose own person has signed in, so it has a realtime pass to give. It
    /// keeps the port it was first served on as its own, so it is served once.
    struct Served {
        app: Arc<App>,
        port: u16,
        task: tokio::task::JoinHandle<()>,
    }

    impl Drop for Served {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn served(name: &str) -> Served {
        let app = Arc::new(app(name));
        let me = functions::fields(json!({ "tokenIdentifier": "local|me", "name": "Me" }));
        app.store
            .write(|w| {
                let user = w.insert(krnl_core::Table::Users, me)?;
                krnl_store::sign_in::bind(w, "local|me", &user, krnl_store::sign_in::Via::Ensure)
            })
            .unwrap();
        let (port, task) = serve(app.clone(), 0).await.unwrap();
        Served { app, port, task }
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

    async fn status_of(served: &Served, path: &str, person: &[&str]) -> u16 {
        send(served, "POST", path, person).await.0
    }

    // TS: hub/server/handler-platform.test.ts:43-57. Each caller is limited before anything runs.
    #[tokio::test]
    async fn rpc_limits_each_caller_before_running_anything() {
        let served = served("rpc-limit").await;
        served.app.rpc_limit.ceiling.set(2).unwrap();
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

        let mut with_ui = app("routes-overlay");
        let ui = std::env::temp_dir().join(format!("krnl-caller-{}-routes-overlay", std::process::id()));
        std::fs::write(ui.join("index.html"), "App shell").unwrap();
        with_ui.ui = Some(ui);
        for app in [with_ui, app("routes-overlay-headless")] {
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

    // TS: hub/server/handler-platform.test.ts:109,168 (health and the deep check).
    #[tokio::test]
    async fn health_reports_store_reachability_and_requires_the_cron_secret_for_deep_checks() {
        use axum::body::Body;
        use tower::ServiceExt;

        let app = Arc::new(app("routes-health"));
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
        let app = Arc::new(app("rewritten-request-id"));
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

    #[tokio::test]
    async fn unauthenticated_deep_health_is_forbidden() {
        use tower::ServiceExt;
        let routes = router(Arc::new(app("deep-health")));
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
        let ui = std::env::temp_dir().join(format!("krnl-overlay-test-{}", std::process::id()));
        std::fs::create_dir_all(&ui).unwrap();
        std::fs::write(ui.join("index.html"), "App shell").unwrap();
        let mut app = app("missing-overlay");
        app.ui = Some(ui.clone());
        let req = Request::builder().uri("/devmode/v/missing/overlay.js").body(Body::empty()).unwrap();
        let response = static_ui(State(Arc::new(app)), req).await;
        std::fs::remove_dir_all(ui).unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        let body = axum::body::to_bytes(response.into_body(), 1024).await.unwrap();
        assert_eq!(&body[..], b"Not found");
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
        let app = app("people");
        let bea = caller(&app, &naming("bea")).unwrap();
        assert_eq!((bea.token_identifier.as_str(), bea.name.as_str(), bea.email.as_str()), ("test|bea", "Bea", ""));
        assert_ne!(caller(&app, &naming("cal")).unwrap().token_identifier, bea.token_identifier);
    }
}
