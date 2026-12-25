//! The chat module's own migrations (the messages table itself is slice/002's): what knowledge
//! search reads messages by.

use super::{Migration, Schema};
use crate::search::{scoped_search, search_ranking};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            // TS: hub/convex/schema.ts:590, for knowledge.ts searchCandidates.
            name: "chat/001-search-body",
            sql: search!("messages", "search_body", "body"),
        },
        Migration {
            // TS: hub/convex/schema.ts:561,585.
            name: "chat/002-export-parent-indexes",
            sql: concat!(
                key!("channels", "folderId"),
                key!("messages", "workspaceId"),
                "create index channels_by_folderId on channels (ix_folderId_t, ix_folderId_v, created, id);\n",
                "create index messages_by_workspaceId on messages (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            ),
        },
        Migration {
            name: "chat/003-rank-vectors",
            sql: search_ranking!("messages", "search_body", "body", "workspaceId"),
        },
        Migration {
            name: "chat/004-scoped-postings",
            sql: scoped_search!("messages", "search_body", "body", "workspaceId"),
        },
        Migration {
            name: "chat/005-send-id",
            sql: concat!(
                key!("messages", "sendId"),
                key!("messages", "authorId"),
                key!("messages", "channelId"),
                key!("messages", "parentId"),
                "create index messages_by_send on messages (ix_sendId_t, ix_sendId_v, ix_authorId_t, ix_authorId_v,",
                " ix_channelId_t, ix_channelId_v, ix_parentId_t, ix_parentId_v, created, id);",
            ),
        },
        Migration {
            // All that was said in a channel, in its threads too, by time: what agents read. The older index has the
            // thread before the time, so the newest few were found by reading every message of the channel.
            name: "chat/006-channel-by-time",
            sql: "create index messages_by_channelId on messages (ix_channelId_t, ix_channelId_v, created, id);",
        },
        Migration {
            // A channel's threads by when they were last answered: only the first message of each. threads.rs walks it,
            // with the same expressions.
            name: "chat/007-channel-threads",
            sql: concat!(
                "create index messages_by_answer on messages",
                " (doc ->> '$.channelId', coalesce(doc ->> '$.lastReplyAt', created), id)",
                " where doc ->> '$.replyCount' > 0;",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::Channels, "by_folderId", &["folderId"]),
        Index::new(Table::Messages, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::Messages, "by_channelId", &["channelId"]),
        Index::new(Table::Messages, "by_send", &["sendId", "authorId", "channelId", "parentId"]),
    ],
};

// TS: hub/convex/schema.ts:590
pub(super) static BODY: SearchIndex = SearchIndex::new(Table::Messages, "search_body", "body", &["workspaceId"]);
