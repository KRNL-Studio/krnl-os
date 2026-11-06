//! Room codes (hub/convex/rooms.ts): the codes that let someone into a workspace or one of its
//! projects, with the indexes hub/convex/schema.ts declares for them.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "rooms/001-room-codes",
        sql: concat!(
            "create table roomCodes (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("roomCodes", "code"),
            key!("roomCodes", "workspaceId"),
            key!("roomCodes", "projectId"),
            "create index roomCodes_by_code on roomCodes (ix_code_t, ix_code_v, created, id);\n",
            "create index roomCodes_by_workspaceId on roomCodes (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index roomCodes_by_workspaceId_and_projectId on roomCodes",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id)",
        ),
    }],
    indexes: &[
        Index::new(Table::RoomCodes, "by_code", &["code"]),
        Index::new(Table::RoomCodes, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::RoomCodes, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
    ],
};
