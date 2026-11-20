//! The days the stale-issue digest has run (hub/convex/issueAging.ts, KOB-129): one row a day, with
//! how far its walk through the workspaces has got. TS: schema.ts:808

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "staleDigests/001-table",
        sql: concat!(
            "create table staleDigests (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("staleDigests", "day"),
            "create index staleDigests_by_day on staleDigests (ix_day_t, ix_day_v, created, id)",
        ),
    }],
    indexes: &[Index::new(Table::StaleDigests, "by_day", &["day"])],
};
