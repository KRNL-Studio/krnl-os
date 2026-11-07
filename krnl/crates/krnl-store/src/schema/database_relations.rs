//! The database relations module's table (hub/convex/schema.ts:173-180): one row for each link a relation cell
//! holds, from the row that holds it to the row it names, so a row's incoming links can be found without reading
//! every database. The table number is the hub's (hub/server/engine/registry.ts:69).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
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
    }],
    indexes: &[
        Index::new(Table::DatabaseRelationEdges, "by_sourceId_and_propertyId", &["sourceId", "propertyId"]),
        Index::new(Table::DatabaseRelationEdges, "by_targetId", &["targetId"]),
    ],
};
