//! hub/convex/knowledge.ts: the library list (`page`), search and fetch (`search`, `fetchFor`), a
//! page's details and revisions, its metadata and review status, moves, export and source imports,
//! the agent API's knowledge actions (`agent`), and `refreshLinksFor`, which every recorded change
//! of a page calls. Device and OAuth callers share the human wrappers' export and import
//! algorithms. OAuth calls use the member and scope of the current grant.
//!
//! Function by function (TS: hub/convex/knowledge.ts):
//! - `page` :276, pageFor :173 (`page.rs`)
//! - `search` :685, searchFor :598, fetchFor :673 (`search.rs`)
//! - `details` :760, detailsFor :705, `revisions` :978, revisionsFor :941 (`details.rs`)
//! - `updateMetadata` :851, updateMetadataFor :770, `move` :923, moveFor :858 (`edit.rs`)
//! - `exportPage` :1099, exportMetadata :1011, `importDocument` :1229, importCommit :1149
//!   (`transfer.rs`)
//! - refreshLinksFor :985 (below)

pub(crate) mod agent;
mod details;
mod edit;
mod sync_metadata;
mod sync_placement;
pub(crate) use edit::{move_for, update_metadata_for};
mod page;
pub(crate) use page::{page_for, PageArgs};
pub(crate) mod search;
pub(crate) mod transfer;
pub(crate) use transfer::{export_page_for, import_document_for, ImportArgs};
#[cfg(test)]
pub(crate) use transfer::{AFTER_EXPORT_LIVE, AFTER_IMPORT_MEMBER};

use krnl_core::access::{Viewer, Visible};
use krnl_core::{id::is_id_of, AppError, AppResult, Table};
use krnl_docs::js::JsValue;
use krnl_docs::knowledge::{internal_doc_targets, MAX_LINKS};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::js::truthy;
use super::{fields, str_of, Functions, Run};
use crate::access::{access, assert_can_at, require_member, Access, Feature, Level};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("knowledge:page", Run::Query(page)),
    ("knowledge:search", Run::Query(search)),
    ("knowledge:details", Run::Query(details::details)),
    ("knowledge:updateMetadata", Run::Mutation(edit::update_metadata)),
    ("knowledge:nativeMetadataState", Run::Query(edit::native_metadata_state)),
    ("knowledge:nativeMetadataWrite", Run::Mutation(edit::native_metadata_write)),
    ("knowledge:move", Run::Mutation(edit::move_doc)),
    ("knowledge:revisions", Run::Query(details::revisions)),
    ("knowledge:exportPage", Run::Action(transfer::export_page)),
    ("knowledge:importDocument", Run::Action(transfer::import_document)),
];

// TS: hub/convex/lib/knowledge.ts:10 archiveOriginMatches.
pub(super) fn archive_origin_matches(value: &str, parsed: &url::Url, origin: &url::Url) -> bool {
    let local_path = value
        .strip_prefix('/')
        .is_some_and(|rest| !rest.trim_start_matches(['\t', '\r', '\n']).starts_with(['/', '\\']));
    matches!(parsed.scheme(), "http" | "https") && (local_path || parsed.origin() == origin.origin())
}

/// The member a person's call is, who must be a person. TS: knowledge.ts:90 human
fn human(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Doc> {
    let me = require_member(ctx, r, workspace_id)?;
    if str_of(&me, "kind") != "human" {
        return Err(AppError::app("forbidden", "Human membership required"));
    }
    Ok(me)
}

/// TS: hub/convex/knowledge.ts:56 callerArgs. Private callers never come from public arguments.
#[derive(Default)]
pub(crate) struct KnowledgeCaller {
    pub token_hash: Option<String>,
    pub agent: Option<String>,
    pub mcp_token_hash: Option<String>,
}

/// TS: hub/convex/knowledge.ts:97 memberFor. `record` is the actual final Write, never a cast.
fn member_for(
    ctx: &Ctx,
    r: &Read,
    workspace_id: &str,
    caller: &KnowledgeCaller,
    record: Option<&Write>,
) -> AppResult<Doc> {
    if (caller.token_hash.is_some() || caller.agent.is_some())
        && (caller.token_hash.as_deref().is_none_or(str::is_empty)
            || caller.agent.as_deref().is_none_or(str::is_empty)
            || caller.mcp_token_hash.is_some())
    {
        return Err(AppError::app("bad_request", "Use exactly one complete knowledge caller"));
    }
    if caller.mcp_token_hash.as_deref() == Some("") {
        return Err(AppError::app("unauthorized", "Invalid OAuth token"));
    }
    // TS: knowledge.ts:105-112. `edit` is whether the call records (`record`).
    if let Some(hash) = caller.mcp_token_hash.as_deref().filter(|h| !h.is_empty()) {
        let edit = record.is_some();
        let principal = super::mcp_oauth::principal_for(ctx.app, r, hash)?
            .filter(|p| p.workspace_id == workspace_id && !(edit && p.scope != "write"));
        let Some(principal) = principal else {
            return Err(AppError::app("forbidden", "OAuth grant does not allow this knowledge operation"));
        };
        return Ok(principal.member);
    }
    if caller.token_hash.is_some() || caller.agent.is_some() {
        let (Some(token), Some(agent)) = (&caller.token_hash, &caller.agent) else {
            return Err(AppError::app("unauthorized", "Supply the agent and its key together"));
        };
        let me = match record {
            Some(w) => super::agent_api::agent_for(ctx, w, token, agent, false)?.1,
            None => super::agent_api::read_agent_member(ctx, r, token, agent)?,
        };
        if str_of(&me, "workspaceId") != workspace_id {
            return Err(AppError::app("forbidden", "You are not in this workspace"));
        }
        return Ok(me);
    }
    human(ctx, r, workspace_id)
}

/// The page's workspace member, who must be a person. TS: knowledge.ts:139 docHuman
fn doc_human(ctx: &Ctx, r: &Read, doc_id: &str) -> AppResult<Doc> {
    let doc = r.get(Table::Docs, doc_id)?.ok_or_else(|| AppError::app("not_found", "No such document"))?;
    human(ctx, r, str_of(&doc, "workspaceId"))
}

/// A page of the member's workspace they can view, or None. TS: knowledge.ts:125 visible
pub(crate) fn visible(r: &Read, ac: &Access, me: &Doc, id: &str) -> AppResult<Option<Doc>> {
    let doc = if is_id_of(id, Table::Docs) { r.get(Table::Docs, id)? } else { None };
    let Some(doc) = doc.filter(|d| d.get("workspaceId") == me.get("workspaceId")) else { return Ok(None) };
    Ok(if ac.at(&ac.doc_place(&doc, None)?)?.docs >= Level::View { Some(doc) } else { None })
}

/// A page the member can edit, not archived. TS: knowledge.ts:131 editable
pub(crate) fn editable(ctx: &Ctx, r: &Read, me: &Doc, id: &str) -> AppResult<Doc> {
    let ac = access(ctx, r, me);
    let doc = visible(r, &ac, me, id)?
        .filter(|d| !truthy(d.get("archived")))
        .ok_or_else(|| AppError::app("not_found", "No such document"))?;
    assert_can_at(ctx, r, me, &ac.doc_place(&doc, None)?, Feature::Docs, Level::Edit, "document")?;
    Ok(doc)
}

/// `Number.isSafeInteger(n)`.
pub(crate) fn safe_integer(n: f64) -> bool {
    n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0
}

/// The id arguments a list or search names, checked as their validators check them.
fn ids_of(workspace_id: &str, project_id: Option<&str>) -> AppResult<()> {
    id_arg(workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    Ok(())
}

// TS: hub/convex/knowledge.ts:276
fn page(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: page::PageArgs = args(a)?;
    ids_of(&a.workspace_id, a.project_id.as_deref())?;
    for f in a.folder_id.iter().flatten().chain(a.folder_ids.iter().flatten()) {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let me = human(ctx, r, &a.workspace_id)?;
    page::page_for(ctx, r, &me, &a)
}

// TS: hub/convex/knowledge.ts:685
fn search(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: search::SearchArgs = args(a)?;
    ids_of(&a.workspace_id, a.project_id.as_deref())?;
    let me = human(ctx, r, &a.workspace_id)?;
    search::search_for(ctx, r, &me, &a)
}

// TS: hub/convex/knowledge.ts:986 refreshLinksFor
pub(crate) fn refresh_links_for(w: &Write, doc_id: &str, markdown: &str, blocks: Option<&[Value]>) -> AppResult<()> {
    let doc = w.get(Table::Docs, doc_id)?.ok_or_else(|| AppError::app("not_found", "No such document"))?;
    let blocks = blocks.map(|b| serde_json::from_value::<JsValue>(json!(b))).transpose()?;
    let targets = internal_doc_targets(markdown, blocks.as_ref())?;
    let range = Index::get(Table::DocLinks, "by_fromId")?.eq("fromId", doc_id);
    // Internal bookkeeping, not a reply. These are all the page's links, including duplicates.
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let old = w.walk(&range, Order::Asc, None)?.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, MAX_LINKS + 1);
    if old.len() > MAX_LINKS {
        return Err(AppError::app("bad_request", "Too many existing document links to update safely"));
    }
    let mut wanted: Vec<String> = Vec::new();
    for target in targets {
        if !is_id_of(&target, Table::Docs) {
            continue;
        }
        let Some(linked) = w.get(Table::Docs, &target)? else { continue };
        if linked.get("workspaceId") == doc.get("workspaceId") && !wanted.contains(&target) {
            wanted.push(target);
        }
    }
    let mut kept: Vec<String> = Vec::new();
    for link in old.into_iter().map(Visible::into_inner) {
        let to = str_of(&link, "toId");
        if wanted.iter().any(|id| id == to) && !kept.iter().any(|id| id == to) {
            kept.push(to.into());
        } else {
            w.delete(Table::DocLinks, str_of(&link, "_id"))?;
        }
    }
    for id in wanted {
        if !kept.contains(&id) {
            w.insert(
                Table::DocLinks,
                fields(json!({ "workspaceId": doc["workspaceId"], "fromId": doc_id, "toId": id })),
            )?;
        }
    }
    Ok(())
}

/// H2 dispatches this with the signed scope resolver while holding its policy snapshot.
#[allow(dead_code)]
pub(crate) fn move_in_signed_scope(ctx: &Ctx, w: &Write, args: Value, scope: &edit::MoveScope<'_>) -> AppResult<Value> {
    edit::move_rpc(ctx, w, args, Some(scope))
}

/// The authority host supplies the member from its authenticated signed principal.
pub(crate) fn move_in_signed_scope_for_member(
    ctx: &Ctx,
    w: &Write,
    member: &Doc,
    raw: Value,
    scope: &edit::MoveScope<'_>,
) -> AppResult<Value> {
    let a: edit::MoveArgs = args(raw)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    if let Some(parent) = &a.parent_id {
        id_arg(parent, Table::Docs, "parentId")?;
    }
    if let Some(Some(folder)) = &a.folder_id {
        id_arg(folder, Table::Folders, "folderId")?;
    }
    edit::move_with_scopes(ctx, w, member, a, Some(scope))
}

/// Rebuild the local metadata projection after committed sync apply or cut repair.
#[allow(dead_code)]
pub(crate) fn project_shared_metadata(w: &Write, id: &str) -> AppResult<()> {
    edit::replay_document_metadata(w, id)
}

/// Rebuild parent and folder projections for a signed scope after incoming apply or repair.
#[allow(dead_code)]
pub(crate) fn project_shared_placements(
    w: &Write,
    location: &crate::access::Place,
    scope: &krnl_core::sync_types::Scope,
    resolve_scope: &edit::MoveScope<'_>,
) -> AppResult<Value> {
    edit::replay_document_placements(w, location, scope, resolve_scope)
}

/// TS: hub/convex/knowledge.ts:1236 visibleSuccessor.
fn visible_successor(r: &Read, ac: &Access, me: &Doc, id: &str) -> AppResult<Option<Doc>> {
    let Some(doc) = r.get(Table::Docs, id)?.filter(|d| d.get("workspaceId") == me.get("workspaceId")) else {
        return Ok(None);
    };
    Ok(if ac.can(&ac.list_place(&doc, None)?, Feature::Docs, Level::View)? { Some(doc) } else { None })
}

/// TS: hub/convex/knowledge.ts:1242 projectDocSuccessor.
pub(crate) fn project_doc_successor(r: &Read, ac: &Access, me: &Doc, doc: &mut Doc) -> AppResult<()> {
    if let Some(id) = doc.get("supersededBy").and_then(Value::as_str) {
        if visible_successor(r, ac, me, id)?.is_none() {
            doc.remove("supersededBy");
        }
    }
    Ok(())
}

#[cfg(test)]
mod search_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod write_tests;
