//! What the shell needs before any page: who I am, my workspaces, the one I am in, its people,
//! my inbox badge and the presence room. Ports of hub/convex/users.ts, workspaces.ts, projects.ts,
//! channels.ts, members.ts, inbox.ts and presence.ts.

use std::collections::HashMap;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, no_args, optional};
use super::js::truthy;
use super::{fields, str_of, Functions, Run};
use crate::access::{
    access, ask_page, assert_can_at, assert_open, current_members, directory_of, in_workspace, perms_for,
    require_member, seen_member, viewer_for, viewer_of, visible_folder, visible_project_ids, Feature, Level, Perms,
    Place, FOLDER_LIMIT,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("users:ensure", Run::Mutation(users_ensure)),
    ("users:me", Run::Query(users_me)),
    ("workspaces:mine", Run::Query(workspaces_mine)),
    ("workspaces:get", Run::Query(workspaces_get)),
    ("workspaces:visit", Run::Mutation(workspaces_visit)),
    ("workspaces:create", Run::Mutation(workspaces_create)),
    ("projects:create", Run::Mutation(projects_create)),
    ("channels:create", Run::Mutation(channels_create)),
    ("members:mentionable", Run::Query(members_mentionable)),
    ("inbox:unreadCount", Run::Query(inbox_unread_count)),
    ("inbox:list", Run::Query(inbox_list)),
    ("inbox:snoozed", Run::Query(inbox_snoozed)),
    ("presence:room", Run::Query(presence_room)),
    // Lists that are empty in a local workspace: run limits, and the issue pages' saved views.
    ("runLimits:availability", Run::Query(run_limits_availability)),
    ("issueViews:list", Run::Query(issue_views_list)),
];

const COLORS: [&str; 8] = ["#4f46e5", "#0e7490", "#15803d", "#b45309", "#be123c", "#7e22ce", "#1d4ed8", "#9f1239"];

/// The colour a name gets (lib/colors.ts pickColor): a 32-bit string hash, as JavaScript computes it.
pub fn pick_color(seed: &str) -> &'static str {
    let mut h: i32 = 0;
    for unit in seed.encode_utf16() {
        h = h.wrapping_mul(31).wrapping_add(unit as i32);
    }
    COLORS[(h.unsigned_abs() as usize) % COLORS.len()]
}

/// "Vale by ResumeGuru" -> "VAL" (lib/colors.ts projectKey).
pub fn project_key(name: &str) -> String {
    let upper: String = name
        .to_uppercase()
        .chars()
        .map(|c| if c.is_ascii_uppercase() || c.is_ascii_digit() { c } else { ' ' })
        .collect();
    let words: Vec<&str> = upper.split_whitespace().collect();
    match words.len() {
        0 => "PRJ".into(),
        1 => {
            let mut k: String = words[0].chars().take(3).collect();
            while k.len() < 2 {
                k.push('X');
            }
            k
        }
        _ => words.iter().take(3).filter_map(|w| w.chars().next()).collect(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnsureArgs {
    #[serde(default, deserialize_with = "optional")]
    name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    email: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    avatar_url: Option<String>,
}

pub fn users_ensure(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let hint: EnsureArgs = args(a)?;
    let id = ctx.identity;
    let name = Some(id.name.as_str())
        .filter(|n| !n.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            hint.name.as_deref().map(|n| n.trim().chars().take(60).collect::<String>()).filter(|n| !n.is_empty())
        })
        .or_else(|| id.email.split('@').next().filter(|s| !s.is_empty()).map(str::to_owned))
        .unwrap_or_else(|| "Someone".into());
    let email = Some(id.email.clone()).filter(|e| !e.is_empty()).or(hint.email);
    let avatar = hint.avatar_url.filter(|u| u.starts_with("https://"));
    if let Some(existing) = ctx.user(w)? {
        let mut patch = Doc::new();
        if let Some(e) = &email {
            if existing.get("email").and_then(Value::as_str) != Some(e) {
                patch.insert("email".into(), json!(e));
            }
        }
        if let Some(a) = &avatar {
            if existing.get("avatarUrl").and_then(Value::as_str) != Some(a) {
                patch.insert("avatarUrl".into(), json!(a));
            }
        }
        if str_of(&existing, "name") == "Someone" && name != "Someone" {
            patch.insert("name".into(), json!(name));
        }
        if !patch.is_empty() {
            w.patch(Table::Users, str_of(&existing, "_id"), patch)?;
        }
        return Ok(existing["_id"].clone());
    }
    let mut doc = fields(json!({ "tokenIdentifier": id.token_identifier, "name": name }));
    if let Some(e) = email {
        doc.insert("email".into(), json!(e));
    }
    if let Some(a) = avatar {
        doc.insert("avatarUrl".into(), json!(a));
    }
    Ok(json!(w.insert(Table::Users, doc)?))
}

/// One's own row.
fn own(v: &Viewer, d: &Doc) -> bool {
    str_of(d, "_id") == v.user_id
}

pub fn users_me(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let Some(user) = ctx.user(r)? else { return Ok(Visible::empty()) };
    let viewer = viewer_of(r, &user)?;
    Ok(check(&viewer, user, &own).map(|u| u.map(Value::Object)).unwrap_or_else(Visible::empty))
}

pub fn workspaces_mine(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    // Before the app has made the account (`users:ensure`), as TS answers: no workspaces, not null.
    let Some(user) = ctx.user(r)? else { return Ok(Visible::empty().map(|_: Value| json!([]))) };
    let viewer = viewer_of(r, &user)?;
    let walk = r.scan(Table::Members, &[("userId", json!(viewer.user_id))], Order::Asc, None)?;
    let (rows, _) = walk.visible_page(
        &viewer,
        &|v: &Viewer, m: &Doc| str_of(m, "userId") == v.user_id && m.get("removed") != Some(&Value::Bool(true)),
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
}

/// `{ workspaceId: v.id('workspaces') }`.
fn workspace_args(a: Value) -> AppResult<String> {
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    Ok(workspace_id)
}

/// A project as a browser is given it: without the fields that hold sealed tokens.
fn shown_project(mut p: Doc) -> Doc {
    for k in ["whatChanged", "whatChangedLease", "whatChangedOpen", "whatsTrueLease"] {
        p.remove(k);
    }
    p
}

fn by_order(a: &Visible<Doc>, b: &Visible<Doc>) -> std::cmp::Ordering {
    a.get()["order"].as_f64().unwrap_or(0.0).total_cmp(&b.get()["order"].as_f64().unwrap_or(0.0))
}

/// A string field that is set: TS reads a missing or empty one as falsy.
fn set<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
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
            p.map(|p| json!({ "perms": perms, "project": shown_project(p) }))
        })
        .collect();
    let projects = Visible::from_rows(projects).flatten();
    let channels = Visible::from_rows(channels).flatten();
    let folders = Visible::from_rows(folders).flatten();
    Ok(workspace.zip(me).zip(projects).zip(channels).zip(folders).map(
        |((((workspace, me), projects), channels), folders)| {
            json!({
                "channels": channels,
                "folders": folders,
                "me": me,
                "perms": wide,
                "projects": projects,
                "workspace": workspace,
            })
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
#[serde(deny_unknown_fields)]
struct CreateWorkspaceArgs {
    name: String,
}

pub fn workspaces_create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateWorkspaceArgs { name } = args(a)?;
    let user = ctx.user(w)?.ok_or_else(|| AppError::app("unauthenticated", "Sign in first"))?;
    let clean: String = name.trim().chars().take(60).collect();
    if clean.is_empty() {
        return Err(AppError::app("bad_request", "Give the workspace a name"));
    }
    let user_id = str_of(&user, "_id").to_owned();
    let ws = w.insert(
        Table::Workspaces,
        fields(json!({ "name": clean, "color": pick_color(&clean), "createdBy": user_id })),
    )?;
    w.insert(
        Table::Members,
        fields(json!({ "workspaceId": ws, "kind": "human", "userId": user_id, "name": user["name"], "role": "owner" })),
    )?;
    w.insert(
        Table::Channels,
        fields(json!({ "workspaceId": ws, "name": "general", "topic": "Everyone in the workspace" })),
    )?;
    w.patch(Table::Users, &user_id, fields(json!({ "lastWorkspaceId": ws })))?;
    Ok(json!(ws))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateProjectArgs {
    workspace_id: String,
    name: String,
    #[serde(default, deserialize_with = "optional")]
    color: Option<String>,
}

/// The one way to make a project (lib/projectKeys.ts insertProject): a key no other project in the
/// workspace has, and its #general channel.
pub fn projects_create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateProjectArgs { workspace_id, name, color } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    if str_of(&me, "role") == "guest" {
        return Err(AppError::app("forbidden", "Guests cannot create projects"));
    }
    let clean: String = name.trim().chars().take(80).collect();
    if clean.is_empty() {
        return Err(AppError::app("bad_request", "Give the project a name"));
    }
    assert_open(w, &workspace_id)?;
    let viewer = viewer_for(&me);
    let (existing, _) = w
        .scan(Table::Projects, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?
        .visible_page(&viewer, &|_: &Viewer, _: &Doc| true, 10_000);
    let taken: Vec<String> = existing.iter().map(|p| str_of(p.get(), "key").to_uppercase()).collect();
    let base = project_key(&clean);
    let mut key = base.clone();
    let mut n = 2;
    while taken.contains(&key) {
        let suffix = n.to_string();
        key =
            format!("{}{}", base.chars().take(5usize.saturating_sub(suffix.len()).max(1)).collect::<String>(), suffix);
        n += 1;
    }
    let order = existing.iter().map(|p| p.get()["order"].as_f64().unwrap_or(0.0)).fold(0.0, f64::max) + 1.0;
    let color = color.unwrap_or_else(|| pick_color(&clean).to_owned());
    let id = w.insert(
        Table::Projects,
        fields(json!({ "workspaceId": workspace_id, "name": clean, "key": key, "color": color, "status": "active", "nextIssueNumber": 1, "order": order })),
    )?;
    w.insert(Table::Channels, fields(json!({ "workspaceId": workspace_id, "projectId": id, "name": "general", "topic": format!("Talk about {clean}") })))?;
    Ok(json!(id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateChannelArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    folder_id: Option<String>,
    name: String,
    #[serde(default, deserialize_with = "optional")]
    topic: Option<String>,
}

pub fn channels_create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateChannelArgs { workspace_id, project_id, folder_id, name, topic } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    if let Some(f) = &folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    if let Some(p) = &project_id {
        match w.get(Table::Projects, p)? {
            Some(p) if str_of(&p, "workspaceId") == workspace_id => {}
            _ => return Err(AppError::app("not_found", "No such project")),
        }
    }
    if let Some(f) = &folder_id {
        let Some(p) = &project_id else {
            return Err(AppError::app("bad_request", "Only things in a project go in its folders"));
        };
        visible_folder(&access(ctx, w, &me), f, Some(p))?;
    }
    let place = Place { project_id: project_id.clone(), folder_id: folder_id.clone() };
    assert_can_at(ctx, w, &me, &place, Feature::Chat, Level::Edit, "folder")?;
    if project_id.is_none() && str_of(&me, "role") == "guest" {
        return Err(AppError::app("forbidden", "Guests cannot add workspace channels"));
    }
    let lowered = name.trim().to_lowercase();
    let lowered = lowered.strip_prefix('#').unwrap_or(&lowered);
    let kept: String = lowered
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | ' '))
        .collect();
    let n: String = kept.split_whitespace().collect::<Vec<_>>().join("-").chars().take(40).collect();
    if n.is_empty() {
        return Err(AppError::app("bad_request", "Give the channel a name"));
    }
    // A room's channel names are its own (`assertNameFree`). Only names you can see clash: one in a
    // folder you are not in, or an archived one, may share it. #general always clashes.
    if n == "general" {
        return Err(AppError::app("conflict", format!("#{n} already exists here")));
    }
    let pid = project_id.clone().map(Value::String).unwrap_or(Value::Null);
    let (siblings, _) = w
        .scan(Table::Channels, &[("workspaceId", json!(workspace_id)), ("projectId", pid)], Order::Asc, None)?
        .visible_page(&viewer_for(&me), &in_workspace, 200);
    let ac = access(ctx, w, &me);
    for c in &siblings {
        let c = c.get();
        if str_of(c, "name") == n && !truthy(c.get("archivedAt")) && ac.open(set(c, "folderId"))? {
            return Err(AppError::app("conflict", format!("#{n} already exists here. Rename one of them first.")));
        }
    }
    let mut doc = fields(json!({ "workspaceId": workspace_id, "name": n }));
    if let Some(p) = project_id {
        doc.insert("projectId".into(), json!(p));
    }
    if let Some(f) = folder_id {
        doc.insert("folderId".into(), json!(f));
    }
    if let Some(t) = topic {
        doc.insert("topic".into(), json!(t.chars().take(200).collect::<String>()));
    }
    Ok(json!(w.insert(Table::Channels, doc)?))
}

pub fn members_mentionable(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    // A guest sees only the people and agents of their projects (lib/directory.ts).
    let sees = directory_of(ctx, r, me.get())?;
    let mut out = Vec::new();
    for kind in ["human", "agent"] {
        // Members this caller may not see are passed over without using up the 500.
        let seen = |m: &Doc| sees.as_ref().map_or(Ok(true), |d| d.sees(ctx, r, m));
        let (rows, _) = ask_page(current_members(r, &workspace_id, kind, false)?, &viewer, seen, 500)?;
        for m in rows {
            let avatar = match m.get().get("userId").and_then(Value::as_str) {
                Some(u) => r.get(Table::Users, u)?.and_then(|u| u.get("avatarUrl").cloned()),
                None => None,
            };
            out.push(m.map(|m| {
                let mut o = json!({ "id": m["_id"], "kind": kind, "name": m["name"] });
                if let Some(a) = avatar {
                    o["avatarUrl"] = a;
                }
                o
            }));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// The inbox: notifications for me in this workspace. One person alone is never notified of their
/// own messages, so in this slice it is always empty; the read is still made, so the badge would
/// update when sync brings someone else's mention.
fn my_notifications(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Option<(Viewer, Vec<Visible<Doc>>)>> {
    let Some((viewer, me)) = seen_member(ctx, r, workspace_id)? else { return Ok(None) };
    // Nothing about what is now in a folder I cannot see (`seesNotice`), skipped as the walk goes.
    let ac = access(ctx, r, me.get());
    let mine = |n: &Doc| -> AppResult<bool> {
        Ok(!n.contains_key("doneAt") && !n.contains_key("readAt") && ac.sees_notice(n)?)
    };
    let walk = r.scan(Table::Notifications, &[("recipientId", me.get()["_id"].clone())], Order::Desc, None)?;
    let (rows, _) = ask_page(walk, &viewer, mine, 200)?;
    Ok(Some((viewer, rows)))
}

pub fn inbox_unread_count(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((_, rows)) = my_notifications(ctx, r, &workspace_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!(0)));
    };
    let sources: std::collections::BTreeSet<String> =
        rows.iter().map(|n| n.get().get("sourceKey").and_then(Value::as_str).unwrap_or_default().to_owned()).collect();
    Ok(Visible::from_rows(rows).map(|_| json!(sources.len())))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InboxArgs {
    workspace_id: String,
    // Done notifications instead of open ones: there are none either way in this slice.
    #[serde(default, rename = "done", deserialize_with = "optional")]
    _done: Option<bool>,
}

/// An inbox listing. Describing a notification (its source, its preview) comes with the inbox's port.
fn inbox_listing(ctx: &Ctx, r: &Read, workspace_id: &str) -> Reply {
    let Some((_, rows)) = my_notifications(ctx, r, workspace_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    Ok(Visible::from_rows(rows).map(|_| json!([])))
}

pub fn inbox_list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let InboxArgs { workspace_id, .. } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    inbox_listing(ctx, r, &workspace_id)
}

pub fn inbox_snoozed(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    inbox_listing(ctx, r, &workspace_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomArgs {
    room_id: String,
}

pub fn presence_room(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let RoomArgs { room_id } = args(a)?;
    if !krnl_core::id::is_id_of(&room_id, Table::Workspaces) {
        return Err(AppError::app("bad_request", "Unknown room"));
    }
    let Some((_, me)) = seen_member(ctx, r, &room_id)? else {
        return Err(AppError::app("forbidden", "You are not in this workspace"));
    };
    let topic = ctx.app.topics.topic(&format!("presence:{room_id}"), &format!("p{room_id}"));
    let pass = ctx.app.presence.pass(&topic, str_of(me.get(), "_id"));
    let key = ctx.app.presence.public_jwk();
    Ok(me.map(|m| json!({ "key": key, "memberId": m["_id"], "pass": pass, "topic": topic })))
}

/// A list that is empty in a local workspace, after the caller's membership is checked so a
/// stranger learns nothing.
fn nothing_listed(ctx: &Ctx, r: &Read, workspace_id: &str) -> Reply {
    let Some((_, me)) = seen_member(ctx, r, workspace_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    Ok(me.map(|_| json!([])))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AvailabilityArgs {
    workspace_id: String,
    // When a limit lifts, so the query runs again then: there are no limits here.
    #[serde(default, rename = "refreshAt", deserialize_with = "optional")]
    _refresh_at: Option<f64>,
}

/// runLimits:availability: which agents may start a run now. A local workspace runs none yet.
pub fn run_limits_availability(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let AvailabilityArgs { workspace_id, .. } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    nothing_listed(ctx, r, &workspace_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

/// issueViews:list: my saved views of a project's issues, which this store has no table for yet.
pub fn issue_views_list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ProjectArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some(project) = r.get(Table::Projects, &project_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    nothing_listed(ctx, r, str_of(&project, "workspaceId"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_and_keys_match_todays_backend() {
        // pickColor('Verify') and pickColor('Launch') as the TypeScript backend gave them (captured).
        assert_eq!(pick_color("Verify"), "#9f1239");
        assert_eq!(pick_color("Launch"), "#7e22ce");
        assert_eq!(project_key("Vale by ResumeGuru"), "VBR");
        assert_eq!(project_key("Launch"), "LAU");
        assert_eq!(project_key("x"), "XX");
        assert_eq!(project_key("!!"), "PRJ");
    }
}
