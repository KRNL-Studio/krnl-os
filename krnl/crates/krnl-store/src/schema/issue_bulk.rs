//! Temporary jobs and their pieces, kept for Undo for one day.
// TS: hub/convex/schema.ts:320-352

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "issueBulk/001-tables",
        sql: concat!(
            "create table issueBulkJobs (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("issueBulkJobs", "workspaceId"),
            "create index issueBulkJobs_by_workspaceId on issueBulkJobs (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create table issueBulkPieces (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("issueBulkPieces", "jobId"),
            key!("issueBulkPieces", "index"),
            "create index issueBulkPieces_by_jobId_and_index on issueBulkPieces",
            " (ix_jobId_t, ix_jobId_v, ix_index_t, ix_index_v, created, id)",
        ),
    }],
    indexes: &[
        Index::new(Table::IssueBulkJobs, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::IssueBulkPieces, "by_jobId_and_index", &["jobId", "index"]),
    ],
};
