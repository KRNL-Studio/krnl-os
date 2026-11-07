//! Stored files (hub/server/files.ts, blobs.ts). A `_storage` document holds a file's metadata, as
//! today's engine keeps it. Its bytes are rows of `fileChunks`, at most 1 MiB each, inside this
//! encrypted database, where today's Postgres driver keeps them in its `files` table. Upload links are
//! single use: each claims its nonce in `fileUploadNonces`.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "storage/001-files",
        sql: concat!(
            "create table _storage (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("_storage", "workspaceId"),
            "create index _storage_by_workspaceId on _storage (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create table fileChunks (id text not null, n integer not null, bytes blob not null,",
            " primary key (id, n)) without rowid;\n",
            "create table fileUploadNonces (nonce text primary key, created real not null) without rowid;",
        ),
    }],
    indexes: &[Index::new(Table::Storage, "by_workspaceId", &["workspaceId"])],
};
