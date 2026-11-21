//! The issues module's own migrations (the issues table itself is slice/002's): what knowledge
//! search reads issues by.

use super::{Migration, Schema};
use crate::search::{scoped_search, search_ranking};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            // TS: hub/convex/schema.ts:666 by_workspaceId and :674 search_title, for knowledge.ts
            // searchCandidates. slice/003 already keeps workspaceId's key columns.
            name: "issues/001-search",
            sql: concat!(
                "create index issues_by_workspaceId on issues (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
                search!("issues", "search_title", "title"),
            ),
        },
        Migration {
            // TS: hub/convex/schema.ts:673,725.
            name: "issues/002-export-parent-indexes",
            sql: concat!(
                key!("issues", "folderId"),
                key!("issueActivity", "issueId"),
                "create index issues_by_folderId on issues (ix_folderId_t, ix_folderId_v, created, id);\n",
                "create index issueActivity_by_issueId on issueActivity (ix_issueId_t, ix_issueId_v, created, id);\n",
            ),
        },
        Migration {
            name: "issues/003-rank-vectors",
            sql: search_ranking!("issues", "search_title", "title", "workspaceId"),
        },
        Migration {
            name: "issues/004-scoped-postings",
            sql: scoped_search!("issues", "search_title", "title", "workspaceId"),
        },
    ],
    indexes: &[
        Index::new(Table::Issues, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::Issues, "by_folderId", &["folderId"]),
        Index::new(Table::IssueActivity, "by_issueId", &["issueId"]),
    ],
};

// TS: hub/convex/schema.ts:674
pub(super) static TITLE: SearchIndex = SearchIndex::new(Table::Issues, "search_title", "title", &["workspaceId"]);
