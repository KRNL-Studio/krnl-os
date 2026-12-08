//! Normalize legacy materialized documents while preserving the operation log.

use anyhow::Result;
use krnl_core::Table;
use rusqlite::Connection;
use serde_json::Value;
use std::time::Instant;

use super::{Migration, Schema};
use crate::docs::strip_nul;

pub(crate) const NAME: &str = "normalizeText/001-strip-nul";
pub(crate) const SKIP_KEYS: &str = "normalizeText/002-skip-nul-keys";

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration { name: NAME, sql: "" },
        Migration {
            name: SKIP_KEYS,
            sql: "create table ignored_nul_ops (hlc text primary key) without rowid;
                  create view merge_ops as select * from ops
                    where not exists (select 1 from ignored_nul_ops where ignored_nul_ops.hlc = ops.hlc);",
        },
        Migration {
            name: "normalizeText/003-sync-exclusions-v2",
            sql: "create table legacy_sync_exclusions (op_id blob primary key) without rowid;
                  insert into legacy_sync_exclusions
                    select op.op_id from ignored_nul_ops marker
                      join legacy_sync_ops op on op.hlc = marker.hlc;",
        },
    ],
    indexes: &[],
};

pub(crate) fn run(conn: &Connection) -> Result<()> {
    let started = Instant::now();
    let mut scanned_tables = 0;
    let mut candidates = 0;
    let mut updated = 0;
    let mut skipped = 0;
    for table in Table::ALL {
        // Tables introduced by later migrations may not be present in an older database yet.
        let name = table.name();
        let exists: bool = conn.query_row(
            "select exists(select 1 from sqlite_schema where type = 'table' and name = ?1)",
            [name],
            |r| r.get(0),
        )?;
        if !exists {
            continue;
        }
        scanned_tables += 1;
        // JSON text stores U+0000 escaped. Reading candidates first keeps writes apart from the scan.
        let rows = conn
            .prepare(&format!("select id, doc from {name} where instr(doc, ?1) > 0 or instr(doc, char(0)) > 0"))?
            .query_map([r"\u0000"], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1))))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        candidates += rows.len();
        if rows.is_empty() {
            continue;
        }
        let mut update = conn.prepare(&format!("update {name} set doc = ?2 where id = ?1"))?;
        for (id, text) in rows {
            let Some(mut doc) = text.ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) else {
                skipped += 1;
                tracing::warn!(migration = NAME, table = name, row_id = id, "Could not read legacy document JSON");
                continue;
            };
            // A literal backslash-u sequence also matches the prefilter. Skip its index writes.
            if strip_nul(&mut doc) {
                match update.execute((&id, doc.to_string())) {
                    Ok(rows) => updated += rows,
                    Err(error) if error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation) => {
                        skipped += 1;
                        tracing::warn!(
                            migration = NAME,
                            table = name,
                            row_id = id,
                            "Legacy normalization would violate a constraint"
                        );
                    }
                    Err(error) => return Err(error.into()),
                }
            }
        }
    }
    tracing::info!(
        migration = NAME,
        elapsed_ms = started.elapsed().as_secs_f64() * 1000.0,
        scanned_tables,
        candidate_rows = candidates,
        updated_rows = updated,
        skipped_rows = skipped,
        "Normalized legacy document text"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const JOURNAL: &str = "slice/004-sync-journal-v2";
    const EXCLUSIONS: &str = "normalizeText/003-sync-exclusions-v2";

    #[test]
    fn encrypted_legacy_journal_preserves_normalized_cells_and_backfills_exclusions() {
        for already_normalized in [false, true] {
            let (_path_dir, path) = crate::temp_db("upgrade-sync-journal");
            let key = [3u8; 32];
            let old = crate::Store::open_with_legacy_ops(&path, &key).unwrap();
            let row_id = "zx700000000000000000000000000khk";
            let created = "0000000000001-000000-0000000000000002";
            let whole = "0000000000001-000001-0000000000000002";
            let excluded = "0000000000001-000002-0000000000000002";
            old.write(|w| {
                w.conn().execute_batch(
                    "drop view legacy_sync_origins;
                     drop view legacy_sync_ops;
                     drop table legacy_sync_exclusions;
                     drop table sync_origins_v2;
                     drop table sync_journal_v2;",
                )?;
                w.conn().execute("delete from migrations where name in (?1, ?2)", [JOURNAL, EXCLUSIONS])?;
                let legacy_body = json!({"values":{"keep":null,"bad\0key":"legacy"}});
                let clean_body = json!({"values":{"keep":null}});
                let body = if already_normalized { clean_body } else { legacy_body };
                w.conn().execute("insert into databaseRows values (?1, 1, ?2)", (row_id, body.to_string()))?;
                let mut insert =
                    w.conn().prepare("insert into ops (hlc, tbl, id, field, value) values (?1, ?2, ?3, ?4, ?5)")?;
                for (hlc, field, value) in [
                    (created, "_creationTime", "1"),
                    (whole, "values", r#"{"keep":null}"#),
                    (excluded, "values.bad\0key", r#""legacy""#),
                ] {
                    insert.execute((hlc, Table::DatabaseRows.number(), row_id, field, value))?;
                }
                if already_normalized {
                    w.conn().execute("insert into ignored_nul_ops values (?1)", [excluded])?;
                } else {
                    w.conn().execute_batch("drop view merge_ops; drop table ignored_nul_ops;")?;
                    w.conn().execute("delete from migrations where name in (?1, ?2)", [NAME, SKIP_KEYS])?;
                }
                Ok(())
            })
            .unwrap();
            let history = old.ops_since(0, 10).unwrap();
            drop(old);

            let mut migration_times = None;
            for _ in 0..2 {
                let store = crate::Store::open_with_legacy_ops(&path, &key).unwrap();
                assert_eq!(store.ops_since(0, 10).unwrap(), history);
                store
                    .read(|r| {
                        let doc = r.get(Table::DatabaseRows, row_id)?.unwrap();
                        assert_eq!(doc["values"], json!({"keep": null}));
                        let hint: String = r.conn().query_row(
                            "select creation_hlc from legacy_sync_origins where tbl = ?1 and id = ?2",
                            (Table::DatabaseRows.number(), row_id),
                            |row| row.get(0),
                        )?;
                        assert_eq!(hint, created);
                        let id: Vec<u8> =
                            r.conn().query_row("select op_id from legacy_sync_exclusions", [], |r| r.get(0))?;
                        let golden =
                            format!(r#"[1,"{excluded}",10111,"{row_id}","values.bad\u0000key","226C656761637922"]"#);
                        assert_eq!(id, golden.as_bytes());
                        let excluded_fields: Vec<String> = r
                            .conn()
                            .prepare("select field from legacy_sync_ops join legacy_sync_exclusions using (op_id)")?
                            .query_map([], |row| row.get(0))?
                            .collect::<rusqlite::Result<_>>()?;
                        assert_eq!(excluded_fields, ["values.bad\0key"]);
                        let journal_size: u64 =
                            r.conn().query_row("select count(*) from sync_journal_v2", [], |row| row.get(0))?;
                        assert_eq!(journal_size, 0);
                        let named_times = r
                            .conn()
                            .prepare("select at from migrations where name in (?1, ?2) order by name")?
                            .query_map([JOURNAL, EXCLUSIONS], |row| row.get::<_, f64>(0))?
                            .collect::<rusqlite::Result<Vec<_>>>()?;
                        assert_eq!(named_times.len(), 2);
                        if let Some(times) = &migration_times {
                            assert_eq!(&named_times, times);
                        }
                        migration_times = Some(named_times);
                        Ok(())
                    })
                    .unwrap();
            }
        }
    }

    #[test]
    fn journal_records_a_required_migration_for_older_readers() {
        let (_path_dir, path) = crate::temp_db("sync-journal-reader-floor");
        let key = [3u8; 32];
        let store = crate::Store::open_with_legacy_ops(&path, &key).unwrap();
        store
            .write(|w| {
                // The previous reader runs the same unknown-name check, without this name in its
                // registry. Use an unknown alias to exercise that refusal through the normal opener.
                assert_eq!(
                    w.conn().execute(
                        "update migrations set name = ?1 where name = ?2",
                        ["slice/999-sync-journal-required", JOURNAL]
                    )?,
                    1
                );
                Ok(())
            })
            .unwrap();
        drop(store);
        let error = crate::Store::open_with_legacy_ops(&path, &key).err().expect("old reader accepted a newer journal");
        assert!(error.to_string().starts_with(crate::WRITTEN_BY_NEWER), "{error}");
        assert!(error.to_string().contains("slice/999-sync-journal-required"), "{error}");
    }

    #[test]
    fn normalization_does_not_rewrite_a_literal_escape() {
        let conn = crate::open_sqlite(std::path::Path::new(":memory:"), Default::default()).unwrap();
        conn.execute_batch(
            "create table docs (id text primary key, doc text);
             create table updated (id text);
             create trigger record_update after update on docs begin insert into updated values (new.id); end;",
        )
        .unwrap();
        for (id, value) in [("literal", "\\u0000"), ("nul", "a\0b"), ("plain", "plain")] {
            conn.execute("insert into docs values (?1, ?2)", (id, json!({"text": value}).to_string())).unwrap();
        }
        run(&conn).unwrap();
        let ids: Vec<String> = conn
            .prepare("select id from updated")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(ids, ["nul"]);
        let cleaned: String = conn.query_row("select doc from docs where id = 'nul'", [], |r| r.get(0)).unwrap();
        assert_eq!(cleaned, r#"{"text":"ab"}"#);
    }

    #[test]
    fn a_profile_with_an_unparsable_document_still_opens() {
        let (_path_dir, path) = crate::temp_db("normalize-damaged-document");
        let key = [3u8; 32];
        let store = crate::Store::open_with_legacy_ops(&path, &key).unwrap();
        let damaged = r#"{"text":"a\u0000b","#;
        let valid = json!({"text": "a\0b"}).to_string();
        store
            .write(|w| {
                w.conn().execute("insert into workspaces values ('damaged', 1, ?1)", [damaged])?;
                w.conn().execute("insert into workspaces values ('valid', 2, ?1)", [&valid])?;
                w.conn().execute("delete from migrations where name = ?1", [NAME])?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = crate::Store::open_with_legacy_ops(&path, &key).unwrap();
        store
            .read(|r| {
                let mut doc = r.conn().prepare("select doc from workspaces where id = ?1")?;
                assert_eq!(doc.query_row(["damaged"], |r| r.get::<_, String>(0))?, damaged);
                assert_eq!(doc.query_row(["valid"], |r| r.get::<_, String>(0))?, r#"{"text":"ab"}"#);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_profile_with_a_normalization_collision_keeps_both_rows() {
        let (_path_dir, path) = crate::temp_db("normalize-index-collision");
        let key = [3u8; 32];
        let store = crate::Store::open_with_legacy_ops(&path, &key).unwrap();
        let canonical = json!({"tokenIdentifier": "ab", "userId": "existing"}).to_string();
        let colliding = json!({"tokenIdentifier": "a\0b", "userId": "legacy"}).to_string();
        let cleanable = json!({"tokenIdentifier": "c\0d"}).to_string();
        store
            .write(|w| {
                let mut insert = w.conn().prepare("insert into deviceSignIns values (?1, 1, ?2)")?;
                for (id, doc) in [("a", &colliding), ("b", &canonical), ("c", &cleanable)] {
                    insert.execute((id, doc))?;
                }
                w.conn().execute("delete from migrations where name = ?1", [NAME])?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = crate::Store::open_with_legacy_ops(&path, &key).unwrap();
        store
            .read(|r| {
                let mut doc = r.conn().prepare("select doc from deviceSignIns where id = ?1")?;
                assert_eq!(doc.query_row(["a"], |r| r.get::<_, String>(0))?, colliding);
                assert_eq!(doc.query_row(["b"], |r| r.get::<_, String>(0))?, canonical);
                assert_eq!(doc.query_row(["c"], |r| r.get::<_, String>(0))?, r#"{"tokenIdentifier":"cd"}"#);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    #[ignore = "builds a profile with 200,000 rows and 500,000 changes"]
    fn benchmark_clean_profile_migrations() {
        let (_path_dir, path) = crate::temp_db("normalize-text-benchmark");
        let key = [3u8; 32];
        let conn = crate::connect(&path, &key).unwrap();
        crate::migrate(&conn).unwrap();
        conn.execute_batch(&format!(
            "begin immediate;
             with recursive seq(n) as (values (1) union all select n + 1 from seq where n < 200000)
             insert into issues (id, created, doc)
               select printf('issue-%06d', n), n,
                      json_object('title', printf('Issue %d', n), 'status', 'todo', 'projectId', 'project-1')
                 from seq;
             with recursive seq(n) as (values (1) union all select n + 1 from seq where n < 500000)
             insert into ops (hlc, tbl, id, field, value)
               select printf('%013d-000000-000000000000000b', n), {}, printf('issue-%06d', (n - 1) % 200000 + 1),
                      'title', json_quote(printf('Issue title %d', n))
                 from seq;
             drop view merge_ops;
             drop table ignored_nul_ops;
             commit;
             pragma wal_checkpoint(truncate);",
            Table::Issues.number()
        ))
        .unwrap();
        conn.execute("delete from migrations where name in (?1, ?2)", [NAME, SKIP_KEYS]).unwrap();
        let started = Instant::now();
        crate::migrate(&conn).unwrap();
        println!(
            "Text migrations (200,000 rows, 500,000 changes, no U+0000): {:.3} ms",
            started.elapsed().as_secs_f64() * 1000.0
        );
        drop(conn);
    }
}
