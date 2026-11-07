//! The OAuth connections' tables (hub/convex/mcpOAuth.ts). mcpTokens' other indexes (by_family,
//! by_grantId) and mcpGrants' indexes (by_userId, by_workspaceId, by_clientId) come in a later
//! migration of this module when the functions that read them are ported.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "mcpOAuth/001-tables",
        sql: concat!(
            "create table mcpGrants (id text primary key, created real not null, doc text not null) without rowid;\n",
            "create table mcpTokens (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("mcpTokens", "tokenHash"),
            "create index mcpTokens_by_tokenHash on mcpTokens (ix_tokenHash_t, ix_tokenHash_v, created, id)",
        ),
    }],
    indexes: &[Index::new(Table::McpTokens, "by_tokenHash", &["tokenHash"])],
};
