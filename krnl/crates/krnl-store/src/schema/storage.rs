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
        // Resumable attachment uploads, as today's `file_uploads` and `file_upload_chunks`
        // (hub/server/engine/sql.ts:65-92). Private SQL of this device: never rows of a table, never
        // in the change log. Times are milliseconds since 1970.
        name: "storage/002-document-uploads",
        sql: concat!(
            "create table fileUploads (id text primary key, key_hash text not null, owner_hash text not null,",
            " doc_id text not null, member_id text not null, workspace_id text not null, name text not null,",
            " content_type text not null, size integer not null check (size between 0 and 104857600),",
            " sha256 text not null, next_index integer not null default 0,",
            " received_bytes integer not null default 0, storage_id text, expires_at integer not null) without rowid;\n",
            "create index fileUploads_by_expiry on fileUploads(expires_at);\n",
            "create index fileUploads_by_owner on fileUploads(owner_hash, expires_at) where storage_id is null;\n",
            "create index fileUploads_by_workspace on fileUploads(workspace_id, expires_at) where storage_id is null;\n",
            "create table fileUploadChunks (upload_id text not null references fileUploads(id) on delete cascade,",
            " chunk_index integer not null check (chunk_index >= 0),",
            " content blob not null check (length(content) between 1 and 1048576), sha256 text not null,",
            " primary key(upload_id, chunk_index)) without rowid;\n",
        ),
    }, Migration {
        // Local metadata only. A sync upsert can first insert any field, then fill in the
        // original creation time later. Updates must leave the arrival time alone.
        name: "storage/003-local-arrival",
        sql: concat!(
            "alter table _storage add column local_arrival real;\n",
            "create trigger _storage_local_arrival after insert on _storage begin\n",
            "  update _storage set local_arrival = unixepoch('subsec') * 1000 where id = new.id;\n",
            "end;\n",
            "create index _storage_by_local_arrival on _storage(local_arrival, id);",
        ),
    }, Migration {
        // TS: hub/server/engine/sql.ts storage_ceiling_generation. Native kept files count too.
        name: "storage/004-ceiling-generation",
        sql: "
            create table storageCeilingGeneration (generation integer not null);
            insert into storageCeilingGeneration values (0);
            create trigger storageCeilingFileDeleted after delete on _storage begin
                update storageCeilingGeneration set generation = generation + 1;
            end;
            create trigger storageCeilingKeptFileDeleted after delete on importedFiles begin
                update storageCeilingGeneration set generation = generation + 1;
            end;
            create trigger storageCeilingUploadDeleted after delete on fileUploads when old.storage_id is null begin
                update storageCeilingGeneration set generation = generation + 1;
            end;",
    }],
    indexes: &[Index::new(Table::Storage, "by_workspaceId", &["workspaceId"])],
};

#[cfg(test)]
mod tests {
    use crate::rusqlite::params;
    use crate::{connect, schema, temp_db, Store};

    #[test]
    fn existing_files_and_nonces_survive_the_document_upload_migration() {
        let (_path_dir, path) = temp_db("document-upload-upgrade");
        let key = [57; 32];
        let added = "storage/002-document-uploads";
        let dependent = "storage/004-ceiling-generation";
        let before;
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for m in schema::migrations().filter(|m| ![added, dependent].contains(&m.name)) {
                tx.execute_batch(m.sql).unwrap();
                tx.execute("insert into migrations values(?1,42.25)", [m.name]).unwrap();
            }
            tx.execute(
                "insert into _storage(id,created,doc) values('old',12.5,?1)",
                [r#"{"path":"old-path","size":3,"workspaceId":"workspace"}"#],
            )
            .unwrap();
            tx.execute("insert into fileChunks values('old-path',0,?1)", [b"old".as_slice()]).unwrap();
            tx.execute("insert into fileUploadNonces values('old-nonce',13.5)", []).unwrap();
            before = tx.query_row("select count(*) from migrations", [], |r| r.get::<_, i64>(0)).unwrap();
            tx.commit().unwrap();
        }
        for reopen in 0..2 {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    let c = r.conn();
                    let count = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0));
                    assert_eq!(count("select count(*) from migrations")?, before + 2);
                    assert_eq!(
                        c.query_row(
                            "select count(*) from migrations where name<>?1 and name<>?2 and at<>42.25",
                            [added, dependent],
                            |r| r.get::<_, i64>(0)
                        )?,
                        0
                    );
                    let old: Vec<u8> =
                        c.query_row("select bytes from fileChunks where id='old-path'", [], |r| r.get(0))?;
                    assert_eq!(old, b"old");
                    let nonce: f64 =
                        c.query_row("select created from fileUploadNonces where nonce='old-nonce'", [], |r| r.get(0))?;
                    assert_eq!(nonce, 13.5);
                    assert_eq!(
                        c.query_row("select created from _storage where id='old'", [], |r| r.get::<_, f64>(0))?,
                        12.5
                    );
                    assert_eq!(count("select count(*) from ops")?, 0);
                    if reopen == 1 {
                        let staged: Vec<u8> =
                            c.query_row("select content from fileUploadChunks where upload_id='new'", [], |r| {
                                r.get(0)
                            })?;
                        assert_eq!(staged, b"pending");
                    }
                    Ok(())
                })
                .unwrap();
            store
                .write(|w| {
                    let c = w.conn();
                    if reopen == 0 {
                        c.execute("insert into fileUploads(id,key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,expires_at) values('new','key-hash','owner-hash','doc','member','workspace','n','text/plain',7,'sha',9999999999999)", [])?;
                        c.execute("insert into fileUploadChunks values('new',0,?1,'sha')", [b"pending".as_slice()])?;
                    } else {
                        // Today's checks on the two tables, and the chunks going with their session.
                        let refused = |sql: &str| c.execute(sql, []).is_err();
                        assert!(refused("insert into fileUploads(id,key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,expires_at) values('big','k','o','d','m','w','n','t',104857601,'s',0)"));
                        assert!(refused("insert into fileUploadChunks values('new',-1,x'00','s')"));
                        assert!(refused("insert into fileUploadChunks values('new',1,x'','s')"));
                        c.execute("delete from fileUploads where id=?1", params!["new"])?;
                        assert_eq!(c.query_row("select count(*) from fileUploadChunks", [], |r| r.get::<_, i64>(0))?, 0);
                    }
                    Ok(())
                })
                .unwrap();
        }
        assert!(!krnl_core::Table::ALL.iter().any(|t| ["fileUploads", "fileUploadChunks"].contains(&t.name())));
    }
}
