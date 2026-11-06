//! What the shell needs before any page that has no module of its own yet: run limits and the issue
//! pages' saved views. Users, workspaces, projects, members, channels, the inbox badge and the
//! presence room are in their own modules.

use krnl_core::access::Visible;
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::{str_of, Functions, Run};
use crate::access::seen_member;
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    // Lists that are empty in a local workspace: run limits, and the issue pages' saved views.
    ("runLimits:availability", Run::Query(run_limits_availability)),
    ("issueViews:list", Run::Query(issue_views_list)),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
}

/// `{ workspaceId: v.id('workspaces') }`.
pub(super) fn workspace_args(a: Value) -> AppResult<String> {
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    Ok(workspace_id)
}

/// A string field that is set: TS reads a missing or empty one as falsy.
pub(super) fn set<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// A list that is empty in a local workspace, after the caller's membership is checked so a
/// stranger learns nothing.
fn nothing_listed(ctx: &Ctx, r: &Read, workspace_id: &str) -> Reply {
    let Some((_, me)) = seen_member(ctx, r, workspace_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    Ok(me.map(|_| json!([])))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AvailabilityArgs {
    workspace_id: String,
    // When a limit lifts, so the query runs again then: there are no limits here.
    #[serde(default, rename = "refreshAt", deserialize_with = "optional")]
    _refresh_at: Option<f64>,
}

/// runLimits:availability: which agents may start a run now. A local workspace runs none yet.
pub fn run_limits_availability(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let AvailabilityArgs { workspace_id, .. } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    nothing_listed(ctx, r, &workspace_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

/// issueViews:list: my saved views of a project's issues, which this store has no table for yet.
pub fn issue_views_list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let ProjectArgs { project_id } = args(a)?;
    id_arg(&project_id, Table::Projects, "projectId")?;
    let Some(project) = r.get(Table::Projects, &project_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    nothing_listed(ctx, r, str_of(&project, "workspaceId"))
}
