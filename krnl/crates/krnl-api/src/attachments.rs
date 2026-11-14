//! Resumable document attachment HTTP protocol: hub/server/files.ts:210-239,281-355.
//! Sessions, capabilities' hashes and pending chunks are private SQL sidecars in the encrypted
//! store. Final bytes, metadata and their document claim commit together. No raw bearer is stored.

use std::collections::BTreeSet;
use std::sync::Arc;

use anyhow::{bail, Result};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::Response;
use base64::{engine::general_purpose, Engine};
use krnl_core::{id::is_id_of, Table};
use krnl_store::{
    rusqlite::{params, OptionalExtension},
    Write,
};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::functions::files_access::{attach_file, attachment_name, can_upload, upload_target};
use crate::functions::{bearer_token, str_of};
use crate::rpc::Ctx;
use crate::storage::{
    self, bounded_body, constant_equal, digest, file_error, FileError, Limits, StorageContext, StorageCredential,
    ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_BYTES, UPLOAD_TTL_MS,
};
use crate::{App, Identity};

fn now() -> u64 {
    crate::functions::now_ms() as u64
}
fn error(message: &'static str, status: StatusCode) -> anyhow::Error {
    FileError(message, status).into()
}

// TS: hub/server/handler.ts:363-371. Only the launch token supplies the native person. An agent's
// token is hashed here and resolved by the existing current file_member checks at each boundary.
fn authenticate(app: &App, headers: &HeaderMap) -> Option<StorageContext> {
    let token = bearer_token(headers)?;
    if constant_equal(&token, &app.token) {
        return crate::caller(app, headers).map(|i| storage::context_for(&i));
    }
    token.starts_with("atlas").then(|| StorageContext {
        identity: None,
        credential: Some(StorageCredential {
            token_hash: digest(token.as_bytes()),
            agent: krnl_mcp::header_text(headers, "x-atlas-agent").unwrap_or_default(),
            mcp: token.starts_with("atlas_mcp_"),
            grant: None,
        }),
    })
}

fn identity(trusted: &StorageContext) -> Identity {
    Identity {
        token_identifier: trusted.identity.as_ref().map(|i| i.token_identifier.clone()).unwrap_or_default(),
        name: String::new(),
        email: String::new(),
    }
}
fn context<'a>(app: &'a App, who: &'a Identity, trusted: &StorageContext) -> Ctx<'a> {
    let ctx = Ctx::new(app, who);
    match &trusted.credential {
        Some(c) => ctx.with_credential(c.clone()),
        None => ctx,
    }
}

// TS: hub/server/files.ts:222. Called by authenticated start, including an invalid start body.
// Cascades remove only these sessions' private chunks and account links, at most 100 sessions.
pub(crate) fn cleanup_expired_uploads(w: &Write) -> Result<()> {
    w.conn().execute("delete from fileUploads where id in (select id from fileUploads where expires_at <= ?1 order by expires_at limit 100)", [now()])?;
    Ok(())
}

struct Start {
    doc: String,
    name: String,
    content_type: String,
    size: u64,
    sha256: String,
}

// TS: hub/server/files.ts:294-297. Extra properties supply no authority and are ignored as today.
fn parse_start(bytes: &[u8]) -> Result<Start> {
    let invalid = || error("Invalid upload request (100 MB maximum)", StatusCode::BAD_REQUEST);
    let a: Value = serde_json::from_str(&String::from_utf8_lossy(bytes))
        .map_err(|_| error("Invalid upload request", StatusCode::BAD_REQUEST))?;
    let text = |k| a.get(k).and_then(Value::as_str).ok_or_else(invalid);
    let (doc, name, content_type, hash) = (text("docId")?, text("name")?, text("contentType")?, text("sha256")?);
    let size = a
        .get("size")
        .and_then(Value::as_f64)
        .filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n <= ATTACHMENT_MAX_BYTES as f64)
        .ok_or_else(invalid)? as u64;
    let sha256 = if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        hash.to_ascii_lowercase()
    } else if hash.len() == 44
        && hash.ends_with('=')
        && hash.as_bytes()[..43].iter().all(|b| b.is_ascii_alphanumeric() || b"+/".contains(b))
    {
        // Buffer.from(base64) accepts non-zero unused pad bits too.
        let decoder = general_purpose::GeneralPurpose::new(
            &base64::alphabet::STANDARD,
            general_purpose::GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
        );
        hex::encode(decoder.decode(hash)?)
    } else {
        return Err(error("A SHA-256 digest is required", StatusCode::BAD_REQUEST));
    };
    Ok(Start { doc: doc.into(), name: name.into(), content_type: content_type.into(), size, sha256 })
}

// TS: hub/server/files.ts:298-313. SQLite's single write transaction replaces both advisory locks.
fn start(app: &App, trusted: &StorageContext, owner_hash: &str, a: Start) -> Result<Value> {
    if !is_id_of(&a.doc, Table::Docs) {
        bail!("docId is not an id of docs");
    }
    let who = identity(trusted);
    let ctx = context(app, &who, trusted);
    let id = storage::new_path();
    let mut key = [0; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    let key = general_purpose::URL_SAFE_NO_PAD.encode(key);
    let name = attachment_name(&a.name);
    app.store.write(|w| {
        // Keep the access snapshot and reservation in one native writer transaction. A purge
        // cannot finish between the target check and insertion of a new local session.
        let (workspace, member) = can_upload(&ctx, w, &a.doc, trusted.credential.as_ref())?;
        let content_type = storage::valid_content_type(&a.content_type)?;
        let me = w.get(Table::Members, &member)?
            .ok_or_else(|| error("Upload owner changed", StatusCode::FORBIDDEN))?;
        // Account deletion anonymises members before purging the user. Reuse the current
        // device owner/run parties from access, and keep only their user IDs for local purge.
        let mut users = BTreeSet::new();
        for me in std::iter::once(me.clone()).chain(crate::access::parties_of(&ctx, w, &me)?.into_iter().flatten()) {
            if let Some(user) = me.get("userId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                users.insert(user.to_owned());
            }
        }
        let count: u64 = w.conn().query_row(
            "select count(*) from fileUploads where owner_hash=?1 and storage_id is null and expires_at>?2",
            params![owner_hash, now()], |r| r.get(0),
        )?;
        if count >= 8 {
            return Err(error("Too many unfinished uploads", StatusCode::TOO_MANY_REQUESTS));
        }
        storage::reserve_storage(w, app, &workspace, a.size, "", Limits::default())?;
        w.conn().execute(
            "insert into fileUploads(id,key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,expires_at)
             values(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![id, digest(key.as_bytes()), owner_hash, a.doc, member, workspace, name, content_type, a.size, a.sha256, now()+UPLOAD_TTL_MS],
        )?;
        for user in &users {
            w.conn().execute("insert into fileUploadUsers(upload_id,user_id) values(?1,?2)", params![id,user])?;
        }
        Ok(())
    })?;
    Ok(json!({"uploadId":id,"uploadKey":key,"chunkBytes":ATTACHMENT_CHUNK_BYTES}))
}

// TS: hub/server/files.ts:315-317. This is the literal path pattern, not a stricter UUID parser.
fn route(path: &str, method: &Method) -> Option<(String, Option<usize>)> {
    let (id, tail) = path.strip_prefix("/api/attachments/")?.split_once('/')?;
    if id.len() != 36 || !id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-') {
        return None;
    }
    if tail == "finish" && method == Method::POST {
        return Some((id.into(), None));
    }
    let n = tail.strip_prefix("chunk/")?;
    if method != Method::PUT
        || n.is_empty()
        || n.len() > 4
        || !n.bytes().all(|b| b.is_ascii_digit())
        || (n.len() > 1 && n.starts_with('0'))
    {
        return None;
    }
    Some((id.into(), Some(n.parse().ok()?)))
}

struct Upload {
    key_hash: String,
    owner_hash: String,
    doc: String,
    member: String,
    workspace: String,
    name: String,
    content_type: String,
    size: u64,
    sha256: String,
    next: usize,
    received: u64,
    storage_id: Option<String>,
    expires: u64,
}

// TS: hub/server/files.ts:323-352, under the same serialised native write transaction.
fn advance(
    app: &App,
    trusted: &StorageContext,
    owner_hash: &str,
    id: &str,
    key: &str,
    index: Option<usize>,
    body: &[u8],
) -> Result<Value> {
    let who = identity(trusted);
    let ctx = context(app, &who, trusted);
    let (result, writes) = app.store.write_tracked(|w| {
        let session = w
            .conn()
            .query_row(
                "select key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,
                    next_index,received_bytes,storage_id,expires_at from fileUploads where id=?1",
                [id],
                |r| {
                    Ok(Upload {
                        key_hash: r.get(0)?,
                        owner_hash: r.get(1)?,
                        doc: r.get(2)?,
                        member: r.get(3)?,
                        workspace: r.get(4)?,
                        name: r.get(5)?,
                        content_type: r.get(6)?,
                        size: r.get(7)?,
                        sha256: r.get(8)?,
                        next: r.get(9)?,
                        received: r.get(10)?,
                        storage_id: r.get(11)?,
                        expires: r.get(12)?,
                    })
                },
            )
            .optional()?;
        let session = session
            .filter(|s| {
                constant_equal(&s.key_hash, &digest(key.as_bytes()))
                    && constant_equal(&s.owner_hash, owner_hash)
                    && s.expires > now()
            })
            .ok_or_else(|| error("Upload expired or unavailable", StatusCode::FORBIDDEN))?;
        let (doc, me) = upload_target(&ctx, w, &session.doc, trusted.credential.as_ref())?;
        if str_of(&me, "_id") != session.member || str_of(&doc, "workspaceId") != session.workspace {
            return Err(error("Upload owner changed", StatusCode::FORBIDDEN));
        }
        if let Some(index) = index {
            if session.storage_id.is_some() {
                return Err(error("Upload is already complete", StatusCode::CONFLICT));
            }
            let expected = session
                .size
                .saturating_sub(index as u64 * ATTACHMENT_CHUNK_BYTES as u64)
                .min(ATTACHMENT_CHUNK_BYTES as u64);
            if expected == 0 || body.len() as u64 != expected {
                return Err(error("Chunk has the wrong size", StatusCode::BAD_REQUEST));
            }
            let hash = digest(body);
            if index < session.next {
                let stored: Option<String> = w
                    .conn()
                    .query_row(
                        "select sha256 from fileUploadChunks where upload_id=?1 and chunk_index=?2",
                        params![id, index],
                        |r| r.get(0),
                    )
                    .optional()?;
                if stored.is_none_or(|s| !constant_equal(&s, &hash)) {
                    return Err(error("Chunk retry differs from the original", StatusCode::CONFLICT));
                }
                return Ok(json!({"uploadId":id,"nextIndex":session.next,"receivedBytes":session.received}));
            }
            if index != session.next {
                return Err(error("Upload chunks in order", StatusCode::CONFLICT));
            }
            w.conn().execute(
                "insert into fileUploadChunks(upload_id,chunk_index,content,sha256) values(?1,?2,?3,?4)",
                params![id, index, body, hash],
            )?;
            w.conn().execute(
                "update fileUploads set next_index=next_index+1,received_bytes=received_bytes+?2 where id=?1",
                params![id, body.len()],
            )?;
            return Ok(json!({"uploadId":id,"nextIndex":index+1,"receivedBytes":session.received+body.len() as u64}));
        }
        if let Some(storage_id) = &session.storage_id {
            return Ok(attach_file(&ctx, w, &me, &session.doc, storage_id, &session.name)?.into_inner());
        }
        if session.received != session.size {
            return Err(error("Upload is incomplete", StatusCode::CONFLICT));
        }
        // TS: files.ts:227,338-340. At most one 1 MiB chunk is decoded into memory at a time.
        let mut hash = Sha256::new();
        for n in 0..session.next {
            let part: Option<Vec<u8>> = w
                .conn()
                .query_row(
                    "select content from fileUploadChunks where upload_id=?1 and chunk_index=?2",
                    params![id, n],
                    |r| r.get(0),
                )
                .optional()?;
            let part = part.ok_or_else(|| error("Upload is incomplete", StatusCode::CONFLICT))?;
            hash.update(&part);
        }
        let hash = hex::encode(hash.finalize());
        if !constant_equal(&hash, &session.sha256) {
            return Err(error("Upload checksum does not match", StatusCode::UNPROCESSABLE_ENTITY));
        }
        let storage_id = storage::store_pending(
            w,
            app,
            storage::NewFile {
                workspace_id: &session.workspace,
                owner: str_of(&me, "_id"),
                sha256: &hash,
                content_type: &session.content_type,
                upload_id: id,
                grant: None,
            },
            session.size,
            Limits::default(),
        )?;
        let attachment = attach_file(&ctx, w, &me, &session.doc, &storage_id, &session.name)?.into_inner();
        w.conn().execute("update fileUploads set storage_id=?2 where id=?1", params![id, storage_id])?;
        w.conn().execute("delete from fileUploadChunks where upload_id=?1", [id])?;
        Ok(attachment)
    })?;
    crate::scheduler::announce(app, &writes);
    Ok(result)
}

// TS: hub/server/files.ts:281-355. Auth precedes route, capability and bounded body checks.
pub(crate) async fn handle(State(app): State<Arc<App>>, req: Request) -> Response {
    let result: Result<Value> = async {
        let trusted = authenticate(&app, req.headers())
            .ok_or_else(|| error("Authentication required", StatusCode::UNAUTHORIZED))?;
        let trusted = storage::minimal_context(Some(&trusted));
        let owner_hash = digest(&serde_json::to_vec(&trusted)?);
        let path = req.uri().path().trim_end_matches('/');
        if path == "/api/attachments/start" && req.method() == Method::POST {
            let clean = app.clone();
            tokio::task::spawn_blocking(move || clean.store.write(cleanup_expired_uploads)).await??;
            let a = parse_start(&bounded_body(req, 16 * 1024).await?)?;
            return tokio::task::spawn_blocking(move || start(&app, &trusted, &owner_hash, a)).await?;
        }
        let Some((id, index)) = route(path, req.method()) else {
            return Err(error("Not found", StatusCode::NOT_FOUND));
        };
        let key = req.headers().get("x-atlas-upload-key").and_then(|h| h.to_str().ok()).unwrap_or_default().to_owned();
        if key.len() != 43 || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)) {
            return Err(error("Upload capability required", StatusCode::FORBIDDEN));
        }
        let body = bounded_body(req, if index.is_some() { ATTACHMENT_CHUNK_BYTES } else { 1024 }).await?;
        if index.is_none() && !body.is_empty() {
            return Err(error("Finish request must be empty", StatusCode::BAD_REQUEST));
        }
        tokio::task::spawn_blocking(move || advance(&app, &trusted, &owner_hash, &id, &key, index, &body)).await?
    }
    .await;
    match result {
        Ok(value) => storage::json(value, StatusCode::OK),
        Err(e) => file_error(e),
    }
}

#[cfg(test)]
mod tests;
