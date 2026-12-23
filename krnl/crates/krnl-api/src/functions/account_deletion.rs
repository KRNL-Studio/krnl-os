//! Account deletion, from hub/convex/accountDeletion.ts. A local core deletes the profile on this computer
//! only. A hosted core that signs in with WorkOS, and is told to (`KRNL_WORKOS_DELETE_LOGINS=1`), deletes the
//! account's WorkOS login too once the account has gone, as os.krnl.studio does (`deleteLogin`).

use std::cell::RefCell;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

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
use crate::access::{current_members, deletion_day, refuse_workspace_scoped, require_account_user, take};
use crate::outbound::Request;
use crate::remote_auth::AuthMode;
use crate::rpc::{ActionCtx, Ctx, Reply};
use crate::{native_auth, scheduler, App};

pub const FUNCTIONS: Functions = &[
    ("accountDeletion:preview", Run::Query(preview)),
    ("accountDeletion:schedule", Run::Mutation(schedule)),
    ("accountDeletion:cancel", Run::Mutation(cancel)),
];
pub const JOBS: Jobs =
    &[("accountDeletion:due", Job::Mutation(due)), ("accountDeletion:deleteLogin", Job::Action(delete_login))];

// TS: hub/shared/deletion.ts:8 and hub/convex/accountDeletion.ts:26.
const ACCOUNT_GRACE_MS: f64 = 7.0 * 24.0 * 60.0 * 60_000.0;
const BATCH: usize = 20;
// TS: hub/convex/accountDeletion.ts:28-29. WorkOS refusing or unreachable: tried again this much later, this
// many times.
const RETRY_MS: f64 = 60.0 * 60_000.0;
const TRIES: u32 = 24;
/// How long one call to WorkOS may take.
const WORKOS_TIMEOUT: Duration = Duration::from_secs(10);
/// Set to 1 on a WorkOS core whose WorkOS logins are its own, so deleting an account deletes its login.
pub(crate) const DELETE_LOGINS: &str = "KRNL_WORKOS_DELETE_LOGINS";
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
    refuse_workspace_scoped(ctx)?;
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

// TS: hub/convex/accountDeletion.ts:92-113.
fn schedule(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    if ctx.app.provisioned_workspace.is_some() {
        return Err(AppError::app(
            "forbidden",
            "Use Settings in KRNL Cloud. Owners must use Export or delete on the dashboard.",
        ));
    }
    let ScheduleArgs { confirm } = args(a)?;
    let user = require_account_user(ctx, w)?;
    if truthy(user.get("deletion")) {
        let at = user.get("deletion").and_then(|d| d.get("at")).and_then(Value::as_f64).unwrap_or(0.0);
        return Err(AppError::app(
            "bad_request",
            format!("Your account is being deleted already, on {}", deletion_day(at)),
        ));
    }
    let email = str_of(&user, "email");
    if email.is_empty() {
        // The hosted words match NO_EMAIL_CONFIRM in hub/shared/deletion.ts.
        let words = if ctx.app.remote_auth.is_remote() { "DELETE MY ACCOUNT" } else { LOCAL_CONFIRM };
        if js_trim(&confirm) != words {
            return Err(AppError::app("bad_request", format!("Type {words} exactly as it is shown")));
        }
    } else if js_trim(&confirm).to_lowercase() != email.to_lowercase() {
        return Err(AppError::app("bad_request", "Type your email address exactly as it is shown"));
    }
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
    let now = ctx.app.now_ms();
    let at = now + ACCOUNT_GRACE_MS;
    let job = scheduler::run_at(w, at, "accountDeletion:due", json!({ "userId": user_id }))?;
    w.patch(
        Table::Users,
        user_id,
        fields(json!({ "deletion": { "at": js_number(at), "requestedAt": js_number(now), "job": job } })),
    )?;
    Ok(json!({ "at": js_number(at) }))
}

// TS: hub/convex/accountDeletion.ts:115-126. Cancellation needs no fresh OS proof.
fn cancel(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    no_args(a)?;
    let user = require_account_user(ctx, w)?;
    super::workspaces::require_unprovisioned(ctx.app)?;
    let Some(deletion) = user.get("deletion").filter(|d| truthy(Some(d))) else {
        return Ok(Value::Null);
    };
    if deletion.get("at").and_then(Value::as_f64).is_some_and(|at| at <= ctx.app.now_ms()) {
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

// TS: hub/convex/accountDeletion.ts:129-158.
fn due(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    // A job carried over from a standalone database cannot purge a Cloud workspace.
    if app.provisioned_workspace.is_some() {
        return Ok(Value::Null);
    }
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
    for m in mine.iter().take(BATCH) {
        settle(&ctx, w, m, goes.contains(str_of(m, "workspaceId")), &user_id)?;
    }
    if mine.len() > BATCH {
        scheduler::run_after(w, 0.0, "accountDeletion:due", json!({ "userId": user_id }))?;
        return Ok(Value::Null);
    }
    // TS: :143-144. The WorkOS logins are read before the purge takes the bindings that name them, and their
    // deletion is scheduled in the same write as the purge: the account goes whole, and only then do its logins,
    // each tried again on its own until WorkOS takes it. Never on a local or token core (`workos_key`).
    if deletes_login(app) {
        for subject in workos_logins(w, &user_id)? {
            scheduler::run_after(w, 0.0, "accountDeletion:deleteLogin", json!({ "subject": subject, "attempt": 1 }))?;
        }
    }
    purge_account(w, user_id)?;
    Ok(Value::Null)
}

/// Cloud calls this only through the private roster change. It never schedules
/// deletion of a WorkOS login or of the workspace.
pub(crate) fn purge_account(w: &Write, user_id: String) -> AppResult<()> {
    purge(w, &Root { kind: RootKind::User, id: user_id.clone() }, Options { by: Some(user_id), ..Options::default() })?;
    Ok(())
}

pub(crate) fn deletes_login(app: &App) -> bool {
    workos_key(app).is_some()
}

/// The WorkOS API key a deleted account's login is deleted with, or None where no login is deleted: a local or
/// token core, a WorkOS core with no WorkOS client of its own (its logins belong to whoever signs people in for
/// it, such as a KRNL Cloud dashboard), and a WorkOS core not told to with `KRNL_WORKOS_DELETE_LOGINS=1`. A
/// WorkOS login is one person's across the whole WorkOS environment, so only a core whose environment is its
/// own may delete one (docs/cutover.md).
fn workos_key(app: &App) -> Option<&str> {
    if app.provisioned_workspace.is_some()
        || app.remote_auth.mode() != AuthMode::Workos
        || app.outbound.env(DELETE_LOGINS).as_deref().map(js_trim) != Some("1")
    {
        return None;
    }
    app.remote_auth.authkit.as_ref().map(|kit| kit.api_key())
}

/// The WorkOS users this account signs in as (`workos|<user id>`): every sign-in bound to it here (`krnl-serve auth
/// rebind --also` can give a person a second). The TS reads the user row's own tokenIdentifier. The core does not: a
/// row's tokenIdentifier never chooses who signs in (krnl-store/src/sign_in.rs), so it does not choose whose login is
/// deleted either. On a hosted core every sign-in is bound, so none is missed.
fn workos_logins(r: &Read, user_id: &str) -> AppResult<BTreeSet<String>> {
    let bound = || -> anyhow::Result<Vec<Option<String>>> {
        let mut stmt = r.conn().prepare(&format!(
            "select doc ->> '$.tokenIdentifier' from {} where doc ->> '$.userId' = ?1",
            Table::DeviceSignIns.name()
        ))?;
        let rows = stmt.query_map([user_id], |row| row.get(0))?;
        Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
    };
    let tokens: Vec<String> = bound()?.into_iter().flatten().collect();
    Ok(tokens.iter().filter_map(|t| t.strip_prefix("workos|").filter(|s| !s.is_empty()).map(str::to_owned)).collect())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteLoginArgs {
    subject: String,
    attempt: u32,
}

// TS: hub/convex/accountDeletion.ts:160-184 deleteLogin. The WorkOS login, so the address can no longer sign in
// to this account. A WorkOS error is tried again later; a login already gone counts as done.
fn delete_login(ctx: &ActionCtx, a: Value) -> AppResult<Value> {
    let DeleteLoginArgs { subject, attempt } = args(a)?;
    // The core was set up again since this was scheduled: no longer one that deletes logins.
    let Some(key) = workos_key(ctx.app) else {
        tracing::warn!("[accounts] a WorkOS login was left in place: this core no longer deletes logins");
        return Ok(Value::Null);
    };
    let url = format!(
        "{}/user_management/users/{}",
        crate::remote_auth::authkit::API,
        super::whats_true::encode_uri_component(&subject)
    );
    let request = Request::new("DELETE", &url, WORKOS_TIMEOUT)
        .reject_redirects()
        .header("authorization", &format!("Bearer {key}"));
    let done = ctx.app.outbound.send(&request).is_ok_and(|res| res.ok() || res.status == 404);
    if !done && attempt < TRIES {
        ctx.write(|w| {
            scheduler::run_after(
                w,
                RETRY_MS,
                "accountDeletion:deleteLogin",
                json!({ "subject": subject, "attempt": attempt + 1 }),
            )
        })?;
    }
    if !done && attempt >= TRIES {
        tracing::error!("[accounts] could not delete a WorkOS login after {TRIES} tries");
    }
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
mod tests;
