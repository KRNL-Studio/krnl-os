//! Remote homes: the VPS and KRNL Cloud cores (`krnl-serve`) the person adds beside this machine's own in
//! the sidebar (hub/src/homes). The window's page is the local core's, and that core's Content-Security-Policy
//! lets it connect to its own origin only (krnl-api `security_headers`), so the page reaches a remote home
//! through the commands here instead: HTTP requests, the Realtime websocket, presence's farewell and a
//! connection test.
//!
//! A home's bearer token is kept in the OS keychain (krnl-keys `RemoteHomeEntry`), in one record with the
//! address it was saved for, and it never goes back to the page. A request names the home by its `authRef`
//! and the address the page expects; the address it goes to comes from the record, a request whose expected
//! address differs is refused, and the token is added here. So a page script that misbehaves can use a saved
//! home but cannot read its token or send it to any other address. Paths are limited to the routes the app
//! asks a home for, each with its own methods, redirects are not followed, and any `Authorization` or
//! `Cookie` header the page sends is dropped.
//!
//! Memory is bounded everywhere a remote server or the page decides a size: bodies are checked before they
//! are decoded or read, the health answer and the token check are read up to 64 KiB each, Realtime messages are at most 2 MiB, each
//! socket's queues are bounded by bytes, and only a few requests run at once.
//!
//! A socket belongs to the page that opened it: the window's label and a random id the page makes when it
//! loads (hub/src/homes/native.ts `PAGE_ID`). Another page cannot read from, send on or close it, and a
//! window's sockets are closed when it navigates, reloads or closes (main.rs `open_window`).
//!
//! A home can also be added with an invite instead of a token (`redeem`): the invite's code goes to the
//! server's `/api/invites/redeem` once, and the device token it answers is kept in the keychain as a pasted
//! token is. The page never sees it.
//!
//! The commands are granted only to the main windows on the core's loopback origin (`allow`), like the
//! appearance command (window_theme.rs), and every other app command stays refused (build.rs's app manifest).
//!
//! This computer's home can be moved to a remote home and back (`remote_home_move`, remote_homes/moving.rs).
//!
//! A KRNL Cloud home signs in differently (remote_homes/cloud.rs): the app signs in to KRNL Cloud once, in
//! the system browser, and a Cloud home's record names its workspace instead of holding a token. Its
//! requests carry a short-lived workspace token fetched for that workspace's address alone.

pub(crate) mod cloud;
mod moving;
mod sign_outs;
mod workos;
use crate::local_runner::{
    remote::{Action as RunnerAction, Runners},
    Status as RunnerStatus,
};
use krnl_api::cloud_device::{self, client::DeviceKey};

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, State};
use tokio::sync::{mpsc, Mutex as AsyncMutex, Notify, OwnedSemaphorePermit, Semaphore};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use url::{Host, Url};

/// The commands the page may call, as build.rs's app manifest names them (a test keeps the two the same).
pub const COMMANDS: [&str; 27] = [
    "remote_home_save",
    "remote_home_sign_in",
    "remote_home_sign_in_cancel",
    "remote_home_redeem",
    "remote_home_forget",
    "remote_home_status",
    "remote_home_runner",
    "remote_home_probe",
    "remote_home_fetch",
    "remote_home_cancel",
    "remote_home_broadcast",
    "remote_home_socket_open",
    "remote_home_socket_next",
    "remote_home_socket_send",
    "remote_home_socket_close",
    "remote_home_move",
    "remote_home_move_status",
    "remote_home_move_cancel",
    "remote_home_move_finish",
    "remote_home_move_interrupted",
    "remote_home_move_resume",
    "cloud_sign_in",
    "cloud_sign_in_cancel",
    "cloud_account",
    "cloud_sign_out",
    "cloud_home_save",
    "cloud_open",
];

/// The whole connection test, every request in it included.
const PROBE_DEADLINE: Duration = Duration::from_secs(8);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Longer than a function may run (a minute), as the page's own client allows (hub/src/backend/client.ts).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(90);
/// How long `remote_home_socket_next` waits for a message before answering with none.
const POLL_WAIT: Duration = Duration::from_secs(25);
/// A request body from the page: an attachment chunk is 1 MiB, an RPC batch or board image far less.
pub(crate) const MAX_REQUEST: usize = 32 * 1024 * 1024;
/// An answer: a file is at most 100 MB (hub/src/knowledge/attachments.ts), with room for the headers' worth.
pub(crate) const MAX_ANSWER: usize = 110 * 1024 * 1024;
/// Answers above this wait for the one large-answer slot, so only one large body is held at a time.
const LARGE_ANSWER: usize = 8 * 1024 * 1024;
/// Requests to remote homes in flight at once, across every window.
const MAX_REQUESTS: usize = 8;
/// Connection tests at once (the switcher's status dots, the add dialog's test), apart from the requests.
pub(crate) const MAX_PROBES: usize = 3;
/// Calls in flight, and cancels that overtook their call, kept for the pages at once.
const MAX_FLIGHTS: usize = 1024;
const CANCELLED: &str = "This request was cancelled.";
/// The health answer is a small JSON object.
pub(crate) const MAX_HEALTH: usize = 64 * 1024;
/// The connection test's token check: one read of the caller's own account (see `probe_now`).
const TOKEN_CHECK: &str = r#"{"calls":[{"kind":"query","path":"users:me","args":{}}]}"#;
/// An invite's code, as a token core makes it (krnl-api remote_auth/invites.rs `INVITE_PREFIX`).
const INVITE_PREFIX: &str = "krnli1.";
/// What redeeming an invite answers: a small JSON object.
const MAX_REDEEM: usize = 64 * 1024;
/// One Realtime message or frame, either way.
pub(crate) const MAX_MESSAGE: usize = 2 * 1024 * 1024;
/// What one socket may hold waiting, each way, before it is cut off (incoming) or a send is refused (outgoing).
pub(crate) const MAX_QUEUED: usize = 8 * 1024 * 1024;
/// What one `remote_home_socket_next` answer carries at most.
pub(crate) const MAX_BATCH: usize = 4 * 1024 * 1024;
pub(crate) const MAX_SOCKETS: usize = 8;
const QUEUE: usize = 1024;
/// A Realtime pass is a short JWT.
const MAX_PASS: usize = 8 * 1024;
/// A farewell broadcast is a few hundred bytes.
const MAX_BROADCAST: usize = 64 * 1024;

/// Request headers passed on from the page. Anything else, `Authorization` and `Cookie` included, is dropped.
/// `x-krnl-background` and `x-krnl-asleep` are about a trial in KRNL Cloud that sleeps (hub/src/lib/attention.ts).
const REQUEST_HEADERS: [&str; 8] = [
    "accept",
    "content-type",
    "x-krnl-people",
    "range",
    "x-atlas-upload-key",
    "x-request-id",
    "if-none-match",
    "x-krnl-background",
];
const RESPONSE_HEADERS: [&str; 9] = [
    "content-type",
    "content-range",
    "content-disposition",
    "content-length",
    "retry-after",
    "x-request-id",
    "etag",
    "cache-control",
    "x-krnl-asleep",
];

/// Base64's length for `bytes` bytes: what a body may be before it is decoded.
const fn b64_len(bytes: usize) -> usize {
    bytes.div_ceil(3) * 4
}

// ----- addresses, names and tokens -----

/// A remote home's origin: https, or http on this machine's loopback only, with no user info, path, query
/// or fragment. The same rules as the page's (hub/src/homes/endpoint.ts).
///
/// Loopback is `127.0.0.1`, `[::1]` and the name `localhost`, nothing else: plain http is allowed there
/// because the traffic never leaves this machine (a core run beside the app, or an SSH tunnel to a VPS).
/// The rest of 127.0.0.0/8 is refused, as is any other name, since a name other than `localhost` can
/// resolve anywhere and a private address on the network is not this machine.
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

fn plain_id(text: &str) -> bool {
    (8..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn check_auth_ref(auth_ref: &str) -> Result<(), String> {
    // The KRNL Cloud account's own record is no home's.
    if plain_id(auth_ref) && auth_ref != cloud::ACCOUNT_REF {
        Ok(())
    } else {
        Err("This home's sign-in name is not valid.".into())
    }
}

/// RFC 6750 token characters, as krnl-api's static tokens are.
fn bearer_chars(token: &str, max: usize) -> bool {
    let body = token.trim_end_matches('=');
    (16..=max).contains(&token.len())
        && !body.is_empty()
        && body.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~+/".contains(&b))
}

fn check_token(token: &str) -> Result<&str, String> {
    let token = token.trim();
    if bearer_chars(token, 4096) {
        Ok(token)
    } else {
        Err("This is not a bearer token KRNL OS can use.".into())
    }
}

/// The routes the app asks a home for (hub/src/homes/transport.ts `remotePath`), each with its methods.
/// Presence's farewell to `/realtime/v1/api/broadcast` is not one: it is signed with a Realtime pass, not
/// the home's token, and has its own command (`broadcast`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Route {
    Rpc,
    CloudPeople,
    /// The person's other spaces on KRNL Cloud, the AIs they connected there, and one of those spaces
    /// (docs/spaces.md, "The joined Inbox").
    Spaces,
    SpacesAis,
    SpaceRpc,
    RealtimeToken,
    StorageUpload,
    StorageFile,
    Attachments,
    Health,
    /// A token core's invites and device tokens, for an admin (krnl-api remote_auth/invites.rs).
    AdminInvites,
    AdminInvite,
    AdminDevices,
    AdminDevice,
}

/// `/api/admin/{kind}/{id}` with an id as the server makes them (`inv_` or `dev_` and 16 hex digits).
fn admin_item(path: &str, kind: &str, prefix: &str) -> bool {
    path.strip_prefix("/api/admin/")
        .and_then(|rest| rest.strip_prefix(kind))
        .and_then(|rest| rest.strip_prefix('/'))
        .and_then(|id| id.strip_prefix(prefix))
        .is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// `/api/spaces/{id}/rpc` with a space's id as KRNL Cloud makes them (a UUID in small letters).
fn space_rpc(path: &str) -> bool {
    path.strip_prefix("/api/spaces/").and_then(|rest| rest.strip_suffix("/rpc")).is_some_and(|id| {
        id.len() == 36
            && id.bytes().enumerate().all(|(i, b)| match i {
                8 | 13 | 18 | 23 => b == b'-',
                _ => matches!(b, b'0'..=b'9' | b'a'..=b'f'),
            })
    })
}

impl Route {
    fn of(path: &str) -> Option<Route> {
        match path {
            "/api/cloud/people" => Some(Route::CloudPeople),
            "/api/spaces" => Some(Route::Spaces),
            "/api/spaces/ais" => Some(Route::SpacesAis),
            "/api/rpc" => Some(Route::Rpc),
            "/api/realtime-token" => Some(Route::RealtimeToken),
            "/api/storage/upload" => Some(Route::StorageUpload),
            "/healthz" => Some(Route::Health),
            "/api/admin/invites" => Some(Route::AdminInvites),
            "/api/admin/devices" => Some(Route::AdminDevices),
            p if space_rpc(p) => Some(Route::SpaceRpc),
            p if admin_item(p, "invites", "inv_") => Some(Route::AdminInvite),
            p if admin_item(p, "devices", "dev_") => Some(Route::AdminDevice),
            p if p.len() > "/api/storage/".len() && p.starts_with("/api/storage/") => Some(Route::StorageFile),
            p if p.len() > "/api/attachments/".len() && p.starts_with("/api/attachments/") => Some(Route::Attachments),
            _ => None,
        }
    }

    pub(crate) fn methods(self) -> &'static [&'static str] {
        match self {
            Route::Rpc | Route::SpaceRpc | Route::RealtimeToken | Route::StorageUpload => &["POST"],
            Route::StorageFile | Route::Health => &["GET", "HEAD"],
            Route::Attachments => &["POST", "PUT"],
            Route::AdminInvites | Route::CloudPeople | Route::SpacesAis => &["GET", "POST"],
            Route::AdminDevices | Route::Spaces => &["GET"],
            Route::AdminInvite | Route::AdminDevice => &["DELETE"],
        }
    }
}

/// A path is refused, before it is joined onto the origin, for anything a URL parser or a server could read
/// two ways: escapes in the path (`%2f`, `%5c`, `%2e` and the rest), a backslash, a dot segment, a fragment,
/// control characters and NUL anywhere, and percent-encoded control characters in the query.
fn plain_path(path: &str) -> bool {
    let (bare, query) = path.split_once('?').unwrap_or((path, ""));
    let controls = path.bytes().any(|b| b < 0x20 || b == 0x7f || b == b'#' || b == b'\\');
    let escaped_query = query
        .as_bytes()
        .windows(3)
        .any(|w| w[0] == b'%' && (matches!(w[1], b'0' | b'1') || (w[1] == b'7' && w[2].eq_ignore_ascii_case(&b'f'))));
    bare.starts_with('/')
        && !bare.starts_with("//")
        && !bare.contains('%')
        && !controls
        && !escaped_query
        && !bare.split('/').any(|part| part == "." || part == "..")
}

/// `path` on the home at `origin`, with the route it is. Joined onto the origin, it must stay on it with its
/// path unchanged: no normalisation may have happened.
pub(crate) fn api_url(origin: &Url, path: &str) -> Result<(Url, Route), String> {
    let refuse = || format!("Not a path the app asks a home for: {}", path.escape_debug());
    if !plain_path(path) {
        return Err(refuse());
    }
    let bare = path.split('?').next().unwrap_or_default();
    let route = Route::of(bare).ok_or_else(refuse)?;
    let url = origin.join(path).map_err(|_| refuse())?;
    if origin_of(&url) != origin_of(origin) || url.path() != bare || Route::of(url.path()) != Some(route) {
        return Err(refuse());
    }
    Ok((url, route))
}

fn socket_url(origin: &Url, path: &str) -> Result<Url, String> {
    let refuse = || "Not the home's Realtime address.".to_owned();
    let bare = path.split('?').next().unwrap_or_default();
    if bare != "/realtime/v1/websocket" || !plain_path(path) {
        return Err(refuse());
    }
    let mut url = origin.join(path).map_err(|_| refuse())?;
    if url.path() != bare || origin_of(&url) != origin_of(origin) {
        return Err(refuse());
    }
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    url.set_scheme(scheme).map_err(|_| refuse())?;
    Ok(url)
}

// ----- the keychain -----

/// One home's sign-in, as kept in the keychain: the token and the address it is for. A KRNL Cloud home keeps
/// no token: it names its workspace (`cloud`), and the account's grant fetches tokens for it.
#[derive(Serialize, Deserialize)]
struct Record {
    endpoint: String,
    #[serde(default)]
    token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cloud: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key: Option<String>,
}

/// How a saved home signs in.
#[derive(Clone)]
enum Cred {
    Token(String),
    Workos(String, Arc<DeviceKey>),
    /// A KRNL Cloud workspace, by id.
    Cloud(String),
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
    #[serde(rename = "homeAuth", skip_serializing_if = "Option::is_none")]
    home_auth: Option<String>,
    ok: bool,
    kind: Option<&'static str>,
    message: String,
}

impl Probe {
    fn ok(message: &str) -> Self {
        Probe { home_auth: None, ok: true, kind: None, message: message.into() }
    }
    fn fail(kind: &'static str, message: impl Into<String>) -> Self {
        Probe { home_auth: None, ok: false, kind: Some(kind), message: message.into() }
    }
}

/// Who an invite signed this device in as, for the page. Never the token.
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Redeemed {
    name: String,
    email: String,
    admin: bool,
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

impl Frame {
    fn size(&self) -> usize {
        self.text.as_ref().or(self.binary.as_ref()).map_or(0, String::len)
    }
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

/// krnl-api's `/healthz` (lib.rs `health`). Any other shape is not a KRNL OS core.
#[derive(Deserialize)]
struct Health {
    #[serde(default, rename = "deviceProof")]
    device_proof: Option<String>,
    #[serde(default, rename = "homeAuth")]
    home_auth: Option<String>,
    ok: bool,
    ready: bool,
    version: String,
    #[serde(default)]
    database: Option<String>,
}

enum Event {
    Frame(Frame),
    Closed(Closed),
}

/// The page a socket belongs to: its window and the id the page made when it loaded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Owner {
    window: String,
    page: String,
}

impl Owner {
    pub(crate) fn new(window: &str, page: &str) -> Result<Owner, String> {
        if !plain_id(page) {
            return Err("This page has no valid id.".into());
        }
        Ok(Owner { window: window.to_owned(), page: page.to_owned() })
    }
}

/// One of the `MAX_SOCKETS` places for a socket, taken before its handshake and given back when it ends.
struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(count: &Arc<AtomicUsize>) -> Option<Slot> {
        count
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| (n < MAX_SOCKETS).then_some(n + 1))
            .ok()
            .map(|_| Slot(count.clone()))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

struct Incoming {
    events: mpsc::Receiver<Event>,
    /// A message taken from the queue that did not fit in the last answer.
    held: Option<Event>,
}

struct Socket {
    auth_ref: String,
    owner: Owner,
    outgoing: mpsc::Sender<Message>,
    /// Bytes handed to `outgoing` and not yet sent.
    out_bytes: Arc<AtomicUsize>,
    incoming: AsyncMutex<Incoming>,
    /// Bytes heard and not yet given to the page.
    in_bytes: Arc<AtomicUsize>,
    task: tauri::async_runtime::JoinHandle<()>,
    slot: Mutex<Option<Slot>>,
}

/// How long an unmatched early cancel is remembered before expiring.
const EARLY_CANCEL_TTL: Duration = Duration::from_secs(10);
/// Maximum unmatched early cancels retained across all pages (oldest evicted; never blocks active calls).
const MAX_EARLY_CANCELS: usize = 256;

/// An HTTP call a page has in flight. The page cancels it when its home closes (`remote_home_cancel`), and
/// forgetting the home or the page going cancels it too: whatever of it has not been sent by then never is.
struct Flight {
    auth_ref: String,
    /// A cancel that arrived before its call: the call, when it comes, is refused at once.
    early: bool,
    created_at: std::time::Instant,
    cancelled: AtomicBool,
    wake: Notify,
}

impl Flight {
    fn new(auth_ref: &str, early: bool) -> Arc<Flight> {
        Arc::new(Flight {
            auth_ref: auth_ref.to_owned(),
            early,
            created_at: std::time::Instant::now(),
            cancelled: AtomicBool::new(early),
            wake: Notify::new(),
        })
    }

    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        // One waiter at most, and a permit is kept if it is not waiting yet.
        self.wake.notify_one();
    }

    async fn cancelled(&self) {
        while !self.cancelled.load(Ordering::Acquire) {
            self.wake.notified().await;
        }
    }
}

/// (window, page, request id)
type FlightKey = (String, String, String);

/// A call's place in `flights`, given up when the call ends however it ends.
struct InFlight<'a> {
    flights: &'a Mutex<HashMap<FlightKey, Arc<Flight>>>,
    key: FlightKey,
    flight: Arc<Flight>,
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        let mut flights = self.flights.lock().unwrap();
        if flights.get(&self.key).is_some_and(|f| Arc::ptr_eq(f, &self.flight)) {
            flights.remove(&self.key);
        }
    }
}

// ----- the state -----

pub struct RemoteHomes {
    keychain: Arc<dyn Keychain>,
    http: reqwest::Client,
    sockets: Mutex<HashMap<u64, Arc<Socket>>>,
    open_sockets: Arc<AtomicUsize>,
    next_socket: AtomicU64,
    /// Bumped when a home is forgotten (`ref:`) or a window's page goes (`win:`): an open still connecting
    /// for either is refused when it finishes.
    generations: Mutex<HashMap<String, u64>>,
    /// Saving and forgetting one home's record run one at a time.
    record_locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    requests: Arc<Semaphore>,
    probes: Arc<Semaphore>,
    large_answers: Arc<Semaphore>,
    flights: Mutex<HashMap<FlightKey, Arc<Flight>>>,
    pub(crate) cloud: cloud::Cloud,
    runners: Option<Arc<Runners>>,
    signing_in: Mutex<Option<Arc<Notify>>>,
    body_proofs: Mutex<HashMap<String, bool>>,
    sign_outs: Arc<sign_outs::SignOuts>,
}

/// The TLS a remote home is reached with: rustls on ring, trusting the system's roots, as krnld does.
fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn socket_config() -> WebSocketConfig {
    WebSocketConfig::default().max_message_size(Some(MAX_MESSAGE)).max_frame_size(Some(MAX_MESSAGE))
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
        RemoteHomes {
            sign_outs: Arc::new(sign_outs::SignOuts::new(keychain.clone())),
            keychain,
            http,
            sockets: Mutex::new(HashMap::new()),
            open_sockets: Arc::new(AtomicUsize::new(0)),
            next_socket: AtomicU64::new(1),
            generations: Mutex::new(HashMap::new()),
            record_locks: Mutex::new(HashMap::new()),
            requests: Arc::new(Semaphore::new(MAX_REQUESTS)),
            probes: Arc::new(Semaphore::new(MAX_PROBES)),
            large_answers: Arc::new(Semaphore::new(1)),
            flights: Mutex::new(HashMap::new()),
            cloud: cloud::Cloud::default(),
            runners: None,
            signing_in: Mutex::new(None),
            body_proofs: Mutex::default(),
        }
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

    fn generation(&self, key: &str) -> u64 {
        self.generations.lock().unwrap().get(key).copied().unwrap_or(0)
    }

    fn bump(&self, key: String) {
        *self.generations.lock().unwrap().entry(key).or_insert(0) += 1;
    }

    fn record_lock(&self, auth_ref: &str) -> Arc<AsyncMutex<()>> {
        self.record_locks.lock().unwrap().entry(auth_ref.to_owned()).or_default().clone()
    }

    /// The saved record for `auth_ref`, its address and token checked again: a damaged or altered keychain
    /// entry is refused, never sent.
    async fn saved(&self, auth_ref: &str) -> Result<Option<(Url, Cred)>, String> {
        check_auth_ref(auth_ref)?;
        let key = auth_ref.to_owned();
        let Some(raw) = self.blocking(move |k| k.load(&key)).await?? else { return Ok(None) };
        Self::decode(&raw).map(Some)
    }

    fn decode(raw: &str) -> Result<(Url, Cred), String> {
        let damaged = || "This home's saved sign-in is damaged. Add the token again.".to_owned();
        let record: Record = serde_json::from_str(raw).map_err(|_| damaged())?;
        let origin = endpoint(&record.endpoint).map_err(|_| damaged())?;
        let cred = match record.cloud {
            Some(workspace) if record.token.is_empty() && record.key.is_none() => {
                Cred::Cloud(cloud::uuid_text(&workspace).ok_or_else(damaged)?)
            }
            Some(_) => return Err(damaged()),
            None if record.key.is_some() => {
                let bytes = B64.decode(record.key.unwrap()).map_err(|_| damaged())?;
                let key = DeviceKey::from_pkcs8(&bytes).map_err(|_| damaged())?;
                if !record.token.starts_with(cloud_device::HOME_PREFIX) || check_token(&record.token).is_err() {
                    return Err(damaged());
                }
                Cred::Workos(record.token, Arc::new(key))
            }
            None => Cred::Token(check_token(&record.token).map_err(|_| damaged())?.to_owned()),
        };
        Ok((origin, cred))
    }

    /// The saved record for `auth_ref`, which must be for `expected`, the address the page holds for it.
    async fn saved_for(&self, auth_ref: &str, expected: &str) -> Result<(Url, Cred), String> {
        let expected = endpoint(expected)?;
        let (origin, cred) = self.saved(auth_ref).await?.ok_or("This home has no token saved on this device.")?;
        if origin_of(&origin) != origin_of(&expected) {
            return Err("This home's saved token is for another address.".into());
        }
        Ok((origin, cred))
    }

    /// The bearer token for a saved home: its own, or a KRNL Cloud workspace token for its address.
    async fn bearer(&self, origin: &Url, cred: &Cred) -> Result<String, cloud::TokenError> {
        match cred {
            Cred::Token(token) | Cred::Workos(token, _) => Ok(token.clone()),
            Cred::Cloud(workspace) => self.cloud.token(&self.keychain, workspace, origin).await,
        }
    }

    /// The saved record for `auth_ref` at `expected`, and the bearer token to send there.
    pub(crate) async fn record(&self, auth_ref: &str, expected: &str) -> Result<(Url, String), String> {
        let (origin, cred) = self.saved_for(auth_ref, expected).await?;
        if matches!(cred, Cred::Workos(..)) {
            return Err("Moving a workspace needs a token server.".into());
        }
        let bearer = self.bearer(&origin, &cred).await?;
        Ok((origin, bearer))
    }

    /// Ask the core at `origin` whether it takes `token`, with the call the app makes first.
    async fn token_check(&self, origin: &Url, token: &str, cred: Option<&Cred>) -> Result<reqwest::Response, Probe> {
        let check = origin.join("/api/rpc").expect("a fixed path joins");
        self.send(
            self.http
                .post(check)
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(TOKEN_CHECK),
            cred,
        )
        .await
    }

    /// Keep a KRNL Cloud home: `workspace` at `address`, signed in with this device's KRNL Cloud account.
    pub async fn save_cloud(&self, auth_ref: &str, address: &str, workspace: &str) -> Result<(), String> {
        check_auth_ref(auth_ref)?;
        let origin = endpoint(address)?;
        let workspace = cloud::uuid_text(workspace).ok_or("This is not a KRNL Cloud workspace.")?;
        let lock = self.record_lock(auth_ref);
        let _held = lock.lock().await;
        if let Ok(Some((saved, _))) = self.saved(auth_ref).await {
            if origin_of(&saved) != origin_of(&origin) {
                return Err("This sign-in name is already used for another address.".into());
            }
        }
        let record = serde_json::to_string(&Record {
            endpoint: origin_of(&origin),
            token: String::new(),
            cloud: Some(workspace),
            key: None,
        })
        .map_err(|e| e.to_string())?;
        let key = auth_ref.to_owned();
        self.blocking(move |k| k.save(&key, &record)).await?
    }

    pub async fn save(&self, auth_ref: &str, address: &str, token: &str) -> Result<(), String> {
        check_auth_ref(auth_ref)?;
        let origin = endpoint(address)?;
        let token = check_token(token)?.to_owned();
        let lock = self.record_lock(auth_ref);
        let _held = lock.lock().await;
        // A sign-in name is one home's: a page cannot move it to another address.
        if let Ok(Some((saved, _))) = self.saved(auth_ref).await {
            if origin_of(&saved) != origin_of(&origin) {
                return Err("This sign-in name is already used for another address.".into());
            }
        }
        let record = serde_json::to_string(&Record { endpoint: origin_of(&origin), token, cloud: None, key: None })
            .map_err(|e| e.to_string())?;
        let key = auth_ref.to_owned();
        self.blocking(move |k| k.save(&key, &record)).await?
    }

    /// Use the invite `code` at `address` for a token of this device's own, and keep that token as `auth_ref`'s,
    /// as `save` keeps a pasted one. The invite is used up whatever happens next, so a token that cannot be kept
    /// needs a new invite. The page is told who the server signed in, never the token.
    pub async fn redeem(&self, auth_ref: &str, address: &str, code: &str, device: &str) -> Result<Redeemed, String> {
        check_auth_ref(auth_ref)?;
        let origin = endpoint(address)?;
        let code = code.trim();
        if !code.starts_with(INVITE_PREFIX) || !bearer_chars(code, 512) {
            return Err("This is not an invite code KRNL OS can use.".into());
        }
        let device: String = device.trim().chars().filter(|c| !c.is_control()).take(80).collect();
        let lock = self.record_lock(auth_ref);
        let _held = lock.lock().await;
        // A sign-in name is one home's, as in `save`: checked before the invite is spent.
        if let Ok(Some((saved, _))) = self.saved(auth_ref).await {
            if origin_of(&saved) != origin_of(&origin) {
                return Err("This sign-in name is already used for another address.".into());
            }
        }
        let url = origin.join("/api/invites/redeem").expect("a fixed path joins");
        let body = serde_json::json!({ "code": code, "device": device }).to_string();
        let send = self.http.post(url).header(reqwest::header::CONTENT_TYPE, "application/json").body(body).send();
        let answer = tokio::time::timeout(CONNECT_TIMEOUT, send)
            .await
            .map_err(|_| "The server did not answer in time.".to_owned())?
            .map_err(|e| failure(&e).message)?;
        let status = answer.status();
        let parsed = match read_capped(answer, MAX_REDEEM).await {
            Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).ok(),
            Err(Capped::TooLarge) => None,
            Err(Capped::Failed(error)) => return Err(failure(&error).message),
        };
        let said = |fallback: &str| {
            parsed
                .as_ref()
                .and_then(|a| a["errorMessage"].as_str())
                .map(|m| m.chars().take(300).collect::<String>())
                .unwrap_or_else(|| fallback.to_owned())
        };
        match status.as_u16() {
            200 => {}
            401 | 410 | 409 | 429 => return Err(said("The server refused this invite.")),
            404 | 405 => return Err("This server does not take invites. Use a token from its admin instead.".into()),
            other => return Err(said(&format!("The server answered {other} when the invite was used."))),
        }
        let parsed = parsed.ok_or("The server did not answer as a KRNL OS server.")?;
        let token = parsed["token"]
            .as_str()
            .and_then(|t| check_token(t).ok())
            .ok_or("The server did not answer as a KRNL OS server.")?
            .to_owned();
        let user = &parsed["user"];
        let redeemed = Redeemed {
            name: user["name"].as_str().unwrap_or_default().chars().take(200).collect(),
            email: user["email"].as_str().unwrap_or_default().chars().take(254).collect(),
            admin: user["admin"].as_bool().unwrap_or(false),
        };
        let record = serde_json::to_string(&Record { endpoint: origin_of(&origin), token, cloud: None, key: None })
            .map_err(|e| e.to_string())?;
        let key = auth_ref.to_owned();
        self.blocking(move |k| k.save(&key, &record))
            .await?
            .map_err(|e| format!("{e} The invite is used up: ask the server's admin for a new one."))?;
        Ok(redeemed)
    }

    fn close_home(&self, auth_ref: &str) {
        // Bump first, then close: an open that finishes after this is refused (`socket_open`). Its calls in
        // flight are cancelled, so none is sent after it is forgotten.
        self.bump(format!("ref:{auth_ref}"));
        self.close_where(|s| s.auth_ref == auth_ref);
        for flight in self.flights.lock().unwrap().values().filter(|f| f.auth_ref == auth_ref) {
            flight.cancel();
        }
    }

    /// Forget the token saved as `auth_ref` for `expected`, the address the page holds for it. A record for
    /// another address is left alone; a damaged one, which can be used for nothing, is removed.
    pub async fn forget(&self, auth_ref: &str, expected: &str) -> Result<(), String> {
        check_auth_ref(auth_ref)?;
        let expected = endpoint(expected)?;
        let lock = self.record_lock(auth_ref);
        let _held = lock.lock().await;
        let name = auth_ref.to_owned();
        let raw = self.blocking(move |k| k.load(&name)).await??;
        let saved = raw.as_deref().and_then(|text| Self::decode(text).ok());
        if let Some((saved, _)) = &saved {
            if origin_of(saved) != origin_of(&expected) {
                return Err("This home's saved token is for another address.".into());
            }
        }
        if let Some((origin, Cred::Workos(grant, key))) = saved {
            self.sign_outs.queue(&origin, &grant, &key).await?;
        }
        if let Some(runners) = self.runners.clone() {
            let name = auth_ref.to_owned();
            let _session = runners.cloud_session.read().await;
            let children = runners.clone();
            self.blocking(move |_| children.forget(&name)).await??;
        }
        self.close_home(auth_ref);
        let key = auth_ref.to_owned();
        self.blocking(move |k| k.remove(&key)).await?
    }

    async fn runner(
        &self,
        auth_ref: String,
        expected: String,
        action: RunnerAction,
        code: Option<String>,
        workspace: Option<String>,
    ) -> Result<RunnerStatus, String> {
        check_auth_ref(&auth_ref)?;
        let lock = self.record_lock(&auth_ref);
        let _held = lock.lock().await;
        let runners = self.runners.clone().ok_or("The runner is not available.")?;
        let (origin, cred) = self.saved_for(&auth_ref, &expected).await?;
        // A remote runner outlives this window. Only the local core has a pinned socket
        // that lets us trust a plain HTTP loopback address across launches.
        if origin.scheme() != "https" {
            return Err("Running agents on a remote home needs HTTPS.".into());
        }
        let cloud = matches!(cred, Cred::Cloud(_));
        let _session = if cloud {
            let guard = runners.cloud_session.read().await;
            self.cloud.saved(&self.keychain).await?.ok_or("Sign in to KRNL Cloud first.")?;
            Some(guard)
        } else {
            None
        };
        let children = runners.clone();
        self.blocking(move |_| {
            children.run(&auth_ref, &origin_of(&origin), cloud, action, code.as_deref(), workspace.as_deref())
        })
        .await?
    }

    async fn resume_runners(&self) {
        if let Some(runners) = self.runners.clone() {
            for (name, choice) in runners.saved() {
                if choice.enabled {
                    if let Some(origin) = choice.origin {
                        let _ = self.runner(name, origin, RunnerAction::Resume, None, None).await;
                    }
                }
            }
        }
    }

    pub fn stop_runners(&self) {
        if let Some(runners) = &self.runners {
            runners.stop_all();
        }
    }

    /// Whether a token is saved for `auth_ref` and `expected` both.
    pub async fn status(&self, auth_ref: &str, expected: &str) -> Result<Status, String> {
        match self.saved_for(auth_ref, expected).await {
            Ok((origin, _)) => Ok(Status { saved: true, endpoint: Some(origin_of(&origin)) }),
            Err(_) => Ok(Status { saved: false, endpoint: None }),
        }
    }

    /// Is there a KRNL OS core at `address`, and does it take the token (given, or saved for `auth_ref`)?
    /// The whole test, every request in it, ends within `PROBE_DEADLINE`.
    /// At most `MAX_PROBES` run at once; one waiting for its turn waits within its deadline.
    pub async fn probe(&self, address: &str, token: Option<&str>, auth_ref: Option<&str>) -> Probe {
        let test = async {
            let Ok(_permit) = self.probes.clone().acquire_owned().await else {
                return Probe::fail("unreachable", "The app is closing.");
            };
            self.probe_now(address, token, auth_ref).await
        };
        tokio::time::timeout(PROBE_DEADLINE, test)
            .await
            .unwrap_or_else(|_| Probe::fail("timeout", "The server did not answer in time."))
    }

    async fn health(&self, origin: &Url) -> Result<Health, Probe> {
        let health = origin.join("/healthz").expect("a fixed path joins");
        let answer = match self.http.get(health).send().await {
            Ok(answer) => answer,
            Err(error) => return Err(failure(&error)),
        };
        let status = answer.status();
        let parsed = match read_capped(answer, MAX_HEALTH).await {
            Ok(bytes) => serde_json::from_slice::<Health>(&bytes).ok(),
            Err(Capped::TooLarge) => None,
            Err(Capped::Failed(error)) => return Err(failure(&error)),
        };
        let Some(health) =
            parsed.filter(|h| !h.version.is_empty() && h.database.as_ref().is_none_or(|d| !d.is_empty()))
        else {
            if status == reqwest::StatusCode::SERVICE_UNAVAILABLE || !status.is_success() {
                return Err(Probe::fail("server", format!("The server answered {}.", status.as_u16())));
            }
            return Err(Probe::fail("not-krnl", "Something answered at this address, but not a KRNL OS server."));
        };
        if !health.ok || !health.ready || status == reqwest::StatusCode::SERVICE_UNAVAILABLE {
            return Err(Probe::fail("starting", "The server is running but not ready yet. Try again in a moment."));
        }
        if !status.is_success() {
            return Err(Probe::fail("server", format!("The server answered {}.", status.as_u16())));
        }
        if health.home_auth.as_deref() == Some("workos") {
            self.body_proofs.lock().unwrap().insert(origin_of(origin), health.device_proof.as_deref() == Some("v2"));
        }
        Ok(health)
    }

    async fn probe_now(&self, address: &str, token: Option<&str>, auth_ref: Option<&str>) -> Probe {
        let origin = match endpoint(address) {
            Ok(origin) => origin,
            Err(message) => return Probe::fail("invalid", message),
        };
        // A saved KRNL Cloud home's workspace token, when that is what is checked: it is fetched again once
        // when the core refuses it (its route moved on, after a restart or a resume).
        let mut saved_cred: Option<Cred> = None;
        let token = match (token.map(str::trim).filter(|t| !t.is_empty()), auth_ref) {
            (Some(token), _) => match check_token(token) {
                Ok(token) => Some(token.to_owned()),
                Err(message) => return Probe::fail("auth", message),
            },
            (None, Some(auth_ref)) => {
                let (saved, cred) = match self.saved_for(auth_ref, address).await {
                    Ok(found) => found,
                    Err(message) => return Probe::fail("auth", message),
                };
                // Only a refused sign-in is "auth": KRNL Cloud being out of reach, or the workspace not
                // running, is not a reason to sign in again.
                match self.bearer(&saved, &cred).await {
                    Ok(token) => {
                        saved_cred = Some(cred);
                        Some(token)
                    }
                    Err(error) => return Probe::fail(error.kind(), error.message()),
                }
            }
            (None, None) => None,
        };
        let health = match self.health(&origin).await {
            Ok(health) => health,
            Err(probe) => return probe,
        };
        let Some(token) = token else {
            return Probe { home_auth: health.home_auth, ..Probe::ok("Connected. The server is up.") };
        };
        // The token is checked with the call the app makes first, `users:me`, a read that answers null for a
        // person the server has no account for yet. `/api/realtime-token` is no test: it answers 401 until
        // the app's own `users:ensure` has made that account, so a fresh server's good token looked refused
        // and the app never got as far as making it. `/api/rpc` refuses any bearer the server does not
        // verify with 401, as before, and the call reads and writes nothing a signed-in caller could not.
        let mut answer = match self.token_check(&origin, &token, saved_cred.as_ref()).await {
            Ok(answer) => answer,
            Err(probe) => return probe,
        };
        if let (Some(cred @ Cred::Cloud(workspace)), reqwest::StatusCode::UNAUTHORIZED) = (&saved_cred, answer.status())
        {
            self.cloud.drop_token(workspace);
            let token = match self.bearer(&origin, cred).await {
                Ok(token) => token,
                Err(error) => return Probe::fail(error.kind(), error.message()),
            };
            answer = match self.token_check(&origin, &token, saved_cred.as_ref()).await {
                Ok(answer) => answer,
                Err(probe) => return probe,
            };
        }
        let status = answer.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Probe::fail("auth", "The server refused this token.");
        }
        if !status.is_success() {
            return Probe::fail(
                "server",
                format!("The server answered {} when the token was checked.", status.as_u16()),
            );
        }
        let answered = match read_capped(answer, MAX_HEALTH).await {
            Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes).ok(),
            Err(Capped::TooLarge) => None,
            Err(Capped::Failed(error)) => return failure(&error),
        };
        match answered.as_ref().map(|a| &a["results"][0]["status"]) {
            Some(serde_json::Value::String(s)) if s == "success" => {
                Probe::ok("Connected. The server accepted this token.")
            }
            _ => Probe::fail("server", "The server did not answer as a KRNL OS server when the token was checked."),
        }
    }

    /// One request to the home saved as `auth_ref`, at `expected`, signed with its token.
    pub async fn fetch(
        &self,
        auth_ref: &str,
        expected: &str,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<Answer, String> {
        // Sizes first, before anything is decoded or read.
        if body.is_some_and(|b| b.len() > b64_len(MAX_REQUEST)) {
            return Err("The request is too large to send.".into());
        }
        // A place among the requests before anything is decoded or read: no number of calls at once holds more
        // than `MAX_REQUESTS` bodies.
        let _permit = self.requests.clone().acquire_owned().await.map_err(|_| "The app is closing.".to_owned())?;
        let (origin, cred) = self.saved_for(auth_ref, expected).await?;
        let (url, route) = api_url(&origin, path)?;
        if !route.methods().contains(&method) {
            return Err(format!("The method {} is not sent to this path.", method.escape_debug()));
        }
        let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| "Not a method.".to_owned())?;
        let bytes = match body {
            Some(body) => Some(B64.decode(body).map_err(|_| "The request body was not readable.".to_owned())?),
            None => None,
        };
        let send = |token: String| {
            let mut request = self.http.request(method.clone(), url.clone()).bearer_auth(token);
            for (name, value) in headers {
                let name = name.to_ascii_lowercase();
                if REQUEST_HEADERS.contains(&name.as_str()) {
                    request = request.header(name, value);
                }
            }
            if let Some(bytes) = &bytes {
                request = request.body(bytes.clone());
            }
            self.send(request, Some(&cred))
        };
        let mut answer = send(self.bearer(&origin, &cred).await?).await.map_err(|e| e.message)?;
        // A KRNL Cloud workspace token can end early (its route moved on, or the grant ended): fetch a new one
        // once. A grant that has ended is refused there, and the page is told to sign in again.
        if let (Cred::Cloud(workspace), reqwest::StatusCode::UNAUTHORIZED) = (&cred, answer.status()) {
            self.cloud.drop_token(workspace);
            answer = send(self.bearer(&origin, &cred).await?).await.map_err(|e| e.message)?;
        }
        let status = answer.status().as_u16();
        let headers = answer
            .headers()
            .iter()
            .filter(|(name, _)| RESPONSE_HEADERS.contains(&name.as_str()))
            .filter_map(|(name, value)| value.to_str().ok().map(|v| (name.as_str().to_owned(), v.to_owned())))
            .collect();
        let bytes = self.read_answer(answer).await?;
        Ok(Answer { status, headers, body: B64.encode(bytes) })
    }

    /// `fetch` for a page's call `request`, which ends as soon as it is cancelled: by the page (`cancel`), by
    /// forgetting the home, or by the page going. Nothing of it is sent after that.
    #[allow(clippy::too_many_arguments)]
    pub async fn fetch_for(
        &self,
        owner: &Owner,
        request: &str,
        auth_ref: &str,
        expected: &str,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Option<&str>,
    ) -> Result<Answer, String> {
        if !plain_id(request) {
            return Err("This request has no valid id.".into());
        }
        let call = self.begin(owner, request, auth_ref)?;
        tokio::select! {
            biased;
            () = call.flight.cancelled() => Err(CANCELLED.into()),
            answer = self.fetch(auth_ref, expected, method, path, headers, body) => answer,
        }
    }

    fn begin(&self, owner: &Owner, request: &str, auth_ref: &str) -> Result<InFlight<'_>, String> {
        let key = (owner.window.clone(), owner.page.clone(), request.to_owned());
        let mut flights = self.flights.lock().unwrap();
        flights.retain(|_, f| !f.early || f.created_at.elapsed() < EARLY_CANCEL_TTL);
        match flights.get(&key) {
            // The cancel overtook the call: it ends before it starts.
            Some(f) if f.early => {
                flights.remove(&key);
                return Err(CANCELLED.into());
            }
            Some(_) => return Err("This request id is already in use.".into()),
            None if flights.values().filter(|f| !f.early).count() >= MAX_FLIGHTS => {
                return Err("Too many requests to remote homes are waiting.".into());
            }
            None => {}
        }
        let flight = Flight::new(auth_ref, false);
        flights.insert(key.clone(), flight.clone());
        Ok(InFlight { flights: &self.flights, key, flight })
    }

    /// Cancel `owner`'s call `request`. A cancel for a call not seen yet is kept briefly (bounded by
    /// `EARLY_CANCEL_TTL` and `MAX_EARLY_CANCELS`), so the call is refused when it arrives; unmatched
    /// cancels expire and never consume active-request admission slots.
    pub fn cancel(&self, owner: &Owner, request: &str) {
        if !plain_id(request) {
            return;
        }
        let key = (owner.window.clone(), owner.page.clone(), request.to_owned());
        let mut flights = self.flights.lock().unwrap();
        flights.retain(|_, f| !f.early || f.created_at.elapsed() < EARLY_CANCEL_TTL);
        match flights.get(&key) {
            Some(flight) => flight.cancel(),
            None => {
                let early_count = flights.values().filter(|f| f.early).count();
                if early_count >= MAX_EARLY_CANCELS {
                    if let Some(oldest) = flights
                        .iter()
                        .filter(|(_, f)| f.early)
                        .min_by_key(|(_, f)| f.created_at)
                        .map(|(k, _)| k.clone())
                    {
                        flights.remove(&oldest);
                    }
                }
                flights.insert(key, Flight::new("", true));
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn flight_count(&self) -> usize {
        self.flights.lock().unwrap().len()
    }

    /// An answer's body, up to `MAX_ANSWER`. One above `LARGE_ANSWER` waits for the large-answer slot, so
    /// only one is held at a time.
    async fn read_answer(&self, mut answer: reqwest::Response) -> Result<Vec<u8>, String> {
        let too_large = || "The answer was too large.".to_owned();
        let declared = answer.content_length().map(|n| usize::try_from(n).unwrap_or(usize::MAX));
        if declared.is_some_and(|n| n > MAX_ANSWER) {
            return Err(too_large());
        }
        let mut large: Option<OwnedSemaphorePermit> = None;
        if declared.is_some_and(|n| n > LARGE_ANSWER) {
            large = Some(self.large_answers.clone().acquire_owned().await.map_err(|_| too_large())?);
        }
        let mut bytes = Vec::with_capacity(declared.unwrap_or(0).min(LARGE_ANSWER));
        while let Some(chunk) = answer.chunk().await.map_err(|e| failure(&e).message)? {
            if bytes.len() + chunk.len() > MAX_ANSWER {
                return Err(too_large());
            }
            if large.is_none() && bytes.len() + chunk.len() > LARGE_ANSWER {
                large = Some(self.large_answers.clone().acquire_owned().await.map_err(|_| too_large())?);
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    /// Presence's farewell (hub/src/backend/farewell.ts): one broadcast to the home's Realtime, signed with
    /// the page's Realtime `pass`, as the browser sends it. The home's own token is not used.
    pub async fn broadcast(&self, auth_ref: &str, expected: &str, pass: &str, body: &str) -> Result<u16, String> {
        if !bearer_chars(pass, MAX_PASS) {
            return Err("This is not a Realtime pass.".into());
        }
        if body.len() > MAX_BROADCAST || serde_json::from_str::<serde_json::Value>(body).is_err() {
            return Err("The broadcast is not one the app sends.".into());
        }
        let (origin, _) = self.saved_for(auth_ref, expected).await?;
        let url = origin.join("/realtime/v1/api/broadcast").expect("a fixed path joins");
        let _permit = self.requests.clone().acquire_owned().await.map_err(|_| "The app is closing.".to_owned())?;
        let answer = self
            .http
            .post(url)
            .bearer_auth(pass)
            .header("content-type", "application/json")
            .header("apikey", "local")
            .body(body.to_owned())
            .send()
            .await
            .map_err(|e| failure(&e).message)?;
        Ok(answer.status().as_u16())
    }

    pub async fn socket_open(&self, owner: Owner, auth_ref: &str, expected: &str, path: &str) -> Result<u64, String> {
        // Taken before the keychain is read, so a forget or the page going while it is read is seen.
        let ref_key = format!("ref:{auth_ref}");
        let win_key = format!("win:{}", owner.window);
        let started = (self.generation(&ref_key), self.generation(&win_key));
        let (origin, _) = self.saved_for(auth_ref, expected).await?;
        let url = socket_url(&origin, path)?;
        // An earlier page in this window is gone: its sockets go with it.
        self.close_where(|s| s.owner.window == owner.window && s.owner.page != owner.page);
        // The place is taken before the handshake, so no number of opens at once can pass the limit.
        let slot = Slot::take(&self.open_sockets)
            .ok_or_else(|| "Too many connections to remote homes are open.".to_owned())?;
        let (stream, _) = tokio::time::timeout(
            CONNECT_TIMEOUT,
            tokio_tungstenite::connect_async_with_config(url.as_str(), Some(socket_config()), false),
        )
        .await
        .map_err(|_| "The home's Realtime did not answer.".to_owned())?
        .map_err(|e| format!("Could not connect to the home's Realtime: {e}"))?;

        let mut sockets = self.sockets.lock().unwrap();
        // Forgotten, or the page gone, while this connected: not kept (`forget`, `close_window`).
        if (self.generation(&ref_key), self.generation(&win_key)) != started {
            return Err("This connection was closed while it opened.".into());
        }
        let (outgoing, to_send) = mpsc::channel::<Message>(QUEUE);
        let (heard, events) = mpsc::channel::<Event>(QUEUE);
        let out_bytes = Arc::new(AtomicUsize::new(0));
        let in_bytes = Arc::new(AtomicUsize::new(0));
        let task = tauri::async_runtime::spawn(pump(stream, to_send, heard, out_bytes.clone(), in_bytes.clone()));
        let id = self.next_socket.fetch_add(1, Ordering::Relaxed);
        let socket = Socket {
            auth_ref: auth_ref.to_owned(),
            owner,
            outgoing,
            out_bytes,
            incoming: AsyncMutex::new(Incoming { events, held: None }),
            in_bytes,
            task,
            slot: Mutex::new(Some(slot)),
        };
        sockets.insert(id, Arc::new(socket));
        Ok(id)
    }

    /// The socket `id`, if `owner` opened it. Another page's socket is answered as if it did not exist.
    fn socket(&self, owner: &Owner, id: u64) -> Result<Arc<Socket>, String> {
        self.sockets
            .lock()
            .unwrap()
            .get(&id)
            .filter(|s| &s.owner == owner)
            .cloned()
            .ok_or_else(|| "This connection is closed.".to_owned())
    }

    /// What the socket heard since the last call: waits up to `POLL_WAIT` for the first message, and carries
    /// at most `MAX_BATCH` bytes (always at least one message).
    pub async fn socket_next(&self, owner: &Owner, id: u64) -> Result<Next, String> {
        let socket = self.socket(owner, id)?;
        let mut incoming = socket.incoming.lock().await;
        let mut next = Next::default();
        let mut size = 0usize;
        let first = match incoming.held.take() {
            Some(event) => Some(event),
            None => match tokio::time::timeout(POLL_WAIT, incoming.events.recv()).await {
                Err(_) => return Ok(next),
                Ok(event) => event,
            },
        };
        let mut event = Some(first.unwrap_or(Event::Closed(Closed { code: 1006, reason: "Connection lost".into() })));
        while let Some(current) = event.take() {
            match current {
                Event::Frame(frame) => {
                    if !next.messages.is_empty() && size + frame.size() > MAX_BATCH {
                        incoming.held = Some(Event::Frame(frame));
                        break;
                    }
                    size += frame.size();
                    socket.in_bytes.fetch_sub(frame.size(), Ordering::AcqRel);
                    next.messages.push(frame);
                }
                Event::Closed(closed) => {
                    next.closed = Some(closed);
                    break;
                }
            }
            event = incoming.events.try_recv().ok();
        }
        if next.closed.is_some() {
            self.remove(id);
        }
        Ok(next)
    }

    pub fn socket_send(
        &self,
        owner: &Owner,
        id: u64,
        text: Option<String>,
        binary: Option<String>,
    ) -> Result<(), String> {
        let socket = self.socket(owner, id)?;
        let message = match (text, binary) {
            (Some(text), None) if text.len() <= MAX_MESSAGE => Message::Text(text.into()),
            (None, Some(binary)) if binary.len() <= b64_len(MAX_MESSAGE) => {
                let bytes = B64.decode(binary).map_err(|_| "The message was not readable.".to_owned())?;
                Message::Binary(bytes.into())
            }
            _ => return Err("Send text or bytes, one at a time, of at most 2 MiB.".into()),
        };
        let size = message.len();
        let queued = socket.out_bytes.fetch_add(size, Ordering::AcqRel);
        if queued + size > MAX_QUEUED {
            socket.out_bytes.fetch_sub(size, Ordering::AcqRel);
            return Err("Too much is waiting to be sent on this connection.".into());
        }
        socket.outgoing.try_send(message).map_err(|_| {
            socket.out_bytes.fetch_sub(size, Ordering::AcqRel);
            "This connection is closed or too busy.".to_owned()
        })
    }

    pub fn socket_close(&self, owner: &Owner, id: u64) {
        if self.socket(owner, id).is_ok() {
            self.remove(id);
        }
    }

    /// Close every socket of `window`'s page, now and still connecting: it navigated, reloaded or closed.
    pub fn close_window(&self, window: &str) {
        self.bump(format!("win:{window}"));
        self.close_where(|s| s.owner.window == window);
        // Its calls in flight end unsent, and cancels kept for it go.
        self.flights.lock().unwrap().retain(|(w, _, _), flight| {
            if w != window {
                return true;
            }
            flight.cancel();
            false
        });
    }

    fn close_where(&self, which: impl Fn(&Socket) -> bool) {
        let ids: Vec<u64> = self.sockets.lock().unwrap().iter().filter(|(_, s)| which(s)).map(|(id, _)| *id).collect();
        for id in ids {
            self.remove(id);
        }
    }

    fn remove(&self, id: u64) {
        let Some(socket) = self.sockets.lock().unwrap().remove(&id) else { return };
        // Its place is free at once; the task sends the close frame and ends, and one stuck on a dead
        // connection is stopped.
        drop(socket.slot.lock().unwrap().take());
        let _ = socket.outgoing.try_send(Message::Close(None));
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            socket.task.abort();
        });
    }

    #[cfg(test)]
    pub(crate) fn open_count(&self) -> usize {
        self.open_sockets.load(Ordering::Acquire)
    }
}

type Stream = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// One socket's traffic: what the page sends goes out in order, and what is heard is queued for the page
/// within `MAX_QUEUED` bytes. A page that stops reading is cut off rather than left to grow the queue.
async fn pump(
    stream: Stream,
    mut to_send: mpsc::Receiver<Message>,
    heard: mpsc::Sender<Event>,
    out_bytes: Arc<AtomicUsize>,
    in_bytes: Arc<AtomicUsize>,
) {
    let (mut sink, mut source) = stream.split();
    let closed = loop {
        tokio::select! {
            out = to_send.recv() => match out {
                Some(message) => {
                    let closing = matches!(message, Message::Close(_));
                    let size = message.len();
                    let _ = out_bytes.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| Some(n.saturating_sub(size)));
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
                let size = frame.size();
                let over = in_bytes.fetch_add(size, Ordering::AcqRel) + size > MAX_QUEUED;
                if over || heard.try_send(Event::Frame(frame)).is_err() {
                    let _ = sink.send(Message::Close(Some(CloseFrame { code: CloseCode::Policy, reason: "The app stopped reading".into() }))).await;
                    break Closed { code: 1008, reason: "The app stopped reading".into() };
                }
            }
        }
    };
    let _ = heard.send(Event::Closed(closed)).await;
}

enum Capped {
    TooLarge,
    Failed(reqwest::Error),
}

/// A body of at most `max` bytes, refused by its declared length before any of it is read.
async fn read_capped(mut answer: reqwest::Response, max: usize) -> Result<Vec<u8>, Capped> {
    if answer.content_length().is_some_and(|n| n > max as u64) {
        return Err(Capped::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = answer.chunk().await.map_err(Capped::Failed)? {
        if bytes.len() + chunk.len() > max {
            return Err(Capped::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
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
pub async fn remote_home_sign_in(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    endpoint: String,
    device: String,
) -> Result<String, String> {
    homes.sign_in(&auth_ref, &endpoint, &device, cloud::open_in_browser).await
}

#[tauri::command]
pub fn remote_home_sign_in_cancel(homes: State<'_, RemoteHomes>) {
    if let Some(waiting) = homes.signing_in.lock().unwrap().as_ref() {
        waiting.notify_one();
    }
}

#[tauri::command]
pub async fn remote_home_redeem(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    endpoint: String,
    code: String,
    device: String,
) -> Result<Redeemed, String> {
    homes.redeem(&auth_ref, &endpoint, &code, &device).await
}

#[tauri::command]
pub async fn remote_home_forget(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    endpoint: String,
) -> Result<(), String> {
    homes.forget(&auth_ref, &endpoint).await
}

#[tauri::command]
pub async fn remote_home_runner(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    endpoint: String,
    action: RunnerAction,
    code: Option<String>,
    workspace_id: Option<String>,
) -> Result<RunnerStatus, String> {
    homes
        .runner(auth_ref, endpoint, action, code, workspace_id)
        .await
        .map_err(|_| "Could not run agents for this home.".into())
}

#[tauri::command]
pub async fn remote_home_status(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    endpoint: String,
) -> Result<Status, String> {
    homes.status(&auth_ref, &endpoint).await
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
#[allow(clippy::too_many_arguments)]
pub async fn remote_home_fetch(
    window: tauri::WebviewWindow,
    homes: State<'_, RemoteHomes>,
    page: String,
    request: String,
    auth_ref: String,
    endpoint: String,
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
) -> Result<Answer, String> {
    let owner = Owner::new(window.label(), &page)?;
    homes.fetch_for(&owner, &request, &auth_ref, &endpoint, &method, &path, &headers, body.as_deref()).await
}

#[tauri::command]
pub async fn remote_home_cancel(
    window: tauri::WebviewWindow,
    homes: State<'_, RemoteHomes>,
    page: String,
    request: String,
) -> Result<(), String> {
    homes.cancel(&Owner::new(window.label(), &page)?, &request);
    Ok(())
}

#[tauri::command]
pub async fn remote_home_broadcast(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    endpoint: String,
    pass: String,
    body: String,
) -> Result<u16, String> {
    homes.broadcast(&auth_ref, &endpoint, &pass, &body).await
}

#[tauri::command]
pub async fn remote_home_socket_open(
    window: tauri::WebviewWindow,
    homes: State<'_, RemoteHomes>,
    page: String,
    auth_ref: String,
    endpoint: String,
    path: String,
) -> Result<u64, String> {
    homes.socket_open(Owner::new(window.label(), &page)?, &auth_ref, &endpoint, &path).await
}

#[tauri::command]
pub async fn remote_home_socket_next(
    window: tauri::WebviewWindow,
    homes: State<'_, RemoteHomes>,
    page: String,
    id: u64,
) -> Result<Next, String> {
    homes.socket_next(&Owner::new(window.label(), &page)?, id).await
}

#[tauri::command]
pub async fn remote_home_socket_send(
    window: tauri::WebviewWindow,
    homes: State<'_, RemoteHomes>,
    page: String,
    id: u64,
    text: Option<String>,
    binary: Option<String>,
) -> Result<(), String> {
    homes.socket_send(&Owner::new(window.label(), &page)?, id, text, binary)
}

#[tauri::command]
pub async fn remote_home_socket_close(
    window: tauri::WebviewWindow,
    homes: State<'_, RemoteHomes>,
    page: String,
    id: u64,
) -> Result<(), String> {
    homes.socket_close(&Owner::new(window.label(), &page)?, id);
    Ok(())
}

#[tauri::command]
pub async fn remote_home_move(
    homes: State<'_, RemoteHomes>,
    moving: State<'_, Arc<moving::Moving>>,
    direction: moving::Direction,
    auth_ref: String,
    endpoint: String,
    name: String,
) -> Result<krnl_api::moves::client::Progress, String> {
    let remote = moving::remote(&homes, &auth_ref, &endpoint, &name).await?;
    let journal = moving::Journal { direction, auth_ref, endpoint, name: remote.name.clone() };
    moving.start(journal, remote)
}

#[tauri::command]
pub async fn remote_home_move_status(
    moving: State<'_, Arc<moving::Moving>>,
) -> Result<Option<krnl_api::moves::client::Progress>, String> {
    Ok(moving.status())
}

#[tauri::command]
pub async fn remote_home_move_cancel(moving: State<'_, Arc<moving::Moving>>) -> Result<bool, String> {
    Ok(moving.cancel())
}

#[tauri::command]
pub async fn remote_home_move_finish(
    homes: State<'_, RemoteHomes>,
    moving: State<'_, Arc<moving::Moving>>,
    direction: moving::Direction,
    auth_ref: String,
    endpoint: String,
    name: String,
) -> Result<(), String> {
    let remote = moving::remote(&homes, &auth_ref, &endpoint, &name).await?;
    moving.finish(direction, remote).await
}

/// A move that did not end (the app quit in the middle, or putting things back could not reach a home).
#[tauri::command]
pub async fn remote_home_move_interrupted(
    moving: State<'_, Arc<moving::Moving>>,
) -> Result<Option<moving::Interrupted>, String> {
    Ok(moving.interrupted())
}

/// Sort out the move that did not end: finish it, or put both homes back. `anyway` lets the source take
/// changes again without checking the other home, for one that is gone for good.
#[tauri::command]
pub async fn remote_home_move_resume(
    homes: State<'_, RemoteHomes>,
    moving: State<'_, Arc<moving::Moving>>,
    anyway: bool,
) -> Result<krnl_api::moves::client::Recovered, String> {
    moving.resume(&homes, anyway).await
}

/// Sign this device in to KRNL Cloud in the system browser. `device` names it on the dashboard.
#[tauri::command]
pub async fn cloud_sign_in(homes: State<'_, RemoteHomes>, device: String) -> Result<cloud::Account, String> {
    homes.cloud.sign_in(&homes.keychain, &device, cloud::open_in_browser).await
}

/// Stop waiting for the browser sign-in.
#[tauri::command]
pub async fn cloud_sign_in_cancel(homes: State<'_, RemoteHomes>) -> Result<(), String> {
    homes.cloud.cancel();
    Ok(())
}

/// The signed-in KRNL Cloud account and its workspaces, or null. With `list` false, only what this device
/// keeps (no workspaces), and KRNL Cloud is not asked: for deciding what the page offers.
#[tauri::command]
pub async fn cloud_account(
    homes: State<'_, RemoteHomes>,
    list: Option<bool>,
) -> Result<Option<cloud::Account>, String> {
    if list == Some(false) {
        return homes.cloud.saved(&homes.keychain).await;
    }
    homes.cloud.status(&homes.keychain).await
}

#[tauri::command]
pub async fn cloud_sign_out(homes: State<'_, RemoteHomes>) -> Result<(), String> {
    homes.cloud.sign_out(&homes.keychain).await
}

/// Keep a KRNL Cloud workspace as a home.
#[tauri::command]
pub async fn cloud_home_save(
    homes: State<'_, RemoteHomes>,
    auth_ref: String,
    endpoint: String,
    workspace: String,
) -> Result<(), String> {
    homes.save_cloud(&auth_ref, &endpoint, &workspace).await
}

/// Open a KRNL Cloud dashboard page in the system browser: `dashboard`, or a workspace's `billing`.
#[tauri::command]
pub async fn cloud_open(page: String, workspace: Option<String>) -> Result<(), String> {
    let url = cloud::dashboard_page(&cloud::dashboard(), &page, workspace.as_deref())?;
    if cloud::open_in_browser(&url) {
        Ok(())
    } else {
        Err("KRNL OS could not open your browser.".into())
    }
}

fn capability(origin: &str) -> CapabilityBuilder {
    COMMANDS.iter().fold(
        CapabilityBuilder::new("remote-homes").local(false).remote(format!("{origin}/*")).window("main-*"),
        |cap, command| cap.permission(format!("allow-{}", command.replace('_', "-"))),
    )
}

/// Keep the remote homes' state, and grant their commands to the main windows on this launch's loopback origin.
/// `token` is the core's launch token and `db` its database, for moving this computer's home.
pub fn install(app: &AppHandle, profile: &str, origin: &str, token: &str, db: &std::path::Path) -> tauri::Result<()> {
    let mut homes = RemoteHomes::new(profile);
    let runners = Arc::new(Runners::new(db));
    homes.cloud.runners = Some(runners.clone());
    homes.runners = Some(runners);
    tauri::async_runtime::spawn(homes.sign_outs.clone().run());
    app.manage(homes);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move { handle.state::<RemoteHomes>().resume_runners().await });
    match moving::Moving::new(origin, token, db) {
        Ok(moving) => {
            app.manage(Arc::new(moving));
        }
        Err(error) => tracing::warn!(%error, "moving a home is not available"),
    }
    app.add_capability(capability(origin))
}

/// A window's page started loading another page, or the window closed: its sockets go.
pub fn page_gone<R: tauri::Runtime>(app: &AppHandle<R>, window: &str) {
    if let Some(homes) = app.try_state::<RemoteHomes>() {
        homes.close_window(window);
    }
}

#[cfg(test)]
mod tests;
