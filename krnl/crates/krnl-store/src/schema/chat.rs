//! The chat module's own migrations (the messages table itself is slice/002's): what knowledge
//! search reads messages by.

use super::{Migration, Schema};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        // TS: hub/convex/schema.ts:590, for knowledge.ts searchCandidates.
        name: "chat/001-search-body",
        sql: search!("messages", "search_body", "body"),
    }],
    indexes: &[] as &[Index],
};

// TS: hub/convex/schema.ts:590
pub(super) static BODY: SearchIndex = SearchIndex::new(Table::Messages, "search_body", "body", &["workspaceId"]);
