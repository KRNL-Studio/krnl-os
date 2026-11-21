//! History (hub/convex/history.ts and historyWeb.ts): a person's own transcripts, their messages, the
//! decisions and open work found in them, and the slim row the map draws for each. Private to the
//! `userId` each row names. The tables, the indexes the functions walk, and the text search indexes
//! (`search_text`, `search_labels`, `search_items`).

use super::{Migration, Schema};
use crate::search::{scoped_search, search_ranking};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "history/001-tables",
        sql: concat!(
            "create table historyItems (id text primary key, created real not null, doc text not null) without rowid;\n",
            "create table historyMessages (id text primary key, created real not null, doc text not null) without rowid;\n",
            "create table historyNodes (id text primary key, created real not null, doc text not null) without rowid;\n",
            "create table historySessions (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("historySessions", "userId"),
            key!("historySessions", "source"),
            key!("historySessions", "sourceId"),
            key!("historySessions", "endedAt"),
            key!("historySessions", "parent"),
            key!("historySessions", "project"),
            key!("historyNodes", "sessionId"),
            key!("historyNodes", "userId"),
            key!("historyNodes", "endedAt"),
            key!("historyMessages", "sessionId"),
            key!("historyMessages", "seq"),
            key!("historyItems", "sessionId"),
            key!("historyItems", "userId"),
            key!("historyItems", "project"),
            key!("historyItems", "at"),
            "create index historySessions_by_userId_and_source_and_sourceId on historySessions",
            " (ix_userId_t, ix_userId_v, ix_source_t, ix_source_v, ix_sourceId_t, ix_sourceId_v, created, id);\n",
            "create index historySessions_by_userId_and_endedAt on historySessions",
            " (ix_userId_t, ix_userId_v, ix_endedAt_t, ix_endedAt_v, created, id);\n",
            "create index historySessions_by_userId_and_parent on historySessions",
            " (ix_userId_t, ix_userId_v, ix_parent_t, ix_parent_v, created, id);\n",
            "create index historySessions_by_userId_and_project_and_endedAt on historySessions",
            " (ix_userId_t, ix_userId_v, ix_project_t, ix_project_v, ix_endedAt_t, ix_endedAt_v, created, id);\n",
            "create index historyNodes_by_sessionId on historyNodes (ix_sessionId_t, ix_sessionId_v, created, id);\n",
            "create index historyNodes_by_userId_and_endedAt on historyNodes",
            " (ix_userId_t, ix_userId_v, ix_endedAt_t, ix_endedAt_v, created, id);\n",
            "create index historyMessages_by_sessionId_and_seq on historyMessages",
            " (ix_sessionId_t, ix_sessionId_v, ix_seq_t, ix_seq_v, created, id);\n",
            "create index historyItems_by_sessionId on historyItems (ix_sessionId_t, ix_sessionId_v, created, id);\n",
            "create index historyItems_by_userId_and_project_and_at on historyItems",
            " (ix_userId_t, ix_userId_v, ix_project_t, ix_project_v, ix_at_t, ix_at_v, created, id)",
        ),
    },
    // TS: hub/convex/schema.ts:1672
    Migration {
        name: "history/002-search-text",
        sql: search!("historyMessages", "search_text", "text"),
    },
    // TS: hub/convex/schema.ts:1634
    Migration {
        name: "history/003-search-labels",
        sql: search!("historySessions", "search_labels", "searchText"),
    },
    // TS: hub/convex/schema.ts:1690
    Migration {
        name: "history/004-search-items",
        sql: search!("historyItems", "search_items", "text"),
    }, Migration {
        name: "history/005-rank-vectors",
        sql: concat!(
            search_ranking!("historyMessages", "search_text", "text", "userId", "project", "source"),
            search_ranking!("historySessions", "search_labels", "searchText", "userId", "project", "kind", "outcome", "topic"),
            search_ranking!("historyItems", "search_items", "text", "userId", "type", "project"),
        ),
    },
        Migration {
            name: "history/006-scoped-postings",
            sql: concat!(
            scoped_search!("historyMessages", "search_text", "text", "userId"),
            scoped_search!("historySessions", "search_labels", "searchText", "userId"),
            scoped_search!("historyItems", "search_items", "text", "userId"),
        ),
        },
    ],
    indexes: &[
        Index::new(Table::HistorySessions, "by_userId_and_source_and_sourceId", &["userId", "source", "sourceId"]),
        Index::new(Table::HistorySessions, "by_userId_and_endedAt", &["userId", "endedAt"]),
        Index::new(Table::HistorySessions, "by_userId_and_parent", &["userId", "parent"]),
        Index::new(Table::HistorySessions, "by_userId_and_project_and_endedAt", &["userId", "project", "endedAt"]),
        Index::new(Table::HistoryNodes, "by_sessionId", &["sessionId"]),
        Index::new(Table::HistoryNodes, "by_userId_and_endedAt", &["userId", "endedAt"]),
        Index::new(Table::HistoryMessages, "by_sessionId_and_seq", &["sessionId", "seq"]),
        Index::new(Table::HistoryItems, "by_sessionId", &["sessionId"]),
        Index::new(Table::HistoryItems, "by_userId_and_project_and_at", &["userId", "project", "at"]),
    ],
};

// TS: hub/convex/schema.ts:1672
pub(super) static TEXT: SearchIndex =
    SearchIndex::new(Table::HistoryMessages, "search_text", "text", &["userId", "project", "source"]);

// TS: hub/convex/schema.ts:1634
pub(super) static LABELS: SearchIndex = SearchIndex::new(
    Table::HistorySessions,
    "search_labels",
    "searchText",
    &["userId", "project", "kind", "outcome", "topic"],
);

// TS: hub/convex/schema.ts:1690
pub(super) static ITEMS: SearchIndex =
    SearchIndex::new(Table::HistoryItems, "search_items", "text", &["userId", "type", "project"]);
