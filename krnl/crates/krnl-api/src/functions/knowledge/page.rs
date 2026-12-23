//! The knowledge library's list (knowledge.ts:173 pageFor): a workspace's or a project's pages,
//! newest first, filtered while they are walked so each page of the list is filled with matching
//! pages before its cursor moves on. The cursor is a keyset position in the creation-time walk.

use std::collections::HashMap;

use krnl_core::access::{check, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::knowledge::{markdown_text, page_size};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::super::args::{nullable, optional};
use super::super::js::{js_number, truthy};
use super::super::paging::PageOpts;
use super::super::{now_ms, str_of};
use super::search::{decode_cursor, doc_body, encode_cursor, safe_count, shown_status};
use crate::access::{in_workspace, viewer_for, Feature, Level, Place};
use crate::rpc::Ctx;

/// Rows read per call at most: a library page costs bounded work even when filters match little.
const PAGE_ROWS_READ: usize = 1000;
const PAGE_BATCH: usize = 64;

/// TS: knowledge.ts:48 docType and :55 status.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DocType {
    Note,
    Brief,
    Decision,
    Procedure,
    Reference,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    Draft,
    InReview,
    Approved,
    Superseded,
}

fn name_of<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

impl serde::Serialize for DocType {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(match self {
            DocType::Note => "note",
            DocType::Brief => "brief",
            DocType::Decision => "decision",
            DocType::Procedure => "procedure",
            DocType::Reference => "reference",
        })
    }
}

impl serde::Serialize for Status {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(match self {
            Status::Draft => "draft",
            Status::InReview => "in_review",
            Status::Approved => "approved",
            Status::Superseded => "superseded",
        })
    }
}

/// TS: knowledge.ts:74 pageArgs.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PageArgs {
    pub workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub project_id: Option<String>,
    pub pagination_opts: PageOpts,
    #[serde(default, deserialize_with = "optional")]
    pub doc_type: Option<DocType>,
    #[serde(default, deserialize_with = "optional")]
    pub status: Option<Status>,
    #[serde(default, deserialize_with = "optional")]
    pub tag: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub archived: Option<bool>,
    /// Left out (None), null for unfiled pages only (Some(None)), or one folder.
    #[serde(default, deserialize_with = "nullable")]
    pub folder_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional")]
    pub folder_ids: Option<Vec<String>>,
}

/// TS: knowledge.ts:162 WalkPosition: every row newer than `creation`, and the first `skip` rows
/// created at exactly `creation`, have been read. None is the start, `Number.POSITIVE_INFINITY`.
struct Position {
    creation: Option<f64>,
    skip: usize,
}

fn walk_position(v: &Value) -> Option<Position> {
    let creation = v.get("creationTime")?.as_f64().filter(|c| c.is_finite())?;
    Some(Position { creation: Some(creation), skip: safe_count(v.get("skip")?)? })
}

fn creation(d: &Doc) -> f64 {
    d.get("_creationTime").and_then(Value::as_f64).unwrap_or_default()
}

/// The newest `n` rows of the walk at or before `bound`: `.lte('_creationTime', bound)
/// .order('desc').take(n)`. A walk resumed just past a row at `bound` with the greatest id there is.
fn batch(r: &Read, a: &PageArgs, ws: &str, bound: Option<f64>, n: usize) -> AppResult<Vec<Doc>> {
    let viewer = krnl_core::access::Viewer { user_id: String::new(), memberships: Default::default() };
    let (range, mut at) = match &a.project_id {
        Some(p) => (
            Index::get(Table::Docs, "by_workspaceId_and_projectId")?.eq("workspaceId", ws).eq("projectId", p.as_str()),
            json!({ "workspaceId": ws, "projectId": p }),
        ),
        None => (Index::get(Table::Docs, "by_workspaceId")?.eq("workspaceId", ws), json!({ "workspaceId": ws })),
    };
    let after = bound.map(|b| {
        at["_creationTime"] = js_number(b);
        // Past every id: ids are lower-case letters and digits.
        at["_id"] = json!("~");
        range.index().cursor(at.as_object().expect("an object"))
    });
    // The rows are this workspace's, read to be checked one by one below.
    let rows = r.walk(&range, Order::Desc, after.as_ref())?.visible_take(&viewer, &|_: &_, _: &Doc| true, n);
    Ok(rows.into_iter().map(Visible::into_inner).collect())
}

/// The member's library list, as knowledge.ts:173 pageFor answers it.
pub(crate) fn page_for(ctx: &Ctx, r: &Read, me: &Doc, a: &PageArgs) -> AppResult<Visible<Value>> {
    let limit = page_size(a.pagination_opts.num_items)? as usize;
    let ws = str_of(me, "workspaceId");
    if a.workspace_id != ws {
        return Err(AppError::app("not_found", "No such workspace"));
    }
    if a.folder_ids.as_ref().is_some_and(|f| f.len() > 2000) {
        return Err(AppError::app("bad_request", "Too many folder filters"));
    }
    let mut folder_ids = a.folder_ids.clone().unwrap_or_default();
    folder_ids.sort();
    let scope = json!([
        "page",
        ws,
        str_of(me, "_id"),
        a.project_id,
        a.doc_type.as_ref().map(name_of),
        a.status.as_ref().map(name_of),
        a.tag,
        a.archived == Some(true),
        a.folder_id.clone().flatten(),
        a.folder_id.is_none(),
        folder_ids,
    ])
    .to_string();
    let cursor = decode_cursor(a.pagination_opts.cursor.as_deref(), &scope, walk_position)?;
    let ac = crate::access::access(ctx, r, me);
    let viewer = viewer_for(me);
    let mut names: HashMap<String, String> = HashMap::new();
    let mut page: Vec<Visible<Value>> = Vec::new();
    let mut pos = cursor.unwrap_or(Position { creation: None, skip: 0 });
    let now = now_ms();
    let matching_place = |doc: &Doc, known: &HashMap<String, Doc>| -> AppResult<Option<Place>> {
        if truthy(doc.get("databaseRowId")) || truthy(doc.get("databaseTemplateId")) {
            return Ok(None);
        }
        if let Some(p) = &a.project_id {
            if doc.get("projectId").and_then(Value::as_str) != Some(p.as_str()) {
                return Ok(None);
            }
        }
        let doc_type = doc.get("docType").and_then(Value::as_str).unwrap_or("note");
        let status = doc.get("status").and_then(Value::as_str).unwrap_or("draft");
        let tags = doc.get("tags").and_then(Value::as_array);
        if truthy(doc.get("archived")) != (a.archived == Some(true))
            || a.doc_type.as_ref().is_some_and(|t| name_of(t) != doc_type)
            || a.status.as_ref().is_some_and(|s| name_of(s) != status)
            || a.tag
                .as_ref()
                .filter(|t| !t.is_empty())
                .is_some_and(|t| !tags.is_some_and(|tags| tags.iter().any(|x| x.as_str() == Some(t.as_str()))))
        {
            return Ok(None);
        }
        let place = ac.list_place(doc, Some(known))?;
        if let Some(want) = &a.folder_id {
            if place.folder_id.as_deref() != want.as_deref() {
                return Ok(None);
            }
        }
        if let Some(ids) = &a.folder_ids {
            if !place.folder_id.as_ref().is_some_and(|f| ids.contains(f)) {
                return Ok(None);
            }
        }
        if !ac.can(&place, Feature::Docs, Level::View)? {
            return Ok(None);
        }
        Ok(Some(place))
    };
    let mut read = 0;
    let mut is_done = false;
    'walk: while page.len() < limit {
        let batch_size = pos.skip + PAGE_BATCH;
        let rows = batch(r, a, ws, pos.creation, batch_size)?;
        let known: HashMap<String, Doc> = rows.iter().map(|d| (str_of(d, "_id").to_owned(), d.clone())).collect();
        // Rows already read at the cursor's creation time come first; skip exactly those.
        let mut to_skip = pos.skip;
        let skip_at = pos.creation;
        for doc in &rows {
            let created = creation(doc);
            if to_skip > 0 && Some(created) == skip_at {
                to_skip -= 1;
                continue;
            }
            read += 1;
            if Some(created) == pos.creation {
                pos.skip += 1;
            } else {
                pos = Position { creation: Some(created), skip: 1 };
            }
            if let Some(place) = matching_place(doc, &known)? {
                let by = str_of(doc, "updatedBy").to_owned();
                if !names.contains_key(&by) {
                    let name = match r.get(Table::Members, &by)? {
                        Some(m) => m.get("name").and_then(Value::as_str).unwrap_or("Someone").to_owned(),
                        None => "Someone".to_owned(),
                    };
                    names.insert(by.clone(), name);
                }
                let mut item = doc.clone();
                item.remove("markdown");
                item.remove("blocks");
                super::project_doc_successor(r, &ac, me, &mut item)?;
                item.insert("docType".into(), json!(doc.get("docType").and_then(Value::as_str).unwrap_or("note")));
                item.insert("status".into(), json!(doc.get("status").and_then(Value::as_str).unwrap_or("draft")));
                item.insert("shownStatus".into(), shown_status(doc, now));
                match place.folder_id {
                    Some(f) => item.insert("effectiveFolderId".into(), json!(f)),
                    None => item.remove("effectiveFolderId"),
                };
                let excerpt = markdown_text(&doc_body_or_markdown(doc)?);
                item.insert("excerpt".into(), json!(first_units(&excerpt, 160)));
                item.insert("updatedByLabel".into(), json!(names[&by]));
                let Some(row) = check(&viewer, doc.clone(), &in_workspace) else { continue };
                page.push(row.map(|_| Value::Object(item)));
                if page.len() >= limit {
                    break 'walk;
                }
            }
            if read >= PAGE_ROWS_READ {
                break 'walk;
            }
        }
        if rows.len() < batch_size {
            is_done = true;
            break;
        }
    }
    let cursor = match (is_done, pos.creation) {
        (true, _) => String::new(),
        (false, c) => encode_cursor(&scope, &json!({ "creationTime": c.map(js_number), "skip": pos.skip })),
    };
    Ok(Visible::from_rows(page)
        .flatten()
        .map(|page| json!({ "page": page, "isDone": is_done, "continueCursor": cursor })))
}

/// `doc.blocks ? richText(doc.blocks) : markdown`, the text an excerpt is cut from. (`docBody`
/// reads Markdown through markdownText first; the excerpt applies it once to either.)
fn doc_body_or_markdown(doc: &Doc) -> AppResult<String> {
    if truthy(doc.get("blocks")) {
        doc_body(doc)
    } else {
        Ok(str_of(doc, "markdown").to_owned())
    }
}

/// `s.slice(0, n)` in UTF-16 units. A pair cut in half keeps its first half there, which the browser
/// shows as U+FFFD; a Rust string cannot hold half a pair, so the half is U+FFFD here, as in
/// krnl-docs `snippet`.
fn first_units(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}
