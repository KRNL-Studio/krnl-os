//! lib/workQueueState.ts: which work queue jobs still hold their issue.

use krnl_core::AppResult;
use krnl_store::{Doc, Read};
use serde_json::Value;

use super::js::truthy;
use super::str_of;
use super::work_queue::take_jobs;

pub(crate) const OPEN_JOB_STATES: [&str; 3] = ["queued", "working", "in_review"];
const OPEN_JOBS: usize = 100;

/// `issue.workQueue?.state`.
pub(crate) fn queue_state(issue: &Doc) -> Option<&str> {
    issue.get("workQueue").and_then(|q| q.get("state")).and_then(Value::as_str)
}

/// A job that still controls its issue. Accepted and canceled jobs hand the issue back.
pub(crate) fn open_queue_job(issue: &Doc) -> bool {
    matches!(queue_state(issue), Some("queued" | "working" | "in_review"))
}

/// Whether moving this issue out of its folder would strand queue work: its own open job, or an open job that depends
/// on it.
#[allow(dead_code, reason = "folders:file is its caller, which is not ported yet")]
pub(crate) fn queue_holds(r: &Read, issue: &Doc) -> AppResult<bool> {
    if open_queue_job(issue) {
        return Ok(true);
    }
    if !truthy(issue.get("workQueue")) {
        return Ok(false);
    }
    let id = issue.get("_id");
    let names_it = |j: &Doc| {
        let depends_on = j.get("workQueue").and_then(|q| q.get("dependsOn")).and_then(Value::as_array);
        depends_on.is_some_and(|d| d.iter().any(|x| Some(x) == id))
    };
    for state in OPEN_JOB_STATES {
        if take_jobs(r, str_of(issue, "projectId"), state, OPEN_JOBS)?.iter().any(names_it) {
            return Ok(true);
        }
    }
    Ok(false)
}
