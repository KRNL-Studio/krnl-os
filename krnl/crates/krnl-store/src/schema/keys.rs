//! Connecting a device (keys.ts): the one-time codes a device trades for its key, kept as hashes.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "keys/001-pairings",
            sql: concat!(
            "create table pairings (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("pairings", "codeHash"),
            key!("pairings", "keyId"),
            key!("pairings", "workspaceId"),
            "create index pairings_by_codeHash on pairings (ix_codeHash_t, ix_codeHash_v, created, id);\n",
            "create index pairings_by_keyId on pairings (ix_keyId_t, ix_keyId_v, created, id);\n",
            "create index pairings_by_workspaceId on pairings (ix_workspaceId_t, ix_workspaceId_v, created, id)",
        ),
        },
        Migration {
            name: "keys/002-pairing-limits",
            sql: "create table pairing_limits (
                  name text not null, caller text not null, value real not null,
                  ts real not null, full_at real not null, primary key (name, caller)
              ) without rowid;
              create index pairing_limits_by_full_at on pairing_limits (full_at);",
        },
    ],
    indexes: &[
        Index::new(Table::Pairings, "by_codeHash", &["codeHash"]),
        // A device key's pairing says which device it is, for what names it may make (agentApi.ts).
        Index::new(Table::Pairings, "by_keyId", &["keyId"]),
        // The pairings of one workspace, for deleting it (lib/purge.ts).
        Index::new(Table::Pairings, "by_workspaceId", &["workspaceId"]),
    ],
};
