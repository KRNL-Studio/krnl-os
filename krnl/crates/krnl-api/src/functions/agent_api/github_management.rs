//! An agent's view of a project's GitHub connection, and the no-code flag. TS: hub/convex/agentApi.ts:2534-2599
use super::args::need;
use super::names::project_for;
use super::shapes::{iso, template};
use super::writes::{bool, plain};
use super::{Args, Verified};
use crate::functions::github::{for_project_for, proposals_for};
use crate::functions::github_management::set_no_repository_for;
use crate::functions::js::truthy;
use crate::functions::str_of;
use crate::rpc::Ctx;
use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult};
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
