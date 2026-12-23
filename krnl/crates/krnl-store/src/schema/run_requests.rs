//! Immutable requests awaiting a person's decision: a run on their device, or a call their AI may not
//! make without being asked. These stay on this home.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "runRequests/001-table",
        sql: concat!(
            "create table runRequests (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("runRequests", "workspaceId"),
            key!("runRequests", "deviceKeyId"),
            key!("runRequests", "ownerId"),
            key!("runRequests", "askerId"),
            key!("runRequests", "agentId"),
            key!("runRequests", "channelId"),
            key!("runRequests", "threadId"),
            key!("runRequests", "messageId"),
            key!("runRequests", "issueId"),
            key!("runRequests", "projectId"),
            "create index runRequests_by_workspaceId on runRequests (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index runRequests_by_deviceKeyId on runRequests (ix_deviceKeyId_t, ix_deviceKeyId_v, created, id);\n",
            "create index runRequests_by_ownerId on runRequests (ix_ownerId_t, ix_ownerId_v, created, id);\n",
            "create index runRequests_by_askerId on runRequests (ix_askerId_t, ix_askerId_v, created, id);\n",
            "create index runRequests_by_agentId on runRequests (ix_agentId_t, ix_agentId_v, created, id);\n",
            "create index runRequests_by_channelId on runRequests (ix_channelId_t, ix_channelId_v, created, id);\n",
            "create index runRequests_by_threadId on runRequests (ix_threadId_t, ix_threadId_v, created, id);\n",
            "create index runRequests_by_messageId on runRequests (ix_messageId_t, ix_messageId_v, created, id);\n",
            "create index runRequests_by_issueId on runRequests (ix_issueId_t, ix_issueId_v, created, id);\n",
            "create index runRequests_by_projectId on runRequests (ix_projectId_t, ix_projectId_v, created, id);\n",
        ),
    }, Migration {
        name: "runRequests/002-connection",
        sql: concat!(
            key!("runRequests", "connectionId"),
            "create index runRequests_by_connectionId on runRequests (ix_connectionId_t, ix_connectionId_v, created, id);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::RunRequests, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::RunRequests, "by_deviceKeyId", &["deviceKeyId"]),
        Index::new(Table::RunRequests, "by_ownerId", &["ownerId"]),
        Index::new(Table::RunRequests, "by_askerId", &["askerId"]),
        Index::new(Table::RunRequests, "by_agentId", &["agentId"]),
        Index::new(Table::RunRequests, "by_channelId", &["channelId"]),
        Index::new(Table::RunRequests, "by_threadId", &["threadId"]),
        Index::new(Table::RunRequests, "by_messageId", &["messageId"]),
        Index::new(Table::RunRequests, "by_issueId", &["issueId"]),
        Index::new(Table::RunRequests, "by_projectId", &["projectId"]),
        Index::new(Table::RunRequests, "by_connectionId", &["connectionId"]),
    ],
};
