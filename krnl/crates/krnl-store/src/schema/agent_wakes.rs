//! A cloud agent's doorbell (krnl-api `agent_wakes.rs`): one row per agent,
//! `{ workspaceId, memberId, url, secret, setBy, createdAt, updatedAt, ... }`, naming where KRNL OS sends a
//! signed call when the agent is mentioned or given an issue and nothing here can start it. `secret` is
//! sealed with this device's key, so the row is no use on another device. Only the core has it, so its
//! number is the core's own (krnl-core `Table::AgentWakes`), and its rows stay on their device
//! (`Table::is_local`): never in a sync journal.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "agentWakes/001-table",
        sql: concat!(
            "create table agentWakes (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("agentWakes", "workspaceId"),
            key!("agentWakes", "memberId"),
            "create index agentWakes_by_workspaceId on agentWakes (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index agentWakes_by_memberId on agentWakes (ix_memberId_t, ix_memberId_v, created, id);\n",
            // Not walked: only there so an agent cannot have two doorbells, whatever writes them.
            "create unique index agentWakes_unique_memberId on agentWakes (ix_memberId_t, ix_memberId_v);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::AgentWakes, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::AgentWakes, "by_memberId", &["memberId"]),
    ],
};
