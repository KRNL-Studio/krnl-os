//! The dedupe keys `post` has seen (docs/VISION-AND-ARCHITECTURE.md, Phase 3): one row per workspace and
//! key, `{ workspaceId, key, messageId, createdAt }`, naming the message that key made. A connector that
//! retries an alert with the same `dedupe_key` is answered with that message, `deduped: true`, and nothing
//! is posted again. The unique index makes a second row for one workspace and key impossible, whatever
//! writes it. Only the core has it, so its number is the core's own (krnl-core `Table::AlertKeys`).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "alertKeys/001-table",
        sql: concat!(
            "create table alertKeys (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("alertKeys", "workspaceId"),
            key!("alertKeys", "key"),
            "create index alertKeys_by_workspaceId on alertKeys (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index alertKeys_by_workspaceId_and_key on alertKeys",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_key_t, ix_key_v, created, id);\n",
            // Not walked: only there so a second row for one workspace and key cannot be written.
            "create unique index alertKeys_unique_workspaceId_and_key on alertKeys",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_key_t, ix_key_v);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::AlertKeys, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::AlertKeys, "by_workspaceId_and_key", &["workspaceId", "key"]),
    ],
};
