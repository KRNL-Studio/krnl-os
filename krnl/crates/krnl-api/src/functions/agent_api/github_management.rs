//! An agent's view of a project's GitHub connection and what it decides there as its device's owner: disconnecting a
//! repository, whether its merges move issues, the no-code flag, strays and proposals. TS: hub/convex/agentApi.ts:2534-2621
use super::args::{fewer, need, need_max};
use super::names::project_for;
use super::shapes::{iso, template};
use super::writes::{bool, plain};
use super::{Args, Verified};
use crate::functions::github::{
    accept_proposals_for, dismiss_proposals_for, dismiss_stray_for, for_project_for, proposals_for, set_automation_for,
    unlink_repo_for,
};
use crate::functions::github_management::set_no_repository_for;
use crate::functions::github_store::connected_repo;
use crate::functions::js::truthy;
use crate::functions::str_of;
use crate::rpc::Ctx;
use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Map, Value};

/// What an agent may not see in a project, said as it asks. TS: agentApi.ts:2539, :2591
const HIDDEN: &str = "This agent cannot see issues in this project";

/// The fields of `d` named, under the names an agent reads, those it has.
fn renamed(d: &Value, keys: &[(&str, &str)]) -> Value {
    let mut o = Map::new();
    for (to, from) in keys {
        if let Some(v) = d.get(*from) {
            o.insert((*to).to_owned(), v.clone());
        }
    }
    Value::Object(o)
}

/// A project's GitHub connection, as its page shows it (KOB-140). TS: agentApi.ts:2535-2548
pub(super) fn github_status(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, Some(need(a, "project")?))?.expect("required project");
    let g = for_project_for(ctx, r, str_of(&project, "_id"), Some(me))?;
    if g.get().is_null() {
        return Err(AppError::app("forbidden", HIDDEN));
    }
    Ok(g.map(|g| {
        let each = |list: &str, keys: &[(&str, &str)]| -> Vec<Value> {
            g[list].as_array().map(|rows| rows.iter().map(|x| renamed(x, keys)).collect()).unwrap_or_default()
        };
        json!({
            "configured": g["configured"],
            "installed": g["installed"],
            "canManage": g["canManage"],
            "noRepository": g["noRepository"],
            "repos": each("repos", &[("repo", "fullName"), ("defaultBranch", "defaultBranch"), ("private", "private"), ("automation", "automation")]),
            "accounts": each("installations", &[("account", "account"), ("type", "accountType"), ("suspended", "suspended")]),
            "strays": each("strays", &[("id", "_id"), ("repo", "repo"), ("number", "number"), ("url", "url"), ("issue", "key")]),
        })
    }))
}

/// Pull requests merged before a repository was connected that say they finish an open issue here (KOB-140).
/// TS: agentApi.ts:2587-2596
pub(super) fn github_proposals(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, Some(need(a, "project")?))?.expect("required project");
    let p = proposals_for(ctx, r, str_of(&project, "_id"), Some(me))?;
    if p.get().is_null() {
        return Err(AppError::app("forbidden", HIDDEN));
    }
    let mut merged = Vec::new();
    for row in p.get()["rows"].as_array().into_iter().flatten() {
        merged.push(iso(row["mergedAt"].as_f64().unwrap_or(f64::NAN))?);
    }
    Ok(p.map(|p| {
        let rows = p["rows"].as_array().cloned().unwrap_or_default();
        let proposals: Vec<Value> = rows
            .iter()
            .zip(merged)
            .map(|(r, merged)| {
                let mut o = json!({
                    "id": r["_id"],
                    "pull": format!("{}#{}", template(r.get("repo")), template(r.get("number"))),
                    "url": r["url"],
                    "title": r["title"],
                    "merged": merged,
                    "issue": r["key"],
                    "issueTitle": r["issueTitle"],
                    "status": r["status"],
                    "accepting": r["to"],
                });
                if truthy(r.get("author")) {
                    o["author"] = r["author"].clone();
                }
                o
            })
            .collect();
        json!({ "canAccept": p["canAccept"], "proposals": proposals })
    }))
}

pub(super) fn github_no_repository(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    _: &Verified,
) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("required project");
    let none = bool(a, "no_repository")?
        .ok_or_else(|| AppError::app("bad_request", "no_repository is required: true or false"))?;
    set_no_repository_for(ctx, w, str_of(&project, "_id"), none, Some(me))?;
    Ok(plain(json!({ "project": project.get("name"), "noRepository": none })))
}

/// Disconnect a repository from a project; what it linked stays (KOB-140). The device owner's call.
/// TS: agentApi.ts:2550-2556
pub(super) fn github_unlink(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("required project");
    let repo = connected_repo(w, str_of(&project, "_id"), need_max(a, "repo", 200)?)?;
    unlink_repo_for(ctx, w, str_of(&repo, "_id"), Some(me))?;
    Ok(plain(json!({ "ok": true, "repo": repo.get("fullName"), "connected": false })))
}

/// Whether a connected repository's pull requests move this project's issues (KOB-140). The device owner's call.
/// TS: agentApi.ts:2558-2565
pub(super) fn github_automation(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("required project");
    let repo = connected_repo(w, str_of(&project, "_id"), need_max(a, "repo", 200)?)?;
    let automation =
        bool(a, "automation")?.ok_or_else(|| AppError::app("bad_request", "automation is required: true or false"))?;
    set_automation_for(ctx, w, str_of(&repo, "_id"), automation, Some(me))?;
    Ok(plain(json!({ "repo": repo.get("fullName"), "automation": automation })))
}

/// Say a repository that named this project's issues is not for it, by the id github_status gives (KOB-140). The
/// device owner's call. TS: agentApi.ts:2576-2585
pub(super) fn github_dismiss_stray(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    _: &Verified,
) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("required project");
    let id = need_max(a, "stray", 100)?;
    let stray = if is_id_of(id, Table::GithubStrays) { w.get(Table::GithubStrays, id)? } else { None };
    let here = |s: &Doc| str_of(s, "projectId") == str_of(&project, "_id") && !truthy(s.get("dismissed"));
    let Some(stray) = stray.filter(here) else {
        return Err(AppError::app("not_found", "No such repository waiting here. github_status lists them as strays."));
    };
    dismiss_stray_for(ctx, w, &stray, Some(me))?;
    Ok(plain(json!({ "ok": true, "repo": stray.get("repo") })))
}

/// The most proposals one list names. TS: agentApi.ts:2606 `fewer(k, x, 50)`
const DECIDED_AT_ONCE: usize = 50;

/// Accept some proposals, which links each pull request and moves its issue as the merge would have, and dismiss
/// others (KOB-140). Needs edit on the issues. TS: agentApi.ts:2598-2621
pub(super) fn github_proposals_decide(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    _: &Verified,
) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("required project");
    let ids = |k: &str| -> AppResult<Vec<String>> {
        let Some(x) = a.get(k) else { return Ok(Vec::new()) };
        let listed = x.as_array().filter(|xs| xs.iter().all(|y| y.as_str().is_some_and(|y| !y.is_empty())));
        let Some(xs) = listed else {
            return Err(AppError::app(
                "bad_request",
                format!("{k} must be a list of proposal ids from github_proposals"),
            ));
        };
        fewer(k, xs.len(), DECIDED_AT_ONCE)?;
        xs.iter()
            .filter_map(Value::as_str)
            .map(|y| match is_id_of(y, Table::GithubProposals) {
                true => Ok(y.to_owned()),
                false => Err(AppError::app("not_found", format!("No proposal {y}. github_proposals lists them."))),
            })
            .collect()
    };
    let accept = ids("accept")?;
    let dismiss = ids("dismiss")?;
    if accept.is_empty() && dismiss.is_empty() {
        return Err(AppError::app("bad_request", "Pass accept, dismiss or both: lists of ids from github_proposals"));
    }
    if accept.iter().any(|id| dismiss.contains(id)) {
        return Err(AppError::app("bad_request", "A proposal cannot be accepted and dismissed at once"));
    }
    for id in accept.iter().chain(&dismiss) {
        let p = w.get(Table::GithubProposals, id)?;
        if p.is_none_or(|p| str_of(&p, "projectId") != str_of(&project, "_id")) {
            let name = template(project.get("name"));
            return Err(AppError::app(
                "not_found",
                format!("No proposal {id} in {name}. github_proposals lists them."),
            ));
        }
    }
    let accepted = accept_proposals_for(ctx, w, &accept, Some(me))?;
    let dismissed = dismiss_proposals_for(ctx, w, &dismiss, Some(me))?;
    Ok(plain(json!({ "accepted": accepted, "dismissed": dismissed })))
}
