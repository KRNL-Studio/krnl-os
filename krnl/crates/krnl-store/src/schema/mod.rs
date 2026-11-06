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

use crate::Index;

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

mod access;
mod agent_api;
mod agent_sessions;
mod client_errors;
mod import;
mod inbox;
mod live_sessions;
mod run_issues;
mod run_limits;
mod run_refusals;
mod runs;
mod scheduler;
mod slice;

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
    &access::SCHEMA,
    &agent_api::SCHEMA,
    &scheduler::SCHEMA,
    &live_sessions::SCHEMA,
    &inbox::SCHEMA,
    &client_errors::SCHEMA,
    &import::SCHEMA,
    &run_refusals::SCHEMA,
    &run_limits::SCHEMA,
    &agent_sessions::SCHEMA,
    &runs::SCHEMA,
    &run_issues::SCHEMA,
];

/// Every Convex index any module declares.
pub fn indexes() -> impl Iterator<Item = &'static Index> {
    SCHEMAS.iter().flat_map(|s| s.indexes)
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
    }
}
