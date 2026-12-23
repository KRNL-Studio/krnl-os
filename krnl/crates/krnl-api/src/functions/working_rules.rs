//! Working rules, written by people and read by agents. TS: hub/convex/workingRules.ts:1-196.

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional};
use super::claims::CLAIM_LAPSE_MS;
use super::js::{js_len, js_number_text, js_trim, truthy};
use super::notify::{acting_runs, notify, Notice};
use super::prosemirror::unique_row;
use super::reviews::{clean_review_rules, review_defaults};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, current_members, in_workspace, is_admin, live_project, perms_for, require_member, seen_member, viewer_for,
    Level,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("workingRules:get", Run::Query(get)),
    ("workingRules:save", Run::Mutation(save)),
    ("workingRules:saveReview", Run::Mutation(save_review)),
];
pub(crate) const RULES_MAX: usize = 4000;
const SESSIONS_TOLD: usize = 200;
pub(crate) const AGENTS_CANNOT_WRITE: &str = "Working rules are written by people, so an agent can't change the rules it works under. Ask an owner or admin to change them.";
const STALE: &str = "Someone changed these rules after you opened them. Reload to see their version.";

// TS: hub/convex/workingRules.ts:35 (rulesOf)
pub(crate) fn rules_of(r: &Read, workspace: &str, project: Option<&str>) -> AppResult<Option<Doc>> {
    let range = Index::get(Table::WorkingRules, "by_workspaceId_and_projectId")?
        .all()
        .eq("workspaceId", workspace)
        .eq("projectId", project.map_or(Value::Null, |p| json!(p)));
    unique_row(r, &range)
}

// TS: hub/convex/workingRules.ts:43 (rulesOut)
pub(crate) fn rules_out(r: Option<&Doc>) -> Option<Value> {
    r.filter(|r| truthy(r.get("text"))).map(|r| json!({"text": r["text"], "revision": r["revision"]}))
}

fn project_in(r: &Read, workspace: &str, project: Option<&str>) -> AppResult<Option<Doc>> {
    let Some(id) = project else { return Ok(None) };
    live_project(r, id)?
        .filter(|p| str_of(p, "workspaceId") == workspace)
        .map(Some)
        .ok_or_else(|| AppError::app("not_found", "No such project"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GetArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
}
fn ids(workspace: &str, project: Option<&str>) -> AppResult<()> {
    id_arg(workspace, Table::Workspaces, "workspaceId")?;
    if let Some(p) = project {
        id_arg(p, Table::Projects, "projectId")?;
    }
    Ok(())
}

// TS: hub/convex/workingRules.ts:71 (get)
fn get(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a: GetArgs = args(a)?;
    ids(&a.workspace_id, a.project_id.as_deref())?;
    let Some((_, me)) = seen_member(ctx, r, &a.workspace_id)? else { return Ok(Visible::empty()) };
    if a.project_id.is_none() && crate::access::cloud_guest(r, me.get())? {
        return Ok(Visible::empty());
    }
    if let Some(p) = a.project_id.as_deref() {
        let project = live_project(r, p)?;
        if project.as_ref().is_none_or(|p| str_of(p, "workspaceId") != a.workspace_id)
            || access(ctx, r, me.get()).perms(Some(p))?.issues < Level::View
        {
            return Ok(Visible::empty());
        }
    }
    let row = rules_of(r, &a.workspace_id, a.project_id.as_deref())?;
    let by = match row.as_ref() {
        Some(rules) => r.get(Table::Members, str_of(rules, "updatedBy"))?,
        None => None,
    };
    let mut out =
        fields(json!({"text": row.as_ref().map_or("", |r| str_of(r, "text")), "revision": revision(row.as_ref()),
        "canEdit": str_of(me.get(), "kind") == "human" && is_admin(me.get())}));
    if let Some(row) = &row {
        out.insert("updatedAt".into(), row["updatedAt"].clone());
    }
    if let Some(by) = by {
        out.insert("updatedBy".into(), by["name"].clone());
    }
    if a.project_id.is_some() {
        let review = row.as_ref().and_then(|r| r.get("review"));
        let mut view = review.cloned().unwrap_or_else(review_defaults);
        view["custom"] = json!(review.is_some());
        out.insert("review".into(), view);
    }
    // Membership and project permissions above authorise this rules page.
    Ok(me.map(|_| Value::Object(out)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SaveArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
    text: String,
    expected_revision: f64,
}
fn revision(r: Option<&Doc>) -> f64 {
    r.and_then(|r| r.get("revision")).and_then(Value::as_f64).unwrap_or(0.0)
}
fn writer(me: &Doc) -> AppResult<()> {
    if str_of(me, "kind") == "agent" {
        return Err(AppError::app("forbidden", AGENTS_CANNOT_WRITE));
    }
    if !is_admin(me) {
        return Err(AppError::app("forbidden", "Only an owner or admin can change the working rules"));
    }
    Ok(())
}
// TS: hub/convex/workingRules.ts:95 (save)
fn save(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: SaveArgs = args(a)?;
    ids(&a.workspace_id, a.project_id.as_deref())?;
    let me = require_member(ctx, w, &a.workspace_id)?;
    save_rules(ctx, w, &me, a).map(|r| json!(r))
}
// TS: hub/convex/workingRules.ts:109 (saveRules)
pub(crate) fn save_rules(ctx: &Ctx, w: &Write, me: &Doc, a: SaveArgs) -> AppResult<f64> {
    writer(me)?;
    let project = project_in(w, &a.workspace_id, a.project_id.as_deref())?;
    let text = js_trim(&a.text);
    if js_len(text) > RULES_MAX {
        return Err(AppError::app(
            "bad_request",
            "Working rules can be at most 4,000 characters, to keep check-in short",
        ));
    }
    let had = rules_of(w, &a.workspace_id, a.project_id.as_deref())?;
    if revision(had.as_ref()) != a.expected_revision {
        return Err(AppError::app("conflict", STALE));
    }
    if had.as_ref().is_some_and(|h| str_of(h, "text") == text) {
        return Ok(revision(had.as_ref()));
    }
    let revision = revision(had.as_ref()) + 1.0;
    let mut row = fields(json!({"text": text, "revision": revision, "updatedBy": me["_id"], "updatedAt": now_ms()}));
    if let Some(had) = had {
        w.patch(Table::WorkingRules, str_of(&had, "_id"), row)?;
    } else {
        row.insert("workspaceId".into(), json!(a.workspace_id));
        if let Some(p) = a.project_id {
            row.insert("projectId".into(), json!(p));
        }
        w.insert(Table::WorkingRules, row)?;
    }
    tell_sessions(ctx, w, me, &a.workspace_id, project.as_ref(), revision)?;
    Ok(revision)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveReviewArgs {
    workspace_id: String,
    project_id: String,
    max_rounds: f64,
    blocking: Vec<String>,
    expected_revision: f64,
}
// TS: hub/convex/workingRules.ts:137 (saveReview)
fn save_review(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: SaveReviewArgs = args(a)?;
    ids(&a.workspace_id, Some(&a.project_id))?;
    let me = require_member(ctx, w, &a.workspace_id)?;
    writer(&me)?;
    let project = project_in(w, &a.workspace_id, Some(&a.project_id))?;
    let review = clean_review_rules(a.max_rounds, &a.blocking)?;
    let had = rules_of(w, &a.workspace_id, Some(&a.project_id))?;
    if revision(had.as_ref()) != a.expected_revision {
        return Err(AppError::app("conflict", STALE));
    }
    let revision = revision(had.as_ref()) + 1.0;
    let mut row =
        fields(json!({"review": review, "revision": revision, "updatedBy": me["_id"], "updatedAt": now_ms()}));
    if let Some(had) = had {
        w.patch(Table::WorkingRules, str_of(&had, "_id"), row)?;
    } else {
        row.insert("workspaceId".into(), json!(a.workspace_id));
        row.insert("projectId".into(), json!(a.project_id));
        row.insert("text".into(), json!(""));
        w.insert(Table::WorkingRules, row)?;
    }
    tell_sessions(ctx, w, &me, &a.workspace_id, project.as_ref(), revision)?;
    Ok(json!(revision))
}

// TS: hub/convex/workingRules.ts:165 (tellSessions)
fn tell_sessions(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    workspace: &str,
    project: Option<&Doc>,
    revision: f64,
) -> AppResult<()> {
    let since = now_ms() - CLAIM_LAPSE_MS;
    let where_ = project.map_or("the workspace".into(), |p| format!("{} ({})", str_of(p, "name"), str_of(p, "key")));
    let viewer = viewer_for(me);
    let mut told = 0;
    let owners = current_members(w, workspace, "human", false)?.visible_take(&viewer, &in_workspace, usize::MAX);
    for owner in owners {
        let range = Index::get(Table::LiveSessions, "by_ownerId_and_lastSeenAt")?
            .all()
            .eq("ownerId", str_of(owner.get(), "_id"))
            .gte("lastSeenAt", since);
        let sessions = w.walk(&range, Order::Asc, None)?.visible_take(&viewer, &in_workspace, usize::MAX);
        for session in sessions {
            let s = session.get();
            if s.contains_key("endedAt") || str_of(s, "workspaceId") != workspace {
                continue;
            }
            let Some(agent) = w.get(Table::Members, str_of(s, "agentId"))? else { continue };
            if truthy(agent.get("removed")) || truthy(agent.get("archivedAt")) {
                continue;
            }
            if let Some(p) = project {
                if perms_for(ctx, w, &agent, Some(str_of(p, "_id")))?.issues < Level::View {
                    continue;
                }
            }
            notify(
                w,
                &viewer,
                str_of(&agent, "_id"),
                Notice {
                    workspace_id: workspace.into(),
                    kind: "rules",
                    actor_id: Some(str_of(me, "_id").into()),
                    actor_runs: acting_runs(ctx, w, me)?,
                    title: format!("Working rules for {where_} changed (revision {})", js_number_text(revision)),
                    preview: Some(format!(
                        "{} changed them. Check in to read them: checkin returns the current rules.",
                        str_of(me, "name")
                    )),
                    session_id: Some(str_of(s, "_id").into()),
                    ..Notice::default()
                },
            )?;
            told += 1;
            if told >= SESSIONS_TOLD {
                return Ok(());
            }
        }
    }
    Ok(())
}
