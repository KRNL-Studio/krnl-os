//! hub/convex/deletions.ts: deleting for good, as the rest of the service calls it. Jobs only: no
//! client, agent or MCP tool reaches these. The walk and the map of what hangs off what are in
//! purge.rs.

use krnl_core::{AppResult, Table};
use krnl_store::Write;
use serde::Deserialize;
use serde_json::Value;

use super::args::{args, id_arg, optional};
use super::js::truthy;
use super::purge::{purge_from, root_of, Counts, Options, Progress, Root};
use super::{Job, Jobs};
use crate::App;

pub const JOBS: Jobs = &[("deletions:start", Job::Mutation(start)), ("deletions:step", Job::Mutation(step))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StartArgs {
    root: Root,
    // Who asked: absent when the service started it, as a scheduled deletion does.
    #[serde(default, deserialize_with = "optional")]
    by: Option<String>,
}

/// Start removing a root: a doc, database, database row, channel, message, issue, project, workspace or
/// account. Refused with a conflict, and nothing written, while a message still has replies (they are
/// other people's, so step 2 leaves a "deleted" line instead) or a run is queued or running beneath the
/// root. TS: deletions.ts:21
fn start(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let StartArgs { root, by } = args(a)?;
    id_arg(&root.id, root.kind.table(), "id")?;
    if let Some(by) = &by {
        if id_arg(by, Table::Members, "by").is_err() {
            id_arg(by, Table::Users, "by")?;
        }
    }
    Ok(purge_from(w, &root, Options { by, deletion_id: None }, None, None, Some(&crate::storage::file_origin(app)))?
        .to_json())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StepArgs {
    deletion_id: String,
}

/// The next batch of a purge that `start` or an earlier `step` could not finish in one call.
/// TS: deletions.ts:43
fn step(app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let StepArgs { deletion_id } = args(a)?;
    id_arg(&deletion_id, Table::Deletions, "deletionId")?;
    let log = w.get(Table::Deletions, &deletion_id)?;
    let Some(root) = log.as_ref().filter(|l| !truthy(l.get("finishedAt"))).and_then(root_of) else {
        return Ok(Progress { deletion_id, done: true, removed: Counts::default() }.to_json());
    };
    Ok(purge_from(
        w,
        &root,
        Options { by: None, deletion_id: Some(deletion_id) },
        None,
        None,
        Some(&crate::storage::file_origin(app)),
    )?
    .to_json())
}
