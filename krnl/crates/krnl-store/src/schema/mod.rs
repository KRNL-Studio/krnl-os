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
}
