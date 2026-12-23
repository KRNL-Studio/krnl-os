//! A person's spaces on this core, and the AI connections that cover all of them (docs/spaces.md).
//!
//! Such a connection is a grant with no workspace, marked `everywhere`. What it may do in one space is a
//! grant of its own there, with that space's member and settings, made the first time it goes there and
//! naming the connection as its `parentId`. A call enters a space with a pass for that grant, so it goes
//! through the checks any other connection's call goes through, in every transaction it makes.

use std::sync::LazyLock;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::id::table_number_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_mcp::{Permissions, Space, SpaceKind, SPACE};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;

use super::args::{args, id_arg, no_args};
use super::js::truthy;
use super::{approvals, fields, mcp_oauth, now_ms, permissions, run_requests, str_of, Functions, Run};
use crate::access::{access, assert_open, is_admin, require_member, require_user, take, workspace_scope};
use crate::remote_auth::browser::{mac, random_key};
use crate::rpc::{Ctx, Reply};

pub(crate) mod cloud;

pub const FUNCTIONS: Functions = &[
    ("spaces:connection", Run::Query(connection)),
    ("spaces:everywhere", Run::Mutation(everywhere)),
    ("spaces:list", Run::Query(list)),
    ("spaces:setOwnAis", Run::Mutation(set_own_ais)),
    ("spaces:switch", Run::Mutation(switch)),
];

/* ------------------------------------------------------------------ spaces */

/// One of a person's spaces on this core, with who they are there.
pub(crate) struct Mine {
    pub space: Space,
    pub member: Doc,
    pub workspace: Doc,
}

fn kind_of(r: &Read, member: &Doc) -> AppResult<SpaceKind> {
    if str_of(member, "role") == "guest" {
        return Ok(SpaceKind::Shared);
    }
    let others = r.scan(Table::Members, &[("workspaceId", member["workspaceId"].clone())], Order::Asc, None)?;
    let other = |m: &Doc| {
        str_of(m, "kind") == "human"
            && !m.contains_key("supportId")
            && !truthy(m.get("removed"))
            && m.get("_id") != member.get("_id")
    };
    let alone = str_of(member, "role") == "owner" && take(others, 1, other).is_empty();
    Ok(if alone { SpaceKind::Personal } else { SpaceKind::Team })
}

/// Every workspace this account is a member or a guest of now, in the order they joined.
pub(crate) fn of_person(r: &Read, user_id: &str, origin: &str) -> AppResult<Vec<Mine>> {
    // An account waiting to be deleted reaches nothing.
    if r.get(Table::Users, user_id)?.is_none_or(|user| truthy(user.get("deletion"))) {
        return Ok(vec![]);
    }
    let walk = r.scan(Table::Members, &[("userId", json!(user_id))], Order::Asc, None)?;
    let mut out = vec![];
    for member in
        take(walk, 1000, |m| str_of(m, "kind") == "human" && !m.contains_key("supportId") && !truthy(m.get("removed")))
    {
        let Some(workspace) = r.get(Table::Workspaces, str_of(&member, "workspaceId"))? else { continue };
        if truthy(workspace.get("deletion").and_then(|d| d.get("at"))) {
            continue;
        }
        let id = str_of(&workspace, "_id").to_owned();
        let space = Space {
            name: str_of(&workspace, "name").to_owned(),
            kind: kind_of(r, &member)?,
            asleep: false,
            closed: stopped(&workspace, &member),
            address: format!("{origin}/w/{id}"),
            id,
        };
        out.push(Mine { space, member, workspace });
    }
    Ok(out)
}

/// Whether the team keeps this member's own AIs out, and what they are told.
fn stopped(workspace: &Doc, member: &Doc) -> Option<String> {
    let name = str_of(workspace, "name");
    (workspace.get("ownAis") == Some(&json!(false)) && !is_admin(member))
        .then(|| format!("\"{name}\" keeps members’ own AIs out. An owner or admin there can change that."))
}

/// Refuse a call as this member when the team keeps their AIs out. The connection itself stays.
pub(super) fn assert_let_in(r: &Read, member: &Doc) -> AppResult<()> {
    let workspace = r.get(Table::Workspaces, str_of(member, "workspaceId"))?;
    match workspace.and_then(|w| stopped(&w, member)) {
        Some(why) => Err(AppError::app(SPACE, why)),
        None => Ok(()),
    }
}

/* -------------------------------------------------------------- connections */

/// Whether a grant is a connection to all of its person's spaces.
pub(super) fn covers_all(grant: &Doc) -> bool {
    grant.get("everywhere") == Some(&json!(true))
}

fn parent_of(grant: &Doc) -> Option<&str> {
    grant.get("parentId").and_then(Value::as_str)
}

/// Whether a grant is what an all-spaces connection has in one space.
pub(super) fn is_part(grant: &Doc) -> bool {
    parent_of(grant).is_some()
}

/// Whether a grant has no tokens of its own, as what runs it is elsewhere: a connection here to all spaces, or
/// KRNL Cloud's control plane.
pub(super) fn enters_by_pass(grant: &Doc) -> bool {
    is_part(grant) || cloud::from_cloud(grant)
}

/// What `connection` has in one workspace, if it was ever there. One that ended there, as its person left,
/// is not used again.
fn part_in(r: &Read, connection: &str, workspace_id: &str) -> AppResult<Option<Doc>> {
    let range = Index::get(Table::McpGrants, "by_parentId_and_workspaceId")?
        .eq("parentId", connection)
        .eq("workspaceId", workspace_id);
    Ok(take(r.walk(&range, Order::Desc, None)?, 1, |g| !g.contains_key("revokedAt")).pop())
}

pub(super) fn parts(r: &Read, connection: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::McpGrants, "by_parentId_and_workspaceId")?.eq("parentId", connection);
    Ok(take(r.walk(&range, Order::Asc, None)?, usize::MAX, |g| !g.contains_key("revokedAt")))
}

/// The spaces its person keeps a connection out of.
pub(super) fn off_in(r: &Read, connection: &str) -> AppResult<Vec<Value>> {
    let parts = parts(r, connection)?.into_iter().filter(|g| truthy(g.get("offAt")));
    Ok(parts.map(|g| g["workspaceId"].clone()).collect())
}

/// The spaces a connection covers. One its person or the team keeps it out of says so.
pub(crate) fn of_connection(r: &Read, connection: &Doc, origin: &str) -> AppResult<Vec<Mine>> {
    let mut mine = of_person(r, str_of(connection, "userId"), origin)?;
    for m in &mut mine {
        if part_in(r, str_of(connection, "_id"), &m.space.id)?.is_some_and(|g| truthy(g.get("offAt"))) {
            m.space.closed = Some(krnl_mcp::switched_off(&m.space.name));
        }
    }
    Ok(mine)
}

/// What a connection has in one of its person's spaces, made when it is not there yet. It starts with what
/// the person last let the same app do there, or with the usual settings and whatever is stricter in the
/// space it came from.
fn part_for(w: &Write, connection: &Doc, member: &Doc) -> AppResult<Doc> {
    let (id, workspace_id) = (str_of(connection, "_id"), str_of(member, "workspaceId"));
    if let Some(part) = part_in(w, id, workspace_id)? {
        return Ok(part);
    }
    let mut part = fields(json!({
        "clientId": connection["clientId"], "userId": connection["userId"], "scope": connection["scope"],
        "resource": connection["resource"], "memberId": member["_id"], "workspaceId": workspace_id,
        "parentId": id, "createdAt": now_ms(),
    }));
    let start = match mcp_oauth::last_permissions(w, &part)? {
        Some(kept) => Some(kept),
        None => permissions::stored(connection).elsewhere(),
    };
    if let Some(start) = start {
        part.insert("permissions".into(), start);
    }
    // Someone who left and came back finds it as they left it.
    let range = Index::get(Table::McpGrants, "by_parentId_and_workspaceId")?.eq("parentId", id);
    let before = take(w.walk(&range.eq("workspaceId", workspace_id), Order::Desc, None)?, 1, |_| true).pop();
    if let Some(off) = before.and_then(|mut g| g.remove("offAt")).filter(|off| !off.is_null()) {
        part.insert("offAt".into(), off);
    }
    let made = w.insert(Table::McpGrants, part)?;
    w.get(Table::McpGrants, &made)?.ok_or_else(|| AppError::Internal(anyhow::anyhow!("a new grant is missing")))
}

/// What a call runs as in one space.
pub(crate) struct Entry {
    pub grant: Doc,
    pub member: Doc,
    /// Stands where a token's hash does.
    pub pass: String,
}

fn entry(grant: Doc, member: Doc) -> Entry {
    Entry { pass: pass(str_of(&grant, "_id"), now_ms()), grant, member }
}

/// The connection's place in a space, when it has been there before.
pub(crate) fn enter(r: &Read, connection: &str, workspace_id: &str, member: &Doc) -> AppResult<Option<Entry>> {
    Ok(part_in(r, connection, workspace_id)?.map(|grant| entry(grant, member.clone())))
}

/// The connection's place in a space it comes to for the first time. Everything is read again here.
pub(crate) fn enter_first(w: &Write, connection: &str, workspace_id: &str) -> AppResult<Entry> {
    let gone = || AppError::app(SPACE, "This connection or its access to that space has ended.");
    let connection = w.get(Table::McpGrants, connection)?.filter(|c| !c.contains_key("revokedAt")).ok_or_else(gone)?;
    let space = of_connection(w, &connection, "")?.into_iter().find(|m| m.space.id == workspace_id).ok_or_else(gone)?;
    if let Some(why) = space.space.closed {
        return Err(AppError::app(SPACE, why));
    }
    Ok(entry(part_for(w, &connection, &space.member)?, space.member))
}

/* --------------------------------------------------------------------- pass */

/// This process's own. A pass is never given out, and one from before a restart is worth nothing.
static KEY: LazyLock<[u8; 32]> = LazyLock::new(random_key);
/// A pass stays the same this long, so what is counted per connection is counted as for a token, which
/// lives as long.
const WINDOW: f64 = 15.0 * 60_000.0;
const PASS: &str = "pass.";

/// Lets a call run as one part of an all-spaces connection, in the place of a token's hash. No hash of a
/// token a caller sends looks like it, and nobody else can make one.
fn pass(grant_id: &str, now: f64) -> String {
    let until = ((now / WINDOW).floor() + 2.0) * WINDOW;
    let body = format!("{grant_id}.{until}");
    format!("{PASS}{body}.{}", mac(&KEY, &body))
}

/// The grant a pass is for. The outer None is what is not a pass, so it is looked for among the tokens.
pub(super) fn passed(r: &Read, token_hash: &str, now: f64) -> AppResult<Option<Option<Doc>>> {
    let Some(sealed) = token_hash.strip_prefix(PASS) else { return Ok(None) };
    let good = sealed.rsplit_once('.').and_then(|(body, tag)| {
        let (id, until) = body.split_once('.')?;
        let real = bool::from(mac(&KEY, body).as_bytes().ct_eq(tag.as_bytes()));
        (real && until.parse::<f64>().is_ok_and(|until| now < until)).then_some(id)
    });
    let Some(grant) = good.map(|id| r.get(Table::McpGrants, id)).transpose()?.flatten() else { return Ok(Some(None)) };
    if grant.contains_key("revokedAt") || truthy(grant.get("offAt")) {
        return Ok(Some(None));
    }
    if cloud::from_cloud(&grant) {
        return Ok(Some(Some(grant)));
    }
    let Some(parent) = parent_of(&grant) else { return Ok(Some(None)) };
    let live = r.get(Table::McpGrants, parent)?.is_some_and(|p| !p.contains_key("revokedAt"));
    Ok(Some(live.then_some(grant)))
}

/// The pass that runs a call the person has just allowed, for a grant that has no tokens of its own.
pub(super) fn pass_for_allowed(grant: &Doc) -> String {
    pass(str_of(grant, "_id"), now_ms())
}

/* -------------------------------------------------------------------- whose */

/// Whether this member can open what `id` names. What they cannot see is answered as what is not there.
pub(crate) fn holds(ctx: &Ctx, r: &Read, member: &Doc, id: &str) -> AppResult<bool> {
    let row = |table: Table| -> AppResult<Option<Doc>> {
        Ok(r.get(table, id)?.filter(|row| row.get("workspaceId") == member.get("workspaceId")))
    };
    match table_number_of(id).and_then(Table::from_number) {
        Some(Table::RunRequests) => Ok(row(Table::RunRequests)?.is_some_and(|q| q.get("ownerId") == member.get("_id"))),
        Some(Table::Handoffs) => Ok(row(Table::Handoffs)?.is_some_and(|n| n.get("memberId") == member.get("_id"))),
        Some(Table::Runs) => match row(Table::Runs)? {
            Some(run) => access(ctx, r, member).run_visible(&run),
            None => Ok(false),
        },
        Some(_) => Ok(approvals::seen(ctx, r, member, id)?.is_some()),
        None => Ok(false),
    }
}

/* -------------------------------------------------------------- for the app */

/// The caller's own spaces, for the sidebar, Projects and the joined Inbox.
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let Some(user) = ctx.user(r)? else { return Ok(Visible::empty().map(|_: Value| json!([]))) };
    let viewer = Viewer { user_id: str_of(&user, "_id").to_owned(), memberships: Default::default() };
    let scope = workspace_scope(ctx);
    let own = |v: &Viewer, m: &Mine| str_of(&m.member, "userId") == v.user_id;
    let mut out = vec![];
    for m in of_person(r, &viewer.user_id, "")? {
        if scope.is_some_and(|ws| ws != m.space.id) {
            continue;
        }
        out.extend(check(&viewer, m, &own).map(|m| {
            m.map(|m| {
                json!({
                    "id": m.space.id, "name": m.space.name, "kind": m.space.kind.key(), "role": m.member["role"],
                    "color": m.workspace["color"], "ownAis": m.workspace.get("ownAis") != Some(&json!(false)),
                    "state": "ready",
                })
            })
        }));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectionArgs {
    connection_id: String,
}

fn not_yours() -> AppError {
    AppError::app("forbidden", "Not your connection")
}

/// The caller's own live connection, made with a person's sign-in.
fn mine(ctx: &Ctx, r: &Read, connection_id: &str) -> AppResult<Doc> {
    id_arg(connection_id, Table::McpGrants, "connectionId")?;
    let user = require_user(ctx, r)?;
    let grant = r.get(Table::McpGrants, connection_id)?;
    grant.filter(|g| mcp_oauth::mine(ctx, &user, g) && !g.contains_key("revokedAt")).ok_or_else(not_yours)
}

/// Whether this connection could cover more than the one workspace it is in. An agent is a member of one
/// workspace. KRNL Cloud's control plane does this for the workspaces it runs, since each is alone on its core.
fn can_widen(ctx: &Ctx, grant: &Doc) -> bool {
    !covers_all(grant)
        && !is_part(grant)
        && !truthy(grant.get("agentKeyId"))
        && !cloud::from_cloud(grant)
        && workspace_scope(ctx).is_none()
        && ctx.app.provisioned_workspace.is_none()
}

/// One connection with every space it covers or could cover, for its page.
fn connection(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ConnectionArgs { connection_id } = args(a)?;
    let grant = mine(ctx, r, &connection_id)?;
    let viewer = Viewer { user_id: str_of(&grant, "userId").to_owned(), memberships: Default::default() };
    let all = covers_all(&grant);
    let mut spaces = vec![];
    if all || can_widen(ctx, &grant) {
        for m in of_person(r, &viewer.user_id, "")? {
            let part = if all { part_in(r, &connection_id, &m.space.id)? } else { None };
            let on = if all {
                !part.as_ref().is_some_and(|g| truthy(g.get("offAt")))
            } else {
                grant.get("workspaceId") == Some(&json!(m.space.id))
            };
            spaces.push(json!({
                "id": m.space.id, "name": m.space.name, "kind": m.space.kind.key(), "color": m.workspace["color"],
                "on": on, "stopped": m.space.closed.is_some(),
            }));
        }
    }
    let own = |v: &Viewer, g: &Doc| str_of(g, "userId") == v.user_id;
    let name = mcp_oauth::client_label(r, str_of(&grant, "clientId"))?;
    let can_widen = can_widen(ctx, &grant) && spaces.len() > 1;
    let shown = check(&viewer, grant, &own).ok_or_else(not_yours)?;
    Ok(shown.map(|g| {
        json!({
            "id": g["_id"], "name": name, "scope": g["scope"], "createdAt": g["createdAt"], "everywhere": all,
            "canWiden": can_widen, "spaces": spaces,
        })
    }))
}

/// "Use it in all my spaces": the connection keeps its address, its sign-in and what it may do where it is.
fn everywhere(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ConnectionArgs { connection_id } = args(a)?;
    let grant = mine(ctx, w, &connection_id)?;
    if covers_all(&grant) {
        return Ok(json!({ "connectionId": connection_id }));
    }
    // Pressed twice, or in two windows.
    if let Some(parent) = parent_of(&grant) {
        return Ok(json!({ "connectionId": parent }));
    }
    if !can_widen(ctx, &grant) {
        return Err(AppError::app("bad_request", "This connection belongs to one workspace"));
    }
    let mut all = fields(json!({
        "clientId": grant["clientId"], "userId": grant["userId"], "scope": grant["scope"],
        "resource": grant["resource"], "createdAt": grant["createdAt"], "everywhere": true,
    }));
    if let Some(set) = grant.get("permissions") {
        all.insert("permissions".into(), set.clone());
    }
    let all = w.insert(Table::McpGrants, all)?;
    // Its tokens and codes go with it, the used ones too, so a stolen one is still noticed.
    for table in [Table::McpTokens, Table::McpCodes] {
        let range = Index::get(table, "by_grantId")?.eq("grantId", connection_id.as_str());
        for row in take(w.walk(&range, Order::Asc, None)?, usize::MAX, |_| true) {
            w.patch(table, str_of(&row, "_id"), fields(json!({ "grantId": all })))?;
        }
    }
    w.patch(Table::McpGrants, &connection_id, fields(json!({ "parentId": all })))?;
    Ok(json!({ "connectionId": all }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SwitchArgs {
    connection_id: String,
    workspace_id: String,
    on: bool,
}

/// The person lets a connection into one of their spaces, or keeps it out. What it may do there stays set.
fn switch(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SwitchArgs { connection_id, workspace_id, on } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let connection = mine(ctx, w, &connection_id)?;
    let member = require_member(ctx, w, &workspace_id)?;
    if !covers_all(&connection) {
        return Err(AppError::app("bad_request", "This connection belongs to one workspace"));
    }
    let part = part_for(w, &connection, &member)?;
    if on == truthy(part.get("offAt")) {
        turn(w, &part, on)?;
    }
    Ok(Value::Null)
}

/// Turning a connection off in a space ends what it was still asking for there.
pub(super) fn turn(w: &Write, part: &Doc, on: bool) -> AppResult<()> {
    let id = str_of(part, "_id");
    if !on {
        run_requests::end_for(w, "connectionId", id)?;
    }
    w.patch(Table::McpGrants, id, fields(json!({ "offAt": if on { Value::Null } else { json!(now_ms()) } })))?;
    Ok(())
}

/// The grant whose settings one connection has in one space, made if it was never there.
pub(super) fn part_to_set(ctx: &Ctx, w: &Write, connection: &Doc, workspace_id: &str) -> AppResult<Doc> {
    let member = require_member(ctx, w, workspace_id)?;
    part_for(w, connection, &member)
}

/// The settings one connection has, or would start with, in one space.
pub(super) fn part_seen(ctx: &Ctx, r: &Read, connection: &Doc, workspace_id: &str) -> AppResult<Permissions> {
    let member = require_member(ctx, r, workspace_id)?;
    if let Some(part) = part_in(r, str_of(connection, "_id"), workspace_id)? {
        return Ok(permissions::stored(&part));
    }
    let like = fields(json!({ "clientId": connection["clientId"], "userId": connection["userId"],
        "workspaceId": member["workspaceId"] }));
    let start = mcp_oauth::last_permissions(r, &like)?.or_else(|| permissions::stored(connection).elsewhere());
    Ok(Permissions::stored(start.as_ref()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnAisArgs {
    workspace_id: String,
    allow: bool,
}

/// Whether members and guests may bring their own AIs into this workspace. A person's call: no agent and no
/// AI reaches it.
fn set_own_ais(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let OwnAisArgs { workspace_id, allow } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    if str_of(&me, "kind") != "human" || !is_admin(&me) {
        return Err(AppError::app("forbidden", "Only an owner or admin can change who may bring an AI"));
    }
    assert_open(w, &workspace_id)?;
    w.patch(Table::Workspaces, &workspace_id, fields(json!({ "ownAis": allow })))?;
    Ok(Value::Null)
}

#[cfg(test)]
mod tests;
