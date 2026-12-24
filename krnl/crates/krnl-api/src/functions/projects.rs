//! Projects (hub/convex/projects.ts): making one and changing its name, key, colour, description and
//! status. Keys are kept one per project by `project_keys`.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::js::{js_slice, js_trim, truthy};
use super::project_keys::{assert_key_free, insert_project, retire_key, workspace_projects, NewProject, KEY_MAX};
use super::{str_of, Functions, Run};
use crate::access::{is_admin, perms_for, require_member, visible_project_ids, Level};
use crate::rpc::Ctx;

pub const FUNCTIONS: Functions =
    &[("projects:create", Run::Mutation(create)), ("projects:update", Run::Mutation(update))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    workspace_id: String,
    name: String,
    #[serde(default, deserialize_with = "optional")]
    color: Option<String>,
}

fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateArgs { workspace_id, name, color } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    if str_of(&me, "role") == "guest" {
        return Err(AppError::app("forbidden", "Guests cannot create projects"));
    }
    let clean = js_slice(js_trim(&name), 80);
    if clean.is_empty() {
        return Err(AppError::app("bad_request", "Give the project a name"));
    }
    let project = insert_project(w, &workspace_id, clean, color.as_deref(), NewProject::default())?;
    Ok(project["_id"].clone())
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    Active,
    Paused,
    Done,
    Archived,
}

impl Status {
    fn name(self) -> &'static str {
        match self {
            Status::Active => "active",
            Status::Paused => "paused",
            Status::Done => "done",
            Status::Archived => "archived",
        }
    }
}

/// `ProjectPatch`: what a change to a project may set.
#[derive(Default)]
pub(crate) struct ProjectPatch {
    pub name: Option<String>,
    pub key: Option<String>,
    pub color: Option<String>,
    pub description: Option<String>,
    pub status: Option<Status>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    project_id: String,
    #[serde(default, deserialize_with = "optional")]
    name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    key: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    color: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    description: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    status: Option<Status>,
}

fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let UpdateArgs { project_id, name, key, color, description, status } = args(a)?;
    let patch = ProjectPatch { name, key, color, description, status };
    id_arg(&project_id, Table::Projects, "projectId")?;
    let project = w.get(Table::Projects, &project_id)?.ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let me = require_member(ctx, w, str_of(&project, "workspaceId"))?;
    update_project_for(ctx, w, &me, &project, patch)?;
    Ok(Value::Null)
}

/// A hex colour, `#` and six hex digits in either case.
fn is_hex_colour(c: &str) -> bool {
    c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|d| d.is_ascii_hexdigit())
}

/// Whether `me` may change a project at all: owners, admins and anyone who can edit its issues.
/// TS: projects.ts assertMayChangeProject
pub(crate) fn assert_may_change_project(ctx: &Ctx, w: &Write, me: &Doc, project: &Doc) -> AppResult<()> {
    let p = perms_for(ctx, w, me, Some(str_of(project, "_id")))?;
    if !is_admin(me) && p.issues != Level::Edit {
        return Err(AppError::app("forbidden", "You cannot change this project"));
    }
    // Said only to someone who may change it, so no one else learns it is going.
    if truthy(project.get("deletingAt")) {
        return Err(AppError::app("bad_request", "This project is being deleted for good"));
    }
    Ok(())
}

/// `updateProjectFor`: the one place a project's key changes (KOB-54). Owners, admins and anyone who
/// can edit its issues may change a project.
pub(crate) fn update_project_for(ctx: &Ctx, w: &Write, me: &Doc, project: &Doc, patch: ProjectPatch) -> AppResult<()> {
    let project_id = str_of(project, "_id");
    assert_may_change_project(ctx, w, me, project)?;
    let mut out = Doc::new();
    if let Some(name) = &patch.name {
        let name = js_slice(js_trim(name), 80);
        if name.is_empty() {
            return Err(AppError::app("bad_request", "Name cannot be empty"));
        }
        out.insert("name".into(), json!(name));
    }
    let mut key = None;
    if let Some(k) = &patch.key {
        let k: String =
            k.to_uppercase().chars().filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).take(KEY_MAX).collect();
        if k.is_empty() {
            return Err(AppError::app("bad_request", "Key needs a letter or digit"));
        }
        // Issue keys like ATL-12 must name one issue, so no two projects in a workspace share a key.
        let projects = workspace_projects(w, str_of(project, "workspaceId"))?;
        assert_key_free(w, project, &projects, &k, &visible_project_ids(ctx, w, me)?)?;
        out.insert("key".into(), json!(k));
        key = Some(k);
    }
    if let Some(color) = &patch.color {
        if !is_hex_colour(color) {
            return Err(AppError::app("bad_request", "A colour is a hex value like #4f46e5"));
        }
        out.insert("color".into(), json!(color));
    }
    if let Some(description) = &patch.description {
        out.insert("description".into(), json!(js_slice(description, 2000)));
    }
    if let Some(status) = patch.status {
        out.insert("status".into(), json!(status.name()));
    }
    if let Some(key) = &key {
        retire_key(w, project, key)?;
    }
    if out.get("status") == Some(&json!("archived")) {
        super::run_requests::end_for(w, "projectId", project_id)?;
    }
    w.patch(Table::Projects, project_id, out)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_colour_is_a_hash_and_six_hex_digits() {
        assert!(is_hex_colour("#4f46e5"));
        assert!(is_hex_colour("#4F46E5"));
        assert!(!is_hex_colour("4f46e5"));
        assert!(!is_hex_colour("#4f46e"));
        assert!(!is_hex_colour("#4f46eg"));
        assert!(!is_hex_colour("#4f46e5 "));
    }
}
