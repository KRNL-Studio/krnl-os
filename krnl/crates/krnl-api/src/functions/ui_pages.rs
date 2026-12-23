//! Knowledge App Pages (`uiPages`) and sandboxed widgets (`uiWidgets`): the store behind the Intelligent UI
//! (docs/VISION-AND-ARCHITECTURE.md, Phase 2, deliverable 1; the contract is
//! hub/src/components/intelligent-ui/schema.ts and widgetBridge.ts).
//!
//! A page is a versioned Tier 1 layout spec (`specVersion: 1`) bound to databases by their stable ids. It is
//! filed like a database (a workspace, an optional project and folder) and may be pinned in Knowledge, or it
//! lives inside a doc (`embeddedInDocId`) and then has no place of its own: it is wherever that doc is now,
//! read live on every call, so moving the doc moves the page and one whose doc is gone reads as gone. A
//! widget is a versioned Tier 2 bundle (`htmlBundle`) with the manifest of the reads it declares and the
//! actions it may ask for, filed in a workspace, project or folder.
//!
//! Every write is checked in full before anything is stored: the spec's shape and caps first (ui_spec.rs),
//! then its size, the widgets it embeds (by manifest only, at most MAX_PAGE_WIDGETS of them and
//! MAX_PAGE_WIDGET_BYTES of markup together), and every database it names, which must be one of this
//! workspace's that the writer can see, and edit where the page writes (a button's action, a widget grant).
//! Access is the docs feature's: viewers read, editors and up write, inside the folders that let them in.
//! Each row carries a `version` that every change advances: a change names the version it was made
//! against, and one made against an older version is refused (`conflict`), never merged.
//!
//! Queries read through the store, so the live updates that tell open windows to read again come with
//! every write here, as for any other table.

use std::collections::{BTreeMap, HashSet};

use krnl_core::access::{check, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_docs::document::blocks_node;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, nullable, optional};
use super::js::{js_len, js_trim, truthy};
use super::prosemirror::{commit_prepared_document, live_document, replace_step, settle_edits};
use super::ui_spec::{
    describe, find_widget, is_valid_slug, manifest_bindings, page_bindings, validate_html_bundle, validate_manifest,
    validate_page_spec, widget_refs, Binding, Issue,
};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, ask_page, assert_can_at, in_workspace, live_project, member_of, require_member, viewer_for, visible_folder,
    Access, Feature, Level, Place, UNRESOLVED,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("uiPages:create", Run::Mutation(create_rpc)),
    ("uiPages:update", Run::Mutation(update_rpc)),
    ("uiPages:get", Run::Query(get_rpc)),
    ("uiPages:list", Run::Query(list_rpc)),
    ("uiPages:remove", Run::Mutation(remove_rpc)),
    ("uiPages:search", Run::Query(search_rpc)),
    ("uiWidgets:save", Run::Mutation(save_widget_rpc)),
    ("uiWidgets:get", Run::Query(get_widget_rpc)),
    ("uiWidgets:list", Run::Query(list_widgets_rpc)),
    ("uiWidgets:remove", Run::Mutation(remove_widget_rpc)),
];

/// The only spec version there is (schema.ts `UiPageSpecV1`).
pub(crate) const SPEC_VERSION: u32 = 1;
/// A page's spec as JSON, its own widgets' markup included.
pub(crate) const MAX_SPEC_BYTES: usize = 1024 * 1024;
pub(crate) const TITLE_MAX: usize = 200;
pub(crate) const ICON_MAX: usize = 64;
/// Rows a listing returns at most.
pub(crate) const LIST_MAX: usize = 500;
/// The most stored widgets one page may embed, each counted once however many blocks show it.
pub(crate) const MAX_PAGE_WIDGETS: usize = 16;
/// The most markup those stored widgets may come to together, as a page is saved and as it is read.
pub(crate) const MAX_PAGE_WIDGET_BYTES: usize = 2 * 1024 * 1024;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// A spec, manifest or bundle that failed its checks: every problem, with its path.
pub(crate) fn invalid(what: &str, issues: Vec<Issue>) -> AppError {
    AppError::AppWithData {
        code: "bad_request",
        message: describe(what, &issues),
        data: vec![("errors", Value::Array(issues.iter().map(Issue::json).collect()))],
    }
}

fn stale(noun: &str, version: f64) -> AppError {
    let version = version as i64;
    AppError::AppWithData {
        code: "conflict",
        message: format!(
            "This {noun} changed after you read it: it is at version {version}. Read it again and make your change to that version."
        ),
        data: vec![("version", json!(version))],
    }
}

fn version_of(row: &Doc) -> f64 {
    row.get("version").and_then(Value::as_f64).unwrap_or(0.0)
}

/// The version a change moves a row to, kept a whole number in the row and on the wire.
fn next_version(row: &Doc) -> i64 {
    version_of(row) as i64 + 1
}

fn text(row: &Doc, key: &str) -> Option<String> {
    row.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// A title as stored: trimmed, at most 200 characters, never empty.
fn clean_title(title: &str) -> AppResult<String> {
    let t = js_trim(title);
    if t.is_empty() {
        return Err(bad("A page needs a title"));
    }
    if js_len(t) > TITLE_MAX {
        return Err(bad(format!("A title can be at most {TITLE_MAX} characters")));
    }
    Ok(t.to_owned())
}

fn clean_icon(icon: &str) -> AppResult<String> {
    let i = js_trim(icon);
    if js_len(i) > ICON_MAX || i.chars().any(char::is_control) {
        return Err(bad(format!("An icon is an emoji or a name of at most {ICON_MAX} characters")));
    }
    Ok(i.to_owned())
}

fn check_slug(slug: &str) -> AppResult<()> {
    if is_valid_slug(slug) {
        Ok(())
    } else {
        Err(bad("A slug is up to 64 lower-case letters, digits and hyphens, starting with a letter or digit"))
    }
}

/// The live row of `table` with this slug in the workspace, if any.
pub(crate) fn by_slug(r: &Read, table: Table, workspace_id: &str, slug: &str) -> AppResult<Option<Doc>> {
    let range = Index::get(table, "by_workspaceId_and_slug")?.eq("workspaceId", workspace_id).eq("slug", slug);
    let rows = r.walk(&range, Order::Asc, None)?;
    let first = rows.filter(|row| !truthy(row.get("archived"))).visible_take(&anyone(), &any_row, 1).into_iter().next();
    Ok(first.map(|row| row.into_inner()))
}

/// The policy of a read whose caller is checked on its own (`page_for`, `widget_for`).
fn any_row(_: &krnl_core::access::Viewer, _: &Doc) -> bool {
    true
}

fn anyone() -> krnl_core::access::Viewer {
    krnl_core::access::Viewer { user_id: String::new(), memberships: Default::default() }
}

/// Where something new goes: a project of this workspace and a folder of it that lets the member in, where
/// they can edit docs.
pub(crate) fn place_for(
    ctx: &Ctx,
    w: &Read,
    me: &Doc,
    project_id: Option<&str>,
    folder_id: Option<&str>,
    noun: &str,
) -> AppResult<Place> {
    let workspace_id = str_of(me, "workspaceId");
    if let Some(p) = project_id {
        id_arg(p, Table::Projects, "projectId")?;
        if live_project(w, p)?.is_none_or(|p| str_of(&p, "workspaceId") != workspace_id) {
            return Err(AppError::app("not_found", "No such project"));
        }
    }
    if let Some(f) = folder_id {
        id_arg(f, Table::Folders, "folderId")?;
        if project_id.is_none() {
            return Err(bad("Folders belong to projects"));
        }
        visible_folder(&access(ctx, w, me), f, project_id)?;
    }
    let place =
        Place { project_id: project_id.map(str::to_owned), folder_id: folder_id.map(str::to_owned), row_id: None };
    assert_can_at(ctx, w, me, &place, Feature::Docs, Level::Edit, noun)?;
    Ok(place)
}

/// Where a doc is now, for what is inside it: one of this workspace's that is live, in a live project, and
/// filed somewhere that resolves. Anything else is None, so what is inside a gone doc is gone too.
fn host_place(ac: &Access, r: &Read, me: &Doc, doc_id: &str) -> AppResult<Option<Place>> {
    if !is_id_of(doc_id, Table::Docs) {
        return Ok(None);
    }
    let Some(doc) = r.get(Table::Docs, doc_id)? else { return Ok(None) };
    if doc.get("workspaceId") != me.get("workspaceId") || truthy(doc.get("archived")) {
        return Ok(None);
    }
    if let Some(p) = doc.get("projectId").and_then(Value::as_str) {
        if live_project(r, p)?.is_none() {
            return Ok(None);
        }
    }
    // A host that cannot be placed now (a database page whose row or template is gone) is no place at all:
    // its pages are out of reach, one by one, and a listing goes on past them.
    let place = match ac.doc_place(&doc, None) {
        Ok(place) => place,
        Err(AppError::App { code: "not_found" | "forbidden", .. }) => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok((place.folder_id.as_deref() != Some(UNRESOLVED)).then_some(place))
}

/// Where a page is, read live: its own place, or its host doc's as that doc is filed now. None when the
/// page's project or host doc is gone, so it fails closed.
pub(crate) fn page_place(ac: &Access, r: &Read, me: &Doc, page: &Doc) -> AppResult<Option<Place>> {
    if let Some(doc) = page.get("embeddedInDocId").and_then(Value::as_str) {
        return host_place(ac, r, me, doc);
    }
    if let Some(p) = page.get("projectId").and_then(Value::as_str) {
        if live_project(r, p)?.is_none() {
            return Ok(None);
        }
    }
    Ok(Some(Place::of(page)))
}

// ---------------------------------------------------------------------------------------------------------
// Bindings

/// A database a binding names, as the member may see it: one of this workspace's, live, that they can view
/// (or edit, when `need` says so). Anything else reads as not there, so no other workspace's ids leak.
pub(crate) fn bound_database(ac: &Access, r: &Read, me: &Doc, id: &str, need: Level) -> AppResult<Option<Doc>> {
    if !is_id_of(id, Table::Databases) {
        return Ok(None);
    }
    let Some(db) = r.get(Table::Databases, id)? else { return Ok(None) };
    if truthy(db.get("archived")) || db.get("workspaceId") != me.get("workspaceId") {
        return Ok(None);
    }
    if let Some(p) = db.get("projectId").and_then(Value::as_str) {
        if live_project(r, p)?.is_none() {
            return Ok(None);
        }
    }
    Ok(ac.can(&Place::of(&db), Feature::Docs, need)?.then_some(db))
}

fn find_property<'d>(db: &'d Doc, id: &str) -> Option<&'d Value> {
    db.get("properties")?.as_array()?.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(id))
}

/// Every binding must name one of this workspace's databases the member can reach (and edit, for a write
/// target), properties it has of the type the binding needs, and for a row change a live row of it.
pub(crate) fn check_bindings(ctx: &Ctx, r: &Read, me: &Doc, bindings: &[Binding]) -> AppResult<Vec<Issue>> {
    let ac = access(ctx, r, me);
    let mut issues = vec![];
    let mut seen: BTreeMap<(String, bool), Option<Doc>> = BTreeMap::new();
    for b in bindings {
        let key = (b.database_id.clone(), b.write);
        if !seen.contains_key(&key) {
            let need = if b.write { Level::Edit } else { Level::View };
            seen.insert(key.clone(), bound_database(&ac, r, me, &b.database_id, need)?);
        }
        let Some(db) = &seen[&key] else {
            let why = if b.write { " that you can edit" } else { "" };
            issues.push(Issue::new(
                format!("{}.databaseId", b.path),
                format!("No database {} in this workspace{why}", b.database_id),
            ));
            continue;
        };
        for p in &b.properties {
            match find_property(db, &p.id) {
                None => issues
                    .push(Issue::new(&p.path, format!("The database {} has no property {}", str_of(db, "name"), p.id))),
                Some(found) if !p.need.fits(found) => issues.push(Issue::new(
                    &p.path,
                    format!(
                        "{} is a {} property, and this needs {}",
                        found["name"].as_str().unwrap_or(&p.id),
                        found["type"].as_str().unwrap_or("different"),
                        p.need.describe()
                    ),
                )),
                Some(_) => {}
            }
        }
        if let Some(row) = &b.row_id {
            let live = is_id_of(row, Table::DatabaseRows)
                && r.get(Table::DatabaseRows, row)?.is_some_and(|x| {
                    !truthy(x.get("archived")) && x.get("databaseId").and_then(Value::as_str) == Some(&b.database_id)
                });
            if !live {
                issues.push(Issue::new(
                    format!("{}.rowId", b.path),
                    format!("The database {} has no row {row}", str_of(db, "name")),
                ));
            }
        }
    }
    Ok(issues)
}

/// How each binding of a stored page reads now: the database's and property's current names, or what is
/// missing or no longer the right type, for the renderer's "Repair binding" card and for an agent to fix.
fn binding_report(ac: &Access, r: &Read, me: &Doc, bindings: &[Binding]) -> AppResult<Vec<Value>> {
    let mut out = vec![];
    let mut seen: BTreeMap<String, Option<Doc>> = BTreeMap::new();
    for b in bindings {
        if !seen.contains_key(&b.database_id) {
            seen.insert(b.database_id.clone(), bound_database(ac, r, me, &b.database_id, Level::View)?);
        }
        let db = &seen[&b.database_id];
        let props: Vec<Value> = b
            .properties
            .iter()
            .map(|p| match db.as_ref().and_then(|d| find_property(d, &p.id)) {
                Some(found) => {
                    let status = if p.need.fits(found) { "ok" } else { "incompatible_type" };
                    let mut v = json!({ "path": p.path, "propertyId": p.id, "name": found["name"],
                                        "type": found["type"], "status": status });
                    if status != "ok" {
                        v["needs"] = json!(p.need.describe());
                    }
                    v
                }
                None => json!({ "path": p.path, "propertyId": p.id, "status": "missing_property" }),
            })
            .collect();
        let has = |s: &str| props.iter().any(|p| p["status"] == s);
        let status = match db {
            None => "missing_database",
            Some(_) if has("missing_property") => "missing_property",
            Some(_) if has("incompatible_type") => "incompatible_type",
            Some(_) => "ok",
        };
        let mut entry = json!({ "path": b.path, "databaseId": b.database_id, "status": status, "properties": props,
                                "write": b.write });
        if let Some(d) = db {
            entry["databaseName"] = d["name"].clone();
        }
        out.push(entry);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------------------
// Widgets

/// A stored widget's markup in bytes, as saved beside it, so a page counts it without reading it out.
fn bundle_bytes(row: &Doc) -> usize {
    row.get("bundleBytes")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or_else(|| row.get("htmlBundle").and_then(Value::as_str).map_or(0, str::len))
}

/// Each widget reference once, in the order the spec names them.
fn distinct(refs: Vec<(Option<String>, Option<String>)>) -> Vec<(Option<String>, Option<String>)> {
    let mut seen = HashSet::new();
    refs.into_iter().filter(|r| seen.insert(r.clone())).collect()
}

/// The stored widgets a page embeds, as far as the member may see them and as far as the page's budget
/// goes: definitions the renderer takes (`{id, manifest}`, and the markup only when `full`), and the ones
/// left out, with why.
struct Stored {
    defs: Vec<Value>,
    omitted: Vec<Value>,
}

/// A live widget of this workspace by id or slug, without its markup (left in SQLite: `get_without`), and
/// the markup's size in bytes as SQLite measures it.
fn widget_meta(r: &Read, workspace: &str, wid: Option<&str>, slug: Option<&str>) -> AppResult<Option<(Doc, usize)>> {
    let id = match (wid, slug) {
        (Some(id), _) if is_id_of(id, Table::UiWidgets) => id.to_owned(),
        (None, Some(slug)) => {
            let range =
                Index::get(Table::UiWidgets, "by_workspaceId_and_slug")?.eq("workspaceId", workspace).eq("slug", slug);
            let first = r
                .walk_projected(&range, Order::Asc, &["archived"])?
                .filter(|row| !truthy(row.get("archived")))
                .visible_take(&anyone(), &any_row, 1)
                .into_iter()
                .next();
            match first {
                Some(row) => str_of(row.get(), "_id").to_owned(),
                None => return Ok(None),
            }
        }
        _ => return Ok(None),
    };
    let Some((row, bytes)) = r.get_without(Table::UiWidgets, &id, "htmlBundle")? else { return Ok(None) };
    if str_of(&row, "workspaceId") != workspace || truthy(row.get("archived")) {
        return Ok(None);
    }
    if let Some(p) = row.get("projectId").and_then(Value::as_str) {
        if live_project(r, p)?.is_none() {
            return Ok(None);
        }
    }
    Ok(Some((row, bytes)))
}

/// Every stored widget `refs` names, in order. The refs past the page's cap are left out as they are named,
/// with nothing read for them; the others are read without their markup, kept when the member may see them
/// and they fit the page's byte budget, and only then, when `full`, is the markup read, for those alone.
fn stored_widgets(
    ac: &Access,
    r: &Read,
    me: &Doc,
    refs: &[(Option<String>, Option<String>)],
    full: bool,
) -> AppResult<Stored> {
    let workspace = str_of(me, "workspaceId");
    let mut seen = HashSet::new();
    let (mut defs, mut omitted, mut bytes) = (vec![], vec![], 0usize);
    for (i, (wid, slug)) in refs.iter().enumerate() {
        if i >= MAX_PAGE_WIDGETS {
            omitted.push(json!({ "widgetId": wid, "widgetSlug": slug, "reason": "too_many_widgets" }));
            continue;
        }
        let Some((row, size)) = widget_meta(r, workspace, wid.as_deref(), slug.as_deref())? else { continue };
        if !seen.insert(str_of(&row, "_id").to_owned()) || !ac.can(&Place::of(&row), Feature::Docs, Level::View)? {
            continue;
        }
        if bytes + size > MAX_PAGE_WIDGET_BYTES {
            omitted.push(json!({ "id": row["_id"], "slug": row["slug"], "bytes": size, "reason": "over_byte_budget" }));
            continue;
        }
        bytes += size;
        let mut def = json!({ "id": row["_id"], "manifest": row["manifest"] });
        if full {
            def["htmlBundle"] =
                r.get_field(Table::UiWidgets, str_of(&row, "_id"), "htmlBundle")?.unwrap_or(Value::Null);
        }
        defs.push(def);
    }
    Ok(Stored { defs, omitted })
}

/// What a widget is saved with.
pub(crate) struct SaveWidget {
    pub project_id: Option<String>,
    pub folder_id: Option<String>,
    pub manifest: Value,
    pub html_bundle: Value,
    pub title: Option<String>,
    pub description: Option<String>,
    /// The version a change was made to; none or 0 for a new widget.
    pub expected_version: Option<f64>,
}

/// Saves a widget by its manifest's slug: a new one at version 1, or a new version of the live one with that
/// slug, if `expected_version` is its version.
pub(crate) fn save_widget(ctx: &Ctx, w: &Write, me: &Doc, a: SaveWidget) -> AppResult<Doc> {
    validate_manifest(&a.manifest).map_err(|e| invalid("The widget manifest", e))?;
    validate_html_bundle(Some(&a.html_bundle)).map_err(|e| invalid("The widget", e))?;
    let workspace_id = str_of(me, "workspaceId").to_owned();
    let slug = a.manifest["slug"].as_str().unwrap_or_default().to_owned();
    let had = by_slug(w, Table::UiWidgets, &workspace_id, &slug)?;
    let title = clean_title(a.title.as_deref().unwrap_or_else(|| a.manifest["name"].as_str().unwrap_or_default()))?;
    let description =
        a.description.or_else(|| text(a.manifest.as_object().unwrap(), "description")).unwrap_or_default();
    if js_len(&description) > 400 {
        return Err(bad("A description can be at most 400 characters"));
    }
    // Who may write here comes first, so a viewer hears "forbidden" and not what is wrong with the bindings.
    match &had {
        Some(had) => {
            assert_can_at(ctx, w, me, &Place::of(had), Feature::Docs, Level::Edit, "widget")?;
        }
        None => {
            place_for(ctx, w, me, a.project_id.as_deref(), a.folder_id.as_deref(), "widget")?;
        }
    }
    let issues = check_bindings(ctx, w, me, &manifest_bindings("manifest", &a.manifest))?;
    if !issues.is_empty() {
        return Err(invalid("The widget manifest", issues));
    }
    let now = now_ms();
    let bytes = a.html_bundle.as_str().map_or(0, str::len);
    let mut row = json!({
        "slug": slug, "title": title, "description": js_trim(&description), "specVersion": SPEC_VERSION,
        "manifest": a.manifest, "htmlBundle": a.html_bundle, "bundleBytes": bytes, "updatedBy": me["_id"],
        "updatedAt": now,
    });
    match had {
        Some(had) => {
            if a.expected_version != Some(version_of(&had)) {
                return Err(stale("widget", version_of(&had)));
            }
            let moved = |given: &Option<String>, key: &str| {
                given.is_some() && given.as_deref() != had.get(key).and_then(Value::as_str)
            };
            if moved(&a.project_id, "projectId") || moved(&a.folder_id, "folderId") {
                return Err(bad("A widget stays in the project and folder it was made in"));
            }
            row["version"] = json!(next_version(&had));
            let id = str_of(&had, "_id").to_owned();
            w.patch(Table::UiWidgets, &id, fields(row))?;
            Ok(w.get(Table::UiWidgets, &id)?.expect("just written"))
        }
        None => {
            if a.expected_version.is_some_and(|v| v != 0.0) {
                return Err(AppError::app(
                    "not_found",
                    format!("No widget {slug} to change: save it without expectedVersion to make it"),
                ));
            }
            row["workspaceId"] = json!(workspace_id);
            row["version"] = json!(1);
            row["archived"] = json!(false);
            row["createdBy"] = me["_id"].clone();
            row["createdAt"] = json!(now);
            for (k, v) in [("projectId", a.project_id), ("folderId", a.folder_id)] {
                if let Some(v) = v {
                    row[k] = json!(v);
                }
            }
            let id = w.insert(Table::UiWidgets, fields(row))?;
            Ok(w.get(Table::UiWidgets, &id)?.expect("just written"))
        }
    }
}

/// The widget's metadata (without its HTML markup, kept in SQLite), if the member may reach it at `need`.
pub(crate) fn widget_meta_for(ctx: &Ctx, r: &Read, me: &Doc, id: &str, need: Level) -> AppResult<Doc> {
    let gone = || AppError::app("not_found", "No such widget");
    if !is_id_of(id, Table::UiWidgets) {
        return Err(gone());
    }
    let (row, _) = r.get_without(Table::UiWidgets, id, "htmlBundle")?.ok_or_else(gone)?;
    if row.get("workspaceId") != me.get("workspaceId") || truthy(row.get("archived")) {
        return Err(gone());
    }
    if let Some(p) = row.get("projectId").and_then(Value::as_str) {
        if live_project(r, p)?.is_none() {
            return Err(gone());
        }
    }
    assert_can_at(ctx, r, me, &Place::of(&row), Feature::Docs, need, "widget")?;
    Ok(row)
}

/// The widget, if the member may reach it at `need`.
pub(crate) fn widget_for(ctx: &Ctx, r: &Read, me: &Doc, id: &str, need: Level) -> AppResult<Doc> {
    let gone = || AppError::app("not_found", "No such widget");
    if !is_id_of(id, Table::UiWidgets) {
        return Err(gone());
    }
    let row = r.get(Table::UiWidgets, id)?.ok_or_else(gone)?;
    if row.get("workspaceId") != me.get("workspaceId") || truthy(row.get("archived")) {
        return Err(gone());
    }
    if let Some(p) = row.get("projectId").and_then(Value::as_str) {
        if live_project(r, p)?.is_none() {
            return Err(gone());
        }
    }
    assert_can_at(ctx, r, me, &Place::of(&row), Feature::Docs, need, "widget")?;
    Ok(row)
}

/// A widget named by its id or its slug.
pub(crate) fn find_widget_row(ctx: &Ctx, r: &Read, me: &Doc, id_or_slug: &str, need: Level) -> AppResult<Doc> {
    if is_id_of(id_or_slug, Table::UiWidgets) {
        return widget_for(ctx, r, me, id_or_slug, need);
    }
    match by_slug(r, Table::UiWidgets, str_of(me, "workspaceId"), id_or_slug)? {
        Some(row) => widget_for(ctx, r, me, str_of(&row, "_id"), need),
        None => Err(AppError::app("not_found", "No such widget")),
    }
}

/// A widget as a reader gets it: everything, its markup included when `full`.
pub(crate) fn widget_out(row: &Doc, full: bool) -> Value {
    let mut out = json!({
        "_id": row["_id"], "workspaceId": row["workspaceId"], "slug": row["slug"], "title": row["title"],
        "description": row["description"], "specVersion": row["specVersion"], "version": row["version"],
        "manifest": row["manifest"], "archived": row["archived"], "createdBy": row["createdBy"],
        "updatedBy": row["updatedBy"], "createdAt": row["createdAt"], "updatedAt": row["updatedAt"],
        "bytes": bundle_bytes(row),
    });
    for k in ["projectId", "folderId"] {
        if let Some(v) = row.get(k) {
            out[k] = v.clone();
        }
    }
    if full {
        out["htmlBundle"] = row["htmlBundle"].clone();
    }
    out
}

/// Runs `keep` on each row of a walk as it goes, so rows it refuses never count toward a listing's limit.
/// The first error it meets is kept and returned once the walk is done.
fn keeping<'a>(
    failed: &'a mut Option<AppError>,
    mut keep: impl FnMut(&Doc) -> AppResult<bool> + 'a,
) -> impl FnMut(&Doc) -> bool + 'a {
    move |row| {
        if failed.is_some() {
            return false;
        }
        match keep(row) {
            Ok(yes) => yes,
            Err(e) => {
                *failed = Some(e);
                false
            }
        }
    }
}

/// The widgets the member may see in the workspace (or one project of it), newest first.
pub(crate) fn list_widgets(ctx: &Ctx, r: &Read, me: &Doc, project: Option<&str>) -> AppResult<Vec<Visible<Doc>>> {
    let workspace = str_of(me, "workspaceId");
    let range = match project {
        Some(p) => Index::get(Table::UiWidgets, "by_workspaceId_and_projectId")?
            .eq("workspaceId", workspace)
            .eq("projectId", p),
        None => Index::get(Table::UiWidgets, "by_workspaceId")?.eq("workspaceId", workspace),
    };
    let ac = access(ctx, r, me);
    let mut failed = None;
    let rows = r
        .walk(&range, Order::Desc, None)?
        .filter(keeping(&mut failed, |w| {
            if truthy(w.get("archived")) {
                return Ok(false);
            }
            if let Some(p) = w.get("projectId").and_then(Value::as_str) {
                if live_project(r, p)?.is_none() {
                    return Ok(false);
                }
            }
            ac.can(&Place::of(w), Feature::Docs, Level::View)
        }))
        .visible_take(&viewer_for(me), &in_workspace, LIST_MAX);
    match failed {
        Some(e) => Err(e),
        None => Ok(rows),
    }
}

pub(crate) fn remove_widget(ctx: &Ctx, w: &Write, me: &Doc, id: &str, expected: Option<f64>) -> AppResult<Value> {
    let row = widget_for(ctx, w, me, id, Level::Edit)?;
    if expected.is_some_and(|v| v != version_of(&row)) {
        return Err(stale("widget", version_of(&row)));
    }
    let version = next_version(&row);
    w.patch(
        Table::UiWidgets,
        id,
        fields(json!({ "archived": true, "version": version, "updatedBy": me["_id"], "updatedAt": now_ms() })),
    )?;
    Ok(json!({ "id": id, "version": version, "archived": true }))
}

// ---------------------------------------------------------------------------------------------------------
// Pages

/// What a page is made with.
#[derive(Default)]
pub(crate) struct NewPage {
    pub project_id: Option<String>,
    pub folder_id: Option<String>,
    pub slug: Option<String>,
    pub title: Option<String>,
    pub icon: Option<String>,
    pub pinned: bool,
    pub embedded_in_doc_id: Option<String>,
    pub spec: Value,
    /// The install a page came from (ui_templates.rs): server-made, never a caller's.
    pub template: Option<Value>,
}

/// The stored widgets a spec's blocks name that its own widgets do not answer, each once.
fn outside_refs(spec: &Value) -> Vec<(Option<String>, Option<String>)> {
    let own: Vec<Value> = spec["widgets"].as_array().cloned().unwrap_or_default();
    distinct(widget_refs(spec))
        .into_iter()
        .filter(|(wid, slug)| find_widget(&own, wid.as_deref(), slug.as_deref()).is_none())
        .collect()
}

/// Checks a spec in full for this member: its size, its shape and caps before anything is read, then the
/// stored widgets it embeds (by manifest, within the page's budget), then every binding.
pub(crate) fn check_spec(ctx: &Ctx, r: &Read, me: &Doc, spec: &Value) -> AppResult<()> {
    check_spec_keeping(ctx, r, me, spec, &Broken::default())
}

/// What a stored page's bindings already lack, read for the member changing it.
#[derive(Default)]
struct Broken {
    spec: Value,
    issues: Vec<Issue>,
}

impl Broken {
    fn of(ctx: &Ctx, r: &Read, me: &Doc, spec: &Value) -> AppResult<Broken> {
        let issues = check_bindings(ctx, r, me, &page_bindings(spec))?;
        Ok(Broken { spec: spec.clone(), issues })
    }

    /// Whether a problem in the changed spec was already there: the same message at the same path. A missing
    /// property is matched by its own path. A database or row that is missing, or that the member cannot
    /// edit, is matched only while the block or action that names it is exactly as stored, so no new read or
    /// write rides on it.
    fn keeps(&self, issue: &Issue, now: &Value) -> bool {
        if !self.issues.contains(issue) {
            return false;
        }
        match issue.path.strip_suffix(".databaseId").or_else(|| issue.path.strip_suffix(".rowId")) {
            Some(owner) => at(&self.spec, owner).is_some_and(|was| at(now, owner) == Some(was)),
            None => true,
        }
    }
}

/// The value at an issue's path in a spec (`root.children[2].action`), if there is one.
fn at<'v>(spec: &'v Value, path: &str) -> Option<&'v Value> {
    let mut v = spec;
    for part in path.split('.') {
        let (key, rest) = part.split_once('[').unwrap_or((part, ""));
        v = v.get(key)?;
        if !rest.is_empty() {
            for i in rest.trim_end_matches(']').split("][") {
                v = v.get(i.parse::<usize>().ok()?)?;
            }
        }
    }
    Some(v)
}

/// `check_spec` for a change to a stored page: a binding that already failed in the stored spec, for the same
/// reason and at the same place, may stay as it is. A property or database deleted under a page breaks
/// several blocks at once, and the "Repair binding" card mends them one at a time, so each save must be let
/// through with the others still broken. Anything a change newly breaks is refused as before.
fn check_spec_keeping(ctx: &Ctx, r: &Read, me: &Doc, spec: &Value, broken: &Broken) -> AppResult<()> {
    let bytes = serde_json::to_string(spec).map_or(usize::MAX, |s| s.len());
    if bytes > MAX_SPEC_BYTES {
        return Err(bad(format!(
            "A page spec can be at most {} KB of JSON; this one is {} KB",
            MAX_SPEC_BYTES / 1024,
            bytes / 1024
        )));
    }
    if !spec.is_object() {
        return Err(invalid("The page spec", vec![Issue::new("", "Expected a page spec")]));
    }
    // The shape and its caps, with no widget read: a stored widget it names is checked once found.
    validate_page_spec(spec, &[]).map_err(|e| invalid("The page spec", e))?;
    let refs = outside_refs(spec);
    if refs.len() > MAX_PAGE_WIDGETS {
        return Err(bad(format!(
            "A page can embed at most {MAX_PAGE_WIDGETS} stored widgets; this one names {}",
            refs.len()
        )));
    }
    let stored = stored_widgets(&access(ctx, r, me), r, me, &refs, false)?;
    if !stored.omitted.is_empty() {
        return Err(bad(format!(
            "The stored widgets a page embeds can come to at most {} KB of markup together",
            MAX_PAGE_WIDGET_BYTES / 1024
        )));
    }
    if !stored.defs.is_empty() {
        validate_page_spec(spec, &stored.defs).map_err(|e| invalid("The page spec", e))?;
    }
    let mut issues = check_bindings(ctx, r, me, &page_bindings(spec))?;
    issues.retain(|i| !broken.keeps(i, spec));
    if !issues.is_empty() {
        return Err(invalid("The page spec", issues));
    }
    Ok(())
}

fn check_free_slug(r: &Read, workspace_id: &str, slug: &str, except: Option<&str>) -> AppResult<()> {
    check_slug(slug)?;
    if let Some(taken) = by_slug(r, Table::UiPages, workspace_id, slug)? {
        if Some(str_of(&taken, "_id")) != except {
            return Err(AppError::app(
                "conflict",
                format!("Another page in this workspace already has the slug {slug}"),
            ));
        }
    }
    Ok(())
}

pub(crate) fn create_page(ctx: &Ctx, w: &Write, me: &Doc, a: NewPage) -> AppResult<Doc> {
    let workspace_id = str_of(me, "workspaceId").to_owned();
    // A page inside a doc has no place of its own: it is wherever the doc is, read live.
    let place = match &a.embedded_in_doc_id {
        Some(doc) => {
            if a.project_id.is_some() || a.folder_id.is_some() {
                return Err(bad(
                    "A page in a doc is filed with the doc: give embeddedInDocId or a project and folder, not both",
                ));
            }
            let place = host_place(&access(ctx, w, me), w, me, doc)?
                .ok_or_else(|| AppError::app("not_found", "No such doc"))?;
            assert_can_at(ctx, w, me, &place, Feature::Docs, Level::Edit, "doc")?;
            Place::default()
        }
        None => place_for(ctx, w, me, a.project_id.as_deref(), a.folder_id.as_deref(), "page")?,
    };
    check_spec(ctx, w, me, &a.spec)?;
    let title = clean_title(a.title.as_deref().unwrap_or_else(|| a.spec["title"].as_str().unwrap_or_default()))?;
    if let Some(slug) = &a.slug {
        check_free_slug(w, &workspace_id, slug, None)?;
    }
    let now = now_ms();
    let mut row = json!({
        "workspaceId": workspace_id, "title": title, "pinned": a.pinned, "specVersion": SPEC_VERSION,
        "spec": a.spec, "version": 1, "archived": false, "createdBy": me["_id"], "updatedBy": me["_id"],
        "createdAt": now, "updatedAt": now,
    });
    for (k, v) in [
        ("projectId", place.project_id),
        ("folderId", place.folder_id),
        ("slug", a.slug),
        ("embeddedInDocId", a.embedded_in_doc_id),
    ] {
        if let Some(v) = v {
            row[k] = json!(v);
        }
    }
    if let Some(icon) = a.icon {
        row["icon"] = json!(clean_icon(&icon)?);
    }
    if let Some(t) = a.template {
        row["template"] = t;
    }
    let id = w.insert(Table::UiPages, fields(row))?;
    Ok(w.get(Table::UiPages, &id)?.expect("just written"))
}

/// What a change to a page sets: each field given is set, a null icon or slug is cleared.
#[derive(Default)]
pub(crate) struct PageChange {
    pub title: Option<String>,
    pub icon: Option<Option<String>>,
    pub slug: Option<Option<String>>,
    pub pinned: Option<bool>,
    pub spec: Option<Value>,
}

pub(crate) fn update_page(ctx: &Ctx, w: &Write, me: &Doc, id: &str, expected: f64, c: PageChange) -> AppResult<Doc> {
    let page = page_for(ctx, w, me, id, Level::Edit)?;
    if version_of(&page) != expected {
        return Err(stale("page", version_of(&page)));
    }
    let mut patch = json!({});
    if let Some(t) = &c.title {
        patch["title"] = json!(clean_title(t)?);
    }
    match c.icon {
        Some(Some(icon)) => patch["icon"] = json!(clean_icon(&icon)?),
        Some(None) => patch["icon"] = Value::Null,
        None => {}
    }
    match c.slug {
        Some(Some(slug)) => {
            check_free_slug(w, str_of(&page, "workspaceId"), &slug, Some(id))?;
            patch["slug"] = json!(slug);
        }
        Some(None) => patch["slug"] = Value::Null,
        None => {}
    }
    if let Some(p) = c.pinned {
        patch["pinned"] = json!(p);
    }
    if let Some(spec) = c.spec {
        // What the stored spec already lacks, so it may stay as it is while the rest is mended.
        let broken = Broken::of(ctx, w, me, &page["spec"])?;
        check_spec_keeping(ctx, w, me, &spec, &broken)?;
        patch["spec"] = spec;
    }
    if patch.as_object().is_some_and(serde_json::Map::is_empty) {
        return Ok(page);
    }
    patch["version"] = json!(next_version(&page));
    patch["updatedBy"] = me["_id"].clone();
    patch["updatedAt"] = json!(now_ms());
    w.patch(Table::UiPages, id, fields(patch))?;
    Ok(w.get(Table::UiPages, id)?.expect("just written"))
}

/// Whether `me` is authorized to view `id` in their workspace (optionally including archived pages).
/// Reads metadata without loading the page's 1 MiB `spec` payload.
pub(crate) fn can_view_page(ctx: &Ctx, r: &Read, me: &Doc, id: &str, include_archived: bool) -> AppResult<bool> {
    if !is_id_of(id, Table::UiPages) {
        return Ok(false);
    }
    let Some((page, _)) = r.get_without(Table::UiPages, id, "spec")? else { return Ok(false) };
    if page.get("workspaceId") != me.get("workspaceId") || (!include_archived && truthy(page.get("archived"))) {
        return Ok(false);
    }
    let ac = access(ctx, r, me);
    let Some(place) = page_place(&ac, r, me, &page)? else { return Ok(false) };
    ac.can(&place, Feature::Docs, Level::View)
}

/// The page, if the member may reach it at `need` where it is now. One in a doc is reached as the doc is.
pub(crate) fn page_for(ctx: &Ctx, r: &Read, me: &Doc, id: &str, need: Level) -> AppResult<Doc> {
    let gone = || AppError::app("not_found", "No such page");
    if !is_id_of(id, Table::UiPages) {
        return Err(gone());
    }
    let page = r.get(Table::UiPages, id)?.ok_or_else(gone)?;
    if page.get("workspaceId") != me.get("workspaceId") || truthy(page.get("archived")) {
        return Err(gone());
    }
    let place = page_place(&access(ctx, r, me), r, me, &page)?.ok_or_else(gone)?;
    assert_can_at(ctx, r, me, &place, Feature::Docs, need, "page")?;
    Ok(page)
}

/// A page named by its id or its slug.
pub(crate) fn find_page(ctx: &Ctx, r: &Read, me: &Doc, id_or_slug: &str, need: Level) -> AppResult<Doc> {
    if is_id_of(id_or_slug, Table::UiPages) {
        return page_for(ctx, r, me, id_or_slug, need);
    }
    match by_slug(r, Table::UiPages, str_of(me, "workspaceId"), id_or_slug)? {
        Some(page) => page_for(ctx, r, me, str_of(&page, "_id"), need),
        None => Err(AppError::app("not_found", "No such page")),
    }
}

/// A page's fields without its spec, for a listing. An embedded page is given its host doc's project and
/// folder as they are now. Which template it came from is told only as far as the reader may see what that
/// install made (ui_templates.rs `template_view`).
pub(crate) fn page_summary(ctx: &Ctx, r: &Read, me: &Doc, page: &Doc, include_archived: bool) -> AppResult<Value> {
    let mut out = json!({});
    for k in [
        "_id",
        "_creationTime",
        "workspaceId",
        "projectId",
        "folderId",
        "slug",
        "title",
        "icon",
        "pinned",
        "embeddedInDocId",
        "specVersion",
        "version",
        "archived",
        "createdBy",
        "updatedBy",
        "createdAt",
        "updatedAt",
    ] {
        if let Some(v) = page.get(k) {
            out[k] = v.clone();
        }
    }
    if page.get("embeddedInDocId").is_some() {
        if let Some(place) = page_place(&access(ctx, r, me), r, me, page)? {
            for (k, v) in [("projectId", place.project_id), ("folderId", place.folder_id)] {
                if let Some(v) = v {
                    out[k] = json!(v);
                }
            }
        }
    }
    if let Some(t) = page.get("template").filter(|t| t.is_object()) {
        let mut view = super::ui_templates::template_view(ctx, r, me, t)?;
        let include_arch = include_archived || truthy(page.get("archived"));
        if let Some((src, install_id)) =
            super::ui_templates::page_template_identity_for_viewer(ctx, r, me, page, include_arch)?
        {
            if view.get("source").is_none_or(Value::is_null) {
                view["source"] = json!(src);
            }
            view["installId"] = json!(install_id);
        }
        match super::ui_templates::page_install_key_for_viewer(ctx, r, me, page, include_arch)? {
            Some(key) => view["installKey"] = json!(key),
            None => {
                if let Some(obj) = view.as_object_mut() {
                    obj.remove("installKey");
                }
            }
        }
        out["template"] = view;
    }
    Ok(out)
}

/// A page as its reader gets it: its fields and spec, the stored widgets its blocks name that the reader may
/// see (as definitions the renderer takes, within the page's budget; the rest in `widgetsOmitted`), how each
/// binding reads now, and whether they can change it.
pub(crate) fn page_out(ctx: &Ctx, r: &Read, me: &Doc, page: &Doc) -> AppResult<Value> {
    let ac = access(ctx, r, me);
    let spec = &page["spec"];
    let mut out = page_summary(ctx, r, me, page, false)?;
    out["spec"] = spec.clone();
    // Only the stored ones the spec's own widgets do not already answer, as the renderer looks them up.
    // Every one it names, so those past the cap are said to be left out, not dropped unsaid.
    let stored = stored_widgets(&ac, r, me, &outside_refs(spec), true)?;
    out["widgets"] = Value::Array(stored.defs);
    if !stored.omitted.is_empty() {
        out["widgetsOmitted"] = Value::Array(stored.omitted);
    }
    out["bindings"] = Value::Array(binding_report(&ac, r, me, &page_bindings(spec))?);
    let can_edit = match page_place(&ac, r, me, page)? {
        Some(place) => ac.can(&place, Feature::Docs, Level::Edit)?,
        None => false,
    };
    out["canEdit"] = json!(can_edit);
    Ok(out)
}

/// Which pages a listing asks for.
#[derive(Default)]
pub(crate) struct PageFilter<'a> {
    /// Only one project's pages (None: every page of the workspace).
    pub project: Option<&'a str>,
    pub pinned: Option<bool>,
    pub embedded_in: Option<&'a str>,
    pub include_archived: bool,
    pub install_key: Option<&'a str>,
}

/// The pages the member may see, newest first. Each is checked where it is now while the walk goes, so the
/// ones refused never use up the limit. An embedded page has no project of its own, so a project's listing
/// walks the workspace and keeps the pages placed in that project now.
pub(crate) fn list_pages(ctx: &Ctx, r: &Read, me: &Doc, f: &PageFilter) -> AppResult<Vec<Visible<Doc>>> {
    let workspace = str_of(me, "workspaceId");
    let ac = access(ctx, r, me);
    if let Some(want) = f.install_key {
        // Targeted lookup (index + legacy template pages only, never loading unrelated 1 MiB page specs,
        // and never confirming an unviewable first page's slug for a viewer).
        let mut pages = super::ui_templates::install_pages_for_viewer(ctx, r, me, want, f.include_archived)?;
        pages.reverse();
        let mut out = Vec::new();
        for p in pages {
            if str_of(&p, "workspaceId") != workspace
                || (!f.include_archived && truthy(p.get("archived")))
                || f.pinned.is_some_and(|want_pin| truthy(p.get("pinned")) != want_pin)
                || f.embedded_in.is_some_and(|doc| p.get("embeddedInDocId").and_then(Value::as_str) != Some(doc))
            {
                continue;
            }
            let Some(place) = page_place(&ac, r, me, &p)? else { continue };
            if f.project.is_some_and(|want_proj| place.project_id.as_deref() != Some(want_proj)) {
                continue;
            }
            if ac.can(&place, Feature::Docs, Level::View)? {
                if let Some(v) = krnl_core::access::check(&viewer_for(me), p, &in_workspace) {
                    out.push(v);
                    if out.len() == LIST_MAX {
                        break;
                    }
                }
            }
        }
        return Ok(out);
    }
    let range = match f.embedded_in {
        Some(doc) => Index::get(Table::UiPages, "by_embeddedInDocId")?.eq("embeddedInDocId", doc),
        None => Index::get(Table::UiPages, "by_workspaceId")?.eq("workspaceId", workspace),
    };
    let mut failed = None;
    let rows = r
        .walk(&range, Order::Desc, None)?
        .filter(keeping(&mut failed, |p| {
            if str_of(p, "workspaceId") != workspace
                || (!f.include_archived && truthy(p.get("archived")))
                || f.pinned.is_some_and(|want| truthy(p.get("pinned")) != want)
            {
                return Ok(false);
            }
            let Some(place) = page_place(&ac, r, me, p)? else { return Ok(false) };
            if f.project.is_some_and(|want| place.project_id.as_deref() != Some(want)) {
                return Ok(false);
            }
            ac.can(&place, Feature::Docs, Level::View)
        }))
        .visible_take(&viewer_for(me), &in_workspace, LIST_MAX);
    match failed {
        Some(e) => Err(e),
        None => Ok(rows),
    }
}

/// The fields a search reads of a page: never its spec.
const SEARCHED: &[&str] = &[
    "workspaceId",
    "projectId",
    "folderId",
    "embeddedInDocId",
    "archived",
    "title",
    "icon",
    "pinned",
    "slug",
    "version",
    "createdAt",
    "updatedAt",
];
/// The most pages a search walks, newest first, before it stops: as many as the boards it walks.
pub(crate) const SEARCH_SCAN: usize = 2000;

/// The pages Knowledge lists (`list_pages`, without those inside a doc, which are found with their doc) whose
/// title holds `q`, ignoring case, newest first: at most `n`, read without their specs. Each is checked where it
/// is now while the walk goes, so pages the member cannot see never use up `n`.
pub(crate) fn search_pages(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    q: &str,
    project: Option<&str>,
    n: usize,
) -> AppResult<Vec<Visible<Doc>>> {
    let workspace = str_of(me, "workspaceId");
    let lower = js_trim(q).to_lowercase();
    if lower.is_empty() {
        return Ok(vec![]);
    }
    let ac = access(ctx, r, me);
    let range = Index::get(Table::UiPages, "by_workspaceId")?.eq("workspaceId", workspace);
    let mut walked = 0;
    let rows = r.walk_projected(&range, Order::Desc, SEARCHED)?.take_while(|_| {
        walked += 1;
        walked <= SEARCH_SCAN
    });
    let (found, _) = ask_page(
        rows,
        &viewer_for(me),
        |p| {
            if truthy(p.get("archived"))
                || p.get("embeddedInDocId").is_some_and(|d| !d.is_null())
                || !str_of(p, "title").to_lowercase().contains(&lower)
            {
                return Ok(false);
            }
            let Some(place) = page_place(&ac, r, me, p)? else { return Ok(false) };
            if project.is_some_and(|want| place.project_id.as_deref() != Some(want)) {
                return Ok(false);
            }
            ac.can(&place, Feature::Docs, Level::View)
        },
        n,
    )?;
    Ok(found)
}

/// A page as a search gives it: what a listing gives, but never its spec or its template.
pub(crate) fn search_hit(page: &Doc) -> Value {
    let mut out = json!({ "_id": page["_id"] });
    for k in SEARCHED.iter().filter(|k| **k != "embeddedInDocId" && **k != "archived") {
        if let Some(v) = page.get(*k).filter(|v| !v.is_null()) {
            out[*k] = v.clone();
        }
    }
    out
}

/// Shows a page in its doc: an `appPage` block (hub/shared/databaseBlock.ts `appPageBlockConfig`) added at the
/// end of the doc's live content, as an edit by `me`, who must be able to edit the doc. The agent tool calls it
/// for a page made with `doc`, so the page is in the doc as soon as it is made; the editor inserts its own block.
pub(crate) fn place_in_doc(ctx: &Ctx, w: &Write, me: &Doc, doc_id: &str, page_id: &str) -> AppResult<i64> {
    settle_edits(ctx, w, doc_id)?;
    let live = live_document(w, doc_id)?;
    let block = blocks_node(&json!([{ "type": "appPage", "props": { "pageId": page_id } }]))?;
    let (_, content) = replace_step(&live.doc, &block, true)?;
    let done = commit_prepared_document(
        ctx,
        w,
        me,
        json!({ "docId": doc_id, "content": content.to_json_string(), "baseVersion": live.version,
                "reason": "App page added" }),
    )?;
    Ok(done.revision)
}

/// Archives a page. It keeps its row (and its version moves on), so a window that has it open hears of it.
pub(crate) fn remove_page(ctx: &Ctx, w: &Write, me: &Doc, id: &str, expected: Option<f64>) -> AppResult<Value> {
    let page = page_for(ctx, w, me, id, Level::Edit)?;
    if expected.is_some_and(|v| v != version_of(&page)) {
        return Err(stale("page", version_of(&page)));
    }
    let version = next_version(&page);
    w.patch(
        Table::UiPages,
        id,
        fields(json!({ "archived": true, "pinned": false, "version": version, "updatedBy": me["_id"], "updatedAt": now_ms() })),
    )?;
    Ok(json!({ "id": id, "version": version, "archived": true }))
}

/// A doc copied to a new id (a move across audiences, knowledge/edit.rs): the pages embedded in it go the way
/// the doc does. Each is made again under a fresh id, embedded in the copy, with everything else it had, and
/// the old row is deleted, so on a shared workspace sync sees a creation in the new audience and a deletion
/// in the old one, never one row that changes audience. An install that names the old page names the new one.
pub(crate) fn follow_doc(w: &Write, from: &str, to: &str) -> AppResult<()> {
    let range = Index::get(Table::UiPages, "by_embeddedInDocId")?.eq("embeddedInDocId", from);
    let pages: Vec<Doc> = w
        .walk(&range, Order::Asc, None)?
        .visible_take(&anyone(), &any_row, usize::MAX)
        .into_iter()
        .map(Visible::into_inner)
        .collect();
    for page in pages {
        let old = str_of(&page, "_id").to_owned();
        let mut copy: Doc = page.into_iter().filter(|(k, _)| !k.starts_with('_')).collect();
        let version = next_version(&copy);
        copy.insert("embeddedInDocId".into(), json!(to));
        copy.insert("version".into(), json!(version));
        copy.insert("updatedAt".into(), json!(now_ms()));
        let id = w.insert(Table::UiPages, copy.clone())?;
        w.delete(Table::UiPages, &old)?;
        super::ui_templates::repoint_page(w, &copy, &old, &id)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------
// RPC

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    slug: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    title: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    icon: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pinned: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    embedded_in_doc_id: Option<String>,
    spec: Value,
}

fn create_rpc(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: CreateArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &a.workspace_id)?;
    let page = create_page(
        ctx,
        w,
        &me,
        NewPage {
            project_id: a.project_id,
            folder_id: a.folder_id,
            slug: a.slug,
            title: a.title,
            icon: a.icon,
            pinned: a.pinned.unwrap_or(false),
            embedded_in_doc_id: a.embedded_in_doc_id,
            spec: a.spec,
            template: None,
        },
    )?;
    Ok(json!({ "id": page["_id"], "version": page["version"], "slug": page.get("slug") }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    page_id: String,
    expected_version: f64,
    #[serde(default, deserialize_with = "optional")]
    title: Option<String>,
    #[serde(default, deserialize_with = "nullable")]
    icon: Option<Option<String>>,
    #[serde(default, deserialize_with = "nullable")]
    slug: Option<Option<String>>,
    #[serde(default, deserialize_with = "optional")]
    pinned: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    spec: Option<Value>,
}

/// The member a call about a row acts as: theirs in the row's workspace.
fn member_for_row(ctx: &Ctx, r: &Read, table: Table, id: &str, noun: &str) -> AppResult<Doc> {
    let gone = || AppError::app("not_found", format!("No such {noun}"));
    if !is_id_of(id, table) {
        return Err(gone());
    }
    let row = r.get(table, id)?.ok_or_else(gone)?;
    require_member(ctx, r, str_of(&row, "workspaceId"))
}

fn update_rpc(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: UpdateArgs = args(a)?;
    let me = member_for_row(ctx, w, Table::UiPages, &a.page_id, "page")?;
    let change = PageChange { title: a.title, icon: a.icon, slug: a.slug, pinned: a.pinned, spec: a.spec };
    let page = update_page(ctx, w, &me, &a.page_id, a.expected_version, change)?;
    Ok(json!({ "id": page["_id"], "version": page["version"] }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GetArgs {
    #[serde(default, deserialize_with = "optional")]
    page_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    workspace_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    slug: Option<String>,
}

/// A row named by id, or by slug within a workspace: the member and the row's id.
fn named(
    ctx: &Ctx,
    r: &Read,
    table: Table,
    id: Option<String>,
    workspace: Option<String>,
    slug: Option<String>,
) -> AppResult<Option<(Doc, String)>> {
    match (id, workspace, slug) {
        (Some(id), None, None) => {
            if !is_id_of(&id, table) {
                return Err(AppError::BadArgs(format!("not an id of {}", table.name())));
            }
            let Some(row) = r.get(table, &id)? else { return Ok(None) };
            Ok(member_of(ctx, r, str_of(&row, "workspaceId"))?.map(|me| (me, id)))
        }
        (None, Some(ws), Some(slug)) => {
            id_arg(&ws, Table::Workspaces, "workspaceId")?;
            let Some(me) = member_of(ctx, r, &ws)? else { return Ok(None) };
            Ok(by_slug(r, table, &ws, &slug)?.map(|row| (me, str_of(&row, "_id").to_owned())))
        }
        _ => Err(AppError::BadArgs("name it by its id, or by workspaceId and slug".into())),
    }
}

/// A reply about a row the member was just let see.
fn shown(me: &Doc, row: &Doc, reply: Value) -> Reply {
    check(&viewer_for(me), row.clone(), &in_workspace).map(|v| v.map(|_| reply)).ok_or_else(AppError::forbidden)
}

fn get_rpc(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: GetArgs = args(a)?;
    let Some((me, id)) = named(ctx, r, Table::UiPages, a.page_id, a.workspace_id, a.slug)? else {
        return Ok(Visible::empty());
    };
    let page = match page_for(ctx, r, &me, &id, Level::View) {
        Ok(page) => page,
        // A page the reader cannot see reads as none, as a database does in a list.
        Err(AppError::App { code: "not_found" | "forbidden", .. }) => return Ok(Visible::empty()),
        Err(e) => return Err(e),
    };
    let out = page_out(ctx, r, &me, &page)?;
    shown(&me, &page, out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pinned: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    embedded_in_doc_id: Option<String>,
}

fn list_rpc(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: ListArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &a.project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    let Some(me) = member_of(ctx, r, &a.workspace_id)? else { return Ok(Visible::empty().map(|_: ()| json!([]))) };
    let filter = PageFilter {
        project: a.project_id.as_deref(),
        pinned: a.pinned,
        embedded_in: a.embedded_in_doc_id.as_deref(),
        include_archived: false,
        install_key: None,
    };
    let rows = list_pages(ctx, r, &me, &filter)?;
    let mut out = vec![];
    for p in rows {
        let summary = page_summary(ctx, r, &me, p.get(), filter.include_archived)?;
        out.push(p.map(|_| summary));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SearchArgs {
    workspace_id: String,
    q: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
}

/// The most pages one search gives.
const SEARCH_MAX: usize = 20;

/// Knowledge search for App Pages: those Knowledge lists, by title.
fn search_rpc(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: SearchArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &a.project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    let Some(me) = member_of(ctx, r, &a.workspace_id)? else { return Ok(Visible::empty().map(|_: ()| json!([]))) };
    if js_len(&a.q) > 200 {
        return Err(bad("A search is at most 200 characters"));
    }
    let rows = search_pages(ctx, r, &me, &a.q, a.project_id.as_deref(), SEARCH_MAX)?;
    Ok(Visible::from_rows(rows.into_iter().map(|p| p.map(|p| search_hit(&p))).collect()).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveArgs {
    #[serde(default, deserialize_with = "optional")]
    page_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    widget_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    expected_version: Option<f64>,
}

fn remove_rpc(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: RemoveArgs = args(a)?;
    let (Some(id), None) = (a.page_id, a.widget_id) else { return Err(AppError::BadArgs("pageId is required".into())) };
    let me = member_for_row(ctx, w, Table::UiPages, &id, "page")?;
    remove_page(ctx, w, &me, &id, a.expected_version)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveWidgetArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
    manifest: Value,
    html_bundle: Value,
    #[serde(default, deserialize_with = "optional")]
    title: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    description: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    expected_version: Option<f64>,
}

fn save_widget_rpc(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: SaveWidgetArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &a.workspace_id)?;
    let row = save_widget(
        ctx,
        w,
        &me,
        SaveWidget {
            project_id: a.project_id,
            folder_id: a.folder_id,
            manifest: a.manifest,
            html_bundle: a.html_bundle,
            title: a.title,
            description: a.description,
            expected_version: a.expected_version,
        },
    )?;
    Ok(json!({ "id": row["_id"], "slug": row["slug"], "version": row["version"] }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GetWidgetArgs {
    #[serde(default, deserialize_with = "optional")]
    widget_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    workspace_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    slug: Option<String>,
}

fn get_widget_rpc(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: GetWidgetArgs = args(a)?;
    let Some((me, id)) = named(ctx, r, Table::UiWidgets, a.widget_id, a.workspace_id, a.slug)? else {
        return Ok(Visible::empty());
    };
    let row = match widget_for(ctx, r, &me, &id, Level::View) {
        Ok(row) => row,
        Err(AppError::App { code: "not_found" | "forbidden", .. }) => return Ok(Visible::empty()),
        Err(e) => return Err(e),
    };
    shown(&me, &row, widget_out(&row, true))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListWidgetsArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
}

fn list_widgets_rpc(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: ListWidgetsArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &a.project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    let Some(me) = member_of(ctx, r, &a.workspace_id)? else { return Ok(Visible::empty().map(|_: ()| json!([]))) };
    let rows = list_widgets(ctx, r, &me, a.project_id.as_deref())?;
    Ok(Visible::from_rows(rows.into_iter().map(|w| w.map(|w| widget_out(&w, false))).collect())
        .flatten()
        .map(Value::Array))
}

fn remove_widget_rpc(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: RemoveArgs = args(a)?;
    let (Some(id), None) = (a.widget_id, a.page_id) else {
        return Err(AppError::BadArgs("widgetId is required".into()));
    };
    let me = member_for_row(ctx, w, Table::UiWidgets, &id, "widget")?;
    remove_widget(ctx, w, &me, &id, a.expected_version)
}
