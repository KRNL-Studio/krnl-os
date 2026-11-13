//! GitHub's retained changelog reader. The rows stay in importedRows, inert and unchanged.

use super::{Migration, Schema};

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "github/001-kept-changelog-order",
            // Virtual columns leave retained JSON untouched and let SQLite seek on the whole cursor
            // tuple. Expression-index tuples only seek on the owner prefix. The type key follows
            // Convex's value ordering; publishedAt is a number. Creation time and id break ties.
            sql: "alter table importedRows add column github_changelog_published_type as
            (case when json_valid(doc) then case json_type(doc, '$.publishedAt')
                when 'null' then 1 when 'integer' then 2 when 'real' then 2
                when 'false' then 3 when 'true' then 3 when 'text' then 4
                when 'array' then 5 when 'object' then 6 else 0 end else 0 end) virtual;
            alter table importedRows add column github_changelog_published_value as
                (case when json_valid(doc) then ifnull(json_extract(doc, '$.publishedAt'), 0) else 0 end) virtual;
            create index github_changelog_kept_order on importedRows (
            tbl, workspaceId,
            (case when json_valid(doc) then json_extract(doc, '$.projectId') end),
            github_changelog_published_type, github_changelog_published_value,
            created, id
        );",
        },
        Migration {
            name: "github/002-kept-issue-links-order",
            // Reuse kept_field("issueId"). Only the index changes; retained JSON stays untouched.
            sql: "create index github_issue_links_kept_order on importedRows (
            tbl, workspaceId,
            (case when json_valid(doc) then json_extract(doc, '$.issueId') end),
            created, id
        );",
        },
    ],
    indexes: &[],
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{temp_db, Store};

    #[test]
    fn github_old_database_upgrade_keeps_rows_and_runs_once() {
        let path = temp_db("github-upgrade");
        let store = Store::open(&path, &[7; 32]).unwrap();
        store
            .write(|w| {
                w.conn().execute_batch(
                    "drop index github_changelog_kept_order;
                alter table importedRows drop column github_changelog_published_type;
                alter table importedRows drop column github_changelog_published_value;
                delete from migrations where name = 'github/001-kept-changelog-order';",
                )?;
                w.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                    (
                        "unchanged",
                        "changelogEntries",
                        123.125,
                        "{\"projectId\":\"p\",\"publishedAt\":2,\"secret\":\"kept\"}",
                        "w",
                    ),
                )?;
                // Malformed retained data from another unported table must not obstruct an upgrade.
                w.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                    ("other", "unported", 9.5, "not json", "w"),
                )?;
                Ok(())
            })
            .unwrap();
        let snapshot = |store: &Store| {
            store
                .read(|r| {
                    let mut stmt =
                        r.conn().prepare("select id, tbl, created, doc, workspaceId from importedRows order by id")?;
                    let rows = stmt
                        .query_map([], |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, f64>(2)?,
                                row.get::<_, String>(3)?,
                                row.get::<_, String>(4)?,
                            ))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })
                .unwrap()
        };
        let before = snapshot(&store);
        drop(store);
        for _ in 0..2 {
            let reopened = Store::open(&path, &[7; 32]).unwrap();
            assert_eq!(snapshot(&reopened), before);
            reopened.read(|r| {
                let runs: i64 = r.conn().query_row("select count(*) from migrations where name = ?1", [SCHEMA.migrations[0].name], |row| row.get(0))?;
                let indexes: i64 = r.conn().query_row("select count(*) from sqlite_master where type = 'index' and name = 'github_changelog_kept_order'", [], |row| row.get(0))?;
                assert_eq!((runs, indexes), (1, 1));
                Ok(())
            }).unwrap();
        }
    }

    #[test]
    fn github_issue_links_old_database_reopens_twice_without_changing_retained_rows() {
        let path = temp_db("github-issue-links-upgrade");
        let store = Store::open(&path, &[7; 32]).unwrap();
        let rows = [
            (
                "link",
                "githubLinks",
                3.125,
                "{ \"issueId\": \"i\", \"workspaceId\": \"w\", \"at\": 2, \"private\": true }",
                "w",
            ),
            ("release", "changelogEntries", 2.5, "{\"projectId\":\"p\",\"publishedAt\":1}", "w"),
            ("foreign", "githubLinks", 4.0, "{\"issueId\":\"i\",\"workspaceId\":\"other\"}", "other"),
            ("unrelated", "unported", 1.0, "not json", "w"),
            ("broken-link", "githubLinks", 5.0, "not json", "w"),
        ];
        store
            .write(|w| {
                // Simulate the prior schema, with github/001 still installed and unchanged.
                w.conn().execute_batch(
                    "drop index github_issue_links_kept_order;
                delete from migrations where name = 'github/002-kept-issue-links-order';",
                )?;
                for row in rows {
                    w.conn().execute(
                        "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                        row,
                    )?;
                }
                Ok(())
            })
            .unwrap();
        drop(store);
        for _ in 0..2 {
            let reopened = Store::open(&path, &[7; 32]).unwrap();
            reopened.read(|r| {
                for (id, table, created, doc, stamp) in rows {
                    let stored = r.conn().query_row(
                        "select tbl, created, doc, workspaceId from importedRows where id = ?1", [id],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?)),
                    )?;
                    assert_eq!(stored, (table.into(), created, doc.into(), stamp.into()));
                }
                let count: i64 = r.conn().query_row("select count(*) from importedRows", [], |row| row.get(0))?;
                assert_eq!(count, rows.len() as i64);
                for migration in SCHEMA.migrations {
                    let runs: i64 = r.conn().query_row("select count(*) from migrations where name = ?1", [migration.name], |row| row.get(0))?;
                    assert_eq!(runs, 1);
                }
                let mut stmt = r.conn().prepare("select name from sqlite_master where type = 'index' and name in ('github_changelog_kept_order', 'github_issue_links_kept_order') order by name")?;
                let names = stmt.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                assert_eq!(names, ["github_changelog_kept_order", "github_issue_links_kept_order"]);
                let sql = format!("explain query plan select id from importedRows where tbl = ?1 and workspaceId = ?2 and ({}) = ?3 order by created desc, id desc limit 50", crate::kept_field("issueId"));
                let mut stmt = r.conn().prepare(&sql)?;
                let plan = stmt.query_map(["githubLinks", "w", "i"], |row| row.get::<_, String>(3))?.collect::<Result<Vec<_>, _>>()?.join("; ");
                assert!(plan.contains("USING INDEX github_issue_links_kept_order"), "{plan}");
                assert!(!plan.contains("TEMP B-TREE") && !plan.contains("SCAN importedRows"), "{plan}");
                Ok(())
            }).unwrap();
        }
    }
}
