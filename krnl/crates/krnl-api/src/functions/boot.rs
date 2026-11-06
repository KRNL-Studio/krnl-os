//! What the shell needs before any page that has no module of its own yet: the workspace's people.
//! Users, workspaces, projects, channels, run limits, saved issue views, the inbox badge and the
//! presence room are in their own modules.

use krnl_core::access::Visible;
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::{Functions, Run};
use crate::access::{ask_page, current_members, directory_of, seen_member};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("members:mentionable", Run::Query(members_mentionable)),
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

pub fn members_mentionable(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    // A guest sees only the people and agents of their projects (lib/directory.ts).
    let sees = directory_of(ctx, r, me.get())?;
    let mut out = Vec::new();
    for kind in ["human", "agent"] {
        // Members this caller may not see are passed over without using up the 500.
        let seen = |m: &Doc| sees.as_ref().map_or(Ok(true), |d| d.sees(ctx, r, m));
        let (rows, _) = ask_page(current_members(r, &workspace_id, kind, false)?, &viewer, seen, 500)?;
        for m in rows {
            let avatar = match m.get().get("userId").and_then(Value::as_str) {
                Some(u) => r.get(Table::Users, u)?.and_then(|u| u.get("avatarUrl").cloned()),
                None => None,
            };
            out.push(m.map(|m| {
                let mut o = json!({ "id": m["_id"], "kind": kind, "name": m["name"] });
                if let Some(a) = avatar {
                    o["avatarUrl"] = a;
                }
                o
            }));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}
