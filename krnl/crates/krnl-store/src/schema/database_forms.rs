//! The database forms module's table (hub/convex/schema.ts:181-198): a database's public forms, each with the
//! member its answers are made by. Publication tokens are kept in private profile state. The table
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
    }, Migration {
        name: "database_forms/003-local-publication",
        sql: "create table databaseFormPublications (
            formId text primary key,
            publicationId text not null,
            token text,
            tokenHash text not null
        ) without rowid;
        create index databaseFormPublications_by_tokenHash on databaseFormPublications(tokenHash);
        insert into databaseFormPublications
            select id, id, case when json_type(doc, '$.token') = 'text'
                and length(doc ->> '$.token') = 64 and (doc ->> '$.token') not glob '*[^0-9a-f]*'
                then doc ->> '$.token' end, doc ->> '$.tokenHash' from databaseForms
            where json_type(doc, '$.tokenHash') = 'text' and length(doc ->> '$.tokenHash') = 64
                and (doc ->> '$.tokenHash') not glob '*[^0-9a-f]*';
        update databaseForms set doc = json_remove(doc, '$.token', '$.tokenHash')
            where json_type(doc, '$.token') is not null or json_type(doc, '$.tokenHash') is not null;
        delete from ops where tbl = 10131 and field in ('token', 'tokenHash');
        drop index databaseForms_by_tokenHash;
        alter table databaseForms drop column ix_tokenHash_v;
        alter table databaseForms drop column ix_tokenHash_t;
        create trigger databaseFormPublications_delete after delete on databaseForms
            begin delete from databaseFormPublications where formId = old.id; end;",
    }],
    indexes: &[
        Index::new(Table::DatabaseForms, "by_databaseId", &["databaseId"]),
    ],
};

#[cfg(test)]
mod tests {
    use super::super::migrations;
    use crate::{connect, temp_db, Store};

    const ADDED: &str = "database_forms/002-durable-form-limits";
    const LOCAL: &str = "database_forms/003-local-publication";
    const FORM: &str = " {\"name\":\"Existing form\",\"databaseId\":\"database\",\"enabled\":false}\n";

    // Native only: a profile made before the limits table opens with it empty, its forms as they were, and the
    // migration recorded once.
    #[test]
    fn an_old_profile_opens_with_the_limits_table_empty_and_its_forms_intact() {
        let (_path_dir, path) = temp_db("form-limits-upgrade");
        let key = [62; 32];
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for m in migrations().filter(|m| m.name != ADDED) {
                tx.execute_batch(m.sql).unwrap();
                tx.execute("insert into migrations values(?1,42.25)", [m.name]).unwrap();
            }
            tx.execute("insert into databaseForms(id,created,doc) values('old-form',12.5,?1)", [FORM]).unwrap();
            tx.commit().unwrap();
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

    #[test]
    fn publication_upgrade_keeps_the_live_secret_out_of_rows_and_legacy_ops() {
        let (_path_dir, path) = temp_db("form-publication-upgrade");
        let key = [63; 32];
        let token = "1".repeat(64);
        let hash = "2".repeat(64);
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for m in migrations().filter(|m| m.name != LOCAL) {
                tx.execute_batch(m.sql).unwrap();
                tx.execute("insert into migrations values(?1,42.25)", [m.name]).unwrap();
            }
            let doc = serde_json::json!({"enabled": true, "token": token, "tokenHash": hash, "name": "Existing form"});
            tx.execute("insert into databaseForms values('old-form',12.5,?1)", [doc.to_string()]).unwrap();
            tx.execute(
                "insert into ops(hlc,tbl,id,field,value) values ('legacy',10131,'old-form','token',?1)",
                [serde_json::json!(token).to_string()],
            )
            .unwrap();
            tx.commit().unwrap();
        }
        for _ in 0..2 {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    let c = r.conn();
                    let doc: String = c.query_row("select doc from databaseForms", [], |row| row.get(0))?;
                    assert_eq!(
                        serde_json::from_str::<serde_json::Value>(&doc)?,
                        serde_json::json!({
                            "enabled": true, "name": "Existing form"
                        })
                    );
                    let kept = c.query_row("select token,tokenHash from databaseFormPublications", [], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })?;
                    assert_eq!(kept, (token.clone(), hash.clone()));
                    Ok(())
                })
                .unwrap();
            assert!(store.ops_since(0, 100).unwrap().0.is_empty());
        }
    }
}
