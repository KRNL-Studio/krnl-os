//! A member's own access: their membership, their grants and projects, and the refusals
//! (lib/access.ts:37-402, 665-684).

use std::collections::HashSet;

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::{agent_text, forbidden, id, kind, parties_of, removed, take, text, truthy, unique, workspace};
use super::{device_for, key_levels, Feature, Level, Perms};
use crate::functions::now_ms;
use crate::rpc::Ctx;

/// The workspace API key an agent calls with (KOB-144), or None for an agent on a device or an
/// invited key. TS: lib/access.ts:37
pub fn workspace_key_of(r: &Read, m: &Doc) -> AppResult<Option<Doc>> {
    if kind(m) != "agent" {
        return Ok(None);
    }
    let Some(key_id) = agent_text(m, "keyId") else { return Ok(None) };
    Ok(r.get(Table::ApiKeys, key_id)?.filter(|k| truthy(k, "scope")))
}

/// The signed-in user's row, required. TS: lib/access.ts:73
pub fn require_user(ctx: &Ctx, r: &Read) -> AppResult<Doc> {
    ctx.user(r)?.ok_or_else(|| AppError::app("unauthenticated", "Sign in first"))
}

/// The signed-in user's membership in a workspace, or None. An account waiting to be deleted reaches
/// no workspace (KOB-17). TS: lib/access.ts:80
/// The one workspace the caller's sign-in is limited to (a static token's `workspace_id`,
/// remote_auth.rs), if it is: they are a member of no other, whatever their account's memberships.
pub fn workspace_scope<'a>(ctx: &Ctx<'a>) -> Option<&'a str> {
    ctx.app.remote_auth.workspace_scope(&ctx.identity.token_identifier)
}

/// The signed-in user's row, for something that is the account's own rather than one workspace's (its
/// History, its deletion): refused to a sign-in limited to one workspace (`workspace_scope`), which
/// reaches nothing outside that workspace.
pub fn require_account_user(ctx: &Ctx, r: &Read) -> AppResult<Doc> {
    refuse_workspace_scoped(ctx)?;
    require_user(ctx, r)
}

/// Personal history and exports can contain work from before a guest's access was narrowed.
pub(crate) fn require_personal_data(ctx: &Ctx, r: &Read) -> AppResult<Doc> {
    let user = require_account_user(ctx, r)?;
    if ctx.app.provisioned_workspace.is_some()
        && super::viewer_of(r, &user)?.memberships.values().any(|m| m.role == krnl_core::access::Role::Guest)
    {
        return Err(forbidden("Guests cannot open account history or exports"));
    }
    Ok(user)
}

/// Refuse a sign-in limited to one workspace (`workspace_scope`) for what reaches the whole account.
pub fn refuse_workspace_scoped(ctx: &Ctx) -> AppResult<()> {
    if workspace_scope(ctx).is_some() {
        return Err(AppError::app(
            "forbidden",
            "This sign-in is limited to one workspace: this needs a sign-in for the whole account",
        ));
    }
    Ok(())
}

pub fn member_of(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Option<Doc>> {
    if workspace_scope(ctx).is_some_and(|scope| scope != workspace_id) {
        return Ok(None);
    }
    let Some(user) = ctx.user(r)? else { return Ok(None) };
    if truthy(&user, "deletion") {
        return Ok(None);
    }
    let m = unique(r, Table::Members, &[("userId", json!(id(&user))), ("workspaceId", json!(workspace_id))])?;
    Ok(m.filter(|m| !removed(m)))
}

pub fn require_member(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Doc> {
    member_of(ctx, r, workspace_id)?.ok_or_else(|| forbidden("You are not in this workspace"))
}

/// `removed !== true`, as a query's `q.neq(q.field('removed'), true)` reads it.
fn not_removed(m: &Doc) -> bool {
    m.get("removed") != Some(&Value::Bool(true))
}

/// A workspace's people or agents, in the order they joined, without removed ones, and without
/// archived ones unless `archived`. TS: lib/access.ts:99
pub(crate) fn current_members<'r, 'c>(
    r: &'r Read<'c>,
    workspace_id: &str,
    kind: &str,
    archived: bool,
) -> AppResult<Walk<impl Iterator<Item = Doc> + use<'r, 'c>>> {
    let walk =
        r.scan(Table::Members, &[("workspaceId", json!(workspace_id)), ("kind", json!(kind))], Order::Asc, None)?;
    Ok(walk
        .filter(move |m| not_removed(m) && !m.contains_key("supportId") && (archived || !m.contains_key("archivedAt"))))
}

/// The agents in a workspace that run on one device key (its own and the named agents they host),
/// without removed ones. TS: lib/access.ts:107. Today's backend reads them by `agent.keyId`, an
/// index on a nested field this store does not have; the workspace's members are the same rows in
/// the same order, as both walk in the order they were made.
pub(crate) fn key_agents<'r, 'c>(
    r: &'r Read<'c>,
    key_id: &str,
    workspace_id: &str,
) -> AppResult<Walk<impl Iterator<Item = Doc> + use<'r, 'c>>> {
    let walk = r.scan(Table::Members, &[("workspaceId", json!(workspace_id))], Order::Asc, None)?;
    let key_id = key_id.to_owned();
    Ok(walk.filter(move |m| m.get("agent").and_then(|a| a.get("keyId")) == Some(&json!(key_id)) && not_removed(m)))
}

// TS: hub/convex/lib/access.ts:701
pub(crate) fn named_runner_agents(r: &Read, key: &Doc, host: &Doc, viewer: &Viewer) -> AppResult<Vec<Visible<Doc>>> {
    let range = Index::get(Table::Members, "by_workspaceId_and_agentKeyId_and_hostId")?
        .eq("workspaceId", workspace(host))
        .eq("agent.keyId", id(key))
        .eq("agent.hostId", id(host));
    Ok(r.walk(&range, Order::Asc, None)?.filter(|m| not_removed(m) && !m.contains_key("archivedAt")).visible_take(
        viewer,
        &super::in_workspace,
        200,
    ))
}

pub fn is_admin(m: &Doc) -> bool {
    matches!(text(m, "role"), Some("owner" | "admin"))
}

/// Everything a member can do in a project (or, with none, workspace-wide). An agent gets no more
/// than its device owner and its runs' starters could do. TS: lib/access.ts:291
pub fn perms_for(ctx: &Ctx, r: &Read, m: &Doc, project_id: Option<&str>) -> AppResult<Perms> {
    let mut p = own_perms(r, m, project_id)?;
    for s in parties_of(ctx, r, m)? {
        p = p.min(match s {
            Some(s) => own_perms(r, &s, project_id)?,
            None => Perms::NONE,
        });
    }
    // A workspace waiting to be deleted is read-only for everyone (KOB-17).
    if closing_at(r, workspace(m))?.is_some_and(closing) {
        p = p.min(Perms::VIEW);
    }
    Ok(p)
}

/// `if (at)`: a time of 0 is no time, as JavaScript reads it.
fn closing(at: f64) -> bool {
    at != 0.0 && !at.is_nan()
}

/// When a workspace whose deletion was asked for is purged (KOB-17), or None when it is not going.
pub fn closing_at(r: &Read, workspace_id: &str) -> AppResult<Option<f64>> {
    let ws = r.get(Table::Workspaces, workspace_id)?;
    Ok(ws.and_then(|w| w.get("deletion").and_then(|d| d.get("at")).and_then(Value::as_f64)))
}

/// Refuses a change to a workspace waiting to be deleted. TS: lib/access.ts:305
pub fn assert_open(r: &Read, workspace_id: &str) -> AppResult<()> {
    match closing_at(r, workspace_id)?.filter(|at| closing(*at)) {
        Some(at) => Err(AppError::app("read_only", closing_text(at))),
        None => Ok(()),
    }
}

/// A refusal for want of access says why when the reason is a workspace waiting to be deleted.
pub(super) fn refuse<T>(r: &Read, m: &Doc, feature: Feature, need: Level) -> AppResult<T> {
    assert_open(r, workspace(m))?;
    Err(forbidden(format!("You need {} access to {} here", need.name(), feature.label())))
}

/// hub/shared/deletion.ts `closingText`.
pub fn closing_text(at: f64) -> String {
    format!("This workspace is read-only: it will be deleted on {}. An owner can cancel in Settings.", deletion_day(at))
}

/// The day, as `toLocaleDateString('en-GB', { day, month: 'long', year, timeZone: 'UTC' })` writes it.
pub fn deletion_day(at: f64) -> String {
    const MONTHS: [&str; 12] = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
    ];
    // `new Date(at)` drops any fraction of a millisecond towards zero. Then days since 1970 to a
    // civil date (Howard Hinnant's `civil_from_days`).
    let z = (at.trunc() / 86_400_000.0).floor() as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{day} {} {year}", MONTHS[(month - 1) as usize])
}

/// A project, unless it is gone or being deleted for good (KOB-35). TS: lib/access.ts:318
pub fn live_project(r: &Read, project_id: &str) -> AppResult<Option<Doc>> {
    let Some(project) = r.get(Table::Projects, project_id)?.filter(|p| !truthy(p, "deletingAt")) else {
        return Ok(None);
    };
    Ok((!being_deleted(r, workspace(&project), project_id)?).then_some(project))
}

/// Whether a row of a workspace is being deleted for good. A read asks the database once, however many rows it
/// checks. A write asks about each, as it may have started the deletion itself.
pub(crate) fn being_deleted(r: &Read, workspace: &str, id: &str) -> AppResult<bool> {
    let kept = if workspace.is_empty() { None } else { r.being_deleted(workspace, id)? };
    match kept {
        Some(known) => Ok(known),
        None => Ok(active_deletion(r, id)?.is_some()),
    }
}

/// The unfinished purge of a root. TS: hub/convex/lib/access.ts:324 (activeDeletion)
pub(crate) fn active_deletion(r: &Read, root_id: &str) -> AppResult<Option<Doc>> {
    let range =
        Index::get(Table::Deletions, "by_rootId_and_finishedAt")?.eq("rootId", root_id).eq("finishedAt", Value::Null);
    Ok(take(r.walk(&range, Order::Desc, None)?, 1, |_| true).pop())
}

/// The root of every unfinished purge. A purge is short, so there are few of these at any time.
pub(crate) fn deletions_under_way(r: &Read) -> AppResult<HashSet<String>> {
    let range = Index::get(Table::Deletions, "by_finishedAt_and_retryAt")?.eq("finishedAt", Value::Null);
    let going = take(r.walk(&range, Order::Asc, None)?, usize::MAX, |_| true);
    Ok(going.iter().filter_map(|d| text(d, "rootId")).map(str::to_owned).collect())
}

/// What a member may reach in a project for good: their own grants and, for an agent, its device
/// owner's too. Runs are not counted. TS: lib/access.ts:333
pub fn lasting_perms(ctx: &Ctx, r: &Read, m: &Doc, project_id: &str) -> AppResult<Perms> {
    let p = own_perms(r, m, Some(project_id))?;
    if kind(m) != "agent" || workspace_key_of(r, m)?.is_some() {
        return Ok(p);
    }
    match device_for(ctx, r, m)? {
        Some(device) => Ok(p.min(own_perms(r, &device.owner, Some(project_id))?)),
        None => Ok(Perms::NONE),
    }
}

/// TS: lib/access.ts:340
pub(crate) fn own_perms(r: &Read, m: &Doc, project_id: Option<&str>) -> AppResult<Perms> {
    if removed(m) {
        return Ok(Perms::NONE);
    }
    if let Some(p) = project_id {
        if live_project(r, p)?.is_none() {
            return Ok(Perms::NONE);
        }
    }
    // A person whose account is waiting to be deleted can do nothing, and nor can the agents on their devices.
    if let Some(user) = text(m, "userId") {
        if r.get(Table::Users, user)?.is_some_and(|u| truthy(&u, "deletion")) {
            return Ok(Perms::NONE);
        }
    }
    // An agent never gets more than its device key allows, whatever its grants say.
    let Some(key_id) = agent_text(m, "keyId") else { return granted_perms(r, m, project_id) };
    let Some(key) = r.get(Table::ApiKeys, key_id)? else { return Ok(Perms::NONE) };
    if truthy(&key, "revoked") {
        return Ok(Perms::NONE);
    }
    // A workspace API key's agent reaches its key's projects and nothing else (KOB-144).
    if truthy(&key, "scope") {
        let scope = &key["scope"];
        let reaches = project_id.is_some_and(|p| {
            scope["expiresAt"].as_f64().is_some_and(|at| at > now_ms())
                && scope["projects"].as_array().is_some_and(|ps| ps.iter().any(|x| x.as_str() == Some(p)))
        });
        return Ok(if reaches { key_levels(scope["level"].as_str().unwrap_or_default()) } else { Perms::NONE });
    }
    Ok(granted_perms(r, m, project_id)?.min(Perms::of(&key["perms"])?))
}

pub(crate) fn cloud_guest(r: &Read, m: &Doc) -> AppResult<bool> {
    Ok(kind(m) == "human"
        && text(m, "role") == Some("guest")
        && crate::hosted::provisioning::stored_workspace_id(r.conn())?.is_some())
}

pub(crate) fn guest_project(r: &Read, ws: &str, project: &str) -> AppResult<bool> {
    Ok(live_project(r, project)?.is_some_and(|p| workspace(&p) == ws && text(&p, "status") != Some("archived")))
}

/// The workspace-wide grant, widened by the project's. Owners and admins edit everything.
/// TS: lib/access.ts:355
pub fn granted_perms(r: &Read, m: &Doc, project_id: Option<&str>) -> AppResult<Perms> {
    if m.contains_key("supportId") {
        return crate::functions::support::ceiling(r, m, project_id);
    }
    if is_admin(m) {
        return Ok(Perms::ALL_EDIT);
    }
    // Never inherit a workspace grant from an old Cloud invitation or an import. What a guest may do is
    // the grant on the project, at whatever level it was shared (functions/sharing.rs).
    let guest = cloud_guest(r, m)?;
    let mut p = Perms::NONE;
    if !guest {
        if let Some(wide) = unique(r, Table::Grants, &[("memberId", json!(id(m))), ("projectId", Value::Null)])? {
            p = Perms::of(&wide["perms"])?;
        }
    }
    if let Some(project_id) = project_id {
        if guest && !guest_project(r, workspace(m), project_id)? {
            return Ok(Perms::NONE);
        }
        if let Some(scoped) = unique(r, Table::Grants, &[("memberId", json!(id(m))), ("projectId", json!(project_id))])?
        {
            p = p.max(Perms::of(&scoped["perms"])?);
        }
    }
    Ok(p)
}

/// The projects a member may see: all, or the ones they were let into, in the order they were read.
#[derive(Clone, Debug, PartialEq)]
pub enum Projects {
    All,
    Only(Vec<String>),
}

impl Projects {
    pub fn has(&self, project_id: &str) -> bool {
        match self {
            Projects::All => true,
            Projects::Only(ids) => ids.iter().any(|p| p == project_id),
        }
    }
}

/// A member with no workspace-wide grant sees only the projects they were let into, and an agent
/// only those every party behind it sees too. TS: lib/access.ts:373
pub fn visible_project_ids(ctx: &Ctx, r: &Read, m: &Doc) -> AppResult<Projects> {
    let mut out = own_projects(r, m)?;
    for s in parties_of(ctx, r, m)? {
        let theirs = match s {
            Some(s) => own_projects(r, &s)?,
            None => Projects::Only(Vec::new()),
        };
        let Projects::Only(theirs) = theirs else { continue };
        out = match out {
            Projects::All => Projects::Only(theirs),
            Projects::Only(mine) => Projects::Only(mine.into_iter().filter(|x| theirs.contains(x)).collect()),
        };
    }
    Ok(out)
}

/// TS: lib/access.ts:383
pub(crate) fn own_projects(r: &Read, m: &Doc) -> AppResult<Projects> {
    if m.contains_key("supportId") {
        return crate::functions::support::projects(r, m).map(Projects::Only);
    }
    if is_admin(m) {
        return Ok(Projects::All);
    }
    if let Some(key) = workspace_key_of(r, m)? {
        let scope = &key["scope"];
        let gone =
            removed(m) || truthy(&key, "revoked") || scope["expiresAt"].as_f64().is_some_and(|at| at <= now_ms());
        let mut ids = Vec::new();
        if !gone {
            for p in scope["projects"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                if !ids.iter().any(|x| x == p) {
                    ids.push(p.to_owned());
                }
            }
        }
        return Ok(Projects::Only(ids));
    }
    let guest = cloud_guest(r, m)?;
    if !guest {
        if let Some(wide) = unique(r, Table::Grants, &[("memberId", json!(id(m))), ("projectId", Value::Null)])? {
            if Perms::of(&wide["perms"])?.any() {
                return Ok(Projects::All);
            }
        }
    }
    let scoped =
        Index::get(Table::Grants, "by_memberId_and_projectId")?.eq("memberId", id(m)).gt("projectId", Value::Null);
    let mut ids: Vec<String> = Vec::new();
    // A grant of nothing shows no project, as workspace-wide (kob-451). TS: lib/access.ts:392-395
    let granted = |g: &Doc| Perms::of(&g["perms"]).is_ok_and(|p| p.any());
    let mut after = None;
    loop {
        let batch = take(r.walk(&scoped, Order::Asc, after.as_ref())?, 500, granted);
        for g in &batch {
            if let Some(p) = text(g, "projectId") {
                // This index groups all grants for the same project together.
                if ids.last().is_none_or(|last| last != p) && (!guest || guest_project(r, workspace(m), p)?) {
                    ids.push(p.to_owned());
                }
            }
        }
        if batch.len() < 500 {
            break;
        }
        after = batch.last().map(|g| scoped.index().cursor(g));
    }
    Ok(Projects::Only(ids))
}

/// Refuses a member without `need` in `feature` of a project (or workspace-wide). TS: lib/access.ts:399
pub fn assert_can(
    ctx: &Ctx,
    r: &Read,
    m: &Doc,
    project_id: Option<&str>,
    feature: Feature,
    need: Level,
) -> AppResult<()> {
    if perms_for(ctx, r, m, project_id)?.get(feature) < need {
        return refuse(r, m, feature, need);
    }
    Ok(())
}

/// What a person may hear changed, so the live updates they were let into end when this commits: an
/// open socket closes, and its pass is no good for the next one, which asks for a new one. The answers
/// kept for a repeated change go too, since they can hold what the person just lost.
pub(crate) fn access_changed(ctx: &Ctx, w: &Write, m: &Doc) -> AppResult<()> {
    let Some(user) = text(m, "userId").map(str::to_owned) else { return Ok(()) };
    w.conn()
        .execute(
            "delete from receipts where owner in (
               select doc->>'$.tokenIdentifier' from users where id = ?1
               union select doc->>'$.tokenIdentifier' from deviceSignIns where doc->>'$.userId' = ?1)",
            [&user],
        )
        .map_err(anyhow::Error::from)?;
    let hub = ctx.app.hub.clone();
    w.on_commit(move || hub.admissions.send_modify(|a| a.revoke(&user, false)));
    Ok(())
}

/// Delete every grant a member holds, a batch at a time, so no access outlives the membership it
/// came with. TS: lib/access.ts:689
pub fn clear_grants(w: &Write, member_id: &str) -> AppResult<()> {
    loop {
        let range = Index::get(Table::Grants, "by_memberId_and_projectId")?.eq("memberId", member_id);
        let rows = take(w.walk(&range, Order::Asc, None)?, 200, |_| true);
        if rows.is_empty() {
            return Ok(());
        }
        for g in rows {
            w.delete(Table::Grants, id(&g))?;
        }
    }
}
