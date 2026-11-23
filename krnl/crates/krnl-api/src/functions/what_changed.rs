//! Releases' loading read (TS: hub/convex/whatChanged.ts:43-117), and a project's links to what
//! changed? products (`links`), with what changed?'s library (`lib`).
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

pub const FUNCTIONS: Functions = &[
    ("whatChanged:status", Run::Query(status)),
    ("whatChanged:link", Run::Action(links::link)),
    ("whatChanged:products", Run::Action(links::products)),
    ("whatChanged:enable", Run::Action(links::enable)),
    ("whatChanged:unlink", Run::Action(links::unlink)),
    ("whatChanged:command", Run::Action(links::command)),
    ("whatChanged:captureIssue", Run::Action(links::capture_issue)),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StatusArgs {
    project_id: String,
}

/// TS: whatChanged.ts:74-77 linksOf: the project's links, from either shape they are stored in, one
/// object from before KOB-43 or a list.
pub(crate) fn links_of(project: &Doc) -> &[Value] {
    match project.get("whatChanged") {
        None => &[],
        Some(Value::Array(links)) => links,
        Some(link) => std::slice::from_ref(link),
    }
}

/// A link as the answers that project it read it: `productId` and `origin` as text, `name` and `slug` as
/// text when they are there. Anything else fails, as the status query's returns validator fails it.
pub(crate) struct Link<'a> {
    pub product_id: &'a str,
    pub origin: &'a str,
    pub name: Option<&'a str>,
    pub slug: Option<&'a str>,
}

pub(crate) fn links(project: &Doc) -> AppResult<Vec<Link<'_>>> {
    let invalid = || AppError::Internal(anyhow::anyhow!("Invalid stored releases link"));
    links_of(project)
        .iter()
        .map(|link| {
            let text = |key: &str| link.get(key).and_then(Value::as_str).ok_or_else(invalid);
            let label = |key: &str| match link.get(key) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(s)) => Ok(Some(s.as_str())),
                Some(_) => Err(invalid()),
            };
            Ok(Link {
                product_id: text("productId")?,
                origin: text("origin")?,
                name: label("name")?,
                slug: label("slug")?,
            })
        })
        .collect()
}

pub(crate) struct Rights {
    pub project: Doc,
    pub member: Visible<Doc>,
    pub role: &'static str,
    pub can_manage: bool,
}

// TS: whatChanged.ts:43-58 (rights); lib/whatChanged.ts:32-36 (delegatedRole).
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

// TS: whatChanged.ts:91-117 (status). Native has no provisioning service, so `provisioning` is null,
// as the TS answers with `provisioning()` unconfigured.
fn status(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: StatusArgs = args(a)?;
    id_arg(&a.project_id, Table::Projects, "projectId")?;
    let rights = rights(ctx, r, &a.project_id, None)?;
    let products: Vec<Value> = links(&rights.project)?
        .into_iter()
        .map(|l| json!({ "productId": l.product_id, "origin": l.origin, "name": l.name, "slug": l.slug }))
        .collect();
    let out = json!({ "linked": !products.is_empty(), "products": products, "canManage": rights.can_manage,
        "role": rights.role, "provisioning": null });
    Ok(rights.member.map(|_| out))
}

mod agent;
mod attempts;
mod lib;
mod links;

pub(crate) use agent::{agent_call, product_named};
pub(crate) use lib::{remote, unseal};
pub(crate) use links::{js_string, must_manage, LinkOperation};

pub(crate) fn edit_project_link(
    ctx: &crate::rpc::ActionCtx,
    args: Value,
    unlink: bool,
    operation: &LinkOperation<'_>,
) -> AppResult<Value> {
    if let Some(reply) = ctx.query(|_, read| operation.replay(read))? {
        return Ok(reply);
    }
    if unlink {
        links::unlink_with_operation(ctx, args, Some(operation))
    } else {
        links::link_with_operation(ctx, args, Some(operation))
    }
}
#[cfg(test)]
pub(crate) use {
    lib::seal,
    links::{release, save, Save},
};

#[cfg(test)]
mod agent_tests;
#[cfg(test)]
mod lib_tests;
#[cfg(test)]
mod links_tests;
#[cfg(test)]
mod tests;
