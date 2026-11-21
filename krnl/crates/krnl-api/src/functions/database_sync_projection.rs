//! Refresh work derived from committed native sync dirty keys.

use std::collections::BTreeSet;

use krnl_core::sync_types::{Change, Field, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::{Read, Write};

use super::{refresh_computed, refresh_database_computed, sync_stored_computed};
use crate::functions::database_relations::rebuild_relation_edges;

pub(crate) fn table_exists(r: &Read, name: &str) -> anyhow::Result<bool> {
    Ok(r.conn().query_row(
        "select exists(select 1 from sqlite_schema where type = 'table' and name = ?1)",
        [name],
        |row| row.get(0),
    )?)
}

pub(super) fn assert_current(r: &Read) -> AppResult<()> {
    if table_exists(r, "sync_dirty_v2")?
        && r.conn()
            .query_row(
                "select exists(select 1 from sync_dirty_v2 where tbl in (?1, ?2, ?3))",
                (Table::Databases.number(), Table::DatabaseRows.number(), Table::DatabaseViews.number()),
                |row| row.get::<_, bool>(0),
            )
            .map_err(anyhow::Error::from)?
    {
        return Err(AppError::app("conflict", "Database computed values are refreshing"));
    }
    Ok(())
}

/// Replays the same work after apply, repair or restart. H2 passes the generations
/// it read before publishing invalidations. Work and acknowledgements commit together.
#[allow(dead_code, reason = "H2 connects the native sync host to this projector")]
pub(crate) fn refresh_dirty(w: &Write, dirty: &[(i64, TypedRowId)]) -> AppResult<()> {
    let mut rows = BTreeSet::new();
    let mut databases = BTreeSet::new();
    let mut generations = Vec::new();
    for (generation, row) in dirty {
        match row.table() {
            Table::DatabaseRows => {
                rows.insert(row.id().to_owned());
            }
            Table::Databases => {
                databases.insert(row.id().to_owned());
            }
            Table::DatabaseViews => {
                if let Some(view) = w.get(Table::DatabaseViews, row.id())? {
                    if let Some(id) = view.get("databaseId").and_then(|v| v.as_str()) {
                        databases.insert(id.to_owned());
                    }
                }
                // A removed view still identifies the database whose stored choices it changed.
                for op in w.eligible_operations_v2(row)? {
                    if let Change::Set { field: Field::Column(field), value } = op.operation.change {
                        if let Some(database) = value.as_str().filter(|_| field == "databaseId") {
                            databases.insert(database.to_owned());
                        }
                    }
                }
            }
            _ => continue,
        }
        generations.push(*generation);
    }

    for database in &databases {
        let mut stmt = w
            .conn()
            .prepare_cached("select id from databaseRows where ix_databaseId_t = 4 and ix_databaseId_v = ?1")
            .map_err(anyhow::Error::from)?;
        let ids = stmt.query_map([database], |row| row.get::<_, String>(0)).map_err(anyhow::Error::from)?;
        for id in ids {
            rows.insert(id.map_err(anyhow::Error::from)?);
        }
    }
    let ids = rows.into_iter().collect::<Vec<_>>();
    let mut affected = BTreeSet::new();
    for page in ids.chunks(500) {
        affected.extend(rebuild_relation_edges(w, page)?);
    }
    for database in databases {
        sync_stored_computed(w, &database)?;
        refresh_database_computed(w, &database)?;
    }
    for ids in affected.into_iter().collect::<Vec<_>>().chunks(500) {
        refresh_computed(w, ids)?;
    }
    for generation in generations {
        w.acknowledge_sync_dirty_v2(generation)?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct RefreshMarker {
    pub generation: i64,
    pub due: Option<f64>,
    pub after: Option<f64>,
}

pub(crate) fn refresh_marker(r: &Read, database: &str) -> anyhow::Result<Option<RefreshMarker>> {
    if !table_exists(r, "databaseRefreshLocal")? {
        return Ok(None);
    }
    let marker = r
        .conn()
        .query_row("select generation, due, after from databaseRefreshLocal where databaseId = ?1", [database], |row| {
            Ok(RefreshMarker { generation: row.get(0)?, due: row.get(1)?, after: row.get(2)? })
        })
        .optional()?;
    anyhow::ensure!(
        marker.is_none_or(|m| m.after.is_none() || m.due.is_some()),
        "clock continuation has no local due time"
    );
    Ok(marker)
}

#[cfg(test)]
mod tests {
    use krnl_core::new_id;
    use krnl_core::sync_types::{BatchProvenance, Feature, Place, Scope};
    use krnl_store::Store;
    use serde_json::json;

    use crate::functions::fields;

    use super::*;

    #[test]
    fn remote_relation_changes_and_deletes_resume_and_refresh_the_rollup_silently() {
        let temp = std::env::temp_dir().join(new_id(Table::Workspaces));
        std::fs::create_dir(&temp).unwrap();
        let source = Store::open(&temp.join("a.db"), &[7; 32]).unwrap();
        let target_path = temp.join("b.db");
        let mut target = Store::open(&target_path, &[8; 32]).unwrap();

        let (workspace, database, child, parent, grandparent) = source.write(|w| {
            w.enable_sync_capture_v2([1; 32])?;
            let workspace = w.insert(Table::Workspaces, fields(json!({"name":"A"})))?;
            let database = w.insert(Table::Databases, fields(json!({"workspaceId":workspace, "name":"Rows"})))?;
            let properties = json!([
                {"id":"rel","name":"Children","type":"relation","settings":{"relation":{"databaseId":database}}},
                {"id":"total","name":"Total","type":"rollup","settings":{"rollup":{"relationId":"rel","operation":"count"}}},
                {"id":"nested","name":"Nested","type":"rollup","settings":{"rollup":{"relationId":"rel","propertyId":"total","operation":"sum"}}}
            ]);
            w.patch(Table::Databases, &database,
                fields(json!({"properties":properties, "computedRelations":["rel"]})))?;
            w.insert(Table::DatabaseViews, fields(json!({"databaseId":database,"workspaceId":workspace,
                "config":{"sorts":[{"propertyId":"total","direction":"asc"},{"propertyId":"nested","direction":"asc"}]}})))?;
            let child = w.insert(Table::DatabaseRows, fields(json!({"workspaceId":workspace,"databaseId":database,"values":{}})))?;
            let other_child = w.insert(Table::DatabaseRows, fields(json!({"workspaceId":workspace,"databaseId":database,"values":{}})))?;
            let parent = w.insert(Table::DatabaseRows,
                fields(json!({"workspaceId":workspace,"databaseId":database,"values":{"rel":[child,other_child]}})))?;
            let grandparent = w.insert(Table::DatabaseRows, fields(json!({
                "workspaceId":workspace,"databaseId":database,"values":{"rel":[parent]}
            })))?;
            Ok((workspace, database, child, parent, grandparent))
        }).unwrap();

        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, workspace).unwrap(),
            place: Place::Workspace,
            feature: Feature::Docs,
            epoch: 1,
        };
        let mut cursor = 0;
        let mut receive = |target: &Store, n: u8| {
            let outbox = source.read(|r| r.sync_outbox_v2(cursor, 1)).unwrap();
            let (next, entries) = outbox.into_iter().next().expect("committed source mutation");
            cursor = next;
            let mutations = entries.into_iter().map(|m| m.mutation).collect::<Vec<_>>();
            let batch =
                BatchProvenance { scope: scope.clone(), author: [1; 32], sequence: u64::from(n), batch_hash: [n; 32] };
            target.write(|w| w.apply_batch_v2(&batch, &mutations)).unwrap();
        };
        let refresh = |target: &Store| {
            let old = target.ops_since(0, 10_000).unwrap();
            target
                .write(|w| {
                    let dirty = w.pending_sync_dirty_v2(500)?;
                    refresh_dirty(w, &dirty)?;
                    assert!(assert_current(w).is_ok());
                    Ok(())
                })
                .unwrap();
            assert_eq!(target.ops_since(0, 10_000).unwrap(), old);
            assert!(target.read(|r| r.sync_outbox_v2(0, 10)).unwrap().is_empty());
        };
        let value = |target: &Store| {
            target
                .read(|r| {
                    Ok((
                        r.get(Table::DatabaseRows, &parent)?.unwrap()["values"]["total"].as_f64(),
                        r.get(Table::DatabaseRows, &grandparent)?.unwrap()["values"]["nested"].as_f64(),
                    ))
                })
                .unwrap()
        };
        receive(&target, 1);
        target.write(|w| w.enable_sync_capture_v2([2; 32])).unwrap();
        // Keep the fixture selection explicit when starting without the application's view writer.
        target
            .write(|w| {
                w.project_locally(|w| {
                    w.patch(Table::Databases, &database, fields(json!({"storedComputed":["total"]})))?;
                    Ok(())
                })
            })
            .unwrap();
        refresh(&target);
        assert_eq!(value(&target), (Some(2.0), Some(2.0)));

        source.write(|w| w.delete(Table::DatabaseRows, &child)).unwrap();
        receive(&target, 2);
        assert!(target.read(|r| Ok(assert_current(r).is_err())).unwrap());
        drop(target);
        target = Store::open(&target_path, &[8; 32]).unwrap();
        refresh(&target);
        assert_eq!(value(&target), (Some(1.0), Some(1.0)));

        source.write(|w| w.patch(Table::DatabaseRows, &parent, fields(json!({"values":{"rel":[]}})))).unwrap();
        receive(&target, 3);
        assert!(target.read(|r| Ok(assert_current(r).is_err())).unwrap());
        refresh(&target);
        assert_eq!(value(&target), (Some(0.0), Some(0.0)));
        refresh(&target);
        drop((source, target));
        std::fs::remove_dir_all(temp).unwrap();
    }
}
