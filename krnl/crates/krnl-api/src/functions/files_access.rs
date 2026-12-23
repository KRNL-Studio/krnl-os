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
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use url::Url;

use super::agent_api::read_agent_member;
use super::args::{args, id_arg};
use super::js::{js_number, js_slice, js_trim, truthy};
use super::mcp_oauth::{agent_grant_live, principal_for};
use super::prosemirror::{settle_edits, take_rows};
use super::run_policy::CHAT_NO_FILES;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, in_workspace, is_admin, member_of, parties_of, viewer_for, Access, Feature, Folders, Level, Place,
    REVOKED_CONNECTION,
};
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

/// Every table whose live rows claim a stored file: the media tables, and the core's own claims, which no export
/// from today's backend holds: a chat message on a file it carries, and a theme on the picture under it. A theme's
/// picture is read through appearance/pictures.rs alone, so nothing here answers for one.
pub const CLAIM_TABLES: [&str; 5] = ["docMedia", "boardMedia", "issueMedia", "messageMedia", "themePictures"];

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
    pub message_media: Vec<Doc>,
    pub count: usize,
}

/// TS: hub/convex/lib/media.ts:12 claimsOf, with the core's own chat claims.
pub(crate) fn claims_of(r: &Read, storage_id: &str) -> AppResult<Claims> {
    let [doc_media, board_media, issue_media, message_media, themes] =
        CLAIM_TABLES.map(|name| -> AppResult<Vec<Doc>> {
            // A table the core does not have yet holds no row here.
            let Some(table) = Table::ALL.into_iter().find(|t| t.name() == name) else { return Ok(Vec::new()) };
            let range = Index::get(table, "by_storageId")?.eq("storageId", storage_id);
            Ok(take_rows(r.walk(&range, Order::Asc, None)?, 2))
        });
    let (doc_media, board_media, issue_media, message_media) = (doc_media?, board_media?, issue_media?, message_media?);
    let count = doc_media.len() + board_media.len() + issue_media.len() + message_media.len() + themes?.len();
    Ok(Claims { doc_media, board_media, issue_media, message_media, count })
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
    if r.get(Table::Storage, storage_id)?.is_none_or(|row| storage::ambiguous_claims(&row)) {
        return Ok(None);
    }
    let member_in = |workspace_id: &str| -> AppResult<Option<Doc>> {
        let me = match member {
            Some(m) => m.clone(),
            None => file_member(ctx, r, workspace_id, credential, false)?,
        };
        Ok(Some(me).filter(|me| !removed(me) && str_of(me, "workspaceId") == workspace_id))
    };
    // A file a chat message carries is read by whoever may read the message: its channel's readers.
    if let Some(a) = claims.message_media.into_iter().next() {
        let Some(message) = r.place(Table::Messages, str_of(&a, "messageId"))? else { return Ok(None) };
        if message.get("workspaceId") != a.get("workspaceId") || super::chat::is_deleted(&message) {
            return Ok(None);
        }
        let Some(channel) = r.place(Table::Channels, str_of(&message, "channelId"))? else { return Ok(None) };
        if channel.get("workspaceId") != message.get("workspaceId") {
            return Ok(None);
        }
        let Some(me) = member_in(str_of(&channel, "workspaceId"))? else { return Ok(None) };
        if !access(ctx, r, &me).can(&Place::of(&channel), Feature::Chat, Level::View)? {
            return Ok(None);
        }
        return Ok(Some(Attachment { name: str_of(&a, "name").to_owned(), claim: a }));
    }
    if let Some(a) = claims.issue_media.into_iter().next() {
        let Some(issue) = r.place(Table::Issues, str_of(&a, "issueId"))? else { return Ok(None) };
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
        let place = match a.get("retainedPlace").and_then(Value::as_object) {
            Some(place) => Place::of(place),
            None => ac.doc_place(&doc, None)?,
        };
        if ac.at(&place)?.docs < Level::View {
            return Ok(None);
        }
        if let Some(named) = a.get("retainedPlace").and_then(|p| p.get("restrictedTo")).and_then(Value::as_array) {
            let mut parties = parties_of(ctx, r, &me)?;
            parties.push(Some(me));
            if parties
                .iter()
                .any(|m| m.as_ref().is_none_or(|m| !is_admin(m) && !m.get("_id").is_some_and(|id| named.contains(id))))
            {
                return Ok(None);
            }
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
pub(crate) const ATTACH_MAX_BYTES: f64 = 100.0 * 1024.0 * 1024.0;
pub(crate) const ATTACH_WITHIN_MS: f64 = 60.0 * 60_000.0;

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
    let active = |_: &Viewer, a: &Doc| !truthy(a.get("removedAt"));
    if w.walk(&range, Order::Asc, None)?.visible_take(&viewer_for(me), &active, 500).len() >= 500 {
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

/// TS: hub/convex/filesAccess.ts:139 read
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
        .or_else(|| claims.message_media.first().and_then(|a| a.get("workspaceId")))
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

/// TS: hub/convex/filesAccess.ts:153 list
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

fn may_contain_file_link(markdown: &str) -> bool {
    markdown.contains("atlas://file/")
        || markdown.contains("storageId")
        || markdown.bytes().any(|b| matches!(b, b'%' | b'&' | b'\\' | b'\t' | b'\r' | b'\n'))
}

/// Whether a page's saved content points at a file: an image, file block or link to it.
/// TS: hub/convex/filesAccess.ts:164-176 contentUses and shows
fn content_uses(doc: &Doc, storage_id: &str, origin: Option<&Url>) -> AppResult<bool> {
    let mut matches = |id: String| id == storage_id;
    if doc.get("blocks").is_some_and(|blocks| visit_file_references(blocks, origin, &mut matches)) {
        return Ok(true);
    }
    // Plain text without URL markers, escapes or URL whitespace cannot carry a file destination.
    if let Some(markdown) = doc.get("markdown").and_then(Value::as_str).filter(|m| may_contain_file_link(m)) {
        let blocks = krnl_docs::blocknote::markdown_to_blocks(markdown)?;
        return Ok(blocks.iter().any(|b| visit_file_references(b, origin, &mut matches)));
    }
    Ok(false)
}

/// TS: hub/convex/filesAccess.ts:183,197,340 revisionUses, elsewhereUses and retainPageFile.
fn first_using_file(r: &Read, range: &IndexRange, uses: impl Fn(&Doc) -> AppResult<bool>) -> AppResult<Option<Doc>> {
    let failed = RefCell::new(None);
    let keeps = |_: &Viewer, doc: &Doc| {
        uses(doc).unwrap_or_else(|e| {
            *failed.borrow_mut() = Some(e);
            true
        })
    };
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let first = r.walk(range, Order::Asc, None)?.visible_take(&anyone, &keeps, 1).into_iter().next();
    match failed.into_inner() {
        Some(e) => Err(e),
        None => Ok(first.map(Visible::into_inner)),
    }
}

/// Past this many, a page's revisions are not read: the file is kept rather than risk breaking one.
const REVISIONS_CHECKED: usize = 2000;
const OTHER_PAGES_CHECKED: usize = 2000;

/// TS: hub/convex/filesAccess.ts:183 revisionUses
fn scan_limit_reached(remaining: &Cell<usize>) -> bool {
    remaining.set(remaining.get().saturating_sub(1));
    remaining.get() == 0
}

fn revision_uses(
    r: &Read,
    doc: &Doc,
    storage_id: &str,
    origin: Option<&Url>,
    remaining: Option<&Cell<usize>>,
    same_workspace: bool,
) -> AppResult<bool> {
    let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", str_of(doc, "_id"));
    Ok(first_using_file(r, &range, |rev| {
        if same_workspace
            && (rev.get("workspaceId") != doc.get("workspaceId")
                || (rev.get("blocks").and_then(Value::as_array).is_none_or(|blocks| blocks.is_empty())
                    && !may_contain_file_link(str_of(rev, "markdown"))))
        {
            return Ok(false);
        }
        if content_uses(rev, storage_id, origin)? {
            return Ok(true);
        }
        Ok(remaining.is_some_and(scan_limit_reached))
    })?
    .is_some())
}

/// TS: hub/convex/filesAccess.ts:197 elsewhereUses
fn elsewhere_uses(r: &Read, doc: &Doc, storage_id: &str, origin: &Url) -> AppResult<bool> {
    let remaining = Cell::new(OTHER_PAGES_CHECKED);
    let range = Index::get(Table::Docs, "by_workspaceId")?.eq("workspaceId", str_of(doc, "workspaceId"));
    Ok(first_using_file(r, &range, |other| {
        if other.get("_id") == doc.get("_id") {
            return Ok(false);
        }
        Ok(scan_limit_reached(&remaining) || existing_page_use(r, other, storage_id, Some(origin), Some(&remaining))?)
    })?
    .is_some())
}

/// TS: hub/convex/filesAccess.ts:285 visitFileReferences. The visitor can stop at its first match.
fn visit_file_references(node: &Value, origin: Option<&Url>, visit: &mut impl FnMut(String) -> bool) -> bool {
    match node {
        Value::Array(items) => items.iter().any(|item| visit_file_references(item, origin, visit)),
        Value::Object(row) => row.iter().any(|(key, child)| {
            if let Some(url) = child.as_str().filter(|_| matches!(key.as_str(), "url" | "href")) {
                file_reference(url, origin).is_some_and(&mut *visit)
            } else {
                visit_file_references(child, origin, visit)
            }
        }),
        _ => false,
    }
}

/// TS: hub/convex/filesAccess.ts:208 fileIdsIn
fn file_ids_in(blocks: &[Value], origin: &Url) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    for block in blocks {
        visit_file_references(block, Some(origin), &mut |id| {
            ids.insert(id);
            false
        });
    }
    ids
}

/// TS: hub/convex/filesAccess.ts:270 fileReference
fn file_reference(url: &str, origin: Option<&Url>) -> Option<String> {
    let is_id = |id: &str| !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'));
    if let Some(id) = url.strip_prefix("atlas://file/").filter(|id| is_id(id)) {
        return Some(id.to_owned());
    }
    let origin = origin?;
    // A relative link (`/api/storage/...`, what a hosted core with no public origin makes) is this
    // core's own, whatever origin it is read against.
    let parsed = origin.join(url).ok()?;
    // This core's own origin (its public origin, `storage::file_origin`), and both loopback hostnames,
    // which the native loopback server answers on its bound port.
    let own = parsed.origin() == origin.origin();
    let loopback = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1"))
        && parsed.scheme() == origin.scheme()
        && parsed.port_or_known_default() == origin.port_or_known_default();
    if !(own || loopback) || !parsed.path().starts_with("/api/storage/") {
        return None;
    }
    parsed.query_pairs().find(|(key, _)| key == "storageId").and_then(|(_, id)| is_id(&id).then(|| id.into_owned()))
}

/// TS: hub/convex/filesAccess.ts:285 visitFileReferences
pub(crate) fn rewrite_file_references(node: &mut Value, origin: &Url, replace: &impl Fn(&str) -> Option<String>) {
    match node {
        Value::Array(items) => items.iter_mut().for_each(|item| rewrite_file_references(item, origin, replace)),
        Value::Object(row) => {
            for (key, child) in row {
                if let Some(url) = child.as_str().filter(|_| matches!(key.as_str(), "url" | "href")) {
                    if let Some(copy) = file_reference(url, Some(origin)).as_deref().and_then(replace) {
                        *child = Value::String(copy);
                    }
                } else {
                    rewrite_file_references(child, origin, replace);
                }
            }
        }
        _ => {}
    }
}

/// A page shows only files attached to it (KOB-406). A file another page claims is read through
/// that page's access and goes when it is taken off there, so content that newly shows one is
/// refused: upload the file to this page instead. A file the page already showed keeps its place,
/// so older pages stay editable. TS: hub/convex/filesAccess.ts:223 checkFileLinks
pub(crate) fn check_file_links(
    ctx: &Ctx,
    r: &Read,
    doc_id: &str,
    blocks: &[Value],
    previous: &[Value],
) -> AppResult<()> {
    let origin = storage::file_origin(ctx.app);
    let old = file_ids_in(previous, &origin);
    for id in file_ids_in(blocks, &origin) {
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
/// are deleted. TS: hub/convex/filesAccess.ts:239 detachFile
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
    let claims = claims_of(w, storage_id)?;
    let claim = claims.doc_media.iter().find(|c| c.get("docId") == doc.get("_id"));
    let Some(claim) = claim.filter(|c| !truthy(c.get("removedAt"))) else {
        return Err(fail("not_found", "That file is not attached to this page"));
    };
    let origin = storage::file_origin(ctx.app);
    if content_uses(&doc, storage_id, Some(&origin))? {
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
    if revision_uses(w, &doc, storage_id, Some(&origin), Some(&Cell::new(REVISIONS_CHECKED)), false)?
        || elsewhere_uses(w, &doc, storage_id, &origin)?
    {
        w.patch(Table::DocMedia, str_of(claim, "_id"), fields(json!({ "removedAt": js_number(now_ms()) })))?;
        w.patch(Table::Docs, str_of(&doc, "_id"), touched())?;
        return Ok(Value::Null);
    }
    if claims.count > 1 {
        storage::block_ambiguous_file(w, storage_id)?;
    }
    w.delete(Table::DocMedia, str_of(claim, "_id"))?;
    // The claim was the only way to read the file, so its bytes go too.
    if claims.count == 1 {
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

/// TS: hub/convex/filesAccess.ts:263 detach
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

/// TS: hub/convex/filesAccess.ts:268 attach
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
    let existing = crate::access::take(w.walk(&range, Order::Asc, None)?, 500, |a| !truthy(a.get("removedAt")));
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

/// TS: hub/convex/filesAccess.ts:309 rebaseRetainedFiles
pub(crate) fn rebase_retained_files(w: &Write, folder: &Doc, all: &Folders) -> AppResult<()> {
    let folder_id = str_of(folder, "_id");
    let restriction = folder.get("restrictedTo").and_then(Value::as_array);
    let mut affected = BTreeSet::new();
    let rebase = |mut place: Doc, id: &str| {
        if id == folder_id {
            match folder.get("parentId") {
                Some(parent) => {
                    place.insert("folderId".into(), parent.clone());
                }
                None => {
                    place.remove("folderId");
                }
            }
        }
        if let Some(named) = restriction {
            let retained = place.entry("restrictedTo").or_insert_with(|| json!(named));
            if let Some(previous) = retained.as_array_mut() {
                previous.retain(|id| named.contains(id));
            }
        }
        place
    };
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    for id in all.ids() {
        if id != folder_id {
            if restriction.is_none() {
                continue;
            }
            let mut ancestor = all.get(id).and_then(|f| f.get("parentId")).and_then(Value::as_str);
            for _ in 0..32 {
                if ancestor.is_none() || ancestor == Some(folder_id) {
                    break;
                }
                ancestor = ancestor.and_then(|id| all.get(id)).and_then(|f| f.get("parentId")).and_then(Value::as_str);
            }
            if ancestor != Some(folder_id) {
                continue;
            }
        }
        affected.insert(id);
        let range = Index::get(Table::DocMedia, "by_retained_folder")?
            .eq("workspaceId", str_of(folder, "workspaceId"))
            .eq("retainedPlace.folderId", id);
        for claim in w.walk(&range, Order::Asc, None)?.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX) {
            let claim = claim.get();
            let Some(place) = claim.get("retainedPlace").and_then(Value::as_object).cloned() else { continue };
            w.patch(Table::DocMedia, str_of(claim, "_id"), fields(json!({ "retainedPlace": rebase(place, id) })))?;
        }
    }
    let range = Index::get(Table::Deletions, "by_workspaceId")?.eq("workspaceId", str_of(folder, "workspaceId"));
    let affected_log = |_: &Viewer, log: &Doc| {
        log.get("rowPlace")
            .and_then(|p| p.get("folderId"))
            .and_then(Value::as_str)
            .is_some_and(|id| affected.contains(id))
    };
    for log in w.walk(&range, Order::Asc, None)?.visible_take(&anyone, &affected_log, usize::MAX) {
        let log = log.get();
        let Some(place) = log.get("rowPlace").and_then(Value::as_object).cloned() else { continue };
        let id = str_of(&place, "folderId").to_owned();
        w.patch(Table::Deletions, str_of(log, "_id"), fields(json!({ "rowPlace": rebase(place, &id) })))?;
    }
    Ok(())
}

/// TS: hub/convex/filesAccess.ts:327 claimPlace
fn claim_place(r: &Read, claim: &Doc, doc: &Doc) -> AppResult<Option<Place>> {
    if claim.get("workspaceId") != doc.get("workspaceId") {
        return Ok(None);
    }
    if let Some(place) = claim.get("retainedPlace").and_then(Value::as_object) {
        return Ok(Some(Place::of(place)));
    }
    match Access::resolve_doc_place(r, doc, None) {
        Ok(place) => Ok(Some(place)),
        Err(AppError::App { code: "not_found", .. }) => Ok(None),
        Err(err) => Err(err),
    }
}

/// Move the sole claim to a page that already refers to it, keeping its original access scope.
/// TS: hub/convex/filesAccess.ts:340 retainPageFile
pub(crate) fn retain_page_file(
    w: &Write,
    claim: &Doc,
    purging: impl Fn(Table, &str) -> bool,
    row_place: Option<&Doc>,
    origin: Option<&Url>,
) -> AppResult<bool> {
    let storage_id = str_of(claim, "storageId");
    if claims_of(w, storage_id)?.count != 1 || w.get(Table::Storage, storage_id)?.is_none() {
        return Ok(false);
    }
    let Some(patch) = retained_page_claim(w, claim, purging, row_place, origin)? else { return Ok(false) };
    w.patch(Table::DocMedia, str_of(claim, "_id"), patch)?;
    Ok(true)
}

/// Compute the same retention patch for a live or kept claim, after its caller checks ownership.
pub(super) fn retained_page_claim(
    w: &Write,
    claim: &Doc,
    purging: impl Fn(Table, &str) -> bool,
    row_place: Option<&Doc>,
    origin: Option<&Url>,
) -> AppResult<Option<Doc>> {
    let workspace_id = str_of(claim, "workspaceId");
    let doc_id = str_of(claim, "docId");
    let storage_id = str_of(claim, "storageId");
    if purging(Table::Workspaces, workspace_id) {
        return Ok(None);
    }
    let Some(source) = w.get(Table::Docs, doc_id)? else { return Ok(None) };
    if source.get("workspaceId") != claim.get("workspaceId") {
        return Ok(None);
    }
    let retained = claim.get("retainedPlace").and_then(Value::as_object).cloned();
    let saved_scope = row_place.filter(|scope| scope.get("projectId") == source.get("projectId"));
    let retained_place = if let Some(retained) = retained {
        retained
    } else if let Some(scope) = saved_scope {
        let mut scope = scope.clone();
        scope.remove("docId");
        scope
    } else {
        let Some(place) = claim_place(w, claim, &source)? else { return Ok(None) };
        let mut out = Doc::new();
        out.extend(place.project_id.map(|id| ("projectId".into(), Value::String(id))));
        out.extend(place.folder_id.map(|id| ("folderId".into(), Value::String(id))));
        out
    };
    if let Some(project_id) = retained_place.get("projectId").and_then(Value::as_str) {
        if purging(Table::Projects, project_id)
            || w.get(Table::Projects, project_id)?.is_none_or(|project| {
                str_of(&project, "workspaceId") != workspace_id || truthy(project.get("deletingAt"))
            })
        {
            return Ok(None);
        }
    }
    let range = Index::get(Table::Docs, "by_workspaceId")?.eq("workspaceId", workspace_id);
    let Some(other) = first_using_file(w, &range, |other| {
        let other_id = str_of(other, "_id");
        if other_id == doc_id || purging(Table::Docs, other_id) {
            return Ok(false);
        }
        existing_page_use(w, other, storage_id, origin, None)
    })?
    else {
        return Ok(None);
    };
    Ok(Some(fields(json!({
        "docId": str_of(&other, "_id"),
        "removedAt": claim.get("removedAt").filter(|at| !at.is_null()).cloned().unwrap_or_else(|| js_number(now_ms())),
        "retainedPlace": retained_place,
    }))))
}

/// TS: hub/convex/filesAccess.ts:356 existingPageUse
fn existing_page_use(
    r: &Read,
    doc: &Doc,
    storage_id: &str,
    origin: Option<&Url>,
    remaining: Option<&Cell<usize>>,
) -> AppResult<bool> {
    if content_uses(doc, storage_id, origin)? {
        return Ok(true);
    }
    let doc_id = str_of(doc, "_id");
    let typing = Index::get(Table::DocEdits, "by_docId")?.eq("docId", doc_id);
    if !take_rows(r.walk(&typing, Order::Asc, None)?, 1).is_empty() {
        let live = super::prosemirror::live_document(r, doc_id)?;
        let blocks = krnl_docs::document::document_blocks(&live.doc)?;
        if blocks.iter().any(|block| visit_file_references(block, origin, &mut |id| id == storage_id)) {
            return Ok(true);
        }
    }
    revision_uses(r, doc, storage_id, origin, remaining, true)
}

/// TS: hub/convex/filesAccess.ts:370 claimedFileWorkspace
pub(crate) fn claimed_file_workspace(r: &Read, storage_id: &str) -> AppResult<Option<String>> {
    let claims = claims_of(r, storage_id)?;
    if claims.count != 1 {
        return Ok(None);
    }
    if let Some(page) = claims.doc_media.first() {
        let Some(doc) = r.get(Table::Docs, str_of(page, "docId"))? else { return Ok(None) };
        return Ok(claim_place(r, page, &doc)?.map(|_| str_of(&doc, "workspaceId").to_owned()));
    }
    if let Some(shot) = claims.issue_media.first() {
        let Some(issue) = r.get(Table::Issues, str_of(shot, "issueId"))? else { return Ok(None) };
        return Ok(
            (issue.get("workspaceId") == shot.get("workspaceId")).then(|| str_of(&issue, "workspaceId").to_owned())
        );
    }
    if let Some(carried) = claims.message_media.first() {
        let Some(message) = r.get(Table::Messages, str_of(carried, "messageId"))? else { return Ok(None) };
        return Ok((message.get("workspaceId") == carried.get("workspaceId"))
            .then(|| str_of(&message, "workspaceId").to_owned()));
    }
    let Some(board) = r.get(Table::Boards, str_of(&claims.board_media[0], "boardId"))? else { return Ok(None) };
    Ok(Some(str_of(&board, "workspaceId").to_owned()))
}

#[cfg(test)]
mod tests;
