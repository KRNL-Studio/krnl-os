//! TS: hub/convex/agentApi.ts:2567-2574, the existing github_no_repository action.
use super::args::need;
use super::names::project_for;
use super::writes::{bool, plain};
use super::{Args, Verified};
use crate::functions::github_management::set_no_repository_for;
use crate::functions::str_of;
use crate::rpc::Ctx;
use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

pub(super) fn github_no_repository(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    _: &Verified,
) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, Some(need(a, "project")?))?.expect("required project");
    let none = bool(a, "no_repository")?
        .ok_or_else(|| AppError::app("bad_request", "no_repository is required: true or false"))?;
    set_no_repository_for(ctx, w, str_of(&project, "_id"), none, Some(me))?;
    Ok(plain(json!({ "project": project.get("name"), "noRepository": none })))
}
