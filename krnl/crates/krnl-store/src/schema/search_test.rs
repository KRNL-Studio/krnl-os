//! A search index for the store's own tests only, declared as a module declares one. It mirrors
//! messages' `search_body` (hub/convex/schema.ts) with a second filter field, under its own name, so
//! the chat module can declare the real one with its own migration.

use super::{Migration, Schema};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "search_test/001-message-bodies",
        sql: search!("messages", "search_test_body", "body"),
    }],
    indexes: &[] as &[Index],
};

pub(super) static BODY: SearchIndex =
    SearchIndex::new(Table::Messages, "search_test_body", "body", &["workspaceId", "channelId"]);
