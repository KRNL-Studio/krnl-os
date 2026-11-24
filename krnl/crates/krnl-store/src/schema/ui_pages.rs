//! The Intelligent UI's tables (docs/VISION-AND-ARCHITECTURE.md, Phase 2): a Knowledge App Page (`uiPages`),
//! a versioned Tier 1 layout spec bound to databases by their stable ids, and a sandboxed Tier 2 widget
//! (`uiWidgets`), a versioned HTML bundle with the manifest of what it may read and do. Only the core has
//! them, so their numbers are the core's own (krnl-core `Table::UiPages`, `Table::UiWidgets`).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "uiPages/001-tables",
        sql: concat!(
            "create table uiPages (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("uiPages", "workspaceId"),
            key!("uiPages", "projectId"),
            key!("uiPages", "folderId"),
            key!("uiPages", "slug"),
            key!("uiPages", "embeddedInDocId"),
            "create index uiPages_by_workspaceId on uiPages (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index uiPages_by_workspaceId_and_projectId on uiPages",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index uiPages_by_workspaceId_and_slug on uiPages",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_slug_t, ix_slug_v, created, id);\n",
            "create index uiPages_by_folderId on uiPages (ix_folderId_t, ix_folderId_v, created, id);\n",
            "create index uiPages_by_embeddedInDocId on uiPages (ix_embeddedInDocId_t, ix_embeddedInDocId_v, created, id);\n",
            "create table uiWidgets (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("uiWidgets", "workspaceId"),
            key!("uiWidgets", "projectId"),
            key!("uiWidgets", "slug"),
            key!("uiWidgets", "folderId"),
            "create index uiWidgets_by_workspaceId on uiWidgets (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index uiWidgets_by_workspaceId_and_projectId on uiWidgets",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index uiWidgets_by_workspaceId_and_slug on uiWidgets",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_slug_t, ix_slug_v, created, id);\n",
            "create index uiWidgets_by_folderId on uiWidgets (ix_folderId_t, ix_folderId_v, created, id);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::UiPages, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::UiPages, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::UiPages, "by_workspaceId_and_slug", &["workspaceId", "slug"]),
        Index::new(Table::UiPages, "by_folderId", &["folderId"]),
        Index::new(Table::UiPages, "by_embeddedInDocId", &["embeddedInDocId"]),
        Index::new(Table::UiWidgets, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::UiWidgets, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::UiWidgets, "by_workspaceId_and_slug", &["workspaceId", "slug"]),
        Index::new(Table::UiWidgets, "by_folderId", &["folderId"]),
    ],
};
