//! People in a workspace: who is in it and in each project, whom to mention, their roles and
//! access, removing them and leaving. A port of hub/convex/members.ts with lib/many.ts `eachOnce`.
//!
//! Ending a membership revokes everything that acted for the person. What of that lives in tables
//! the store does not have yet is marked where it would go. A run waiting on one of their device keys
//! ends with the key (keys.rs `disconnect_key`), and whoever asked for it hears.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional, required};
use super::js::{js_number, truthy};
use super::keys::disconnect_key;
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{
    agent_in_project, ask_page, clear_grants, current_members, decider_for, directory_of, is_admin, key_agents,
    perms_for, require_member, seen_member, unique, visible_project_ids, workspace_key_of, Decision, Level, Perms,
    Projects,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("members:list", Run::Query(list)),
    ("members:mentionable", Run::Query(mentionable)),
    ("members:ofProject", Run::Query(of_project)),
    ("members:setRole", Run::Mutation(set_role)),
    ("members:setAccess", Run::Mutation(set_access)),
    ("members:remove", Run::Mutation(remove)),
    ("members:setRoleMany", Run::Mutation(set_role_many)),
    ("members:removeMany", Run::Mutation(remove_many)),
    ("members:leave", Run::Mutation(leave)),
];

pub const JOBS: Jobs = &[(crate::sync_host::AGENT_MERGE_JOB, Job::Action(crate::sync_host::run_agent_merge))];

/// Members read per kind for a listing.
const LISTED: usize = 500;
/// Grants an admin is shown per member.
const GRANTS_SHOWN: usize = 100;
/// The most people one change takes (lib/many.ts `MANY_MAX`).
const MANY_MAX: usize = 100;
/// What a queued run says when whoever asked for it leaves. TS: hub/convex/members.ts:308
pub(crate) const ASKER_LEFT: &str = "Not started: whoever asked for it left the workspace.";

pub const NOT_SELF: &str = "An agent cannot change its own role, access or membership, or its device owner’s";

/// A role as its validator takes it (schema.ts `role`).
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub(super) enum Role {
    Owner,
    Admin,
    Member,
    Guest,
}

impl Role {
    pub(super) fn signed(self) -> krnl_identity::Role {
        match self {
            Self::Owner => krnl_identity::Role::Owner,
            Self::Admin => krnl_identity::Role::Admin,
            Self::Member => krnl_identity::Role::Member,
            Self::Guest => krnl_identity::Role::Guest,
        }
    }

    pub(super) fn name(self) -> &'static str {
        match self {
            Role::Owner => "owner",
            Role::Admin => "admin",
            Role::Member => "member",
            Role::Guest => "guest",
        }
    }
}

/// A `perms` argument as its validator takes it (schema.ts `perms`): every area, and nothing else.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PermsArg {
    chat: Level,
    issues: Level,
    docs: Level,
    boards: Level,
    agents: Level,
}

impl From<PermsArg> for Perms {
    fn from(p: PermsArg) -> Perms {
        Perms { agents: p.agents, boards: p.boards, chat: p.chat, docs: p.docs, issues: p.issues }
    }
}

pub(super) fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

pub(super) fn forbidden(message: impl Into<String>) -> AppError {
    AppError::app("forbidden", message)
}

fn not_found(message: impl Into<String>) -> AppError {
    AppError::app("not_found", message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

fn role(m: &Doc) -> &str {
    str_of(m, "role")
}

fn kind(m: &Doc) -> &str {
    str_of(m, "kind")
}

fn removed(m: &Doc) -> bool {
    truthy(m.get("removed"))
}

/// A field that names something: present and not empty, as TS reads a falsy one.
fn set<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// A field of a member's `agent` object (`m.agent?.keyId`).
fn agent_field<'d>(m: &'d Doc, field: &str) -> Option<&'d str> {
    m.get("agent").and_then(|a| a.get(field)).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// Rows a change reads for its own bookkeeping: up to `n` that `keep` takes. They go into no reply,
/// so no viewer's access applies.
pub(super) fn for_change(walk: Walk<impl Iterator<Item = Doc>>, n: usize, keep: impl Fn(&Doc) -> bool) -> Vec<Doc> {
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let (rows, _) = walk.visible_page(&anyone, &|_: &Viewer, d: &Doc| keep(d), n);
    rows.into_iter().map(Visible::into_inner).collect()
}

fn nobody() -> Visible<Value> {
    Visible::empty().map(|_: Value| json!([]))
}

/// A member's user row, for their picture and email.
fn user_of(r: &Read, m: &Doc) -> AppResult<Option<Doc>> {
    match set(m, "userId") {
        Some(u) => Ok(r.get(Table::Users, u)?),
        None => Ok(None),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
}

/// `{ workspaceId: v.id('workspaces') }`.
pub(super) fn workspace_args(a: Value) -> AppResult<String> {
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    Ok(workspace_id)
}

/// Whether a member may read what agents say they are doing. It can name work anywhere in the
/// workspace, so it takes agents access workspace-wide, and guests never see it.
// TS: hub/convex/members.ts:25
fn sees_agent_work(ctx: &Ctx, r: &Read, me: &Doc) -> AppResult<bool> {
    Ok(role(me) != "guest" && perms_for(ctx, r, me, None)?.agents >= Level::View)
}

/// What a guest is told of a member: who it is, never how an agent is set up. An agent's standing
/// instructions can name other projects, repos and people, and its device key and host say where it
/// runs (KOB-65).
// TS: hub/convex/members.ts:32
fn shown_to(me: &Doc, mut m: Doc) -> Doc {
    if role(me) != "guest" {
        return m;
    }
    if let Some(agent) = m.get("agent").filter(|a| truthy(Some(a))).and_then(Value::as_object) {
        let kept: Doc = agent
            .iter()
            .filter(|(k, _)| matches!(k.as_str(), "runtime" | "createdBy"))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        m.insert("agent".into(), Value::Object(kept));
    }
    m
}

/// Everyone in the workspace, people and agents. Grants only for admins.
// TS: hub/convex/members.ts:39
pub fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(nobody()) };
    let admin = is_admin(me.get());
    let sees = directory_of(ctx, r, me.get())?;
    // TS: hub/convex/members.ts:47
    let work = sees_agent_work(ctx, r, me.get())?;
    let mut out = Vec::new();
    for kind in ["human", "agent"] {
        // Members this caller may not see are passed over without using up the 500.
        let seen = |m: &Doc| sees.as_ref().map_or(Ok(true), |d| d.sees(ctx, r, m));
        let (rows, _) = ask_page(current_members(r, &workspace_id, kind, false)?, &viewer, seen, LISTED)?;
        for m in rows {
            let user = user_of(r, m.get())?;
            // TS: hub/convex/members.ts:54-57
            let status = if kind == "agent" {
                unique(r, Table::AgentStatus, &[("memberId", json!(id(m.get())))])?
            } else {
                None
            };
            let avatar = user.as_ref().and_then(|u| u.get("avatarUrl").cloned());
            let email = if admin { user.as_ref().and_then(|u| u.get("email").cloned()) } else { None };
            let grants = if admin {
                let range = Index::get(Table::Grants, "by_memberId_and_projectId")?.eq("memberId", id(m.get()));
                ask_page(r.walk(&range, Order::Asc, None)?, &viewer, |_: &Doc| Ok(true), GRANTS_SHOWN)?.0
            } else {
                Vec::new()
            };
            let grants: Vec<Visible<Value>> = grants
                .into_iter()
                .map(|g| {
                    g.map(|g| {
                        let mut o = json!({ "_id": g["_id"], "perms": g["perms"] });
                        if let Some(p) = g.get("projectId") {
                            o["projectId"] = p.clone();
                        }
                        o
                    })
                })
                .collect();
            // For owners and admins: an agent on a workspace API key reaches what its key allows, never its
            // grants (KOB-144).
            let key = if admin && kind == "agent" { workspace_key_of(r, m.get())? } else { None };
            let scope = key.and_then(|k| k.get("scope").cloned());
            let shown = |m: Doc| shown_to(me.get(), m);
            out.push(m.zip(Visible::from_rows(grants).flatten()).map(|(m, grants)| {
                let mut o = json!({ "grants": grants, "member": Value::Object(shown(m)) });
                if let Some(a) = avatar {
                    o["avatarUrl"] = a;
                }
                if let Some(e) = email {
                    o["email"] = e;
                }
                // TS: hub/convex/members.ts:69-70
                if let Some(mut status) = status {
                    if !work {
                        status.insert("doing".into(), json!(""));
                        status.remove("device");
                    }
                    o["status"] = Value::Object(status);
                }
                if let Some(s) = scope {
                    o["workspaceKey"] = s;
                }
                o
            }));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// Just enough to @mention someone: no grants and no agent status, so it does not re-run on
/// heartbeats.
// TS: hub/convex/members.ts:80
pub fn mentionable(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(nobody()) };
    // A guest sees only the people and agents of their projects (lib/directory.ts).
    let sees = directory_of(ctx, r, me.get())?;
    let mut out = Vec::new();
    for kind in ["human", "agent"] {
        // Members this caller may not see are passed over without using up the 500.
        let seen = |m: &Doc| sees.as_ref().map_or(Ok(true), |d| d.sees(ctx, r, m));
        let (rows, _) = ask_page(current_members(r, &workspace_id, kind, false)?, &viewer, seen, LISTED)?;
        for m in rows {
            let avatar = user_of(r, m.get())?.and_then(|u| u.get("avatarUrl").cloned());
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

/// Everyone who can reach a project, for its People panel: the members whose effective access there
/// is more than nothing. Anyone who can see the project sees who else is in it; what each of them
/// may do is for admins only, as in `list`.
// TS: hub/convex/members.ts:105
pub fn of_project(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ProjectArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some(project) = r.get(Table::Projects, &project_id)? else { return Ok(nobody()) };
    let workspace_id = str_of(&project, "workspaceId");
    let Some((viewer, me)) = seen_member(ctx, r, workspace_id)? else { return Ok(nobody()) };
    let mine = visible_project_ids(ctx, r, me.get())?;
    if !mine.has(&project_id) {
        return Ok(nobody());
    }
    let admin = is_admin(me.get());
    // A guest who still holds workspace-wide access sees as a member would (directoryOf).
    let guest = role(me.get()) == "guest" && mine != Projects::All;
    // TS: hub/convex/members.ts:132
    let work = sees_agent_work(ctx, r, me.get())?;
    let mut out = Vec::new();
    for kind in ["human", "agent"] {
        let perms_of: RefCell<HashMap<String, Perms>> = RefCell::default();
        // Members with no access here are passed over without using up the 500.
        let reaches = |m: &Doc| -> AppResult<bool> {
            // A guest is shown only the agents let into this project by name (lib/directory.ts).
            if guest && kind == "agent" && !agent_in_project(ctx, r, m, &project_id)? {
                return Ok(false);
            }
            let perms = perms_for(ctx, r, m, Some(&project_id))?;
            perms_of.borrow_mut().insert(id(m).to_owned(), perms);
            Ok(perms.any())
        };
        let (rows, _) = ask_page(current_members(r, workspace_id, kind, false)?, &viewer, reaches, LISTED)?;
        let perms_of = perms_of.into_inner();
        for m in rows {
            let member_id = id(m.get());
            let scoped = unique(r, Table::Grants, &[("memberId", json!(member_id)), ("projectId", json!(project_id))])?;
            let wide = unique(r, Table::Grants, &[("memberId", json!(member_id)), ("projectId", Value::Null)])?;
            let wide_open = match &wide {
                Some(w) => Perms::of(&w["perms"])?.any(),
                None => false,
            };
            let via = if is_admin(m.get()) {
                "admin"
            } else if scoped.is_some() && !wide_open {
                "project"
            } else {
                "workspace"
            };
            let avatar = user_of(r, m.get())?.and_then(|u| u.get("avatarUrl").cloned());
            // TS: hub/convex/members.ts:157-163
            let mut status = None;
            if kind == "agent" {
                for id in [Some(member_id), agent_field(m.get(), "hostId")].into_iter().flatten() {
                    if status.is_none() {
                        status = unique(r, Table::AgentStatus, &[("memberId", json!(id))])?;
                    }
                }
            }
            let perms = if admin { perms_of.get(member_id).copied() } else { None };
            out.push(m.map(|m| {
                let mut o = json!({ "id": m["_id"], "kind": kind, "name": m["name"], "role": m["role"], "via": via });
                if let Some(a) = avatar {
                    o["avatarUrl"] = a;
                }
                if let Some(p) = perms {
                    o["perms"] = json!(p);
                }
                // TS: hub/convex/members.ts:171-172
                if let Some(status) = status {
                    if work {
                        if let Some(doing) = status.get("doing") {
                            o["doing"] = doing.clone();
                        }
                    }
                    if let Some(last_seen) = status.get("lastSeen") {
                        o["lastSeen"] = last_seen.clone();
                    }
                }
                o
            }));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetRoleArgs {
    member_id: String,
    role: Role,
}

/// The member a change names, or "No such member".
fn target_of(w: &Write, member_id: &str) -> AppResult<Doc> {
    w.get(Table::Members, member_id)?.ok_or_else(|| not_found("No such member"))
}

// TS: hub/convex/members.ts:180
pub fn set_role(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    set_role_rpc(ctx, w, a, false)
}

pub(crate) fn validate_member_role(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    set_role_rpc(ctx, w, a, true)
}

fn set_role_rpc(ctx: &Ctx, w: &Write, a: Value, signed_trial: bool) -> AppResult<Value> {
    let SetRoleArgs { member_id, role: to } = args(a)?;
    id_arg(&member_id, Table::Members, "memberId")?;
    let target = target_of(w, &member_id)?;
    let me = require_member(ctx, w, str_of(&target, "workspaceId"))?;
    if signed_trial {
        apply_role_for(ctx, w, &me, &target, to)?;
    } else {
        set_role_for(ctx, w, &me, &target, to)?;
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetAccessArgs {
    member_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    #[serde(deserialize_with = "required")]
    perms: Option<PermsArg>,
}

/// Set what a member can do in one room (no project: the whole workspace).
// TS: hub/convex/members.ts:192
pub fn set_access(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    set_access_rpc(ctx, w, a, false)
}

pub(crate) fn validate_member_access(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    set_access_rpc(ctx, w, a, true)
}

fn set_access_rpc(ctx: &Ctx, w: &Write, a: Value, signed_trial: bool) -> AppResult<Value> {
    let SetAccessArgs { member_id, project_id, perms } = args(a)?;
    id_arg(&member_id, Table::Members, "memberId")?;
    if let Some(p) = &project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    let target = target_of(w, &member_id)?;
    let me = require_member(ctx, w, str_of(&target, "workspaceId"))?;
    if signed_trial {
        apply_access_for(ctx, w, &me, &target, project_id.as_deref(), perms.map(Perms::from))?;
    } else {
        set_access_for(ctx, w, &me, &target, project_id.as_deref(), perms.map(Perms::from))?;
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MemberArgs {
    member_id: String,
}

// TS: hub/convex/members.ts:203
pub fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let MemberArgs { member_id } = args(a)?;
    id_arg(&member_id, Table::Members, "memberId")?;
    let target = target_of(w, &member_id)?;
    let me = require_member(ctx, w, str_of(&target, "workspaceId"))?;
    remove_member_for(ctx, w, &me, &target)?;
    Ok(Value::Null)
}

pub(crate) fn validate_member_remove(ctx: &Ctx, r: &Read, a: Value) -> AppResult<Doc> {
    let MemberArgs { member_id } = args(a)?;
    id_arg(&member_id, Table::Members, "memberId")?;
    let target = r.get(Table::Members, &member_id)?.ok_or_else(|| not_found("No such member"))?;
    let me = require_member(ctx, r, str_of(&target, "workspaceId"))?;
    validate_remove_member_for(ctx, r, &me, &target)?;
    Ok(target)
}

/// Does `act` to each id once (KOB-147). One refused is skipped in the refusal's own words, and the
/// rest still go; `act` may also give a reason of its own to skip one. Each refusal comes before its
/// writes, so a skipped one leaves nothing half done. What is not a refusal (a path not ported, a
/// fault) fails the whole change, as TS rethrows what is not a ConvexError.
// TS: hub/convex/lib/many.ts:15
fn each_once(ids: &[String], what: &str, mut act: impl FnMut(&str) -> AppResult<Option<String>>) -> AppResult<Value> {
    if ids.len() > MANY_MAX {
        return Err(bad(format!("ids: change at most {MANY_MAX} {what} at once, not {}", ids.len())));
    }
    let mut done = 0;
    let mut skipped = Vec::new();
    let mut seen = HashSet::new();
    for id in ids.iter().filter(|id| seen.insert(id.as_str())) {
        match act(id) {
            Ok(None) => done += 1,
            Ok(Some(reason)) => skipped.push(json!({ "id": id, "reason": reason })),
            Err(AppError::App { message, .. }) => skipped.push(json!({ "id": id, "reason": message })),
            Err(e) => return Err(e),
        }
    }
    Ok(json!({ "done": done, "skipped": skipped }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetRoleManyArgs {
    workspace_id: String,
    member_ids: Vec<String>,
    role: Role,
}

/// A member of this workspace a change to several names, unless it is gone.
fn current_target(w: &Read, member_id: &str, workspace_id: &str) -> AppResult<Option<Doc>> {
    Ok(w.get(Table::Members, member_id)?.filter(|t| str_of(t, "workspaceId") == workspace_id && !removed(t)))
}

/// Change several people's or agents' role at once (KOB-147). Each is checked as one change is; one
/// refused is skipped, saying why, and the rest still change.
// TS: hub/convex/members.ts:216
pub fn set_role_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    role_batch(ctx, w, a, |me, target, to| set_role_for(ctx, w, me, target, to))
}

pub(crate) fn validate_role_batch<T>(
    ctx: &Ctx,
    w: &Write,
    a: Value,
    mut select: impl FnMut(&Doc, krnl_identity::Role) -> AppResult<T>,
) -> AppResult<(Value, Vec<T>)> {
    let mut changes = Vec::new();
    let reply = role_batch(ctx, w, a, |me, target, to| {
        let planned = select(target, to.signed())?;
        apply_role_for(ctx, w, me, target, to)?;
        changes.push(planned);
        Ok(())
    })?;
    Ok((reply, changes))
}

fn role_batch(
    ctx: &Ctx,
    w: &Write,
    a: Value,
    mut change: impl FnMut(&Doc, &Doc, Role) -> AppResult<()>,
) -> AppResult<Value> {
    let SetRoleManyArgs { workspace_id, member_ids, role: to } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for m in &member_ids {
        id_arg(m, Table::Members, "memberIds")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    if !is_admin(&me) {
        return Err(forbidden("Only an owner or admin can change roles"));
    }
    each_once(&member_ids, "members", |member_id| {
        let Some(target) = current_target(w, member_id, &workspace_id)? else { return Ok(Some("gone".into())) };
        if id(&target) == id(&me) {
            return Ok(Some("that’s you".into()));
        }
        if role(&target) == to.name() {
            return Ok(Some(format!("already {}", to.name())));
        }
        change(&me, &target, to)?;
        Ok(None)
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoveManyArgs {
    workspace_id: String,
    member_ids: Vec<String>,
}

/// Remove several people or agents at once (KOB-147), as one removal does each. You are skipped:
/// leaving has its own place, which checks you are not the last owner.
// TS: hub/convex/members.ts:234
pub fn remove_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    removal_batch(ctx, w, a, |me, target| remove_member_for(ctx, w, me, target))
}

pub(crate) fn validate_removal_batch(
    ctx: &Ctx,
    r: &Read,
    args: Value,
    select: impl FnMut(&Doc) -> AppResult<()>,
) -> AppResult<Value> {
    let mut select = select;
    removal_batch(ctx, r, args, |me, target| {
        validate_remove_member_for(ctx, r, me, target)?;
        select(target)
    })
}

fn removal_batch(
    ctx: &Ctx,
    w: &Read,
    a: Value,
    mut remove: impl FnMut(&Doc, &Doc) -> AppResult<()>,
) -> AppResult<Value> {
    let RemoveManyArgs { workspace_id, member_ids } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    for m in &member_ids {
        id_arg(m, Table::Members, "memberIds")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    if !is_admin(&me) {
        return Err(forbidden("Only an owner or admin can remove people"));
    }
    each_once(&member_ids, "members", |member_id| {
        let Some(target) = current_target(w, member_id, &workspace_id)? else { return Ok(Some("gone".into())) };
        if id(&target) == id(&me) {
            return Ok(Some("that’s you: leave in General instead".into()));
        }
        remove(&me, &target)?;
        Ok(None)
    })
}

/* Roles, access and removal, for the browser and for agents over the API (KOB-141). These are an
owner's or admin's decisions: an agent makes them as its device's owner, never in a run
(decider_for), and never about itself or that owner, so it cannot raise its own reach or take its
owner's away. */

// TS: hub/convex/members.ts:254
fn decider_over(ctx: &Ctx, r: &Read, me: &Doc, target: &Doc, refused: &str) -> AppResult<Doc> {
    let decider = decider_for(ctx, r, me, Decision::Decide)?;
    if !is_admin(&decider) {
        return Err(forbidden(refused));
    }
    if kind(me) != "human" && (id(target) == id(me) || id(target) == id(&decider)) {
        return Err(forbidden(NOT_SELF));
    }
    Ok(decider)
}

// TS: hub/convex/members.ts:261
pub(crate) fn set_role_for(ctx: &Ctx, w: &Write, me: &Doc, target: &Doc, to: Role) -> AppResult<()> {
    require_signed_change(w, target, "Changing a shared role requires a signed membership change")?;
    apply_role_for(ctx, w, me, target, to)
}

pub(super) fn apply_role_for(ctx: &Ctx, w: &Write, me: &Doc, target: &Doc, to: Role) -> AppResult<()> {
    let decider = decider_over(ctx, w, me, target, "Only an owner or admin can change roles")?;
    if (to == Role::Owner || role(target) == "owner") && role(&decider) != "owner" {
        return Err(forbidden("Only an owner can make or unmake owners"));
    }
    if kind(target) == "agent" && matches!(to, Role::Owner | Role::Admin) {
        return Err(bad("Agents get access per room, not an admin role"));
    }
    if role(target) == "owner" && to != Role::Owner {
        assert_another_owner(w, target)?;
    }
    w.patch(Table::Members, id(target), fields(json!({ "role": to.name() })))?;
    Ok(())
}

// TS: hub/convex/members.ts:269
pub(crate) fn set_access_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    target: &Doc,
    project_id: Option<&str>,
    perms: Option<Perms>,
) -> AppResult<()> {
    require_signed_change(w, target, "Changing shared access requires signed scope grants")?;
    apply_access_for(ctx, w, me, target, project_id, perms)
}

pub(super) fn apply_access_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    target: &Doc,
    project_id: Option<&str>,
    perms: Option<Perms>,
) -> AppResult<()> {
    decider_over(ctx, w, me, target, "Only an owner or admin can change access")?;
    let project = project_id.map_or(Value::Null, |p| json!(p));
    let grant = unique(w, Table::Grants, &[("memberId", json!(id(target))), ("projectId", project.clone())])?;
    match (perms, grant) {
        (None, Some(g)) => {
            w.delete(Table::Grants, id(&g))?;
        }
        (None, None) => {}
        (Some(p), Some(g)) => {
            w.patch(Table::Grants, id(&g), fields(json!({ "perms": p })))?;
        }
        (Some(p), None) => {
            let mut g = fields(json!({ "workspaceId": target["workspaceId"], "memberId": id(target), "perms": p }));
            if !project.is_null() {
                g.insert("projectId".into(), project);
            }
            w.insert(Table::Grants, g)?;
        }
    }
    Ok(())
}

/// Remove someone, or leave as a person removing themselves.
// TS: hub/convex/members.ts:285
pub(crate) fn remove_member_for(ctx: &Ctx, w: &Write, me: &Doc, target: &Doc) -> AppResult<()> {
    validate_remove_member_for(ctx, w, me, target)?;
    end_membership(w, target, MembershipEnd::Standalone(ctx))
}

pub(super) fn validate_remove_member_for(ctx: &Ctx, r: &Read, me: &Doc, target: &Doc) -> AppResult<()> {
    let own = id(me) == id(target) && kind(me) == "human";
    let decider =
        if own { me.clone() } else { decider_over(ctx, r, me, target, "Only an owner or admin can remove people")? };
    if role(target) == "owner" {
        if !own && role(&decider) != "owner" {
            return Err(forbidden("Only an owner can remove an owner"));
        }
        assert_another_owner(r, target)?;
    }
    Ok(())
}

/// Leave a workspace. A sole owner cannot: they make someone else an owner first.
// TS: hub/convex/members.ts:296
pub fn leave(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let me = validate_leave(ctx, w, a)?;
    end_membership(w, &me, MembershipEnd::Standalone(ctx))?;
    Ok(Value::Null)
}

pub(crate) fn validate_leave(ctx: &Ctx, r: &Read, a: Value) -> AppResult<Doc> {
    let workspace_id = workspace_args(a)?;
    let me = require_member(ctx, r, &workspace_id)?;
    if kind(&me) != "human" {
        return Err(forbidden("Only a person can leave a workspace"));
    }
    if role(&me) == "owner" {
        assert_another_owner(r, &me)?;
    }
    Ok(me)
}

/// Merge a name a session made up into its device agent (KOB-13). The name stays on what it wrote;
/// its open issues and the named agents it hosts move to the device agent; and a call under it
/// speaks as the device agent from now on (agentApi.ts, agentOnKey). With `dry_run`, it only counts.
/// Returns how many open issues and named agents move.
// TS: hub/convex/members.ts:325
fn merge_agent(w: &Write, from: &Doc, into: &Doc, dry_run: bool) -> AppResult<(usize, usize)> {
    if kind(from) != "agent" || kind(into) != "agent" {
        return Err(bad("Only agents are merged"));
    }
    if id(from) == id(into) || str_of(from, "workspaceId") != str_of(into, "workspaceId") {
        return Err(bad("Merge an agent into another agent of its workspace"));
    }
    let key = agent_field(from, "keyId").filter(|k| Some(*k) == agent_field(into, "keyId"));
    let Some(key) = key else {
        return Err(bad(format!("{} and {} are not on the same key", str_of(from, "name"), str_of(into, "name"))));
    };
    if removed(into) || truthy(into.get("mergedInto")) {
        return Err(bad(format!("{} is not a current agent", str_of(into, "name"))));
    }
    let counts = move_agent_items(w, from, id(into), Some(key), dry_run)?;
    if !dry_run {
        w.patch(Table::Members, id(from), fields(json!({ "mergedInto": id(into) })))?;
        end_membership(w, from, MembershipEnd::MergedAgent)?;
    }
    Ok(counts)
}

fn move_agent_items(w: &Write, from: &Doc, into: &str, key: Option<&str>, dry_run: bool) -> AppResult<(usize, usize)> {
    let workspace_id = str_of(from, "workspaceId");
    let assigned = Index::get(Table::Issues, "by_workspaceId_and_assigneeId")?
        .eq("workspaceId", workspace_id)
        .eq("assigneeId", id(from));
    let issues =
        for_change(w.walk(&assigned, Order::Asc, None)?, 500, |i| !matches!(str_of(i, "status"), "done" | "canceled"));
    let named = if let Some(key) = key {
        for_change(key_agents(w, key, workspace_id)?, 200, |m| agent_field(m, "hostId") == Some(id(from)))
    } else {
        Vec::new()
    };
    if !dry_run {
        for issue in &issues {
            w.patch(Table::Issues, id(issue), fields(json!({ "assigneeId": into, "claim": null })))?;
        }
        for member in &named {
            let mut agent = member["agent"].clone();
            agent["hostId"] = json!(into);
            w.patch(Table::Members, id(member), fields(json!({ "agent": agent })))?;
        }
    }
    Ok((issues.len(), named.len()))
}

pub(crate) fn prepare_signed_agent_merge(
    w: &Write,
    workspace: &str,
    into: &str,
    from: &[String],
    dry_run: bool,
) -> AppResult<(String, Vec<String>, Value)> {
    let mut sources = Vec::new();
    let (target, reply) = merge_name_batch(w, workspace, into, from, dry_run, |member, target| {
        let counts = merge_agent(w, member, target, true)?;
        sources.push(id(member).to_owned());
        Ok(counts)
    })?;
    Ok((target, sources, reply))
}

pub(crate) fn project_signed_agent_alias(w: &Write, workspace: &str, source: &str, into: &str) -> AppResult<()> {
    if let Some(member) = w
        .get(Table::Members, source)?
        .filter(|member| str_of(member, "workspaceId") == workspace && kind(member) == "agent")
    {
        move_agent_items(w, &member, into, agent_field(&member, "keyId"), false)?;
        if member.get("mergedInto").and_then(Value::as_str) != Some(into) {
            w.patch(Table::Members, source, fields(json!({"mergedInto":into})))?;
        }
    }
    Ok(())
}

/// The approved merge of made-up names (KOB-13), run by scripts/merge-agent-names.ts as an internal
/// mutation, so it has no `/api/rpc` entry. A name already merged, or not found, is reported and
/// skipped, so a second run changes nothing.
// TS: hub/convex/members.ts:347
#[allow(
    dead_code,
    reason = "an internal mutation: scripts call it, the UI never does, and the core has no script runner yet"
)]
pub(crate) fn merge_agents(
    w: &Write,
    workspace_id: &str,
    into: &str,
    from: &[String],
    dry_run: bool,
) -> AppResult<Value> {
    merge_name_batch(w, workspace_id, into, from, dry_run, |member, target| merge_agent(w, member, target, dry_run))
        .map(|(_, result)| result)
}

fn merge_name_batch(
    w: &Write,
    workspace: &str,
    into: &str,
    from: &[String],
    dry_run: bool,
    mut merge: impl FnMut(&Doc, &Doc) -> AppResult<(usize, usize)>,
) -> AppResult<(String, Value)> {
    let named = |name: &str| w.first(Table::Members, &[("workspaceId", json!(workspace)), ("name", json!(name))]);
    let target = named(into)?.ok_or_else(|| not_found(format!("No agent {into} here")))?;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for name in from {
        match named(name)? {
            Some(member) if !truthy(member.get("mergedInto")) && (dry_run || seen.insert(id(&member).to_owned())) => {
                let (issues, moved) = merge(&member, &target)?;
                out.push(json!({ "name": name, "merged": !dry_run, "issues": issues, "named": moved }));
            }
            row => {
                let note = if row.is_some() { "already merged" } else { "not found" };
                out.push(json!({ "name": name, "merged": false, "issues": 0, "named": 0, "note": note }));
            }
        }
    }
    Ok((id(&target).to_owned(), Value::Array(out)))
}

#[derive(Clone, Copy)]
enum MembershipEnd<'a> {
    Standalone(&'a Ctx<'a>),
    MergedAgent,
    Signed(u64),
}

/// Project an accepted membership removal. The signed entry supplies the same time on each core.
pub(crate) fn project_signed_removal(w: &Write, member: &Doc, at_ms: u64) -> AppResult<()> {
    end_membership(w, member, MembershipEnd::Signed(at_ms))
}

/// Someone stops being a member, by leaving or by being removed. The member row stays, marked, so
/// what they wrote stays under their name. For a person, everything that acted for them is revoked,
/// not just refused while they are out, so a person let back in with a room code comes back to none
/// of it: the device keys they made, with the agents on them and the runs waiting there; codes for
/// connecting a device that were not used, and the room codes they made; their MCP connections and
/// dev mode sign-ins; and runs they asked for that have not started.
// TS: hub/convex/members.ts:367
fn end_membership(w: &Write, m: &Doc, end: MembershipEnd<'_>) -> AppResult<()> {
    if !matches!(end, MembershipEnd::Signed(_)) && super::doc_content::shared_workspace(w, str_of(m, "workspaceId"))? {
        return Err(AppError::app("unavailable", "Removing a shared member requires signed stream cuts"));
    }
    let member_id = id(m);
    if !removed(m) {
        w.patch(Table::Members, member_id, fields(json!({ "removed": true })))?;
    }
    clear_grants(w, member_id)?;
    let now = match end {
        MembershipEnd::Signed(at_ms) => js_number(at_ms as f64),
        _ => js_number(now_ms()),
    };
    if let MembershipEnd::Signed(_) = end {
        finish_signed_runs(
            w,
            str_of(m, "workspaceId"),
            |run| {
                ["requestedBy", "starterId", "requesterOwnerId", "agentId"]
                    .iter()
                    .any(|field| set(run, field) == Some(member_id))
                    || run
                        .get("accountableStarterIds")
                        .and_then(Value::as_array)
                        .is_some_and(|starters| starters.iter().any(|id| id.as_str() == Some(member_id)))
            },
            &now,
            "Ended: a member responsible for this run was removed.",
        )?;
    }
    if kind(m) != "human" {
        return fail_asked(w, m, now);
    }
    let workspace_id = str_of(m, "workspaceId");
    retire_member_keys(w, m, end, &now)?;
    // TS: hub/convex/members.ts:393 deletes the codes for connecting a device they made and never used.
    let pairings = Index::get(Table::Pairings, "by_workspaceId")?.eq("workspaceId", workspace_id);
    loop {
        let unused = |p: &Doc| set(p, "createdBy") == Some(member_id) && p.get("keyId").is_none();
        let made = for_change(w.walk(&pairings, Order::Asc, None)?, 200, unused);
        if made.is_empty() {
            break;
        }
        for p in &made {
            w.delete(Table::Pairings, id(p))?;
        }
    }
    let codes = Index::get(Table::RoomCodes, "by_workspaceId")?.eq("workspaceId", workspace_id);
    loop {
        let theirs = |c: &Doc| set(c, "createdBy") == Some(member_id) && c.get("revoked") == Some(&Value::Bool(false));
        let made = for_change(w.walk(&codes, Order::Asc, None)?, 200, theirs);
        if made.is_empty() {
            break;
        }
        for c in &made {
            w.patch(Table::RoomCodes, id(c), fields(json!({ "revoked": true })))?;
        }
    }
    revoke_connections(w, m, &now)?;
    fail_asked(w, m, now)
}

fn revoke_connections(w: &Write, m: &Doc, now: &Value) -> AppResult<()> {
    let member_id = id(m);
    // TS: hub/convex/members.ts:411-420. Explicit null is defined, so only an absent revokedAt is live here.
    if let Some(user_id) = set(m, "userId") {
        let grants = Index::get(Table::McpGrants, "by_userId")?.eq("userId", user_id);
        loop {
            let theirs = |g: &Doc| set(g, "memberId") == Some(member_id) && !g.contains_key("revokedAt");
            let live = for_change(w.walk(&grants, Order::Asc, None)?, 200, theirs);
            if live.is_empty() {
                break;
            }
            for g in &live {
                w.patch(Table::McpGrants, id(g), fields(json!({ "revokedAt": now })))?;
            }
        }
    }
    // TS: hub/convex/members.ts:421 their dev mode sign-ins.
    let connections = Index::get(Table::SiteConnections, "by_memberId")?.eq("memberId", member_id);
    loop {
        let sign_ins = for_change(w.walk(&connections, Order::Asc, None)?, 200, |c| !c.contains_key("revokedAt"));
        if sign_ins.is_empty() {
            break;
        }
        for c in sign_ins {
            w.patch(Table::SiteConnections, id(&c), fields(json!({ "revokedAt": now })))?;
        }
    }
    Ok(())
}

/// The SQL store is device-local for credentials. Only the revoked sync device
/// applies this device-only teardown; the membership itself remains live elsewhere.
pub(crate) fn project_signed_device_revocation(w: &Write, member: &Doc, at_ms: u64) -> AppResult<()> {
    let now = js_number(at_ms as f64);
    retire_member_keys(w, member, MembershipEnd::Signed(at_ms), &now)?;
    revoke_connections(w, member, &now)
}

fn retire_member_keys(w: &Write, m: &Doc, end: MembershipEnd<'_>, now: &Value) -> AppResult<()> {
    let member_id = id(m);
    let workspace_id = str_of(m, "workspaceId");
    // Each loop takes a batch, and changes every row in it so that the next read no longer finds it.
    loop {
        let theirs = |k: &Doc| set(k, "createdBy") == Some(member_id) && k.get("revoked") != Some(&Value::Bool(true));
        let keys =
            for_change(w.scan(Table::ApiKeys, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?, 100, theirs);
        if keys.is_empty() {
            break;
        }
        for key in &keys {
            loop {
                let agents = for_change(key_agents(w, id(key), workspace_id)?, 200, |_| true);
                if agents.is_empty() {
                    break;
                }
                for agent in &agents {
                    end_membership(w, agent, end)?;
                }
            }
            match end {
                MembershipEnd::Standalone(ctx) => disconnect_key(ctx, w, key)?,
                MembershipEnd::Signed(_) => {
                    w.patch(Table::ApiKeys, id(key), fields(json!({ "revoked": true })))?;
                    finish_signed_runs(
                        w,
                        workspace_id,
                        |run| ["deviceKeyId", "requesterKeyId"].iter().any(|field| set(run, field) == Some(id(key))),
                        now,
                        "Ended: its device key was revoked.",
                    )?;
                }
                MembershipEnd::MergedAgent => unreachable!("agent merge ends only an agent's membership"),
            }
        }
    }
    Ok(())
}

fn require_signed_change(w: &Write, target: &Doc, message: &'static str) -> AppResult<()> {
    if kind(target) == "human" && super::doc_content::shared_workspace(w, str_of(target, "workspaceId"))? {
        return Err(AppError::app("unavailable", message));
    }
    Ok(())
}

pub(crate) fn project_signed_agent_retirement(w: &Write, workspace: &str, agent: &str, at_ms: u64) -> AppResult<()> {
    if let Some(member) = w
        .get(Table::Members, agent)?
        .filter(|member| str_of(member, "workspaceId") == workspace && kind(member) == "agent")
    {
        end_membership(w, &member, MembershipEnd::Signed(at_ms))?;
    }
    finish_signed_runs(
        w,
        workspace,
        |run| set(run, "agentId") == Some(agent),
        &js_number(at_ms as f64),
        "Ended: its agent was removed.",
    )
}

fn finish_signed_runs(
    w: &Write,
    workspace: &str,
    affected: impl Fn(&Doc) -> bool,
    at: &Value,
    reason: &str,
) -> AppResult<()> {
    for status in ["queued", "running"] {
        loop {
            let runs =
                w.scan(Table::Runs, &[("workspaceId", json!(workspace)), ("status", json!(status))], Order::Asc, None)?;
            let batch = for_change(runs, 200, &affected);
            if batch.is_empty() {
                break;
            }
            for run in batch {
                let patch = fields(json!({
                    "status": "failed", "endedAt": at, "tail": reason,
                    "tokenHash": null, "releaseHash": null, "claimNonceHash": null,
                }));
                w.conn()
                    .execute(
                        "insert or ignore into meta (key, value) values (?1, ?2)",
                        (run_retirement_key(id(&run)), serde_json::to_string(&patch).map_err(anyhow::Error::from)?),
                    )
                    .map_err(anyhow::Error::from)?;
                w.patch(Table::Runs, id(&run), patch)?;
            }
        }
    }
    Ok(())
}

fn run_retirement_key(run: &str) -> String {
    format!("sync:retired-run/2/{run}")
}

pub(crate) fn project_retired_run(w: &Write, run: &Doc) -> anyhow::Result<()> {
    use krnl_store::rusqlite::OptionalExtension;

    if !matches!(str_of(run, "status"), "queued" | "running") {
        return Ok(());
    }
    let patch: Option<String> = w
        .conn()
        .query_row("select value from meta where key = ?1", [run_retirement_key(id(run))], |row| row.get(0))
        .optional()?;
    if let Some(patch) = patch {
        w.patch(Table::Runs, id(run), serde_json::from_str(&patch)?)?;
    }
    Ok(())
}

/// Fails queued runs the departing member requested or started. TS: hub/convex/members.ts:434
fn fail_asked(w: &Write, m: &Doc, now: Value) -> AppResult<()> {
    let (member_id, workspace_id) = (id(m), str_of(m, "workspaceId"));
    loop {
        let queued = w.scan(
            Table::Runs,
            &[("workspaceId", json!(workspace_id)), ("status", json!("queued"))],
            Order::Asc,
            None,
        )?;
        let asked = for_change(queued, 200, |run| {
            set(run, "requestedBy") == Some(member_id) || set(run, "starterId") == Some(member_id)
        });
        if asked.is_empty() {
            break;
        }
        // Whoever asked is the one leaving, so there is nobody to tell.
        for run in &asked {
            w.patch(Table::Runs, id(run), fields(json!({ "status": "failed", "endedAt": now, "tail": ASKER_LEFT })))?;
        }
    }
    Ok(())
}

/// Shown on retained authored content after its author's account is deleted.
// TS: hub/convex/members.ts:448
pub(crate) const DELETED_USER: &str = "Deleted user";

/// End the membership before removing its account link. Authored content keeps this member ID.
// TS: hub/convex/members.ts:452-455
pub(crate) fn end_for_deleted_account(ctx: &Ctx, w: &Write, m: &Doc) -> AppResult<()> {
    end_membership(w, m, MembershipEnd::Standalone(ctx))?;
    redact_removed_account(w, id(m))
}

pub(crate) fn redact_removed_account(w: &Write, member: &str) -> AppResult<()> {
    w.patch(Table::Members, member, fields(json!({ "name": DELETED_USER, "userId": null })))?;
    Ok(())
}

/// Refuses a change that would leave the workspace with no owner.
// TS: hub/convex/members.ts:457
fn assert_another_owner(r: &Read, target: &Doc) -> AppResult<()> {
    let people = r.scan(
        Table::Members,
        &[("workspaceId", target["workspaceId"].clone()), ("kind", json!("human"))],
        Order::Asc,
        None,
    )?;
    let humans = for_change(people, 500, |_| true);
    if !humans.iter().any(|m| id(m) != id(target) && role(m) == "owner" && !removed(m)) {
        return Err(bad("A workspace needs at least one owner. Make someone else an owner first."));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::agent_api::tests::World;
    use crate::functions::world::person;
    use crate::Identity;
    use krnl_store::Store;

    fn join(w: &World, workspace: &str, name: &str, options: Value) -> Identity {
        let mut args = json!({ "workspaceId": workspace });
        args.as_object_mut().unwrap().extend(fields(options));
        let code = w.ui("rooms:createCode", args);
        let who = person(name);
        w.ui_as(&who, "users:ensure", json!({})).unwrap();
        w.ui_as(&who, "rooms:enter", json!({ "code": code["display"] })).unwrap();
        who
    }

    #[test]
    fn list_shows_an_agents_status_and_its_work_only_to_those_who_may_see_it() {
        let w = World::new("members-list-status");
        let s = w.studio("Studio");
        let project = w.project(&s, "Vale");
        let admin = join(&w, &s.ws, "admin", json!({ "role": "admin" }));
        let member = join(&w, &s.ws, "priya", json!({}));
        let mut no_agents = json!(Perms::ALL_EDIT);
        no_agents["agents"] = json!("none");
        w.set_access(&w.member(&s, "Priya"), None, no_agents);
        // Even project agents access does not let a member see work from anywhere in the workspace.
        w.set_access(&w.member(&s, "Priya"), Some(&project), json!(Perms::ALL_EDIT));
        // TS: hub/convex/collab.test.ts:84-101: a project guest with agents access still sees no work.
        let guest = join(&w, &s.ws, "client", json!({ "projectId": project, "perms": Perms::ALL_EDIT }));
        let teammate = join(&w, &s.ws, "sam", json!({}));
        w.set_access(&w.member(&s, "Sam"), None, json!(Perms::VIEW));
        let (_, key) = w.key(&s, "MacBook");
        w.ok(&key, "codex@mac", "runner_poll", json!({ "device": "mac", "agents": ["codex@mac"] }));
        w.ok(&key, "codex@mac", "checkin", json!({ "doing": "porting" }));
        let agent = w.member(&s, "codex@mac");
        w.set_access(&agent, Some(&project), json!(Perms::ALL_EDIT));
        let no_status = w.ui("agents:createAgent", json!({ "workspaceId": s.ws, "name": "Scout", "hostId": agent }));
        let status = Value::Object(w.first(Table::AgentStatus, &[("memberId", json!(agent))]).unwrap());
        assert_eq!(status["doing"], "porting");
        assert_eq!(status["device"], "mac");
        for (who, work) in [(&admin, true), (&member, false), (&guest, false), (&teammate, true)] {
            let listed = w.ui_as(who, "members:list", json!({ "workspaceId": s.ws })).unwrap();
            let rows = listed.as_array().unwrap();
            let got = &rows.iter().find(|r| r["member"]["_id"] == agent).unwrap()["status"];
            let mut expected = status.clone();
            if !work {
                expected["doing"] = json!("");
                expected.as_object_mut().unwrap().remove("device");
            }
            // The whole document, including its id, creation time and all other status fields.
            assert_eq!(got, &expected);
            assert!(rows.iter().filter(|r| r["member"]["kind"] == "human").all(|r| r.get("status").is_none()));
            if who.token_identifier != guest.token_identifier {
                let scout = rows.iter().find(|r| r["member"]["_id"] == no_status).unwrap();
                assert!(scout.get("status").is_none());
            }
        }
        // The guest role still hides work even if an old workspace-wide grant allows agents access.
        w.set_access(&w.member(&s, "Client"), None, json!(Perms::VIEW));
        let listed = w.ui_as(&guest, "members:list", json!({ "workspaceId": s.ws })).unwrap();
        let got = &listed.as_array().unwrap().iter().find(|r| r["member"]["_id"] == agent).unwrap()["status"];
        assert_eq!(got["doing"], "");
        assert!(got.get("device").is_none());
    }

    #[test]
    fn of_project_shows_what_an_agent_or_its_device_agent_last_said() {
        let w = World::new("members-project-status");
        let s = w.studio("Studio");
        let project = w.project(&s, "Vale");
        let admin = join(&w, &s.ws, "admin", json!({ "role": "admin" }));
        let member = join(&w, &s.ws, "priya", json!({}));
        let mut no_agents = json!(Perms::ALL_EDIT);
        no_agents["agents"] = json!("none");
        w.set_access(&w.member(&s, "Priya"), None, no_agents);
        w.set_access(&w.member(&s, "Priya"), Some(&project), json!(Perms::ALL_EDIT));
        let guest = join(&w, &s.ws, "client", json!({ "projectId": project, "perms": Perms::ALL_EDIT }));
        let (key_id, key) = w.key(&s, "MacBook");
        w.ok(&key, "codex@mac", "checkin", json!({ "doing": "hosting" }));
        let host = w.member(&s, "codex@mac");
        let own = w.ui("agents:createAgent", json!({ "workspaceId": s.ws, "name": "Own", "hostId": host }));
        let fallback = w.ui("agents:createAgent", json!({ "workspaceId": s.ws, "name": "Fallback", "hostId": host }));
        w.ok(&key, "Own", "checkin", json!({ "doing": "porting" }));
        // No host and no status, as opposed to a named agent that falls back to its host.
        let silent = w.put(
            Table::Members,
            json!({ "workspaceId": s.ws, "kind": "agent", "name": "Silent", "role": "member",
                    "agent": { "runtime": "local", "createdBy": s.owner, "keyId": key_id } }),
        );
        for agent in [host.as_str(), own.as_str().unwrap(), fallback.as_str().unwrap(), &silent] {
            w.set_access(agent, Some(&project), json!(Perms::ALL_EDIT));
        }
        let own_status = w.first(Table::AgentStatus, &[("memberId", own.clone())]).unwrap();
        let host_status = w.first(Table::AgentStatus, &[("memberId", json!(host))]).unwrap();
        assert!(w.first(Table::AgentStatus, &[("memberId", fallback.clone())]).is_none());
        for (who, work) in [(&admin, true), (&member, false), (&guest, false)] {
            let listed = w.ui_as(who, "members:ofProject", json!({ "projectId": project })).unwrap();
            let rows = listed.as_array().unwrap();
            assert!(rows.iter().any(|r| r["id"] == silent));
            for (agent, status) in [(&own, &own_status), (&fallback, &host_status)] {
                let got = rows.iter().find(|r| &r["id"] == agent).unwrap();
                assert_eq!(got["lastSeen"], status["lastSeen"]);
                if work {
                    assert_eq!(got["doing"], status["doing"]);
                } else {
                    assert!(got.get("doing").is_none());
                }
            }
            for got in rows.iter().filter(|r| r["kind"] == "human" || r["id"] == silent) {
                assert!(got.get("doing").is_none());
                assert!(got.get("lastSeen").is_none());
            }
        }
    }

    fn store(name: &str) -> Store {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("krnl-members-{}-{name}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Store::open(&dir.join("krnl.db"), &[6u8; 32]).unwrap()
    }

    fn put(s: &Store, table: Table, v: Value) -> String {
        s.write(|w| w.insert(table, fields(v))).unwrap()
    }

    fn row(s: &Store, table: Table, id: &str) -> Doc {
        s.read(|r| r.get(table, id)).unwrap().unwrap()
    }

    fn merge(s: &Store, ws: &str, into: &str, from: &[&str], dry_run: bool) -> AppResult<Value> {
        let from: Vec<String> = from.iter().map(|f| (*f).to_owned()).collect();
        s.write(|w| Ok(merge_agents(w, ws, into, &from, dry_run))).unwrap()
    }

    /// A made-up name's open issues and the agents it hosts move to its device agent, which it is
    /// merged into and then gone; a dry run only counts, and a second run changes nothing.
    #[test]
    fn made_up_names_merge_into_their_device_agent() {
        let s = store("merge");
        let ws = put(&s, Table::Workspaces, json!({ "name": "Studio", "color": "#000" }));
        let rohit =
            put(&s, Table::Members, json!({ "workspaceId": ws, "kind": "human", "name": "Rohit", "role": "owner" }));
        let key = put(
            &s,
            Table::ApiKeys,
            json!({ "workspaceId": ws, "label": "mac", "tokenHash": "h", "hint": "x", "perms": Perms::ALL_EDIT,
                    "createdBy": rohit, "revoked": false }),
        );
        let other_key = put(
            &s,
            Table::ApiKeys,
            json!({ "workspaceId": ws, "label": "rog", "tokenHash": "g", "hint": "y", "perms": Perms::ALL_EDIT,
                    "createdBy": rohit, "revoked": false }),
        );
        let agent = |name: &str, key: &str, host: Option<&str>| {
            let mut a = json!({ "runtime": "local", "createdBy": rohit, "keyId": key });
            if let Some(h) = host {
                a["hostId"] = json!(h);
            }
            put(
                &s,
                Table::Members,
                json!({ "workspaceId": ws, "kind": "agent", "name": name, "role": "member", "agent": a }),
            )
        };
        let device = agent("codex@mac", &key, None);
        let made_up = agent("codex-session-7", &key, None);
        let hosted = agent("reviewer", &key, Some(&made_up));
        agent("claude@rog", &other_key, None);
        put(&s, Table::Grants, json!({ "workspaceId": ws, "memberId": made_up, "perms": Perms::ALL_EDIT }));
        let project = put(&s, Table::Projects, json!({ "workspaceId": ws, "name": "Launch", "key": "LAU" }));
        let issue = |status: &str| {
            put(
                &s,
                Table::Issues,
                json!({ "workspaceId": ws, "projectId": project, "title": status, "status": status,
                        "assigneeId": made_up, "claim": { "by": made_up } }),
            )
        };
        let open = issue("todo");
        let closed = issue("done");

        let counted = merge(&s, &ws, "codex@mac", &["codex-session-7", "nobody"], true).unwrap();
        assert_eq!(
            counted,
            json!([
                { "issues": 1, "merged": false, "name": "codex-session-7", "named": 1 },
                { "issues": 0, "merged": false, "name": "nobody", "named": 0, "note": "not found" },
            ])
        );
        assert_eq!(row(&s, Table::Issues, &open)["assigneeId"], json!(made_up));

        let merged = merge(&s, &ws, "codex@mac", &["codex-session-7"], false).unwrap();
        assert_eq!(merged, json!([{ "issues": 1, "merged": true, "name": "codex-session-7", "named": 1 }]));
        let moved = row(&s, Table::Issues, &open);
        assert_eq!(moved["assigneeId"], json!(device));
        assert!(!moved.contains_key("claim"), "{moved:?}");
        assert_eq!(row(&s, Table::Issues, &closed)["assigneeId"], json!(made_up));
        assert_eq!(row(&s, Table::Members, &hosted)["agent"]["hostId"], json!(device));
        let gone = row(&s, Table::Members, &made_up);
        assert_eq!((&gone["mergedInto"], &gone["removed"]), (&json!(device), &json!(true)));
        let grants = s.read(|r| r.count(Table::Grants, &[("memberId", json!(made_up))])).unwrap();
        assert_eq!(grants, 0);

        let again = merge(&s, &ws, "codex@mac", &["codex-session-7"], false).unwrap();
        assert_eq!(
            again,
            json!([{ "issues": 0, "merged": false, "name": "codex-session-7", "named": 0, "note": "already merged" }])
        );
        let refused = |into: &str, from: &str| match merge(&s, &ws, into, &[from], false) {
            Err(AppError::App { code, message }) => (code, message),
            other => panic!("not refused: {other:?}"),
        };
        assert_eq!(refused("nobody", "reviewer"), ("not_found", "No agent nobody here".to_owned()));
        assert_eq!(
            refused("codex@mac", "claude@rog"),
            ("bad_request", "claude@rog and codex@mac are not on the same key".to_owned())
        );
        assert_eq!(
            refused("codex@mac", "codex@mac"),
            ("bad_request", "Merge an agent into another agent of its workspace".to_owned())
        );
        assert_eq!(refused("codex@mac", "Rohit"), ("bad_request", "Only agents are merged".to_owned()));
    }
}

#[cfg(test)]
mod deletion_tests;
