//! Releases' loading read. TS: hub/convex/whatChanged.ts:40-122.
//!
//! Native has no remote provisioning service, so `provisioning` is null. This says nothing about
//! stored links: project.whatChanged is projected in its saved order, without opening a token.
use super::args::{args, id_arg};
use super::{str_of, Functions, Run};
use crate::access::{access, is_admin, live_project, seen_member, Level};
use crate::rpc::{Ctx, Reply};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::Read;
use serde::Deserialize;
use serde_json::{json, Value};

pub const FUNCTIONS: Functions = &[("whatChanged:status", Run::Query(status))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusArgs {
    project_id: String,
}

// TS: whatChanged.ts:80-83 (linksOf), 114-117 (public projection). Missing optional labels become
// null, including malformed old labels. Invalid required fields refuse the read rather than
// fabricate a valid link, silently drop a retained product or claim it is unlinked.
fn products(saved: Option<&Value>) -> AppResult<Vec<Value>> {
    let links = match saved {
        None => &[][..],
        Some(Value::Array(links)) => links.as_slice(),
        Some(link) => std::slice::from_ref(link),
    };
    links
        .iter()
        .map(|link| {
            let text = |key: &str| {
                link.get(key)
                    .and_then(Value::as_str)
                    .ok_or_else(|| AppError::Internal(anyhow::anyhow!("Invalid stored releases link")))
            };
            Ok(json!({ "productId": text("productId")?, "origin": text("origin")?,
                "name": link.get("name").and_then(Value::as_str),
                "slug": link.get("slug").and_then(Value::as_str) }))
        })
        .collect()
}

// TS: whatChanged.ts:40-57 (rights), 95-122 (status); lib/whatChanged.ts:32-36 (delegatedRole).
// Only the public human read is ported. Agents' `as` authority is a different, internal path.
fn status(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: StatusArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let project = live_project(r, &a.project_id)?.ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let (_, me) = seen_member(ctx, r, str_of(&project, "workspaceId"))?
        .ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))?;
    if str_of(me.get(), "kind") != "human" {
        return Err(AppError::app("forbidden", "Use a human session"));
    }
    let perms = access(ctx, r, me.get()).perms(Some(&a.project_id))?;
    if perms.issues == Level::None || perms.docs == Level::None {
        return Err(AppError::app("forbidden", "You need access to issues and knowledge in this project"));
    }
    let can_manage = is_admin(me.get());
    let role = if can_manage {
        "publisher"
    } else if perms.issues == Level::Edit && perms.docs == Level::Edit {
        "editor"
    } else {
        "viewer"
    };
    let products = products(project.get("whatChanged"))?;
    let out = json!({ "linked": !products.is_empty(), "products": products, "canManage": can_manage,
        "role": role, "provisioning": null });
    Ok(me.map(|_| out))
}

#[cfg(test)]
mod tests;
