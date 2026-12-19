//! How a browser signs in to a hosted core and stays signed in, with nothing it can leak but a short-lived
//! token.
//!
//! - `GET /auth/sign-in` on a WorkOS core with its own WorkOS client sends the browser to WorkOS AuthKit,
//!   which sends it back to `/auth/callback` (authkit.rs). Elsewhere it is a plain page (no script):
//!   with one field on a token core, and on a WorkOS core without a client, a line saying where to sign in.
//! - `POST /auth/sign-in` takes the static token typed there (`--auth-mode token`), checks it, and answers
//!   with a session cookie, `__Host-krnl_session` (`Secure; HttpOnly; SameSite=Lax; Path=/`, no `Domain`,
//!   so no sibling host can plant or shadow it; `SameSite=None` when the dashboard below is on another
//!   site, so a browser keeps the cookie its cross-site fetch sets), and the readable hint
//!   `krnl_signed_in=1` the UI's first script looks for, then sends the browser to `/`. Only a core told
//!   it is reached over plain http on this machine (`--public-origin http://127.0.0.1:...`, `localhost`
//!   or `[::1]`: local development) names it `krnl_session`, without `Secure`. A request carrying the
//!   session cookie more than once is no session.
//! - `POST /auth/session` with `{ "token": ... }` does the same for any token this core verifies, a static
//!   token or a WorkOS access token: it is how a sign-in run elsewhere (a KRNL Cloud dashboard) hands a
//!   browser to the workspace's core. The cookie it sets never outlives the token it was made from. The
//!   dashboard may be on another origin of the same site when it is configured
//!   (`--workos-allowed-origin` / `KRNL_WORKOS_ALLOWED_ORIGIN`): that one exact origin, and no other, is
//!   answered with credentialed CORS here (a preflight included).
//! - `POST /api/auth/token` (JSON, from the page's own origin) trades the cookie for `{ user, accessToken,
//!   expiresAt }`: an access token good for ten minutes and no longer than the session, which the UI sends
//!   as its bearer token (hub/desktop/authkit.tsx). `POST /api/auth/signout` ends the session; for an
//!   AuthKit session it also answers `logoutUrl`, where WorkOS ends its own session.
//!
//! The cookie signs in nothing else: every other route still needs a bearer token, so no page on another
//! site can make a browser's request count as its person's. A sign-in or session request that a browser
//! says came from another site (`Origin`, `Sec-Fetch-Site`) is refused.
//!
//! # Kept across restarts
//!
//! AuthKit sessions (`/auth/callback`) are kept in the workspace database (encrypted at rest, as all of it
//! is), in a local table of their own, `browserSessions`, with the key access tokens are signed with
//! (`browserSessionKey`): one row per session, holding the SHA-256 of its id (never the id), who it signs
//! in, when it was last used, and WorkOS's refresh token and session id. They are read back when the core
//! starts, so a deploy signs no one out; memory holds the same rows, and every change is written before it
//! is used. A session read back is trusted for nothing until WorkOS refreshes it: the access token WorkOS
//! then gives is checked under this core's rules as they are now, and one they refuse ends the session.
//! A session made from a token (`/auth/sign-in`'s form, `/auth/session`) is held in memory only: it ends
//! with that token, after twelve hours at most, or when the core stops. An AuthKit session ends when WorkOS
//! refuses its refresh token, when its person signs out, or after thirty days unused. While the WorkOS
//! access token it holds is good, the access tokens it hands out end with it (ten minutes at most); then
//! `/api/auth/token` refreshes it at WorkOS first, so a person WorkOS no longer signs in is out within
//! minutes. A snapshot export leaves the sessions behind (snapshot.rs): they are this host's, as its
//! cookies are.
//!
//! A fenced core (hosted.rs) writes nothing, so while the fence is up no session is made and none is
//! refreshed; a session already made is still answered while its WorkOS access token lasts (one read back
//! at a start is not, as it has not been refreshed). Signing out
//! then forgets the session in memory and clears the cookies, but cannot delete its row: the browser no
//! longer holds the id, and the row ends by itself.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::Context as _;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use krnl_store::rusqlite::{params, Connection, OptionalExtension};
use krnl_store::Store;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::browser::{cookie, cookies, http_only_cookie, mac, random_key, random_token, request_origin_allowed};

use super::Verified;
use crate::{json_answer, App};

/// What a session's access token starts with.
pub(crate) const ACCESS_PREFIX: &str = "krnls1.";
/// The session cookie on plain-http local development only (`cookie_name`).
pub(crate) const COOKIE: &str = "krnl_session";
/// The session cookie everywhere else: the `__Host-` prefix makes the browser refuse it unless it is
/// `Secure`, `Path=/` and has no `Domain`.
pub(crate) const HOST_COOKIE: &str = "__Host-krnl_session";
pub(crate) const HINT: &str = "krnl_signed_in";
/// How long a session made from a token lasts at most, and an access token.
const SESSION_SECONDS: u64 = 12 * 60 * 60;
const ACCESS_SECONDS: u64 = 10 * 60;
/// How long an AuthKit session lasts unused.
pub(crate) const IDLE_SECONDS: u64 = 30 * 24 * 60 * 60;
/// How often a session's last use is written down, and its cookie sent again to last as long.
const SEEN_EVERY: u64 = 60 * 60;
/// A WorkOS access token this close to its end is refreshed first: more than the UI's own margin
/// (hub/desktop/authkit.tsx `MARGIN_MS`), so the UI's early fetch finds it due.
const REFRESH_MARGIN: u64 = 2 * 60;
/// The most sessions held; past it the one ending soonest is dropped.
const MAX_SESSIONS: usize = 10_000;

pub(crate) const SIGN_IN: &str = "/auth/sign-in";
pub(crate) const SESSION: &str = "/auth/session";
pub(crate) const TOKEN: &str = "/api/auth/token";
pub(crate) const SIGN_OUT: &str = "/api/auth/signout";

/// What a page says while the fence is up.
pub(crate) const MOVING: &str = "This workspace is moving to another server. Sign in again in a few minutes.";

/// The tables sessions are kept in (see the module's documentation).
const TABLES: &str = "create table if not exists browserSessions (
         id_hash text primary key, caller text not null, seen integer not null, ends integer,
         refresh text, sid text, access_until integer
     ) without rowid;
     create table if not exists browserSessionKey (id integer primary key check (id = 1), key text not null);";

/// What an AuthKit session keeps of WorkOS's sign-in: the refresh token, WorkOS's session id, and when
/// the access token it last verified runs out.
#[derive(Clone, Debug)]
pub(crate) struct WorkosLink {
    pub(crate) refresh: String,
    pub(crate) sid: Option<String>,
    pub(crate) access_until: u64,
}

#[derive(Clone)]
struct Live {
    verified: Verified,
    /// The original sign-in, in Unix seconds. Neither using nor refreshing this session moves it.
    /// Proof is in memory only. A restored session must sign in again before scheduling deletion.
    signed_in_at: Option<u64>,
    /// When it was last used (unix seconds).
    seen: u64,
    /// When it ends whatever happens: a session made from a token. None for an AuthKit session, which
    /// ends `IDLE_SECONDS` after it was last used.
    ends: Option<u64>,
    workos: Option<WorkosLink>,
}

impl Live {
    fn until(&self) -> u64 {
        self.ends.unwrap_or(self.seen + IDLE_SECONDS)
    }

    /// When what it hands out must end: the session's end, and for an AuthKit session the WorkOS access
    /// token's.
    fn good_until(&self) -> u64 {
        let until = self.until();
        self.workos.as_ref().map_or(until, |w| until.min(w.access_until))
    }
}

/// The sessions this core holds, by their id's hash, and the key its access tokens are signed with.
#[derive(Default)]
pub(crate) struct Sessions {
    key: OnceLock<[u8; 32]>,
    #[cfg(test)]
    pub(super) pinned_now: OnceLock<u64>,
    live: Mutex<HashMap<[u8; 32], Live>>,
    /// One WorkOS refresh at a time for each session: a refresh token may be used only once.
    refreshing: Mutex<HashMap<[u8; 32], Arc<tokio::sync::Mutex<()>>>>,
}

fn now() -> u64 {
    jiff::Timestamp::now().as_second().max(0) as u64
}

pub(super) fn hash(id: &str) -> [u8; 32] {
    Sha256::digest(id.as_bytes()).into()
}

/// Whether this core is reached over plain http on this machine, as its public origin says: local
/// development only. A public origin of `http://` on any other host still gets the `__Host-`, `Secure`
/// cookie: a session cookie is never sent in the clear across a network.
pub(crate) fn insecure(app: &App) -> bool {
    app.public_origin.get().is_some_and(plain_http_loopback)
}

/// `http://` on a loopback host (`localhost`, `127.0.0.1`, `[::1]`).
pub(crate) fn plain_http_loopback(origin: &url::Url) -> bool {
    origin.scheme() == "http" && origin.host_str().is_some_and(super::is_loopback)
}

/// The session cookie's name on this core (`HOST_COOKIE`, or `COOKIE` on plain http).
pub(crate) fn cookie_name(app: &App) -> &'static str {
    if insecure(app) {
        COOKIE
    } else {
        HOST_COOKIE
    }
}

/// Runs `f` off the async threads: it reads or writes the database.
pub(crate) async fn blocking<T: Send + 'static>(
    app: &Arc<App>,
    f: impl FnOnce(&App) -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<T> {
    let app = app.clone();
    tokio::task::spawn_blocking(move || f(&app)).await.context("a session write stopped")?
}

// ----- Kept in the database -----

fn load_rows(conn: &Connection, now: u64) -> anyhow::Result<Vec<([u8; 32], Live)>> {
    let mut stmt = conn.prepare("select id_hash, caller, seen, ends, refresh, sid from browserSessions")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, Option<i64>>(3)?,
            r.get::<_, Option<String>>(4)?,
            r.get::<_, Option<String>>(5)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id_hash, caller, seen, ends, refresh, sid) = row?;
        let Some(id_hash) = hex::decode(&id_hash).ok().and_then(|b| <[u8; 32]>::try_from(b).ok()) else { continue };
        let Some(mut verified) = serde_json::from_str(&caller).ok().as_ref().and_then(super::caller_from_value) else {
            continue;
        };
        // Only an AuthKit session is kept. What it last signed in as is not trusted: its WorkOS access token
        // counts as run out, so it hands out nothing until a refresh checks it under the rules as they are now.
        let Some(refresh) = refresh else { continue };
        verified.is_admin = false;
        let workos = Some(WorkosLink { refresh, sid, access_until: 0 });
        let live = Live {
            verified,
            signed_in_at: None,
            seen: seen.max(0) as u64,
            ends: ends.map(|e| e.max(0) as u64),
            workos,
        };
        if live.until() > now {
            out.push((id_hash, live));
        }
    }
    Ok(out)
}

fn caller_text(live: &Live) -> String {
    super::caller_value(&Verified { expires_at: None, ..live.verified.clone() }).to_string()
}

fn insert(store: &Store, id_hash: &[u8; 32], live: &Live) -> anyhow::Result<()> {
    let caller = caller_text(live);
    let link = live.workos.as_ref();
    store.write(|w| {
        w.conn().execute(
            "insert into browserSessions (id_hash, caller, seen, ends, refresh, sid, access_until)
             values (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                hex::encode(id_hash),
                caller,
                live.seen as i64,
                live.ends.map(|e| e as i64),
                link.map(|l| l.refresh.as_str()),
                link.and_then(|l| l.sid.as_deref()),
                link.map(|l| l.access_until as i64),
            ],
        )?;
        Ok(())
    })
}

fn forget(store: &Store, hashes: &[[u8; 32]]) -> anyhow::Result<()> {
    if hashes.is_empty() {
        return Ok(());
    }
    store.write(|w| {
        for id_hash in hashes {
            w.conn().execute("delete from browserSessions where id_hash = ?1", [hex::encode(id_hash)])?;
        }
        Ok(())
    })
}

impl Sessions {
    fn clock(&self) -> u64 {
        #[cfg(test)]
        if let Some(at) = self.pinned_now.get() {
            return *at;
        }
        now()
    }

    fn key(&self) -> [u8; 32] {
        *self.key.get_or_init(random_key)
    }

    /// Read the sessions kept in `store` (`App::install_remote_auth`), making their tables, and the key, the
    /// first time. A fenced core (`writable` false) only reads what is there.
    pub(crate) fn attach(&self, store: &Store, writable: bool) -> anyhow::Result<()> {
        let now = now();
        let (key, rows) = if writable {
            store.write(|w| {
                let conn = w.conn();
                conn.execute_batch(TABLES)?;
                let kept: Option<String> =
                    conn.query_row("select key from browserSessionKey where id = 1", [], |r| r.get(0)).optional()?;
                let key = match kept.and_then(|k| hex::decode(k).ok()).and_then(|b| <[u8; 32]>::try_from(b).ok()) {
                    Some(key) => key,
                    None => {
                        let key = random_key();
                        conn.execute(
                            "insert or replace into browserSessionKey (id, key) values (1, ?1)",
                            [hex::encode(key)],
                        )?;
                        key
                    }
                };
                conn.execute(
                    "delete from browserSessions where refresh is null or coalesce(ends, seen + ?1) <= ?2",
                    params![IDLE_SECONDS as i64, now as i64],
                )?;
                Ok((Some(key), load_rows(conn, now)?))
            })?
        } else {
            store.read(|r| {
                let conn = r.conn();
                let there: bool = conn.query_row(
                    "select exists(select 1 from sqlite_master where type = 'table' and name = 'browserSessions')",
                    [],
                    |row| row.get(0),
                )?;
                if !there {
                    return Ok((None, Vec::new()));
                }
                let kept: Option<String> =
                    conn.query_row("select key from browserSessionKey where id = 1", [], |r| r.get(0)).optional()?;
                let key = kept.and_then(|k| hex::decode(k).ok()).and_then(|b| <[u8; 32]>::try_from(b).ok());
                Ok((key, load_rows(conn, now)?))
            })?
        };
        if let Some(key) = key {
            anyhow::ensure!(self.key.set(key).is_ok() || self.key() == key, "the session key was already in use");
        }
        let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        live.extend(rows);
        Ok(())
    }

    /// A new session for `verified`: its id (the cookie's value) and when it ends. With `workos`, an AuthKit
    /// session, kept in `store` before it is used; without, one made from a token, held in memory only,
    /// which ends when that token does and in `SESSION_SECONDS` at most. On sign-in, retire the
    /// session this browser replaces so its old cookie and bearer cannot be replayed.
    pub(crate) fn create(
        &self,
        store: &Store,
        verified: Verified,
        workos: Option<WorkosLink>,
        signed_in_at: Option<u64>,
        replacing: Option<[u8; 32]>,
    ) -> anyhow::Result<(String, u64)> {
        let now = self.clock();
        let ends = match &workos {
            Some(_) => None,
            None => Some(verified.expires_at.map_or(now + SESSION_SECONDS, |e| e.min(now + SESSION_SECONDS))),
        };
        let session = Live { verified, signed_in_at: signed_in_at.filter(|at| *at <= now), seen: now, ends, workos };
        let id = random_token();
        let id_hash = hash(&id);
        let dropped: Vec<[u8; 32]> = {
            let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
            let mut dropped: Vec<[u8; 32]> =
                live.iter().filter(|(id, s)| s.until() <= now || Some(**id) == replacing).map(|(k, _)| *k).collect();
            if live.len() - dropped.len() >= MAX_SESSIONS {
                let soonest = live.iter().filter(|(_, s)| s.until() > now).min_by_key(|(_, s)| s.until());
                dropped.extend(soonest.map(|(k, _)| *k));
            }
            dropped
        };
        forget(store, &dropped)?;
        if session.workos.is_some() {
            insert(store, &id_hash, &session)?;
        }
        let until = session.until();
        let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        for gone in &dropped {
            live.remove(gone);
        }
        live.insert(id_hash, session);
        Ok((id, until))
    }

    fn by_hash(&self, id_hash: &[u8; 32]) -> Option<Live> {
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        live.get(id_hash).filter(|s| s.until() > now()).cloned()
    }

    /// Whether the session `id_hash` has not ended.
    pub(crate) fn live(&self, id_hash: &[u8; 32]) -> bool {
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        live.get(id_hash).is_some_and(|s| s.until() > now())
    }

    /// The session a request's cookie names, if it is live, and its id's hash.
    fn by_cookie(&self, headers: &HeaderMap, name: &str) -> Option<([u8; 32], Live)> {
        let id = cookie(headers, name).filter(|v| (20..=100).contains(&v.len()))?;
        let id_hash = hash(id);
        self.by_hash(&id_hash).map(|s| (id_hash, s))
    }

    /// Forget the sessions a request's cookies name, and delete them from `store` unless it may not be
    /// written. Answers WorkOS's session id for an AuthKit one.
    fn end(&self, store: &Store, writable: bool, headers: &HeaderMap, name: &str) -> Option<String> {
        let hashes: Vec<[u8; 32]> = cookies(headers, name).into_iter().map(hash).collect();
        let sid = {
            let mut live = self.live.lock().unwrap_or_else(|e| e.into_inner());
            let mut sid = None;
            for id_hash in &hashes {
                if let Some(gone) = live.remove(id_hash) {
                    sid = sid.or(gone.workos.and_then(|w| w.sid));
                }
            }
            sid
        };
        if writable {
            if let Err(e) = forget(store, &hashes) {
                tracing::error!("[auth] a session signed out of could not be deleted: {e:#}");
            }
        }
        sid
    }

    fn drop_one(&self, store: &Store, id_hash: &[u8; 32]) {
        self.live.lock().unwrap_or_else(|e| e.into_inner()).remove(id_hash);
        if let Err(e) = forget(store, &[*id_hash]) {
            tracing::error!("[auth] an ended session could not be deleted: {e:#}");
        }
    }

    /// Note that session `id_hash` was used at `seen`: that column alone, so a refresh made meanwhile is
    /// kept, and nothing for a session that has ended.
    fn touch(&self, store: &Store, id_hash: &[u8; 32], seen: u64) -> anyhow::Result<()> {
        store.write(|w| {
            w.conn().execute(
                "update browserSessions set seen = ?2 where id_hash = ?1",
                params![hex::encode(id_hash), seen as i64],
            )?;
            Ok(())
        })?;
        if let Some(s) = self.live.lock().unwrap_or_else(|e| e.into_inner()).get_mut(id_hash) {
            s.seen = s.seen.max(seen);
        }
        Ok(())
    }

    /// Keep a refreshed AuthKit `session`, in `store` and here, unless it has ended meanwhile (signed out):
    /// whether it had not.
    fn commit(&self, store: &Store, id_hash: &[u8; 32], session: Live) -> anyhow::Result<bool> {
        let caller = caller_text(&session);
        let link = session.workos.as_ref();
        let changed = store.write(|w| {
            Ok(w.conn().execute(
                "update browserSessions set caller = ?2, seen = ?3, refresh = ?4, sid = ?5, access_until = ?6
                 where id_hash = ?1",
                params![
                    hex::encode(id_hash),
                    caller,
                    session.seen as i64,
                    link.map(|l| l.refresh.as_str()),
                    link.and_then(|l| l.sid.as_deref()),
                    link.map(|l| l.access_until as i64),
                ],
            )?)
        })?;
        Ok(changed > 0 && self.replace(id_hash, session))
    }

    /// Put `session` in place of the one held as `id_hash`, if it is still held: whether it was.
    fn replace(&self, id_hash: &[u8; 32], session: Live) -> bool {
        match self.live.lock().unwrap_or_else(|e| e.into_inner()).get_mut(id_hash) {
            Some(held) => {
                *held = session;
                true
            }
            None => false,
        }
    }

    fn refresh_lock(&self, id_hash: &[u8; 32]) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.refreshing.lock().unwrap_or_else(|e| e.into_inner());
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        locks.retain(|k, lock| Arc::strong_count(lock) > 1 || live.contains_key(k));
        locks.entry(*id_hash).or_default().clone()
    }

    /// An access token for the session `id_hash`, ending in `ACCESS_SECONDS` or when the session's
    /// sign-in does (`Live::good_until`).
    fn access_token(&self, id_hash: &[u8; 32], good_until: u64) -> (String, u64) {
        let exp = (now() + ACCESS_SECONDS).min(good_until);
        let body = format!("{ACCESS_PREFIX}{}.{exp}", hex::encode(id_hash));
        let sig = mac(&self.key(), &body);
        (format!("{body}.{sig}"), exp)
    }

    /// Who an access token signs in: its signature good, not run out, and its session not ended.
    pub(crate) fn verify_access(&self, token: &str) -> Option<Verified> {
        let rest = token.strip_prefix(ACCESS_PREFIX)?;
        let mut parts = rest.split('.');
        let (id, exp, sig) = (parts.next()?, parts.next()?, parts.next()?);
        if parts.next().is_some() {
            return None;
        }
        let want = mac(&self.key(), &format!("{ACCESS_PREFIX}{id}.{exp}"));
        if !bool::from(want.as_bytes().ct_eq(sig.as_bytes())) {
            return None;
        }
        let exp: u64 = exp.parse().ok()?;
        if exp <= now() {
            return None;
        }
        let id_hash: [u8; 32] = hex::decode(id).ok()?.try_into().ok()?;
        let session = self.by_hash(&id_hash).filter(|s| s.good_until() > now())?;
        let mut verified = session.verified.clone();
        verified.expires_at = Some(exp.min(session.until()));
        Some(verified)
    }

    /// Check again inside the mutation. A request may have waited for a writer after authentication.
    pub(crate) fn recent(&self, browser: BrowserSession, subject: &str) -> bool {
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        let Some(session) = live.get(&browser.id_hash) else { return false };
        let now = self.clock();
        browser.expires_at > now
            && session.good_until() > now
            && session.verified.identity.token_identifier == subject
            && session
                .signed_in_at
                .and_then(|at| now.checked_sub(at))
                .is_some_and(|age| age <= crate::native_auth::FRESH.as_secs())
    }

    /// How many sessions are held (tests).
    #[cfg(test)]
    pub(crate) fn held(&self) -> usize {
        self.live.lock().unwrap().len()
    }
}

/// Only a verified browser bearer paired with its own HttpOnly cookie can prove a recent sign-in.
/// A raw token, a bearer replayed alone or another session for the same person cannot borrow it.
#[derive(Clone, Copy)]
pub(crate) struct BrowserSession {
    id_hash: [u8; 32],
    expires_at: u64,
}

impl BrowserSession {
    pub(super) fn from_verified(app: &App, headers: &HeaderMap, token: &str, verified: &Verified) -> Option<Self> {
        let (id, _) = token.strip_prefix(ACCESS_PREFIX)?.split_once('.')?;
        let id_hash = hash(cookie(headers, cookie_name(app))?);
        if id != hex::encode(id_hash) || !same_origin(app, headers) {
            return None;
        }
        Some(Self { id_hash, expires_at: verified.expires_at? })
    }
}

// ----- The routes -----

/// Whether a browser says this request came from this core's own pages: `Sec-Fetch-Site` same-origin
/// (or `none`, typed by the person), and an `Origin`, if any, naming this host or the public origin.
/// `Origin: null` (a sandboxed frame, or a page whose policy hides its origin) is never this core's: its
/// sign-in page sends `Referrer-Policy: same-origin` (`page`) so its own form names its origin.
fn same_origin(app: &App, headers: &HeaderMap) -> bool {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or_default();
    let public = app.public_origin.get();
    // A core whose public address is https is never this core over plain http: a page there could only be
    // one put in the way of the connection, so it signs no one in. Without a public address, either may be.
    let plain = public.is_none_or(|o| o.scheme() == "http");
    let public = public.map(|o| o.origin().ascii_serialization());
    request_origin_allowed(headers, |origin| {
        origin == format!("https://{host}")
            || (plain && origin == format!("http://{host}"))
            || public.as_deref() == Some(origin)
    })
}

/// The dashboard origin `--workos-allowed-origin` names, if any: the one other origin `/auth/session`
/// answers, with credentials.
pub(crate) fn allowed_dashboard<'h>(app: &App, headers: &'h HeaderMap) -> Option<&'h str> {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())?;
    let allowed = app.session_origin.get()?;
    (origin == allowed.as_str()).then_some(origin)
}

/// Checks a `--workos-allowed-origin`: one exact `https://host[:port]` (or `http://` on a loopback host).
pub fn parse_allowed_origin(text: &str) -> anyhow::Result<String> {
    let url = crate::storage::parse_public_origin(text)
        .map_err(|e| anyhow::anyhow!("{}", e.to_string().replace("--public-origin", "--workos-allowed-origin")))?;
    let host = url.host_str().unwrap_or_default();
    anyhow::ensure!(
        url.scheme() == "https" || super::is_loopback(host),
        "--workos-allowed-origin must be https:// (or http:// on this machine)"
    );
    Ok(url.origin().ascii_serialization())
}

/// Marks `res` readable, with credentials, by the allowed dashboard `origin`, and only by it.
fn dashboard_cors(mut res: Response, origin: &str) -> Response {
    let h = res.headers_mut();
    if let Ok(v) = HeaderValue::from_str(origin) {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
        h.insert(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, HeaderValue::from_static("true"));
    }
    h.append(header::VARY, HeaderValue::from_static("Origin"));
    res
}

/// Whether origins `a` and `b` are guaranteed to be the same site without a Public Suffix List:
/// identical scheme and identical host. Any different host (including a public suffix and its
/// subdomain such as `fly.dev` vs `ws.fly.dev`, or sibling subdomains) is treated as cross-site so
/// the browser never discards the session cookie on a credentialed fetch.
fn same_site(a: &url::Url, b: &url::Url) -> bool {
    let (Some(x), Some(y)) = (a.host_str(), b.host_str()) else { return false };
    a.scheme() == b.scheme() && x.eq_ignore_ascii_case(y)
}

/// Whether the dashboard that hands browsers sessions (`--workos-allowed-origin`) is another site than
/// this core's public origin (or this core has none to tell by): its fetch's answer sets the session
/// cookie, and a browser keeps a cookie a cross-site fetch sets only when it is `SameSite=None; Secure`.
pub(crate) fn cross_site_dashboard(app: &App) -> bool {
    let Some(dashboard) = app.session_origin.get().and_then(|o| url::Url::parse(o).ok()) else { return false };
    !app.public_origin.get().is_some_and(|public| same_site(public, &dashboard))
}

/// The cookies' attributes: `SameSite=Lax`, unless a dashboard on another site sets them
/// (`cross_site_dashboard`), when `SameSite=None` (always with `Secure`, which `None` needs).
fn cookie_attrs(app: &App) -> &'static str {
    if insecure(app) {
        "Path=/; SameSite=Lax"
    } else if cross_site_dashboard(app) {
        "Path=/; Secure; SameSite=None"
    } else {
        "Path=/; Secure; SameSite=Lax"
    }
}

fn session_cookies(app: &App, id: &str, expires: u64) -> [HeaderValue; 2] {
    let age = expires.saturating_sub(now());
    let (name, attrs) = (cookie_name(app), cookie_attrs(app));
    [
        http_only_cookie(name, id, attrs, age),
        HeaderValue::from_str(&format!("{HINT}=1; {attrs}; Max-Age={age}")).expect("the hint cookie is ASCII"),
    ]
}

fn cleared_cookies(app: &App) -> [HeaderValue; 2] {
    let (name, attrs) = (cookie_name(app), cookie_attrs(app));
    [
        http_only_cookie(name, "", attrs, 0),
        HeaderValue::from_str(&format!("{HINT}=; {attrs}; Max-Age=0")).expect("ASCII"),
    ]
}

fn with_cookies(mut res: Response, cookies: [HeaderValue; 2]) -> Response {
    for c in cookies {
        res.headers_mut().append(header::SET_COOKIE, c);
    }
    res
}

const PAGE_CSP: &str =
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

pub(crate) fn page(status: StatusCode, app: &App, note: &str) -> Response {
    let token_form = app.remote_auth.mode() == super::AuthMode::Token;
    let form = if token_form {
        r#"<form method="post" action="/auth/sign-in">
  <label for="token">Access token</label>
  <input id="token" name="token" type="password" autocomplete="current-password" required minlength="32" autofocus>
  <button type="submit">Sign in</button>
</form>"#
    } else if app.remote_auth.has_authkit() {
        r#"<p><a href="/auth/sign-in">Try again</a></p>"#
    } else {
        "<p>This workspace signs in through KRNL Cloud. Open it from your KRNL Cloud dashboard, which signs you in here.</p>"
    };
    let note = if note.is_empty() { String::new() } else { format!("<p role=\"alert\">{note}</p>") };
    let html = format!(
        r#"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · KRNL OS</title>
<style>
body{{font:16px/1.5 system-ui,sans-serif;max-width:24rem;margin:15vh auto;padding:0 1rem;color:#111;background:#fff}}
@media (prefers-color-scheme:dark){{body{{color:#eee;background:#111}}input{{background:#222;color:#eee}}a{{color:#9cf}}}}
label,input,button{{display:block;width:100%;box-sizing:border-box}} input,button{{padding:.6rem;margin:.4rem 0 1rem;font:inherit}}
[role=alert]{{color:#b00020}}
</style></head>
<body><h1>Sign in</h1>{note}{form}</body></html>"#
    );
    let mut res = (status, html).into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_static(PAGE_CSP));
    // The form's page is `same-origin`, not `no-referrer`: under `no-referrer` a browser sends the form's
    // POST with `Origin: null`, which `same_origin` refuses, so no one could sign in. `same-origin` names
    // this origin to this core alone and sends no referrer to any other site. A page with no form (an
    // AuthKit core's, which may be at `/auth/callback?code=...`) keeps `no-referrer`.
    let referrer = if token_form { "same-origin" } else { "no-referrer" };
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static(referrer));
    res
}

/// `/signin` on a hosted core: to `/auth/sign-in`, with no query carried over.
pub(crate) async fn to_sign_in() -> Response {
    (StatusCode::SEE_OTHER, [(header::LOCATION, SIGN_IN), (header::CACHE_CONTROL, "no-store")]).into_response()
}

/// Signed in: on to `/`, with the session's cookies.
pub(crate) fn signed_in_redirect(app: &App, id: &str, until: u64) -> Response {
    let res = (StatusCode::SEE_OTHER, [(header::LOCATION, "/"), (header::CACHE_CONTROL, "no-store")]).into_response();
    with_cookies(res, session_cookies(app, id, until))
}

/// `GET /auth/sign-in`, the page (or WorkOS AuthKit, on a core with a WorkOS client); `POST`, its form.
pub(crate) async fn sign_in(State(app): State<Arc<App>>, req: Request) -> Response {
    if req.method() == Method::GET || req.method() == Method::HEAD {
        if let Some(kit) = app.remote_auth.authkit.as_ref() {
            return super::authkit::start(&app, kit, req.uri().query() == Some("again=1"));
        }
        return page(StatusCode::OK, &app, "");
    }
    if req.method() != Method::POST {
        return crate::no_route();
    }
    if !same_origin(&app, req.headers()) {
        return page(StatusCode::FORBIDDEN, &app, "Sign in from this page.");
    }
    let replacing = cookie(req.headers(), cookie_name(&app)).map(hash);
    let Ok(body) = axum::body::to_bytes(req.into_body(), 8 * 1024).await else {
        return page(StatusCode::BAD_REQUEST, &app, "That did not arrive whole. Try again.");
    };
    let token: Option<String> =
        url::form_urlencoded::parse(&body).find(|(k, _)| k == "token").map(|(_, v)| v.trim().to_owned());
    let verified = match token.as_deref().filter(|t| !t.starts_with(ACCESS_PREFIX)) {
        Some(token) => app.remote_auth.verify_sign_in(token).await,
        None => None,
    };
    let Some(verified) = verified else {
        return page(StatusCode::UNAUTHORIZED, &app, "That token does not sign anyone in here.");
    };
    if app.read_only() {
        return page(StatusCode::SERVICE_UNAVAILABLE, &app, MOVING);
    }
    // Presenting a configured token here is the token core's sign-in. A posted WorkOS JWT
    // proves no new interaction. Only the AuthKit callback can establish that.
    let signed_in_at = (app.remote_auth.mode() == super::AuthMode::Token).then(|| app.remote_auth.sessions.clock());
    match blocking(&app, move |app| {
        app.remote_auth.sessions.create(&app.store, verified, None, signed_in_at, replacing)
    })
    .await
    {
        Ok((id, until)) => signed_in_redirect(&app, &id, until),
        Err(e) => {
            tracing::error!("[auth] could not keep a session: {e:#}");
            page(StatusCode::SERVICE_UNAVAILABLE, &app, "The sign-in could not be kept. Try again in a moment.")
        }
    }
}

/// `POST /auth/session` with `{ "token": ... }`: a session for the person a token signs in.
/// The configured dashboard origin (`allowed_dashboard`) may call it across origins, with credentials:
/// its preflight is answered, and so is its POST, for that exact origin only.
pub(crate) async fn session(State(app): State<Arc<App>>, req: Request) -> Response {
    let dashboard = allowed_dashboard(&app, req.headers()).map(str::to_owned);
    if req.method() == Method::OPTIONS {
        let Some(origin) = dashboard else { return crate::no_route() };
        let mut res = StatusCode::NO_CONTENT.into_response();
        let h = res.headers_mut();
        h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("POST, OPTIONS"));
        h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("content-type"));
        h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
        return dashboard_cors(res, &origin);
    }
    if req.method() != Method::POST {
        return crate::no_route();
    }
    if dashboard.is_none() && !same_origin(&app, req.headers()) {
        return json_answer(StatusCode::FORBIDDEN, json!({ "error": "forbidden" }));
    }
    let answer = session_post(&app, req).await;
    match &dashboard {
        Some(origin) => dashboard_cors(answer, origin),
        None => answer,
    }
}

fn unavailable(code: &str) -> Response {
    json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "user": null, "error": code }))
}

async fn session_post(app: &Arc<App>, req: Request) -> Response {
    let replacing = cookie(req.headers(), cookie_name(app)).map(hash);
    let Ok(body) = axum::body::to_bytes(req.into_body(), 16 * 1024).await else {
        return json_answer(StatusCode::BAD_REQUEST, json!({ "error": "bad_request" }));
    };
    let token = serde_json::from_slice::<Value>(&body).ok().and_then(|v| v["token"].as_str().map(str::to_owned));
    let verified = match token.as_deref().filter(|t| !t.starts_with(ACCESS_PREFIX)) {
        Some(token) => app.remote_auth.verify_sign_in(token).await,
        None => None,
    };
    let Some(verified) = verified else {
        return json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" }));
    };
    if app.read_only() {
        return unavailable("workspace_fenced");
    }
    let user = user_json(&verified);
    // A dashboard handoff can replay an existing credential. It is never a fresh sign-in.
    match blocking(app, move |app| app.remote_auth.sessions.create(&app.store, verified, None, None, replacing)).await {
        Ok((id, until)) => with_cookies(
            json_answer(StatusCode::OK, json!({ "ok": true, "user": user, "expiresAt": until * 1000 })),
            session_cookies(app, &id, until),
        ),
        Err(e) => {
            tracing::error!("[auth] could not keep a session: {e:#}");
            unavailable("unavailable")
        }
    }
}

fn user_json(v: &Verified) -> Value {
    let (first, last) = v.identity.name.split_once(' ').unwrap_or((v.identity.name.as_str(), ""));
    json!({
        "id": v.identity.token_identifier,
        "email": v.identity.email,
        "firstName": first,
        "lastName": if last.is_empty() { Value::Null } else { json!(last) },
        "profilePictureUrl": Value::Null,
    })
}

/// A JSON request from this core's own pages: what `/api/auth/*` takes, so a form on another site
/// cannot reach it.
fn own_json(app: &App, headers: &HeaderMap) -> bool {
    let json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| t.trim().to_ascii_lowercase().starts_with("application/json"));
    json && same_origin(app, headers)
}

fn signed_out(app: &App, headers: &HeaderMap) -> Response {
    let res = json_answer(StatusCode::UNAUTHORIZED, json!({ "user": null, "error": "unauthenticated" }));
    let sent = !cookies(headers, cookie_name(app)).is_empty();
    if sent {
        with_cookies(res, cleared_cookies(app))
    } else {
        res
    }
}

pub(crate) struct Current {
    pub(crate) id_hash: [u8; 32],
    pub(crate) verified: Verified,
    good_until: u64,
    until: u64,
    found_until: u64,
}

/// Establish a browser's identity from its session cookie, refreshing WorkOS access if due.
pub(crate) async fn current(app: &Arc<App>, headers: &HeaderMap) -> Result<Current, Response> {
    let sessions = &app.remote_auth.sessions;
    let Some((id_hash, mut session)) = sessions.by_cookie(headers, cookie_name(app)) else {
        return Err(signed_out(app, headers));
    };
    // When the session ended as this request found it: the cookie is sent again if that moves.
    let found_until = session.until();
    let due = |s: &Live| s.workos.as_ref().is_some_and(|w| w.access_until <= now() + REFRESH_MARGIN);
    if due(&session) {
        let lock = sessions.refresh_lock(&id_hash);
        let _one = lock.lock().await;
        // Another request may have refreshed it, or ended it, while this one waited.
        session = sessions.by_hash(&id_hash).ok_or_else(|| signed_out(app, headers))?;
        if due(&session) {
            session = refresh(app, &id_hash, session).await?;
        }
    }
    if now().saturating_sub(session.seen) >= SEEN_EVERY && !app.read_only() {
        // Used again: the session lasts longer.
        let seen = now();
        match blocking(app, move |app| app.remote_auth.sessions.touch(&app.store, &id_hash, seen)).await {
            Ok(()) => session.seen = seen,
            Err(e) => tracing::warn!("[auth] could not note a session's use: {e:#}"),
        }
    }
    // Signed out while this request waited on WorkOS or the store: nothing more for it.
    if !sessions.live(&id_hash) {
        return Err(signed_out(app, headers));
    }
    let (good_until, until) = (session.good_until(), session.until());
    if good_until <= now() {
        return Err(unavailable("unavailable"));
    }
    Ok(Current { id_hash, verified: session.verified, good_until, until, found_until })
}

/// `POST /api/auth/token`: the session's person and a new access token, or `{ user: null }`.
pub(crate) async fn token(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if !own_json(&app, &headers) {
        return json_answer(StatusCode::FORBIDDEN, json!({ "user": null, "error": "forbidden" }));
    }
    let current = match current(&app, &headers).await {
        Ok(current) => current,
        Err(answer) => return answer,
    };
    let (access, exp) = app.remote_auth.sessions.access_token(&current.id_hash, current.good_until);
    let answer = json_answer(
        StatusCode::OK,
        json!({ "user": user_json(&current.verified), "accessToken": access, "expiresAt": exp * 1000,
          "canDelete": app.remote_auth.mode() == super::AuthMode::Token || app.remote_auth.has_authkit(),
          "deletesLogin": crate::functions::deletes_login(&app) }),
    );
    current.with_renewed_cookie(&app, &headers, answer)
}

impl Current {
    pub(crate) fn with_renewed_cookie(&self, app: &App, headers: &HeaderMap, answer: Response) -> Response {
        if self.until > self.found_until && app.remote_auth.sessions.live(&self.id_hash) {
            // A refresh or a use made the session last longer: so does its cookie.
            let id = cookie(headers, cookie_name(app)).unwrap_or_default();
            return with_cookies(answer, session_cookies(app, id, self.until));
        }
        answer
    }
}

/// A new WorkOS access token for `session`, kept before it is used. A refresh WorkOS refuses ends the
/// session. One that cannot be made now (WorkOS down, or the fence up) leaves the session as it is: it
/// is answered while its WorkOS access token lasts, and with a 503 once that has run out.
async fn refresh(app: &Arc<App>, id_hash: &[u8; 32], session: Live) -> Result<Live, Response> {
    use super::authkit::Failure;
    let link = session.workos.clone().expect("only an AuthKit session is refreshed");
    let still_good = link.access_until > now();
    if app.read_only() {
        return if still_good { Ok(session) } else { Err(unavailable("workspace_fenced")) };
    }
    match super::authkit::refresh(app, &link.refresh).await {
        Ok(signed) => {
            let mut fresh = session;
            let mut verified = signed.verified;
            // WorkOS's answer may leave out what the sign-in had (a name, an email): keep those.
            if verified.identity.email.is_empty() {
                verified.identity.email = fresh.verified.identity.email.clone();
            }
            if verified.identity.name.is_empty() {
                verified.identity.name = fresh.verified.identity.name.clone();
            }
            if verified.identity.token_identifier != fresh.verified.identity.token_identifier
                || signed.link.sid != link.sid
            {
                fresh.signed_in_at = None;
            }
            fresh.verified = verified;
            fresh.workos = Some(signed.link);
            let seen_before = fresh.seen;
            fresh.seen = now();
            let (kept, id_hash) = (fresh.clone(), *id_hash);
            let ended = || {
                let res = json_answer(StatusCode::UNAUTHORIZED, json!({ "user": null, "error": "unauthenticated" }));
                with_cookies(res, cleared_cookies(app))
            };
            match blocking(app, move |app| app.remote_auth.sessions.commit(&app.store, &id_hash, kept)).await {
                Ok(true) => Ok(fresh),
                // Signed out while WorkOS was asked: it stays ended.
                Ok(false) => Err(ended()),
                Err(e) => {
                    // WorkOS may have replaced the refresh token already: the new one is held in memory,
                    // so this core goes on refreshing until it restarts. The kept row's idle deadline is
                    // unchanged, so this one's is too.
                    tracing::error!("[auth] a refreshed session could not be kept: {e:#}");
                    fresh.seen = seen_before;
                    if app.remote_auth.sessions.replace(&id_hash, fresh.clone()) {
                        Ok(fresh)
                    } else {
                        Err(ended())
                    }
                }
            }
        }
        Err(Failure::Refused(why) | Failure::OrganisationDenied(why)) => {
            tracing::info!("[auth] WorkOS no longer refreshes a session, so it ends: {why}");
            let id_hash = *id_hash;
            let ended = blocking(app, move |app| {
                app.remote_auth.sessions.drop_one(&app.store, &id_hash);
                Ok(())
            })
            .await;
            if let Err(e) = ended {
                tracing::error!("[auth] {e:#}");
            }
            let res = json_answer(StatusCode::UNAUTHORIZED, json!({ "user": null, "error": "unauthenticated" }));
            Err(with_cookies(res, cleared_cookies(app)))
        }
        Err(Failure::Unavailable(why)) => {
            tracing::warn!("[auth] could not refresh a session at WorkOS: {why}");
            if still_good {
                Ok(session)
            } else {
                Err(unavailable("unavailable"))
            }
        }
    }
}

/// `POST /api/auth/signout`: the session ends and its cookies are cleared. For an AuthKit session the
/// answer names `logoutUrl`, where the browser goes next so WorkOS ends its own session too, and the next
/// sign-in asks who is there.
pub(crate) async fn sign_out(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    if !own_json(&app, &headers) {
        return json_answer(StatusCode::FORBIDDEN, json!({ "error": "forbidden" }));
    }
    let writable = !app.read_only();
    let name = cookie_name(&app);
    let ended = blocking(&app, move |app| Ok(app.remote_auth.sessions.end(&app.store, writable, &headers, name))).await;
    let sid = ended.unwrap_or_else(|e| {
        tracing::error!("[auth] {e:#}");
        None
    });
    let body = match sid {
        Some(sid) => json!({ "user": null, "logoutUrl": super::authkit::logout_url(&sid, None) }),
        None => json!({ "user": null }),
    };
    with_cookies(json_answer(StatusCode::OK, body), cleared_cookies(&app))
}

/// Whether a request carries a live session: the UI's hint cookie is set only for one.
pub(crate) fn has_session(app: &App, headers: &HeaderMap) -> bool {
    app.remote_auth.sessions.by_cookie(headers, cookie_name(app)).is_some()
}
