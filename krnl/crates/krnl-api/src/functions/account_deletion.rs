//! Local native profile deletion, from hub/convex/accountDeletion.ts. Hosted login stays separate.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, no_args};
use super::js::{js_number, js_trim, truthy};
use super::purge::{purge, Options, Root, RootKind};
use super::scan::take_visible;
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{current_members, deletion_day, require_user, take};
use crate::rpc::{Ctx, Reply};
use crate::sync_host::{AccountRequest, SHARED_ACCOUNT_JOB};
use crate::{native_auth, scheduler, App};

pub const FUNCTIONS: Functions = &[
    ("accountDeletion:preview", Run::Query(preview)),
    ("accountDeletion:schedule", Run::Mutation(schedule)),
    ("accountDeletion:cancel", Run::Mutation(cancel)),
];
pub const JOBS: Jobs = &[
    ("accountDeletion:due", Job::Mutation(due)),
    (SHARED_ACCOUNT_JOB, Job::Action(crate::sync_host::run_shared_account_due)),
];

// TS: hub/shared/deletion.ts:8 and hub/convex/accountDeletion.ts:26.
pub(crate) const ACCOUNT_GRACE_MS: f64 = 7.0 * 24.0 * 60.0 * 60_000.0;
const BATCH: usize = 20;
// Native only: what a profile with no email types instead (krnl/DECISIONS.md, 20 Nov 2026). The
// settings screen reads the same file, so the words it shows are the words checked here.
const LOCAL_CONFIRM: &str = include_str!("../../../../../hub/src/pages/localProfileConfirm.txt").trim_ascii();

struct Plan {
    mine: Vec<Doc>,
    blockers: Vec<Visible<Value>>,
    alone: Vec<Visible<Value>>,
}

/// TS: accountDeletion.ts:35-65. Removed memberships and missing workspaces do not use up the
/// 200 visible places. A workspace awaiting deletion still exists and remains in the plan.
fn plan(r: &Read, viewer: &Viewer) -> AppResult<Plan> {
    let range = Index::get(Table::Members, "by_userId_and_workspaceId")?.eq("userId", viewer.user_id.as_str());
    let places = RefCell::new(HashMap::new());
    let failed: RefCell<Option<AppError>> = RefCell::new(None);
    let walk = r
        .walk(&range, Order::Asc, None)?
        .filter(|m| m.get("removed") != Some(&Value::Bool(true)))
        .take_while(|_| failed.borrow().is_none());
    let (mine, _) = take_visible(
        walk,
        viewer,
        200,
        &|v: &Viewer, m: &Doc| {
            if str_of(m, "userId") != v.user_id {
                return false;
            }
            match r.get(Table::Workspaces, str_of(m, "workspaceId")) {
                Ok(Some(ws)) => {
                    places.borrow_mut().insert(str_of(m, "_id").to_owned(), ws);
                    true
                }
                Ok(None) => false,
                Err(e) => {
                    *failed.borrow_mut() = Some(e.into());
                    false
                }
            }
        },
        None,
    );
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    let mut places = places.into_inner();
    let mut out = Plan { mine: Vec::new(), blockers: Vec::new(), alone: Vec::new() };
    for row in mine {
        let m = row.get();
        out.mine.push(m.clone());
        let ws = places.remove(str_of(m, "_id")).expect("a visible membership has a live workspace");
        let other = |other: &Doc| str_of(other, "_id") != str_of(m, "_id");
        let alone = take(current_members(r, str_of(&ws, "_id"), "human", false)?, 1, other).is_empty();
        let blocked = !alone
            && str_of(m, "role") == "owner"
            && take(current_members(r, str_of(&ws, "_id"), "human", false)?, 1, |d| {
                other(d) && str_of(d, "role") == "owner"
            })
            .is_empty();
        // The membership's check joined the existing workspace, so its place is visible too.
        let place = row.map(|_| json!({ "workspaceId": ws.get("_id"), "name": ws.get("name") }));
        if alone {
            out.alone.push(place);
        } else if blocked {
            out.blockers.push(place);
        }
    }
    Ok(out)
}

fn preview(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let Some(user) = ctx.user(r)? else { return Ok(Visible::empty()) };
    // Pending account deletion removes workspace access, but not this account's own preview.
    let viewer = Viewer { user_id: str_of(&user, "_id").to_owned(), memberships: HashMap::new() };
    let Plan { blockers, alone, .. } = plan(r, &viewer)?;
    let user = check(&viewer, user, &|v: &Viewer, u: &Doc| str_of(u, "_id") == v.user_id)
        .expect("currentUser is the caller's own account");
    Ok(user.zip(Visible::from_rows(blockers).flatten()).zip(Visible::from_rows(alone).flatten()).map(
        |((user, blockers), alone)| {
            let mut out = json!({ "email": str_of(&user, "email"), "blockers": blockers, "alone": alone });
            if truthy(user.get("deletion")) {
                out["deletion"] = json!({ "at": user["deletion"]["at"] });
            }
            out
        },
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScheduleArgs {
    confirm: String,
}

// TS: hub/convex/accountDeletion.ts:92-113. Native OS proof replaces hosted recent sign-in.
fn schedule(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let ScheduleArgs { confirm } = args(a)?;
    let user = require_user(ctx, w)?;
    if truthy(user.get("deletion")) {
        let at = user.get("deletion").and_then(|d| d.get("at")).and_then(Value::as_f64).unwrap_or(0.0);
        return Err(AppError::app(
            "bad_request",
            format!("Your account is being deleted already, on {}", deletion_day(at)),
        ));
    }
    validate_confirmation(&user, &confirm)?;
    native_auth::require_recent(ctx, w)?;
    let user_id = str_of(&user, "_id");
    let viewer = Viewer { user_id: user_id.to_owned(), memberships: HashMap::new() };
    let Plan { blockers, .. } = plan(w, &viewer)?;
    if !blockers.is_empty() {
        let names = blockers
            .iter()
            .map(|b| b.get().get("name").and_then(Value::as_str).unwrap_or_default())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(AppError::app(
            "bad_request",
            format!("You are the only owner of {names}. Make someone else an owner there, or delete it, first."),
        ));
    }
    let now = now_ms();
    let at = now + ACCOUNT_GRACE_MS;
    let job = scheduler::run_at(w, at, "accountDeletion:due", json!({ "userId": user_id }))?;
    w.patch(
        Table::Users,
        user_id,
        fields(json!({ "deletion": { "at": js_number(at), "requestedAt": js_number(now), "job": job } })),
    )?;
    Ok(json!({ "at": js_number(at) }))
}

fn validate_confirmation(user: &Doc, confirm: &str) -> AppResult<()> {
    let email = str_of(user, "email");
    if email.is_empty() {
        // Native profiles have no hosted email by default. This confirmation grants no OS proof.
        if js_trim(confirm) != LOCAL_CONFIRM {
            return Err(AppError::app("bad_request", format!("Type {LOCAL_CONFIRM} exactly as it is shown")));
        }
    } else if js_trim(confirm).to_lowercase() != email.to_lowercase() {
        return Err(AppError::app("bad_request", "Type your email address exactly as it is shown"));
    }
    Ok(())
}

pub(crate) fn validate_signed_request(
    ctx: &Ctx,
    w: &Write,
    intent: AccountRequest,
    op: &str,
    args: Value,
) -> AppResult<()> {
    match intent {
        AccountRequest::Schedule => {
            let user = require_user(ctx, w)?;
            if user.get("deletion").and_then(|deletion| deletion["operationId"].as_str()) == Some(op) {
                let ScheduleArgs { confirm } = super::args::args(args)?;
                validate_confirmation(&user, &confirm)?;
            } else {
                schedule(ctx, w, args)?;
            }
        }
        AccountRequest::Cancel => {
            cancel(ctx, w, args)?;
        }
    }
    Ok(())
}

pub(crate) fn apply_signed_status(w: &Write, user: &str, op: &str, current: &Value) -> AppResult<()> {
    let Some(account) = w.get(Table::Users, user)? else { return Ok(()) };
    let before = account.get("deletion").unwrap_or(&Value::Null);
    if current.is_null() {
        if !before.is_null() {
            scheduler::cancel(w, before["job"].as_str().unwrap_or_default())?;
            w.patch(Table::Users, user, fields(json!({"deletion":null})))?;
        }
        return Ok(());
    }
    let at = current["at"]
        .as_f64()
        .ok_or_else(|| AppError::app("unavailable", "The authority did not supply the account deletion deadline"))?;
    if !before.is_null() && before["authoritySchedule"] == current["operation"] {
        return Ok(());
    }
    if !before.is_null() {
        scheduler::cancel(w, before["job"].as_str().unwrap_or_default())?;
    }
    let job = scheduler::run_at(w, at, "accountDeletion:due", json!({"userId":user}))?;
    w.patch(
        Table::Users,
        user,
        fields(json!({"deletion":{
            "at": at,
            "requestedAt": at - ACCOUNT_GRACE_MS,
            "job": job,
            "operationId": op,
            "authoritySchedule": current["operation"],
        }})),
    )?;
    Ok(())
}

// TS: hub/convex/accountDeletion.ts:115-126. Cancellation needs no fresh OS proof.
fn cancel(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    no_args(a)?;
    let user = require_user(ctx, w)?;
    let Some(deletion) = user.get("deletion").filter(|d| truthy(Some(d))) else {
        return Ok(Value::Null);
    };
    if deletion.get("at").and_then(Value::as_f64).is_some_and(|at| at <= now_ms()) {
        return Err(AppError::app("conflict", "The cancellation period has ended"));
    }
    scheduler::cancel(w, deletion.get("job").and_then(Value::as_str).unwrap_or_default())?;
    w.patch(Table::Users, str_of(&user, "_id"), fields(json!({ "deletion": null })))?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DueArgs {
    user_id: String,
}

// TS: hub/convex/accountDeletion.ts:129-158, excluding :143-144 hosted login deletion by decision.
fn due(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let DueArgs { user_id } = args(a)?;
    id_arg(&user_id, Table::Users, "userId")?;
    let Some(user) = w.get(Table::Users, &user_id)? else { return Ok(Value::Null) };
    if !truthy(user.get("deletion"))
        || user.get("deletion").and_then(|d| d.get("at")).and_then(Value::as_f64).is_some_and(|at| at > now_ms())
    {
        return Ok(Value::Null);
    }
    let viewer = Viewer { user_id: user_id.clone(), memberships: HashMap::new() };
    let Plan { mine, alone, .. } = plan(w, &viewer)?;
    let goes: HashSet<_> =
        alone.iter().map(|a| a.get().get("workspaceId").and_then(Value::as_str).unwrap_or_default()).collect();
    let ctx = Ctx::new(app, &app.identity);
    let awaiting_authority = !user["deletion"]["authoritySchedule"].is_null()
        && super::doc_content::active_sync_manifest(w)?
            .is_some_and(|manifest| mine.iter().any(|m| str_of(m, "workspaceId") == manifest.workspace.id()));
    if awaiting_authority {
        scheduler::run_after(w, 60_000.0, "accountDeletion:due", json!({"userId":user_id}))?;
        return Ok(Value::Null);
    }
    for m in mine.iter().take(BATCH) {
        settle(&ctx, w, m, goes.contains(str_of(m, "workspaceId")), &user_id)?;
    }
    if mine.len() > BATCH {
        scheduler::run_after(w, 0.0, "accountDeletion:due", json!({ "userId": user_id }))?;
        return Ok(Value::Null);
    }
    // Only the local user, bindings and history go. Never schedule a hosted/provider action.
    purge(w, &Root { kind: RootKind::User, id: user_id.clone() }, Options { by: Some(user_id), ..Options::default() })?;
    Ok(Value::Null)
}

// TS: hub/convex/accountDeletion.ts:151-158. End membership before run settlement and batched purge.
fn settle(ctx: &Ctx, w: &Write, m: &Doc, alone: bool, user_id: &str) -> AppResult<()> {
    super::members::end_for_deleted_account(ctx, w, m)?;
    if alone {
        let workspace_id = str_of(m, "workspaceId");
        super::workspace_deletion::end_runs(w, workspace_id)?;
        purge(
            w,
            &Root { kind: RootKind::Workspace, id: workspace_id.to_owned() },
            Options { by: Some(user_id.to_owned()), ..Options::default() },
        )?;
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests;
