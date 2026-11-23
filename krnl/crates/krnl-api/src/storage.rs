//! Stored files: the engine's storage calls (hub/server/engine/runtime.ts) and the small-upload route
//! (hub/server/files.ts, blobs.ts). The bytes are written in the same store transaction as their
//! `_storage` row, so they commit or roll back together, and stay inside the encrypted database.

use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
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
    Doc, Read, Store, Write,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::functions::fields;
use crate::functions::files_access::{attachment_name, authorize};
use crate::functions::js::js_trim;
use crate::{App, Identity};

mod imported_sync;
pub(crate) use imported_sync::{remember_blob_import, BlobImportReceipt};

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
    "KRNL OS storage is full right now, so nothing new can be uploaded. Email team@krnl.studio and we will make room.";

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

// TS: hub/server/files.ts:23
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

// TS: hub/server/files.ts:28 publicOrigin. The native storage routes are loopback only.
pub(crate) fn file_origin(app: &App) -> url::Url {
    url::Url::parse(&public_origin(app)).expect("the configured loopback origin has a valid port")
}

pub(crate) fn public_origin(app: &App) -> String {
    format!("http://127.0.0.1:{}", app.port.get().copied().unwrap_or(0))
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

// TS: hub/server/engine/runtime.ts:1530
pub fn storage_generate_upload_url() -> Result<String> {
    bail!("Upload links need an owner, a target and a workspace")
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

// TS: hub/server/files.ts:106
fn drop_bytes(w: &Write, key: &str) -> Result<()> {
    w.conn().execute("delete from fileChunks where id = ?1", [key])?;
    Ok(())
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
        let has_bytes: bool =
            w.conn().query_row("select exists(select 1 from fileChunks where id = ?1)", [key(row)], |r| r.get(0))?;
        if !has_bytes {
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
    if size == 0 || end < start {
        return Ok(Vec::new());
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
            return Err(AppError::app("not_found", "File removed during download").into());
        };
        offset += part.len() as u64;
        out.extend_from_slice(&part);
    }
    Ok(out)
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
pub(crate) fn store_new(w: &Write, app: &App, f: NewFile<'_>, bytes: &[u8], limits: Limits) -> Result<String> {
    reserve_storage(w, app, f.workspace_id, bytes.len() as u64, f.upload_id, limits)?;
    let path = new_path();
    put_bytes(w, &path, bytes)?;
    record_new(w, f, path, bytes.len() as u64)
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
    let size = file.size;
    let range = byte_range(range.as_deref(), size);
    if range == ByteRange::Unsatisfiable {
        let mut answer = (StatusCode::RANGE_NOT_SATISFIABLE, private_headers()).into_response();
        if let Ok(v) = format!("bytes */{size}").parse() {
            answer.headers_mut().insert(header::CONTENT_RANGE, v);
        }
        return answer;
    }
    if file.store == "r2" {
        // TS: hub/server/blobs.ts:216, the only store this device has is its own database.
        return file_error(AppError::app("unavailable", "File storage on R2 is not configured").into());
    }
    let (start, end, partial) = match range {
        ByteRange::Part { start, end } => (start, end, true),
        _ => (0, size.saturating_sub(1), false),
    };
    let length = if size == 0 { 0 } else { end - start + 1 };
    let content_type = &file.authorized.content_type;
    let inline = matches!(content_type.as_str(), "image/png" | "image/jpeg" | "image/gif" | "image/webp");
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
    let values = [
        (header::CACHE_CONTROL, format!("private, max-age={cache_for}")),
        (header::ACCEPT_RANGES, "bytes".into()),
        (header::CONTENT_TYPE, content_type.clone()),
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
    let body = if size == 0 { axum::body::Body::empty() } else { download_body(app, file.key, size, start, end) };
    let status = if partial { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK };
    (status, headers, body).into_response()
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
            let read = tokio::task::spawn_blocking(move || app.store.read(|r| read_range(r, &key, size, offset, last)))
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) import: Option<BlobImportReceipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) route: Option<SyncBlobRoute>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct SyncBlobRoute {
    pub scope: krnl_core::sync_types::Scope,
    pub claim: krnl_core::sync_types::TypedRowId,
}

#[derive(Debug)]
pub(crate) struct SyncBlobDigestMismatch(pub [u8; 32]);

impl std::fmt::Display for SyncBlobDigestMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("attachment digest does not match the signed manifest")
    }
}

impl std::error::Error for SyncBlobDigestMismatch {}

#[derive(Debug)]
struct SyncBlobDiskFull;

impl std::fmt::Display for SyncBlobDiskFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("receiver ran out of disk space staging an attachment")
    }
}

impl std::error::Error for SyncBlobDiskFull {}

pub(crate) fn sync_blob_disk_full(error: &anyhow::Error) -> bool {
    use krnl_store::rusqlite::{Error, ErrorCode};
    if error.is::<SyncBlobDiskFull>() {
        return true;
    }
    error.chain().any(|error| {
        matches!(error.downcast_ref::<Error>(), Some(Error::SqliteFailure(sql, _)) if sql.code == ErrorCode::DiskFull)
            || error.downcast_ref::<std::io::Error>().is_some_and(|io| io.kind() == std::io::ErrorKind::StorageFull)
    })
}

// SQLITE_FULL may end the SQLite transaction. Retain that diagnosis if a subsequent
// savepoint rollback reports that the transaction has already closed.
fn sync_blob_atomic<T>(w: &Write, run: impl FnOnce() -> Result<T>) -> Result<T> {
    let mut full = false;
    let result = w.sync_atomic(|| {
        let result = run();
        full = result.as_ref().err().is_some_and(sync_blob_disk_full);
        result
    });
    if full {
        result.context(SyncBlobDiskFull)
    } else {
        result
    }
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
        imported_sync::check(r, spec)?;

        return Ok(Some(SyncBlobProgress::Published));
    }
    let pending: Option<(String, u64)> = r
        .conn()
        .prepare_cached("select spec, next_offset from sync_blobs_v2 where storage = ?1")?
        .query_row([&spec.storage_id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    if let Some((saved, offset)) = pending {
        let mut saved: SyncBlobSpec = serde_json::from_str(&saved)?;
        if saved.route.is_none() {
            saved.route.clone_from(&spec.route);
        }
        anyhow::ensure!(saved == *spec, "staged attachment differs from manifest");
        return Ok(Some(SyncBlobProgress::Pending(offset)));
    }
    Ok(None)
}

fn has_sync_blob_table(r: &Read, table: &str) -> Result<bool> {
    Ok(r.conn().query_row("select exists(select 1 from sqlite_schema where name = ?1)", [table], |row| row.get(0))?)
}

pub(crate) fn sync_blob_offset(r: &Read, id: &str, manifest: &[u8; 32]) -> Result<Option<u64>> {
    if !has_sync_blob_table(r, "sync_blobs_v2")? {
        return Ok(None);
    }
    let staged: Option<(String, u64)> = r
        .conn()
        .prepare_cached("select spec, next_offset from sync_blobs_v2 where storage = ?1")?
        .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    match staged {
        Some((saved, offset)) if serde_json::from_str::<SyncBlobSpec>(&saved)?.manifest == *manifest => {
            Ok(Some(offset))
        }
        _ => Ok(None),
    }
}

pub(crate) fn bind_sync_blob_route(w: &Write, spec: &SyncBlobSpec, route: SyncBlobRoute) -> Result<()> {
    let previous = serde_json::to_string(spec)?;
    let mut updated = spec.clone();
    updated.route = Some(route);
    w.conn().execute(
        "update sync_blobs_v2 set spec=?3 where storage=?1 and spec=?2",
        params![spec.storage_id, previous, serde_json::to_string(&updated)?],
    )?;
    Ok(())
}

pub(crate) fn staged_sync_blob(r: &Read, id: &str) -> Result<Option<(SyncBlobSpec, u64)>> {
    if !has_sync_blob_table(r, "sync_blobs_v2")? {
        return Ok(None);
    }
    let row: Option<(String, u64)> = r
        .conn()
        .prepare_cached("select spec, next_offset from sync_blobs_v2 where storage=?1")?
        .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    row.map(|(spec, offset)| Ok((serde_json::from_str(&spec)?, offset))).transpose()
}

pub(crate) fn staged_sync_blobs(r: &Read) -> Result<Vec<(SyncBlobSpec, u64)>> {
    if !has_sync_blob_table(r, "sync_blobs_v2")? {
        return Ok(Vec::new());
    }
    let mut stmt = r.conn().prepare_cached("select spec, next_offset from sync_blobs_v2")?;
    let mut rows = stmt.query([])?;
    let mut staged = Vec::new();
    while let Some(row) = rows.next()? {
        let spec: String = row.get(0)?;
        staged.push((serde_json::from_str(&spec)?, row.get(1)?));
    }
    Ok(staged)
}

const MAX_BLOB_FAILURES: u32 = 3;

pub(crate) fn sync_blob_peer_blocked(r: &Read, manifest: &[u8; 32], endpoint: &[u8; 32]) -> Result<bool> {
    if !has_sync_blob_table(r, "sync_blob_failures_v2")? {
        return Ok(false);
    }
    Ok(r.conn()
        .prepare_cached("select strikes >= ?3 from sync_blob_failures_v2 where manifest=?1 and endpoint=?2")?
        .query_row(params![manifest, endpoint, MAX_BLOB_FAILURES], |row| row.get(0))
        .optional()?
        .unwrap_or(false))
}

pub(crate) fn record_sync_blob_failure(w: &Write, manifest: &[u8; 32], endpoint: &[u8; 32]) -> Result<()> {
    w.conn().execute_batch(
        "create table if not exists sync_blob_failures_v2 (
             manifest blob not null, endpoint blob not null, strikes integer not null,
             unique (manifest, endpoint)
         );",
    )?;
    w.conn().execute(
        "insert into sync_blob_failures_v2 (manifest,endpoint,strikes) values (?1,?2,1)
         on conflict(manifest,endpoint) do update set strikes=min(strikes+1, ?3)",
        params![manifest, endpoint, MAX_BLOB_FAILURES],
    )?;
    w.conn().execute(
        "delete from sync_blob_failures_v2 where rowid in (
             select rowid from sync_blob_failures_v2 order by rowid desc limit -1 offset 4096
         )",
        [],
    )?;
    Ok(())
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
    sync_blob_atomic(w, || {
        if !has_sync_blob_table(w, "sync_blobs_v2")? {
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
        }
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
    sync_blob_atomic(w, || {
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

/// Commit the requested window's exact prefix in the caller's app transaction.
/// Pack complete canonical chunks directly from the incoming bytes. Keep only
/// raw parts needed at a chunk boundary or left by a legacy staging prefix.
pub(crate) fn stage_sync_blob_window(
    w: &Write,
    spec: &SyncBlobSpec,
    offset: u64,
    parts: &[Vec<u8>],
    copy_budget: &mut u64,
    checkpoint: Option<&SyncBlobHash>,
) -> Result<Option<SyncBlobHash>> {
    let part_size = SYNC_BLOB_PART as u64;
    anyhow::ensure!(
        !parts.is_empty()
            && parts.len() <= krnl_sync::net::attachments::ATTACHMENT_WINDOW_PARTS
            && offset.is_multiple_of(part_size)
            && offset < spec.size,
        "invalid attachment window"
    );
    let mut end = offset;
    for bytes in parts {
        anyhow::ensure!(
            end < spec.size && bytes.len() as u64 == (spec.size - end).min(part_size),
            "invalid attachment part size"
        );
        end += bytes.len() as u64;
    }

    sync_blob_atomic(w, || {
        let progress = blob_progress(w, spec)?.context("attachment staging is missing")?;
        let SyncBlobProgress::Pending(next) = progress else { return Ok(None) };
        anyhow::ensure!(next == offset, "attachment window does not continue durable staging");
        let publication = reserve_sync_blob_publication(w, &spec.storage_id)?;
        anyhow::ensure!(!publication.discarding, "attachment preparation was discarded");
        let chunk_size = ATTACHMENT_CHUNK_BYTES as u64;
        let ready = if end == spec.size { sync_blob_chunks(spec.size) } else { end / chunk_size };
        let mut copy_end = publication.copied;
        let mut hash = match checkpoint.filter(|hash| hash.matches(&publication)) {
            Some(hash) => Some(hash.clone()),
            None if copy_end == 0 => Some(SyncBlobHash {
                path: publication.path.clone(),
                copied: 0,
                digest: ring::digest::Context::new(&ring::digest::SHA256),
            }),
            None => None,
        };
        while copy_end < ready {
            let bytes = (spec.size - copy_end * chunk_size).min(chunk_size);
            if bytes > *copy_budget {
                break;
            }
            let chunk = sync_blob_window_chunk(w, spec, copy_end, offset, parts)?;
            w.conn().execute(
                "insert into fileChunks (id,n,bytes) values (?1,?2,?3)",
                params![publication.path, copy_end, &chunk],
            )?;
            if let Some(hash) = hash.as_mut() {
                hash.digest.update(&chunk);
                hash.copied += 1;
            }
            *copy_budget -= bytes;
            copy_end += 1;
        }
        let canonical = (copy_end * chunk_size).min(spec.size);
        for (index, bytes) in parts.iter().enumerate() {
            let start = offset + index as u64 * part_size;
            if start + bytes.len() as u64 > canonical {
                w.conn().execute(
                    "insert into sync_blob_parts_v2 values (?1,?2,?3)",
                    params![spec.storage_id, start, bytes],
                )?;
            }
        }
        let keep = if canonical == spec.size { canonical } else { canonical / part_size * part_size };
        w.conn()
            .execute("delete from sync_blob_parts_v2 where storage=?1 and offset<?2", params![spec.storage_id, keep])?;
        w.conn().execute(
            "update sync_blob_publications_v2 set copied=?2 where storage=?1",
            params![spec.storage_id, copy_end],
        )?;
        w.conn().execute("update sync_blobs_v2 set next_offset=?2 where storage=?1", params![spec.storage_id, end])?;
        Ok(hash)
    })
}

fn sync_blob_window_chunk(
    w: &Write,
    spec: &SyncBlobSpec,
    index: u64,
    incoming: u64,
    parts: &[Vec<u8>],
) -> Result<Vec<u8>> {
    use std::borrow::Cow;

    let start = index * ATTACHMENT_CHUNK_BYTES as u64;
    let end = (start + ATTACHMENT_CHUNK_BYTES as u64).min(spec.size);
    let part_size = SYNC_BLOB_PART as u64;
    let mut cursor = start;
    let mut chunk = Vec::with_capacity((end - start) as usize);
    let mut previous =
        w.conn().prepare_cached("select bytes from sync_blob_parts_v2 where storage=?1 and offset=?2")?;
    while cursor < end {
        let offset = cursor / part_size * part_size;
        let bytes: Cow<'_, [u8]> = if offset < incoming {
            Cow::Owned(previous.query_row(params![spec.storage_id, offset], |row| row.get(0))?)
        } else {
            Cow::Borrowed(
                parts.get(((offset - incoming) / part_size) as usize).context("attachment window is incomplete")?,
            )
        };
        let first = (cursor - offset) as usize;
        let stop = ((end - offset) as usize).min(bytes.len());
        anyhow::ensure!(first < stop, "attachment window has a gap");
        chunk.extend_from_slice(&bytes[first..stop]);
        cursor = offset + stop as u64;
    }
    Ok(chunk)
}

const SYNC_BLOB_COPY_CHUNKS: u64 = 4;
pub(crate) const SYNC_BLOB_COPY_BYTES: u64 = SYNC_BLOB_COPY_CHUNKS * ATTACHMENT_CHUNK_BYTES as u64;
const SYNC_BLOB_DISCARD_PARTS: u64 = 16;

/// In-process digest of canonical chunks written in committed staging windows.
/// The private path and copied position pin the exact bytes covered.
#[derive(Clone)]
pub(crate) struct SyncBlobHash {
    path: String,
    copied: u64,
    digest: ring::digest::Context,
}

impl SyncBlobHash {
    fn matches(&self, publication: &SyncBlobPublication) -> bool {
        self.path == publication.path && self.copied == publication.copied && !publication.discarding
    }
}

struct SyncBlobPublication {
    path: String,
    copied: u64,
    discarding: bool,
}

fn sync_blob_publication(r: &Read, id: &str) -> Result<Option<SyncBlobPublication>> {
    if !has_sync_blob_table(r, "sync_blob_publications_v2")? {
        return Ok(None);
    }
    Ok(r.conn()
        .prepare_cached("select path, copied, discarding from sync_blob_publications_v2 where storage=?1")?
        .query_row([id], |row| {
            Ok(SyncBlobPublication { path: row.get(0)?, copied: row.get(1)?, discarding: row.get(2)? })
        })
        .optional()?)
}

pub(crate) fn sync_blob_discarding(r: &Read, id: &str) -> Result<bool> {
    Ok(sync_blob_publication(r, id)?.is_some_and(|publication| publication.discarding))
}

fn reserve_sync_blob_publication(w: &Write, id: &str) -> Result<SyncBlobPublication> {
    w.conn().execute_batch(
        "create table if not exists sync_blob_publications_v2 (
             storage text primary key, path text not null,
             copied integer not null default 0, discarding integer not null default 0
         ) without rowid;",
    )?;
    if let Some(publication) = sync_blob_publication(w, id)? {
        return Ok(publication);
    }
    let path = new_path();
    w.conn().execute("insert into sync_blob_publications_v2 (storage,path) values (?1,?2)", (id, &path))?;
    Ok(SyncBlobPublication { path, copied: 0, discarding: false })
}

/// Invalidate the candidate before releasing its bytes. Each write reclaims only a bounded page,
/// so a stopped or full store can safely continue discarding on a later sweep.
pub(crate) fn discard_sync_blob(store: &Store, spec: &SyncBlobSpec) -> Result<()> {
    let path = store.write(|w| {
        if !matches!(blob_progress(w, spec)?, Some(SyncBlobProgress::Pending(_))) {
            return Ok(None);
        }
        let publication = reserve_sync_blob_publication(w, &spec.storage_id)?;
        w.conn().execute("update sync_blob_publications_v2 set discarding=1 where storage=?1", [&spec.storage_id])?;
        Ok(Some(publication.path))
    })?;
    let Some(path) = path else { return Ok(()) };
    loop {
        let finished = store.write(|w| {
            let Some(publication) = sync_blob_publication(w, &spec.storage_id)? else { return Ok(true) };
            anyhow::ensure!(publication.discarding && publication.path == path, "attachment discard changed");
            let packed = w.conn().execute(
                "delete from fileChunks where id=?1 and n in (
                     select n from fileChunks where id=?1 order by n limit ?2
                 )",
                params![path, SYNC_BLOB_COPY_CHUNKS],
            )?;
            let parts = w.conn().execute(
                "delete from sync_blob_parts_v2 where storage=?1 and offset in (
                     select offset from sync_blob_parts_v2 where storage=?1 order by offset limit ?2
                 )",
                params![spec.storage_id, SYNC_BLOB_DISCARD_PARTS],
            )?;
            if packed + parts > 0 {
                return Ok(false);
            }
            clear_sync_blob_metadata(w, &spec.storage_id)?;
            Ok(true)
        })?;
        if finished {
            return Ok(());
        }
    }
}

fn clear_sync_blob_metadata(w: &Write, id: &str) -> Result<()> {
    w.conn().execute("delete from sync_blob_publications_v2 where storage=?1", [id])?;
    w.conn().execute("delete from sync_blobs_v2 where storage=?1", [id])?;
    Ok(())
}

fn copy_sync_blob_chunk(w: &Write, spec: &SyncBlobSpec, path: &str, index: u64) -> Result<()> {
    let start = index * ATTACHMENT_CHUNK_BYTES as u64;
    let end = (start + ATTACHMENT_CHUNK_BYTES as u64).min(spec.size);
    let part = SYNC_BLOB_PART as u64;
    let mut select = w.conn().prepare_cached(
        "select offset, bytes from sync_blob_parts_v2 where storage=?1 and offset>=?2 and offset<?3 order by offset",
    )?;
    let mut rows = select.query(params![spec.storage_id, start / part * part, end])?;
    let mut bytes = Vec::with_capacity((end - start) as usize);
    let mut cursor = start;
    while let Some(row) = rows.next()? {
        let offset: u64 = row.get(0)?;
        let input: Vec<u8> = row.get(1)?;
        anyhow::ensure!(offset <= cursor && cursor - offset < input.len() as u64, "attachment staging has a gap");
        let next = (offset + input.len() as u64).min(end);
        bytes.extend_from_slice(&input[(cursor - offset) as usize..(next - offset) as usize]);
        cursor = next;
    }
    anyhow::ensure!(cursor == end, "attachment staging is incomplete");
    w.conn().execute("insert into fileChunks (id,n,bytes) values (?1,?2,?3)", params![path, index, bytes])?;
    // A part straddling the next canonical chunk remains until that chunk is copied.
    let keep = if end == spec.size { end } else { end / part * part };
    w.conn()
        .execute("delete from sync_blob_parts_v2 where storage=?1 and offset<?2", params![spec.storage_id, keep])?;
    Ok(())
}

fn sync_blob_chunks(size: u64) -> u64 {
    size.div_ceil(ATTACHMENT_CHUNK_BYTES as u64).max(1)
}

fn copy_sync_blob_publication_page(store: &Store, spec: &SyncBlobSpec) -> Result<SyncBlobPublication> {
    let chunks = sync_blob_chunks(spec.size);
    store.write(|w| {
        let mut publication = sync_blob_publication(w, &spec.storage_id)?.context("attachment preparation ended")?;
        anyhow::ensure!(!publication.discarding, "attachment preparation was discarded");
        let end = (publication.copied + SYNC_BLOB_COPY_CHUNKS).min(chunks);
        for index in publication.copied..end {
            copy_sync_blob_chunk(w, spec, &publication.path, index)?;
        }
        w.conn().execute(
            "update sync_blob_publications_v2 set copied=?2 where storage=?1",
            params![spec.storage_id, end],
        )?;
        publication.copied = end;
        Ok(publication)
    })
}

/// Repack a fully staged file through small committed writes. The unadvertised canonical path and
/// copied count survive restart. Ordinary reads still require a verified, published storage row.
pub(crate) fn prepare_sync_blob(store: &Store, spec: &SyncBlobSpec) -> Result<VerifiedSyncBlobPublication> {
    prepare_sync_blob_from_hash(store, spec, None)
}

pub(crate) fn prepare_sync_blob_from_hash(
    store: &Store,
    spec: &SyncBlobSpec,
    checkpoint: Option<&SyncBlobHash>,
) -> Result<VerifiedSyncBlobPublication> {
    let chunks = sync_blob_chunks(spec.size);
    let packed = store.read(|r| {
        anyhow::ensure!(
            blob_progress(r, spec)? == Some(SyncBlobProgress::Pending(spec.size)),
            "attachment staging is incomplete"
        );
        Ok(sync_blob_publication(r, &spec.storage_id)?.filter(|publication| publication.copied == chunks))
    })?;
    let mut publication = match packed {
        Some(publication) => publication,
        None => store.write(|w| {
            anyhow::ensure!(
                blob_progress(w, spec)? == Some(SyncBlobProgress::Pending(spec.size)),
                "attachment staging is incomplete"
            );
            reserve_sync_blob_publication(w, &spec.storage_id)
        })?,
    };
    while publication.copied < chunks {
        publication = copy_sync_blob_publication_page(store, spec)?;
    }
    anyhow::ensure!(!publication.discarding, "attachment preparation was discarded");
    let matches_digest = match checkpoint.filter(|hash| hash.matches(&publication)) {
        Some(hash) => hash.digest.clone().finish().as_ref() == spec.sha256,
        None => store.read(|r| hash_sync_blob_path(r, &publication.path, spec.size))? == spec.sha256,
    };
    if !matches_digest {
        discard_sync_blob(store, spec)?;
        return Err(SyncBlobDigestMismatch(spec.manifest).into());
    }
    Ok(VerifiedSyncBlobPublication(publication.path))
}

pub(crate) struct VerifiedSyncBlobPublication(String);

/// Publish only a complete, verified canonical copy. The app rechecks the live claim in this
/// same metadata transaction, after preparation and whole-file verification.
pub(crate) fn publish_sync_blob(
    w: &Write,
    app: &App,
    spec: &SyncBlobSpec,
    verified: &VerifiedSyncBlobPublication,
    limits: Limits,
) -> Result<SyncBlobProgress> {
    let path = &verified.0;
    sync_blob_atomic(w, || {
        anyhow::ensure!(
            blob_progress(w, spec)? == Some(SyncBlobProgress::Pending(spec.size)),
            "attachment staging is incomplete"
        );
        let publication = sync_blob_publication(w, &spec.storage_id)?.context("attachment preparation is missing")?;
        anyhow::ensure!(
            !publication.discarding && publication.path == *path && publication.copied == sync_blob_chunks(spec.size),
            "attachment preparation is incomplete"
        );
        reserve_storage(w, app, &spec.workspace_id, spec.size, "", limits)?;
        let record = UploadRecord {
            path: path.clone(),
            key: path.clone(),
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
        imported_sync::keep(w, spec)?;
        clear_sync_blob_metadata(w, &spec.storage_id)?;
        if has_sync_blob_table(w, "sync_blob_failures_v2")? {
            w.conn().execute("delete from sync_blob_failures_v2 where manifest=?1", [&spec.manifest])?;
        }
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

pub(crate) fn read_sync_blob_window(r: &Read, id: &str, offset: u64, count: usize) -> Result<Vec<Vec<u8>>> {
    anyhow::ensure!(
        (1..=krnl_sync::net::attachments::ATTACHMENT_WINDOW_PARTS).contains(&count),
        "invalid attachment window size"
    );
    let row = r.get(Table::Storage, id)?.context("attachment is not published")?;
    let size = row.get("size").and_then(Value::as_u64).context("attachment size is missing")?;
    let key =
        row.get("key").or_else(|| row.get("path")).and_then(Value::as_str).context("attachment path is missing")?;
    anyhow::ensure!(offset < size, "invalid attachment offset");
    let end = size.min(offset + (count * SYNC_BLOB_PART) as u64);
    let mut parts = (0..count)
        .map(|slot| {
            let start = offset + (slot * SYNC_BLOB_PART) as u64;
            Vec::with_capacity(end.saturating_sub(start).min(SYNC_BLOB_PART as u64) as usize)
        })
        .collect::<Vec<_>>();
    let mut select = r.conn().prepare_cached("select bytes from fileChunks where id = ?1 and n = ?2")?;
    let chunk_size = ATTACHMENT_CHUNK_BYTES as u64;
    let mut cursor = offset;
    while cursor < end {
        let mut rows = select.query(params![key, cursor / chunk_size])?;
        let row = rows.next()?.context("attachment file chunk is unavailable")?;
        let bytes = row.get_ref(0)?.as_blob()?;
        let first = (cursor % chunk_size) as usize;
        let count = (chunk_size - first as u64).min(end - cursor) as usize;
        let mut range = bytes.get(first..first + count).context("attachment file chunk is truncated")?;
        while !range.is_empty() {
            let slot = ((cursor - offset) / SYNC_BLOB_PART as u64) as usize;
            let count = (SYNC_BLOB_PART - parts[slot].len()).min(range.len());
            let (window, tail) = range.split_at(count);
            parts[slot].extend_from_slice(window);
            range = tail;
            cursor += count as u64;
        }
    }
    Ok(parts)
}

/// Backfill a manifest by reading each canonical chunk once. A saved upload
/// digest identifies the expected bytes, including uploads with a base64 digest.
pub fn describe_sync_blob(r: &Read, id: &str) -> Result<(u64, [u8; 32])> {
    let meta = get_metadata(r, id)?.context("attachment is not published")?;
    anyhow::ensure!(meta.size <= ATTACHMENT_MAX_BYTES, "attachment exceeds the transfer limit");
    let row = r.get(Table::Storage, id)?.context("attachment is not published")?;
    let key =
        row.get("key").or_else(|| row.get("path")).and_then(Value::as_str).context("attachment path is missing")?;
    let digest = hash_sync_blob_path(r, key, meta.size)?;
    let saved = match meta.sha256.len() {
        0 => None,
        64 => Some(hex::decode(&meta.sha256)?),
        _ => Some(STANDARD.decode(&meta.sha256)?),
    };
    anyhow::ensure!(saved.as_deref().is_none_or(|saved| saved == digest), "stored attachment digest does not match");
    Ok((meta.size, digest))
}

fn hash_sync_blob_path(r: &Read, key: &str, size: u64) -> Result<[u8; 32]> {
    let mut chunks = r.conn().prepare_cached("select bytes from fileChunks where id = ?1 and n = ?2")?;
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    for (n, offset) in (0..size).step_by(ATTACHMENT_CHUNK_BYTES).enumerate() {
        let expected = (size - offset).min(ATTACHMENT_CHUNK_BYTES as u64);
        chunks
            .query_row(params![key, n], |row| {
                if let krnl_store::rusqlite::types::ValueRef::Blob(bytes) = row.get_ref(0)? {
                    if bytes.len() as u64 == expected {
                        hash.update(bytes);
                        return Ok(true);
                    }
                }
                Ok(false)
            })
            .optional()?
            .filter(|&valid| valid)
            .context("attachment bytes are unavailable")?;
    }
    let digest = hash.finish();
    Ok(digest.as_ref().try_into().expect("SHA-256 has 32 bytes"))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestApp {
        app: App,
        dir: std::path::PathBuf,
    }

    impl Drop for TestApp {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).unwrap();
        }
    }

    fn app(name: &str) -> TestApp {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root =
            std::env::var_os("CARGO_TARGET_DIR").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
        let dir = root.join("storage-tests").join(format!("{}-{name}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = krnl_store::Store::open(&dir.join("krnl.db"), &[9; 32]).unwrap();
        let identity = crate::Identity { token_identifier: "local|me".into(), name: "Me".into(), email: String::new() };
        TestApp { app: App::new(store, identity, None), dir }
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
            import: None,
            route: None,
        }
    }

    #[test]
    fn imported_sync_blob_keeps_its_claim_and_archive_in_the_published_receipt() {
        let test = app("imported-sync-blob");
        let mut spec = blob_spec(b"fixture");
        spec.import = Some(BlobImportReceipt {
            claim: krnl_core::new_id(Table::BoardMedia),
            origin: krnl_core::sync_types::ImportOrigin { archive_sha256: [42; 32], importer_plan: 2 },
        });
        test.app
            .store
            .write(|w| {
                begin_sync_blob(w, &spec)?;
                stage_sync_blob_part(w, &spec, 0, b"fixture")?;
                Ok(())
            })
            .unwrap();
        let prepared = prepare_sync_blob(&test.app.store, &spec).unwrap();
        test.app
            .store
            .write(|w| {
                assert!(get_metadata(w, &spec.storage_id)?.is_none());
                assert_eq!(
                    publish_sync_blob(w, &test.app, &spec, &prepared, Limits::default())?,
                    SyncBlobProgress::Published
                );
                assert_eq!(begin_sync_blob(w, &spec)?, SyncBlobProgress::Published);
                imported_sync::keep(w, &spec)?;
                let manifest: Vec<u8> = w.conn().query_row(
                    "select manifest from sync_blob_import_receipts_v1 where storage = ?1",
                    [&spec.storage_id],
                    |row| row.get(0),
                )?;
                assert_eq!(manifest, spec.manifest);
                let mut forged = spec.clone();
                forged.import.as_mut().unwrap().origin.importer_plan += 1;
                assert!(begin_sync_blob(w, &forged).is_err());
                assert!(imported_sync::keep(w, &forged).is_err());
                forged.import = None;
                assert!(begin_sync_blob(w, &forged).is_err());
                assert!(imported_sync::keep(w, &forged).is_err());
                assert_eq!(read_sync_blob_part(w, &spec.storage_id, 0, 7)?, b"fixture");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn shared_blobs_resume_after_reopen_and_publish_range_reads_atomically() {
        let tmp = std::env::temp_dir().join(format!("krnl-blob-{}", krnl_core::new_id(Table::Storage)));
        std::fs::create_dir_all(&tmp).unwrap();
        let path = tmp.join("krnl.db");
        let bytes: Vec<u8> = (0..20 * 1024 * 1024).map(|at| (at % 251) as u8).collect();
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
        drop(store);
        let store = krnl_store::Store::open(&path, &[9; 32]).unwrap();
        store
            .write(|w| {
                assert_eq!(begin_sync_blob(w, &spec)?, SyncBlobProgress::Pending(SYNC_BLOB_PART as u64));
                for (index, part) in bytes.chunks(SYNC_BLOB_PART).enumerate() {
                    stage_sync_blob_part(w, &spec, (index * SYNC_BLOB_PART) as u64, part)?;
                }
                assert!(get_metadata(w, &spec.storage_id)?.is_none());
                reserve_sync_blob_publication(w, &spec.storage_id)?;
                Ok(())
            })
            .unwrap();
        let partial = copy_sync_blob_publication_page(&store, &spec).unwrap();
        assert_eq!(partial.copied, SYNC_BLOB_COPY_CHUNKS);
        assert!(partial.copied < sync_blob_chunks(spec.size));
        assert!(store.read(|r| get_metadata(r, &spec.storage_id)).unwrap().is_none());
        drop(store);

        let store = krnl_store::Store::open(&path, &[9; 32]).unwrap();
        let app = App::new(store, crate::functions::world::person("rohit"), None);
        let prepared = prepare_sync_blob(&app.store, &spec).unwrap();
        assert_eq!(prepared.0, partial.path);
        app.store
            .write(|w| {
                assert!(get_metadata(w, &spec.storage_id)?.is_none());
                assert_eq!(
                    publish_sync_blob(w, &app, &spec, &prepared, Limits::default())?,
                    SyncBlobProgress::Published
                );
                assert_eq!(begin_sync_blob(w, &spec)?, SyncBlobProgress::Published);
                let start = ATTACHMENT_CHUNK_BYTES - 127;
                assert_eq!(read_sync_blob_part(w, &spec.storage_id, start as u64, 256)?, bytes[start..start + 256]);
                Ok(())
            })
            .unwrap();
        drop(app);
        std::fs::remove_dir_all(tmp).unwrap();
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
                Ok(())
            })
            .unwrap();
        let Err(error) = prepare_sync_blob(&test.app.store, &spec) else { panic!("corrupt bytes were prepared") };
        assert!(error.to_string().contains("digest"));
        test.app
            .store
            .write(|w| {
                assert!(get_metadata(w, &spec.storage_id)?.is_none());
                assert_eq!(w.conn().query_row("select count(*) from fileChunks", [], |r| r.get::<_, u64>(0))?, 0);
                assert_eq!(begin_sync_blob(w, &spec)?, SyncBlobProgress::Pending(0));
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_fully_packed_sync_attachment_verifies_while_the_app_writer_is_busy() {
        use std::{sync::mpsc, thread, time::Duration};

        let test = app("packed-sync-blob");
        let store = &test.app.store;
        let parts = [b"fixture".to_vec()];
        let spec = blob_spec(&parts[0]);
        let checkpoint = store
            .write(|w| {
                begin_sync_blob(w, &spec)?;
                let mut budget = SYNC_BLOB_COPY_BYTES;
                stage_sync_blob_window(w, &spec, 0, &parts, &mut budget, None)
            })
            .unwrap()
            .unwrap();

        thread::scope(|scope| {
            let (locked, lock_seen) = mpsc::channel();
            let (release, unlock) = mpsc::channel();
            let (prepared, verified) = mpsc::channel();
            scope.spawn(move || {
                store
                    .write(|_| {
                        locked.send(())?;
                        unlock.recv()?;
                        Ok(())
                    })
                    .unwrap();
            });
            lock_seen.recv().unwrap();
            let (spec_ref, checkpoint_ref) = (&spec, &checkpoint);
            scope.spawn(move || {
                let result = prepare_sync_blob_from_hash(store, spec_ref, Some(checkpoint_ref));
                let _ = prepared.send(result);
            });

            let result = verified.recv_timeout(Duration::from_secs(2));
            release.send(()).unwrap();
            let ready = result.expect("verification waited for the app writer").unwrap();
            assert_eq!(ready.0, checkpoint.path);
        });
        assert!(store.read(|r| get_metadata(r, &spec.storage_id)).unwrap().is_none());
    }

    #[test]
    fn a_shared_blob_rejects_corrupt_windows_and_stale_digest_checkpoints() {
        let test = app("corrupt-windowed-blob");
        let store = &test.app.store;
        let data = vec![42; SYNC_BLOB_PART + 17];
        let spec = blob_spec(&data);
        let mut invalid = data.clone();
        invalid[SYNC_BLOB_PART] ^= 1;
        let stage = |data: &[u8]| {
            let parts = data.chunks(SYNC_BLOB_PART).map(<[u8]>::to_vec).collect::<Vec<_>>();
            store
                .write(|w| {
                    begin_sync_blob(w, &spec)?;
                    let mut budget = SYNC_BLOB_COPY_BYTES;
                    stage_sync_blob_window(w, &spec, 0, &parts, &mut budget, None)
                })
                .unwrap()
                .unwrap()
        };
        let corrupt = stage(&invalid);
        let Err(error) = prepare_sync_blob_from_hash(store, &spec, Some(&corrupt)) else {
            panic!("the corrupt window was prepared")
        };
        assert!(error.is::<SyncBlobDigestMismatch>());
        assert!(store.read(|r| get_metadata(r, &spec.storage_id)).unwrap().is_none());

        let repaired = stage(&data);
        let prepared = prepare_sync_blob_from_hash(store, &spec, Some(&corrupt)).unwrap();
        assert_eq!(prepared.0, repaired.path);
        assert_ne!(prepared.0, corrupt.path);
        assert!(store.read(|r| get_metadata(r, &spec.storage_id)).unwrap().is_none());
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
