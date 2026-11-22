//! hub/convex/devmode.ts: sites, browser approval and frame calls.
//!
//! The frame's own routes (`/api/devmode/frame`, `/api/devmode/call`, `/.well-known/devmode-jwks.json`)
//! run on the existing private loopback listener. Their helpers remain internal, as in the TS.
pub(super) mod lib;
pub(crate) mod pass;
#[cfg(test)]
mod tests;

use self::lib::*;
use super::args::{args, id_arg, optional};
use super::database_form_limits::{limit, DEVMODE_CONNECT, DEVMODE_FILE, DEVMODE_PASS};
use super::database_shared::number_text;
use super::files_access::claims_of;
use super::issues::{create_issue, CreateIssueArgs};
use super::js::{js_number, js_trim, truthy};
use super::keys::{new_secret, sha256};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, decider_for, is_admin, live_project, member_of, require_member, seen_member, take, unique, visible_folder,
    Decision, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};
use crate::storage::{self, UploadGrant};
use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

pub const FUNCTIONS: Functions = &[
    ("devmode:sites", Run::Query(sites)),
    ("devmode:signing", Run::Query(signing)),
    ("devmode:saveSite", Run::Mutation(save_site)),
    ("devmode:archiveSite", Run::Mutation(archive_site)),
    ("devmode:connectInfo", Run::Query(connect_info)),
    ("devmode:connect", Run::Mutation(connect)),
    ("devmode:issuePins", Run::Query(issue_pins)),
];
const PINS_ON_PAGE: usize = 100;
const CONNECTIONS_PER_SITE: usize = 20;

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}
fn bad(message: impl Into<String>) -> AppError {
    fail("bad_request", message)
}
fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}
fn opt<'a>(d: &'a Doc, k: &str) -> Option<&'a str> {
    d.get(k).and_then(Value::as_str)
}
/// A reply built from no row: a constant, or what this server is configured with.
fn shown(v: Value) -> Reply {
    Ok(Visible::<Value>::empty().map(|_| v))
}
/// A reply about rows the member was just let see, shown to that member.
fn shown_to(me: Visible<Doc>, v: Value) -> Reply {
    Ok(me.map(|_| v))
}
fn live(d: &Doc) -> bool {
    !truthy(d.get("archived"))
}
fn origins_contain(d: &Doc, origin: &str) -> bool {
    d["origins"].as_array().is_some_and(|xs| xs.iter().any(|x| x == origin))
}
fn selected(d: &Doc, keys: &[&str]) -> Value {
    Value::Object(keys.iter().filter_map(|k| d.get(*k).map(|v| ((*k).into(), v.clone()))).collect())
}
pub(crate) fn site_rows(r: &Read, project: &str, n: usize, keep: impl Fn(&Doc) -> bool) -> AppResult<Vec<Doc>> {
    Ok(take(r.scan(Table::Sites, &[("projectId", json!(project))], Order::Asc, None)?, n, keep))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SiteIdArgs {
    site_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssueArgs {
    issue_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ConnectArgs {
    site_id: String,
    origin: String,
}

impl ConnectArgs {
    pub(super) fn checked(value: Value) -> AppResult<Self> {
        let a: Self = args(value)?;
        id_arg(&a.site_id, Table::Sites, "siteId")?;
        Ok(a)
    }
}
// TS: hub/convex/devmode.ts:78 (sites)
fn sites(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ProjectArgs { project_id: project } = args(a)?;
    id_arg(&project, Table::Projects, "projectId")?;
    let out = sites_for(ctx, r, &project, None)?;
    let Some(ws) = r.get(Table::Projects, &project)?.map(|p| str_of(&p, "workspaceId").to_owned()) else {
        return shown(out);
    };
    match seen_member(ctx, r, &ws)? {
        Some((_, me)) => shown_to(me, out),
        None => shown(out),
    }
}
// TS: hub/convex/devmode.ts:86 (sitesFor)
pub(crate) fn sites_for(ctx: &Ctx, r: &Read, project_id: &str, as_member: Option<&Doc>) -> AppResult<Value> {
    let empty = || json!({"sites":[],"canManage":false});
    let Some(project) = r.get(Table::Projects, project_id)? else { return Ok(empty()) };
    let me = match as_member {
        Some(m) => Some(m.clone()),
        None => member_of(ctx, r, str_of(&project, "workspaceId"))?,
    };
    let Some(me) = me else { return Ok(empty()) };
    if str_of(&project, "workspaceId") != str_of(&me, "workspaceId")
        || access(ctx, r, &me).perms(Some(project_id))?.issues < Level::View
    {
        return Ok(empty());
    }
    let rows = site_rows(r, project_id, 50, live)?;
    let out: Vec<Value> =
        rows.iter().map(|s| selected(s, &["_id", "name", "origins", "folderId", "assigneeId", "priority"])).collect();
    let decider = if as_member.is_some() { decider_for(ctx, r, &me, Decision::Decide).ok() } else { Some(me) };
    Ok(json!({"sites":out,"canManage":decider.as_ref().is_some_and(is_admin)}))
}
// TS: hub/convex/devmode.ts:110 (signing)
fn signing(_: &Ctx, _: &Read, a: Value) -> Reply {
    super::args::no_args(a)?;
    shown(json!(pass::signs(std::env::var("ATLAS_DEVMODE_KEYS").ok().as_deref())))
}
// TS: hub/convex/devmode.ts:119 (manager)
fn manager(ctx: &Ctx, r: &Read, project_id: &str, as_member: Option<&Doc>) -> AppResult<(Doc, Doc)> {
    let project = live_project(r, project_id)?
        .filter(|p| as_member.is_none_or(|m| str_of(p, "workspaceId") == str_of(m, "workspaceId")))
        .ok_or_else(|| fail("not_found", "No such project"))?;
    let me = match as_member {
        Some(m) => m.clone(),
        None => require_member(ctx, r, str_of(&project, "workspaceId"))?,
    };
    if !is_admin(&decider_for(ctx, r, &me, Decision::Decide)?) {
        return Err(fail("forbidden", "Only an owner or admin can manage dev mode sites"));
    }
    Ok((project, me))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SiteArgs {
    pub project_id: String,
    #[serde(default, deserialize_with = "optional")]
    pub site_id: Option<String>,
    pub name: String,
    pub origins: Vec<String>,
    #[serde(default, deserialize_with = "optional")]
    pub folder_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub assignee_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub priority: Option<f64>,
}
// TS: hub/convex/devmode.ts:139 (saveSite)
fn save_site(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: SiteArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    for (id, t, k) in [
        (&a.site_id, Table::Sites, "siteId"),
        (&a.folder_id, Table::Folders, "folderId"),
        (&a.assignee_id, Table::Members, "assigneeId"),
    ] {
        if let Some(id) = id {
            id_arg(id, t, k)?;
        }
    }
    Ok(json!(save_site_for(ctx, w, &a, None)?))
}
// TS: hub/convex/devmode.ts:154 (saveSiteFor)
pub(crate) fn save_site_for(ctx: &Ctx, w: &Write, a: &SiteArgs, as_member: Option<&Doc>) -> AppResult<String> {
    let (project, me) = manager(ctx, w, &a.project_id, as_member)?;
    if a.priority.is_some_and(|n| n.fract() != 0.0 || !(0.0..=4.0).contains(&n)) {
        return Err(bad("Priority must be a whole number from 0 (none) to 4 (low)"));
    }
    let name = clip(js_trim(&a.name), 80);
    if name.is_empty() {
        return Err(bad("Give the site a name"));
    }
    let mut origins = Vec::new();
    for raw in &a.origins {
        if js_trim(raw).is_empty() {
            continue;
        }
        let origin = clean_origin(raw).ok_or_else(|| {
            bad(format!(
                "{} is not an origin. Use https://host, or http://localhost:port on this machine.",
                clip(raw, 100)
            ))
        })?;
        if !origins.contains(&origin) {
            origins.push(origin);
        }
    }
    if origins.is_empty() {
        return Err(bad("Add the address the site runs at"));
    }
    if origins.len() > ORIGINS_MAX {
        return Err(bad(format!("A site can have at most {ORIGINS_MAX} addresses")));
    }
    for other in site_rows(w, id(&project), 50, |s| live(s) && Some(id(s)) != a.site_id.as_deref())? {
        if let Some(taken) = origins.iter().find(|o| origins_contain(&other, o)) {
            return Err(bad(format!("{taken} is already on {}", str_of(&other, "name"))));
        }
    }
    if let Some(f) = &a.folder_id {
        visible_folder(&access(ctx, w, &me), f, Some(id(&project)))?;
    }
    let place = Place { project_id: Some(id(&project).into()), folder_id: a.folder_id.clone(), ..Place::default() };
    if let Some(aid) = &a.assignee_id {
        if assignee(ctx, w, str_of(&project, "workspaceId"), &place, aid)?.is_none() {
            return Err(bad("That person or agent cannot see issues where this site files them"));
        }
    }
    let mut f = fields(
        json!({"name":name,"origins":origins,"folderId":a.folder_id,"assigneeId":a.assignee_id,"priority":a.priority.filter(|n|*n!=0.0).map(js_number)}),
    );
    if let Some(sid) = &a.site_id {
        let site = w
            .get(Table::Sites, sid)?
            .filter(|s| str_of(s, "projectId") == id(&project) && live(s))
            .ok_or_else(|| fail("not_found", "No such site"))?;
        w.patch(Table::Sites, id(&site), f)?;
        return Ok(id(&site).into());
    }
    f.retain(|_, v| !v.is_null());
    f.extend(fields(json!({"workspaceId":project["workspaceId"],"projectId":id(&project),"createdBy":id(&me)})));
    Ok(w.insert(Table::Sites, f)?)
}
// TS: hub/convex/devmode.ts:205 (archiveSite)
fn archive_site(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SiteIdArgs { site_id: sid } = args(a)?;
    id_arg(&sid, Table::Sites, "siteId")?;
    let site = w.get(Table::Sites, &sid)?.ok_or_else(|| fail("not_found", "No such site"))?;
    archive_site_for(ctx, w, &site, None)?;
    Ok(Value::Null)
}
// TS: hub/convex/devmode.ts:217 (archiveSiteFor)
pub(crate) fn archive_site_for(ctx: &Ctx, w: &Write, site: &Doc, as_member: Option<&Doc>) -> AppResult<()> {
    manager(ctx, w, str_of(site, "projectId"), as_member)?;
    w.patch(Table::Sites, id(site), fields(json!({"archived":true})))?;
    Ok(())
}
// TS: hub/convex/devmode.ts:224 (assignee)
fn assignee(ctx: &Ctx, r: &Read, ws: &str, place: &Place, aid: &str) -> AppResult<Option<Doc>> {
    let Some(m) = r
        .get(Table::Members, aid)?
        .filter(|m| !truthy(m.get("removed")) && !truthy(m.get("archivedAt")) && str_of(m, "workspaceId") == ws)
    else {
        return Ok(None);
    };
    Ok(access(ctx, r, &m).can(place, Feature::Issues, Level::View)?.then_some(m))
}
// TS: hub/convex/devmode.ts:238 (connectInfo)
fn connect_info(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ConnectArgs { site_id: sid, origin: raw } = args(a)?;
    let site = if is_id_of(&sid, Table::Sites) { r.get(Table::Sites, &sid)? } else { None };
    let origin = clean_origin(&raw);
    let Some((site, origin)) = site.zip(origin).filter(|(s, o)| live(s) && origins_contain(s, o)) else {
        return shown(Value::Null);
    };
    let me = seen_member(ctx, r, str_of(&site, "workspaceId"))?;
    let project = r.get(Table::Projects, str_of(&site, "projectId"))?;
    let Some(((_, me), project)) = me.zip(project) else { return shown(Value::Null) };
    let allowed = access(ctx, r, me.get()).can(&Place::of(&site), Feature::Issues, Level::Edit)?;
    let member = me.get()["name"].clone();
    shown_to(
        me,
        json!({"siteId":id(&site),"site":site["name"],"project":project["name"],"origin":origin,"allowed":allowed,"member":member}),
    )
}
// TS: hub/convex/devmode.ts:265 (connect)
fn connect(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ConnectArgs { site_id: sid, origin: raw } = ConnectArgs::checked(a)?;
    let site = w.get(Table::Sites, &sid)?;
    let origin = clean_origin(&raw);
    let (site, origin) = site
        .zip(origin)
        .filter(|(s, o)| live(s) && origins_contain(s, o))
        .ok_or_else(|| fail("not_found", "Dev mode is not set up for that address"))?;
    let me = require_member(ctx, w, str_of(&site, "workspaceId"))?;
    if !access(ctx, w, &me).can(&Place::of(&site), Feature::Issues, Level::Edit)? {
        return Err(fail("forbidden", "You need edit access to issues where this site files them"));
    }
    Ok(json!(connect_member(w, &site, &me, &origin, None)?))
}

pub(crate) fn connect_member(w: &Write, site: &Doc, me: &Doc, origin: &str, issuer: Option<&str>) -> AppResult<String> {
    let sid = id(site);
    if limit(w, &DEVMODE_CONNECT, id(me), 1.0, now_ms())?.is_err() {
        return Err(fail("rate_limited", "Too many connections. Wait a minute and try again."));
    }
    let rows = take(
        w.scan(Table::SiteConnections, &[("siteId", json!(sid)), ("memberId", json!(id(me)))], Order::Asc, None)?,
        500,
        |_| true,
    );
    let live: Vec<_> = rows
        .into_iter()
        .filter(|c| !truthy(c.get("revokedAt")) && c["expiresAt"].as_f64().unwrap_or(0.0) > now_ms())
        .take(CONNECTIONS_PER_SITE * 2)
        .collect();
    for old in live.iter().take(live.len().saturating_sub(CONNECTIONS_PER_SITE - 1)) {
        w.patch(Table::SiteConnections, id(old), fields(json!({"revokedAt":js_number(now_ms())})))?;
    }
    let token = new_secret(if issuer.is_some() { "krnl_dev_member_" } else { "krnl_dev_" });
    let token_hash = connection_hash(&token, issuer);
    w.insert(Table::SiteConnections,fields(json!({"workspaceId":site["workspaceId"],"siteId":sid,"memberId":id(me),"origin":origin,"tokenHash":token_hash,"expiresAt":js_number(now_ms()+CONNECTION_DAYS*24.0*60.0*60000.0)})))?;
    Ok(token)
}

pub(crate) fn connection_hash(token: &str, issuer: Option<&str>) -> String {
    match issuer {
        Some(issuer) => sha256(&format!("{issuer}:{token}")),
        None => sha256(token),
    }
}

#[cfg(unix)]
pub(crate) fn member_frame_site(r: &Read, workspace: &str, site_id: &str) -> AppResult<Value> {
    let Some(site) = r.get(Table::Sites, site_id)?.filter(|s| live(s) && str_of(s, "workspaceId") == workspace) else {
        return Ok(Value::Null);
    };
    let origins = items(&site["origins"])
        .iter()
        .filter_map(Value::as_str)
        .filter(|origin| clean_origin(origin).as_deref() == Some(*origin))
        .collect::<Vec<_>>();
    Ok(if origins.is_empty() {
        Value::Null
    } else {
        json!({"id":id(&site),"name":site["name"],"origins":origins,"member":true})
    })
}

#[cfg(unix)]
pub(crate) fn member_site(r: &Read, workspace: &str, site: &str, origin: &str) -> AppResult<Option<Doc>> {
    if !is_id_of(site, Table::Sites) || clean_origin(origin).as_deref() != Some(origin) {
        return Ok(None);
    }
    Ok(r.get(Table::Sites, site)?
        .filter(|s| live(s) && str_of(s, "workspaceId") == workspace && origins_contain(s, origin)))
}

/// The native profile's own live membership and current issues grant.
#[cfg(unix)]
pub(crate) fn member_approval(
    ctx: &Ctx,
    r: &Read,
    workspace: &str,
    site: &str,
    origin: &str,
) -> AppResult<Option<(Doc, Doc, Doc)>> {
    let Some(site) = member_site(r, workspace, site, origin)? else { return Ok(None) };
    let Some(me) = member_of(ctx, r, workspace)? else { return Ok(None) };
    let Some(project) = live_project(r, str_of(&site, "projectId"))?
        .filter(|p| str_of(p, "workspaceId") == workspace && str_of(p, "status") != "archived")
    else {
        return Ok(None);
    };
    if !access(ctx, r, &me).can(&Place::of(&site), Feature::Issues, Level::Edit)? {
        return Ok(None);
    }
    Ok(Some((site, me, project)))
}

// TS: hub/convex/devmode.ts:305 (frameSite)
pub(crate) fn frame_site(r: &Read, site_id: &str) -> AppResult<Value> {
    let site = if is_id_of(site_id, Table::Sites) { r.get(Table::Sites, site_id)? } else { None };
    Ok(site.filter(live).map(|s| json!({"id":id(&s),"name":s["name"],"origins":s["origins"]})).unwrap_or(Value::Null))
}
fn signed_out() -> Value {
    json!({"error":{"code":"unauthorized","message":"Connect dev mode again"}})
}
fn forbidden(message: &str) -> Value {
    json!({"error":{"code":"forbidden","message":message}})
}
fn unknown() -> Value {
    json!({"error":{"code":"bad_request","message":"Unknown action"}})
}
// TS: hub/convex/devmode.ts:316 (caller)
fn caller(ctx: &Ctx, r: &Read, hash: &str, origin: &str, need: Level) -> AppResult<Option<(Doc, Doc, Doc)>> {
    let c = unique(r, Table::SiteConnections, &[("tokenHash", json!(hash))])?;
    let Some(c) = c.filter(|c| {
        !truthy(c.get("revokedAt"))
            && c["expiresAt"].as_f64().unwrap_or(0.0) > now_ms()
            && str_of(c, "origin") == origin
    }) else {
        return Ok(None);
    };
    let site = r.get(Table::Sites, str_of(&c, "siteId"))?;
    let me = r.get(Table::Members, str_of(&c, "memberId"))?;
    let Some((site, me)) =
        site.zip(me).filter(|(s, m)| live(s) && origins_contain(s, origin) && !truthy(m.get("removed")))
    else {
        return Ok(None);
    };
    if !access(ctx, r, &me).can(&Place::of(&site), Feature::Issues, need)? {
        return Ok(None);
    }
    Ok(Some((c, site, me)))
}
#[cfg(unix)]
pub(crate) fn member_connection(
    ctx: &Ctx,
    r: &Read,
    workspace: &str,
    hash: &str,
    origin: &str,
    need: Level,
) -> AppResult<Option<(Doc, Doc, Doc)>> {
    let Some((connection, site, me)) = caller(ctx, r, hash, origin, need)? else { return Ok(None) };
    let Some(current) = member_of(ctx, r, workspace)? else { return Ok(None) };
    Ok((str_of(&connection, "workspaceId") == workspace
        && str_of(&site, "workspaceId") == workspace
        && id(&current) == id(&me))
    .then_some((connection, site, me)))
}

// TS: hub/convex/devmode.ts:334 (frameRead)
pub(crate) fn frame_read(ctx: &Ctx, r: &Read, hash: &str, origin: &str, action: &str, a: &Value) -> AppResult<Value> {
    let Some((_, site, me)) = caller(ctx, r, hash, origin, Level::View)? else { return Ok(signed_out()) };
    let Some(project) = r.get(Table::Projects, str_of(&site, "projectId"))? else { return Ok(signed_out()) };
    if action == "hello" {
        let user = opt(&me, "userId").map(|uid| r.get(Table::Users, uid)).transpose()?.flatten();
        let mut who = json!({"name":me["name"]});
        if let Some(avatar) = user.and_then(|u| u.get("avatarUrl").cloned()) {
            who["avatarUrl"] = avatar;
        }
        return Ok(
            json!({"result":{"me":who,"site":{"name":site["name"]},"project":selected(&project,&["name","key"]),"canFile":access(ctx,r,&me).can(&Place::of(&site),Feature::Issues,Level::Edit)?,"issues":format!("/w/{}/p/{}/issues",str_of(&site,"workspaceId"),str_of(&site,"projectId"))}}),
        );
    }
    if action == "pins" {
        let route = clip(text(a, "route"), 300);
        let ac = access(ctx, r, &me);
        let rows = take(
            r.scan(Table::Pins, &[("siteId", json!(id(&site))), ("route", json!(route))], Order::Desc, None)?,
            500,
            |_| true,
        );
        let mut out = Vec::new();
        for p in rows {
            let Some(issue) = r.get(Table::Issues, str_of(&p, "issueId"))? else { continue };
            if str_of(&issue, "status") == "canceled" || !ac.can(&Place::of(&issue), Feature::Issues, Level::View)? {
                continue;
            }
            let by = r.get(Table::Members, str_of(&p, "createdBy"))?;
            let status = match str_of(&issue, "status") {
                "done" => "done",
                "in_progress" | "in_review" => "working",
                _ => "open",
            };
            out.push(json!({"id":id(&p),"issueId":id(&issue),"key":format!("{}-{}",str_of(&project,"key"),super::agent_api::shapes::template(issue.get("number"))),"title":issue["title"],"status":status,"target":p["target"],"by":by.as_ref().map(|m|str_of(m,"name")).unwrap_or("Someone")}));
            if out.len() == PINS_ON_PAGE {
                break;
            }
        }
        return Ok(json!({"result":out}));
    }
    Ok(unknown())
}
// TS: hub/convex/devmode.ts:403 (framePass)
pub(crate) fn frame_pass(ctx: &Ctx, w: &Write, hash: &str, origin: &str) -> AppResult<Value> {
    let Some((c, site, me)) = caller(ctx, w, hash, origin, Level::View)? else { return Ok(signed_out()) };
    if !access(ctx, w, &me).can(&Place::of(&site), Feature::Issues, Level::Edit)? {
        return Ok(forbidden("You can see pins here but not test as other accounts"));
    }
    if let Err(retry) = limit(w, &DEVMODE_PASS, id(&me), 1.0, now_ms())? {
        return Ok(
            json!({"error":{"code":"rate_limited","message":"Too many passes in a minute. Wait a moment."},"retryAfter":retry}),
        );
    }
    w.patch(Table::SiteConnections, id(&c), fields(json!({"lastUsedAt":js_number(now_ms())})))?;
    Ok(json!({"result":{"member":id(&me),"site":id(&site),"origin":c.get("origin")}}))
}
// TS: hub/convex/devmode.ts:432 (frameWrite)
pub(crate) fn frame_write(ctx: &Ctx, w: &Write, hash: &str, origin: &str, action: &str, a: &Value) -> AppResult<Value> {
    if action == "disconnect" {
        if let Some(c) =
            unique(w, Table::SiteConnections, &[("tokenHash", json!(hash))])?.filter(|c| !truthy(c.get("revokedAt")))
        {
            w.patch(Table::SiteConnections, id(&c), fields(json!({"revokedAt":js_number(now_ms())})))?;
        }
        return Ok(json!({"result":null}));
    }
    let Some((c, site, me)) = caller(ctx, w, hash, origin, Level::Edit)? else {
        return Ok(if caller(ctx, w, hash, origin, Level::View)?.is_some() {
            forbidden("You can see pins here but not add them")
        } else {
            signed_out()
        });
    };
    w.patch(Table::SiteConnections, id(&c), fields(json!({"lastUsedAt":js_number(now_ms())})))?;
    if action == "upload" {
        return Ok(
            json!({"result":storage::mint_upload_url(ctx.app,&UploadGrant{target:id(&site).into(),owner:id(&me).into(),workspace:str_of(&site,"workspaceId").into()})}),
        );
    }
    if action == "file" {
        if let Err(retry) = limit(w, &DEVMODE_FILE, id(&me), 1.0, now_ms())? {
            return Ok(
                json!({"error":{"code":"rate_limited","message":"Too many pins in a minute. Wait a moment."},"retryAfter":retry}),
            );
        }
        return file(ctx, w, &site, &me, origin, a).map(|v| json!({"result":v}));
    }
    Ok(unknown())
}
// TS: hub/convex/devmode.ts:463 (file)
fn file(ctx: &Ctx, w: &Write, site: &Doc, me: &Doc, origin: &str, raw: &Value) -> AppResult<Value> {
    let input = parse_pin(raw)?;
    let note = js_trim(text(input, "note"));
    if note.is_empty() {
        return Err(bad("Say what is wrong"));
    }
    let url = clean_url(text(input, "url"), origin).ok_or_else(|| bad("The pin is not on this site"))?;
    let parsed = url::Url::parse(&url).map_err(|e| AppError::Internal(e.into()))?;
    let route = clip(parsed.path(), 300);
    let pin = clean_pin(input);
    let shots = items(&input["shots"]);
    if shots.len() > 2 {
        return Err(bad("At most two screenshots a pin"));
    }
    let shots: Vec<_> = shots
        .iter()
        .map(|s| shot_for(w, site, me, text(s, "storageId")).map(|meta| (s, meta)))
        .collect::<AppResult<_>>()?;
    let (title, description) = pin_issue(input, &pin, &url, route);
    let who = opt(site, "assigneeId")
        .map(|aid| assignee(ctx, w, str_of(site, "workspaceId"), &Place::of(site), aid))
        .transpose()?
        .flatten();
    let a: CreateIssueArgs =
        args(json!({"projectId":site["projectId"],"title":title,"description":description,"labels":[PIN_LABEL]}))?;
    let a = CreateIssueArgs {
        folder_id: opt(site, "folderId").map(str::to_owned),
        priority: site.get("priority").and_then(Value::as_f64),
        assignee_id: who.as_ref().map(|m| id(m).into()),
        ..a
    };
    let created = create_issue(ctx, w, me, &a)?;
    let mut row = fields(
        json!({"workspaceId":site["workspaceId"],"projectId":site["projectId"],"siteId":id(site),"issueId":created.id,"createdBy":id(me),"origin":origin,"route":route,"url":url}),
    );
    row.extend(fields(pin));
    let pin_id = w.insert(Table::Pins, row)?;
    for (s, meta) in shots {
        let ct = text(&meta, "contentType");
        let ext = ct.split('/').nth(1).unwrap_or("").replace("jpeg", "jpg");
        w.insert(Table::IssueMedia,fields(json!({"workspaceId":site["workspaceId"],"issueId":created.id,"storageId":s["storageId"],"createdBy":id(me),"name":format!("{}-{}.{ext}",created.key.to_lowercase(),text(s,"role")),"contentType":ct,"size":meta["size"],"role":s["role"]})))?;
    }
    Ok(
        json!({"pinId":pin_id,"issueId":created.id,"key":created.key,"path":format!("/w/{}/p/{}/issues/{}",str_of(site,"workspaceId"),str_of(site,"projectId"),created.id)}),
    )
}
// TS: hub/convex/devmode.ts:519 (parsePin)
fn parse_pin(raw: &Value) -> AppResult<&Value> {
    if !raw.is_object() || !raw["note"].is_string() || !raw["url"].is_string() || !raw["shots"].is_array() {
        return Err(bad("Send { note, url, target, page, evidence, shots }"));
    }
    let t = &raw["target"];
    let p = &raw["page"];
    let e = &raw["evidence"];
    let num = |v: &Value| v.as_f64().is_some_and(f64::is_finite);
    let box_ = |v: &Value, ks: &[&str]| v.is_object() && ks.iter().all(|k| num(&v[k]));
    let optstr = |v: &Value, k: &str| v.get(k).is_none_or(Value::is_string);
    let list = |v: &Value, ss: &[&str], ns: &[&str]| {
        v.as_array().is_some_and(|xs| {
            xs.len() <= 100
                && xs
                    .iter()
                    .all(|i| i.is_object() && ss.iter().all(|k| i[k].is_string()) && ns.iter().all(|k| num(&i[k])))
        })
    };
    let valid = t["tag"].is_string()
        && ["testId", "domId", "role", "name", "text"].iter().all(|k| optstr(t, k))
        && t["css"].as_array().is_some_and(|xs| xs.len() <= 10 && xs.iter().all(Value::is_string))
        && box_(&t["rect"], &["x", "y", "w", "h"])
        && box_(&t["point"], &["x", "y"])
        && p["title"].is_string()
        && box_(&p["viewport"], &["w", "h", "dpr"])
        && num(&p["scrollY"])
        && p["userAgent"].is_string()
        && (p.get("theme").is_none() || [json!("light"), json!("dark")].contains(&p["theme"]))
        && list(&e["console"], &["level", "text"], &["at"])
        && list(&e["network"], &["method", "url"], &["status", "ms", "at"])
        && list(&e["steps"], &["kind", "label"], &["at"])
        && optstr(raw, "build")
        && optstr(raw, "title")
        && items(&raw["shots"]).iter().all(|s| {
            s.is_object() && s["storageId"].is_string() && [json!("page"), json!("element")].contains(&s["role"])
        });
    if !valid {
        return Err(bad("That pin is not in the expected shape"));
    }
    Ok(raw)
}
// TS: hub/convex/devmode.ts:566 (shotFor)
fn shot_for(r: &Read, site: &Doc, me: &Doc, raw: &str) -> AppResult<Value> {
    let meta = if is_id_of(raw, Table::Storage) { r.get(Table::Storage, raw)? } else { None };
    let meta = meta.ok_or_else(|| bad("No such screenshot. Upload it again."))?;
    let g = meta.get("grant");
    if !g.is_some_and(|g| g["target"] == id(site) && g["owner"] == id(me) && g["workspace"] == site["workspaceId"]) {
        return Err(fail("forbidden", "That screenshot was not uploaded for this site"));
    }
    if claims_of(r, raw)?.count > 0 {
        return Err(fail("forbidden", "That screenshot belongs to something else"));
    }
    if !SHOT_TYPES.contains(&str_of(&meta, "contentType")) || meta["size"].as_f64().unwrap_or(0.0) > SHOT_MAX_BYTES {
        return Err(bad("Screenshots are PNG, JPEG or WebP, up to 8 MB"));
    }
    if now_ms() - meta["_creationTime"].as_f64().unwrap_or(0.0) > 60.0 * 60000.0 {
        return Err(bad("That screenshot is too old. Take it again."));
    }
    Ok(selected(&meta, &["contentType", "size"]))
}
// TS: hub/convex/devmode.ts:598 (issuePins)
fn issue_pins(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let IssueArgs { issue_id: iid } = args(a)?;
    id_arg(&iid, Table::Issues, "issueId")?;
    let empty = || json!({"pins":[],"shots":[]});
    let Some(issue) = r.get(Table::Issues, &iid)? else { return shown(empty()) };
    let Some((_, me)) = seen_member(ctx, r, str_of(&issue, "workspaceId"))? else { return shown(empty()) };
    if !access(ctx, r, me.get()).can(&Place::of(&issue), Feature::Issues, Level::View)? {
        return shown(empty());
    }
    shown_to(me, pins_of(ctx, r, &issue)?)
}
// TS: hub/convex/devmode.ts:613 (pinsOf)
fn pins_of(ctx: &Ctx, r: &Read, issue: &Doc) -> AppResult<Value> {
    let rows = take(r.scan(Table::Pins, &[("issueId", json!(id(issue)))], Order::Asc, None)?, 20, |_| true);
    let mut pins = Vec::new();
    for p in rows {
        let site = r.get(Table::Sites, str_of(&p, "siteId"))?;
        let by = r.get(Table::Members, str_of(&p, "createdBy"))?;
        let mut out = selected(&p, &["_id", "url", "route", "target", "page", "build", "evidence"]);
        out.as_object_mut().unwrap().extend(fields(json!({"site":site.as_ref().map(|s|str_of(s,"name")).unwrap_or("A removed site"),"label":element_label(&p["target"]),"browser":browser_of(text(&p["page"],"userAgent")),"by":by.as_ref().map(|m|str_of(m,"name")).unwrap_or("Someone"),"at":p["_creationTime"]})));
        pins.push(out);
    }
    let media = take(r.scan(Table::IssueMedia, &[("issueId", json!(id(issue)))], Order::Asc, None)?, 40, |_| true);
    let mut shots = Vec::new();
    for m in media {
        if let Some(url) = storage::get_url(ctx.app, r, str_of(&m, "storageId"), Some(&storage::context_of(ctx)))? {
            shots.push(json!({"role":m["role"],"url":url,"name":m["name"]}));
        }
    }
    Ok(json!({"pins":pins,"shots":shots}))
}
// TS: hub/convex/devmode.ts:651 (pinsForAgent)
pub(crate) fn pins_for_agent(ctx: &Ctx, r: &Read, issue: &Doc) -> AppResult<Value> {
    let out = pins_of(ctx, r, issue)?;
    let pins = out["pins"].as_array().unwrap();
    let shots = out["shots"].as_array().unwrap();
    if pins.is_empty() && shots.is_empty() {
        return Ok(json!({}));
    }
    let pins=pins.iter().map(|p|{let t=&p["target"];let page=&p["page"];let e=&p["evidence"];let mut find=json!({"css":t["css"]});for (a,b) in [("test_id","testId"),("id","domId"),("role","role"),("name","name"),("text","text")]{if let Some(v)=t.get(b){find[a]=v.clone();}}
        let n=|k|number_text(number_in(&page["viewport"][k]).unwrap_or(0.0));let theme=text(page,"theme");let theme=if theme.is_empty(){String::new()}else{format!(", {theme}")};
        let mut o=json!({"site":p["site"],"page":p["url"],"element":p["label"],"find_by":find,"viewport":format!("{}x{} at {}x{theme}",n("w"),n("h"),n("dpr")),"browser":p["browser"],"console":items(&e["console"]).iter().map(|c|format!("{}: {}",text(c,"level"),text(c,"text"))).collect::<Vec<_>>(),"requests":items(&e["network"]).iter().map(|r|format!("{} {} → {} in {} ms",text(r,"method"),text(r,"url"),number_text(number_in(&r["status"]).unwrap_or(0.0)),number_text((number_in(&r["ms"]).unwrap_or(0.0)+0.5).floor()))).collect::<Vec<_>>(),"steps":items(&e["steps"]).iter().map(|s|format!("{}: {}",text(s,"kind"),text(s,"label"))).collect::<Vec<_>>(),"by":p["by"],"at":super::agent_api::shapes::iso(p["at"].as_f64().unwrap_or(0.0))?});if let Some(b)=p.get("build").filter(|v|truthy(Some(v))){o["build"]=b.clone();}Ok(o)
    }).collect::<AppResult<Vec<_>>>()?;
    Ok(
        json!({"pins":pins,"screenshots":shots.iter().map(|s|json!({"kind":s["role"],"url":s["url"]})).collect::<Vec<_>>()}),
    )
}
