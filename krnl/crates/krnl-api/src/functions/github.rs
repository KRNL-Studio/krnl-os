//! GitHub in KRNL OS (docs/github.md): what a project has connected, and the merged pull requests connecting a
//! repository found. KRNL OS only reads GitHub. TS: hub/convex/github.ts

use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::agent_api::shapes::template;
use super::args::{args, id_arg};
use super::github_lib::{github_config, has_done_when};
use super::github_store::{installations, project_repos, take};
use super::js::truthy;
use super::scan::take_visible;
use super::{str_of, Functions, Run};
use crate::access::{
    access, decider_for, in_workspace, is_admin, member_of, viewer_for, Access, Decision, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};

#[cfg(test)]
mod tests;

pub const FUNCTIONS: Functions =
    &[("github:forProject", Run::Query(for_project)), ("github:proposals", Run::Query(proposals))];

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
fn project_args(a: Value) -> AppResult<String> {
    let ProjectArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    Ok(project_id)
}

/// The fields of `d` named, those it has: a field left undefined is left out, as Convex returns it.
fn pick(d: &Doc, keys: &[&str]) -> Map<String, Value> {
    keys.iter().filter_map(|k| d.get(*k).map(|v| ((*k).to_owned(), v.clone()))).collect()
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
