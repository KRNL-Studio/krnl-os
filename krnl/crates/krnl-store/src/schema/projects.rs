//! The projects module's tables and indexes (lib/projectKeys.ts): the keys projects used to have.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "projects/001-retired-keys",
            sql: concat!(
            "create table retiredKeys (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("retiredKeys", "workspaceId"),
            key!("retiredKeys", "projectId"),
            key!("retiredKeys", "key"),
            "create index retiredKeys_by_workspaceId_and_key on retiredKeys",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_key_t, ix_key_v, created, id);\n",
            "create index retiredKeys_by_projectId_and_key on retiredKeys",
            " (ix_projectId_t, ix_projectId_v, ix_key_t, ix_key_v, created, id)",
        ),
        },
        Migration {
            // TS: hub/convex/schema.ts:463.
            name: "projects/002-export-parent-index",
            sql: concat!(
                key!("projects", "workspaceId"),
                key!("projects", "order"),
                "create index projects_by_workspaceId_and_order on projects",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_order_t, ix_order_v, created, id);\n",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::RetiredKeys, "by_workspaceId_and_key", &["workspaceId", "key"]),
        Index::new(Table::RetiredKeys, "by_projectId_and_key", &["projectId", "key"]),
        Index::new(Table::Projects, "by_workspaceId_and_order", &["workspaceId", "order"]),
    ],
};
