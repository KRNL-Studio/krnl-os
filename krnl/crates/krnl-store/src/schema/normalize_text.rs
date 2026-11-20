//! Normalize legacy materialized documents while preserving the operation log.

use anyhow::Result;
use krnl_core::Table;
use rusqlite::functions::FunctionFlags;
use rusqlite::Connection;
use serde_json::Value;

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
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    conn.create_scalar_function("krnl_strip_nul", 1, flags, |ctx| {
        let text: String = ctx.get(0)?;
        let mut doc: Value = serde_json::from_str(&text).map_err(|e| rusqlite::Error::UserFunctionError(e.into()))?;
        Ok(if strip_nul(&mut doc) { doc.to_string() } else { text })
    })?;
    for table in Table::ALL {
        // Tables introduced by later migrations may not be present in an older database yet.
        let name = table.name();
        let exists: bool = conn.query_row(
            "select exists(select 1 from sqlite_schema where type = 'table' and name = ?1)",
            [name],
            |r| r.get(0),
        )?;
        if exists {
            // The normal SQLite indexes and search triggers follow the update.
            conn.execute(
                &format!("update {name} set doc = krnl_strip_nul(doc) where instr(doc, ?1) > 0"),
                [r"\u0000"],
            )?;
        }
    }
    conn.remove_function("krnl_strip_nul", 1)?;
    Ok(())
}
