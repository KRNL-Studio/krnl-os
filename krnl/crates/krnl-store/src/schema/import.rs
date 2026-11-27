//! Moving in (krnl-import): what a workspace exported from os.krnl.studio holds that the core has no
//! table for yet, kept in the database as it came. `importedRows` holds those rows (boards, databases,
//! page contents, reviews and the rest), and `importedFiles` the bytes of the files they name. A module
//! that ports one of those tables moves its rows from here into its own: through the change log, so sync
//! sends them on, as krnl-api's database_move_in.rs and doc_move_in.rs do in a job. They
//! are this device's alone: not in the change log, so sync never sends them. Under the table name
//! `issues.workQueue` it also keeps, by issue id, a work queue job that was still open in the hosted
//! app: the issue moved in without it, so it is never run twice, and the work queue's port decides.
//! Under `databases.timeRefresh` it notes, by database id, a database moved in whose round of clock
//! formulas is to start again here (database_move_in.rs starts it).
//!
//! A kept row is found by a field of its JSON: the parent it goes with when that parent is deleted for good
//! (krnl-core's `parents`), or the file it claims. Each such field has a partial index on the field's value,
//! guarded against a `doc` that is not JSON (`kept_field`); a query that reads the field writes the same
//! expression, or SQLite does not use the index.

use super::{Migration, Schema};

/// The expression a kept row's `field` is read by, in an index and in every query that would use it.
pub fn kept_field(field: &str) -> String {
    format!("case when json_valid(doc) then json_extract(doc, '$.{field}') end")
}

/// The fields of a kept row that have an index (`import/002-kept-fields`): every field by which krnl-api's
/// purge finds kept rows under their parent, through krnl-core's `parents` (krnl-api's purge tests check this
/// for every table there, whatever krnl-import keeps today: an older import kept rows of tables it now
/// stores), each by table, workspace and value, and
/// `storageId`, the file a media row claims, by table and value alone: a file is claimed whatever the
/// workspace of the row that claims it, as today's `claimsOf` asks.
pub const KEPT_FIELDS: &[&str] = &[
    "boardId",
    "channelId",
    "databaseId",
    "docId",
    "folderId",
    "fromId",
    "githubRepoId",
    "id",
    "issueId",
    "parentId",
    "projectId",
    "rowId",
    "siteId",
    "sourceId",
    "targetId",
    "threadId",
    "toId",
    "storageId",
];

/// One partial index on a kept row's field, by table, workspace and the field's value (`kept_field`).
macro_rules! kept_index {
    ($field:literal) => {
        concat!(
            "create index importedRows_by_",
            $field,
            " on importedRows (tbl, workspaceId, ",
            "(case when json_valid(doc) then json_extract(doc, '$.",
            $field,
            "') end))",
            " where (case when json_valid(doc) then json_extract(doc, '$.",
            $field,
            "') end) is not null;\n"
        )
    };
}

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "import/001-held",
            sql: "create table importedRows (id text primary key, tbl text not null, created real not null, doc text not null, workspaceId text not null);
create index importedRows_by_tbl on importedRows (tbl, workspaceId);
create table importedFiles (id text primary key, workspaceId text not null, contentType text, size integer not null, sha256 text not null, content blob not null);",
        },
        Migration {
            name: "import/002-kept-fields",
            sql: concat!(
                kept_index!("boardId"),
                kept_index!("channelId"),
                kept_index!("databaseId"),
                kept_index!("docId"),
                kept_index!("folderId"),
                kept_index!("fromId"),
                kept_index!("githubRepoId"),
                kept_index!("id"),
                kept_index!("issueId"),
                kept_index!("parentId"),
                kept_index!("projectId"),
                kept_index!("rowId"),
                kept_index!("siteId"),
                kept_index!("sourceId"),
                kept_index!("targetId"),
                kept_index!("threadId"),
                kept_index!("toId"),
                "create index importedRows_by_storageId on importedRows (tbl, ",
                "(case when json_valid(doc) then json_extract(doc, '$.storageId') end))",
                " where (case when json_valid(doc) then json_extract(doc, '$.storageId') end) is not null;\n",
            ),
        },
        Migration {
            name: "import/003-kept-folder-contents",
            sql: "create index importedRows_by_workspaceId_and_folderId
                  on importedRows (workspaceId, (case when json_valid(doc) then json_extract(doc, '$.folderId') end))
                  where (case when json_valid(doc) then json_extract(doc, '$.folderId') end) is not null;",
        },
        Migration {
            name: "import/003-kept-work-queue-order",
            sql: "create index importedRows_work_queue_order on importedRows (tbl, id) where tbl = 'issues.workQueue';",
        },
        Migration {
            name: "import/004-kept-issue-activity-order",
            sql: "create index importedRows_issue_activity_order on importedRows (
                    workspaceId, (case when json_valid(doc) then json_extract(doc, '$.issueId') end), created, id
                  ) where tbl = 'issueActivity';",
        },
    ],
    indexes: &[],
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    fn store(name: &str) -> (crate::test_support::TempDir, Store) {
        let dir = crate::test_support::test_dir(&format!("krnl-kept-{name}-"));
        let store = Store::open(&dir.path().join("krnl.db"), &[7u8; 32]).unwrap();
        (dir, store)
    }

    // Each field named in KEPT_FIELDS has its index, written with `kept_field`, and no other has one. A file's
    // claims are found in every workspace, so `storageId`'s index has no workspace.
    #[test]
    fn each_kept_field_has_its_index_with_the_same_expression() {
        let (_dir, store) = store("indexes");
        let indexes: Vec<(String, String)> = store
            .read(|r| {
                let mut stmt = r.conn().prepare(
                    "select name, sql from sqlite_master where type = 'index' and tbl_name = 'importedRows'
                     and name like 'importedRows_by_%'
                     and name not in ('importedRows_by_tbl', 'importedRows_by_workspaceId_and_folderId') order by name",
                )?;
                let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
                Ok(rows.collect::<Result<_, _>>()?)
            })
            .unwrap();
        let mut fields: Vec<&str> = KEPT_FIELDS.to_vec();
        fields.sort_unstable();
        let names: Vec<String> = indexes.iter().map(|(name, _)| name.clone()).collect();
        assert_eq!(names, fields.iter().map(|f| format!("importedRows_by_{f}")).collect::<Vec<_>>());
        for ((_, sql), field) in indexes.iter().zip(&fields) {
            let expression = kept_field(field);
            let columns = if *field == "storageId" { "tbl" } else { "tbl, workspaceId" };
            assert!(sql.contains(&format!("({columns}, ({expression}))")), "{sql}");
            assert!(sql.contains(&format!("where ({expression}) is not null")), "{sql}");
        }
    }

    #[test]
    fn kept_activity_resumes_in_index_order_without_a_sort() {
        let (_dir, store) = store("activity-order");
        store
            .read(|r| {
                let sql = format!(
                    "explain query plan select id, created, doc from importedRows where tbl = 'issueActivity'
                 and workspaceId = ?1 and {} = ?2 and (created, id) > (?3, ?4)
                 order by created, id limit 64",
                    kept_field("issueId")
                );
                let mut stmt = r.conn().prepare(&sql)?;
                let plan = stmt
                    .query_map(rusqlite::params!["w", "i", 2, "last"], |row| row.get::<_, String>(3))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                    .join("\n");
                assert!(plan.contains("USING INDEX importedRows_issue_activity_order"), "{plan}");
                assert!(!plan.contains("TEMP B-TREE"), "{plan}");
                Ok(())
            })
            .unwrap();
    }

    // A lookup of kept rows by a parent, and the check whether a kept file is still claimed, each read one
    // index range rather than every kept row of the workspace.
    #[test]
    fn a_lookup_by_a_kept_field_uses_its_index() {
        let (_dir, store) = store("plans");
        let plan = |sql: &str| -> String {
            store
                .read(|r| {
                    let mut stmt = r.conn().prepare(&format!("explain query plan {sql}"))?;
                    let rows = stmt.query_map([], |row| row.get::<_, String>(3))?;
                    Ok(rows.collect::<Result<Vec<_>, _>>()?.join("; "))
                })
                .unwrap()
        };
        let by_parent = plan(&format!(
            "select id, tbl, doc from importedRows where tbl = 'docMedia' and workspaceId = 'w' and {} = 'd' limit 10",
            kept_field("docId")
        ));
        assert!(by_parent.contains("USING INDEX importedRows_by_docId"), "{by_parent}");
        let claimed = plan(&format!(
            "select exists(select 1 from importedRows where tbl in ('docMedia', 'boardMedia', 'issueMedia')
             and {} = 'f')",
            kept_field("storageId")
        ));
        assert!(
            claimed.contains("USING INDEX importedRows_by_storageId (")
                || claimed.contains("USING COVERING INDEX importedRows_by_storageId ("),
            "{claimed}"
        );
    }
}
