//! Stored files: the engine's storage calls (hub/server/engine/runtime.ts) and the small-upload route
//! (hub/server/files.ts, blobs.ts). The bytes are written in the same store transaction as their
//! `_storage` row, so they commit or roll back together, and stay inside the encrypted database.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use anyhow::{bail, ensure, Context, Result};
use axum::extract::{Query, Request, State};
use axum::http::{header, HeaderMap, HeaderName, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use futures_util::StreamExt;
use hmac::{Hmac, Mac};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, Table};
use krnl_store::{
    rusqlite::{params, OptionalExtension},
    Doc, Read, Write,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::access::{own_perms, Feature, Level};
use crate::functions::fields;
use crate::functions::files_access::{attachment_name, authorize};
use crate::functions::js::js_trim;
use crate::pictures;
use crate::storage_s3::{self, S3Client};
use crate::{App, Identity};

// TS: hub/server/files.ts:12-21; hub/server/blobs.ts:16-20,239
pub const SMALL_MAX_BYTES: usize = 4 * 1024 * 1024;
pub const ATTACHMENT_CHUNK_BYTES: usize = 1024 * 1024;
pub const ATTACHMENT_MAX_BYTES: u64 = 100 * 1024 * 1024;
pub const UPLOAD_TTL_MS: u64 = 60 * 60_000;
pub const DOWNLOAD_TTL_MS: u64 = 5 * 60_000;
pub const ORPHAN_AFTER_MS: u64 = 24 * 60 * 60_000;
pub const LINK_WINDOW_MS: u64 = 5 * 60_000;
pub const WORKSPACE_QUOTA_BYTES: u64 = 5 * 1024_u64.pow(3);
pub const STORAGE_CEILING_BYTES: u64 = 50 * 1024_u64.pow(3);
pub const STORED_TOTAL_TTL_MS: u64 = 30_000;
pub const STORAGE_FULL: &str =
    "KRNL OS storage is full right now, so nothing new can be uploaded. Email support@krnl.studio and we will make room.";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct UploadGrant {
    pub target: String,
    pub owner: String,
    pub workspace: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageIdentity {
    pub issuer: String,
    pub subject: String,
    pub token_identifier: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCredential {
    pub token_hash: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mcp: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct StorageContext {
    pub identity: Option<StorageIdentity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<StorageCredential>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadRecord {
    pub path: String,
    pub store: String,
    pub key: String,
    pub workspace_id: String,
    pub owner: String,
    pub size: u64,
    pub sha256: String,
    pub content_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<UploadGrant>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub storage_id: String,
    pub sha256: String,
    pub size: u64,
    pub content_type: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct StoredFileSize {
    pub id: String,
    pub size: u64,
}

#[derive(Clone, Copy)]
pub struct Limits {
    pub quota_bytes: u64,
    pub ceiling_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self { quota_bytes: WORKSPACE_QUOTA_BYTES, ceiling_bytes: STORAGE_CEILING_BYTES }
    }
}

/// Shared with the writes that reserved part of it, so one that rolls back can take its part back.
#[derive(Default)]
pub(crate) struct StoredTotal(Arc<Mutex<Option<Total>>>);

struct Total {
    bytes: u64,
    read_at: u64,
    generation: u64,
}

fn now_ms() -> u64 {
    crate::functions::now_ms() as u64
}

// TS: hub/server/files.ts:22
pub fn link_expiry(now: u64) -> u64 {
    (now + DOWNLOAD_TTL_MS).div_ceil(LINK_WINDOW_MS) * LINK_WINDOW_MS
}

// TS: hub/server/files.ts (STORED_FILE_CSP)
/// The policy every stored file is served with: an opaque origin, and nothing it may load or run. An image
/// shown in place in an `<img>` is not affected (an image's own policy only governs it as a document).
pub(crate) const STORED_FILE_CSP: &str = "sandbox; default-src 'none'; frame-ancestors 'none'";

// TS: hub/server/files.ts (servedAs). A stored file is someone's bytes, under whatever type they gave it,
// on the core's own origin. Only a picture, a sound or a video, which the UI shows or plays in place, is
// sent under its own type. Every other file, whatever its type (HTML, XML, JavaScript, CSS, JSON, PDF or
// anything unknown), is sent as plain bytes to save. So no page can load a stored file as a script or a
// style sheet, and a browser never shows one as a page. The type the uploader gave stays in the file's
// metadata, for the UI. An SVG is a picture the UI draws in an <img> only, where it runs nothing. It is sent
// under its own type so an <img> draws it, but as an attachment: opened from its link it downloads, and the
// sandbox policy and nosniff go with it as with every file.
const PICTURES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];
const SENT_AS_THEMSELVES: &[&str] = &[
    "image/avif",
    "image/bmp",
    "image/svg+xml",
    "video/mp4",
    "video/webm",
    "video/ogg",
    "video/quicktime",
    "video/x-m4v",
    "video/3gpp",
    "video/x-matroska",
    "audio/mpeg",
    "audio/mp3",
    "audio/mp4",
    "audio/x-m4a",
    "audio/aac",
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/ogg",
    "audio/webm",
    "audio/flac",
    "audio/x-flac",
    "audio/aiff",
    "audio/x-aiff",
];
/// How a stored file is sent: under its own type (parameters dropped) or as bytes, and whether a browser
/// shows it in place.
pub(crate) fn served_as(stored: &str) -> (&'static str, bool) {
    let bare: String = stored
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || "!#$&^_.+/-".contains(*c))
        .collect::<String>()
        .to_ascii_lowercase();
    if let Some(t) = PICTURES.iter().copied().find(|t| *t == bare) {
        return (t, true);
    }
    match SENT_AS_THEMSELVES.iter().copied().find(|t| *t == bare) {
        Some(t) => (t, false),
        None => ("application/octet-stream", false),
    }
}

fn private_headers() -> [(HeaderName, &'static str); 3] {
    [
        (header::CACHE_CONTROL, "private, no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ]
}

// TS: hub/server/files.ts:24
pub(crate) fn json(body: Value, status: StatusCode) -> Response {
    (status, private_headers(), Json(body)).into_response()
}

// TS: hub/server/files.ts:25
pub(crate) fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

// TS: hub/server/files.ts:26
pub fn constant_equal(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

// TS: hub/server/files.ts:27
pub fn sign(secret: &[u8], purpose: &str, payload: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC accepts a key of any length");
    mac.update(purpose.as_bytes());
    mac.update(b":");
    mac.update(payload.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

// TS: hub/server/files.ts:35
pub(crate) fn minimal_context(context: Option<&StorageContext>) -> StorageContext {
    let mut context = context.cloned().unwrap_or_default();
    if let Some(credential) = &mut context.credential {
        credential.grant = credential.grant.take().filter(|g| !g.is_empty());
    }
    context
}

// TS: hub/server/files.ts:51
pub fn upload_payload(exp: &str, nonce: &str, grant: &UploadGrant) -> String {
    [exp, nonce, &grant.target, &grant.owner, &grant.workspace].join("|")
}

pub(crate) fn encode_component(value: &str, form: bool) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"*-._".contains(&b) || (!form && b"!~'()".contains(&b)) {
            out.push(b as char);
        } else if form && b == b' ' {
            out.push('+');
        } else {
            const HEX: &[u8] = b"0123456789ABCDEF";
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 15) as usize] as char);
        }
    }
    out
}

// TS: hub/server/files.ts:57
pub fn upload_url(app: &App, grant: &UploadGrant) -> String {
    let exp = (now_ms() + UPLOAD_TTL_MS).to_string();
    let mut nonce = [0; 24];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    let nonce = URL_SAFE_NO_PAD.encode(nonce);
    let sig = sign(&app.secrets.topic, "upload", &upload_payload(&exp, &nonce, grant));
    let query = [
        ("exp", &exp),
        ("nonce", &nonce),
        ("target", &grant.target),
        ("owner", &grant.owner),
        ("workspace", &grant.workspace),
        ("sig", &sig),
    ]
    .into_iter()
    .map(|(k, v)| format!("{k}={}", encode_component(v, true)))
    .collect::<Vec<_>>()
    .join("&");
    format!("{}/api/storage/upload?{query}", public_origin(app))
}

// TS: hub/server/files.ts:28 publicOrigin. The origin this core's file links are made for and recognized
// by: the one it was told it is reached at (krnl-serve `--public-origin`), else, on a core for one person,
// its own loopback address. A hosted core with no public origin makes same-origin links (`/api/...`),
// which the browser it serves resolves against the address it used; it never names 127.0.0.1.
pub(crate) fn file_origin(app: &App) -> url::Url {
    match app.public_origin.get() {
        Some(origin) => origin.clone(),
        None => url::Url::parse(&loopback_origin(app)).expect("the loopback origin has a valid port"),
    }
}

/// What a file link starts with (`public_origin` + `/api/storage/...`): see `file_origin`.
pub(crate) fn public_origin(app: &App) -> String {
    match app.public_origin.get() {
        Some(origin) => origin.origin().ascii_serialization(),
        None if app.remote_auth.is_remote() => String::new(),
        None => loopback_origin(app),
    }
}

fn loopback_origin(app: &App) -> String {
    format!("http://127.0.0.1:{}", app.port.get().copied().unwrap_or(0))
}

/// Checks a `--public-origin`: `http(s)://host[:port]`, with no path, query, fragment or user info.
pub fn parse_public_origin(text: &str) -> Result<url::Url> {
    let url = url::Url::parse(text.trim()).with_context(|| format!("--public-origin {text:?} is not a URL"))?;
    ensure!(matches!(url.scheme(), "http" | "https"), "--public-origin must be http:// or https://");
    ensure!(url.host_str().is_some_and(|h| !h.is_empty()), "--public-origin has no host");
    ensure!(url.username().is_empty() && url.password().is_none(), "--public-origin may not carry user info");
    ensure!(
        url.path() == "/" && url.query().is_none() && url.fragment().is_none() && !text.trim().ends_with("/#"),
        "--public-origin must be scheme://host[:port], with no path, query or fragment"
    );
    Ok(url)
}

// TS: hub/server/files.ts:65
pub fn public_url(app: &App, path: &str, storage_id: Option<&str>, context: Option<&StorageContext>) -> String {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Payload<'a> {
        v: u8,
        path: &'a str,
        storage_id: &'a str,
        exp: u64,
        #[serde(flatten)]
        context: StorageContext,
    }
    let storage_id = storage_id.unwrap_or_default();
    let payload = Payload { v: 1, path, storage_id, exp: link_expiry(now_ms()), context: minimal_context(context) };
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).expect("download payload is JSON"));
    format!(
        "{}/api/storage/{}?storageId={}&token={payload}.{}",
        public_origin(app),
        encode_component(path, false),
        encode_component(storage_id, false),
        sign(&app.secrets.topic, "download", &payload)
    )
}

pub(crate) fn ambiguous_claims(row: &Doc) -> bool {
    row.get("ambiguousClaims").and_then(Value::as_bool) == Some(true)
}

// TS: hub/server/engine/runtime.ts:1637 blockAmbiguousFile.
pub(crate) fn block_ambiguous_file(w: &Write, storage_id: &str) -> Result<()> {
    if w.get(Table::Storage, storage_id)?.is_some_and(|row| !ambiguous_claims(&row)) {
        w.patch(Table::Storage, storage_id, Doc::from_iter([("ambiguousClaims".into(), Value::Bool(true))]))?;
    }
    Ok(())
}

// TS: hub/server/engine/runtime.ts:1508
pub fn get_url(app: &App, r: &Read, storage_id: &str, context: Option<&StorageContext>) -> Result<Option<String>> {
    let Some(row) = r.get(Table::Storage, storage_id)?.filter(|row| !ambiguous_claims(row)) else { return Ok(None) };
    Ok(Some(public_url(app, row.get("path").and_then(Value::as_str).unwrap_or("undefined"), Some(storage_id), context)))
}

/// The caller a link carries, from the one a function runs as: today's root identity, as
/// `minimalContext` keeps it (Convex's tokenIdentifier is `issuer|subject`). A call made as no one
/// carries none. The UI's calls carry no agent or OAuth credential.
pub(crate) fn context_for(identity: &Identity) -> StorageContext {
    let token = &identity.token_identifier;
    if token.is_empty() {
        return StorageContext::default();
    }
    let (issuer, subject) = token.split_once('|').unwrap_or(("", token));
    StorageContext {
        identity: Some(StorageIdentity {
            issuer: issuer.into(),
            subject: subject.into(),
            token_identifier: token.clone(),
        }),
        credential: None,
    }
}

/// The caller a link carries for this call: its identity and, for an agent's call, the credential it
/// was verified with (runtime.ts:1539, `e.root.credential`).
pub(crate) fn context_of(ctx: &crate::rpc::Ctx) -> StorageContext {
    StorageContext { credential: ctx.credential.clone(), ..context_for(ctx.identity) }
}

// TS: hub/server/engine/runtime.ts:1542
pub fn get_metadata(r: &Read, storage_id: &str) -> Result<Option<Metadata>> {
    let Some(row) = r.get(Table::Storage, storage_id)? else { return Ok(None) };
    Ok(Some(Metadata {
        storage_id: storage_id.into(),
        sha256: row.get("sha256").and_then(Value::as_str).unwrap_or_default().into(),
        size: row.get("size").and_then(Value::as_u64).unwrap_or(0),
        content_type: row.get("contentType").and_then(Value::as_str).map(str::to_owned),
    }))
}

// TS: hub/server/files.ts:106. Bytes offloaded to an object store are noted for deletion there, in this
// same write, once no other stored file shares their object (`forget_remote`).
fn drop_bytes(w: &Write, key: &str) -> Result<()> {
    w.conn().execute("delete from fileChunks where id = ?1", [key])?;
    forget_remote(w, key)
}

// TS: hub/server/engine/runtime.ts:1548
pub fn delete(w: &Write, storage_id: &str) -> Result<()> {
    let Some(row) = w.get(Table::Storage, storage_id)? else { return Ok(()) };
    let key = row
        .get("key")
        .and_then(Value::as_str)
        .or_else(|| row.get("path").and_then(Value::as_str))
        .unwrap_or("undefined");
    w.delete(Table::Storage, storage_id)?;
    drop_bytes(w, key)
}

// TS: hub/server/engine/runtime.ts:1597
pub fn mint_upload_url(app: &App, grant: &UploadGrant) -> String {
    upload_url(app, grant)
}

// TS: hub/server/engine/runtime.ts:1617
pub fn record_upload(w: &Write, meta: &UploadRecord) -> Result<String> {
    w.insert(Table::Storage, serde_json::to_value(meta)?.as_object().expect("upload record is an object").clone())
}

// TS: hub/server/files.ts:84 (randomUUID)
pub(crate) fn new_path() -> String {
    let mut bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let h = hex::encode(bytes);
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

// TS: hub/server/files.ts:90; hub/server/blobs.ts:130
fn copy(w: &Write, key: &str) -> Result<String> {
    let path = new_path();
    if w.conn().execute(
        "insert into fileChunks (id, n, bytes) select ?1, n, bytes from fileChunks where id = ?2",
        params![path, key],
    )? == 0
        // Offloaded bytes are not copied: the copy shares their object, which stays until the last
        // stored file naming it is removed.
        && !share_remote(w, key, &path)?
    {
        return Err(missing_copy_source().into());
    }
    Ok(path)
}

// TS: hub/server/engine/runtime.ts:1627
pub fn copy_stored_file(
    w: &Write,
    app: &App,
    storage_id: &str,
    workspace_id: &str,
    owner: &str,
    limits: Limits,
) -> Result<String> {
    Ok(copy_stored_files(w, app, &[storage_id], workspace_id, owner, limits)?.remove(0))
}

// TS: hub/server/engine/runtime.ts:1702 copyStoredFiles; hub/server/files.ts:74 copy
pub(crate) fn copy_stored_files(
    w: &Write,
    app: &App,
    storage_ids: &[&str],
    workspace_id: &str,
    owner: &str,
    limits: Limits,
) -> Result<Vec<String>> {
    let mut sources = Vec::new();
    for id in storage_ids {
        let Some(row) = w.get(Table::Storage, id)?.filter(|row| !ambiguous_claims(row)) else {
            bail!("No such template attachment")
        };
        sources.push(row);
    }
    let key = |row: &krnl_store::Doc| {
        row.get("key")
            .and_then(Value::as_str)
            .or_else(|| row.get("path").and_then(Value::as_str))
            .unwrap_or("undefined")
            .to_owned()
    };
    let size = |row: &krnl_store::Doc| row.get("size").and_then(Value::as_u64).unwrap_or(0);
    let total = sources.iter().map(size).fold(0_u64, u64::saturating_add);
    reserve_storage(w, app, workspace_id, total, "", limits)?;
    for row in &sources {
        if !has_bytes(w, &key(row))? {
            return Err(missing_copy_source().into());
        }
    }
    let paths = sources.iter().map(|row| copy(w, &key(row))).collect::<Result<Vec<_>>>()?;
    paths
        .into_iter()
        .zip(sources)
        .map(|(path, row)| {
            record_upload(
                w,
                &UploadRecord {
                    key: path.clone(),
                    path,
                    store: "postgres".into(),
                    workspace_id: workspace_id.into(),
                    owner: owner.into(),
                    size: size(&row),
                    sha256: row.get("sha256").and_then(Value::as_str).unwrap_or_default().into(),
                    content_type: row.get("contentType").and_then(Value::as_str).map(str::to_owned),
                    grant: None,
                },
            )
        })
        .collect()
}

// TS: hub/server/files.ts:297 missingCopySource
fn missing_copy_source() -> AppError {
    AppError::app("not_found", "That file is no longer stored")
}

// TS: hub/server/engine/runtime.ts:1634
pub fn stored_files_in(r: &Read, workspace_id: &str, limit: f64) -> Result<Vec<StoredFileSize>> {
    let mut stmt = r.conn().prepare_cached("select id, coalesce(doc ->> '$.size', 0) from _storage where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 order by id limit ?2")?;
    let rows = stmt
        .query_map(params![workspace_id, limit.floor().max(0.0) as i64], |row| {
            Ok(StoredFileSize { id: row.get(0)?, size: row.get(1)? })
        })?
        .collect::<krnl_store::rusqlite::Result<_>>()?;
    Ok(rows)
}

// TS: hub/server/engine/runtime.ts:1630 moveStoredFileWorkspace
pub(crate) fn move_stored_file_workspace(w: &Write, storage_id: &str, workspace_id: &str) -> Result<()> {
    w.patch(Table::Storage, storage_id, fields(json!({ "workspaceId": workspace_id, "owner": null, "grant": null })))?;
    Ok(())
}

// TS: hub/server/blobs.ts:223
pub fn reserve_ceiling(w: &Write, app: &App, bytes: u64, ceiling_bytes: u64) -> Result<()> {
    // A write that does not commit stored nothing, so the total forgets it and the next upload reads
    // it afresh: once this write has added its bytes, and once it has read the total itself, since
    // that read counts this write's own changes, which a rollback takes back. A refusal against a
    // total read before keeps it, as today's backend does. Today's backend keeps rolled-back bytes in
    // its total until its next read, up to 30 seconds on.
    let forget = || {
        let cache = Arc::clone(&app.stored_total.0);
        w.on_rollback(move || *cache.lock().unwrap_or_else(|e| e.into_inner()) = None);
    };
    let mut total = app.stored_total.0.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    let generation = w.conn().query_row("select generation from storageCeilingGeneration", [], |r| r.get(0))?;
    let read_here = total
        .as_ref()
        .is_none_or(|t| t.generation != generation || now.saturating_sub(t.read_at) >= STORED_TOTAL_TTL_MS);
    if read_here {
        // Kept files already count through importedFiles. A synced _storage row can overlap
        // before move-in, and it can arrive one field at a time.
        let stored = w.conn().query_row(
            "select (select coalesce(sum(cast(doc ->> '$.size' as integer)), 0) from _storage s
                     where not exists (select 1 from importedFiles f where f.id = s.id))
             + (select coalesce(sum(size), 0) from importedFiles)
             + (select coalesce(sum(size), 0) from fileUploads where storage_id is null and expires_at > ?1)",
            [now],
            |r| r.get(0),
        )?;
        *total = Some(Total { bytes: stored, read_at: now_ms(), generation });
        forget();
    }
    let total = total.as_mut().expect("stored total was read");
    if u128::from(total.bytes) + u128::from(bytes) > u128::from(ceiling_bytes) {
        return Err(AppError::app("storage_full", STORAGE_FULL).into());
    }
    if !read_here {
        forget();
    }
    total.bytes += bytes;
    Ok(())
}

// TS: hub/server/blobs.ts:245
fn gb(bytes: u64) -> String {
    format!("{} GB", ((bytes as f64 / 1024_f64.powi(3)) * 100.0).round() / 100.0)
}

// TS: hub/server/blobs.ts:252
pub fn reserve_quota(w: &Write, workspace_id: &str, bytes: u64, quota_bytes: u64, except_upload: &str) -> Result<()> {
    // The store's single writer serialises both stored bytes and pending reservations. Kept imported
    // files count as the workspace's `_storage` rows do on today's backend, once per file ID.
    let stored: u64 = w.conn().query_row(
        "select (select coalesce(sum(cast(doc ->> '$.size' as integer)), 0)
                 from _storage s where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1
                 and not exists (select 1 from importedFiles f where f.id = s.id))
         + (select coalesce(sum(size), 0) from importedFiles where workspaceId = ?1)",
        [workspace_id],
        |r| r.get(0),
    )?;
    let pending: u64 = w.conn().query_row(
        "select coalesce(sum(size), 0) from fileUploads where workspace_id = ?1 and storage_id is null and expires_at > ?2 and id <> ?3",
        params![workspace_id, now_ms(), except_upload], |r| r.get(0),
    )?;
    if u128::from(stored) + u128::from(pending) + u128::from(bytes) > u128::from(quota_bytes) {
        return Err(AppError::app(
            "quota_exceeded",
            format!(
                "This workspace has used its {} of file storage. Delete some files to upload more.",
                gb(quota_bytes)
            ),
        )
        .into());
    }
    Ok(())
}

// TS: hub/server/blobs.ts:270
pub fn reserve_storage(
    w: &Write,
    app: &App,
    workspace_id: &str,
    bytes: u64,
    except_upload: &str,
    limits: Limits,
) -> Result<()> {
    reserve_quota(w, workspace_id, bytes, limits.quota_bytes, except_upload)?;
    if except_upload.is_empty() {
        reserve_ceiling(w, app, bytes, limits.ceiling_bytes)?;
    }
    Ok(())
}

/// Moves the bytes of a file krnl-import kept aside (`importedFiles`) into `fileChunks` under `path`, a
/// slice of `ATTACHMENT_CHUNK_BYTES` a chunk, and records it with the id and creation time it came with
/// (file_move_in.rs). An empty file gets one empty chunk, as `put_bytes` writes it. Nothing is reserved:
/// the bytes count for the workspace already, through `importedFiles` (D10).
pub(crate) fn promote_imported(
    w: &Write,
    id: &str,
    size: u64,
    path: &str,
    created: f64,
    meta: krnl_store::Doc,
) -> Result<()> {
    copy_imported(w, id, size, path)?;
    w.insert_moved(Table::Storage, id, created, meta)
}

/// Copies the bytes of kept file `id` into `fileChunks` under `path`, as `promote_imported` does, for a
/// row that is here already.
pub(crate) fn copy_imported(w: &Write, id: &str, size: u64, path: &str) -> Result<()> {
    if size == 0 {
        return put_bytes(w, path, &[]);
    }
    let mut stmt = w.conn().prepare_cached(
        "insert into fileChunks (id, n, bytes) select ?1, ?2, substr(content, ?3, ?4) from importedFiles where id = ?5",
    )?;
    let mut at = 0u64;
    let mut n = 0i64;
    loop {
        let length = (size - at).min(ATTACHMENT_CHUNK_BYTES as u64);
        anyhow::ensure!(
            stmt.execute(params![path, n, i64::try_from(at + 1)?, i64::try_from(length)?, id])? == 1,
            "Imported bytes disappeared"
        );
        at += length;
        if at == size {
            break;
        }
        n += 1;
    }
    Ok(())
}

// TS: hub/server/blobs.ts:125
pub fn put_bytes(w: &Write, key: &str, bytes: &[u8]) -> Result<()> {
    let mut stmt = w.conn().prepare_cached("insert into fileChunks (id, n, bytes) values (?1, ?2, ?3)")?;
    if bytes.is_empty() {
        // Keep an empty object present so copying it can distinguish it from a missing object.
        stmt.execute(params![key, 0, bytes])?;
    }
    for (n, part) in bytes.chunks(ATTACHMENT_CHUNK_BYTES).enumerate() {
        stmt.execute(params![key, n as i64, part])?;
    }
    Ok(())
}

// TS: hub/server/blobs.ts:134
pub fn read_range(r: &Read, key: &str, size: u64, start: u64, end: u64) -> Result<Vec<u8>> {
    finish_range(read_range_here(r, key, size, start, end)?)
}

fn finish_range((mut out, rest): (Vec<u8>, Option<RestElsewhere>)) -> Result<Vec<u8>> {
    if let Some(rest) = rest {
        out.extend(rest.fetch()?);
    }
    Ok(out)
}

/// Fetch remote bytes only after returning the database reader to the pool.
pub(crate) fn stored_range(app: &App, key: &str, size: u64, start: u64, end: u64) -> Result<Vec<u8>> {
    finish_range(app.store.read(|r| read_range_here(r, key, size, start, end))?)
}

/// The part of a stored file's bytes that moved to the object store since a read began, to fetch once it ends.
struct RestElsewhere {
    remote: Remote,
    /// The database's path as SQLite names it, which finds this core's object store client.
    db: Option<std::path::PathBuf>,
    from: u64,
    end: u64,
    size: u64,
}

impl RestElsewhere {
    fn fetch(&self) -> Result<Vec<u8>> {
        let client = storage_s3::client_for(self.db.as_deref(), &self.remote.bucket)?;
        client.get_range_of(&self.remote.object, self.from, self.end, Some(self.size))
    }
}

/// `read_range`, but the bytes that moved to the object store are left for the caller to fetch after the read:
/// a fetch can take a long while, and the read holds one of the store's few readers.
fn read_range_here(r: &Read, key: &str, size: u64, start: u64, end: u64) -> Result<(Vec<u8>, Option<RestElsewhere>)> {
    if size == 0 || end < start {
        return Ok((Vec::new(), None));
    }
    let chunk_bytes = ATTACHMENT_CHUNK_BYTES as u64;
    let mut offset = start;
    let mut out = Vec::new();
    let mut stmt = r.conn().prepare_cached("select substr(bytes, ?3, ?4) from fileChunks where id = ?1 and n = ?2")?;
    while offset <= end {
        let within = offset % chunk_bytes;
        let length = (chunk_bytes - within).min(end - offset + 1);
        let part: Option<Vec<u8>> = stmt
            .query_row(params![key, (offset / chunk_bytes) as i64, (within + 1) as i64, length as i64], |row| {
                row.get(0)
            })
            .optional()?;
        let Some(part) = part.filter(|p| !p.is_empty()) else {
            // Moved to the object store since: the rest is read from there.
            if let Some(remote) = remote_object(r, key)? {
                let db = r.conn().path().map(std::path::PathBuf::from);
                return Ok((out, Some(RestElsewhere { remote, db, from: offset, end, size })));
            }
            return Err(AppError::app("not_found", "File removed during download").into());
        };
        offset += part.len() as u64;
        out.extend_from_slice(&part);
    }
    Ok((out, None))
}

// TS: hub/server/files.ts:111
pub(crate) async fn bounded_body(req: Request, limit: usize) -> Result<Vec<u8>> {
    if let Some(declared) = req.headers().get(header::CONTENT_LENGTH) {
        let declared = declared.as_bytes();
        if !declared.is_empty()
            && (!declared.iter().all(u8::is_ascii_digit)
                || std::str::from_utf8(declared)?.parse::<f64>().unwrap_or(f64::INFINITY) > limit as f64)
        {
            return Err(FileError("Request body too large", StatusCode::PAYLOAD_TOO_LARGE).into());
        }
    }
    let mut stream = req.into_body().into_data_stream();
    let mut body = Vec::new();
    while let Some(part) = stream.next().await {
        let part = part?;
        if part.len() > limit - body.len() {
            return Err(FileError("Request body too large", StatusCode::PAYLOAD_TOO_LARGE).into());
        }
        body.extend_from_slice(&part);
    }
    Ok(body)
}

pub(crate) struct NewFile<'a> {
    pub(crate) workspace_id: &'a str,
    pub(crate) owner: &'a str,
    pub(crate) sha256: &'a str,
    pub(crate) content_type: &'a str,
    pub(crate) upload_id: &'a str,
    pub(crate) grant: Option<&'a UploadGrant>,
}

// TS: hub/server/files.ts:131
fn store_new(w: &Write, app: &App, f: NewFile<'_>, bytes: &[u8], limits: Limits) -> Result<String> {
    reserve_storage(w, app, f.workspace_id, bytes.len() as u64, f.upload_id, limits)?;
    let path = new_path();
    put_bytes(w, &path, bytes)?;
    record_new(w, f, path, bytes.len() as u64)
}

/// A file of a workspace export, stored again for the workspace it moves into, as an upload is
/// stored: counted against the workspace's quota and the storage ceiling. `owner` is a member id.
pub(crate) fn store_imported(
    w: &Write,
    app: &App,
    workspace_id: &str,
    owner: &str,
    content_type: &str,
    bytes: &[u8],
) -> Result<String> {
    let content_type = valid_content_type(content_type).unwrap_or_else(|_| "application/octet-stream".into());
    let sha256 = digest(bytes);
    let f = NewFile { workspace_id, owner, sha256: &sha256, content_type: &content_type, upload_id: "", grant: None };
    store_new(w, app, f, bytes, Limits::default())
}

fn record_new(w: &Write, f: NewFile<'_>, path: String, size: u64) -> Result<String> {
    record_upload(
        w,
        &UploadRecord {
            key: path.clone(),
            path,
            store: "postgres".into(),
            workspace_id: f.workspace_id.into(),
            owner: f.owner.into(),
            size,
            sha256: STANDARD.encode(hex::decode(f.sha256)?),
            content_type: Some(f.content_type.into()),
            grant: f.grant.cloned(),
        },
    )
}

/// One staged chunk of a complete upload, copied in a write of its own to the bytes of the file it
/// becomes. That file's path is the upload's id, a random UUID as today's fileId is, so copies a finish
/// never committed can be found and taken back.
pub(crate) fn copy_staged_chunk(w: &Write, upload_id: &str, n: usize) -> Result<()> {
    w.conn().execute(
        "insert into fileChunks(id, n, bytes) select ?1, chunk_index, content from fileUploadChunks
         where upload_id = ?1 and chunk_index = ?2 and not exists (select 1 from fileChunks where id = ?1 and n = ?2)",
        params![upload_id, n],
    )?;
    Ok(())
}

/// Takes back a chunk `copy_staged_chunk` copied for a finish that did not commit, only while its
/// session is present and unfinished. Once another finish of the same upload has committed, the chunk
/// is that file's. Once the session is gone, `cleanup_expired_uploads` has taken back its uncommitted
/// copies in the write that removed it, and `copy_staged_chunk` copies nothing more, as the session's
/// staged chunks went with it.
pub(crate) fn drop_copied_chunk(w: &Write, upload_id: &str, n: usize) -> Result<()> {
    w.conn().execute(
        "delete from fileChunks where id = ?1 and n = ?2
         and exists (select 1 from fileUploads where id = ?1 and storage_id is null)",
        params![upload_id, n],
    )?;
    Ok(())
}

/// TS: files.ts:131 storeNew, for a finished upload whose digest was checked and whose chunks were
/// copied (`copy_staged_chunk`) before this write. Any chunk a failed finish of the same upload took
/// back meanwhile is copied again here.
pub(crate) fn store_pending(w: &Write, app: &App, f: NewFile<'_>, size: u64, limits: Limits) -> Result<String> {
    reserve_storage(w, app, f.workspace_id, size, f.upload_id, limits)?;
    let path = f.upload_id.to_owned();
    if size == 0 {
        put_bytes(w, &path, &[])?;
    } else {
        let copied: u64 = w.conn().query_row("select count(*) from fileChunks where id = ?1", [&path], |r| r.get(0))?;
        if copied < size.div_ceil(ATTACHMENT_CHUNK_BYTES as u64) {
            w.conn().execute(
                "insert into fileChunks(id, n, bytes) select ?1, c.chunk_index, c.content from fileUploadChunks c
                 where c.upload_id = ?1 and not exists (select 1 from fileChunks f where f.id = ?1 and f.n = c.chunk_index)",
                [&path],
            )?;
        }
    }
    record_new(w, f, path, size)
}

fn identifier(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

// TS: hub/server/files.ts:143
pub async fn handle_upload(State(app): State<Arc<App>>, req: Request) -> Response {
    handle_upload_with_limits(app, req, Limits::default()).await
}

/// Whether the owner of an upload link may still use it. A guest needs Edit on the board it was made for.
fn may_upload(app: &App, r: &Read, grant: &UploadGrant) -> Result<bool> {
    let cloud = app.provisioned_workspace.is_some();
    let Some(m) = r.get(Table::Members, &grant.owner)? else { return Ok(!cloud) };
    let here = m["workspaceId"] == grant.workspace && m.get("removed") != Some(&Value::Bool(true));
    let role = m.get("role").and_then(Value::as_str);
    if m["kind"] == "human" && role == Some("guest") {
        let board = r.get(Table::Boards, &grant.target)?.filter(|_| here);
        let Some(board) = board else { return Ok(false) };
        let project = board.get("projectId").and_then(Value::as_str);
        return Ok(own_perms(r, &m, project)?.get(Feature::Boards) == Level::Edit);
    }
    Ok(!cloud || here && (m["kind"] == "agent" || matches!(role, Some("member" | "admin" | "owner"))))
}

// TS: hub/server/files.ts:143; hub/server/blobs.ts:202 (the limits parameter is also used by tests).
pub async fn handle_upload_with_limits(app: Arc<App>, req: Request, limits: Limits) -> Response {
    let Ok(Query(query)) = Query::<Vec<(String, String)>>::try_from_uri(req.uri()) else {
        return json(json!({ "error": "Upload link expired" }), StatusCode::FORBIDDEN);
    };
    let value = |key: &str| query.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str()).unwrap_or_default();
    let exp = value("exp");
    let nonce = value("nonce");
    let grant = UploadGrant {
        target: value("target").into(),
        owner: value("owner").into(),
        workspace: value("workspace").into(),
    };
    let grant_ok = identifier(nonce, 20, 64)
        && [&grant.target, &grant.owner, &grant.workspace].into_iter().all(|v| identifier(v, 1, 80));
    let expiry = exp.parse::<f64>().unwrap_or(f64::INFINITY);
    if exp.is_empty()
        || !exp.bytes().all(|b| b.is_ascii_digit())
        || !grant_ok
        || !constant_equal(value("sig"), &sign(&app.secrets.topic, "upload", &upload_payload(exp, nonce, &grant)))
        || expiry <= now_ms() as f64
        || expiry > (now_ms() + UPLOAD_TTL_MS) as f64
    {
        return json(json!({ "error": "Upload link expired" }), StatusCode::FORBIDDEN);
    }
    let headers = req.headers().clone();
    let result = async {
        let body = bounded_body(req, SMALL_MAX_BYTES).await?;
        let content_type = valid_content_type(&content_type(&headers))?;
        let nonce = nonce.to_owned();
        tokio::task::spawn_blocking(move || {
            // The nonce stays claimed even when the later write rolls back.
            let claimed = app.store.write(|w| {
                Ok(w.conn().execute(
                    "insert into fileUploadNonces (nonce, created) values (?1, ?2) on conflict do nothing",
                    params![nonce, now_ms() as f64],
                )?)
            })?;
            if claimed == 0 {
                return Err(FileError("This upload link has already been used", StatusCode::FORBIDDEN).into());
            }
            let sha256 = digest(&body);
            let (storage_id, writes) = app.store.write_tracked(|w| {
                // A signed upload link can outlive a person's access. Check the
                // owner in the same transaction as the bytes, even on a cookie-free upload.
                if !may_upload(&app, w, &grant)? {
                    return Err(FileError("Upload access ended", StatusCode::FORBIDDEN).into());
                }
                store_new(
                    w,
                    &app,
                    NewFile {
                        workspace_id: &grant.workspace,
                        owner: &grant.owner,
                        sha256: &sha256,
                        content_type: &content_type,
                        upload_id: "",
                        grant: Some(&grant),
                    },
                    &body,
                    limits,
                )
            })?;
            crate::scheduler::announce(&app, &writes);
            Ok::<_, anyhow::Error>(storage_id)
        })
        .await?
    }
    .await;
    match result {
        Ok(storage_id) => json(json!({ "storageId": storage_id }), StatusCode::OK),
        Err(error) => file_error(error),
    }
}

/// Bytes a download reads from the store at a time. TS: hub/server/blobs.ts:27
const READ_CHUNK_BYTES: u64 = 1024 * 1024;

/// One `bytes=` range of a download. TS: hub/server/files.ts:163 byteRange
#[derive(Debug, PartialEq, Eq)]
pub enum ByteRange {
    /// No range, or one this parser does not read: the whole file (TS null).
    Whole,
    Part {
        start: u64,
        end: u64,
    },
    /// A 416 (TS 'unsatisfiable').
    Unsatisfiable,
}

// TS: hub/server/files.ts:163
pub fn byte_range(header: Option<&str>, size: u64) -> ByteRange {
    let Some(header) = header else { return ByteRange::Whole };
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    let parts = js_trim(header).strip_prefix("bytes=").and_then(|rest| rest.split_once('-'));
    let Some((from, to)) = parts.filter(|(from, to)| digits(from) && digits(to)) else { return ByteRange::Whole };
    if from.is_empty() && to.is_empty() {
        return ByteRange::Whole;
    }
    if size == 0 {
        return ByteRange::Unsatisfiable;
    }
    // `Number(digits)`: a number past 2^64 is still a number, not an error.
    let number = |s: &str| s.parse::<f64>().unwrap_or(f64::INFINITY);
    let size = size as f64;
    if from.is_empty() {
        let n = number(to);
        if n == 0.0 {
            return ByteRange::Unsatisfiable;
        }
        return ByteRange::Part { start: (size - n).max(0.0) as u64, end: (size - 1.0) as u64 };
    }
    let start = number(from);
    let last = if to.is_empty() { size - 1.0 } else { number(to).min(size - 1.0) };
    if start >= size || (!to.is_empty() && number(to) < start) {
        return ByteRange::Unsatisfiable;
    }
    ByteRange::Part { start: start as u64, end: last as u64 }
}

/// `decodeURIComponent`, which refuses a broken escape or bytes that are not UTF-8.
fn decode_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok())?;
            out.push(u8::from_str_radix(hex, 16).ok().filter(|_| hex.bytes().all(|b| b.is_ascii_hexdigit()))?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// A download link's signed payload. TS: hub/server/files.ts:183
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Signed {
    #[serde(default)]
    v: Value,
    #[serde(default)]
    path: Value,
    #[serde(default)]
    storage_id: Value,
    #[serde(default)]
    exp: Value,
    #[serde(flatten)]
    context: StorageContext,
}

/// `Number.isSafeInteger`.
fn safe_integer(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| n.is_finite() && n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
}

/// A file name for `filename="..."`: no quote, backslash or anything but printable ASCII, each
/// UTF-16 unit of anything else one `_`. TS: hub/server/files.ts:196
fn quoted_name(name: &str) -> String {
    let mut out = String::new();
    for c in attachment_name(name).chars() {
        match c {
            '"' | '\\' => out.push('_'),
            ' '..='~' => out.push(c),
            _ => out.extend(std::iter::repeat_n('_', c.len_utf16())),
        }
    }
    out
}

/// What the download route sends once the link and the caller are checked.
struct Download {
    authorized: crate::functions::files_access::Authorized,
    store: String,
    /// The bucket a legacy row (`store: "r2"`) names, if it names one.
    bucket: Option<String>,
    key: String,
    size: u64,
}

/// GET /api/storage/{path}: a file's bytes, for a link `public_url` signed, after its caller's access
/// to the file is checked again. A link is only a signed pointer: who it was made for must still be
/// able to see what holds the file. TS: hub/server/files.ts:176 serveFile; hub/server/handler.ts:414
pub async fn serve_file(State(app): State<Arc<App>>, req: Request) -> Response {
    // TS: handler.ts:247 drops trailing slashes from the path before it routes.
    let path = req.uri().path().trim_end_matches('/');
    let Some(path) = path.strip_prefix("/api/storage/") else {
        return json(json!({ "error": "not_found" }), StatusCode::NOT_FOUND);
    };
    let Some(path) = decode_component(path) else {
        // decodeURIComponent throws before serveFile runs, and nothing catches it.
        return json(json!({ "error": "Attachment request failed" }), StatusCode::INTERNAL_SERVER_ERROR);
    };
    let query = Query::<Vec<(String, String)>>::try_from_uri(req.uri()).map(|Query(q)| q).unwrap_or_default();
    let param = |key: &str| query.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str());
    let range =
        req.headers().get(header::RANGE).map(|v| v.as_bytes().iter().map(|&b| char::from(b)).collect::<String>());
    let result = async {
        let token = param("token").unwrap_or_default();
        if token.encode_utf16().count() > 8000 {
            return Err(FileError("Invalid download link", StatusCode::FORBIDDEN).into());
        }
        let pieces: Vec<&str> = token.split('.').collect();
        if pieces.len() != 2 || !constant_equal(pieces[1], &sign(&app.secrets.topic, "download", pieces[0])) {
            return Err(FileError("Invalid download link", StatusCode::FORBIDDEN).into());
        }
        let signed: Signed = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(pieces[0])?)?;
        let now = now_ms() as f64;
        let exp = safe_integer(&signed.exp);
        if signed.v.as_f64() != Some(1.0)
            || signed.path.as_str() != Some(path.as_str())
            || signed.storage_id.as_str().is_none_or(|id| param("storageId") != Some(id))
            || exp.is_none_or(|exp| exp <= now || exp > now + (DOWNLOAD_TTL_MS + LINK_WINDOW_MS) as f64)
        {
            return Err(FileError("Download link expired", StatusCode::FORBIDDEN).into());
        }
        let exp = exp.unwrap_or_default();
        let storage_id = signed.storage_id.as_str().unwrap_or_default().to_owned();
        let context = minimal_context(Some(&signed.context));
        let reader = app.clone();
        let file = tokio::task::spawn_blocking(move || {
            // filesAccess:authorize's validator takes only a storage id.
            if !is_id_of(&storage_id, Table::Storage) {
                bail!("storageId is not an id of _storage");
            }
            let identity = Identity {
                token_identifier: context.identity.map(|i| i.token_identifier).unwrap_or_default(),
                name: String::new(),
                email: String::new(),
            };
            reader.store.read(|r| {
                let ctx = crate::rpc::Ctx::new(&reader, &identity);
                let Some(authorized) = authorize(&ctx, r, &storage_id, context.credential.as_ref())? else {
                    return Err(FileError("No access to that file", StatusCode::FORBIDDEN).into());
                };
                let row = r
                    .get(Table::Storage, &storage_id)?
                    .filter(|d| d.get("path").and_then(Value::as_str) == Some(&path));
                // TS: hub/server/blobs.ts:65 storedFileOf
                Ok(row.map(|d| Download {
                    authorized,
                    store: if d.get("store").and_then(Value::as_str) == Some("r2") { "r2" } else { "postgres" }.into(),
                    bucket: d.get("bucket").and_then(Value::as_str).map(str::to_owned),
                    key: d.get("key").and_then(Value::as_str).unwrap_or(&path).to_owned(),
                    size: d.get("size").and_then(Value::as_u64).unwrap_or(0),
                }))
            })
        })
        .await??;
        Ok::<_, anyhow::Error>((file, exp))
    }
    .await;
    let (file, exp) = match result {
        Ok((Some(file), exp)) => (file, exp),
        Ok((None, _)) => return json(json!({ "error": "Not found" }), StatusCode::NOT_FOUND),
        Err(error) => return file_error(error),
    };
    let (served_type, inline) = served_as(&file.authorized.content_type);
    // A picture shown small is sent as a smaller copy (`pictures`), and only ever to a page that asked for one.
    let shown = range.is_none().then(|| pictures::wanted(param("w"), param("h"), served_type, file.size)).flatten();
    let copy = match shown {
        Some(shown) if file.store != "r2" => smaller_copy(&app, &file, shown).await,
        _ => None,
    };
    let served_type = copy.as_ref().map_or(served_type, |c| c.content_type);
    let size = copy.as_ref().map_or(file.size, |c| c.bytes.len() as u64);
    let range = byte_range(range.as_deref(), size);
    if range == ByteRange::Unsatisfiable {
        let mut answer = (StatusCode::RANGE_NOT_SATISFIABLE, private_headers()).into_response();
        if let Ok(v) = format!("bytes */{size}").parse() {
            answer.headers_mut().insert(header::CONTENT_RANGE, v);
        }
        return answer;
    }
    // Where the bytes are: this store's own chunks, an object the offloader moved them to, or (for a row
    // made by today's hosted backend, `store: "r2"`) the object its key names, only in a bucket it is
    // bound to (its own `bucket`, or `KRNL_S3_LEGACY_BUCKET`) and inside this core's prefix.
    let located = if copy.is_some() {
        Ok(None)
    } else if file.store == "r2" {
        match app.blobs.get() {
            Some(client) => match client.legacy_object(file.bucket.as_deref(), &file.key) {
                Ok(object) => Ok(Some(Remote { bucket: client.config.bucket.clone(), object })),
                Err(e) => {
                    tracing::warn!("[blobs] a legacy stored file is not read: {e:#}");
                    return file_error(
                        AppError::app(
                            "unavailable",
                            "This file's bytes are in an object store this core is not bound to",
                        )
                        .into(),
                    );
                }
            },
            // TS: hub/server/blobs.ts:216, the only store this device has is its own database.
            None => return file_error(AppError::app("unavailable", "File storage on R2 is not configured").into()),
        }
    } else {
        let (reader, key) = (app.clone(), file.key.clone());
        tokio::task::spawn_blocking(move || reader.store.read(|r| located_remote(r, &key)))
            .await
            .map_err(anyhow::Error::from)
            .and_then(|r| r)
    };
    let remote = match located {
        Ok(remote) => remote,
        Err(e) => return file_error(e),
    };
    let (start, end, partial) = match range {
        ByteRange::Part { start, end } => (start, end, true),
        _ => (0, size.saturating_sub(1), false),
    };
    let length = if size == 0 { 0 } else { end - start + 1 };
    let name = &file.authorized.name;
    let disposition = format!(
        "{}; filename=\"{}\"; filename*=UTF-8''{}",
        if inline { "inline" } else { "attachment" },
        quoted_name(name),
        encode_component(name, false)
    );
    // A stored file never changes; this link may be reused (by this browser only) until it expires.
    let cache_for = ((exp - now_ms() as f64) / 1000.0).floor().max(0.0);
    let mut headers = HeaderMap::new();
    for (k, v) in private_headers() {
        headers.insert(k, axum::http::HeaderValue::from_static(v));
    }
    // A stored file is someone's bytes, under whatever type they gave it, on the core's own origin. Should a
    // browser or webview show one (an HTML or SVG file opened in a tab or the app's window) it is a sandboxed
    // page with no scripts, styles, forms or requests of its own, never a page of the app.
    headers.insert(header::CONTENT_SECURITY_POLICY, axum::http::HeaderValue::from_static(STORED_FILE_CSP));
    let values = [
        (header::CACHE_CONTROL, format!("private, max-age={cache_for}")),
        (header::ACCEPT_RANGES, "bytes".into()),
        (header::CONTENT_TYPE, served_type.to_owned()),
        (header::CONTENT_LENGTH, length.to_string()),
        (header::CONTENT_DISPOSITION, disposition),
    ];
    for (k, v) in
        values.into_iter().chain(partial.then(|| (header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))))
    {
        match axum::http::HeaderValue::from_str(&v) {
            Ok(v) => {
                headers.insert(k, v);
            }
            Err(e) => return file_error(e.into()),
        }
    }
    let body = match remote {
        _ if size == 0 => axum::body::Body::empty(),
        _ if copy.is_some() => copy.map(|c| c.bytes).unwrap_or_default().into(),
        None => download_body(app, file.key, size, start, end),
        Some(remote) => {
            // This app's own client, and only for its own bucket.
            let client = match app.blobs.get().filter(|c| c.config.bucket == remote.bucket) {
                Some(client) => client.clone(),
                None => {
                    return file_error(
                        AppError::app(
                            "unavailable",
                            "This file's bytes are in an object store this core is not configured for",
                        )
                        .into(),
                    )
                }
            };
            match client.stream_range(&remote.object, start, end, size).await {
                Ok(body) => body,
                Err(e) => {
                    tracing::error!("[blobs] download from the object store failed: {e:#}");
                    return file_error(e);
                }
            }
        }
    };
    let status = if partial { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK };
    (status, headers, body).into_response()
}

/// A copy of a stored picture for the size it is shown at, or none when the file is to be sent whole. Whoever calls
/// this has checked that the person may read the file.
async fn smaller_copy(app: &Arc<App>, file: &Download, shown: krnl_pictures::Shown) -> Option<pictures::Copy> {
    if let Some(held) = app.pictures.held(&file.key, shown) {
        return held;
    }
    let _turn = app.pictures.making.acquire().await.ok()?;
    // Another page may have asked for the same one while this waited.
    if let Some(held) = app.pictures.held(&file.key, shown) {
        return held;
    }
    let (reader, key, size) = (app.clone(), file.key.clone(), file.size);
    let bytes = tokio::task::spawn_blocking(move || stored_range(&reader, &key, size, 0, size - 1)).await.ok()?.ok()?;
    // A picture the decoder cannot take, even one it stops at, only means there is no copy.
    let made = tokio::task::spawn_blocking(move || pictures::smaller(&bytes, shown)).await;
    let copy = made.unwrap_or_default();
    app.pictures.hold(file.key.clone(), shown, copy.clone());
    copy
}

/// The bytes `start..=end` of a stored file, read a chunk at a time as they are sent, so a whole file
/// never sits in memory. A file deleted part way ends the download with an error. TS: hub/server/blobs.ts:134
fn download_body(app: Arc<App>, key: String, size: u64, start: u64, end: u64) -> axum::body::Body {
    let parts = futures_util::stream::unfold(start, move |offset| {
        let (app, key) = (app.clone(), key.clone());
        async move {
            if offset > end {
                return None;
            }
            let last = (offset + READ_CHUNK_BYTES - 1).min(end);
            let read = tokio::task::spawn_blocking(move || stored_range(&app, &key, size, offset, last))
                .await
                .map_err(anyhow::Error::from)
                .and_then(|r| r);
            Some(match read {
                Ok(part) => (Ok(axum::body::Bytes::from(part)), last + 1),
                Err(e) => (Err(std::io::Error::other(e.to_string())), end + 1),
            })
        }
    });
    axum::body::Body::from_stream(parts)
}

fn content_type(headers: &HeaderMap) -> String {
    headers
        .get(header::CONTENT_TYPE)
        .map(|v| v.as_bytes().iter().map(|&b| char::from(b)).collect())
        .unwrap_or_else(|| "application/octet-stream".into())
}

// TS: hub/server/files.ts:47
#[derive(Debug)]
pub(crate) struct FileError(pub(crate) &'static str, pub(crate) StatusCode);

impl std::fmt::Display for FileError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for FileError {}

// TS: hub/server/files.ts:214,47
pub(crate) fn file_error(error: anyhow::Error) -> Response {
    if let Some(FileError(message, status)) = error.downcast_ref::<FileError>() {
        return json(json!({ "error": message }), *status);
    }
    if let Some(AppError::App { code, message }) = error.downcast_ref::<AppError>() {
        let status = match *code {
            "not_found" => StatusCode::NOT_FOUND,
            "bad_request" => StatusCode::BAD_REQUEST,
            "quota_exceeded" => StatusCode::PAYLOAD_TOO_LARGE,
            "storage_full" => StatusCode::INSUFFICIENT_STORAGE,
            "unavailable" => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::FORBIDDEN,
        };
        return json(json!({ "error": message, "code": code }), status);
    }
    json(json!({ "error": "Attachment request failed" }), StatusCode::INTERNAL_SERVER_ERROR)
}

// TS: hub/server/files.ts:221
pub(crate) fn valid_content_type(value: &str) -> Result<String> {
    let token = |b: u8| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b);
    let valid = value.split_once('/').is_some_and(|(kind, rest)| {
        let end = rest.bytes().take_while(|&b| token(b)).count();
        !kind.is_empty()
            && kind.bytes().all(token)
            && end > 0
            && (end == rest.len()
                || rest[end..]
                    .trim_start_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
                    .starts_with(';'))
    });
    if value.encode_utf16().count() > 160 || value.chars().any(|c| c < ' ' || c == '\u{7f}') || !valid {
        return Err(FileError("Invalid content type", StatusCode::BAD_REQUEST).into());
    }
    Ok(value.to_lowercase())
}

/// A manifest already authenticated against the attachment's current signed scope.
/// The host supplies the admitted attachment owner and checked media type.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SyncBlobSpec {
    pub manifest: [u8; 32],
    pub storage_id: String,
    pub workspace_id: String,
    pub owner: String,
    pub size: u64,
    pub sha256: [u8; 32],
    pub content_type: Option<String>,
}

const SYNC_BLOB_PART: usize = 240 * 1024;
const SYNC_BLOB_PENDING: u64 = 256 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncBlobProgress {
    Pending(u64),
    Published,
}

fn blob_progress(r: &Read, spec: &SyncBlobSpec) -> Result<Option<SyncBlobProgress>> {
    if let Some(row) = r.get(Table::Storage, &spec.storage_id)? {
        let verified = row.get("syncBlobManifest").is_some()
            && row.get("workspaceId").and_then(Value::as_str) == Some(spec.workspace_id.as_str())
            && row.get("sha256").and_then(Value::as_str) == Some(hex::encode(spec.sha256).as_str())
            && row.get("size").and_then(Value::as_u64) == Some(spec.size);
        anyhow::ensure!(verified, "attachment identity is already in use");

        return Ok(Some(SyncBlobProgress::Published));
    }
    let pending: Option<(String, u64)> = r
        .conn()
        .prepare_cached("select spec, next_offset from sync_blobs_v2 where storage = ?1")?
        .query_row([&spec.storage_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    if let Some((saved, offset)) = pending {
        anyhow::ensure!(
            serde_json::from_str::<SyncBlobSpec>(&saved)? == *spec,
            "staged attachment differs from manifest"
        );
        return Ok(Some(SyncBlobProgress::Pending(offset)));
    }
    Ok(None)
}

/// Reserve bounded encrypted staging. The host rechecks the signed claim before calling
/// begin, put or publish, including after restart or a policy rotation.
pub fn begin_sync_blob(w: &Write, spec: &SyncBlobSpec) -> Result<SyncBlobProgress> {
    anyhow::ensure!(
        is_id_of(&spec.storage_id, Table::Storage) && spec.size <= ATTACHMENT_MAX_BYTES,
        "invalid attachment manifest"
    );
    anyhow::ensure!(
        is_id_of(&spec.workspace_id, Table::Workspaces) && is_id_of(&spec.owner, Table::Members),
        "invalid attachment owner"
    );
    if let Some(content_type) = &spec.content_type {
        valid_content_type(content_type)?;
    }
    w.sync_atomic(|| {
        w.conn().execute_batch(
            "create table if not exists sync_blobs_v2 (
                 storage text primary key, spec text not null, size integer not null,
                 next_offset integer not null default 0
             ) without rowid;
             create table if not exists sync_blob_parts_v2 (
                 storage text not null, offset integer not null, bytes blob not null,
                 primary key (storage, offset)
             ) without rowid;",
        )?;
        if let Some(progress) = blob_progress(w, spec)? {
            return Ok(progress);
        }
        let (used, count): (u64, u64) =
            w.conn().query_row("select coalesce(sum(size), 0), count(*) from sync_blobs_v2", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
        anyhow::ensure!(used <= SYNC_BLOB_PENDING - spec.size && count < 1024, "attachment staging is full");
        w.conn().execute(
            "insert into sync_blobs_v2 (storage, spec, size) values (?1, ?2, ?3)",
            params![spec.storage_id, serde_json::to_string(spec)?, spec.size],
        )?;
        Ok(SyncBlobProgress::Pending(0))
    })
}

pub fn stage_sync_blob_part(w: &Write, spec: &SyncBlobSpec, offset: u64, bytes: &[u8]) -> Result<SyncBlobProgress> {
    let end = offset.checked_add(bytes.len() as u64).context("invalid attachment offset")?;
    anyhow::ensure!(
        offset < spec.size
            && offset.is_multiple_of(SYNC_BLOB_PART as u64)
            && bytes.len() as u64 == (spec.size - offset).min(SYNC_BLOB_PART as u64),
        "invalid attachment part size",
    );
    w.sync_atomic(|| {
        let progress = blob_progress(w, spec)?.context("attachment staging is missing")?;
        let SyncBlobProgress::Pending(next) = progress else { return Ok(progress) };
        if next != offset {
            let same: Option<bool> = w
                .conn()
                .prepare_cached("select bytes = ?3 from sync_blob_parts_v2 where storage = ?1 and offset = ?2")?
                .query_row(params![spec.storage_id, offset, bytes], |r| r.get(0))
                .optional()?;
            anyhow::ensure!(same == Some(true), "attachment part does not continue verified staging");
            return Ok(progress);
        }
        w.conn()
            .execute("insert into sync_blob_parts_v2 values (?1, ?2, ?3)", params![spec.storage_id, offset, bytes])?;
        w.conn()
            .execute("update sync_blobs_v2 set next_offset = ?2 where storage = ?1", params![spec.storage_id, end])?;
        Ok(SyncBlobProgress::Pending(end))
    })
}

pub fn discard_sync_blob(w: &Write, spec: &SyncBlobSpec) -> Result<()> {
    w.sync_atomic(|| {
        if matches!(blob_progress(w, spec)?, Some(SyncBlobProgress::Pending(_))) {
            clear_sync_blob(w, &spec.storage_id)?;
        }
        Ok(())
    })
}

fn clear_sync_blob(w: &Write, id: &str) -> Result<()> {
    w.conn().execute("delete from sync_blob_parts_v2 where storage = ?1", [id])?;
    w.conn().execute("delete from sync_blobs_v2 where storage = ?1", [id])?;
    Ok(())
}

/// Atomically publish an attachment after all parts and the full digest have been checked.
/// Ordinary range reads only see the completed metadata and fileChunks rows.
pub fn publish_sync_blob(w: &Write, app: &App, spec: &SyncBlobSpec, limits: Limits) -> Result<SyncBlobProgress> {
    w.sync_atomic(|| {
        let progress = blob_progress(w, spec)?.context("attachment staging is missing")?;
        let SyncBlobProgress::Pending(next) = progress else { return Ok(progress) };
        if next != spec.size {
            return Ok(progress);
        }
        reserve_storage(w, app, &spec.workspace_id, spec.size, "", limits)?;
        let key = new_path();
        let mut insert = w.conn().prepare_cached("insert into fileChunks (id, n, bytes) values (?1, ?2, ?3)")?;
        let mut select = w
            .conn()
            .prepare_cached("select offset, bytes from sync_blob_parts_v2 where storage = ?1 order by offset")?;
        let mut rows = select.query([&spec.storage_id])?;
        let mut hasher = Sha256::new();
        let (mut offset, mut index) = (0, 0);
        let mut buffer = Vec::with_capacity(ATTACHMENT_CHUNK_BYTES);
        while let Some(row) = rows.next()? {
            let position: u64 = row.get(0)?;
            let bytes: Vec<u8> = row.get(1)?;
            anyhow::ensure!(offset == position, "attachment staging has a gap");
            offset += bytes.len() as u64;
            hasher.update(&bytes);
            let room = ATTACHMENT_CHUNK_BYTES - buffer.len();
            let (part, rest) = bytes.split_at(bytes.len().min(room));
            buffer.extend_from_slice(part);
            if buffer.len() == ATTACHMENT_CHUNK_BYTES {
                insert.execute(params![key, index, buffer])?;
                index += 1;
                buffer.clear();
            }
            buffer.extend_from_slice(rest);
        }
        let sha256: [u8; 32] = hasher.finalize().into();
        anyhow::ensure!(
            offset == spec.size && sha256 == spec.sha256,
            "attachment digest does not match the signed manifest"
        );
        if !buffer.is_empty() || index == 0 {
            insert.execute(params![key, index, buffer])?;
        }
        let record = UploadRecord {
            path: key.clone(),
            key,
            store: "postgres".into(),
            workspace_id: spec.workspace_id.clone(),
            owner: spec.owner.clone(),
            size: spec.size,
            sha256: hex::encode(spec.sha256),
            content_type: spec.content_type.clone(),
            grant: None,
        };
        let mut fields = serde_json::to_value(record)?.as_object().expect("upload record is an object").clone();
        fields.insert("syncBlobManifest".into(), serde_json::json!(hex::encode(spec.manifest)));
        w.project_locally(|w| w.insert_moved(Table::Storage, &spec.storage_id, now_ms() as f64, fields))?;
        clear_sync_blob(w, &spec.storage_id)?;
        Ok(SyncBlobProgress::Published)
    })
}

pub fn read_sync_blob_part(r: &Read, id: &str, offset: u64, limit: usize) -> Result<Vec<u8>> {
    anyhow::ensure!((1..=SYNC_BLOB_PART).contains(&limit), "invalid attachment page limit");
    let row = r.get(Table::Storage, id)?.context("attachment is not published")?;
    let size = row.get("size").and_then(Value::as_u64).context("attachment size is missing")?;
    let key =
        row.get("key").or_else(|| row.get("path")).and_then(Value::as_str).context("attachment path is missing")?;
    anyhow::ensure!(offset <= size, "invalid attachment offset");
    if offset == size {
        return Ok(Vec::new());
    }
    let end = size.min(offset + limit as u64);
    let bytes = read_range(r, key, size, offset, end - 1)?;
    anyhow::ensure!(bytes.len() as u64 == end - offset, "attachment bytes are unavailable");
    Ok(bytes)
}

/// Backfill a manifest from the stored bytes, including a legacy upload that has no saved hash.
pub fn describe_sync_blob(r: &Read, id: &str) -> Result<(u64, [u8; 32])> {
    let meta = get_metadata(r, id)?.context("attachment is not published")?;
    anyhow::ensure!(meta.size <= ATTACHMENT_MAX_BYTES, "attachment exceeds the transfer limit");
    let mut hash = Sha256::new();
    for offset in (0..meta.size).step_by(SYNC_BLOB_PART) {
        hash.update(read_sync_blob_part(r, id, offset, SYNC_BLOB_PART)?);
    }
    let digest: [u8; 32] = hash.finalize().into();
    anyhow::ensure!(
        meta.sha256.is_empty() || meta.sha256 == hex::encode(digest),
        "stored attachment digest does not match"
    );
    Ok((meta.size, digest))
}

// ----- Bytes in an object store (storage_s3.rs) -----
//
// Two local tables, made by the first offload pass, so a core that never offloads has neither:
// `blobObjects`, where offloaded bytes are (one row per stored file's key; copies share an object), and
// `blobDeletes`, objects no stored file names any more, deleted by the offloader once the write that
// removed their last file has committed. Neither syncs: they say where this core keeps its own bytes.

pub(crate) const REMOTE_TABLES: &str = "create table if not exists blobObjects (
         key text primary key, bucket text not null, object text not null,
         size integer not null, sha256 text not null, at integer not null
     );
     create index if not exists blobObjects_object on blobObjects (bucket, object);
     create table if not exists blobDeletes (
         bucket text not null, object text not null, at integer not null, primary key (bucket, object)
     );
     create table if not exists blobUploads (
         bucket text not null, object text not null, at integer not null, upload_id text,
         primary key (bucket, object)
     );";

/// `REMOTE_TABLES`, and the `upload_id` column a `blobUploads` made by an earlier build lacks.
pub(crate) fn ensure_remote_tables(w: &Write) -> Result<()> {
    w.conn().execute_batch(REMOTE_TABLES)?;
    let has: bool = w.conn().query_row(
        "select exists(select 1 from pragma_table_info('blobUploads') where name = 'upload_id')",
        [],
        |row| row.get(0),
    )?;
    if !has {
        w.conn().execute_batch("alter table blobUploads add column upload_id text")?;
    }
    Ok(())
}

/// Where one stored file's offloaded bytes are.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Remote {
    pub bucket: String,
    pub object: String,
}

fn remote_tables(r: &Read) -> Result<bool> {
    Ok(r.conn()
        .prepare_cached("select exists(select 1 from sqlite_master where type = 'table' and name = 'blobObjects')")?
        .query_row([], |row| row.get(0))?)
}

/// The object `key`'s bytes were offloaded to, if they were.
pub fn remote_object(r: &Read, key: &str) -> Result<Option<Remote>> {
    if !remote_tables(r)? {
        return Ok(None);
    }
    Ok(r.conn()
        .prepare_cached("select bucket, object from blobObjects where key = ?1")?
        .query_row([key], |row| Ok(Remote { bucket: row.get(0)?, object: row.get(1)? }))
        .optional()?)
}

/// The object to download `key` from, when its first chunk is not in the store.
fn located_remote(r: &Read, key: &str) -> Result<Option<Remote>> {
    let local: bool = r
        .conn()
        .prepare_cached("select exists(select 1 from fileChunks where id = ?1 and n = 0)")?
        .query_row([key], |row| row.get(0))?;
    if local {
        return Ok(None);
    }
    remote_object(r, key)
}

/// Whether the bytes for `key` are kept anywhere: in the store or in the object store.
pub(crate) fn has_bytes(r: &Read, key: &str) -> Result<bool> {
    let local: bool = r
        .conn()
        .prepare_cached("select exists(select 1 from fileChunks where id = ?1)")?
        .query_row([key], |row| row.get(0))?;
    Ok(local || remote_object(r, key)?.is_some())
}

/// ` or exists (...)`, for a query that asks whether a file's bytes are kept: true too when the key that
/// `key_sql` reads names offloaded bytes. Empty while nothing was ever offloaded.
pub(crate) fn remote_bytes_sql(r: &Read, key_sql: &str) -> Result<String> {
    Ok(if remote_tables(r)? {
        format!(" or exists (select 1 from blobObjects b where b.key = {key_sql})")
    } else {
        String::new()
    })
}

/// The size and SHA-256 (hex) the offloader read from `key`'s bytes before it moved them.
pub(crate) fn remote_digest(r: &Read, key: &str) -> Result<Option<(u64, String)>> {
    if !remote_tables(r)? {
        return Ok(None);
    }
    Ok(r.conn()
        .prepare_cached("select size, sha256 from blobObjects where key = ?1")?
        .query_row([key], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?)
}

fn forget_remote(w: &Write, key: &str) -> Result<()> {
    let Some(remote) = remote_object(w, key)? else { return Ok(()) };
    w.conn().execute("delete from blobObjects where key = ?1", [key])?;
    delete_if_unshared(w, &remote)
}

/// Note `remote` for deletion, in this write, unless a stored file still names it.
fn delete_if_unshared(w: &Write, remote: &Remote) -> Result<()> {
    let shared: bool = w
        .conn()
        .prepare_cached("select exists(select 1 from blobObjects where bucket = ?1 and object = ?2)")?
        .query_row(params![remote.bucket, remote.object], |row| row.get(0))?;
    if !shared {
        w.conn().execute(
            "insert or ignore into blobDeletes (bucket, object, at) values (?1, ?2, ?3)",
            params![remote.bucket, remote.object, now_ms() as i64],
        )?;
    }
    Ok(())
}

/// A copy of offloaded bytes: the new key names the same object. False when `key` was not offloaded.
fn share_remote(w: &Write, key: &str, path: &str) -> Result<bool> {
    if !remote_tables(w)? {
        return Ok(false);
    }
    let copied = w.conn().execute(
        "insert into blobObjects (key, bucket, object, size, sha256, at)
         select ?2, bucket, object, size, sha256, ?3 from blobObjects where key = ?1",
        params![key, path, now_ms() as i64],
    )?;
    Ok(copied == 1)
}

/// What one offload pass did.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Offloaded {
    /// Files whose bytes moved to the object store.
    pub uploaded: usize,
    /// Objects deleted from it.
    pub deleted: usize,
}

/// When a file that failed to offload is tried again: after 5 s, then twice as long each time, up to an
/// hour, so an object store that was down for a while is caught up with without a restart.
#[derive(Debug, Clone, Copy)]
struct Retry {
    attempts: u32,
    next: std::time::Instant,
}

/// What the offloader keeps between passes: when each file that failed is tried again. Bounded: past
/// `RETRY_LIMIT` files the one due soonest is forgotten, so it is simply tried on the next pass.
#[derive(Default)]
pub struct OffloadState {
    retry: HashMap<String, Retry>,
}

const RETRY_FIRST: std::time::Duration = std::time::Duration::from_secs(5);
const RETRY_MOST: std::time::Duration = std::time::Duration::from_secs(60 * 60);
const RETRY_LIMIT: usize = 4096;

impl OffloadState {
    fn waiting(&self, id: &str, now: std::time::Instant) -> bool {
        self.retry.get(id).is_some_and(|r| r.next > now)
    }

    fn failed(&mut self, id: &str, now: std::time::Instant) {
        if self.retry.len() >= RETRY_LIMIT && !self.retry.contains_key(id) {
            if let Some(soonest) = self.retry.iter().min_by_key(|(_, r)| r.next).map(|(k, _)| k.clone()) {
                self.retry.remove(&soonest);
            }
        }
        let attempts = self.retry.get(id).map_or(0, |r| r.attempts) + 1;
        let wait = RETRY_FIRST.saturating_mul(1 << attempts.saturating_sub(1).min(16)).min(RETRY_MOST);
        self.retry.insert(id.to_owned(), Retry { attempts, next: now + wait });
    }

    /// How many times `id` has failed in a row, for tests and logs.
    pub fn attempts(&self, id: &str) -> u32 {
        self.retry.get(id).map_or(0, |r| r.attempts)
    }

    /// Make every waiting file due now (tests: a clock that moves on).
    pub fn make_due(&mut self) {
        let now = std::time::Instant::now();
        for r in self.retry.values_mut() {
            r.next = now;
        }
    }
}

/// The key a failed delete of `remote` waits under in `OffloadState`, beside the stored files' ids (which
/// never hold a NUL).
fn delete_retry_key(remote: &Remote) -> String {
    format!("delete\0{}\0{}", remote.bucket, remote.object)
}

/// The most files one pass offloads, and the most objects it deletes.
const OFFLOAD_BATCH: i64 = 16;
const DELETE_BATCH: i64 = 64;
/// How often the offloader looks for work.
const OFFLOAD_EVERY: std::time::Duration = std::time::Duration::from_secs(3);
/// How long an object no stored file names is kept before it is deleted from the bucket. An encrypted
/// backup of the database (backup.rs) names the objects its rows point at, so this must be longer than
/// the oldest backup kept (`backup_interval × backup_retain`); krnl-serve refuses a shorter one.
pub const DEFAULT_DELETE_GRACE: std::time::Duration = std::time::Duration::from_secs(7 * 24 * 60 * 60);

/// Start the offloader for an app with an object store. Only the first call starts one. It stops when
/// the app shuts down (`App::begin_shutdown`), after the pass in progress.
pub(crate) fn start_offloader(app: &Arc<App>) {
    if app.blobs.get().is_none() || app.offloader_started.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let app2 = app.clone();
    let task = tokio::spawn(async move {
        let app = app2;
        let mut state = Some(OffloadState::default());
        while !app.shutdown.is_set() {
            let worker = app.clone();
            let mut held = state.take().unwrap_or_default();
            let ran = tokio::task::spawn_blocking(move || {
                // Counted until it ends, so a shutdown waits for it (shutdown.rs), and its writes need leave.
                let _work = worker.shutdown.blocking_work();
                let done = offload_pass(&worker, &mut held);
                (held, done)
            })
            .await;
            match ran {
                Ok((held, done)) => {
                    state = Some(held);
                    match done {
                        Ok(done) if done != Offloaded::default() => tracing::info!("[blobs] {done:?}"),
                        Ok(_) => {}
                        Err(e) => tracing::error!("[blobs] offload pass failed: {e:#}"),
                    }
                }
                Err(e) => tracing::error!("[blobs] offload pass stopped: {e}"),
            }
            tokio::select! {
                _ = tokio::time::sleep(OFFLOAD_EVERY) => {}
                _ = app.offload_wake.notified() => {}
                _ = app.shutdown.signaled() => {}
            }
        }
        tracing::info!("[blobs] the offloader stopped");
    });
    app.shutdown.track(task);
}

/// A write the offloader makes, with leave from the shutdown (shutdown.rs `write_permit`): refused once
/// the core is stopping, so nothing it does commits after the final checkpoint has begun.
fn background_write<T>(app: &App, f: impl FnOnce(&Write) -> Result<T>) -> Result<T> {
    let Some(_permit) = app.shutdown.write_permit() else {
        bail!("the core is stopping: the offloader writes nothing more")
    };
    app.store.write(f)
}

/// Uploads whose `blobObjects` row never committed (the write after the upload failed, or the process
/// stopped between the two): a multipart upload left open is aborted in the bucket, so its parts stop
/// taking space, and an object is noted for deletion, unless a row names it after all. No upload is in
/// flight when a pass starts, so every intent left is one of these. An abort that fails keeps its intent
/// for the next pass.
fn reconcile_uploads(app: &App, client: &S3Client) -> Result<usize> {
    let left: Vec<(Remote, Option<String>)> = app.store.read(|r| {
        let mut stmt = r.conn().prepare_cached("select bucket, object, upload_id from blobUploads order by at")?;
        let rows = stmt.query_map([], |row| Ok((Remote { bucket: row.get(0)?, object: row.get(1)? }, row.get(2)?)))?;
        Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
    })?;
    let mut orphans = 0;
    for (remote, upload_id) in left {
        if app.read_only() || app.shutdown.is_set() {
            break;
        }
        if let Some(upload_id) = upload_id.as_deref() {
            if remote.bucket != client.config.bucket {
                tracing::warn!("[blobs] an abandoned upload is in a bucket this core is not configured for: forgotten");
            } else if let Err(e) = client.abort_multipart(&remote.object, upload_id) {
                tracing::warn!("[blobs] could not abort an abandoned multipart upload yet: {e:#}");
                continue;
            }
        }
        let orphan = background_write(app, |w| {
            let recorded = object_referenced(w, &remote)?;
            if !recorded {
                delete_if_unshared(w, &remote)?;
            }
            // This record alone: the one for the upload just aborted (or none), never another's.
            w.conn().execute(
                "delete from blobUploads where bucket = ?1 and object = ?2 and upload_id is ?3",
                params![remote.bucket, remote.object, upload_id],
            )?;
            Ok(!recorded)
        })?;
        orphans += usize::from(orphan);
    }
    Ok(orphans)
}

/// Whether the object a stored file named until `deleted_at` (ms) may be deleted from the bucket now,
/// as the encrypted backups go (backup.rs): only once every verified backup kept in the bucket was made
/// after `deleted_at` (so none of them names it) and no backup that started before it is still being
/// made. The bucket's backups are listed whether or not this core makes backups now: ones an earlier
/// run (or a schedule since turned off) left are restorable, and name what they name. A listing of the
/// backups that cannot be made, or is too old, keeps it.
fn backups_allow_delete(app: &App, client: &S3Client, deleted_at: i64) -> bool {
    app.backup_gc.allow_delete(deleted_at, || crate::backup::oldest_verified_ms(client))
}

/// Up to `most` committed files whose bytes are still in the store: their id, key and size.
pub(crate) fn waiting_files(r: &Read, client: &S3Client, most: i64) -> Result<Vec<(String, String, u64)>> {
    // The offloader asks every few seconds, and nearly always nothing waits: a file's chunks go when its
    // bytes move. Without this, each look reads the record of every file the workspace has.
    let any: bool = r
        .conn()
        .prepare_cached("select exists(select 1 from fileChunks where n = 0)")?
        .query_row([], |row| row.get(0))?;
    if !any {
        return Ok(Vec::new());
    }
    // Exclude files with an un-aborted multipart upload inside the SQL query before LIMIT so 16 blocked
    // rows at the front cannot stall later offloads after a restart.
    let object_prefix =
        if client.config.prefix.is_empty() { String::new() } else { format!("{}/", client.config.prefix) };
    let mut stmt = r.conn().prepare_cached(
        "select d.id, coalesce(d.doc ->> '$.key', d.doc ->> '$.path'), coalesce(cast(d.doc ->> '$.size' as integer), 0)
         from _storage d
         where coalesce(d.doc ->> '$.store', '') != 'r2'
         and exists (select 1 from fileChunks f where f.n = 0 and f.id = coalesce(d.doc ->> '$.key', d.doc ->> '$.path'))
         and not exists (select 1 from blobObjects b where b.key = coalesce(d.doc ->> '$.key', d.doc ->> '$.path'))
         and not exists (
             select 1 from blobUploads u
             where u.bucket = ?2 and u.object = ?3 || d.id and u.upload_id is not null
         )
         order by d.id limit ?1",
    )?;
    let rows = stmt.query_map(params![most, client.config.bucket, object_prefix], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get::<_, i64>(2)?.max(0) as u64))
    })?;
    Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
}

/// One pass of the offloader: note the objects of uploads that never committed, delete the objects no
/// file names any more once they are older than the grace, then move committed files' bytes to the
/// object store. Blocks; does nothing while the workspace is fenced, or with no object store.
pub fn offload_pass(app: &App, state: &mut OffloadState) -> Result<Offloaded> {
    let mut done = Offloaded::default();
    let Some(client) = app.blobs.get() else { return Ok(done) };
    if app.read_only() || app.shutdown.is_set() {
        return Ok(done);
    }
    if !app.store.read(remote_tables)? || !app.store.read(upload_table)? || !app.store.read(upload_id_column)? {
        background_write(app, ensure_remote_tables)?;
    }
    let orphans = reconcile_uploads(app, client)?;
    if orphans > 0 {
        tracing::warn!("[blobs] {orphans} uploaded objects were never recorded; they are deleted after the grace");
    }

    let grace_ms = app.blob_delete_grace().as_millis() as i64;
    let before = now_ms() as i64 - grace_ms;
    // Only this bucket's deletes, and none that failed and are waiting to be tried again: a batch full
    // of rows for another bucket (after KRNL_S3_BUCKET changed) or of deletes the store keeps refusing
    // would otherwise be the same batch every pass, and no later delete would ever run.
    let now = std::time::Instant::now();
    let deletes: Vec<(Remote, i64)> = app.store.read(|r| {
        let mut stmt = r.conn().prepare_cached(
            "select bucket, object, at from blobDeletes where bucket = ?3 and at <= ?2 order by at limit ?1",
        )?;
        let waiting = state.retry.len().min(RETRY_LIMIT) as i64;
        let rows = stmt.query_map(params![DELETE_BATCH + waiting, before, client.config.bucket], |row| {
            Ok((Remote { bucket: row.get(0)?, object: row.get(1)? }, row.get(2)?))
        })?;
        Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
    })?;
    let deletes: Vec<_> = deletes
        .into_iter()
        .filter(|(remote, _)| !state.waiting(&delete_retry_key(remote), now))
        .take(DELETE_BATCH as usize)
        .collect();
    for (remote, deleted_at) in deletes {
        if app.read_only() || app.shutdown.is_set() {
            return Ok(done);
        }
        // A backup kept from before the delete still names the object: kept until no backup does. Deletes
        // are taken oldest first, so the rest of the batch waits too.
        if !backups_allow_delete(app, client, deleted_at) {
            break;
        }
        // An object a live row names again (a copy, or the same file offloaded once more) is not deleted.
        let referenced = app.store.read(|r| object_referenced(r, &remote))?;
        if !referenced {
            if client.config.bucket != remote.bucket {
                tracing::warn!("[blobs] an object to delete is in a bucket this core is not configured for: kept");
                continue;
            }
            if let Err(e) = client.delete(&remote.object) {
                state.failed(&delete_retry_key(&remote), std::time::Instant::now());
                tracing::warn!("[blobs] could not delete an object yet: {e:#}");
                continue;
            }
            state.retry.remove(&delete_retry_key(&remote));
            done.deleted += 1;
        }
        background_write(app, |w| {
            w.conn().execute(
                "delete from blobDeletes where bucket = ?1 and object = ?2",
                params![remote.bucket, remote.object],
            )?;
            Ok(())
        })?;
    }

    let now = std::time::Instant::now();
    let most = OFFLOAD_BATCH + state.retry.len().min(RETRY_LIMIT) as i64;
    let candidates = app.store.read(|r| waiting_files(r, client, most))?;
    let candidates: Vec<_> =
        candidates.into_iter().filter(|(id, _, _)| !state.waiting(id, now)).take(OFFLOAD_BATCH as usize).collect();
    for (id, key, size) in candidates {
        if app.read_only() || app.shutdown.is_set() {
            break;
        }
        match offload_one(app, client, &id, &key, size) {
            Ok(true) => {
                state.retry.remove(&id);
                done.uploaded += 1;
            }
            Ok(false) => {
                state.retry.remove(&id);
            }
            Err(e) => {
                state.failed(&id, std::time::Instant::now());
                tracing::warn!(
                    "[blobs] could not offload a stored file (attempt {}), kept in the store: {e:#}",
                    state.attempts(&id)
                );
            }
        }
    }
    Ok(done)
}

fn upload_id_column(r: &Read) -> Result<bool> {
    Ok(r.conn()
        .prepare_cached("select exists(select 1 from pragma_table_info('blobUploads') where name = 'upload_id')")?
        .query_row([], |row| row.get(0))?)
}

fn upload_table(r: &Read) -> Result<bool> {
    Ok(r.conn()
        .prepare_cached("select exists(select 1 from sqlite_master where type = 'table' and name = 'blobUploads')")?
        .query_row([], |row| row.get(0))?)
}

/// Whether a stored file's row still names `remote`.
fn object_referenced(r: &Read, remote: &Remote) -> Result<bool> {
    Ok(r.conn()
        .prepare_cached("select exists(select 1 from blobObjects where bucket = ?1 and object = ?2)")?
        .query_row(params![remote.bucket, remote.object], |row| row.get(0))?)
}

/// Move one stored file's bytes to `{prefix}/{storage_id}`. False when the file went or moved meanwhile.
/// The upload is noted first (`blobUploads`), in a write of its own, and the note goes in the write that
/// records the object: so an object whose record never commits is found and deleted later.
pub(crate) fn offload_one(app: &App, client: &S3Client, id: &str, key: &str, size: u64) -> Result<bool> {
    let object = client.object_key(id);
    client.check_key(&object)?;
    // The chunks must be the whole file, as `read_range` reads them.
    let (chunks, total): (u64, u64) = app.store.read(|r| {
        Ok(r.conn().query_row(
            "select count(*), coalesce(sum(length(bytes)), 0) from fileChunks where id = ?1",
            [key],
            |row| Ok((row.get::<_, i64>(0)? as u64, row.get::<_, i64>(1)? as u64)),
        )?)
    })?;
    let expected_chunks = size.div_ceil(ATTACHMENT_CHUNK_BYTES as u64).max(1);
    ensure!(chunks == expected_chunks && total == size, "its chunks do not add up to its size");
    let remote = Remote { bucket: client.config.bucket.clone(), object };
    // The intent, unless one naming a multipart upload not yet aborted is there: that one is kept, never
    // overwritten (its id is how a later pass aborts it), and this offload waits for it.
    background_write(app, |w| {
        let open: bool = w.conn().query_row(
            "select exists(select 1 from blobUploads where bucket = ?1 and object = ?2 and upload_id is not null)",
            params![remote.bucket, remote.object],
            |row| row.get(0),
        )?;
        ensure!(!open, "an earlier multipart upload of this file is not aborted yet: it is tried again later");
        w.conn().execute(
            "insert or replace into blobUploads (bucket, object, at) values (?1, ?2, ?3)",
            params![remote.bucket, remote.object, now_ms() as i64],
        )?;
        Ok(())
    })?;
    let mut hash = Sha256::new();
    if size <= client.config.multipart_threshold {
        let bytes = if size == 0 { Vec::new() } else { stored_range(app, key, size, 0, size - 1)? };
        hash.update(&bytes);
        client.put(&remote.object, bytes::Bytes::from(bytes))?;
    } else {
        // The upload's id is kept with its intent the moment the store names it, so an upload a crash
        // abandons is aborted by a later pass (`reconcile_uploads`) instead of keeping its parts forever.
        // Only into this offload's own intent (no id yet): an id already noted is never replaced. Failing
        // here aborts the upload just started (`put_multipart`).
        let started = |upload_id: &str| {
            background_write(app, |w| {
                let noted = w.conn().execute(
                    "update blobUploads set upload_id = ?3 where bucket = ?1 and object = ?2 and upload_id is null",
                    params![remote.bucket, remote.object, upload_id],
                )?;
                ensure!(noted == 1, "this upload's intent is gone or names another upload");
                Ok(())
            })
        };
        client.put_multipart(&remote.object, size, started, |offset, length| {
            let part = stored_range(app, key, size, offset, offset + length - 1)?;
            hash.update(&part);
            Ok(part)
        })?;
    }
    let sha256 = hex::encode(hash.finalize());
    #[cfg(test)]
    if tests::FAIL_OFFLOAD_COMMIT.with(|f| f.replace(false)) {
        bail!("the write recording the object failed (test)");
    }
    background_write(app, |w| {
        w.conn().execute(
            "delete from blobUploads where bucket = ?1 and object = ?2",
            params![remote.bucket, remote.object],
        )?;
        let still: bool = w.conn().query_row(
            "select exists(select 1 from _storage d where d.id = ?1 and coalesce(d.doc ->> '$.key', d.doc ->> '$.path') = ?2)",
            params![id, key],
            |row| row.get(0),
        )?;
        let local: bool =
            w.conn().query_row("select exists(select 1 from fileChunks where id = ?1 and n = 0)", [key], |row| {
                row.get(0)
            })?;
        if still && local && remote_object(w, key)?.is_none() {
            w.conn().execute(
                "insert into blobObjects (key, bucket, object, size, sha256, at) values (?1, ?2, ?3, ?4, ?5, ?6)",
                params![key, remote.bucket, remote.object, size as i64, sha256, now_ms() as i64],
            )?;
            w.conn().execute("delete from fileChunks where id = ?1", [key])?;
            // An earlier delete of the same object, not yet made, must not remove it now.
            w.conn().execute(
                "delete from blobDeletes where bucket = ?1 and object = ?2",
                params![remote.bucket, remote.object],
            )?;
            Ok(true)
        } else {
            // Removed (or moved) while it was uploading: its object is nobody's.
            delete_if_unshared(w, &remote)?;
            Ok(false)
        }
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use krnl_store::test_support::{test_dir, test_dir_in, TempDir};

    thread_local! {
        /// Makes the next offload on this thread fail after its upload, before its record commits.
        pub(crate) static FAIL_OFFLOAD_COMMIT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    struct TestApp {
        app: App,
        _dir: TempDir,
    }

    fn app(name: &str) -> TestApp {
        let root =
            std::env::var_os("CARGO_TARGET_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
        let dir = test_dir_in(&format!("krnl-storage-{name}-"), &root);
        let store = krnl_store::Store::open_for_test(&dir.path().join("krnl.db"), &[9; 32]).unwrap();
        let identity = crate::Identity { token_identifier: "local|me".into(), name: "Me".into(), email: String::new() };
        TestApp { app: App::new(store, identity, None), _dir: dir }
    }

    fn blob_spec(bytes: &[u8]) -> SyncBlobSpec {
        SyncBlobSpec {
            manifest: [31; 32],
            storage_id: krnl_core::new_id(Table::Storage),
            workspace_id: krnl_core::new_id(Table::Workspaces),
            owner: krnl_core::new_id(Table::Members),
            size: bytes.len() as u64,
            sha256: Sha256::digest(bytes).into(),
            content_type: Some("application/octet-stream".into()),
        }
    }

    #[test]
    fn shared_blobs_resume_after_reopen_and_publish_range_reads_atomically() {
        let tmp = test_dir("krnl-blob-");
        let path = tmp.path().join("krnl.db");
        let bytes: Vec<u8> = (0..ATTACHMENT_CHUNK_BYTES + 256).map(|at| (at % 251) as u8).collect();
        let spec = blob_spec(&bytes);
        let store = krnl_store::Store::open(&path, &[9; 32]).unwrap();
        store
            .write(|w| {
                assert_eq!(begin_sync_blob(w, &spec)?, SyncBlobProgress::Pending(0));
                assert_eq!(
                    stage_sync_blob_part(w, &spec, 0, &bytes[..SYNC_BLOB_PART])?,
                    SyncBlobProgress::Pending(SYNC_BLOB_PART as u64),
                );
                assert!(get_metadata(w, &spec.storage_id)?.is_none());
                assert!(read_sync_blob_part(w, &spec.storage_id, 0, 1).is_err());
                Ok(())
            })
            .unwrap();
        // Reopen the SQLite connections while retaining the workspace lock.
        let lock = store.into_lock();
        let store = krnl_store::Store::open_locked(lock, &path, &[9; 32]).unwrap();
        let app = App::new(store, crate::functions::world::person("rohan"), None);
        app.store
            .write(|w| {
                assert_eq!(begin_sync_blob(w, &spec)?, SyncBlobProgress::Pending(SYNC_BLOB_PART as u64));
                for (index, part) in bytes.chunks(SYNC_BLOB_PART).enumerate() {
                    stage_sync_blob_part(w, &spec, (index * SYNC_BLOB_PART) as u64, part)?;
                }
                assert!(get_metadata(w, &spec.storage_id)?.is_none());
                assert_eq!(publish_sync_blob(w, &app, &spec, Limits::default())?, SyncBlobProgress::Published);
                assert_eq!(begin_sync_blob(w, &spec)?, SyncBlobProgress::Published);
                let start = ATTACHMENT_CHUNK_BYTES - 127;
                assert_eq!(read_sync_blob_part(w, &spec.storage_id, start as u64, 256)?, bytes[start..start + 256]);
                Ok(())
            })
            .unwrap();
        drop(app);
    }

    #[test]
    fn a_corrupt_shared_blob_never_publishes_bytes_or_metadata() {
        let test = app("corrupt-shared-blob");
        let spec = blob_spec(b"good");
        test.app
            .store
            .write(|w| {
                begin_sync_blob(w, &spec)?;
                stage_sync_blob_part(w, &spec, 0, b"bad!")?;
                assert!(publish_sync_blob(w, &test.app, &spec, Limits::default())
                    .unwrap_err()
                    .to_string()
                    .contains("digest"));
                assert!(get_metadata(w, &spec.storage_id)?.is_none());
                assert_eq!(w.conn().query_row("select count(*) from fileChunks", [], |r| r.get::<_, u64>(0))?, 0);
                discard_sync_blob(w, &spec)?;
                assert_eq!(begin_sync_blob(w, &spec)?, SyncBlobProgress::Pending(0));
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn storage_sign_and_upload_payload_match_node() {
        // node -e 'const c=require("node:crypto"); const p=["1700003600000","abcdefghijklmnopqrstuvwx01234567","board_1","member_2","workspace_3"].join("|"); console.log(p); for(const [s,k,v] of [["storage-test-secret","upload",p],["storage-test-secret","download","payload"],[Buffer.alloc(32,7),"upload",p]]) console.log(c.createHmac("sha256",s).update(k+":"+v).digest("base64url"));'
        let grant = UploadGrant { target: "board_1".into(), owner: "member_2".into(), workspace: "workspace_3".into() };
        let payload = upload_payload("1700003600000", "abcdefghijklmnopqrstuvwx01234567", &grant);
        assert_eq!(payload, "1700003600000|abcdefghijklmnopqrstuvwx01234567|board_1|member_2|workspace_3");
        assert_eq!(sign(b"storage-test-secret", "upload", &payload), "zu3W7GgB3O6YMlXOHVhpyvbTirBMtFZ9Dj37t-ZoRmg");
        assert_eq!(sign(b"storage-test-secret", "download", "payload"), "QW0hF0hFuwYEhiWTB6Pxx21maCYF0vuGxJXV21bjR3Q");
        assert_eq!(sign(&[7; 32], "upload", &payload), "Htq4v4gGQdudk9Usj_EE-0McgRRUMow0aijXgTTYDFs");
    }

    #[test]
    fn storage_constant_equal_compares_bytes_and_lengths() {
        assert!(constant_equal("", ""));
        assert!(constant_equal("é", "é"));
        assert!(!constant_equal("é", "ee"));
        assert!(!constant_equal("abc", "ab"));
        assert!(!constant_equal("abc", "abd"));
    }

    #[test]
    fn storage_link_expiry_rounds_up_in_the_same_window() {
        assert_eq!(link_expiry(0), DOWNLOAD_TTL_MS);
        assert_eq!(link_expiry(1), 2 * LINK_WINDOW_MS);
        assert_eq!(link_expiry(LINK_WINDOW_MS - 1), 2 * LINK_WINDOW_MS);
        assert_eq!(link_expiry(LINK_WINDOW_MS), 2 * LINK_WINDOW_MS);
        assert_eq!(link_expiry(LINK_WINDOW_MS + 1), 3 * LINK_WINDOW_MS);
    }

    #[test]
    fn storage_content_type_matches_the_typescript_pattern_and_controls() {
        for bad in [
            "",
            "bad",
            "text/plain ",
            "text/plain\t;charset=x",
            "text/plain;name=\u{7f}",
            "text/plain;\r\nx-header: bad",
            "text/plain\u{0085};x=y",
        ] {
            let error = valid_content_type(bad).unwrap_err();
            assert!(matches!(
                error.downcast_ref::<FileError>(),
                Some(FileError("Invalid content type", StatusCode::BAD_REQUEST))
            ));
        }
        for value in [
            "TEXT/PLAIN",
            "image/svg+xml",
            "text/plain; Charset=UTF-8",
            "x!#$&^_.+-/y!#$&^_.+-",
            "text/plain\u{00a0};X=É",
            "text/plain\u{feff};X=Y",
        ] {
            assert_eq!(valid_content_type(value).unwrap(), value.to_lowercase());
        }
        assert!(valid_content_type(&format!("text/plain;{}", "x".repeat(149))).is_ok());
        assert!(valid_content_type(&format!("text/plain;{}", "x".repeat(150))).is_err());
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, axum::http::HeaderValue::from_bytes(b"TEXT/PLAIN;NAME=\xc9").unwrap());
        assert_eq!(valid_content_type(&content_type(&headers)).unwrap(), "text/plain;name=é");
    }

    #[test]
    fn storage_minimal_context_omits_false_mcp_and_empty_grants() {
        let context = StorageContext {
            identity: Some(StorageIdentity {
                issuer: "test".into(),
                subject: "owner".into(),
                token_identifier: "test|owner".into(),
            }),
            credential: Some(StorageCredential {
                token_hash: "hash".into(),
                agent: "agent".into(),
                mcp: false,
                grant: Some(String::new()),
            }),
        };
        assert_eq!(
            serde_json::to_value(minimal_context(Some(&context))).unwrap(),
            json!({
                "identity": { "issuer": "test", "subject": "owner", "tokenIdentifier": "test|owner" },
                "credential": { "tokenHash": "hash", "agent": "agent" },
            })
        );
        assert_eq!(serde_json::to_value(minimal_context(None)).unwrap(), json!({ "identity": null }));
        assert_eq!(encode_component("a /é!~'()*", false), "a%20%2F%C3%A9!~'()*");
        assert_eq!(encode_component("a /é!~'()*", true), "a+%2F%C3%A9%21%7E%27%28%29*");
    }

    #[tokio::test]
    async fn storage_bounded_body_rejects_bad_declared_lengths_and_reads_the_actual_body() {
        for declared in ["bad", "-1", "+1", "1.0", "1e3", "5", &"9".repeat(400)] {
            let req =
                Request::builder().header(header::CONTENT_LENGTH, declared).body(axum::body::Body::empty()).unwrap();
            let error = bounded_body(req, 4).await.unwrap_err();
            assert!(matches!(
                error.downcast_ref::<FileError>(),
                Some(FileError("Request body too large", StatusCode::PAYLOAD_TOO_LARGE))
            ));
        }
        for declared in [None, Some(""), Some("0"), Some("0004")] {
            let mut req = Request::builder();
            if let Some(declared) = declared {
                req = req.header(header::CONTENT_LENGTH, declared);
            }
            let req = req.body(axum::body::Body::from(vec![1, 2, 3, 4])).unwrap();
            assert_eq!(bounded_body(req, 4).await.unwrap(), vec![1, 2, 3, 4]);
        }
        let req = Request::builder().body(axum::body::Body::empty()).unwrap();
        assert!(bounded_body(req, 0).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn storage_file_error_maps_all_codes_and_hides_internal_errors() {
        for (code, status) in [
            ("not_found", 404),
            ("bad_request", 400),
            ("quota_exceeded", 413),
            ("storage_full", 507),
            ("unavailable", 503),
            ("forbidden", 403),
        ] {
            let answer = file_error(AppError::app(code, "today's text").into());
            assert_eq!(answer.status().as_u16(), status);
            for (key, value) in private_headers() {
                assert_eq!(answer.headers()[key], value);
            }
            let bytes = axum::body::to_bytes(answer.into_body(), 1024).await.unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes).unwrap(),
                json!({ "error": "today's text", "code": code })
            );
        }
        let answer = file_error(anyhow::anyhow!("private database detail"));
        assert_eq!(answer.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let bytes = axum::body::to_bytes(answer.into_body(), 1024).await.unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), json!({ "error": "Attachment request failed" }));
    }

    #[test]
    fn storage_ceiling_refreshes_after_deletion_and_forgets_a_rolled_back_reservation() {
        let test = app("total-ttl");
        let app = &test.app;
        let id = app
            .store
            .write(|w| {
                record_upload(
                    w,
                    &UploadRecord {
                        path: "path".into(),
                        store: "postgres".into(),
                        key: "path".into(),
                        workspace_id: "workspace".into(),
                        owner: "owner".into(),
                        size: 2,
                        sha256: String::new(),
                        content_type: None,
                        grant: None,
                    },
                )
            })
            .unwrap();
        app.store.write(|w| reserve_ceiling(w, app, 1, 3)).unwrap();
        let error = app.store.write(|w| reserve_ceiling(w, app, 1, 3)).unwrap_err();
        assert_eq!(error.to_string(), STORAGE_FULL);
        app.store.write(|w| delete(w, &id)).unwrap();
        app.store.write(|w| reserve_ceiling(w, app, 0, 3)).unwrap();
        assert_eq!(app.stored_total.0.lock().unwrap().as_ref().unwrap().bytes, 0);
        app.stored_total.0.lock().unwrap().as_mut().unwrap().read_at = now_ms() - STORED_TOTAL_TTL_MS;
        let rolled_back: Result<()> = app.store.write(|w| {
            reserve_ceiling(w, app, 3, 3)?;
            bail!("test rollback")
        });
        assert!(rolled_back.is_err());
        assert_eq!(app.store.read(|r| r.count(Table::Storage, &[])).unwrap(), 0);
        // The rolled-back write stored nothing, so its 3 bytes are not held against the ceiling.
        assert!(app.stored_total.0.lock().unwrap().is_none());
        app.store.write(|w| reserve_ceiling(w, app, 3, 3)).unwrap();
        assert_eq!(app.stored_total.0.lock().unwrap().as_ref().unwrap().bytes, 3);
    }

    // TS: hub/server/files.test.ts, committed file deletion and upload expiry.
    #[test]
    fn storage_ceiling_refreshes_after_pending_upload_cleanup() {
        let test = app("total-pending-expiry");
        let app = &test.app;
        app.store.write(|w| pending(w, "upload", "workspace", 3, now_ms() + UPLOAD_TTL_MS)).unwrap();
        let error = app.store.write(|w| reserve_ceiling(w, app, 1, 3)).unwrap_err();
        assert_eq!(error.to_string(), STORAGE_FULL);
        app.store
            .write(|w| {
                w.conn().execute("update fileUploads set expires_at = 0 where id = 'upload'", [])?;
                crate::attachments::cleanup_expired_uploads(w)
            })
            .unwrap();
        app.store.write(|w| reserve_ceiling(w, app, 3, 3)).unwrap();
    }

    #[test]
    fn storage_a_refused_reservation_forgets_a_total_that_counted_its_own_rolled_back_changes() {
        let test = app("refused");
        let app = &test.app;
        let upload = |w: &Write, path: &str, size: u64| {
            record_upload(
                w,
                &UploadRecord {
                    path: path.into(),
                    store: "postgres".into(),
                    key: path.into(),
                    workspace_id: "workspace".into(),
                    owner: "owner".into(),
                    size,
                    sha256: String::new(),
                    content_type: None,
                    grant: None,
                },
            )
        };
        let small = app.store.write(|w| upload(w, "small", 1)).unwrap();
        app.store.write(|w| upload(w, "big", 8)).unwrap();
        // 9 of 10 bytes are stored. One write takes the small file off, so the total it reads is 8,
        // and its 8 more are refused, which rolls the write back.
        let refused = app.store.write(|w| {
            delete(w, &small)?;
            reserve_ceiling(w, app, 8, 10)
        });
        assert_eq!(refused.unwrap_err().to_string(), STORAGE_FULL);
        assert_eq!(app.store.read(|r| r.count(Table::Storage, &[])).unwrap(), 2);
        // So the total it read is forgotten, and 2 more bytes are refused against the 9 still stored.
        assert!(app.stored_total.0.lock().unwrap().is_none());
        let error = app.store.write(|w| reserve_ceiling(w, app, 2, 10)).unwrap_err();
        assert_eq!(error.to_string(), STORAGE_FULL);
    }

    #[test]
    fn storage_a_failed_upload_write_releases_its_ceiling_reservation_and_keeps_the_others() {
        let test = app("release");
        let app = &test.app;
        let limits = Limits { quota_bytes: 100, ceiling_bytes: 10 };
        let file = |w: &Write, size: usize| {
            store_new(
                w,
                app,
                NewFile {
                    workspace_id: "workspace",
                    owner: "owner",
                    sha256: &digest(&vec![1; size]),
                    content_type: "application/octet-stream",
                    upload_id: "",
                    grant: None,
                },
                &vec![1; size],
                limits,
            )
        };
        app.store.write(|w| file(w, 4)).unwrap();
        // The bytes and their row are written, then the write fails after its reservation.
        let failed: Result<String> = app.store.write(|w| {
            file(w, 6)?;
            bail!("the attachment was refused")
        });
        assert_eq!(failed.unwrap_err().to_string(), "the attachment was refused");
        assert_eq!(app.store.read(|r| r.count(Table::Storage, &[])).unwrap(), 1);
        // Without the release, 4 + 6 reserved would leave no room under 10 until the total is read again.
        app.store.write(|w| file(w, 6)).unwrap();
        let error = app.store.write(|w| file(w, 1)).unwrap_err();
        assert_eq!(error.to_string(), STORAGE_FULL);
    }

    #[test]
    fn storage_existing_upload_reservations_skip_the_ceiling_and_still_check_quota() {
        let test = app("except-upload");
        let app = &test.app;
        let limits = Limits { quota_bytes: 3, ceiling_bytes: 0 };
        app.store.write(|w| reserve_storage(w, app, "workspace", 3, "upload", limits)).unwrap();
        assert!(app.stored_total.0.lock().unwrap().is_none());
        let error = app.store.write(|w| reserve_storage(w, app, "workspace", 4, "upload", limits)).unwrap_err();
        assert_eq!(
            error.to_string(),
            "This workspace has used its 0 GB of file storage. Delete some files to upload more."
        );
        assert_eq!(gb(WORKSPACE_QUOTA_BYTES), "5 GB");
        assert_eq!(gb(107_374_182), "0.1 GB");
    }
    fn pending(w: &Write, id: &str, workspace: &str, size: u64, expires: u64) -> Result<()> {
        w.conn().execute("insert into fileUploads(id,key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,expires_at) values(?1,'key','owner','doc','member',?2,'file','text/plain',?3,'digest',?4)", params![id,workspace,size,expires])?;
        Ok(())
    }

    // TS: hub/server/blobs.ts:252-266. Unexpired sessions of the workspace count toward its quota,
    // except the one finishing.
    #[test]
    fn storage_pending_reservations_count_for_quota_and_exclude_only_the_finishing_upload() {
        let test = app("pending-quota");
        let app = &test.app;
        app.store
            .write(|w| {
                pending(w, "mine", "workspace", 6, now_ms() + UPLOAD_TTL_MS)?;
                pending(w, "other", "workspace", 3, now_ms() + UPLOAD_TTL_MS)?;
                pending(w, "expired", "workspace", 100, 0)?;
                pending(w, "foreign", "foreign", 1, now_ms() + UPLOAD_TTL_MS)?;
                reserve_quota(w, "workspace", 1, 10, "")?;
                reserve_quota(w, "workspace", 6, 10, "mine")?;
                assert!(reserve_quota(w, "workspace", 2, 10, "").is_err());
                assert!(reserve_quota(w, "workspace", 8, 10, "mine").is_err());
                Ok(())
            })
            .unwrap();
    }

    // TS: hub/server/blobs.ts:223-232,252-265. The ceiling counts stored files and pending uploads.
    // Files the importer kept aside count once each, toward their workspace's quota and the ceiling,
    // as their `_storage` rows do on today's backend.
    #[test]
    fn storage_the_ceiling_reads_stored_and_kept_imported_files_and_the_quota_counts_kept_files_once() {
        let test = app("imported");
        let app = &test.app;
        let limits = Limits { quota_bytes: 10, ceiling_bytes: 100 };
        app.store
            .write(|w| {
                // A kept file as krnl-import keeps one: its row in `importedRows`, its bytes in `importedFiles`.
                w.conn().execute(
                    "insert into importedRows(id,tbl,created,doc,workspaceId) values('kept','_storage',1,?1,'workspace')",
                    [r#"{"size":6,"workspaceId":"workspace"}"#],
                )?;
                w.conn().execute(
                    "insert into importedFiles(id,workspaceId,contentType,size,sha256,content) values('kept','workspace','text/plain',6,'',x'010203040506')",
                    [],
                )?;
                pending(w, "open", "workspace", 20, now_ms() + UPLOAD_TTL_MS)?;
                reserve_quota(w, "workspace", 4, 30, "")?;
                assert!(reserve_quota(w, "workspace", 5, 30, "").is_err());
                // Another workspace's quota does not count them.
                reserve_quota(w, "other", 10, 10, "")?;
                Ok(())
            })
            .unwrap();
        app.store.write(|w| reserve_storage(w, app, "other", 0, "", limits)).unwrap();
        assert_eq!(app.stored_total.0.lock().unwrap().as_ref().unwrap().bytes, 26);
        app.store.write(|w| reserve_ceiling(w, app, 74, 100)).unwrap();
        assert_eq!(app.store.write(|w| reserve_ceiling(w, app, 1, 100)).unwrap_err().to_string(), STORAGE_FULL);
        app.stored_total.0.lock().unwrap().as_mut().unwrap().read_at = 0;
        app.store.write(|w| reserve_ceiling(w, app, 74, 100)).unwrap();
    }

    // TS: hub/server/blobs.ts:223,252. Desktop sync can temporarily store metadata beside a kept file.
    #[test]
    fn storage_counts_a_sync_first_file_once_before_and_after_move_in() {
        let test = app("imported-sync-quota");
        let app = &test.app;
        let id = krnl_core::new_id(Table::Storage);
        let ws = "workspace";
        app.store
            .write(|w| {
                w.conn().execute(
                    "insert into importedFiles(id,workspaceId,contentType,size,sha256,content)
                 values(?1,?2,'text/plain',6,'',x'010203040506')",
                    params![id, ws],
                )?;
                w.insert_moved(
                    Table::Storage,
                    &id,
                    1.0,
                    json!({"workspaceId": ws, "path": "synced", "size": 6}).as_object().unwrap().clone(),
                )?;
                // The size alone cannot be used to deduplicate two different files.
                w.insert(
                    Table::Storage,
                    json!({"workspaceId": ws, "path": "different", "size": 6}).as_object().unwrap().clone(),
                )?;
                reserve_quota(w, ws, 0, 12, "")?;
                assert!(reserve_quota(w, ws, 1, 12, "").is_err());
                reserve_ceiling(w, app, 0, 12)?;
                Ok(())
            })
            .unwrap();
        assert_eq!(app.stored_total.0.lock().unwrap().as_ref().unwrap().bytes, 12);
        app.store
            .write(|w| {
                copy_imported(w, &id, 6, "synced")?;
                w.conn().execute("delete from importedFiles where id = ?1", [&id])?;
                reserve_storage(w, app, ws, 1, "", Limits { quota_bytes: 13, ceiling_bytes: 13 })?;
                Ok(())
            })
            .unwrap();
    }

    // TS: hub/server/files.test.ts:396. Prove final bytes/metadata were staged before forcing rollback.
    #[test]
    fn storage_pending_final_bytes_are_present_before_rollback_and_staging_remains_retryable() {
        let test = app("pending-rollback");
        let app = &test.app;
        app.store
            .write(|w| {
                reserve_storage(w, app, "workspace", 3, "", Limits { quota_bytes: 3, ceiling_bytes: 3 })?;
                pending(w, "mine", "workspace", 3, now_ms() + UPLOAD_TTL_MS)?;
                w.conn().execute(
                    "insert into fileUploadChunks values('mine',0,?1,?2)",
                    params![b"abc".as_slice(), digest(b"abc")],
                )?;
                Ok(())
            })
            .unwrap();
        let f = || NewFile {
            workspace_id: "workspace",
            owner: "owner",
            sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            content_type: "text/plain",
            upload_id: "mine",
            grant: None,
        };
        let result: Result<()> = app.store.write(|w| {
            let id = store_pending(w, app, f(), 3, Limits { quota_bytes: 3, ceiling_bytes: 3 })?;
            let row = w.get(Table::Storage, &id)?.unwrap();
            assert_eq!(read_range(w, row["path"].as_str().unwrap(), 3, 0, 2)?, b"abc");
            assert_eq!(w.count(Table::Storage, &[])?, 1);
            bail!("association refused after staging")
        });
        assert_eq!(result.unwrap_err().to_string(), "association refused after staging");
        app.store
            .read(|r| {
                assert_eq!(r.count(Table::Storage, &[])?, 0);
                assert_eq!(r.conn().query_row("select count(*) from fileChunks", [], |r| r.get::<_, u64>(0))?, 0);
                assert_eq!(r.conn().query_row("select count(*) from fileUploadChunks", [], |r| r.get::<_, u64>(0))?, 1);
                Ok(())
            })
            .unwrap();
        app.store.write(|w| store_pending(w, app, f(), 3, Limits { quota_bytes: 3, ceiling_bytes: 3 })).unwrap();
    }

    #[test]
    fn storage_failed_pending_start_releases_its_ceiling_cache_reservation() {
        let test = app("pending-start-rollback");
        let app = &test.app;
        let failed: Result<()> = app.store.write(|w| {
            reserve_storage(w, app, "workspace", 10, "", Limits { quota_bytes: 10, ceiling_bytes: 10 })?;
            pending(w, "failed", "workspace", 10, now_ms() + UPLOAD_TTL_MS)?;
            bail!("start rollback")
        });
        assert!(failed.is_err());
        assert!(app.stored_total.0.lock().unwrap().is_none());
        app.store
            .write(|w| reserve_storage(w, app, "workspace", 10, "", Limits { quota_bytes: 10, ceiling_bytes: 10 }))
            .unwrap();
    }
}
