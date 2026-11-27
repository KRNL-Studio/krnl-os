//! The people module owns members (slice.rs). Imports walk this hosted index in kind order.
use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "people/001-members-kind-index",
            sql: concat!(
                key!("members", "workspaceId"),
                key!("members", "kind"),
                "create index members_by_workspaceId_and_kind on members (ix_workspaceId_t, ix_workspaceId_v, ix_kind_t, ix_kind_v, created, id);\n",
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
        Migration {
            name: "people/003-members-user-workspace-index",
            sql: concat!(
                key!("members", "userId"),
                "create index members_by_userId_and_workspaceId on members",
                " (ix_userId_t, ix_userId_v, ix_workspaceId_t, ix_workspaceId_v, created, id);",
            ),
        },
        Migration {
            name: "people/004-members-runner-indexes",
            // TS: hub/convex/schema.ts, by_workspaceId_and_name and by_workspaceId_and_agentKeyId_and_hostId.
            sql: concat!(
                key!("members", "name"),
                "create index members_by_workspaceId_and_name on members (ix_workspaceId_t, ix_workspaceId_v, ix_name_t, ix_name_v, created, id);\n",
                key!("members", "agent_keyId", "agent.keyId"),
                key!("members", "agent_hostId", "agent.hostId"),
                "create index members_by_workspaceId_and_agentKeyId_and_hostId on members (",
                "ix_workspaceId_t, ix_workspaceId_v, ix_agent_keyId_t, ix_agent_keyId_v, ix_agent_hostId_t, ix_agent_hostId_v, created, id);\n",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::Members, "by_workspaceId_and_kind", &["workspaceId", "kind"]),
        Index::new(Table::Members, "by_userId_and_workspaceId", &["userId", "workspaceId"]),
        Index::new(Table::Members, "by_workspaceId_and_name", &["workspaceId", "name"]),
        Index::new(Table::Members, "by_workspaceId_and_agentKeyId_and_hostId", &["workspaceId", "agent.keyId", "agent.hostId"]),
        Index::new(Table::Grants, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
    ],
};

#[cfg(test)]
mod tests {
    use crate::{connect, schema, temp_db, Doc, Index, Order, Store};
    use krnl_core::{Table, Viewer};

    #[test]
    fn existing_grants_gain_the_workspace_index_without_rewriting_rows() {
        let (_path_dir, path) = temp_db("people-grants-upgrade");
        let key = [71u8; 32];
        let before;
        let name = "people/002-grants-workspace-project-index";
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations (name text primary key, at real not null) without rowid")
                .unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for migration in schema::migrations().filter(|m| m.name != name) {
                tx.execute_batch(migration.sql).unwrap();
                tx.execute("insert into migrations values (?1, 0)", [migration.name]).unwrap();
            }
            tx.execute_batch(
                r#"insert into grants(id,created,doc) values
                ('workspace',3,'{"workspaceId":"ws","memberId":"m"}'),
                ('project',2,'{"workspaceId":"ws","memberId":"m","projectId":"p"}'),
                ('explicit-null',1,'{"workspaceId":"ws","memberId":"m","projectId":null}'),
                ('foreign',0,'{"workspaceId":"other","memberId":"m","projectId":"p"}');"#,
            )
            .unwrap();
            before = tx
                .prepare("select id,created,doc from grants order by id")
                .unwrap()
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?)))
                .unwrap()
                .collect::<crate::rusqlite::Result<Vec<_>>>()
                .unwrap();
            tx.commit().unwrap();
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
        let (_path_dir, path) = temp_db("people-kind-upgrade");
        let key = [29u8; 32];
        let before;
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations (name text primary key, at real not null) without rowid")
                .unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            // Model the named schema before these two unshipped module migrations existed.
            for migration in schema::migrations()
                .filter(|m| !m.name.starts_with("people/") && !m.name.starts_with("database_imports/"))
            {
                tx.execute_batch(migration.sql).unwrap();
                tx.execute("insert into migrations values (?1, 0)", [migration.name]).unwrap();
            }
            tx.execute_batch(
                "insert into members (id, created, doc) values
                ('human-late', 4, '{\"workspaceId\":\"ws\",\"kind\":\"human\",\"name\":\"Late\"}'),
                ('human-early', 1, '{\"workspaceId\":\"ws\",\"kind\":\"human\",\"name\":\"Early\"}'),
                ('agent', 3, '{\"workspaceId\":\"ws\",\"kind\":\"agent\"}'),
                ('legacy', 2, '{\"workspaceId\":\"ws\"}'),
                ('other', 0, '{\"workspaceId\":\"other\",\"kind\":\"human\"}');",
            )
            .unwrap();
            before = tx
                .prepare("select id, created, doc from members order by id")
                .unwrap()
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?)))
                .unwrap()
                .collect::<crate::rusqlite::Result<Vec<_>>>()
                .unwrap();
            tx.commit().unwrap();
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

#[cfg(test)]
mod user_workspace_tests {
    use super::*;
    use crate::{connect, schema, temp_db, Doc, Order, Store, NAMED};
    use krnl_core::access::Viewer;
    use serde_json::{json, Value};

    const MIGRATION: &str = "people/003-members-user-workspace-index";

    /// A named baseline with raw rows, including absent/null values and equal creation times.
    /// Existing migration timestamps and member bodies must survive the index addition and reopen.
    #[test]
    fn named_upgrade_indexes_raw_members_without_changing_rows_or_migration_timestamps() {
        let (_path_dir, path) = temp_db("people-user-workspace-upgrade");
        let key = [23u8; 32];
        let old_at = 1234.5;
        let rows = [
            ("missing", 9.0, json!({ "workspaceId": "a" })),
            ("null", 8.0, json!({ "userId": null, "workspaceId": "a" })),
            ("number", 7.0, json!({ "userId": 1, "workspaceId": "a" })),
            ("other", 6.0, json!({ "userId": "v", "workspaceId": "a" })),
            ("absentws", 5.0, json!({ "userId": "u" })),
            ("nullws", 4.0, json!({ "userId": "u", "workspaceId": null })),
            ("late", 3.5, json!({ "userId": "u", "workspaceId": "a" })),
            ("b", 2.5, json!({ "userId": "u", "workspaceId": "a", "removed": true })),
            ("a", 2.5, json!({ "userId": "u", "workspaceId": "a" })),
            ("firstmade", 1.0, json!({ "userId": "u", "workspaceId": "z" })),
        ];
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch(&format!(
                "create table migrations (name text primary key, at real not null) without rowid; pragma user_version = {NAMED};"
            )).unwrap();
            for m in schema::migrations().filter(|m| m.name != MIGRATION) {
                tx.execute_batch(m.sql).unwrap();
                tx.execute("insert into migrations (name, at) values (?1, ?2)", (m.name, old_at)).unwrap();
            }
            for (id, at, body) in &rows {
                tx.execute("insert into members (id, created, doc) values (?1, ?2, ?3)", (id, at, body.to_string()))
                    .unwrap();
            }
            tx.commit().unwrap();
        }
        let range = Index::get(Table::Members, "by_userId_and_workspaceId").unwrap().eq("userId", "u");
        let mut migration_stamps = Vec::new();
        for open in 0..2 {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    let viewer = Viewer { user_id: "u".into(), memberships: Default::default() };
                    let ids: Vec<_> = r
                        .walk(&range, Order::Asc, None)?
                        .visible_take(&viewer, &|_: &Viewer, _: &Doc| true, 100)
                        .into_iter()
                        .map(|m| m.get()["_id"].as_str().unwrap().to_owned())
                        .collect();
                    assert_eq!(ids, ["absentws", "nullws", "a", "b", "late", "firstmade"]);
                    let all = Index::get(Table::Members, "by_userId_and_workspaceId")?.all();
                    let all_ids: Vec<_> = r
                        .walk(&all, Order::Asc, None)?
                        .visible_take(&viewer, &|_: &Viewer, _: &Doc| true, 100)
                        .into_iter()
                        .map(|m| m.get()["_id"].as_str().unwrap().to_owned())
                        .collect();
                    assert_eq!(
                        all_ids,
                        ["missing", "null", "number", "absentws", "nullws", "a", "b", "late", "firstmade", "other"]
                    );
                    for (id, at, body) in &rows {
                        let (got_at, got_body): (f64, String) =
                            r.conn().query_row("select created, doc from members where id = ?1", [id], |row| {
                                Ok((row.get(0)?, row.get(1)?))
                            })?;
                        assert_eq!(got_at, *at);
                        assert_eq!(serde_json::from_str::<Value>(&got_body)?, *body);
                    }
                    let stamps: Vec<(String, f64)> = r
                        .conn()
                        .prepare("select name, at from migrations order by name")?
                        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                        .collect::<rusqlite::Result<_>>()?;
                    assert_eq!(stamps.len(), schema::migrations().count());
                    assert!(stamps.iter().filter(|(name, _)| name != MIGRATION).all(|(_, at)| *at == old_at));
                    if open == 0 {
                        migration_stamps = stamps;
                    } else {
                        assert_eq!(stamps, migration_stamps, "reopen must not reapply any migration");
                    }
                    Ok(())
                })
                .unwrap();
        }
    }
}
