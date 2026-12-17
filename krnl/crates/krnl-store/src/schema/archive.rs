//! Project archives seek straight to archived pages and channels. Boards already have this index.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "archive/001-project-archives",
        sql: concat!(
            key!("docs", "archived"),
            "create index docs_by_workspaceId_and_projectId_and_archived on docs",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, ix_archived_t, ix_archived_v, created, id);\n",
            key!("channels", "archivedAt"),
            "create index channels_by_workspaceId_and_projectId_and_archivedAt on channels",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, ix_archivedAt_t, ix_archivedAt_v, created, id);",
        ),
    }, Migration {
        name: "archive/002-pages-by-parent",
        sql: concat!(
            "create index docs_by_workspaceId_and_projectId_and_archived_and_parentId on docs",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, ix_archived_t, ix_archived_v,",
            " ix_parentId_t, ix_parentId_v, created, id);",
        ),
    }],
    indexes: &[
        Index::new(Table::Docs, "by_workspaceId_and_projectId_and_archived", &["workspaceId", "projectId", "archived"]),
        Index::new(Table::Docs, "by_workspaceId_and_projectId_and_archived_and_parentId", &["workspaceId", "projectId", "archived", "parentId"]),
        Index::new(Table::Channels, "by_workspaceId_and_projectId_and_archivedAt", &["workspaceId", "projectId", "archivedAt"]),
    ],
};
