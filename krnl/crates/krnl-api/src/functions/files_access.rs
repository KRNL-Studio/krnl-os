//! Who may read and attach a stored file: hub/convex/filesAccess.ts, with `claimsOf` from
//! lib/media.ts. Every download follows its attachment's current document, issue or board access.
//! A storage id alone never grants access; credential hashes are accepted only by internal calls
//! (the download route, `storage::serve_file`).
//!
//! `claims_of` reads every media table: a page's, a board's and an issue's.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeSet, HashMap, HashSet};

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::read_agent_member;
use super::args::{args, id_arg};
use super::js::{js_number, js_slice, js_trim, truthy};
use super::mcp_oauth::{agent_grant_live, principal_for};
use super::prosemirror::{settle_edits, take_rows};
use super::run_policy::CHAT_NO_FILES;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{access, in_workspace, member_of, viewer_for, Feature, Level, Place, REVOKED_CONNECTION};
use crate::rpc::{Ctx, Reply};
use crate::storage::{self, StorageCredential};

pub const FUNCTIONS: Functions = &[
    ("filesAccess:read", Run::Query(read)),
    ("filesAccess:list", Run::Query(list)),
    ("filesAccess:detach", Run::Mutation(detach)),
    ("filesAccess:attach", Run::Mutation(attach)),
    ("filesAccess:copy", Run::Mutation(copy)),
    ("filesAccess:copyBatch", Run::Mutation(copy_batch)),
    ("filesAccess:listRetainedOrphans", Run::Query(list_retained_orphans)),
    ("filesAccess:purgeRetainedOrphan", Run::Mutation(purge_retained_orphan)),
];

fn retained_file_owner(ctx: &Ctx, r: &Read, workspace: &str) -> AppResult<Doc> {
    id_arg(workspace, Table::Workspaces, "workspaceId")?;
    let member = file_member(ctx, r, workspace, None, true)?;
    if str_of(&member, "role") != "owner" || str_of(&member, "kind") != "human" {
        return Err(forbidden("Only the workspace owner can manage retained files"));
    }
    if !super::doc_content::shared_workspace(r, workspace)? {
        return Err(fail("not_found", "No shared workspace"));
    }
    Ok(member)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetainedFileList {
    workspace_id: String,
    #[serde(default, deserialize_with = "super::args::optional")]
    after: Option<String>,
}

fn list_retained_orphans(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    const LIMIT: usize = 50;
    let a: RetainedFileList = args(a)?;
    let member = retained_file_owner(ctx, r, &a.workspace_id)?;
    if let Some(after) = &a.after {
        id_arg(after, Table::Storage, "after")?;
    }
    let (mut files, next) = (|| -> anyhow::Result<_> {
        let sql = format!(
            "select d.id, d.doc -> '$.size' from _storage d
             where d.doc ->> '$.workspaceId' = ?1 and d.id > ?2 and {}
             order by d.id limit ?3",
            super::file_sweep::unclaimed()
        );
        let mut query = r.conn().prepare(&sql)?;
        let files = query
            .query_map((&a.workspace_id, a.after.as_deref().unwrap_or(""), LIMIT + 1), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })?
            .collect::<krnl_store::rusqlite::Result<Vec<_>>>()?;
        let next = (files.len() > LIMIT).then(|| files[LIMIT - 1].0.clone());
        Ok((files, next))
    })()?;
    files.truncate(LIMIT);
    let files = files
        .into_iter()
        .map(
            |(id, size)| json!({"storageId":id,"size":size.and_then(|size| serde_json::from_str::<Value>(&size).ok())}),
        )
        .collect::<Vec<_>>();
    let allowed = check(&viewer_for(&member), member.clone(), &in_workspace)
        .ok_or_else(|| forbidden("No access to that workspace"))?;
    Ok(allowed.map(|_| json!({"files":files,"next":next})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetainedFilePurge {
    workspace_id: String,
    storage_id: String,
}

fn purge_retained_orphan(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: RetainedFilePurge = args(a)?;
    id_arg(&a.storage_id, Table::Storage, "storageId")?;
    retained_file_owner(ctx, w, &a.workspace_id)?;
    let sql = format!(
        "select exists(select 1 from _storage d where d.id = ?1 and d.doc ->> '$.workspaceId' = ?2 and {})",
        super::file_sweep::unclaimed()
    );
    let eligible: bool =
        w.conn().query_row(&sql, (&a.storage_id, &a.workspace_id), |row| row.get(0)).map_err(anyhow::Error::from)?;
    if !eligible {
        return Err(fail("not_found", "No retained orphan with that ID"));
    }
    storage::delete(w, &a.storage_id)?;
    Ok(json!({"purged":true}))
}

/// What `ctx.storage.getMetadata` leaves out: a file with no type of its own is sent as this.
const OCTET_STREAM: &str = "application/octet-stream";

/// Every table whose rows claim a stored file. TS: hub/convex/lib/media.ts:7 MEDIA_TABLES
pub const MEDIA_TABLES: [&str; 3] = ["docMedia", "boardMedia", "issueMedia"];

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn forbidden(message: impl Into<String>) -> AppError {
    fail("forbidden", message)
}

/// Every row that claims a stored file, two at most per table. TS: hub/convex/lib/media.ts:12
pub(crate) struct Claims {
    pub doc_media: Vec<Doc>,
    pub board_media: Vec<Doc>,
    pub issue_media: Vec<Doc>,
    pub count: usize,
}

/// TS: hub/convex/lib/media.ts:12 claimsOf
pub(crate) fn claims_of(r: &Read, storage_id: &str) -> AppResult<Claims> {
    let [doc_media, board_media, issue_media] = MEDIA_TABLES.map(|name| -> AppResult<Vec<Doc>> {
        // A table the core does not have yet holds no row here.
        let Some(table) = Table::ALL.into_iter().find(|t| t.name() == name) else { return Ok(Vec::new()) };
        let range = Index::get(table, "by_storageId")?.eq("storageId", storage_id);
        Ok(take_rows(r.walk(&range, Order::Asc, None)?, 2))
    });
    let (doc_media, board_media, issue_media) = (doc_media?, board_media?, issue_media?);
    let count = doc_media.len() + board_media.len() + issue_media.len();
    Ok(Claims { doc_media, board_media, issue_media, count })
}

fn archived(d: &Doc) -> bool {
    truthy(d.get("archived"))
}

fn removed(m: &Doc) -> bool {
    truthy(m.get("removed"))
}

/// The member a file request speaks for: the signed-in person, an agent's key or run token, or a
/// person's OAuth connection. TS: hub/convex/filesAccess.ts:20 fileMember
pub(crate) fn file_member(
    ctx: &Ctx,
    r: &Read,
    workspace_id: &str,
    credential: Option<&StorageCredential>,
    edit: bool,
) -> AppResult<Doc> {
    let me = match credential {
        Some(c) if c.mcp => {
            let p = principal_for(ctx.app, r, &c.token_hash)?;
            match p {
                Some(p) if !(edit && p.scope != "write") => Some(p.member),
                _ => return Err(forbidden("This connection cannot access that file")),
            }
        }
        Some(c) => {
            if let Some(grant) = &c.grant {
                if !agent_grant_live(ctx.app, r, grant, &c.token_hash)? {
                    return Err(forbidden(REVOKED_CONNECTION));
                }
            }
            Some(read_agent_member(ctx, r, &c.token_hash, &c.agent)?)
        }
        None => member_of(ctx, r, workspace_id)?,
    };
    match me {
        Some(me) if !removed(&me) && str_of(&me, "workspaceId") == workspace_id => Ok(me),
        _ => Err(forbidden("No access to that workspace")),
    }
}

/// The page a file is uploaded to and who uploads it, who must be able to edit it.
/// TS: hub/convex/filesAccess.ts:36 uploadTarget
pub(crate) fn upload_target(
    ctx: &Ctx,
    r: &Read,
    doc_id: &str,
    credential: Option<&StorageCredential>,
) -> AppResult<(Doc, Doc)> {
    let doc =
        r.get(Table::Docs, doc_id)?.filter(|d| !archived(d)).ok_or_else(|| fail("not_found", "No such document"))?;
    let me = file_member(ctx, r, str_of(&doc, "workspaceId"), credential, true)?;
    // A chat run has no files of its device to upload (KOB-11).
    if crate::access::sealed_run(ctx, &me).is_some_and(|run| run.get("level") == Some(&json!("chat"))) {
        return Err(forbidden(CHAT_NO_FILES));
    }
    let ac = access(ctx, r, &me);
    if ac.at(&ac.doc_place(&doc, None)?)?.docs < Level::Edit {
        return Err(forbidden("No edit access to that document"));
    }
    Ok((doc, me))
}

/// The one claim on a file and the name it goes by, when the member may see what holds it.
struct Attachment {
    /// The claiming row: a `docMedia` or `issueMedia` row, each in its workspace.
    claim: Doc,
    name: String,
}

/// TS: hub/convex/filesAccess.ts:47 attachmentFor
fn attachment_for(
    ctx: &Ctx,
    r: &Read,
    storage_id: &str,
    member: Option<&Doc>,
    credential: Option<&StorageCredential>,
) -> AppResult<Option<Attachment>> {
    let claims = claims_of(r, storage_id)?;
    // Ambiguous historical claims fail closed rather than widening a private file's audience.
    if claims.count != 1 {
        return Ok(None);
    }
    let member_in = |workspace_id: &str| -> AppResult<Option<Doc>> {
        let me = match member {
            Some(m) => m.clone(),
            None => file_member(ctx, r, workspace_id, credential, false)?,
        };
        Ok(Some(me).filter(|me| !removed(me) && str_of(me, "workspaceId") == workspace_id))
    };
    if let Some(a) = claims.issue_media.into_iter().next() {
        let Some(issue) = r.get(Table::Issues, str_of(&a, "issueId"))? else { return Ok(None) };
        if issue.get("workspaceId") != a.get("workspaceId") {
            return Ok(None);
        }
        let Some(me) = member_in(str_of(&issue, "workspaceId"))? else { return Ok(None) };
        if !access(ctx, r, &me).can(&Place::of(&issue), Feature::Issues, Level::View)? {
            return Ok(None);
        }
        return Ok(Some(Attachment { name: str_of(&a, "name").to_owned(), claim: a }));
    }
    if let Some(a) = claims.doc_media.into_iter().next() {
        let Some(doc) = r.get(Table::Docs, str_of(&a, "docId"))? else { return Ok(None) };
        if doc.get("workspaceId") != a.get("workspaceId") {
            return Ok(None);
        }
        let Some(me) = member_in(str_of(&doc, "workspaceId"))? else { return Ok(None) };
        let ac = access(ctx, r, &me);
        if ac.at(&ac.doc_place(&doc, None)?)?.docs < Level::View {
            return Ok(None);
        }
        return Ok(Some(Attachment { name: str_of(&a, "name").to_owned(), claim: a }));
    }
    let Some(mut a) = claims.board_media.into_iter().next() else { return Ok(None) };
    let Some(board) = r.get(Table::Boards, str_of(&a, "boardId"))?.filter(|b| !archived(b)) else { return Ok(None) };
    let Some(me) = member_in(str_of(&board, "workspaceId"))? else { return Ok(None) };
    if access(ctx, r, &me).at(&Place::of(&board))?.boards < Level::View {
        return Ok(None);
    }
    // Board media gets its workspace from the board for the reply proof.
    a.insert("workspaceId".into(), board["workspaceId"].clone());
    Ok(Some(Attachment { name: str_of(&a, "name").to_owned(), claim: a }))
}

/// A file's metadata, with a link to it, for a member who may see what holds it.
/// TS: hub/convex/filesAccess.ts:76 readFileFor
pub(crate) fn read_file_for(ctx: &Ctx, r: &Read, me: &Doc, storage_id: &str) -> AppResult<Visible<Value>> {
    let attachment = attachment_for(ctx, r, storage_id, Some(me), None)?;
    let Some(Attachment { claim, name }) = attachment else { return Err(forbidden("No access to that file")) };
    let meta = r.get(Table::Storage, storage_id)?;
    let url = match &meta {
        Some(_) => storage::get_url(ctx.app, r, storage_id, Some(&storage::context_of(ctx)))?,
        None => None,
    };
    let (Some(meta), Some(url)) = (meta, url) else { return Err(fail("not_found", "No such file")) };
    let shown = check(&viewer_for(me), claim, &in_workspace).ok_or_else(|| forbidden("No access to that file"))?;
    Ok(shown.map(|_| {
        json!({
            "storageId": storage_id,
            "url": url,
            "name": name,
            "size": meta.get("size").cloned().unwrap_or(Value::Null),
            "contentType": meta.get("contentType").and_then(Value::as_str).unwrap_or(OCTET_STREAM),
        })
    }))
}

/// The page's attachments, for a member who may read the page. TS: hub/convex/filesAccess.ts:85
/// listForMember
pub(crate) fn list_for_member(ctx: &Ctx, r: &Read, me: &Doc, doc_id: &str) -> AppResult<Visible<Vec<Value>>> {
    let doc = r.get(Table::Docs, doc_id)?;
    let Some(doc) = doc.filter(|d| d.get("workspaceId") == me.get("workspaceId") && !removed(me)) else {
        return Err(forbidden("No access to that document"));
    };
    let ac = access(ctx, r, me);
    if ac.at(&ac.doc_place(&doc, None)?)?.docs < Level::View {
        return Err(forbidden("No access to that document"));
    }
    let range = Index::get(Table::DocMedia, "by_docId")?.eq("docId", doc_id);
    let kept = |_: &Viewer, a: &Doc| !truthy(a.get("removedAt"));
    let (rows, truncated) = r.walk(&range, Order::Asc, None)?.visible_page(&viewer_for(me), &kept, 500);
    if truncated {
        return Err(fail("bad_request", "Document attachment limit exceeded"));
    }
    let files = rows
        .into_iter()
        .map(|a| read_file_for(ctx, r, me, str_of(a.get(), "storageId")))
        .collect::<AppResult<Vec<_>>>()?;
    Ok(Visible::from_rows(files).flatten())
}

/// A file name safe to keep and to send in a header: no control characters or path separators, at
/// most 240 UTF-16 units. TS: hub/convex/filesAccess.ts:95 attachmentName
pub fn attachment_name(name: &str) -> String {
    let safe: String = name
        .chars()
        .map(|c| if (c as u32) < 32 || c as u32 == 127 || c == '/' || c == '\\' { '_' } else { c })
        .collect();
    let cut = js_slice(js_trim(&safe), 240);
    if cut.is_empty() {
        "attachment".into()
    } else {
        cut.to_owned()
    }
}

/// Bytes an upload may have, and how long after it a file may still be attached.
/// TS: hub/convex/filesAccess.ts:105
const ATTACH_MAX_BYTES: f64 = 100.0 * 1024.0 * 1024.0;
const ATTACH_WITHIN_MS: f64 = 60.0 * 60_000.0;

/// Claim an upload for a page. TS: hub/convex/filesAccess.ts:99 attachFile
pub(crate) fn attach_file(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    doc_id: &str,
    storage_id: &str,
    name: &str,
) -> AppResult<Visible<Value>> {
    let doc = w.get(Table::Docs, doc_id)?;
    let Some(doc) = doc.filter(|d| !archived(d) && d.get("workspaceId") == me.get("workspaceId") && !removed(me))
    else {
        return Err(forbidden("No access to that document"));
    };
    let ac = access(ctx, w, me);
    if ac.at(&ac.doc_place(&doc, None)?)?.docs < Level::Edit {
        return Err(forbidden("No edit access to that document"));
    }
    let meta = w.get(Table::Storage, storage_id)?;
    // A missing number is NaN, which compares false, as `>` does in TypeScript.
    let number = |m: &Doc, field: &str| m.get(field).and_then(Value::as_f64).unwrap_or(f64::NAN);
    let too_big = |m: &Doc| number(m, "size") > ATTACH_MAX_BYTES;
    let too_old = |m: &Doc| now_ms() - number(m, "_creationTime") > ATTACH_WITHIN_MS;
    let Some(meta) = meta.filter(|m| !too_big(m) && !too_old(m)) else {
        return Err(fail("bad_request", "No valid recent upload"));
    };
    let claims = claims_of(w, storage_id)?;
    // The same page again gives the attachment it has, without a second claim.
    if claims.count == 1 && claims.doc_media.first().is_some_and(|c| c.get("docId") == doc.get("_id")) {
        return read_file_for(ctx, w, me, storage_id);
    }
    // Only the person who uploaded it may claim an upload, and only in its own workspace: a storage id
    // alone must not bring another workspace's file under this page's access (KOB-407). Someone else's
    // upload is answered the same whether or not it is attached somewhere (KOB-440).
    // TS: hub/convex/filesAccess.ts:109-115
    if meta.get("workspaceId") != doc.get("workspaceId") || meta.get("owner") != me.get("_id") {
        return Err(fail("bad_request", "No valid recent upload"));
    }
    if claims.count != 0 {
        return Err(forbidden("This file belongs to another attachment"));
    }
    let range = Index::get(Table::DocMedia, "by_docId")?.eq("docId", str_of(&doc, "_id"));
    if take_rows(w.walk(&range, Order::Asc, None)?, 500).len() >= 500 {
        return Err(fail("bad_request", "Document has too many attachments"));
    }
    w.insert(
        Table::DocMedia,
        fields(json!({
            "docId": doc["_id"],
            "workspaceId": me["workspaceId"],
            "storageId": storage_id,
            "createdBy": me["_id"],
            "name": attachment_name(name),
            "size": meta.get("size").cloned().unwrap_or(Value::Null),
            "contentType": meta.get("contentType").and_then(Value::as_str).unwrap_or(OCTET_STREAM),
        })),
    )?;
    w.patch(
        Table::Docs,
        str_of(&doc, "_id"),
        fields(json!({ "updatedAt": js_number(now_ms()), "updatedBy": me["_id"] })),
    )?;
    read_file_for(ctx, w, me, storage_id)
}

/// Whether the agent or connection may upload to the page: its workspace and the member it uploads
/// as. Only the server calls it. TS: hub/convex/filesAccess.ts:123 canUpload
pub(crate) fn can_upload(
    ctx: &Ctx,
    r: &Read,
    doc_id: &str,
    credential: Option<&StorageCredential>,
) -> AppResult<(String, String)> {
    let (doc, me) = upload_target(ctx, r, doc_id, credential)?;
    Ok((str_of(&doc, "workspaceId").to_owned(), str_of(&me, "_id").to_owned()))
}

/// What a download may send: the attachment's name, and the file's size and type.
#[derive(Debug, PartialEq)]
pub(crate) struct Authorized {
    pub name: String,
    pub size: Value,
    pub content_type: String,
}

/// Only the download route carries a signed caller into this read. It does not mint a new URL.
/// TS: hub/convex/filesAccess.ts:129 authorize
pub(crate) fn authorize(
    ctx: &Ctx,
    r: &Read,
    storage_id: &str,
    credential: Option<&StorageCredential>,
) -> AppResult<Option<Authorized>> {
    let Some(attachment) = attachment_for(ctx, r, storage_id, None, credential)? else { return Ok(None) };
    let Some(meta) = r.get(Table::Storage, storage_id)? else { return Ok(None) };
    Ok(Some(Authorized {
        name: attachment.name,
        size: meta.get("size").cloned().unwrap_or(Value::Null),
        content_type: meta.get("contentType").and_then(Value::as_str).unwrap_or(OCTET_STREAM).to_owned(),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StorageArgs {
    storage_id: String,
}

/// TS: hub/convex/filesAccess.ts:140 read
fn read(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let StorageArgs { storage_id } = args(a)?;
    id_arg(&storage_id, Table::Storage, "storageId")?;
    let claims = claims_of(r, &storage_id)?;
    let board = match claims.board_media.first() {
        Some(a) => r.get(Table::Boards, str_of(a, "boardId"))?,
        None => None,
    };
    let workspace_id = claims
        .doc_media
        .first()
        .and_then(|a| a.get("workspaceId"))
        .or_else(|| claims.issue_media.first().and_then(|a| a.get("workspaceId")))
        .or_else(|| board.as_ref().and_then(|b| b.get("workspaceId")))
        .and_then(Value::as_str)
        .filter(|w| !w.is_empty());
    let Some(workspace_id) = workspace_id else { return Ok(Visible::empty()) };
    let Some(me) = member_of(ctx, r, workspace_id)? else { return Ok(Visible::empty()) };
    if attachment_for(ctx, r, &storage_id, Some(&me), None)?.is_none() {
        return Ok(Visible::empty());
    }
    read_file_for(ctx, r, &me, &storage_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocArgs {
    doc_id: String,
}

/// TS: hub/convex/filesAccess.ts:154 list
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let DocArgs { doc_id } = args(a)?;
    id_arg(&doc_id, Table::Docs, "docId")?;
    let me = match r.get(Table::Docs, &doc_id)? {
        Some(doc) => member_of(ctx, r, str_of(&doc, "workspaceId"))?,
        None => None,
    };
    let Some(me) = me else { return Ok(Visible::empty().map(|_: Value| json!([]))) };
    Ok(list_for_member(ctx, r, &me, &doc_id)?.map(Value::Array))
}

/// Whether a page's saved content points at a file: an image, file block or link to it.
/// TS: hub/convex/filesAccess.ts:160 contentUses
fn content_uses(doc: &Doc, storage_id: &str) -> bool {
    shows(doc.get("markdown"), doc.get("blocks"), storage_id)
}

/// `markdown + JSON.stringify(blocks)` holds a link to the file. The text is only searched for a
/// link, which no key order or JSON escaping changes; a %XX escape is read as its character.
/// TS: hub/convex/filesAccess.ts:164 shows
fn shows(markdown: Option<&Value>, blocks: Option<&Value>, storage_id: &str) -> bool {
    let mut text = match markdown {
        Some(Value::String(s)) => s.clone(),
        // `doc.markdown + ...` with no markdown starts "undefined"; a revision's `?? ''` starts empty.
        _ => String::new(),
    };
    if truthy(blocks) {
        text.push_str(&blocks.map(Value::to_string).unwrap_or_default());
    }
    let text = unescaped(&text);
    text.contains(&format!("atlas://file/{storage_id}")) || text.contains(&format!("storageId={storage_id}"))
}

/// Text with each %XX escape of an ASCII character read as that character, as a browser reads a
/// link's query: `storageId=%6b...` names the same file as `storageId=k...` (KOB-406).
/// TS: hub/convex/filesAccess.ts:173 unescaped
fn unescaped(text: &str) -> String {
    let bytes = text.as_bytes();
    let hex = |b: u8| (b as char).to_digit(16);
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if let (b'%', Some(&high), Some(&low)) = (bytes[at], bytes.get(at + 1), bytes.get(at + 2)) {
            if let (Some(high @ 0..=7), Some(low)) = (hex(high), hex(low)) {
                out.push((high * 16 + low) as u8);
                at += 3;
                continue;
            }
        }
        out.push(bytes[at]);
        at += 1;
    }
    // Only ASCII bytes were put in for whole escapes, so the text is still UTF-8.
    String::from_utf8(out).unwrap_or_else(|_| text.to_owned())
}

/// Past this many, a page's revisions are not read: the file is kept rather than risk breaking one.
/// TS: hub/convex/filesAccess.ts:177
const REVISIONS_CHECKED: u32 = 2000;

/// Whether a kept revision of the page shows the file, so restoring or reading it still needs it.
/// TS: hub/convex/filesAccess.ts:182 revisionUses
fn revision_uses(r: &Read, doc_id: &str, storage_id: &str) -> AppResult<bool> {
    let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", doc_id);
    let read = Cell::new(0);
    // The first revision that shows the file, or the one at the cap: either keeps it.
    let keeps = |_: &Viewer, rev: &Doc| {
        shows(rev.get("markdown"), rev.get("blocks"), storage_id) || {
            read.set(read.get() + 1);
            read.get() >= REVISIONS_CHECKED
        }
    };
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    Ok(!r.walk(&range, Order::Asc, None)?.visible_take(&anyone, &keeps, 1).is_empty())
}

/// Past this many pages and revisions of other pages read, a file is kept rather than risk one not
/// read. TS: hub/convex/filesAccess.ts:179
const OTHER_PAGES_CHECKED: u32 = 2000;

/// Whether another page in the workspace, a kept revision of one, or typing on one not yet
/// recorded, shows the file. Such a page reads it through this page's claim, so the claim and the
/// bytes must stay (KOB-406).
/// TS: hub/convex/filesAccess.ts:196 elsewhereUses
fn elsewhere_uses(r: &Read, doc: &Doc, storage_id: &str) -> AppResult<bool> {
    let read = Cell::new(0);
    // Each page and revision read counts; at the cap the file is kept.
    let at_cap = || {
        read.set(read.get() + 1);
        read.get() >= OTHER_PAGES_CHECKED
    };
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let revisions_show = |doc_id: &str| -> AppResult<bool> {
        // Typing there not yet in its row may show the file: keep it rather than read the steps.
        let typing = Index::get(Table::DocEdits, "by_docId")?.eq("docId", doc_id);
        if !take_rows(r.walk(&typing, Order::Asc, None)?, 1).is_empty() {
            return Ok(true);
        }
        let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", doc_id);
        let keeps = |_: &Viewer, rev: &Doc| shows(rev.get("markdown"), rev.get("blocks"), storage_id) || at_cap();
        Ok(!r.walk(&range, Order::Asc, None)?.visible_take(&anyone, &keeps, 1).is_empty())
    };
    let failed = RefCell::new(None);
    let keeps = |_: &Viewer, other: &Doc| {
        if other.get("_id") == doc.get("_id") {
            return false;
        }
        if content_uses(other, storage_id) || at_cap() {
            return true;
        }
        revisions_show(str_of(other, "_id")).unwrap_or_else(|e| {
            // Stop at once: the error is the answer.
            *failed.borrow_mut() = Some(e);
            true
        })
    };
    let range = Index::get(Table::Docs, "by_workspaceId")?.eq("workspaceId", str_of(doc, "workspaceId"));
    let found = !r.walk(&range, Order::Asc, None)?.visible_take(&anyone, &keeps, 1).is_empty();
    match failed.into_inner() {
        Some(e) => Err(e),
        None => Ok(found),
    }
}

/// The files content points at: an image, file block or link to one, as
/// `/atlas:\/\/file\/([A-Za-z0-9_-]+)/g` and `/storageId=([A-Za-z0-9_-]+)/g` each find them in
/// `JSON.stringify(blocks)` with its escapes read. TS: hub/convex/filesAccess.ts:213 fileIdsIn
fn file_ids_in(blocks: &[Value]) -> BTreeSet<String> {
    let text = unescaped(&serde_json::to_string(blocks).unwrap_or_default());
    let id_char = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    let mut ids = BTreeSet::new();
    for prefix in ["atlas://file/", "storageId="] {
        for (at, _) in text.match_indices(prefix) {
            let rest = &text[at + prefix.len()..];
            let id = &rest[..rest.find(|c| !id_char(c)).unwrap_or(rest.len())];
            if !id.is_empty() {
                ids.insert(id.to_owned());
            }
        }
    }
    ids
}

/// A page shows only files attached to it (KOB-406). A file another page claims is read through
/// that page's access and goes when it is taken off there, so content that newly shows one is
/// refused: upload the file to this page instead. A file the page already showed keeps its place,
/// so older pages stay editable. TS: hub/convex/filesAccess.ts:227 checkFileLinks
pub(crate) fn check_file_links(r: &Read, doc_id: &str, blocks: &[Value], previous: &[Value]) -> AppResult<()> {
    let old = file_ids_in(previous);
    for id in file_ids_in(blocks) {
        // An id of another table names no file (`normalizeId`).
        if old.contains(&id) || !is_id_of(&id, Table::Storage) {
            continue;
        }
        let range = Index::get(Table::DocMedia, "by_storageId")?.eq("storageId", id.as_str());
        if take_rows(r.walk(&range, Order::Asc, None)?, 2).iter().any(|c| str_of(c, "docId") != doc_id) {
            return Err(forbidden("That file is attached to another page. Upload it to this page instead."));
        }
    }
    Ok(())
}

/// Takes a file off a page. A file the page still shows is kept: remove it from the page first. A
/// file an older revision or another page shows leaves the attachment list but stays readable, so
/// that revision still opens and restores whole and that page still shows it. Otherwise its bytes
/// are deleted. TS: hub/convex/filesAccess.ts:243 detachFile
pub(crate) fn detach_file(ctx: &Ctx, w: &Write, me: &Doc, doc_id: &str, storage_id: &str) -> AppResult<Value> {
    let doc = w.get(Table::Docs, doc_id)?;
    let Some(doc) = doc.filter(|d| !archived(d) && d.get("workspaceId") == me.get("workspaceId") && !removed(me))
    else {
        return Err(forbidden("No access to that document"));
    };
    let ac = access(ctx, w, me);
    if ac.at(&ac.doc_place(&doc, None)?)?.docs < Level::Edit {
        return Err(forbidden("No edit access to that document"));
    }
    // Typing not yet in the page row may show the file: record it first, as every guard does.
    let doc = match settle_edits(ctx, w, str_of(&doc, "_id"))? {
        Some(_) => w.get(Table::Docs, str_of(&doc, "_id"))?.unwrap_or(doc),
        None => doc,
    };
    let range = Index::get(Table::DocMedia, "by_storageId")?.eq("storageId", storage_id);
    let claims = take_rows(w.walk(&range, Order::Asc, None)?, 2);
    let claim = claims.iter().find(|c| c.get("docId") == doc.get("_id"));
    let Some(claim) = claim.filter(|c| !truthy(c.get("removedAt"))) else {
        return Err(fail("not_found", "That file is not attached to this page"));
    };
    if content_uses(&doc, storage_id) {
        return Err(fail("conflict", "The page still shows this file. Remove it from the page first."));
    }
    let row = match doc.get("databaseRowId").and_then(Value::as_str) {
        Some(row_id) => w.get(Table::DatabaseRows, row_id)?,
        None => None,
    };
    if let Some(row) = row.filter(|row| row.get("pageId") == doc.get("_id")) {
        let database = w.get(Table::Databases, str_of(&row, "databaseId"))?;
        let listed = database
            .as_ref()
            .and_then(|db| db.get("properties"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("files"))
            .filter_map(|p| row.get("values")?.get(p.get("id")?.as_str()?)?.as_array())
            .any(|files| files.iter().any(|file| file.as_str() == Some(storage_id)));
        if listed {
            return Err(fail(
                "bad_request",
                "A Files property of this row still lists that file. Remove it there first.",
            ));
        }
    }
    let touched = || fields(json!({ "updatedAt": js_number(now_ms()), "updatedBy": me["_id"] }));
    if revision_uses(w, str_of(&doc, "_id"), storage_id)? || elsewhere_uses(w, &doc, storage_id)? {
        w.patch(Table::DocMedia, str_of(claim, "_id"), fields(json!({ "removedAt": js_number(now_ms()) })))?;
        w.patch(Table::Docs, str_of(&doc, "_id"), touched())?;
        return Ok(Value::Null);
    }
    w.delete(Table::DocMedia, str_of(claim, "_id"))?;
    // The claim was the only way to read the file, so its bytes go too.
    if claims.len() == 1 {
        if let Some(meta) = w.get(Table::Storage, storage_id)? {
            let shared = super::doc_content::active_sync_manifest(w)?;
            let retain = shared.is_some_and(|manifest| {
                let workspace = manifest.workspace.id();
                str_of(&doc, "workspaceId") == workspace
                    || meta.get("workspaceId").and_then(Value::as_str).is_none_or(|owner| owner == workspace)
            });
            if !retain {
                storage::delete(w, storage_id)?;
            }
        }
    }
    w.patch(Table::Docs, str_of(&doc, "_id"), touched())?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocFileArgs {
    doc_id: String,
    storage_id: String,
}

/// TS: hub/convex/filesAccess.ts:277 detach
fn detach(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DocFileArgs { doc_id, storage_id } = args(a)?;
    id_arg(&doc_id, Table::Docs, "docId")?;
    id_arg(&storage_id, Table::Storage, "storageId")?;
    let (_, me) = upload_target(ctx, w, &doc_id, None)?;
    detach_file(ctx, w, &me, &doc_id, &storage_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachArgs {
    doc_id: String,
    storage_id: String,
    name: String,
}

/// TS: hub/convex/filesAccess.ts:282 attach
fn attach(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let AttachArgs { doc_id, storage_id, name } = args(a)?;
    id_arg(&doc_id, Table::Docs, "docId")?;
    id_arg(&storage_id, Table::Storage, "storageId")?;
    let (_, me) = upload_target(ctx, w, &doc_id, None)?;
    Ok(attach_file(ctx, w, &me, &doc_id, &storage_id, &name)?.into_inner())
}

/// TS: hub/convex/filesAccess.ts:288 copy
fn copy(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DocFileArgs { doc_id, storage_id } = args(a)?;
    id_arg(&doc_id, Table::Docs, "docId")?;
    id_arg(&storage_id, Table::Storage, "storageId")?;
    let copied = copy_attachments(ctx, w, &doc_id, &[storage_id])?;
    Ok(json!(copied[0]))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CopyBatchArgs {
    doc_id: String,
    storage_ids: Vec<String>,
}

/// TS: hub/convex/filesAccess.ts:293 copyBatch
fn copy_batch(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CopyBatchArgs { doc_id, storage_ids } = args(a)?;
    id_arg(&doc_id, Table::Docs, "docId")?;
    for storage_id in &storage_ids {
        id_arg(storage_id, Table::Storage, "storageIds")?;
    }
    const MAX_PASTED_FILES: usize = 20; // TS: hub/shared/fileCopy.ts:1
    if storage_ids.is_empty() || storage_ids.len() > MAX_PASTED_FILES {
        return Err(fail("bad_request", format!("Paste between 1 and {MAX_PASTED_FILES} attachments at a time")));
    }
    Ok(json!(copy_attachments(ctx, w, &doc_id, &storage_ids)?))
}

/// TS: hub/convex/filesAccess.ts:301 copyAttachments
fn copy_attachments(ctx: &Ctx, w: &Write, doc_id: &str, storage_ids: &[String]) -> AppResult<Vec<String>> {
    let (_, me) = upload_target(ctx, w, doc_id, None)?;
    let mut sources = Vec::new();
    let mut seen = HashSet::new();
    for storage_id in storage_ids.iter().filter(|id| seen.insert(*id)) {
        let source = read_file_for(ctx, w, &me, storage_id)?.into_inner();
        let claims = claims_of(w, storage_id)?;
        if claims.doc_media.first().is_some_and(|claim| str_of(claim, "docId") == doc_id) {
            continue;
        }
        if source["size"].as_f64().unwrap_or(f64::NAN) > ATTACH_MAX_BYTES {
            return Err(fail("bad_request", "No valid recent upload"));
        }
        sources.push((storage_id.as_str(), source));
    }
    if sources.is_empty() {
        return Ok(storage_ids.to_vec());
    }
    let range = Index::get(Table::DocMedia, "by_docId")?.eq("docId", doc_id);
    let existing = take_rows(w.walk(&range, Order::Asc, None)?, 500);
    if existing.len() + sources.len() > 500 {
        return Err(fail("bad_request", "Document has too many attachments"));
    }
    let ids: Vec<_> = sources.iter().map(|(id, _)| *id).collect();
    let copied = storage::copy_stored_files(
        w,
        ctx.app,
        &ids,
        str_of(&me, "workspaceId"),
        str_of(&me, "_id"),
        storage::Limits::default(),
    )
    .map_err(crate::rpc::app_error)?;
    let mut copies = HashMap::new();
    for ((source_id, source), storage_id) in sources.into_iter().zip(copied) {
        attach_file(ctx, w, &me, doc_id, &storage_id, source["name"].as_str().unwrap_or_default())?;
        copies.insert(source_id, storage_id);
    }
    Ok(storage_ids.iter().map(|id| copies.get(id.as_str()).unwrap_or(id).clone()).collect())
}

#[cfg(test)]
mod tests;
