//! The files a chat message carries (`messageMedia`): one row per file, naming the message, its channel
//! and the stored file. A file is read through its message's channel, and goes with the message. Only
//! the core has it, so its number is the core's own (krnl-core `Table::MessageMedia`).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "messageMedia/001-table",
        sql: concat!(
            "create table messageMedia (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("messageMedia", "messageId"),
            key!("messageMedia", "storageId"),
            "create index messageMedia_by_messageId on messageMedia (ix_messageId_t, ix_messageId_v, created, id);\n",
            "create index messageMedia_by_storageId on messageMedia (ix_storageId_t, ix_storageId_v, created, id);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::MessageMedia, "by_messageId", &["messageId"]),
        Index::new(Table::MessageMedia, "by_storageId", &["storageId"]),
    ],
};
