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

// An older profile may have added the root key in deletions/002-root-and-finished.
pub(crate) fn sql(conn: &rusqlite::Connection, migration: &Migration) -> rusqlite::Result<&'static str> {
    if migration.name == "deletions/002-by-root" {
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

#[cfg(test)]
mod tests {
    use crate::schema::migrations;
    use crate::{connect, temp_db, Store, NAMED};

    #[test]
    fn either_deletion_migration_history_gains_both_indexes() {
        let by_root = "deletions/002-by-root";
        let by_finished = "deletions/002-root-and-finished";
        let key = [31; 32];
        let row = r#"{"kind":"doc","rootId":"root","workspaceId":"workspace"}"#;
        for (present, missing) in [(by_root, by_finished), (by_finished, by_root)] {
            let (_path_dir, path) = temp_db("deletion-index-upgrade");
            {
                let mut conn = connect(&path, &key).unwrap();
                let tx = conn.transaction().unwrap();
                tx.execute_batch("create table migrations(name text primary key,at real not null) without rowid")
                    .unwrap();
                tx.pragma_update(None, "user_version", NAMED).unwrap();
                for m in migrations() {
                    if m.name == missing || (missing == by_finished && m.name == "deletions/003-purge-recovery") {
                        continue;
                    }
                    if m.name == by_finished {
                        // This parent added the generated key in its own migration.
                        tx.execute_batch(key!("deletions", "rootId")).unwrap();
                    }
                    tx.execute_batch(m.sql).unwrap();
                    tx.execute("insert into migrations values (?1, 42.25)", [m.name]).unwrap();
                }
                tx.execute("insert into deletions values ('existing-deletion', 12.5, ?1)", [row]).unwrap();
                tx.commit().unwrap();
            }

            Store::open(&path, &key)
                .unwrap()
                .read(|r| {
                    let c = r.conn();
                    let stamp =
                        c.query_row("select at from migrations where name = ?1", [present], |r| r.get::<_, f64>(0))?;
                    assert_eq!(stamp, 42.25);
                    let found =
                        c.query_row("select created, doc from deletions where id = 'existing-deletion'", [], |r| {
                            Ok((r.get::<_, f64>(0)?, r.get::<_, String>(1)?))
                        })?;
                    assert_eq!(found, (12.5, row.to_owned()));
                    let indexes = c.query_row(
                        "select count(*) from pragma_index_list('deletions') where name in
                         ('deletions_by_kind_and_rootId', 'deletions_by_rootId_and_finishedAt',
                          'deletions_by_finishedAt_and_retryAt')",
                        [],
                        |r| r.get::<_, i64>(0),
                    )?;
                    assert_eq!(indexes, 3);
                    Ok(())
                })
                .unwrap();
        }
    }
}
