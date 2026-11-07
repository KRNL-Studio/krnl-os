//! The agentSessions table (lib/sessions.ts): a conversation an agent keeps across runs, for one
//! audience, and the CLI session that carries it on.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "agentSessions/001-table",
        sql: concat!(
            "create table agentSessions (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("agentSessions", "agentId"),
            key!("agentSessions", "conversation"),
            key!("agentSessions", "audience"),
            "create index agentSessions_by_agentId_and_conversation_and_audience on agentSessions",
            " (ix_agentId_t, ix_agentId_v, ix_conversation_t, ix_conversation_v, ix_audience_t, ix_audience_v, created, id)",
        ),
    }],
    indexes: &[Index::new(
        Table::AgentSessions,
        "by_agentId_and_conversation_and_audience",
        &["agentId", "conversation", "audience"],
    )],
};
