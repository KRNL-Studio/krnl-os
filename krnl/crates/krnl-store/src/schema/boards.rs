//! Boards, their changes and images. TS: hub/convex/schema.ts:1249-1300.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

const TABLES: &str = concat!(
    key!("notifications", "boardId"),
    "create index notifications_by_boardId on notifications (ix_boardId_t, ix_boardId_v, created, id);\n",
    "create table boards (id text primary key, created real not null, doc text not null) without rowid;\n",
    key!("boards", "workspaceId"),
    key!("boards", "projectId"),
    key!("boards", "archived"),
    key!("boards", "folderId"),
    "create index boards_by_workspaceId on boards (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
    "create index boards_by_workspaceId_and_projectId on boards (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
    "create index boards_by_workspaceId_and_projectId_and_archived on boards (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, ix_archived_t, ix_archived_v, created, id);\n",
    "create index boards_by_folderId on boards (ix_folderId_t, ix_folderId_v, created, id);\n",
    "create table boardOps (id text primary key, created real not null, doc text not null) without rowid;\n",
    key!("boardOps", "boardId"),
    key!("boardOps", "hid"),
    "create index boardOps_by_boardId on boardOps (ix_boardId_t, ix_boardId_v, created, id);\n",
    "create index boardOps_by_boardId_and_hid on boardOps (ix_boardId_t, ix_boardId_v, ix_hid_t, ix_hid_v, created, id);\n",
    "create table boardMedia (id text primary key, created real not null, doc text not null) without rowid;\n",
    key!("boardMedia", "boardId"),
    key!("boardMedia", "name"),
    key!("boardMedia", "storageId"),
    "create index boardMedia_by_boardId_and_name on boardMedia (ix_boardId_t, ix_boardId_v, ix_name_t, ix_name_v, created, id);\n",
    "create index boardMedia_by_storageId on boardMedia (ix_storageId_t, ix_storageId_v, created, id);\n",
);

const ACTIVE: &str = "create index boards_by_workspaceId_and_archived on boards (ix_workspaceId_t, ix_workspaceId_v, ix_archived_t, ix_archived_v, created, id);";

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration { name: "boards/001-tables", sql: TABLES },
        Migration { name: "boards/002-active", sql: ACTIVE },
    ],
    indexes: &[
        Index::new(Table::Notifications, "by_boardId", &["boardId"]),
        Index::new(Table::Boards, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::Boards, "by_workspaceId_and_archived", &["workspaceId", "archived"]),
        Index::new(Table::Boards, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(
            Table::Boards,
            "by_workspaceId_and_projectId_and_archived",
            &["workspaceId", "projectId", "archived"],
        ),
        Index::new(Table::Boards, "by_folderId", &["folderId"]),
        Index::new(Table::BoardOps, "by_boardId", &["boardId"]),
        Index::new(Table::BoardOps, "by_boardId_and_hid", &["boardId", "hid"]),
        Index::new(Table::BoardMedia, "by_boardId_and_name", &["boardId", "name"]),
        Index::new(Table::BoardMedia, "by_storageId", &["storageId"]),
    ],
};
