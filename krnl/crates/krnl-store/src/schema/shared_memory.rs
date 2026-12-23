//! What every AI a person uses shares: their About me page, and the ranges a brief reads. A brief starts
//! every session, so each of its sections is a short walk from the newest row of one person or project.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "shared_memory/001-about-me",
            sql: concat!(
                "create table aboutPages (id text primary key, created real not null, doc text not null) without rowid;\n",
                key!("aboutPages", "userId"),
                "create index aboutPages_by_userId on aboutPages (ix_userId_t, ix_userId_v, created, id);\n",
                "create table aboutChanges (id text primary key, created real not null, doc text not null) without rowid;\n",
                key!("aboutChanges", "userId"),
                key!("aboutChanges", "state"),
                "create index aboutChanges_by_userId on aboutChanges (ix_userId_t, ix_userId_v, created, id);\n",
                "create index aboutChanges_by_userId_and_state on aboutChanges",
                " (ix_userId_t, ix_userId_v, ix_state_t, ix_state_v, created, id);\n",
            ),
        },
        Migration {
            // The two activity indexes of handoffs/001 found one person's edits by reading everyone's. The
            // indexes by editor replace them.
            name: "shared_memory/002-brief-indexes",
            sql: concat!(
                key!("docs", "docType"),
                key!("docs", "updatedBy"),
                key!("boards", "updatedBy"),
                key!("issueActivity", "authorId"),
                "create index docs_by_workspaceId_and_docType_and_projectId on docs",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_docType_t, ix_docType_v, ix_projectId_t, ix_projectId_v, created, id);\n",
                "create index docs_by_updatedBy_and_updatedAt on docs",
                " (ix_updatedBy_t, ix_updatedBy_v, ix_updatedAt_t, ix_updatedAt_v, created, id);\n",
                "create index boards_by_updatedBy_and_updatedAt on boards",
                " (ix_updatedBy_t, ix_updatedBy_v, ix_updatedAt_t, ix_updatedAt_v, created, id);\n",
                "create index issueActivity_by_authorId on issueActivity (ix_authorId_t, ix_authorId_v, created, id);\n",
                "create index messages_by_authorId on messages (ix_authorId_t, ix_authorId_v, created, id);\n",
                "create index issues_by_assigneeId_and_status on issues",
                " (ix_assigneeId_t, ix_assigneeId_v, ix_status_t, ix_status_v, created, id);\n",
                "create index issues_by_assigneeId_and_projectId_and_status on issues",
                " (ix_assigneeId_t, ix_assigneeId_v, ix_projectId_t, ix_projectId_v, ix_status_t, ix_status_v, created, id);\n",
                "drop index docs_by_workspaceId_and_updatedAt;\n",
                "drop index boards_by_workspaceId_and_updatedAt;\n",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::AboutPages, "by_userId", &["userId"]),
        Index::new(Table::AboutChanges, "by_userId", &["userId"]),
        Index::new(Table::AboutChanges, "by_userId_and_state", &["userId", "state"]),
        Index::new(
            Table::Docs,
            "by_workspaceId_and_docType_and_projectId",
            &["workspaceId", "docType", "projectId"],
        ),
        Index::new(Table::Docs, "by_updatedBy_and_updatedAt", &["updatedBy", "updatedAt"]),
        Index::new(Table::Boards, "by_updatedBy_and_updatedAt", &["updatedBy", "updatedAt"]),
        Index::new(Table::IssueActivity, "by_authorId", &["authorId"]),
        Index::new(Table::Messages, "by_authorId", &["authorId"]),
        Index::new(Table::Issues, "by_assigneeId_and_status", &["assigneeId", "status"]),
        Index::new(
            Table::Issues,
            "by_assigneeId_and_projectId_and_status",
            &["assigneeId", "projectId", "status"],
        ),
    ],
};
