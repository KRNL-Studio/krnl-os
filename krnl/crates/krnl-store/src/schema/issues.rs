//! The issues module's own migrations (the issues table itself is slice/002's): what knowledge
//! search reads issues by.

use super::{Migration, Schema};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        // TS: hub/convex/schema.ts:666 by_workspaceId and :674 search_title, for knowledge.ts
        // searchCandidates. slice/003 already keeps workspaceId's key columns.
        name: "issues/001-search",
        sql: concat!(
            "create index issues_by_workspaceId on issues (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            search!("issues", "search_title", "title"),
        ),
    }],
    indexes: &[Index::new(Table::Issues, "by_workspaceId", &["workspaceId"])],
};

// TS: hub/convex/schema.ts:674
pub(super) static TITLE: SearchIndex = SearchIndex::new(Table::Issues, "search_title", "title", &["workspaceId"]);
