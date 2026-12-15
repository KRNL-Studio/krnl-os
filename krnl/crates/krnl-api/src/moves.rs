//! Moving a home's workspaces to another core while both are running: this laptop to a server, or a
//! server back to this laptop. One core is the source and one the target. The mover (`client`) drives
//! both over HTTP with an admin's sign-in on each, and keeps to one rule: there is never more than one
//! copy that takes writes.
//!
//! 1. The source is fenced (hosted.rs): it takes no writes from here on.
//! 2. The target is fenced too, and must have nothing to lose: no workspace yet, or only a copy that was
//!    moved away from it before (`{db}.moved`).
//! 3. The source streams a fresh `.krnl` snapshot (`POST /api/admin/move/export`, snapshot.rs), encrypted
//!    with a key made for this one move, straight into the target (`PUT /api/admin/move/import`). The
//!    target takes no more than its limit, checks the hash, stages and checks the copy beside its own
//!    database, gives the owner to the person who sent it (`rebind_owner`), keeps its own invites and
//!    device tokens, and leaves it as `{db}.incoming`. Then it asks its host to reload: the host stops
//!    the core, puts the copy in place (`install_pending`; the database it replaces is kept beside it)
//!    and starts the core again, still fenced.
//! 4. The mover compares the two copies (`GET /api/admin/move/summary`: each table's rows, a hash of
//!    their content and of every stored file's bytes).
//! 5. Only then is the source marked as moved (`POST /api/admin/move/mark`): `{db}.moved` names where
//!    the workspace lives now. A moved copy stays fenced, across restarts, and its fence cannot be taken
//!    down. This is the point of no return.
//! 6. The target's fence comes down, and the workspace is open there.
//!
//! Any failure or cancel before step 5 first settles the target: the mover waits until nothing more can
//! land there (no copy being checked, `busy`, and none waiting, `pending`), drops a waiting copy, and
//! marks a copy that landed as moved back to the source, so it stays read-only. That holds whether or not
//! the mover heard the target take the copy. Only then does the source's fence come down. A target that
//! cannot be checked leaves the source paused, and the move is resumed later (`client::recover`). A
//! failure after step 5 leaves both fenced, so nothing can be written in two places, until the move is
//! finished (step 6 again).
//!
//! The routes are an admin's only (`hosted::is_admin`): the launch token on this machine's own core, an
//! admin's device token or the admin token on a server. A provisioned KRNL Cloud core has none of them.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{ensure, Context as _, Result};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt as _;
use krnl_core::Table;
use krnl_store::rusqlite::Connection;
use krnl_store::DbLock;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::backup::PrivateFile;
use crate::snapshot::{self, ImportOptions, Rebind};
use crate::{hosted, json_answer, App};

pub mod client;

pub const STATE: &str = "/api/admin/move";
pub const EXPORT: &str = "/api/admin/move/export";
pub const IMPORT: &str = "/api/admin/move/import";
pub const SUMMARY: &str = "/api/admin/move/summary";
pub const MARK: &str = "/api/admin/move/mark";

/// The headers an import names the snapshot's key and SHA-256 in.
pub const KEY_HEADER: &str = "x-krnl-snapshot-key";
pub const SHA_HEADER: &str = "x-krnl-snapshot-sha256";

/// The largest snapshot a move brings in unless the host says otherwise (`App::set_max_move_bytes`,
/// krnl-serve's KRNL_MAX_IMPORT_BYTES).
pub const DEFAULT_MAX_MOVE_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// Room kept free beside the database on top of what a move needs.
const HEADROOM: u64 = 64 * 1024 * 1024;

/// What a move keeps in the core between requests.
#[derive(Default)]
pub(crate) struct Moves {
    reload: tokio::sync::Notify,
    reload_asked: AtomicBool,
    /// One export or import at a time. An import holds it until its copy is staged, even when the
    /// request that sent it has gone, so `busy` in the state says whether a copy may still land.
    busy: Arc<tokio::sync::Mutex<()>>,
    max_bytes: AtomicU64,
}

/// Where this copy's workspace lives now, kept beside a database that was moved away.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MovedTo {
    /// The other core's address.
    pub url: String,
    /// What the person calls it.
    pub name: String,
    /// When the move finished (RFC 3339).
    pub at: String,
}

/// `{db}.moved`: present once the workspace in this database has moved to another core.
pub fn moved_path(db: &Path) -> PathBuf {
    snapshot::sibling(db, ".moved")
}

/// `{db}.incoming`: a checked copy waiting to take this database's place when the core starts again.
pub fn incoming_path(db: &Path) -> PathBuf {
    snapshot::sibling(db, ".incoming")
}

/// Where the workspace in the database at `db` moved to, if it did. A marker that cannot be read still
/// says it moved, so the copy stays read-only.
pub fn moved_to(db: &Path) -> Option<MovedTo> {
    let raw = match std::fs::read(moved_path(db)) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => return Some(unreadable_marker()),
    };
    Some(serde_json::from_slice(&raw).unwrap_or_else(|_| unreadable_marker()))
}

fn unreadable_marker() -> MovedTo {
    MovedTo { url: String::new(), name: "another home".into(), at: String::new() }
}

/// Whether a checked copy is waiting to be put in place (`install_pending`).
pub fn pending(db: &Path) -> bool {
    incoming_path(db).exists()
}

impl App {
    /// Ask the host to stop this core and start it again on the same address, putting a waiting copy in
    /// place first (`install_pending`). krnl-serve and the desktop do; an App served any other way waits.
    pub(crate) fn request_reload(&self) {
        self.moves.reload_asked.store(true, Ordering::SeqCst);
        self.moves.reload.notify_one();
    }

    /// Resolves once a move asked the host to reload this core (`request_reload`).
    pub async fn reload_requested(&self) {
        if self.moves.reload_asked.load(Ordering::SeqCst) {
            return;
        }
        self.moves.reload.notified().await;
    }

    /// The largest snapshot a move brings in here. Set before serving.
    pub fn set_max_move_bytes(&self, bytes: u64) {
        self.moves.max_bytes.store(bytes, Ordering::SeqCst);
    }

    fn max_move_bytes(&self) -> u64 {
        match self.moves.max_bytes.load(Ordering::SeqCst) {
            0 => DEFAULT_MAX_MOVE_BYTES,
            n => n,
        }
    }

    /// Where this core's workspace moved to, when it has.
    pub fn moved_to(&self) -> Option<MovedTo> {
        moved_to(self.store.path())
    }
}

// ----- Answers -----

fn refuse(status: StatusCode, code: &str, message: &str) -> Response {
    json_answer(status, json!({ "ok": false, "error": code, "errorMessage": message }))
}

fn unauthorised() -> Response {
    refuse(StatusCode::UNAUTHORIZED, "unauthenticated", "Only this home's admin can move its workspaces.")
}

fn server_error(what: &str, e: &anyhow::Error) -> Response {
    tracing::error!("[move] {what}: {e:#}");
    refuse(StatusCode::INTERNAL_SERVER_ERROR, "server", &format!("{what}: {e:#}"))
}

fn blocking_failed() -> Response {
    refuse(StatusCode::INTERNAL_SERVER_ERROR, "server", "The work stopped before it finished.")
}

/// The sign-in the person sending a workspace here signs in as on this core: the one an import gives the
/// owner (`rebind_owner`). This core's own person on a core for one; the caller's verified sign-in on a
/// server. The admin token alone names nobody.
fn caller_sign_in(app: &App, headers: &HeaderMap) -> Option<String> {
    if !app.remote_auth.is_remote() {
        return Some("local".into());
    }
    crate::remote_auth::verified_caller(headers).map(|v| v.identity.token_identifier)
}

#[derive(Serialize)]
struct Workspace {
    id: String,
    name: String,
}

fn workspaces(conn: &Connection) -> Result<Vec<Workspace>> {
    if !snapshot::table_exists(conn, Table::Workspaces.name())? {
        return Ok(Vec::new());
    }
    let mut stmt = conn
        .prepare(&format!("select id, coalesce(doc ->> '$.name', '') from {} order by id", Table::Workspaces.name()))?;
    let rows = stmt.query_map([], |r| Ok(Workspace { id: r.get(0)?, name: r.get(1)? }))?;
    Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
}

/// Why this core cannot take a workspace now, if it cannot.
fn receive_refusal(app: &App, held: &[Workspace]) -> Option<&'static str> {
    if app.provisioned_workspace.is_some() {
        return Some("A KRNL Cloud workspace takes a move from its dashboard, not here.");
    }
    if pending(app.store.path()) {
        return Some("A copy is already waiting to be put in place here.");
    }
    if !held.is_empty() && app.moved_to().is_none() {
        return Some(
            "This home already has a workspace. A move only goes to a home with none, so nothing there is replaced.",
        );
    }
    None
}

// ----- GET /api/admin/move -----

pub(crate) async fn state(State(app): State<Arc<App>>, req: Request) -> Response {
    if !hosted::is_admin(&app, req.headers()) {
        return unauthorised();
    }
    if req.method() != Method::GET {
        return crate::no_route();
    }
    let sign_in = caller_sign_in(&app, req.headers());
    let reader = app.clone();
    let held = match tokio::task::spawn_blocking(move || reader.store.read(|r| workspaces(r.conn()))).await {
        Ok(Ok(held)) => held,
        Ok(Err(e)) => return server_error("Could not read this home's workspaces", &e),
        Err(_) => return blocking_failed(),
    };
    let refusal = receive_refusal(&app, &held);
    json_answer(
        StatusCode::OK,
        json!({
            "ok": true,
            "mode": app.mode(),
            "readOnly": app.read_only(),
            "movedTo": app.moved_to(),
            "pending": pending(app.store.path()),
            "busy": app.moves.busy.try_lock().is_err(),
            "workspaces": held,
            "canReceive": refusal.is_none(),
            "refusal": refusal,
            "maxImportBytes": app.max_move_bytes(),
            "signIn": sign_in,
            "canExport": app.maintenance_key().is_some(),
        }),
    )
}

// ----- GET /api/admin/move/summary -----

/// What a move compares between the two copies: every table's rows and a hash over their content and
/// over each stored file's bytes. Sign-ins are left out, as a move gives the owner another one (the
/// person's account is counted, by id), and so are the tables a snapshot leaves behind.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub tables: std::collections::BTreeMap<String, u64>,
    pub files: u64,
    pub file_bytes: u64,
    pub content_hash: String,
}

pub(crate) fn summary(conn: &Connection) -> Result<Summary> {
    let mut hash = Sha256::new();
    let mut tables = std::collections::BTreeMap::new();
    let mut names: Vec<Table> = Table::ALL.iter().copied().filter(|t| !matches!(t, Table::DeviceSignIns)).collect();
    names.sort_by_key(|t| t.name());
    for table in names {
        if !snapshot::table_exists(conn, table.name())? {
            continue;
        }
        let mut stmt = conn.prepare(&format!("select id, doc from {} order by id", table.name()))?;
        let mut rows = stmt.query([])?;
        let mut count = 0u64;
        hash.update(format!("table\0{}\n", table.name()));
        while let Some(row) = rows.next()? {
            count += 1;
            let id: String = row.get(0)?;
            hash.update(id.as_bytes());
            hash.update([0]);
            // A person's row carries the sign-in a move changes: only that they are here is compared.
            if table != Table::Users {
                hash.update(row.get_ref(1)?.as_bytes_or_null()?.unwrap_or_default());
            }
            hash.update([b'\n']);
        }
        tables.insert(table.name().to_owned(), count);
    }
    // Each stored file's bytes: here, or in the object store at the hash taken when they went there.
    let chunks = snapshot::chunk_digests(conn)?;
    let offloaded: std::collections::HashMap<String, (u64, String)> = if snapshot::table_exists(conn, "blobObjects")? {
        let mut stmt = conn.prepare("select key, size, sha256 from blobObjects")?;
        let rows =
            stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, (r.get::<_, i64>(1)?.max(0) as u64, r.get(2)?))))?;
        rows.collect::<krnl_store::rusqlite::Result<_>>()?
    } else {
        Default::default()
    };
    let mut keys: Vec<String> =
        snapshot::stored_files(conn)?.into_iter().filter(|f| f.size > 0).filter_map(|f| f.key).collect();
    keys.sort();
    keys.dedup();
    let (mut files, mut file_bytes) = (0u64, 0u64);
    for key in keys {
        let (size, sha) = match (chunks.get(&key), offloaded.get(&key)) {
            (Some((size, sha)), _) => (*size, hex::encode(sha)),
            (None, Some((size, sha))) => (*size, sha.to_ascii_lowercase()),
            (None, None) => (0, "missing".into()),
        };
        files += 1;
        file_bytes += size;
        hash.update(format!("file\0{key}\0{size}\0{sha}\n"));
    }
    Ok(Summary { tables, files, file_bytes, content_hash: hex::encode(hash.finalize()) })
}

pub(crate) async fn summary_route(State(app): State<Arc<App>>, req: Request) -> Response {
    if !hosted::is_admin(&app, req.headers()) {
        return unauthorised();
    }
    if req.method() != Method::GET {
        return crate::no_route();
    }
    let reader = app.clone();
    match tokio::task::spawn_blocking(move || reader.store.read(|r| summary(r.conn()))).await {
        Ok(Ok(s)) => json_answer(StatusCode::OK, json!({ "ok": true, "summary": s })),
        Ok(Err(e)) => server_error("Could not count this home's rows", &e),
        Err(_) => blocking_failed(),
    }
}

// ----- POST /api/admin/move/mark -----

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MarkBody {
    moved_to: MarkTo,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MarkTo {
    url: String,
    name: String,
}

fn check_url(text: &str) -> Option<String> {
    let url = url::Url::parse(text.trim()).ok()?;
    (matches!(url.scheme(), "http" | "https") && url.host_str().is_some()).then(|| url.origin().ascii_serialization())
}

/// Mark this fenced copy as moved: from now on its fence stays up, across restarts, and it names where
/// the workspace lives. A move marks its source once the copy is checked, and marks a target it gave
/// up on, so that copy is never taken for the live one. Nothing takes the mark away but a copy that
/// replaces this one (`install_pending`).
pub(crate) async fn mark(State(app): State<Arc<App>>, req: Request) -> Response {
    if !hosted::is_admin(&app, req.headers()) {
        return unauthorised();
    }
    if req.method() != Method::POST {
        return crate::no_route();
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 8 * 1024).await else {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", "Send { movedTo: { url, name } }.");
    };
    let Ok(body) = serde_json::from_slice::<MarkBody>(&bytes) else {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", "Send { movedTo: { url, name } }.");
    };
    let Some(url) = check_url(&body.moved_to.url) else {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", "movedTo.url must be an http or https address.");
    };
    let name: String = body.moved_to.name.trim().chars().filter(|c| !c.is_control()).take(80).collect();
    if !app.read_only() {
        return refuse(StatusCode::CONFLICT, "not_fenced", "Pause changes here (the fence) before marking it moved.");
    }
    let marker = MovedTo { url, name, at: jiff::Timestamp::now().to_string() };
    let path = moved_path(app.store.path());
    let text = serde_json::to_vec(&marker).expect("a marker serialises");
    match tokio::task::spawn_blocking(move || snapshot::write_durably(&path, &text)).await {
        Ok(Ok(())) => {
            tracing::info!("[move] this copy is marked as moved to {}", marker.url);
            json_answer(StatusCode::OK, json!({ "ok": true, "movedTo": marker }))
        }
        Ok(Err(e)) => server_error("Could not mark this copy as moved", &e),
        Err(_) => blocking_failed(),
    }
}

// ----- POST /api/admin/move/export -----

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExportBody {
    snapshot_key: String,
}

fn parse_key(text: &str) -> Option<[u8; 32]> {
    let text = text.trim();
    (text.len() == 64).then(|| hex::decode(text).ok()).flatten().and_then(|b| b.try_into().ok())
}

/// A fresh `.krnl` snapshot of this fenced core, encrypted with the key the mover sent, streamed back.
pub(crate) async fn export(State(app): State<Arc<App>>, req: Request) -> Response {
    if !hosted::is_admin(&app, req.headers()) {
        return unauthorised();
    }
    if req.method() != Method::POST {
        return crate::no_route();
    }
    let Ok(bytes) = axum::body::to_bytes(req.into_body(), 4096).await else {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", "Send { snapshotKey }.");
    };
    let Some(snapshot_key) = serde_json::from_slice::<ExportBody>(&bytes).ok().and_then(|b| parse_key(&b.snapshot_key))
    else {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", "snapshotKey must be 64 hexadecimal characters.");
    };
    if !app.read_only() {
        return refuse(
            StatusCode::CONFLICT,
            "not_fenced",
            "Pause changes here (the fence) before taking a copy to move.",
        );
    }
    let Some(key) = app.maintenance_key() else {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "no_key", "This core cannot copy its own database.");
    };
    let Ok(_busy) = app.moves.busy.try_lock() else {
        return refuse(StatusCode::CONFLICT, "busy", "Another move is under way here.");
    };
    let worker = app.clone();
    let made = tokio::task::spawn_blocking(move || -> Result<(std::fs::File, snapshot::SnapshotInfo)> {
        let db = worker.store.path().to_owned();
        let out = snapshot::private_file(&db, "move-export")?;
        let blobs = worker.blobs.get().map(|c| &**c);
        let exported = snapshot::export(
            &db,
            &key,
            &out,
            snapshot::ExportOptions { snapshot_key: Some(&snapshot_key), blobs, force: true },
        );
        let opened = exported.and_then(|info| Ok((std::fs::File::open(&out)?, info)));
        // The open file is read to its end whatever happens to its name.
        snapshot::remove_if_there(&out).ok();
        opened
    })
    .await;
    let (file, info) = match made {
        Ok(Ok(made)) => made,
        Ok(Err(e)) => return server_error("Could not take a copy of this home", &e),
        Err(_) => return blocking_failed(),
    };
    let file = tokio::fs::File::from_std(file);
    let stream = futures_util::stream::unfold(file, |mut file| async move {
        use tokio::io::AsyncReadExt as _;
        let mut buf = vec![0u8; 1024 * 1024];
        match file.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((Ok::<_, std::io::Error>(bytes::Bytes::from(buf)), file))
            }
            Err(e) => Some((Err(e), file)),
        }
    });
    let mut res = Body::from_stream(stream).into_response();
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, "application/octet-stream".parse().expect("a header"));
    h.insert(header::CONTENT_LENGTH, info.bytes.into());
    h.insert(header::CACHE_CONTROL, "no-store".parse().expect("a header"));
    h.insert(SHA_HEADER, info.sha256.parse().expect("hex is a header value"));
    res
}

// ----- PUT /api/admin/move/import -----

/// Take a workspace sent by a mover: stream it in (no more than the limit, its hash checked), stage and
/// check it beside this database, give its owner to the caller, keep this server's invites and device
/// tokens, leave it waiting as `{db}.incoming`, and ask the host to reload. `DELETE` drops a copy still
/// waiting.
pub(crate) async fn import(State(app): State<Arc<App>>, req: Request) -> Response {
    if !hosted::is_admin(&app, req.headers()) {
        return unauthorised();
    }
    match *req.method() {
        Method::PUT => {}
        Method::DELETE => return discard(&app).await,
        _ => return crate::no_route(),
    }
    let headers = req.headers();
    let Some(sign_in) = caller_sign_in(&app, headers) else {
        return refuse(
            StatusCode::FORBIDDEN,
            "person_required",
            "Send the workspace signed in as the person who will own it here, not with the admin token.",
        );
    };
    let rebind = match format!("auto:{sign_in}").parse::<Rebind>() {
        Ok(rebind) => rebind,
        Err(_) => return refuse(StatusCode::FORBIDDEN, "person_required", "Your sign-in here cannot own a workspace."),
    };
    let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);
    let Some(snapshot_key) = text(KEY_HEADER).as_deref().and_then(parse_key) else {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", "Name the snapshot's key.");
    };
    let Some(want_sha) = text(SHA_HEADER).filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())) else {
        return refuse(StatusCode::BAD_REQUEST, "bad_request", "Name the snapshot's SHA-256.");
    };
    let Some(length) = text(header::CONTENT_LENGTH.as_str()).and_then(|v| v.parse::<u64>().ok()) else {
        return refuse(StatusCode::LENGTH_REQUIRED, "length_required", "Say how large the snapshot is.");
    };
    let max = app.max_move_bytes();
    if length > max {
        return refuse(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            &format!("This workspace is {length} bytes. This home takes at most {max} in a move."),
        );
    }
    if !app.read_only() {
        return refuse(
            StatusCode::CONFLICT,
            "not_fenced",
            "Pause changes here (the fence) before sending a workspace.",
        );
    }
    // Taken before anything is checked, so two imports never both pass the checks below.
    let Ok(busy) = app.moves.busy.clone().try_lock_owned() else {
        return refuse(StatusCode::CONFLICT, "busy", "Another move is under way here.");
    };
    let reader = app.clone();
    let held = match tokio::task::spawn_blocking(move || reader.store.read(|r| workspaces(r.conn()))).await {
        Ok(Ok(held)) => held,
        Ok(Err(e)) => return server_error("Could not read this home's workspaces", &e),
        Err(_) => return blocking_failed(),
    };
    if let Some(why) = receive_refusal(&app, &held) {
        return refuse(StatusCode::CONFLICT, "cannot_receive", why);
    }
    let Some(key) = app.maintenance_key() else {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "no_key", "This core cannot open a copy for its database.");
    };
    let db = app.store.path().to_owned();
    if let Some(free) = snapshot::available_bytes(&snapshot::dir_of(&db)) {
        let need = length.saturating_mul(3).saturating_add(HEADROOM);
        if free < need {
            return refuse(
                StatusCode::INSUFFICIENT_STORAGE,
                "no_space",
                &format!("This home has {free} bytes free. Taking this workspace needs {need}."),
            );
        }
    }
    // The bytes, to a private file beside the database. It goes when `upload` drops, also when this
    // request is dropped part way, so a mover that hangs up never leaves its partial copy behind.
    let (upload, received) = match receive_copy(&db, req.into_body(), length, UPLOAD_IDLE).await {
        Ok(got) => got,
        Err(e) => return server_error("Could not make room for the copy", &e),
    };
    match received {
        Ok(sha) if sha == want_sha.to_ascii_lowercase() => {}
        Ok(_) => {
            return refuse(StatusCode::BAD_REQUEST, "hash_mismatch", "The copy that arrived does not match its hash.");
        }
        Err(e) => {
            tracing::warn!("[move] the copy did not arrive whole: {e:#}");
            return refuse(StatusCode::BAD_REQUEST, "incomplete", "The copy did not arrive whole.");
        }
    }
    let worker = app.clone();
    let staged = tokio::task::spawn_blocking(move || {
        let made = stage(&worker, &db, &upload.0, &key, &snapshot_key, rebind, max);
        drop(upload);
        // Let go only once the copy is waiting or gone, whether or not anyone still waits for the answer.
        drop(busy);
        made
    })
    .await;
    match staged {
        Ok(Ok(rebound)) => {
            tracing::info!("[move] a copy is waiting to be put in place; reloading");
            let answer = json_answer(StatusCode::OK, json!({ "ok": true, "reloading": true, "rebound": rebound }));
            app.request_reload();
            answer
        }
        Ok(Err(e)) => {
            tracing::warn!("[move] the copy was refused: {e:#}");
            refuse(StatusCode::UNPROCESSABLE_ENTITY, "refused", &format!("The copy was refused: {e:#}"))
        }
        Err(_) => blocking_failed(),
    }
}

/// How long a mover may send nothing before its copy is given up. Without it a mover that stops sending
/// holds `busy`, and every export and import here answers busy, until the connection itself dies.
const UPLOAD_IDLE: Duration = Duration::from_secs(120);

/// Receive a copy into a private file beside `db`. The file is removed when the answer's `PrivateFile`
/// drops, and also when this future is dropped before it finishes. Fails only when the file cannot be
/// made; the inner result is the copy's SHA-256, or why it did not arrive whole.
async fn receive_copy(db: &Path, body: Body, length: u64, idle: Duration) -> Result<(PrivateFile, Result<String>)> {
    let upload = PrivateFile(snapshot::private_file(db, "move-upload")?);
    let received = receive(body, &upload.0, length, idle).await;
    Ok((upload, received))
}

/// Write the request body to `path`, no more than `length` bytes and exactly that many, giving up when
/// nothing arrives for `idle`. Its SHA-256.
async fn receive(body: Body, path: &Path, length: u64, idle: Duration) -> Result<String> {
    use tokio::io::AsyncWriteExt as _;
    let mut file = tokio::fs::OpenOptions::new().write(true).open(path).await?;
    let mut stream = body.into_data_stream();
    let mut hash = Sha256::new();
    let mut got = 0u64;
    loop {
        let Ok(next) = tokio::time::timeout(idle, stream.next()).await else {
            anyhow::bail!("nothing arrived for {} seconds after {got} of {length} bytes", idle.as_secs());
        };
        let Some(chunk) = next else { break };
        let chunk = chunk.context("reading the copy")?;
        got += chunk.len() as u64;
        ensure!(got <= length, "the copy is longer than it said");
        hash.update(&chunk);
        file.write_all(&chunk).await?;
    }
    ensure!(got == length, "the copy ended after {got} of {length} bytes");
    file.sync_all().await?;
    Ok(hex::encode(hash.finalize()))
}

/// Check the upload and leave it ready as `{db}.incoming`: what the rebind did.
fn stage(
    app: &App,
    db: &Path,
    upload: &Path,
    key: &[u8; 32],
    snapshot_key: &[u8; 32],
    rebind: Rebind,
    max: u64,
) -> Result<Option<snapshot::Rebound>> {
    let staged = snapshot::private_file(db, "move-staged")?;
    let made = (|| {
        let options =
            ImportOptions { snapshot_key: Some(snapshot_key), force: false, max_bytes: max, rebind: Some(rebind) };
        let prepared = snapshot::prepare_incoming(upload, &staged, key, &options)?;
        {
            let conn = snapshot::open_keyed(&staged, key, snapshot::read_write())?;
            let carried = crate::remote_auth::invites::carry_into(&app.store, &conn)?;
            tracing::info!("[move] kept {carried} of this server's invites and device tokens");
        }
        snapshot::single_file(&staged, key)?;
        snapshot::check_database(&staged, key)?;
        let incoming = incoming_path(db);
        std::fs::rename(&staged, &incoming).with_context(|| format!("naming {}", incoming.display()))?;
        snapshot::sync_dir(&snapshot::dir_of(db))?;
        Ok(prepared.rebound)
    })();
    if made.is_err() {
        snapshot::remove_with_sidecars(&staged);
    }
    made
}

async fn discard(app: &Arc<App>) -> Response {
    let Ok(_busy) = app.moves.busy.try_lock() else {
        return refuse(StatusCode::CONFLICT, "busy", "Another move is under way here.");
    };
    let incoming = incoming_path(app.store.path());
    match tokio::task::spawn_blocking(move || snapshot::remove_if_there(&incoming)).await {
        Ok(Ok(())) => json_answer(StatusCode::OK, json!({ "ok": true, "pending": false })),
        Ok(Err(e)) => server_error("Could not drop the waiting copy", &e),
        Err(_) => blocking_failed(),
    }
}

// ----- Putting the copy in place -----

/// Put a copy waiting beside the database (`{db}.incoming`, left by an import) in its place, under the
/// database's lock, before the core opens it. It comes up fenced: the mover takes the fence down only
/// once the source is marked as moved. The database it replaces is kept beside it (snapshot.rs
/// `install`), and a copy that does not open is rolled back, so the database there before is served,
/// still fenced. Answers the lock, and whether a copy was put in place.
pub fn install_pending(lock: DbLock, key: &[u8; 32], hosted: bool) -> (DbLock, Result<bool>) {
    let db = lock.path().to_owned();
    let incoming = incoming_path(&db);
    if !incoming.exists() {
        return (lock, Ok(false));
    }
    let drop_incoming = || snapshot::remove_with_sidecars(&incoming);
    // Fenced before it is in place.
    if let Err(e) = hosted::persist_fence(&hosted::fence_path(&db)) {
        drop_incoming();
        return (lock, Err(e));
    }
    let has_data = db.metadata().is_ok_and(|m| m.len() > 0);
    let installed = match snapshot::install(&db, &incoming, key, has_data) {
        Ok(installed) => installed,
        Err(e) => {
            drop_incoming();
            return (lock, Err(e.context("putting the moved copy in place")));
        }
    };
    let (lock, opened) = match installed.open(lock, key, hosted) {
        Ok(store) => {
            let lock = store.into_lock();
            (lock, snapshot::check(&db, key).map(drop))
        }
        Err((lock, e)) => (lock, Err(e)),
    };
    if let Err(e) = opened {
        installed.roll_back();
        return (lock, Err(e.context("the moved copy does not open; the database there before is back")));
    }
    let kept = match installed.commit() {
        Ok(kept) => kept,
        Err(e) => return (lock, Err(e)),
    };
    // This copy is the one the workspace lives in now.
    let marker = moved_path(&db);
    if let Err(e) = snapshot::remove_if_there(&marker).and_then(|()| snapshot::sync_dir(&snapshot::dir_of(&db))) {
        return (lock, Err(e));
    }
    if let Some(kept) = kept {
        tracing::info!("[move] the moved copy is in place; the database it replaced is kept as {}", kept.display());
    }
    (lock, Ok(true))
}

#[cfg(test)]
mod tests;
