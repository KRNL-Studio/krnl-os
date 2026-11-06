//! The access model's tables and indexes (lib/access.ts, lib/runPolicy.ts): agent keys, and the
//! runs that hold a device to the people who started them.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "access/001-api-keys",
            sql: "create table apiKeys (id text primary key, created real not null, doc text not null) without rowid;",
        },
        Migration {
            name: "access/002-held-runs",
            sql: concat!(
                key!("runs", "heldOn"),
                key!("runs", "foreignHold"),
                key!("runs", "starterId"),
                key!("runs", "deviceKeyId"),
                key!("runs", "status"),
                "create index runs_by_heldOn_and_foreignHold on runs",
                " (ix_heldOn_t, ix_heldOn_v, ix_foreignHold_t, ix_foreignHold_v, created, id);\n",
                "create index runs_by_heldOn_and_starterId on runs",
                " (ix_heldOn_t, ix_heldOn_v, ix_starterId_t, ix_starterId_v, created, id);\n",
                "create index runs_by_deviceKeyId_and_status_and_starterId on runs",
                " (ix_deviceKeyId_t, ix_deviceKeyId_v, ix_status_t, ix_status_v, ix_starterId_t, ix_starterId_v, created, id)",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::Runs, "by_heldOn_and_foreignHold", &["heldOn", "foreignHold"]),
        Index::new(Table::Runs, "by_heldOn_and_starterId", &["heldOn", "starterId"]),
        Index::new(Table::Runs, "by_deviceKeyId_and_status_and_starterId", &["deviceKeyId", "status", "starterId"]),
    ],
    search_indexes: &[],
};
