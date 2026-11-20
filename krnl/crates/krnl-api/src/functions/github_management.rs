//! The no-code flag, without a repository connection. TS: hub/convex/github.ts:39-51, 410-423.
use super::args::{args, id_arg};
use super::{fields, str_of, Functions, Run};
use crate::access::{decider_for, is_admin, live_project, require_member, visible_project_ids, Decision};
use crate::rpc::Ctx;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

pub const FUNCTIONS: Functions = &[("github:setNoRepository", Run::Mutation(set_no_repository))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NoRepositoryArgs {
    project_id: String,
    no_repository: bool,
}

/// A project an owner or admin manages GitHub for, and that member: the signed-in person's, or with `as_member` an
/// agent's over the API, which decides as its device's owner, never in a run (KOB-140).
// TS: github.ts:39-51. Management does not require issues-view access.
pub(crate) fn managed(ctx: &Ctx, r: &Read, project_id: &str, as_member: Option<&Doc>) -> AppResult<(Doc, Doc)> {
    let project = live_project(r, project_id)?
        .filter(|p| as_member.is_none_or(|m| str_of(p, "workspaceId") == str_of(m, "workspaceId")))
        .ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let me = match as_member {
        Some(m) => m.clone(),
        None => require_member(ctx, r, str_of(&project, "workspaceId"))?,
    };
    if as_member.is_some() && !visible_project_ids(ctx, r, &me)?.has(project_id) {
        return Err(AppError::app("not_found", "No such project"));
    }
    if !is_admin(&decider_for(ctx, r, &me, Decision::Decide)?) {
        return Err(AppError::app("forbidden", "Only an owner or admin can connect GitHub"));
    }
    Ok((project, me))
}

fn set_no_repository(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: NoRepositoryArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    set_no_repository_for(ctx, w, &a.project_id, a.no_repository, None)?;
    Ok(Value::Null)
}

/// TS: github.ts:420-423. The agent adapter supplies its actual member and sealed caller context.
pub(crate) fn set_no_repository_for(
    ctx: &Ctx,
    w: &Write,
    project_id: &str,
    no_repository: bool,
    as_member: Option<&Doc>,
) -> AppResult<()> {
    managed(ctx, w, project_id, as_member)?;
    // Write::patch removes a field on null, matching TS's undefined rather than storing false.
    let flag = if no_repository { Value::Bool(true) } else { Value::Null };
    w.patch(Table::Projects, project_id, fields(json!({ "noRepository": flag })))?;
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;
