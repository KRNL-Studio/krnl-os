//! The agent API's work queue and runs: hub/convex/agentApi.ts:1954-1963, :2139-2170, :3030-3035.
//! A queue result names the run of the verified credential (TS VERIFIED_RUN), never one the call's arguments give.

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::args::{need, need_max, str, Args, TEXT_MAX};
use super::names::{issue_for, member_for, project_for};
use super::reads::Take;
use super::shapes::name_of;
use super::writes::plain;
use super::Verified;
use crate::access::{access, viewer_for};
use crate::functions::js::{js_number_text, to_iso_string, truthy};
use crate::functions::runs::{cancel_run, js_slice_end, present, MAX_HANDOFFS};
use crate::functions::str_of;
use crate::functions::work_queue::{list_work, submit_work, SubmitArgs};
use crate::rpc::Ctx;

// TS: hub/convex/agentApi.ts:1954 (work_queue)
pub(super) fn work_queue(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, Some(need(a, "project")?))?.expect("a required project was found");
    list_work(ctx, r, me, str_of(&project, "_id"))
}

// TS: hub/convex/agentApi.ts:1958 (work_result)
pub(super) fn work_result(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, verified: &Verified) -> AppResult<Visible<Value>> {
    let issue = issue_for(w, &access(ctx, w, me), me, need(a, "id")?)?;
    let revision = a
        .get("revision")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && n.fract() == 0.0)
        .ok_or_else(|| AppError::app("bad_request", "revision must be the current job revision"))?;
    let args = SubmitArgs {
        issue_id: str_of(&issue, "_id").to_owned(),
        revision,
        summary: need_max(a, "summary", 4000)?.to_owned(),
        pull_request: need_max(a, "pull_request", 2000)?.to_owned(),
        evidence_url: need_max(a, "evidence_url", 2000)?.to_owned(),
        run_id: verified.run.clone(),
    };
    Ok(plain(submit_work(ctx, w, me, &args)?))
}

// TS: hub/convex/agentApi.ts:2139 (runs)
pub(super) fn runs(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let to = member_for(r, me, str(a, "to", TEXT_MAX)?)?;
    let status = str(a, "status", 20)?;
    let ac = access(ctx, r, me);
    let viewer = viewer_for(me);
    let mut seen = Vec::new();
    for s in ["queued", "running", "done", "failed", "cancelled"] {
        if status.is_some_and(|status| status != s) {
            continue;
        }
        let index = match &to {
            Some(to) => Index::get(Table::Runs, "by_agentId_and_status")?.eq("agentId", str_of(to, "_id")),
            None => Index::get(Table::Runs, "by_workspaceId_and_status")?.eq("workspaceId", str_of(me, "workspaceId")),
        }
        .eq("status", s);
        let mut take = Take::new(&viewer, 20, 500);
        take.feed(r.walk(&index, Order::Desc, None)?, &|run| ac.run_visible(run))?;
        seen.extend(take.finish().0.into_iter().map(Visible::into_inner));
    }
    seen.retain(|run| to.as_ref().is_none_or(|to| run.get("agentId") == to.get("_id")));
    let created = |run: &Doc| run.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0);
    seen.sort_by(|x, y| created(y).total_cmp(&created(x)));
    seen.truncate(30);
    let mut out = Vec::new();
    for run in seen {
        let started = match run.get("startedAt") {
            Some(t) if truthy(Some(t)) => {
                let iso = to_iso_string(t.as_f64().unwrap_or(f64::NAN))
                    .ok_or_else(|| AppError::Internal(anyhow::anyhow!("Invalid time value")))?;
                Some(json!(iso))
            }
            other => other.cloned(),
        };
        let mut row = present(vec![
            ("id", run.get("_id").cloned()),
            ("to", name_of(r, run.get("agentId").and_then(Value::as_str))?),
            ("status", run.get("status").cloned()),
            ("device", run.get("device").cloned()),
            ("exit", run.get("exit").cloned()),
            ("started", started),
        ]);
        if truthy(run.get("depth")) {
            row.insert(
                "handOff".into(),
                json!(format!(
                    "{} of {}",
                    js_number_text(run["depth"].as_f64().unwrap_or(0.0)),
                    js_number_text(MAX_HANDOFFS)
                )),
            );
            if let Some(by) = name_of(r, run.get("requestedBy").and_then(Value::as_str))? {
                row.insert("by".into(), by);
            }
            if let Some(parent) = run.get("parentRunId") {
                row.insert("fromRun".into(), parent.clone());
            }
        }
        if let Some(tail) = run.get("tail").and_then(Value::as_str) {
            row.insert("tail".into(), json!(js_slice_end(tail, 500)));
        }
        out.push(Value::Object(row));
    }
    Ok(plain(Value::Array(out)))
}

// TS: hub/convex/agentApi.ts:3031 (run_cancel)
pub(super) fn run_cancel(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let id = need(a, "id")?;
    let run = if is_id_of(id, Table::Runs) { w.get(Table::Runs, id)? } else { None };
    let run = run
        .filter(|run| run.get("workspaceId") == me.get("workspaceId"))
        .ok_or_else(|| AppError::app("not_found", "No such run"))?;
    Ok(plain(json!({ "cancelled": cancel_run(ctx, w, me, &run)? })))
}
