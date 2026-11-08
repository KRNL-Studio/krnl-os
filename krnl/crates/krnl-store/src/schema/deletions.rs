//! The log of what was deleted for good (schema.ts `deletions`): which kind of thing, which, who asked,
//! when, how much went, and the job removing the next batch while one is due. lib/purge.ts writes it
//! (krnl-api's purge.rs).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "deletions/001-table",
        sql: concat!(
            "create table deletions (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("deletions", "workspaceId"),
            "create index deletions_by_workspaceId on deletions (ix_workspaceId_t, ix_workspaceId_v, created, id)",
        ),
    }],
    indexes: &[Index::new(Table::Deletions, "by_workspaceId", &["workspaceId"])],
};
