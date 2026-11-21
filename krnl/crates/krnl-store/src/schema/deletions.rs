//! The log of what was deleted for good (schema.ts `deletions`): which kind of thing, which, who asked,
//! when, how much went, and the job removing the next batch while one is due. lib/purge.ts writes it
//! (krnl-api's purge.rs).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "deletions/001-table",
        sql: concat!(
            "create table deletions (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("deletions", "workspaceId"),
            "create index deletions_by_workspaceId on deletions (ix_workspaceId_t, ix_workspaceId_v, created, id)",
        ),
    }, Migration {
        name: "deletions/002-by-root",
        sql: concat!(
            key!("deletions", "rootId"),
            key!("deletions", "kind"),
            "create index deletions_by_kind_and_rootId on deletions (ix_kind_t, ix_kind_v, ix_rootId_t, ix_rootId_v, created, id);"
        ),
    }, Migration {
        name: "deletions/002-root-and-finished",
        sql: concat!(
            key!("deletions", "rootId"),
            key!("deletions", "finishedAt"),
            "create index deletions_by_rootId_and_finishedAt on deletions (ix_rootId_t, ix_rootId_v, ix_finishedAt_t, ix_finishedAt_v, created, id)",
        ),
    }, Migration {
        name: "deletions/003-purge-recovery",
        sql: concat!(
            key!("deletions", "retryAt"),
            "create index deletions_by_finishedAt_and_retryAt on deletions (ix_finishedAt_t, ix_finishedAt_v, ix_retryAt_t, ix_retryAt_v, created, id)",
        ),
    }],
    indexes: &[
        Index::new(Table::Deletions, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::Deletions, "by_kind_and_rootId", &["kind", "rootId"]),
        Index::new(Table::Deletions, "by_rootId_and_finishedAt", &["rootId", "finishedAt"]),
        Index::new(Table::Deletions, "by_finishedAt_and_retryAt", &["finishedAt", "retryAt"]),
    ],
};

// Both integration lines added the same generated key under different migration names.
pub(crate) fn sql(conn: &rusqlite::Connection, migration: &Migration) -> rusqlite::Result<&'static str> {
    if matches!(migration.name, "deletions/002-by-root" | "deletions/002-root-and-finished") {
        let present: bool = conn.query_row(
            "select exists(select 1 from pragma_table_xinfo('deletions') where name = 'ix_rootId_t')",
            [],
            |row| row.get(0),
        )?;
        if present {
            return Ok(migration.sql.strip_prefix(key!("deletions", "rootId")).expect("shared deletion migration key"));
        }
    }
    Ok(migration.sql)
}
