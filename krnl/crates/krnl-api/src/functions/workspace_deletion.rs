//! Workspace deletion lifecycle from hub/convex/workspaceDeletion.ts, with native OS authentication.

use krnl_core::{AppError, AppResult, Table};
use krnl_store::sync_authority_store::{Action, AuthorityPin};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg};
use super::database_relations::random_uuid;
use super::delete_forever::{release_authority, release_authority_step};
use super::js::{js_number, js_trim, truthy};
use super::notify::{notify, Notice};
use super::purge::{purge, Options, Root, RootKind};
use super::what_changed::links_of;
use super::whats_true::first_link_in;
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{deletion_day, require_member, require_user, take, viewer_for};
use crate::rpc::Ctx;
use crate::{native_auth, scheduler, App};

const GONE: &str = "Not finished: the workspace was deleted.";

pub const FUNCTIONS: Functions =
    &[("workspaceDeletion:schedule", Run::Mutation(schedule)), ("workspaceDeletion:cancel", Run::Mutation(cancel))];
pub const JOBS: Jobs = &[("workspaceDeletion:due", Job::Mutation(due))];
// TS: hub/shared/deletion.ts:6.
const WORKSPACE_GRACE_MS: f64 = 14.0 * 24.0 * 60.0 * 60_000.0;

// TS: hub/convex/workspaceDeletion.ts:18-22. Closing workspaces still allow an owner to cancel.
fn require_owner(ctx: &Ctx, r: &Read, workspace_id: &str) -> AppResult<Doc> {
    let me = require_member(ctx, r, workspace_id)?;
    if str_of(&me, "kind") != "human" || str_of(&me, "role") != "owner" {
        return Err(AppError::app("forbidden", "Only an owner can delete a workspace"));
    }
    Ok(me)
}

// TS: hub/convex/workspaceDeletion.ts:25-39. Filter before taking 50, and let notify exclude the actor.
fn tell_owners(w: &Write, ws: &Doc, actor: &Doc, title: String, preview: String) -> AppResult<()> {
    let owners =
        Index::get(Table::Members, "by_workspaceId_and_kind")?.eq("workspaceId", str_of(ws, "_id")).eq("kind", "human");
    let owners = take(w.walk(&owners, Order::Asc, None)?, 50, |m| {
        str_of(m, "role") == "owner" && m.get("removed") != Some(&Value::Bool(true))
    });
    let viewer = viewer_for(actor);
    for owner in owners {
        notify(
            w,
            &viewer,
            str_of(&owner, "_id"),
            Notice {
                workspace_id: str_of(ws, "_id").to_owned(),
                kind: "workspace",
                actor_id: Some(str_of(actor, "_id").to_owned()),
                title: title.clone(),
                preview: Some(preview.clone()),
                ..Notice::default()
            },
        )?;
    }
    Ok(())
}

// TS: hub/convex/workspaceDeletion.ts:67-72. The workspace's first docs link names its project, or
// "each project" once that project has gone.
fn docs_link(r: &Read, workspace_id: &str) -> AppResult<Option<String>> {
    let Some(link) = first_link_in(r, workspace_id)? else { return Ok(None) };
    let project =
        match link.get("projectId").and_then(Value::as_str).filter(|id| krnl_core::id::is_id_of(id, Table::Projects)) {
            Some(id) => r.get(Table::Projects, id)?,
            None => None,
        };
    Ok(Some(project.as_ref().and_then(|p| p.get("name")).and_then(Value::as_str).unwrap_or("each project").to_owned()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ScheduleArgs {
    workspace_id: String,
    confirm: String,
}

// TS: hub/convex/workspaceDeletion.ts:41-87. Keep confirmation, proof, release and docs checks in order.
fn schedule(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    super::workspaces::require_unprovisioned(ctx.app)?;
    let ScheduleArgs { workspace_id, confirm } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_owner(ctx, w, &workspace_id)?;
    let ws = w
        .get(Table::Workspaces, &workspace_id)?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("The member's workspace is missing")))?;
    if truthy(ws.get("deletion")) {
        let at = ws.get("deletion").and_then(|d| d.get("at")).and_then(Value::as_f64).unwrap_or(0.0);
        return Err(AppError::app("bad_request", format!("It is being deleted already, on {}", deletion_day(at))));
    }
    if js_trim(&confirm) != js_trim(str_of(&ws, "name")) {
        return Err(AppError::app("bad_request", "Type the workspace name exactly as it is shown"));
    }
    native_auth::require_recent(ctx, w)?;
    let projects = Index::get(Table::Projects, "by_workspaceId_and_order")?.eq("workspaceId", workspace_id.as_str());
    let linked = take(w.walk(&projects, Order::Asc, None)?, 1, |p| {
        !links_of(p).is_empty()
            || p.get("whatChangedOpen").and_then(Value::as_array).is_some_and(|open| !open.is_empty())
    });
    if let Some(project) = linked.first() {
        let name = str_of(project, "name");
        if links_of(project).is_empty() {
            return Err(AppError::app("bad_request", format!("An Enable releases in {name} did not finish, and what changed? may still hold a token for it. KRNL OS is revoking it: try again later.")));
        }
        return Err(AppError::app(
            "bad_request",
            format!("Unlink {name}’s what changed? products first, on its Releases page, so their tokens are revoked"),
        ));
    }
    if let Some(name) = docs_link(w, &workspace_id)? {
        return Err(AppError::app(
            "bad_request",
            format!("Unlink {name}’s docs first, on its Docs page, so the token is revoked"),
        ));
    }
    if let Some(pin) = release_authority(w, &workspace_id)? {
        workspace_releases_idle(w, pin, &workspace_id)?;
        let receipt =
            release_authority_step(w, pin, workspace_id.as_bytes(), &random_uuid(), Action::Control, |w, _| {
                schedule_deletion(ctx, w, &ws, &me)
            })?;
        return Ok(receipt.reply.result);
    }
    schedule_deletion(ctx, w, &ws, &me)
}

fn workspace_releases_idle(r: &Read, pin: AuthorityPin, workspace: &str) -> AppResult<()> {
    let held: bool = r
        .conn()
        .query_row(
            "select exists(select 1 from sync_authority_resources_v2 where workspace = ?1
              and phase != 'finished' and cast(resource as text) like 'release-project/2/%')
            or exists(select 1 from releaseSends where doc ->> '$.workspaceId' = ?2)",
            (pin.workspace, workspace),
            |row| row.get(0),
        )
        .map_err(anyhow::Error::from)?;
    if held {
        return Err(AppError::app(
            "conflict",
            "A release change may still be in flight. Reconcile it before deleting.",
        ));
    }
    Ok(())
}

fn schedule_deletion(ctx: &Ctx, w: &Write, ws: &Doc, me: &Doc) -> AppResult<Value> {
    let workspace_id = str_of(ws, "_id");
    let user = require_user(ctx, w)?;
    let now = ctx.app.now_ms();
    let at = now + WORKSPACE_GRACE_MS;
    let job = scheduler::run_at(w, at, "workspaceDeletion:due", json!({ "workspaceId": workspace_id }))?;
    w.patch(Table::Workspaces, workspace_id, fields(json!({ "deletion": { "at": js_number(at), "requestedAt": js_number(now), "by": str_of(&user, "_id"), "job": job } })))?;
    tell_owners(
        w,
        ws,
        me,
        format!("{} asked to delete {}", str_of(me, "name"), str_of(ws, "name")),
        format!(
            "It will be deleted on {}. Until then it is read-only, and any owner can cancel in Settings.",
            deletion_day(at)
        ),
    )?;
    Ok(json!({ "at": js_number(at) }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
}

// TS: hub/convex/workspaceDeletion.ts:89-108. Any current human owner, with no freshness requirement.
fn cancel(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let me = require_owner(ctx, w, &workspace_id)?;
    let ws = w
        .get(Table::Workspaces, &workspace_id)?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("The member's workspace is missing")))?;
    let Some(deletion) = ws.get("deletion").filter(|d| truthy(Some(d))) else {
        return Ok(Value::Null);
    };
    if deletion.get("at").and_then(Value::as_f64).is_some_and(|at| at <= ctx.app.now_ms()) {
        return Err(AppError::app("conflict", "The cancellation period has ended"));
    }
    if let Some(pin) = release_authority(w, &workspace_id)? {
        let receipt =
            release_authority_step(w, pin, workspace_id.as_bytes(), &random_uuid(), Action::Control, |w, _| {
                cancel_deletion(w, &ws, &me)
            })?;
        return Ok(receipt.reply.result);
    }
    cancel_deletion(w, &ws, &me)
}

fn cancel_deletion(w: &Write, ws: &Doc, me: &Doc) -> AppResult<Value> {
    let workspace_id = str_of(ws, "_id");
    scheduler::cancel(w, ws.get("deletion").and_then(|d| d.get("job")).and_then(Value::as_str).unwrap_or_default())?;
    w.patch(Table::Workspaces, workspace_id, fields(json!({ "deletion": null })))?;
    tell_owners(
        w,
        ws,
        me,
        format!("{} cancelled deleting {}", str_of(me, "name"), str_of(ws, "name")),
        "It is no longer read-only. Device keys and MCP connections work again.".to_owned(),
    )?;
    Ok(Value::Null)
}

// TS: hub/convex/workspaceDeletion.ts:111-122. Internal jobs recheck cancelled/missing/early state.
fn due(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    // A job carried over from a standalone database cannot purge a Cloud workspace.
    if app.provisioned_workspace.is_some() {
        return Ok(Value::Null);
    }
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some(ws) = w.get(Table::Workspaces, &workspace_id)? else { return Ok(Value::Null) };
    if !truthy(ws.get("deletion"))
        || ws.get("deletion").and_then(|d| d.get("at")).and_then(Value::as_f64).is_some_and(|at| at > now_ms())
    {
        return Ok(Value::Null);
    }
    if let Some(pin) = release_authority(w, &workspace_id)? {
        workspace_releases_idle(w, pin, &workspace_id)?;
        let receipt =
            release_authority_step(w, pin, workspace_id.as_bytes(), &random_uuid(), Action::Control, |w, _| {
                purge_workspace(w, workspace_id.clone(), &ws)
            })?;
        return Ok(receipt.reply.result);
    }
    purge_workspace(w, workspace_id, &ws)
}

fn purge_workspace(w: &Write, workspace_id: String, ws: &Doc) -> AppResult<Value> {
    end_runs(w, &workspace_id)?;
    purge(
        w,
        &Root { kind: RootKind::Workspace, id: workspace_id },
        Options {
            by: ws.get("deletion").and_then(|d| d.get("by")).and_then(Value::as_str).map(str::to_owned),
            ..Options::default()
        },
    )?;
    Ok(Value::Null)
}

/// Queued and running work has nothing left to report to after its workspace is deleted.
// TS: hub/convex/workspaceDeletion.ts:124-137
pub(crate) fn end_runs(w: &Write, workspace_id: &str) -> AppResult<()> {
    let now = js_number(now_ms());
    for status in ["queued", "running"] {
        let runs =
            Index::get(Table::Runs, "by_workspaceId_and_status")?.eq("workspaceId", workspace_id).eq("status", status);
        loop {
            let batch = take(w.walk(&runs, Order::Asc, None)?, 200, |_| true);
            if batch.is_empty() {
                break;
            }
            for run in &batch {
                w.patch(
                    Table::Runs,
                    str_of(run, "_id"),
                    fields(json!({
                        "status": "failed", "endedAt": now, "tail": GONE
                    })),
                )?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

#[cfg(test)]
#[test]
fn a_due_shared_workspace_cascade_keeps_its_rows_during_a_release_hold() {
    use super::delete_forever::{release_resource, test_activate_release_authority};
    use super::world::World;

    let world = World::new("authority-workspace-cascade");
    world
        .app
        .store
        .write(|w| {
            test_activate_release_authority(w, &world.ws, true)?;
            let project = w.insert(
                Table::Projects,
                fields(json!({
                    "workspaceId":world.ws,"name":"Release","key":"REL","status":"archived","order":0,
                })),
            )?;
            let pin = release_authority(w, &world.ws)?.unwrap();
            let resource = release_resource(&project);
            release_authority_step(w, pin, &resource, "send", Action::Reserve { expected_generation: 0 }, |_, _| {
                Ok(Value::Null)
            })?;
            w.patch(Table::Workspaces, &world.ws, fields(json!({"deletion":{"at":1,"by":world.me}})))?;
            let error = due(&world.app, w, json!({"workspaceId":world.ws})).unwrap_err();
            assert!(error.to_string().contains("Reconcile it before deleting"));
            assert!(w.get(Table::Workspaces, &world.ws)?.is_some());
            assert!(w.get(Table::Projects, &project)?.is_some());
            Ok(())
        })
        .unwrap();
}
