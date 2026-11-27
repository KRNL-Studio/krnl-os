//! The dedupe keys `post` has seen (docs/VISION-AND-ARCHITECTURE.md, Phase 3): one row per workspace, caller,
//! channel and key, `{ workspaceId, memberId, channelId, key, messageId, createdAt }`, naming the message
//! that key made. A connector that retries an alert with the same `dedupe_key` into the same channel is
//! answered with that message, `deduped: true`, and nothing is posted again. A key is the caller's own: a
//! different agent (or person) with the same key, or the same agent in another channel, posts its own
//! message, so nobody can learn of or squat on another's key. The unique index makes a second row for one
//! workspace, caller, channel and key impossible, whatever writes it. Only the core has it, so its number
//! is the core's own (krnl-core `Table::AlertKeys`), and its rows stay on their device
//! (`Table::is_local`): never in a sync journal.

use super::{Migration, Schema};
use crate::Index;
use anyhow::Result;
use krnl_core::Table;
use rusqlite::{Connection, OptionalExtension};

/// The migration that scopes keys by caller and channel and takes the table out of the sync journals.
pub(crate) const SCOPED: &str = "alertKeys/002-caller-and-channel";

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        // Ran on development databases of feat/krnl-os-integrated (one key per workspace): left as it was.
        Migration {
            name: "alertKeys/001-table",
            sql: concat!(
                "create table alertKeys (id text primary key, created real not null, doc text not null) without rowid;\n",
                key!("alertKeys", "workspaceId"),
                key!("alertKeys", "key"),
                "create index alertKeys_by_workspaceId on alertKeys (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
                "create index alertKeys_by_workspaceId_and_key on alertKeys",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_key_t, ix_key_v, created, id);\n",
                // Not walked: only there so a second row for one workspace and key cannot be written.
                "create unique index alertKeys_unique_workspaceId_and_key on alertKeys",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_key_t, ix_key_v);\n",
            ),
        },
        // A key is the caller's, in one channel. A key written before names its message, which names who
        // posted it and where; a key whose message is gone names neither and goes (its retry posts anew).
        // The journal entries a key's writes left before the table was device-local go too (`forget_journal`).
        Migration {
            name: SCOPED,
            sql: concat!(
                "drop index alertKeys_unique_workspaceId_and_key;\n",
                "drop index alertKeys_by_workspaceId_and_key;\n",
                "update alertKeys set doc = json_set(doc,",
                " '$.memberId', (select m.doc ->> '$.authorId' from messages m where m.id = alertKeys.doc ->> '$.messageId'),",
                " '$.channelId', (select m.doc ->> '$.channelId' from messages m where m.id = alertKeys.doc ->> '$.messageId'));\n",
                "delete from alertKeys where doc ->> '$.memberId' is null or doc ->> '$.channelId' is null;\n",
                key!("alertKeys", "memberId"),
                key!("alertKeys", "channelId"),
                "create index alertKeys_by_workspaceId_and_memberId_and_channelId_and_key on alertKeys",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_memberId_t, ix_memberId_v, ix_channelId_t, ix_channelId_v,",
                " ix_key_t, ix_key_v, created, id);\n",
                // Not walked: only there so a second row for one workspace, caller, channel and key cannot be written.
                "create unique index alertKeys_unique_workspaceId_and_memberId_and_channelId_and_key on alertKeys",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_memberId_t, ix_memberId_v, ix_channelId_t, ix_channelId_v,",
                " ix_key_t, ix_key_v);\n",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::AlertKeys, "by_workspaceId", &["workspaceId"]),
        Index::new(
            Table::AlertKeys,
            "by_workspaceId_and_memberId_and_channelId_and_key",
            &["workspaceId", "memberId", "channelId", "key"],
        ),
    ],
};

/// What the sync journals hold of alertKeys from before the table was device-local: the legacy change log's
/// ops, and, where the workspace had joined v2 sync, its journal, origins, outbox, dirty marks, projections
/// and parent links. A device-local table may have none (`ops.rs` refuses a journal for one), and a purge
/// of a key with a journal but no creation origin fails. The v2 tables exist only once sync has migrated.
pub(crate) fn forget_journal(conn: &Connection) -> Result<()> {
    let n = Table::AlertKeys.number();
    let exists = |table: &str| -> Result<bool> {
        Ok(conn
            .query_row("select 1 from sqlite_master where type = 'table' and name = ?1", [table], |_| Ok(()))
            .optional()?
            .is_some())
    };
    conn.execute("delete from ops where tbl = ?1", [n])?;
    let journal = "select op_id from sync_journal_v2 where tbl = ?1";
    for table in ["sync_retained_ops_v2", "sync_batch_ops_v2"] {
        if exists(table)? {
            conn.execute(&format!("delete from {table} where op_id in ({journal})"), [n])?;
        }
    }
    for table in
        ["sync_journal_v2", "sync_origins_v2", "sync_outbox_rows_v2", "sync_dirty_v2", "sync_projection_fields_v2"]
    {
        if exists(table)? {
            conn.execute(&format!("delete from {table} where tbl = ?1"), [n])?;
        }
    }
    if exists("sync_parent_links_v2")? {
        conn.execute("delete from sync_parent_links_v2 where child_tbl = ?1 or parent_tbl = ?1", [n])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{temp_db, Store};

    /// A key written before 002: scoped to the caller and channel its message names, and its journal goes.
    #[test]
    fn a_key_from_before_takes_its_messages_caller_and_channel_and_its_journal_goes() {
        let (_path_dir, path) = temp_db("alert-keys-002");
        let store = Store::open(&path, &[5u8; 32]).unwrap();
        let n = Table::AlertKeys.number();
        store
            .write(|w| {
                let c = w.conn();
                // As 001 left it: two keys, one whose message is gone, and the ops their writes logged.
                c.execute_batch(&format!(
                    "delete from migrations where name = '{SCOPED}';
                     drop index alertKeys_by_workspaceId_and_memberId_and_channelId_and_key;
                     drop index alertKeys_unique_workspaceId_and_memberId_and_channelId_and_key;
                     alter table alertKeys drop column ix_memberId_t; alter table alertKeys drop column ix_memberId_v;
                     alter table alertKeys drop column ix_channelId_t; alter table alertKeys drop column ix_channelId_v;
                     create index alertKeys_by_workspaceId_and_key on alertKeys
                       (ix_workspaceId_t, ix_workspaceId_v, ix_key_t, ix_key_v, created, id);
                     create unique index alertKeys_unique_workspaceId_and_key on alertKeys
                       (ix_workspaceId_t, ix_workspaceId_v, ix_key_t, ix_key_v);
                     insert into messages values ('m1', 1, json_object('workspaceId', 'w', 'channelId', 'c1', 'authorId', 'a1'));
                     insert into alertKeys values ('k1', 1, json_object('workspaceId', 'w', 'key', 'cap', 'messageId', 'm1'));
                     insert into alertKeys values ('k2', 1, json_object('workspaceId', 'w', 'key', 'gone', 'messageId', 'm0'));
                     insert into ops (hlc, tbl, id, field, value) values ('h1', {n}, 'k1', 'key', '\"cap\"');
                     insert into sync_origins_v2 values ({n}, 'k1', 'x');"
                ))?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = Store::open(&path, &[5u8; 32]).unwrap();
        store
            .read(|r| {
                let c = r.conn();
                let docs: Vec<(String, String)> = c
                    .prepare("select id, doc from alertKeys order by id")?
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                assert_eq!(docs.len(), 1, "{docs:?}");
                let doc: serde_json::Value = serde_json::from_str(&docs[0].1)?;
                assert_eq!((doc["memberId"].as_str(), doc["channelId"].as_str()), (Some("a1"), Some("c1")));
                let left: i64 = c.query_row(
                    "select (select count(*) from ops where tbl = ?1) + (select count(*) from sync_origins_v2 where tbl = ?1)",
                    [n],
                    |r| r.get(0),
                )?;
                assert_eq!(left, 0);
                Ok(())
            })
            .unwrap();
    }
}
