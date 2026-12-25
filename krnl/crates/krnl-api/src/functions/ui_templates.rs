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
//! A built-in template at a later version over an install of an earlier one (same key, same place, both
//! built in) upgrades that install in place (`upgrade`): every database, property, widget and page it made
//! keeps its id, its rows and whatever people renamed; what the new version adds is added (properties by the
//! template's ids, or a property of the same name and type the database already has; databases; widgets;
//! pages), the pages take the new version's specs, and the record becomes the new version's, so installing it
//! again is a replay. Nothing is deleted or retyped: a property whose type differs from the template's is a
//! conflict, and nothing is written. A widget still exactly as the earlier version shipped it takes the new
//! version's markup; one a person has changed keeps theirs.
//!
//! The burn tracker patches the stored spec. It keeps edits and asks before using an old sample balance.
//!
//! The core keeps every version of a template as shipped (`SHIPPED`), so digests stay the same. A key alone
//! installs its latest version. Tests check the burn tracker's gauge against
//! hub/src/components/intelligent-ui/templates/burnTracker.ts.

use std::collections::{BTreeMap, HashSet};

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::args::{args, id_arg, optional};
use super::databases::{create_for, NewDatabase};
use super::ui_pages::{
    bound_database, by_slug, can_view_page, create_page, page_for, place_for, save_widget, update_page,
    widget_meta_for, NewPage, PageChange, SaveWidget,
};
use super::ui_spec::{is_valid_slug, rebind};
use super::{fields, str_of, Functions, Run};
use crate::access::{access, require_member, Level};
use crate::rpc::Ctx;

pub const FUNCTIONS: Functions = &[
    ("templates:install", Run::Mutation(install_rpc)),
    ("templates:list", Run::Query(list_rpc)),
    ("templates:preview", Run::Query(preview_rpc)),
];

/// A template the core ships.
struct Shipped {
    /// `key@vN`.
    name: &'static str,
    bundle: &'static str,
    /// Rows for its databases, to show it with before it is installed. Not in the bundle, so new ones leave its
    /// digest as it is, and an install starts empty.
    examples: Option<&'static str>,
    /// The cover of its page, for one older than covers. A page is given it as it is made, so the bundle and its
    /// digest stay as they were shipped.
    cover: Option<&'static str>,
}

/// The first version of an app that has a cover and example rows, from the two files of its name.
macro_rules! app {
    ($key:literal) => {
        Shipped {
            name: concat!($key, "@v1"),
            bundle: include_str!(concat!("ui_templates/", $key, "_v1.json")),
            examples: Some(include_str!(concat!("ui_templates/examples/", $key, ".json"))),
            cover: None,
        }
    };
}
/// A version of the burn tracker, which is older than covers.
const fn burn_tracker(name: &'static str, bundle: &'static str) -> Shipped {
    Shipped { name, bundle, examples: None, cover: None }
}

/// Every version of a key, oldest first: a version once shipped stays byte for byte as it was, since its digest
/// is every install's, and a later one upgrades those in place (`upgrade`). The New app window shows them in this
/// order.
const SHIPPED: &[Shipped] = &[
    app!("health"),
    app!("deals"),
    app!("money"),
    app!("habits"),
    app!("films"),
    app!("content"),
    app!("invoices"),
    app!("trips"),
    app!("hiring"),
    app!("books"),
    app!("stock"),
    app!("event"),
    burn_tracker("burn-tracker@v1", include_str!("ui_templates/burn_tracker_v1.json")),
    // Expenses, Fixed Subscriptions and Metered Infra with every column packages/connectors writes.
    burn_tracker("burn-tracker@v2", include_str!("ui_templates/burn_tracker_v2.json")),
    // The hub's gauge, which shows a breach in red and not the brand orange.
    burn_tracker("burn-tracker@v3", include_str!("ui_templates/burn_tracker_v3.json")),
    // No invented cash in the bank (v3 bound everyone's to 4200000) and a description that quotes no cap. A page
    // whose cash a person set keeps it (`patch_tracker`).
    burn_tracker("burn-tracker@v4", include_str!("ui_templates/burn_tracker_v4.json")),
    // Fixes Log expense in the gauge. The databases, page and widget manifest are unchanged.
    Shipped {
        name: "burn-tracker@v5",
        bundle: include_str!("ui_templates/burn_tracker_v5.json"),
        examples: Some(include_str!("ui_templates/examples/burn_tracker.json")),
        cover: Some(include_str!("ui_templates/burn_tracker_cover.json")),
    },
];
pub(crate) const MAX_DATABASES: usize = 16;
pub(crate) const MAX_WIDGETS: usize = 16;
pub(crate) const MAX_PAGES: usize = 8;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn conflict(message: impl Into<String>) -> AppError {
    AppError::app("conflict", message)
}

fn key_of(name: &str) -> &str {
    name.split('@').next().unwrap_or(name)
}

/// The template of that name: `key@vN`, or a key alone for its latest version.
fn shipped(name: &str) -> Option<&'static Shipped> {
    SHIPPED.iter().rev().find(|t| t.name == name || key_of(t.name) == name)
}

/// The latest version of each template, in the order they are shown.
fn latest() -> impl Iterator<Item = &'static Shipped> {
    SHIPPED
        .iter()
        .enumerate()
        .filter(|(i, t)| !SHIPPED[i + 1..].iter().any(|l| key_of(l.name) == key_of(t.name)))
        .map(|(_, t)| t)
}

fn parsed(text: &str) -> Value {
    serde_json::from_str(text).expect("a template the core ships")
}

/// A built-in template's bundle, by `key@vN` or by its key alone.
pub(crate) fn built_in(name: &str) -> Option<Value> {
    shipped(name).map(|t| parsed(t.bundle))
}

/// A built-in template's bundle as its pages are made from it: one older than covers has been given its cover.
pub(crate) fn dressed(name: &str) -> Option<Value> {
    let found = shipped(name)?;
    let mut bundle = parsed(found.bundle);
    if let Some(cover) = found.cover {
        bundle["pages"][0]["spec"]["cover"] = parsed(cover);
    }
    Some(bundle)
}

/// Whether a key is a built-in template's, at any version: no custom bundle may use one.
fn reserved(key: &str) -> bool {
    SHIPPED.iter().any(|t| key_of(t.name) == key)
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

/// A field of a JSON value as text, empty when it is not.
fn text_of<'v>(v: &'v Value, k: &str) -> &'v str {
    v.get(k).and_then(Value::as_str).unwrap_or_default()
}

fn ids<'v>(record: &'v Value, key: &str) -> impl Iterator<Item = &'v Value> {
    record.get(key).and_then(Value::as_array).into_iter().flatten()
}

/// A database record's `adoptedProperties` (the template's property ids an upgrade found as other properties of
/// the database, to the ids those have), only those whose property the database still has.
fn adopted_in(d: &Value, db: &Doc) -> BTreeMap<String, String> {
    let has = |id: &str| db["properties"].as_array().into_iter().flatten().any(|p| text_of(p, "id") == id);
    d.get("adoptedProperties")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(tid, id)| id.as_str().filter(|id| has(id)).map(|id| (tid.clone(), id.to_owned())))
        .collect()
}

/// An install's record as a reader may be told it: what it is, and only the databases, widgets and pages it
/// made that the reader can see now, with their names and properties as they are now, never as they were. A
/// database whose template properties an upgrade found under other ids says so (`adoptedProperties`), so a
/// column found that way is still known by the template's id after it is renamed.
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
            let mut view = json!({ "ref": d["ref"], "id": id, "name": db["name"], "properties": props });
            let adopted = adopted_in(d, &db);
            if !adopted.is_empty() {
                view["adoptedProperties"] = json!(adopted);
            }
            databases.push(view);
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
    let mut out = json!({ "id": record["id"], "source": record["source"], "databases": databases, "widgets": widgets,
                          "pages": pages });
    if let Some(key) = record.get("installKey").filter(|k| k.is_string()) {
        out["installKey"] = key.clone();
    }
    Ok(out)
}

/// Verifies whether a Phase 2B (`907d129a`) record (`source` absent) genuinely came from a built-in
/// bundle rather than a Phase 2B custom bundle that reused a built-in ID (such as `burn-tracker@v1`),
/// and recovers its original install name (`None` for the default install, `Some(prefix)` for a named
/// copy, encoded in the prefixed widget slug `"{prefix}-{base}"`).
///
/// When `strict` is `true` (authorizing an in-place upgrade or built-in replay), requires positive
/// creation evidence (`created_field`) or an exact live match for full database property definitions
/// (including `settings`), widget `manifest`, widget `htmlBundle`, and page `spec` — never relying on
/// `version > 1` heuristics on a baseline-only replica to overwrite a potentially custom bundle.
/// When `strict` is `false` (install-key resolution for listing/ownership), allows an edited widget's
/// HTML on a baseline-only replica while its manifest, title, description, database projection, and
/// page spec still match the shipped built-in.
fn phase2b_builtin_install(
    r: &Read,
    workspace: &str,
    page_id: &str,
    t: &Value,
    strict: bool,
) -> AppResult<Option<Option<String>>> {
    if t.get("source").is_some() {
        return Ok(None);
    }
    let Some(tid) = t.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    // Phase 2B (`907d129a`) ONLY ever shipped `burn-tracker@v1`. Never infer built-in provenance for
    // later versions (such as `burn-tracker@v2`) on a `source`-less record.
    if tid != "burn-tracker@v1" {
        return Ok(None);
    }
    let Some(bundle) = built_in(tid) else {
        return Ok(None);
    };
    let want_dbs = bundle.get("databases").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let have_dbs = t.get("databases").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if have_dbs.len() != want_dbs.len() {
        return Ok(None);
    }
    let mut refs = BTreeMap::new();
    for (h, w) in have_dbs.iter().zip(want_dbs) {
        let (Some(hr), Some(wr), Some(db_id)) = (
            h.get("ref").and_then(Value::as_str),
            w.get("ref").and_then(Value::as_str),
            h.get("id").and_then(Value::as_str),
        ) else {
            return Ok(None);
        };
        if hr != wr || !krnl_core::id::is_id_of(db_id, Table::Databases) {
            return Ok(None);
        }
        let db_ws = r.get_field(Table::Databases, db_id, "workspaceId").map_err(AppError::Internal)?;
        if let Some(ws) = &db_ws {
            if ws.as_str() != Some(workspace) {
                return Ok(None);
            }
        } else if let Some(orig_ws) =
            r.original_field(Table::Databases, db_id, "workspaceId").map_err(AppError::Internal)?
        {
            if orig_ws.as_str() != Some(workspace) {
                return Ok(None);
            }
        }
        // Phase 2B (`907d129a`) always recorded each database's creation-time `name` and
        // `properties` (`[{id, name, type}]`) in `template.databases`. Verify that immutable
        // creation-time schema matches the built-in bundle, and also verify full property
        // definitions (including `settings`) against true creation history, retained baseline
        // history (even if the database was permanently deleted), or the live database.
        if h.get("name") != w.get("name") {
            return Ok(None);
        }
        let want_props: Vec<Value> = w
            .get("properties")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|p| json!({ "id": p["id"], "name": p["name"], "type": p["type"] }))
            .collect();
        let Some(have_props) = h.get("properties").and_then(Value::as_array) else {
            return Ok(None);
        };
        if *have_props != want_props {
            return Ok(None);
        }
        // Verify full database property definitions (including `settings`, which Phase 2B's
        // `template.databases[i].properties` projection omitted):
        // - When `strict` (authorizing an in-place upgrade), require positive local creation
        //   history (`created_initial_field`) because v2 baseline snapshots strip `computedRelations`
        //   and cannot distinguish an unedited built-in database from a custom database edited to
        //   match before baseline capture.
        // - When `!strict` (install-key resolution), accept retained baseline or live properties.
        if strict {
            let Some(Some(props)) =
                r.created_initial_field(Table::Databases, db_id, "properties").map_err(AppError::Internal)?
            else {
                return Ok(None);
            };
            if Some(&props) != w.get("properties") {
                return Ok(None);
            }
        } else {
            let recorded_props =
                match r.initial_field(Table::Databases, db_id, "properties").map_err(AppError::Internal)? {
                    Some(v) => Some(v),
                    None if db_ws.is_some() => {
                        Some(r.get_field(Table::Databases, db_id, "properties").map_err(AppError::Internal)?)
                    }
                    None => None,
                };
            if let Some(props) = recorded_props {
                if props.as_ref() != w.get("properties") {
                    return Ok(None);
                }
            }
        }
        refs.insert(hr.to_owned(), db_id.to_owned());
    }
    let want_widgets = bundle.get("widgets").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let have_widgets = t.get("widgets").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if have_widgets.len() != want_widgets.len() || want_widgets.is_empty() {
        return Ok(None);
    }
    let mut prefix: Option<Option<String>> = None;
    let mut slugs: BTreeMap<String, (String, String)> = BTreeMap::new();
    let default_first_slug = bundle.pointer("/pages/0/slug").and_then(Value::as_str);
    for (hw, ww) in have_widgets.iter().zip(want_widgets) {
        let (Some(h_slug), Some(wid), Some(base), Some(want_html)) = (
            hw.get("slug").and_then(Value::as_str),
            hw.get("id").and_then(Value::as_str),
            ww.pointer("/manifest/slug").and_then(Value::as_str),
            ww.get("htmlBundle").and_then(Value::as_str),
        ) else {
            return Ok(None);
        };
        let this_prefix = if h_slug == base {
            None
        } else if let Some(p) =
            h_slug.strip_suffix(&format!("-{base}")).filter(|p| is_valid_slug(p) && Some(*p) != default_first_slug)
        {
            Some(p.to_owned())
        } else {
            return Ok(None);
        };
        match &prefix {
            None => prefix = Some(this_prefix),
            Some(existing) if *existing != this_prefix => return Ok(None),
            _ => {}
        }
        if !krnl_core::id::is_id_of(wid, Table::UiWidgets) {
            return Ok(None);
        }
        let mut expected_manifest = ww.get("manifest").cloned().unwrap_or(Value::Null);
        rebind(&mut expected_manifest, &refs);
        if let Some(obj) = expected_manifest.as_object_mut() {
            obj.insert("slug".into(), json!(h_slug));
        }
        let widget_ws = r.get_field(Table::UiWidgets, wid, "workspaceId").map_err(AppError::Internal)?;
        if let Some(ws) = &widget_ws {
            if ws.as_str() != Some(workspace) {
                return Ok(None);
            }
        } else if let Some(orig_ws) =
            r.original_field(Table::UiWidgets, wid, "workspaceId").map_err(AppError::Internal)?
        {
            if orig_ws.as_str() != Some(workspace) {
                return Ok(None);
            }
        }
        let widget_exists = widget_ws.is_some();
        // When authorizing an upgrade (`strict`) without local creation history (e.g., a
        // baseline-only replica), require the baseline/initial widget to be unedited (`version == 1`)
        // so a custom widget edited before the baseline snapshot was captured can never qualify.
        if strict && r.created_initial_field(Table::UiWidgets, wid, "version").map_err(AppError::Internal)?.is_none() {
            let initial_ver = match r.initial_field(Table::UiWidgets, wid, "version").map_err(AppError::Internal)? {
                Some(v) => Some(v),
                None if widget_exists => {
                    Some(r.get_field(Table::UiWidgets, wid, "version").map_err(AppError::Internal)?)
                }
                None => None,
            };
            if let Some(v) = initial_ver {
                if v.as_ref().and_then(Value::as_f64) != Some(1.0) {
                    return Ok(None);
                }
            }
        }
        // Always verify widget manifest, title, and description against creation/retained baseline
        // history (`initial_field`, ignoring post-creation/post-baseline edits), or against the
        // stored widget when live and history-less (never bypassed by `version > 1`).
        let manifest_ok = match r.initial_field(Table::UiWidgets, wid, "manifest").map_err(AppError::Internal)? {
            Some(orig) => orig.as_ref() == Some(&expected_manifest),
            None => {
                !widget_exists
                    || r.get_field(Table::UiWidgets, wid, "manifest").map_err(AppError::Internal)?.as_ref()
                        == Some(&expected_manifest)
            }
        };
        if !manifest_ok {
            return Ok(None);
        }
        let want_title = ww
            .get("title")
            .and_then(Value::as_str)
            .or_else(|| ww.pointer("/manifest/name").and_then(Value::as_str))
            .unwrap_or_default()
            .trim();
        let want_desc = ww
            .get("description")
            .and_then(Value::as_str)
            .or_else(|| ww.pointer("/manifest/description").and_then(Value::as_str))
            .unwrap_or_default()
            .trim();
        let title_ok = match r.initial_field(Table::UiWidgets, wid, "title").map_err(AppError::Internal)? {
            Some(orig) => orig.as_ref().and_then(Value::as_str) == Some(want_title),
            None => {
                !widget_exists
                    || r.get_field(Table::UiWidgets, wid, "title")
                        .map_err(AppError::Internal)?
                        .and_then(|v| v.as_str().map(|s| s == want_title))
                        .unwrap_or(false)
            }
        };
        let desc_ok = match r.initial_field(Table::UiWidgets, wid, "description").map_err(AppError::Internal)? {
            Some(orig) => orig.as_ref().and_then(Value::as_str) == Some(want_desc),
            None => {
                !widget_exists
                    || r.get_field(Table::UiWidgets, wid, "description")
                        .map_err(AppError::Internal)?
                        .and_then(|v| v.as_str().map(|s| s == want_desc))
                        .unwrap_or(false)
            }
        };
        if !title_ok || !desc_ok {
            return Ok(None);
        }
        // Verify widget HTML against true creation history (`created_initial_field`, never a
        // post-edit v2 `Baseline` snapshot). When `strict` (authorizing an upgrade), also check any
        // retained baseline history (even if deleted) or live HTML — never letting an unverified
        // baseline-only HTML edit qualify a custom bundle for upgrade. When `!strict` (install-key
        // resolution only), allow an edited widget's HTML while its manifest, title, and description
        // match the built-in.
        let html_ok = match r.created_initial_field(Table::UiWidgets, wid, "htmlBundle").map_err(AppError::Internal)? {
            Some(orig) => orig.as_ref().and_then(Value::as_str) == Some(want_html),
            None => {
                if strict {
                    let retained_or_live =
                        match r.initial_field(Table::UiWidgets, wid, "htmlBundle").map_err(AppError::Internal)? {
                            Some(v) => Some(v),
                            None if widget_exists => {
                                Some(r.get_field(Table::UiWidgets, wid, "htmlBundle").map_err(AppError::Internal)?)
                            }
                            None => None,
                        };
                    retained_or_live.is_none_or(|v| v.as_ref().and_then(Value::as_str) == Some(want_html))
                } else if !widget_exists
                    || r.get_field(Table::UiWidgets, wid, "htmlBundle")
                        .map_err(AppError::Internal)?
                        .and_then(|v| v.as_str().map(|s| s == want_html))
                        .unwrap_or(false)
                {
                    true
                } else {
                    let edited = r
                        .get_field(Table::UiWidgets, wid, "version")
                        .map_err(AppError::Internal)?
                        .and_then(|v| v.as_f64())
                        .is_some_and(|v| v > 1.0);
                    let live_title_ok = r
                        .get_field(Table::UiWidgets, wid, "title")
                        .map_err(AppError::Internal)?
                        .and_then(|v| v.as_str().map(|s| s == want_title))
                        .unwrap_or(false);
                    let live_desc_ok = r
                        .get_field(Table::UiWidgets, wid, "description")
                        .map_err(AppError::Internal)?
                        .and_then(|v| v.as_str().map(|s| s == want_desc))
                        .unwrap_or(false);
                    edited && live_title_ok && live_desc_ok
                }
            }
        };
        if !html_ok {
            return Ok(None);
        }
        slugs.insert(base.to_owned(), (wid.to_owned(), h_slug.to_owned()));
    }
    let want_pages = bundle.get("pages").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if want_pages.is_empty() {
        return Ok(None);
    }
    let key = bundle.get("key").and_then(Value::as_str).unwrap_or_default();
    let inferred_install = prefix.as_ref().and_then(|p| p.as_deref());
    let init_or_live = |field: &str| -> AppResult<Option<Value>> {
        match r.initial_field(Table::UiPages, page_id, field).map_err(AppError::Internal)? {
            Some(v) => Ok(v),
            None => r.get_field(Table::UiPages, page_id, field).map_err(AppError::Internal),
        }
    };
    // When authorizing an upgrade (`strict`) without local creation history (e.g., a baseline-only
    // replica), require the baseline/initial page to be unedited (`version == 1`) so a custom page
    // edited before the first v2 baseline was captured (e.g., adding `icon: "🔥"` or rewriting its
    // spec/title/slug) can never pass as an untouched built-in.
    if strict
        && r.created_initial_field(Table::UiPages, page_id, "version").map_err(AppError::Internal)?.is_none()
        && init_or_live("version")?.and_then(|v| v.as_f64()) != Some(1.0)
    {
        return Ok(None);
    }
    // Check creation/retained-baseline spec and persisted page metadata (`title`, `icon`, `pinned`)
    // via `initial_field` first so editing a custom page's live fields (including adding an omitted
    // `icon` later) can never make it qualify as built-in.
    let Some(actual_spec) = init_or_live("spec")? else {
        return Ok(None);
    };
    let actual_title = init_or_live("title")?;
    let actual_icon = init_or_live("icon")?;
    let actual_pinned = init_or_live("pinned")?;
    let created_slug = r.created_initial_field(Table::UiPages, page_id, "slug").map_err(AppError::Internal)?;
    let fallback_slug = if created_slug.is_none() { init_or_live("slug")? } else { None };
    let page_matches = want_pages.iter().enumerate().any(|(i, wp)| {
        let mut expected = wp.get("spec").cloned().unwrap_or(Value::Null);
        rebind(&mut expected, &refs);
        point_widgets(&mut expected, &slugs);
        if expected != actual_spec {
            return false;
        }
        let want_page_title = wp
            .get("title")
            .and_then(Value::as_str)
            .or_else(|| wp.pointer("/spec/title").and_then(Value::as_str))
            .unwrap_or_default()
            .trim();
        let want_page_icon = wp.get("icon").and_then(Value::as_str);
        let want_page_pinned = wp.get("pinned").and_then(Value::as_bool).unwrap_or(false);
        if actual_title.as_ref().and_then(Value::as_str) != Some(want_page_title)
            || actual_icon.as_ref().and_then(Value::as_str) != want_page_icon
            || actual_pinned.as_ref().and_then(Value::as_bool).unwrap_or(false) != want_page_pinned
        {
            return false;
        }
        let base_slug = wp.get("slug").and_then(Value::as_str).unwrap_or(key);
        let Ok(expected_slug) = named(base_slug, inferred_install, i == 0) else {
            return false;
        };
        if let Some(orig_slug) = &created_slug {
            orig_slug.as_ref().and_then(Value::as_str) == Some(expected_slug.as_str())
        } else {
            fallback_slug.as_ref().and_then(Value::as_str) == Some(expected_slug.as_str())
        }
    });
    if !page_matches {
        return Ok(None);
    }
    // A genuine Phase 2B built-in install produced exactly `want_pages.len()` page(s) sharing this
    // template record. Reject multi-page Phase 2B custom bundles that copied the shipped v1 bundle
    // and added extra sibling pages.
    let sibling_count: usize = {
        let mut stmt = r
            .conn()
            .prepare_cached(
                "select json_extract(doc, '$.template') from uiPages \
                 where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 \
                   and ix_legacyTemplate_t = 1",
            )
            .map_err(|e| AppError::Internal(e.into()))?;
        let rows =
            stmt.query_map([workspace], |row| row.get::<_, String>(0)).map_err(|e| AppError::Internal(e.into()))?;
        let mut count = 0usize;
        for row in rows {
            let other_json = row.map_err(|e| AppError::Internal(e.into()))?;
            let Ok(ot) = serde_json::from_str::<Value>(&other_json) else { continue };
            if ot.get("source").is_none()
                && ot.get("id") == t.get("id")
                && ot.get("databases") == t.get("databases")
                && ot.get("widgets") == t.get("widgets")
            {
                count += 1;
                if count > want_pages.len() {
                    break;
                }
            }
        }
        count
    };
    if sibling_count != want_pages.len() {
        return Ok(None);
    }
    Ok(prefix)
}

/// Effective `(source, install_name)` of a template record, verifying provenance for Phase 2B
/// (`907d129a`) records that omitted `source` and `install`. Pass `strict = true` when authorizing an
/// in-place upgrade or built-in replay; pass `strict = false` for install-key resolution.
fn record_provenance(
    r: &Read,
    workspace: &str,
    page_id: &str,
    t: &Value,
    strict: bool,
) -> AppResult<(&'static str, Option<String>)> {
    if let Some(s) = t.get("source").and_then(Value::as_str) {
        let src = if s == "builtin" { "builtin" } else { "custom" };
        let inst = t.get("install").and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_owned);
        return Ok((src, inst));
    }
    if let Some(inst) = phase2b_builtin_install(r, workspace, page_id, t, strict)? {
        return Ok(("builtin", inst));
    }
    Ok(("custom", t.get("install").and_then(Value::as_str).filter(|x| !x.is_empty()).map(str::to_owned)))
}

/// Effective `(source, install_id)` of a template-created page for `page_summary` (viewer-gated):
/// - `source`: `"builtin"` or `"custom"` (strictly verified for Phase 2B `source`-less records),
/// - `install_id`: the canonical first page ID (`template.pages[0]` if viewable, else `page._id`).
pub(crate) fn page_template_identity_for_viewer(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    page: &Doc,
    include_archived: bool,
) -> AppResult<Option<(&'static str, String)>> {
    let Some(t) = page.get("template").filter(|t| t.is_object()) else {
        return Ok(None);
    };
    let page_id = str_of(page, "_id");
    let workspace = str_of(page, "workspaceId");
    let (src, _) = record_provenance(r, workspace, page_id, t, true)?;
    let first_id = t.pointer("/pages/0").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(page_id);
    let install_id = if first_id == page_id || can_view_page(ctx, r, me, first_id, include_archived)? {
        first_id.to_owned()
    } else {
        page_id.to_owned()
    };
    Ok(Some((src, install_id)))
}

/// Normalize a verified Phase 2B built-in record for `template_view`, `replay`, and `upgrade`:
/// fills `source: "builtin"`, `pages` (strictly the verified built-in carrier page so any unrelated
/// colliding page sharing the same `installKey` is never included), `install`, and unprefixed widget
/// base slugs.
fn normalize_p2b_builtin_record(record: &Value, carrier_page: &Doc, install_name: Option<&str>) -> Value {
    let mut normalized = record.clone();
    normalized["source"] = json!("builtin");
    if normalized.get("install").is_none() {
        normalized["install"] = match install_name {
            Some(s) => json!(s),
            None => Value::Null,
        };
    }
    if normalized.get("pages").is_none() {
        normalized["pages"] = json!([str_of(carrier_page, "_id")]);
    }
    if let Some(name) = install_name {
        let prefix = format!("{name}-");
        if let Some(ws) = normalized.get_mut("widgets").and_then(Value::as_array_mut) {
            for w in ws {
                if let Some(slug) = w.get("slug").and_then(Value::as_str) {
                    if let Some(base) = slug.strip_prefix(&prefix) {
                        w["slug"] = json!(base);
                    }
                }
            }
        }
    }
    normalized
}

/// The immutable install key of a template-created page. For verified built-in installs:
/// - default installs (`install: null`) always return the built-in template's canonical first-page
///   slug (even if migration `002` backfilled a renamed slug);
/// - named copies (`install: Some(name)`, including Phase 2B copies recovered from their prefixed
///   widget slug) always return `name`.
///
/// For custom installs, uses stored `installKey`, `template.installKey`, `template.install`, or
/// recovers the first page's original creation slug from the sync journal (immutable across renames),
/// falling back to its current slug when unsynced and finally the template key prefix.
///
/// When `template.pages[0]` points to another page (`first_page_id != page_id`), verifies that the
/// referenced page is a valid `uiPages` row in the same `workspace`, belongs to the same install, and
/// passes `can_follow_page` (caller visibility for API summaries). `cache` deduplicates journal lookups
/// across multi-page installs.
#[allow(clippy::too_many_arguments)]
fn resolve_page_install_key(
    r: &Read,
    workspace: &str,
    page_id: &str,
    install_key: Option<&str>,
    template: Option<&Value>,
    page_slug: Option<&str>,
    can_follow_page: &dyn Fn(&str) -> AppResult<bool>,
    cache: &mut std::collections::HashMap<String, Option<String>>,
) -> AppResult<Option<String>> {
    if let Some(t) = template.filter(|t| t.is_object()) {
        let (src, inst) = record_provenance(r, workspace, page_id, t, false)?;
        if src == "builtin" {
            if let Some(name) = inst {
                return Ok(Some(name));
            }
            if let Some(slug) = t
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .and_then(built_in)
                .and_then(|b| b.pointer("/pages/0/slug").and_then(Value::as_str).map(str::to_owned))
                .filter(|s| !s.is_empty())
            {
                return Ok(Some(slug));
            }
        } else if inst.is_none() {
            // Default custom install (`install: null` and not a verified built-in): the install key
            // is the first page's slug (even when backfilled onto siblings by migration `002`). Enforce
            // `can_follow_page` before returning any stored or derived key so a restricted first page's
            // slug never leaks.
            let first_id = t.pointer("/pages/0").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(page_id);
            if !can_follow_page(first_id)? {
                return Ok(None);
            }
            // For a Phase 2B (`source` absent) custom page, any stored `installKey` was backfilled by
            // migration `002` from the page's slug at migration time (possibly after a rename). Prefer
            // true creation-time slug history when available so a pre-`002` rename into a built-in
            // slug (e.g. `quarterly-budget` -> `burn-tracker` -> `qb-renamed`) never reserves the
            // built-in install key.
            if t.get("source").is_none() && first_id == page_id {
                if let Some(Value::String(orig)) =
                    r.created_field(Table::UiPages, page_id, "slug").map_err(AppError::Internal)?
                {
                    if !orig.is_empty() {
                        return Ok(Some(orig));
                    }
                }
            }
        }
    }
    if let Some(s) = install_key.filter(|s| !s.is_empty()) {
        return Ok(Some(s.to_owned()));
    }
    let Some(t) = template.filter(|t| t.is_object()) else { return Ok(None) };
    for k in ["installKey", "install"] {
        if let Some(s) = t.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            return Ok(Some(s.to_owned()));
        }
    }
    let tid = t.get("id").and_then(Value::as_str).filter(|s| !s.is_empty());
    // Legacy custom install with `install: null`: recover the first page's original creation slug from
    // the sync journal first (immutable across renames), else its current slug if unsynced.
    let first_page_id = t.pointer("/pages/0").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(page_id);
    if first_page_id == page_id {
        if !can_follow_page(page_id)? {
            return Ok(None);
        }
        if let Some(cached) = cache.get(page_id) {
            if cached.is_some() {
                return Ok(cached.clone());
            }
        } else {
            let resolved = match r.original_field(Table::UiPages, page_id, "slug").map_err(AppError::Internal)? {
                Some(Value::String(orig)) if !orig.is_empty() => Some(orig),
                _ => page_slug.filter(|s| !s.is_empty()).map(str::to_owned),
            };
            cache.insert(page_id.to_owned(), resolved.clone());
            if resolved.is_some() {
                return Ok(resolved);
            }
        }
    } else if krnl_core::id::is_id_of(first_page_id, Table::UiPages) {
        // Verify workspace, same-install membership, and caller visibility before touching `first_page_id`.
        let first_meta: Option<(Option<String>, Option<String>, Option<String>)> = {
            let mut stmt = r
                .conn()
                .prepare_cached(
                    "select json_extract(doc, '$.workspaceId'), json_extract(doc, '$.slug'), \
                            json_extract(doc, '$.template') \
                     from uiPages where id = ?1",
                )
                .map_err(|e| AppError::Internal(e.into()))?;
            let mut rows = stmt.query([first_page_id]).map_err(|e| AppError::Internal(e.into()))?;
            match rows.next().map_err(|e| AppError::Internal(e.into()))? {
                Some(row) => Some((
                    row.get::<_, Option<String>>(0).map_err(|e| AppError::Internal(e.into()))?,
                    row.get::<_, Option<String>>(1).map_err(|e| AppError::Internal(e.into()))?,
                    row.get::<_, Option<String>>(2).map_err(|e| AppError::Internal(e.into()))?,
                )),
                None => None,
            }
        };
        let same_install = first_meta.as_ref().is_some_and(|(ws, _, tpl_json)| {
            if ws.as_deref() != Some(workspace) {
                return false;
            }
            let Some(ft) = tpl_json.as_deref().and_then(|s| serde_json::from_str::<Value>(s).ok()) else {
                return false;
            };
            ft.is_object()
                && ft.get("id") == t.get("id")
                && ft.get("install").is_none_or(Value::is_null)
                && ft.pointer("/pages/0").and_then(Value::as_str) == Some(first_page_id)
                && ft.get("pages").and_then(Value::as_array).is_some_and(|ps| ps.iter().any(|p| p == page_id))
        });
        if same_install {
            if !can_follow_page(first_page_id)? {
                // Caller cannot view the install's first page: do not leak its slug or fabricate another key.
                return Ok(None);
            }
            if let Some(cached) = cache.get(first_page_id) {
                if cached.is_some() {
                    return Ok(cached.clone());
                }
            } else {
                let current_slug = first_meta.and_then(|(_, s, _)| s).filter(|s| !s.is_empty());
                let resolved =
                    match r.original_field(Table::UiPages, first_page_id, "slug").map_err(AppError::Internal)? {
                        Some(Value::String(orig)) if !orig.is_empty() => Some(orig),
                        _ => current_slug,
                    };
                cache.insert(first_page_id.to_owned(), resolved.clone());
                if resolved.is_some() {
                    return Ok(resolved);
                }
            }
        }
    }
    Ok(tid.and_then(|s| s.split('@').next()).filter(|s| !s.is_empty()).map(str::to_owned))
}

/// The immutable install key of a loaded `uiPages` document (for internal workspace operations).
pub(crate) fn page_install_key(r: &Read, p: &Doc) -> AppResult<Option<String>> {
    let mut cache = std::collections::HashMap::new();
    resolve_page_install_key(
        r,
        str_of(p, "workspaceId"),
        str_of(p, "_id"),
        p.get("installKey").and_then(Value::as_str),
        p.get("template"),
        p.get("slug").and_then(Value::as_str),
        &|_| Ok(true),
        &mut cache,
    )
}

/// The immutable install key of a `uiPages` document for a specific viewer (`page_summary`),
/// never reading or exposing a referenced `pages[0]` the viewer cannot view.
pub(crate) fn page_install_key_for_viewer(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    p: &Doc,
    include_archived: bool,
) -> AppResult<Option<String>> {
    let mut cache = std::collections::HashMap::new();
    resolve_page_install_key(
        r,
        str_of(p, "workspaceId"),
        str_of(p, "_id"),
        p.get("installKey").and_then(Value::as_str),
        p.get("template"),
        p.get("slug").and_then(Value::as_str),
        &|first_id| can_view_page(ctx, r, me, first_id, include_archived),
        &mut cache,
    )
}

/// Every page an install made under this name, archived ones included, oldest first. Checks the indexed
/// `installKey` first and also finds legacy pages rematerialized by native sync without a top-level
/// `installKey` via the indexed `ix_hasTemplate_t = 1 and ix_installKey_t = 0` predicate (skipping
/// non-template pages and modern template pages in SQLite before reading any document).
pub(crate) fn install_pages(r: &Read, workspace: &str, install_key: &str) -> AppResult<Vec<Doc>> {
    install_pages_with_gate(r, workspace, install_key, &|_| Ok(true))
}

/// Viewer-scoped variant of `install_pages` for `ui_page_list(install_key: ...)`: never follows or
/// confirms a custom install's `pages[0]` slug unless the caller can view that first page
/// (honoring `include_archived` so authorized viewers still find archived keyless custom installs).
pub(crate) fn install_pages_for_viewer(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    install_key: &str,
    include_archived: bool,
) -> AppResult<Vec<Doc>> {
    install_pages_with_gate(r, str_of(me, "workspaceId"), install_key, &|first_id| {
        can_view_page(ctx, r, me, first_id, include_archived)
    })
}

fn install_pages_with_gate(
    r: &Read,
    workspace: &str,
    install_key: &str,
    can_follow_page: &dyn Fn(&str) -> AppResult<bool>,
) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::UiPages, "by_workspaceId_and_installKey")?
        .eq("workspaceId", workspace)
        .eq("installKey", install_key);
    let anyone = krnl_core::access::Viewer { user_id: String::new(), memberships: Default::default() };
    let indexed: Vec<Doc> = r
        .walk(&range, Order::Asc, None)?
        .visible_take(&anyone, &|_: &krnl_core::access::Viewer, _: &Doc| true, usize::MAX)
        .into_iter()
        .map(Visible::into_inner)
        .collect();
    let mut cache = std::collections::HashMap::new();
    let mut pages: Vec<Doc> = Vec::with_capacity(indexed.len());
    let mut seen: HashSet<String> = HashSet::new();
    for p in indexed {
        let id = str_of(&p, "_id").to_owned();
        seen.insert(id.clone());
        if resolve_page_install_key(
            r,
            workspace,
            &id,
            p.get("installKey").and_then(Value::as_str),
            p.get("template"),
            p.get("slug").and_then(Value::as_str),
            can_follow_page,
            &mut cache,
        )?
        .as_deref()
            == Some(install_key)
        {
            pages.push(p);
        }
    }
    // Always merge indexed legacy/mismatched template rows (`ix_legacyTemplate_t = 1` via
    // `uiPages_by_workspaceId_and_legacyTemplate`) before sorting oldest-first so archived rows in
    // other projects can never crowd out an older renamed legacy install. Modern template rows
    // evaluate `ix_legacyTemplate_t = 0`, so SQLite never reads unrelated modern template docs.
    let candidate_rows: Vec<(String, Option<String>, String, Option<String>)> = {
        let mut stmt = r
            .conn()
            .prepare_cached(
                "select id, json_extract(doc, '$.installKey'), json_extract(doc, '$.template'), \
                        json_extract(doc, '$.slug') from uiPages \
                 where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 \
                   and ix_legacyTemplate_t = 1 \
                 order by created asc, id asc",
            )
            .map_err(|e| AppError::Internal(e.into()))?;
        let rows = stmt
            .query_map([workspace], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|e| AppError::Internal(e.into()))?;
        let mut collected = Vec::new();
        for row in rows {
            collected.push(row.map_err(|e| AppError::Internal(e.into()))?);
        }
        collected
    };
    let mut legacy_ids = Vec::new();
    for (id, stored_key, tpl_json, slug) in candidate_rows {
        if seen.contains(&id) {
            continue;
        }
        let Ok(tpl) = serde_json::from_str::<Value>(&tpl_json) else { continue };
        if resolve_page_install_key(
            r,
            workspace,
            &id,
            stored_key.as_deref(),
            Some(&tpl),
            slug.as_deref(),
            can_follow_page,
            &mut cache,
        )?
        .as_deref()
            == Some(install_key)
        {
            seen.insert(id.clone());
            legacy_ids.push(id);
        }
    }
    for id in legacy_ids {
        if let Some(doc) = r.get(Table::UiPages, &id)? {
            pages.push(doc);
        }
    }
    pages.sort_by(|a, b| {
        let ca = a.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0).to_bits();
        let cb = b.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0).to_bits();
        ca.cmp(&cb).then_with(|| str_of(a, "_id").cmp(str_of(b, "_id")))
    });
    Ok(pages)
}

/// Default installs (`install: null`, both built-in and custom) whose first page was renamed before
/// migration `002` backfilled `installKey` from the renamed slug or before a v2 baseline snapshot,
/// so retrying or upgrading the default install misses `by_workspaceId_and_installKey`.
///
/// For `source == "builtin"`, restricts the SQLite scan strictly to `ix_legacyTemplate_t = 1` via
/// `uiPages_by_workspaceId_and_legacyTemplate` so a first-time default built-in install on a
/// modern-only workspace reads zero modern template rows. For `source == "custom"`, scans
/// `ix_hasTemplate_t = 1` so renamed pre-`002` default custom bundles still replay.
fn legacy_default_install_pages(
    r: &Read,
    workspace: &str,
    source: &str,
    template_key: &str,
    template_id: &str,
    bundle_digest: &str,
) -> AppResult<Vec<Doc>> {
    let sql = if source == "builtin" {
        "select id, json_extract(doc, '$.template') from uiPages \
         where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 \
           and ix_legacyTemplate_t = 1 \
         order by created asc, id asc"
    } else {
        "select id, json_extract(doc, '$.template') from uiPages \
         where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 \
           and ix_hasTemplate_t = 1 \
         order by created asc, id asc"
    };
    let legacy_ids: Vec<String> = {
        let mut stmt = r.conn().prepare_cached(sql).map_err(|e| AppError::Internal(e.into()))?;
        let rows = stmt
            .query_map([workspace], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| AppError::Internal(e.into()))?;
        let mut out = Vec::new();
        for row in rows {
            let (id, tpl_json) = row.map_err(|e| AppError::Internal(e.into()))?;
            let Ok(tpl) = serde_json::from_str::<Value>(&tpl_json) else { continue };
            let (src, inst) = record_provenance(r, workspace, &id, &tpl, true)?;
            if inst.is_some() || src != source {
                continue;
            }
            let matches = if source == "builtin" {
                tpl.get("id")
                    .and_then(Value::as_str)
                    .and_then(|s| s.split_once("@v"))
                    .is_some_and(|(old_key, _)| old_key == template_key)
            } else {
                tpl.get("id").and_then(Value::as_str) == Some(template_id)
                    && tpl.get("digest").and_then(Value::as_str) == Some(bundle_digest)
            };
            if matches {
                out.push(id);
            }
        }
        out
    };
    let mut pages = Vec::new();
    for id in legacy_ids {
        if let Some(doc) = r.get(Table::UiPages, &id)? {
            pages.push(doc);
        }
    }
    pages.sort_by(|a, b| {
        let ca = a.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0).to_bits();
        let cb = b.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0).to_bits();
        ca.cmp(&cb).then_with(|| str_of(a, "_id").cmp(str_of(b, "_id")))
    });
    Ok(pages)
}

/// Database ownership derived atomically from `uiPages`.
pub(crate) struct TemplateDbOwner {
    pub install_key: String,
    pub template_ref: String,
    /// Stable per-install identity (the install's canonical first page ID, `None` when the viewer
    /// cannot view any owning page of this install).
    pub install_id: Option<String>,
}

/// Every database owned by any template install in this workspace (live or archived), read atomically from
/// `uiPages` via the indexed `ix_hasTemplate_t = 1` predicate (skipping non-template pages in SQLite before
/// reading any document, with no 500-page cap): `database_id -> TemplateDbOwner`.
///
/// Viewer-gated: never exposes the raw ID of a page the caller `me` cannot view (returning
/// `install_id: None` and a constant sentinel key if no key could be resolved without an unviewable page).
pub(crate) fn template_database_owners(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
) -> AppResult<std::collections::HashMap<String, TemplateDbOwner>> {
    let workspace = str_of(me, "workspaceId");
    let entries: Vec<(String, Option<String>, String, Option<String>)> = {
        let mut stmt = r
            .conn()
            .prepare_cached(
                "select id, json_extract(doc, '$.installKey'), json_extract(doc, '$.template'), \
                        json_extract(doc, '$.slug') \
                 from uiPages \
                 where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 \
                   and ix_hasTemplate_t = 1 \
                 order by created asc, id asc",
            )
            .map_err(|e| AppError::Internal(e.into()))?;
        let rows = stmt
            .query_map([workspace], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|e| AppError::Internal(e.into()))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(|e| AppError::Internal(e.into()))?);
        }
        out
    };
    let mut cache = std::collections::HashMap::new();
    let mut owners = std::collections::HashMap::new();
    for (page_id, install_key, tpl_json, slug) in entries {
        let Ok(tpl) = serde_json::from_str::<Value>(&tpl_json) else { continue };
        let Some(dbs) = tpl.get("databases").and_then(Value::as_array) else { continue };
        let key = resolve_page_install_key(
            r,
            workspace,
            &page_id,
            install_key.as_deref(),
            Some(&tpl),
            slug.as_deref(),
            &|target_id| can_view_page(ctx, r, me, target_id, true),
            &mut cache,
        )?
        .unwrap_or_else(|| "__restricted__".to_owned());
        let first_id = tpl.pointer("/pages/0").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(&page_id);
        let install_id = if can_view_page(ctx, r, me, first_id, true)? {
            Some(first_id.to_owned())
        } else if first_id != page_id && can_view_page(ctx, r, me, &page_id, true)? {
            Some(page_id.clone())
        } else {
            None
        };
        for d in dbs {
            let (Some(id), Some(r)) = (d.get("id").and_then(Value::as_str), d.get("ref").and_then(Value::as_str))
            else {
                continue;
            };
            owners
                .entry(id.to_owned())
                .and_modify(|existing: &mut TemplateDbOwner| {
                    if existing.install_id.is_none() && install_id.is_some() {
                        existing.install_id = install_id.clone();
                    }
                })
                .or_insert_with(|| TemplateDbOwner {
                    install_key: key.clone(),
                    template_ref: r.to_owned(),
                    install_id: install_id.clone(),
                });
        }
    }
    Ok(owners)
}

/// A page an install made, given a fresh id (its doc moved to another audience): the install's record, on
/// every page of it, names the new id.
pub(crate) fn repoint_page(w: &Write, page: &Doc, old: &str, new: &str) -> AppResult<()> {
    let Some(key) = page_install_key(w, page)? else { return Ok(()) };
    for row in install_pages(w, str_of(page, "workspaceId"), &key)? {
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

/// Whether `page`'s Phase 2B (`source`-less) record is a matching built-in candidate for `wanted`
/// under non-strict provenance (`strict = false`) even though strict provenance could not confirm
/// it (e.g., missing local creation history on a baseline-only replica). Both `upgradable` and
/// `replay` stop on the oldest such candidate rather than switching to a newer install behind it.
fn is_indeterminate_p2b_builtin_candidate(
    r: &Read,
    page: &Doc,
    record: &Value,
    wanted: &Value,
    wanted_key: &str,
    legacy_default: bool,
) -> AppResult<bool> {
    if record.get("source").is_some() {
        return Ok(false);
    }
    let Some((old_key, _)) = record.get("id").and_then(Value::as_str).and_then(|s| s.split_once("@v")) else {
        return Ok(false);
    };
    if old_key != wanted_key {
        return Ok(false);
    }
    let (loose_src, loose_inst) =
        record_provenance(r, str_of(page, "workspaceId"), str_of(page, "_id"), record, false)?;
    if loose_src != "builtin" {
        return Ok(false);
    }
    let same_place = ["projectId", "folderId"]
        .into_iter()
        .all(|k| page.get(k).unwrap_or(&Value::Null) == wanted.get(k).unwrap_or(&Value::Null));
    let same_install = loose_inst.as_deref() == wanted.get("install").and_then(Value::as_str);
    let key_matches =
        legacy_default || page_install_key(r, page)?.as_deref() == wanted.get("installKey").and_then(Value::as_str);
    Ok(key_matches && same_place && same_install)
}

/// The same install asked for again: what it made, all of it, or a conflict that says why it cannot be. Only
/// a caller who can see a page of it is told more than that the name is taken.
fn replay(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    pages: &[Doc],
    wanted: &Value,
    first_slug: &str,
    legacy_default_custom: bool,
) -> AppResult<Value> {
    let wanted_builtin_key = (wanted.get("source").and_then(Value::as_str) == Some("builtin"))
        .then(|| wanted.get("id").and_then(Value::as_str).and_then(|s| s.split_once("@v")).map(|(k, _)| k))
        .flatten();
    let mut any_seen = false;
    let mut saw_same_id = false;
    for page in pages {
        let Some(record) = page.get("template").filter(|t| t.is_object()) else {
            continue;
        };
        let workspace = str_of(page, "workspaceId");
        let (src, inst) = record_provenance(w, workspace, str_of(page, "_id"), record, true)?;
        let indeterminate_builtin = if src != "builtin" {
            if let Some(wk) = wanted_builtin_key {
                is_indeterminate_p2b_builtin_candidate(w, page, record, wanted, wk, legacy_default_custom)?
            } else {
                false
            }
        } else {
            false
        };
        let legacy_p2b = record.get("source").is_none() && src == "builtin";
        let normalized =
            if legacy_p2b { normalize_p2b_builtin_record(record, page, inst.as_deref()) } else { record.clone() };
        let key_matches = legacy_default_custom
            || page_install_key(w, page)?.as_deref() == wanted.get("installKey").and_then(Value::as_str);
        let place_val = |k: &str| {
            if legacy_p2b {
                page.get(k).unwrap_or(&Value::Null)
            } else {
                record.get(k).unwrap_or(&Value::Null)
            }
        };
        let same_place =
            ["projectId", "folderId"].into_iter().all(|k| place_val(k) == wanted.get(k).unwrap_or(&Value::Null));
        let same_install = inst.as_deref() == wanted.get("install").and_then(Value::as_str);
        let record_builtin_key = (src == "builtin")
            .then(|| record.get("id").and_then(Value::as_str).and_then(|s| s.split_once("@v")).map(|(k, _)| k))
            .flatten();
        // When `wanted` is a built-in template, lock onto the exact same canonical oldest built-in
        // install that `upgradable` selects (same key, place, and install name) so an older-version
        // retry (e.g. v1 after the canonical install reached v2) never switches to a second install.
        let is_canonical_builtin = wanted_builtin_key.is_some()
            && record_builtin_key == wanted_builtin_key
            && key_matches
            && same_place
            && same_install;
        let page_ids: Vec<&str> = ids(&normalized, "pages").filter_map(Value::as_str).collect();
        let visible = if page_ids.is_empty() {
            page_for(ctx, w, me, str_of(page, "_id"), Level::View).is_ok()
        } else {
            page_ids.iter().any(|id| page_for(ctx, w, me, id, Level::View).is_ok())
        };
        if !visible {
            if is_canonical_builtin || indeterminate_builtin {
                return Err(taken(first_slug));
            }
            continue;
        }
        any_seen = true;
        if indeterminate_builtin {
            if record.get("id") == wanted.get("id") {
                return Err(conflict(format!(
                    "{first_slug} is another install of {}: it came from a different bundle or was installed somewhere else. Give this install a slug of its own to install it beside it.",
                    wanted["id"].as_str().unwrap_or_default()
                )));
            }
            return Err(taken(first_slug));
        }
        if record.get("id") != wanted.get("id") {
            if is_canonical_builtin {
                return Err(taken(first_slug));
            }
            continue;
        }
        let source_ok = Some(src) == wanted.get("source").and_then(Value::as_str);
        let digest_ok = (legacy_p2b && record.get("digest").is_none())
            || record.get("digest").unwrap_or(&Value::Null) == wanted.get("digest").unwrap_or(&Value::Null);
        if !key_matches || !source_ok || !digest_ok || !same_place || !same_install {
            saw_same_id = true;
            if is_canonical_builtin {
                break;
            }
            continue;
        }
        // Whole: every page it made is still here and live (the first among them), and every database and widget.
        let view = template_view(ctx, w, me, &normalized)?;
        let whole = ["databases", "widgets", "pages"]
            .iter()
            .all(|k| view[k].as_array().map_or(0, Vec::len) == ids(&normalized, k).count());
        if !whole || ids(&normalized, "pages").count() == 0 {
            let install_tag = ids(&normalized, "pages")
                .filter_map(Value::as_str)
                .find(|id| can_view_page(ctx, w, me, id, true).unwrap_or(false))
                .map(|id| format!(" (install {id})"))
                .unwrap_or_default();
            return Err(conflict(format!(
                "The install of {} at {first_slug} is no longer whole: something it made was removed or moved out of reach. Give this install a slug of its own to install it again.{install_tag}",
                wanted["id"].as_str().unwrap_or_default()
            )));
        }
        return Ok(
            json!({ "installed": false, "template": normalized["id"], "source": normalized["source"], "pages": view["pages"],
                   "databases": view["databases"], "widgets": view["widgets"] }),
        );
    }
    if any_seen && saw_same_id {
        return Err(conflict(format!(
            "{first_slug} is another install of {}: it came from a different bundle or was installed somewhere else. Give this install a slug of its own to install it beside it.",
            wanted["id"].as_str().unwrap_or_default()
        )));
    }
    Err(taken(first_slug))
}

/// Installs a template for the member: every database, widget and page, or nothing.
pub(crate) fn install(ctx: &Ctx, w: &Write, me: &Doc, mut a: Install) -> AppResult<Value> {
    let (bundle, source) = match (&a.template, a.bundle.take()) {
        (Some(name), None) => (
            built_in(name).ok_or_else(|| {
                let names: Vec<&str> = latest().map(|t| t.name).collect();
                AppError::app("not_found", format!("No template {name}. Built in: {}", names.join(", ")))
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
        if let Some(from) = upgradable(w, &earlier, &record, key, version, false)? {
            return upgrade(ctx, w, me, &earlier, record, &bundle, &from, &first_slug, &a, install_name);
        }
        return replay(ctx, w, me, &earlier, &record, &first_slug, false);
    }
    if install_name.is_none() {
        let legacy_default = legacy_default_install_pages(
            w,
            &workspace,
            source,
            key,
            &template_id,
            record["digest"].as_str().unwrap_or_default(),
        )?;
        if !legacy_default.is_empty() {
            if let Some(from) = upgradable(w, &legacy_default, &record, key, version, true)? {
                return upgrade(ctx, w, me, &legacy_default, record, &bundle, &from, &first_slug, &a, install_name);
            }
            return replay(ctx, w, me, &legacy_default, &record, &first_slug, true);
        }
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
        w.patch(Table::Databases, &id, fields(json!({ "templateInstallKey": first_slug, "templateRef": r })))?;
        refs.insert(r.to_owned(), id.clone());
        made.push(json!({ "ref": r, "id": id }));
    }

    // Widgets, filed where the pages go, with their grants pointed at the new databases.
    let mut slugs: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut saved = vec![];
    for (i, wd) in widgets.iter().enumerate() {
        let (base, id, slug) = make_widget(ctx, w, me, &a, install_name, &refs, &BTreeMap::new(), i, wd)?;
        slugs.insert(base.clone(), (id.clone(), slug));
        saved.push(json!({ "slug": base, "id": id }));
    }

    // Pages last, bound to both.
    record["databases"] = json!(made);
    record["widgets"] = json!(saved);
    let mut page_ids = vec![];
    let dressed = (source == "builtin").then(|| dressed(&template_id)).flatten();
    let pages = dressed.as_ref().and_then(|b| b["pages"].as_array()).map_or(pages, Vec::as_slice);
    for (i, p) in pages.iter().enumerate() {
        let spec = page_spec(i, p, &refs, &BTreeMap::new(), &slugs)?;
        let page = make_page(ctx, w, me, &a, install_name, key, &first_slug, i, p, spec)?;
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

/// A widget of a bundle, saved where the install goes, its manifest's databases and properties pointed at
/// what the install made: (its base slug, its id, its slug).
#[allow(clippy::too_many_arguments)]
fn make_widget(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Install,
    install_name: Option<&str>,
    refs: &BTreeMap<String, String>,
    props: &PropertyMap,
    i: usize,
    wd: &Value,
) -> AppResult<(String, String, String)> {
    for k in wd.as_object().into_iter().flatten().map(|(k, _)| k) {
        if !["manifest", "htmlBundle", "title", "description"].contains(&k.as_str()) {
            return Err(bad(format!("widgets[{i}] has no field {k}")));
        }
    }
    let mut manifest = wd.get("manifest").cloned().unwrap_or(Value::Null);
    remap_properties(&mut manifest, None, props);
    rebind(&mut manifest, refs);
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
    Ok((base, str_of(&row, "_id").to_owned(), str_of(&row, "slug").to_owned()))
}

/// A page of a bundle's spec, bound to what the install made: its databases, properties and widgets.
fn page_spec(
    i: usize,
    p: &Value,
    refs: &BTreeMap<String, String>,
    props: &PropertyMap,
    slugs: &BTreeMap<String, (String, String)>,
) -> AppResult<Value> {
    for k in p.as_object().into_iter().flatten().map(|(k, _)| k) {
        if !["slug", "title", "icon", "pinned", "spec"].contains(&k.as_str()) {
            return Err(bad(format!("pages[{i}] has no field {k}")));
        }
    }
    let mut spec = p.get("spec").cloned().unwrap_or(Value::Null);
    remap_properties(&mut spec, None, props);
    rebind(&mut spec, refs);
    point_widgets(&mut spec, slugs);
    Ok(spec)
}

#[allow(clippy::too_many_arguments)]
fn make_page(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Install,
    install_name: Option<&str>,
    key: &str,
    first_slug: &str,
    i: usize,
    p: &Value,
    spec: Value,
) -> AppResult<Doc> {
    let base = p.get("slug").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| format!("{key}-{i}"));
    let text = |k: &str| p.get(k).and_then(Value::as_str).map(str::to_owned);
    create_page(
        ctx,
        w,
        me,
        NewPage {
            project_id: a.project_id.clone(),
            folder_id: a.folder_id.clone(),
            slug: Some(if i == 0 { first_slug.to_owned() } else { named(&base, install_name, false)? }),
            title: text("title"),
            icon: text("icon"),
            pinned: p.get("pinned").and_then(Value::as_bool).unwrap_or(false),
            embedded_in_doc_id: None,
            spec,
            template: None,
        },
    )
}

/// By a database's template ref, the template's property ids that an upgrade found as other properties of the
/// database (same name and type), to the ids those have.
type PropertyMap = BTreeMap<String, BTreeMap<String, String>>;

/// Every `propertyId` and `propertyIds` in `value`, under a `databaseId` that `props` has, named by what the
/// database calls it. Runs before `rebind`, while databases are still named by the template's refs.
fn remap_properties(value: &mut Value, database: Option<&str>, props: &PropertyMap) {
    if props.is_empty() {
        return;
    }
    match value {
        Value::Object(o) => {
            let here = o.get("databaseId").and_then(Value::as_str).map(str::to_owned);
            let database = here.as_deref().or(database);
            let map = database.and_then(|d| props.get(d));
            for (k, v) in o.iter_mut() {
                match (k.as_str(), v, map) {
                    ("propertyId", Value::String(s), Some(map)) => {
                        if let Some(id) = map.get(s.as_str()) {
                            *s = id.clone();
                        }
                    }
                    ("propertyIds", Value::Array(ids), Some(map)) => {
                        for x in ids.iter_mut() {
                            if let Some(id) = x.as_str().and_then(|s| map.get(s)) {
                                *x = json!(id);
                            }
                        }
                    }
                    (_, v, _) => remap_properties(v, database, props),
                }
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|v| remap_properties(v, database, props)),
        _ => {}
    }
}

/// The template an install was made from, when the one asked for is a later version of it, built in, for the
/// same place: `(key@vN, the earlier record)`. Anything else is for `replay` to answer.
fn upgradable(
    r: &Read,
    pages: &[Doc],
    wanted: &Value,
    key: &str,
    version: f64,
    legacy_default: bool,
) -> AppResult<Option<Value>> {
    if wanted["source"] != "builtin" {
        return Ok(None);
    }
    for page in pages {
        let Some(record) = page.get("template").filter(|t| t.is_object()) else {
            continue;
        };
        let Some((old_key, old_version)) = record.get("id").and_then(Value::as_str).and_then(|s| s.split_once("@v"))
        else {
            continue;
        };
        let Ok(old_version) = old_version.parse::<f64>() else { continue };
        if old_key != key {
            continue;
        }
        let workspace = str_of(page, "workspaceId");
        let (src, inst) = record_provenance(r, workspace, str_of(page, "_id"), record, true)?;
        if src != "builtin" {
            if is_indeterminate_p2b_builtin_candidate(r, page, record, wanted, key, legacy_default)? {
                // The oldest matching Phase 2B built-in candidate has indeterminate provenance
                // (e.g., baseline-only replica without local creation history); stop here so
                // `replay` returns a conflict instead of switching to a newer install.
                return Ok(None);
            }
            continue;
        }
        let legacy_p2b = record.get("source").is_none();
        let place_val = |k: &str| {
            if legacy_p2b {
                page.get(k).unwrap_or(&Value::Null)
            } else {
                record.get(k).unwrap_or(&Value::Null)
            }
        };
        let same_place =
            ["projectId", "folderId"].into_iter().all(|k| place_val(k) == wanted.get(k).unwrap_or(&Value::Null));
        let same_install = inst.as_deref() == wanted.get("install").and_then(Value::as_str);
        let key_matches =
            legacy_default || page_install_key(r, page)?.as_deref() == wanted.get("installKey").and_then(Value::as_str);
        if key_matches && same_place && same_install {
            if old_version >= version {
                // The canonical selected install for this key and place is already at or past
                // `version`; let `replay` answer it rather than switching to a second older install.
                return Ok(None);
            }
            return Ok(Some(if legacy_p2b {
                normalize_p2b_builtin_record(record, page, inst.as_deref())
            } else {
                record.clone()
            }));
        }
    }
    Ok(None)
}

/// A built-in template's later version over an install of an earlier one: that install, upgraded in place.
/// Every database, property, widget and page keeps its id, its rows and its name; what the new version adds is
/// added. The record on every page becomes the new version's. A property the new
/// version has with another type than the database's is a conflict, and nothing is written.
///
/// Properties are matched in two passes, each property of the database taken at most once: first by the
/// template's id (or the one an earlier upgrade adopted for it), then, for the rest, by name. A name that is a
/// property already taken by another of the template's (a person renamed v1's Vendor to Source, and v2 has both
/// Provider, by Vendor's id, and Source) is a conflict, never two logical columns made one; nothing is written.
/// What was found by name is kept in the record (`adoptedProperties`) and shown by `template_view`.
#[allow(clippy::too_many_arguments)]
fn upgrade(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    pages: &[Doc],
    mut record: Value,
    bundle: &Value,
    from: &Value,
    first_slug: &str,
    a: &Install,
    install_name: Option<&str>,
) -> AppResult<Value> {
    let template_id = record["id"].as_str().unwrap_or_default().to_owned();
    let from_id = from["id"].as_str().unwrap_or_default().to_owned();
    // As a replay: only who can see a page of this install hears of it, and only a whole one is upgraded.
    let from_page_ids: Vec<&str> = ids(from, "pages").filter_map(Value::as_str).collect();
    let visible = if from_page_ids.is_empty() {
        pages.iter().any(|p| page_for(ctx, w, me, str_of(p, "_id"), Level::View).is_ok())
    } else {
        from_page_ids.iter().any(|id| page_for(ctx, w, me, id, Level::View).is_ok())
    };
    if !visible {
        return Err(taken(first_slug));
    }
    let view = template_view(ctx, w, me, from)?;
    let whole = ["databases", "widgets", "pages"]
        .iter()
        .all(|k| view[k].as_array().map_or(0, Vec::len) == ids(from, k).count());
    if !whole || ids(from, "pages").count() == 0 {
        let install_tag = from_page_ids
            .iter()
            .copied()
            .find(|id| can_view_page(ctx, w, me, id, true).unwrap_or(false))
            .map(|id| format!(" (install {id})"))
            .unwrap_or_default();
        return Err(conflict(format!(
            "The install of {from_id} at {first_slug} is no longer whole: something it made was removed or moved out of reach, so it cannot be upgraded to {template_id}. Give this install a slug of its own to install {template_id} beside it.{install_tag}"
        )));
    }
    let key = bundle["key"].as_str().unwrap_or_default();
    let ac = access(ctx, w, me);
    let earlier_db =
        |r: &str| ids(from, "databases").find(|d| d["ref"] == r).and_then(|d| d["id"].as_str()).map(str::to_owned);

    // Databases: each the template has, the one the earlier install made (properties added), else a new one.
    let mut refs: BTreeMap<String, String> = BTreeMap::new();
    let mut props: PropertyMap = BTreeMap::new();
    let mut made = vec![];
    let mut adding: Vec<(String, Vec<Value>)> = vec![];
    for (i, d) in list(bundle, "databases", MAX_DATABASES, false)?.iter().enumerate() {
        let r = d
            .get("ref")
            .and_then(Value::as_str)
            .filter(|r| ref_ok(r))
            .ok_or_else(|| bad(format!("databases[{i}] needs a ref: an id-like name the specs use")))?;
        let wanted = d.get("properties").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let Some(id) = earlier_db(r) else {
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
            w.patch(Table::Databases, &id, fields(json!({ "templateInstallKey": first_slug, "templateRef": r })))?;
            refs.insert(r.to_owned(), id.clone());
            made.push(json!({ "ref": r, "id": id }));
            continue;
        };
        let db = bound_database(&ac, w, me, &id, Level::Edit)?.ok_or_else(|| {
            AppError::app(
                "forbidden",
                format!("Upgrading {first_slug} to {template_id} needs edit access to its databases"),
            )
        })?;
        let name = db["name"].as_str().unwrap_or_default().to_owned();
        let have = db["properties"].as_array().cloned().unwrap_or_default();
        let mut next = have.clone();
        // What an earlier upgrade adopted, still there: kept, and matched as the template's id is.
        let earlier_adopted =
            ids(from, "databases").find(|d| d["ref"] == r).map(|d| adopted_in(d, &db)).unwrap_or_default();
        let mut found: BTreeMap<String, String> = earlier_adopted.clone();
        let by_id = |id: &str| have.iter().find(|p| text_of(p, "id") == id);
        // Pass 1: by id. Pass 2: the rest by name, never a property pass 1 (or another of pass 2) took.
        let mut claimed: HashSet<String> = HashSet::new();
        let mut matched: Vec<(&Value, Option<&Value>)> = Vec::with_capacity(wanted.len());
        for tp in wanted {
            let tid = text_of(tp, "id");
            let existing = by_id(tid).or_else(|| earlier_adopted.get(tid).and_then(|id| by_id(id)));
            if let Some(p) = existing {
                claimed.insert(text_of(p, "id").to_owned());
            }
            matched.push((tp, existing));
        }
        for (tp, existing) in matched.iter_mut().filter(|(_, e)| e.is_none()) {
            let tname = text_of(tp, "name");
            let Some(p) = have.iter().find(|p| text_of(p, "name").to_lowercase() == tname.to_lowercase()) else {
                continue;
            };
            if !claimed.insert(text_of(p, "id").to_owned()) {
                return Err(conflict(format!(
                    "Upgrading {first_slug} to {template_id} needs {tname} in {name} as a property of its own, but {} there is already another of {template_id}'s properties (renamed?). Rename it, then install {template_id} again. Nothing was changed.",
                    text_of(p, "name")
                )));
            }
            *existing = Some(p);
        }
        for (tp, existing) in matched {
            let (tid, ty) = (text_of(tp, "id"), text_of(tp, "type"));
            let Some(existing) = existing else {
                next.push(tp.clone());
                continue;
            };
            if text_of(existing, "type") != ty {
                return Err(conflict(format!(
                    "Upgrading {first_slug} to {template_id} needs {} in {name} to be a {ty} property; it is a {} property. Change it back or rename it, then install {template_id} again. Nothing was changed.",
                    text_of(existing, "name"),
                    text_of(existing, "type")
                )));
            }
            if text_of(existing, "id") != tid {
                found.insert(tid.to_owned(), text_of(existing, "id").to_owned());
            }
            // A choice the template's version adds to one the database has (by id, unless one has its name).
            if let (Some(options), Some(at)) = (
                tp.pointer("/settings/options").and_then(Value::as_array),
                next.iter().position(|p| p["id"] == existing["id"]),
            ) {
                let mut p = next[at].clone();
                let mut list = p.pointer("/settings/options").and_then(Value::as_array).cloned().unwrap_or_default();
                for o in options {
                    let named = |x: &Value| text_of(x, "name").to_lowercase() == text_of(o, "name").to_lowercase();
                    if !list.iter().any(|x| x["id"] == o["id"] || named(x)) {
                        list.push(o.clone());
                    }
                }
                if !p["settings"].is_object() {
                    p["settings"] = json!({});
                }
                p["settings"]["options"] = json!(list);
                next[at] = p;
            }
        }
        if next != have {
            adding.push((id.clone(), next));
        }
        refs.insert(r.to_owned(), id.clone());
        if found.is_empty() {
            made.push(json!({ "ref": r, "id": id }));
        } else {
            made.push(json!({ "ref": r, "id": id, "adoptedProperties": found }));
            props.insert(r.to_owned(), found);
        }
    }
    // Added once every database is checked. A refusal anywhere refuses the whole write: nothing is changed.
    for (id, next) in adding {
        super::databases::properties_for(ctx, w, me, &id, json!(next))?;
    }
    for (r, id) in &refs {
        w.patch(Table::Databases, id, fields(json!({ "templateInstallKey": first_slug, "templateRef": r })))?;
    }

    // Widgets: the earlier install's, by their template slug, else made. One still as the earlier version shipped
    // it takes the new version's markup.
    let earlier = built_in(&from_id);
    let mut slugs: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut saved = vec![];
    for (i, wd) in list(bundle, "widgets", MAX_WIDGETS, false)?.iter().enumerate() {
        let base = wd.pointer("/manifest/slug").and_then(Value::as_str).unwrap_or_default();
        let kept = ids(from, "widgets").find(|x| x["slug"] == base).and_then(|x| x["id"].as_str());
        let row = kept.and_then(|id| widget_meta_for(ctx, w, me, id, Level::View).ok());
        let (base, id, slug) = match row {
            Some(row) => {
                let id = str_of(&row, "_id").to_owned();
                refresh_markup(ctx, w, me, &id, earlier.as_ref(), base, wd)?;
                (base.to_owned(), id, str_of(&row, "slug").to_owned())
            }
            None => make_widget(ctx, w, me, a, install_name, &refs, &props, i, wd)?,
        };
        slugs.insert(base.clone(), (id.clone(), slug));
        saved.push(json!({ "slug": base, "id": id }));
    }

    // Patch the stored burn tracker. Any additional pages use the new specs.
    let earlier_pages: Vec<String> = ids(from, "pages").filter_map(Value::as_str).map(str::to_owned).collect();
    let mut page_ids = vec![];
    for (i, p) in list(bundle, "pages", MAX_PAGES, true)?.iter().enumerate() {
        let spec = page_spec(i, p, &refs, &props, &slugs)?;
        let page = match earlier_pages.get(i) {
            Some(id) => {
                // Reconcile any unjournaled local migration-002 fields against the v2 sync journal
                // before mutating so both sender and peer see identical `installKey` before/after images.
                w.rematerialize_if_journaled_v2(Table::UiPages, id).map_err(AppError::Internal)?;
                let page = page_for(ctx, w, me, id, Level::Edit)?;
                let version = page["version"].as_f64().unwrap_or(1.0);
                let spec = if record["source"] == "builtin" && key == "burn-tracker" {
                    let shipped = earlier.as_ref().and_then(|b| b["pages"].get(i)).ok_or_else(unmapped_tracker)?;
                    patch_tracker(page["spec"].clone(), &shipped["spec"], &spec, &from_id, &template_id)?
                } else {
                    spec
                };
                update_page(ctx, w, me, id, version, PageChange { spec: Some(spec), ..PageChange::default() })?
            }
            None => make_page(ctx, w, me, a, install_name, key, first_slug, i, p, spec)?,
        };
        page_ids.push(str_of(&page, "_id").to_owned());
    }
    record["databases"] = json!(made);
    record["widgets"] = json!(saved);
    record["pages"] = json!(page_ids);
    let existing_pages: HashSet<&str> = earlier_pages.iter().map(String::as_str).collect();
    for id in &page_ids {
        if existing_pages.contains(id.as_str()) {
            // Native sync (`row_admission::admit_row`) enforces that both `installKey` and
            // `template.installKey` are immutable on existing `uiPages` rows. Preserve each
            // existing page's stored key fields verbatim so upgrading a rematerialized legacy
            // install succeeds with native sync enabled.
            let current = w.get(Table::UiPages, id)?;
            let mut page_record = record.clone();
            match current.as_ref().and_then(|d| d.get("template")).and_then(|t| t.get("installKey")) {
                Some(existing_key) => page_record["installKey"] = existing_key.clone(),
                None => {
                    if let Some(obj) = page_record.as_object_mut() {
                        obj.remove("installKey");
                    }
                }
            }
            w.patch(Table::UiPages, id, fields(json!({ "template": page_record })))?;
        } else {
            w.patch(Table::UiPages, id, fields(json!({ "template": record, "installKey": first_slug })))?;
        }
    }
    let view = template_view(ctx, w, me, &record)?;
    Ok(json!({ "installed": true, "upgradedFrom": from_id, "template": template_id, "source": record["source"],
               "pages": view["pages"], "databases": view["databases"], "widgets": view["widgets"] }))
}

fn unmapped_tracker() -> AppError {
    conflict("Could not match this edited burn tracker to the earlier template. Nothing was changed.")
}

// Only the gauge definition identifies the block. People can move or rename it and repair its reads.
fn patch_tracker(mut spec: Value, shipped: &Value, next: &Value, from: &str, to: &str) -> AppResult<Value> {
    fn find<'a>(node: &'a mut Value, wanted: &impl Fn(&Value) -> bool, matches: &mut Vec<&'a mut Value>) {
        if wanted(node) {
            matches.push(node);
            return;
        }
        match node {
            Value::Object(o) => o.values_mut().for_each(|v| find(v, wanted, matches)),
            Value::Array(a) => a.iter_mut().for_each(|v| find(v, wanted, matches)),
            _ => {}
        }
    }
    let path = "/root/children/1/children/0";
    let gauge = next.pointer(path).ok_or_else(unmapped_tracker)?;
    if spec["description"] == shipped["description"] {
        spec["description"] = next["description"].clone();
    }
    if from == "burn-tracker@v1" {
        let mut ledgers = Vec::new();
        find(&mut spec["root"], &|n| n["type"] == "tabs" && n["id"] == "ledger_tabs", &mut ledgers);
        let [ledger] = ledgers.as_mut_slice() else { return Err(unmapped_tracker()) };
        let tabs = ledger["tabs"].as_array_mut().ok_or_else(unmapped_tracker)?;
        let metered = next.pointer("/root/children/2/children/0/tabs/3").ok_or_else(unmapped_tracker)?;
        if tabs.iter().any(|t| t["id"] == metered["id"]) {
            return Err(unmapped_tracker());
        }
        tabs.push(metered.clone());
    }
    let mut matches = Vec::new();
    find(
        &mut spec["root"],
        &|node| {
            node["type"] == "embedded_widget"
                && (node.get("widgetId").is_some() || node.get("widgetSlug").is_some())
                && ["widgetId", "widgetSlug"].iter().all(|k| node.get(*k).is_none_or(|v| v == &gauge[*k]))
        },
        &mut matches,
    );
    let [block] = matches.as_mut_slice() else { return Err(unmapped_tracker()) };
    // Only v1 to v3 supplied a sample balance. Keep any confirmations already made on v4.
    if matches!(from, "burn-tracker@v1" | "burn-tracker@v2" | "burn-tracker@v3")
        && matches!(to, "burn-tracker@v4" | "burn-tracker@v5")
    {
        let cash = &mut block["bindings"]["cashInBank"];
        if cash["kind"] != "value" || !(cash["value"].is_number() || cash["value"].is_null()) {
            return Err(unmapped_tracker());
        }
        cash["valueType"] = json!("number");
        // Even the exact sample may be the person's real balance. Only they can decide.
        if cash["value"].as_f64() == Some(4_200_000.0) {
            cash["unconfirmed"] = json!(true);
        }
        let cap = &mut block["bindings"]["hardCap"];
        if cap["kind"] != "value" || !(cap["value"].is_number() || cap["value"].is_null()) {
            return Err(unmapped_tracker());
        }
        if cap["value"].as_f64() == Some(300_000.0) {
            cap["valueType"] = json!("number");
            cap["unconfirmed"] = json!(true);
            // Match the monthly sum by its installed bindings. A card can move or change its id.
            let path = "/root/children/0/children/0";
            let spending = next.pointer(path).ok_or_else(unmapped_tracker)?;
            let target = shipped.pointer(path).and_then(|card| card.get("capTarget")).ok_or_else(unmapped_tracker)?;
            let mut cards = Vec::new();
            find(
                &mut spec["root"],
                &|node| {
                    node["type"] == "kpi_card"
                        && ["databaseId", "propertyId", "aggregation", "filter"]
                            .iter()
                            .all(|k| node[*k] == spending[*k])
                        && &node["capTarget"] == target
                },
                &mut cards,
            );
            match cards.as_mut_slice() {
                [] => {} // The card was removed or has an independent target.
                [card] => card["capTarget"]["unconfirmed"] = json!(true),
                _ => return Err(unmapped_tracker()),
            }
        }
    }
    Ok(spec)
}

/// A widget an upgrade keeps takes the new version's markup (`htmlBundle`) when it still has exactly the markup
/// the earlier version shipped it with, as a new version of the widget. One a person has changed keeps theirs,
/// and its manifest, title and description stay as they are either way.
fn refresh_markup(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    id: &str,
    earlier: Option<&Value>,
    base: &str,
    wd: &Value,
) -> AppResult<()> {
    let shipped = earlier
        .and_then(|b| b["widgets"].as_array())
        .and_then(|ws| ws.iter().find(|x| x.pointer("/manifest/slug").and_then(Value::as_str) == Some(base)))
        .and_then(|x| x.get("htmlBundle"));
    let (Some(shipped), Some(next), Some(row)) = (shipped, wd.get("htmlBundle"), w.get(Table::UiWidgets, id)?) else {
        return Ok(());
    };
    let current = row.get("htmlBundle").unwrap_or(&Value::Null);
    // #658 also shipped a second gauge under v4. Match its exact bytes so edits still survive.
    const V4_LOG_EXPENSE_SHA256: &str = "4076ddaa99e3c2ad9dd0cb9ee6944558ff6bf84bd5c4b41d24412b7d5c967033";
    let other_v4 = earlier.is_some_and(|b| b["key"] == "burn-tracker" && b["version"] == 4)
        && current.as_str().is_some_and(|html| hex::encode(Sha256::digest(html)) == V4_LOG_EXPENSE_SHA256);
    if current == next || (current != shipped && !other_v4) {
        return Ok(());
    }
    let text = |k: &str| row.get(k).and_then(Value::as_str).map(str::to_owned);
    save_widget(
        ctx,
        w,
        me,
        SaveWidget {
            project_id: None,
            folder_id: None,
            manifest: row["manifest"].clone(),
            html_bundle: next.clone(),
            title: text("title"),
            description: text("description"),
            expected_version: row.get("version").and_then(Value::as_f64),
        },
    )?;
    Ok(())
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
}

/// The built-in templates a member can install, each at its latest version: what `templates:install` takes as
/// `template`, with the name, description, cover and what an install makes, for the UI's New app window.
pub(crate) fn latest_built_in() -> Vec<Value> {
    latest()
        .map(|t| {
            let bundle = dressed(t.name).expect("a template the core ships");
            let count = |k: &str| bundle.get(k).and_then(Value::as_array).map_or(0, Vec::len);
            let mut entry = json!({ "template": t.name, "key": key_of(t.name), "version": bundle["version"],
                                    "name": bundle["name"], "description": bundle["description"],
                                    "databases": count("databases"), "widgets": count("widgets"),
                                    "pages": count("pages"), "examples": t.examples.is_some() });
            for part in ["colour", "drawing"] {
                if let Some(v) = bundle.pointer(&format!("/pages/0/spec/cover/{part}")) {
                    entry[part] = v.clone();
                }
            }
            entry
        })
        .collect()
}

/// A built-in template with its example rows: enough to draw it before anything is installed.
pub(crate) fn preview_of(name: &str) -> Option<Value> {
    shipped(name).map(|t| json!({ "bundle": dressed(t.name), "examples": t.examples.map(parsed) }))
}

fn list_rpc(ctx: &Ctx, r: &Read, a: Value) -> crate::rpc::Reply {
    let a: ListArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let listed = match crate::access::member_of(ctx, r, &a.workspace_id)? {
        Some(_) => latest_built_in(),
        None => vec![],
    };
    // The built-in templates are the same for every member: nothing here is any one row's to hide.
    Ok(Visible::<Value>::empty().map(|_| Value::Array(listed)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewArgs {
    workspace_id: String,
    template: String,
}

fn preview_rpc(ctx: &Ctx, r: &Read, a: Value) -> crate::rpc::Reply {
    let a: PreviewArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    let found = match crate::access::member_of(ctx, r, &a.workspace_id)? {
        Some(_) => preview_of(&a.template),
        None => None,
    };
    // As with the list, it is the same for every member.
    Ok(Visible::<Value>::empty().map(|_| found.unwrap_or(Value::Null)))
}
