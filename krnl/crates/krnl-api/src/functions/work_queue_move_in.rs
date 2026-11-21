//! Moving in, for the work queue: the open jobs krnl-import keeps aside.
//!
//! krnl-import moves an issue whose work queue job is still open (queued, working, in review) in without
//! its `workQueue` field, and keeps the field aside in `importedRows` under `issues.workQueue`, by the
//! issue's id (krnl-import's `QUEUE_JOBS`), from before the core had the work queue. The job is a field of
//! the issue (hub/convex/schema.ts issues.workQueue), so moving in is a patch of that field through the
//! change log, and sync sends it on with the issue (`Scope::Issues`).
//!
//! A job comes back as it was (krnl/DECISIONS.md, "an open work queue job comes back as it was"): nothing
//! in the core starts or retries a job by itself, so one left `working` waits for its worker or for a
//! person's Recover, as it would on the hosted app. The hosted app has no move-in: this is the core's own.

use krnl_core::{id::is_id_of, AppResult, Table};
use krnl_store::rusqlite::{params, OptionalExtension};
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

use super::work_queue_state::OPEN_JOB_STATES;
use super::{fields, Job, Jobs};
use crate::App;

pub const JOBS: Jobs = &[("workQueue:moveIn", Job::Mutation(move_in))];

/// krnl-import's `QUEUE_JOBS`.
const QUEUE_JOBS: &str = "issues.workQueue";
const BATCH: i64 = 200;

/// Moves kept jobs onto their issues, in id order from the one after `after` (from the first when it is left
/// out, as the scheduler's runs at start and every five minutes leave it). A run that took a whole batch hands
/// on to the next. A job that cannot move keeps its place and is skipped, so it never holds the others up.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    let after = args.get("after").and_then(Value::as_str).unwrap_or("");
    let kept: Vec<(String, String, String)> = {
        let mut stmt = w
            .conn()
            .prepare_cached(
                "select id, doc, workspaceId from importedRows where tbl = ?1 and id > ?2 order by id limit ?3",
            )
            .map_err(anyhow::Error::from)?;
        let rows = stmt
            .query_map(params![QUEUE_JOBS, after, BATCH], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(anyhow::Error::from)?;
        rows.collect::<Result<_, _>>().map_err(anyhow::Error::from)?
    };
    for (id, doc, stamp) in &kept {
        if settle(w, id, doc, stamp)? {
            w.conn()
                .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, QUEUE_JOBS])
                .map_err(anyhow::Error::from)?;
        }
    }
    if let Some((last, ..)) = kept.last().filter(|_| kept.len() as i64 == BATCH) {
        crate::scheduler::run_after(w, 0.0, "workQueue:moveIn", json!({ "after": last }))?;
    }
    Ok(Value::Null)
}

/// Whether the kept job moved onto its issue, is already there, or the issue was deleted for good.
/// A different job set here takes precedence and the imported copy stays kept.
fn settle(w: &Write, id: &str, doc: &str, stamp: &str) -> AppResult<bool> {
    if !is_id_of(id, Table::Issues) {
        tracing::warn!(id, "Kept work queue job names no issue");
        return Ok(false);
    }
    let Some(job) = serde_json::from_str::<Doc>(doc).ok().and_then(|d| d.get("workQueue").cloned()) else {
        tracing::warn!(id, "Kept work queue job does not read");
        return Ok(false);
    };
    let Some(issue) = w.get(Table::Issues, id)? else {
        // Here once and deleted since (its tombstone is in the log): the job went with it.
        return Ok(w.moved_in_already(id)?);
    };
    if issue.get("workspaceId").and_then(Value::as_str) != Some(stamp) {
        tracing::warn!(id, "Kept work queue job is not of its issue's workspace");
        return Ok(false);
    }
    if issue.get("workQueue") == Some(&job) {
        return Ok(true);
    }
    if job_logged(w, id)? {
        return Ok(false);
    }
    if !job["state"].as_str().is_some_and(|state| OPEN_JOB_STATES.contains(&state)) {
        return Ok(false);
    }
    // The queue shows its reviewer by name. Only restore a job whose reviewer belongs here.
    let Some(reviewer) = job["reviewerId"].as_str() else { return Ok(false) };
    if !w.get(Table::Members, reviewer)?.is_some_and(|member| member.get("workspaceId") == issue.get("workspaceId")) {
        return Ok(false);
    }
    let conn = w.conn();
    conn.execute_batch("savepoint queue_move_in").map_err(anyhow::Error::from)?;
    if let Err(error) = w.patch(Table::Issues, id, fields(json!({ "workQueue": job }))) {
        conn.execute_batch("rollback to queue_move_in; release queue_move_in").map_err(anyhow::Error::from)?;
        tracing::warn!(id, %error, "Kept work queue job could not move in");
        return Ok(false);
    }
    conn.execute_batch("release queue_move_in").map_err(anyhow::Error::from)?;
    Ok(true)
}

/// Whether the change log has any change to the issue's `workQueue` from any device. The job is one field,
/// logged whole (krnl-store's `merged_per_key` is for database cells only).
fn job_logged(w: &Write, id: &str) -> AppResult<bool> {
    let found = w
        .conn()
        .prepare_cached("select 1 from ops where id = ?1 and field = 'workQueue' limit 1")
        .map_err(anyhow::Error::from)?
        .query_row([id], |_| Ok(()))
        .optional()
        .map_err(anyhow::Error::from)?;
    Ok(found.is_some())
}

#[cfg(test)]
mod tests;
