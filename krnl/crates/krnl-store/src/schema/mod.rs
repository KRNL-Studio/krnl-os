//! The schema, owned per module. Each module that stores rows has its own file here with its own
//! `Schema`: the migrations it owns, named `<owner>/<nnn>-<what>`, and the Convex indexes it
//! declares. A database records each migration it has run by name (the `migrations` table), and
//! runs the others when it opens, owner by owner in `SCHEMAS` order, in list order within an owner.
//! Never edit or rename a migration that has shipped, or one another module owns: add a new one in
//! your own file.
//!
//! Each kind of row has its own table: its id, its creation time and the row as JSON. A field a
//! listing filters on gets an index on that field, so the expression in the index and in the query
//! must match (`docs::field`). An optional field needs no migration; an index does.
//!
//! An index the API walks in Convex's order (`index.rs`) keeps two virtual columns per field, made
//! by `key!`: computed from the row's JSON when an index needs them, never stored in the row. To
//! add one, declare it in your module's `indexes` and add its columns and index in a migration of
//! the same module; a test fails until the two agree.
//!
//! A search index (`search.rs`) is declared in `SEARCH_INDEXES` beside the schema of the module
//! that owns it, and its words table and triggers are made by `search!` in a migration of that
//! module, which also fills the table from the rows already there. Here too a test fails until the
//! two agree.

use crate::{Index, SearchIndex};

/// The columns an index keeps for a field of the row: `ix_<field>_t`, the kind of value in Convex's
/// order (absent, null, number, boolean, string, array, object), and `ix_<field>_v`, the value
/// (0 when absent or null). Strings compare by their bytes (SQLite's binary collation).
macro_rules! key {
    ($table:literal, $field:literal) => {
        concat!(
            "alter table ",
            $table,
            " add column ix_",
            $field,
            "_t as (case json_type(doc, '$.",
            $field,
            "')",
            " when 'null' then 1 when 'integer' then 2 when 'real' then 2 when 'false' then 3 when 'true' then 3",
            " when 'text' then 4 when 'array' then 5 when 'object' then 6 else 0 end) virtual;\n",
            "alter table ",
            $table,
            " add column ix_",
            $field,
            "_v as (ifnull(doc ->> '$.",
            $field,
            "', 0)) virtual;\n"
        )
    };
}

/// The words table of a search index on `$table` that searches `$field`, and the triggers that keep
/// it in step with every write to the table, then the words of the rows already there (`search.rs`).
/// The triggers call `krnl_search_lexemes`, which every connection has (`search::register`). An update
/// that leaves the field's JSON as it was leaves its words alone: the same JSON is the same text.
// Laid out by hand, a statement to a few lines: rustfmt would put each piece on a line of its own.
#[rustfmt::skip]
macro_rules! search {
    ($table:literal, $name:literal, $field:literal) => {
        concat!(
            "create table ", $table, "_", $name,
            " (lexeme text not null, id text not null, primary key (lexeme, id)) without rowid;\n",

            "create trigger ", $table, "_", $name, "_insert after insert on ", $table, " begin",
            " insert or ignore into ", $table, "_", $name, " (lexeme, id)",
            " select value, new.id from json_each(krnl_search_lexemes(new.doc -> '$.", $field, "')); end;\n",

            "create trigger ", $table, "_", $name, "_update after update of doc on ", $table,
            " when old.doc -> '$.", $field, "' is not new.doc -> '$.", $field, "' begin",
            " delete from ", $table, "_", $name, " where id = old.id and lexeme in",
            " (select value from json_each(krnl_search_lexemes(old.doc -> '$.", $field, "')));",
            " insert or ignore into ", $table, "_", $name, " (lexeme, id)",
            " select value, new.id from json_each(krnl_search_lexemes(new.doc -> '$.", $field, "')); end;\n",

            "create trigger ", $table, "_", $name, "_delete after delete on ", $table, " begin",
            " delete from ", $table, "_", $name, " where id = old.id and lexeme in",
            " (select value from json_each(krnl_search_lexemes(old.doc -> '$.", $field, "'))); end;\n",

            "insert or ignore into ", $table, "_", $name, " (lexeme, id)",
            " select w.value, t.id from ", $table, " t, json_each(krnl_search_lexemes(t.doc -> '$.", $field, "')) w;\n"
        )
    };
}

mod access;
mod agent_api;
mod agent_sessions;
mod board_comments;
mod boards;
mod chat;
mod client_errors;
mod database_forms;
mod database_imports;
mod database_relations;
mod databases;
mod deletions;
mod device_sign_ins;
mod devmode;
mod docs;
mod files_access;
mod github;
mod history;
mod import;
pub use import::{kept_field, KEPT_FIELDS};
mod inbox;
mod issue_bulk;
mod issue_moves;
mod issue_views;
mod issues;
mod keys;
mod live_sessions;
mod mcp_oauth;
mod people;
mod projects;
mod reviews;
mod rooms;
mod run_issues;
mod run_limits;
mod run_refusals;
mod runs;
mod scheduler;
#[cfg(test)]
mod search_test;
mod slice;
mod storage;
mod working_rules;

/// One migration: its name, `<owner>/<nnn>-<what>`, and its SQL.
pub struct Migration {
    pub name: &'static str,
    pub sql: &'static str,
}

/// One module's part of the schema: the migrations it owns, each named `<module>/<nnn>-<what>`,
/// and the Convex indexes it declares.
pub struct Schema {
    pub migrations: &'static [Migration],
    pub indexes: &'static [Index],
}

#[cfg(test)]
impl Schema {
    /// The module that owns it: the prefix of its first migration's name.
    pub(crate) fn owner(&self) -> &'static str {
        self.migrations.first().and_then(|m| m.name.split_once('/')).map_or("", |(o, _)| o)
    }
}

/// Every module's schema, in the order their migrations run. A module adds one line, after the
/// modules whose tables its migrations touch.
pub static SCHEMAS: &[&Schema] = &[
    &slice::SCHEMA,
    &people::SCHEMA,
    &access::SCHEMA,
    &agent_api::SCHEMA,
    &scheduler::SCHEMA,
    &live_sessions::SCHEMA,
    &inbox::SCHEMA,
    &client_errors::SCHEMA,
    &import::SCHEMA,
    &github::SCHEMA,
    &run_refusals::SCHEMA,
    &run_limits::SCHEMA,
    &issue_bulk::SCHEMA,
    &issue_views::SCHEMA,
    &history::SCHEMA,
    &projects::SCHEMA,
    &keys::SCHEMA,
    &rooms::SCHEMA,
    &storage::SCHEMA,
    &agent_sessions::SCHEMA,
    &runs::SCHEMA,
    &mcp_oauth::SCHEMA,
    &device_sign_ins::SCHEMA,
    &docs::SCHEMA,
    &devmode::SCHEMA,
    &run_issues::SCHEMA,
    &files_access::SCHEMA,
    &databases::SCHEMA,
    &database_relations::SCHEMA,
    &database_forms::SCHEMA,
    &database_imports::SCHEMA,
    &issues::SCHEMA,
    &chat::SCHEMA,
    &deletions::SCHEMA,
    &issue_moves::SCHEMA,
    &boards::SCHEMA,
    &board_comments::SCHEMA,
    &reviews::SCHEMA,
    &working_rules::SCHEMA,
    #[cfg(test)]
    &search_test::SCHEMA,
];

/// Every Convex index any module declares.
pub fn indexes() -> impl Iterator<Item = &'static Index> {
    SCHEMAS.iter().flat_map(|s| s.indexes)
}

/// Every search index, each beside the schema of the module that declares it, whose migrations
/// make its words table with `search!`. A module adds one line.
pub static SEARCH_INDEXES: &[(&Schema, &SearchIndex)] = &[
    (&history::SCHEMA, &history::TEXT),
    (&history::SCHEMA, &history::LABELS),
    (&history::SCHEMA, &history::ITEMS),
    (&docs::SCHEMA, &docs::MARKDOWN),
    (&docs::SCHEMA, &docs::TAIL),
    (&docs::SCHEMA, &docs::TITLE),
    (&databases::SCHEMA, &databases::SEARCH_TEXT),
    (&issues::SCHEMA, &issues::TITLE),
    (&chat::SCHEMA, &chat::BODY),
    #[cfg(test)]
    (&search_test::SCHEMA, &search_test::BODY),
];

/// Every search index any module declares.
pub fn search_indexes() -> impl Iterator<Item = &'static SearchIndex> {
    SEARCH_INDEXES.iter().map(|&(_, index)| index)
}

/// Every migration, in the order they run.
pub fn migrations() -> impl Iterator<Item = &'static Migration> {
    SCHEMAS.iter().flat_map(|s| s.migrations)
}

/// The migrations a database from before names counted in `user_version`, in that order.
pub(crate) fn counted() -> &'static [Migration] {
    slice::SCHEMA.migrations
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_migration_is_named_once_by_its_owner_in_order() {
        let mut names = std::collections::HashSet::new();
        let mut owners = std::collections::HashSet::new();
        for schema in SCHEMAS {
            let owner = schema.owner();
            assert!(owners.insert(owner), "two schemas name their migrations {owner}/");
            let mut last = "";
            for m in schema.migrations {
                assert!(names.insert(m.name), "{} is named twice", m.name);
                assert!(m.name.starts_with(&format!("{owner}/")), "{} is in {owner}'s list", m.name);
                assert!(m.name > last, "{} comes after {last} in {owner}'s list", m.name);
                last = m.name;
            }
        }
    }

    #[test]
    fn each_index_is_declared_by_one_module() {
        let mut seen = std::collections::HashSet::new();
        for index in indexes() {
            assert!(seen.insert((index.table(), index.name())), "{} is declared twice", index.sql_name());
        }
        // Convex keeps one namespace of index names per table, search indexes included.
        for index in search_indexes() {
            assert!(seen.insert((index.table(), index.name())), "{} is declared twice", index.sql_name());
        }
    }

    #[test]
    fn named_upgrade_adds_all_eight_export_parent_indexes_without_rewriting_rows_or_migrations() {
        use crate::{connect, rusqlite, temp_db, Doc, Order, Store};
        use krnl_core::{Table, Viewer};
        use serde_json::{json, Value};

        fn rows(conn: &rusqlite::Connection, table: Table) -> Vec<(String, f64, String)> {
            conn.prepare(&format!("select id,created,doc from {} order by id", table.name()))
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        }
        fn ran(conn: &rusqlite::Connection) -> Vec<(String, f64)> {
            conn.prepare("select name,at from migrations order by name")
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        }

        let added = [
            "projects/002-export-parent-index",
            "chat/002-export-parent-indexes",
            "issues/002-export-parent-indexes",
            "runs/003-export-parent-indexes",
        ];
        let tables: &[(Table, &[&str], bool)] = &[
            (Table::Projects, &["workspaceId", "order"], false),
            (Table::Channels, &["folderId"], true),
            (Table::Messages, &["workspaceId", "channelId"], false),
            (Table::Issues, &["folderId"], true),
            (Table::IssueActivity, &["issueId"], false),
            (Table::Runs, &["channelId", "projectId"], true),
        ];
        let indexes = [
            (Table::Projects, "by_workspaceId_and_order"),
            (Table::Channels, "by_folderId"),
            (Table::Messages, "by_workspaceId"),
            (Table::Messages, "by_channelId"),
            (Table::Issues, "by_folderId"),
            (Table::IssueActivity, "by_issueId"),
            (Table::Runs, "by_channelId"),
            (Table::Runs, "by_projectId"),
        ];
        let path = temp_db("export-parent-index-upgrade");
        let key = [73u8; 32];
        let before;
        let old_migrations;
        {
            let conn = connect(&path, &key).unwrap();
            conn.execute_batch("create table migrations (name text primary key, at real not null) without rowid")
                .unwrap();
            conn.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for migration in migrations().filter(|m| !added.contains(&m.name)) {
                conn.execute_batch(migration.sql).unwrap();
                conn.execute("insert into migrations values (?1, 42.25)", [migration.name]).unwrap();
            }
            for &(table, fields, optional) in tables {
                for (id, created) in [
                    ("late", 4.75),
                    ("tie-b", 2.5),
                    ("tie-a", 2.5),
                    ("early", 1.25),
                    ("other", 0.5),
                    ("higher", 0.25),
                    ("absent", 90.0),
                    ("null", 80.0),
                ] {
                    if (!optional && matches!(id, "absent" | "null")) || (table != Table::Projects && id == "higher") {
                        continue;
                    }
                    let mut doc = json!({"label": id});
                    for field in fields {
                        if id != "absent" {
                            doc[*field] = match (id, *field) {
                                ("null", _) => Value::Null,
                                ("higher", "order") => json!(10),
                                (_, "order") => json!(2),
                                ("other", _) => json!("z-other"),
                                _ => json!("parent"),
                            };
                        }
                    }
                    conn.execute(
                        &format!("insert into {} (id,created,doc) values (?1,?2,?3)", table.name()),
                        rusqlite::params![id, created, format!(" {doc}\n")],
                    )
                    .unwrap();
                }
            }
            before = tables.iter().map(|&(t, _, _)| rows(&conn, t)).collect::<Vec<_>>();
            old_migrations = ran(&conn);
        }
        let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
        let mut first_migrations = None;
        for _ in 0..2 {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    for (i, &(table, _, _)) in tables.iter().enumerate() {
                        assert_eq!(rows(r.conn(), table), before[i], "{} rows changed", table.name());
                    }
                    for (table, name) in indexes {
                        let index = Index::get(table, name)?;
                        let optional = tables.iter().find(|&&(t, _, _)| t == table).unwrap().2;
                        let mut expected = vec!["early", "tie-a", "tie-b", "late"];
                        if table == Table::Projects {
                            expected.push("higher"); // Numeric order 2 precedes 10, regardless of creation time.
                        }
                        let range = index.eq(index.fields()[0], "parent");
                        for order in [Order::Asc, Order::Desc] {
                            let (page, _) =
                                r.walk(&range, order, None)?.visible_page(&viewer, &|_: &Viewer, _: &Doc| true, 20);
                            let ids: Vec<_> = page.iter().map(|d| d.get()["_id"].as_str().unwrap()).collect();
                            assert_eq!(ids, expected, "{} parent order", index.sql_name());
                            expected.reverse();
                        }
                        expected.push("other");
                        if optional {
                            expected.splice(0..0, ["absent", "null"]);
                        }
                        let (page, _) = r.walk(&index.all(), Order::Asc, None)?.visible_page(
                            &viewer,
                            &|_: &Viewer, _: &Doc| true,
                            20,
                        );
                        let ids: Vec<_> = page.iter().map(|d| d.get()["_id"].as_str().unwrap()).collect();
                        assert_eq!(ids, expected, "{} typed order", index.sql_name());
                    }
                    let now = ran(r.conn());
                    assert_eq!(now.len(), old_migrations.len() + added.len());
                    for old in &old_migrations {
                        assert!(now.contains(old), "old migration changed: {}", old.0);
                    }
                    for name in added {
                        assert!(now.iter().any(|(n, at)| n == name && *at > 42.25));
                    }
                    if let Some(first) = &first_migrations {
                        assert_eq!(&now, first, "reopen reran a migration");
                    }
                    first_migrations = Some(now);
                    Ok(())
                })
                .unwrap();
        }
    }
}

#[cfg(test)]
mod attachment_upload_tests {
    use super::*;
    use crate::rusqlite::params;
    use crate::{connect, temp_db, Store};

    #[test]
    fn storage_named_document_upload_upgrade_preserves_files_nonces_migration_records_and_reopens() {
        let path = temp_db("document-upload-upgrade");
        let key = [57; 32];
        let added = "storage/002-document-uploads";
        let before;
        {
            let c = connect(&path, &key).unwrap();
            c.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            c.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for m in migrations().filter(|m| m.name != added) {
                c.execute_batch(m.sql).unwrap();
                c.execute("insert into migrations values(?1,42.25)", [m.name]).unwrap();
            }
            c.execute(
                "insert into _storage(id,created,doc) values('old',12.5,?1)",
                [r#"{"path":"old-path","size":3,"workspaceId":"workspace"}"#],
            )
            .unwrap();
            c.execute("insert into fileChunks values('old-path',0,?1)", [b"old".as_slice()]).unwrap();
            c.execute("insert into fileUploadNonces values('old-nonce',13.5)", []).unwrap();
            before = c.query_row("select count(*) from migrations", [], |r| r.get::<_, i64>(0)).unwrap();
        }
        for reopen in 0..2 {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    let c = r.conn();
                    assert_eq!(c.query_row("select count(*) from migrations", [], |r| r.get::<_, i64>(0))?, before + 1);
                    assert_eq!(
                        c.query_row("select count(*) from migrations where name<>?1 and at<>42.25", [added], |r| r
                            .get::<_, i64>(0))?,
                        0
                    );
                    assert_eq!(
                        c.query_row("select bytes from fileChunks where id='old-path'", [], |r| r
                            .get::<_, Vec<u8>>(0))?,
                        b"old"
                    );
                    assert_eq!(
                        c.query_row("select created from fileUploadNonces where nonce='old-nonce'", [], |r| r
                            .get::<_, f64>(0))?,
                        13.5
                    );
                    assert_eq!(
                        c.query_row("select created from _storage where id='old'", [], |r| r.get::<_, f64>(0))?,
                        12.5
                    );
                    assert_eq!(c.query_row("select count(*) from ops", [], |r| r.get::<_, i64>(0))?, 0);
                    if reopen == 1 {
                        assert_eq!(
                            c.query_row("select content from fileUploadChunks where upload_id='new'", [], |r| r
                                .get::<_, Vec<u8>>(0))?,
                            b"pending"
                        );
                    }
                    Ok(())
                })
                .unwrap();
            if reopen == 0 {
                store.write(|w| {
                    w.conn().execute("insert into fileUploads(id,key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,expires_at) values('new','key-hash','owner-hash','doc','member','workspace','n','text/plain',7,'sha',9999999999999)",[])?;
                    w.conn().execute("insert into fileUploadChunks values('new',0,?1,'sha')",[b"pending".as_slice()])?;
                    w.conn().execute("insert into fileUploadUsers values('new','user')",[])?;
                    Ok(())
                }).unwrap();
            } else {
                store
                    .write(|w| {
                        w.conn().execute("delete from fileUploads where id=?1", params!["new"])?;
                        for table in ["fileUploadChunks", "fileUploadUsers"] {
                            assert_eq!(
                                w.conn()
                                    .query_row(&format!("select count(*) from {table}"), [], |r| r.get::<_, i64>(0))?,
                                0
                            );
                        }
                        Ok(())
                    })
                    .unwrap();
            }
        }
        assert!(Store::open(&path, &[58; 32]).is_err());
        assert!(!krnl_core::Table::ALL
            .iter()
            .any(|t| ["fileUploads", "fileUploadChunks", "fileUploadUsers"].contains(&t.name())));
    }
}

#[cfg(test)]
mod form_limit_tests {
    use super::*;
    use crate::{connect, rusqlite, temp_db, Store};
    use krnl_core::Table;

    const ADDED: &str = "database_forms/002-durable-form-limits";
    const FORM: &str = " {\"name\":\"Existing form\",\"databaseId\":\"database\",\"enabled\":false}\n";

    fn ran(c: &rusqlite::Connection) -> Vec<(String, f64)> {
        c.prepare("select name,at from migrations order by name")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    fn seed_op(c: &rusqlite::Connection) {
        c.execute("insert into ops(seq,hlc,tbl,id,field,value) values(7,'fixture-hlc',?1,'old-form','name','\"Existing form\"')", [Table::DatabaseForms.number()]).unwrap();
    }

    fn assert_op(c: &rusqlite::Connection) {
        let op: (i64, String, u32, String, String, String) = c
            .query_row("select seq,hlc,tbl,id,field,value from ops", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
            })
            .unwrap();
        assert_eq!(
            op,
            (
                7,
                "fixture-hlc".into(),
                Table::DatabaseForms.number(),
                "old-form".into(),
                "name".into(),
                "\"Existing form\"".into()
            )
        );
    }

    fn assert_private(c: &rusqlite::Connection) {
        assert!(!Table::ALL.iter().any(|t| t.name() == "databaseFormLimits"));
        assert!(!indexes().any(|i| i.table().name() == "databaseFormLimits"));
        let sql: String =
            c.query_row("select sql from sqlite_master where name='databaseFormLimits'", [], |r| r.get(0)).unwrap();
        assert!(sql.contains("primary key (name, key)"));
        assert!(sql.ends_with("without rowid"));
        let plan: String = c
            .query_row(
                "explain query plan select value,ts from databaseFormLimits where name=?1 and key=?2",
                ["formIP", "hash"],
                |r| r.get(3),
            )
            .unwrap();
        assert!(plan.contains("SEARCH databaseFormLimits USING PRIMARY KEY (name=? AND key=?)"), "{plan}");
    }

    #[test]
    fn form_limits_named_upgrade_preserves_forms_ops_and_migration_records_and_reopens() {
        let path = temp_db("form-limits-named-upgrade");
        let key = [62; 32];
        let old;
        {
            let c = connect(&path, &key).unwrap();
            c.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            c.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for m in migrations().filter(|m| m.name != ADDED) {
                c.execute_batch(m.sql).unwrap();
                c.execute("insert into migrations values(?1,42.25)", [m.name]).unwrap();
            }
            c.execute("insert into databaseForms(id,created,doc) values('old-form',12.5,?1)", [FORM]).unwrap();
            seed_op(&c);
            old = ran(&c);
        }
        let mut first = None;
        for reopen in 0..2 {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    let c = r.conn();
                    assert_eq!(
                        c.query_row("select created,doc from databaseForms where id='old-form'", [], |r| Ok((
                            r.get::<_, f64>(0)?,
                            r.get::<_, String>(1)?
                        )))?,
                        (12.5, FORM.into())
                    );
                    assert_op(c);
                    assert_private(c);
                    let now = ran(c);
                    assert_eq!(now.len(), old.len() + 1);
                    assert!(old.iter().all(|m| now.contains(m)), "old migration name or timestamp changed");
                    assert_eq!(now.iter().filter(|(name, _)| name == ADDED).count(), 1);
                    if let Some(first) = &first {
                        assert_eq!(&now, first, "reopen reran a migration");
                    }
                    first = Some(now);
                    let expected = if reopen == 0 { None } else { Some((0.25, 1234.5)) };
                    use rusqlite::OptionalExtension;
                    assert_eq!(
                        c.query_row(
                            "select value,ts from databaseFormLimits where name='formIP' and key='hash'",
                            [],
                            |r| Ok((r.get::<_, f64>(0)?, r.get::<_, f64>(1)?))
                        )
                        .optional()?,
                        expected
                    );
                    Ok(())
                })
                .unwrap();
            if reopen == 0 {
                store
                    .write(|w| {
                        w.conn().execute(
                            "insert into databaseFormLimits(name,key,value,ts) values('formIP','hash',0.25,1234.5)",
                            [],
                        )?;
                        assert!(w
                            .conn()
                            .execute(
                                "insert into databaseFormLimits(name,key,value,ts) values('formIP','hash',8,9)",
                                []
                            )
                            .is_err());
                        Ok(())
                    })
                    .unwrap();
            }
        }
    }

    #[test]
    fn form_limits_fresh_and_counted_upgrades_are_private_empty_and_idempotent() {
        for counted_version in [0, 3] {
            let path = temp_db("form-limits-fresh-counted");
            let key = [63; 32];
            if counted_version != 0 {
                let c = connect(&path, &key).unwrap();
                for m in counted().iter().take(counted_version) {
                    c.execute_batch(m.sql).unwrap();
                }
                c.pragma_update(None, "user_version", counted_version).unwrap();
                c.execute("insert into issues(id,created,doc) values('old-issue',5.5,' {\"title\":\"Kept\"}\n')", [])
                    .unwrap();
                seed_op(&c);
            }
            let mut first = None;
            for _ in 0..2 {
                let store = Store::open(&path, &key).unwrap();
                store
                    .read(|r| {
                        let c = r.conn();
                        assert_private(c);
                        assert_eq!(
                            c.query_row("select count(*) from databaseFormLimits", [], |r| r.get::<_, i64>(0))?,
                            0
                        );
                        assert_eq!(c.query_row("pragma user_version", [], |r| r.get::<_, i64>(0))?, crate::NAMED);
                        let now = ran(c);
                        assert_eq!(now.len(), migrations().count());
                        if let Some(first) = &first {
                            assert_eq!(&now, first);
                        }
                        first = Some(now);
                        if counted_version != 0 {
                            assert_op(c);
                            assert_eq!(
                                c.query_row("select created,doc from issues where id='old-issue'", [], |r| Ok((
                                    r.get::<_, f64>(0)?,
                                    r.get::<_, String>(1)?
                                )))?,
                                (5.5, " {\"title\":\"Kept\"}\n".into())
                            );
                        } else {
                            assert_eq!(c.query_row("select count(*) from ops", [], |r| r.get::<_, i64>(0))?, 0);
                        }
                        Ok(())
                    })
                    .unwrap();
            }
        }
    }
}
