//! The runRefusals table (schema.ts): one receipt per person and device, however often a run is
//! refused, so a device's owner hears about a refused person at most once a day (lib/runPolicy.ts
//! `notifyRefusal`, its only reader and writer).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "runRefusals/001-table",
        sql: concat!(
            "create table runRefusals (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("runRefusals", "deviceKeyId"),
            key!("runRefusals", "starterId"),
            "create index runRefusals_by_deviceKeyId_and_starterId on runRefusals",
            " (ix_deviceKeyId_t, ix_deviceKeyId_v, ix_starterId_t, ix_starterId_v, created, id)",
        ),
    }],
    indexes: &[Index::new(Table::RunRefusals, "by_deviceKeyId_and_starterId", &["deviceKeyId", "starterId"])],
};
