//! Templates: a typed workspace app in one call. A template bundle declares its databases (by a name of its
//! own, `ref`, with their typed properties), its Tier 2 widgets and its Tier 1 pages, whose specs and
//! manifests name the databases by those refs. Installing makes every database, then every widget and page
//! with each ref replaced by the database's new id, all in one write: it lands whole or not at all.
//!
//! Property ids are the template's own and stay as they are (a database's property ids are its own), so a
//! binding keeps naming the same property when someone renames it later.
//!
//! Each page an install makes carries the install's record, which only the server writes: the template
//! (`key@vN`), where it came from (`builtin` or `custom`), the SHA-256 of the bundle as canonical JSON, where
//! it was installed, and every database, widget and page it made. Every page also carries the install's name
//! (`installKey`, indexed, never changed: the first page's slug when it was made), so installing again with
//! the same name finds the install however its pages were renamed or archived since, and returns it as it is,
//! but only when every one of those matches (the same bundle from the same source, to the same place) and
//! everything it made is still there; anything else is a conflict, never a partial answer. Who cannot see any
//! page of an install hears only that the name is taken, whatever the install is. A custom bundle can never
//! take a built-in template's key. A second copy takes a name of its own (`slug`), and its pages and widgets
//! are given slugs of their own with it.
//!
//! `burn-tracker@v1` is built in: hub/src/components/intelligent-ui/templates/burnTracker.ts, as JSON
//! (ui_templates/burn_tracker_v1.json; the tests check its markup is still the hub's).

use std::collections::BTreeMap;

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::args::{args, id_arg, optional};
use super::databases::{create_for, NewDatabase};
use super::ui_pages::{
    bound_database, by_slug, create_page, page_for, place_for, save_widget, widget_meta_for, NewPage, SaveWidget,
};
use super::ui_spec::{is_valid_slug, rebind};
use super::{fields, str_of, Functions, Run};
use crate::access::{access, require_member, Level};
use crate::rpc::Ctx;

pub const FUNCTIONS: Functions = &[("templates:install", Run::Mutation(install_rpc))];

const BURN_TRACKER_V1: &str = include_str!("ui_templates/burn_tracker_v1.json");
pub(crate) const MAX_DATABASES: usize = 16;
pub(crate) const MAX_WIDGETS: usize = 16;
pub(crate) const MAX_PAGES: usize = 8;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn conflict(message: impl Into<String>) -> AppError {
    AppError::app("conflict", message)
}

/// The built-in templates, by `key@vN`.
pub(crate) fn built_in(name: &str) -> Option<Value> {
    match name {
        "burn-tracker@v1" | "burn-tracker" => {
            Some(serde_json::from_str(BURN_TRACKER_V1).expect("the built-in template"))
        }
        _ => None,
    }
}

pub(crate) const BUILT_IN: &[&str] = &["burn-tracker@v1"];

/// Whether a key is a built-in template's, at any version: no custom bundle may use one.
fn reserved(key: &str) -> bool {
    BUILT_IN.iter().any(|b| b.split('@').next() == Some(key))
}

/// A value as canonical JSON: object keys sorted at every depth, no spaces, so one bundle has one digest.
fn canonical(v: &Value, out: &mut String) {
    match v {
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            out.push('{');
            for (i, k) in keys.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(k.clone()).to_string());
                out.push(':');
                canonical(&o[k], out);
            }
            out.push('}');
        }
        Value::Array(a) => {
            out.push('[');
            for (i, x) in a.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                canonical(x, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// The SHA-256 of a bundle as canonical JSON, in hex.
pub(crate) fn digest(bundle: &Value) -> String {
    let mut text = String::new();
    canonical(bundle, &mut text);
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// What an install is asked for.
pub(crate) struct Install {
    pub template: Option<String>,
    pub bundle: Option<Value>,
    pub project_id: Option<String>,
    pub folder_id: Option<String>,
    /// The install's own name: the first page's slug, and the suffix of the others'.
    pub slug: Option<String>,
}

fn list<'v>(bundle: &'v Value, key: &str, max: usize, required: bool) -> AppResult<&'v [Value]> {
    match bundle.get(key) {
        None if !required => Ok(&[]),
        Some(Value::Array(items)) if items.len() <= max && (!required || !items.is_empty()) => Ok(items),
        _ => Err(bad(format!("A template's {key} is a list of {} to {max}", if required { 1 } else { 0 }))),
    }
}

fn ref_ok(r: &str) -> bool {
    !r.is_empty()
        && r.len() <= 128
        && r.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
        && r.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

/// A slug for `base` in this install: the base itself for the default install, else the install's name.
fn named(base: &str, install: Option<&str>, first: bool) -> AppResult<String> {
    let slug = match install {
        None => base.to_owned(),
        Some(name) if first => name.to_owned(),
        Some(name) => format!("{name}-{base}"),
    };
    if !is_valid_slug(&slug) {
        return Err(bad(format!("{slug} is not a slug: use up to 64 lower-case letters, digits and hyphens")));
    }
    Ok(slug)
}

/// Every embedded widget block that names `slug`, made to name the stored widget by its id and new slug.
fn point_widgets(value: &mut Value, slugs: &BTreeMap<String, (String, String)>) {
    match value {
        Value::Object(o) => {
            if o.get("type").and_then(Value::as_str) == Some("embedded_widget") {
                if let Some((id, slug)) =
                    o.get("widgetSlug").and_then(Value::as_str).and_then(|s| slugs.get(s)).cloned()
                {
                    o.insert("widgetSlug".into(), json!(slug));
                    o.insert("widgetId".into(), json!(id));
                }
            }
            o.values_mut().for_each(|v| point_widgets(v, slugs));
        }
        Value::Array(a) => a.iter_mut().for_each(|v| point_widgets(v, slugs)),
        _ => {}
    }
}

fn page_view(page: &Doc) -> Value {
    json!({ "id": page["_id"], "slug": page.get("slug"), "title": page["title"], "version": page["version"],
            "pinned": page["pinned"] })
}

fn ids<'v>(record: &'v Value, key: &str) -> impl Iterator<Item = &'v Value> {
    record.get(key).and_then(Value::as_array).into_iter().flatten()
}

/// An install's record as a reader may be told it: what it is, and only the databases, widgets and pages it
/// made that the reader can see now, with their names and properties as they are now, never as they were.
pub(crate) fn template_view(ctx: &Ctx, r: &Read, me: &Doc, record: &Value) -> AppResult<Value> {
    let ac = access(ctx, r, me);
    let mut databases = vec![];
    for d in ids(record, "databases") {
        let Some(id) = d.get("id").and_then(Value::as_str) else { continue };
        if let Some(db) = bound_database(&ac, r, me, id, Level::View)? {
            let props: Vec<Value> = db["properties"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|p| json!({ "id": p["id"], "name": p["name"], "type": p["type"] }))
                .collect();
            databases.push(json!({ "ref": d["ref"], "id": id, "name": db["name"], "properties": props }));
        }
    }
    let mut widgets = vec![];
    for x in ids(record, "widgets") {
        let Some(id) = x.get("id").and_then(Value::as_str) else { continue };
        // Metadata only: template summaries never load widget HTML markup into memory.
        if let Ok(row) = widget_meta_for(ctx, r, me, id, Level::View) {
            widgets.push(json!({ "slug": row["slug"], "id": id, "version": row["version"] }));
        }
    }
    let mut pages = vec![];
    for id in ids(record, "pages").filter_map(Value::as_str) {
        if let Ok(page) = page_for(ctx, r, me, id, Level::View) {
            pages.push(page_view(&page));
        }
    }
    Ok(json!({ "id": record["id"], "source": record["source"], "databases": databases, "widgets": widgets,
               "pages": pages }))
}

/// Every page an install made under this name, archived ones included, oldest first.
fn install_pages(r: &Read, workspace: &str, install_key: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::UiPages, "by_workspaceId_and_installKey")?
        .eq("workspaceId", workspace)
        .eq("installKey", install_key);
    let anyone = krnl_core::access::Viewer { user_id: String::new(), memberships: Default::default() };
    Ok(r.walk(&range, Order::Asc, None)?
        .visible_take(&anyone, &|_: &krnl_core::access::Viewer, _: &Doc| true, MAX_PAGES + 1)
        .into_iter()
        .map(Visible::into_inner)
        .collect())
}

/// A page an install made, given a fresh id (its doc moved to another audience): the install's record, on
/// every page of it, names the new id.
pub(crate) fn repoint_page(w: &Write, page: &Doc, old: &str, new: &str) -> AppResult<()> {
    let Some(key) = page.get("installKey").and_then(Value::as_str) else { return Ok(()) };
    for row in install_pages(w, str_of(page, "workspaceId"), key)? {
        let Some(mut record) = row.get("template").filter(|t| t.is_object()).cloned() else { continue };
        let Some(pages) = record.get_mut("pages").and_then(Value::as_array_mut) else { continue };
        if !pages.iter().any(|p| p == old) {
            continue;
        }
        pages.iter_mut().filter(|p| *p == old).for_each(|p| *p = json!(new));
        w.patch(Table::UiPages, str_of(&row, "_id"), fields(json!({ "template": record })))?;
    }
    Ok(())
}

/// The name asked for is taken, said the same whatever has it, so it tells of nothing the caller cannot see.
fn taken(first_slug: &str) -> AppError {
    conflict(format!(
        "A page called {first_slug} is already here. Give this install a slug of its own to install it beside it."
    ))
}

/// The same install asked for again: what it made, all of it, or a conflict that says why it cannot be. Only
/// a caller who can see a page of it is told more than that the name is taken.
fn replay(ctx: &Ctx, w: &Write, me: &Doc, pages: &[Doc], wanted: &Value, first_slug: &str) -> AppResult<Value> {
    let seen = pages.iter().any(|p| page_for(ctx, w, me, str_of(p, "_id"), Level::View).is_ok());
    let record = pages.iter().find_map(|p| p.get("template").filter(|t| t.is_object()));
    let (Some(record), true) = (record, seen) else { return Err(taken(first_slug)) };
    if record.get("id") != wanted.get("id") {
        return Err(taken(first_slug));
    }
    for k in ["installKey", "source", "digest", "projectId", "folderId"] {
        if record.get(k).unwrap_or(&Value::Null) != wanted.get(k).unwrap_or(&Value::Null) {
            return Err(conflict(format!(
                "{first_slug} is another install of {}: it came from a different bundle or was installed somewhere else. Give this install a slug of its own to install it beside it.",
                wanted["id"].as_str().unwrap_or_default()
            )));
        }
    }
    // Whole: every page it made is still here and live (the first among them), and every database and widget.
    let view = template_view(ctx, w, me, record)?;
    let whole = ["databases", "widgets", "pages"]
        .iter()
        .all(|k| view[k].as_array().map_or(0, Vec::len) == ids(record, k).count());
    if !whole || ids(record, "pages").count() == 0 {
        return Err(conflict(format!(
            "The install of {} at {first_slug} is no longer whole: something it made was removed or moved out of reach. Give this install a slug of its own to install it again.",
            wanted["id"].as_str().unwrap_or_default()
        )));
    }
    Ok(json!({ "installed": false, "template": record["id"], "source": record["source"], "pages": view["pages"],
               "databases": view["databases"], "widgets": view["widgets"] }))
}

/// Installs a template for the member: every database, widget and page, or nothing.
pub(crate) fn install(ctx: &Ctx, w: &Write, me: &Doc, a: Install) -> AppResult<Value> {
    let (bundle, source) = match (&a.template, a.bundle) {
        (Some(name), None) => (
            built_in(name).ok_or_else(|| {
                AppError::app("not_found", format!("No template {name}. Built in: {}", BUILT_IN.join(", ")))
            })?,
            "builtin",
        ),
        (None, Some(b)) if b.is_object() => (b, "custom"),
        (None, Some(_)) => return Err(bad("A template bundle is an object")),
        _ => return Err(bad("Name a built-in template, or give a template bundle, not both")),
    };
    let key = bundle
        .get("key")
        .and_then(Value::as_str)
        .filter(|k| is_valid_slug(k))
        .ok_or_else(|| bad("A template needs a key: a slug such as burn-tracker"))?;
    if source == "custom" && reserved(key) {
        return Err(bad(format!("{key} is a built-in template's key. Give your template a key of its own.")));
    }
    let version = bundle
        .get("version")
        .and_then(Value::as_f64)
        .filter(|v| v.fract() == 0.0 && *v >= 1.0 && *v <= 9999.0)
        .ok_or_else(|| bad("A template needs a whole version number from 1"))?;
    let template_id = format!("{key}@v{version}");
    for k in bundle.as_object().into_iter().flatten().map(|(k, _)| k) {
        if !["key", "version", "name", "description", "databases", "widgets", "pages"].contains(&k.as_str()) {
            return Err(bad(format!("A template has no field {k}")));
        }
    }
    let databases = list(&bundle, "databases", MAX_DATABASES, false)?;
    let widgets = list(&bundle, "widgets", MAX_WIDGETS, false)?;
    let pages = list(&bundle, "pages", MAX_PAGES, true)?;
    if let Some(s) = &a.slug {
        if !is_valid_slug(s) {
            return Err(bad("An install's slug is up to 64 lower-case letters, digits and hyphens"));
        }
    }
    let install_name = a.slug.as_deref().filter(|s| Some(*s) != pages[0].get("slug").and_then(Value::as_str));
    let workspace = str_of(me, "workspaceId").to_owned();

    // Whether the member may install here at all comes before anything about an earlier install.
    place_for(ctx, w, me, a.project_id.as_deref(), a.folder_id.as_deref(), "template")?;
    let first_slug = named(pages[0].get("slug").and_then(Value::as_str).unwrap_or(key), install_name, true)?;
    let mut record = json!({
        "id": template_id, "source": source, "digest": digest(&bundle), "installKey": first_slug,
        "projectId": a.project_id, "folderId": a.folder_id, "install": install_name,
    });

    // An install under this name again (found by the name it was made under, not by a page's slug now): that
    // install, whole, or a conflict. A page of another kind with the slug is the name taken.
    let earlier = install_pages(w, &workspace, &first_slug)?;
    if !earlier.is_empty() {
        return replay(ctx, w, me, &earlier, &record, &first_slug);
    }
    if by_slug(w, Table::UiPages, &workspace, &first_slug)?.is_some() {
        return Err(taken(&first_slug));
    }

    // Databases, by the template's refs.
    let mut refs: BTreeMap<String, String> = BTreeMap::new();
    let mut made = vec![];
    for (i, d) in databases.iter().enumerate() {
        let r = d
            .get("ref")
            .and_then(Value::as_str)
            .filter(|r| ref_ok(r))
            .ok_or_else(|| bad(format!("databases[{i}] needs a ref: an id-like name the specs use")))?;
        if refs.contains_key(r) {
            return Err(bad(format!("Two databases use the ref {r}")));
        }
        for k in d.as_object().into_iter().flatten().map(|(k, _)| k) {
            if !["ref", "name", "properties"].contains(&k.as_str()) {
                return Err(bad(format!("databases[{i}] has no field {k}")));
            }
        }
        let name = d.get("name").and_then(Value::as_str).unwrap_or("Untitled database").to_owned();
        let properties = d.get("properties").cloned();
        if let Some(p) = &properties {
            super::databases::properties_arg(p)?;
        }
        let id = create_for(
            ctx,
            w,
            me,
            NewDatabase { name, project_id: a.project_id.clone(), folder_id: a.folder_id.clone(), properties },
        )?;
        refs.insert(r.to_owned(), id.clone());
        made.push(json!({ "ref": r, "id": id }));
    }

    // Widgets, filed where the pages go, with their grants pointed at the new databases.
    let mut slugs: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut saved = vec![];
    for (i, wd) in widgets.iter().enumerate() {
        for k in wd.as_object().into_iter().flatten().map(|(k, _)| k) {
            if !["manifest", "htmlBundle", "title", "description"].contains(&k.as_str()) {
                return Err(bad(format!("widgets[{i}] has no field {k}")));
            }
        }
        let mut manifest = wd.get("manifest").cloned().unwrap_or(Value::Null);
        rebind(&mut manifest, &refs);
        let base = manifest.get("slug").and_then(Value::as_str).unwrap_or_default().to_owned();
        if let (Some(name), true) = (install_name, manifest.is_object()) {
            manifest["slug"] = json!(named(&base, Some(name), false)?);
        }
        let text = |k: &str| wd.get(k).and_then(Value::as_str).map(str::to_owned);
        let row = save_widget(
            ctx,
            w,
            me,
            SaveWidget {
                project_id: a.project_id.clone(),
                folder_id: a.folder_id.clone(),
                manifest,
                html_bundle: wd.get("htmlBundle").cloned().unwrap_or(Value::Null),
                title: text("title"),
                description: text("description"),
                expected_version: None,
            },
        )
        .map_err(|e| match e {
            AppError::AppWithData { code: "conflict", .. } => conflict(format!(
                "A widget called {base} is already here. Give this install a slug of its own to install it beside it."
            )),
            other => other,
        })?;
        slugs.insert(base.clone(), (str_of(&row, "_id").to_owned(), str_of(&row, "slug").to_owned()));
        saved.push(json!({ "slug": base, "id": row["_id"] }));
    }

    // Pages last, bound to both.
    record["databases"] = json!(made);
    record["widgets"] = json!(saved);
    let mut page_ids = vec![];
    for (i, p) in pages.iter().enumerate() {
        for k in p.as_object().into_iter().flatten().map(|(k, _)| k) {
            if !["slug", "title", "icon", "pinned", "spec"].contains(&k.as_str()) {
                return Err(bad(format!("pages[{i}] has no field {k}")));
            }
        }
        let mut spec = p.get("spec").cloned().unwrap_or(Value::Null);
        rebind(&mut spec, &refs);
        point_widgets(&mut spec, &slugs);
        let base = p.get("slug").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| format!("{key}-{i}"));
        let text = |k: &str| p.get(k).and_then(Value::as_str).map(str::to_owned);
        let page = create_page(
            ctx,
            w,
            me,
            NewPage {
                project_id: a.project_id.clone(),
                folder_id: a.folder_id.clone(),
                slug: Some(if i == 0 { first_slug.clone() } else { named(&base, install_name, false)? }),
                title: text("title"),
                icon: text("icon"),
                pinned: p.get("pinned").and_then(Value::as_bool).unwrap_or(false),
                embedded_in_doc_id: None,
                spec,
                template: None,
            },
        )?;
        page_ids.push(str_of(&page, "_id").to_owned());
    }
    // Every page holds the whole record, so a replay from any of them finds all the install made.
    record["pages"] = json!(page_ids);
    for id in &page_ids {
        w.patch(Table::UiPages, id, fields(json!({ "template": record, "installKey": first_slug })))?;
    }
    let view = template_view(ctx, w, me, &record)?;
    Ok(json!({ "installed": true, "template": template_id, "source": source, "pages": view["pages"],
               "databases": view["databases"], "widgets": view["widgets"] }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InstallArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    template: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    bundle: Option<Value>,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    slug: Option<String>,
}

fn install_rpc(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: InstallArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &a.workspace_id)?;
    install(
        ctx,
        w,
        &me,
        Install {
            template: a.template,
            bundle: a.bundle,
            project_id: a.project_id,
            folder_id: a.folder_id,
            slug: a.slug,
        },
    )
}
