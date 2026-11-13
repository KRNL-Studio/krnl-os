//! Direct run settlement from hub/convex/workspaceDeletion.ts. Public deletion is not yet ported.

use krnl_core::{AppResult, Table};
use krnl_store::{Index, Order, Write};
use serde_json::json;

use super::js::js_number;
use super::{fields, now_ms, str_of};
use crate::access::take;

const GONE: &str = "Not finished: the workspace was deleted.";

/// Queued and running work has nothing left to report to after its workspace is deleted.
// TS: hub/convex/workspaceDeletion.ts:123-136
#[allow(dead_code, reason = "future account and workspace deletion settlement will consume this private helper")]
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
