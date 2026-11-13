//! Grants belong to the people module; slice.rs's shipped schema stays unchanged.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "people/001-members-kind-index",
            // Also required by the hosted export/purge parent walk.
            sql: concat!(
                key!("members", "workspaceId"),
                key!("members", "kind"),
                "create index members_by_workspaceId_and_kind on members ",
                "(ix_workspaceId_t, ix_workspaceId_v, ix_kind_t, ix_kind_v, created, id);\n",
            ),
        },
        Migration {
            name: "people/002-grants-workspace-project-index",
            // TS: hub/convex/schema.ts:506-513. projectId's keys already belong to slice/003.
            sql: concat!(
                key!("grants", "workspaceId"),
                "create index grants_by_workspaceId_and_projectId on grants ",
                "(ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::Members, "by_workspaceId_and_kind", &["workspaceId", "kind"]),
        Index::new(Table::Grants, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
    ],
};

#[cfg(test)]
mod tests {
    use crate::{connect, schema, temp_db, Doc, Index, Order, Store};
    use krnl_core::{Table, Viewer};

    #[test]
    fn existing_grants_gain_the_workspace_index_without_rewriting_rows() {
        let path = temp_db("people-grants-upgrade");
        let key = [71u8; 32];
        let before;
        let name = "people/002-grants-workspace-project-index";
        {
            let conn = connect(&path, &key).unwrap();
            conn.execute_batch("create table migrations (name text primary key, at real not null) without rowid")
                .unwrap();
            conn.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for migration in schema::migrations().filter(|m| m.name != name) {
                conn.execute_batch(migration.sql).unwrap();
                conn.execute("insert into migrations values (?1, 0)", [migration.name]).unwrap();
            }
            conn.execute_batch(
                r#"insert into grants(id,created,doc) values
                ('workspace',3,'{"workspaceId":"ws","memberId":"m"}'),
                ('project',2,'{"workspaceId":"ws","memberId":"m","projectId":"p"}'),
                ('explicit-null',1,'{"workspaceId":"ws","memberId":"m","projectId":null}'),
                ('foreign',0,'{"workspaceId":"other","memberId":"m","projectId":"p"}');"#,
            )
            .unwrap();
            before = conn
                .prepare("select id,created,doc from grants order by id")
                .unwrap()
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?)))
                .unwrap()
                .collect::<crate::rusqlite::Result<Vec<_>>>()
                .unwrap();
        }
        let store = Store::open(&path, &key).unwrap();
        let at = store
            .read(|r| {
                let rows = r
                    .conn()
                    .prepare("select id,created,doc from grants order by id")?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?)))?
                    .collect::<crate::rusqlite::Result<Vec<_>>>()?;
                assert_eq!(rows, before);
                let range = Index::get(Table::Grants, "by_workspaceId_and_projectId")?.eq("workspaceId", "ws");
                let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
                let (rows, _) =
                    r.walk(&range, Order::Asc, None)?.visible_page(&viewer, &|_: &Viewer, _: &Doc| true, 10);
                let ids: Vec<_> = rows.iter().map(|r| r.get()["_id"].as_str().unwrap()).collect();
                assert_eq!(ids, ["workspace", "explicit-null", "project"]);
                assert!(Index::get(Table::Grants, "by_memberId_and_projectId").is_ok());
                let changed: i64 = r.conn().query_row(
                    "select count(*) from migrations where name != ?1 and at != 0",
                    [name],
                    |r| r.get(0),
                )?;
                assert_eq!(changed, 0);
                Ok(r.conn().query_row("select at from migrations where name = ?1", [name], |r| r.get::<_, f64>(0))?)
            })
            .unwrap();
        drop(store);
        let reopened = Store::open(&path, &key).unwrap();
        let again = reopened
            .read(|r| {
                Ok(r.conn().query_row("select at from migrations where name = ?1", [name], |r| r.get::<_, f64>(0))?)
            })
            .unwrap();
        assert_eq!(again, at, "the grants-index migration ran twice");
    }
    #[test]
    fn old_members_gain_the_kind_index_without_rewriting_rows_or_migrations() {
        let path = temp_db("people-kind-upgrade");
        let key = [29u8; 32];
        let before;
        {
            let conn = connect(&path, &key).unwrap();
            conn.execute_batch("create table migrations (name text primary key, at real not null) without rowid")
                .unwrap();
            conn.pragma_update(None, "user_version", crate::NAMED).unwrap();
            // Model the named schema before these two unshipped module migrations existed.
            for migration in schema::migrations()
                .filter(|m| !m.name.starts_with("people/") && !m.name.starts_with("database_imports/"))
            {
                conn.execute_batch(migration.sql).unwrap();
                conn.execute("insert into migrations values (?1, 0)", [migration.name]).unwrap();
            }
            conn.execute_batch(
                "insert into members (id, created, doc) values
                ('human-late', 4, '{\"workspaceId\":\"ws\",\"kind\":\"human\",\"name\":\"Late\"}'),
                ('human-early', 1, '{\"workspaceId\":\"ws\",\"kind\":\"human\",\"name\":\"Early\"}'),
                ('agent', 3, '{\"workspaceId\":\"ws\",\"kind\":\"agent\"}'),
                ('legacy', 2, '{\"workspaceId\":\"ws\"}'),
                ('other', 0, '{\"workspaceId\":\"other\",\"kind\":\"human\"}');",
            )
            .unwrap();
            before = conn
                .prepare("select id, created, doc from members order by id")
                .unwrap()
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?)))
                .unwrap()
                .collect::<crate::rusqlite::Result<Vec<_>>>()
                .unwrap();
        }
        let store = Store::open(&path, &key).unwrap();
        let at = store
            .read(|r| {
                let rows = r
                    .conn()
                    .prepare("select id, created, doc from members order by id")?
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?)))?
                    .collect::<crate::rusqlite::Result<Vec<_>>>()?;
                assert_eq!(rows, before);
                let range = super::SCHEMA.indexes[0].eq("workspaceId", "ws");
                let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
                let (rows, _) = r.walk(&range, Order::Asc, None)?.visible_page(&viewer, &|_: &Viewer, _: &Doc| true, 10);
                let ids: Vec<_> = rows.iter().map(|r| r.get()["_id"].as_str().unwrap()).collect();
                assert_eq!(ids, ["legacy", "agent", "human-early", "human-late"]);
                let changed: i64 = r.conn().query_row(
                    "select count(*) from migrations where name not like 'people/%' and name not like 'database_imports/%' and at != 0",
                    [], |r| r.get(0),
                )?;
                assert_eq!(changed, 0);
                Ok(r.conn().query_row("select at from migrations where name = 'people/001-members-kind-index'", [], |r| r.get::<_, f64>(0))?)
            })
            .unwrap();
        drop(store);
        let reopened = Store::open(&path, &key).unwrap();
        let again = reopened
            .read(|r| {
                Ok(r.conn().query_row(
                    "select at from migrations where name = 'people/001-members-kind-index'",
                    [],
                    |r| r.get::<_, f64>(0),
                )?)
            })
            .unwrap();
        assert_eq!(again, at, "the people migration ran twice");
    }
}
