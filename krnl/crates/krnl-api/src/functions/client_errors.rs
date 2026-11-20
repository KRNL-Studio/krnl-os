//! Errors the app reports about itself (KOB-39). A port of hub/convex/clientErrors.ts. They come
//! from two places: the page's error boundaries, through `POST /api/client-error`, and an RPC call
//! that failed with a server error (`report`). Both land in `record`, so one error seen a hundred
//! times is one row with a count. What is kept is scrubbed first (`scrub`).
//!
//! Once a day, the digest tells each workspace's owners about the errors the app hit there, in one
//! inbox item (`digest`).

mod digest;
mod report;
mod scrub;

use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Index, Order, Write};
use serde_json::{json, Value};

use super::js::{js_number, js_slice};
use super::{fields, now_ms, str_of, Job, Jobs};
use crate::access::member_of;
use crate::rpc::Ctx;

/// The stale-issue digest goes out from the same hour (issue_aging.rs). TS: issueAging.ts:11
pub(crate) use digest::DIGEST_HOUR_UTC;
pub(crate) use report::{handle, report_server_error, Reporting};

/// TS: clientErrors.ts:168
pub(crate) const JOBS: Jobs = &[("clientErrors:digest", Job::Mutation(digest::digest_job))];
pub use scrub::{clean_message, clean_route, fingerprint_of};

/// The most rows the table keeps, once a digest has told owners of them. Which goes when a new one
/// comes is up to `record`.
/// TS: clientErrors.ts:16
pub const MAX_CLIENT_ERRORS: usize = 1000;
/// One report: where it came from, what it says, and how many times it happened (more than one when
/// repeats of a server error were held back, `report`).
pub(crate) struct Report<'a> {
    pub source: &'static str,
    pub message: &'a str,
    pub route: &'a str,
    pub workspace_id: Option<&'a str>,
    pub commit: Option<&'a str>,
    pub count: u64,
}

/// The first `n` rows of a walk, as `.take(n)` reads them. These rows are the app's own bookkeeping,
/// read by no person, so no one's access decides which.
fn rows(walk: Walk<impl Iterator<Item = Doc>>, n: usize) -> Vec<Doc> {
    let nobody = Viewer { user_id: String::new(), memberships: HashMap::new() };
    walk.visible_take(&nobody, &|_: &Viewer, _: &Doc| true, n).into_iter().map(Visible::into_inner).collect()
}

fn index(name: &str) -> AppResult<&'static Index> {
    Ok(Index::get(Table::ClientErrors, name)?)
}

/// The workspace, when the reporter is a member of it. A report never names a workspace its sender
/// is not in. TS: clientErrors.ts:28
fn reporter_workspace<'a>(w: &Write, ctx: Option<&Ctx>, raw: Option<&'a str>) -> AppResult<Option<&'a str>> {
    let (Some(ctx), Some(id)) = (ctx, raw.filter(|id| krnl_core::id::is_id_of(id, Table::Workspaces))) else {
        return Ok(None);
    };
    Ok(member_of(ctx, w, id)?.map(|_| id))
}

/// Keep a report: a new row for an error not seen before, or one more count on the row of one that
/// was. `ctx` is the reporter, None for a server error or someone not signed in. TS: clientErrors.ts:33
pub(crate) fn record(w: &Write, ctx: Option<&Ctx>, report: &Report) -> AppResult<()> {
    let message = clean_message(report.message);
    let route = clean_route(report.route);
    let workspace_id = reporter_workspace(w, ctx, report.workspace_id)?;
    let fingerprint = fingerprint_of(report.source, workspace_id, &message, &route);
    let count = report.count.clamp(1, 100_000);
    let now = now_ms();
    let seen = rows(w.walk(&index("by_fingerprint")?.eq("fingerprint", fingerprint.clone()), Order::Asc, None)?, 1);
    if let Some(seen) = seen.first() {
        let total = seen.get("count").and_then(Value::as_f64).unwrap_or_default() + count as f64;
        let patch = json!({ "lastSeen": js_number(now), "count": js_number(total), "told": false });
        w.patch(Table::ClientErrors, str_of(seen, "_id"), fields(patch))?;
        return Ok(());
    }
    let mut row = fields(json!({
        "source": report.source,
        "fingerprint": fingerprint,
        "message": message,
        "route": route,
        "firstSeen": js_number(now),
        "lastSeen": js_number(now),
        "count": count,
        "told": false,
    }));
    if let Some(id) = workspace_id {
        row.insert("workspaceId".into(), json!(id));
    }
    if let Some(commit) = report.commit.filter(|c| !c.is_empty()) {
        row.insert("commit".into(), json!(js_slice(commit, 64)));
    }
    w.insert(Table::ClientErrors, row)?;
    // A new row can only push the table one over, so this is one read of the cap and one delete. The
    // row to go is the oldest one a digest has told owners all of, so new errors push out ones nobody
    // has heard of only when every row in the table is waiting for a digest: a thousand new kinds of
    // error in a day. TS: clientErrors.ts:71
    let newest = rows(w.walk(&index("by_lastSeen")?.all(), Order::Desc, None)?, MAX_CLIENT_ERRORS + 1);
    if newest.len() > MAX_CLIENT_ERRORS {
        let told = rows(w.walk(&index("by_told_and_lastSeen")?.eq("told", true), Order::Asc, None)?, 1);
        let gone = told.first().unwrap_or(&newest[MAX_CLIENT_ERRORS]);
        w.delete(Table::ClientErrors, str_of(gone, "_id"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
