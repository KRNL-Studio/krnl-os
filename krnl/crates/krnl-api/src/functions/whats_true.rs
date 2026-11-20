//! Product docs' loading read. TS: hub/convex/whatsTrue.ts:45-81.
//!
//! Native has no provisioning or token-sealing service. `available` is false and `provisioning`
//! is null for everyone, including admins, as the TS answers with `WHATS_TRUE_ENCRYPTION_KEY` unset.
//! These fields describe this device's configuration, not whether an imported product exists.
//! A project's link is in `whatsTrueLinks`; one an earlier import kept aside moves there with
//! `whatsTrue:moveIn` (whats_true_move_in.rs).
use super::args::{args, id_arg};
use super::{str_of, Functions, Run};
use crate::access::{access, is_admin, live_project, seen_member, Level};
use crate::rpc::{Ctx, Reply};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde::Deserialize;
use serde_json::{json, Value};

pub const FUNCTIONS: Functions = &[("whatsTrue:status", Run::Query(status))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusArgs {
    project_id: String,
}

/// TS: whatsTrue.ts:45-47 linkOf: the project's first link by `by_projectId`, in creation order.
pub(crate) fn link_of(r: &Read, project: &str) -> AppResult<Option<Doc>> {
    Ok(r.first(Table::WhatsTrueLinks, &[("projectId", json!(project))])?)
}

/// TS: workspaceDeletion.ts:67 the workspace's first link by `by_workspaceId`, in creation order.
pub(crate) fn first_link_in(r: &Read, workspace: &str) -> AppResult<Option<Doc>> {
    Ok(r.first(Table::WhatsTrueLinks, &[("workspaceId", json!(workspace))])?)
}

/// TS: whatsTrue.ts:60 appUrl, :75 the product. Its returns validator refuses a link without a name or slug
/// as text. A link an export brought has no `tokenId`, which the export leaves out, so it is not provisioned.
fn product(link: &Doc) -> AppResult<Value> {
    let text = |key: &str| {
        link.get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("Invalid product docs link")))
    };
    let (name, slug, origin) = (text("name")?, text("slug")?, text("origin")?);
    Ok(json!({ "name": name, "slug": slug, "appUrl": format!("{origin}/app/p/{slug}"),
        "provisioned": link.contains_key("tokenId") }))
}

// TS: whatsTrue.ts:50-58 (rights), :62-81 (status). Validation, live project, membership, human session,
// knowledge access, then link projection, in that order. Admin status never skips project access.
fn status(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: StatusArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let project = live_project(r, &a.project_id)?.ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let workspace = str_of(&project, "workspaceId");
    let (_, me) =
        seen_member(ctx, r, workspace)?.ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))?;
    if str_of(me.get(), "kind") != "human" {
        return Err(AppError::app("forbidden", "Use a human session"));
    }
    if access(ctx, r, me.get()).perms(Some(&a.project_id))?.docs < Level::View {
        return Err(AppError::app("forbidden", "You need access to knowledge in this project"));
    }
    let product = link_of(r, &a.project_id)?.as_ref().map(product).transpose()?;
    let out = json!({ "product": product, "canManage": is_admin(me.get()), "available": false, "provisioning": null });
    Ok(me.map(|_| out))
}

#[cfg(test)]
mod tests;
