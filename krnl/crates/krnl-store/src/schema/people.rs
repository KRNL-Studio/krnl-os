//! The people module owns members (slice.rs). Imports walk this hosted index in kind order.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "people/001-members-kind-index",
        sql: concat!(
            key!("members", "workspaceId"),
            key!("members", "kind"),
            "create index members_by_workspaceId_and_kind on members (ix_workspaceId_t, ix_workspaceId_v, ix_kind_t, ix_kind_v, created, id);\n",
        ),
    }],
    indexes: &[Index::new(Table::Members, "by_workspaceId_and_kind", &["workspaceId", "kind"])],
};

#[cfg(test)]
mod tests {
    use crate::{connect, schema, temp_db, Doc, Order, Store};
    use krnl_core::Viewer;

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
