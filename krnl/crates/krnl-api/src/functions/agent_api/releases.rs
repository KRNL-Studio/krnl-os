//! hub/convex/agentApi.ts:2492-2531: a project's saved Releases links, and what each of its repositories sends to a
//! linked product (KOB-142), read and chosen as the agent itself.
use super::args::{need, need_max, shown, str, Args};
use super::names::project_for;
use super::writes::plain;
use super::Verified;
use crate::functions::github_store::connected_repo;
use crate::functions::js::to_iso_string;
use crate::functions::release_feeds::{feeds_for, retry_feed_for, set_feed_for, FeedArgs, Mode};
use crate::functions::{str_of, what_changed};
use crate::rpc::Ctx;
use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

// TS: hub/convex/agentApi.ts:2494 (release_status).
pub(super) fn release_status(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, Some(need(a, "project")?))?.expect("required project");
    let rights = what_changed::rights(ctx, r, str_of(&project, "_id"), Some(me))?;
    let products = what_changed::links(&rights.project)?
        .into_iter()
        .map(|link| {
            let mut out = json!({ "id": link.product_id });
            if let Some(name) = link.name.filter(|s| !s.is_empty()) {
                out["name"] = json!(name);
            }
            if let Some(slug) = link.slug.filter(|s| !s.is_empty()) {
                out["slug"] = json!(slug);
                out["url"] = json!(format!("{}/{slug}", link.origin));
            } else {
                out["origin"] = json!(link.origin);
            }
            out
        })
        .collect::<Vec<_>>();
    // TS: agentApi.ts:2501 `canEnable: r.canManage && !!provisioning()`. Native has no provisioning
    // service, so it answers as the TS does with `provisioning()` unconfigured.
    Ok(rights.member.map(|_| {
        json!({ "products": products, "role": rights.role,
        "canManage": rights.can_manage, "canEnable": false })
    }))
}

// TS: agentApi.ts:797-808 releaseProduct: the project a Releases call names and the linked product it means, the one
// named or the only one (KOB-142).
fn release_product(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<(Doc, String)> {
    let project = project_for(ctx, r, me, Some(need(a, "project")?))?.expect("required project");
    let links = what_changed::links_of(&project);
    let name = str_of(&project, "name");
    let id = |l: &Value| l.get("productId").and_then(Value::as_str).unwrap_or_default().to_owned();
    if let Some(reference) = str(a, "product", 200)? {
        let product_id = what_changed::product_named(links, reference);
        if !links.iter().any(|l| l.get("productId").and_then(Value::as_str) == Some(product_id.as_str())) {
            return Err(AppError::app(
                "not_found",
                format!("{name} does not link a product called {reference}. release_status lists what it links."),
            ));
        }
        return Ok((project, product_id));
    }
    if links.len() != 1 {
        let refused = if links.is_empty() {
            format!("{name} links no product yet")
        } else {
            format!("{name} links {} products: name one as product. release_status lists them.", links.len())
        };
        return Err(AppError::app("bad_request", refused));
    }
    let product_id = id(&links[0]);
    Ok((project, product_id))
}

// TS: agentApi.ts:2505-2513 release_feeds: what each of a project's repositories sends to a linked product.
pub(super) fn release_feeds(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let (project, product_id) = release_product(ctx, r, me, a)?;
    let f = feeds_for(ctx, r, str_of(&project, "_id"), &product_id, Some(me))?
        .ok_or_else(|| AppError::app("forbidden", "This agent cannot reach that product"))?;
    let mut repos = Vec::new();
    for x in f.get()["repos"].as_array().into_iter().flatten() {
        let mut repo = json!({ "repo": x["fullName"], "branch": x["defaultBranch"], "mode": x["mode"],
            "waiting": x["waiting"], "stopped": x["stopped"] });
        if let Some(last) = x.get("last") {
            // `{ ...x.last, at: new Date(x.last.at).toISOString() }`, which throws for a time past JavaScript's dates.
            let mut shown = last.clone();
            let at = last.get("at").and_then(Value::as_f64).and_then(to_iso_string);
            shown["at"] = json!(at.ok_or_else(|| AppError::Internal(anyhow::anyhow!("Invalid time value")))?);
            repo["last"] = shown;
        }
        repos.push(repo);
    }
    let can_manage = f.get()["canManage"].clone();
    Ok(f.map(|_| json!({ "canManage": can_manage, "repos": repos })))
}

// TS: agentApi.ts:2515-2523 release_feed_set: chooses what a connected repository sends to a linked product: merged
// pull requests, pushes to its default branch, or nothing. The device owner's call.
pub(super) fn release_feed_set(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let (project, product_id) = release_product(ctx, w, me, a)?;
    let project_id = str_of(&project, "_id");
    let repo = connected_repo(w, project_id, need_max(a, "repo", 200)?)?;
    let Some(mode) = a.get("mode").and_then(Value::as_str).and_then(Mode::of) else {
        let got = a.get("mode").map_or_else(|| "undefined".to_owned(), shown);
        return Err(AppError::app("bad_request", format!("mode must be off, pulls or pushes; got {got}")));
    };
    let feed = FeedArgs { project_id, product_id: &product_id, github_repo_id: str_of(&repo, "_id") };
    set_feed_for(ctx, w, &feed, mode, Some(me))?;
    Ok(plain(json!({ "repo": repo.get("fullName"), "mode": mode.name() })))
}

// TS: agentApi.ts:2525-2531 release_feed_retry: sends again every change a repository stopped trying to send to a
// linked product. The device owner's call.
pub(super) fn release_feed_retry(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let (project, product_id) = release_product(ctx, w, me, a)?;
    let project_id = str_of(&project, "_id");
    let repo = connected_repo(w, project_id, need_max(a, "repo", 200)?)?;
    let feed = FeedArgs { project_id, product_id: &product_id, github_repo_id: str_of(&repo, "_id") };
    let sent = retry_feed_for(ctx, w, &feed, Some(me))?;
    Ok(plain(json!({ "repo": repo.get("fullName"), "sent": sent })))
}
