//! Imported work queue snapshots cannot attest that the hosted queue stopped. Keep open jobs
//! aside so importing an older export cannot make an attempt executable on two backends.
//! The periodic pass removes snapshots only after their issue was deleted or a live copy exists.

use krnl_core::{id::is_id_of, AppResult, Table};
use krnl_store::rusqlite::params;
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

use super::{Job, Jobs};
use crate::App;

pub const JOBS: Jobs = &[("workQueue:moveIn", Job::Mutation(move_in))];

/// krnl-import's `QUEUE_JOBS`.
const QUEUE_JOBS: &str = "issues.workQueue";
const BATCH: i64 = 200;

/// Reconciles inert snapshots in id order from the one after `after` (from the first when it is left
/// out, as the scheduler's runs at start and every five minutes leave it). A run that took a whole batch hands
/// on to the next. A job that cannot move keeps its place and is skipped, so it never holds the others up.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    let after = args.get("after").and_then(Value::as_str).unwrap_or("");
    let kept: Vec<(String, String, String)> = {
        let mut stmt = w
            .conn()
            .prepare_cached(
                "select id, doc, workspaceId from importedRows where tbl = 'issues.workQueue' and id > ?1 order by id limit ?2",
            )
            .map_err(anyhow::Error::from)?;
        let rows = stmt
            .query_map(params![after, BATCH], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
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

/// Whether the job already exists locally or its issue was deleted for good.
/// An export is a snapshot, so an open state alone can never enable a local claim.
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
    Ok(issue.get("workQueue") == Some(&job))
}

#[cfg(test)]
mod tests;
