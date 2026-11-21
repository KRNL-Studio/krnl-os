//! Moving in, for databases: the rows of the database tables that krnl-import kept aside in `importedRows`
//! before the core had those tables (KOB-426). A later import puts them straight into their tables
//! (krnl-import's `carried`); this moves the earlier ones there too, with the ids and creation times they
//! came with, through the change log (`Write::insert_moved`), so sync sends them on as it sends what an
//! import writes.
//!
//! A database moves in whole, in one write: its views, rows, relation edges, history and comments with
//! it. So nothing here ever reads one that is part way in (a conversion that would finish over half its
//! rows, an edge whose row is not here yet), and no edit falls between a row and the edges that mirror it.
//!
//! A database moves in without the time its next round of clock formulas was due, as an import moves one
//! in: that round's job stayed with the hosted app. Each one that moves in, here or in an import, is noted
//! under `TIME_REFRESH`, and once the databases have moved in its round starts again
//! (TS: hub/convex/lib/databaseComputed.ts:405 scheduleTimeRefresh). A formula can read the clock through
//! a relation, so a round waits for the databases it reads.
//!
//! A bulk edit waiting to be confirmed (`databaseConfirmations`) is never in an export. A database's forms
//! move in with it, and so do forms kept before the core had their table, whose database moved in before
//! them (`kept_forms`).

use krnl_core::{id::is_id_of, table_number_of, AppResult, Table};
use krnl_store::rusqlite::{params, OptionalExtension, ToSql};
use krnl_store::{Doc, Write};
use serde_json::{json, Value};

use super::database_computed::schedule_time_refresh;
use super::purge::RootKind;
use super::{Job, Jobs};
use crate::App;

pub const JOBS: Jobs = &[("databases:moveIn", Job::Mutation(move_in))];

/// The table under which `importedRows` notes, by database id, a database whose round of clock formulas
/// is to start again. krnl-import notes the ones it moves in under the same name (its `TIME_REFRESH`).
const TIME_REFRESH: &str = "databases.timeRefresh";

/// A database's rows in other tables, with the field that names it, in the order they move in.
const CHILDREN: &[(Table, &str)] = &[
    (Table::DatabaseTemplates, "databaseId"),
    (Table::DatabaseViews, "databaseId"),
    (Table::DatabaseForms, "databaseId"),
    (Table::DatabaseRows, "databaseId"),
    (Table::DatabaseRelationEdges, "databaseId"),
    (Table::DatabaseChanges, "databaseId"),
    (Table::DatabaseComments, "databaseId"),
];
const BATCH: usize = 200;

/// Moves kept databases in, each whole, in id order from the one after `after` (from the first when it
/// is left out, as the scheduler's runs at start and every five minutes leave it). A run stops after the
/// database that brings it to `BATCH` rows and hands on to the next, after that database. A run that
/// reaches the last one starts the rounds of clock formulas noted under `TIME_REFRESH`.
///
/// A database whose id this device has a change for already (it arrived by sync from a device that moved
/// it in) is not moved again: its kept copy goes, and so does each of its rows that is here too, while
/// the others move in. When it was deleted since, its rows stay kept. A row that cannot move (an id of another table, fields that do not read
/// or the store refuses) keeps its place and is skipped, so it never holds the others up; its database's
/// rows wait with a database that cannot move.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    let after = args.get("after").and_then(Value::as_str).unwrap_or("");
    if let Some(id) = move_batch(w, after)? {
        crate::scheduler::run_after(w, 0.0, "databases:moveIn", json!({ "after": id }))?;
    }
    Ok(Value::Null)
}

fn move_batch(w: &Write, after: &str) -> AppResult<Option<String>> {
    let databases = kept(
        w,
        "select id, created, doc from importedRows where tbl = ?1 and id > ?2 order by id limit ?3",
        params![Table::Databases.name(), after, BATCH],
    )?;
    let mut last = None;
    let mut looked = 0;
    for (id, created, doc) in databases {
        if looked >= BATCH {
            return Ok(last);
        }
        last = Some(id.clone());
        looked += 1;
        // One here already (moved in, or arrived by sync) is `move_one`'s to settle, wherever it is now.
        if !w.moved_in_already(&id)?
            && serde_json::from_str::<Doc>(&doc).map_or(Ok(false), |fields| homeless(w, &fields))?
        {
            drop_kept(w, &id)?;
            continue;
        }
        if !move_one(w, Table::Databases, &id, created, &doc)? {
            continue;
        }
        let Some(database) = w.get(Table::Databases, &id)? else {
            // Moved in on another device and deleted since: its rows stay where they are, as no
            // database of theirs is here to show them.
            w.conn()
                .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, Table::Databases.name()])
                .map_err(anyhow::Error::from)?;
            continue;
        };
        // Its kept copy becomes the note that its round of clock formulas is to start again.
        w.conn()
            .execute(
                "update importedRows set tbl = ?2, doc = '{}' where id = ?1 and tbl = ?3",
                params![id, TIME_REFRESH, Table::Databases.name()],
            )
            .map_err(anyhow::Error::from)?;
        for &(table, by) in CHILDREN {
            let sql = format!(
                "select id, created, doc from importedRows where tbl = ?1
                 and case when json_valid(doc) then json_extract(doc, '$.{by}') end = ?2
                 and id > ?3 order by id limit ?4"
            );
            kept_pages(w, &sql, &[&table.name(), &id], |row, created, doc| {
                looked += 1;
                // A row of another workspace that names this database never moves into it. Every table
                // here names its workspace but the relation edges, whose rows mirror a cell of a row that
                // does (`mirrors_its_cell`).
                if table.in_workspace() && !of_workspace(doc, database.get("workspaceId")) {
                    tracing::warn!(id = row, table = table.name(), "Kept row is not of its database's workspace");
                    return Ok(());
                }
                if table == Table::DatabaseForms && !own_actor(w, row, doc)? {
                    return Ok(());
                }
                if move_one(w, table, row, created, doc)? {
                    w.conn()
                        .execute("delete from importedRows where id = ?1 and tbl = ?2", params![row, table.name()])
                        .map_err(anyhow::Error::from)?;
                }
                Ok(())
            })?;
        }
    }
    if looked >= BATCH {
        return Ok(last);
    }
    kept_forms(w)?;
    // Every database has moved in that can, so a formula that reads another's clock finds it.
    kept_pages(
        w,
        "select id, created, doc from importedRows where tbl = ?1 and id > ?2 order by id limit ?3",
        &[&TIME_REFRESH],
        |id, _, _| {
            // A round that cannot start (a formula that does not read) holds up no other.
            match w.get(Table::Databases, id)? {
                Some(database) => {
                    if let Err(error) = schedule_time_refresh(w, &Value::Object(database)) {
                        tracing::warn!(id, ?error, "Could not start a moved database's clock round");
                    }
                }
                None => tracing::warn!(id, "A database noted for its clock formulas is not here"),
            }
            w.conn()
                .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, TIME_REFRESH])
                .map_err(anyhow::Error::from)?;
            Ok(())
        },
    )?;
    Ok(None)
}

/// Whether a kept row has lost its workspace or project to a purge. An earlier import may have kept a row
/// naming a project it never brought, so a missing project only counts when the deletions log names it.
pub(super) fn homeless(w: &Write, fields: &Doc) -> AppResult<bool> {
    if let Some(ws) = fields.get("workspaceId").and_then(Value::as_str) {
        if w.get(Table::Workspaces, ws)?.is_none() {
            return Ok(true);
        }
    }
    purged_parent(w, fields, "projectId", RootKind::Project)
}

pub(super) fn purged_parent(w: &Write, fields: &Doc, field: &str, kind: RootKind) -> AppResult<bool> {
    let Some(id) = fields.get(field).and_then(Value::as_str) else { return Ok(false) };
    if w.get(kind.table(), id)?.is_some() {
        return Ok(false);
    }
    Ok(w.first(Table::Deletions, &[("kind", json!(kind)), ("rootId", json!(id))])?.is_some())
}

/// A kept database goes, with every kept row of its own, as a purge of its home would have taken them.
/// Only rows kept for the database's own workspace go: a row another import kept is never one of its.
fn drop_kept(w: &Write, id: &str) -> AppResult<()> {
    for &(table, by) in CHILDREN {
        w.conn()
            .execute(
                &format!(
                    "delete from importedRows where tbl = ?1
                     and case when json_valid(doc) then json_extract(doc, '$.{by}') end = ?2
                     and workspaceId = (select workspaceId from importedRows where id = ?2 and tbl = ?3)"
                ),
                params![table.name(), id, Table::Databases.name()],
            )
            .map_err(anyhow::Error::from)?;
    }
    w.conn()
        .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, Table::Databases.name()])
        .map_err(anyhow::Error::from)?;
    Ok(())
}

/// Forms an import kept while the core had no table for them, whose database is here already: they move in
/// now, as they would have with it. One whose database is neither here nor kept has lost it (deleted for
/// good since), and goes with it, as a purge of the database would have taken it (TS: hub/convex/lib/purge.ts:390).
/// One whose database is kept moves in with that database instead. A form is taken for an orphan only when
/// its own id and its database's are ids of those tables.
fn kept_forms(w: &Write) -> AppResult<()> {
    kept_pages(
        w,
        "select id, created, doc from importedRows where tbl = ?1 and id > ?2 order by id limit ?3",
        &[&Table::DatabaseForms.name()],
        |id, created, doc| {
            let Ok(fields) = serde_json::from_str::<Doc>(doc) else { return Ok(()) };
            let Some(database_id) = fields.get("databaseId").and_then(Value::as_str) else { return Ok(()) };
            let go = match w.get(Table::Databases, database_id)? {
                Some(database) => {
                    same_workspace(database.get("workspaceId"), fields.get("workspaceId"))
                        && own_actor(w, id, doc)?
                        && move_one(w, Table::DatabaseForms, id, created, doc)?
                }
                // Only a form and a database the ids say they are can be known an orphan: anything else is
                // not this pass's to judge, and stays.
                None if !is_id_of(id, Table::DatabaseForms) || !is_id_of(database_id, Table::Databases) => {
                    tracing::warn!(id, "Kept form or its database has an id of another table");
                    false
                }
                None => {
                    let kept_database: i64 = w
                        .conn()
                        .query_row(
                            "select count(*) from importedRows where id = ?1 and tbl = ?2",
                            params![database_id, Table::Databases.name()],
                            |row| row.get(0),
                        )
                        .map_err(anyhow::Error::from)?;
                    kept_database == 0
                }
            };
            if go {
                w.conn()
                    .execute(
                        "delete from importedRows where id = ?1 and tbl = ?2",
                        params![id, Table::DatabaseForms.name()],
                    )
                    .map_err(anyhow::Error::from)?;
            }
            Ok(())
        },
    )
}

/// Whether a kept row's fields name this workspace. A workspace that is missing on either side is no match.
fn of_workspace(doc: &str, workspace: Option<&Value>) -> bool {
    // Fields that do not read are `move_one`'s to keep.
    let Ok(fields) = serde_json::from_str::<Doc>(doc) else { return true };
    same_workspace(fields.get("workspaceId"), workspace)
}

/// Two rows' `workspaceId`s are the same workspace only when both name one.
pub(crate) fn same_workspace(a: Option<&Value>, b: Option<&Value>) -> bool {
    a.and_then(Value::as_str).is_some_and(|a| Some(a) == b.and_then(Value::as_str))
}

/// Whether a kept form's actor is its own, as the importer asks of a form it places (krnl-import
/// `check_forms`): an agent of the form's workspace, named for the form, that no other form here has.
/// Deleting a form marks its actor removed, which must never reach a person (TS:
/// hub/tests/membership-gate.test.ts). One that is not stays kept.
fn own_actor(w: &Write, id: &str, doc: &str) -> AppResult<bool> {
    let Ok(form) = serde_json::from_str::<Doc>(doc) else { return Ok(true) };
    let text = |d: &Doc, f: &str| d.get(f).and_then(Value::as_str).map(str::to_owned);
    let own = match text(&form, "actorId") {
        None => false,
        Some(actor) => match w.get(Table::Members, &actor)? {
            None => false,
            Some(m) => {
                text(&m, "workspaceId").is_some()
                    && text(&m, "workspaceId") == text(&form, "workspaceId")
                    && text(&m, "kind").as_deref() == Some("agent")
                    && text(&m, "name") == Some(format!("Form: {}", text(&form, "name").unwrap_or_default()))
                    && w.count(Table::DatabaseForms, &[("actorId", json!(actor))])?
                        == u64::from(
                            w.get(Table::DatabaseForms, id)?
                                .is_some_and(|f| text(&f, "actorId") == Some(actor.clone())),
                        )
            }
        },
    };
    if !own {
        tracing::warn!(id, "Kept form's actor is not its own");
    }
    Ok(own)
}

/// Read an ID-ordered page at a time in the same transaction, including rows left behind for retry.
/// The cursor advances even when a row cannot move.
fn kept_pages(
    w: &Write,
    sql: &str,
    keys: &[&dyn ToSql],
    mut visit: impl FnMut(&str, f64, &str) -> AppResult<()>,
) -> AppResult<()> {
    let mut after = String::new();
    loop {
        let mut args = keys.to_vec();
        args.extend([&after as &dyn ToSql, &BATCH as &dyn ToSql]);
        let page = kept(w, sql, &args)?;
        for (id, created, doc) in &page {
            visit(id, *created, doc)?;
        }
        if page.len() < BATCH {
            return Ok(());
        }
        after = page.last().expect("full page").0.clone();
    }
}

fn kept(w: &Write, sql: &str, args: &[&dyn ToSql]) -> AppResult<Vec<(String, f64, String)>> {
    let mut stmt = w.conn().prepare_cached(sql).map_err(anyhow::Error::from)?;
    let rows = stmt.query_map(args, |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(anyhow::Error::from)?;
    Ok(rows.collect::<Result<_, _>>().map_err(anyhow::Error::from)?)
}

/// Moves one kept row into its table. Returns whether its kept copy is to go: it moved in, or it is here
/// already. An edge moves in only while its row's cell still names the row it points at, as an edge is
/// kept only for a cell that does; one that does not is stale, and goes.
pub(super) fn move_one(w: &Write, table: Table, id: &str, created: f64, doc: &str) -> AppResult<bool> {
    if table_number_of(id) != Some(table.number()) {
        tracing::warn!(id, table = table.name(), "Kept row has an id of another table");
        return Ok(false);
    }
    if w.moved_in_already(id)? {
        return Ok(true);
    }
    let Ok(mut fields) = serde_json::from_str::<Doc>(doc) else {
        tracing::warn!(id, table = table.name(), "Kept row's fields do not read");
        return Ok(false);
    };
    if table == Table::Databases {
        fields.remove("timeRefreshAt");
    }
    if table == Table::DatabaseRows && !holds_its_page(w, id, &fields)? {
        tracing::warn!(id, "Kept row names a page that is not its own");
        return Ok(false);
    }
    if table == Table::DatabaseRows && !own_parent(w, id, &fields)? {
        return Ok(false);
    }
    if table == Table::DatabaseRelationEdges {
        match mirrors_its_cell(w, &fields)? {
            Some(true) => {}
            Some(false) => return Ok(true),
            None => return Ok(false),
        }
    }
    insert_kept(w, table, id, created, fields)
}

/// Moves a row and logs it together, leaving its kept copy for the caller to settle.
pub(super) fn insert_kept(w: &Write, table: Table, id: &str, created: f64, fields: Doc) -> AppResult<bool> {
    let conn = w.conn();
    conn.execute_batch("savepoint insert_kept").map_err(anyhow::Error::from)?;
    if let Err(error) = w.insert_moved(table, id, created, fields) {
        conn.execute_batch("rollback to insert_kept; release insert_kept").map_err(anyhow::Error::from)?;
        tracing::warn!(id, table = table.name(), %error, "Kept row could not move in");
        return Ok(false);
    }
    conn.execute_batch("release insert_kept").map_err(anyhow::Error::from)?;
    Ok(true)
}

/// Whether a row's page, when it names one, is here and is its own: the row's page, of its workspace.
/// An earlier import did not ask a kept row's page to be in the file, and the core writes the page's
/// title through the link. TS: hub/convex/lib/access.ts:587 (a row page's row must hold it)
fn holds_its_page(w: &Write, id: &str, row: &Doc) -> AppResult<bool> {
    let Some(page_id) = row.get("pageId").filter(|p| !p.is_null()) else { return Ok(true) };
    let Some(page) = page_id.as_str().map(|p| w.get(Table::Docs, p)).transpose()?.flatten() else { return Ok(false) };
    Ok(page.get("databaseRowId").and_then(Value::as_str) == Some(id)
        && page.get("workspaceId") == row.get("workspaceId"))
}

/// A parent may move in later in this batch, but it must be a row of the same database and workspace.
fn own_parent(w: &Write, id: &str, row: &Doc) -> AppResult<bool> {
    let Some(parent) = row.get("parentId").filter(|v| !v.is_null()) else { return Ok(true) };
    let Some(parent) = parent.as_str().filter(|p| *p != id && is_id_of(p, Table::DatabaseRows)) else {
        return Ok(false);
    };
    Ok(row_live_or_kept(w, parent, row)?.is_some_and(|p| p.get("databaseId") == row.get("databaseId")))
}

fn row_live_or_kept(w: &Write, id: &str, owner: &Doc) -> AppResult<Option<Doc>> {
    if let Some(row) = w.get(Table::DatabaseRows, id)? {
        return Ok(same_workspace(row.get("workspaceId"), owner.get("workspaceId")).then_some(row));
    }
    let Some(workspace) = owner.get("workspaceId").and_then(Value::as_str) else { return Ok(None) };
    if w.moved_in_already(id)? {
        return Ok(None);
    }
    let stored: Option<String> = w
        .conn()
        .query_row(
            "select doc from importedRows where id = ?1 and tbl = 'databaseRows' and workspaceId = ?2",
            params![id, workspace],
            |row| row.get(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    Ok(stored
        .and_then(|doc| serde_json::from_str::<Doc>(&doc).ok())
        .filter(|row| same_workspace(row.get("workspaceId"), owner.get("workspaceId"))))
}

/// A live cell that dropped its target makes the edge stale. An unverified endpoint stays kept.
fn mirrors_its_cell(w: &Write, edge: &Doc) -> AppResult<Option<bool>> {
    let text = |k: &str| edge.get(k).and_then(Value::as_str).unwrap_or_default();
    let Some(source) = w.get(Table::DatabaseRows, text("sourceId"))? else { return Ok(None) };
    if source.get("databaseId") != edge.get("databaseId") {
        return Ok(None);
    }
    let cell = source.get("values").and_then(|v| v.get(text("propertyId")));
    let target = text("targetId");
    if !cell.and_then(Value::as_array).is_some_and(|ids| ids.iter().any(|t| t.as_str() == Some(target))) {
        return Ok(Some(false));
    }
    Ok(row_live_or_kept(w, target, &source)?.map(|_| true))
}

#[cfg(test)]
mod tests;
