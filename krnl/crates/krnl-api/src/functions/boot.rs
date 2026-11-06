//! Helpers the workspace modules share. The shell's first calls (users, workspaces, projects,
//! members, channels, run limits, saved issue views, the inbox badge and the presence room) are each
//! in their own module.

use krnl_core::{AppResult, Table};
use krnl_store::Doc;
use serde::Deserialize;
use serde_json::Value;

use super::args::{args, id_arg};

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
