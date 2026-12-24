//! A search index for the store's own tests only, declared as a module declares one. It mirrors
//! messages' `search_body` (hub/convex/schema.ts) with a second filter field, under its own name, so
//! the chat module can declare the real one with its own migration.

use super::{Migration, Schema};
use crate::search::{scoped_search, search_ranking};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration { name: "search_test/001-message-bodies", sql: search!("messages", "search_test_body", "body") },
        Migration {
            name: "search_test/002-rank-vectors",
            sql: search_ranking!("messages", "search_test_body", "body", "workspaceId", "channelId"),
        },
        Migration {
            name: "search_test/003-scoped-postings",
            sql: scoped_search!("messages", "search_test_body", "body", "workspaceId"),
        },
        Migration {
            name: "search_test/004-words",
            sql: concat!(
                search!("messages", "search_test_words", "body"),
                search_ranking!("messages", "search_test_words", "body", "workspaceId", "channelId"),
                scoped_search!("messages", "search_test_words", "body", "workspaceId"),
            ),
        },
    ],
    indexes: &[] as &[Index],
};

pub(super) static BODY: SearchIndex =
    SearchIndex::new(Table::Messages, "search_test_body", "body", &["workspaceId", "channelId"]);

/// The same words, kept as counts (search/words.rs).
pub(super) static WORDS: SearchIndex =
    SearchIndex::new(Table::Messages, "search_test_words", "body", &["workspaceId", "channelId"]);
