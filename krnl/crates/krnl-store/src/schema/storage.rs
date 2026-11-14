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
    }, Migration {
        name: "storage/002-document-uploads",
        sql: concat!(
            "create table fileUploads (id text primary key, key_hash text not null, owner_hash text not null,",
            " doc_id text not null, member_id text not null, workspace_id text not null, name text not null,",
            " content_type text not null, size integer not null, sha256 text not null,",
            " next_index integer not null default 0, received_bytes integer not null default 0,",
            " storage_id text, expires_at integer not null) without rowid;\n",
            "create index fileUploads_by_expiry on fileUploads(expires_at);\n",
            "create index fileUploads_by_owner on fileUploads(owner_hash, expires_at) where storage_id is null;\n",
            "create index fileUploads_by_workspace on fileUploads(workspace_id, expires_at) where storage_id is null;\n",
            "create index fileUploads_by_document on fileUploads(doc_id, workspace_id);\n",
            "create table fileUploadChunks (upload_id text not null references fileUploads(id) on delete cascade,",
            " chunk_index integer not null, content blob not null, sha256 text not null,",
            " primary key(upload_id, chunk_index)) without rowid;\n",
            // Current human authorities are remembered for local account purge after member anonymisation.
            // These links, sessions and chunks are private device SQL, never domain rows or sync ops.
            "create table fileUploadUsers (upload_id text not null references fileUploads(id) on delete cascade,",
            " user_id text not null, primary key(upload_id, user_id)) without rowid;\n",
            "create index fileUploadUsers_by_user on fileUploadUsers(user_id);\n",
        ),
    }],
    indexes: &[Index::new(Table::Storage, "by_workspaceId", &["workspaceId"])],
};
