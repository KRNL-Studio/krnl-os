//! hub/convex/knowledge.ts, in part: the library list (`page`), search and fetch (`search`,
//! `fetchFor`), the agent API's knowledge reads (`agent`), and `refreshLinksFor`, which every
//! recorded change of a page calls. Details, metadata, review, moves, revisions, import and export
//! are not ported yet: today's hub calls them, and the core answers that it has no such function.
//!
//! Function by function (TS: hub/convex/knowledge.ts):
//! - `page` :276, pageFor :173 (`page.rs`)
//! - `search` :685, searchFor :598, fetchFor :673 (`search.rs`)
//! - refreshLinksFor :985 (below)

pub(crate) mod agent;
mod page;
mod search;

use krnl_core::access::{Viewer, Visible};
use krnl_core::{id::is_id_of, AppError, AppResult, Table};
use krnl_docs::js::JsValue;
use krnl_docs::knowledge::{internal_doc_targets, MAX_LINKS};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::{fields, str_of, Functions, Run};
use crate::access::require_member;
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("knowledge:page", Run::Query(page)), ("knowledge:search", Run::Query(search))];

/// The member a person's call is, who must be a person. TS: knowledge.ts:90 human
fn human(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Doc> {
    let me = require_member(ctx, r, workspace_id)?;
    if str_of(&me, "kind") != "human" {
        return Err(AppError::app("forbidden", "Human membership required"));
    }
    Ok(me)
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

#[cfg(test)]
mod search_tests;
#[cfg(test)]
mod tests;
