//! Who the caller is in a workspace, and what they may do there (lib/access.ts).

use std::collections::HashMap;

use krnl_core::access::{check, Membership, Role, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read, Write};
use serde::Serialize;
use serde_json::{json, Value};

use super::str_of;
use crate::rpc::Ctx;

fn role_of(s: &str) -> Role {
    match s {
        "owner" => Role::Owner,
        "admin" => Role::Admin,
        "guest" => Role::Guest,
        _ => Role::Member,
    }
}

/// The caller and the workspaces they are in (not removed).
pub fn viewer_of(r: &Read, user: &Doc) -> AppResult<Viewer> {
    let user_id = str_of(user, "_id").to_owned();
    let mut memberships = HashMap::new();
    let all = r.scan(Table::Members, &[("userId", json!(user_id))], krnl_store::Order::Asc, None)?;
    // Every membership of one person: the walk is bounded by how many workspaces they are in.
    let (rows, _) = all.visible_page(
        &Viewer { user_id: user_id.clone(), memberships: HashMap::new() },
        &|_: &Viewer, m: &Doc| m.get("removed") != Some(&Value::Bool(true)),
        1000,
    );
    for m in rows {
        let m = m.into_inner();
        memberships.insert(
            str_of(&m, "workspaceId").to_owned(),
            Membership { member_id: str_of(&m, "_id").to_owned(), role: role_of(str_of(&m, "role")) },
        );
    }
    Ok(Viewer { user_id, memberships })
}

/// May see a row: it is in a workspace the viewer is in. Projects, folders and grants narrow this
/// for guests and agents in today's backend; this slice has one owner, so that port comes later.
pub fn in_workspace(v: &Viewer, d: &Doc) -> bool {
    v.membership(str_of(d, "workspaceId")).is_some()
}

/// The caller's membership row in a workspace, checked.
pub fn member_of(ctx: &Ctx, r: &Read, workspace: &str) -> AppResult<Option<(Viewer, Visible<Doc>)>> {
    let Some(user) = ctx.user(r)? else { return Ok(None) };
    if user.contains_key("deletion") {
        return Ok(None);
    }
    let viewer = viewer_of(r, &user)?;
    let Some(m) = viewer.membership(workspace) else { return Ok(None) };
    let Some(row) = r.get(Table::Members, &m.member_id.clone())? else { return Ok(None) };
    let mine = |v: &Viewer, d: &Doc| str_of(d, "userId") == v.user_id;
    Ok(check(&viewer, row, &mine).map(|row| (viewer, row)))
}

pub fn require_member(ctx: &Ctx, r: &Read, workspace: &str) -> AppResult<(Viewer, Visible<Doc>)> {
    member_of(ctx, r, workspace)?.ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))
}

/// For mutations: a row's workspace membership, required.
pub fn write_member(ctx: &Ctx, w: &Write, workspace: &str) -> AppResult<Doc> {
    Ok(require_member(ctx, w, workspace)?.1.into_inner())
}

/// An access level (schema.ts `level`). Each allows what the ones before it do, so `>=` is
/// lib/access.ts `atLeast`.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    None,
    View,
    Comment,
    Edit,
}

impl Level {
    pub fn name(self) -> &'static str {
        match self {
            Level::None => "none",
            Level::View => "view",
            Level::Comment => "comment",
            Level::Edit => "edit",
        }
    }
}

/// A member's level in each area (schema.ts `perms`), as `workspaces:get` gives it to the UI.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Perms {
    pub agents: Level,
    pub boards: Level,
    pub chat: Level,
    pub docs: Level,
    pub issues: Level,
}

/// What a member may do: today's per-area permissions. Owners and admins edit everything; in this
/// slice so does a member, and a guest views.
pub fn perms_for(member: &Doc) -> Perms {
    let level = if str_of(member, "role") == "guest" { Level::View } else { Level::Edit };
    Perms { agents: level, boards: level, chat: level, docs: level, issues: level }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levels_rank_as_todays_backend_ranks_them() {
        assert!(Level::Edit >= Level::Comment && Level::Comment >= Level::View && Level::View >= Level::None);
        assert!(Level::View < Level::Comment);
        let guest = json!({ "role": "guest" }).as_object().unwrap().clone();
        assert_eq!(
            serde_json::to_value(perms_for(&guest)).unwrap(),
            json!({ "agents": "view", "boards": "view", "chat": "view", "docs": "view", "issues": "view" })
        );
        let owner = json!({ "role": "owner" }).as_object().unwrap().clone();
        assert_eq!(perms_for(&owner).chat.name(), "edit");
    }
}
