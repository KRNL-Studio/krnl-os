//! The database relations module's table (hub/convex/schema.ts:173-180): one row for each link a relation cell
//! holds, from the row that holds it to the row it names, so a row's incoming links can be found without reading
//! every database. The table number is the hub's (hub/server/engine/registry.ts:69).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "database_relations/001-tables",
            sql: concat!(
                "create table databaseRelationEdges",
                " (id text primary key, created real not null, doc text not null) without rowid;\n",
                key!("databaseRelationEdges", "sourceId"),
                key!("databaseRelationEdges", "propertyId"),
                key!("databaseRelationEdges", "targetId"),
                "create index databaseRelationEdges_by_sourceId_and_propertyId on databaseRelationEdges",
                " (ix_sourceId_t, ix_sourceId_v, ix_propertyId_t, ix_propertyId_v, created, id);\n",
                "create index databaseRelationEdges_by_targetId on databaseRelationEdges",
                " (ix_targetId_t, ix_targetId_v, created, id)",
            ),
        },
        Migration {
            name: "database_relations/002-local-edge-key",
            sql: "delete from databaseRelationEdges where id not in (
            select min(id) from databaseRelationEdges
            group by ix_sourceId_t, ix_sourceId_v, ix_propertyId_t, ix_propertyId_v, ix_targetId_t, ix_targetId_v
        );
        create unique index databaseRelationEdges_local_key on databaseRelationEdges (
            ix_sourceId_t, ix_sourceId_v, ix_propertyId_t, ix_propertyId_v, ix_targetId_t, ix_targetId_v
        );
        delete from ops where tbl = 10120;",
        },
    ],
    indexes: &[
        Index::new(Table::DatabaseRelationEdges, "by_sourceId_and_propertyId", &["sourceId", "propertyId"]),
        Index::new(Table::DatabaseRelationEdges, "by_targetId", &["targetId"]),
    ],
};

impl crate::Write<'_> {
    /// Promote a verified database archive row and resolve any already-admitted
    /// edit that was waiting for this creation in the same transaction.
    pub fn insert_moved_database_with_origin(
        &self,
        table: Table,
        id: &str,
        created: f64,
        fields: crate::Doc,
        origin: krnl_core::sync_types::ImportOrigin,
    ) -> anyhow::Result<()> {
        self.sync_atomic(|| {
            self.insert_moved_with_origin(table, id, created, fields, origin)?;
            if self.sync_capture_device_v2()?.is_some() {
                let row = krnl_core::sync_types::TypedRowId::new(table, id.to_owned())?;
                let mut dirty = std::collections::BTreeSet::new();
                self.reconcile_sync_row_v2(&row, &mut dirty)?;
                if !dirty.is_empty() {
                    self.mark_sync_dirty(&dirty)?;
                }
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::migrations;
    use crate::{connect, temp_db, Store};

    #[test]
    fn upgrade_deduplicates_legacy_edges_and_discards_their_outbound_ops() {
        let (_path_dir, path) = temp_db("database-relation-edge-key");
        let key = [43; 32];
        let projection = "database_relations/002-local-edge-key";
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for migration in migrations().filter(|m| m.name != projection) {
                tx.execute_batch(migration.sql).unwrap();
                tx.execute("insert into migrations values (?1,42.25)", [migration.name]).unwrap();
            }
            let edge = r#"{"sourceId":"source","propertyId":"property","targetId":"target"}"#;
            for id in ["first", "second"] {
                tx.execute("insert into databaseRelationEdges values (?1, 1.0, ?2)", (id, edge)).unwrap();
                tx.execute("insert into ops(hlc,tbl,id,field,value) values(?1,10120,?1,'targetId','\"target\"')", [id])
                    .unwrap();
            }
            tx.commit().unwrap();
        }
        let store = Store::open(&path, &key).unwrap();
        store
            .read(|r| {
                assert_eq!(
                    r.conn().query_row("select id from databaseRelationEdges", [], |row| row.get::<_, String>(0))?,
                    "first"
                );
                assert_eq!(
                    r.conn().query_row("select count(*) from databaseRelationEdges", [], |row| row.get::<_, i64>(0))?,
                    1
                );
                Ok(())
            })
            .unwrap();
        assert!(store.ops_since(0, 100).unwrap().0.is_empty());
    }
}
