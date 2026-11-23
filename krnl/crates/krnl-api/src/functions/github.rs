//! GitHub in KRNL OS (docs/github.md): what a project has connected, connecting and disconnecting repositories, the
//! merged pull requests connecting one found and deciding them, and the GitHub issues an import copies in. KRNL OS only
//! reads GitHub; the functions that ask it are in github_actions.rs. TS: hub/convex/github.ts

use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::agent_api::names::issue_at;
use super::agent_api::shapes::template;
use super::args::{args, id_arg};
use super::github_lib::{has_done_when, hosted_config};
use super::github_management::managed;
use super::github_store::{
    drop_repo, installations, project_repo, project_repos, standalone_write, take, workspace_installation,
    REPOS_PER_PROJECT,
};
use super::issues::{
    add_activity_by, create_issue, move_from_github, By, CreateIssueArgs, Created, GitHubCause, LABELS_MAX, LABEL_MAX,
};
use super::js::{js_len, js_number, js_number_text, js_slice, js_trim, truthy};
use super::project_keys::had_key;
use super::scan::take_visible;
use super::{fields, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, decider_for, in_workspace, is_admin, live_project, member_of, require_member,
    take as take_where, unique, viewer_for, Access, Decision, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};

#[cfg(test)]
pub(crate) mod tests;

pub const FUNCTIONS: Functions = &[
    ("github:forProject", Run::Query(for_project)),
    ("github:proposals", Run::Query(proposals)),
    ("github:unlinkRepo", Run::Mutation(unlink_repo)),
    ("github:setAutomation", Run::Mutation(set_automation)),
    ("github:dismissStray", Run::Mutation(dismiss_stray)),
    ("github:acceptProposals", Run::Mutation(accept_proposals)),
    ("github:dismissProposals", Run::Mutation(dismiss_proposals)),
];

/// One row per repository, and a project's repositories are few: dismissed ones are hidden, not deleted.
/// TS: github.ts:94 STRAYS_SHOWN
const STRAYS_SHOWN: usize = 20;
/// TS: github.ts:448 PROPOSALS_SHOWN
const PROPOSALS_SHOWN: usize = 50;
/// The most proposals one page reads, however many it passes over. TS: github.ts:596 (takeVisible's budget)
const PROPOSALS_READ: usize = 500;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

/// `{ projectId: v.id('projects') }`, checked as the validator checks it.
pub(crate) fn project_args(a: Value) -> AppResult<String> {
    let ProjectArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    Ok(project_id)
}

/// The fields of `d` named, those it has: a field left undefined is left out, as Convex returns it.
fn pick(d: &Doc, keys: &[&str]) -> Map<String, Value> {
    keys.iter().filter_map(|k| d.get(*k).map(|v| ((*k).to_owned(), v.clone()))).collect()
}

/// `d[key]`: null when it has none.
fn field(d: &Doc, key: &str) -> Value {
    d.get(key).cloned().unwrap_or(Value::Null)
}

/// `x ?? fallback` for a field.
fn or(d: &Doc, key: &str, fallback: bool) -> Value {
    d.get(key).filter(|v| !v.is_null()).cloned().unwrap_or(Value::Bool(fallback))
}

/// A project whose issues the signed-in member, or the agent `as_member`, can see.
struct Readable<'a> {
    viewer: Viewer,
    me: Doc,
    project: Visible<Doc>,
    ac: Access<'a>,
}

// TS: github.ts:55-62 (readable)
fn readable<'a>(
    ctx: &'a Ctx<'a>,
    r: &'a Read<'a>,
    project_id: &str,
    as_member: Option<&Doc>,
) -> AppResult<Option<Readable<'a>>> {
    let Some(project) = r.get(Table::Projects, project_id)? else { return Ok(None) };
    if as_member.is_some_and(|m| str_of(&project, "workspaceId") != str_of(m, "workspaceId")) {
        return Ok(None);
    }
    let me = match as_member {
        Some(m) => m.clone(),
        None => match member_of(ctx, r, str_of(&project, "workspaceId"))? {
            Some(m) => m,
            None => return Ok(None),
        },
    };
    let ac = access(ctx, r, &me);
    if ac.perms(Some(project_id))?.issues < Level::View {
        return Ok(None);
    }
    let viewer = viewer_for(&me);
    let Some(project) = check(&viewer, project, &in_workspace) else { return Ok(None) };
    Ok(Some(Readable { viewer, me, project, ac }))
}

/// What a project has connected, and, for those who manage it, the GitHub accounts KRNL OS is installed on.
// TS: github.ts:96-115 (forProject)
fn for_project(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let project_id = project_args(a)?;
    for_project_for(ctx, r, &project_id, None)
}

/// A project's GitHub connection as its page shows it: the browser's, or an agent's with `as_member` (KOB-140), which
/// may manage it when its device's owner may. Null when the issues there are hidden.
// TS: github.ts:117-166 (forProjectFor)
pub(crate) fn for_project_for(ctx: &Ctx, r: &Read, project_id: &str, as_member: Option<&Doc>) -> Reply {
    let Some(p) = readable(ctx, r, project_id, as_member)? else { return Ok(Visible::empty()) };
    // In a run nobody decides, so the page reads as a viewer's.
    let decider = match as_member {
        Some(m) => decider_for(ctx, r, m, Decision::Decide).ok(),
        None => Some(p.me.clone()),
    };
    let can_manage = decider.as_ref().is_some_and(is_admin);
    let all = installations(r, str_of(p.project.get(), "workspaceId"))?;
    let strays = if can_manage {
        let range = Index::get(Table::GithubStrays, "by_projectId_and_repoId")?.eq("projectId", project_id);
        take(r, &range, Order::Asc, STRAYS_SHOWN)?
    } else {
        Vec::new()
    };
    let configured = hosted_config(ctx.app).is_some();
    let repos: Vec<Value> = project_repos(r, project_id)?
        .iter()
        .map(|x| Value::Object(pick(x, &["_id", "fullName", "defaultBranch", "private", "automation"])))
        .collect();
    let shown: Vec<Value> = if can_manage {
        all.iter()
            .map(|i| {
                let mut o = pick(i, &["installationId", "account", "accountType"]);
                o.insert("suspended".into(), or(i, "suspended", false));
                Value::Object(o)
            })
            .collect()
    } else {
        Vec::new()
    };
    let installed = all.iter().any(|i| !truthy(i.get("suspended")));
    let strays: Vec<Value> = strays
        .iter()
        .filter(|x| !truthy(x.get("dismissed")))
        .map(|x| Value::Object(pick(x, &["_id", "installationId", "repoId", "repo", "number", "url", "key"])))
        .collect();
    let interrupted = if can_manage && as_member.is_none() {
        super::github_connection::read(r, project_id, str_of(&p.me, "_id"))?.interrupted()
    } else {
        false
    };
    Ok(p.project.map(|project| {
        let mut reply = json!({
            "configured": configured,
            "canManage": can_manage,
            "repos": repos,
            "installations": shown,
            "installed": installed,
            "noRepository": or(&project, "noRepository", false),
            "strays": strays,
        });
        if interrupted {
            reply["connectionInterrupted"] = Value::Bool(true);
        }
        reply
    }))
}

/// What connecting a repository found: merged pull requests that finish issues here still open, newest first.
// TS: github.ts:565-570 (proposals)
fn proposals(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let project_id = project_args(a)?;
    proposals_for(ctx, r, &project_id, None)
}

// TS: github.ts:572-614 (proposalsFor)
pub(crate) fn proposals_for(ctx: &Ctx, r: &Read, project_id: &str, as_member: Option<&Doc>) -> Reply {
    let Some(p) = readable(ctx, r, project_id, as_member)? else { return Ok(Visible::empty()) };
    // Those whose issue has since been finished, moved away or hidden from this person are passed over.
    let issues: RefCell<HashMap<String, Doc>> = RefCell::default();
    let keep = |proposal: &Doc| -> AppResult<bool> {
        let Some(issue) = r.get(Table::Issues, str_of(proposal, "issueId"))? else { return Ok(false) };
        let status = str_of(&issue, "status");
        if str_of(&issue, "projectId") != project_id || status == "done" || status == "canceled" {
            return Ok(false);
        }
        if !p.ac.can(&Place::of(&issue), Feature::Issues, Level::View)? {
            return Ok(false);
        }
        issues.borrow_mut().insert(str_of(&issue, "_id").to_owned(), issue);
        Ok(true)
    };
    // A check that fails ends the walk, as a thrown error ends `takeVisible`.
    let failed: RefCell<Option<AppError>> = RefCell::default();
    let range = Index::get(Table::GithubProposals, "by_projectId_and_mergedAt")?.eq("projectId", project_id);
    let walk = r.walk(&range, Order::Desc, None)?.take_while(|_| failed.borrow().is_none());
    let policy = |v: &Viewer, d: &Doc| {
        in_workspace(v, d)
            && keep(d).unwrap_or_else(|e| {
                *failed.borrow_mut() = Some(e);
                false
            })
    };
    let (rows, _) = take_visible(walk, &p.viewer, PROPOSALS_SHOWN, &policy, Some(PROPOSALS_READ));
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    let can_accept = p.ac.perms(Some(project_id))?.issues >= Level::Edit;
    let issues = issues.into_inner();
    let project_key = template(p.project.get().get("key"));
    let rows: Vec<Visible<Value>> = rows
        .into_iter()
        .map(|row| {
            row.map(|proposal| {
                let issue = &issues[str_of(&proposal, "issueId")];
                let mut o = pick(&proposal, &["_id", "repo", "number", "url", "title", "author", "mergedAt"]);
                o.insert("issueId".into(), json!(str_of(issue, "_id")));
                o.insert("key".into(), json!(format!("{project_key}-{}", template(issue.get("number")))));
                for (to, from) in [("issueTitle", "title"), ("status", "status")] {
                    if let Some(v) = issue.get(from) {
                        o.insert(to.into(), v.clone());
                    }
                }
                let to =
                    if has_done_when(issue.get("description").and_then(Value::as_str)) { "in_review" } else { "done" };
                o.insert("to".into(), json!(to));
                Value::Object(o)
            })
        })
        .collect();
    let rows = Visible::from_rows(rows).flatten();
    Ok(p.project.zip(rows).map(|(_, rows)| json!({ "canAccept": can_accept, "rows": rows })))
}

/// Whether merging a pull request moves this project's issues: a repository is connected to it with moving issues on
/// (KOB-128). Without one, an agent sets the status itself after the merge. TS: lib/mergeMoves.ts:6-12 (mergesMove)
pub(crate) fn merges_move(r: &Read, project_id: &str) -> AppResult<bool> {
    Ok(project_repos(r, project_id)?.iter().any(|x| truthy(x.get("automation"))))
}

/* ------------------------------------------------------------------ connecting (G3) */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IdArgs {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AutomationArgs {
    id: String,
    automation: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IdsArgs {
    ids: Vec<String>,
}

/// An installation GitHub has said the person may use, as /api/github/setup passes it. TS: github.ts:187-193
pub(crate) struct Installed<'a> {
    pub(crate) workspace_id: &'a str,
    pub(crate) member_id: &'a str,
    pub(crate) installation_id: f64,
    pub(crate) account: &'a str,
    pub(crate) account_type: &'a str,
}

/// Called from /api/github/setup once GitHub has said the person may use this installation.
// TS: github.ts:185-218 (saveInstallation)
pub(crate) fn save_installation(w: &Write, a: &Installed) -> AppResult<()> {
    save_installation_in(w, a, false)
}

fn save_installation_in(w: &Write, a: &Installed, shared: bool) -> AppResult<()> {
    let workspace_id = is_id_of(a.workspace_id, Table::Workspaces).then_some(a.workspace_id);
    let me = if is_id_of(a.member_id, Table::Members) { w.get(Table::Members, a.member_id)? } else { None };
    let me = me.filter(|me| {
        workspace_id.is_some_and(|ws| str_of(me, "workspaceId") == ws) && !truthy(me.get("removed")) && is_admin(me)
    });
    let (Some(workspace_id), Some(me)) = (workspace_id, me) else {
        return Err(AppError::app("forbidden", "Only an owner or admin can connect GitHub"));
    };
    let had = if shared {
        workspace_installation(w, workspace_id, a.installation_id)?
    } else {
        standalone_write(w)?;
        unique(w, Table::GithubInstallations, &[("installationId", js_number(a.installation_id))])?
    };
    if had.as_ref().is_some_and(|had| str_of(had, "workspaceId") != workspace_id) {
        let taken = format!("KRNL OS on {} is already connected to another workspace", a.account);
        return Err(AppError::app("conflict", taken));
    }
    match had {
        Some(had) => {
            let named = fields(json!({ "account": a.account, "accountType": a.account_type }));
            w.patch(Table::GithubInstallations, str_of(&had, "_id"), named)?;
        }
        None => {
            w.insert(
                Table::GithubInstallations,
                fields(json!({ "workspaceId": workspace_id, "installationId": js_number(a.installation_id),
                               "account": a.account, "accountType": a.account_type, "addedBy": str_of(&me, "_id") })),
            )?;
        }
    }
    Ok(())
}

/// A repository to connect, as GitHub described it. TS: github.ts:329-337 (saveRepo's args)
pub(crate) struct RepoToSave<'a> {
    pub(crate) project_id: &'a str,
    pub(crate) installation_id: f64,
    pub(crate) repo_id: f64,
    pub(crate) full_name: &'a str,
    pub(crate) default_branch: &'a str,
    pub(crate) private: bool,
}

/// Connects a repository to a project: its id, and whether it is newly connected. `as_member` is an agent over the
/// API. TS: github.ts:328-371 (saveRepo)
pub(crate) fn save_repo(ctx: &Ctx, w: &Write, a: &RepoToSave, as_member: Option<&Doc>) -> AppResult<(String, bool)> {
    save_repo_in(ctx, w, a, as_member, false)
}

fn save_repo_in(
    ctx: &Ctx,
    w: &Write,
    a: &RepoToSave,
    as_member: Option<&Doc>,
    shared: bool,
) -> AppResult<(String, bool)> {
    let (project, me) = managed(ctx, w, a.project_id, as_member)?;
    let inst = if shared {
        workspace_installation(w, str_of(&project, "workspaceId"), a.installation_id)?
    } else {
        standalone_write(w)?;
        unique(w, Table::GithubInstallations, &[("installationId", js_number(a.installation_id))])?
    };
    if inst.is_none_or(|i| str_of(&i, "workspaceId") != str_of(&project, "workspaceId")) {
        return Err(AppError::app("forbidden", "That GitHub account is not connected to this workspace"));
    }
    let repos = project_repos(w, a.project_id)?;
    let had = if shared {
        project_repo(w, a.project_id, a.repo_id)?
    } else {
        repos.iter().find(|r| r.get("repoId").and_then(Value::as_f64) == Some(a.repo_id)).cloned()
    };
    if let Some(had) = had {
        return Ok((str_of(&had, "_id").to_owned(), false));
    }
    if repos.len() >= REPOS_PER_PROJECT {
        return Err(AppError::app(
            "bad_request",
            format!("A project can have at most {REPOS_PER_PROJECT} repositories"),
        ));
    }
    // What it said about this repository while it was not connected is answered now.
    let stray =
        unique(w, Table::GithubStrays, &[("projectId", json!(a.project_id)), ("repoId", js_number(a.repo_id))])?;
    if let Some(stray) = stray {
        w.delete(Table::GithubStrays, str_of(&stray, "_id"))?;
    }
    let id = w.insert(
        Table::GithubRepos,
        fields(json!({
            "workspaceId": str_of(&project, "workspaceId"),
            "projectId": a.project_id,
            "installationId": js_number(a.installation_id),
            "repoId": js_number(a.repo_id),
            "fullName": a.full_name,
            "defaultBranch": a.default_branch,
            "private": a.private,
            "automation": true,
            "addedBy": str_of(&me, "_id"),
        })),
    )?;
    Ok((id, true))
}

/// A connected repository, and the member who manages its project. TS: github.ts:373-378 (managedRepo)
pub(crate) fn managed_repo(ctx: &Ctx, r: &Read, id: &str, as_member: Option<&Doc>) -> AppResult<(Doc, Doc)> {
    let repo =
        r.get(Table::GithubRepos, id)?.ok_or_else(|| AppError::app("not_found", "That repository is not connected"))?;
    let (_, me) = managed(ctx, r, str_of(&repo, "projectId"), as_member)?;
    Ok((repo, me))
}

/// Disconnects a repository. What it already linked stays, as a record of the work. TS: github.ts:380-388
fn unlink_repo(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let IdArgs { id } = args(a)?;
    id_arg(&id, Table::GithubRepos, "id")?;
    unlink_repo_for(ctx, w, &id, None)?;
    Ok(Value::Null)
}

/// The app's mutations below and the agent API (KOB-140) share these; `as_member` is an agent over the API.
// TS: github.ts:390-394 (unlinkRepoFor)
pub(crate) fn unlink_repo_for(ctx: &Ctx, w: &Write, id: &str, as_member: Option<&Doc>) -> AppResult<()> {
    managed_repo(ctx, w, id, as_member)?;
    standalone_write(w)?;
    drop_repo(w, id)
}

// TS: github.ts:396-403 (setAutomation)
fn set_automation(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let AutomationArgs { id, automation } = args(a)?;
    id_arg(&id, Table::GithubRepos, "id")?;
    set_automation_for(ctx, w, &id, automation, None)?;
    Ok(Value::Null)
}

// TS: github.ts:405-408 (setAutomationFor)
pub(crate) fn set_automation_for(
    ctx: &Ctx,
    w: &Write,
    id: &str,
    automation: bool,
    as_member: Option<&Doc>,
) -> AppResult<()> {
    managed_repo(ctx, w, id, as_member)?;
    standalone_write(w)?;
    patch_automation(w, id, automation)
}

fn patch_automation(w: &Write, id: &str, automation: bool) -> AppResult<()> {
    w.patch(Table::GithubRepos, id, fields(json!({ "automation": automation })))?;
    Ok(())
}

/// An owner or admin says a repository that named this project's issues is not for this project.
// TS: github.ts:425-435 (dismissStray)
fn dismiss_stray(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let IdArgs { id } = args(a)?;
    id_arg(&id, Table::GithubStrays, "id")?;
    let Some(stray) = w.get(Table::GithubStrays, &id)? else { return Ok(Value::Null) };
    dismiss_stray_for(ctx, w, &stray, None)?;
    Ok(Value::Null)
}

// TS: github.ts:437-440 (dismissStrayFor)
pub(crate) fn dismiss_stray_for(ctx: &Ctx, w: &Write, stray: &Doc, as_member: Option<&Doc>) -> AppResult<()> {
    managed(ctx, w, str_of(stray, "projectId"), as_member)?;
    standalone_write(w)?;
    patch_dismissed(w, str_of(stray, "_id"))
}

fn patch_dismissed(w: &Write, id: &str) -> AppResult<()> {
    w.patch(Table::GithubStrays, id, fields(json!({ "dismissed": true })))?;
    Ok(())
}

/* ------------------------------------------------------------------ backfill (KOB-128) */

/// The most proposals one connection makes. TS: github.ts:447 PROPOSALS_MADE
const PROPOSALS_MADE: usize = 200;

/// A pull request merged in a newly connected repository that says it finishes issues. TS: github.ts:461-468
/// (mergedPull)
pub(crate) struct MergedPull {
    pub(crate) number: f64,
    pub(crate) url: String,
    pub(crate) title: String,
    pub(crate) author: Option<String>,
    pub(crate) merged_at: f64,
    pub(crate) keys: Vec<String>,
}

/// The link a pull request already made to this issue, if any. TS: github.ts:498-504 (linkedPull)
fn linked_pull(r: &Read, issue_id: &str, repo_id: &Value, number: &Value) -> AppResult<Option<Doc>> {
    let range = Index::get(Table::GithubLinks, "by_repoId_and_kind_and_number")?
        .eq("repoId", repo_id.clone())
        .eq("kind", "pull")
        .eq("number", number.clone());
    Ok(take_where(r.walk(&range, Order::Asc, None)?, 1, |l| str_of(l, "issueId") == issue_id).pop())
}

/// `/^(.+)-(\d+)$/` on a key: its project key and its number. `.` takes no line terminator, and `\d` is ASCII.
pub(crate) fn key_parts(k: &str) -> Option<(&str, &str)> {
    let (key, number) = k.rsplit_once('-')?;
    let breaks = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let digits = !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit());
    (!key.is_empty() && !key.contains(breaks) && digits).then_some((key, number))
}

/// Records what a newly connected repository merged for this project's open issues. Nothing moves until a person
/// accepts it. TS: github.ts:506-547 (saveProposals)
pub(crate) fn save_proposals(w: &Write, id: &str, pulls: &[MergedPull]) -> AppResult<usize> {
    let Some(repo) = w.get(Table::GithubRepos, id)? else { return Ok(0) };
    let Some(project) = live_project(w, str_of(&repo, "projectId"))? else { return Ok(0) };
    let project_id = str_of(&project, "_id");
    let mut made = 0;
    for p in pulls {
        for k in &p.keys {
            let Some((key, number)) = key_parts(k) else { continue };
            if !had_key(w, &project, key)? {
                continue;
            }
            // `Number` of ASCII digits: never NaN, and Infinity past what a double holds, as parse gives.
            let number: f64 = number.parse().unwrap_or(f64::INFINITY);
            let Some(issue) = issue_at(w, project_id, number)? else { continue };
            let status = str_of(&issue, "status");
            if str_of(&issue, "projectId") != project_id || status == "done" || status == "canceled" {
                continue;
            }
            let issue_id = str_of(&issue, "_id");
            if linked_pull(w, issue_id, &field(&repo, "repoId"), &js_number(p.number))?.is_some() {
                continue;
            }
            let had = Index::get(Table::GithubProposals, "by_issueId_and_repoId_and_number")?
                .eq("issueId", issue_id)
                .eq("repoId", field(&repo, "repoId"))
                .eq("number", js_number(p.number));
            if !take(w, &had, Order::Asc, 1)?.is_empty() {
                continue;
            }
            let mut row = fields(json!({
                "workspaceId": str_of(&project, "workspaceId"),
                "projectId": project_id,
                "issueId": issue_id,
                "repoId": field(&repo, "repoId"),
                "repo": field(&repo, "fullName"),
                "number": js_number(p.number),
                "url": p.url,
                "title": p.title,
                "mergedAt": js_number(p.merged_at),
            }));
            if let Some(author) = &p.author {
                row.insert("author".into(), json!(author));
            }
            w.insert(Table::GithubProposals, row)?;
            made += 1;
            if made >= PROPOSALS_MADE {
                return Ok(made);
            }
        }
    }
    Ok(made)
}

/// A proposal, its issue, and the member deciding it, who may edit that issue. TS: github.ts:615-627 (decidable)
fn decidable(ctx: &Ctx, w: &Write, id: &str, as_member: Option<&Doc>) -> AppResult<Option<(Doc, Doc, Doc)>> {
    let Some(proposal) = w.get(Table::GithubProposals, id)? else { return Ok(None) };
    if as_member.is_some_and(|m| str_of(&proposal, "workspaceId") != str_of(m, "workspaceId")) {
        return Ok(None);
    }
    let me = match as_member {
        Some(m) => m.clone(),
        None => require_member(ctx, w, str_of(&proposal, "workspaceId"))?,
    };
    let Some(issue) = w.get(Table::Issues, str_of(&proposal, "issueId"))? else {
        w.delete(Table::GithubProposals, id)?;
        return Ok(None);
    };
    assert_can_at(ctx, w, &me, &Place::of(&issue), Feature::Issues, Level::Edit, "issue")?;
    Ok(Some((proposal, issue, me)))
}

/// `{ ids: v.array(v.id('githubProposals')) }`, checked as the validator checks it.
fn proposal_ids(a: Value) -> AppResult<Vec<String>> {
    let IdsArgs { ids } = args(a)?;
    for id in &ids {
        id_arg(id, Table::GithubProposals, "ids")?;
    }
    Ok(ids)
}

/// Links each pull request to its issue and moves the issue as the merge would have, had the repository been
/// connected then. TS: github.ts:629-635 (acceptProposals)
fn accept_proposals(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ids = proposal_ids(a)?;
    Ok(json!(accept_proposals_for(ctx, w, &ids, None)?))
}

// TS: github.ts:637-678 (acceptProposalsFor)
pub(crate) fn accept_proposals_for(ctx: &Ctx, w: &Write, ids: &[String], as_member: Option<&Doc>) -> AppResult<usize> {
    if ids.len() > PROPOSALS_SHOWN {
        return Err(AppError::app("bad_request", format!("Accept at most {PROPOSALS_SHOWN} at once")));
    }
    let mut accepted = 0;
    for id in ids {
        let Some((p, issue, me)) = decidable(ctx, w, id, as_member)? else { continue };
        let issue_id = str_of(&issue, "_id");
        let reference = format!("{}#{}", template(p.get("repo")), template(p.get("number")));
        let author = p.get("author").and_then(Value::as_str);
        let url = str_of(&p, "url");
        if linked_pull(w, issue_id, &field(&p, "repoId"), &field(&p, "number"))?.is_none() {
            let mut link = pick(&issue, &["workspaceId", "projectId"]);
            link.insert("issueId".into(), json!(issue_id));
            link.extend(pick(&p, &["repoId", "repo", "number", "title", "url", "author", "mergedAt"]));
            link.insert("kind".into(), json!("pull"));
            link.insert("state".into(), json!("merged"));
            link.insert("closes".into(), json!(true));
            link.insert("at".into(), field(&p, "mergedAt"));
            w.insert(Table::GithubLinks, link)?;
            let body = format!("linked pull request {reference}: {}", template(p.get("title")));
            add_activity_by(w, issue_id, By::GitHub { login: author, url }, "change", &body)?;
        }
        let status = str_of(&issue, "status");
        if status != "done" && status != "canceled" {
            let what = format!(
                "pull request {reference} was merged before the repository was connected; {} accepted it",
                template(me.get("name"))
            );
            merged_from_github(w, &issue, &GitHubCause { login: author, url, what: &what })?;
        }
        w.delete(Table::GithubProposals, id)?;
        accepted += 1;
    }
    Ok(accepted)
}

/// Drops suggestions without moving anything. TS: github.ts:680-685 (dismissProposals)
fn dismiss_proposals(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ids = proposal_ids(a)?;
    Ok(json!(dismiss_proposals_for(ctx, w, &ids, None)?))
}

// TS: github.ts:687-696 (dismissProposalsFor)
pub(crate) fn dismiss_proposals_for(ctx: &Ctx, w: &Write, ids: &[String], as_member: Option<&Doc>) -> AppResult<usize> {
    if ids.len() > PROPOSALS_SHOWN {
        return Err(AppError::app("bad_request", format!("Dismiss at most {PROPOSALS_SHOWN} at once")));
    }
    let mut dismissed = 0;
    for id in ids {
        if decidable(ctx, w, id, as_member)?.is_none() {
            continue;
        }
        w.delete(Table::GithubProposals, id)?;
        dismissed += 1;
    }
    Ok(dismissed)
}

/// A merge finishes an issue, unless its description has a "Done when" list: a merge does not prove the list is met,
/// so the issue goes to In review for someone to confirm it (KOB-71). TS: github.ts:933-942 (mergedFromGitHub)
pub(crate) fn merged_from_github(w: &Write, issue: &Doc, cause: &GitHubCause) -> AppResult<()> {
    if !has_done_when(issue.get("description").and_then(Value::as_str)) {
        return move_from_github(w, issue, "done", cause);
    }
    let what = format!("{}; confirm its Done when list, then mark it Done", cause.what);
    let review = GitHubCause { login: cause.login, url: cause.url, what: &what };
    if str_of(issue, "status") != "in_review" {
        return move_from_github(w, issue, "in_review", &review);
    }
    add_activity_by(w, str_of(issue, "_id"), By::GitHub { login: cause.login, url: cause.url }, "change", &what)
}

/* ------------------------------------------------------------------ import */

/// An open GitHub issue to copy into the project. TS: github.ts:709-717 (imported)
#[derive(Clone, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Imported {
    pub(crate) number: f64,
    pub(crate) title: String,
    pub(crate) body: String,
    pub(crate) url: String,
    pub(crate) author: Option<String>,
    pub(crate) labels: Vec<String>,
    pub(crate) created_at: f64,
}

/// An imported issue's description keeps this much of the GitHub issue's body. TS: github.ts:803 `slice(0, 48_000)`
const IMPORTED_BODY: usize = 48_000;

/// Copies GitHub issues into the repository's project, each once: how many it made, and how many it had already.
// TS: github.ts:775-825 (importBatch)
pub(crate) fn import_batch(
    ctx: &Ctx,
    w: &Write,
    id: &str,
    issues: &[Imported],
    as_member: Option<&Doc>,
) -> AppResult<(usize, usize)> {
    let (repo, me) = managed_repo(ctx, w, id, as_member)?;
    standalone_write(w)?;
    import_into(ctx, w, &repo, &me, issues)
}

// TS: github.ts:775-827 (importBatch)
fn import_into(ctx: &Ctx, w: &Write, repo: &Doc, me: &Doc, issues: &[Imported]) -> AppResult<(usize, usize)> {
    let full_name = str_of(repo, "fullName");
    let project_id = str_of(repo, "projectId");
    let source_project = super::keys::sha256(project_id);
    let ac = access(ctx, w, me);
    let (mut created, mut skipped) = (0, 0);
    for i in issues {
        let range = Index::get(Table::GithubLinks, "by_repoId_and_kind_and_number")?
            .eq("repoId", field(repo, "repoId"))
            .eq("kind", "issue")
            .eq("number", js_number(i.number));
        let (had, _) = super::release_feeds::take_kept(w, &range, 1, |link| {
            Ok(link.get("workspaceId") == repo.get("workspaceId")
                && imported_in(w, link, project_id, &source_project, &ac)?)
        })?;
        if !had.is_empty() {
            skipped += 1;
            continue;
        }
        let mut labels: Vec<String> = Vec::new();
        let mut split_label = false;
        for l in &i.labels {
            // TS: hub/convex/github.ts:797-799. Only the first distinct labels reach the insert.
            if labels.len() == LABELS_MAX {
                break;
            }
            let normalized = js_trim(l).to_lowercase();
            let l = js_slice(&normalized, LABEL_MAX);
            if l.len() < normalized.len() && js_len(l) < LABEL_MAX {
                split_label = true;
                break;
            }
            if !l.is_empty() && !labels.iter().any(|label| label == l) {
                labels.push(l.to_owned());
            }
        }
        let number = js_number_text(i.number);
        let opened = i.author.as_deref().filter(|a| !a.is_empty()).map(|a| format!(" (opened by {a})"));
        let source = format!("Imported from [{full_name}#{number}]({}){}.", i.url, opened.unwrap_or_default());
        let rule = if i.body.is_empty() { "" } else { "\n\n---\n" };
        let body = js_slice(&i.body, IMPORTED_BODY);
        let a = CreateIssueArgs {
            project_id: project_id.to_owned(),
            title: if i.title.is_empty() { format!("{full_name}#{number}") } else { i.title.clone() },
            description: Some(format!("{body}{rule}{source}")),
            labels: Some(labels),
            ..CreateIssueArgs::default()
        };
        let Created { id: issue_id, .. } = create_issue(ctx, w, me, &a)?;
        // TS: hub/convex/github.ts:797 can leave a lone surrogate. The jsonb insert fails after
        // issue validation (hub/server/engine/runtime.ts:1458), rolling back the page.
        if split_label {
            return Err(AppError::Internal(anyhow::anyhow!("invalid Unicode surrogate pair in GitHub issue label")));
        }
        // TS: github.ts:804 leaves a lone surrogate when slice cuts a pair. The jsonb insert
        // (hub/server/engine/runtime.ts:1458) fails after issue validation, rolling back the page.
        if body.len() < i.body.len() && js_len(body) < IMPORTED_BODY {
            return Err(AppError::Internal(anyhow::anyhow!("invalid Unicode surrogate pair in GitHub issue body")));
        }
        w.patch(Table::Issues, &issue_id, fields(json!({ "createdAt": js_number(i.created_at) })))?;
        let mut link = pick(repo, &["workspaceId", "projectId", "repoId"]);
        link.extend(fields(json!({
            "issueId": issue_id,
            "repo": full_name,
            "kind": "issue",
            "importSource": source_project,
            "number": js_number(i.number),
            "title": i.title,
            "url": i.url,
            "state": "open",
            "at": js_number(i.created_at),
        })));
        if let Some(author) = &i.author {
            link.insert("author".into(), json!(author));
        }
        w.insert(Table::GithubLinks, link)?;
        created += 1;
    }
    Ok((created, skipped))
}

// TS: github.ts:1419 (importedIn). The first move after a legacy link is its original project.
fn imported_in(w: &Read, link: &Doc, project_id: &str, source: &str, ac: &Access<'_>) -> AppResult<bool> {
    let issue_id = str_of(link, "issueId");
    if let Some(origin) = link.get("importSource").and_then(Value::as_str) {
        if origin != source {
            return Ok(false);
        }
    } else {
        let range = Index::get(Table::IssueMoves, "by_issueId")?.eq("issueId", issue_id);
        let imported_at = link.get("_creationTime").and_then(Value::as_f64).unwrap_or_default();
        let first = take_where(w.walk(&range, Order::Asc, None)?, 1, |row| {
            row.get("workspaceId") == link.get("workspaceId")
                && row.get("_creationTime").and_then(Value::as_f64).is_some_and(|at| at > imported_at)
        })
        .pop();
        if first.as_ref().map_or_else(|| str_of(link, "projectId"), |row| str_of(row, "projectId")) != project_id {
            return Ok(false);
        }
    }
    let Some(issue) = w.get(Table::Issues, issue_id)? else { return Ok(false) };
    Ok(issue.get("workspaceId") == link.get("workspaceId")
        && ac.can(&Place::of(&issue), Feature::Issues, Level::View)?)
}

// H2 registers these handlers with the signed authority host. The regular RPCs above are standalone entry points.
#[allow(dead_code, reason = "registered by the H2 authority host")]
pub(crate) mod authority {
    use super::super::github_store::{preflight, VerifiedRepository};
    use super::*;

    /// Workspace comes from signed policy. Project and upstream IDs name the same resource on both devices.
    /// A row ID protects delete/recreate from a late command targeting the retired row.
    #[derive(serde::Serialize, Deserialize)]
    #[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
    pub(crate) enum Mutation {
        Preflight,
        Install {
            installation: u64,
            account: String,
            account_type: String,
        },
        Connect {
            project: String,
            repo: u64,
            installation: u64,
            full_name: String,
            default_branch: String,
            private: bool,
        },
        Unlink {
            project: String,
            repo: u64,
            row: String,
        },
        SetAutomation {
            project: String,
            repo: u64,
            row: String,
            automation: bool,
        },
        DismissStray {
            project: String,
            repo: u64,
            row: String,
        },
        Import {
            project: String,
            repo: u64,
            row: String,
            issues: Vec<Imported>,
        },
    }

    impl Mutation {
        pub(crate) fn resource(&self, workspace: &str) -> AppResult<Vec<u8>> {
            let (namespace, project, upstream) = match self {
                Self::Preflight => ("preflight", None, None),
                Self::Install { installation, .. } => ("installation", None, Some(*installation)),
                Self::Connect { project, repo, .. }
                | Self::Unlink { project, repo, .. }
                | Self::SetAutomation { project, repo, .. }
                | Self::DismissStray { project, repo, .. }
                | Self::Import { project, repo, .. } => {
                    id_arg(project, Table::Projects, "project")?;
                    let namespace = match self {
                        Self::DismissStray { .. } => "stray",
                        Self::Import { .. } => "issue-import",
                        _ => "repository",
                    };
                    (namespace, Some(project), Some(*repo))
                }
            };
            id_arg(workspace, Table::Workspaces, "workspace")?;
            if let Some(id) = upstream {
                github_id(id)?;
            }
            Ok(serde_json::to_vec(&("github/2", workspace, namespace, project, upstream))
                .map_err(anyhow::Error::from)?)
        }

        /// R1 calls this on both execute and replay, using the signed principal's current identity.
        pub(crate) fn authorize(&self, ctx: &Ctx, r: &Read, workspace: &str, member: Option<&Doc>) -> AppResult<()> {
            match self {
                Self::Preflight | Self::Install { .. } => {
                    let me = require_member(ctx, r, workspace)?;
                    if !is_admin(&me) {
                        return Err(AppError::app("forbidden", "Only an owner or admin can connect GitHub"));
                    }
                }
                Self::Connect { project, .. }
                | Self::Unlink { project, .. }
                | Self::SetAutomation { project, .. }
                | Self::DismissStray { project, .. }
                | Self::Import { project, .. } => {
                    let (project, me) = managed(ctx, r, project, member)?;
                    if str_of(&project, "workspaceId") != workspace {
                        return Err(AppError::forbidden());
                    }
                    if matches!(self, Self::Import { .. }) {
                        let project_id = str_of(&project, "_id").to_owned();
                        let place =
                            Place { project_id: Some(project_id.clone()), folder_id: None, row_id: Some(project_id) };
                        assert_can_at(ctx, r, &me, &place, Feature::Issues, Level::Edit, "item")?;
                    }
                }
            }
            Ok(())
        }

        /// An R1 Control effect. The host authenticates, builds the resource and intent from this command,
        /// and checks current rights before dispatch. External I/O supplies the bounded import page first.
        pub(crate) fn apply(
            &self,
            ctx: &Ctx,
            w: &Write,
            workspace: &str,
            member: Option<&Doc>,
            verified: &[VerifiedRepository],
        ) -> AppResult<Value> {
            match self {
                Self::Preflight => preflight(w, workspace, verified)?,
                Self::Install { installation, account, account_type } => {
                    let me = match member {
                        Some(member) if str_of(member, "workspaceId") == workspace && is_admin(member) => {
                            member.clone()
                        }
                        Some(_) => return Err(AppError::forbidden()),
                        None => require_member(ctx, w, workspace)?,
                    };
                    save_installation_in(
                        w,
                        &Installed {
                            workspace_id: workspace,
                            member_id: str_of(&me, "_id"),
                            installation_id: github_id(*installation)?,
                            account,
                            account_type,
                        },
                        true,
                    )?;
                }
                Self::Connect { project, repo, installation, full_name, default_branch, private } => {
                    let (id, created) = save_repo_in(
                        ctx,
                        w,
                        &RepoToSave {
                            project_id: project,
                            repo_id: github_id(*repo)?,
                            installation_id: github_id(*installation)?,
                            full_name,
                            default_branch,
                            private: *private,
                        },
                        member,
                        true,
                    )?;
                    return Ok(json!({"id": id, "created": created}));
                }
                Self::Unlink { project, repo, row } => {
                    if let Some(target) = project_repo(w, project, github_id(*repo)?)? {
                        check_row(&target, row, workspace)?;
                        drop_repo(w, row)?;
                    }
                }
                Self::SetAutomation { project, repo, row, automation } => {
                    let target = target_repo(w, workspace, project, *repo, row)?;
                    patch_automation(w, str_of(&target, "_id"), *automation)?;
                }
                Self::DismissStray { project, repo, row } => {
                    let at = Index::get(Table::GithubStrays, "by_projectId_and_repoId")?
                        .eq("projectId", project.as_str())
                        .eq("repoId", js_number(github_id(*repo)?));
                    if let Some(target) = take(w, &at, Order::Asc, 1)?.pop() {
                        check_row(&target, row, workspace)?;
                        patch_dismissed(w, row)?;
                    }
                }
                Self::Import { project, repo, row, issues } => {
                    if issues.len() > 100
                        || issues.iter().any(|issue| {
                            !(1.0..=MAX_EXACT_ID as f64).contains(&issue.number) || issue.number.fract() != 0.0
                        })
                    {
                        return Err(AppError::app("bad_request", "Invalid GitHub issue page"));
                    }
                    let repo = target_repo(w, workspace, project, *repo, row)?;
                    let (_, me) = managed(ctx, w, project, member)?;
                    let (created, skipped) = import_into(ctx, w, &repo, &me, issues)?;
                    return Ok(json!({"created": created, "skipped": skipped}));
                }
            }
            Ok(Value::Null)
        }
    }

    const MAX_EXACT_ID: u64 = (1 << 53) - 1;

    fn github_id(id: u64) -> AppResult<f64> {
        if !(1..=MAX_EXACT_ID).contains(&id) {
            return Err(AppError::app("bad_request", "Invalid GitHub ID"));
        }
        Ok(id as f64)
    }

    fn check_row(target: &Doc, row: &str, workspace: &str) -> AppResult<()> {
        if str_of(target, "_id") != row || str_of(target, "workspaceId") != workspace {
            return Err(AppError::app("not_found", "That GitHub connection was replaced"));
        }
        Ok(())
    }

    fn target_repo(w: &Write, workspace: &str, project: &str, repo: u64, row: &str) -> AppResult<Doc> {
        let target = project_repo(w, project, github_id(repo)?)?
            .ok_or_else(|| AppError::app("not_found", "That repository is not connected"))?;
        check_row(&target, row, workspace)?;
        Ok(target)
    }
}

#[cfg(test)]
mod authority_tests {
    use super::authority::Mutation;
    use super::tests::G;
    use super::*;
    use krnl_store::sync_authority_store::{Action, AuthorityPin, AuthorityReceipt, Command};
    use sha2::{Digest as _, Sha256};

    const PIN: AuthorityPin = AuthorityPin { workspace: [2; 32], device: [3; 32], epoch: 1 };

    fn commit(ctx: &Ctx, workspace: &str, device: u8, request: u8, op: &Mutation) -> anyhow::Result<AuthorityReceipt> {
        commit_verified(ctx, workspace, device, request, op, &[])
    }

    fn commit_verified(
        ctx: &Ctx,
        workspace: &str,
        device: u8,
        request: u8,
        op: &Mutation,
        verified: &[super::super::github_store::VerifiedRepository],
    ) -> anyhow::Result<AuthorityReceipt> {
        let resource = op.resource(workspace)?;
        let parameters = serde_json::to_vec(op)?;
        let command = Command {
            request: [request; 16],
            claimant: [device; 32],
            resource: &resource,
            intent: Sha256::digest([resource.as_slice(), parameters.as_slice()].concat()).into(),
            action: Action::Control,
        };
        ctx.app.store.write(|w| {
            op.authorize(ctx, w, workspace, None)?;
            w.execute_authority(PIN, &command, |w, _| Ok(op.apply(ctx, w, workspace, None, verified)?))
        })
    }

    fn imported(number: f64, title: &str) -> Imported {
        Imported {
            number,
            title: title.into(),
            body: String::new(),
            url: format!("https://github.com/example/repo/issues/{number}"),
            author: None,
            labels: Vec::new(),
            created_at: 1_791_626_400_000.0,
        }
    }

    fn import(project: &str, repo: u64, row: &str, issues: Vec<Imported>) -> Mutation {
        Mutation::Import { project: project.into(), repo, row: row.into(), issues }
    }

    fn install(installation: u64) -> Mutation {
        Mutation::Install { installation, account: "krnl".into(), account_type: "Organization".into() }
    }

    fn connect(project: &str, installation: u64, repo: u64) -> Mutation {
        Mutation::Connect {
            project: project.into(),
            repo,
            installation,
            full_name: format!("krnl/repo-{repo}"),
            default_branch: "main".into(),
            private: true,
        }
    }

    #[test]
    fn two_devices_import_once_and_recover_a_lost_reply() {
        let g = G::new("github-authority-import");
        let row = g.connect(&g.project, true);
        let app = &g.w.app;
        app.store.write(|w| w.activate_authority(PIN, PIN.device)).unwrap();

        let submit = |device| {
            let ctx = Ctx::new(app, &app.identity);
            commit(&ctx, &g.s.ws, device, device, &import(&g.project, 501, &row, vec![imported(8.0, "One")])).unwrap()
        };
        let (a, b) = std::thread::scope(|scope| {
            let a = scope.spawn(|| submit(4));
            let b = scope.spawn(|| submit(5));
            (a.join().unwrap(), b.join().unwrap())
        });
        assert_eq!(a.reply.result["created"].as_u64().unwrap() + b.reply.result["created"].as_u64().unwrap(), 1);
        assert_eq!(a.reply.result["skipped"].as_u64().unwrap() + b.reply.result["skipped"].as_u64().unwrap(), 1);
        assert!(!a.replayed && !b.replayed);
        let retry = submit(4);
        assert!(retry.replayed);
        assert_eq!(retry.reply, a.reply);
        let count = app.store.read(|r| r.count(Table::GithubLinks, &[("kind", json!("issue"))])).unwrap();
        assert_eq!(count, 1);
        let issues = app.store.read(|r| r.count(Table::Issues, &[("projectId", json!(g.project))])).unwrap();
        assert_eq!(issues, 3);
    }

    #[test]
    fn sources_are_project_and_repo_scoped_and_an_aborted_page_can_retry() {
        let g = G::new("github-authority-namespace");
        let row = g.connect(&g.project, true);
        let app = &g.w.app;
        app.store.write(|w| w.activate_authority(PIN, PIN.device)).unwrap();
        let run = |request, op: &Mutation| commit(&Ctx::new(app, &app.identity), &g.s.ws, 4, request, op);
        let invalid = " ";
        let page = |title: &str| vec![imported(8.0, "Good"), imported(9.0, title)];
        assert!(run(7, &import(&g.project, 501, &row, page(invalid))).is_err());
        assert_eq!(app.store.read(|r| r.count(Table::GithubLinks, &[])).unwrap(), 0);
        assert_eq!(
            run(7, &import(&g.project, 501, &row, page("Good too"))).unwrap().reply.result,
            json!({"created": 2, "skipped": 0})
        );
        let another = g.w.project(&g.s, "Another");
        for (project, repo, n) in [(&g.project, 502, 10), (&another, 501, 12)] {
            let connected = run(n, &connect(project, 77, repo)).unwrap().reply.result;
            let row = connected["id"].as_str().unwrap();
            assert_eq!(
                run(n + 1, &import(project, repo, row, vec![imported(8.0, "Another source")])).unwrap().reply.result,
                json!({"created": 1, "skipped": 0})
            );
        }
    }

    // TS: github.test.ts:910 moving an imported issue keeps its source project.
    #[test]
    fn authority_import_deduplicates_by_source_after_an_issue_moves() {
        let g = G::new("github-import-after-move");
        let app = &g.w.app;
        let source = g.connect(&g.project, true);
        let destination = g.w.project(&g.s, "Destination");
        app.store.write(|w| w.activate_authority(PIN, PIN.device)).unwrap();
        let run = |request, op: &Mutation| {
            commit(&Ctx::new(app, &app.identity), &g.s.ws, 4, request, op).unwrap().reply.result
        };
        let target = run(7, &connect(&destination, 77, 501));
        let import_at = |project, id| import(project, 501, id, vec![imported(8.0, "Moved import")]);
        assert_eq!(run(8, &import_at(&g.project, &source)), json!({"created":1,"skipped":0}));
        let link = app.store.read(|r| r.first(Table::GithubLinks, &[("kind", json!("issue"))])).unwrap().unwrap();
        let issue = str_of(&link, "issueId");
        assert_eq!(
            g.w.ui("issueBulk:move", json!({"issueIds":[issue], "projectId":destination}))["moved"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(run(9, &import_at(&g.project, &source)), json!({"created":0,"skipped":1}));
        assert_eq!(run(10, &import_at(&destination, target["id"].as_str().unwrap())), json!({"created":1,"skipped":0}));
    }

    #[test]
    fn preflight_merges_a_product_feed_without_discarding_pending_work_or_live_sends() {
        let g = G::new("github-preflight-feeds");
        let app = &g.w.app;
        let repo = g.connect(&g.project, true);
        let duplicate = g.w.put(
            Table::GithubRepos,
            json!({
                "workspaceId":g.s.ws,"projectId":g.project,"repoId":501,"installationId":77
            }),
        );
        let (keep, remove) = (
            g.w.put(
                Table::ReleaseFeeds,
                json!({
                    "workspaceId":g.s.ws,"projectId":g.project,"productId":"notes","githubRepoId":repo,
                    "mode":"pulls","last":{"at":1,"ok":true,"message":"Sent"}
                }),
            ),
            g.w.put(
                Table::ReleaseFeeds,
                json!({
                    "workspaceId":g.s.ws,"projectId":g.project,"productId":"notes","githubRepoId":duplicate,
                    "mode":"pushes","last":{"at":2,"ok":false,"message":"Try again"}
                }),
            ),
        );
        let until = super::super::now_ms() + 60_000.0;
        let send = g.w.put(
            Table::ReleaseSends,
            json!({
                "workspaceId":g.s.ws,"projectId":g.project,"until":until
            }),
        );
        let waiting = g.w.put(Table::ReleaseFeedQueue, json!({
            "workspaceId":g.s.ws,"projectId":g.project,"feedId":remove,"state":"waiting","tries":2,"due":1,"sendId":send
        }));
        let stopped = g.w.put(
            Table::ReleaseFeedQueue,
            json!({
                "workspaceId":g.s.ws,"projectId":g.project,"feedId":keep,"state":"stopped","tries":5,"due":2
            }),
        );
        let unrecorded = g.w.put(
            Table::ReleaseFeedQueue,
            json!({
                "workspaceId":g.s.ws,"projectId":g.project,"feedId":remove,
                "state":"waiting","tries":1,"due":until + 60_000.0
            }),
        );
        app.store.write(|w| w.activate_authority(PIN, PIN.device)).unwrap();
        commit(&Ctx::new(app, &app.identity), &g.s.ws, 4, 8, &Mutation::Preflight).unwrap();
        app.store
            .read(|r| {
                let queue = r.get(Table::ReleaseFeedQueue, &waiting)?.unwrap();
                assert_eq!(queue["feedId"], keep);
                assert_eq!(queue["sendId"], send);
                assert_eq!(queue["tries"], 2);
                assert_eq!(queue["due"], until);
                assert_eq!(queue["mergeHoldUntil"], until);
                assert_eq!(r.get(Table::ReleaseFeedQueue, &unrecorded)?.unwrap()["mergeHoldUntil"], until + 60_000.0);
                assert_eq!(r.get(Table::ReleaseFeedQueue, &stopped)?.unwrap()["tries"], 5);
                assert!(r.get(Table::ReleaseSends, &send)?.is_some());
                assert!(r.get(Table::ReleaseFeeds, &remove)?.is_none());
                assert_eq!(r.get(Table::ReleaseFeeds, &keep)?.unwrap()["last"]["message"], "Try again");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn preflight_pins_live_installation_and_ignores_removal_of_the_retired_one() {
        let g = G::new("github-preflight-installation");
        let app = &g.w.app;
        let oldest = g.connect(&g.project, true);
        let newer = g.w.put(
            Table::GithubRepos,
            json!({
                "workspaceId":g.s.ws,"projectId":g.project,"repoId":501,"installationId":88,"fullName":"new/repo"
            }),
        );
        let feed = g.w.put(
            Table::ReleaseFeeds,
            json!({
                "workspaceId":g.s.ws,"projectId":g.project,"githubRepoId":newer,"repoId":501,"productId":"notes"
            }),
        );
        app.store.write(|w| w.activate_authority(PIN, PIN.device)).unwrap();
        let ctx = Ctx::new(app, &app.identity);
        commit(&ctx, &g.s.ws, 4, 7, &install(88)).unwrap();
        assert!(commit(&ctx, &g.s.ws, 4, 8, &Mutation::Preflight).is_err());
        let _routes = app.outbound.route(
            crate::outbound::Routes::new()
                .json("GET https://api.github.com/user/installations/77/repositories", json!({"repositories":[]}))
                .json(
                    "GET https://api.github.com/user/installations/88/repositories",
                    json!({"repositories":[
                        {"id":501,"full_name":"new/verified","default_branch":"trunk","private":true}
                    ]}),
                ),
        );
        let verify = |id| {
            super::super::github_store::verify_repository_installation(&app.outbound, "stub-token", id, 501.0).unwrap()
        };
        assert!(verify(77.0).is_none());
        commit_verified(&ctx, &g.s.ws, 4, 8, &Mutation::Preflight, &[verify(88.0).unwrap()]).unwrap();
        app.store
            .write(|w| {
                let event =
                    crate::functions::github_lib::Digest::Installation { installation_id: 77.0, action: "deleted" };
                super::super::github_ingest::ingest_authoritative(w, &g.s.ws, "stale-77", &event)?;
                let kept = w.get(Table::GithubRepos, &oldest)?.unwrap();
                assert_eq!(kept["installationId"], 88);
                assert_eq!(kept["fullName"], "new/verified");
                assert_eq!(kept["defaultBranch"], "trunk");
                assert!(w.get(Table::GithubRepos, &newer)?.is_none());
                assert_eq!(w.get(Table::ReleaseFeeds, &feed)?.unwrap()["githubRepoId"], oldest);
                let event =
                    crate::functions::github_lib::Digest::Installation { installation_id: 88.0, action: "deleted" };
                super::super::github_ingest::ingest_authoritative(w, &g.s.ws, "active-88", &event)?;
                assert!(w.get(Table::GithubRepos, &oldest)?.is_none());
                assert!(w.get(Table::ReleaseFeeds, &feed)?.is_none());
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn singleton_preflight_preserves_children_and_authority_isolates_upstream_namespaces() {
        let g = G::new("github-authority-singletons");
        let app = &g.w.app;
        let other = g.w.studio("Second workspace");
        let other_project = g.w.project(&other, "Other");
        app.store.write(|w| w.activate_authority(PIN, PIN.device)).unwrap();

        let run = |workspace: &str, device, request, op: &Mutation| {
            commit(&Ctx::new(app, &app.identity), workspace, device, request, op).unwrap()
        };
        let (workspace, project) = (&g.s.ws, &g.project);
        run(workspace, 4, 1, &install(77));
        run(workspace, 5, 2, &install(77));
        run(&other.ws, 5, 3, &install(77));
        let connect_here = connect(project, 77, 501);
        let connected = run(workspace, 4, 4, &connect_here).reply.result;
        let keep = connected["id"].as_str().unwrap();
        assert_eq!(run(workspace, 5, 5, &connect_here).reply.result, json!({"id": keep, "created": false}));
        let other_repo = run(&other.ws, 5, 6, &connect(&other_project, 77, 501)).reply.result;
        let duplicate = g.w.put(
            Table::GithubRepos,
            json!({
                "workspaceId": workspace, "projectId": project, "repoId": 501, "installationId": 77,
            }),
        );
        let feed = g.w.put(
            Table::ReleaseFeeds,
            json!({
                "workspaceId": workspace, "projectId": project, "githubRepoId": duplicate, "repoId": 501,
                "productId": "product",
            }),
        );
        let link = g.w.put(
            Table::GithubLinks,
            json!({
                "workspaceId": workspace, "projectId": project, "issueId": g.one, "repoId": 501,
            }),
        );
        let dismissed =
            g.w.put(Table::GithubStrays, json!({"workspaceId": workspace, "projectId": project, "repoId": 777}));
        g.w.put(
            Table::GithubStrays,
            json!({"workspaceId": workspace, "projectId": project, "repoId": 777, "dismissed":true}),
        );

        g.w.put(Table::GithubInstallations, json!({"workspaceId": workspace, "installationId": 77, "suspended": true}));
        run(workspace, 4, 8, &Mutation::Preflight);
        app.store
            .read(|r| {
                assert!(r.get(Table::GithubRepos, &duplicate)?.is_none());
                assert_eq!(workspace_installation(r, workspace, 77.0)?.unwrap()["suspended"], true);
                assert_eq!(r.get(Table::ReleaseFeeds, &feed)?.unwrap()["githubRepoId"], keep);
                assert_eq!(r.get(Table::GithubLinks, &link)?.unwrap()["issueId"], g.one);
                assert_eq!(r.get(Table::GithubStrays, &dismissed)?.unwrap()["dismissed"], true);
                assert_eq!(r.count(Table::GithubStrays, &[("projectId", json!(project))])?, 1);
                assert_eq!(r.count(Table::GithubInstallations, &[])?, 2);
                Ok(())
            })
            .unwrap();
        let uninstall = crate::functions::github_lib::Digest::Installation { installation_id: 77.0, action: "deleted" };
        let poll = |workspace| {
            app.store
                .write(|w| Ok(super::super::github_ingest::ingest_authoritative(w, workspace, "poll-77", &uninstall)?))
                .unwrap()
        };
        poll(workspace);
        assert!(app.store.read(|r| r.get(Table::GithubRepos, keep)).unwrap().is_none());
        let other_row = other_repo["id"].as_str().unwrap();
        assert!(app.store.read(|r| r.get(Table::GithubRepos, other_row)).unwrap().is_some());
        poll(&other.ws);
        assert!(app.store.read(|r| r.get(Table::GithubRepos, other_row)).unwrap().is_none());
        let reconnected = run(workspace, 4, 9, &install(77));
        assert!(!reconnected.replayed);
        let new = run(workspace, 4, 10, &connect_here).reply.result;
        assert_ne!(new["id"], keep);
        let stale = Mutation::Unlink { project: project.clone(), repo: 501, row: keep.into() };
        assert!(commit(&Ctx::new(app, &app.identity), workspace, 5, 11, &stale).is_err());
        let unlink = Mutation::Unlink { project: project.clone(), repo: 501, row: new["id"].as_str().unwrap().into() };
        run(workspace, 5, 12, &unlink);
        let final_repo = run(workspace, 4, 13, &connect_here).reply.result;
        assert!(run(workspace, 5, 12, &unlink).replayed);
        assert!(app.store.read(|r| r.get(Table::GithubRepos, final_repo["id"].as_str().unwrap())).unwrap().is_some());

        app.store.write(|w| w.enable_sync_capture_v2([9; 32])).unwrap();
        let legacy = app.store.write(|w| {
            Ok(unlink_repo_for(&Ctx::new(app, &app.identity), w, final_repo["id"].as_str().unwrap(), None)?)
        });
        assert!(matches!(
            legacy.unwrap_err().downcast_ref::<AppError>(),
            Some(AppError::App { code: "unavailable", .. })
        ));
    }
}
