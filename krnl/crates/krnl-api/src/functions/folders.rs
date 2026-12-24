//! Folders inside a project: Marketing, Admin, and inside them Campaigns, Q4. A folder holds the
//! project's channels, issues, docs and boards; everything stays in the project. Ports of
//! hub/convex/folders.ts, with lib/moves.ts `assertFoldersSettled`, lib/workQueueState.ts
//! `queueHolds` and lib/many.ts `eachOnce`.
//!
//! Anyone who can edit something in a project organises its folders and files what they can edit
//! into the folders they can see. Only owners and admins restrict a folder, or make a move that
//! changes who can see something. Who a folder lets in is the access model's (`crate::access`).
//!

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use krnl_core::access::{check, Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{kept_field, Doc, Index, Order, Read, Tracked, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional, required};
use super::js::{js_number, js_number_text, js_slice, js_space, order_cmp, truthy};
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{
    access, active_deletion, ask_page, audience_changes, audience_of, current_members, decider_for, device_for,
    folders_of, in_workspace, is_admin, perms_for, require_member, seen_member, sees_project, visible_folder, widens,
    Access, Audience, Decision, Feature, Folders, Level, Perms, Place, FOLDER_LIMIT,
};
use crate::rpc::{Ctx, Reply};
use crate::{scheduler, App};

pub const FUNCTIONS: Functions = &[
    ("folders:create", Run::Mutation(create)),
    ("folders:rename", Run::Mutation(rename)),
    ("folders:move", Run::Mutation(move_)),
    ("folders:setAccess", Run::Mutation(set_access)),
    ("folders:remove", Run::Mutation(remove)),
    ("folders:file", Run::Mutation(file)),
    ("folders:fileMany", Run::Mutation(file_many)),
    ("folders:contents", Run::Query(contents)),
    ("folders:audience", Run::Query(audience)),
];
pub const JOBS: Jobs = &[("folders:removeRest", Job::Mutation(remove_rest))];

/// Most things filed in one folder that a single folder read or delete will handle.
const FOLDER_CONTENTS: usize = 500;
pub const MAX_DEPTH: usize = 20;
const ASK_AN_ADMIN: &str = "That would change who can see it, which only an owner or admin can do. Ask an admin.";
/// The most things one `fileMany` takes (lib/many.ts `MANY_MAX`).
const MANY_MAX: usize = 100;
/// Members an access list keeps.
const LIST_MAX: usize = 500;
/// Issues read per open job state when looking for jobs that depend on one (lib/workQueueState.ts).
const OPEN_JOBS: usize = 100;
const OPEN_JOB_STATES: [&str; 3] = ["queued", "working", "in_review"];

/// What can be filed in a folder (folders.ts `itemKind`).
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ItemKind {
    Channel,
    Issue,
    Doc,
    Board,
    Database,
}

impl ItemKind {
    fn name(self) -> &'static str {
        match self {
            ItemKind::Channel => "channel",
            ItemKind::Issue => "issue",
            ItemKind::Doc => "doc",
            ItemKind::Board => "canvas",
            ItemKind::Database => "database",
        }
    }

    /// `FEATURE_OF`: a database is governed like its pages, by the docs feature.
    fn feature(self) -> Feature {
        match self {
            ItemKind::Channel => Feature::Chat,
            ItemKind::Issue => Feature::Issues,
            ItemKind::Doc | ItemKind::Database => Feature::Docs,
            ItemKind::Board => Feature::Boards,
        }
    }
}

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn forbidden(message: impl Into<String>) -> AppError {
    AppError::app("forbidden", message)
}

fn not_found(message: impl Into<String>) -> AppError {
    AppError::app("not_found", message)
}

/// An id field as TS reads it: missing (or empty) is unset.
fn opt<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// Anyone who can edit something in a project can organise its folders.
fn can_organise(p: &Perms) -> bool {
    [Feature::Chat, Feature::Issues, Feature::Docs, Feature::Boards].iter().any(|f| p.get(*f) == Level::Edit)
}

/// `name.trim().replace(/\s+/g, ' ').slice(0, 60)`, which must leave something.
fn clean_name(name: &str) -> AppResult<String> {
    let joined = name.split(js_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    let n = js_slice(&joined, 60);
    if n.is_empty() {
        return Err(bad("Give the folder a name"));
    }
    Ok(n.to_owned())
}

fn order_of(f: &Doc) -> Option<f64> {
    f.get("order").and_then(Value::as_f64)
}

/// How many folders deep `folder_id` is: 0 for the top of the project.
fn depth_of(all: &Folders, folder_id: Option<&str>) -> usize {
    let mut n = 0;
    let mut f = folder_id.and_then(|f| all.get(f));
    while let Some(folder) = f.filter(|_| n <= MAX_DEPTH) {
        n += 1;
        f = opt(folder, "parentId").and_then(|p| all.get(p));
    }
    n
}

/// The folders directly in `parent_id` (None: the top of the project), by order.
fn siblings<'a>(all: &'a Folders, project_id: &str, parent_id: Option<&str>) -> Vec<&'a Doc> {
    let mut out: Vec<&Doc> =
        all.iter().filter(|f| opt(f, "projectId") == Some(project_id) && opt(f, "parentId") == parent_id).collect();
    out.sort_by(|a, b| order_cmp(order_of(a).unwrap_or(f64::NAN), order_of(b).unwrap_or(f64::NAN)));
    out
}

/// The order a folder added after `siblings` takes: one past the largest. Not the last one's: a folder
/// with no order sorts last, so the new folder would take order 1 and land among the first.
fn next_order(siblings: &[&Doc]) -> f64 {
    siblings.iter().filter_map(|f| order_of(f)).filter(|o| o.is_finite()).reduce(f64::max).unwrap_or(0.0) + 1.0
}

/// The tree with one folder hung from another parent (None: the top of the project).
fn hung_from(all: &Folders, folder_id: &str, parent_id: Option<&str>) -> Folders {
    let rows = all.iter().map(|f| if id(f) == folder_id { with_parent(f, parent_id) } else { f.clone() }).collect();
    Folders::new(rows, all.truncated)
}

fn with_parent(f: &Doc, parent_id: Option<&str>) -> Doc {
    let mut f = f.clone();
    match parent_id {
        Some(p) => f.insert("parentId".into(), json!(p)),
        None => f.remove("parentId"),
    };
    f
}

/// Refuses a change to a project's folders while docs, databases and boards move through it
/// (lib/moves.ts `assertFoldersSettled`): a folder changed half way would leave what is still to
/// move in the wrong one.
pub(super) fn folders_settled(r: &Read, project_id: &str) -> AppResult<()> {
    let project = r.get(Table::Projects, project_id)?;
    if project.is_some_and(|p| truthy(p.get("moving")) || truthy(p.get("movingIn"))) {
        return Err(AppError::app(
            "conflict",
            "Docs, databases and canvases are moving between projects here. Change its folders once they are there.",
        ));
    }
    Ok(())
}

/// Rows a change reads for its own bookkeeping: up to `n` that `keep` takes. They go into no reply.
fn rows_for_change(walk: Walk<impl Iterator<Item = Doc>>, n: usize, keep: impl Fn(&Doc) -> bool) -> Vec<Doc> {
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    walk.visible_page(&anyone, &|_: &Viewer, d: &Doc| keep(d), n).0.into_iter().map(Visible::into_inner).collect()
}

/// What is filed in a folder, read by the folder's own id, in the order it was made. TS reads each
/// table's `by_folderId`, which that table's own migration adds (standing order 17: docs' is T6's
/// docs/001-tables, databases' is databases/001-tables). A table without one yet is scanned on the
/// one field.
fn by_folder<'r, 'c>(r: &'r Read<'c>, table: Table, folder_id: &str) -> AppResult<Walk<Tracked<'r, 'c>>> {
    Ok(match Index::get(table, "by_folderId") {
        Ok(index) => r.walk(&index.eq("folderId", folder_id), Order::Asc, None)?,
        Err(_) => r.scan(table, &[("folderId", json!(folder_id))], Order::Asc, None)?,
    })
}

fn filed_in(r: &Read, table: Table, folder_id: &str, n: usize) -> AppResult<Vec<Doc>> {
    Ok(rows_for_change(by_folder(r, table, folder_id)?, n, |_| true))
}

/// lib/issueActivity.ts `touchIssue`: a change its activity has no line for still raises the revision.
fn touch_issue(w: &Write, issue_id: &str) -> AppResult<()> {
    if let Some(issue) = w.get(Table::Issues, issue_id)? {
        let revision = issue.get("revision").and_then(Value::as_f64).unwrap_or(0.0);
        w.patch(Table::Issues, issue_id, fields(json!({ "revision": js_number(revision + 1.0) })))?;
    }
    Ok(())
}

/// Whether moving an issue out of its folder would strand queue work: its own open job, or an open
/// job that depends on it (lib/workQueueState.ts `queueHolds`).
fn queue_holds(r: &Read, issue: &Doc) -> AppResult<bool> {
    let state = |i: &Doc| i.get("workQueue").and_then(|q| q.get("state")).and_then(Value::as_str).map(str::to_owned);
    if state(issue).is_some_and(|s| OPEN_JOB_STATES.contains(&s.as_str())) {
        return Ok(true);
    }
    if !truthy(issue.get("workQueue")) {
        return Ok(false);
    }
    for open in OPEN_JOB_STATES {
        // TS: lib/workQueueState.ts:18 reads by_projectId_and_queueState, an index on a nested field the store
        // cannot hold. The project's issues in the order they were made, kept to one state, are the same rows.
        let project = issue.get("projectId").cloned().unwrap_or(Value::Null);
        let walk = r.scan(Table::Issues, &[("projectId", project)], Order::Asc, None)?;
        let jobs = rows_for_change(walk, OPEN_JOBS, |j| state(j).as_deref() == Some(open));
        let depends = |j: &Doc| {
            let on = j.get("workQueue").and_then(|q| q.get("dependsOn")).and_then(Value::as_array);
            on.is_some_and(|on| on.iter().any(|x| x.as_str() == Some(id(issue))))
        };
        if jobs.iter().any(depends) {
            return Ok(true);
        }
    }
    Ok(false)
}

/* ------------------------------------------------------------------ making and organising */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    project_id: String,
    #[serde(default, deserialize_with = "optional")]
    parent_id: Option<String>,
    name: String,
}

pub fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateArgs { project_id, parent_id, name } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    if let Some(p) = &parent_id {
        id_arg(p, Table::Folders, "parentId")?;
    }
    let project = w.get(Table::Projects, &project_id)?.ok_or_else(|| not_found("No such project"))?;
    let me = require_member(ctx, w, str_of(&project, "workspaceId"))?;
    Ok(json!(create_folder(ctx, w, &me, &project_id, parent_id.as_deref(), &name)?))
}

/// Make a folder, as the app and the agent API both do it. TS: folders.ts:87 `createFolder`
pub(crate) fn create_folder(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    project_id: &str,
    parent_id: Option<&str>,
    name: &str,
) -> AppResult<String> {
    let project = w.get(Table::Projects, project_id)?.filter(|p| str_of(p, "workspaceId") == str_of(me, "workspaceId"));
    let Some(project) = project else { return Err(not_found("No such project")) };
    let ac = access(ctx, w, me);
    if !can_organise(&ac.perms(Some(id(&project)))?) {
        return Err(forbidden("You need edit access in this project to add folders"));
    }
    folders_settled(w, id(&project))?;
    if let Some(p) = parent_id {
        visible_folder(&ac, p, Some(id(&project)))?;
    }
    let all = ac.folders()?;
    // Every folder in the workspace is read for access checks, so a new one past the read cap would be invisible.
    if all.iter().count() >= FOLDER_LIMIT || all.truncated {
        return Err(bad("This workspace has too many folders to add another"));
    }
    if depth_of(&all, parent_id) >= MAX_DEPTH {
        return Err(bad("Folders go twenty deep at most"));
    }
    let order = next_order(&siblings(&all, id(&project), parent_id));
    let mut doc = fields(json!({
        "workspaceId": me["workspaceId"],
        "projectId": project["_id"],
        "name": clean_name(name)?,
        "order": js_number(order),
    }));
    if let Some(p) = parent_id {
        doc.insert("parentId".into(), json!(p));
    }
    Ok(w.insert(Table::Folders, doc)?)
}

/// The signed-in member, for a folder's workspace. TS: folders.ts:119 `signedIn`
fn signed_in(ctx: &Ctx, w: &Write, folder_id: &str) -> AppResult<Doc> {
    let row = w.get(Table::Folders, folder_id)?.ok_or_else(|| not_found("No such folder"))?;
    require_member(ctx, w, str_of(&row, "workspaceId"))
}

/// A folder the member may organise, and every folder in the workspace. TS: folders.ts:126 `organisable`
fn organisable(ac: &Access, r: &Read, folder_id: &str) -> AppResult<(Doc, Arc<Folders>)> {
    let f = visible_folder(ac, folder_id, None)?;
    if !can_organise(&ac.perms(opt(&f, "projectId"))?) {
        return Err(forbidden("You need edit access in this project to change folders"));
    }
    folders_settled(r, str_of(&f, "projectId"))?;
    Ok((f, ac.folders()?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameArgs {
    folder_id: String,
    name: String,
}

pub fn rename(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let RenameArgs { folder_id, name } = args(a)?;
    id_arg(&folder_id, Table::Folders, "folderId")?;
    let me = signed_in(ctx, w, &folder_id)?;
    rename_folder(ctx, w, &me, &folder_id, &name)?;
    Ok(Value::Null)
}

/// Rename a folder, as the app and the agent API both do it. TS: folders.ts:144 `renameFolder`
pub(crate) fn rename_folder(ctx: &Ctx, w: &Write, me: &Doc, folder_id: &str, name: &str) -> AppResult<()> {
    organisable(&access(ctx, w, me), w, folder_id)?;
    w.patch(Table::Folders, folder_id, fields(json!({ "name": clean_name(name)? })))?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveArgs {
    folder_id: String,
    #[serde(deserialize_with = "required")]
    parent_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    before: Option<String>,
}

/// Nest a folder in another (or, with parentId null, at the top of the project), placed just before `before`.
pub fn move_(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let MoveArgs { folder_id, parent_id, before } = args(a)?;
    id_arg(&folder_id, Table::Folders, "folderId")?;
    for (v, field) in [(&parent_id, "parentId"), (&before, "before")] {
        if let Some(v) = v {
            id_arg(v, Table::Folders, field)?;
        }
    }
    let me = signed_in(ctx, w, &folder_id)?;
    move_folder(ctx, w, &me, &folder_id, parent_id.as_deref(), before.as_deref())?;
    Ok(Value::Null)
}

/// How many folders deep the tree below a folder goes, itself included.
fn height(all: &Folders, folder_id: &str, depth: usize) -> AppResult<usize> {
    // A cycle in the stored tree would recurse for ever, as today's backend would until its stack ran out.
    if depth > FOLDER_LIMIT {
        return Err(AppError::Internal(anyhow::anyhow!("folder {folder_id} is inside itself")));
    }
    let mut below = 0;
    for c in all.iter().filter(|c| opt(c, "parentId") == Some(folder_id)) {
        below = below.max(height(all, id(c), depth + 1)?);
    }
    Ok(1 + below)
}

/// Move a folder, as the app and the agent API both do it. Only an owner or admin may change who can
/// see what is in it by moving it. TS: folders.ts:161 `moveFolder`
pub(crate) fn move_folder(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    folder_id: &str,
    parent_id: Option<&str>,
    before: Option<&str>,
) -> AppResult<()> {
    let ac = access(ctx, w, me);
    let (f, all) = organisable(&ac, w, folder_id)?;
    let project_id = str_of(&f, "projectId");
    let to = parent_id;
    if let Some(to) = to {
        visible_folder(&ac, to, Some(project_id))?;
        let mut x = all.get(to);
        let mut i = 0;
        while let Some(up) = x.filter(|_| i <= MAX_DEPTH) {
            if id(up) == id(&f) {
                return Err(bad("A folder cannot go inside itself"));
            }
            x = opt(up, "parentId").and_then(|p| all.get(p));
            i += 1;
        }
        if depth_of(&all, Some(to)) + height(&all, id(&f), 0)? > MAX_DEPTH {
            return Err(bad("Folders go twenty deep at most"));
        }
    }
    if to != opt(&f, "parentId") && !is_admin(me) && audience_changes(&all, &hung_from(&all, id(&f), to)) {
        return Err(forbidden(ASK_AN_ADMIN));
    }
    let mut list: Vec<Doc> = siblings(&all, project_id, to).into_iter().filter(|x| id(x) != id(&f)).cloned().collect();
    let at = before.map(|b| list.iter().position(|x| id(x) == b));
    // Another folder than one beside where it goes used to put it last, unsaid.
    if let Some(None) = at {
        return Err(bad("before names another folder in the parent it goes to"));
    }
    let at = at.flatten().unwrap_or(list.len());
    list.insert(at, with_parent(&f, to));
    for (i, x) in list.iter().enumerate() {
        let order = (i + 1) as f64;
        if id(x) == id(&f) {
            let parent = to.map_or(Value::Null, |p| json!(p));
            w.patch(Table::Folders, id(&f), fields(json!({ "parentId": parent, "order": js_number(order) })))?;
        } else if order_of(x) != Some(order) {
            w.patch(Table::Folders, id(x), fields(json!({ "order": js_number(order) })))?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetAccessArgs {
    folder_id: String,
    #[serde(deserialize_with = "required")]
    members: Option<Vec<String>>,
}

/// Restrict a folder to some members (owners and admins always see it), or with null open it to the project again.
pub fn set_access(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let SetAccessArgs { folder_id, members } = args(a)?;
    id_arg(&folder_id, Table::Folders, "folderId")?;
    for m in members.iter().flatten() {
        id_arg(m, Table::Members, "members")?;
    }
    let me = signed_in(ctx, w, &folder_id)?;
    set_folder_access(ctx, w, &me, &folder_id, members.as_deref())?;
    Ok(Value::Null)
}

/// Restrict a folder to some members, or open it to everyone with access to its project (None): the
/// browser, and agents over the API. An agent decides as its device's owner, never in a run
/// (`decider_for`). TS: folders.ts:204 `setFolderAccess`
pub(crate) fn set_folder_access(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    folder_id: &str,
    members: Option<&[String]>,
) -> AppResult<()> {
    let (f, all) = organisable(&access(ctx, w, me), w, folder_id)?;
    if !is_admin(&decider_for(ctx, w, me, Decision::Decide)?) {
        return Err(forbidden("Only an owner or admin can choose who sees a folder"));
    }
    let Some(members) = members else {
        w.patch(Table::Folders, folder_id, fields(json!({ "restrictedTo": null })))?;
        return Ok(());
    };
    let above = audience_of(&all, opt(&f, "parentId"));
    let before: HashSet<&str> = f
        .get("restrictedTo")
        .and_then(Value::as_array)
        .map(|l| l.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut seen = HashSet::new();
    let mut out: Vec<&str> = Vec::new();
    for m_id in members.iter().filter(|m| seen.insert(m.as_str())) {
        let m = w
            .get(Table::Members, m_id)?
            .filter(|m| str_of(m, "workspaceId") == str_of(&f, "workspaceId") && !truthy(m.get("removed")));
        let Some(m) = m else { return Err(bad("That person is not in this workspace")) };
        super::support::ordinary(&m)?;
        let name = str_of(&m, "name");
        // An archived agent keeps the access it had until a save leaves it out (the dialog lists it, marked
        // archived), and is never let in afresh.
        if truthy(m.get("archivedAt")) && !before.contains(m_id.as_str()) {
            return Err(bad(format!("{name} is archived. Restore it on the Agents page first.")));
        }
        if let Audience::Only(who) = &above {
            if !who.contains(m_id.as_str()) && !is_admin(&m) {
                return Err(bad(format!("{name} cannot see the folder this one is in")));
            }
        }
        // An agent sees only what its device owner can too (the owner holds its key), so the owner comes first.
        if str_of(&m, "kind") == "agent" {
            let Some(device) = device_for(ctx, w, &m)? else {
                return Err(bad(format!("{name} has no connected device with an owner here, so it cannot be let in")));
            };
            let owner = &device.owner;
            if !is_admin(owner) && !members.iter().any(|x| x == id(owner)) {
                return Err(bad(format!("Add {} first, or pick an agent on a device they own", str_of(owner, "name"))));
            }
        }
        out.push(m_id);
    }
    out.truncate(LIST_MAX);
    w.patch(Table::Folders, folder_id, fields(json!({ "restrictedTo": out })))?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FolderArgs {
    folder_id: String,
}

fn folder_args(a: Value) -> AppResult<String> {
    let FolderArgs { folder_id } = args(a)?;
    id_arg(&folder_id, Table::Folders, "folderId")?;
    Ok(folder_id)
}

/// Delete a folder. Nothing in it is lost: its folders and everything filed in it move up to its parent.
pub fn remove(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let folder_id = folder_args(a)?;
    let me = signed_in(ctx, w, &folder_id)?;
    let moved = remove_folder(ctx, w, &me, &folder_id)?;
    Ok(json!({ "moved": moved }))
}

/// Delete a folder, as the app and the agent API both do it. Returns how many things moved up to its
/// parent. TS: folders.ts:240 `removeFolder`
pub(crate) fn remove_folder(ctx: &Ctx, w: &Write, me: &Doc, folder_id: &str) -> AppResult<usize> {
    let (f, all) = organisable(&access(ctx, w, me), w, folder_id)?;
    let project_id = str_of(&f, "projectId");
    let up = opt(&f, "parentId");
    if !is_admin(me) {
        // Its contents take its parent's audience, and its folders hang from its parent.
        let inside: HashSet<&str> = siblings(&all, project_id, Some(id(&f))).into_iter().map(id).collect();
        let rows = all
            .iter()
            .filter(|x| id(x) != id(&f))
            .map(|x| if inside.contains(id(x)) { with_parent(x, up) } else { x.clone() })
            .collect();
        let after = Folders::new(rows, all.truncated);
        if audience_of(&all, Some(id(&f))) != audience_of(&all, up) || audience_changes(&all, &after) {
            return Err(forbidden(ASK_AN_ADMIN));
        }
    }
    remove_batch(w, &f, &all)
}

// TS: folders.ts:252 `removeRest`
fn remove_rest(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let folder_id = folder_args(a)?;
    if let Some(f) = w.get(Table::Folders, &folder_id)? {
        let ctx = Ctx::new(app, &app.identity);
        let all = folders_of(&ctx, w, str_of(&f, "workspaceId"))?;
        remove_batch(w, &f, &all)?;
    }
    Ok(Value::Null)
}

// TS: folders.ts:262 `removeBatch`
fn remove_batch(w: &Write, f: &Doc, all: &Folders) -> AppResult<usize> {
    super::files_access::rebase_retained_files(w, f, all)?;
    let project_id = str_of(f, "projectId");
    let up = opt(f, "parentId");
    let mut moved = 0;
    let mut order = next_order(&siblings(all, project_id, up));
    for c in siblings(all, project_id, Some(id(f))) {
        let parent = up.map_or(Value::Null, |p| json!(p));
        w.patch(Table::Folders, id(c), fields(json!({ "parentId": parent, "order": js_number(order) })))?;
        order += 1.0;
        moved += 1;
    }
    // What is filed in this folder, read by its own folder id: the rest of the project is irrelevant.
    let folder = up.map_or(Value::Null, |p| json!(p));
    let mut more = false;
    let mut waiting = false;
    // Knowledge App Pages and their widgets are filed like a database, so they move up with it.
    for table in
        [Table::Issues, Table::Channels, Table::Docs, Table::Boards, Table::Databases, Table::UiPages, Table::UiWidgets]
    {
        let rows = filed_in(w, table, id(f), FOLDER_CONTENTS + 1)?;
        more |= rows.len() > FOLDER_CONTENTS;
        for row in rows.iter().take(FOLDER_CONTENTS) {
            if active_deletion(w, id(row))?.is_some() {
                waiting = true;
                continue;
            }
            w.patch(table, id(row), fields(json!({ "folderId": folder })))?;
            if table == Table::Issues {
                touch_issue(w, id(row))?;
            }
            moved += 1;
        }
    }
    more |= move_kept_rows(w, f, up)?;
    if more || waiting {
        let delay = if waiting { 60_000.0 } else { 0.0 };
        scheduler::run_after(w, delay, "folders:removeRest", json!({ "folderId": id(f) }))?;
    } else {
        w.delete(Table::Folders, id(f))?;
    }
    Ok(moved)
}

/// Move rows an earlier import kept aside, with the same bound as the live tables.
fn move_kept_rows(w: &Write, f: &Doc, parent: Option<&str>) -> AppResult<bool> {
    let filed = format!("workspaceId = ?1 and {} = ?2", kept_field("folderId"));
    let workspace_id = str_of(f, "workspaceId");
    let moved = w
        .conn()
        .execute(
            &format!(
                "update importedRows
             set doc = case when ?4 is null then json_remove(doc, '$.folderId') else json_set(doc, '$.folderId', ?4) end
             where id in (select id from importedRows where {filed} limit ?3)"
            ),
            (workspace_id, id(f), FOLDER_CONTENTS as i64, parent),
        )
        .map_err(anyhow::Error::from)?;
    if moved < FOLDER_CONTENTS {
        return Ok(false);
    }
    w.conn()
        .query_row(&format!("select exists(select 1 from importedRows where {filed})"), (workspace_id, id(f)), |row| {
            row.get(0)
        })
        .map_err(|e| anyhow::Error::from(e).into())
}

/// Where something about an issue or channel may be said: a channel no wider than any of the folders
/// given. The preferred channel, else one filed in one of those folders, else the project's general
/// (or its first channel); None when none is narrow enough. T4's reportChannel and T5's agent API
/// call this. TS: folders.ts:305 `channelWithin`
pub(crate) fn channel_within(
    ctx: &Ctx,
    r: &Read,
    workspace_id: &str,
    project_id: Option<&str>,
    folder_ids: &[Option<&str>],
    preferred: Option<&str>,
) -> AppResult<Option<String>> {
    let all = folders_of(ctx, r, workspace_id)?;
    // An absent project is null to the index, as Convex's `eq('projectId', undefined)`.
    let channels = Index::get(Table::Channels, "by_workspaceId_and_projectId")?
        .eq("workspaceId", workspace_id)
        .eq("projectId", project_id.map_or(Value::Null, |p| json!(p)));
    let rows = rows_for_change(r.walk(&channels, Order::Asc, None)?, 200, |_| true);
    let fits =
        |c: &&Doc| !truthy(c.get("archivedAt")) && folder_ids.iter().all(|f| !widens(&all, *f, opt(c, "folderId")));
    let preferred = rows.iter().find(|c| preferred.is_some_and(|p| id(c) == p));
    let filed = rows.iter().filter(|c| opt(c, "folderId").is_some_and(|f| folder_ids.contains(&Some(f))));
    let general = rows.iter().find(|c| str_of(c, "name") == "general");
    let found = preferred.into_iter().chain(filed).chain(general).chain(rows.first()).find(fits);
    Ok(found.map(|c| id(c).to_owned()))
}

/* ------------------------------------------------------------------ filing */

/// Where a kind of thing is kept. TS: folders.ts:337
pub(crate) fn table_of(kind: ItemKind) -> AppResult<Table> {
    Ok(match kind {
        ItemKind::Channel => Table::Channels,
        ItemKind::Issue => Table::Issues,
        ItemKind::Doc => Table::Docs,
        ItemKind::Board => Table::Boards,
        ItemKind::Database => Table::Databases,
    })
}

/// A thing by id, or None when there is none (TS `itemOf`, whose `normalizeId` reads an id of another
/// table as none).
fn item_of(r: &Read, kind: ItemKind, item_id: &str) -> AppResult<Option<Doc>> {
    Ok(r.get(table_of(kind)?, item_id)?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileArgs {
    kind: ItemKind,
    id: String,
    #[serde(deserialize_with = "required")]
    folder_id: Option<String>,
}

pub fn file(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let FileArgs { kind, id: item_id, folder_id } = args(a)?;
    if let Some(f) = &folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let item = item_of(w, kind, &item_id)?.ok_or_else(|| not_found(format!("No such {}", kind.name())))?;
    let me = require_member(ctx, w, str_of(&item, "workspaceId"))?;
    file_item(ctx, w, &me, kind, &item_id, folder_id.as_deref())?;
    Ok(Value::Null)
}

/// Whether a member may see something that can be filed. A page is where its top page or database is.
pub(crate) fn sees_item(ac: &Access, kind: ItemKind, item: &Doc) -> AppResult<bool> {
    if item.get("workspaceId") != ac.me().get("workspaceId") {
        return Ok(false);
    }
    let place = if kind == ItemKind::Doc { ac.list_place(item, None)? } else { Place::of(item) };
    ac.can(&place, kind.feature(), Level::View)
}

/// File a channel, issue, doc, board or database in a folder of its project, or with none take it out.
/// TS: folders.ts:343 `fileItem`
pub(crate) fn file_item(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    kind: ItemKind,
    item_id: &str,
    folder_id: Option<&str>,
) -> AppResult<()> {
    let noun = kind.name();
    let item = item_of(w, kind, item_id)?.filter(|i| str_of(i, "workspaceId") == str_of(me, "workspaceId"));
    let Some(item) = item else { return Err(not_found(format!("No such {noun}"))) };
    if active_deletion(w, item_id)?.is_some() {
        return Err(not_found(format!("No such {noun}")));
    }
    // Access first, so that what is said about the item below goes only to someone who may change it. A page is where
    // its top page or database is filed.
    let ac = access(ctx, w, me);
    let feature = kind.feature();
    let from = opt(&item, "folderId");
    let need_edit = || forbidden(format!("You need edit access to {} here", feature.label()));
    let at = |project: Option<&str>, folder: Option<&str>| Place {
        project_id: project.map(str::to_owned),
        folder_id: folder.map(str::to_owned),
        ..Place::default()
    };
    // A page that cannot be placed (its row or database is archived or gone) counts as restricted, as in a list, so
    // only an admin hears what it is. TS: folders.ts `ac.listPlace(item)`.
    let place = if kind == ItemKind::Doc { ac.list_place(&item, None)? } else { at(opt(&item, "projectId"), from) };
    if !ac.open(place.folder_id.as_deref())? {
        return Err(not_found(format!("No such {noun}")));
    }
    if !ac.can(&place, feature, Level::Edit)? {
        return Err(need_edit());
    }
    let Some(project_id) = opt(&item, "projectId") else {
        return Err(bad("Only things in a project go in its folders"));
    };
    if kind == ItemKind::Doc && (truthy(item.get("databaseRowId")) || truthy(item.get("databaseTemplateId"))) {
        return Err(bad("A row page stays in its database"));
    }
    if kind == ItemKind::Doc && truthy(item.get("parentId")) {
        return Err(bad("A page goes wherever its parent page is; move the top page"));
    }
    if kind == ItemKind::Database && truthy(item.get("archived")) {
        return Err(not_found("No such database"));
    }
    if kind == ItemKind::Channel && str_of(&item, "name") == "general" {
        return Err(bad("Every project keeps its general channel at the top"));
    }
    if let Some(to) = folder_id {
        visible_folder(&ac, to, Some(project_id))?;
        if !ac.can(&at(Some(project_id), Some(to)), feature, Level::Edit)? {
            return Err(need_edit());
        }
    }
    if folder_id == from {
        return Ok(());
    }
    // Queue dependencies and the reviewer's access are checked within one folder.
    if kind == ItemKind::Issue && queue_holds(w, &item)? {
        return Err(AppError::app(
            "conflict",
            "This issue is part of open Work queue jobs. Finish or cancel them before moving it",
        ));
    }
    let all = ac.folders()?;
    if !is_admin(me) && audience_of(&all, from) != audience_of(&all, folder_id) {
        return Err(forbidden(ASK_AN_ADMIN));
    }
    let to = folder_id.map_or(Value::Null, |f| json!(f));
    w.patch(table_of(kind)?, item_id, fields(json!({ "folderId": to })))?;
    if kind == ItemKind::Issue {
        touch_issue(w, item_id)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    kind: ItemKind,
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileManyArgs {
    workspace_id: String,
    items: Vec<Item>,
    #[serde(deserialize_with = "required")]
    folder_id: Option<String>,
}

/// File several things in one folder at once, or take them all out (KOB-146).
pub fn file_many(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let FileManyArgs { workspace_id, items, folder_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(f) = &folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let me = require_member(ctx, w, &workspace_id)?;
    let items: Vec<(ItemKind, String)> = items.into_iter().map(|i| (i.kind, i.id)).collect();
    file_many_for(ctx, w, &me, &items, folder_id.as_deref())
}

/// Each thing is filed as one is, and one that cannot be is skipped, saying why. One id named twice is
/// filed once, as the kind it was last named with. TS: folders.ts:388 `fileManyFor`
pub(crate) fn file_many_for(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    items: &[(ItemKind, String)],
    folder_id: Option<&str>,
) -> AppResult<Value> {
    let mut kind_of: Vec<(&str, ItemKind)> = Vec::new();
    for (kind, item_id) in items {
        match kind_of.iter_mut().find(|(x, _)| *x == item_id) {
            Some(e) => e.1 = *kind,
            None => kind_of.push((item_id, *kind)),
        }
    }
    each_once(&kind_of, "things", |(item_id, kind)| file_item(ctx, w, me, *kind, item_id, folder_id))
}

/// Does `act` to each once (lib/many.ts `eachOnce`, KOB-147). One refused is skipped in the refusal's own
/// words and the rest still go; anything but a refusal fails the call. Each refusal comes before its
/// writes, so a skipped one leaves nothing half done.
fn each_once<T>(ids: &[(&str, T)], what: &str, act: impl Fn(&(&str, T)) -> AppResult<()>) -> AppResult<Value> {
    if ids.len() > MANY_MAX {
        return Err(bad(format!("ids: change at most {MANY_MAX} {what} at once, not {}", ids.len())));
    }
    let mut done = 0;
    let mut skipped = Vec::new();
    for x in ids {
        match act(x) {
            Ok(()) => done += 1,
            Err(AppError::App { message, .. }) => skipped.push(json!({ "id": x.0, "reason": message })),
            Err(e) => return Err(e),
        }
    }
    Ok(json!({ "done": done, "skipped": skipped }))
}

/* ------------------------------------------------------------------ reading */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ContentsArgs {
    project_id: String,
}

/// What is filed in a folder that the reader may list, read by the folder's own id so nothing elsewhere in
/// the project can crowd it out. The folder is open to them, so every row in it is theirs to see.
fn listed_in(r: &Read, viewer: &Viewer, table: Table, folder_id: &str) -> AppResult<Vec<Visible<Doc>>> {
    Ok(by_folder(r, table, folder_id)?.visible_page(viewer, &in_workspace, FOLDER_CONTENTS).0)
}

/// shared/knowledgeStatus.ts `shownStatus`: an approval whose review date has passed shows as overdue.
fn shown_status(doc: &Doc, now: f64) -> Value {
    let status = doc.get("status").and_then(Value::as_str).unwrap_or("draft");
    let due = doc.get("reviewDueAt").and_then(Value::as_f64);
    json!(if status == "approved" && due.is_some_and(|d| d <= now) { "review_overdue" } else { status })
}

/// Copies the fields a row has into a listed item: TS leaves out an `undefined` one.
fn copy(out: &mut Value, row: &Doc, pairs: &[(&str, &str)]) {
    for (to, from) in pairs {
        if let Some(v) = row.get(*from) {
            out[*to] = v.clone();
        }
    }
}

/// What is filed in a project's folders, that this member can see. Unfiled things are on the project's
/// own pages.
pub fn contents(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ContentsArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some(project) = r.get(Table::Projects, &project_id)? else { return Ok(Visible::empty()) };
    let Some((viewer, me)) = seen_member(ctx, r, str_of(&project, "workspaceId"))? else {
        return Ok(Visible::empty());
    };
    let ac = access(ctx, r, me.get());
    let p = ac.perms(Some(&project_id))?;
    if !sees_project(&p) {
        return Ok(Visible::empty());
    }
    let all = ac.folders()?;
    let mut open = Vec::new();
    for f in all.iter().filter(|f| opt(f, "projectId") == Some(project_id.as_str())) {
        if ac.open(Some(id(f)))? {
            open.push(id(f));
        }
    }
    let now = now_ms();
    let mut out: Vec<Visible<Value>> = Vec::new();
    for folder_id in open {
        let item = |kind: &str, row: &Doc| json!({ "kind": kind, "id": row["_id"], "folderId": folder_id });
        if p.chat != Level::None {
            for c in listed_in(r, &viewer, Table::Channels, folder_id)? {
                if !truthy(c.get().get("archivedAt")) {
                    out.push(c.map(|c| {
                        let mut o = item("channel", &c);
                        copy(&mut o, &c, &[("title", "name")]);
                        o
                    }));
                }
            }
        }
        if p.issues != Level::None {
            for i in listed_in(r, &viewer, Table::Issues, folder_id)? {
                out.push(i.map(|i| {
                    let mut o = item("issue", &i);
                    let number = i.get("number").and_then(Value::as_f64).map_or("undefined".into(), js_number_text);
                    o["key"] = json!(format!("{}-{number}", str_of(&project, "key")));
                    copy(&mut o, &i, &[("title", "title"), ("status", "status")]);
                    o
                }));
            }
        }
        if p.docs != Level::None {
            // A top page is filed here; its child pages go wherever it is.
            for d in listed_in(r, &viewer, Table::Docs, folder_id)? {
                let doc = d.get();
                let top = ["databaseRowId", "databaseTemplateId", "archived", "parentId"];
                if top.iter().any(|f| truthy(doc.get(*f))) {
                    continue;
                }
                out.push(d.map(|d| {
                    let mut o = item("doc", &d);
                    copy(&mut o, &d, &[("title", "title"), ("icon", "icon"), ("updatedAt", "updatedAt")]);
                    o["status"] = shown_status(&d, now);
                    o["docType"] = d.get("docType").cloned().unwrap_or(json!("note"));
                    o
                }));
            }
            // TS: folders.ts:455
            for d in listed_in(r, &viewer, Table::Databases, folder_id)? {
                if truthy(d.get().get("archived")) {
                    continue;
                }
                out.push(d.map(|d| {
                    let mut o = item("database", &d);
                    copy(&mut o, &d, &[("title", "name"), ("icon", "icon"), ("rowCount", "rowCount")]);
                    o
                }));
            }
        }
        // TS: folders.ts:458
        if p.boards != Level::None {
            for b in listed_in(r, &viewer, Table::Boards, folder_id)? {
                if !truthy(b.get().get("archived")) {
                    out.push(b.map(|b| {
                        let mut o = item("board", &b);
                        copy(&mut o, &b, &[("title", "name")]);
                        o
                    }));
                }
            }
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// An agent's device owner, named beside it when they are not an owner or admin: it can be let in only
/// with them.
fn owner_fields(out: &mut Value, owner: Option<&Doc>) {
    if let Some(owner) = owner.filter(|o| !is_admin(o)) {
        out["ownerId"] = owner["_id"].clone();
        out["ownerName"] = owner["name"].clone();
    }
}

/// For the access dialog: who could be given a folder (everyone who sees the project and its parent
/// folder), and who has it.
pub fn audience(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let folder_id = folder_args(a)?;
    let Some(row) = r.get(Table::Folders, &folder_id)? else { return Ok(Visible::empty()) };
    let workspace_id = str_of(&row, "workspaceId");
    let Some((viewer, me)) = seen_member(ctx, r, workspace_id)? else { return Ok(Visible::empty()) };
    if !is_admin(me.get()) {
        return Ok(Visible::empty());
    }
    let all = access(ctx, r, me.get()).folders()?;
    let above = audience_of(&all, opt(&row, "parentId"));
    let restricted: Option<Vec<&str>> =
        row.get("restrictedTo").and_then(Value::as_array).map(|l| l.iter().filter_map(Value::as_str).collect());
    let mut people: Vec<Visible<Value>> = Vec::new();
    let eligible: RefCell<HashSet<String>> = RefCell::default();
    let owners: RefCell<HashMap<String, Doc>> = RefCell::default();
    for kind in ["human", "agent"] {
        // Members who could not be let in are passed over without using up the 500.
        let could = |m: &Doc| -> AppResult<bool> {
            let always = is_admin(m);
            if let Audience::Only(who) = &above {
                if !always && !who.contains(id(m)) {
                    return Ok(false);
                }
            }
            if !always && !sees_project(&perms_for(ctx, r, m, opt(&row, "projectId"))?) {
                return Ok(false);
            }
            if kind == "human" {
                return Ok(true);
            }
            // Only agents whose device owner could be let in too (humans come first, so they are known).
            let Some(device) = device_for(ctx, r, m)? else { return Ok(false) };
            if !is_admin(&device.owner) && !eligible.borrow().contains(id(&device.owner)) {
                return Ok(false);
            }
            owners.borrow_mut().insert(id(m).to_owned(), device.owner.clone());
            Ok(true)
        };
        let (rows, _) = ask_page(current_members(r, workspace_id, kind, false)?, &viewer, could, LIST_MAX)?;
        for m in rows {
            let always = is_admin(m.get());
            let member_id = id(m.get()).to_owned();
            eligible.borrow_mut().insert(member_id.clone());
            let avatar = match opt(m.get(), "userId") {
                Some(u) => r.get(Table::Users, u)?.and_then(|u| u.get("avatarUrl").cloned()),
                None => None,
            };
            let chosen = always || restricted.as_ref().is_none_or(|l| l.contains(&member_id.as_str()));
            let owner = owners.borrow().get(&member_id).cloned();
            people.push(m.map(|m| {
                let mut o = json!({
                    "_id": m["_id"], "name": m["name"], "kind": kind, "role": m["role"], "always": always, "chosen": chosen,
                });
                if let Some(a) = avatar {
                    o["avatarUrl"] = a;
                }
                owner_fields(&mut o, owner.as_ref());
                o
            }));
        }
    }
    // An archived agent already let in is listed so a save can take it out, and is never offered afresh.
    for member_id in restricted.iter().flatten() {
        let m = r.get(Table::Members, member_id)?.filter(|m| {
            !truthy(m.get("removed")) && truthy(m.get("archivedAt")) && str_of(m, "workspaceId") == workspace_id
        });
        let Some(m) = m else { continue };
        let owner = device_for(ctx, r, &m)?.map(|d| d.owner.clone());
        let Some(m) = check(&viewer, m, &in_workspace) else { continue };
        people.push(m.map(|m| {
            let mut o = json!({
                "_id": m["_id"], "name": m["name"], "kind": m["kind"], "role": m["role"],
                "always": false, "chosen": true, "archived": true,
            });
            owner_fields(&mut o, owner.as_ref());
            o
        }));
    }
    let inherited = above != Audience::All;
    let Some(folder) = check(&viewer, row, &in_workspace) else { return Ok(Visible::empty()) };
    Ok(folder
        .zip(Visible::from_rows(people).flatten())
        .map(|(folder, people)| json!({ "folder": folder, "inherited": inherited, "people": people })))
}

#[cfg(test)]
mod tests {
    use krnl_store::sign_in::{self, Via};
    use krnl_store::test_support::test_dir;
    use krnl_store::Store;

    use super::*;
    use crate::{App, Identity};

    #[test]
    fn siblings_with_a_missing_order_sort_without_panicking_and_go_last() {
        // An imported workspace can carry folders with no `order`. Comparing them as NaN is not a
        // total order, which the standard sort panics on once there are about 20 siblings.
        let rows: Vec<Doc> = (0..40)
            .map(|i| {
                let mut f = json!({ "_id": format!("f{i}"), "projectId": "p" });
                if i % 3 != 0 {
                    f["order"] = json!(40 - i);
                }
                f.as_object().unwrap().clone()
            })
            .collect();
        let all = Folders::new(rows, false);
        let sorted: Vec<&str> = siblings(&all, "p", None).into_iter().map(|f| str_of(f, "_id")).collect();
        let ordered: Vec<f64> = sorted.iter().filter_map(|f| order_of(all.get(f).unwrap())).collect();
        assert!(ordered.windows(2).all(|w| w[0] <= w[1]), "{sorted:?}");
        assert_eq!(
            &sorted[ordered.len()..],
            &["f0", "f3", "f6", "f9", "f12", "f15", "f18", "f21", "f24", "f27", "f30", "f33", "f36", "f39"]
        );
        // A folder added after them goes past the largest order, not to 1 after the last (order-less) one.
        assert_eq!(next_order(&siblings(&all, "p", None)), 40.0);
        assert_eq!(next_order(&[]), 1.0);
    }

    fn put(app: &App, table: Table, v: Value) -> String {
        app.store
            .write(|w| {
                let token = v.get("tokenIdentifier").and_then(Value::as_str).map(str::to_owned);
                let id = w.insert(table, fields(v))?;
                if let (Table::Users, Some(token)) = (table, token) {
                    sign_in::bind(w, &token, &id, Via::Ensure)?;
                }
                Ok(id)
            })
            .unwrap()
    }

    /// folders.ts:300 has no test of its own: T4's reportChannel and T5's agent API rely on this order.
    #[test]
    fn a_channel_within_is_the_preferred_then_a_filed_then_general_then_the_first_and_never_wider() {
        let dir = test_dir("krnl-channel-within-");
        let me = Identity { token_identifier: "local|rohan".into(), name: "Rohan".into(), email: String::new() };
        let app = App::new(Store::open_for_test(&dir.path().join("krnl.db"), &[6u8; 32]).unwrap(), me, None);
        let user = put(&app, Table::Users, json!({ "tokenIdentifier": "local|rohan", "name": "Rohan" }));
        let ws = put(&app, Table::Workspaces, json!({ "name": "Studio", "color": "#000", "createdBy": user }));
        let owner = put(
            &app,
            Table::Members,
            json!({ "workspaceId": ws, "kind": "human", "userId": user, "name": "Rohan", "role": "owner" }),
        );
        let project = put(&app, Table::Projects, json!({ "workspaceId": ws, "name": "Launch", "key": "LAU" }));
        let quiet = put(&app, Table::Projects, json!({ "workspaceId": ws, "name": "Quiet", "key": "QUI" }));
        let folder = |name: &str, p: &str, restricted: bool| {
            let mut f = json!({ "workspaceId": ws, "projectId": p, "name": name, "order": 1 });
            if restricted {
                f["restrictedTo"] = json!([owner]);
            }
            put(&app, Table::Folders, f)
        };
        let secret = folder("Secret", &project, true);
        let open = folder("Open", &project, false);
        let channel = |name: &str, p: Option<&str>, folder: Option<&str>, archived: bool| {
            let mut c = json!({ "workspaceId": ws, "name": name });
            if let Some(p) = p {
                c["projectId"] = json!(p);
            }
            if let Some(f) = folder {
                c["folderId"] = json!(f);
            }
            if archived {
                c["archivedAt"] = json!(1);
            }
            put(&app, Table::Channels, c)
        };
        let first = channel("first", Some(&project), Some(&open), false);
        let general = channel("general", Some(&project), None, false);
        let hidden = channel("hidden", Some(&project), Some(&secret), false);
        let gone = channel("gone", Some(&project), Some(&secret), true);
        let quiet_general = channel("general", Some(&quiet), None, false);
        let lobby = channel("lobby", None, None, false);

        let within = |p: Option<&str>, folders: &[Option<&str>], preferred: Option<&str>| {
            let ctx = Ctx::new(&app, &app.identity);
            app.store.read(|r| Ok(channel_within(&ctx, r, &ws, p, folders, preferred)?)).unwrap()
        };
        let id = |s: &String| Some(s.clone());
        // Nothing restricted: the preferred channel, else general, else the first.
        assert_eq!(within(Some(&project), &[None], Some(&first)), id(&first));
        assert_eq!(within(Some(&project), &[None, None], None), id(&general));
        assert_eq!(within(Some(&quiet), &[None], None), id(&quiet_general));
        // An issue in a restricted folder: the open preferred channel and general are wider, so the one
        // filed there; an archived one never.
        assert_eq!(within(Some(&project), &[Some(&secret)], Some(&general)), id(&hidden));
        assert_eq!(within(Some(&project), &[Some(&secret)], Some(&gone)), id(&hidden));
        // No channel in that project is narrow enough.
        assert_eq!(within(Some(&quiet), &[Some(&secret)], None), None);
        // No project: the workspace's own channels.
        assert_eq!(within(None, &[None], None), id(&lobby));
    }

    // TS: folders.test.ts "filing something says nothing about it to someone who may not change it"
    #[test]
    fn filing_something_says_nothing_about_it_to_someone_who_may_not_change_it() {
        use crate::functions::world::World;
        let w = World::new("file-says-nothing");
        let (priya, priya_id) = w.join("priya");
        let (sam, sam_id) = w.join("sam");
        let res = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "ResumeGuru" }));
        let closed = w.ok(&w.owner, "folders:create", json!({ "projectId": res, "name": "Admin" }));
        w.ok(&w.owner, "folders:setAccess", json!({ "folderId": closed, "members": [priya_id] }));
        let doc = w.ok(&priya, "docs:create", json!({ "workspaceId": w.ws, "projectId": res, "title": "Salaries" }));
        let child = json!({ "workspaceId": w.ws, "projectId": res, "parentId": doc, "title": "Bands" });
        let child = w.ok(&priya, "docs:create", child);
        w.ok(&w.owner, "folders:file", json!({ "kind": "doc", "id": doc, "folderId": closed }));
        // Sam cannot see the page, so he hears only that there is no such page, not where it must go.
        let out = json!({ "kind": "doc", "id": child, "folderId": null });
        let said = w.refused(&sam, "folders:file", out.clone());
        assert!(said.contains("No such doc"), "{said}");
        let said = w.refused(&priya, "folders:file", out);
        assert!(said.contains("parent page"), "{said}");
        // Only someone who may still change a project hears that it is being deleted. Once it is going that is an
        // owner or admin: everyone else has no access to it (live_project), whatever they could do before.
        let view = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
        w.ok(&w.owner, "members:setAccess", json!({ "memberId": sam_id, "projectId": res, "perms": view }));
        w.patch(Table::Projects, res.as_str().unwrap(), json!({ "deletingAt": 1_700_000_000_000_i64 }));
        let rename = json!({ "projectId": res, "name": "Renamed" });
        let said = w.refused(&sam, "projects:update", rename.clone());
        assert!(said.contains("You cannot change this project"), "{said}");
        let said = w.refused(&priya, "projects:update", rename.clone());
        assert!(said.contains("You cannot change this project"), "{said}");
        let said = w.refused(&w.owner, "projects:update", rename);
        assert!(said.contains("being deleted for good"), "{said}");
    }

    // TS: folders.ts `file` places a page with `listPlace`, so one that cannot be placed is restricted.
    #[test]
    fn filing_a_row_page_that_cannot_be_placed_says_what_it_is_only_to_an_admin() {
        use crate::functions::world::World;
        let w = World::new("file-unplaced-row");
        let (sam, _) = w.join("sam");
        let res = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "ResumeGuru" }));
        let doc = w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "projectId": res, "title": "Row" }));
        // A row's page whose row is gone, as after the row or its database is archived.
        w.patch(Table::Docs, doc.as_str().unwrap(), json!({ "databaseRowId": doc }));
        let out = json!({ "kind": "doc", "id": doc, "folderId": null });
        let said = w.refused(&sam, "folders:file", out.clone());
        assert!(said.contains("No such doc"), "{said}");
        let said = w.refused(&w.owner, "folders:file", out);
        assert!(said.contains("A row page stays in its database"), "{said}");
    }

    /// The desktop walk (KOB-187) saw a page made in a folder missing from the sidebar until a later refresh.
    /// What is filed in a folder is read by the folder's id (folders.ts:428), and a page made there or filed
    /// there names the folder in its row, which a write announces on the folder's id too (runtime.ts:294): so
    /// the client's rule (a topic it read, and a table it read there) re-runs the sidebar. Today's backend,
    /// run on the same calls, reads and announces the same scopes and tables.
    #[test]
    fn a_page_or_database_made_or_filed_in_a_folder_wakes_what_the_folder_holds() {
        use crate::functions::world::World;
        use krnl_store::Scopes;
        let w = World::new("folder-contents-wake");
        let p = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Launch" }));
        let f = w.ok(&w.owner, "folders:create", json!({ "projectId": p, "name": "Plans" }));
        w.ok(&w.owner, "issues:create", json!({ "projectId": p, "folderId": f, "title": "Ship" }));
        let ctx = Ctx::new(&w.app, &w.owner);
        let read = || {
            let (v, reads) = w
                .app
                .store
                .read_tracked(|r| Ok(contents(&ctx, r, json!({ "projectId": p })).map(Visible::into_inner)?))
                .unwrap();
            let kinds: Vec<String> = v.as_array().unwrap().iter().map(|i| i["kind"].as_str().unwrap().into()).collect();
            (kinds, reads)
        };
        let write = |path: &str, a: Value| {
            let Some(Run::Mutation(m)) = crate::functions::find(path, "mutation") else { panic!("{path}") };
            w.app.store.write_tracked(|wr| m(&ctx, wr, a).map_err(anyhow::Error::from)).unwrap()
        };
        // backend/client.ts invalidate: a write wakes a query that read one of its tables on one of its topics.
        let wakes = |reads: &Scopes, writes: &Scopes| {
            let (heard, wrote) = w
                .app
                .store
                .read(|r| Ok((w.app.topics.deps(r, reads, None)?, w.app.topics.deps(r, writes, None)?)))
                .unwrap();
            wrote.iter().any(|x| {
                heard.iter().any(|d| {
                    d["topic"] == x["topic"]
                        && d["tables"].as_array().unwrap().iter().any(|t| x["tables"].as_array().unwrap().contains(t))
                })
            })
        };
        let (kinds, reads) = read();
        assert_eq!(kinds, ["issue"]);
        let made = json!({ "workspaceId": w.ws, "projectId": p, "folderId": f, "title": "Notes" });
        let (_, writes) = write("docs:create", made);
        assert!(wakes(&reads, &writes), "a page made in the folder wakes the sidebar");
        let (kinds, reads) = read();
        assert_eq!(kinds, ["issue", "doc"]);
        let (loose, _) = write("docs:create", json!({ "workspaceId": w.ws, "projectId": p, "title": "Loose" }));
        let (_, writes) = write("folders:file", json!({ "kind": "doc", "id": loose, "folderId": f }));
        assert!(wakes(&reads, &writes), "a page filed in the folder wakes the sidebar");
        let (kinds, reads) = read();
        assert_eq!(kinds, ["issue", "doc", "doc"]);
        let database = json!({ "workspaceId": w.ws, "projectId": p, "folderId": f, "name": "Leads" });
        let (_, writes) = write("databases:create", database);
        assert!(wakes(&reads, &writes), "a database made in the folder wakes the sidebar");
        assert_eq!(read().0, ["issue", "doc", "doc", "database"]);
    }
}
