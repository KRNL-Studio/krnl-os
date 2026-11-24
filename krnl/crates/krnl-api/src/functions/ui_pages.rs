//! Knowledge App Pages (`uiPages`) and sandboxed widgets (`uiWidgets`): the store behind the Intelligent UI
//! (docs/VISION-AND-ARCHITECTURE.md, Phase 2, deliverable 1; the contract is
//! hub/src/components/intelligent-ui/schema.ts and widgetBridge.ts).
//!
//! A page is a versioned Tier 1 layout spec (`specVersion: 1`) bound to databases by their stable ids. It is
//! filed like a database (a workspace, an optional project and folder), may be pinned in Knowledge, or may
//! live inside a doc (`embeddedInDocId`), and then is filed where that doc is. A widget is a versioned
//! Tier 2 bundle (`htmlBundle`) with the manifest of the reads it declares and the actions it may ask for.
//!
//! Every write is checked in full before anything is stored: the spec or manifest against the catalog
//! (ui_spec.rs), its size, and every database it names, which must be one of this workspace's that the
//! writer can see (and edit, for a widget's write grants), with every property it names. Access is the docs
//! feature's: viewers read, editors and up write, inside the folders that let them in. Each row carries a
//! `version` that every change advances: a change names the version it was made against, and one made
//! against an older version is refused (`conflict`), never merged.
//!
//! Queries read through the store, so the live updates that tell open windows to read again come with
//! every write here, as for any other table.

use std::collections::{BTreeMap, HashSet};

use krnl_core::access::{check, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, nullable, optional};
use super::js::{js_len, js_trim, truthy};
use super::ui_spec::{
    describe, find_widget, is_valid_slug, manifest_bindings, page_bindings, validate_html_bundle, validate_manifest,
    validate_page_spec, widget_refs, Binding, Issue,
};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, in_workspace, live_project, member_of, require_member, viewer_for, visible_folder, Feature,
    Level, Place,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("uiPages:create", Run::Mutation(create_rpc)),
    ("uiPages:update", Run::Mutation(update_rpc)),
    ("uiPages:get", Run::Query(get_rpc)),
    ("uiPages:list", Run::Query(list_rpc)),
    ("uiPages:remove", Run::Mutation(remove_rpc)),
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
fn by_slug(r: &Read, table: Table, workspace_id: &str, slug: &str) -> AppResult<Option<Doc>> {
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

/// Where a new page or widget goes: a project of this workspace and, for a page, a folder of it that lets the
/// member in, where they can edit docs.
fn place_for(
    ctx: &Ctx,
    w: &Write,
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

// ---------------------------------------------------------------------------------------------------------
// Bindings

/// A database a binding names, as the member may see it: one of this workspace's, live, that they can view
/// (or edit, when `need` says so). Anything else reads as not there, so no other workspace's ids leak.
fn bound_database(ctx: &Ctx, r: &Read, me: &Doc, id: &str, need: Level) -> AppResult<Option<Doc>> {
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
    Ok(access(ctx, r, me).can(&Place::of(&db), Feature::Docs, need)?.then_some(db))
}

fn property_ids(db: &Doc) -> HashSet<String> {
    db.get("properties")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

/// Every binding must name one of this workspace's databases the member can reach, and properties it has.
pub(crate) fn check_bindings(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    bindings: &[Binding],
    need: Level,
) -> AppResult<Vec<Issue>> {
    let mut issues = vec![];
    let mut seen: BTreeMap<String, Option<Doc>> = BTreeMap::new();
    for b in bindings {
        if !seen.contains_key(&b.database_id) {
            let db = bound_database(ctx, r, me, &b.database_id, need)?;
            seen.insert(b.database_id.clone(), db);
        }
        let Some(db) = &seen[&b.database_id] else {
            let why = if need == Level::Edit { " that you can edit" } else { "" };
            issues.push(Issue::new(
                format!("{}.databaseId", b.path),
                format!("No database {} in this workspace{why}", b.database_id),
            ));
            continue;
        };
        let props = property_ids(db);
        for (path, p) in &b.properties {
            if !props.contains(p) {
                issues.push(Issue::new(path, format!("The database {} has no property {p}", str_of(db, "name"))));
            }
        }
    }
    Ok(issues)
}

/// How each binding of a stored page reads now: the database's and property's current names, or what is
/// missing, for the renderer's "Repair binding" card and for an agent to fix.
fn binding_report(ctx: &Ctx, r: &Read, me: &Doc, bindings: &[Binding]) -> AppResult<Vec<Value>> {
    let mut out = vec![];
    let mut seen: BTreeMap<String, Option<Doc>> = BTreeMap::new();
    for b in bindings {
        if !seen.contains_key(&b.database_id) {
            seen.insert(b.database_id.clone(), bound_database(ctx, r, me, &b.database_id, Level::View)?);
        }
        let db = &seen[&b.database_id];
        let props: Vec<Value> = b
            .properties
            .iter()
            .map(|(path, pid)| {
                let found = db.as_ref().and_then(|d| {
                    d.get("properties")?.as_array()?.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(pid))
                });
                match found {
                    Some(p) => {
                        json!({ "path": path, "propertyId": pid, "name": p["name"], "type": p["type"], "status": "ok" })
                    }
                    None => json!({ "path": path, "propertyId": pid, "status": "missing_property" }),
                }
            })
            .collect();
        let status = match db {
            None => "missing_database",
            Some(_) if props.iter().any(|p| p["status"] != "ok") => "missing_property",
            Some(_) => "ok",
        };
        let mut entry = json!({ "path": b.path, "databaseId": b.database_id, "status": status, "properties": props });
        if let Some(d) = db {
            entry["databaseName"] = d["name"].clone();
        }
        out.push(entry);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------------------
// Widgets

/// A widget as the renderer takes one (schema.ts `UiWidgetDefinitionV1`): its row id, manifest and markup.
pub(crate) fn widget_definition(row: &Doc) -> Value {
    json!({ "id": row["_id"], "manifest": row["manifest"], "htmlBundle": row["htmlBundle"] })
}

/// The widget rows a member may see in the workspace, as definitions, for checking and drawing a page.
fn stored_widgets(ctx: &Ctx, r: &Read, me: &Doc, refs: &[(Option<String>, Option<String>)]) -> AppResult<Vec<Value>> {
    let workspace = str_of(me, "workspaceId");
    let mut out: Vec<Value> = vec![];
    for (wid, slug) in refs {
        let row = match (wid, slug) {
            (Some(id), _) if is_id_of(id, Table::UiWidgets) => r.get(Table::UiWidgets, id)?,
            (None, Some(slug)) => by_slug(r, Table::UiWidgets, workspace, slug)?,
            _ => None,
        };
        let Some(row) = row.filter(|w| str_of(w, "workspaceId") == workspace && !truthy(w.get("archived"))) else {
            continue;
        };
        if !access(ctx, r, me).can(&Place::of(&row), Feature::Docs, Level::View)? {
            continue;
        }
        let def = widget_definition(&row);
        if !out.iter().any(|d| d["id"] == def["id"]) {
            out.push(def);
        }
    }
    Ok(out)
}

/// What a widget is saved with.
pub(crate) struct SaveWidget {
    pub project_id: Option<String>,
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
            place_for(ctx, w, me, a.project_id.as_deref(), None, "widget")?;
        }
    }
    let issues = check_bindings(ctx, w, me, &manifest_bindings("manifest", &a.manifest), Level::Edit)?;
    if !issues.is_empty() {
        return Err(invalid("The widget manifest", issues));
    }
    let now = now_ms();
    let mut row = json!({
        "slug": slug, "title": title, "description": js_trim(&description), "specVersion": SPEC_VERSION,
        "manifest": a.manifest, "htmlBundle": a.html_bundle, "updatedBy": me["_id"], "updatedAt": now,
    });
    match had {
        Some(had) => {
            if a.expected_version != Some(version_of(&had)) {
                return Err(stale("widget", version_of(&had)));
            }
            if a.project_id.is_some() && a.project_id.as_deref() != had.get("projectId").and_then(Value::as_str) {
                return Err(bad("A widget stays in the project it was made in"));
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
            if let Some(p) = a.project_id {
                row["projectId"] = json!(p);
            }
            let id = w.insert(Table::UiWidgets, fields(row))?;
            Ok(w.get(Table::UiWidgets, &id)?.expect("just written"))
        }
    }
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
    });
    if let Some(p) = row.get("projectId") {
        out["projectId"] = p.clone();
    }
    if full {
        out["htmlBundle"] = row["htmlBundle"].clone();
        out["bytes"] = json!(row["htmlBundle"].as_str().map_or(0, str::len));
    }
    out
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
    let rows = r.walk(&range, Order::Desc, None)?.filter(|w| !truthy(w.get("archived"))).visible_take(
        &viewer_for(me),
        &in_workspace,
        LIST_MAX,
    );
    let mut out = vec![];
    for row in rows {
        if ac.can(&Place::of(row.get()), Feature::Docs, Level::View)? {
            out.push(row);
        }
    }
    Ok(out)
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
    /// The template a page came from (`burn-tracker@v1`), and the databases it made, by the names the
    /// template gave them.
    pub template: Option<Value>,
}

/// Checks a spec in full for this member: its shape, its size, and every binding.
pub(crate) fn check_spec(ctx: &Ctx, r: &Read, me: &Doc, spec: &Value) -> AppResult<()> {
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
    let registry = stored_widgets(ctx, r, me, &widget_refs(spec))?;
    validate_page_spec(spec, &registry).map_err(|e| invalid("The page spec", e))?;
    let issues = check_bindings(ctx, r, me, &page_bindings(spec), Level::View)?;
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

/// The doc a page is embedded in: one of this workspace's the member can edit. Returns where it is filed.
fn host_doc(ctx: &Ctx, r: &Read, me: &Doc, doc_id: &str) -> AppResult<Place> {
    let gone = || AppError::app("not_found", "No such doc");
    if !is_id_of(doc_id, Table::Docs) {
        return Err(gone());
    }
    let doc = r.get(Table::Docs, doc_id)?.ok_or_else(gone)?;
    if doc.get("workspaceId") != me.get("workspaceId") || truthy(doc.get("archived")) {
        return Err(gone());
    }
    let place = access(ctx, r, me).doc_place(&doc, None)?;
    if place.folder_id.as_deref() == Some(crate::access::UNRESOLVED) {
        return Err(gone());
    }
    assert_can_at(ctx, r, me, &place, Feature::Docs, Level::Edit, "doc")?;
    Ok(place)
}

pub(crate) fn create_page(ctx: &Ctx, w: &Write, me: &Doc, a: NewPage) -> AppResult<Doc> {
    let workspace_id = str_of(me, "workspaceId").to_owned();
    // A page inside a doc is filed where the doc is, so whoever can see the doc can see the page.
    let place = match &a.embedded_in_doc_id {
        Some(doc) => {
            if a.project_id.is_some() || a.folder_id.is_some() {
                return Err(bad(
                    "A page in a doc is filed with the doc: give embeddedInDocId or a project and folder, not both",
                ));
            }
            let mut place = host_doc(ctx, w, me, doc)?;
            place.row_id = None;
            place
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
        check_spec(ctx, w, me, &spec)?;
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

/// The page, if the member may reach it at `need`. One in a doc is reached as the doc is.
pub(crate) fn page_for(ctx: &Ctx, r: &Read, me: &Doc, id: &str, need: Level) -> AppResult<Doc> {
    let gone = || AppError::app("not_found", "No such page");
    if !is_id_of(id, Table::UiPages) {
        return Err(gone());
    }
    let page = r.get(Table::UiPages, id)?.ok_or_else(gone)?;
    if page.get("workspaceId") != me.get("workspaceId") || truthy(page.get("archived")) {
        return Err(gone());
    }
    if let Some(p) = page.get("projectId").and_then(Value::as_str) {
        if live_project(r, p)?.is_none() {
            return Err(gone());
        }
    }
    assert_can_at(ctx, r, me, &Place::of(&page), Feature::Docs, need, "page")?;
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

/// A page's fields without its spec, for a listing.
pub(crate) fn page_summary(page: &Doc) -> Value {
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
        "template",
    ] {
        if let Some(v) = page.get(k) {
            out[k] = v.clone();
        }
    }
    out
}

/// A page as its reader gets it: its fields and spec, the stored widgets its blocks name that the reader may
/// see (as definitions the renderer takes), how each binding reads now, and whether they can change it.
pub(crate) fn page_out(ctx: &Ctx, r: &Read, me: &Doc, page: &Doc) -> AppResult<Value> {
    let spec = &page["spec"];
    let mut out = page_summary(page);
    out["spec"] = spec.clone();
    let own: Vec<Value> = spec["widgets"].as_array().cloned().unwrap_or_default();
    let stored = stored_widgets(ctx, r, me, &widget_refs(spec))?;
    // Only the stored ones the spec's own widgets do not already answer, as the renderer looks them up.
    let widgets: Vec<Value> = widget_refs(spec)
        .iter()
        .filter(|(wid, slug)| find_widget(&own, wid.as_deref(), slug.as_deref()).is_none())
        .filter_map(|(wid, slug)| find_widget(&stored, wid.as_deref(), slug.as_deref()).cloned())
        .fold(vec![], |mut acc: Vec<Value>, w| {
            if !acc.iter().any(|x| x["id"] == w["id"]) {
                acc.push(w);
            }
            acc
        });
    out["widgets"] = Value::Array(widgets);
    out["bindings"] = Value::Array(binding_report(ctx, r, me, &page_bindings(spec))?);
    out["canEdit"] = json!(access(ctx, r, me).can(&Place::of(page), Feature::Docs, Level::Edit)?);
    Ok(out)
}

/// Which pages a listing asks for.
#[derive(Default)]
pub(crate) struct PageFilter<'a> {
    /// Only one project's pages (None: every page of the workspace).
    pub project: Option<&'a str>,
    pub pinned: Option<bool>,
    pub embedded_in: Option<&'a str>,
}

/// The pages the member may see, newest first.
pub(crate) fn list_pages(ctx: &Ctx, r: &Read, me: &Doc, f: &PageFilter) -> AppResult<Vec<Visible<Doc>>> {
    let workspace = str_of(me, "workspaceId");
    let range = match (f.embedded_in, f.project) {
        (Some(doc), _) => Index::get(Table::UiPages, "by_embeddedInDocId")?.eq("embeddedInDocId", doc),
        (None, Some(p)) => {
            Index::get(Table::UiPages, "by_workspaceId_and_projectId")?.eq("workspaceId", workspace).eq("projectId", p)
        }
        (None, None) => Index::get(Table::UiPages, "by_workspaceId")?.eq("workspaceId", workspace),
    };
    let ac = access(ctx, r, me);
    let rows = r
        .walk(&range, Order::Desc, None)?
        .filter(|p| !truthy(p.get("archived")) && f.pinned.is_none_or(|want| truthy(p.get("pinned")) == want))
        .visible_take(&viewer_for(me), &in_workspace, LIST_MAX);
    let mut out = vec![];
    for row in rows {
        let project_ok = f.project.is_none_or(|p| row.get().get("projectId").and_then(Value::as_str) == Some(p));
        if project_ok && ac.can(&Place::of(row.get()), Feature::Docs, Level::View)? {
            out.push(row);
        }
    }
    Ok(out)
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
    let filter =
        PageFilter { project: a.project_id.as_deref(), pinned: a.pinned, embedded_in: a.embedded_in_doc_id.as_deref() };
    let rows = list_pages(ctx, r, &me, &filter)?;
    Ok(Visible::from_rows(rows.into_iter().map(|p| p.map(|p| page_summary(&p))).collect()).flatten().map(Value::Array))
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
