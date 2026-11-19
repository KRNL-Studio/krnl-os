//! hub/convex/agentApi.ts:896-920, :2448-2492: dev mode sites as the device owner.
use super::args::{fewer, need, need_max, str, Args};
use super::names::{folder_for, member_for, project_for};
use super::writes::{plain, priority_arg};
use super::Verified;
use crate::access::{access, folder_path, Folders};
use crate::functions::devmode::{archive_site_for, save_site_for, sites_for, SiteArgs};
use crate::functions::js::js_trim;
use crate::functions::str_of;
use crate::rpc::Ctx;
use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};
fn bad(s: impl Into<String>) -> AppError {
    AppError::app("bad_request", s)
}
fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}
// TS: hub/convex/agentApi.ts:897 (siteFor)
fn site_for(r: &Read, project: &str, reference: &str) -> AppResult<Doc> {
    let lower = js_trim(reference).to_lowercase();
    crate::functions::devmode::site_rows(r, project, 1, |s| {
        !crate::functions::js::truthy(s.get("archived"))
            && (id(s) == reference || str_of(s, "name").to_lowercase() == lower)
    })?
    .pop()
    .ok_or_else(|| {
        AppError::app(
            "not_found",
            format!("No dev mode site \"{reference}\" in this project. devmode_sites lists them."),
        )
    })
}
// TS: hub/convex/agentApi.ts:908 (siteOut)
fn site_out(r: &Read, folders: &Folders, s: &Doc) -> AppResult<Value> {
    let assignee = s.get("assigneeId").and_then(Value::as_str).map(|a| r.get(Table::Members, a)).transpose()?.flatten();
    let mut o = json!({"id":id(s),"name":s["name"],"origins":s["origins"]});
    if let Some(f) = s.get("folderId").and_then(Value::as_str) {
        if let Some(path) = folder_path(folders, Some(f)) {
            o["folder"] = json!(path);
        }
    }
    if let Some(a) = assignee {
        o["assignee"] = a["name"].clone();
    }
    if let Some(p) = s.get("priority").filter(|p| crate::functions::js::truthy(Some(p))) {
        o["priority"] = p.clone();
    }
    Ok(o)
}
// TS: hub/convex/agentApi.ts:2448 (devmode_sites)
pub(super) fn devmode_sites(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let p = project_for(ctx, r, me, Some(need(a, "project")?))?.expect("required project");
    let result = sites_for(ctx, r, id(&p), Some(me))?;
    let folders = access(ctx, r, me).folders()?;
    let out = result["sites"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| site_out(r, &folders, s.as_object().unwrap()))
        .collect::<AppResult<Vec<_>>>()?;
    Ok(plain(json!({"sites":out,"canManage":result["canManage"]})))
}
// TS: hub/convex/agentApi.ts:2459 (devmode_site_save)
pub(super) fn devmode_site_save(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("required project");
    let reference = str(a, "site", 100)?;
    let had = reference.map(|s| site_for(w, id(&project), s)).transpose()?;
    let name = super::admin::new_text(a, "name", 80, js_trim)?
        .or_else(|| had.as_ref().map(|s| str_of(s, "name")))
        .ok_or_else(|| bad("Give the site a name"))?;
    if a.get("origins").is_some_and(|v| !v.as_array().is_some_and(|xs| xs.iter().all(Value::is_string))) {
        return Err(bad("origins must be a list of addresses, like [\"https://staging.example.com\"]"));
    }
    let origins = a
        .get("origins")
        .or_else(|| had.as_ref().and_then(|s| s.get("origins")))
        .and_then(Value::as_array)
        .ok_or_else(|| bad("Give origins: the addresses the site runs at"))?;
    fewer("origins", origins.len(), 50)?;
    let ac = access(ctx, w, me);
    let clear_folder = a.get("folder") == Some(&Value::Null);
    let folder = if clear_folder { None } else { folder_for(&ac, Some(&project), str(a, "folder", 200)?)? };
    let clear_assignee = a.get("assignee") == Some(&Value::Null);
    let assignee = if clear_assignee { None } else { member_for(w, me, str(a, "assignee", 100)?)? };
    let keep =
        |k: &str| had.as_ref().and_then(|s| s.get(k)).and_then(Value::as_str).map(::std::string::ToString::to_string);
    let priority = if a.get("priority") == Some(&Value::Null) {
        Some(0.0)
    } else {
        priority_arg(a)?.or_else(|| had.as_ref().and_then(|s| s.get("priority")).and_then(Value::as_f64))
    };
    let sid = save_site_for(
        ctx,
        w,
        &SiteArgs {
            project_id: id(&project).into(),
            site_id: had.as_ref().map(|s| id(s).into()),
            name: name.into(),
            origins: origins.iter().map(|v| v.as_str().unwrap().into()).collect(),
            folder_id: if clear_folder {
                None
            } else {
                folder.as_ref().map(|s| id(s).into()).or_else(|| keep("folderId"))
            },
            assignee_id: if clear_assignee {
                None
            } else {
                assignee.as_ref().map(|s| id(s).into()).or_else(|| keep("assigneeId"))
            },
            priority,
        },
        Some(me),
    )?;
    Ok(plain(site_out(w, ac.folders()?.as_ref(), &w.get(Table::Sites, &sid)?.expect("just saved"))?))
}
// TS: hub/convex/agentApi.ts:2485 (devmode_site_remove)
pub(super) fn devmode_site_remove(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let p = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("required project");
    let site = site_for(w, id(&p), need_max(a, "site", 100)?)?;
    archive_site_for(ctx, w, &site, Some(me))?;
    Ok(plain(json!({"ok":true,"removed":site["name"]})))
}
