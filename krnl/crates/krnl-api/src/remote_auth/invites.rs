//! Invites for a self-hosted server (`--auth-mode token`): an admin makes a one-use invite that ends
//! after a set time, and the device it is given to trades it for a bearer token of its own, so nobody
//! edits a tokens file to let a new laptop in, and each device can be signed out on its own.
//!
//! - `POST /api/admin/invites` (an admin: a static token marked `admin`, a device invited as one, or
//!   `KRNL_ADMIN_TOKEN`) makes an invite for a person: `{ "forSelf": true }` for another device of the
//!   caller's own, or `{ "id", "name", "email", "admin" }` for someone else, with `expiresInSecs` (an
//!   hour to seven days, a day by default). It answers the invite's code once, `krnli1.` and 256 random
//!   bits, and the link `<public origin>/auth/invite#<code>` when the core knows its public origin. The
//!   code sits after `#`, so a browser opening the link never sends it anywhere. `GET` lists the
//!   invites not yet used, `DELETE /api/admin/invites/{id}` withdraws one.
//! - `POST /api/invites/redeem` with `{ "code", "device" }` needs no sign-in: the code is the proof. It
//!   uses the invite up (it can never be used again, whatever happens next) and answers a device token,
//!   `krnld1.` and 256 random bits, that signs in as the person the invite named. The desktop's Add home
//!   dialog calls it and keeps the token in the keychain (krnl-desktop remote_homes.rs `redeem`).
//! - `GET /api/admin/devices` lists the device tokens, and `DELETE /api/admin/devices/{id}` revokes one:
//!   its next request is refused. A realtime pass it already holds ends within its ten minutes. The
//!   invites that device made and nobody has used yet are withdrawn with it, so a lost or stolen admin
//!   device leaves no invite behind.
//! - `GET /auth/invite` is a plain page for a link opened in a browser: it says to paste the link into
//!   the desktop app.
//!
//! A device token is a bearer token for the API only. It does not sign a browser in at `/auth/sign-in`,
//! so no session outlives its revocation.
//!
//! # A device's rights
//!
//! A device signs in as the person its invite named. Its rights are worked out on every request
//! (`RemoteAuth::device_rights`), not kept from the day of the invite. When the tokens file names that
//! person, the device has the rights the file gives them now: take `admin` away from a person, or limit
//! them to a workspace, and every device of theirs follows once the server reads the file again (at its
//! next start). A person the file named when they were invited, and no longer names, is gone: their
//! devices no longer sign in. A person only ever invited (no static token) has the rights the invite
//! gave, `admin` or not, until their devices are revoked.
//!
//! # Kept, compared, limited, logged
//!
//! Invites and device tokens are kept in the workspace database, in local tables of their own
//! (`remoteInvites`, `deviceTokens`), as the SHA-256 of the code or token, never the secret. A snapshot
//! export leaves them behind (snapshot.rs), as it does browser sessions: they are this server's. A
//! presented code or token is hashed and compared with every hash held, in constant time and without
//! stopping at a match. The admin routes are limited per caller within a sliding minute. Nothing here
//! logs a code or a token, nor anything derived from one.
//!
//! A code carries 256 random bits, so no rate of guessing finds one: the redeem limit is there to tell
//! a client sending junk to wait, not to stop guessing. It counts only the attempts that fail, per
//! address. A good code is never refused by it, so nobody sending junk, even through the same proxy
//! (every client behind Caddy has its address), can keep a real invite from being used. A failed
//! attempt only reads the database: it never waits on the write lock.
//! A fenced core (hosted.rs) writes nothing, so no invite is made or used and no device revoked while
//! the fence is up.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::Context as _;
use axum::extract::{ConnectInfo, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Extension;
use krnl_store::rusqlite::{params, Connection, OptionalExtension as _};
use krnl_store::Store;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::browser::random_token;
use super::session::blocking;
use super::{caller_from_value, caller_value, presented_token_ok, safe_id, Verified};
use crate::{json_answer, App, Identity};

/// What an invite's code starts with.
pub const INVITE_PREFIX: &str = "krnli1.";
/// What a device token starts with.
pub const DEVICE_PREFIX: &str = "krnld1.";

pub(crate) const REDEEM: &str = "/api/invites/redeem";
pub(crate) const PAGE: &str = "/auth/invite";
pub const ADMIN_INVITES: &str = "/api/admin/invites";
pub const ADMIN_DEVICES: &str = "/api/admin/devices";

/// How long an invite lasts unless told otherwise, and the shortest and longest it may.
const DEFAULT_TTL: u64 = 24 * 60 * 60;
const MIN_TTL: u64 = 60 * 60;
const MAX_TTL: u64 = 7 * 24 * 60 * 60;
/// The most invites waiting to be used, and device tokens, a server holds.
const MAX_PENDING: usize = 100;
const MAX_DEVICES: usize = 1000;
/// How often a device's last use is written down.
const SEEN_EVERY: u64 = 60 * 60;
/// The longest a device's name or an invite's note may be, in characters.
const MAX_LABEL: usize = 80;

/// Failed redeem attempts per address within `WINDOW`; past them a failure is answered with a wait.
const REDEEM_FAILURES: usize = 10;
/// Admin changes (make, withdraw, revoke) per caller within `WINDOW`.
const ADMIN_CHANGES: usize = 30;
const WINDOW: Duration = Duration::from_secs(60);
/// The most callers a limit remembers; past it, after dropping those it no longer needs, it refuses.
const MAX_REMEMBERED: usize = 16_384;

/// `made_by_device`: the device an admin made the invite from, if they used a device token.
/// `of_token`: whether the tokens file named the person when they were invited (`RemoteAuth::device_rights`).
const TABLES: &str = "create table if not exists remoteInvites (
         id text primary key, hash text not null unique, caller text not null, note text not null,
         created integer not null, expires integer not null, made_by text not null,
         made_by_device text, of_token integer not null default 0
     ) without rowid;
     create table if not exists deviceTokens (
         id text primary key, hash text not null unique, caller text not null, device text not null,
         created integer not null, last_used integer, invite text, of_token integer not null default 0
     ) without rowid;";

fn now() -> u64 {
    jiff::Timestamp::now().as_second().max(0) as u64
}

fn sha256(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

fn hash_of(text: &str) -> Option<[u8; 32]> {
    hex::decode(text).ok().and_then(|b| <[u8; 32]>::try_from(b).ok())
}

/// A short id for an invite or device, safe to show and log: it says nothing of the secret.
fn public_id(prefix: &str) -> String {
    let mut bytes = [0u8; 8];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut bytes);
    format!("{prefix}_{}", hex::encode(bytes))
}

fn plain_public_id(id: &str, prefix: &str) -> bool {
    id.len() == prefix.len() + 17
        && id.starts_with(prefix)
        && id.as_bytes()[prefix.len()] == b'_'
        && id[prefix.len() + 1..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// A name a person gave (a device, a note): trimmed, control characters dropped, at most `MAX_LABEL`.
fn label(text: &str) -> String {
    text.trim().chars().filter(|c| !c.is_control()).take(MAX_LABEL).collect::<String>().trim().to_owned()
}

// ----- How often -----

/// How many times each caller did something within a sliding window. Kept in memory: a restart
/// forgets it.
#[derive(Default)]
pub(crate) struct Limiter {
    seen: Mutex<HashMap<String, VecDeque<Instant>>>,
}

impl Limiter {
    /// Count one for `key`, unless it already had `most` within `WINDOW`: whether it was counted.
    pub(crate) fn take(&self, key: &str, most: usize) -> bool {
        let at = Instant::now();
        let mut seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        if seen.len() >= MAX_REMEMBERED && !seen.contains_key(key) {
            seen.retain(|_, times| times.back().is_some_and(|t| at.duration_since(*t) < WINDOW));
            if seen.len() >= MAX_REMEMBERED {
                return false;
            }
        }
        let times = seen.entry(key.to_owned()).or_default();
        while times.front().is_some_and(|t| at.duration_since(*t) >= WINDOW) {
            times.pop_front();
        }
        if times.len() >= most {
            return false;
        }
        times.push_back(at);
        true
    }
}

// ----- The device tokens held -----

struct Device {
    id: String,
    hash: [u8; 32],
    /// Who the invite named, with the rights it gave (`RemoteAuth::device_rights` has the rights now).
    verified: Verified,
    /// Whether the tokens file named that person when they were invited.
    of_token: bool,
    device: String,
    created: u64,
    invite: Option<String>,
    /// When it was last used, and when that was last written down (unix seconds).
    last_used: AtomicU64,
    saved_used: AtomicU64,
}

/// The device tokens this server holds (memory holds the same rows as the database), and the limits.
#[derive(Default)]
pub(crate) struct Invites {
    devices: RwLock<Vec<Arc<Device>>>,
    /// Changes to the device tokens, one at a time, each written down before memory holds it.
    changing: Mutex<()>,
    redeems: Limiter,
    admin: Limiter,
}

fn device_rows(conn: &Connection) -> anyhow::Result<Vec<Arc<Device>>> {
    let mut stmt =
        conn.prepare("select id, hash, caller, device, created, last_used, invite, of_token from deviceTokens")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            (r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?),
            (r.get::<_, i64>(4)?, r.get::<_, Option<i64>>(5)?, r.get::<_, Option<String>>(6)?, r.get::<_, bool>(7)?),
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let ((id, hash, caller, device), (created, last_used, invite, of_token)) = row?;
        let Some(hash) = hash_of(&hash) else { continue };
        let Some(verified) = serde_json::from_str(&caller).ok().as_ref().and_then(caller_from_value) else { continue };
        let used = last_used.unwrap_or(0).max(0) as u64;
        out.push(Arc::new(Device {
            id,
            hash,
            verified,
            of_token,
            device,
            created: created.max(0) as u64,
            invite,
            last_used: AtomicU64::new(used),
            saved_used: AtomicU64::new(used),
        }));
    }
    Ok(out)
}

fn tables_there(conn: &Connection) -> anyhow::Result<bool> {
    Ok(conn.query_row(
        "select count(*) = 2 from sqlite_master where type = 'table' and name in ('remoteInvites', 'deviceTokens')",
        [],
        |row| row.get(0),
    )?)
}

/// Copy this server's invites and device tokens from `store` into `staged`, a workspace about to take
/// this database's place (moves.rs): a snapshot leaves them behind, as they belong to the server it came
/// from, and the server it lands on keeps its own, so every device signed in to it stays signed in.
/// Answers how many rows were copied.
pub(crate) fn carry_into(store: &Store, staged: &Connection) -> anyhow::Result<usize> {
    use krnl_store::rusqlite::types::Value as Cell;
    const COPIED: [(&str, &str); 2] = [
        ("remoteInvites", "id, hash, caller, note, created, expires, made_by, made_by_device, of_token"),
        ("deviceTokens", "id, hash, caller, device, created, last_used, invite, of_token"),
    ];
    let rows: Vec<(&str, &str, Vec<Vec<Cell>>)> = store.read(|r| {
        if !tables_there(r.conn())? {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for (table, columns) in COPIED {
            let width = columns.split(',').count();
            let mut stmt = r.conn().prepare(&format!("select {columns} from {table}"))?;
            let found = stmt
                .query_map([], |row| (0..width).map(|i| row.get::<_, Cell>(i)).collect::<Result<Vec<_>, _>>())?
                .collect::<Result<Vec<_>, _>>()?;
            out.push((table, columns, found));
        }
        Ok(out)
    })?;
    staged.execute_batch(TABLES)?;
    let mut copied = 0;
    for (table, columns, found) in rows {
        let marks = vec!["?"; columns.split(',').count()].join(", ");
        let mut insert = staged.prepare(&format!("insert or replace into {table} ({columns}) values ({marks})"))?;
        for row in found {
            insert.execute(krnl_store::rusqlite::params_from_iter(row))?;
            copied += 1;
        }
    }
    Ok(copied)
}

impl Invites {
    /// Read the device tokens kept in `store` (`App::install_remote_auth`), making the tables the first
    /// time. A fenced core (`writable` false) only reads what is there.
    pub(crate) fn attach(&self, store: &Store, writable: bool) -> anyhow::Result<()> {
        let rows = if writable {
            store.write(|w| {
                let conn = w.conn();
                conn.execute_batch(TABLES)?;
                conn.execute("delete from remoteInvites where expires <= ?1", [now() as i64])?;
                device_rows(conn)
            })?
        } else {
            store.read(|r| if tables_there(r.conn())? { device_rows(r.conn()) } else { Ok(Vec::new()) })?
        };
        *self.devices.write().unwrap_or_else(|e| e.into_inner()) = rows;
        Ok(())
    }

    fn find(&self, token: &str) -> Option<Arc<Device>> {
        if !token.starts_with(DEVICE_PREFIX) || !presented_token_ok(token) {
            return None;
        }
        let presented = sha256(token);
        let devices = self.devices.read().unwrap_or_else(|e| e.into_inner());
        // Every hash is compared, a match or not, so the time taken says nothing of which one matched.
        let mut found = None;
        for device in devices.iter() {
            if bool::from(device.hash.ct_eq(&presented)) {
                found = Some(device.clone());
            }
        }
        found
    }

    /// Who a device token signs in, as the invite named them, and whether the tokens file named them
    /// then, if it is one this server holds (`RemoteAuth::device_rights` works out its rights now). Its
    /// use is noted in memory.
    pub(crate) fn verify(&self, token: &str) -> Option<(Verified, bool)> {
        let device = self.find(token)?;
        device.last_used.fetch_max(now(), Ordering::Relaxed);
        Some((device.verified.clone(), device.of_token))
    }

    /// The id of the device `token` is, if this server holds it: safe to show and log.
    pub(crate) fn id_of(&self, token: &str) -> Option<String> {
        self.find(token).map(|device| device.id.clone())
    }

    /// The device `token` is, when its last use is due to be written down (at most every `SEEN_EVERY`).
    fn use_due(&self, token: &str) -> Option<String> {
        let device = self.find(token)?;
        let used = device.last_used.load(Ordering::Relaxed);
        let saved = device.saved_used.load(Ordering::Relaxed);
        if used.saturating_sub(saved) < SEEN_EVERY {
            return None;
        }
        device
            .saved_used
            .compare_exchange(saved, used, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
            .then(|| device.id.clone())
    }

    fn count(&self) -> usize {
        self.devices.read().unwrap_or_else(|e| e.into_inner()).len()
    }

    #[cfg(test)]
    pub(crate) fn held(&self) -> usize {
        self.count()
    }
}

/// After a request a device token signed in: its last use, written down when due. Never waits on it.
pub(crate) fn note_use(app: &Arc<App>, token: &str) {
    if app.read_only() {
        return;
    }
    let Some(id) = app.remote_auth.invites.use_due(token) else { return };
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let at = now();
        let wrote = app.store.write(|w| {
            w.conn().execute("update deviceTokens set last_used = ?2 where id = ?1", params![id, at as i64])?;
            Ok(())
        });
        if let Err(e) = wrote {
            tracing::warn!("[auth] could not note a device's use: {e:#}");
        }
    });
}

// ----- The answers -----

fn answer(status: StatusCode, code: &str, message: &str) -> Response {
    json_answer(status, json!({ "ok": false, "error": code, "errorMessage": message }))
}

fn too_many() -> Response {
    let mut res =
        answer(StatusCode::TOO_MANY_REQUESTS, "rate_limited", "Too many requests. Wait a minute and try again.");
    res.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
    res
}

fn server_error(what: &str, e: anyhow::Error) -> Response {
    tracing::error!("[auth] {what}: {e:#}");
    answer(StatusCode::INTERNAL_SERVER_ERROR, "server", "Something went wrong on the server.")
}

fn user_json(v: &Verified) -> Value {
    json!({
        "id": v.identity.token_identifier,
        "name": v.identity.name,
        "email": v.identity.email,
        "admin": v.is_admin,
        "workspaceId": v.workspace_id,
    })
}

fn ms(secs: u64) -> u64 {
    secs * 1000
}

/// The admin making a change, as it is written down: who they signed in as, or the admin token.
fn admin_name(headers: &HeaderMap) -> String {
    super::verified_caller(headers).map_or_else(|| "admin token".to_owned(), |v| v.identity.token_identifier)
}

/// The device the admin signed in with, when it was a device token (`remote_auth::layer` names it).
fn caller_device(headers: &HeaderMap) -> Option<String> {
    let id = headers.get(super::VERIFIED_DEVICE)?.to_str().ok()?;
    plain_public_id(id, "dev").then(|| id.to_owned())
}

/// The answer for a caller who may not use these admin routes, or None for one who may.
fn not_admin(app: &App, headers: &HeaderMap) -> Option<Response> {
    (!crate::hosted::is_admin(app, headers))
        .then(|| json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" })))
}

/// The answer for an admin who made too many changes this minute, or None.
fn over_admin_limit(app: &App, headers: &HeaderMap) -> Option<Response> {
    let key = format!("admin:{}", admin_name(headers));
    (!app.remote_auth.invites.admin.take(&key, ADMIN_CHANGES)).then(too_many)
}

/// A JSON body of at most `limit` bytes, an object (an empty body is an empty object).
async fn body_of(req: Request, limit: usize) -> Option<Value> {
    let bytes = axum::body::to_bytes(req.into_body(), limit).await.ok()?;
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Some(json!({}));
    }
    serde_json::from_slice::<Value>(&bytes).ok().filter(Value::is_object)
}

// ----- Making invites -----

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Make {
    #[serde(default)]
    for_self: bool,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    admin: bool,
    #[serde(default)]
    expires_in_secs: Option<u64>,
    #[serde(default)]
    note: Option<String>,
}

/// Who an invite signs in, from what the admin asked: their own identity (`forSelf`), or the person
/// named. And whether the tokens file names that person: if it does, the rights it gives them are theirs
/// on every device, whatever the invite asked (`RemoteAuth::device_rights`).
fn invitee(app: &App, headers: &HeaderMap, make: &Make) -> Result<(Verified, bool), String> {
    let verified = if make.for_self {
        if make.id.is_some() || make.name.is_some() || make.email.is_some() {
            return Err("An invite for yourself names no one else.".into());
        }
        let me = super::verified_caller(headers).filter(|v| v.identity.token_identifier.starts_with("token|"));
        let me = me.ok_or("The admin token is no one: name the person this invite is for.")?;
        Verified { expires_at: None, is_admin: me.is_admin || make.admin, ..me }
    } else {
        let email = make.email.as_deref().map(str::trim).unwrap_or_default().to_owned();
        let id = make.id.as_deref().map(str::trim).filter(|i| !i.is_empty()).unwrap_or(&email).to_owned();
        if !safe_id(&id) {
            return Err("Name the person with an id or an email of letters, digits and . _ - @ +.".into());
        }
        if email.len() > 254 || email.chars().any(char::is_control) {
            return Err("That email is not one this server can keep.".into());
        }
        let name = make.name.as_deref().map(label).filter(|n| !n.is_empty()).unwrap_or_else(|| id.clone());
        Verified {
            identity: Identity { token_identifier: format!("token|{id}"), name, email },
            is_admin: make.admin,
            expires_at: None,
            workspace_id: None,
        }
    };
    let of_token = app.remote_auth.static_person(&verified.identity.token_identifier).is_some();
    let verified = app.remote_auth.device_rights(verified, of_token).ok_or("That person cannot be invited.")?;
    Ok((verified, of_token))
}

struct Made {
    id: String,
    code: String,
    expires: u64,
}

/// Who made an invite: the person (or the admin token), and the device they made it from, if any.
struct Maker {
    name: String,
    device: Option<String>,
}

fn make_invite(store: &Store, person: &(Verified, bool), note: &str, ttl: u64, by: &Maker) -> anyhow::Result<Made> {
    let at = now();
    let code = format!("{INVITE_PREFIX}{}", random_token());
    let id = public_id("inv");
    let expires = at + ttl;
    let caller = caller_value(&person.0).to_string();
    let hash = hex::encode(sha256(&code));
    let pending = store.write(|w| {
        let conn = w.conn();
        // A core that started fenced only read: the tables may not be there yet.
        conn.execute_batch(TABLES)?;
        conn.execute("delete from remoteInvites where expires <= ?1", [at as i64])?;
        let pending: i64 = conn.query_row("select count(*) from remoteInvites", [], |r| r.get(0))?;
        if pending as usize >= MAX_PENDING {
            return Ok(false);
        }
        conn.execute(
            "insert into remoteInvites (id, hash, caller, note, created, expires, made_by, made_by_device, of_token)
             values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![id, hash, caller, note, at as i64, expires as i64, by.name, by.device, person.1],
        )?;
        Ok(true)
    })?;
    anyhow::ensure!(pending, "too many invites are waiting");
    Ok(Made { id, code, expires })
}

fn invite_link(app: &App, code: &str) -> Option<String> {
    let origin = app.public_origin.get()?.origin().ascii_serialization();
    Some(format!("{origin}{PAGE}#{code}"))
}

/// `GET /api/admin/invites`: the invites not yet used. `POST`: a new one (see the module's documentation).
pub(crate) async fn admin_invites(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Some(no) = not_admin(&app, req.headers()) {
        return no;
    }
    match *req.method() {
        Method::GET => list_invites(&app).await,
        Method::POST => post_invite(&app, req).await,
        _ => crate::no_route(),
    }
}

async fn list_invites(app: &Arc<App>) -> Response {
    let found = blocking(app, |app| {
        app.store.read(|r| {
            let conn = r.conn();
            if !tables_there(conn)? {
                return Ok(Vec::new());
            }
            let mut stmt = conn.prepare(
                "select id, caller, note, created, expires, made_by, made_by_device from remoteInvites
                 where expires > ?1 order by created desc",
            )?;
            let rows = stmt.query_map([now() as i64], |r| {
                Ok((
                    (r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?),
                    (r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, r.get::<_, String>(5)?, r.get::<_, Option<String>>(6)?),
                ))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let ((id, caller, note), (created, expires, made_by, made_by_device)) = row?;
                let Some(v) = serde_json::from_str(&caller).ok().as_ref().and_then(caller_from_value) else { continue };
                out.push(json!({
                    "id": id, "user": user_json(&v), "note": note, "madeBy": made_by, "madeByDevice": made_by_device,
                    "createdAt": ms(created.max(0) as u64), "expiresAt": ms(expires.max(0) as u64),
                }));
            }
            Ok(out)
        })
    })
    .await;
    match found {
        Ok(invites) => json_answer(StatusCode::OK, json!({ "ok": true, "invites": invites })),
        Err(e) => server_error("could not list invites", e),
    }
}

async fn post_invite(app: &Arc<App>, req: Request) -> Response {
    let headers = req.headers().clone();
    if let Some(no) = over_admin_limit(app, &headers) {
        return no;
    }
    let bad = |why: &str| answer(StatusCode::BAD_REQUEST, "bad_request", why);
    let Some(body) = body_of(req, 4096).await else { return bad("Send a JSON object.") };
    let make: Make = match serde_json::from_value(body) {
        Ok(make) => make,
        Err(_) => return bad("Send forSelf, or id, name, email and admin, with expiresInSecs and note."),
    };
    let ttl = make.expires_in_secs.unwrap_or(DEFAULT_TTL);
    if !(MIN_TTL..=MAX_TTL).contains(&ttl) {
        return bad("An invite lasts from an hour to seven days.");
    }
    let person = match invitee(app, &headers, &make) {
        Ok(person) => person,
        Err(why) => return bad(&why),
    };
    let verified = person.0.clone();
    let note = make.note.as_deref().map(label).unwrap_or_default();
    let by = Maker { name: admin_name(&headers), device: caller_device(&headers) };
    let made_by = match &by.device {
        Some(device) => format!("{} (device {device})", by.name),
        None => by.name.clone(),
    };
    let made = blocking(app, move |app| make_invite(&app.store, &person, &note, ttl, &by)).await;
    match made {
        Ok(made) => {
            tracing::info!("[auth] {made_by} made invite {} for {}", made.id, verified.identity.token_identifier);
            json_answer(
                StatusCode::OK,
                json!({
                    "ok": true,
                    "id": made.id,
                    "code": made.code,
                    "link": invite_link(app, &made.code),
                    "user": user_json(&verified),
                    "expiresAt": ms(made.expires),
                }),
            )
        }
        Err(e) if e.to_string() == "too many invites are waiting" => answer(
            StatusCode::CONFLICT,
            "too_many_invites",
            "Too many invites are waiting to be used. Withdraw some first.",
        ),
        Err(e) => server_error("could not make an invite", e),
    }
}

/// `DELETE /api/admin/invites/{id}`: the invite can no longer be used.
pub(crate) async fn admin_invite(State(app): State<Arc<App>>, Path(id): Path<String>, req: Request) -> Response {
    if let Some(no) = not_admin(&app, req.headers()) {
        return no;
    }
    if req.method() != Method::DELETE {
        return crate::no_route();
    }
    if let Some(no) = over_admin_limit(&app, req.headers()) {
        return no;
    }
    if !plain_public_id(&id, "inv") {
        return answer(StatusCode::NOT_FOUND, "not_found", "There is no such invite.");
    }
    let who = admin_name(req.headers());
    let gone = {
        let id = id.clone();
        blocking(&app, move |app| {
            app.store.write(|w| {
                if !tables_there(w.conn())? {
                    return Ok(0);
                }
                Ok(w.conn().execute("delete from remoteInvites where id = ?1", [&id])?)
            })
        })
        .await
    };
    match gone {
        Ok(0) => answer(StatusCode::NOT_FOUND, "not_found", "There is no such invite."),
        Ok(_) => {
            tracing::info!("[auth] {who} withdrew invite {id}");
            json_answer(StatusCode::OK, json!({ "ok": true }))
        }
        Err(e) => server_error("could not withdraw an invite", e),
    }
}

// ----- Using one -----

enum Redeemed {
    Device(Arc<Device>, String),
    Unknown,
    Expired,
    Full,
}

/// The invite `code` is, if one is waiting: only a read, so junk never waits on the write lock. Every
/// hash is compared, without stopping at a match.
fn invite_of(app: &App, code: &str) -> anyhow::Result<Option<String>> {
    let presented = sha256(code);
    app.store.read(|r| {
        let conn = r.conn();
        if !tables_there(conn)? {
            return Ok(None);
        }
        let mut stmt = conn.prepare("select id, hash from remoteInvites")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut found = None;
        for (id, hash) in rows {
            let Some(hash) = hash_of(&hash) else { continue };
            if bool::from(hash.ct_eq(&presented)) {
                found = Some(id);
            }
        }
        Ok(found)
    })
}

fn redeem_code(app: &App, code: &str, device: &str) -> anyhow::Result<Redeemed> {
    let Some(invite) = invite_of(app, code)? else { return Ok(Redeemed::Unknown) };
    let invites = &app.remote_auth.invites;
    let _one = invites.changing.lock().unwrap_or_else(|e| e.into_inner());
    let at = now();
    let token = format!("{DEVICE_PREFIX}{}", random_token());
    let device_id = public_id("dev");
    let full = invites.count() >= MAX_DEVICES;
    let outcome = app.store.write(|w| {
        let conn = w.conn();
        // Read again under the write lock: it may have been used or withdrawn since.
        let row = conn
            .query_row("select caller, expires, of_token from remoteInvites where id = ?1", [&invite], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, bool>(2)?))
            })
            .optional()?;
        let Some((caller, expires, of_token)) = row else { return Ok(Err(Redeemed::Unknown)) };
        if expires.max(0) as u64 <= at {
            conn.execute("delete from remoteInvites where id = ?1", [&invite])?;
            return Ok(Err(Redeemed::Expired));
        }
        if full {
            return Ok(Err(Redeemed::Full));
        }
        let verified = serde_json::from_str(&caller)
            .ok()
            .as_ref()
            .and_then(caller_from_value)
            .context("an invite's person could not be read")?;
        // Used up before the token is made: one invite, one device, whatever two callers race to do.
        anyhow::ensure!(
            conn.execute("delete from remoteInvites where id = ?1", [&invite])? == 1,
            "the invite went while it was used"
        );
        conn.execute(
            "insert into deviceTokens (id, hash, caller, device, created, last_used, invite, of_token)
             values (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7)",
            params![device_id, hex::encode(sha256(&token)), caller, device, at as i64, invite, of_token],
        )?;
        Ok(Ok((verified, of_token)))
    })?;
    let (verified, of_token) = match outcome {
        Err(refused) => return Ok(refused),
        Ok(made) => made,
    };
    let device = Arc::new(Device {
        id: device_id,
        hash: sha256(&token),
        verified,
        of_token,
        device: device.to_owned(),
        created: at,
        invite: Some(invite),
        last_used: AtomicU64::new(at),
        saved_used: AtomicU64::new(at),
    });
    invites.devices.write().unwrap_or_else(|e| e.into_inner()).push(device.clone());
    Ok(Redeemed::Device(device, token))
}

/// `POST /api/invites/redeem` with `{ "code", "device" }`: a device token for the person the invite names.
pub(crate) async fn redeem(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    req: Request,
) -> Response {
    if req.method() != Method::POST {
        return crate::no_route();
    }
    let address = crate::pair::client_address(peer.map(|Extension(ConnectInfo(a))| a)).unwrap_or_default();
    // Only a failure is counted: past `REDEEM_FAILURES`, a failure is answered with a wait instead.
    let failed = |answer: Response| {
        if app.remote_auth.invites.redeems.take(&format!("ip:{address}"), REDEEM_FAILURES) {
            answer
        } else {
            too_many()
        }
    };
    let bad = || answer(StatusCode::BAD_REQUEST, "bad_request", "Send { code, device }.");
    let Some(body) = body_of(req, 4096).await else { return failed(bad()) };
    let (Some(code), device) = (body["code"].as_str().map(str::trim), body["device"].as_str()) else {
        return failed(bad());
    };
    let device = label(device.unwrap_or_default());
    let device = if device.is_empty() { "A device".to_owned() } else { device };
    let invalid = || {
        answer(
            StatusCode::UNAUTHORIZED,
            "invite_invalid",
            "This invite is not one this server knows. It may have been used already.",
        )
    };
    if !code.starts_with(INVITE_PREFIX) || !presented_token_ok(code) {
        return failed(invalid());
    }
    let code = code.to_owned();
    match blocking(&app, move |app| redeem_code(app, &code, &device)).await {
        Ok(Redeemed::Device(device, token)) => {
            tracing::info!(
                "[auth] invite {} was used: device {} now signs in as {}",
                device.invite.as_deref().unwrap_or_default(),
                device.id,
                device.verified.identity.token_identifier
            );
            json_answer(
                StatusCode::OK,
                json!({ "ok": true, "token": token, "deviceId": device.id, "user": user_json(&device.verified) }),
            )
        }
        Ok(Redeemed::Unknown) => failed(invalid()),
        Ok(Redeemed::Expired) => {
            failed(answer(StatusCode::GONE, "invite_expired", "This invite has run out. Ask for a new one."))
        }
        Ok(Redeemed::Full) => answer(
            StatusCode::CONFLICT,
            "too_many_devices",
            "This server holds as many device tokens as it can. Ask its admin to revoke some.",
        ),
        Err(e) => server_error("could not use an invite", e),
    }
}

// ----- The devices -----

/// `GET /api/admin/devices`: the device tokens this server holds.
pub(crate) async fn admin_devices(State(app): State<Arc<App>>, req: Request) -> Response {
    if let Some(no) = not_admin(&app, req.headers()) {
        return no;
    }
    if req.method() != Method::GET {
        return crate::no_route();
    }
    let mut devices: Vec<Arc<Device>> =
        app.remote_auth.invites.devices.read().unwrap_or_else(|e| e.into_inner()).clone();
    devices.sort_by(|a, b| b.created.cmp(&a.created));
    let list: Vec<Value> = devices
        .iter()
        .map(|d| {
            let used = d.last_used.load(Ordering::Relaxed);
            // Its rights now; a device whose person the tokens file no longer names signs no one in.
            let now = app.remote_auth.device_rights(d.verified.clone(), d.of_token);
            let user = now.clone().unwrap_or_else(|| Verified { is_admin: false, ..d.verified.clone() });
            json!({
                "id": d.id, "device": d.device, "user": user_json(&user), "invite": d.invite,
                "signsIn": now.is_some(), "createdAt": ms(d.created), "lastUsedAt": (used > 0).then(|| ms(used)),
            })
        })
        .collect();
    json_answer(StatusCode::OK, json!({ "ok": true, "devices": list }))
}

/// Revoke device `id`, and withdraw the invites made from it that nobody has used: whether it was held,
/// and how many invites went with it.
fn revoke(app: &App, id: &str) -> anyhow::Result<(bool, usize)> {
    let invites = &app.remote_auth.invites;
    let _one = invites.changing.lock().unwrap_or_else(|e| e.into_inner());
    let (gone, withdrawn) = app.store.write(|w| {
        let conn = w.conn();
        if !tables_there(conn)? {
            return Ok((0, 0));
        }
        let gone = conn.execute("delete from deviceTokens where id = ?1", [id])?;
        let withdrawn = conn.execute("delete from remoteInvites where made_by_device = ?1", [id])?;
        Ok((gone, withdrawn))
    })?;
    let mut devices = invites.devices.write().unwrap_or_else(|e| e.into_inner());
    let held = devices.len();
    devices.retain(|d| d.id != id);
    Ok((gone > 0 || devices.len() < held, withdrawn))
}

/// `DELETE /api/admin/devices/{id}`: the device's token signs no one in from now on.
pub(crate) async fn admin_device(State(app): State<Arc<App>>, Path(id): Path<String>, req: Request) -> Response {
    if let Some(no) = not_admin(&app, req.headers()) {
        return no;
    }
    if req.method() != Method::DELETE {
        return crate::no_route();
    }
    if let Some(no) = over_admin_limit(&app, req.headers()) {
        return no;
    }
    if !plain_public_id(&id, "dev") {
        return answer(StatusCode::NOT_FOUND, "not_found", "There is no such device.");
    }
    let who = admin_name(req.headers());
    let done = {
        let id = id.clone();
        blocking(&app, move |app| revoke(app, &id)).await
    };
    match done {
        Ok((false, _)) => answer(StatusCode::NOT_FOUND, "not_found", "There is no such device."),
        Ok((true, withdrawn)) => {
            tracing::info!("[auth] {who} revoked device {id}, withdrawing {withdrawn} invites made from it");
            json_answer(StatusCode::OK, json!({ "ok": true, "withdrawn": withdrawn }))
        }
        Err(e) => server_error("could not revoke a device", e),
    }
}

// ----- The page -----

const PAGE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

/// `GET /auth/invite`: what to do with an invite link opened in a browser. The code is after `#`, so it
/// never reaches this server.
pub(crate) async fn page() -> Response {
    let html = r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Invite · KRNL OS</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:15vh auto;padding:0 1rem;color:#111;background:#fff}
@media (prefers-color-scheme:dark){body{color:#eee;background:#111}}
</style></head>
<body><h1>You have an invite to a KRNL OS server</h1>
<p>Open the KRNL OS desktop app, choose <b>Add a remote home</b> in the workspace menu (or <b>Connect to a server</b> on first run), and paste this page's whole address, as it is in the address bar, into the invite field.</p>
<p>The invite works once, on one device, and runs out. If it has, ask for a new one.</p></body></html>"#;
    let mut res = (StatusCode::OK, html).into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(PAGE_CSP));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    res
}

// ----- The command line -----

/// One call to a running server's admin routes, as `krnl-serve invite` and `krnl-serve devices` make it:
/// to `server` (its own address, usually on this machine), naming `host` (an allowed host, when the server
/// keeps to some), signed with the admin token. The answer's status and JSON body.
pub async fn admin_call(
    server: &url::Url,
    host: Option<&str>,
    admin_token: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> anyhow::Result<(u16, Value)> {
    let url = server.join(path).context("not a path on the server")?;
    let mut headers = vec![
        ("authorization".to_owned(), format!("Bearer {admin_token}")),
        ("accept".to_owned(), "application/json".to_owned()),
    ];
    if let Some(host) = host {
        headers.push(("host".to_owned(), host.to_owned()));
    }
    let body = match body {
        Some(body) => {
            headers.push(("content-type".to_owned(), "application/json".to_owned()));
            bytes::Bytes::from(body.to_string())
        }
        None => bytes::Bytes::new(),
    };
    let answer = tokio::time::timeout(Duration::from_secs(30), async {
        let response = crate::storage_s3::exchange(&url, method, &headers, body).await?;
        crate::storage_s3::read_whole(response, 1024 * 1024).await
    })
    .await
    .map_err(|_| anyhow::anyhow!("the server did not answer in time"))??;
    let json = serde_json::from_slice(&answer.body).unwrap_or(Value::Null);
    Ok((answer.status, json))
}

#[cfg(test)]
mod tests;
