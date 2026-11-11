//! Comments on a board's cards, and the inbox items that quote them. TS: hub/convex/schema.ts:1278-1291
//! and :1600.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

const TABLES: &str = concat!(
    key!("notifications", "boardCommentId"),
    "create index notifications_by_boardCommentId on notifications (ix_boardCommentId_t, ix_boardCommentId_v, created, id);\n",
    "create table boardComments (id text primary key, created real not null, doc text not null) without rowid;\n",
    key!("boardComments", "boardId"),
    key!("boardComments", "threadId"),
    "create index boardComments_by_boardId on boardComments (ix_boardId_t, ix_boardId_v, created, id);\n",
    "create index boardComments_by_threadId on boardComments (ix_threadId_t, ix_threadId_v, created, id);\n",
);

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration { name: "boardComments/001-tables", sql: TABLES }],
    indexes: &[
        Index::new(Table::Notifications, "by_boardCommentId", &["boardCommentId"]),
        Index::new(Table::BoardComments, "by_boardId", &["boardId"]),
        Index::new(Table::BoardComments, "by_threadId", &["threadId"]),
    ],
};
