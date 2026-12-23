//! The OAuth connections' tables (hub/convex/mcpOAuth.ts), with every index schema.ts:1126-1173
//! declares for them.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "mcpOAuth/001-tables",
            sql: concat!(
            "create table mcpGrants (id text primary key, created real not null, doc text not null) without rowid;\n",
            "create table mcpTokens (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("mcpTokens", "tokenHash"),
            "create index mcpTokens_by_tokenHash on mcpTokens (ix_tokenHash_t, ix_tokenHash_v, created, id)",
        ),
        },
        Migration {
            name: "mcpOAuth/002-connection-management",
            // TS: schema.ts:1126-1131. Registrations are unowned, with no workspace/person parent.
            sql: concat!(
            "create table mcpClients (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("mcpClients", "clientId"),
            "create index mcpClients_by_clientId on mcpClients (ix_clientId_t, ix_clientId_v, created, id);\n",
            key!("mcpGrants", "userId"),
            "create index mcpGrants_by_userId on mcpGrants (ix_userId_t, ix_userId_v, created, id);\n",
        ),
        },
        Migration {
            name: "mcpOAuth/003-codes-and-indexes",
            // TS: schema.ts:1132-1173. The one-time codes consent makes, and the indexes deleting a
            // workspace (by_workspaceId), letting a registration lapse (by_clientId) and walking a grant's
            // codes and tokens (by_grantId, by_family) read.
            sql: concat!(
            "create table mcpCodes (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("mcpCodes", "codeHash"),
            "create index mcpCodes_by_codeHash on mcpCodes (ix_codeHash_t, ix_codeHash_v, created, id);\n",
            key!("mcpCodes", "grantId"),
            "create index mcpCodes_by_grantId on mcpCodes (ix_grantId_t, ix_grantId_v, created, id);\n",
            key!("mcpGrants", "workspaceId"),
            "create index mcpGrants_by_workspaceId on mcpGrants (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            key!("mcpGrants", "clientId"),
            "create index mcpGrants_by_clientId on mcpGrants (ix_clientId_t, ix_clientId_v, created, id);\n",
            key!("mcpTokens", "family"),
            "create index mcpTokens_by_family on mcpTokens (ix_family_t, ix_family_v, created, id);\n",
            key!("mcpTokens", "grantId"),
            "create index mcpTokens_by_grantId on mcpTokens (ix_grantId_t, ix_grantId_v, created, id);\n",
        ),
        },
        Migration {
            name: "mcpOAuth/004-spaces",
            // A connection to all of a person's spaces is a grant with no workspace. What it may do in each
            // is a grant of its own there, which names it as its parent (docs/spaces.md).
            sql: concat!(
            key!("mcpGrants", "parentId"),
            "create index mcpGrants_by_parentId_and_workspaceId on mcpGrants (ix_parentId_t, ix_parentId_v, ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
        ),
        },
    ],
    indexes: &[
        Index::new(Table::McpTokens, "by_tokenHash", &["tokenHash"]),
        Index::new(Table::McpClients, "by_clientId", &["clientId"]),
        Index::new(Table::McpGrants, "by_userId", &["userId"]),
        Index::new(Table::McpCodes, "by_codeHash", &["codeHash"]),
        Index::new(Table::McpCodes, "by_grantId", &["grantId"]),
        Index::new(Table::McpGrants, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::McpGrants, "by_clientId", &["clientId"]),
        Index::new(Table::McpGrants, "by_parentId_and_workspaceId", &["parentId", "workspaceId"]),
        Index::new(Table::McpTokens, "by_family", &["family"]),
        Index::new(Table::McpTokens, "by_grantId", &["grantId"]),
    ],
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{connect, schema, Doc, Order, Store};
    use krnl_core::{new_id, Viewer};
    use serde_json::json;

    fn stamps(store: &Store) -> Vec<(String, f64)> {
        store
            .read(|r| {
                Ok(r.conn()
                    .prepare("select name, at from migrations order by name")?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .unwrap()
    }

    // Named old-db fixture: all baseline migrations, clientless stored grants/tokens and an opaque
    // kept registration. The new migration only adds the table and typed keys; it promotes no rows.
    #[test]
    fn connection_management_named_old_database_preserves_rows_stamps_and_kept_clients() {
        let (_dir, path) = crate::temp_db("mcp-named-old");
        let key = [42; 32];
        let grant = new_id(Table::McpGrants);
        let token = new_id(Table::McpTokens);
        let client = new_id(Table::McpClients);
        let user = new_id(Table::Users);
        let grant_doc = json!({ "userId": user, "clientId": "clientless", "workspaceId": new_id(Table::Workspaces),
            "memberId": new_id(Table::Members), "scope": "write", "resource": "https://test/api/mcp", "createdAt": 12 });
        let token_doc = json!({ "tokenHash": "kept-hash", "grantId": grant, "kind": "access", "family": "kept-family", "expiresAt": 99 });
        let kept_doc =
            json!({ "clientId": "opaque", "name": "Kept only", "redirectUris": [], "createdAt": 3 }).to_string();
        let old_stamps;
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations (name text primary key, at real not null) without rowid; pragma user_version=1000;").unwrap();
            for m in schema::migrations().filter(|m| m.name != "mcpOAuth/002-connection-management") {
                tx.execute_batch(m.sql).unwrap();
                tx.execute("insert into migrations values (?1, 123.25)", [m.name]).unwrap();
            }
            tx.execute(
                "insert into mcpGrants (id, created, doc) values (?1, 17.5, ?2)",
                (&grant, grant_doc.to_string()),
            )
            .unwrap();
            tx.execute(
                "insert into mcpTokens (id, created, doc) values (?1, 18.5, ?2)",
                (&token, token_doc.to_string()),
            )
            .unwrap();
            tx.execute("insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'mcpClients', 19.5, ?2, 'old-container')", (&client, &kept_doc)).unwrap();
            old_stamps = tx
                .prepare("select name, at from migrations order by name")
                .unwrap()
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?)))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            tx.commit().unwrap();
        }
        let store = Store::open(&path, &key).unwrap();
        store
            .read(|r| {
                for (table, id, created, doc) in
                    [(Table::McpGrants, &grant, 17.5, &grant_doc), (Table::McpTokens, &token, 18.5, &token_doc)]
                {
                    let found = r.get(table, id)?.unwrap();
                    assert_eq!(found["_creationTime"], created);
                    let mut fields = found;
                    fields.remove("_id");
                    fields.remove("_creationTime");
                    assert_eq!(fields, *doc.as_object().unwrap());
                }
                let kept: (String, f64, String) = r.conn().query_row(
                    "select doc, created, workspaceId from importedRows where id=?1",
                    [&client],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )?;
                assert_eq!(kept, (kept_doc.clone(), 19.5, "old-container".into()));
                assert_eq!(r.count(Table::McpClients, &[])?, 0);
                let range = Index::get(Table::McpGrants, "by_userId")?.eq("userId", user.as_str());
                let viewer = Viewer { user_id: user.clone(), memberships: Default::default() };
                let rows = r.walk(&range, Order::Asc, None)?.visible_take(&viewer, &|_: &Viewer, _: &Doc| true, 2);
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].get()["_id"], grant);
                Ok(())
            })
            .unwrap();
        let first = stamps(&store);
        assert_eq!(
            first.iter().filter(|(name, _)| name != "mcpOAuth/002-connection-management").cloned().collect::<Vec<_>>(),
            old_stamps
        );
        let registered = store.write(|w| w.insert(Table::McpClients, json!({ "clientId": "native", "name": "Real name", "redirectUris": ["https://test/cb"], "createdAt": 20 }).as_object().unwrap().clone())).unwrap();
        let range = Index::get(Table::McpClients, "by_clientId").unwrap().eq("clientId", "native");
        store
            .read(|r| {
                let rows = r.walk(&range, Order::Asc, None)?.visible_take(
                    &Viewer { user_id: user.clone(), memberships: Default::default() },
                    &|_: &Viewer, _: &Doc| true,
                    2,
                );
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].get()["_id"], registered);
                assert_eq!(rows[0].get()["name"], "Real name");
                Ok(())
            })
            .unwrap();
        drop(store);
        let reopened = Store::open(&path, &key).unwrap();
        assert_eq!(stamps(&reopened), first);
        assert_eq!(reopened.read(|r| r.count(Table::McpClients, &[])).unwrap(), 1);
        assert_eq!(
            reopened
                .read(|r| Ok(r
                    .conn()
                    .query_row("select doc from importedRows where id=?1", [&client], |row| row.get::<_, String>(0))?))
                .unwrap(),
            kept_doc
        );
        drop(reopened);
    }

    #[test]
    fn connection_management_fresh_database_has_registered_tables_and_typed_indexes() {
        let (_dir, path) = crate::temp_db("mcp-fresh");
        let store = Store::open(&path, &[43; 32]).unwrap();
        store
            .read(|r| {
                for table in Table::ALL {
                    assert_eq!(
                        r.conn().query_row(
                            "select count(*) from sqlite_master where type='table' and name=?1",
                            [table.name()],
                            |row| row.get::<_, i64>(0)
                        )?,
                        1,
                        "{}",
                        table.name()
                    );
                }
                for (table, name, field) in [
                    (Table::McpClients, "by_clientId", "clientId"),
                    (Table::McpGrants, "by_userId", "userId"),
                    (Table::McpCodes, "by_codeHash", "codeHash"),
                    (Table::McpCodes, "by_grantId", "grantId"),
                    (Table::McpGrants, "by_workspaceId", "workspaceId"),
                    (Table::McpGrants, "by_clientId", "clientId"),
                    (Table::McpTokens, "by_family", "family"),
                    (Table::McpTokens, "by_grantId", "grantId"),
                ] {
                    let ix = Index::get(table, name)?;
                    assert_eq!(ix.fields(), &[field]);
                    let sql_name = format!("{}_{}", table.name(), name);
                    let columns = r
                        .conn()
                        .prepare(&format!("pragma index_info({sql_name})"))?
                        .query_map([], |row| row.get::<_, String>(2))?
                        .collect::<rusqlite::Result<Vec<_>>>()?;
                    assert_eq!(
                        columns,
                        vec![format!("ix_{field}_t"), format!("ix_{field}_v"), "created".into(), "id".into()]
                    );
                }
                Ok(())
            })
            .unwrap();
        drop(store);
    }

    // Named old-db fixture: a database made before 003, with a grant and a token. The new indexes
    // find those rows by the fields they already had, and no row changes.
    #[test]
    fn codes_and_indexes_reach_rows_written_before_them() {
        let (_dir, path) = crate::temp_db("mcp-before-003");
        let key = [44; 32];
        let (grant, token) = (new_id(Table::McpGrants), new_id(Table::McpTokens));
        let ws = new_id(Table::Workspaces);
        let grant_doc = json!({ "clientId": "client-1", "userId": new_id(Table::Users), "workspaceId": ws,
            "memberId": new_id(Table::Members), "scope": "read", "resource": "https://test/api/mcp", "createdAt": 1 });
        let token_doc =
            json!({ "tokenHash": "h", "grantId": grant, "kind": "refresh", "family": "f-1", "expiresAt": 9 });
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations (name text primary key, at real not null) without rowid; pragma user_version=1000;").unwrap();
            let later = ["mcpOAuth/003-codes-and-indexes", "mcpOAuth/004-spaces"];
            for m in schema::migrations().filter(|m| !later.contains(&m.name)) {
                tx.execute_batch(m.sql).unwrap();
                tx.execute("insert into migrations values (?1, 1.5)", [m.name]).unwrap();
            }
            tx.execute(
                "insert into mcpGrants (id, created, doc) values (?1, 2.5, ?2)",
                (&grant, grant_doc.to_string()),
            )
            .unwrap();
            tx.execute(
                "insert into mcpTokens (id, created, doc) values (?1, 3.5, ?2)",
                (&token, token_doc.to_string()),
            )
            .unwrap();
            tx.commit().unwrap();
        }
        let store = Store::open(&path, &key).unwrap();
        let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
        let found = |table: Table, index: &str, field: &str, value: &str| {
            let range = Index::get(table, index).unwrap().eq(field, value);
            store
                .read(|r| {
                    Ok(r.walk(&range, Order::Asc, None)?
                        .visible_take(&viewer, &|_: &Viewer, _: &Doc| true, 2)
                        .iter()
                        .map(|d| d.get()["_id"].as_str().unwrap().to_owned())
                        .collect::<Vec<_>>())
                })
                .unwrap()
        };
        assert_eq!(found(Table::McpGrants, "by_workspaceId", "workspaceId", &ws), std::slice::from_ref(&grant));
        assert_eq!(found(Table::McpGrants, "by_clientId", "clientId", "client-1"), std::slice::from_ref(&grant));
        assert_eq!(found(Table::McpTokens, "by_family", "family", "f-1"), std::slice::from_ref(&token));
        assert_eq!(found(Table::McpTokens, "by_grantId", "grantId", &grant), std::slice::from_ref(&token));
        assert!(found(Table::McpCodes, "by_grantId", "grantId", &grant).is_empty());
        // A connection from before there were any is in one workspace, and is no part of another.
        assert_eq!(
            store.read(|r| Ok(r.get(Table::McpGrants, &grant)?.unwrap().get("parentId").cloned())).unwrap(),
            None
        );
        let part = json!({ "clientId": "client-1", "workspaceId": ws, "parentId": grant });
        let part = store.write(|w| w.insert(Table::McpGrants, part.as_object().unwrap().clone())).unwrap();
        assert_eq!(found(Table::McpGrants, "by_parentId_and_workspaceId", "parentId", &grant), [part]);
        let code = store
            .write(|w| {
                w.insert(Table::McpCodes, json!({ "codeHash": "c", "grantId": grant }).as_object().unwrap().clone())
            })
            .unwrap();
        assert_eq!(found(Table::McpCodes, "by_codeHash", "codeHash", "c"), std::slice::from_ref(&code));
        assert_eq!(found(Table::McpCodes, "by_grantId", "grantId", &grant), [code]);
        store
            .read(|r| {
                let mut kept = r.get(Table::McpTokens, &token)?.unwrap();
                assert_eq!(kept.remove("_creationTime"), Some(json!(3.5)));
                kept.remove("_id");
                assert_eq!(kept, *token_doc.as_object().unwrap());
                Ok(())
            })
            .unwrap();
        drop(store);
    }
}
