//! Moving in, for databases: the rows of the database tables that krnl-import kept aside in `importedRows`
//! before the core had those tables (KOB-426). A later import puts them straight into their tables
//! (krnl-import's `carried`); this moves the earlier ones there too, with the ids and creation times they
//! came with, through the change log (`Write::insert_moved`), so sync sends them on as it sends what an
//! import writes.
//!
//! A database and its eligible views, rows, relation edges, history and comments move in in one write.
//! Known-invalid children stay kept for repair; periodic passes revisit those under live parents too.
//! An edge whose source is still kept stays deferred, and no edit falls between eligible rows and edges.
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
use krnl_store::{validate_borrowed_json, validate_moved, Doc, Write};
use serde_json::{json, Value};

use super::database_computed::schedule_time_refresh;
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
/// or the store refuses) keeps its place and is skipped; unexpected storage errors abort the job.
/// A family with NUL in an owned row's id, keys or values stays intact for explicit repair.
/// This is a deliberate integrity exception for core-only legacy data, which hosted exports cannot hold.
/// Periodic passes also revisit ordinary kept children whose database is live already.
fn move_in(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    // Scheduler writes clean ordinary strings. Encode malformed legacy ids once more
    // so their bytes survive that cleanup and the next pass can advance past them.
    let decoded = args
        .get("afterJson")
        .and_then(Value::as_str)
        .map(serde_json::from_str::<String>)
        .transpose()
        .map_err(anyhow::Error::from)?;
    let after = decoded.as_deref().or_else(|| args.get("after").and_then(Value::as_str)).unwrap_or("");
    let databases = kept(
        w,
        &format!(
            "select id, created, doc from importedRows where tbl = ?1 and id > ?2
             union all
             select id, created, doc from databases d where id > ?2
             and not exists (select 1 from importedRows k where k.id = d.id and k.tbl = ?1)
             and id in (select case when json_valid(doc) then json_extract(doc, '$.databaseId') end
                        from importedRows where tbl in ({}))
             order by id",
            CHILDREN
                .iter()
                .filter(|(t, _)| *t != Table::DatabaseForms)
                .map(|(t, _)| format!("'{}'", t.name()))
                .collect::<Vec<_>>()
                .join(",")
        ),
        params![Table::Databases.name(), after],
    )?;
    let mut looked = 0;
    let mut last = String::new();
    for (id, created, doc) in databases {
        if looked >= BATCH {
            continue_after(w, &last)?;
            return Ok(Value::Null);
        }
        looked += 1;
        last.clone_from(&id);
        // A proven permanent deletion also applies to malformed children. Validate
        // home ids before raw lookups; malformed homes remain quarantined instead.
        if is_id_of(&id, Table::Databases) && !w.moved_in_already(&id)? && homeless(w, &doc)? {
            drop_kept(w, &id)?;
            continue;
        }
        // Core-only legacy data could never come from hosted JSONB. Keep the original
        // family before ownership lookups, parent consumption or clock writes.
        if family_tainted(w, &id, &doc)? {
            continue;
        }
        // A live-only parent is a retry anchor. A kept parent colliding with an
        // unlogged live copy must retain its own fields and children instead.
        if !move_one(w, Table::Databases, &id, created, &doc)? && kept_parent_exists(w, &id)? {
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
        let noted = w
            .conn()
            .execute(
                "update importedRows set tbl = ?2, doc = '{}' where id = ?1 and tbl = ?3",
                params![id, TIME_REFRESH, Table::Databases.name()],
            )
            .map_err(anyhow::Error::from)?;
        for &(table, by) in CHILDREN {
            // Existing live parents leave forms to the original actor-ownership pass.
            if table == Table::DatabaseForms && noted == 0 {
                continue;
            }
            let rows = children(w, table, by, &id, database.get("workspaceId").and_then(Value::as_str))?;
            for (row, created, doc) in rows {
                looked += 1;
                // A row of another workspace that names this database never moves into it. Every table
                // here names its workspace but the relation edges, selected by their kept ownership
                // stamp and checked against their source cell (`mirrors_its_cell`).
                if table.in_workspace() && !of_workspace(&doc, database.get("workspaceId")) {
                    tracing::warn!(id = row, table = table.name(), "Kept row is not of its database's workspace");
                    continue;
                }
                if table == Table::DatabaseForms && !own_actor(w, &row, &doc)? {
                    continue;
                }
                if move_one(w, table, &row, created, &doc)? {
                    w.conn()
                        .execute("delete from importedRows where id = ?1 and tbl = ?2", params![row, table.name()])
                        .map_err(anyhow::Error::from)?;
                }
            }
        }
        if looked >= BATCH {
            continue_after(w, &id)?;
            return Ok(Value::Null);
        }
    }
    kept_forms(w)?;
    // Every database has moved in that can, so a formula that reads another's clock finds it.
    let noted = kept(w, "select id, created, doc from importedRows where tbl = ?1 order by id", params![TIME_REFRESH])?;
    for (id, _, _) in noted {
        // A round that cannot start (a formula that does not read) holds up no other.
        match w.get(Table::Databases, &id)? {
            Some(database) => {
                if family_tainted(w, &id, &Value::Object(database.clone()).to_string())? {
                    continue;
                }
                if let Err(error) = schedule_time_refresh(w, &Value::Object(database)) {
                    if let krnl_core::AppError::Internal(inner) = &error {
                        if inner.chain().any(|e| e.is::<krnl_store::rusqlite::Error>()) {
                            return Err(error);
                        }
                    }
                    tracing::warn!(id, ?error, "Could not start a moved database's clock round");
                }
            }
            None => tracing::warn!(id, "A database noted for its clock formulas is not here"),
        }
        w.conn()
            .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, TIME_REFRESH])
            .map_err(anyhow::Error::from)?;
    }
    Ok(Value::Null)
}

fn kept_parent_exists(w: &Write, id: &str) -> AppResult<bool> {
    Ok(w.conn()
        .query_row(
            "select exists(select 1 from importedRows where id = ?1 and tbl = ?2)",
            params![id, Table::Databases.name()],
            |r| r.get(0),
        )
        .map_err(anyhow::Error::from)?)
}

fn continue_after(w: &Write, id: &str) -> AppResult<()> {
    let args = if id.contains('\0') {
        json!({ "afterJson": serde_json::to_string(id).map_err(anyhow::Error::from)? })
    } else {
        json!({ "after": id })
    };
    crate::scheduler::run_after(w, 0.0, "databases:moveIn", args)?;
    Ok(())
}

/// SQLite JSON extraction truncates NUL text. Compare the decoded reference too, so a
/// malformed reference cannot claim a valid family. Edges have no document workspace;
/// their kept ownership stamp governs quarantine, movement and deletion alike.
fn children(
    w: &Write,
    table: Table,
    by: &str,
    id: &str,
    workspace: Option<&str>,
) -> AppResult<Vec<(String, f64, String)>> {
    let mut rows = kept(
        w,
        &format!(
            "select id, created, doc from importedRows where tbl = ?1
         and case when json_valid(doc) then json_extract(doc, '$.{by}') end = ?2
         and (?3 = 0 or workspaceId = ?4) order by id"
        ),
        params![table.name(), id, table == Table::DatabaseRelationEdges, workspace],
    )?;
    rows.retain(|(_, _, doc)| {
        serde_json::from_str::<Doc>(doc).ok().is_some_and(|d| d.get(by).and_then(Value::as_str) == Some(id))
    });
    Ok(rows)
}

fn tainted(id: &str, doc: &str) -> bool {
    if id.contains('\0') {
        return true;
    }
    serde_json::from_str::<Value>(doc).is_ok_and(|value| validate_borrowed_json(&value).is_err())
}

/// Keep owned tainted families intact. A live parent is also a retry anchor: ordinary
/// pending children are rediscovered by the next periodic pass after an explicit repair.
fn family_tainted(w: &Write, id: &str, doc: &str) -> AppResult<bool> {
    if tainted(id, doc) {
        return Ok(true);
    }
    let database = w.get(Table::Databases, id)?.or_else(|| serde_json::from_str::<Doc>(doc).ok()).unwrap_or_default();
    for &(table, by) in CHILDREN {
        for (row, _, doc) in children(w, table, by, id, database.get("workspaceId").and_then(Value::as_str))? {
            if (!table.in_workspace() || of_workspace(&doc, database.get("workspaceId"))) && tainted(&row, &doc) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Whether a kept database's workspace, or the project it is in, has been deleted for good while it was
/// kept. Purging a project or a workspace walks the core's tables, not `importedRows`, so the database
/// would come back without them; today it went with them (TS: hub/convex/lib/purge.ts:365, a database
/// is found from its workspace and its project). A project counts as deleted only when the deletions log
/// says it was purged: an earlier import may have kept a database naming a project it never brought, and
/// that database still moves in. A kept database whose fields do not read is left to `move_one`, which
/// keeps it.
fn homeless(w: &Write, doc: &str) -> AppResult<bool> {
    let Ok(fields) = serde_json::from_str::<Doc>(doc) else { return Ok(false) };
    let named = |field: &str| fields.get(field).and_then(Value::as_str);
    if let Some(ws) = named("workspaceId") {
        if !is_id_of(ws, Table::Workspaces) {
            return Ok(false);
        }
        if w.get(Table::Workspaces, ws)?.is_none() {
            return Ok(true);
        }
    }
    let Some(project) = named("projectId") else { return Ok(false) };
    if !is_id_of(project, Table::Projects) {
        return Ok(false);
    }
    if w.get(Table::Projects, project)?.is_some() {
        return Ok(false);
    }
    Ok(w.first(Table::Deletions, &[("kind", json!("project")), ("rootId", json!(project))])?.is_some())
}

/// A kept database goes, with every kept row of its own, as a purge of its home would have taken them.
/// Only rows kept for the database's own workspace go: a row another import kept is never one of its.
fn drop_kept(w: &Write, id: &str) -> AppResult<()> {
    let workspace: Option<String> = w
        .conn()
        .query_row(
            "select workspaceId from importedRows where id=?1 and tbl=?2",
            params![id, Table::Databases.name()],
            |r| r.get(0),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    for &(table, by) in CHILDREN {
        for (row, _, _) in children(w, table, by, id, workspace.as_deref())? {
            w.conn()
                .execute(
                    "delete from importedRows where tbl = ?1 and id = ?4
                     and workspaceId = (select workspaceId from importedRows where id = ?2 and tbl = ?3)",
                    params![table.name(), id, Table::Databases.name(), row],
                )
                .map_err(anyhow::Error::from)?;
        }
    }
    w.conn()
        .execute("delete from importedRows where id = ?1 and tbl = ?2", params![id, Table::Databases.name()])
        .map_err(anyhow::Error::from)?;
    Ok(())
}

/// Forms an import kept while the core had no table for them, whose database is here already: they move in
/// now, as they would have with it. One whose database is neither here nor kept has lost it (deleted for
/// good since), and goes with it, as a purge of the database would have taken it (TS: hub/convex/lib/purge.ts:388).
/// One whose database is kept moves in with that database instead. A form is taken for an orphan only when
/// its own id and its database's are ids of those tables.
fn kept_forms(w: &Write) -> AppResult<()> {
    let forms = kept(
        w,
        "select id, created, doc from importedRows where tbl = ?1 order by id",
        params![Table::DatabaseForms.name()],
    )?;
    for (id, created, doc) in forms {
        if tainted(&id, &doc) {
            continue;
        }
        let Ok(fields) = serde_json::from_str::<Doc>(&doc) else { continue };
        let Some(database_id) = fields.get("databaseId").and_then(Value::as_str) else { continue };
        let go = match w.get(Table::Databases, database_id)? {
            Some(database) => {
                // The separate form pass must honour the kept parent's collision refusal.
                (!kept_parent_exists(w, database_id)? || w.moved_in_already(database_id)?)
                    && !family_tainted(w, database_id, &Value::Object(database.clone()).to_string())?
                    && same_workspace(database.get("workspaceId"), fields.get("workspaceId"))
                    && own_actor(w, &id, &doc)?
                    && move_one(w, Table::DatabaseForms, &id, created, &doc)?
            }
            // Only a form and a database the ids say they are can be known an orphan: anything else is
            // not this pass's to judge, and stays.
            None if !is_id_of(&id, Table::DatabaseForms) || !is_id_of(database_id, Table::Databases) => {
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
    }
    Ok(())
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

fn kept(w: &Write, sql: &str, args: &[&dyn ToSql]) -> AppResult<Vec<(String, f64, String)>> {
    let mut stmt = w.conn().prepare_cached(sql).map_err(anyhow::Error::from)?;
    let rows = stmt.query_map(args, |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).map_err(anyhow::Error::from)?;
    Ok(rows.collect::<Result<_, _>>().map_err(anyhow::Error::from)?)
}

/// Moves one kept row into its table. Returns whether its kept copy is to go: it moved in, or it is here
/// already. An edge moves in only while its row's cell still names the row it points at, as an edge is
/// kept only for a cell that does; one that does not is stale, and goes.
fn move_one(w: &Write, table: Table, id: &str, created: f64, doc: &str) -> AppResult<bool> {
    if table_number_of(id) != Some(table.number()) {
        tracing::warn!(id, table = table.name(), "Kept row has an id of another table");
        return Ok(false);
    }
    if w.moved_in_already(id)? {
        return Ok(true);
    }
    if w.get(table, id)?.is_some() {
        // An old live row without a log is a known insertion refusal, not a SQL failure.
        return Ok(false);
    }
    let Ok(mut fields) = serde_json::from_str::<Doc>(doc) else {
        tracing::warn!(id, table = table.name(), "Kept row's fields do not read");
        return Ok(false);
    };
    if let Err(error) = validate_moved(table, id, &fields) {
        tracing::warn!(id, table = table.name(), %error, "Kept row could not move in");
        return Ok(false);
    }
    if table == Table::Databases {
        fields.remove("timeRefreshAt");
    }
    if table == Table::DatabaseRows && !holds_its_page(w, id, &fields)? {
        tracing::warn!(id, "Kept row names a page that is not its own");
        return Ok(false);
    }
    if table == Table::DatabaseRelationEdges {
        let source = fields.get("sourceId").and_then(Value::as_str).unwrap_or_default();
        if w.get(Table::DatabaseRows, source)?.is_none() {
            let pending: bool = w
                .conn()
                .query_row(
                    "select exists(select 1 from importedRows where id = ?1 and tbl = ?2)",
                    params![source, Table::DatabaseRows.name()],
                    |r| r.get(0),
                )
                .map_err(anyhow::Error::from)?;
            if pending {
                return Ok(false);
            }
        }
    }
    if table == Table::DatabaseRelationEdges && !mirrors_its_cell(w, &fields)? {
        tracing::warn!(id, "Kept relation edge no longer matches its row's cell");
        return Ok(true);
    }
    // Known validation refusals were handled before writing. A late storage failure
    // must roll back this whole job, including earlier rows and their operations.
    w.insert_moved(table, id, created, fields)?;
    Ok(true)
}

/// Whether a row's page, when it names one, is here and is its own: the row's page, of its workspace.
/// An earlier import did not ask a kept row's page to be in the file, and the core writes the page's
/// title through the link. TS: hub/convex/lib/access.ts:577 (a row page's row must hold it)
fn holds_its_page(w: &Write, id: &str, row: &Doc) -> AppResult<bool> {
    let Some(page_id) = row.get("pageId").filter(|p| !p.is_null()) else { return Ok(true) };
    let Some(page) = page_id.as_str().map(|p| w.get(Table::Docs, p)).transpose()?.flatten() else { return Ok(false) };
    Ok(page.get("databaseRowId").and_then(Value::as_str) == Some(id)
        && page.get("workspaceId") == row.get("workspaceId"))
}

/// Whether an edge's row is here and its cell for the edge's property names the edge's target.
fn mirrors_its_cell(w: &Write, edge: &Doc) -> AppResult<bool> {
    let text = |k: &str| edge.get(k).and_then(Value::as_str).unwrap_or_default();
    let Some(source) = w.get(Table::DatabaseRows, text("sourceId"))? else { return Ok(false) };
    let cell = source.get("values").and_then(|v| v.get(text("propertyId")));
    Ok(cell.and_then(Value::as_array).is_some_and(|ids| ids.iter().any(|t| t.as_str() == Some(text("targetId")))))
}

#[cfg(test)]
mod tests;
