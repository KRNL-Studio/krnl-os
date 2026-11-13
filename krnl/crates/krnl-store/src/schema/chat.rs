//! The chat module's own migrations (the messages table itself is slice/002's): what knowledge
//! search reads messages by.

use super::{Migration, Schema};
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
            // TS: hub/convex/schema.ts:561,585,588.
            name: "chat/002-export-parent-indexes",
            sql: concat!(
                key!("channels", "folderId"),
                key!("messages", "workspaceId"),
                key!("messages", "channelId"),
                "create index channels_by_folderId on channels (ix_folderId_t, ix_folderId_v, created, id);\n",
                "create index messages_by_workspaceId on messages (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
                "create index messages_by_channelId on messages (ix_channelId_t, ix_channelId_v, created, id);\n",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::Channels, "by_folderId", &["folderId"]),
        Index::new(Table::Messages, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::Messages, "by_channelId", &["channelId"]),
    ],
};

// TS: hub/convex/schema.ts:590
pub(super) static BODY: SearchIndex = SearchIndex::new(Table::Messages, "search_body", "body", &["workspaceId"]);
