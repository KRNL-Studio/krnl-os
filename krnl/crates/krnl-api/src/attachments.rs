//! Resumable document attachment HTTP protocol: hub/server/files.ts:208-227,281-355.
//! Sessions, capabilities' hashes and pending chunks are private SQL in the encrypted store, never
//! rows of a table. A finished file's metadata and its document claim commit together, its bytes
//! just before them (`finish`). No raw bearer is stored.

use std::sync::Arc;

use anyhow::{bail, Result};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::Response;
use base64::{engine::general_purpose, Engine};
use krnl_core::{id::is_id_of, Table};
use krnl_store::{
    rusqlite::{params, OptionalExtension},
    Doc, Read, Write,
};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::functions::attached_files::{upload_place, Target};
use crate::functions::files_access::{attach_file, attachment_name, can_upload};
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

// TS: hub/server/files.ts:216. At most 100 sessions, oldest first; their chunks go with them. Run by
// every authenticated start, before its body is read, and by the scheduler's periodic tick. Bytes a
// finish copied but never committed go too, as today's sweep removes an upload whose metadata never
// committed (files.ts:265-274).
pub(crate) fn cleanup_expired_uploads(w: &Write) -> Result<()> {
    let expired = "select id, storage_id from fileUploads where expires_at <= ?1 order by expires_at limit 100";
    let now = now();
    w.conn().execute(
        &format!("delete from fileChunks where id in (select id from ({expired}) where storage_id is null)"),
        [now],
    )?;
    w.conn().execute(&format!("delete from fileUploads where id in (select id from ({expired}))"), [now])?;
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
    // A page's upload names its page. The core also takes one for an issue or a channel, claimed later by
    // the comment, attach or message that carries it: exactly one of the three.
    let named: Vec<&str> = ["docId", "issueId", "channelId"].into_iter().filter(|k| a.get(*k).is_some()).collect();
    let (key, table) = match named.as_slice() {
        ["docId"] => ("docId", None),
        ["issueId"] => ("issueId", Some(Table::Issues)),
        ["channelId"] => ("channelId", Some(Table::Channels)),
        _ => return Err(invalid()),
    };
    let doc = text(key)?;
    if table.is_some_and(|t| !is_id_of(doc, t)) {
        return Err(error("Upload a file for an issue or a channel by its id", StatusCode::BAD_REQUEST));
    }
    let (name, content_type, hash) = (text("name")?, text("contentType")?, text("sha256")?);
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

// TS: hub/server/files.ts:298-309. SQLite's single write transaction replaces both advisory locks.
fn start(app: &App, trusted: &StorageContext, owner_hash: &str, a: Start) -> Result<Value> {
    if Target::of(&a.doc).is_none() {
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
        // The access check, the count and the reservation in one write: nothing changes between them.
        let (workspace, member) = match Target::of(&a.doc) {
            Some(Target::Doc) => can_upload(&ctx, w, &a.doc, trusted.credential.as_ref())?,
            _ => {
                let (workspace, me) = upload_place(&ctx, w, &a.doc, trusted.credential.as_ref())?;
                (workspace, str_of(&me, "_id").to_owned())
            }
        };
        let content_type = storage::valid_content_type(&a.content_type)?;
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
        Ok(())
    })?;
    Ok(json!({"uploadId":id,"uploadKey":key,"chunkBytes":ATTACHMENT_CHUNK_BYTES}))
}

// TS: hub/server/files.ts:311-313. This is the literal path pattern, not a stricter UUID parser.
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

// TS: hub/server/files.ts:319-323. The session, if this capability and caller own it, and the member
// it was started for, still able to upload to its document.
fn session(
    ctx: &Ctx,
    r: &Read,
    trusted: &StorageContext,
    owner_hash: &str,
    id: &str,
    key: &str,
) -> Result<(Upload, Doc)> {
    let session = r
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
    let (workspace, me) = upload_place(ctx, r, &session.doc, trusted.credential.as_ref())?;
    if str_of(&me, "_id") != session.member || workspace != session.workspace {
        return Err(error("Upload owner changed", StatusCode::FORBIDDEN));
    }
    Ok((session, me))
}

// TS: hub/server/files.ts:318-352.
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
    let Some(index) = index else { return finish(app, &ctx, trusted, owner_hash, id, key) };
    app.store.write(|w| {
        let (session, _) = session(&ctx, w, trusted, owner_hash, id, key)?;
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
        Ok(json!({"uploadId":id,"nextIndex":index+1,"receivedBytes":session.received+body.len() as u64}))
    })
}

/// What a finished upload answers. A page's file is attached to the page at once. An issue's or a
/// channel's waits, claimed by nothing and so readable by nobody, for the post that carries it: the
/// answer names it, with no link.
fn finished(ctx: &Ctx, w: &Write, me: &Doc, session: &Upload, storage_id: &str) -> Result<Value> {
    if matches!(Target::of(&session.doc), Some(Target::Doc)) {
        return Ok(attach_file(ctx, w, me, &session.doc, storage_id, &session.name)?.into_inner());
    }
    Ok(json!({
        "storageId": storage_id,
        "name": session.name,
        "size": session.size,
        "contentType": session.content_type,
    }))
}

// TS: hub/server/files.ts:339-351, with the same checks and refusals in the same order. Today's
// backend does all of it in one transaction that blocks no other writer. Here the store has one
// writer, so the digest is checked in a read and the bytes copied one chunk per write before the
// write that commits them, which checks the session again; the staged chunks are removed after it.
// A complete session's staged chunks no longer change. A finish that does not commit takes its
// copies back; bytes a stopped one left are taken back with its session when it expires.
fn finish(app: &App, ctx: &Ctx, trusted: &StorageContext, owner_hash: &str, id: &str, key: &str) -> Result<Value> {
    let checked = app.store.read(|r| {
        let (session, _) = session(ctx, r, trusted, owner_hash, id, key)?;
        if session.storage_id.is_some() {
            return Ok(None);
        }
        if session.received != session.size {
            return Err(error("Upload is incomplete", StatusCode::CONFLICT));
        }
        // TS: files.ts:221-227,341-344. At most one 1 MiB chunk is decoded into memory at a time.
        let mut hash = Sha256::new();
        for n in 0..session.next {
            let part: Option<Vec<u8>> = r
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
        Ok(Some((hash, session.next)))
    })?;
    let chunks = checked.as_ref().map_or(0, |(_, chunks)| *chunks);
    let copied = (0..chunks).try_for_each(|n| app.store.write(|w| storage::copy_staged_chunk(w, id, n)));
    let committed = copied.and_then(|()| {
        app.store.write_tracked(|w| {
            let (session, me) = session(ctx, w, trusted, owner_hash, id, key)?;
            if let Some(storage_id) = &session.storage_id {
                return finished(ctx, w, &me, &session, storage_id);
            }
            // A session's storage_id is never cleared, so the read above found this one unfinished.
            let (hash, _) = checked.as_ref().expect("an unfinished session was checked");
            let storage_id = storage::store_pending(
                w,
                app,
                storage::NewFile {
                    workspace_id: &session.workspace,
                    owner: str_of(&me, "_id"),
                    sha256: hash,
                    content_type: &session.content_type,
                    upload_id: id,
                    grant: None,
                },
                session.size,
                Limits::default(),
            )?;
            let attachment = finished(ctx, w, &me, &session, &storage_id)?;
            w.conn().execute("update fileUploads set storage_id=?2 where id=?1", params![id, storage_id])?;
            Ok(attachment)
        })
    });
    match committed {
        Ok((attachment, writes)) => {
            crate::scheduler::announce(app, &writes);
            // A finished session's staged chunks are never read again, so they go after the commit,
            // one per write as they were copied. Any a stop leaves go with the session when it expires.
            for n in 0..chunks {
                let staged = app.store.write(|w| {
                    w.conn().execute(
                        "delete from fileUploadChunks where upload_id=?1 and chunk_index=?2",
                        params![id, n],
                    )?;
                    Ok(())
                });
                if let Err(e) = staged {
                    tracing::error!("[attachments] removing a finished upload's staged chunk failed: {e:#}");
                    break;
                }
            }
            Ok(attachment)
        }
        Err(e) => {
            for n in 0..chunks {
                if let Err(undo) = app.store.write(|w| storage::drop_copied_chunk(w, id, n)) {
                    tracing::error!("[attachments] taking back a copied chunk failed: {undo:#}");
                    break;
                }
            }
            Err(e)
        }
    }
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
