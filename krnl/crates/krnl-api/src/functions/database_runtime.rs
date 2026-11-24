//! The database parts of today's engine that the databases modules call once they have checked the database's ACL:
//! rows by id or by a key, a row's descendants, how many rows hold each option, and writing rows back whole.
//! TS: hub/server/engine/runtime.ts databaseDescendants, databaseRowsFor, databaseOptionUsage, replaceDocuments,
//! clearDatabaseComputed, databaseDependents, announceDatabaseRows and announceRelationSources.

use std::collections::{BTreeMap, HashSet, VecDeque};

use krnl_core::access::{Viewer, Visible};
use krnl_core::{table_number_of, AppError, AppResult, Table};
use krnl_store::{kept_field, Doc, Index, IndexRange, Order, Read, Write};
use serde_json::{json, Map, Value};

use super::database_query::{database_rows, jsonb_cmp};
use super::database_shared::{field, string};

/// What the engine throws itself, a 500 in the hub.
fn engine_error(message: &str) -> AppError {
    AppError::Internal(anyhow::anyhow!(message.to_owned()))
}

/// Up to `n` rows of an index range, from just after `after`, with no check: for the callers that have checked
/// the database's ACL, or that run as the system.
pub(crate) fn walk_after(r: &Read, range: &IndexRange, after: Option<&Doc>, n: usize) -> AppResult<Vec<Doc>> {
    let cursor = after.map(|d| range.index().cursor(d));
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    Ok(r.walk(range, Order::Asc, cursor.as_ref())?
        .visible_take(&anyone, &|_: &Viewer, _: &Doc| true, n)
        .into_iter()
        .map(Visible::into_inner)
        .collect())
}

/// The relation edges that point at a row. TS: the joins on `edge.doc->>'targetId'` in runtime.ts.
pub(crate) fn edges_to(r: &Read, row_id: &str) -> AppResult<Vec<Doc>> {
    let range = Index::get(Table::DatabaseRelationEdges, "by_targetId")?.eq("targetId", json!(row_id));
    walk_after(r, &range, None, usize::MAX)
}

/// The rows that hold computed values reading these rows, through relations their database computes over
/// (`computedRelations`), however many hops away, with the rows themselves: at most 50000, archived ones too.
/// TS: runtime.ts:1648 databaseDependents
pub(crate) fn database_dependents(r: &Read, row_ids: &[String]) -> AppResult<Vec<Value>> {
    if row_ids.is_empty() || row_ids.len() > 500 {
        return Err(engine_error("Invalid refresh rows"));
    }
    // The recursive query's `union`: each id once, in the order it is reached.
    let mut affected: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    for id in row_ids {
        if seen.insert(id.clone()) {
            affected.push(id.clone());
            queue.push_back(id.clone());
        }
    }
    while let Some(id) = queue.pop_front() {
        for edge in edges_to(r, &id)? {
            let Some(source_id) = edge.get("sourceId").and_then(Value::as_str) else { continue };
            if seen.contains(source_id) {
                continue;
            }
            let Some(source) = r.get(Table::DatabaseRows, source_id)? else { continue };
            let Some(database_id) = source.get("databaseId").and_then(Value::as_str) else { continue };
            let Some(database) = r.get(Table::Databases, database_id)? else { continue };
            // database.doc->'computedRelations' @> jsonb_build_array(edge.doc->>'propertyId')
            let property = edge.get("propertyId").and_then(Value::as_str);
            let computes = database
                .get("computedRelations")
                .and_then(Value::as_array)
                .is_some_and(|ids| property.is_some_and(|p| ids.iter().any(|id| id.as_str() == Some(p))));
            if computes {
                seen.insert(source_id.to_owned());
                affected.push(source_id.to_owned());
                queue.push_back(source_id.to_owned());
            }
        }
    }
    let mut rows = Vec::new();
    for id in &affected {
        if let Some(row) = r.get(Table::DatabaseRows, id)? {
            rows.push(Value::Object(row));
            if rows.len() > 50_000 {
                return Err(engine_error("Computed refresh limit reached"));
            }
        }
    }
    Ok(rows)
}

/// Tells the readers of these rows that they changed, for computed cells shown on a page but not stored.
/// TS: runtime.ts:1664 announceDatabaseRows
pub(crate) fn announce_database_rows(w: &Write, rows: &[Value]) -> AppResult<()> {
    for row in rows {
        if let Value::Object(doc) = row {
            w.announce(Table::DatabaseRows, doc)?;
        }
    }
    Ok(())
}

/// Tells the readers of every row that links to these rows that it changed: a relation's labels show the linked
/// rows' titles, even where no computed property reads them. TS: runtime.ts:1672 announceRelationSources
pub(crate) fn announce_relation_sources(w: &Write, row_ids: &[String]) -> AppResult<()> {
    if row_ids.len() > 500 {
        return Err(engine_error("Invalid relation refresh"));
    }
    // select distinct source.id, source's databaseId and workspaceId
    let mut sources: Vec<Doc> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for id in row_ids {
        for edge in edges_to(w, id)? {
            let Some(source_id) = edge.get("sourceId").and_then(Value::as_str) else { continue };
            if seen.contains(source_id) {
                continue;
            }
            let Some(source) = w.get(Table::DatabaseRows, source_id)? else { continue };
            seen.insert(source_id.to_owned());
            let mut doc = Doc::new();
            doc.insert("_id".into(), json!(source_id));
            for k in ["databaseId", "workspaceId"] {
                doc.insert(k.into(), source.get(k).filter(|v| v.is_string()).cloned().unwrap_or(Value::Null));
            }
            sources.push(doc);
        }
    }
    for source in &sources {
        w.announce(Table::DatabaseRows, source)?;
    }
    Ok(())
}

/// A database's rows whose `ancestors` hold `row_id`, archived ones too, at most 50001 of them.
/// TS: runtime.ts:342 databaseDescendants
pub(crate) fn database_descendants(r: &krnl_store::Read, database_id: &str, row_id: &str) -> AppResult<Vec<Value>> {
    let mut rows = database_rows(r, database_id)?;
    rows.retain(|row| {
        row.get("ancestors").and_then(Value::as_array).is_some_and(|a| a.iter().any(|id| id.as_str() == Some(row_id)))
    });
    rows.truncate(50_001);
    Ok(rows)
}

/// Materialise verified descendants left by a legacy import before writing the hierarchy. They
/// then use the live depth rules, relation cleanup, row counts and held page updates.
pub(super) fn move_kept_descendants(w: &Write, database: &Value, root: &Value) -> AppResult<()> {
    let Some(workspace) = database.get("workspaceId").and_then(Value::as_str) else { return Ok(()) };
    let database_id = string(field(database, "_id"));
    let root_id = string(field(root, "_id"));
    if root.get("workspaceId").and_then(Value::as_str) != Some(workspace) {
        return Ok(());
    }
    let sql = format!(
        "select id, created, doc from importedRows
         where tbl = 'databaseRows' and workspaceId = ?1 and {} = ?1 and {} = ?2 and id <> ?3
         and exists (select 1 from json_each(case when json_valid(doc) then
             case when json_type(doc, '$.ancestors') = 'array' then {} end end) where type = 'text' and value = ?3)
         and not exists (select 1 from databaseRows live where live.id = importedRows.id)
         order by id limit 50001",
        kept_field("workspaceId"),
        kept_field("databaseId"),
        kept_field("ancestors"),
    );
    let mut stmt = w.conn().prepare_cached(&sql).map_err(anyhow::Error::from)?;
    let rows = stmt
        .query_map(krnl_store::rusqlite::params![workspace, database_id, root_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?))
        })
        .map_err(anyhow::Error::from)?
        .collect::<krnl_store::rusqlite::Result<Vec<_>>>()
        .map_err(anyhow::Error::from)?;
    for (id, created, doc) in rows {
        if !w.moved_in_already(&id)? && super::database_move_in::move_one(w, Table::DatabaseRows, &id, created, &doc)? {
            w.conn()
                .execute("delete from importedRows where id = ?1 and tbl = 'databaseRows'", [id])
                .map_err(anyhow::Error::from)?;
        }
    }
    Ok(())
}

/// Which rows `databaseRowsFor` looks up.
pub(crate) struct RowSelector<'a> {
    pub row_ids: Option<&'a [Value]>,
    pub key_property: Option<&'a str>,
    pub key_values: Option<&'a [Value]>,
    /// Archived rows too, to restore them.
    pub with_archived: bool,
}

/// A database's live rows, by id or by the value of a key property. TS: runtime.ts:482 databaseRowsFor
pub(crate) fn database_rows_for(
    r: &krnl_store::Read,
    database_id: &str,
    properties: &Value,
    selector: &RowSelector,
) -> AppResult<Vec<Value>> {
    enum By<'a> {
        Ids(&'a [Value]),
        Key(&'a str, &'a [Value]),
    }
    let by = match (selector.row_ids, selector.key_property, selector.key_values) {
        (Some(ids), _, _) if ids.len() <= 500 => By::Ids(ids),
        (_, Some(key), Some(values))
            if !key.is_empty()
                && values.len() <= 500
                && properties.as_array().is_some_and(|p| p.iter().any(|p| field(p, "id") == key)) =>
        {
            // TS: hub/server/engine/runtime.ts:490 casts raw key values to JSONB.
            for value in values {
                krnl_store::refuse_nul(value, true)?;
            }
            By::Key(key, values)
        }
        _ => return Err(engine_error("Invalid row lookup")),
    };
    let live = |row: &Value| selector.with_archived || field(row, "archived") == &Value::Bool(false);
    let rows = match by {
        // TS: hub/server/engine/runtime.ts:493. ID lookups return creation time, then ID order.
        By::Ids(ids) => r
            .get_by_ids(Table::DatabaseRows, ids, ("databaseId", database_id))?
            .into_iter()
            .map(Value::Object)
            .filter(live)
            .collect(),
        By::Key(key, values) => {
            let mut rows = database_rows(r, database_id)?;
            rows.retain(|row| {
                // (doc->'values'->key) = any(the key values), jsonb's equality.
                live(row)
                    && row
                        .get("values")
                        .and_then(|v| v.get(key))
                        .is_some_and(|cell| values.iter().any(|v| jsonb_cmp(cell, v).is_eq()))
            });
            rows
        }
    };
    if rows.len() > 1000 {
        return Err(engine_error("Key matches too many rows"));
    }
    Ok(rows)
}

/// How many of a database's rows, archived ones too, hold each option id of a select, status or multi-select property.
/// A list counts each of its items as text, a single choice only a string. TS: runtime.ts:499 databaseOptionUsage
pub(crate) fn database_option_usage(
    r: &krnl_store::Read,
    database_id: &str,
    property_id: &str,
    multiple: bool,
) -> AppResult<Map<String, Value>> {
    let mut counts: BTreeMap<String, u64> = BTreeMap::new();
    for row in database_rows(r, database_id)? {
        let Some(cell) = row.get("values").and_then(|v| v.get(property_id)) else { continue };
        match cell {
            Value::Array(items) if multiple => {
                for item in items {
                    // jsonb_array_elements_text: a string's own text, null as SQL null, which Object.fromEntries
                    // keys as "null".
                    let id = match item {
                        Value::String(s) => s.clone(),
                        Value::Null => "null".into(),
                        v => super::database_query::jsonb_out(v),
                    };
                    *counts.entry(id).or_default() += 1;
                }
            }
            Value::String(s) if !multiple => *counts.entry(s.clone()).or_default() += 1,
            _ => {}
        }
    }
    Ok(counts.into_iter().map(|(id, n)| (id, Value::from(n))).collect())
}

/// Writes rows back whole, as they were read and changed: fields left out are removed. A row that is gone stays
/// gone, and its readers are still told. At most 500 at once. TS: runtime.ts:574 replaceDocuments
pub(crate) fn replace_documents(w: &Write, table: Table, documents: &[Doc]) -> AppResult<()> {
    if documents.is_empty() {
        return Ok(());
    }
    if documents.len() > 500 {
        return Err(engine_error("Batch is too large"));
    }
    for document in documents {
        // TS: runtime.ts:705 tableOfId
        let id = document.get("_id").and_then(Value::as_str).unwrap_or_default();
        match table_number_of(id).and_then(Table::from_number) {
            None => return Err(engine_error(&format!("Invalid argument `id`: \"{id}\" is not an ID"))),
            Some(t) if t != table => {
                return Err(engine_error(&format!(
                    "Invalid argument `id`: expected an ID in table \"{}\", got one in \"{}\"",
                    table.name(),
                    t.name()
                )))
            }
            Some(_) => {}
        }
    }
    for document in documents {
        let id = string(&document["_id"]);
        match w.get(table, id)? {
            Some(_) => {
                let fields =
                    document.iter().filter(|(k, _)| !k.starts_with('_')).map(|(k, v)| (k.clone(), v.clone())).collect();
                w.replace(table, id, fields)?;
            }
            None => w.announce(table, document)?,
        }
    }
    Ok(())
}

/// Drops computed cells, and their errors, from every row of a database, when no saved view needs them stored. At
/// most 100 properties, else nothing. TS: runtime.ts:1684 clearDatabaseComputed
pub(crate) fn clear_database_computed(w: &Write, database_id: &str, property_ids: &[&str]) -> AppResult<()> {
    if property_ids.is_empty() || property_ids.len() > 100 {
        return Ok(());
    }
    for row in database_rows(w, database_id)? {
        let id = string(field(&row, "_id")).to_owned();
        let mut values = field(&row, "values").as_object().cloned().unwrap_or_default();
        // computedErrors is written even when the row had none: coalesce(doc->'computedErrors', '{}') - ids.
        let mut errors = field(&row, "computedErrors").as_object().cloned().unwrap_or_default();
        for p in property_ids {
            values.remove(*p);
            errors.remove(*p);
        }
        let mut fields = Doc::new();
        fields.insert("values".into(), Value::Object(values));
        fields.insert("computedErrors".into(), Value::Object(errors));
        w.patch(Table::DatabaseRows, &id, fields)?;
    }
    Ok(())
}

/// `edited_time` and `edited_by` cells as a write by `member_id` at `now` sets them.
fn edited_cells(properties: &[Value], now: f64, member_id: &str) -> Map<String, Value> {
    properties
        .iter()
        .filter_map(|p| match string(field(p, "type")) {
            "edited_time" => Some((super::database_shared::js_string(Some(field(p, "id"))), super::js::js_number(now))),
            "edited_by" => Some((super::database_shared::js_string(Some(field(p, "id"))), json!(member_id))),
            _ => None,
        })
        .collect()
}

/// jsonb `coalesce(doc->key, 'false') = 'false'`: the field is absent or false.
fn absent_or_false(d: &Doc, key: &str) -> bool {
    matches!(d.get(key), None | Some(Value::Bool(false)))
}

/// Archives the rows a batch created that nothing has touched since, at once, after the app's database ACL check:
/// rows with a page, a parent, sub-items, incoming relations, comments or a later change are left to the ordinary
/// undo. Returns how many it archived, and whether nothing else of the batch is left to undo.
/// TS: runtime.ts:596 archiveCreatedRows
pub(crate) fn archive_created_rows(
    w: &Write,
    database_id: &str,
    batch_id: &str,
    undo_id: &str,
    member_id: &str,
    properties: &[Value],
) -> AppResult<(usize, bool)> {
    let now = super::now_ms();
    let automatic = edited_cells(properties, now, member_id);
    let changes = Index::get(Table::DatabaseChanges, "by_undoDatabaseId_and_batchId")?
        .eq("undoDatabaseId", json!(database_id))
        .eq("batchId", json!(batch_id));
    let by_row = Index::get(Table::DatabaseChanges, "by_rowId")?;
    let comments = Index::get(Table::DatabaseComments, "by_rowId")?;
    let batch_is = |d: &Doc, b: &str| d.get("batchId").and_then(Value::as_str) == Some(b);
    // The CTE `eligible` is read whole before anything is written.
    let mut eligible: Vec<(Doc, Doc)> = Vec::new();
    for c in walk_after(w, &changes, None, usize::MAX)? {
        let Some(row_id) = c.get("rowId").and_then(Value::as_str) else { continue };
        let Some(row) = w.get(Table::DatabaseRows, row_id)? else { continue };
        let created = c.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0);
        let ok = row.get("databaseId").and_then(Value::as_str) == Some(database_id)
            && c.get("kind").and_then(Value::as_str) == Some("created")
            && c.get("propertyId").and_then(Value::as_str) == Some("__created")
            && c.get("undoneBy").is_none()
            && absent_or_false(&c, "pending")
            && absent_or_false(&c, "derived")
            && row.get("archived") == Some(&Value::Bool(false))
            && row.get("pageId").is_none()
            && row.get("parentId").is_none();
        if !ok {
            continue;
        }
        let children = Index::get(Table::DatabaseRows, "by_databaseId_and_parentId")?
            .eq("databaseId", json!(database_id))
            .eq("parentId", json!(row_id));
        if !walk_after(w, &children, None, 1)?.is_empty()
            || !edges_to(w, row_id)?.is_empty()
            || !walk_after(w, &comments.eq("rowId", json!(row_id)), None, 1)?.is_empty()
        {
            continue;
        }
        let later = walk_after(w, &by_row.eq("rowId", json!(row_id)), None, usize::MAX)?.into_iter().any(|l| {
            l.get("_creationTime").and_then(Value::as_f64).is_some_and(|t| t > created)
                && l.get("batchId").is_some()
                && !batch_is(&l, batch_id)
                && !batch_is(&l, undo_id)
        });
        if !later {
            eligible.push((c, row));
        }
    }
    let mut archived: Vec<Doc> = Vec::new();
    for (c, row) in &eligible {
        let mut mark = Doc::new();
        mark.insert("undoneBy".into(), json!(undo_id));
        w.patch(Table::DatabaseChanges, string(&c["_id"]), mark)?;
        let mut values = row.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
        values.extend(automatic.clone());
        let mut set = Doc::new();
        set.insert("archived".into(), json!(true));
        set.insert("editedAt".into(), super::js::js_number(now));
        set.insert("editedBy".into(), json!(member_id));
        set.insert("values".into(), Value::Object(values));
        archived.push(w.patch(Table::DatabaseRows, string(&row["_id"]), set)?);
    }
    for row in &archived {
        let change = json!({
            "workspaceId": row.get("workspaceId").cloned().unwrap_or(Value::Null), "databaseId": database_id,
            "rowId": row["_id"], "propertyId": "__archived", "before": false, "after": true, "by": member_id,
            "at": super::js::js_number(now), "batchId": undo_id, "undoDatabaseId": database_id,
        });
        w.insert(Table::DatabaseChanges, change.as_object().cloned().unwrap_or_default())?;
    }
    if archived.is_empty() {
        return Ok((0, false));
    }
    // coalesce(undoDatabaseId, databaseId) = the database: changes of the batch either index holds.
    let by_database = Index::get(Table::DatabaseChanges, "by_databaseId_and_batchId")?
        .eq("databaseId", json!(database_id))
        .eq("batchId", json!(batch_id));
    let open = |d: &Doc| d.get("undoneBy").is_none() && absent_or_false(d, "pending") && absent_or_false(d, "derived");
    let remaining = walk_after(w, &changes, None, usize::MAX)?.iter().any(open)
        || walk_after(w, &by_database, None, usize::MAX)?.iter().any(|d| d.get("undoDatabaseId").is_none() && open(d));
    Ok((archived.len(), !remaining))
}

/// Writes the values a conversion staged on each row of the database, and makes its changes history.
/// TS: runtime.ts:640 finishPropertyConversion
pub(crate) fn finish_property_conversion(
    w: &Write,
    database_id: &str,
    batch_id: &str,
    property_id: &str,
    member_id: &str,
    properties: &Value,
) -> AppResult<()> {
    let now = super::now_ms();
    let automatic = edited_cells(properties.as_array().map_or(&[], Vec::as_slice), now, member_id);
    for row in database_rows(w, database_id)? {
        let Some(pending) =
            row.get("pendingConversion").filter(|p| p.get("batchId").and_then(Value::as_str) == Some(batch_id))
        else {
            continue;
        };
        let mut values = field(&row, "values").as_object().cloned().unwrap_or_default();
        values.insert(property_id.to_owned(), pending.get("value").cloned().unwrap_or(Value::Null));
        values.extend(automatic.clone());
        let mut set = Doc::new();
        set.insert("pendingConversion".into(), Value::Null);
        set.insert("values".into(), Value::Object(values));
        set.insert("searchText".into(), pending.get("searchText").cloned().unwrap_or(Value::Null));
        set.insert("editedBy".into(), json!(member_id));
        set.insert("editedAt".into(), super::js::js_number(now));
        w.patch(Table::DatabaseRows, string(&row["_id"]), set)?;
    }
    let changes = Index::get(Table::DatabaseChanges, "by_databaseId_and_batchId")?
        .eq("databaseId", json!(database_id))
        .eq("batchId", json!(batch_id));
    for c in walk_after(w, &changes, None, usize::MAX)? {
        if c.contains_key("pending") {
            let mut set = Doc::new();
            set.insert("pending".into(), Value::Null);
            w.patch(Table::DatabaseChanges, string(&c["_id"]), set)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_store::Store;
    use serde_json::json;

    struct Fixture {
        store: Store,
        dir: std::path::PathBuf,
        workspace: String,
        database: String,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).ok();
        }
    }

    fn fixture(name: &str) -> Fixture {
        let dir = std::env::temp_dir().join(format!(
            "krnl-database-runtime-{}-{name}-{}",
            std::process::id(),
            krnl_core::new_id(Table::Users)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open_for_test(&dir.join("krnl.db"), &[12u8; 32]).unwrap();
        Fixture {
            store,
            dir,
            workspace: krnl_core::new_id(Table::Workspaces),
            database: krnl_core::new_id(Table::Databases),
        }
    }

    impl Fixture {
        /// Adds a row of `database` with these fields over the required ones. Returns its id.
        fn row(&self, database: &str, extra: Value) -> String {
            let mut doc = json!({
                "workspaceId": self.workspace, "databaseId": database, "values": {}, "order": 1, "archived": false,
                "searchText": "", "sequence": 1, "createdBy": "m", "editedBy": "m", "editedAt": 0,
            });
            doc.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            self.store.write(|w| w.insert(Table::DatabaseRows, doc.as_object().unwrap().clone())).unwrap()
        }

        fn ids(rows: &[Value]) -> Vec<String> {
            let mut ids: Vec<String> = rows.iter().map(|r| string(&r["_id"]).to_owned()).collect();
            ids.sort();
            ids
        }
    }

    fn sorted(mut ids: Vec<String>) -> Vec<String> {
        ids.sort();
        ids
    }

    // TS: hub/server/engine/readwrite.test.ts:150. Also count SQLite VM work so the old walk fails.
    #[test]
    fn id_lookup_keeps_creation_order_without_walking_the_database() {
        use krnl_store::rusqlite::ffi::sqlite3_progress_handler;
        use std::cell::Cell;
        use std::ffi::{c_int, c_void};

        thread_local! { static HUNDREDS_OF_STEPS: Cell<u32> = const { Cell::new(0) }; }
        unsafe extern "C" fn count_steps(_: *mut c_void) -> c_int {
            HUNDREDS_OF_STEPS.with(|count| count.set(count.get() + 1));
            0
        }

        let x = fixture("row-id-lookup-work");
        x.store
            .write(|w| {
                w.conn().execute(
                    "insert into databaseRows (id, created, doc) values
                     ('lookup_a', 2, ?1), ('lookup_c', 1, ?1), ('lookup_b', 1, ?1)",
                    [json!({"databaseId": x.database, "archived": false}).to_string()],
                )?;
                w.conn().execute(
                    "with recursive filler(n) as (select 1 union all select n + 1 from filler where n < 10000)
                     insert into databaseRows (id, created, doc)
                     select 'filler_' || n, n + 2, json_object('databaseId', ?1, 'archived', json('false')) from filler",
                    [&x.database],
                )?;
                Ok(())
            })
            .unwrap();

        let ids = [json!("lookup_c"), json!("lookup_a"), json!("lookup_b")];
        let selector = RowSelector { row_ids: Some(&ids), key_property: None, key_values: None, with_archived: false };
        let rows = x
            .store
            .read(|r| {
                HUNDREDS_OF_STEPS.set(0);
                // The connection is held for this read, and the callback uses only thread-local state.
                let conn = unsafe { r.conn().handle() };
                unsafe { sqlite3_progress_handler(conn, 100, Some(count_steps), std::ptr::null_mut()) };
                let rows = database_rows_for(r, &x.database, &json!([]), &selector);
                unsafe { sqlite3_progress_handler(conn, 0, None, std::ptr::null_mut()) };
                Ok(rows?)
            })
            .unwrap();
        let returned: Vec<_> = rows.iter().map(|row| string(&row["_id"])).collect();
        assert_eq!(returned, ["lookup_b", "lookup_c", "lookup_a"]);
        let steps = HUNDREDS_OF_STEPS.get() * 100;
        assert!(steps < 1_000, "looking up three IDs took at least {steps} SQLite VM steps");
    }

    #[test]
    fn rows_are_found_by_id_or_by_a_key_and_archived_ones_only_when_asked() {
        let x = fixture("rows-for");
        let other = krnl_core::new_id(Table::Databases);
        let a = x.row(&x.database, json!({ "values": { "key": 1 } }));
        let b = x.row(&x.database, json!({ "values": { "key": 2.0 } }));
        let c = x.row(&x.database, json!({ "values": { "key": 2 }, "archived": true }));
        let d = x.row(&other, json!({ "values": { "key": 2 } }));
        let properties = json!([{ "id": "key", "name": "Key", "type": "number" }]);
        let find = |selector: &RowSelector| {
            x.store
                .read(|r| database_rows_for(r, &x.database, &properties, selector).map_err(|e| anyhow::anyhow!("{e}")))
        };
        let ids = [json!(d), json!(c), json!(b), json!(a), json!(a), json!(1)];
        let by_id = RowSelector { row_ids: Some(&ids), key_property: None, key_values: None, with_archived: false };
        let (rows, reads) =
            x.store.read_tracked(|r| Ok(database_rows_for(r, &x.database, &properties, &by_id)?)).unwrap();
        let returned: Vec<_> = rows.iter().map(|row| row["_id"].as_str().unwrap()).collect();
        assert_eq!(returned, [a.as_str(), b.as_str()]);
        assert_eq!(reads.0.keys().collect::<Vec<_>>(), [&format!("id:{}", x.database)]);
        let by_id = RowSelector { with_archived: true, ..by_id };
        assert_eq!(Fixture::ids(&find(&by_id).unwrap()), sorted(vec![a.clone(), b.clone(), c.clone()]));
        // jsonb's equality: 2 is 2.0.
        let values = [json!(2)];
        let by_key =
            RowSelector { row_ids: None, key_property: Some("key"), key_values: Some(&values), with_archived: false };
        assert_eq!(Fixture::ids(&find(&by_key).unwrap()), vec![b.clone()]);
        // TS: hub/server/engine/runtime.ts:490 refuses a raw NUL during the JSONB cast.
        let nul = [json!("Same\0")];
        let nul_key = RowSelector { key_values: Some(&nul), ..by_key };
        assert!(find(&nul_key).unwrap_err().to_string().contains("U+0000"));
        let unknown = RowSelector { key_property: Some("nope"), ..by_key };
        assert_eq!(find(&unknown).unwrap_err().to_string(), "Invalid row lookup");
        let too_many: Vec<Value> = (0..501).map(|_| json!(a)).collect();
        let by_id =
            RowSelector { row_ids: Some(&too_many), key_property: None, key_values: None, with_archived: false };
        assert_eq!(find(&by_id).unwrap_err().to_string(), "Invalid row lookup");
    }

    #[test]
    fn descendants_and_option_counts_cover_archived_rows_of_the_database_only() {
        let x = fixture("descendants");
        let other = krnl_core::new_id(Table::Databases);
        let top = x.row(&x.database, json!({ "values": { "sel": "o1", "multi": ["o1", "o2", null] } }));
        let child = x.row(
            &x.database,
            json!({ "parentId": top, "ancestors": [top], "archived": true, "values": { "sel": "o1", "multi": ["o2"] } }),
        );
        let grandchild =
            x.row(&x.database, json!({ "ancestors": [top, child], "values": { "sel": 3, "multi": "o1" } }));
        x.row(&other, json!({ "ancestors": [top], "values": { "sel": "o1" } }));
        let (below, single, multiple) = x
            .store
            .read(|r| {
                let below = database_descendants(r, &x.database, &top).map_err(|e| anyhow::anyhow!("{e}"))?;
                let single = database_option_usage(r, &x.database, "sel", false).map_err(|e| anyhow::anyhow!("{e}"))?;
                let multiple =
                    database_option_usage(r, &x.database, "multi", true).map_err(|e| anyhow::anyhow!("{e}"))?;
                Ok((below, single, multiple))
            })
            .unwrap();
        assert_eq!(Fixture::ids(&below), sorted(vec![child.clone(), grandchild.clone()]));
        assert_eq!(Value::Object(single), json!({ "o1": 2 }));
        assert_eq!(Value::Object(multiple), json!({ "o1": 1, "o2": 2, "null": 1 }));
    }

    #[test]
    fn a_replaced_row_is_exactly_what_was_written_and_a_gone_one_is_still_announced() {
        let x = fixture("replace");
        let id = x.row(&x.database, json!({ "values": { "a": 1 }, "pageId": "p", "computedErrors": { "a": "x" } }));
        let mut row = x.store.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap();
        row.remove("pageId");
        row.insert("values".into(), json!({ "a": 2 }));
        let gone = krnl_core::new_id(Table::DatabaseRows);
        let mut ghost = row.clone();
        ghost.insert("_id".into(), json!(gone));
        let (_, writes) = x
            .store
            .write_tracked(|w| {
                replace_documents(w, Table::DatabaseRows, &[row.clone(), ghost.clone()])
                    .map_err(|e| anyhow::anyhow!("{e}"))
            })
            .unwrap();
        let after = x.store.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap();
        assert_eq!(after, row);
        assert!(x.store.read(|r| r.get(Table::DatabaseRows, &gone)).unwrap().is_none());
        assert!(writes.0.get(&format!("id:{}", x.database)).is_some_and(|t| t.contains("databaseRows")), "{writes:?}");
        let mut wrong = row.clone();
        wrong.insert("_id".into(), json!(x.database));
        let refused =
            x.store.write(|w| replace_documents(w, Table::DatabaseRows, &[wrong]).map_err(|e| anyhow::anyhow!("{e}")));
        assert_eq!(
            refused.unwrap_err().to_string(),
            r#"Invalid argument `id`: expected an ID in table "databaseRows", got one in "databases""#
        );
    }

    #[test]
    fn clearing_computed_cells_drops_them_and_their_errors_from_every_row() {
        let x = fixture("clear");
        let a =
            x.row(&x.database, json!({ "values": { "f": 1, "n": 2 }, "computedErrors": { "f": "bad", "g": "bad" } }));
        let b = x.row(&x.database, json!({ "values": { "f": 3 }, "archived": true }));
        x.store.write(|w| clear_database_computed(w, &x.database, &["f"]).map_err(|e| anyhow::anyhow!("{e}"))).unwrap();
        let get = |id: &str| x.store.read(|r| r.get(Table::DatabaseRows, id)).unwrap().unwrap();
        assert_eq!(get(&a)["values"], json!({ "n": 2 }));
        assert_eq!(get(&a)["computedErrors"], json!({ "g": "bad" }));
        assert_eq!(get(&b)["values"], json!({}));
        assert_eq!(get(&b)["computedErrors"], json!({}));
    }

    #[test]
    fn replacement_distinguishes_null_and_absence() {
        let x = fixture("boundary-replace-null");
        let id = x.row(&x.database, json!({"pageId":krnl_core::new_id(Table::Docs)}));
        let mut row = x.store.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap();
        row.remove("pageId");
        row.insert("computedErrors".into(), Value::Null);
        x.store
            .write(|w| replace_documents(w, Table::DatabaseRows, &[row.clone()]).map_err(anyhow::Error::from))
            .unwrap();
        assert_eq!(x.store.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap(), row);
        x.store
            .write(|w| {
                w.patch(Table::DatabaseRows, &id, serde_json::from_value(json!({"computedErrors":null})).unwrap())
            })
            .unwrap();
        assert!(!x.store.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap().contains_key("computedErrors"));
    }

    #[test]
    fn replacement_checks_the_batch_before_writes() {
        let x = fixture("boundary-replace-batch");
        let id = x.row(&x.database, json!({"computedErrors":null}));
        let before = x.store.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap();
        let log = x.store.ops_since(0, 10000).unwrap();
        let mut changed = before.clone();
        changed.insert("searchText".into(), json!("must roll back"));
        let mut invalid = before.clone();
        invalid.insert("_id".into(), json!(x.database));
        let error = x
            .store
            .write(|w| {
                replace_documents(w, Table::DatabaseRows, &[changed.clone(), invalid.clone()])
                    .map_err(anyhow::Error::from)
            })
            .unwrap_err();
        assert!(error.to_string().contains("expected an ID in table"));
        let too_many = vec![invalid; 501];
        assert_eq!(
            x.store
                .write(|w| replace_documents(w, Table::DatabaseRows, &too_many).map_err(anyhow::Error::from))
                .unwrap_err()
                .to_string(),
            "Batch is too large"
        );
        assert_eq!(x.store.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap(), before);
        assert_eq!(x.store.ops_since(0, 10000).unwrap(), log);
    }
}
