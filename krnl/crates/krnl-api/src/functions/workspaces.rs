//! Workspaces (hub/convex/workspaces.ts): making one, the switcher's list, everything the shell needs
//! to draw one, and its settings.

use std::collections::HashMap;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, no_args, optional};
use super::boot::{set, workspace_args};
use super::colors::pick_color;
use super::js::{js_slice, js_trim, truthy};
use super::{fields, str_of, Functions, Run};
use crate::access::{
    access, assert_open, decider_for, in_workspace, is_admin, perms_for, require_member, require_user, seen_member,
    take, viewer_of, visible_project_ids, Decision, Level, Perms, FOLDER_LIMIT,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("workspaces:create", Run::Mutation(workspaces_create)),
    ("workspaces:mine", Run::Query(workspaces_mine)),
    ("workspaces:get", Run::Query(workspaces_get)),
    ("workspaces:update", Run::Mutation(update)),
    ("workspaces:setAgentTriage", Run::Mutation(set_agent_triage)),
    ("workspaces:visit", Run::Mutation(workspaces_visit)),
];

/// Workspaces one account may create, unless `ATLAS_WORKSPACE_CAP` says otherwise.
pub const WORKSPACE_CAP: u64 = 3;

/// `workspaceCap`: the cap a value of `ATLAS_WORKSPACE_CAP` sets, read as JavaScript's `Number` reads
/// it; a value that is not a whole number of at least 0 keeps the default.
pub fn workspace_cap(env: Option<&str>) -> u64 {
    let Some(text) = env.map(js_trim).filter(|t| !t.is_empty()) else { return WORKSPACE_CAP };
    let radix = |prefix: &str, radix: u32| {
        text.strip_prefix(prefix).map(|digits| {
            let read = |n: f64, c: char| c.to_digit(radix).map(|d| n * f64::from(radix) + f64::from(d));
            (!digits.is_empty()).then(|| digits.chars().try_fold(0.0, read)).flatten()
        })
    };
    let n = radix("0x", 16)
        .or_else(|| radix("0X", 16))
        .or_else(|| radix("0o", 8))
        .or_else(|| radix("0O", 8))
        .or_else(|| radix("0b", 2))
        .or_else(|| radix("0B", 2))
        .unwrap_or_else(|| text.parse::<f64>().ok());
    match n {
        Some(n) if n.is_finite() && n.fract() == 0.0 && n >= 0.0 => n as u64,
        _ => WORKSPACE_CAP,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateWorkspaceArgs {
    name: String,
}

/// The dashboard owns the lifecycle of the one workspace on a provisioned core.
pub(super) fn require_unprovisioned(app: &crate::App) -> AppResult<()> {
    if app.provisioned_workspace.is_some() {
        return Err(AppError::app("forbidden", "Manage this workspace in KRNL Cloud."));
    }
    Ok(())
}

pub fn workspaces_create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    require_unprovisioned(ctx.app)?;
    let CreateWorkspaceArgs { name } = args(a)?;
    let user = require_user(ctx, w)?;
    let clean = js_slice(js_trim(&name), 60);
    if clean.is_empty() {
        return Err(AppError::app("bad_request", "Give the workspace a name"));
    }
    let user_id = str_of(&user, "_id").to_owned();
    let cap = workspace_cap(std::env::var("ATLAS_WORKSPACE_CAP").ok().as_deref());
    let made = if cap > 0 {
        let walk = w.scan(Table::Workspaces, &[("createdBy", json!(user_id))], Order::Asc, None)?;
        take(walk, cap as usize, |_| true).len() as u64
    } else {
        0
    };
    if made >= cap {
        let message = if cap > 0 {
            let noun = if cap == 1 { "workspace" } else { "workspaces" };
            let have = if made == 1 { "one".to_owned() } else { made.to_string() };
            format!(
                "One account can create up to {cap} {noun}, and you have {have}. To make room for another, email support@krnl.studio. You can still join any workspace you are invited to."
            )
        } else {
            "Creating workspaces is closed right now. Email support@krnl.studio, or join a workspace you are invited to."
                .to_owned()
        };
        return Err(AppError::app("limit_reached", message));
    }
    Ok(json!(create_for_owner(w, &user, clean)?))
}

pub(crate) fn create_for_owner(w: &Write, user: &Doc, name: &str) -> AppResult<String> {
    let user_id = str_of(user, "_id");
    let ws =
        w.insert(Table::Workspaces, fields(json!({ "name": name, "color": pick_color(name), "createdBy": user_id })))?;
    w.insert(
        Table::Members,
        fields(json!({ "workspaceId": ws, "kind": "human", "userId": user_id, "name": user["name"], "role": "owner" })),
    )?;
    w.insert(
        Table::Channels,
        fields(json!({ "workspaceId": ws, "name": "general", "topic": "Everyone in the workspace" })),
    )?;
    w.patch(Table::Users, user_id, fields(json!({ "lastWorkspaceId": ws })))?;
    Ok(ws)
}

pub fn workspaces_mine(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    // Before the app has made the account (`users:ensure`), as TS answers: no workspaces, not null.
    let Some(user) = ctx.user(r)? else { return Ok(Visible::empty().map(|_: Value| json!([]))) };
    let viewer = viewer_of(r, &user)?;
    let scope = crate::access::workspace_scope(ctx);
    let walk = r.scan(Table::Members, &[("userId", json!(viewer.user_id))], Order::Asc, None)?;
    let (rows, _) = walk.visible_page(
        &viewer,
        &|v: &Viewer, m: &Doc| {
            str_of(m, "userId") == v.user_id
                && m.get("removed") != Some(&Value::Bool(true))
                && scope.is_none_or(|s| str_of(m, "workspaceId") == s)
        },
        100,
    );
    let mut out = Vec::new();
    for m in rows {
        let m = m.into_inner();
        if let Some(ws) = r.get(Table::Workspaces, str_of(&m, "workspaceId"))? {
            if let Some(ws) = check(&viewer, ws, &|v: &Viewer, w: &Doc| v.membership(str_of(w, "_id")).is_some()) {
                out.push(
                    ws.map(|w| json!({ "_id": w["_id"], "color": w["color"], "name": w["name"], "role": m["role"] })),
                );
            }
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// A project as a browser is given it: without the fields that hold sealed tokens.
fn shown_project(mut p: Doc, guest: bool) -> Doc {
    if guest {
        // A move records the other project and the folders at both ends.
        p.remove("moving");
        p.remove("movingIn");
    }
    for k in ["whatChanged", "whatChangedLease", "whatChangedOpen", "whatsTrueLease"] {
        p.remove(k);
    }
    p
}

fn by_order(a: &Visible<Doc>, b: &Visible<Doc>) -> std::cmp::Ordering {
    a.get()["order"].as_f64().unwrap_or(0.0).total_cmp(&b.get()["order"].as_f64().unwrap_or(0.0))
}

pub fn workspaces_get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(Visible::empty()) };
    let Some(workspace) = r
        .get(Table::Workspaces, &workspace_id)?
        .and_then(|w| check(&viewer, w, &|v: &Viewer, w: &Doc| v.membership(str_of(w, "_id")).is_some()))
    else {
        return Ok(Visible::empty());
    };
    let guest = str_of(me.get(), "role") == "guest";
    let workspace = workspace.map(|mut ws| {
        if guest {
            // First day uses the creation time. Connections explains when personal AIs are off. A guest also
            // sees that the workspace is closing and when, but not who asked for it.
            ws.retain(|key, _| {
                matches!(key.as_str(), "_id" | "_creationTime" | "name" | "color" | "ownAis" | "deletion")
            });
            if let Some(closing) = ws.get_mut("deletion").and_then(Value::as_object_mut) {
                closing.retain(|key, _| key == "at");
            }
        }
        ws
    });
    let visible = visible_project_ids(ctx, r, me.get())?;
    // TS walks by_workspaceId_and_order and keeps the first 500. This store has no such index, so
    // it reads every visible project in creation order, sorts them stably by order (the index's
    // order, ties by creation) and keeps the first 500.
    let (mut projects, _) = r
        .scan(Table::Projects, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?
        .visible_page(&viewer, &|v: &Viewer, p: &Doc| in_workspace(v, p) && visible.has(str_of(p, "_id")), usize::MAX);
    projects.sort_by(by_order);
    projects.truncate(500);
    let mut perms_of: HashMap<String, Perms> = HashMap::new();
    for p in &projects {
        let id = str_of(p.get(), "_id");
        perms_of.insert(id.to_owned(), perms_for(ctx, r, me.get(), Some(id))?);
    }
    let wide = perms_for(ctx, r, me.get(), None)?;
    let opens = access(ctx, r, me.get()).opens()?;
    let open_channel = |v: &Viewer, c: &Doc| {
        let p = match set(c, "projectId") {
            Some(pid) => perms_of.get(pid),
            None => Some(&wide),
        };
        in_workspace(v, c)
            && !truthy(c.get("archivedAt"))
            && p.is_some_and(|p| p.chat != Level::None)
            && opens.open(set(c, "folderId"))
    };
    let channel_range =
        Index::get(Table::Channels, "by_workspaceId_and_projectId")?.eq("workspaceId", workspace_id.as_str());
    let (channels, _) = r.walk(&channel_range, Order::Asc, None)?.visible_page(&viewer, &open_channel, 1000);
    // The folders under each project in the sidebar: those in projects I can see, that let me in.
    let in_sidebar = |v: &Viewer, f: &Doc| {
        in_workspace(v, f)
            && set(f, "projectId").is_some_and(|p| perms_of.contains_key(p))
            && opens.open(Some(str_of(f, "_id")))
    };
    let folder_range =
        Index::get(Table::Folders, "by_workspaceId_and_projectId_and_order")?.eq("workspaceId", workspace_id.as_str());
    let (mut folders, _) = r.walk(&folder_range, Order::Asc, None)?.visible_page(&viewer, &in_sidebar, FOLDER_LIMIT);
    folders.sort_by(by_order);
    let projects: Vec<Visible<Value>> = projects
        .into_iter()
        .map(|p| {
            let perms = perms_of[str_of(p.get(), "_id")];
            p.map(|p| json!({ "perms": perms, "project": shown_project(p, guest) }))
        })
        .collect();
    let projects = Visible::from_rows(projects).flatten();
    let channels = Visible::from_rows(channels).flatten();
    let folders = Visible::from_rows(folders).flatten();
    Ok(workspace.zip(me).zip(projects).zip(channels).zip(folders).map(
        |((((workspace, me), projects), channels), folders)| {
            let mut data = json!({
                "channels": channels,
                "folders": folders,
                "me": me,
                "perms": wide,
                "projects": projects,
                "workspace": workspace,
            });
            if ctx.app.provisioned_workspace.is_some() || super::support::fixture() {
                data["cloudPlan"] = json!(if ctx.app.remote_auth.workos_org().is_some() { "team" } else { "solo" });
            }
            data
        },
    ))
}

pub fn workspaces_visit(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let workspace_id = workspace_args(a)?;
    let me = require_member(ctx, w, &workspace_id)?;
    if let Some(user_id) = me.get("userId").and_then(Value::as_str) {
        if let Some(user) = w.get(Table::Users, user_id)? {
            if str_of(&user, "lastWorkspaceId") != workspace_id {
                w.patch(Table::Users, user_id, fields(json!({ "lastWorkspaceId": workspace_id })))?;
            }
        }
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    color: Option<String>,
}

fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let UpdateArgs { workspace_id, name, color } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    update_workspace(ctx, w, &me, name.as_deref(), color.as_deref())?;
    Ok(Value::Null)
}

/// The workspace's longest name, once trimmed.
pub const WORKSPACE_NAME_MAX: usize = 60;

/// `updateWorkspace`: the workspace's settings, from the app and from agents over the API. An agent
/// decides as its device's owner, never in a run (`decider_for`).
pub(crate) fn update_workspace(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    name: Option<&str>,
    color: Option<&str>,
) -> AppResult<()> {
    if !is_admin(&decider_for(ctx, w, me, Decision::Decide)?) {
        return Err(AppError::app("forbidden", "Only an owner or admin can change the workspace"));
    }
    let workspace_id = str_of(me, "workspaceId");
    assert_open(w, workspace_id)?;
    let mut patch = Doc::new();
    if let Some(name) = name {
        let clean = js_slice(js_trim(name), WORKSPACE_NAME_MAX);
        if clean.is_empty() {
            return Err(AppError::app("bad_request", "Name cannot be empty"));
        }
        patch.insert("name".into(), json!(clean));
    }
    if let Some(color) = color {
        patch.insert("color".into(), json!(color));
    }
    w.patch(Table::Workspaces, workspace_id, patch)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TriageArgs {
    workspace_id: String,
    on: bool,
}

/// Triage on or off for the workspace (KOB-162). A person's call: Triage is what holds agents back,
/// so no agent reaches this.
fn set_agent_triage(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let TriageArgs { workspace_id, on } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    if str_of(&me, "kind") == "agent" || !is_admin(&me) {
        return Err(AppError::app("forbidden", "Only an owner or admin can change Triage"));
    }
    assert_open(w, &workspace_id)?;
    w.patch(Table::Workspaces, &workspace_id, fields(json!({ "agentTriage": on })))?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guests_get_only_shell_fields_and_no_other_end_of_a_move() {
        let w = crate::functions::world::World::new("guest-shell");
        let (who, mid) = w.join("guest");
        w.patch(Table::Members, &mid, json!({"role":"guest"}));
        let args = json!({"workspaceId":w.ws});
        let project = w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"Shared"}));
        w.patch(Table::Projects, project.as_str().unwrap(), json!({"moving":{"to":"hidden"},"movingIn":"hidden"}));
        w.patch(
            Table::Workspaces,
            &w.ws,
            json!({"deletion":{"at":123,"by":"hidden"},"ownAis":false,"membersCanShare":true,"agentTriage":true,"future":true}),
        );
        let guest = w.ok(&who, "workspaces:get", args.clone());
        let ws = &guest["workspace"];
        assert_eq!(ws.as_object().unwrap().len(), 6);
        assert_eq!(ws["deletion"], json!({"at":123}), "a guest is told the workspace is closing");
        assert_eq!(ws["ownAis"], false);
        assert_eq!(ws["_id"], w.ws);
        assert_eq!(guest["projects"][0]["project"]["_id"], project);
        assert!(!guest.to_string().contains("hidden"));
        let owner = w.ok(&w.owner, "workspaces:get", args);
        assert_eq!(owner["workspace"]["future"], true);
        assert_eq!(owner["projects"][0]["project"]["movingIn"], "hidden");
    }

    #[test]
    fn the_cap_reads_the_setting_as_javascript_reads_a_number() {
        assert_eq!(workspace_cap(None), 3);
        for bad in ["", "  ", "many", "2.5", "-1", "Infinity"] {
            assert_eq!(workspace_cap(Some(bad)), 3, "{bad}");
        }
        assert_eq!(workspace_cap(Some(" 7 ")), 7);
        assert_eq!(workspace_cap(Some("0")), 0);
        assert_eq!(workspace_cap(Some("0x10")), 16);
        assert_eq!(workspace_cap(Some("0x10000000000000000")), u64::MAX, "past u64, still a whole number");
        assert_eq!(workspace_cap(Some("0x")), 3);
        assert_eq!(workspace_cap(Some("1e1")), 10);
    }
}
