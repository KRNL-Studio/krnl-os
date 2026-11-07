//! hub/convex/knowledge.ts: only `refreshLinksFor`, which every recorded change of a page calls. The
//! rest of the knowledge base (search, details, review, import and export) comes in later units.

use krnl_core::access::{Viewer, Visible};
use krnl_core::{id::is_id_of, AppError, AppResult, Table};
use krnl_docs::js::JsValue;
use krnl_docs::knowledge::{internal_doc_targets, MAX_LINKS};
use krnl_store::{Doc, Index, Order, Write};
use serde_json::{json, Value};

use super::{fields, str_of};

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
mod tests;
