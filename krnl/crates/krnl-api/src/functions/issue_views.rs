//! Saved views of a project's issues: filters and a sort kept under a name. A port of
//! hub/convex/issueViews.ts.
//!
//! They are private. Every row names the member it belongs to, and each function reads or writes
//! only the caller's own: the listing goes through the (project, member) index with the caller's id
//! and shows a row only to the member it names, and a change to one view starts from `mine`, which
//! refuses anyone else.

mod view;

use krnl_core::access::{Viewer, Visible};
use krnl_core::collate::locale_compare_base_numeric;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::js::{js_len, js_trim};
use super::{fields, str_of, Functions, Run};
use crate::access::{access, in_workspace, member_of, require_member, viewer_for, Level};
use crate::rpc::{Ctx, Reply};
use view::{clean_view, is_default_view, ViewArg};

pub const FUNCTIONS: Functions = &[
    ("issueViews:list", Run::Query(list)),
    ("issueViews:save", Run::Mutation(save)),
    ("issueViews:rename", Run::Mutation(rename)),
    ("issueViews:remove", Run::Mutation(remove)),
];

/// Views one person can keep in one project. TS: issueViews.ts:17
pub const VIEWS_MAX: usize = 50;
const NAME_MAX: usize = 60;

fn bad_request(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// `raw.replace(/\s+/g, ' ').trim()`, which must leave something of at most 60 units.
/// TS: issueViews.ts:22
fn clean_name(raw: &str) -> AppResult<String> {
    let mut name = String::new();
    let mut gap = false;
    for c in raw.chars() {
        // JavaScript's `\s` is the whitespace `trim` takes off.
        if js_trim(c.encode_utf8(&mut [0; 4])).is_empty() {
            gap = true;
            continue;
        }
        // A run at either end becomes a space that trim takes off, so it is never kept.
        if gap && !name.is_empty() {
            name.push(' ');
        }
        gap = false;
        name.push(c);
    }
    if name.is_empty() {
        return Err(bad_request("Give the view a name"));
    }
    if js_len(&name) > NAME_MAX {
        return Err(bad_request(format!("A name can be at most {NAME_MAX} characters")));
    }
    Ok(name)
}

/// `a.toLowerCase() === b.toLowerCase()`. TS: issueViews.ts:29
fn same_name(a: &str, b: &str) -> bool {
    a.to_lowercase() == b.to_lowercase()
}

/// A view a person may be shown: one in a workspace they are in that names them as its member.
fn own_view(v: &Viewer, d: &Doc) -> bool {
    in_workspace(v, d) && v.membership(str_of(d, "workspaceId")).is_some_and(|m| m.member_id == str_of(d, "memberId"))
}

/// The caller's own views in a project, the first 50 by the index. TS: issueViews.ts:32
fn owned_by(r: &Read, me: &Doc, project_id: &str) -> AppResult<Vec<Visible<Doc>>> {
    let range = Index::get(Table::IssueViews, "by_projectId_and_memberId")?
        .eq("projectId", json!(project_id))
        .eq("memberId", me["_id"].clone());
    Ok(r.walk(&range, Order::Asc, None)?.visible_take(&viewer_for(me), &own_view, VIEWS_MAX))
}

/// The project and the caller as a member of its workspace, when they may see its issues.
/// TS: issueViews.ts:40
fn readable_as(ctx: &Ctx, r: &Read, project_id: &str) -> AppResult<Option<(Doc, Doc)>> {
    let Some(project) = r.get(Table::Projects, project_id)? else { return Ok(None) };
    let Some(me) = member_of(ctx, r, str_of(&project, "workspaceId"))? else { return Ok(None) };
    if access(ctx, r, &me).perms(Some(project_id))?.issues < Level::View {
        return Ok(None);
    }
    Ok(Some((project, me)))
}

/// One of the caller's views, and the caller. Another person's is refused, as is one in a workspace
/// the caller has left. TS: issueViews.ts:50
fn mine(ctx: &Ctx, r: &Read, view_id: &str) -> AppResult<(Doc, Doc)> {
    let row = r.get(Table::IssueViews, view_id)?.ok_or_else(|| AppError::app("not_found", "No such view"))?;
    let me = require_member(ctx, r, str_of(&row, "workspaceId"))?;
    if row.get("memberId") != me.get("_id") {
        return Err(AppError::app("forbidden", "This is not your view"));
    }
    Ok((row, me))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    project_id: String,
}

/// My saved views in a project, by name. TS: issueViews.ts:59
pub fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ListArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some((_, me)) = readable_as(ctx, r, &project_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    let mut out: Vec<Visible<Value>> = owned_by(r, &me, &project_id)?
        .into_iter()
        .map(|v| v.map(|d| json!({ "_id": d["_id"], "name": d["name"], "view": d["view"] })))
        .collect();
    let name = |v: &Visible<Value>| v.get()["name"].as_str().unwrap_or_default().to_owned();
    out.sort_by(|a, b| locale_compare_base_numeric(&name(a), &name(b)));
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveArgs {
    project_id: String,
    name: String,
    view: ViewArg,
}

/// Keep the filters and sort under a name. A name I already use keeps its place and takes the new
/// filters. TS: issueViews.ts:73
pub fn save(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SaveArgs { project_id, name, view } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    if w.get(Table::Projects, &project_id)?.is_none() {
        return Err(AppError::app("not_found", "No such project"));
    }
    let Some((project, me)) = readable_as(ctx, w, &project_id)? else {
        return Err(AppError::app("forbidden", "You need access to issues here"));
    };
    let name = clean_name(&name)?;
    let view = clean_view(&view);
    if is_default_view(&view) {
        return Err(bad_request("Choose a filter or a sort to save"));
    }
    let view = serde_json::to_value(&view).map_err(|e| AppError::Internal(e.into()))?;
    let existing = owned_by(w, &me, &project_id)?;
    if let Some(same) = existing.iter().find(|e| same_name(str_of(e.get(), "name"), &name)) {
        let id = str_of(same.get(), "_id").to_owned();
        w.patch(Table::IssueViews, &id, fields(json!({ "name": name, "view": view })))?;
        return Ok(json!({ "id": id, "replaced": true }));
    }
    if existing.len() >= VIEWS_MAX {
        return Err(bad_request(format!("You can keep up to {VIEWS_MAX} views in a project. Delete one first")));
    }
    let id = w.insert(
        Table::IssueViews,
        fields(json!({ "workspaceId": project["workspaceId"], "projectId": project_id, "memberId": me["_id"],
                       "name": name, "view": view })),
    )?;
    Ok(json!({ "id": id, "replaced": false }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameArgs {
    view_id: String,
    name: String,
}

/// TS: issueViews.ts:104
pub fn rename(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RenameArgs { view_id, name } = args(a)?;
    id_arg(&view_id, Table::IssueViews, "viewId")?;
    let (row, me) = mine(ctx, w, &view_id)?;
    let next = clean_name(&name)?;
    let others = owned_by(w, &me, str_of(&row, "projectId"))?;
    if others.iter().any(|o| o.get().get("_id") != row.get("_id") && same_name(str_of(o.get(), "name"), &next)) {
        return Err(AppError::app("conflict", format!("You already have a view called \"{next}\"")));
    }
    w.patch(Table::IssueViews, &view_id, fields(json!({ "name": next })))?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveArgs {
    view_id: String,
}

/// TS: issueViews.ts:119
pub fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RemoveArgs { view_id } = args(a)?;
    id_arg(&view_id, Table::IssueViews, "viewId")?;
    mine(ctx, w, &view_id)?;
    w.delete(Table::IssueViews, &view_id)?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests;
