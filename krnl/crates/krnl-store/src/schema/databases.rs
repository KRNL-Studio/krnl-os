//! The databases module's tables (hub/convex/schema.ts:207-316): a database, its rows, its saved views, the record of
//! each cell change, comments on a row, and bulk changes waiting for a person to confirm them. Table numbers are the
//! hub's (hub/server/engine/registry.ts:72-77), so a row keeps its id when it moves from the hub to the core.

use super::{Migration, Schema};
use crate::search::{scoped_search, search_ranking};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "databases/001-tables",
        sql: concat!(
            // TS: hub/convex/schema.ts:225-255
            "create table databases (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databases", "workspaceId"),
            key!("databases", "projectId"),
            key!("databases", "folderId"),
            "create index databases_by_workspaceId_and_projectId on databases",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index databases_by_folderId on databases (ix_folderId_t, ix_folderId_v, created, id);\n",
            "create index databases_by_workspaceId on databases (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            // TS: hub/convex/schema.ts:256-279
            "create table databaseRows (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseRows", "databaseId"),
            key!("databaseRows", "parentId"),
            key!("databaseRows", "sequence"),
            "create index databaseRows_by_databaseId on databaseRows (ix_databaseId_t, ix_databaseId_v, created, id);\n",
            "create index databaseRows_by_databaseId_and_parentId on databaseRows",
            " (ix_databaseId_t, ix_databaseId_v, ix_parentId_t, ix_parentId_v, created, id);\n",
            "create index databaseRows_by_databaseId_and_sequence on databaseRows",
            " (ix_databaseId_t, ix_databaseId_v, ix_sequence_t, ix_sequence_v, created, id);\n",
            search!("databaseRows", "search_text", "searchText"),
            // TS: hub/convex/schema.ts:280-296
            "create table databaseViews (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseViews", "databaseId"),
            "create index databaseViews_by_databaseId on databaseViews (ix_databaseId_t, ix_databaseId_v, created, id);\n",
            // TS: hub/convex/schema.ts:297-316
            "create table databaseChanges (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseChanges", "rowId"),
            key!("databaseChanges", "databaseId"),
            key!("databaseChanges", "batchId"),
            key!("databaseChanges", "undoDatabaseId"),
            "create index databaseChanges_by_rowId on databaseChanges (ix_rowId_t, ix_rowId_v, created, id);\n",
            "create index databaseChanges_by_databaseId_and_batchId on databaseChanges",
            " (ix_databaseId_t, ix_databaseId_v, ix_batchId_t, ix_batchId_v, created, id);\n",
            "create index databaseChanges_by_undoDatabaseId_and_batchId on databaseChanges",
            " (ix_undoDatabaseId_t, ix_undoDatabaseId_v, ix_batchId_t, ix_batchId_v, created, id);\n",
            // TS: hub/convex/schema.ts:218-224
            "create table databaseComments (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseComments", "rowId"),
            "create index databaseComments_by_rowId on databaseComments (ix_rowId_t, ix_rowId_v, created, id);\n",
            // TS: hub/convex/schema.ts:207-217
            "create table databaseConfirmations",
            " (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseConfirmations", "databaseId"),
            "create index databaseConfirmations_by_databaseId on databaseConfirmations",
            " (ix_databaseId_t, ix_databaseId_v, created, id)",
        ),
    }, Migration {
        name: "databases/002-templates",
        // TS: hub/convex/schema.ts:199-206
        sql: concat!(
            "create table databaseTemplates (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseTemplates", "databaseId"),
            "create index databaseTemplates_by_databaseId on databaseTemplates (ix_databaseId_t, ix_databaseId_v, created, id);\n",
        ),
    }, Migration {
        name: "databases/003-rank-vectors",
        sql: search_ranking!("databaseRows", "search_text", "searchText", "workspaceId", "databaseId"),
    },
        Migration {
            name: "databases/004-scoped-postings",
            sql: scoped_search!("databaseRows", "search_text", "searchText", "workspaceId"),
        },
    ],
    indexes: &[
        Index::new(Table::Databases, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::Databases, "by_folderId", &["folderId"]),
        Index::new(Table::Databases, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::DatabaseRows, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseRows, "by_databaseId_and_parentId", &["databaseId", "parentId"]),
        Index::new(Table::DatabaseRows, "by_databaseId_and_sequence", &["databaseId", "sequence"]),
        Index::new(Table::DatabaseTemplates, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseViews, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseChanges, "by_rowId", &["rowId"]),
        Index::new(Table::DatabaseChanges, "by_databaseId_and_batchId", &["databaseId", "batchId"]),
        Index::new(Table::DatabaseChanges, "by_undoDatabaseId_and_batchId", &["undoDatabaseId", "batchId"]),
        Index::new(Table::DatabaseComments, "by_rowId", &["rowId"]),
        Index::new(Table::DatabaseConfirmations, "by_databaseId", &["databaseId"]),
    ],
};

// TS: hub/convex/schema.ts:279
pub(super) static SEARCH_TEXT: SearchIndex =
    SearchIndex::new(Table::DatabaseRows, "search_text", "searchText", &["workspaceId", "databaseId"]);
