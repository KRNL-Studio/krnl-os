//! The Intelligent UI for agents: Knowledge App Pages, sandboxed widgets and templates (ui_pages.rs,
//! ui_templates.rs), as the `ui_*` and `template_install` tools of the one MCP server. An agent acts with its
//! own access: it reads what it can see, and writes only where it can edit docs. A read-only key reads.

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

use super::args::{str, Args};
use super::names::{folder_for, project_for};
use super::page_spec::as_stored;
use super::writes::plain;
use super::Verified;
use crate::access::{access, Level};
use crate::functions::knowledge::agent::{absolute, knowledge_origin, knowledge_text};
use crate::functions::str_of;
use crate::functions::ui_guide::{guide, worked};
use crate::functions::ui_pages::{
    create_page, find_page, find_widget_row, list_pages, list_widgets, page_out, page_summary, place_in_doc,
    save_widget, update_page, widget_out, NewPage, PageChange, PageFilter, SaveWidget,
};
use crate::functions::ui_shows::shows;
use crate::functions::ui_templates::{install, latest_built_in, Install};
use crate::rpc::Ctx;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn flag(a: &Args, k: &str) -> AppResult<Option<bool>> {
    match a.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        Some(_) => Err(bad(format!("{k} must be true or false"))),
    }
}

fn object(a: &Args, k: &str, required: bool) -> AppResult<Option<Value>> {
    match a.get(k) {
        None | Some(Value::Null) if !required => Ok(None),
        Some(v @ Value::Object(_)) => Ok(Some(v.clone())),
        _ => Err(bad(format!("{k} must be an object"))),
    }
}

fn version(a: &Args, k: &str) -> AppResult<Option<f64>> {
    match a.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_f64()
            .filter(|n| n.fract() == 0.0 && *n >= 0.0)
            .map(Some)
            .ok_or_else(|| bad(format!("{k} must be a whole number"))),
    }
}

/// `project` and `folder`, by name or id, as db_create takes them.
fn filed(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<(Option<String>, Option<String>)> {
    let project = project_for(ctx, r, me, knowledge_text(a, "project", 200, false)?)?;
    let folder = folder_for(&access(ctx, r, me), project.as_ref(), knowledge_text(a, "folder", 200, false)?)?;
    Ok((project.map(|p| str_of(&p, "_id").to_owned()), folder.map(|f| str_of(&f, "_id").to_owned())))
}

fn page_ref(a: &Args) -> AppResult<&str> {
    str(a, "page", 200)?.ok_or_else(|| bad("page is required: its id or slug, from ui_page_list"))
}

/// Puts in what the page shows now. The page is what was asked for, so a figure that cannot be worked out takes
/// nothing from the answer but itself.
fn with_shows(ctx: &Ctx, r: &Read, me: &Doc, spec: &Value, mut out: Value) -> Value {
    if let Ok(shown) = shows(ctx, r, me, spec) {
        out["shows"] = shown;
    }
    out
}

/// How to make a good app, or one template in full. It says nothing of the workspace.
pub(super) fn ui_guide(_: &Ctx, _: &Read, _: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let Some(name) = str(a, "template", 200)? else { return Ok(plain(guide())) };
    worked(name).map(plain).ok_or_else(|| {
        let there: Vec<String> =
            latest_built_in().iter().filter_map(|t| t["key"].as_str().map(str::to_owned)).collect();
        AppError::app("not_found", format!("No template {name}. There are: {}", there.join(", ")))
    })
}

pub(super) fn ui_page_create(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let (project_id, folder_id) = filed(ctx, w, me, a)?;
    let title = str(a, "title", 400)?;
    let spec = as_stored(ctx, w, me, object(a, "spec", true)?.expect("required"), title, None)?;
    let doc = str(a, "doc", 64)?.map(str::to_owned);
    let page = create_page(
        ctx,
        w,
        me,
        NewPage {
            project_id,
            folder_id,
            slug: str(a, "slug", 64)?.map(str::to_owned),
            title: title.map(str::to_owned),
            icon: str(a, "icon", 64)?.map(str::to_owned),
            pinned: flag(a, "pinned")?.unwrap_or(false),
            embedded_in_doc_id: doc.clone(),
            spec,
            template: None,
        },
    )?;
    let mut out =
        json!({ "id": page["_id"], "slug": page.get("slug"), "version": page["version"], "title": page["title"] });
    // A page made for a doc is shown in it at once, at its end, in the same write: it lands whole or not at all.
    if let Some(doc) = doc {
        out["doc"] = json!({ "id": doc, "revision": place_in_doc(ctx, w, me, &doc, str_of(&page, "_id"))? });
    } else {
        // Where the page is, for the person who asked for it.
        let project = page.get("projectId").and_then(Value::as_str).map_or(String::new(), |p| format!("/p/{p}"));
        let path = format!("/w/{}{project}/apps/{}", str_of(me, "workspaceId"), str_of(&page, "_id"));
        out["url"] = json!(absolute(&path, knowledge_origin(ctx).as_ref())?);
    }
    Ok(plain(with_shows(ctx, w, me, &page["spec"], out)))
}

pub(super) fn ui_page_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let page = find_page(ctx, w, me, page_ref(a)?, Level::Edit)?;
    let expected = version(a, "expected_version")?
        .ok_or_else(|| bad("expected_version is required: the version ui_page_get returned"))?;
    // null clears; any text, "" too, is set as given, so "" is refused as a slug the way the RPC refuses it
    // and never read as clearing it.
    let nullable = |k: &str, max: usize| -> AppResult<Option<Option<String>>> {
        match a.get(k) {
            None => Ok(None),
            Some(Value::Null) => Ok(Some(None)),
            Some(Value::String(s)) if s.is_empty() => Ok(Some(Some(String::new()))),
            Some(_) => Ok(Some(str(a, k, max)?.map(str::to_owned))),
        }
    };
    let change = PageChange {
        title: str(a, "title", 400)?.map(str::to_owned),
        icon: nullable("icon", 64)?,
        slug: nullable("slug", 64)?,
        pinned: flag(a, "pinned")?,
        spec: match object(a, "spec", false)? {
            Some(spec) => Some(as_stored(ctx, w, me, spec, page["title"].as_str(), Some(&page["spec"]))?),
            None => None,
        },
    };
    let page = update_page(ctx, w, me, str_of(&page, "_id"), expected, change)?;
    let out = json!({ "id": page["_id"], "slug": page.get("slug"), "version": page["version"] });
    Ok(plain(with_shows(ctx, w, me, &page["spec"], out)))
}

pub(super) fn ui_page_get(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let page = find_page(ctx, r, me, page_ref(a)?, Level::View)?;
    Ok(plain(with_shows(ctx, r, me, &page["spec"], page_out(ctx, r, me, &page)?)))
}

pub(super) fn ui_page_list(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, knowledge_text(a, "project", 200, false)?)?;
    let doc = str(a, "doc", 64)?;
    let filter = PageFilter {
        project: project.as_ref().map(|p| str_of(p, "_id")),
        pinned: flag(a, "pinned")?,
        embedded_in: doc,
        include_archived: flag(a, "include_archived")?.unwrap_or(false),
        install_key: str(a, "install_key", 64)?,
    };
    let mut pages = vec![];
    for p in list_pages(ctx, r, me, &filter)? {
        pages.push(page_summary(ctx, r, me, p.get(), filter.include_archived)?);
    }
    Ok(plain(json!({ "pages": pages })))
}

pub(super) fn ui_widget_save(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let (project_id, folder_id) = filed(ctx, w, me, a)?;
    let html_bundle = match a.get("html_bundle") {
        Some(v @ Value::String(_)) => v.clone(),
        _ => return Err(bad("html_bundle is required: the widget's markup, with its own inline <style> and <script>")),
    };
    let row = save_widget(
        ctx,
        w,
        me,
        SaveWidget {
            project_id,
            folder_id,
            manifest: object(a, "manifest", true)?.expect("required"),
            html_bundle,
            title: str(a, "title", 400)?.map(str::to_owned),
            description: str(a, "description", 1000)?.map(str::to_owned),
            expected_version: version(a, "expected_version")?,
        },
    )?;
    Ok(plain(json!({ "id": row["_id"], "slug": row["slug"], "version": row["version"] })))
}

pub(super) fn ui_widget_get(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let name = str(a, "widget", 200)?.ok_or_else(|| bad("widget is required: its id or slug, from ui_widget_list"))?;
    Ok(plain(widget_out(&find_widget_row(ctx, r, me, name, Level::View)?, true)))
}

pub(super) fn ui_widget_list(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, knowledge_text(a, "project", 200, false)?)?;
    let widgets: Vec<Value> = list_widgets(ctx, r, me, project.as_ref().map(|p| str_of(p, "_id")))?
        .into_iter()
        .map(|w| widget_out(w.get(), false))
        .collect();
    Ok(plain(json!({ "widgets": widgets })))
}

pub(super) fn template_install(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let (project_id, folder_id) = filed(ctx, w, me, a)?;
    let out = install(
        ctx,
        w,
        me,
        Install {
            template: str(a, "template", 200)?.map(str::to_owned),
            bundle: object(a, "bundle", false)?,
            project_id,
            folder_id,
            slug: str(a, "slug", 64)?.map(str::to_owned),
        },
    )?;
    Ok(plain(out))
}
