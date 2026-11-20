//! The database forms module's table (hub/convex/schema.ts:181-198): a database's public forms, each with the
//! member its answers are made by and, once a person publishes it, the hash of its link's token. The table
//! number is the hub's (hub/server/engine/registry.ts:71).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "database_forms/001-tables",
        sql: concat!(
            "create table databaseForms (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseForms", "databaseId"),
            key!("databaseForms", "tokenHash"),
            "create index databaseForms_by_databaseId on databaseForms (ix_databaseId_t, ix_databaseId_v, created, id);\n",
            "create index databaseForms_by_tokenHash on databaseForms (ix_tokenHash_t, ix_tokenHash_v, created, id)",
        ),
    }, Migration {
        name: "database_forms/002-durable-form-limits",
        // Private per-profile state, outside domain rows and their change log.
        sql: "create table databaseFormLimits (
            name text not null,
            key text not null,
            value real not null,
            ts real not null,
            primary key (name, key)
        ) without rowid",
    }],
    indexes: &[
        Index::new(Table::DatabaseForms, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseForms, "by_tokenHash", &["tokenHash"]),
    ],
};

#[cfg(test)]
mod tests {
    use super::super::migrations;
    use crate::{connect, temp_db, Store};

    const ADDED: &str = "database_forms/002-durable-form-limits";
    const FORM: &str = " {\"name\":\"Existing form\",\"databaseId\":\"database\",\"enabled\":false}\n";

    // Native only: a profile made before the limits table opens with it empty, its forms as they were, and the
    // migration recorded once.
    #[test]
    fn an_old_profile_opens_with_the_limits_table_empty_and_its_forms_intact() {
        let path = temp_db("form-limits-upgrade");
        let key = [62; 32];
        {
            let c = connect(&path, &key).unwrap();
            c.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            c.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for m in migrations().filter(|m| m.name != ADDED) {
                c.execute_batch(m.sql).unwrap();
                c.execute("insert into migrations values(?1,42.25)", [m.name]).unwrap();
            }
            c.execute("insert into databaseForms(id,created,doc) values('old-form',12.5,?1)", [FORM]).unwrap();
        }
        let store = Store::open(&path, &key).unwrap();
        store
            .read(|r| {
                let c = r.conn();
                let form = c.query_row("select created,doc from databaseForms where id='old-form'", [], |r| {
                    Ok((r.get::<_, f64>(0)?, r.get::<_, String>(1)?))
                })?;
                assert_eq!(form, (12.5, FORM.to_owned()));
                assert_eq!(c.query_row("select count(*) from databaseFormLimits", [], |r| r.get::<_, i64>(0))?, 0);
                let recorded =
                    c.query_row("select count(*) from migrations where name=?1", [ADDED], |r| r.get::<_, i64>(0))?;
                assert_eq!(recorded, 1);
                Ok(())
            })
            .unwrap();
    }
}
