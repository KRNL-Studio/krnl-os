//! This device's sign-in bindings: one person per token, kept on this device and never synced.
//! A binding's creation time is when it was made, so replacing one makes a new row.

use super::{Migration, Schema};

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "deviceSignIns/001-table",
        sql: "create table deviceSignIns (id text primary key, created real not null, doc text not null) without rowid;
              create unique index deviceSignIns_by_tokenIdentifier on deviceSignIns (doc ->> '$.tokenIdentifier');",
    }],
    indexes: &[],
};
