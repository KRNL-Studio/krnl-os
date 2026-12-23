//! The databases module's tables (hub/convex/schema.ts:207-316): a database, its rows, its saved views, the record of
//! each cell change, comments on a row, and bulk changes waiting for a person to confirm them. Table numbers are the
//! hub's (hub/server/engine/registry.ts:72-77), so a row keeps its id when it moves from the hub to the core.

use super::{Migration, Schema};
use crate::search::{scoped_search, search_ranking};
use crate::{Index, SearchIndex};
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "databases/001-tables",
        sql: concat!(
            // TS: hub/convex/schema.ts:225-255
            "create table databases (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databases", "workspaceId"),
            key!("databases", "projectId"),
            key!("databases", "folderId"),
            "create index databases_by_workspaceId_and_projectId on databases",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index databases_by_folderId on databases (ix_folderId_t, ix_folderId_v, created, id);\n",
            "create index databases_by_workspaceId on databases (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            // TS: hub/convex/schema.ts:256-279
            "create table databaseRows (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseRows", "databaseId"),
            key!("databaseRows", "parentId"),
            key!("databaseRows", "sequence"),
            "create index databaseRows_by_databaseId on databaseRows (ix_databaseId_t, ix_databaseId_v, created, id);\n",
            "create index databaseRows_by_databaseId_and_parentId on databaseRows",
            " (ix_databaseId_t, ix_databaseId_v, ix_parentId_t, ix_parentId_v, created, id);\n",
            "create index databaseRows_by_databaseId_and_sequence on databaseRows",
            " (ix_databaseId_t, ix_databaseId_v, ix_sequence_t, ix_sequence_v, created, id);\n",
            search!("databaseRows", "search_text", "searchText"),
            // TS: hub/convex/schema.ts:280-296
            "create table databaseViews (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseViews", "databaseId"),
            "create index databaseViews_by_databaseId on databaseViews (ix_databaseId_t, ix_databaseId_v, created, id);\n",
            // TS: hub/convex/schema.ts:297-316
            "create table databaseChanges (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseChanges", "rowId"),
            key!("databaseChanges", "databaseId"),
            key!("databaseChanges", "batchId"),
            key!("databaseChanges", "undoDatabaseId"),
            "create index databaseChanges_by_rowId on databaseChanges (ix_rowId_t, ix_rowId_v, created, id);\n",
            "create index databaseChanges_by_databaseId_and_batchId on databaseChanges",
            " (ix_databaseId_t, ix_databaseId_v, ix_batchId_t, ix_batchId_v, created, id);\n",
            "create index databaseChanges_by_undoDatabaseId_and_batchId on databaseChanges",
            " (ix_undoDatabaseId_t, ix_undoDatabaseId_v, ix_batchId_t, ix_batchId_v, created, id);\n",
            // TS: hub/convex/schema.ts:218-224
            "create table databaseComments (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseComments", "rowId"),
            "create index databaseComments_by_rowId on databaseComments (ix_rowId_t, ix_rowId_v, created, id);\n",
            // TS: hub/convex/schema.ts:207-217
            "create table databaseConfirmations",
            " (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseConfirmations", "databaseId"),
            "create index databaseConfirmations_by_databaseId on databaseConfirmations",
            " (ix_databaseId_t, ix_databaseId_v, created, id)",
        ),
    }, Migration {
        name: "databases/002-templates",
        // TS: hub/convex/schema.ts:199-206
        sql: concat!(
            "create table databaseTemplates (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("databaseTemplates", "databaseId"),
            "create index databaseTemplates_by_databaseId on databaseTemplates (ix_databaseId_t, ix_databaseId_v, created, id);\n",
        ),
    }, Migration {
        name: "databases/003-local-clock-refresh",
        sql: "create table databaseRefreshLocal (
            databaseId text primary key,
            generation integer not null check(generation > 0),
            due real,
            after real check(after is null or due is not null)
        ) without rowid;
        create trigger databaseRefreshLocal_deleted after delete on databases
            begin update databaseRefreshLocal set due = null, after = null where databaseId = old.id; end;
        create temp table clock_job_replacement as
          select id, database, due, after from (
            select j.id, d.id as database,
                   j.doc ->> '$.args[0].at' as due,
                   j.doc ->> '$.args[0].after' as after,
                   row_number() over (partition by d.id order by
                      (j.doc ->> '$.args[0].at' = d.doc ->> '$.timeRefreshAt') desc,
                      j.doc ->> '$.args[0].at' desc,
                      j.doc ->> '$.args[0].after' desc,
                      j.created, j.id) as choice
            from _scheduled_functions j join databases d on d.id = j.doc ->> '$.args[0].databaseId'
            where j.doc ->> '$.name' = 'databases:refreshTimeFormulas'
                and j.doc ->> '$.state.kind' = 'pending'
                and json_type(j.doc, '$.args[0].at') in ('integer', 'real')
                and coalesce(json_type(j.doc, '$.args[0].after'), 'null') in ('null', 'integer', 'real')
          ) where choice = 1;
        insert into databaseRefreshLocal select database, 1, due, after from clock_job_replacement;
        update _scheduled_functions set doc = json_set(doc, '$.args[0].generation', 1)
            where id in (select id from clock_job_replacement);
        update _scheduled_functions set doc = json_set(doc, '$.state', json_object('kind', 'canceled'),
            '$.completedTime', (julianday('now') - 2440587.5) * 86400000.0)
            where doc ->> '$.name' = 'databases:refreshTimeFormulas' and doc ->> '$.state.kind' = 'pending'
               and id not in (select id from clock_job_replacement);
        drop table clock_job_replacement;
        delete from ops where tbl = 10110 and field = 'timeRefreshAt';",
    }, Migration {
        name: "databases/003-rank-vectors",
        sql: search_ranking!("databaseRows", "search_text", "searchText", "workspaceId", "databaseId"),
    }, Migration {
        name: "databases/004-clock-row-cursor",
        sql: "create table databaseRefreshCursorLocal (
            databaseId text primary key, generation integer not null, rowId text not null,
            foreign key(databaseId) references databaseRefreshLocal(databaseId) on delete cascade
        ) without rowid;
        insert or ignore into databaseRefreshLocal
        select id, 1, doc ->> '$.timeRefreshAt', null from databases
        where json_type(doc, '$.timeRefreshAt') in ('integer', 'real') and doc ->> '$.timeRefreshAt' > 0
          and json_array_length(doc -> '$.storedComputed') > 0;",
    }, Migration {
        name: "databases/004-scoped-postings",
        sql: scoped_search!("databaseRows", "search_text", "searchText", "workspaceId"),
    }],
    indexes: &[
        Index::new(Table::Databases, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::Databases, "by_folderId", &["folderId"]),
        Index::new(Table::Databases, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::DatabaseRows, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseRows, "by_databaseId_and_parentId", &["databaseId", "parentId"]),
        Index::new(Table::DatabaseRows, "by_databaseId_and_sequence", &["databaseId", "sequence"]),
        Index::new(Table::DatabaseTemplates, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseViews, "by_databaseId", &["databaseId"]),
        Index::new(Table::DatabaseChanges, "by_rowId", &["rowId"]),
        Index::new(Table::DatabaseChanges, "by_databaseId_and_batchId", &["databaseId", "batchId"]),
        Index::new(Table::DatabaseChanges, "by_undoDatabaseId_and_batchId", &["undoDatabaseId", "batchId"]),
        Index::new(Table::DatabaseComments, "by_rowId", &["rowId"]),
        Index::new(Table::DatabaseConfirmations, "by_databaseId", &["databaseId"]),
    ],
};

// TS: hub/convex/schema.ts:279
pub(super) static SEARCH_TEXT: SearchIndex =
    SearchIndex::new(Table::DatabaseRows, "search_text", "searchText", &["workspaceId", "databaseId"]);

#[cfg(test)]
mod tests {
    use super::super::migrations;
    use crate::{connect, temp_db, Store};
    use krnl_core::Table;
    use serde_json::{json, Value};

    #[test]
    fn upgrade_replaces_the_pending_legacy_clock_round_once() {
        let (_path_dir, path) = temp_db("clock-job-upgrade");
        let key = [31; 32];
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for migration in migrations()
                .filter(|m| !matches!(m.name, "databases/003-local-clock-refresh" | "databases/004-clock-row-cursor"))
            {
                tx.execute_batch(migration.sql).unwrap();
                tx.execute("insert into migrations values (?1,42.25)", [migration.name]).unwrap();
            }
            tx.execute("insert into databases values ('db',1,?1)", [json!({"timeRefreshAt":11}).to_string()]).unwrap();
            tx.execute(
                "insert into databases values ('without_job',1,?1)",
                [json!({"timeRefreshAt":17,"storedComputed":["clock"]}).to_string()],
            )
            .unwrap();
            for (id, due, after) in [("old", 9, 3), ("latest", 11, 27), ("dup", 11, 4), ("stale", 13, 9)] {
                let job = json!({"name":"databases:refreshTimeFormulas",
                    "state":{"kind":"pending"}, "scheduledTime":due,
                    "args":[{"databaseId":"db","at":due,"after":after}]});
                tx.execute("insert into _scheduled_functions values (?1,1,?2)", (id, job.to_string())).unwrap();
            }
            tx.execute(
                "insert into ops (hlc,tbl,id,field,value) values ('clock',?1,'db','timeRefreshAt','11')",
                [Table::Databases.number()],
            )
            .unwrap();
            tx.commit().unwrap();
        }
        for _ in 0..2 {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    let c = r.conn();
                    let marker = c.query_row(
                        "select generation,due,after from databaseRefreshLocal where databaseId = 'db'",
                        [],
                        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, f64>(1)?, row.get::<_, f64>(2)?)),
                    )?;
                    assert_eq!(marker, (1, 11.0, 27.0));
                    let recovered = c.query_row(
                        "select generation,due,after from databaseRefreshLocal where databaseId = 'without_job'",
                        [],
                        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, f64>(1)?, row.get::<_, Option<f64>>(2)?)),
                    )?;
                    assert_eq!(recovered, (1, 17.0, None));
                    let job: String = c.query_row(
                        "select doc from _scheduled_functions where doc ->> '$.state.kind' = 'pending'",
                        [],
                        |row| row.get(0),
                    )?;
                    assert_eq!(
                        serde_json::from_str::<Value>(&job)?["args"][0],
                        json!({"databaseId":"db","at":11,"after":27,"generation":1})
                    );
                    assert_eq!(
                        c.query_row(
                            "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'pending'",
                            [],
                            |row| row.get::<_, i64>(0)
                        )?,
                        1
                    );
                    assert_eq!(
                        c.query_row("select count(*) from ops where field = 'timeRefreshAt'", [], |row| row
                            .get::<_, i64>(0))?,
                        0
                    );
                    Ok(())
                })
                .unwrap();
        }
        let store = Store::open(&path, &key).unwrap();
        store
            .write(|w| {
                let c = w.conn();
                c.execute("delete from databases where id = 'db'", [])?;
                let marker = c.query_row(
                    "select generation,due,after from databaseRefreshLocal where databaseId = 'db'",
                    [],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<f64>>(1)?, row.get::<_, Option<f64>>(2)?)),
                )?;
                assert_eq!(marker, (1, None, None));
                Ok(())
            })
            .unwrap();
        drop(store);
    }
}
