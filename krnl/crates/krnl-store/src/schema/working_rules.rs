//! Tables and indexes from hub/convex/schema.ts.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;
pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "workingRules/001-table",
        sql: concat!(
            "create table workingRules (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("workingRules", "workspaceId"),
            key!("workingRules", "projectId"),
            "create index workingRules_by_workspaceId_and_projectId on workingRules (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index workingRules_by_projectId on workingRules (ix_projectId_t, ix_projectId_v, created, id);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::WorkingRules, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::WorkingRules, "by_projectId", &["projectId"]),
    ],
};
