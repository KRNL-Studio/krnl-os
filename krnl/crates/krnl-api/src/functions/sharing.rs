//! Sharing one project with one person: who is in it and at what level, letting someone in by email
//! address, changing a level, stopping, and the project's link.
//!
//! A level is one word, `view`, `comment` or `edit`, for chat, issues, docs and boards together. The
//! finer settings (members:setAccess) still work, and a mixed set reads as `custom`. Agents have their
//! own setting: seeing them follows the project, and starting them is off until an owner or admin
//! turns it on.
//!
//! The grants here are the one record of what someone may do, on KRNL Cloud too. Cloud decides who may
//! sign in and how many guests there are, and never writes a level over one set here.

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::js::{js_number, js_trim, truthy};
use super::members::{bad, end_membership, for_change, forbidden};
use super::rooms::{insert_code, NewCode, DAY_MS};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access_changed, ask_page, assert_open, closing_at, current_members, granted_perms, is_admin, live_project,
    member_of, perms_for, require_member, seen_member, unique, visible_project_ids, Level, Perms,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("sharing:project", Run::Query(project)),
    ("sharing:share", Run::Mutation(share)),
    ("sharing:setLevel", Run::Mutation(set_level)),
    ("sharing:setProjects", Run::Mutation(set_projects)),
    ("sharing:stop", Run::Mutation(stop)),
    ("sharing:setLink", Run::Mutation(set_link)),
    ("sharing:cancelInvitation", Run::Mutation(cancel_invitation)),
    ("sharing:setMembersCanShare", Run::Mutation(set_members_can_share)),
];

/// People read for one project, as members:ofProject reads them.
const LISTED: usize = 500;
/// How long an invitation to one address stays open.
const INVITED_DAYS: f64 = 14.0;

const GUESTS_NEVER: &str = "Guests cannot share projects";
const ADMINS_ONLY: &str = "Only an owner or admin can share this project";
const NEEDS_EDIT: &str = "You can share only projects you can edit";
const START_ADMINS: &str = "Only an owner or admin can let someone start agents";
const NOT_IN: &str = "They are not in this project. Share it with them again.";
const BY_EMAIL: &str = "KRNL Cloud invites people by email address, not with a link";

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ShareLevel {
    View,
    Comment,
    Edit,
}

impl ShareLevel {
    pub(crate) const ALL: [&'static str; 3] = ["view", "comment", "edit"];

    /// What the level gives. Seeing agents follows the project.
    pub(crate) fn perms(self, start_agents: bool) -> Perms {
        let level = match self {
            ShareLevel::View => Level::View,
            ShareLevel::Comment => Level::Comment,
            ShareLevel::Edit => Level::Edit,
        };
        Perms { agents: if start_agents { Level::Edit } else { Level::View }, ..Perms::all(level) }
    }
}

/// The word for a set of access: a level, `none`, or `custom` when the four areas differ.
pub(crate) fn level_word(p: Perms) -> &'static str {
    if [p.issues, p.docs, p.boards].iter().all(|l| *l == p.chat) {
        p.chat.name()
    } else {
        "custom"
    }
}

fn agents_word(p: Perms) -> &'static str {
    match p.agents {
        Level::None => "none",
        Level::View | Level::Comment => "view",
        Level::Edit => "start",
    }
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// Whether `me` may share this project, and if not, why not. True is an owner or admin.
/// The error is for a person to read, not a failure.
fn sharer(ctx: &Ctx, r: &Read, me: &Doc, project: &Doc) -> AppResult<Result<bool, &'static str>> {
    if str_of(me, "kind") != "human" || str_of(me, "role") == "guest" || truthy(me.get("removed")) {
        return Ok(Err(GUESTS_NEVER));
    }
    if closing_at(r, str_of(me, "workspaceId"))?.is_some_and(|at| at != 0.0) {
        return Ok(Err("This workspace is being deleted"));
    }
    if str_of(project, "status") == "archived" {
        return Ok(Err("This project is archived"));
    }
    if is_admin(me) {
        return Ok(Ok(true));
    }
    let workspace = r.get(Table::Workspaces, str_of(me, "workspaceId"))?;
    if !workspace.is_some_and(|w| w.get("membersCanShare") == Some(&Value::Bool(true))) {
        return Ok(Err(ADMINS_ONLY));
    }
    let mine = perms_for(ctx, r, me, Some(id(project)))?;
    Ok(if level_word(mine) == "edit" { Ok(false) } else { Err(NEEDS_EDIT) })
}

/// Whether the caller may share every one of these projects, for KRNL Cloud, which sends the invitation.
pub(crate) fn may_share(ctx: &Ctx, r: &Read, workspace_id: &str, projects: &[String]) -> AppResult<bool> {
    let Some(me) = member_of(ctx, r, workspace_id)? else { return Ok(false) };
    for p in projects {
        let Some(project) = live_project(r, p)? else { return Ok(false) };
        if !visible_project_ids(ctx, r, &me)?.has(p) || sharer(ctx, r, &me, &project)?.is_err() {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Whether the person who made a room code may still let people in with it. An agent's code was its
/// device owner's decision when it was made.
pub(super) fn maker_may_share(ctx: &Ctx, r: &Read, code: &Doc, project: Option<&Doc>) -> AppResult<bool> {
    let Some(maker) = r.get(Table::Members, str_of(code, "createdBy"))? else { return Ok(false) };
    if str_of(&maker, "kind") != "human" || is_admin(&maker) {
        return Ok(true);
    }
    Ok(match project {
        Some(p) => sharer(ctx, r, &maker, p)?.is_ok(),
        None => false,
    })
}

/// The project a change names and the caller, who may share it. The flag is an owner or admin.
fn sharing(ctx: &Ctx, w: &Write, project_id: &str) -> AppResult<(Doc, Doc, bool)> {
    id_arg(project_id, Table::Projects, "projectId")?;
    let gone = || AppError::app("not_found", "No such project");
    let project = live_project(w, project_id)?.ok_or_else(gone)?;
    let me = require_member(ctx, w, str_of(&project, "workspaceId"))?;
    if !visible_project_ids(ctx, w, &me)?.has(project_id) {
        return Err(gone());
    }
    assert_open(w, str_of(&me, "workspaceId"))?;
    let admin = sharer(ctx, w, &me, &project)?.map_err(forbidden)?;
    Ok((project, me, admin))
}

fn grant_of(r: &Read, member: &str, project: &str) -> AppResult<Option<(Doc, Perms)>> {
    let grant = unique(r, Table::Grants, &[("memberId", json!(member)), ("projectId", json!(project))])?;
    grant.map(|g| Perms::of(&g["perms"]).map(|p| (g, p))).transpose()
}

fn put_grant(w: &Write, m: &Doc, project: &str, perms: Perms) -> AppResult<()> {
    match grant_of(w, id(m), project)? {
        Some((g, _)) => w.patch(Table::Grants, id(&g), fields(json!({ "perms": perms }))).map(|_| ())?,
        None => {
            let row =
                json!({ "workspaceId": m["workspaceId"], "memberId": id(m), "projectId": project, "perms": perms });
            w.insert(Table::Grants, fields(row))?;
        }
    }
    Ok(())
}

/// A current person of this workspace, whom the caller may let in or out.
fn person(w: &Write, me: &Doc, member_id: &str, admin: bool) -> AppResult<Doc> {
    id_arg(member_id, Table::Members, "memberId")?;
    let target = w
        .get(Table::Members, member_id)?
        .filter(|m| str_of(m, "workspaceId") == str_of(me, "workspaceId") && str_of(m, "kind") == "human");
    let target = target.ok_or_else(|| AppError::app("not_found", "No such person"))?;
    super::support::ordinary(&target)?;
    if !admin && str_of(&target, "role") != "guest" {
        return Err(forbidden("Only an owner or admin can change what a member may do"));
    }
    Ok(target)
}

/* ------------------------------------------------------------------ the Share window */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

/// Everything the Share window draws. Someone who may not share still sees who is in the project,
/// with only their own level.
fn project(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ProjectArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some(project) = live_project(r, &project_id)? else { return Ok(Visible::empty()) };
    let workspace_id = str_of(&project, "workspaceId");
    let Some((viewer, me)) = seen_member(ctx, r, workspace_id)? else { return Ok(Visible::empty()) };
    if !visible_project_ids(ctx, r, me.get())?.has(&project_id) {
        return Ok(Visible::empty());
    }
    let cloud = ctx.app.provisioned_workspace.is_some();
    let may = sharer(ctx, r, me.get(), &project)?;
    let (can, admin) = (may.is_ok(), may == Ok(true));
    let mine = str_of(me.get(), "_id").to_owned();

    let reaches = |m: &Doc| Ok(perms_for(ctx, r, m, Some(&project_id))?.any());
    let (rows, _) = ask_page(current_members(r, workspace_id, "human", false)?, &viewer, reaches, LISTED)?;
    let mut people = Vec::new();
    for m in rows {
        let row = m.get();
        let perms = perms_for(ctx, r, row, Some(&project_id))?;
        let wide = granted_perms(r, row, None)?;
        let via = match (is_admin(row), wide.any()) {
            (true, _) => "admin",
            (false, true) => "workspace",
            _ => "project",
        };
        let user = match row.get("userId").and_then(Value::as_str) {
            Some(u) => r.get(Table::Users, u)?,
            None => None,
        };
        let of_user = |k: &str| user.as_ref().and_then(|u| u.get(k).cloned());
        let own = id(row) == mine;
        let can_change = can && !own && via == "project" && (admin || str_of(row, "role") == "guest");
        let (avatar, email) = (of_user("avatarUrl"), if admin { of_user("email") } else { None });
        people.push(m.map(|m| {
            let mut o = json!({
                "memberId": m["_id"], "name": m["name"], "role": m["role"], "via": via, "you": own,
                "canChange": can_change,
            });
            if can || own {
                o["level"] = json!(level_word(perms));
                o["agents"] = json!(agents_word(perms));
            }
            if let Some(a) = avatar {
                o["avatarUrl"] = a;
            }
            if let Some(e) = email {
                o["email"] = e;
            }
            o
        }));
    }

    let mut invitations = Vec::new();
    let mut link = Value::Null;
    if can && !cloud {
        for c in open_codes(r, workspace_id, &project_id)? {
            let perms = Perms::of(&c["perms"])?;
            let mut o = json!({
                "codeId": c["_id"], "code": c["display"], "path": join_path(&c),
                "level": level_word(perms), "agents": agents_word(perms),
            });
            if let Some(at) = c.get("expiresAt") {
                o["expiresAt"] = at.clone();
            }
            // An address is shown to admins, as in the member list, and to whoever typed it.
            if let Some(e) = c.get("email").filter(|_| admin || str_of(&c, "createdBy") == mine) {
                o["email"] = e.clone();
            }
            if is_link(&c) && link.is_null() {
                link = o;
            } else {
                invitations.push(o);
            }
        }
    }
    // Only Cloud has a limit, and only its own ledger can count invitations not accepted yet.
    let guests = if can && !cloud {
        let guest = |m: &Doc| Ok(str_of(m, "role") == "guest");
        let used = ask_page(current_members(r, workspace_id, "human", false)?, &viewer, guest, LISTED)?.0.len();
        json!({ "limit": null, "used": used, "left": null })
    } else {
        Value::Null
    };
    let people = Visible::from_rows(people).flatten();
    Ok(me.zip(people).map(|(_, people)| {
        let mut o = json!({
            "projectId": project_id, "name": project["name"], "canShare": can, "people": people,
            "levels": if can { ShareLevel::ALL.to_vec() } else { vec![] },
            "canStartAgents": admin, "canLink": can && !cloud, "invite": if cloud { "cloud" } else { "link" },
            "invitations": invitations, "link": link, "guests": guests,
        });
        if let Err(why) = may {
            o["reason"] = json!(why);
        }
        o
    }))
}

fn join_path(code: &Doc) -> String {
    format!("/join/{}", str_of(code, "display"))
}

/// The project's own link: a guest code for anyone who has it, any number of times.
fn is_link(c: &Doc) -> bool {
    str_of(c, "role") == "guest" && !truthy(c.get("email")) && !truthy(c.get("maxUses"))
}

/// The project's codes that still work, newest first.
fn open_codes(r: &Read, workspace_id: &str, project_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::RoomCodes, "by_workspaceId_and_projectId")?
        .eq("workspaceId", workspace_id)
        .eq("projectId", project_id);
    let now = now_ms();
    Ok(for_change(r.walk(&range, Order::Desc, None)?, 200, |c| super::rooms::open(c, now)))
}

/* ------------------------------------------------------------------ letting someone in */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareArgs {
    project_id: String,
    email: String,
    #[serde(default, deserialize_with = "optional")]
    level: Option<ShareLevel>,
    #[serde(default, deserialize_with = "optional")]
    start_agents: Option<bool>,
}

fn address(raw: &str) -> AppResult<String> {
    let email = js_trim(raw).to_lowercase();
    let whole = email.split_once('@').is_some_and(|(a, b)| !a.is_empty() && b.contains('.') && !b.contains('@'));
    if !whole || email.len() > 254 || email.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(bad("Give a whole email address, like sam@example.com"));
    }
    Ok(email)
}

/// Share with an email address, at View unless told otherwise. Someone already in the workspace gets
/// the project at once. Anyone else is invited: by a one-use code to send them here, or through KRNL
/// Cloud, which this says rather than doing. Sharing again never lowers what someone has.
fn share(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ShareArgs { project_id, email, level, start_agents } = args(a)?;
    let (project, me, admin) = sharing(ctx, w, &project_id)?;
    let email = address(&email)?;
    let start = start_agents.unwrap_or(false);
    if start && !admin {
        return Err(forbidden(START_ADMINS));
    }
    let perms = level.unwrap_or(ShareLevel::View).perms(start);
    let mut found = Vec::new();
    for m in for_change(current_members(w, str_of(&me, "workspaceId"), "human", false)?, LISTED, |_| true) {
        if let Some(user) = m.get("userId").and_then(Value::as_str) {
            let theirs = w.get(Table::Users, user)?;
            if theirs.is_some_and(|u| str_of(&u, "email").trim().to_lowercase() == email) {
                found.push(m);
            }
        }
    }
    if found.len() > 1 {
        return Err(bad("More than one person here has that address. Pick them in Settings, Members."));
    }
    if let Some(target) = found.pop() {
        let had = granted_perms(w, &target, Some(&project_id))?;
        let now = had.max(perms);
        let answer = |status: &str, p: Perms| json!({ "status": status, "memberId": target["_id"], "level": level_word(p), "agents": agents_word(p) });
        if now == had {
            return Ok(answer("already", had));
        }
        let target = person(w, &me, id(&target), admin)?;
        put_grant(w, &target, &project_id, now)?;
        access_changed(ctx, w, &target)?;
        return Ok(answer("shared", now));
    }
    if ctx.app.provisioned_workspace.is_some() {
        return Ok(json!({ "status": "cloud", "email": email }));
    }
    // One open invitation for an address and project: asking again changes it and gives the same code.
    let open = open_codes(w, str_of(&me, "workspaceId"), &project_id)?;
    let until = js_number(now_ms() + INVITED_DAYS * DAY_MS);
    let code = match open.into_iter().find(|c| str_of(c, "email") == email) {
        Some(c) => {
            w.patch(Table::RoomCodes, id(&c), fields(json!({ "perms": perms, "expiresAt": until })))?;
            c
        }
        None => insert_code(
            w,
            &me,
            NewCode {
                project_id: Some(id(&project)),
                role: "guest",
                perms,
                max_uses: Some(1.0),
                expires_at: Some(until.clone()),
                email: Some(&email),
            },
        )?,
    };
    Ok(json!({
        "status": "invited", "codeId": code["_id"], "code": code["display"], "path": join_path(&code),
        "email": email, "level": level_word(perms), "agents": agents_word(perms), "expiresAt": until,
    }))
}

/* ------------------------------------------------------------------ changing and stopping */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LevelArgs {
    project_id: String,
    member_id: String,
    level: ShareLevel,
    #[serde(default, deserialize_with = "optional")]
    start_agents: Option<bool>,
}

/// Change the level of someone let into this project. It never lets anyone back in, so a change that
/// crosses another admin's stop leaves them out.
fn set_level(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let LevelArgs { project_id, member_id, level, start_agents } = args(a)?;
    let (_, me, admin) = sharing(ctx, w, &project_id)?;
    let target = person(w, &me, &member_id, admin)?;
    if granted_perms(w, &target, None)?.any() {
        return Err(bad(format!(
            "{} has the whole workspace. Change that in Settings, Members.",
            str_of(&target, "name")
        )));
    }
    let had =
        grant_of(w, &member_id, &project_id)?.map(|(_, p)| p).filter(|p| p.any() && !truthy(target.get("removed")));
    let had = had.ok_or_else(|| AppError::app("not_found", NOT_IN))?;
    if start_agents == Some(true) && !admin {
        return Err(forbidden(START_ADMINS));
    }
    // Starting agents is kept through a change of level, except down to View.
    let start = start_agents.unwrap_or(had.agents == Level::Edit && level != ShareLevel::View);
    let now = level.perms(start);
    if now != had {
        put_grant(w, &target, &project_id, now)?;
        access_changed(ctx, w, &target)?;
    }
    Ok(json!({ "memberId": member_id, "level": level_word(now), "agents": agents_word(now) }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StopArgs {
    project_id: String,
    member_id: String,
}

/// Whether a guest is still let into any project that is not gone, archived ones included.
fn in_any(w: &Write, member_id: &str) -> AppResult<bool> {
    for g in
        for_change(w.scan(Table::Grants, &[("memberId", json!(member_id))], Order::Asc, None)?, usize::MAX, |_| true)
    {
        let there = match g.get("projectId").and_then(Value::as_str) {
            Some(p) => live_project(w, p)?.is_some(),
            None => true,
        };
        if there && Perms::of(&g["perms"])?.any() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Stop sharing with someone. A guest who is in no other project leaves the workspace, and everything
/// that acted for them ends in the same change: connections, sessions, waiting runs and live updates.
fn stop(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let StopArgs { project_id, member_id } = args(a)?;
    let (_, me, admin) = sharing(ctx, w, &project_id)?;
    let target = person(w, &me, &member_id, admin)?;
    if let Some((g, _)) = grant_of(w, &member_id, &project_id)? {
        w.delete(Table::Grants, id(&g))?;
        access_changed(ctx, w, &target)?;
    }
    if granted_perms(w, &target, None)?.any() {
        return Err(bad(format!(
            "{} has the whole workspace. Change that in Settings, Members.",
            str_of(&target, "name")
        )));
    }
    let mut left = truthy(target.get("removed"));
    if !left && str_of(&target, "role") == "guest" && !in_any(w, &member_id)? {
        end_membership(ctx, w, &target)?;
        left = true;
    }
    Ok(json!({ "memberId": member_id, "leftWorkspace": left }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectLevel {
    project_id: String,
    /// Missing keeps what they have, or View for a project they were not in.
    #[serde(default, deserialize_with = "optional")]
    level: Option<ShareLevel>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectsArgs {
    member_id: String,
    projects: Vec<ProjectLevel>,
}

/// Choose all of a guest's projects at once, for the member settings.
fn set_projects(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ProjectsArgs { member_id, projects } = args(a)?;
    id_arg(&member_id, Table::Members, "memberId")?;
    let missing = || AppError::app("not_found", "No such person");
    let target = w.get(Table::Members, &member_id)?.ok_or_else(missing)?;
    super::support::ordinary(&target)?;
    let me = require_member(ctx, w, str_of(&target, "workspaceId"))?;
    if !is_admin(&me) {
        return Err(forbidden("Only an owner or admin can choose a guest’s projects"));
    }
    if str_of(&target, "kind") != "human" || str_of(&target, "role") != "guest" || truthy(target.get("removed")) {
        return Err(bad("Only a guest is let in project by project here"));
    }
    if projects.is_empty() {
        return Err(bad("Choose at least one project, or remove them"));
    }
    if projects.len() > 500 {
        return Err(bad("Choose at most 500 projects"));
    }
    let mut keep = Vec::new();
    for ProjectLevel { project_id, level } in projects {
        let (project, ..) = sharing(ctx, w, &project_id)?;
        if str_of(&project, "workspaceId") != str_of(&target, "workspaceId") {
            return Err(AppError::app("not_found", "No such project"));
        }
        let had = grant_of(w, &member_id, &project_id)?.map(|(_, p)| p).filter(Perms::any);
        let now = match (had, level) {
            (Some(had), None) => had,
            (Some(had), Some(l)) => l.perms(had.agents == Level::Edit && l != ShareLevel::View),
            (None, l) => l.unwrap_or(ShareLevel::View).perms(false),
        };
        // An unchanged word keeps finer settings under it.
        if had.is_none_or(|h| level_word(h) != level_word(now)) {
            put_grant(w, &target, &project_id, now)?;
        }
        keep.push(project_id);
    }
    // Archived projects are not offered, so leaving one out of the list does not take it away.
    for g in
        for_change(w.scan(Table::Grants, &[("memberId", json!(member_id))], Order::Asc, None)?, usize::MAX, |_| true)
    {
        let Some(p) = g.get("projectId").and_then(Value::as_str) else { continue };
        let archived = live_project(w, p)?.is_some_and(|p| str_of(&p, "status") == "archived");
        if !archived && !keep.iter().any(|k| k == p) {
            w.delete(Table::Grants, id(&g))?;
        }
    }
    access_changed(ctx, w, &target)?;
    Ok(Value::Null)
}

/* ------------------------------------------------------------------ links and the setting */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LinkArgs {
    project_id: String,
    /// Null turns the link off.
    #[serde(deserialize_with = "super::args::required")]
    level: Option<ShareLevel>,
}

/// Turn the project's link on at a level, change its level, or turn it off. Turning it off stops
/// every such code of the project, not only the newest. People already in stay.
fn set_link(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let LinkArgs { project_id, level } = args(a)?;
    let (_, me, _) = sharing(ctx, w, &project_id)?;
    if ctx.app.provisioned_workspace.is_some() {
        return Err(forbidden(BY_EMAIL));
    }
    let mut links = open_codes(w, str_of(&me, "workspaceId"), &project_id)?.into_iter().filter(is_link);
    let Some(level) = level else {
        for c in links {
            w.patch(Table::RoomCodes, id(&c), fields(json!({ "revoked": true })))?;
        }
        return Ok(Value::Null);
    };
    let perms = level.perms(false);
    let code = match links.next() {
        Some(c) => {
            // Whoever sets the level answers for the link, so it lasts as long as they may share.
            w.patch(Table::RoomCodes, id(&c), fields(json!({ "perms": perms, "createdBy": me["_id"] })))?;
            c
        }
        None => {
            let project_id = Some(project_id.as_str());
            insert_code(
                w,
                &me,
                NewCode { project_id, role: "guest", perms, max_uses: None, expires_at: None, email: None },
            )?
        }
    };
    Ok(json!({ "codeId": code["_id"], "code": code["display"], "path": join_path(&code), "level": level_word(perms) }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelArgs {
    code_id: String,
}

/// Cancel an invitation to a project that nobody has used yet.
fn cancel_invitation(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CancelArgs { code_id } = args(a)?;
    id_arg(&code_id, Table::RoomCodes, "codeId")?;
    let missing = || AppError::app("not_found", "No such invitation");
    let code = w.get(Table::RoomCodes, &code_id)?.ok_or_else(missing)?;
    let project = code.get("projectId").and_then(Value::as_str).ok_or_else(missing)?;
    let (_, me, admin) = sharing(ctx, w, project)?;
    if !admin && str_of(&code, "createdBy") != id(&me) {
        return Err(forbidden("Only an owner or admin can cancel someone else’s invitation"));
    }
    w.patch(Table::RoomCodes, &code_id, fields(json!({ "revoked": true })))?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettingArgs {
    workspace_id: String,
    on: bool,
}

/// Whether members may share the projects they can edit. Off by default. A person's call, never an
/// agent's.
fn set_members_can_share(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SettingArgs { workspace_id, on } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    if str_of(&me, "kind") == "agent" || !is_admin(&me) {
        return Err(forbidden("Only an owner or admin can change who may share projects"));
    }
    assert_open(w, &workspace_id)?;
    w.patch(Table::Workspaces, &workspace_id, fields(json!({ "membersCanShare": on })))?;
    Ok(Value::Null)
}
