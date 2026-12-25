//! The agent API's knowledge actions (agentApi.ts): the reads `docs`, `doc_read`,
//! `knowledge_search`, `knowledge_fetch`, `docs_page`, `doc_details` and `doc_revisions`, and the
//! writes `doc_metadata` and `doc_move`, each with the signature of an agent API action. The agent
//! API's action table (agent_api/mod.rs `action_of`) names each of them.

use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::access::{check, Visible};
use krnl_core::{id::is_id_of, AppError, AppResult, Table};
use krnl_docs::knowledge::{markdown_text, stored_blocks_text};
use krnl_store::{Doc, Index, Order, PageWords, Read, Write};
use serde_json::{json, Map, Value};

use super::details::{details_for, first_units, revisions_for, RevisionsArgs};
use super::edit::{move_for, update_metadata_for, MetadataArgs, MoveArgs};
use super::page::{page_for, DocType, PageArgs, Status};
use super::search::{fetch_for, search_for, Kind, SearchArgs, KINDS};
use crate::access::{access, ask_page, folder_path, in_workspace, viewer_for, Access, Feature, Level};
use crate::functions::agent_api::args::{need, optional_ref, str, Args, TEXT_MAX};
use crate::functions::agent_api::names::{folder_for, project_for};
use crate::functions::agent_api::shapes::iso;
use crate::functions::agent_api::Verified;
use crate::functions::js::{js_len, js_space};
use crate::functions::paging::PageOpts;
use crate::functions::str_of;
use crate::rpc::Ctx;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// TS: agentApi.ts:1167
const KNOWLEDGE_DOC_TYPES: [&str; 5] = ["note", "brief", "decision", "procedure", "reference"];
const KNOWLEDGE_STATUSES: [&str; 4] = ["draft", "in_review", "approved", "superseded"];

/// TS: agentApi.ts:1170 knowledgeText.
pub(crate) fn knowledge_text<'a>(a: &'a Args, key: &str, max: usize, required: bool) -> AppResult<Option<&'a str>> {
    let Some(value) = a.get(key) else {
        return if required { Err(bad(format!("{key} is required"))) } else { Ok(None) };
    };
    match value {
        Value::String(s) if js_len(s) <= max && !(required && crate::functions::js::js_trim(s).is_empty()) => {
            Ok(Some(s))
        }
        _ => Err(bad(format!("{key} must be nonempty text of at most {max} characters"))),
    }
}

/// TS: agentApi.ts:1178 knowledgeEnum.
pub(crate) fn knowledge_enum<'a>(a: &'a Args, key: &str, values: &[&str]) -> AppResult<Option<&'a str>> {
    match a.get(key) {
        None => Ok(None),
        Some(Value::String(s)) if values.contains(&s.as_str()) => Ok(Some(s)),
        Some(_) => Err(bad(format!("Invalid {key}: use {}", values.join(", ")))),
    }
}

/// TS: agentApi.ts:1184 knowledgePagination: `limit` (default 30) and `cursor`.
fn pagination(a: &Args) -> AppResult<PageOpts> {
    let num_items = match a.get("limit") {
        None | Some(Value::Null) => 30.0,
        Some(v) => v
            .as_f64()
            .filter(|n| n.fract() == 0.0 && (1.0..=100.0).contains(n))
            .ok_or_else(|| bad("limit must be an integer from 1 to 100"))?,
    };
    let cursor = match a.get("cursor") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if js_len(s) <= 32_000 => Some(s.clone()),
        Some(_) => return Err(bad("Invalid cursor")),
    };
    serde_json::from_value(json!({ "numItems": num_items, "cursor": cursor }))
        .map_err(|e| AppError::Internal(anyhow::anyhow!("pagination options: {e}")))
}

/// `f` of a visible answer, which may fail.
fn try_map<T, U>(v: Visible<T>, f: impl FnOnce(T) -> AppResult<U>) -> AppResult<Visible<U>> {
    let mut failed = None;
    let out = v.map(|t| f(t).map_err(|e| failed = Some(e)).ok());
    match failed {
        Some(e) => Err(e),
        None => Ok(out.map(|u| u.expect("a value when nothing failed"))),
    }
}

/// TS: hub/convex/agentApi.ts:1195 knowledgeOrigin. D7 uses the core's configured MCP origin.
pub(crate) fn knowledge_origin(ctx: &Ctx) -> Option<url::Url> {
    ctx.app.mcp.origin().ok().and_then(|origin| url::Url::parse(&origin).ok())
}

pub(crate) fn absolute(url: &str, origin: Option<&url::Url>) -> AppResult<String> {
    match origin {
        Some(origin) => origin.join(url).map(String::from).map_err(|e| AppError::Internal(e.into())),
        None => Ok(url.to_owned()),
    }
}

/// `updatedAt` as `new Date(updatedAt).toISOString()`.
fn updated_iso(v: &Map<String, Value>) -> AppResult<Value> {
    Ok(json!(iso(v.get("updatedAt").and_then(Value::as_f64).unwrap_or(f64::NAN))?))
}

/// TS: agentApi.ts:1225 knowledge_search: one compact entry per hit, its url and revision the citation.
pub fn knowledge_search(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, knowledge_text(a, "project", 200, false)?)?;
    let q = knowledge_text(a, "query", 500, true)?.unwrap_or_default().to_owned();
    let kinds: Vec<&str> = KINDS.iter().map(|k| k.name()).collect();
    let kind = knowledge_enum(a, "type", &kinds)?.and_then(Kind::parse);
    let pagination_opts = pagination(a)?;
    // Without a project, an agent searches the whole workspace, as an explicit choice.
    let args = SearchArgs {
        workspace_id: str_of(me, "workspaceId").to_owned(),
        project_id: project.as_ref().map(|p| id(p).to_owned()),
        workspace: if project.is_some() { None } else { Some(true) },
        q,
        pagination_opts,
        kind,
    };
    let result = search_for(ctx, r, me, &args)?;
    let origin = knowledge_origin(ctx);
    try_map(result, |v| {
        let mut results = Vec::new();
        for hit in v["page"].as_array().into_iter().flatten() {
            let hit = hit.as_object().expect("a hit is an object");
            let mut out = Map::new();
            for k in ["type", "id", "title", "snippet", "projectId", "folderId"] {
                if let Some(x) = hit.get(k) {
                    out.insert(k.into(), x.clone());
                }
            }
            out.insert("url".into(), json!(absolute(hit["url"].as_str().unwrap_or_default(), origin.as_ref())?));
            if hit["type"] == "doc" {
                for k in ["revision", "status", "docType"] {
                    if let Some(x) = hit.get(k) {
                        out.insert(k.into(), x.clone());
                    }
                }
            }
            out.insert("updatedAt".into(), updated_iso(hit)?);
            results.push(Value::Object(out));
        }
        let done = v["isDone"] == true;
        let next = if done { Value::Null } else { v["continueCursor"].clone() };
        Ok(json!({ "results": results, "isDone": done, "nextCursor": next }))
    })
}

/// TS: agentApi.ts:1244 knowledge_fetch.
pub fn knowledge_fetch(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let wanted = knowledge_text(a, "id", 200, true)?.unwrap_or_default();
    let hit = fetch_for(ctx, r, me, wanted)?;
    let origin = knowledge_origin(ctx);
    try_map(hit, |v| {
        let Value::Object(mut v) = v else { unreachable!("a hit is an object") };
        let updated = updated_iso(&v)?;
        let url = absolute(v["url"].as_str().unwrap_or_default(), origin.as_ref())?;
        let full = format!("{}:{}", v["type"].as_str().unwrap_or_default(), v["id"].as_str().unwrap_or_default());
        v.insert("id".into(), json!(full));
        v.insert("url".into(), json!(url));
        v.insert("updatedAt".into(), updated);
        Ok(Value::Object(v))
    })
}

/// A value `knowledge_enum` has already checked, as the library's own type.
fn parsed<T: serde::de::DeserializeOwned>(v: Option<&str>) -> AppResult<Option<T>> {
    v.map(|s| serde_json::from_value(json!(s)).map_err(|e| AppError::Internal(e.into()))).transpose()
}

/// TS: agentApi.ts:1253 docs_page: the library's list, with each page's opening words, its id and a cursor alias.
pub fn docs_page(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, knowledge_text(a, "project", 200, false)?)?;
    let ac = access(ctx, r, me);
    let folder = folder_for(&ac, project.as_ref(), knowledge_text(a, "folder", 200, false)?)?;
    let archived = match a.get("archived") {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => return Err(bad("archived must be a boolean")),
    };
    let pagination_opts = pagination(a)?;
    let doc_type = knowledge_enum(a, "docType", &KNOWLEDGE_DOC_TYPES)?;
    let status = knowledge_enum(a, "status", &KNOWLEDGE_STATUSES)?;
    let tag = knowledge_text(a, "tag", 100, false)?;
    let args = PageArgs {
        workspace_id: str_of(me, "workspaceId").to_owned(),
        project_id: project.as_ref().map(|p| id(p).to_owned()),
        pagination_opts,
        doc_type: parsed::<DocType>(doc_type)?,
        status: parsed::<Status>(status)?,
        tag: tag.map(str::to_owned),
        archived,
        // `folderId: folder?._id`: undefined when no folder is named, so every page is listed.
        folder_id: folder.as_ref().map(|f| Some(id(f).to_owned())),
        folder_ids: None,
    };
    let result = page_for(ctx, r, me, &args)?;
    try_map(result, |mut v| {
        // TS: hub/convex/knowledge.ts:1247 agentPageFor
        for doc in v["page"].as_array_mut().into_iter().flatten() {
            project_agent_doc(doc);
            if let Some(words) = r.page_words(doc["_id"].as_str().unwrap_or_default())? {
                doc["excerpt"] = json!(excerpt(words)?);
            }
        }
        let documents: Vec<Value> = v["page"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|d| {
                let mut d = d.clone();
                d["id"] = d["_id"].clone();
                d
            })
            .collect();
        let done = v["isDone"] == true;
        v["documents"] = json!(documents);
        v["nextCursor"] = if done { Value::Null } else { v["continueCursor"].clone() };
        Ok(v)
    })
}

/// The first 160 units of what a page says.
fn excerpt(page: PageWords) -> AppResult<String> {
    let words = stored_blocks_text(page.blocks.as_deref())?.unwrap_or(page.markdown);
    Ok(first_units(&markdown_text(&words), 160))
}

/// What a list says of a page, and what its place is told by. Its words are most of what there is to read of it.
const LISTED: &[&str] = &[
    "workspaceId",
    "projectId",
    "folderId",
    "parentId",
    "databaseRowId",
    "databaseTemplateId",
    "archived",
    "title",
    "updatedAt",
];

/// TS: agentApi.ts:2066 docs: the docs of a project (or the workspace's own), each with its folder.
pub fn docs(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, str(a, "project", TEXT_MAX)?)?;
    let ac = access(ctx, r, me);
    let project_id = project.as_ref().map(|p| id(p).to_owned());
    if ac.perms(project_id.as_deref())?.get(Feature::Docs) < Level::View {
        return Err(AppError::app("forbidden", "This agent cannot read docs here"));
    }
    let want = folder_for(&ac, project.as_ref(), str(a, "folder", 200)?)?;
    let by_id: RefCell<HashMap<String, Doc>> = RefCell::default();
    let placed: RefCell<HashMap<String, Option<String>>> = RefCell::default();
    let viewer = viewer_for(me);
    let keep = |d: &Doc| -> AppResult<bool> {
        by_id.borrow_mut().insert(id(d).to_owned(), d.clone());
        if crate::functions::js::truthy(d.get("archived")) {
            return Ok(false);
        }
        let place = ac.list_place(d, Some(&by_id.borrow()))?;
        if !ac.open(place.folder_id.as_deref())?
            || want.as_ref().is_some_and(|w| place.folder_id.as_deref() != Some(id(w)))
        {
            return Ok(false);
        }
        placed.borrow_mut().insert(id(d).to_owned(), place.folder_id);
        Ok(true)
    };
    let pages = r.pages_made_in(str_of(me, "workspaceId"), project_id.as_deref(), LISTED)?;
    let (rows, _) = ask_page(pages, &viewer, keep, 500)?;
    // The words of a page are read only to be counted, in the order the pages lie in the store.
    let mut ids: Vec<&str> = rows.iter().map(|page| id(page.get())).collect();
    ids.sort_unstable();
    let mut words = HashMap::new();
    for page in ids {
        let says = r.page_words(page)?.map(|words| words.markdown).unwrap_or_default();
        words.insert(page.to_owned(), says.split(js_space).filter(|w| !w.is_empty()).count());
    }
    let folders = ac.folders()?;
    let placed = placed.into_inner();
    let mut out = Vec::new();
    for row in rows {
        let d = row.get();
        let mut entry = Map::new();
        entry.insert("id".into(), json!(id(d)));
        entry.insert("title".into(), d.get("title").cloned().unwrap_or(Value::Null));
        if let Some(path) = placed.get(id(d)).and_then(|f| folder_path(&folders, f.as_deref())) {
            entry.insert("folder".into(), json!(path));
        }
        entry.insert("updated".into(), json!(iso(d.get("updatedAt").and_then(Value::as_f64).unwrap_or(f64::NAN))?));
        entry.insert("words".into(), json!(words[id(d)]));
        out.push(row.map(|_| Value::Object(entry)));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::from))
}

/// TS: agentApi.ts:2091 doc_read: a page's Markdown, by id or title.
pub fn doc_read(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let d = doc_for(ctx, r, me, a, false)?;
    Ok(d.map(|d| json!({ "id": d["_id"], "title": d["title"], "markdown": d["markdown"] })))
}

/// Whether the member sees a page where it is filed.
fn sees(ac: &Access, me: &Doc, x: &Doc) -> AppResult<bool> {
    Ok(str_of(x, "workspaceId") == str_of(me, "workspaceId")
        && ac.can(&ac.doc_place(x, None)?, Feature::Docs, Level::View)?)
}

/// TS: agentApi.ts:792 inProject: an item found by its id, checked against the project the call
/// names too. Called once the caller is known to see the item, so the refusal tells nothing new.
fn in_project(ctx: &Ctx, r: &Read, me: &Doc, project_ref: Option<&str>, item: &Doc, what: &str) -> AppResult<()> {
    if let Some(project) = project_for(ctx, r, me, project_ref)? {
        if item.get("projectId").and_then(Value::as_str) != Some(id(&project)) {
            return Err(bad(format!("That {what} is not in {}", str_of(&project, "name"))));
        }
    }
    Ok(())
}

/// TS: agentApi.ts:3068 docFor: the page a call names by id, or by a title one visible page in
/// the project has. A title that cannot be resolved safely is refused, never guessed.
pub(crate) fn doc_for(ctx: &Ctx, r: &Read, me: &Doc, a: &Args, creating: bool) -> AppResult<Visible<Doc>> {
    let reference = need(a, "id")?;
    // Read first, so a project that is not text is refused when the id finds the doc too.
    let project_ref = optional_ref(a, "project", TEXT_MAX)?;
    let ac = access(ctx, r, me);
    let viewer = viewer_for(me);
    let missing = || AppError::app("not_found", format!("No doc \"{reference}\". The docs tool lists them."));
    let unresolved = || bad("Cannot resolve this title safely; use a document ID from docs_page.");
    let shown = |d: Doc| check(&viewer, d, &in_workspace).ok_or_else(missing);
    if is_id_of(reference, Table::Docs) {
        let Some(doc) = r.get(Table::Docs, reference)? else { return Err(missing()) };
        if !sees(&ac, me, &doc)? {
            return Err(missing());
        }
        in_project(ctx, r, me, project_ref, &doc, "doc")?;
        return shown(doc);
    }
    let project = project_for(ctx, r, me, project_ref)?;
    let project_id = project.as_ref().map(id);
    let choose = |rows: &[Doc]| -> AppResult<Option<Doc>> {
        let matches: Vec<&Doc> =
            rows.iter().filter(|d| d.get("projectId").and_then(Value::as_str) == project_id).collect();
        let mut visible = Vec::new();
        for d in &matches {
            if !crate::functions::js::truthy(d.get("archived")) && sees(&ac, me, d)? {
                visible.push(*d);
            }
        }
        if visible.len() > 1 {
            return Err(unresolved());
        }
        if let Some(d) = visible.first() {
            return Ok(Some((*d).clone()));
        }
        // Reads keep inaccessible titles indistinguishable from missing ones. A title write must
        // not read that absence as permission to create a duplicate.
        if !matches.is_empty() {
            return Err(if creating { unresolved() } else { missing() });
        }
        Ok(None)
    };
    let anyone = krnl_core::access::Viewer { user_id: String::new(), memberships: Default::default() };
    let all = |_: &krnl_core::access::Viewer, _: &Doc| true;
    let range = Index::get(Table::Docs, "by_workspaceId_and_title")?
        .eq("workspaceId", str_of(me, "workspaceId"))
        .eq("title", reference);
    // Candidates, each checked by `choose`.
    let exact: Vec<Doc> = r
        .walk(&range, Order::Asc, None)?
        .visible_take(&anyone, &all, 501)
        .into_iter()
        .map(Visible::into_inner)
        .collect();
    if exact.len() > 500 {
        return Err(unresolved());
    }
    if let Some(d) = choose(&exact)? {
        return shown(d);
    }
    // Case-insensitive legacy lookup has no normalised-title index. A saturated scan cannot prove
    // absence or uniqueness, so it must never authorise creation.
    let scanned: Vec<Doc> = r
        .pages_made_in(str_of(me, "workspaceId"), project_id, LISTED)?
        .visible_take(&anyone, &all, 501)
        .into_iter()
        .map(Visible::into_inner)
        .collect();
    if scanned.len() > 500 {
        return Err(unresolved());
    }
    let lower = reference.to_lowercase();
    let legacy: Vec<Doc> = scanned.into_iter().filter(|d| str_of(d, "title").to_lowercase() == lower).collect();
    match choose(&legacy)? {
        Some(d) => shown(r.get(Table::Docs, id(&d))?.ok_or_else(missing)?),
        None => Err(missing()),
    }
}

/// TS: agentApi.ts:1265 doc_details: a page's details, metadata only (doc_read returns the content).
pub fn doc_details(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let doc = doc_for(ctx, r, me, a, false)?;
    let result =
        details_for(ctx, r, me, id(doc.get()))?.ok_or_else(|| AppError::app("not_found", "No such document"))?;
    // TS: hub/convex/knowledge.ts:1267 projectAgentDetails
    Ok(result.map(|mut v| {
        for field in ["doc", "parent", "successor"] {
            project_agent_doc(&mut v[field]);
        }
        for field in ["children", "links", "backlinks"] {
            for doc in v[field].as_array_mut().into_iter().flatten() {
                project_agent_doc(doc);
            }
        }
        v
    }))
}

/// Agent metadata keeps the page content out too. TS: hub/convex/knowledge.ts:1257.
fn project_agent_doc(doc: &mut Value) {
    if let Some(doc) = doc.as_object_mut() {
        doc.remove("markdown");
        doc.remove("blocks");
        doc.remove("searchTail");
    }
}

/// `Number.isSafeInteger(v) && v >= min` for an untyped argument.
fn whole_at_least(v: &Value, min: f64) -> bool {
    v.as_f64().is_some_and(|n| super::safe_integer(n) && n >= min)
}

/// TS: agentApi.ts:1318 doc_revisions: a page's revisions, or one with its content, and a cursor alias.
pub fn doc_revisions(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let doc = doc_for(ctx, r, me, a, false)?;
    let revision = match a.get("revision") {
        None => None,
        Some(v) if whole_at_least(v, 1.0) => v.as_f64(),
        Some(_) => return Err(bad("Invalid revision")),
    };
    let args = RevisionsArgs { doc_id: id(doc.get()).to_owned(), pagination_opts: pagination(a)?, revision };
    let result = revisions_for(ctx, r, me, &args)?;
    Ok(result.map(|mut v| {
        let done = v["isDone"] == true;
        v["revisions"] = v["page"].clone();
        v["nextCursor"] = if done { Value::Null } else { v["continueCursor"].clone() };
        v
    }))
}

/// A page named by id, or by title in a project: the `{ id, project }` docFor is given.
fn named(reference: &str, project: Option<&Value>) -> Args {
    let mut out = Args::new();
    out.insert("id".into(), json!(reference));
    if let Some(p) = project {
        out.insert("project".into(), p.clone());
    }
    out
}

/// TS: agentApi.ts:1275 doc_metadata: a page's details and review status, as the details panel
/// saves them.
pub fn doc_metadata(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let doc = doc_for(ctx, w, me, a, false)?;
    let expected_revision = match a.get("expectedRevision") {
        None => None,
        Some(v) if whole_at_least(v, 0.0) => v.as_f64(),
        Some(_) => return Err(bad("Invalid expectedRevision")),
    };
    let expected_metadata_version = match a.get("expectedMetadataVersion") {
        None => None,
        Some(v) if whole_at_least(v, 0.0) => v.as_f64(),
        Some(_) => return Err(bad("Invalid metadata version")),
    };
    let tags = match a.get("tags") {
        None => None,
        Some(Value::Array(items)) if items.iter().all(Value::is_string) => {
            Some(items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>())
        }
        Some(_) => return Err(bad("tags must be an array of text")),
    };
    if tags.is_some() && expected_metadata_version.is_none() {
        return Err(bad("expectedMetadataVersion is required when replacing tags"));
    }
    let review_due_at = match a.get("reviewDueAt") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(v) => Some(Some(v.as_f64().ok_or_else(|| bad("Invalid reviewDueAt"))?)),
    };
    let source_url = match a.get("sourceUrl") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(s)) if js_len(s) <= 4000 => Some(Some(s.clone())),
        Some(_) => return Err(bad("Invalid sourceUrl")),
    };
    let superseded_by = match a.get("supersededBy") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(_) => {
            // A successor named by title is looked for in the project given; one given by id may
            // be in any the agent sees.
            let next = knowledge_text(a, "supersededBy", 200, true)?.unwrap_or_default();
            let project = if is_id_of(next, Table::Docs) { None } else { a.get("project") };
            let successor = doc_for(ctx, w, me, &named(next, project), false)?;
            Some(Some(id(successor.get()).to_owned()))
        }
    };
    let doc_type = parsed::<DocType>(knowledge_enum(a, "docType", &KNOWLEDGE_DOC_TYPES)?)?;
    let status = parsed::<Status>(knowledge_enum(a, "status", &KNOWLEDGE_STATUSES)?)?;
    update_metadata_for(
        ctx,
        w,
        me,
        MetadataArgs {
            doc_id: id(doc.get()).to_owned(),
            doc_type,
            expected_revision,
            expected_metadata_version,
            status,
            tags,
            review_due_at,
            source_url,
            superseded_by,
        },
    )?;
    Ok(doc.map(|d| json!({ "ok": true, "docId": d["_id"] })))
}

/// TS: agentApi.ts:1307 doc_move: a page under another page, or a top page in a folder.
pub fn doc_move(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let doc = doc_for(ctx, w, me, a, false)?;
    let parent = match a.get("parentId") {
        None => return Err(bad("parentId is required; use null for a top page")),
        Some(Value::Null) => None,
        Some(_) => {
            let reference = knowledge_text(a, "parentId", 200, true)?.unwrap_or_default();
            Some(doc_for(ctx, w, me, &named(reference, doc.get().get("projectId")), false)?)
        }
    };
    let project = match doc.get().get("projectId").and_then(Value::as_str) {
        Some(p) => w.get(Table::Projects, p)?,
        None => None,
    };
    let ac = access(ctx, w, me);
    let folder = folder_for(&ac, project.as_ref(), knowledge_text(a, "folder", 200, false)?)?;
    let folder = match folder {
        Some(f) => Some(check(&viewer_for(me), f, &in_workspace).ok_or_else(|| bad("Invalid folder"))?),
        None => None,
    };
    let parent_id = parent.as_ref().map(|p| id(p.get()).to_owned());
    move_for(
        ctx,
        w,
        me,
        MoveArgs {
            doc_id: id(doc.get()).to_owned(),
            parent_id,
            folder_id: Some(folder.as_ref().map(|f| id(f.get()).to_owned())),
        },
    )?;
    let parent = Visible::from_rows(parent.into_iter().collect()).flatten();
    let folder = Visible::from_rows(folder.into_iter().collect()).flatten();
    Ok(doc.zip(parent).zip(folder).map(|((d, parent), folder)| {
        let mut out = json!({ "ok": true, "docId": d["_id"], "parentId": Value::Null });
        if let Some(p) = parent.first() {
            out["parentId"] = p["_id"].clone();
        }
        if let Some(f) = folder.first() {
            out["folderId"] = f["_id"].clone();
        }
        out
    }))
}
