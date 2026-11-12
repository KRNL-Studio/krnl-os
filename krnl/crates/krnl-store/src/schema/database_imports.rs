//! Transient import jobs and uploaded chunks (hub/convex/schema.ts:354-387).
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "database_imports/001-tables",
        sql: concat!(
            "create table databaseImports (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseImports", "databaseId"),
            "create index databaseImports_by_databaseId on databaseImports (ix_databaseId_t, ix_databaseId_v, created, id);\n",
            "create table databaseImportChunks (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseImportChunks", "importId"),
            key!("databaseImportChunks", "offset"),
            "create index databaseImportChunks_by_importId_and_offset on databaseImportChunks (ix_importId_t, ix_importId_v, ix_offset_t, ix_offset_v, created, id);\n",
            // membersOf walks this prefix in kind order before its 1000-member limit.
            // Main has the table but has not yet declared this hosted index.
            key!("members", "workspaceId"),
            key!("members", "kind"),
            "create index members_by_workspaceId_and_kind on members (ix_workspaceId_t, ix_workspaceId_v, ix_kind_t, ix_kind_v, created, id);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::Members, "by_workspaceId_and_kind", &["workspaceId", "kind"]),
        Index::new(Table::DatabaseImports, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseImportChunks, "by_importId_and_offset", &["importId", "offset"]),
    ],
};
