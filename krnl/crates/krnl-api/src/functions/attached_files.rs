//! Files attached in chat and on issues: a chat message's files (`messageMedia`), and the files on an
//! issue's description or one of its comments (`issueMedia` rows with the role `attachment`). Only the
//! core has these functions; the app shows no way to attach where they are missing.
//!
//! A file is uploaded first, through the same resumable upload as a page's (`/api/attachments`), named
//! for the channel or issue it is for. That leaves it stored and claimed by nothing, so nobody can read
//! it yet. The post, comment or attach that follows claims it: only its uploader may, only in its own
//! workspace, and only within an hour, as a page's attach does (KOB-407). From then on the file is read
//! through what holds it (`files_access::attachment_for`): a message's file by whoever may read its
//! channel, an issue's by whoever may read the issue. It goes with its message or issue, and its
//! uploader, or an admin, may take it off. A file nothing claims is released by the file sweep.

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::files_access::{
    attachment_name, claims_of, file_member, read_file_for, upload_target, ATTACH_MAX_BYTES, ATTACH_WITHIN_MS,
};
use super::js::truthy;
use super::run_policy::CHAT_NO_FILES;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{access, in_workspace, is_admin, member_of, require_member, viewer_for, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};
use crate::storage::{self, StorageCredential};

pub const FUNCTIONS: Functions = &[
    ("attachments:limits", Run::Query(limits)),
    ("attachments:issueFiles", Run::Query(issue_files)),
    ("attachments:attachToIssue", Run::Mutation(attach_to_issue)),
    ("attachments:removeFromIssue", Run::Mutation(remove_from_issue)),
    ("attachments:removeFromMessage", Run::Mutation(remove_from_message)),
];

/// The role of an issue's attached file, beside dev mode's screenshots (`page`, `element`).
pub(crate) const ATTACHMENT_ROLE: &str = "attachment";

/// The most files one message or comment carries, and one issue holds in all.
pub(crate) const FILES_PER_POST: usize = 10;
const FILES_PER_ISSUE: usize = 200;

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

/// A file a post or attach claims: an upload's storage id and the name to show it by.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileArg {
    pub(crate) storage_id: String,
    pub(crate) name: String,
}

/// What an upload is for: a page, an issue or a channel, by the id it names.
pub(crate) enum Target {
    Doc,
    Issue,
    Channel,
}

impl Target {
    pub(crate) fn of(id: &str) -> Option<Target> {
        if is_id_of(id, Table::Docs) {
            Some(Target::Doc)
        } else if is_id_of(id, Table::Issues) {
            Some(Target::Issue)
        } else if is_id_of(id, Table::Channels) {
            Some(Target::Channel)
        } else {
            None
        }
    }
}

/// Who may upload for `id`, and in which workspace: an editor of a page, a member who may comment on an
/// issue, or one who may post in a channel that is not archived. Checked when an upload starts, and
/// again for each of its chunks and when it finishes.
pub(crate) fn upload_place(
    ctx: &Ctx,
    r: &Read,
    id: &str,
    credential: Option<&StorageCredential>,
) -> AppResult<(String, Doc)> {
    let (row, feature) = match Target::of(id) {
        Some(Target::Doc) => {
            let (doc, me) = upload_target(ctx, r, id, credential)?;
            return Ok((str_of(&doc, "workspaceId").to_owned(), me));
        }
        Some(Target::Issue) => {
            (r.get(Table::Issues, id)?.ok_or_else(|| fail("not_found", "No such issue"))?, Feature::Issues)
        }
        Some(Target::Channel) => {
            let channel = r.get(Table::Channels, id)?.ok_or_else(|| fail("not_found", "No such channel"))?;
            if truthy(channel.get("archivedAt")) {
                return Err(fail("bad_request", "This channel is archived"));
            }
            (channel, Feature::Chat)
        }
        None => return Err(fail("bad_request", "Upload a file for a page, an issue or a channel")),
    };
    let me = file_member(ctx, r, str_of(&row, "workspaceId"), credential, true)?;
    // A chat run has no files of its device to upload (KOB-11).
    if crate::access::sealed_run(ctx, &me).is_some_and(|run| run.get("level") == Some(&json!("chat"))) {
        return Err(fail("forbidden", CHAT_NO_FILES));
    }
    if !access(ctx, r, &me).can(&Place::of(&row), feature, Level::Comment)? {
        return Err(fail("forbidden", "You cannot add files here"));
    }
    Ok((str_of(&row, "workspaceId").to_owned(), me))
}

/// The files a post names, each once, and no more than a post carries.
pub(crate) fn check_files(files: &[FileArg]) -> AppResult<()> {
    if files.len() > FILES_PER_POST {
        return Err(fail("bad_request", format!("Attach at most {FILES_PER_POST} files at a time")));
    }
    for (i, f) in files.iter().enumerate() {
        id_arg(&f.storage_id, Table::Storage, "files")?;
        if files[..i].iter().any(|g| g.storage_id == f.storage_id) {
            return Err(fail("bad_request", "That file is attached twice"));
        }
    }
    Ok(())
}

/// The stored file of an upload `me` may claim: theirs, in their workspace, recent, and claimed by nothing.
fn claimable(w: &Write, me: &Doc, storage_id: &str) -> AppResult<Doc> {
    let meta = w.get(Table::Storage, storage_id)?;
    // A missing number is NaN, which compares false, as in `files_access::attach_file`.
    let number = |m: &Doc, field: &str| m.get(field).and_then(Value::as_f64).unwrap_or(f64::NAN);
    let too_big = |m: &Doc| number(m, "size") > ATTACH_MAX_BYTES;
    let too_old = |m: &Doc| now_ms() - number(m, "_creationTime") > ATTACH_WITHIN_MS;
    // Someone else's upload is answered the same whether or not it is attached somewhere (KOB-440).
    let Some(meta) = meta.filter(|m| {
        m.get("workspaceId") == me.get("workspaceId")
            && m.get("owner") == me.get("_id")
            && !too_big(m)
            && !too_old(m)
            && !storage::ambiguous_claims(m)
    }) else {
        return Err(fail("bad_request", "No valid recent upload. Attach the file again."));
    };
    if claims_of(w, storage_id)?.count != 0 {
        return Err(fail("forbidden", "This file belongs to another attachment"));
    }
    Ok(meta)
}

/// What a message keeps of a file it carries, and what an issue's list shows of one.
pub(crate) fn summary(storage_id: &str, name: &str, meta: &Doc) -> Value {
    json!({
        "storageId": storage_id,
        "name": name,
        "size": meta.get("size").cloned().unwrap_or(Value::Null),
        "contentType": meta.get("contentType").and_then(Value::as_str).unwrap_or("application/octet-stream"),
    })
}

/// Claim uploads for a message `me` just posted: a `messageMedia` row each, and the list on the message,
/// which the chat shows and an export carries.
pub(crate) fn attach_to_message(w: &Write, me: &Doc, message: &Doc, files: &[FileArg]) -> AppResult<()> {
    if files.is_empty() {
        return Ok(());
    }
    check_files(files)?;
    let mut carried = Vec::new();
    for f in files {
        let meta = claimable(w, me, &f.storage_id)?;
        let name = attachment_name(&f.name);
        let row = summary(&f.storage_id, &name, &meta);
        let mut claim = fields(row.clone());
        claim.extend(fields(json!({
            "workspaceId": me["workspaceId"],
            "channelId": message["channelId"],
            "messageId": message["_id"],
            "createdBy": me["_id"],
        })));
        w.insert(Table::MessageMedia, claim)?;
        carried.push(row);
    }
    w.patch(Table::Messages, str_of(message, "_id"), fields(json!({ "files": carried })))?;
    Ok(())
}

/// Claim uploads for an issue: its description's files, or with `activity_id` a comment's.
pub(crate) fn attach_to_issue_as(
    w: &Write,
    me: &Doc,
    issue: &Doc,
    activity_id: Option<&str>,
    files: &[FileArg],
) -> AppResult<Vec<String>> {
    check_files(files)?;
    let range = Index::get(Table::IssueMedia, "by_issueId")?.eq("issueId", str_of(issue, "_id"));
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let attached = |_: &Viewer, m: &Doc| m.get("role").and_then(Value::as_str) == Some(ATTACHMENT_ROLE);
    let held = w.walk(&range, Order::Asc, None)?.visible_take(&anyone, &attached, FILES_PER_ISSUE).len();
    if held + files.len() > FILES_PER_ISSUE {
        return Err(fail("bad_request", format!("An issue holds at most {FILES_PER_ISSUE} files")));
    }
    let mut names = Vec::new();
    for f in files {
        let meta = claimable(w, me, &f.storage_id)?;
        let name = attachment_name(&f.name);
        let mut claim = fields(summary(&f.storage_id, &name, &meta));
        claim.extend(fields(json!({
            "workspaceId": issue["workspaceId"],
            "issueId": issue["_id"],
            "createdBy": me["_id"],
            "role": ATTACHMENT_ROLE,
        })));
        if let Some(activity_id) = activity_id {
            claim.insert("activityId".into(), json!(activity_id));
        }
        w.insert(Table::IssueMedia, claim)?;
        names.push(name);
    }
    Ok(names)
}

/// Delete a file's bytes once its only claim is gone. In a workspace shared with other devices the bytes
/// stay, as a page's do (`files_access::detach_file`), for the retained-file tools to settle.
fn release(w: &Write, workspace_id: &str, storage_id: &str) -> AppResult<()> {
    if claims_of(w, storage_id)?.count != 0 {
        return Ok(());
    }
    let Some(meta) = w.get(Table::Storage, storage_id)? else { return Ok(()) };
    let shared = super::doc_content::active_sync_manifest(w)?;
    let retain = shared.is_some_and(|manifest| {
        let workspace = manifest.workspace.id();
        workspace_id == workspace
            || meta.get("workspaceId").and_then(Value::as_str).is_none_or(|owner| owner == workspace)
    });
    if !retain {
        storage::delete(w, storage_id)?;
    }
    Ok(())
}

/// Take every file off a message whose words go but whose place stays (a root deleted under its replies).
pub(crate) fn drop_message_files(w: &Write, message: &Doc) -> AppResult<()> {
    let range = Index::get(Table::MessageMedia, "by_messageId")?.eq("messageId", str_of(message, "_id"));
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let rows = w.walk(&range, Order::Asc, None)?.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX);
    for row in rows {
        let row = row.get();
        w.delete(Table::MessageMedia, str_of(row, "_id"))?;
        release(w, str_of(message, "workspaceId"), str_of(row, "storageId"))?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NoArgs {}

/// What the app may attach: its size limit and how many files go at once. That the function answers at
/// all says this core takes attachments in chat and on issues.
fn limits(_: &Ctx, _: &Read, a: Value) -> Reply {
    let NoArgs {} = args(a)?;
    Ok(Visible::empty().map(|_: Value| json!({ "maxBytes": ATTACH_MAX_BYTES, "filesAtOnce": FILES_PER_POST })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssueArgs {
    issue_id: String,
}

/// An issue's attached files, oldest first, for a member who may read it: each with a link, who attached
/// it, and the comment it came with, if any.
fn issue_files(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let IssueArgs { issue_id } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    let empty = || Ok(Visible::empty().map(|_: Value| json!([])));
    let Some(issue) = r.place(Table::Issues, &issue_id)? else { return empty() };
    let Some(me) = member_of(ctx, r, str_of(&issue, "workspaceId"))? else { return empty() };
    if !access(ctx, r, &me).can(&Place::of(&issue), Feature::Issues, Level::View)? {
        return empty();
    }
    let range = Index::get(Table::IssueMedia, "by_issueId")?.eq("issueId", issue_id.as_str());
    let attached =
        |v: &Viewer, m: &Doc| in_workspace(v, m) && m.get("role").and_then(Value::as_str) == Some(ATTACHMENT_ROLE);
    let rows = r.walk(&range, Order::Asc, None)?.visible_take(&viewer_for(&me), &attached, FILES_PER_ISSUE);
    let mut files = Vec::new();
    for row in rows {
        let row = row.into_inner();
        let Ok(file) = read_file_for(ctx, r, &me, str_of(&row, "storageId")) else { continue };
        files.push(file.map(|mut file| {
            file["createdBy"] = row.get("createdBy").cloned().unwrap_or(Value::Null);
            if let Some(activity) = row.get("activityId") {
                file["activityId"] = activity.clone();
            }
            file
        }));
    }
    let shown = check(&viewer_for(&me), issue, &in_workspace).ok_or_else(|| fail("forbidden", "No access"))?;
    Ok(shown.zip(Visible::from_rows(files).flatten()).map(|(_, files)| Value::Array(files)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AttachArgs {
    issue_id: String,
    files: Vec<FileArg>,
}

/// Attach uploads to an issue's description, for a member who may edit the issue. Its activity says so.
fn attach_to_issue(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let AttachArgs { issue_id, files } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    if files.is_empty() {
        return Err(fail("bad_request", "Choose a file first"));
    }
    let issue = w.get(Table::Issues, &issue_id)?.ok_or_else(|| fail("not_found", "No such issue"))?;
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    if !access(ctx, w, &me).can(&Place::of(&issue), Feature::Issues, Level::Edit)? {
        return Err(fail("forbidden", "You cannot edit this issue"));
    }
    let names = attach_to_issue_as(w, &me, &issue, None, &files)?;
    let line = format!("attached {}", names.join(", "));
    super::issues::add_activity(w, &issue_id, str_of(&me, "_id"), "change", &line)?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveIssueArgs {
    issue_id: String,
    storage_id: String,
}

/// Take a file off an issue: the person who attached it, or an admin, while they may still comment there.
/// Its bytes go too.
fn remove_from_issue(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveIssueArgs { issue_id, storage_id } = args(a)?;
    id_arg(&issue_id, Table::Issues, "issueId")?;
    id_arg(&storage_id, Table::Storage, "storageId")?;
    let gone = || fail("not_found", "That file is not on this issue");
    let issue = w.get(Table::Issues, &issue_id)?.ok_or_else(|| fail("not_found", "No such issue"))?;
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    if !access(ctx, w, &me).can(&Place::of(&issue), Feature::Issues, Level::View)? {
        return Err(fail("not_found", "No such issue"));
    }
    let claims = claims_of(w, &storage_id)?;
    let claim = claims
        .issue_media
        .into_iter()
        .find(|c| str_of(c, "issueId") == issue_id && c.get("role").and_then(Value::as_str) == Some(ATTACHMENT_ROLE));
    let claim = claim.ok_or_else(gone)?;
    if claim.get("createdBy") != me.get("_id") && !is_admin(&me) {
        return Err(fail("forbidden", "Only the person who attached a file, or an admin, can remove it"));
    }
    if !access(ctx, w, &me).can(&Place::of(&issue), Feature::Issues, Level::Comment)? {
        return Err(fail("forbidden", "You cannot change this issue"));
    }
    w.delete(Table::IssueMedia, str_of(&claim, "_id"))?;
    release(w, str_of(&issue, "workspaceId"), &storage_id)?;
    if !truthy(claim.get("activityId")) {
        let line = format!("removed {}", str_of(&claim, "name"));
        super::issues::add_activity(w, &issue_id, str_of(&me, "_id"), "change", &line)?;
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveMessageArgs {
    message_id: String,
    storage_id: String,
}

/// Take a file off a message: its author, or an admin, while they may still write in its channel. Its
/// bytes go too. A message left with no words and no files goes as well.
fn remove_from_message(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveMessageArgs { message_id, storage_id } = args(a)?;
    id_arg(&message_id, Table::Messages, "messageId")?;
    id_arg(&storage_id, Table::Storage, "storageId")?;
    let gone = || fail("not_found", "That message is gone");
    let message = w.get(Table::Messages, &message_id)?.ok_or_else(gone)?;
    let me = require_member(ctx, w, str_of(&message, "workspaceId"))?;
    let channel = w.get(Table::Channels, str_of(&message, "channelId"))?.ok_or_else(gone)?;
    let can = access(ctx, w, &me);
    if !can.can(&Place::of(&channel), Feature::Chat, Level::View)? {
        return Err(gone());
    }
    if str_of(&message, "authorId") != str_of(&me, "_id") && !is_admin(&me) {
        return Err(fail("forbidden", "You can only remove files from your own messages"));
    }
    if !can.can(&Place::of(&channel), Feature::Chat, Level::Comment)? || truthy(channel.get("archivedAt")) {
        return Err(fail("forbidden", "You cannot write in this channel"));
    }
    let claims = claims_of(w, &storage_id)?;
    let claim = claims.message_media.into_iter().find(|c| str_of(c, "messageId") == message_id);
    let claim = claim.ok_or_else(|| fail("not_found", "That file is not on this message"))?;
    w.delete(Table::MessageMedia, str_of(&claim, "_id"))?;
    release(w, str_of(&message, "workspaceId"), &storage_id)?;
    let left: Vec<Value> = message
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|f| f.get("storageId").and_then(Value::as_str) != Some(storage_id.as_str()))
        .cloned()
        .collect();
    if left.is_empty() && str_of(&message, "body").trim().is_empty() {
        super::chat::remove_message(w, &message, &me)?;
    } else {
        let files = if left.is_empty() { Value::Null } else { json!(left) };
        w.patch(Table::Messages, &message_id, fields(json!({ "files": files })))?;
    }
    Ok(Value::Null)
}

#[cfg(test)]
pub(crate) mod tests;
