//! The membership order used by accountDeletion.ts:40 (schema.ts:501).
//! people/001-members-kind-index and people/002-grants-workspace-project-index belong to the
//! import and exports ports respectively. This preview adds only migration 003.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "people/003-members-user-workspace-index",
        sql: concat!(
            key!("members", "userId"),
            key!("members", "workspaceId"),
            "create index members_by_userId_and_workspaceId on members",
            " (ix_userId_t, ix_userId_v, ix_workspaceId_t, ix_workspaceId_v, created, id);",
        ),
    }],
    indexes: &[Index::new(Table::Members, "by_userId_and_workspaceId", &["userId", "workspaceId"])],
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{connect, schema, temp_db, Doc, Order, Store, NAMED};
    use krnl_core::access::Viewer;
    use serde_json::{json, Value};

    /// A named baseline with raw rows, including absent/null values and equal creation times.
    /// Existing migration timestamps and member bodies must survive the index addition and reopen.
    #[test]
    fn named_upgrade_indexes_raw_members_without_changing_rows_or_migration_timestamps() {
        let path = temp_db("people-user-workspace-upgrade");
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
            let conn = connect(&path, &key).unwrap();
            conn.execute_batch(&format!(
                "create table migrations (name text primary key, at real not null) without rowid; pragma user_version = {NAMED};"
            )).unwrap();
            for m in schema::migrations().filter(|m| m.name != SCHEMA.migrations[0].name) {
                conn.execute_batch(m.sql).unwrap();
                conn.execute("insert into migrations (name, at) values (?1, ?2)", (m.name, old_at)).unwrap();
            }
            for (id, at, body) in &rows {
                conn.execute("insert into members (id, created, doc) values (?1, ?2, ?3)", (id, at, body.to_string()))
                    .unwrap();
            }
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
                    assert!(stamps
                        .iter()
                        .filter(|(name, _)| name != SCHEMA.migrations[0].name)
                        .all(|(_, at)| *at == old_at));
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
