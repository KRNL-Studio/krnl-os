//! Tables and indexes from hub/convex/schema.ts.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;
pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "reviews/001-table",
        sql: concat!(
            "create table reviews (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("reviews", "issueId"),
            key!("reviews", "round"),
            "create index reviews_by_issueId_and_round on reviews (ix_issueId_t, ix_issueId_v, ix_round_t, ix_round_v, created, id);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::Reviews, "by_issueId_and_round", &["issueId", "round"]),
    ],
};
