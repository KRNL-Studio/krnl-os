//! Moving in, for databases: the rows of the database tables that krnl-import kept aside in `importedRows`
//! before the core had those tables (KOB-426). A later import puts them straight into their tables
//! (krnl-import's `carried`); this moves the earlier ones there too, with the ids and creation times they
//! came with, through the change log (`Write::insert_moved`), so sync sends them on as it sends what an
//! import writes. A database moves in without the time its next round of clock formulas was due, as an
//! import moves one in: that round's job stayed with the hosted app.
//!
//! A bulk edit waiting to be confirmed (`databaseConfirmations`) is never in an export, and a database's
//! forms and templates wait for their own port.

use krnl_core::{table_number_of, AppResult, Table};
use krnl_store::rusqlite::params;
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

use super::{Job, Jobs};
use crate::App;

pub const JOBS: Jobs = &[("databases:moveIn", Job::Mutation(move_in))];

/// The tables this moves, parents first, so a run that stops part way never leaves a row without its
/// database.
const TABLES: &[Table] = &[
    Table::Databases,
    Table::DatabaseViews,
    Table::DatabaseRows,
    Table::DatabaseRelationEdges,
    Table::DatabaseChanges,
    Table::DatabaseComments,
];
const BATCH: usize = 200;

/// Moves up to `BATCH` kept rows into their tables, a table at a time in the order of `TABLES` and each
/// in id order, from the row after `after` in table `table` (from the first when they are left out, as
/// the scheduler's runs at start and every five minutes leave them). A run that found a whole batch hands
/// on to the next, after the last row it looked at. A row whose id this device has a change for already
/// (it arrived by sync from a device that moved it in, and was perhaps deleted there since) is not moved
/// again: its kept copy goes. A row that cannot move (an id of another table, fields that do not read)
/// keeps its place and is skipped, so it never holds the others up.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    let from = args.get("table").and_then(Value::as_str);
    let mut after = args.get("after").and_then(Value::as_str).unwrap_or("").to_owned();
    let start = TABLES.iter().position(|t| Some(t.name()) == from).unwrap_or(0);
    let mut looked = 0;
    for (i, &table) in TABLES.iter().enumerate().skip(start) {
        if i > start {
            after.clear();
        }
        let kept: Vec<(String, f64, String)> = {
            let mut stmt = w
                .conn()
                .prepare_cached(
                    "select id, created, doc from importedRows where tbl = ?1 and id > ?2 order by id limit ?3",
                )
                .map_err(anyhow::Error::from)?;
            let rows = stmt
                .query_map(params![table.name(), after, (BATCH - looked) as i64], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .map_err(anyhow::Error::from)?;
            rows.collect::<Result<_, _>>().map_err(anyhow::Error::from)?
        };
        for (id, created, doc) in kept {
            looked += 1;
            after.clone_from(&id);
            if table_number_of(&id) != Some(table.number()) {
                tracing::warn!(id, table = table.name(), "Kept row has an id of another table");
                continue;
            }
            if !w.moved_in_already(&id)? {
                let Ok(mut fields) = serde_json::from_str::<Doc>(&doc) else {
                    tracing::warn!(id, table = table.name(), "Kept row's fields do not read");
                    continue;
                };
                if table == Table::Databases {
                    fields.remove("timeRefreshAt");
                }
                w.insert_moved(table, &id, created, fields)?;
            }
            w.conn()
                .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, table.name()])
                .map_err(anyhow::Error::from)?;
        }
        if looked == BATCH {
            let next = json!({ "table": table.name(), "after": after });
            crate::scheduler::run_after(w, 0.0, "databases:moveIn", next)?;
            break;
        }
    }
    Ok(Value::Null)
}

#[cfg(test)]
mod tests;
