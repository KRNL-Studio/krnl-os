//! The errors the app reports about itself (hub/convex/clientErrors.ts, KOB-39): one row per kind of
//! error with how often it happened, and the days the daily digest has run.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "clientErrors/001-tables",
        sql: concat!(
            "create table clientErrors (id text primary key, created real not null, doc text not null) without rowid;\n",
            "create table errorDigests (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("clientErrors", "fingerprint"),
            key!("clientErrors", "lastSeen"),
            key!("clientErrors", "told"),
            key!("clientErrors", "workspaceId"),
            key!("errorDigests", "day"),
            "create index clientErrors_by_fingerprint on clientErrors",
            " (ix_fingerprint_t, ix_fingerprint_v, created, id);\n",
            "create index clientErrors_by_lastSeen on clientErrors (ix_lastSeen_t, ix_lastSeen_v, created, id);\n",
            "create index clientErrors_by_told_and_lastSeen on clientErrors",
            " (ix_told_t, ix_told_v, ix_lastSeen_t, ix_lastSeen_v, created, id);\n",
            "create index clientErrors_by_workspaceId on clientErrors",
            " (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index errorDigests_by_day on errorDigests (ix_day_t, ix_day_v, created, id)",
        ),
    }],
    indexes: &[
        Index::new(Table::ClientErrors, "by_fingerprint", &["fingerprint"]),
        Index::new(Table::ClientErrors, "by_lastSeen", &["lastSeen"]),
        Index::new(Table::ClientErrors, "by_told_and_lastSeen", &["told", "lastSeen"]),
        Index::new(Table::ClientErrors, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::ErrorDigests, "by_day", &["day"]),
    ],
};
