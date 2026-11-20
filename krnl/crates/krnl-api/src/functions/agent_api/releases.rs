//! hub/convex/agentApi.ts:2492-2503: a project's saved Releases links, read as the agent itself.
use super::args::{need, Args};
use super::names::project_for;
use crate::functions::{str_of, what_changed};
use crate::rpc::Ctx;
use krnl_core::access::Visible;
use krnl_core::AppResult;
use krnl_store::{Doc, Read};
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
