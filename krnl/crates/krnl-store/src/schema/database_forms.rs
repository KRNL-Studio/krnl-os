//! The database forms module's table (hub/convex/schema.ts:181-198): a database's public forms, each with the
//! member its answers are made by and, once a person publishes it, the hash of its link's token. The table
//! number is the hub's (hub/server/engine/registry.ts:71).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "database_forms/001-tables",
        sql: concat!(
            "create table databaseForms (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseForms", "databaseId"),
            key!("databaseForms", "tokenHash"),
            "create index databaseForms_by_databaseId on databaseForms (ix_databaseId_t, ix_databaseId_v, created, id);\n",
            "create index databaseForms_by_tokenHash on databaseForms (ix_tokenHash_t, ix_tokenHash_v, created, id)",
        ),
    }, Migration {
        name: "database_forms/002-durable-form-limits",
        // Private per-profile state, outside domain rows and their change log.
        sql: "create table databaseFormLimits (
            name text not null,
            key text not null,
            value real not null,
            ts real not null,
            primary key (name, key)
        ) without rowid",
    }],
    indexes: &[
        Index::new(Table::DatabaseForms, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseForms, "by_tokenHash", &["tokenHash"]),
    ],
};
