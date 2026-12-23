//! Record when the release has opened a profile, even if its predecessor has the same tables.

use super::{Migration, Schema};

const NAME: &str = "release/001-v0-1-0-profile";

pub(super) static SCHEMA: Schema = Schema {
    // The named migration record supplies the downgrade guard. No app rows need rewriting.
    migrations: &[Migration { name: NAME, sql: "select 1" }],
    indexes: &[],
};

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use crate::{connect, schema, temp_db, Store, Table};

    use super::NAME;

    #[test]
    fn upgrade_records_release_boundary_without_rewriting_old_workspace() {
        let (_path_dir, path) = temp_db("release-boundary-upgrade");
        let key = [67u8; 32];
        let id = krnl_core::id::new_id(Table::Workspaces);
        let doc = r#"{"name":"Pre-release workspace","color":"blue"}"#;
        let old_names: Vec<_> = schema::migrations().filter(|m| m.name != NAME).collect();
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch(
                "create table migrations (name text primary key, at real not null) without rowid;
                 pragma user_version = 1000;",
            )
            .unwrap();
            for migration in &old_names {
                tx.execute_batch(schema::deletions::sql(&tx, migration).unwrap()).unwrap();
                tx.execute("insert into migrations (name, at) values (?1, 1)", [migration.name]).unwrap();
            }
            tx.execute("insert into workspaces (id, created, doc) values (?1, 2, ?2)", (&id, doc)).unwrap();
            tx.commit().unwrap();
        }

        let migrated = || {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    let workspace = r.get(Table::Workspaces, &id)?.unwrap();
                    assert_eq!(workspace["name"], "Pre-release workspace");
                    let raw: String =
                        r.conn().query_row("select doc from workspaces where id = ?1", [&id], |row| row.get(0))?;
                    assert_eq!(raw, doc);
                    let entries = r
                        .conn()
                        .prepare("select name, at from migrations")?
                        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?)))?
                        .collect::<rusqlite::Result<BTreeMap<_, _>>>()?;
                    Ok(entries)
                })
                .unwrap()
        };
        let first = migrated();
        assert!(first.contains_key(NAME), "the upgraded profile remained readable by the previous catalog");
        assert!(old_names.iter().all(|migration| first.get(migration.name) == Some(&1.0)));
        assert_eq!(first, migrated(), "reopening rewrote the release migration record");
    }
}
