//! Moving in, for GitHub and releases: the rows of a workspace's installations, repositories, release feeds,
//! links and changelog that krnl-import kept aside in `importedRows` before the core had those tables. A later
//! import puts them straight into their tables (krnl-import's `carried`); this moves the earlier ones there too,
//! with the ids and creation times they came with, through the change log (`Write::insert_moved`), so sync sends
//! them on as it sends what an import writes. The hosted app has nothing like it.
//!
//! Each row moves on its own: none of these tables holds another's rows, so a row never waits for its parent.
//! The tables go in the order their rows point at each other (an installation before the repositories it reaches,
//! a repository before the feeds it sends), so a run that stops part way leaves a feed's repository in already.
//! Purge now takes kept rows with their project, issue or workspace (`purge.rs` `drop_kept_under`). The move
//! also drops rows left behind by an earlier purge.

use krnl_core::{table_number_of, AppResult, Table};
use krnl_store::rusqlite::params;
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

use super::database_move_in::{homeless, purged_parent};
use super::purge::RootKind;
use super::{Job, Jobs};
use crate::App;

pub const JOBS: Jobs = &[("github:moveIn", Job::Mutation(move_in))];

/// The tables whose rows an export carries and an earlier import kept, in the order they move in.
const KEPT: &[Table] =
    &[Table::GithubInstallations, Table::GithubRepos, Table::ReleaseFeeds, Table::GithubLinks, Table::ChangelogEntries];
const BATCH: usize = 200;

/// Moves kept rows in, table by table in `KEPT`'s order and by id within each, from the row after `after` of
/// `table` (from the first table's first row when they are left out, as the scheduler's runs at start and every
/// five minutes leave them). A run looks at `BATCH` rows at most and hands on to the next run, after the last it
/// looked at.
///
/// A row whose id this device has a change for already (it arrived by sync from a device that moved it in, and
/// may have been deleted since) is not moved again: its kept copy goes, as does a row whose home was purged.
/// A row that cannot move (an id of another table, fields that do not read or the store refuses) keeps its
/// place and is skipped, so it never holds the others up; the next periodic run tries it again.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    let from = args.get("table").and_then(Value::as_str);
    let start = KEPT.iter().position(|t| Some(t.name()) == from).unwrap_or(0);
    let mut after = if from.is_some() { args.get("after").and_then(Value::as_str).unwrap_or("") } else { "" };
    let mut looked = 0;
    for &table in &KEPT[start..] {
        let rows = kept(w, table, after, BATCH - looked)?;
        looked += rows.len();
        for (id, created, doc) in &rows {
            if move_one(w, table, id, *created, doc)? {
                w.conn()
                    .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, table.name()])
                    .map_err(anyhow::Error::from)?;
            }
        }
        if looked >= BATCH {
            let last = rows.last().map_or(after, |(id, _, _)| id.as_str());
            crate::scheduler::run_after(w, 0.0, "github:moveIn", json!({ "table": table.name(), "after": last }))?;
            return Ok(Value::Null);
        }
        after = "";
    }
    Ok(Value::Null)
}

/// Up to `n` kept rows of `table`, by id from the one after `after`.
fn kept(w: &Write, table: Table, after: &str, n: usize) -> AppResult<Vec<(String, f64, String)>> {
    let mut stmt = w
        .conn()
        .prepare_cached("select id, created, doc from importedRows where tbl = ?1 and id > ?2 order by id limit ?3")
        .map_err(anyhow::Error::from)?;
    let rows = stmt
        .query_map(params![table.name(), after, n as i64], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .map_err(anyhow::Error::from)?;
    Ok(rows.collect::<Result<_, _>>().map_err(anyhow::Error::from)?)
}

/// Moves one kept row into its table. Its kept copy goes when it moved in, is here already, or lost its home.
fn move_one(w: &Write, table: Table, id: &str, created: f64, doc: &str) -> AppResult<bool> {
    if table_number_of(id) != Some(table.number()) {
        tracing::warn!(id, table = table.name(), "Kept row has an id of another table");
        return Ok(false);
    }
    if w.moved_in_already(id)? {
        return Ok(true);
    }
    let Ok(fields) = serde_json::from_str::<Doc>(doc) else {
        tracing::warn!(id, table = table.name(), "Kept row's fields do not read");
        return Ok(false);
    };
    if homeless(w, &fields)? || purged_parent(w, &fields, "issueId", RootKind::Issue)? {
        return Ok(true);
    }
    // The store checks a row before it writes anything of it.
    if let Err(error) = w.insert_moved(table, id, created, fields) {
        tracing::warn!(id, table = table.name(), %error, "Kept row could not move in");
        return Ok(false);
    }
    Ok(true)
}

#[cfg(test)]
mod tests;
