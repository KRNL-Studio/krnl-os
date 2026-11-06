//! Saved views of a project's issues (hub/convex/issueViews.ts, KOB-20): the index each function
//! walks, one person's views in one project.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "issueViews/001-project-and-member",
        sql: concat!(
            key!("issueViews", "projectId"),
            key!("issueViews", "memberId"),
            "create index issueViews_by_projectId_and_memberId on issueViews",
            " (ix_projectId_t, ix_projectId_v, ix_memberId_t, ix_memberId_v, created, id)",
        ),
    }],
    indexes: &[Index::new(Table::IssueViews, "by_projectId_and_memberId", &["projectId", "memberId"])],
};
