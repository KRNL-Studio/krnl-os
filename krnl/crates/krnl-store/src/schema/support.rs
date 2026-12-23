//! Local to this core. Permissions and visits never travel with synchronised content.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "supportAccess/001-table",
        sql: concat!(
            "create table supportAccess (id text primary key, created real not null, doc text not null) without rowid;",
            key!("supportAccess", "workspaceId"),
            key!("supportAccess", "kind"),
            "create index supportAccess_by_workspaceId on supportAccess (ix_workspaceId_t, ix_workspaceId_v, created, id);",
            "create index supportAccess_by_workspaceId_and_kind on supportAccess (ix_workspaceId_t, ix_workspaceId_v, ix_kind_t, ix_kind_v, created, id);",
        ),
    }],
    indexes: &[
        Index::new(Table::SupportAccess, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::SupportAccess, "by_workspaceId_and_kind", &["workspaceId","kind"]),
    ],
};
