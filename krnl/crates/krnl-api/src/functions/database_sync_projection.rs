//! Refresh work derived from committed native sync dirty keys.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use crate::functions::database_runtime::walk_after;
use krnl_core::sync_types::{Change, Field, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::{Doc, Index, Read, Write};
use serde_json::{json, Value};

use super::{computed_relations, list, properties, refresh_computed, schedule_time_refresh, stored_selection};
use crate::functions::database_relations::rebuild_relation_edges;
use crate::functions::fields;

#[path = "database_sync_projection/search.rs"]
mod search;

pub(crate) fn table_exists(r: &Read, name: &str) -> anyhow::Result<bool> {
    Ok(r.conn().query_row(
        "select exists(select 1 from sqlite_schema where type = 'table' and name = ?1)",
        [name],
        |row| row.get(0),
    )?)
}

pub(super) fn assert_current_for(r: &Read, databases: &HashSet<String>) -> AppResult<()> {
    if !table_exists(r, "sync_dirty_v2")? {
        return Ok(());
    }
    let dirty = r
        .conn()
        .prepare_cached(
            "select exists(select 1 from sync_dirty_v2 q where
            (q.tbl = ?1 and q.id = ?4)
            or (q.tbl = ?2 and exists (select 1 from databaseRows r
                where r.id = q.id and r.ix_databaseId_t = 4 and r.ix_databaseId_v = ?4))
            or (q.tbl = ?3 and exists (select 1 from databaseViews v
                where v.id = q.id and v.ix_databaseId_t = 4 and v.ix_databaseId_v = ?4)))",
        )
        .map_err(anyhow::Error::from)?;
    let mut dirty = dirty;
    for database in databases {
        if dirty
            .query_row(
                (Table::Databases.number(), Table::DatabaseRows.number(), Table::DatabaseViews.number(), database),
                |row| row.get::<_, bool>(0),
            )
            .map_err(anyhow::Error::from)?
        {
            return Err(AppError::app("conflict", "Database computed values are refreshing"));
        }
    }
    Ok(())
}

#[cfg(test)]
fn assert_current(r: &Read) -> AppResult<()> {
    let mut scan = r.conn().prepare_cached("select id from databases").map_err(anyhow::Error::from)?;
    let databases = scan
        .query_map([], |row| row.get(0))
        .map_err(anyhow::Error::from)?
        .collect::<Result<HashSet<String>, _>>()
        .map_err(anyhow::Error::from)?;
    assert_current_for(r, &databases)
}

fn schema_dependents(w: &Write, target: &str) -> anyhow::Result<Vec<String>> {
    let mut scan = w.conn().prepare_cached(
        "select distinct d.id
         from databases d, json_each(d.doc, '$.properties') p
         where p.value ->> '$.type' = 'relation'
           and p.value ->> '$.settings.relation.databaseId' = ?1
         order by d.id",
    )?;
    let result = scan.query_map([target], |row| row.get(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(result)
}

fn schema_fingerprint(w: &Write, database: &str) -> anyhow::Result<String> {
    Ok(w.conn().query_row(
        "select json_array(
            (select doc -> '$.properties' from databases where id = ?1),
            (select doc -> '$.archived' from databases where id = ?1),
            (select json_group_array(json(config)) from (
                select coalesce(doc -> '$.config', 'null') as config from databaseViews
                where ix_databaseId_t = 4 and ix_databaseId_v = ?1 order by created,id limit 50
            ))
        )",
        [database],
        |row| row.get(0),
    )?)
}

/// Replays the same work after apply, repair or restart. H2 passes the generations
/// it read before publishing invalidations. Work and acknowledgements commit together.
#[allow(dead_code, reason = "H2 connects the native sync host to this projector")]
pub(crate) fn refresh_dirty(w: &Write, dirty: &[(i64, TypedRowId)]) -> AppResult<()> {
    w.conn()
        .execute_batch(
            "create table if not exists databaseProjectionSchemaLocal (
            databaseId text primary key, fingerprint text not null
        ) without rowid;
        create table if not exists databaseProjectionCursorLocal (
            databaseId text primary key, fingerprint text not null,
            targetId text not null, cursor text, removed text not null
        ) without rowid;",
        )
        .map_err(anyhow::Error::from)?;
    let mut rows = BTreeSet::new();
    let mut databases: BTreeMap<String, Vec<i64>> = BTreeMap::new();
    let mut generations = Vec::new();
    for (generation, row) in dirty {
        match row.table() {
            Table::DatabaseRows => {
                rows.insert(row.id().to_owned());
            }
            Table::Databases => {
                databases.entry(row.id().to_owned()).or_default().push(*generation);
                continue;
            }
            Table::DatabaseViews => {
                let mut owners = BTreeSet::new();
                if let Some(view) = w.get(Table::DatabaseViews, row.id())? {
                    if let Some(id) = view.get("databaseId").and_then(|v| v.as_str()) {
                        owners.insert(id.to_owned());
                    }
                }
                // A removed view still identifies the database whose stored choices it changed.
                for op in w.eligible_operations_v2(row)? {
                    if let Change::Set { field: Field::Column(field), value } = op.operation.change {
                        if let Some(database) = value.as_str().filter(|_| field == "databaseId") {
                            owners.insert(database.to_owned());
                        }
                    }
                }
                if !owners.is_empty() {
                    for database in owners {
                        databases.entry(database).or_default().push(*generation);
                    }
                    continue;
                }
            }
            _ => continue,
        }
        generations.push(*generation);
    }

    let mut remaining = 100;
    let mut schema_generations = Vec::new();
    let mut schema_done = true;
    for (database, dirty) in databases {
        if !refresh_schema(w, &database, &mut remaining)? {
            // A moved view can affect two databases. Do not acknowledge any
            // schema or view generation until every selected database is done.
            schema_done = false;
            break;
        }
        schema_generations.extend(dirty);
    }
    if schema_done {
        generations.extend(schema_generations);
    }
    let ids = rows.into_iter().collect::<Vec<_>>();
    let mut affected = BTreeSet::new();
    for page in ids.chunks(500) {
        search::refresh(w, page)?;
        affected.extend(rebuild_relation_edges(w, page)?);
    }
    for ids in affected.into_iter().collect::<Vec<_>>().chunks(500) {
        refresh_computed(w, ids)?;
    }
    for generation in generations {
        w.acknowledge_sync_dirty_v2(generation)?;
    }
    Ok(())
}

/// Commits at most the remaining row budget while retaining the original
/// dirty key. A newer schema fingerprint restarts from its first affected row.
fn refresh_schema(w: &Write, root: &str, budget: &mut usize) -> AppResult<bool> {
    let fingerprint = schema_fingerprint(w, root)?;
    let done = w
        .conn()
        .query_row(
            "select exists(select 1 from databaseProjectionSchemaLocal where databaseId = ?1 and fingerprint = ?2)",
            (root, &fingerprint),
            |row| row.get::<_, bool>(0),
        )
        .map_err(anyhow::Error::from)?;
    if done {
        return Ok(true);
    }
    let saved = w
        .conn()
        .query_row(
            "select targetId, cursor, removed from databaseProjectionCursorLocal
         where databaseId = ?1 and fingerprint = ?2",
            (root, &fingerprint),
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?, row.get::<_, String>(2)?)),
        )
        .optional()
        .map_err(anyhow::Error::from)?;
    let mut targets = schema_dependents(w, root)?.into_iter().collect::<BTreeSet<_>>();
    targets.insert(root.to_owned());
    for target in targets {
        if saved.as_ref().is_some_and(|p| p.0 > target) {
            continue;
        }
        let Some(database) = w.get(Table::Databases, &target)?.map(Value::Object) else { continue };
        let (cursor, removed) = if let Some((_, cursor, removed)) = saved.as_ref().filter(|p| p.0 == target) {
            let cursor = cursor.as_deref().map(serde_json::from_str::<Doc>).transpose().map_err(anyhow::Error::from)?;
            let removed = serde_json::from_str::<Vec<String>>(removed).map_err(anyhow::Error::from)?;
            (cursor, removed)
        } else {
            let ids = stored_selection(w, &target, &database)?;
            let removed = list(database.get("storedComputed"))
                .iter()
                .filter(|id| !ids.contains(id))
                .filter_map(|id| id.as_str().map(str::to_owned))
                .collect();
            let relations = computed_relations(properties(&database))?;
            w.project_locally(|w| {
                w.patch(
                    Table::Databases,
                    &target,
                    fields(json!({"storedComputed":ids,"computedRelations":relations})),
                )?;
                Ok(())
            })?;
            let latest = w.get(Table::Databases, &target)?.map(Value::Object).expect("projected database");
            schedule_time_refresh(w, &latest)?;
            (None, removed)
        };
        let range = Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", target.as_str());
        let page = walk_after(w, &range, cursor.as_ref(), *budget + 1)?;
        let count = page.len().min(*budget);
        let ids = page[..count].iter().filter_map(|row| row["_id"].as_str().map(str::to_owned)).collect::<Vec<_>>();
        w.project_locally(|w| {
            for row in &page[..count] {
                let mut values = row.get("values").and_then(Value::as_object).cloned().unwrap_or_default();
                let mut errors = row.get("computedErrors").and_then(Value::as_object).cloned().unwrap_or_default();
                let before = (values.len(), errors.len());
                for property in &removed {
                    values.remove(property);
                    errors.remove(property);
                }
                if before != (values.len(), errors.len()) {
                    w.patch(
                        Table::DatabaseRows,
                        row["_id"].as_str().expect("database row ID"),
                        fields(json!({"values":values,"computedErrors":errors})),
                    )?;
                }
            }
            Ok(())
        })?;
        if !ids.is_empty() {
            search::refresh(w, &ids)?;
            let nearby = rebuild_relation_edges(w, &ids)?;
            refresh_computed(w, &nearby)?;
        }
        *budget -= count;
        if page.len() > count {
            let cursor = if count == 0 {
                cursor
            } else {
                let row = &page[count - 1];
                Some(fields(json!({"databaseId":target,"_id":row["_id"],"_creationTime":row["_creationTime"]})))
            }
            .map(|cursor| serde_json::to_string(&cursor))
            .transpose()
            .map_err(anyhow::Error::from)?;
            let removed = serde_json::to_string(&removed).map_err(anyhow::Error::from)?;
            w.conn()
                .execute(
                    "insert into databaseProjectionCursorLocal values (?1,?2,?3,?4,?5)
                 on conflict(databaseId) do update set fingerprint=excluded.fingerprint,targetId=excluded.targetId,
                     cursor=excluded.cursor,removed=excluded.removed",
                    (root, &fingerprint, target, cursor, removed),
                )
                .map_err(anyhow::Error::from)?;
            return Ok(false);
        }
    }
    w.conn()
        .execute(
            "insert into databaseProjectionSchemaLocal values (?1,?2)
         on conflict(databaseId) do update set fingerprint = excluded.fingerprint",
            (root, fingerprint),
        )
        .map_err(anyhow::Error::from)?;
    w.conn()
        .execute("delete from databaseProjectionCursorLocal where databaseId = ?1", [root])
        .map_err(anyhow::Error::from)?;
    Ok(true)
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
    fn target_schema_changes_refresh_rollups_without_row_edges() {
        let world = crate::functions::world::World::new("empty-rollup-schema-dependency");
        world
            .app
            .store
            .write(|w| {
                let target = w.insert(
                    Table::Databases,
                    fields(json!({
                        "workspaceId":world.ws,"properties":[{"id":"quantity","name":"Quantity","type":"number"}]
                    })),
                )?;
                let source = w.insert(Table::Databases, fields(json!({
                "workspaceId":world.ws,"properties":[
                    {"id":"rel","name":"Related","type":"relation","settings":{"relation":{"databaseId":target}}},
                    {"id":"total","name":"Total","type":"rollup","settings":{
                        "rollup":{"relationId":"rel","propertyId":"quantity","operation":"sum"}}}]
            })))?;
                w.insert(
                    Table::DatabaseViews,
                    fields(json!({"databaseId":source,"workspaceId":world.ws,
                "config":{"sorts":[{"propertyId":"total","direction":"asc"}]}})),
                )?;
                let row = w.insert(
                    Table::DatabaseRows,
                    fields(json!({"workspaceId":world.ws,"databaseId":source,"values":{}})),
                )?;
                let source = TypedRowId::new(Table::Databases, source)?;
                let target = TypedRowId::new(Table::Databases, target)?;
                refresh_dirty(w, &[(1, source)])?;
                assert_eq!(w.get(Table::DatabaseRows, &row)?.unwrap()["values"]["total"].as_f64(), Some(0.0));
                w.patch(Table::Databases, target.id(), fields(json!({"properties":[]})))?;
                refresh_dirty(w, &[(2, target)])?;
                assert!(w.get(Table::DatabaseRows, &row)?.unwrap()["computedErrors"]["total"].is_string());
                Ok(())
            })
            .unwrap();
    }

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
