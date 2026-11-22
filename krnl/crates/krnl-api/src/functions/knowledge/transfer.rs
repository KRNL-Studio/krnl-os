//! A page's export (knowledge.ts:1061 exportForCaller) and a source import (knowledge.ts:1212
//! importForCaller), shared by human library calls and knowledgeTransport calls from device
//! keys and OAuth grants.

use krnl_core::{AppError, AppResult, Table};
use krnl_docs::knowledge::{review_date, tags, MAX_LINKS};
use krnl_docs::revisions::RevisionKind;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::args::{args, id_arg, nullable, optional};
use super::super::docs::{create_doc, CreateDocArgs};
use super::super::docs_node::{prepare_document, read_document};
use super::super::js::{js_len, js_number, js_trim};
use super::super::prosemirror::{
    commit_prepared_document, initialize_document, live_document, settle_edits, take_rows, unique_row,
};
use super::super::{fields, now_ms, str_of};
use super::details::{details_for, relations};
use super::page::DocType;
use super::{editable, member_for, safe_integer, KnowledgeCaller};
use crate::access::access;
use crate::rpc::{ActionCtx, Ctx};

fn bad(message: &str) -> AppError {
    AppError::app("bad_request", message)
}

// A test can act between an export's live read and its metadata read, or between an import's caller
// check and its write, as a concurrent caller can.
#[cfg(test)]
type ExportLiveHook = Box<dyn FnOnce(&ActionCtx) -> AppResult<()>>;
#[cfg(test)]
type ImportMemberHook = Box<dyn FnOnce(&Ctx, &Write, &Doc) -> AppResult<()>>;
#[cfg(test)]
thread_local! {
    pub(crate) static AFTER_EXPORT_LIVE: std::cell::RefCell<Option<ExportLiveHook>> = const { std::cell::RefCell::new(None) };
    pub(crate) static AFTER_IMPORT_MEMBER: std::cell::RefCell<Option<ImportMemberHook>> = const { std::cell::RefCell::new(None) };
}

/// The page's details as an export carries them: every outgoing link the page may hold, not the
/// panel's first hundred. TS: knowledge.ts:1011 exportMetadata
fn export_metadata(ctx: &Ctx, r: &Read, doc_id: &str, caller: &KnowledgeCaller) -> AppResult<Value> {
    let doc = r.get(Table::Docs, doc_id)?.ok_or_else(|| AppError::app("not_found", "No such document"))?;
    let me = member_for(ctx, r, str_of(&doc, "workspaceId"), caller, None)?;
    let mut result =
        details_for(ctx, r, &me, doc_id)?.ok_or_else(|| AppError::app("not_found", "No such document"))?.into_inner();
    if result["attachmentsComplete"] != true {
        return Err(bad("Too many attachments to export safely"));
    }
    // The panel previews 100 relationships. Export retains every allowed outgoing link up to the
    // document's actual 500-link write limit, with an explicit failure.
    let range = Index::get(Table::DocLinks, "by_fromId")?.eq("fromId", doc_id);
    let forward = take_rows(r.walk(&range, Order::Asc, None)?, MAX_LINKS + 1);
    if forward.len() > MAX_LINKS {
        return Err(bad("Too many document links to export safely"));
    }
    let ids: Vec<&str> = forward.iter().map(|l| str_of(l, "toId")).collect();
    let links = relations(r, &access(ctx, r, &me), &me, &ids)?;
    result["links"] = json!(links.into_iter().map(|l| l.into_inner()).collect::<Vec<_>>());
    result["outgoingComplete"] = json!(true);
    Ok(result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocIdArgs {
    doc_id: String,
}

/// TS: knowledge.ts:1061 exportForCaller. Both reads re-resolve the current caller.
fn export_for_caller(ctx: &ActionCtx, doc_id: &str, caller: &KnowledgeCaller) -> AppResult<Value> {
    let mut a = json!({ "docId": doc_id });
    for (key, value) in
        [("tokenHash", &caller.token_hash), ("agent", &caller.agent), ("mcpTokenHash", &caller.mcp_token_hash)]
    {
        if let Some(value) = value {
            a[key] = json!(value);
        }
    }
    let live = read_document(ctx, a)?;
    #[cfg(test)]
    if let Some(hook) = AFTER_EXPORT_LIVE.with(|h| h.borrow_mut().take()) {
        hook(ctx)?;
    }
    let metadata = ctx.query(|c, r| export_metadata(c, r, doc_id, caller))?;
    let mut doc = live["doc"].clone();
    if let Some(successor) = metadata["doc"].get("supersededBy") {
        doc["supersededBy"] = successor.clone();
    } else if let Some(doc) = doc.as_object_mut() {
        doc.remove("supersededBy");
    }
    doc["markdown"] = live["markdown"].clone();
    doc["blocks"] = live["blocks"].clone();
    let mut relationships = json!({
        "parent": metadata["parent"],
        "children": metadata["children"],
        "successor": metadata["successor"],
        "backlinks": metadata["backlinks"],
        "childrenComplete": metadata["childrenComplete"],
        "backlinksComplete": metadata["backlinksComplete"],
    });
    // `parentId: live.doc.parentId`: left out when the page has none.
    if let Some(parent) = live["doc"].get("parentId") {
        relationships["parentId"] = parent.clone();
    }
    Ok(json!({
        "doc": doc,
        "markdown": live["markdown"],
        "blocks": live["blocks"],
        "revision": live["revision"],
        "baseVersion": live["baseVersion"],
        "links": metadata["links"],
        "linksComplete": metadata["outgoingComplete"],
        "attachments": metadata["attachments"],
        "relationships": relationships,
        "attachmentCoverage": { "binaryFilesIncluded": false, "referencesComplete": true },
    }))
}

/// TS: hub/convex/knowledge.ts:1089 exportPageFor.
pub(crate) fn export_page_for(ctx: &ActionCtx, me: &Doc, doc_id: &str, caller: &KnowledgeCaller) -> AppResult<Value> {
    let result = export_for_caller(ctx, doc_id, caller)?;
    if result["doc"].get("workspaceId") != me.get("workspaceId") {
        return Err(AppError::app("not_found", "No such document"));
    }
    Ok(result)
}

/// TS: hub/convex/knowledge.ts:1099 exportPage, the existing human wrapper.
pub(crate) fn export_page(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let a: DocIdArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    export_for_caller(ctx, &a.doc_id, &KnowledgeCaller::default())
}

/// TS: knowledge.ts:1105 importArgs
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ImportArgs {
    pub workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub folder_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub parent_id: Option<String>,
    pub title: String,
    #[serde(default, deserialize_with = "optional")]
    pub markdown: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub blocks: Option<Vec<Value>>,
    pub source_id: String,
    pub source_hash: String,
    #[serde(default, deserialize_with = "optional")]
    pub source_url: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub doc_type: Option<DocType>,
    #[serde(default, deserialize_with = "optional")]
    pub tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "nullable")]
    pub review_due_at: Option<Option<f64>>,
    #[serde(default, deserialize_with = "optional")]
    pub expected_revision: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    pub base_version: Option<f64>,
}

/// `JSON.stringify(value).length`.
fn stringified_len(value: &Value) -> usize {
    let mut text = String::new();
    krnl_docs::js::write_json(&mut text, value, &|keys| keys);
    js_len(&text)
}

/// TS: knowledge.ts:1127 importValid
fn import_valid(a: &ImportArgs) -> AppResult<()> {
    if js_trim(&a.source_id).is_empty()
        || js_trim(&a.source_hash).is_empty()
        || js_len(&a.source_id) > 500
        || js_len(&a.source_hash) > 500
    {
        return Err(bad("Invalid import source"));
    }
    if a.markdown.is_none() == a.blocks.is_none() {
        return Err(bad("Provide exactly one of markdown or blocks"));
    }
    if a.markdown.as_deref().map_or(0, js_len) > 900_000
        || a.blocks.as_ref().is_some_and(|b| stringified_len(&json!(b)) > 900_000)
    {
        return Err(bad("Imported document exceeds 900,000 characters"));
    }
    if js_len(&a.title) > 200 || js_trim(&a.title).is_empty() {
        return Err(bad("Use a nonempty title of at most 200 characters"));
    }
    if a.source_url.as_deref().is_some_and(|u| js_len(u) > 4000) {
        return Err(bad("Source URL is too long"));
    }
    for version in [a.expected_revision, a.base_version].into_iter().flatten() {
        if !safe_integer(version) || version < 0.0 {
            return Err(bad("Invalid document version"));
        }
    }
    tags(a.tags.as_deref())?;
    review_date(a.review_due_at.flatten())?;
    Ok(())
}

/// A conflict that names the page, so the caller can read it before replacing it.
/// TS: knowledge.ts:1146 importConflict
fn import_conflict(doc: &Doc, message: &str) -> AppError {
    let revision = doc.get("revision").and_then(Value::as_f64).unwrap_or(0.0);
    AppError::AppWithData {
        code: "conflict",
        message: message.to_owned(),
        data: vec![("docId", doc["_id"].clone()), ("revision", js_number(revision))],
    }
}

fn number(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

/// The import's final transaction. TS: knowledge.ts:1149 importCommit
fn import_commit(ctx: &Ctx, w: &Write, a: &ImportArgs, content: &str, caller: &KnowledgeCaller) -> AppResult<Value> {
    import_valid(a)?;
    let me = member_for(ctx, w, &a.workspace_id, caller, Some(w))?;
    #[cfg(test)]
    if let Some(hook) = AFTER_IMPORT_MEMBER.with(|h| h.borrow_mut().take()) {
        hook(ctx, w, &me)?;
    }
    let ws = str_of(&me, "workspaceId").to_owned();
    let range = Index::get(Table::Docs, "by_workspaceId_and_sourceId")?
        .eq("workspaceId", ws.as_str())
        .eq("sourceId", a.source_id.as_str());
    let mut doc = unique_row(w, &range)?;
    // Typing on the page counts as an edit of the import before the baseline is compared.
    if let Some(found) = &doc {
        let id = str_of(found, "_id").to_owned();
        if settle_edits(ctx, w, &id)?.is_some() {
            doc = w.get(Table::Docs, &id)?;
        }
    }
    let (doc, result) = match doc {
        Some(found) => {
            // A colliding inaccessible source responds just like a missing document: no
            // title/id/revision leak.
            let doc = editable(ctx, w, &me, str_of(&found, "_id"))?;
            let explicit = a.expected_revision.is_some() || a.base_version.is_some();
            if doc.get("sourceHash").and_then(Value::as_str) == Some(a.source_hash.as_str()) {
                // Unchanged only when the page still sits at the source's own baseline; a human
                // edit falls through to the guarded replacement path, which checks the caller's
                // fresh versions.
                let live_version = live_document(w, str_of(&doc, "_id"))?.version;
                if number(&doc, "sourceRevision") == number(&doc, "revision")
                    && number(&doc, "sourceBaseVersion") == Some(live_version as f64)
                {
                    return Ok(json!({
                        "docId": doc["_id"], "changed": false,
                        "revision": js_number(number(&doc, "revision").unwrap_or(0.0)), "baseVersion": live_version,
                    }));
                }
                if !explicit {
                    return Err(import_conflict(
                        &doc,
                        "The imported document was edited; read it before replacing the source",
                    ));
                }
            } else if !explicit {
                return Err(import_conflict(
                    &doc,
                    "The source already exists; read its current revision before replacing it",
                ));
            }
            let mut commit = json!({ "docId": doc["_id"], "content": content, "reason": "Source import" });
            if let Some(expected) = a.expected_revision {
                commit["expectedRevision"] = js_number(expected);
            }
            if let Some(base) = a.base_version {
                commit["baseVersion"] = js_number(base);
            }
            let result = commit_prepared_document(ctx, w, &me, commit)?;
            (doc, result)
        }
        None => {
            if a.expected_revision.is_some() || a.base_version.is_some() {
                return Err(AppError::app("conflict", "The source no longer exists; import it as a new document"));
            }
            let id = create_doc(
                ctx,
                w,
                &me,
                CreateDocArgs {
                    project_id: a.project_id.clone(),
                    parent_id: a.parent_id.clone(),
                    folder_id: a.folder_id.clone(),
                    title: Some(a.title.clone()),
                    markdown: a.markdown.clone(),
                    icon: None,
                },
                false,
            )?;
            let doc = w.get(Table::Docs, &id)?.ok_or_else(|| AppError::app("not_found", "No such doc"))?;
            let result =
                initialize_document(ctx, w, &id, str_of(&me, "_id"), content, "Source import", RevisionKind::Created)?;
            (doc, result)
        }
    };
    let kept = |field: &str| doc.get(field).cloned().unwrap_or(Value::Null);
    let tags = tags(a.tags.as_deref())?;
    let patch = fields(json!({
        "title": js_trim(&a.title),
        "sourceId": a.source_id,
        "sourceHash": a.source_hash,
        "sourceUrl": a.source_url.as_ref().map(|u| json!(u)).unwrap_or_else(|| kept("sourceUrl")),
        "sourceRevision": result.revision,
        "sourceBaseVersion": result.base_version,
        "docType": match a.doc_type {
            Some(t) => json!(t),
            None => doc.get("docType").cloned().unwrap_or(json!("note")),
        },
        "tags": tags.map(|t| json!(t)).unwrap_or_else(|| kept("tags")),
        "reviewDueAt": match a.review_due_at {
            None => kept("reviewDueAt"),
            Some(due) => review_date(due)?.map(js_number).unwrap_or(Value::Null),
        },
        "status": "draft",
        "reviewedAt": null,
        "reviewedBy": null,
        "supersededBy": null,
        "updatedAt": js_number(now_ms()),
        "updatedBy": me["_id"],
    }));
    w.patch(Table::Docs, str_of(&doc, "_id"), patch)?;
    Ok(json!({ "docId": doc["_id"], "changed": true, "revision": result.revision, "baseVersion": result.base_version }))
}

/// TS: knowledge.ts:1212 importForCaller. Preparation commits no caller effects.
fn import_for_caller(ctx: &ActionCtx, a: ImportArgs, caller: &KnowledgeCaller) -> AppResult<Value> {
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    for (id, table, field) in [
        (&a.project_id, Table::Projects, "projectId"),
        (&a.folder_id, Table::Folders, "folderId"),
        (&a.parent_id, Table::Docs, "parentId"),
    ] {
        if let Some(id) = id {
            id_arg(id, table, field)?;
        }
    }
    import_valid(&a)?;
    let mut input = json!({});
    if let Some(markdown) = &a.markdown {
        input["markdown"] = json!(markdown);
    }
    if let Some(blocks) = &a.blocks {
        input["blocks"] = json!(blocks);
    }
    let prepared = prepare_document(input)?;
    let content = prepared["content"].as_str().unwrap_or_default().to_owned();
    #[cfg(test)]
    if let Some(hook) = super::super::docs_node::AFTER_PREPARE.with(|h| h.borrow_mut().take()) {
        hook();
    }
    ctx.mutation(|c, w| import_commit(c, w, &a, &content, caller))
}

/// TS: hub/convex/knowledge.ts:1220 importDocumentFor.
pub(crate) fn import_document_for(
    ctx: &ActionCtx,
    me: &Doc,
    a: ImportArgs,
    caller: &KnowledgeCaller,
) -> AppResult<Value> {
    if str_of(me, "workspaceId") != a.workspace_id {
        return Err(AppError::app("not_found", "No such workspace"));
    }
    import_for_caller(ctx, a, caller)
}

/// TS: hub/convex/knowledge.ts:1229 importDocument, the existing human wrapper.
pub(crate) fn import_document(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    import_for_caller(ctx, args(a)?, &KnowledgeCaller::default())
}
