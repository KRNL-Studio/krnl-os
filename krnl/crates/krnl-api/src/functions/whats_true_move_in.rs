//! Moving in, for what's true?: the project docs links krnl-import kept aside in `importedRows` before the
//! core had `whatsTrueLinks`. A later import puts them straight into the table (krnl-import's `carried`);
//! this moves the earlier ones there too, with the ids and creation times they came with, through the
//! change log (`Write::insert_moved`), so sync sends them on as it sends what an import writes.
//!
//! An export never carries a link's `credential` or `tokenId` (TS: hub/convex/lib/purge.ts:316-318), so a
//! link that moves in has neither: the Docs page shows it, and unlinking it needs nothing from what's true?.

use krnl_core::{id::is_id_of, AppResult, Table};
use krnl_store::rusqlite::params;
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

use super::{Job, Jobs};
use crate::App;

pub const JOBS: Jobs = &[("whatsTrue:moveIn", Job::Mutation(move_in))];

const BATCH: i64 = 200;

/// Moves kept links in, in id order from the one after `after` (from the first when it is left out, as the
/// scheduler's runs at start and every five minutes leave it). A run that took a whole batch hands on to the
/// next, after the last link it looked at. A link that cannot move keeps its place and is skipped, so it
/// never holds the others up.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    let after = args.get("after").and_then(Value::as_str).unwrap_or("");
    let kept: Vec<(String, f64, String, String)> = {
        let mut stmt = w
            .conn()
            .prepare_cached(
                "select id, created, doc, workspaceId from importedRows where tbl = ?1 and id > ?2 order by id limit ?3",
            )
            .map_err(anyhow::Error::from)?;
        let rows = stmt
            .query_map(params![Table::WhatsTrueLinks.name(), after, BATCH], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
            })
            .map_err(anyhow::Error::from)?;
        rows.collect::<Result<_, _>>().map_err(anyhow::Error::from)?
    };
    for (id, created, doc, stamp) in &kept {
        if settle(w, id, *created, doc, stamp)? {
            w.conn()
                .execute(
                    "delete from importedRows where id = ?1 and tbl = ?2",
                    params![id, Table::WhatsTrueLinks.name()],
                )
                .map_err(anyhow::Error::from)?;
        }
    }
    match kept.last() {
        Some((last, ..)) if kept.len() as i64 == BATCH => {
            crate::scheduler::run_after(w, 0.0, "whatsTrue:moveIn", json!({ "after": last }))?;
        }
        _ => {}
    }
    Ok(Value::Null)
}

/// Moves one kept link into the table. Returns whether its kept copy is to go: it moved in, it is here
/// already (moved in on another device and arrived by sync), or its project was deleted since, as a purge
/// of the project here would have taken it. A link whose project this device never had, or that names a
/// workspace other than its project's or the import's, stays kept.
fn settle(w: &Write, id: &str, created: f64, doc: &str, stamp: &str) -> AppResult<bool> {
    if !is_id_of(id, Table::WhatsTrueLinks) {
        tracing::warn!(id, "Kept docs link has an id of another table");
        return Ok(false);
    }
    if w.moved_in_already(id)? {
        return Ok(true);
    }
    let Ok(fields) = serde_json::from_str::<Doc>(doc) else {
        tracing::warn!(id, "Kept docs link's fields do not read");
        return Ok(false);
    };
    let named = |field: &str| fields.get(field).and_then(Value::as_str).unwrap_or_default();
    let project_id = named("projectId");
    let Some(project) = w.get(Table::Projects, project_id)? else {
        // A project that was here and is not now was deleted for good, here or on another device.
        let deleted = is_id_of(project_id, Table::Projects) && w.moved_in_already(project_id)?;
        if !deleted {
            tracing::warn!(id, "Kept docs link names a project that is not here");
        }
        return Ok(deleted);
    };
    let workspace = project.get("workspaceId").and_then(Value::as_str).unwrap_or_default();
    if workspace.is_empty() || named("workspaceId") != workspace || stamp != workspace {
        tracing::warn!(id, "Kept docs link is not of its project's workspace");
        return Ok(false);
    }
    // The store checks a row before it writes anything of it.
    if let Err(error) = w.insert_moved(Table::WhatsTrueLinks, id, created, fields) {
        tracing::warn!(id, %error, "Kept docs link could not move in");
        return Ok(false);
    }
    Ok(true)
}

#[cfg(test)]
mod tests;
