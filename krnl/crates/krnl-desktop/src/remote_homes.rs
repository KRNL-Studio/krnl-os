//! Remote homes: the VPS and KRNL Cloud cores (`krnl-serve`) the person adds beside this machine's own in
//! the sidebar (hub/src/homes). The window's page is the local core's, and that core's Content-Security-Policy
//! lets it connect to its own origin only (krnl-api `security_headers`), so the page reaches a remote home
//! through the commands here instead: HTTP requests, the Realtime websocket, and a connection test.
//!
//! A home's bearer token is kept in the OS keychain (krnl-keys `RemoteHomeEntry`), in one record with the
//! address it was saved for, and it never goes back to the page. A request names the home by its `authRef`;
//! the address comes from the record, never from the page, and the token is added here. So a page script
//! that misbehaves can use a saved home but cannot read its token or send it to any other address. Paths are
//! limited to the ones the app asks a home for, redirects are not followed, and any `Authorization` or
//! `Cookie` header the page sends is dropped.
//!
//! The commands are granted only to the main windows on the core's loopback origin (`allow`), like the
//! appearance command (window_theme.rs), and every other app command stays refused (build.rs's app manifest).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, State};
use tokio::sync::{mpsc, Mutex as AsyncMutex};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use url::{Host, Url};

/// The commands the page may call, as build.rs's app manifest names them (a test keeps the two the same).
pub const COMMANDS: [&str; 9] = [
    "remote_home_save",
    "remote_home_forget",
    "remote_home_status",
    "remote_home_probe",
    "remote_home_fetch",
    "remote_home_socket_open",
    "remote_home_socket_next",
    "remote_home_socket_send",
    "remote_home_socket_close",
];

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Longer than a function may run (a minute), as the page's own client allows (hub/src/backend/client.ts).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
/// How long `remote_home_socket_next` waits for a message before answering with none.
const POLL_WAIT: Duration = Duration::from_secs(25);
const MAX_BODY: usize = 64 * 1024 * 1024;
const MAX_FRAME: usize = 4 * 1024 * 1024;
const MAX_SOCKETS: usize = 8;
const QUEUE: usize = 1024;

/// Request headers passed on from the page. Anything else, `Authorization` and `Cookie` included, is dropped.
const REQUEST_HEADERS: [&str; 6] =
    ["accept", "content-type", "range", "x-atlas-upload-key", "x-request-id", "if-none-match"];
const RESPONSE_HEADERS: [&str; 8] = [
    "content-type",
    "content-range",
    "content-disposition",
    "content-length",
    "retry-after",
    "x-request-id",
    "etag",
    "cache-control",
];

// ----- addresses, names and tokens -----

/// A remote home's origin: https, or http on this machine's loopback only, with no user info, path, query
/// or fragment. The same rules as the page's (hub/src/homes/endpoint.ts).
pub(crate) fn endpoint(text: &str) -> Result<Url, String> {
    let text = text.trim();
    let url = Url::parse(text).map_err(|_| "This is not a valid address.".to_owned())?;
    let loopback = match url.host() {
        Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip == std::net::Ipv4Addr::LOCALHOST,
        Some(Host::Ipv6(ip)) => ip == std::net::Ipv6Addr::LOCALHOST,
        None => return Err("The address has no host.".into()),
    };
    match url.scheme() {
        "https" => {}
        "http" if loopback => {}
        "http" => {
            return Err(
                "Use https:// for a remote server. Plain http:// is allowed only for 127.0.0.1, localhost or [::1]."
                    .into(),
            )
        }
        _ => return Err("Use an https:// address.".into()),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Leave the user name and password out of the address.".into());
    }
    if url.query().is_some() || url.fragment().is_some() || !url.path().trim_end_matches('/').is_empty() {
        return Err("Use the server's address only, with no path, query or fragment.".into());
    }
    Url::parse(&url.origin().ascii_serialization()).map_err(|_| "This is not a valid address.".into())
}

fn origin_of(url: &Url) -> String {
    url.origin().ascii_serialization()
}

fn check_auth_ref(auth_ref: &str) -> Result<(), String> {
    let ok = (8..=64).contains(&auth_ref.len())
        && auth_ref.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok {
        Ok(())
    } else {
        Err("This home's sign-in name is not valid.".into())
    }
}

/// RFC 6750 token characters, as krnl-api's static tokens are.
fn check_token(token: &str) -> Result<&str, String> {
    let token = token.trim();
    let body = token.trim_end_matches('=');
    let ok = (16..=4096).contains(&token.len())
        && !body.is_empty()
        && body.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~+/".contains(&b));
    if ok {
        Ok(token)
    } else {
        Err("This is not a bearer token KRNL OS can use.".into())
    }
}

/// The paths the app asks a home for (hub/src/homes/transport.ts `remotePath`): its API, its health and
/// Realtime's broadcast endpoint. Joined onto the origin, the result must stay on it.
pub(crate) fn api_url(origin: &Url, path: &str) -> Result<Url, String> {
    let refuse = || Err(format!("Not a path the app asks a home for: {path}"));
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') || path.contains('#') {
        return refuse();
    }
    let bare = path.split('?').next().unwrap_or_default();
    if bare.split('/').any(|part| part == "." || part == "..") {
        return refuse();
    }
    if !(bare.starts_with("/api/") || bare == "/healthz" || bare == "/realtime/v1/api/broadcast") {
        return refuse();
    }
    let url = origin.join(path).map_err(|_| format!("Not a path on this home: {path}"))?;
    if origin_of(&url) != origin_of(origin) {
        return refuse();
    }
    Ok(url)
}

fn socket_url(origin: &Url, path: &str) -> Result<Url, String> {
    let bare = path.split('?').next().unwrap_or_default();
    if bare != "/realtime/v1/websocket" || path.contains('#') {
        return Err("Not the home's Realtime address.".into());
    }
    let mut url = origin.join(path).map_err(|_| "Not the home's Realtime address.".to_owned())?;
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme).map_err(|_| "Not the home's Realtime address.".to_owned())?;
    Ok(url)
}

// ----- the keychain -----

/// One home's sign-in, as kept in the keychain: the token and the address it is for.
#[derive(Serialize, Deserialize)]
struct Record {
    endpoint: String,
    token: String,
}

/// Where records are kept: the OS keychain, or a stand-in in tests.
pub(crate) trait Keychain: Send + Sync {
    fn load(&self, auth_ref: &str) -> Result<Option<String>, String>;
    fn save(&self, auth_ref: &str, record: &str) -> Result<(), String>;
    fn remove(&self, auth_ref: &str) -> Result<(), String>;
}

struct OsKeychain {
    profile: String,
}

fn keychain_error(error: krnl_keys::KeychainEntryError) -> String {
    match error {
        krnl_keys::KeychainEntryError::Unavailable => {
            "The system keychain is not available, so the token cannot be kept.".into()
        }
        krnl_keys::KeychainEntryError::Refused => "The system keychain refused to keep the token.".into(),
    }
}

impl Keychain for OsKeychain {
    fn load(&self, auth_ref: &str) -> Result<Option<String>, String> {
        krnl_keys::RemoteHomeEntry::new(&self.profile, auth_ref).load().map_err(keychain_error)
    }
    fn save(&self, auth_ref: &str, record: &str) -> Result<(), String> {
        krnl_keys::RemoteHomeEntry::new(&self.profile, auth_ref).save(record).map_err(keychain_error)
    }
    fn remove(&self, auth_ref: &str) -> Result<(), String> {
        krnl_keys::RemoteHomeEntry::new(&self.profile, auth_ref).remove().map_err(keychain_error)
    }
}

// ----- what the page is told -----

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Status {
    saved: bool,
    endpoint: Option<String>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Probe {
    ok: bool,
    kind: Option<&'static str>,
    message: String,
}

impl Probe {
    fn ok(message: &str) -> Self {
        Probe { ok: true, kind: None, message: message.into() }
    }
    fn fail(kind: &'static str, message: impl Into<String>) -> Self {
        Probe { ok: false, kind: Some(kind), message: message.into() }
    }
}

#[derive(Serialize, Debug)]
pub struct Answer {
    status: u16,
    headers: Vec<(String, String)>,
    /// The body, base64.
    body: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    binary: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct Closed {
    code: u16,
    reason: String,
}

#[derive(Serialize, Debug, Default)]
pub struct Next {
    messages: Vec<Frame>,
    closed: Option<Closed>,
}

enum Event {
    Frame(Frame),
    Closed(Closed),
}

struct Socket {
    auth_ref: String,
    outgoing: mpsc::UnboundedSender<Message>,
    incoming: AsyncMutex<mpsc::Receiver<Event>>,
    task: tauri::async_runtime::JoinHandle<()>,
}

// ----- the state -----

pub struct RemoteHomes {
    keychain: Arc<dyn Keychain>,
    http: reqwest::Client,
    sockets: Mutex<HashMap<u64, Arc<Socket>>>,
    next_socket: AtomicU64,
}

/// The TLS a remote home is reached with: rustls on ring, trusting the system's roots, as krnld does.
fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

impl RemoteHomes {
    pub fn new(profile: &str) -> Self {
        Self::with_keychain(Arc::new(OsKeychain { profile: profile.to_owned() }))
    }

    pub(crate) fn with_keychain(keychain: Arc<dyn Keychain>) -> Self {
        install_crypto();
        let http = reqwest::Client::builder()
            .user_agent(concat!("krnl-desktop/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .build()
            .expect("the HTTP client builds with fixed settings");
        RemoteHomes { keychain, http, sockets: Mutex::new(HashMap::new()), next_socket: AtomicU64::new(1) }
    }

    async fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(Arc<dyn Keychain>) -> T + Send + 'static,
    ) -> Result<T, String> {
        let keychain = self.keychain.clone();
        tauri::async_runtime::spawn_blocking(move || work(keychain))
            .await
            .map_err(|_| "The keychain did not answer.".to_owned())
    }

    /// The saved record for `auth_ref`, its address checked again.
    async fn record(&self, auth_ref: &str) -> Result<(Url, String), String> {
        check_auth_ref(auth_ref)?;
        let key = auth_ref.to_owned();
        let raw = self.blocking(move |k| k.load(&key)).await??;
        let raw = raw.ok_or("This home has no token saved on this device.")?;
        let record: Record =
            serde_json::from_str(&raw).map_err(|_| "This home's saved sign-in is damaged. Add the token again.")?;
        Ok((endpoint(&record.endpoint)?, record.token))
    }

    pub async fn save(&self, auth_ref: &str, address: &str, token: &str) -> Result<(), String> {
        check_auth_ref(auth_ref)?;
        let origin = endpoint(address)?;
        let token = check_token(token)?;
        let record = serde_json::to_string(&Record { endpoint: origin_of(&origin), token: token.to_owned() })
            .map_err(|e| e.to_string())?;
        let key = auth_ref.to_owned();
        self.blocking(move |k| k.save(&key, &record)).await?
    }

    pub async fn forget(&self, auth_ref: &str) -> Result<(), String> {
        check_auth_ref(auth_ref)?;
        let open: Vec<u64> = {
            let sockets = self.sockets.lock().unwrap();
            sockets.iter().filter(|(_, s)| s.auth_ref == auth_ref).map(|(id, _)| *id).collect()
        };
        for id in open {
            self.socket_close(id);
        }
        let key = auth_ref.to_owned();
        self.blocking(move |k| k.remove(&key)).await?
    }

    pub async fn status(&self, auth_ref: &str) -> Result<Status, String> {
        match self.record(auth_ref).await {
            Ok((origin, _)) => Ok(Status { saved: true, endpoint: Some(origin_of(&origin)) }),
            Err(_) => Ok(Status { saved: false, endpoint: None }),
        }
    }

    /// Is there a KRNL OS core at `address`, and does it take the token (given, or saved for `auth_ref`)?
    pub async fn probe(&self, address: &str, token: Option<&str>, auth_ref: Option<&str>) -> Probe {
        let origin = match endpoint(address) {
            Ok(origin) => origin,
            Err(message) => return Probe::fail("invalid", message),
        };
        let token = match (token.map(str::trim).filter(|t| !t.is_empty()), auth_ref) {
            (Some(token), _) => match check_token(token) {
                Ok(token) => Some(token.to_owned()),
                Err(message) => return Probe::fail("auth", message),
            },
            (None, Some(auth_ref)) => match self.record(auth_ref).await {
                Ok((saved, token)) if origin_of(&saved) == origin_of(&origin) => Some(token),
                Ok(_) => return Probe::fail("auth", "The saved token belongs to another address."),
                Err(message) => return Probe::fail("auth", message),
            },
            (None, None) => None,
        };
        let health = origin.join("/healthz").expect("a fixed path joins");
        let answer = match self.http.get(health).timeout(PROBE_TIMEOUT).send().await {
            Ok(answer) => answer,
            Err(error) => return failure(&error),
        };
        if answer.status() == reqwest::StatusCode::SERVICE_UNAVAILABLE {
            return Probe::fail("starting", "The server is running but not ready yet. Try again in a moment.");
        }
        let is_json = answer.status().is_success()
            && answer
                .bytes()
                .await
                .ok()
                .is_some_and(|b| serde_json::from_slice::<serde_json::Value>(&b).is_ok_and(|v| v.is_object()));
        if !is_json {
            return Probe::fail("not-krnl", "Something answered at this address, but not a KRNL OS server.");
        }
        let Some(token) = token else { return Probe::ok("Connected. The server is up.") };
        let check = origin.join("/api/realtime-token").expect("a fixed path joins");
        match self.http.post(check).bearer_auth(token).timeout(PROBE_TIMEOUT).send().await {
            Ok(r)
                if r.status() == reqwest::StatusCode::UNAUTHORIZED || r.status() == reqwest::StatusCode::FORBIDDEN =>
            {
                Probe::fail("auth", "The server refused this token.")
            }
            Ok(r) if r.status().is_success() => Probe::ok("Connected. The server accepted this token."),
            Ok(r) => Probe::fail(
                "server",
                format!("The server answered {} when the token was checked.", r.status().as_u16()),
            ),
            Err(error) => failure(&error),
        }
    }

    /// One request to the home saved as `auth_ref`, signed with its token.
    pub async fn fetch(
        &self,
        auth_ref: &str,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<Answer, String> {
        let (origin, token) = self.record(auth_ref).await?;
        let url = api_url(&origin, path)?;
        let method = match method {
            "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" => {
                reqwest::Method::from_bytes(method.as_bytes()).expect("a known method")
            }
            other => return Err(format!("The method {other} is not sent to a home.")),
        };
        let mut request = self.http.request(method, url).bearer_auth(token);
        for (name, value) in headers {
            let name = name.to_ascii_lowercase();
            if REQUEST_HEADERS.contains(&name.as_str()) {
                request = request.header(name, value);
            }
        }
        if let Some(body) = body {
            let bytes = B64.decode(body).map_err(|_| "The request body was not readable.".to_owned())?;
            if bytes.len() > MAX_BODY {
                return Err("The request is too large to send.".into());
            }
            request = request.body(bytes);
        }
        let mut answer = request.send().await.map_err(|e| failure(&e).message)?;
        let status = answer.status().as_u16();
        let headers = answer
            .headers()
            .iter()
            .filter(|(name, _)| RESPONSE_HEADERS.contains(&name.as_str()))
            .filter_map(|(name, value)| value.to_str().ok().map(|v| (name.as_str().to_owned(), v.to_owned())))
            .collect();
        let mut bytes = Vec::new();
        while let Some(chunk) = answer.chunk().await.map_err(|e| failure(&e).message)? {
            if bytes.len() + chunk.len() > MAX_BODY {
                return Err("The answer was too large.".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(Answer { status, headers, body: B64.encode(bytes) })
    }

    pub async fn socket_open(&self, auth_ref: &str, path: &str) -> Result<u64, String> {
        let (origin, _) = self.record(auth_ref).await?;
        let url = socket_url(&origin, path)?;
        if self.sockets.lock().unwrap().len() >= MAX_SOCKETS {
            return Err("Too many connections to remote homes are open.".into());
        }
        let (stream, _) = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(url.as_str()))
            .await
            .map_err(|_| "The home's Realtime did not answer.".to_owned())?
            .map_err(|e| format!("Could not connect to the home's Realtime: {e}"))?;
        let (outgoing, mut to_send) = mpsc::unbounded_channel::<Message>();
        let (heard, incoming) = mpsc::channel::<Event>(QUEUE);
        let task = tauri::async_runtime::spawn(async move {
            let (mut sink, mut source) = stream.split();
            let closed = loop {
                tokio::select! {
                    out = to_send.recv() => match out {
                        Some(message) => {
                            let closing = matches!(message, Message::Close(_));
                            if sink.send(message).await.is_err() {
                                break Closed { code: 1006, reason: "Connection lost".into() };
                            }
                            if closing {
                                break Closed { code: 1000, reason: String::new() };
                            }
                        }
                        None => break Closed { code: 1000, reason: String::new() },
                    },
                    got = source.next() => {
                        let frame = match got {
                            Some(Ok(Message::Text(text))) => Frame { text: Some(text.to_string()), binary: None },
                            Some(Ok(Message::Binary(bytes))) => Frame { text: None, binary: Some(B64.encode(bytes)) },
                            Some(Ok(Message::Close(frame))) => {
                                break frame.map_or(Closed { code: 1005, reason: String::new() }, |f| Closed { code: u16::from(f.code), reason: f.reason.to_string() })
                            }
                            Some(Ok(_)) => continue,
                            Some(Err(_)) | None => break Closed { code: 1006, reason: "Connection lost".into() },
                        };
                        // A page that stops reading is cut off rather than left to grow the queue.
                        if heard.try_send(Event::Frame(frame)).is_err() {
                            let _ = sink.send(Message::Close(Some(CloseFrame { code: CloseCode::Policy, reason: "The app stopped reading".into() }))).await;
                            break Closed { code: 1008, reason: "The app stopped reading".into() };
                        }
                    }
                }
            };
            let _ = heard.send(Event::Closed(closed)).await;
        });
        let id = self.next_socket.fetch_add(1, Ordering::Relaxed);
        let socket = Socket { auth_ref: auth_ref.to_owned(), outgoing, incoming: AsyncMutex::new(incoming), task };
        self.sockets.lock().unwrap().insert(id, Arc::new(socket));
        Ok(id)
    }

    fn socket(&self, id: u64) -> Result<Arc<Socket>, String> {
        self.sockets.lock().unwrap().get(&id).cloned().ok_or_else(|| "This connection is closed.".to_owned())
    }

    /// What the socket heard since the last call: waits up to `POLL_WAIT` for the first message.
    pub async fn socket_next(&self, id: u64) -> Result<Next, String> {
        let socket = self.socket(id)?;
        let mut incoming = socket.incoming.lock().await;
        let mut next = Next::default();
        let take = |event: Event, next: &mut Next| match event {
            Event::Frame(frame) => next.messages.push(frame),
            Event::Closed(closed) => next.closed = Some(closed),
        };
        match tokio::time::timeout(POLL_WAIT, incoming.recv()).await {
            Err(_) => return Ok(next),
            Ok(None) => next.closed = Some(Closed { code: 1006, reason: "Connection lost".into() }),
            Ok(Some(event)) => take(event, &mut next),
        }
        while next.closed.is_none() && next.messages.len() < 256 {
            match incoming.try_recv() {
                Ok(event) => take(event, &mut next),
                Err(_) => break,
            }
        }
        if next.closed.is_some() {
            self.sockets.lock().unwrap().remove(&id);
        }
        Ok(next)
    }

    pub fn socket_send(&self, id: u64, text: Option<String>, binary: Option<String>) -> Result<(), String> {
        let socket = self.socket(id)?;
        let message = match (text, binary) {
            (Some(text), None) if text.len() <= MAX_FRAME => Message::Text(text.into()),
            (None, Some(binary)) => {
                let bytes = B64.decode(binary).map_err(|_| "The message was not readable.".to_owned())?;
                if bytes.len() > MAX_FRAME {
                    return Err("The message is too large.".into());
                }
                Message::Binary(bytes.into())
            }
            _ => return Err("Send text or bytes, one at a time, of at most 4 MiB.".into()),
        };
        socket.outgoing.send(message).map_err(|_| "This connection is closed.".to_owned())
    }

    pub fn socket_close(&self, id: u64) {
        let Some(socket) = self.sockets.lock().unwrap().remove(&id) else { return };
        // The task sends the close frame and ends; one stuck on a dead connection is stopped.
        let _ = socket.outgoing.send(Message::Close(None));
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            socket.task.abort();
        });
    }
}

/// What a failed request says to the person: unreachable, timed out, or a certificate that was refused.
fn failure(error: &reqwest::Error) -> Probe {
    let mut chain = String::new();
    let mut source: Option<&dyn std::error::Error> = Some(error);
    while let Some(e) = source {
        chain.push_str(&e.to_string().to_ascii_lowercase());
        chain.push(' ');
        source = e.source();
    }
    if error.is_timeout() {
        Probe::fail("timeout", "The server did not answer in time.")
    } else if chain.contains("certificate") || chain.contains("tls") || chain.contains("handshake") {
        Probe::fail("tls", "The server's TLS certificate was not accepted. Check that it is valid for this address.")
    } else if error.is_redirect() || error.status().is_some_and(|s| s.is_redirection()) {
        Probe::fail("server", "The server sent the request elsewhere. Use its final address.")
    } else {
        Probe::fail("unreachable", "Could not reach the server. Check the address and that krnl-serve is running.")
    }
}

// ----- the commands -----

#[tauri::command]
pub async fn remote_home_save(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    endpoint: String,
    token: String,
) -> Result<(), String> {
    homes.save(&auth_ref, &endpoint, &token).await
}

#[tauri::command]
pub async fn remote_home_forget(homes: State<'_, RemoteHomes>, auth_ref: String) -> Result<(), String> {
    homes.forget(&auth_ref).await
}

#[tauri::command]
pub async fn remote_home_status(homes: State<'_, RemoteHomes>, auth_ref: String) -> Result<Status, String> {
    homes.status(&auth_ref).await
}

#[tauri::command]
pub async fn remote_home_probe(
    homes: State<'_, RemoteHomes>,
    endpoint: String,
    token: Option<String>,
    auth_ref: Option<String>,
) -> Result<Probe, String> {
    Ok(homes.probe(&endpoint, token.as_deref(), auth_ref.as_deref()).await)
}

#[tauri::command]
pub async fn remote_home_fetch(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
) -> Result<Answer, String> {
    homes.fetch(&auth_ref, &method, &path, &headers, body.as_deref()).await
}

#[tauri::command]
pub async fn remote_home_socket_open(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    path: String,
) -> Result<u64, String> {
    homes.socket_open(&auth_ref, &path).await
}

#[tauri::command]
pub async fn remote_home_socket_next(homes: State<'_, RemoteHomes>, id: u64) -> Result<Next, String> {
    homes.socket_next(id).await
}

#[tauri::command]
pub async fn remote_home_socket_send(
    homes: State<'_, RemoteHomes>,
    id: u64,
    text: Option<String>,
    binary: Option<String>,
) -> Result<(), String> {
    homes.socket_send(id, text, binary)
}

#[tauri::command]
pub async fn remote_home_socket_close(homes: State<'_, RemoteHomes>, id: u64) -> Result<(), String> {
    homes.socket_close(id);
    Ok(())
}

fn capability(origin: &str) -> CapabilityBuilder {
    COMMANDS.iter().fold(
        CapabilityBuilder::new("remote-homes").local(false).remote(format!("{origin}/*")).window("main-*"),
        |cap, command| cap.permission(format!("allow-{}", command.replace('_', "-"))),
    )
}

/// Keep the remote homes' state, and grant their commands to the main windows on this launch's loopback origin.
pub fn install(app: &AppHandle, profile: &str, origin: &str) -> tauri::Result<()> {
    app.manage(RemoteHomes::new(profile));
    app.add_capability(capability(origin))
}

#[cfg(test)]
mod tests;
