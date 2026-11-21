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
use super::github_lib::{github_config, has_done_when};
use super::github_management::managed;
use super::github_store::{drop_repo, installations, project_repos, take, REPOS_PER_PROJECT};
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
    let configured = github_config(&ctx.app.outbound).is_some();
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
    Ok(p.project.map(|project| {
        json!({
            "configured": configured,
            "canManage": can_manage,
            "repos": repos,
            "installations": shown,
            "installed": installed,
            "noRepository": or(&project, "noRepository", false),
            "strays": strays,
        })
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
    let workspace_id = is_id_of(a.workspace_id, Table::Workspaces).then_some(a.workspace_id);
    let me = if is_id_of(a.member_id, Table::Members) { w.get(Table::Members, a.member_id)? } else { None };
    let me = me.filter(|me| {
        workspace_id.is_some_and(|ws| str_of(me, "workspaceId") == ws) && !truthy(me.get("removed")) && is_admin(me)
    });
    let (Some(workspace_id), Some(me)) = (workspace_id, me) else {
        return Err(AppError::app("forbidden", "Only an owner or admin can connect GitHub"));
    };
    let had = unique(w, Table::GithubInstallations, &[("installationId", js_number(a.installation_id))])?;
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
    let (project, me) = managed(ctx, w, a.project_id, as_member)?;
    let inst = unique(w, Table::GithubInstallations, &[("installationId", js_number(a.installation_id))])?;
    if inst.is_none_or(|i| str_of(&i, "workspaceId") != str_of(&project, "workspaceId")) {
        return Err(AppError::app("forbidden", "That GitHub account is not connected to this workspace"));
    }
    let repos = project_repos(w, a.project_id)?;
    if let Some(had) = repos.iter().find(|r| r.get("repoId").and_then(Value::as_f64) == Some(a.repo_id)) {
        return Ok((str_of(had, "_id").to_owned(), false));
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
    w.patch(Table::GithubStrays, str_of(stray, "_id"), fields(json!({ "dismissed": true })))?;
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
    let full_name = str_of(&repo, "fullName");
    let project_id = str_of(&repo, "projectId");
    let (mut created, mut skipped) = (0, 0);
    for i in issues {
        let range = Index::get(Table::GithubLinks, "by_repoId_and_kind_and_number")?
            .eq("repoId", field(&repo, "repoId"))
            .eq("kind", "issue")
            .eq("number", js_number(i.number));
        if !take_where(w.walk(&range, Order::Asc, None)?, 1, |l| str_of(l, "projectId") == project_id).is_empty() {
            skipped += 1;
            continue;
        }
        let mut labels: Vec<String> = Vec::new();
        let mut split_label = false;
        for l in &i.labels {
            // TS: hub/convex/github.ts:797-798. Only the first distinct labels reach the insert.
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
        let Created { id: issue_id, .. } = create_issue(ctx, w, &me, &a)?;
        // TS: hub/convex/github.ts:797 can leave a lone surrogate. The jsonb insert fails after
        // issue validation (hub/server/engine/runtime.ts:1458), rolling back the page.
        if split_label {
            return Err(AppError::Internal(anyhow::anyhow!("invalid Unicode surrogate pair in GitHub issue label")));
        }
        // TS: github.ts:803 leaves a lone surrogate when slice cuts a pair. The jsonb insert
        // (hub/server/engine/runtime.ts:1458) fails after issue validation, rolling back the page.
        if body.len() < i.body.len() && js_len(body) < IMPORTED_BODY {
            return Err(AppError::Internal(anyhow::anyhow!("invalid Unicode surrogate pair in GitHub issue body")));
        }
        w.patch(Table::Issues, &issue_id, fields(json!({ "createdAt": js_number(i.created_at) })))?;
        let mut link = pick(&repo, &["workspaceId", "projectId", "repoId"]);
        link.extend(fields(json!({
            "issueId": issue_id,
            "repo": full_name,
            "kind": "issue",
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
