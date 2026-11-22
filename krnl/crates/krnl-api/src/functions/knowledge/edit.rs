//! A page's details and review status (knowledge.ts:770 updateMetadataFor), and where it sits in
//! the page tree (knowledge.ts:858 moveFor).

use std::collections::{HashSet, VecDeque};

use krnl_core::{AppError, AppResult, Table};
use krnl_docs::knowledge::{review_date, tags, MAX_DOCUMENT_DEPTH};
use krnl_docs::revisions::RevisionKind;
use krnl_store::{Doc, Index, Order, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::args::{args, id_arg, nullable, optional, required};
use super::super::js::{js_len, js_number, truthy};
use super::super::prosemirror::{record_document, settle_edits, take_rows, RecordOptions};
use super::super::{fields, now_ms, str_of};
use super::page::{DocType, Status};
use super::search::shown_status;
use super::{doc_human, editable, safe_integer, visible};
use crate::access::{access, assert_can_at, audience_of, is_admin, Feature, Level, Place};
use crate::rpc::Ctx;

fn bad(message: &str) -> AppError {
    AppError::app("bad_request", message)
}

fn status_name(s: Status) -> &'static str {
    match s {
        Status::Draft => "draft",
        Status::InReview => "in_review",
        Status::Approved => "approved",
        Status::Superseded => "superseded",
    }
}

fn number(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

/// TS: knowledge.ts:62 metadataArgs, with the page's id.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MetadataArgs {
    pub doc_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub expected_revision: Option<f64>,
    /// The details version the caller last read. Metadata saves do not advance the content
    /// revision, so this is what stops a stale form from overwriting another editor's details.
    #[serde(default, deserialize_with = "optional")]
    pub expected_metadata_version: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    pub doc_type: Option<DocType>,
    #[serde(default, deserialize_with = "optional")]
    pub status: Option<Status>,
    #[serde(default, deserialize_with = "optional")]
    pub tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub review_due_at: Option<Option<f64>>,
    #[serde(default, deserialize_with = "nullable")]
    pub superseded_by: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub source_url: Option<Option<String>>,
}

/// TS: knowledge.ts:770 updateMetadataFor
pub(crate) fn update_metadata_for(ctx: &Ctx, w: &Write, me: &Doc, a: MetadataArgs) -> AppResult<Value> {
    editable(ctx, w, me, &a.doc_id)?;
    // Typing not yet recorded is recorded first, so the revision guard covers it. The person who
    // typed it has seen it: their view from just before still counts as current.
    let settled = settle_edits(ctx, w, &a.doc_id)?;
    let doc = editable(ctx, w, me, &a.doc_id)?;
    let me_id = str_of(me, "_id");
    if let Some(expected) = a.expected_revision {
        if !safe_integer(expected) || expected < 0.0 {
            return Err(bad("Invalid document revision"));
        }
        let own_typing = settled.as_ref().is_some_and(|s| s.by == me_id && expected == s.before as f64);
        if expected != number(&doc, "revision").unwrap_or(0.0) && !own_typing {
            return Err(AppError::app(
                "conflict",
                "Document changed; review its current content before updating metadata",
            ));
        }
    }
    if let Some(expected) = a.expected_metadata_version {
        if !safe_integer(expected) || expected < 0.0 {
            return Err(bad("Invalid metadata version"));
        }
        if expected != number(&doc, "metadataVersion").unwrap_or(0.0) {
            return Err(AppError::app(
                "conflict",
                "These details changed since you opened them; review the current details before saving",
            ));
        }
    }
    let metadata_version = number(&doc, "metadataVersion").unwrap_or(0.0) + 1.0;
    let mut patch = fields(json!({
        "updatedAt": js_number(now_ms()), "updatedBy": me_id, "metadataVersion": js_number(metadata_version),
    }));
    if let Some(doc_type) = a.doc_type {
        patch.insert("docType".into(), json!(doc_type));
    }
    if let Some(t) = tags(a.tags.as_deref())? {
        patch.insert("tags".into(), json!(t));
    }
    if let Some(due) = a.review_due_at {
        // A null patch value removes the field, as `undefined` does in today's patch.
        patch.insert("reviewDueAt".into(), review_date(due)?.map(js_number).unwrap_or(Value::Null));
    }
    if let Some(url) = &a.source_url {
        if url.as_deref().is_some_and(|u| js_len(u) > 4000) {
            return Err(bad("Source URL is too long"));
        }
        patch.insert("sourceUrl".into(), url.as_ref().map(|u| json!(u)).unwrap_or(Value::Null));
    }
    let mut successor_id: Option<String> = match &a.superseded_by {
        None => doc.get("supersededBy").and_then(Value::as_str).map(str::to_owned),
        Some(s) => s.clone(),
    }
    .filter(|s| !s.is_empty());
    let validate_successor = a.superseded_by.is_some() || a.status == Some(Status::Superseded);
    let successor = match successor_id.as_deref().filter(|_| validate_successor) {
        Some(id) => super::visible_successor(w, &access(ctx, w, me), me, id)?,
        None => None,
    };
    if a.superseded_by.is_none() && a.status == Some(Status::Superseded) && successor.is_none() {
        successor_id = None;
    }
    if let Some(successor_id) = &successor_id {
        if validate_successor {
            let ac = access(ctx, w, me);
            let successor = match successor {
                Some(s) if successor_id != str_of(&doc, "_id") && !truthy(s.get("archived")) => s,
                _ => return Err(bad("Invalid successor document")),
            };
            let mut seen: HashSet<String> = HashSet::from([str_of(&doc, "_id").to_owned()]);
            let mut node = successor;
            for depth in 0.. {
                let id = str_of(&node, "_id").to_owned();
                if seen.contains(&id) || depth >= MAX_DOCUMENT_DEPTH {
                    return Err(bad("Successor links cannot form a cycle"));
                }
                seen.insert(id);
                let Some(next) = node.get("supersededBy").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                    break;
                };
                node = visible(w, &ac, me, next)?.ok_or_else(|| bad("Invalid successor document"))?;
            }
        }
    }
    if a.superseded_by.is_some() {
        patch.insert("supersededBy".into(), successor_id.as_ref().map(|s| json!(s)).unwrap_or(Value::Null));
    }
    let old = doc.get("status").and_then(Value::as_str).unwrap_or("draft").to_owned();
    let next = a.status.map(status_name).unwrap_or(old.as_str()).to_owned();
    let allowed: &[&str] = match old.as_str() {
        "draft" => &["draft", "in_review"],
        "in_review" => &["draft", "in_review", "approved"],
        "approved" => &["approved", "draft", "superseded"],
        "superseded" => &["superseded", "draft"],
        // `allowed[old]` is undefined for any other stored status, and `.includes` throws.
        _ => {
            return Err(AppError::Internal(anyhow::anyhow!("Cannot read properties of undefined (reading 'includes')")))
        }
    };
    if !allowed.contains(&next.as_str()) {
        return Err(bad("Invalid review transition"));
    }
    if next == "superseded" && successor_id.is_none() {
        return Err(bad("Choose a successor document"));
    }
    if a.status.is_some() {
        if next == "approved" && str_of(me, "kind") != "human" {
            return Err(AppError::app("forbidden", "A person must approve a document"));
        }
        // Approving, or approving again once the review date has passed, vouches for one revision:
        // the one the person read. Without it, content replaced after they looked would be
        // approved unseen.
        let now = now_ms();
        if next == "approved" && (old != "approved" || shown_status(&doc, now) == "review_overdue") {
            if a.expected_revision.is_none() {
                return Err(bad("Approve the revision you reviewed: pass expectedRevision"));
            }
            patch.insert("reviewedAt".into(), js_number(now));
            patch.insert("reviewedBy".into(), json!(me_id));
            // A review date already passed is met by this approval, unless a new one is set with it.
            if a.review_due_at.is_none() && number(&doc, "reviewDueAt").is_some_and(|d| d <= now) {
                patch.insert("reviewDueAt".into(), Value::Null);
            }
        }
        if next == "draft" || next == "in_review" {
            patch.insert("reviewedAt".into(), Value::Null);
            patch.insert("reviewedBy".into(), Value::Null);
        }
        patch.insert("status".into(), json!(next));
    }
    if next != old {
        record_document(
            ctx,
            w,
            str_of(&doc, "_id"),
            me_id,
            Some(&format!("Status: {old} → {next}")),
            None,
            RecordOptions { kind: Some(RevisionKind::Status), ..Default::default() },
        )?;
    }
    w.patch(Table::Docs, str_of(&doc, "_id"), patch)?;
    Ok(json!({ "metadataVersion": js_number(metadata_version) }))
}

// TS: hub/convex/knowledge.ts:851 updateMetadata
pub(crate) fn update_metadata(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: MetadataArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    if let Some(Some(id)) = &a.superseded_by {
        id_arg(id, Table::Docs, "supersededBy")?;
    }
    let me = doc_human(ctx, w, &a.doc_id)?;
    update_metadata_for(ctx, w, &me, a)
}

/// TS: knowledge.ts:857 MoveArgs
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MoveArgs {
    pub doc_id: String,
    #[serde(deserialize_with = "required")]
    pub parent_id: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    pub folder_id: Option<Option<String>>,
}

/// TS: knowledge.ts:858 moveFor
pub(crate) fn move_for(ctx: &Ctx, w: &Write, me: &Doc, a: MoveArgs) -> AppResult<Value> {
    let doc = editable(ctx, w, me, &a.doc_id)?;
    if truthy(doc.get("databaseRowId")) || truthy(doc.get("databaseTemplateId")) {
        return Err(bad("A database page stays in its database"));
    }
    let ac = access(ctx, w, me);
    let origin = ac.doc_place(&doc, None)?;
    let asked_folder = a.folder_id.clone().flatten().filter(|f| !f.is_empty());
    let mut folder_id = asked_folder.clone();
    let mut parent_depth = 0;
    let parent_id = a.parent_id.clone().filter(|p| !p.is_empty());
    if let Some(parent_id) = &parent_id {
        if asked_folder.is_some() {
            return Err(bad("A child inherits its parent folder"));
        }
        let parent = visible(w, &ac, me, parent_id)?
            .filter(|p| !truthy(p.get("archived")) && p.get("projectId") == doc.get("projectId"))
            .ok_or_else(|| bad("Invalid parent document"))?;
        if truthy(parent.get("databaseRowId")) || truthy(parent.get("databaseTemplateId")) {
            return Err(bad("A database page cannot have child pages"));
        }
        let mut node = Some(parent.clone());
        let mut seen: HashSet<String> = HashSet::from([str_of(&doc, "_id").to_owned()]);
        while let Some(n) = node {
            let id = str_of(&n, "_id").to_owned();
            if seen.contains(&id) || {
                parent_depth += 1;
                parent_depth >= MAX_DOCUMENT_DEPTH
            } {
                return Err(bad("Cannot move a page inside itself or beyond the nesting limit"));
            }
            if n.get("workspaceId") != me.get("workspaceId") || n.get("projectId") != doc.get("projectId") {
                return Err(bad("Invalid parent document"));
            }
            seen.insert(id);
            node = match n.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
                Some(up) => Some(w.get(Table::Docs, up)?.ok_or_else(|| bad("Invalid parent document"))?),
                None => None,
            };
        }
        folder_id = ac.doc_place(&parent, None)?.folder_id;
    }
    if let Some(f) = &folder_id {
        let folder = if krnl_core::id::is_id_of(f, Table::Folders) { w.get(Table::Folders, f)? } else { None };
        if !folder.is_some_and(|folder| {
            folder.get("workspaceId") == me.get("workspaceId") && folder.get("projectId") == doc.get("projectId")
        }) {
            return Err(bad("Invalid folder"));
        }
    }
    let project_id = doc.get("projectId").and_then(Value::as_str).map(str::to_owned);
    let destination = Place { project_id, folder_id: folder_id.clone(), ..Place::default() };
    assert_can_at(ctx, w, me, &destination, Feature::Docs, Level::Edit, "destination")?;
    let folders = ac.folders()?;
    if !is_admin(me)
        && audience_of(&folders, origin.folder_id.as_deref()) != audience_of(&folders, folder_id.as_deref())
    {
        return Err(AppError::app("forbidden", "Ask an owner or admin to move a page between different audiences"));
    }
    // Check the whole subtree before changing its inherited location/depth. The cap is explicit.
    let mut queue = VecDeque::from([(str_of(&doc, "_id").to_owned(), parent_depth)]);
    let mut seen: HashSet<String> = HashSet::new();
    let too_large = || bad("This subtree is too large to move at once");
    while let Some((id, depth)) = queue.pop_front() {
        if seen.contains(&id) {
            return Err(bad("The document hierarchy contains a cycle"));
        }
        seen.insert(id.clone());
        if seen.len() > 1000 {
            return Err(too_large());
        }
        let range = Index::get(Table::Docs, "by_parentId")?.eq("parentId", id.as_str());
        let children = take_rows(w.walk(&range, Order::Asc, None)?, 1001);
        if children.len() > 1000 {
            return Err(too_large());
        }
        for child in children {
            if child.get("workspaceId") != me.get("workspaceId") || child.get("projectId") != doc.get("projectId") {
                return Err(bad("Invalid document hierarchy"));
            }
            if depth + 1 >= MAX_DOCUMENT_DEPTH {
                return Err(bad("The subtree would exceed the nesting limit"));
            }
            queue.push_back((str_of(&child, "_id").to_owned(), depth + 1));
        }
    }
    let json_id = |id: &Option<String>| id.as_ref().map(|s| json!(s)).unwrap_or(Value::Null);
    w.patch(
        Table::Docs,
        str_of(&doc, "_id"),
        fields(json!({
            "parentId": json_id(&parent_id),
            "folderId": if parent_id.is_some() { Value::Null } else { json_id(&folder_id) },
            "updatedAt": js_number(now_ms()),
            "updatedBy": me["_id"],
        })),
    )?;
    Ok(Value::Null)
}

// TS: hub/convex/knowledge.ts:923 move
pub(crate) fn move_doc(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: MoveArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    if let Some(p) = &a.parent_id {
        id_arg(p, Table::Docs, "parentId")?;
    }
    if let Some(Some(f)) = &a.folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let me = doc_human(ctx, w, &a.doc_id)?;
    move_for(ctx, w, &me, a)
}
