//! The liveSessions table, written by liveSessions.ts: an agent's sessions on a device, which an
//! inbox item can be routed to (lib/sessionRoute.ts). Its three indexes are
//! `by_agentId_and_cliSessionId`, `by_agentId_and_handle` and `by_ownerId_and_lastSeenAt`.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "liveSessions/001-table",
        sql: "create table liveSessions (id text primary key, created real not null, doc text not null) without rowid;",
    }, Migration {
        name: "liveSessions/002-indexes",
        sql: concat!(
            key!("liveSessions", "agentId"),
            key!("liveSessions", "cliSessionId"),
            key!("liveSessions", "handle"),
            key!("liveSessions", "ownerId"),
            key!("liveSessions", "lastSeenAt"),
            "create index liveSessions_by_agentId_and_cliSessionId on liveSessions",
            " (ix_agentId_t, ix_agentId_v, ix_cliSessionId_t, ix_cliSessionId_v, created, id);",
            "create index liveSessions_by_agentId_and_handle on liveSessions",
            " (ix_agentId_t, ix_agentId_v, ix_handle_t, ix_handle_v, created, id);",
            "create index liveSessions_by_ownerId_and_lastSeenAt on liveSessions",
            " (ix_ownerId_t, ix_ownerId_v, ix_lastSeenAt_t, ix_lastSeenAt_v, created, id);",
        ),
    }],
    indexes: &[
        Index::new(Table::LiveSessions, "by_agentId_and_cliSessionId", &["agentId", "cliSessionId"]),
        Index::new(Table::LiveSessions, "by_agentId_and_handle", &["agentId", "handle"]),
        Index::new(Table::LiveSessions, "by_ownerId_and_lastSeenAt", &["ownerId", "lastSeenAt"]),
    ],
};
