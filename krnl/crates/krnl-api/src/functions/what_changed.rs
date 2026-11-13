//! Releases' loading read. TS: hub/convex/whatChanged.ts:40-122.
//!
//! Native has no remote provisioning service, so `provisioning` is null. This says nothing about
//! stored links: project.whatChanged is projected in its saved order, without opening a token.
use super::args::{args, id_arg};
use super::{str_of, Functions, Run};
use crate::access::{
    access, decider_for, in_workspace, is_admin, live_project, seen_member, viewer_for, visible_project_ids, Decision,
    Level,
};
use crate::rpc::{Ctx, Reply};
use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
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
pub(crate) struct Link<'a> {
    pub product_id: &'a str,
    pub origin: &'a str,
    pub name: Option<&'a str>,
    pub slug: Option<&'a str>,
}

pub(crate) fn links(saved: Option<&Value>) -> AppResult<Vec<Link<'_>>> {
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
            Ok(Link {
                product_id: text("productId")?,
                origin: text("origin")?,
                name: link.get("name").and_then(Value::as_str),
                slug: link.get("slug").and_then(Value::as_str),
            })
        })
        .collect()
}

fn products(saved: Option<&Value>) -> AppResult<Vec<Value>> {
    Ok(links(saved)?
        .into_iter()
        .map(|l| {
            json!({ "productId": l.product_id, "origin": l.origin,
        "name": l.name, "slug": l.slug })
        })
        .collect())
}

pub(crate) struct Rights {
    pub project: Doc,
    pub member: Visible<Doc>,
    pub role: &'static str,
    pub can_manage: bool,
}

// TS: whatChanged.ts:40-57 (rights); lib/whatChanged.ts:32-36 (delegatedRole).
pub(crate) fn rights(ctx: &Ctx, r: &Read, project_id: &str, as_member: Option<&Doc>) -> AppResult<Rights> {
    let project = live_project(r, project_id)?
        .filter(|p| as_member.is_none_or(|m| str_of(p, "workspaceId") == str_of(m, "workspaceId")))
        .ok_or_else(|| AppError::app("not_found", "No such project"))?;
    let me = match as_member {
        Some(m) => {
            if !visible_project_ids(ctx, r, m)?.has(project_id) {
                return Err(AppError::app("not_found", "No such project"));
            }
            krnl_core::access::check(&viewer_for(m), m.clone(), &in_workspace)
                .ok_or_else(|| AppError::Internal(anyhow::anyhow!("an agent outside its own workspace")))?
        }
        None => {
            seen_member(ctx, r, str_of(&project, "workspaceId"))?
                .ok_or_else(|| AppError::app("forbidden", "You are not in this workspace"))?
                .1
        }
    };
    let human = str_of(me.get(), "kind") == "human";
    if as_member.is_none() && !human {
        return Err(AppError::app("forbidden", "Use a human session"));
    }
    let perms = access(ctx, r, me.get()).perms(Some(project_id))?;
    if perms.issues == Level::None || perms.docs == Level::None {
        return Err(AppError::app("forbidden", "You need access to issues and knowledge in this project"));
    }
    let role = if human && is_admin(me.get()) {
        "publisher"
    } else if perms.issues == Level::Edit && perms.docs == Level::Edit {
        "editor"
    } else {
        "viewer"
    };
    let can_manage = if human {
        is_admin(me.get())
    } else {
        decider_for(ctx, r, me.get(), Decision::Decide).ok().as_ref().is_some_and(is_admin)
    };
    Ok(Rights { project, member: me, role, can_manage })
}

// TS: whatChanged.ts:95-122 (status). Native has no provisioning service.
fn status(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: StatusArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let rights = rights(ctx, r, &a.project_id, None)?;
    let products = products(rights.project.get("whatChanged"))?;
    let out = json!({ "linked": !products.is_empty(), "products": products, "canManage": rights.can_manage,
        "role": rights.role, "provisioning": null });
    Ok(rights.member.map(|_| out))
}

#[cfg(test)]
mod tests;
