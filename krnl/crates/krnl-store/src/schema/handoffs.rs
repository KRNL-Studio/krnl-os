//! Private notes for one person's connections. Claims belong to grants on this core.
//! `shared_memory` replaced the two activity indexes made here.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "handoffs/001-table",
        sql: concat!(
            "create table handoffs (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("handoffs", "memberId"),
            key!("handoffs", "userId"),
            "create index handoffs_by_userId on handoffs (ix_userId_t, ix_userId_v, created, id);\n",
            key!("handoffs", "projectId"),
            "create index handoffs_by_memberId on handoffs (ix_memberId_t, ix_memberId_v, created, id);\n",
            "create index handoffs_by_projectId on handoffs (ix_projectId_t, ix_projectId_v, created, id);\n",
            key!("docs", "updatedAt"),
            key!("boards", "updatedAt"),
            "create index docs_by_workspaceId_and_updatedAt on docs (ix_workspaceId_t, ix_workspaceId_v, ix_updatedAt_t, ix_updatedAt_v, created, id);\n",
            "create index boards_by_workspaceId_and_updatedAt on boards (ix_workspaceId_t, ix_workspaceId_v, ix_updatedAt_t, ix_updatedAt_v, created, id);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::Handoffs, "by_memberId", &["memberId"]),
        Index::new(Table::Handoffs, "by_userId", &["userId"]),
        Index::new(Table::Handoffs, "by_projectId", &["projectId"]),
    ],
};
