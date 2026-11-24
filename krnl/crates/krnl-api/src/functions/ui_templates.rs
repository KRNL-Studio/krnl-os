//! Templates: a typed workspace app in one call. A template bundle declares its databases (by a name of its
//! own, `ref`, with their typed properties), its Tier 2 widgets and its Tier 1 pages, whose specs and
//! manifests name the databases by those refs. Installing makes every database, then every widget and page
//! with each ref replaced by the database's new id, all in one write: it lands whole or not at all.
//!
//! Property ids are the template's own and stay as they are (a database's property ids are its own), so a
//! binding keeps naming the same property when someone renames it later. Installing the same template again
//! under the same name finds the first install and returns it; a second copy takes a name of its own
//! (`slug`), and its pages and widgets are given slugs of their own with it.
//!
//! `burn-tracker@v1` is built in: hub/src/components/intelligent-ui/templates/burnTracker.ts, as JSON
//! (ui_templates/burn_tracker_v1.json; the tests check its markup is still the hub's).

use std::collections::BTreeMap;

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::databases::{create_for, NewDatabase};
use super::ui_pages::{create_page, save_widget, NewPage, SaveWidget};
use super::ui_spec::{is_valid_slug, rebind};
use super::{str_of, Functions, Run};
use crate::access::require_member;
use crate::rpc::Ctx;

pub const FUNCTIONS: Functions = &[("templates:install", Run::Mutation(install_rpc))];

const BURN_TRACKER_V1: &str = include_str!("ui_templates/burn_tracker_v1.json");
pub(crate) const MAX_DATABASES: usize = 16;
pub(crate) const MAX_WIDGETS: usize = 16;
pub(crate) const MAX_PAGES: usize = 8;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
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

/// Installs a template for the member: every database, widget and page, or nothing.
pub(crate) fn install(ctx: &Ctx, w: &Write, me: &Doc, a: Install) -> AppResult<Value> {
    let bundle = match (&a.template, a.bundle) {
        (Some(name), None) => built_in(name).ok_or_else(|| {
            AppError::app("not_found", format!("No template {name}. Built in: {}", BUILT_IN.join(", ")))
        })?,
        (None, Some(b)) if b.is_object() => b,
        (None, Some(_)) => return Err(bad("A template bundle is an object")),
        _ => return Err(bad("Name a built-in template, or give a template bundle, not both")),
    };
    let key = bundle
        .get("key")
        .and_then(Value::as_str)
        .filter(|k| is_valid_slug(k))
        .ok_or_else(|| bad("A template needs a key: a slug such as burn-tracker"))?;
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

    // The same template under the same name again: the first install, as it is.
    let first_slug = named(pages[0].get("slug").and_then(Value::as_str).unwrap_or(key), install_name, true)?;
    let range = krnl_store::Index::get(Table::UiPages, "by_workspaceId_and_slug")?
        .eq("workspaceId", workspace.as_str())
        .eq("slug", first_slug.as_str());
    let existing = w
        .walk(&range, krnl_store::Order::Asc, None)?
        .filter(|p| !super::js::truthy(p.get("archived")))
        .visible_take(&crate::access::viewer_for(me), &crate::access::in_workspace, 1);
    if let Some(page) = existing.into_iter().next().map(|p| p.into_inner()) {
        if page.get("template").and_then(|t| t.get("id")).and_then(Value::as_str) == Some(template_id.as_str()) {
            super::ui_pages::page_for(ctx, w, me, str_of(&page, "_id"), crate::access::Level::View)?;
            let t = &page["template"];
            return Ok(json!({ "installed": false, "template": template_id, "pages": [page_view(&page)],
                              "databases": t["databases"], "widgets": t["widgets"] }));
        }
        return Err(AppError::app(
            "conflict",
            format!("A page called {first_slug} is already here. Give this install a slug of its own to install it beside it."),
        ));
    }

    // Databases, by the template's refs.
    let mut ids: BTreeMap<String, String> = BTreeMap::new();
    let mut made = vec![];
    for (i, d) in databases.iter().enumerate() {
        let r = d
            .get("ref")
            .and_then(Value::as_str)
            .filter(|r| ref_ok(r))
            .ok_or_else(|| bad(format!("databases[{i}] needs a ref: an id-like name the specs use")))?;
        if ids.contains_key(r) {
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
            NewDatabase {
                name: name.clone(),
                project_id: a.project_id.clone(),
                folder_id: a.folder_id.clone(),
                properties,
            },
        )?;
        ids.insert(r.to_owned(), id.clone());
        let db = w.get(Table::Databases, &id)?.expect("just made");
        let props: Vec<Value> = db["properties"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| json!({ "id": p["id"], "name": p["name"], "type": p["type"] }))
            .collect();
        made.push(json!({ "ref": r, "id": id, "name": db["name"], "properties": props }));
    }

    // Widgets, with their grants pointed at the new databases.
    let mut slugs: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut saved = vec![];
    for (i, wd) in widgets.iter().enumerate() {
        for k in wd.as_object().into_iter().flatten().map(|(k, _)| k) {
            if !["manifest", "htmlBundle", "title", "description"].contains(&k.as_str()) {
                return Err(bad(format!("widgets[{i}] has no field {k}")));
            }
        }
        let mut manifest = wd.get("manifest").cloned().unwrap_or(Value::Null);
        rebind(&mut manifest, &ids);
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
                manifest,
                html_bundle: wd.get("htmlBundle").cloned().unwrap_or(Value::Null),
                title: text("title"),
                description: text("description"),
                expected_version: None,
            },
        )
        .map_err(|e| match e {
            AppError::AppWithData { code: "conflict", .. } => AppError::app(
                "conflict",
                format!("A widget called {base} is already here. Give this install a slug of its own to install it beside it."),
            ),
            other => other,
        })?;
        slugs.insert(base.clone(), (str_of(&row, "_id").to_owned(), str_of(&row, "slug").to_owned()));
        saved.push(json!({ "slug": row["slug"], "id": row["_id"], "version": row["version"] }));
    }

    // Pages last, bound to both.
    let record = json!({ "id": template_id, "databases": made, "widgets": saved });
    let mut out_pages = vec![];
    for (i, p) in pages.iter().enumerate() {
        for k in p.as_object().into_iter().flatten().map(|(k, _)| k) {
            if !["slug", "title", "icon", "pinned", "spec"].contains(&k.as_str()) {
                return Err(bad(format!("pages[{i}] has no field {k}")));
            }
        }
        let mut spec = p.get("spec").cloned().unwrap_or(Value::Null);
        rebind(&mut spec, &ids);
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
                template: Some(record.clone()),
            },
        )?;
        out_pages.push(page_view(&page));
    }
    Ok(json!({ "installed": true, "template": template_id, "pages": out_pages, "databases": made, "widgets": saved }))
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
