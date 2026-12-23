//! Issues that have gone stale (KOB-129). A port of hub/convex/issueAging.ts: In review, or In
//! progress with nothing on their activity, for more than three days, or waiting in Triage for more
//! than two (KOB-126; `stale_since`). Once a day a workspace's owners hear which, in one inbox item
//! per project, longest waiting first, with how long each has waited.
//!
//! Every device runs the digest on its own rows (D9): the record of each day's run (`staleDigests`)
//! and the items it sends stay on the device.

use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Page, Write};
use serde_json::{json, Value};

use super::agent_api::shapes::iso;
use super::client_errors::DIGEST_HOUR_UTC;
use super::issues::key_of;
use super::js::{js_len, js_number, js_number_text};
use super::notify::{notify, owners_of, Notice, PREVIEW_MAX};
use super::prosemirror::take_rows;
use super::{fields, now_ms, str_of, Job, Jobs};
use crate::access::{access, Feature, Level, Place};
use crate::rpc::Ctx;
use crate::App;

/// TS: issueAging.ts:123
pub(crate) const JOBS: Jobs = &[("issueAging:digest", Job::Mutation(digest_job))];

const DAY_MS: f64 = 24.0 * 60.0 * 60_000.0;
/// How many workspaces one job run looks at. The rest wait for the next runs that day, five minutes
/// apart. TS: issueAging.ts:16
pub(crate) const STALE_BATCH: usize = 10;
/// The most issues of one status read in one project. TS: issueAging.ts:18
const READ_MAX: usize = 500;
/// How many issues one item links. Its title counts them all. TS: issueAging.ts:20
const LINKED: usize = 10;
/// How long the record of each day's digest is kept. TS: issueAging.ts:22
const KEPT_DAYS: f64 = 30.0;
/// How many of an owner's open items are looked through for yesterday's digest of the same project.
/// TS: issueAging.ts:24
const EARLIER_LOOKED: usize = 500;

/// How long an issue may sit In review, or In progress with nothing on its activity, before it is
/// stale (KOB-129). TS: shared/issueView.ts:112
pub(crate) const STALE_MS: f64 = 3.0 * DAY_MS;
/// An issue waiting in Triage for longer than this has waited too long for a person to look at it
/// (KOB-126). TS: shared/issueView.ts:114
pub(crate) const TRIAGE_STALE_MS: f64 = 2.0 * DAY_MS;

fn number(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

/// When an issue entered its status. Issues filed before this was recorded count from when they
/// were made. TS: shared/issueView.ts:125
pub(crate) fn status_since(issue: &Doc) -> f64 {
    number(issue, "statusAt")
        .or_else(|| number(issue, "createdAt"))
        .or_else(|| number(issue, "_creationTime"))
        .unwrap_or_default()
}

/// Since when a stale issue has been waiting: In review or Triage since it got there, or In progress
/// since its last activity. None for an issue that is not stale, and for every other status.
/// TS: shared/issueView.ts:131
pub(crate) fn stale_since(issue: &Doc, now: f64) -> Option<f64> {
    let status = str_of(issue, "status");
    if status == "triage" {
        return (now - status_since(issue) > TRIAGE_STALE_MS).then(|| status_since(issue));
    }
    let since = match status {
        "in_review" => status_since(issue),
        "in_progress" => status_since(issue).max(number(issue, "updatedAt").unwrap_or(0.0)),
        _ => return None,
    };
    (now - since > STALE_MS).then_some(since)
}

/// Whole days waited, as the digest and the issue page say it. TS: issueAging.ts:27
pub(crate) fn days_waited(since: f64, now: f64) -> f64 {
    ((now - since) / DAY_MS).floor()
}

struct Stale {
    issue: Doc,
    key: String,
    since: f64,
}

/// TS: issueAging.ts:31
fn line(s: &Stale, now: f64) -> String {
    let (key, days) = (&s.key, js_number_text(days_waited(s.since, now)));
    match str_of(&s.issue, "status") {
        "triage" => format!("{key} waiting for triage for {days} days"),
        "in_review" => format!("{key} in review for {days} days"),
        _ => format!("{key} in progress, quiet for {days} days"),
    }
}

/// As many lines as fit in a preview, then how many more there are. TS: issueAging.ts:40
fn preview(stale: &[&Stale], now: f64) -> String {
    let mut text = String::new();
    for (i, s) in stale.iter().enumerate() {
        let rest = stale.len() - i - 1;
        let next = if text.is_empty() { line(s, now) } else { format!("{text} · {}", line(s, now)) };
        let tail = if rest > 0 { format!(" · and {rest} more") } else { String::new() };
        if js_len(&next) + js_len(&tail) > PREVIEW_MAX {
            return if text.is_empty() {
                format!("{} issues", stale.len())
            } else {
                format!("{text} · and {} more", stale.len() - i)
            };
        }
        text = next;
    }
    text
}

/// The day's digest replaces the one before, rather than stacking up: an owner's earlier ones are
/// marked done, so a project with nothing stale today drops out of the inbox too. The open items are
/// read first and marked after: marking one takes it out of the range, so the walk meets the same
/// rows. The walk goes newest first: yesterday's digest is among an owner's newest items, and oldest
/// first it sat past the cap for anyone with a busy inbox, so a new one stacked up every day.
/// TS: issueAging.ts:55 walks oldest first.
fn clear_earlier(w: &Write, recipient_id: &str, now: f64) -> AppResult<()> {
    let range = Index::get(Table::Notifications, "by_recipientId_and_doneAt")?
        .eq("recipientId", recipient_id)
        .eq("doneAt", Value::Null);
    for n in take_rows(w.walk(&range, Order::Desc, None)?, EARLIER_LOOKED) {
        if str_of(&n, "kind") == "stale" {
            w.patch(Table::Notifications, str_of(&n, "_id"), fields(json!({ "doneAt": js_number(now) })))?;
        }
    }
    Ok(())
}

/// A project's stale issues, longest waiting first. TS: issueAging.ts:66
fn stale_in(w: &Write, project: &Doc, now: f64) -> AppResult<Vec<Stale>> {
    let by_status = Index::get(Table::Issues, "by_projectId_and_status_and_rank")?;
    let mut stale = Vec::new();
    for status in ["triage", "in_review", "in_progress"] {
        let range = by_status.eq("projectId", str_of(project, "_id")).eq("status", status);
        for issue in take_rows(w.walk(&range, Order::Asc, None)?, READ_MAX) {
            if let Some(since) = stale_since(&issue, now) {
                stale.push(Stale { key: key_of(project, &issue), issue, since });
            }
        }
    }
    // A stable sort, as `Array.prototype.sort` is.
    stale.sort_by(|a, b| a.since.total_cmp(&b.since));
    Ok(stale)
}

/// Tell one workspace's owners about each project's stale issues. Returns how many items it sent.
/// TS: issueAging.ts:82
fn tell_workspace(ctx: &Ctx, w: &Write, workspace: &Doc, now: f64) -> AppResult<usize> {
    let workspace_id = str_of(workspace, "_id");
    let owners = owners_of(w, workspace_id)?;
    if owners.is_empty() {
        return Ok(0);
    }
    let mut projects: Vec<(Doc, Vec<Stale>)> = Vec::new();
    let in_order = Index::get(Table::Projects, "by_workspaceId_and_order")?.eq("workspaceId", workspace_id);
    for project in take_rows(w.walk(&in_order, Order::Asc, None)?, usize::MAX) {
        if matches!(str_of(&project, "status"), "archived" | "done") {
            continue;
        }
        let stale = stale_in(w, &project, now)?;
        if !stale.is_empty() {
            projects.push((project, stale));
        }
    }
    // A digest is the app's own: it acts for no one.
    let nobody = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let mut sent = 0;
    for owner in &owners {
        clear_earlier(w, str_of(owner, "_id"), now)?;
        let ac = access(ctx, w, owner);
        for (project, stale) in &projects {
            let mut seen: Vec<&Stale> = Vec::new();
            for s in stale {
                let place = Place {
                    project_id: Some(str_of(project, "_id").to_owned()),
                    folder_id: s.issue.get("folderId").and_then(Value::as_str).map(str::to_owned),
                    ..Place::default()
                };
                if ac.can(&place, Feature::Issues, Level::View)? {
                    seen.push(s);
                }
            }
            if seen.is_empty() {
                continue;
            }
            let (name, count) = (str_of(project, "name"), seen.len());
            let has = if count == 1 { "issue has" } else { "issues have" };
            let title = if seen.iter().any(|s| str_of(&s.issue, "status") == "triage") {
                format!("{name}: {count} {has} waited too long")
            } else {
                format!("{name}: {count} {has} gone quiet")
            };
            let n = Notice {
                workspace_id: workspace_id.to_owned(),
                kind: "stale",
                title,
                preview: Some(preview(&seen, now)),
                issue_ids: Some(seen.iter().take(LINKED).map(|s| str_of(&s.issue, "_id").to_owned()).collect()),
                ..Notice::default()
            };
            notify(w, &nobody, str_of(owner, "_id"), n)?;
            sent += 1;
        }
    }
    Ok(sent)
}

/// `ctx.db.query('workspaces').paginate({ numItems: STALE_BATCH, cursor })` as the engine pages it:
/// in creation order, from just after the cursor, with the cursor of the page's last row while
/// another follows it, and done with `_end_cursor` once none does. The cursor is this core's
/// (`Page`), as paging.rs gives out; the row keeping it never leaves the device.
/// TS: hub/server/engine/runtime.ts:906
fn workspaces_page(w: &Write, cursor: Option<&str>) -> AppResult<(Vec<Doc>, bool, String)> {
    let end = || "_end_cursor".to_owned();
    let after = match cursor {
        None | Some("") => None,
        Some("_end_cursor") => return Ok((Vec::new(), true, end())),
        Some(c) => Some(
            Page::decode(c)
                .filter(|p| p.created.is_finite())
                .ok_or_else(|| AppError::Internal(anyhow::anyhow!("cannot read the cursor {c:?}")))?,
        ),
    };
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let walk = w.scan(Table::Workspaces, &[], Order::Asc, after)?;
    let (rows, more) = walk.visible_page(&anyone, &|_: &Viewer, _: &Doc| true, STALE_BATCH);
    let rows: Vec<Doc> = rows.into_iter().map(Visible::into_inner).collect();
    let next = match rows.last() {
        Some(last) if more => {
            Page { created: number(last, "_creationTime").unwrap_or_default(), id: str_of(last, "_id").to_owned() }
                .encode()
        }
        _ => end(),
    };
    Ok((rows, !more, next))
}

/// The job: /api/jobs runs it every five minutes (`functions::PERIODIC`), after the error digest.
/// TS: issueAging.ts:123, hub/server/handler.ts:435
fn digest_job(app: &App, w: &Write, _args: Value) -> AppResult<Value> {
    digest(app, w, now_ms())
}

/// `digest` at `now`. The daily digest of stale issues. From the first run after DIGEST_HOUR_UTC
/// each day, each run looks at the next STALE_BATCH workspaces, and the day's record keeps where it
/// got to. Once it has been through them all, runs return null until the next day.
/// TS: issueAging.ts:123
pub(crate) fn digest(app: &App, w: &Write, now: f64) -> AppResult<Value> {
    // `new Date(now).getUTCHours()` and `toISOString().slice(0, 10)`.
    let at = iso(now)?;
    let hour: i64 = at[11..13].parse().unwrap_or_default();
    if hour < DIGEST_HOUR_UTC {
        return Ok(Value::Null);
    }
    let day = &at[..10];
    let by_day = Index::get(Table::StaleDigests, "by_day")?;
    let run = take_rows(w.walk(&by_day.eq("day", day), Order::Asc, None)?, 1).into_iter().next();
    if run.as_ref().is_some_and(|r| r.contains_key("finishedAt")) {
        return Ok(Value::Null);
    }

    // Every workspace in the page is looked at: nothing is filtered out of it.
    let cursor = run.as_ref().and_then(|r| r.get("cursor")).and_then(Value::as_str);
    let (page, is_done, continue_cursor) = workspaces_page(w, cursor)?;
    // Internal work has no caller: access is the stored owner's.
    let ctx = Ctx::new(app, &app.identity);
    let mut notices = 0;
    for workspace in &page {
        notices += tell_workspace(&ctx, w, workspace, now)?;
    }

    let total = run.as_ref().and_then(|r| number(r, "notices")).unwrap_or_default() + notices as f64;
    let mut state = fields(json!({ "cursor": continue_cursor, "notices": js_number(total) }));
    if is_done {
        state.insert("finishedAt".into(), js_number(now));
    }
    match &run {
        Some(run) => {
            w.patch(Table::StaleDigests, str_of(run, "_id"), state)?;
        }
        None => {
            let mut row = fields(json!({ "day": day, "startedAt": js_number(now) }));
            row.extend(state);
            w.insert(Table::StaleDigests, row)?;
            let kept = iso(now - KEPT_DAYS * DAY_MS)?;
            let old = take_rows(w.walk(&by_day.all().lt("day", &kept[..10]), Order::Asc, None)?, 10);
            for row in old {
                w.delete(Table::StaleDigests, str_of(&row, "_id"))?;
            }
        }
    }
    Ok(json!({ "notices": notices, "finished": is_done }))
}

#[cfg(test)]
mod tests;
