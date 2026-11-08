//! The issueMoves table of schema.ts: where an issue was before it moved to another project, so its old key still
//! finds it (KOB-52). Written by issueBulk:move (issue_bulk_move.rs), read by issue_at (agent_api/names.rs).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "issueMoves/001-table",
        sql: concat!(
            "create table issueMoves (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("issueMoves", "projectId"),
            key!("issueMoves", "number"),
            key!("issueMoves", "issueId"),
            "create index issueMoves_by_projectId_and_number on issueMoves",
            " (ix_projectId_t, ix_projectId_v, ix_number_t, ix_number_v, created, id);\n",
            "create index issueMoves_by_issueId on issueMoves (ix_issueId_t, ix_issueId_v, created, id)",
        ),
    }],
    indexes: &[
        Index::new(Table::IssueMoves, "by_projectId_and_number", &["projectId", "number"]),
        Index::new(Table::IssueMoves, "by_issueId", &["issueId"]),
    ],
};
