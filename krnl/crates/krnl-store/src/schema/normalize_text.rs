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
    ],
    indexes: &[],
};

pub(crate) fn run(conn: &Connection) -> Result<()> {
    let started = Instant::now();
    let mut scanned_tables = 0;
    let mut candidates = 0;
    let mut updated = 0;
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
        let rows: Vec<(String, String)> = conn
            .prepare(&format!("select id, doc from {name} where instr(doc, ?1) > 0"))?
            .query_map([r"\u0000"], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        candidates += rows.len();
        if rows.is_empty() {
            continue;
        }
        let mut update = conn.prepare(&format!("update {name} set doc = ?2 where id = ?1"))?;
        for (id, text) in rows {
            let mut doc: Value = serde_json::from_str(&text)?;
            // A literal backslash-u sequence also matches the prefilter. Skip its index writes.
            if strip_nul(&mut doc) {
                updated += update.execute((&id, doc.to_string()))?;
            }
        }
    }
    tracing::info!(
        migration = NAME,
        elapsed_ms = started.elapsed().as_secs_f64() * 1000.0,
        scanned_tables,
        candidate_rows = candidates,
        updated_rows = updated,
        "Normalized legacy document text"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalization_does_not_rewrite_a_literal_escape() {
        let conn = Connection::open_in_memory().unwrap();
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
    #[ignore = "builds a profile with 200,000 rows and 500,000 changes"]
    fn benchmark_clean_profile_migrations() {
        let path = crate::temp_db("normalize-text-benchmark");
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
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
}
