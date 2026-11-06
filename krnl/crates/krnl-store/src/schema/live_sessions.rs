//! The liveSessions table (liveSessions.ts): an agent's sessions on a device, which an inbox item
//! can be routed to (lib/sessionRoute.ts). Its readers so far fetch a session by id, so it has no
//! indexes yet. The writers (liveSessions.ts and the agentApi check-in) add the indexes schema.ts
//! declares, `by_agentId_and_cliSessionId`, `by_agentId_and_handle` and `by_ownerId_and_lastSeenAt`,
//! in a migration of their own when they are ported.

use super::{Migration, Schema};

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "liveSessions/001-table",
        sql: "create table liveSessions (id text primary key, created real not null, doc text not null) without rowid;",
    }],
    indexes: &[],
};
