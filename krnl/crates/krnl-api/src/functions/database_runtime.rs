//! The database parts of today's engine that the databases modules call once they have checked the database's ACL:
//! rows by id or by a key, a row's descendants, how many rows hold each option, and writing rows back whole.
//! TS: hub/server/engine/runtime.ts databaseDescendants, databaseRowsFor, databaseOptionUsage, replaceDocuments and
//! clearDatabaseComputed.
//!
//! databaseDependents and announceRelationSources read databaseRelationEdges, so they come with databaseRelations.ts.

use std::collections::{BTreeMap, HashSet};

use krnl_core::{table_number_of, AppError, AppResult, Table};
use krnl_store::{Doc, Write};
use serde_json::{Map, Value};

use super::database_query::{database_rows, jsonb_cmp};
use super::database_shared::{field, string};

/// What the engine throws itself, a 500 in the hub.
fn engine_error(message: &str) -> AppError {
    AppError::Internal(anyhow::anyhow!(message.to_owned()))
}

/// A database's rows whose `ancestors` hold `row_id`, archived ones too, at most 50001 of them.
/// TS: runtime.ts:339 databaseDescendants
pub(crate) fn database_descendants(r: &krnl_store::Read, database_id: &str, row_id: &str) -> AppResult<Vec<Value>> {
    let mut rows = database_rows(r, database_id)?;
    rows.retain(|row| {
        row.get("ancestors").and_then(Value::as_array).is_some_and(|a| a.iter().any(|id| id.as_str() == Some(row_id)))
    });
    rows.truncate(50_001);
    Ok(rows)
}

/// Which rows `databaseRowsFor` looks up.
pub(crate) struct RowSelector<'a> {
    pub row_ids: Option<&'a [Value]>,
    pub key_property: Option<&'a str>,
    pub key_values: Option<&'a [Value]>,
    /// Archived rows too, to restore them.
    pub with_archived: bool,
}

/// A database's live rows, by id or by the value of a key property. TS: runtime.ts:480 databaseRowsFor
pub(crate) fn database_rows_for(
    r: &krnl_store::Read,
    database_id: &str,
    properties: &Value,
    selector: &RowSelector,
) -> AppResult<Vec<Value>> {
    enum By<'a> {
        Ids(HashSet<&'a str>),
        Key(&'a str, &'a [Value]),
    }
    let by = match (selector.row_ids, selector.key_property, selector.key_values) {
        (Some(ids), _, _) if ids.len() <= 500 => By::Ids(ids.iter().filter_map(Value::as_str).collect()),
        (_, Some(key), Some(values))
            if !key.is_empty()
                && values.len() <= 500
                && properties.as_array().is_some_and(|p| p.iter().any(|p| field(p, "id") == key)) =>
        {
            By::Key(key, values)
        }
        _ => return Err(engine_error("Invalid row lookup")),
    };
    let mut rows = database_rows(r, database_id)?;
    rows.retain(|row| {
        (selector.with_archived || field(row, "archived") == &Value::Bool(false))
            && match &by {
                By::Ids(ids) => ids.contains(string(field(row, "_id"))),
                // (doc->'values'->key) = any(the key values), jsonb's equality.
                By::Key(key, values) => row
                    .get("values")
                    .and_then(|v| v.get(*key))
                    .is_some_and(|cell| values.iter().any(|v| jsonb_cmp(cell, v).is_eq())),
            }
    });
    if rows.len() > 1000 {
        return Err(engine_error("Key matches too many rows"));
    }
    Ok(rows)
}

/// How many of a database's rows, archived ones too, hold each option id of a select, status or multi-select property.
/// A list counts each of its items as text, a single choice only a string. TS: runtime.ts:496 databaseOptionUsage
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
/// gone, and its readers are still told. At most 500 at once. TS: runtime.ts:571 replaceDocuments
pub(crate) fn replace_documents(w: &Write, table: Table, documents: &[Doc]) -> AppResult<()> {
    if documents.is_empty() {
        return Ok(());
    }
    if documents.len() > 500 {
        return Err(engine_error("Batch is too large"));
    }
    for document in documents {
        // TS: runtime.ts:702 tableOfId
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
            Some(before) => {
                let mut fields: Doc =
                    before.keys().filter(|k| !k.starts_with('_')).map(|k| (k.clone(), Value::Null)).collect();
                for (k, v) in document.iter().filter(|(k, _)| !k.starts_with('_')) {
                    fields.insert(k.clone(), v.clone());
                }
                w.patch(table, id, fields)?;
            }
            None => w.announce(table, document)?,
        }
    }
    Ok(())
}

/// Drops computed cells, and their errors, from every row of a database, when no saved view needs them stored. At
/// most 100 properties, else nothing. TS: runtime.ts:1666 clearDatabaseComputed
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
        let store = Store::open(&dir.join("krnl.db"), &[12u8; 32]).unwrap();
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
        let ids = [json!(a), json!(c), json!(d)];
        let by_id = RowSelector { row_ids: Some(&ids), key_property: None, key_values: None, with_archived: false };
        assert_eq!(Fixture::ids(&find(&by_id).unwrap()), vec![a.clone()]);
        let by_id = RowSelector { with_archived: true, ..by_id };
        assert_eq!(Fixture::ids(&find(&by_id).unwrap()), sorted(vec![a.clone(), c.clone()]));
        // jsonb's equality: 2 is 2.0.
        let values = [json!(2)];
        let by_key =
            RowSelector { row_ids: None, key_property: Some("key"), key_values: Some(&values), with_archived: false };
        assert_eq!(Fixture::ids(&find(&by_key).unwrap()), vec![b.clone()]);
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
}
