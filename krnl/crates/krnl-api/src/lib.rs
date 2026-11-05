//! KRNL OS's API on this device. It speaks the protocol the React UI already speaks to today's
//! TypeScript backend (`/api/rpc`, `/api/realtime-token`, the Phoenix websocket), so the UI runs on
//! it unchanged. It listens on 127.0.0.1 only, on a port picked at launch, and answers only a
//! caller holding the token made at launch, which the desktop window is given and nothing else is.

pub mod access;
pub mod functions;
pub mod live;
pub mod presence;
pub mod realtime;
pub mod rpc;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Request, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use krnl_store::Store;
use rand::RngCore;
use serde_json::{json, Value};

pub use rpc::Identity;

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
    /// The port, once bound: requests for any other host are refused.
    pub port: std::sync::OnceLock<u16>,
    /// When the program started, for the first-answer timing in the log.
    pub started: std::time::Instant,
}

impl App {
    pub fn new(store: Store, identity: Identity, ui: Option<PathBuf>) -> Self {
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
            port: std::sync::OnceLock::new(),
            started: std::time::Instant::now(),
        }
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

async fn rpc(State(app): State<Arc<App>>, headers: HeaderMap, body: axum::body::Bytes) -> Response {
    if !authorized(&app, &headers) {
        return json_answer(
            StatusCode::UNAUTHORIZED,
            json!({ "status": "error", "errorMessage": "Unauthenticated", "code": "unauthenticated" }),
        );
    }
    let body: Value = serde_json::from_slice(&body).unwrap_or(json!({ "calls": [] }));
    // Its own task, so a window that closes mid-write still has the write announced to the others.
    let answer = match tokio::spawn(rpc::handle(app.clone(), body)).await {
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
    json_answer(StatusCode::OK, answer)
}

async fn realtime_token(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if !authorized(&app, &headers) {
        return json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" }));
    }
    let a = app.clone();
    let found = tokio::task::spawn_blocking(move || {
        a.store.read(|r| {
            let ctx = rpc::Ctx::new(&a, &a.identity);
            let Some(user) = ctx.user(r).map_err(|e| anyhow::anyhow!("{e}"))? else { return Ok(None) };
            let viewer = functions::access::viewer_of(r, &user).map_err(|e| anyhow::anyhow!("{e}"))?;
            Ok(Some((viewer.user_id.clone(), viewer.memberships.keys().cloned().collect::<Vec<_>>())))
        })
    })
    .await;
    match found {
        Ok(Ok(Some((user, workspaces)))) => {
            json_answer(StatusCode::OK, realtime::pass(&app.secrets.realtime, &user, &workspaces))
        }
        Ok(Ok(None)) => json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" })),
        other => {
            tracing::error!("realtime pass: {other:?}");
            json_answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "server" }))
        }
    }
}

async fn websocket(State(app): State<Arc<App>>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |socket| realtime::socket(app, socket))
}

async fn rest_broadcast(State(app): State<Arc<App>>, headers: HeaderMap, body: axum::body::Bytes) -> Response {
    let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    realtime::rest_broadcast(&app, bearer(&headers), &body).into_response()
}

/// The headers today's site sends (hub/shared/securityHeaders.ts), with the websocket on this port
/// allowed in `connect-src` and no Supabase.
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
    vec![
        (header::CONTENT_SECURITY_POLICY, csp),
        (header::X_FRAME_OPTIONS, "SAMEORIGIN".into()),
        (header::REFERRER_POLICY, "strict-origin-when-cross-origin".into()),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".into()),
        (
            header::HeaderName::from_static("permissions-policy"),
            "accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), hid=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), usb=()".into(),
        ),
    ]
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

/// The UI: a file if there is one, a 404 for a missing asset (the UI reloads on it), and the app
/// shell for every other path, as client-side routes.
async fn static_ui(State(app): State<Arc<App>>, req: Request) -> Response {
    let Some(root) = &app.ui else { return (StatusCode::NOT_FOUND, "No UI").into_response() };
    let path = req.uri().path();
    if path.starts_with("/api/") {
        return (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")], "Not found").into_response();
    }
    let rel = path.trim_start_matches('/');
    // Plain names only: no `..`, no dot files, and nothing Windows reads as a drive or a separator.
    let safe = !rel.contains(['\\', ':'])
        && rel.split('/').all(|seg| !seg.starts_with('.'))
        && Path::new(rel).components().all(|c| matches!(c, std::path::Component::Normal(_)));
    let file = root.join(rel);
    let (file, immutable) = if safe && !rel.is_empty() && file.is_file() {
        (file, rel.starts_with("assets/"))
    } else if rel.starts_with("assets/") {
        return (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")], "Not found").into_response();
    } else {
        (root.join("index.html"), false)
    };
    let Ok(bytes) = tokio::fs::read(&file).await else { return StatusCode::NOT_FOUND.into_response() };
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
    if req.method() == Method::HEAD && req.uri().path().starts_with("/api/") {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    next.run(req).await
}

pub fn router(app: Arc<App>) -> Router {
    Router::new()
        .route("/api/rpc", post(rpc))
        .route("/api/realtime-token", post(realtime_token))
        // A crash a page's error boundary caught. The hosted app keeps these; here they go to the
        // log, where the person running the app can see them.
        .route(
            "/api/client-error",
            post(|body: String| async move {
                let end = body.char_indices().nth(800).map_or(body.len(), |(i, _)| i);
                tracing::warn!(target: "krnl::client", "{}", &body[..end]);
                StatusCode::NO_CONTENT
            }),
        )
        .route("/api/health", get(|| async { Json(json!({ "ok": true })) }))
        .route("/realtime/v1/websocket", any(websocket))
        .route("/realtime/v1/api/broadcast", post(rest_broadcast))
        .fallback(static_ui)
        .layer(middleware::from_fn_with_state(app.clone(), local_only))
        .with_state(app)
}

/// Listen on 127.0.0.1 (`port` 0 picks a free one) and serve until the task is dropped.
pub async fn serve(app: Arc<App>, port: u16) -> anyhow::Result<(u16, tokio::task::JoinHandle<()>)> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let port = listener.local_addr()?.port();
    app.port.set(port).ok();
    let router = router(app);
    let task = tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, router).await {
            tracing::error!("server stopped: {e}");
        }
    });
    Ok((port, task))
}
