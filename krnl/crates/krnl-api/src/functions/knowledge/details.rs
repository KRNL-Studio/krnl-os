//! A page's details (knowledge.ts:705 detailsFor): the page, where it sits, what it links to and
//! from, and its attachments; and its revision history (knowledge.ts:941 revisionsFor).

use std::collections::HashMap;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::js::JsValue;
use krnl_docs::knowledge::{markdown_text, page_size, rich_text, MAX_LINKS, MAX_RELATIONS};
use krnl_docs::revisions::revision_content;
use krnl_store::{Cursor, Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::super::args::{args, id_arg, optional};
use super::super::js::{js_number, truthy};
use super::super::paging::{paginated, PageOpts};
use super::super::prosemirror::{take_rows, unique_row};
use super::super::str_of;
use super::{doc_human, project_doc_successor, safe_integer, visible, visible_successor};
use crate::access::{access, in_workspace, viewer_for, Access, Level};
use crate::rpc::{Ctx, Reply};

/// A page without its content. TS: knowledge.ts:692 reference
pub(crate) fn reference(doc: &Doc) -> Value {
    let mut metadata = doc.clone();
    metadata.remove("markdown");
    metadata.remove("blocks");
    Value::Object(metadata)
}

/// The pages among `ids` the member can view and that are not archived, each once, first seen
/// first. TS: knowledge.ts:697 relations
pub(crate) fn relations(r: &Read, ac: &Access, me: &Doc, ids: &[&str]) -> AppResult<Vec<Visible<Value>>> {
    let viewer = viewer_for(me);
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for id in ids {
        if seen.contains(id) {
            continue;
        }
        seen.push(id);
        if let Some(mut doc) = visible(r, ac, me, id)?.filter(|d| !truthy(d.get("archived"))) {
            project_doc_successor(r, ac, me, &mut doc)?;
            if let Some(doc) = check(&viewer, doc, &in_workspace) {
                out.push(doc.map(|d| reference(&d)));
            }
        }
    }
    Ok(out)
}

/// The first `n` rows of a docs or docLinks index, read after the page's access is checked.
fn by(r: &Read, table: Table, index: &str, field: &str, id: &str, n: usize) -> AppResult<Vec<Doc>> {
    let range = Index::get(table, index)?.eq(field, id);
    Ok(take_rows(r.walk(&range, Order::Asc, None)?, n))
}

/// A page's details as detailsFor answers them, or None when the member cannot view it.
/// TS: knowledge.ts:705 detailsFor
pub(crate) fn details_for(ctx: &Ctx, r: &Read, me: &Doc, doc_id: &str) -> AppResult<Option<Visible<Value>>> {
    let ac = access(ctx, r, me);
    let Some(mut doc) = visible(r, &ac, me, doc_id)? else { return Ok(None) };
    let id = str_of(&doc, "_id").to_owned();
    let children = by(r, Table::Docs, "by_parentId", "parentId", &id, MAX_RELATIONS + 1)?;
    let forward = by(r, Table::DocLinks, "by_fromId", "fromId", &id, MAX_RELATIONS + 1)?;
    let backward = by(r, Table::DocLinks, "by_toId", "toId", &id, MAX_RELATIONS + 1)?;
    // takeVisible: attachments still on the page, filtered while walking.
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    let range = Index::get(Table::DocMedia, "by_docId")?.eq("docId", id.as_str());
    let media: Vec<Doc> = r
        .walk(&range, Order::Asc, None)?
        .visible_take(&anyone, &|_: &Viewer, m: &Doc| !truthy(m.get("removedAt")), MAX_LINKS + 1)
        .into_iter()
        .map(Visible::into_inner)
        .collect();
    let children_complete = children.len() <= MAX_RELATIONS;
    let outgoing_complete = forward.len() <= MAX_RELATIONS;
    let backlinks_complete = backward.len() <= MAX_RELATIONS;
    let can_edit = ac.at(&ac.doc_place(&doc, None)?)?.docs >= Level::Edit;
    let one = |field: &str| -> AppResult<Vec<Visible<Value>>> {
        match doc.get(field).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(target) => relations_of_one(r, &ac, me, target),
            None => Ok(Vec::new()),
        }
    };
    let parent = one("parentId")?;
    let successor = one("supersededBy")?;
    let ids = |rows: &[Doc], field: &str| -> Vec<String> {
        rows.iter().take(MAX_RELATIONS).map(|d| str_of(d, field).to_owned()).collect()
    };
    fn refs(v: &[String]) -> Vec<&str> {
        v.iter().map(String::as_str).collect()
    }
    let children = relations(r, &ac, me, &refs(&ids(&children, "_id")))?;
    let links = relations(r, &ac, me, &refs(&ids(&forward, "toId")))?;
    let backlinks = relations(r, &ac, me, &refs(&ids(&backward, "fromId")))?;
    let viewer = viewer_for(me);
    let attachments: Vec<Visible<Value>> = media
        .iter()
        .take(MAX_LINKS)
        .filter(|m| m.get("workspaceId") == me.get("workspaceId"))
        .filter_map(|m| check(&viewer, m.clone(), &in_workspace))
        .map(|m| m.map(Value::Object))
        .collect();
    let attachments_complete = media.len() <= MAX_LINKS;
    project_doc_successor(r, &ac, me, &mut doc)?;
    let Some(shown) = check(&viewer, doc, &in_workspace) else { return Ok(None) };
    let rows = |v: Vec<Visible<Value>>| Visible::from_rows(v).flatten();
    let first = |v: Vec<Value>| v.into_iter().next().unwrap_or(Value::Null);
    Ok(Some(
        shown
            .zip(rows(parent))
            .zip(rows(successor))
            .zip(rows(children))
            .zip(rows(links))
            .zip(rows(backlinks))
            .zip(rows(attachments))
            .map(|((((((doc, parent), successor), children), links), backlinks), attachments)| {
                json!({
                    "doc": doc,
                    "canEdit": can_edit,
                    "parent": first(parent),
                    "successor": first(successor),
                    "children": children,
                    "links": links,
                    "backlinks": backlinks,
                    "attachments": attachments,
                    "childrenComplete": children_complete,
                    "outgoingComplete": outgoing_complete,
                    "backlinksComplete": backlinks_complete,
                    "linksComplete": children_complete && outgoing_complete && backlinks_complete,
                    "attachmentsComplete": attachments_complete,
                })
            }),
    ))
}

/// `reference(id ? await visible(...) : null)`: the page as a reference when the member can view
/// it. Unlike `relations`, an archived parent or successor is still shown.
fn relations_of_one(r: &Read, ac: &Access, me: &Doc, id: &str) -> AppResult<Vec<Visible<Value>>> {
    let viewer = viewer_for(me);
    let Some(mut doc) = visible_successor(r, ac, me, id)? else { return Ok(Vec::new()) };
    project_doc_successor(r, ac, me, &mut doc)?;
    Ok(check(&viewer, doc, &in_workspace).map(|d| d.map(|d| reference(&d))).into_iter().collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DocIdArgs {
    doc_id: String,
}

// TS: hub/convex/knowledge.ts:760 details
pub(crate) fn details(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: DocIdArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let me = doc_human(ctx, r, &a.doc_id)?;
    Ok(details_for(ctx, r, &me, &a.doc_id)?.unwrap_or_else(Visible::empty))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RevisionsArgs {
    pub doc_id: String,
    pub pagination_opts: PageOpts,
    #[serde(default, deserialize_with = "optional")]
    pub revision: Option<f64>,
}

/// `richText(blocks)` for stored blocks.
fn blocks_text(blocks: &Value) -> AppResult<String> {
    let blocks: JsValue = serde_json::from_value(blocks.clone())?;
    rich_text(&blocks)
}

/// `s.slice(0, n)` in UTF-16 units; half a pair cut off reads as U+FFFD (search.rs `snippet`).
pub(super) fn first_units(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// A revision's entry: the snapshot without its content, with an excerpt, its block count and its
/// author's name. TS: knowledge.ts:951 summary
fn summary(r: &Read, labels: &mut HashMap<String, String>, snapshot: &Doc) -> AppResult<Map<String, Value>> {
    let by = str_of(snapshot, "createdBy").to_owned();
    if !labels.contains_key(&by) {
        let name = match r.get(Table::Members, &by)? {
            Some(m) => m.get("name").and_then(Value::as_str).unwrap_or("Former member").to_owned(),
            None => "Former member".to_owned(),
        };
        labels.insert(by.clone(), name);
    }
    let blocks = snapshot.get("blocks");
    let text = match blocks {
        Some(b) if truthy(Some(b)) => blocks_text(b)?,
        _ => snapshot.get("markdown").and_then(Value::as_str).unwrap_or("").to_owned(),
    };
    let mut out = snapshot.clone();
    out.remove("markdown");
    out.remove("blocks");
    out.insert("excerpt".into(), json!(first_units(&markdown_text(&text), 260)));
    out.insert("blockCount".into(), json!(blocks.and_then(Value::as_array).map_or(0, Vec::len)));
    out.insert("createdByLabel".into(), json!(labels[&by]));
    Ok(out)
}

/// Where a revisions cursor points: None, "" and "_end_cursor" point nowhere, as in the engine.
fn place(cursor: Option<&str>, end: Option<&Index>) -> AppResult<Option<Cursor>> {
    match cursor {
        None | Some("" | "_end_cursor") => Ok(None),
        Some(c) => match end {
            Some(ix) => ix.decode_end(c),
            None => Cursor::decode(c),
        }
        .map(Some)
        .ok_or_else(|| AppError::BadArgs(format!("cannot read the cursor {c:?}"))),
    }
}

/// A page's revisions, newest first, a page at a time, or one revision with its content.
/// TS: knowledge.ts:941 revisionsFor
pub(crate) fn revisions_for(ctx: &Ctx, r: &Read, me: &Doc, a: &RevisionsArgs) -> Reply {
    let size = page_size(a.pagination_opts.num_items)? as usize;
    let ac = access(ctx, r, me);
    if visible(r, &ac, me, &a.doc_id)?.is_none() {
        return Err(AppError::app("not_found", "No such document"));
    }
    let viewer = viewer_for(me);
    let mut labels = HashMap::new();
    if let Some(revision) = a.revision {
        if !safe_integer(revision) || revision < 1.0 {
            return Err(AppError::app("bad_request", "Invalid revision"));
        }
        let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?
            .eq("docId", a.doc_id.as_str())
            .eq("revision", js_number(revision));
        let snapshot = unique_row(r, &range)?.ok_or_else(|| AppError::app("not_found", "No such revision"))?;
        // `{ ...revisionContent(snapshot), ...summary }`: the content, with Markdown made from the
        // blocks when only blocks were kept, and the summary's fields over it.
        let markdown = revision_content(snapshot.get("markdown").and_then(Value::as_str), snapshot.get("blocks"))?;
        let mut entry = snapshot.clone();
        entry.insert("markdown".into(), json!(markdown));
        entry.extend(summary(r, &mut labels, &snapshot)?);
        let Some(row) = check(&viewer, snapshot, &in_workspace) else {
            return Err(AppError::app("not_found", "No such revision"));
        };
        return Ok(row.map(|_| json!({ "page": [entry], "isDone": true, "continueCursor": "" })));
    }
    // Today's engine reads a page with no filter as `numItems` rows and one more (runtime.ts:902
    // queryPage); up to an end cursor it reads every row to it.
    let opts = &a.pagination_opts;
    if opts.cursor.as_deref() == Some("_end_cursor") {
        return Ok(Visible::empty().map(|_: Value| paginated(Vec::new(), true, "_end_cursor".into())));
    }
    let range = Index::get(Table::DocRevisions, "by_docId_and_revision")?.eq("docId", a.doc_id.as_str());
    let ix = range.index();
    let after = place(opts.cursor.as_deref(), None)?;
    let end = place(opts.end_cursor.as_deref(), Some(ix))?;
    if let Some(end) = &end {
        end.refuse_nul(ix)?;
    }
    let end = r.resolve_index_end(&range, Order::Desc, end)?;
    // Each revision is a whole copy of the page, so no more are read than the page of the list takes.
    let expected = if end.is_some() { usize::MAX } else { size + 1 };
    let walk = r.walk_expecting(&range, Order::Desc, after.as_ref(), expected)?;
    let (rows, done, cursor) = match &end {
        Some(end) => {
            let rows =
                walk.take_while(|d| !ix.is_past(d, end, Order::Desc)).visible_take(&viewer, &in_workspace, usize::MAX);
            (rows, false, opts.end_cursor.clone().unwrap_or_default())
        }
        None => {
            let mut rows = walk.visible_take(&viewer, &in_workspace, size + 1);
            let more = rows.len() > size;
            rows.truncate(size);
            let cursor = match rows.last() {
                Some(last) if more => ix.cursor(last.get()).encode(),
                _ => "_end_cursor".to_owned(),
            };
            (rows, !more, cursor)
        }
    };
    let mut page = Vec::new();
    for row in rows {
        let entry = summary(r, &mut labels, row.get())?;
        page.push(row.map(|_| Value::Object(entry)));
    }
    let done = done || cursor == "_end_cursor";
    Ok(Visible::from_rows(page).flatten().map(|page| paginated(page, done, cursor)))
}

// TS: hub/convex/knowledge.ts:978 revisions
pub(crate) fn revisions(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: RevisionsArgs = args(a)?;
    id_arg(&a.doc_id, Table::Docs, "docId")?;
    let me = doc_human(ctx, r, &a.doc_id)?;
    revisions_for(ctx, r, &me, &a)
}
