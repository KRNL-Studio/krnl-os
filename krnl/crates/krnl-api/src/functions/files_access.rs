//! Who may read and attach a stored file: hub/convex/filesAccess.ts, with `claimsOf` from
//! lib/media.ts. Every download follows its attachment's current document, issue or board access.
//! A storage id alone never grants access; credential hashes are accepted only by internal calls
//! (the download route, `storage::serve_file`).
//!
//! `claims_of` reads every media table: a page's, a board's and an issue's.

use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{unescape_reference_text, Doc, Index, Order, Read, Write};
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
];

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
    let first = claims.doc_media.first();
    if claims.count != claims.doc_media.len()
        || claims.doc_media.len() > 1
        || first.is_some_and(|c| c.get("docId") != doc.get("_id"))
    {
        return Err(forbidden("This file belongs to another attachment"));
    }
    if first.is_some() {
        return read_file_for(ctx, w, me, storage_id);
    }
    // Only the person who uploaded it may claim an upload, and only in its own workspace: a storage id
    // alone must not bring another workspace's file under this page's access (KOB-407).
    // TS: hub/convex/filesAccess.ts:112
    if meta.get("workspaceId") != doc.get("workspaceId") || meta.get("owner") != me.get("_id") {
        return Err(fail("bad_request", "No valid recent upload"));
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
/// as. Only the server calls it. TS: hub/convex/filesAccess.ts:121 canUpload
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
/// TS: hub/convex/filesAccess.ts:127 authorize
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

/// Whether a page's saved content points at a file: an image, file block or link to it.
/// TS: hub/convex/filesAccess.ts:158 contentUses
fn content_uses(doc: &Doc, storage_id: &str) -> bool {
    shows(doc.get("markdown"), doc.get("blocks"), storage_id)
}

/// `markdown + JSON.stringify(blocks)` holds a link to the file. The text is only searched for a
/// link, which no key order or JSON escaping changes; a %XX escape is read as its character.
/// TS: hub/convex/filesAccess.ts:162 shows
fn shows(markdown: Option<&Value>, blocks: Option<&Value>, storage_id: &str) -> bool {
    let mut text = match markdown {
        Some(Value::String(s)) => s.clone(),
        // `doc.markdown + ...` with no markdown starts "undefined"; a revision's `?? ''` starts empty.
        _ => String::new(),
    };
    if truthy(blocks) {
        text.push_str(&blocks.map(Value::to_string).unwrap_or_default());
    }
    let text = unescape_reference_text(&text);
    text.contains(&format!("atlas://file/{storage_id}")) || text.contains(&format!("storageId={storage_id}"))
}

/// Past this many, a page's revisions are not read: the file is kept rather than risk breaking one.
/// TS: hub/convex/filesAccess.ts:175
const REVISIONS_CHECKED: u32 = 2000;

/// Whether a kept revision of the page shows the file, so restoring or reading it still needs it.
/// TS: hub/convex/filesAccess.ts:180 revisionUses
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

/// Past this many other pages read, a file is kept rather than risk one not
/// read. TS: hub/convex/filesAccess.ts:177
const OTHER_PAGES_CHECKED: u32 = 2000;

/// Whether another page in the workspace, a kept revision of one, or typing on one not yet
/// recorded, shows the file. Such a page reads it through this page's claim, so the claim and the
/// bytes must stay (KOB-406).
/// TS: hub/convex/filesAccess.ts:194 elsewhereUses
fn elsewhere_uses(r: &Read, doc: &Doc, storage_id: &str) -> AppResult<bool> {
    let read = Cell::new(0);
    // At the page cap the file is kept.
    let at_cap = || {
        read.set(read.get() + 1);
        read.get() >= OTHER_PAGES_CHECKED
    };
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let unsettled = |doc_id: &str| -> AppResult<bool> {
        // Typing there not yet in its row may show the file: keep it rather than read the steps.
        let typing = Index::get(Table::DocEdits, "by_docId")?.eq("docId", doc_id);
        Ok(!take_rows(r.walk(&typing, Order::Asc, None)?, 1).is_empty())
    };
    let failed = RefCell::new(None);
    let keeps = |_: &Viewer, other: &Doc| {
        if other.get("_id") == doc.get("_id") {
            return false;
        }
        if content_uses(other, storage_id) || at_cap() {
            return true;
        }
        unsettled(str_of(other, "_id")).unwrap_or_else(|e| {
            // Stop at once: the error is the answer.
            *failed.borrow_mut() = Some(e);
            true
        })
    };
    let range = Index::get(Table::Docs, "by_workspaceId")?.eq("workspaceId", str_of(doc, "workspaceId"));
    let found = !r.walk(&range, Order::Asc, None)?.visible_take(&anyone, &keeps, 1).is_empty();
    match failed.into_inner() {
        Some(e) => Err(e),
        None if found => Ok(true),
        // TS: hub/server/engine/runtime.ts revisionFileUsedElsewhere.
        None => Ok(r
            .conn()
            .query_row(
                "select exists(select 1 from docRevisionFiles f join docs p on p.id = f.docId
             where f.workspaceId = ?1 and f.storageId = ?2 and f.docId <> ?3
             and p.doc ->> '$.workspaceId' = ?1)",
                krnl_store::rusqlite::params![str_of(doc, "workspaceId"), storage_id, str_of(doc, "_id")],
                |row| row.get(0),
            )
            .map_err(anyhow::Error::from)?),
    }
}

/// TS: hub/convex/filesAccess.ts:212 fileIdsIn
fn file_ids_in(blocks: &[Value], origin: &Url) -> BTreeSet<String> {
    fn visit(node: &Value, origin: &Url, ids: &mut BTreeSet<String>) {
        match node {
            Value::Array(items) => items.iter().for_each(|item| visit(item, origin, ids)),
            Value::Object(row) => {
                for (key, child) in row {
                    if let Some(url) = child.as_str().filter(|_| matches!(key.as_str(), "url" | "href")) {
                        if let Some(id) = file_reference(url, origin) {
                            ids.insert(id);
                        }
                    } else {
                        visit(child, origin, ids);
                    }
                }
            }
            _ => {}
        }
    }
    let mut ids = BTreeSet::new();
    for block in blocks {
        visit(block, origin, &mut ids);
    }
    ids
}

/// TS: hub/convex/filesAccess.ts:274 fileReference
fn file_reference(url: &str, origin: &Url) -> Option<String> {
    let is_id = |id: &str| !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'));
    if let Some(id) = url.strip_prefix("atlas://file/").filter(|id| is_id(id)) {
        return Some(id.to_owned());
    }
    let parsed = origin.join(url).ok()?;
    if parsed.origin() != origin.origin() || !parsed.path().starts_with("/api/storage/") {
        return None;
    }
    parsed.query_pairs().find(|(key, _)| key == "storageId").and_then(|(_, id)| is_id(&id).then(|| id.into_owned()))
}

/// TS: hub/convex/filesAccess.ts:289 visitFileReferences
pub(crate) fn rewrite_file_references(node: &mut Value, origin: &Url, replace: &impl Fn(&str) -> Option<String>) {
    match node {
        Value::Array(items) => items.iter_mut().for_each(|item| rewrite_file_references(item, origin, replace)),
        Value::Object(row) => {
            for (key, child) in row {
                if let Some(url) = child.as_str().filter(|_| matches!(key.as_str(), "url" | "href")) {
                    if let Some(copy) = file_reference(url, origin).as_deref().and_then(replace) {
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
    let origin = Url::parse(&storage::public_origin(ctx.app)).map_err(anyhow::Error::from)?;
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
    let range = Index::get(Table::DocMedia, "by_storageId")?.eq("storageId", storage_id);
    let claims = take_rows(w.walk(&range, Order::Asc, None)?, 2);
    let claim = claims.iter().find(|c| c.get("docId") == doc.get("_id"));
    let Some(claim) = claim.filter(|c| !truthy(c.get("removedAt"))) else {
        return Err(fail("not_found", "That file is not attached to this page"));
    };
    if content_uses(&doc, storage_id) {
        return Err(fail("conflict", "The page still shows this file. Remove it from the page first."));
    }
    let touched = || fields(json!({ "updatedAt": js_number(now_ms()), "updatedBy": me["_id"] }));
    if revision_uses(w, str_of(&doc, "_id"), storage_id)? || elsewhere_uses(w, &doc, storage_id)? {
        w.patch(Table::DocMedia, str_of(claim, "_id"), fields(json!({ "removedAt": js_number(now_ms()) })))?;
        w.patch(Table::Docs, str_of(&doc, "_id"), touched())?;
        return Ok(Value::Null);
    }
    w.delete(Table::DocMedia, str_of(claim, "_id"))?;
    // The claim was the only way to read the file, so its bytes go too.
    if claims.len() == 1 && w.get(Table::Storage, storage_id)?.is_some() {
        storage::delete(w, storage_id)?;
    }
    w.patch(Table::Docs, str_of(&doc, "_id"), touched())?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DetachArgs {
    doc_id: String,
    storage_id: String,
}

/// TS: hub/convex/filesAccess.ts:263 detach
fn detach(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let DetachArgs { doc_id, storage_id } = args(a)?;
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

/// TS: hub/convex/filesAccess.ts rebaseRetainedFiles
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

/// TS: hub/convex/filesAccess.ts:309 claimPlace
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
/// TS: hub/convex/filesAccess.ts:321 retainPageFile
pub(crate) fn retain_page_file(
    w: &Write,
    claim: &Doc,
    purging: impl Fn(Table, &str) -> bool,
    row_place: Option<&Doc>,
) -> AppResult<bool> {
    let workspace_id = str_of(claim, "workspaceId");
    let doc_id = str_of(claim, "docId");
    let storage_id = str_of(claim, "storageId");
    if purging(Table::Workspaces, workspace_id) || claims_of(w, storage_id)?.count != 1 {
        return Ok(false);
    }
    if w.get(Table::Storage, storage_id)?.is_none() {
        return Ok(false);
    }
    let Some(source) = w.get(Table::Docs, doc_id)? else { return Ok(false) };
    if source.get("workspaceId") != claim.get("workspaceId") {
        return Ok(false);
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
        let Some(place) = claim_place(w, claim, &source)? else { return Ok(false) };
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
            return Ok(false);
        }
    }
    let range = Index::get(Table::Docs, "by_workspaceId")?.eq("workspaceId", workspace_id);
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let failed = RefCell::new(None);
    let uses = |_: &Viewer, other: &Doc| {
        let other_id = str_of(other, "_id");
        if other_id == doc_id || purging(Table::Docs, other_id) {
            return false;
        }
        existing_page_use(w, other, storage_id).unwrap_or_else(|e| {
            *failed.borrow_mut() = Some(e);
            true
        })
    };
    let found = w.walk(&range, Order::Asc, None)?.visible_take(&anyone, &uses, 1);
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    let Some(other) = found.first() else { return Ok(false) };
    w.patch(
        Table::DocMedia,
        str_of(claim, "_id"),
        fields(json!({
            "docId": str_of(other.get(), "_id"),
            "removedAt": claim.get("removedAt").filter(|at| !at.is_null()).cloned().unwrap_or_else(|| js_number(now_ms())),
            "retainedPlace": retained_place,
        })),
    )?;
    Ok(true)
}

/// TS: hub/convex/filesAccess.ts:337 existingPageUse
fn existing_page_use(r: &Read, doc: &Doc, storage_id: &str) -> AppResult<bool> {
    if content_uses(doc, storage_id) {
        return Ok(true);
    }
    let doc_id = str_of(doc, "_id");
    let typing = Index::get(Table::DocEdits, "by_docId")?.eq("docId", doc_id);
    if !take_rows(r.walk(&typing, Order::Asc, None)?, 1).is_empty() {
        let live = super::prosemirror::live_document(r, doc_id)?;
        let blocks = Value::Array(krnl_docs::document::document_blocks(&live.doc)?);
        if shows(None, Some(&blocks), storage_id) {
            return Ok(true);
        }
    }
    let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", doc_id);
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let uses = |_: &Viewer, rev: &Doc| shows(rev.get("markdown"), rev.get("blocks"), storage_id);
    Ok(!r.walk(&range, Order::Asc, None)?.visible_take(&anyone, &uses, 1).is_empty())
}

/// TS: hub/convex/filesAccess.ts:351 claimedFileWorkspace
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
    let Some(board) = r.get(Table::Boards, str_of(&claims.board_media[0], "boardId"))? else { return Ok(None) };
    Ok(Some(str_of(&board, "workspaceId").to_owned()))
}

#[cfg(test)]
mod tests;
