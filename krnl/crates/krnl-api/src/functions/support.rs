//! A Cloud visit is a separate guest per permission. Only this core may admit it.
//! A visit credential works only at the small browser interface in visitor.rs.
mod machine;
#[cfg(test)]
mod tests;
mod visitor;
pub(crate) use machine::monitor;
pub(crate) use visitor::{issue, visit};

use super::{
    args::{args, id_arg},
    boot::workspace_args,
    fields, now_ms, str_of, Functions, Run,
};
use crate::access::{
    assert_open, cloud_guest, current_members, guest_project, is_admin, require_member, seen_member, take, unique,
    Feature, Level, Perms, Place,
};
use crate::rpc::{Ctx, Reply};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

pub const FUNCTIONS: Functions = &[
    ("support:status", Run::Query(status)),
    ("support:allow", Run::Mutation(allow)),
    ("support:stop", Run::Mutation(stop)),
    ("support:setNotices", Run::Mutation(set_notices)),
];
const TABLE: Table = Table::SupportAccess;
const NAME: &str = "KRNL Studio support";
const DAY: f64 = 86_400_000.0;

/// How often the Inbox says that KRNL Studio opened the machine. The list in Settings has every visit whatever this says.
#[derive(Clone, Copy, PartialEq, Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum Notices {
    Each,
    Daily,
    Off,
}
/// Kept on the workspace. One that has not chosen gets one item a day.
const NOTICES: &str = "machineNotices";
fn notices(r: &Read, ws: &str) -> AppResult<Notices> {
    let chosen = r.get(Table::Workspaces, ws)?.and_then(|w| w.get(NOTICES).cloned());
    Ok(chosen.and_then(|c| serde_json::from_value(c).ok()).unwrap_or(Notices::Daily))
}

fn denied() -> AppError {
    AppError::app("forbidden", "This workspace has not allowed a visit, or the permission has ended.")
}
pub(crate) fn ordinary(m: &Doc) -> AppResult<()> {
    if m.contains_key("supportId") {
        return Err(AppError::app("forbidden", "KRNL Studio's visits are changed under Help from KRNL Studio."));
    }
    Ok(())
}
fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}
fn active(g: &Doc, now: f64) -> bool {
    str_of(g, "kind") == "permission"
        && !g.contains_key("stopped")
        && g.get("until").and_then(Value::as_f64).is_some_and(|end| now < end)
}
fn latest(r: &Read, ws: &str) -> AppResult<Option<Doc>> {
    Ok(take(r.scan(TABLE, &[("workspaceId", json!(ws)), ("kind", json!("permission"))], Order::Desc, None)?, 1, |_| {
        true
    })
    .pop())
}
fn permission(r: &Read, m: &Doc) -> AppResult<Option<Doc>> {
    if !cloud_guest(r, m)? || m.get("removed") == Some(&json!(true)) {
        return Ok(None);
    }
    Ok(r.get(TABLE, str_of(m, "supportId"))?
        .filter(|g| active(g, now_ms()) && g["workspaceId"] == m["workspaceId"] && g["member"] == m["_id"]))
}
fn limit(g: &Doc) -> Perms {
    let level = if g["edit"] == true { Level::Edit } else { Level::View };
    Perms { agents: Level::None, ..Perms::all(level) }
}
fn selected(g: &Doc) -> impl Iterator<Item = &str> {
    g["projects"].as_array().into_iter().flatten().filter_map(Value::as_str)
}
fn bounded(r: &Read, m: &Doc, g: &Doc, p: &str) -> AppResult<Perms> {
    if !selected(g).any(|x| x == p) || !guest_project(r, str_of(m, "workspaceId"), p)? {
        return Ok(Perms::NONE);
    }
    let Some(grant) = unique(r, Table::Grants, &[("memberId", json!(id(m))), ("projectId", json!(p))])? else {
        return Ok(Perms::NONE);
    };
    Ok(Perms::of(&grant["perms"])?.min(limit(g)))
}
pub(crate) fn ceiling(r: &Read, m: &Doc, p: Option<&str>) -> AppResult<Perms> {
    let (Some(p), Some(g)) = (p, permission(r, m)?) else { return Ok(Perms::NONE) };
    bounded(r, m, &g, p)
}
pub(crate) fn projects(r: &Read, m: &Doc) -> AppResult<Vec<String>> {
    let mut out = vec![];
    if let Some(g) = permission(r, m)? {
        for p in selected(&g) {
            if bounded(r, m, &g, p)?.any() {
                out.push(p.to_owned())
            }
        }
    }
    Ok(out)
}

// The verify app can exercise customer settings without provisioning a machine.
// It never mounts either visit endpoint or starts the machine monitor.
pub(super) fn fixture() -> bool {
    crate::SERVES_TEST_PEOPLE && std::env::var("ATLAS_VERIFY_SUPPORT").as_deref() == Ok("1")
}

fn customer(ctx: &Ctx, m: &Doc, manage: bool) -> AppResult<()> {
    if (ctx.app.provisioned_workspace.is_none() && !fixture())
        || str_of(m, "kind") != "human"
        || !matches!(str_of(m, "role"), "owner" | "admin" | "member")
        || (manage && !is_admin(m))
    {
        return Err(AppError::app("forbidden", "Only an owner or admin can change visits on KRNL Cloud."));
    }
    Ok(())
}
fn record_type(kind: &str) -> Option<(Table, Feature, &'static str)> {
    Some(match kind {
        "issue" => (Table::Issues, Feature::Issues, "title"),
        "doc" => (Table::Docs, Feature::Docs, "title"),
        "board" => (Table::Boards, Feature::Boards, "name"),
        "database" => (Table::Databases, Feature::Docs, "name"),
        _ => return None,
    })
}

fn status(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ws = workspace_args(a)?;
    let (_, me) = seen_member(ctx, r, &ws)?.ok_or_else(denied)?;
    customer(ctx, me.get(), false)?;
    let now = now_ms();
    let current = latest(r, &ws)?
        .filter(|g| active(g, now))
        .map(|g| json!({"until":g["until"],"edit":g["edit"],"all":g["all"],"projects":g["projects"]}));
    let rows = take(r.scan(TABLE, &[("workspaceId", json!(ws))], Order::Desc, None)?, usize::MAX, |d| {
        matches!(str_of(d, "kind"), "visit" | "machine")
    });
    let access = crate::access::access(ctx, r, me.get());
    let notices = notices(r, &ws)?;
    let mut visits = vec![];
    for d in rows {
        let mut changes = vec![];
        for c in d.get("changes").and_then(Value::as_array).into_iter().flatten() {
            let Some((table, feature, title)) = record_type(c["kind"].as_str().unwrap_or_default()) else { continue };
            let mut shown = json!({
                "when": c["when"], "kind": c["kind"], "renamed": c["renamed"], "description": c["description"]
            });
            // Keep the event when the record moves or is deleted. Resolve its name
            // only for someone who can still open it where it is now.
            if let Some(row) = r.get(table, c["id"].as_str().ok_or_else(denied)?)? {
                let place = if table == Table::Docs { access.doc_place(&row, None)? } else { Place::of(&row) };
                if row["workspaceId"] == ws && access.can(&place, feature, Level::View)? {
                    shown["id"] = c["id"].clone();
                    shown["title"] = row[title].clone();
                    shown["projectId"] = json!(place.project_id);
                }
            }
            changes.push(shown);
        }
        visits.push(json!({
            "id":id(&d), "when":d["when"], "reason":d["reason"], "until":d.get("end").or(d.get("until")),
            "machine":str_of(&d,"kind")=="machine", "changes":changes
        }));
    }
    Ok(me.map(|_| json!({"permission":current,"visits":visits,"now":now,"notices":notices})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Choice {
    workspace_id: String,
    days: u8,
    edit: bool,
    all: bool,
    projects: Vec<String>,
}
fn allow(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let Choice { workspace_id: ws, days, edit, all, mut projects } = args(a)?;
    id_arg(&ws, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &ws)?;
    customer(ctx, &me, true)?;
    assert_open(w, &ws)?;
    let now = now_ms();
    if latest(w, &ws)?.is_some_and(|g| active(&g, now)) {
        return Err(AppError::app("conflict", "Stop the current permission first."));
    }
    if !matches!(days, 1 | 3 | 7) || all != projects.is_empty() {
        return Err(denied());
    }
    // All means every current, live project. A project made tomorrow needs fresh consent.
    if all {
        for p in take(w.scan(Table::Projects, &[("workspaceId", json!(ws))], Order::Asc, None)?, usize::MAX, |_| true) {
            if guest_project(w, &ws, id(&p))? {
                projects.push(id(&p).to_owned())
            }
        }
    }
    projects.sort();
    projects.dedup();
    if projects.is_empty() {
        return Err(AppError::app("bad_request", "Choose at least one project."));
    }
    for p in &projects {
        id_arg(p, Table::Projects, "projectId")?;
        if !guest_project(w, &ws, p)? {
            return Err(denied());
        }
    }
    let grant = fields(
        json!({"workspaceId":ws,"kind":"permission","by":id(&me),"when":now,"until":now+DAY*f64::from(days),"edit":edit,"all":all,"projects":projects}),
    );
    let perms = limit(&grant);
    let support = w.insert(TABLE, grant)?;
    let token = format!("support|{support}");
    let user = w.insert(Table::Users, fields(json!({"tokenIdentifier":token,"name":NAME})))?;
    krnl_store::sign_in::bind(w, &token, &user, krnl_store::sign_in::Via::Ensure)?;
    let member = w.insert(
        Table::Members,
        fields(json!({"kind":"human","name":NAME,"role":"guest","supportId":support,"workspaceId":ws,"userId":user})),
    )?;
    w.patch(TABLE, &support, fields(json!({"member":member})))?;
    for p in projects {
        w.insert(Table::Grants, fields(json!({"workspaceId":ws,"memberId":member,"projectId":p,"perms":perms})))?;
    }
    Ok(Value::Null)
}
fn stop(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ws = workspace_args(a)?;
    customer(ctx, &require_member(ctx, w, &ws)?, true)?;
    let now = now_ms();
    if let Some(g) = latest(w, &ws)?.filter(|g| active(g, now)) {
        w.patch(TABLE, id(&g), fields(json!({"stopped":now})))?;
        let member = str_of(&g, "member");
        crate::access::clear_grants(w, member)?;
        w.patch(Table::Members, member, fields(json!({"removed":true})))?;
        for v in take(
            w.scan(TABLE, &[("workspaceId", json!(ws)), ("kind", json!("visit"))], Order::Desc, None)?,
            usize::MAX,
            |v| v["permission"] == g["_id"],
        ) {
            w.patch(TABLE, id(&v), fields(json!({"end":now,"link":null,"session":null})))?;
        }
    }
    Ok(Value::Null)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NoticesChoice {
    workspace_id: String,
    notices: Notices,
}
fn set_notices(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let NoticesChoice { workspace_id: ws, notices } = args(a)?;
    id_arg(&ws, Table::Workspaces, "workspaceId")?;
    customer(ctx, &require_member(ctx, w, &ws)?, true)?;
    assert_open(w, &ws)?;
    w.patch(Table::Workspaces, &ws, fields(json!({ NOTICES: notices })))?;
    Ok(Value::Null)
}
/// One item for each owner and admin. It opens the list of visits. Answers the items it made.
fn notify(w: &Write, ws: &str, title: &str, preview: &str) -> AppResult<Vec<String>> {
    let mut made = vec![];
    for m in take(current_members(w, ws, "human", false)?, usize::MAX, is_admin) {
        made.push(w.insert(
            Table::Notifications,
            fields(json!({
                "workspaceId":ws,"recipientId":id(&m),"kind":"mention","title":title,"preview":preview,"visits":true
            })),
        )?);
    }
    Ok(made)
}
