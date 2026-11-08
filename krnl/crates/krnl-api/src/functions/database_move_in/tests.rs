//! Database rows an earlier import kept aside in `importedRows`, moved into their tables. The kept
//! rows are put in as krnl-import kept them: the hosted app's ids, creation times and fields.

use krnl_core::{new_id, Table};
use krnl_store::rusqlite::params;
use serde_json::{json, Value};

use super::move_in;
use crate::functions::world::World;

fn kept(w: &World, table: &str, id: &str, created: f64, doc: Value) {
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                params![id, table, created, doc.to_string(), w.ws],
            )?)
        })
        .unwrap();
}

fn run(w: &World, args: Value) {
    w.app.store.write(|t| move_in(&w.app, t, args.clone()).map_err(anyhow::Error::from)).unwrap();
}

fn still_kept(w: &World) -> Vec<String> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare("select tbl || ' ' || id from importedRows order by tbl, id")?;
            let rows = stmt.query_map([], |row| row.get(0))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

fn follow_ups(w: &World) -> Vec<Value> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select doc from _scheduled_functions where json_extract(doc, '$.name') = 'databases:moveIn' order by id",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        })
        .unwrap()
}

fn logged(w: &World, id: &str) -> i64 {
    w.app
        .store
        .read(|r| Ok(r.conn().query_row("select count(*) from ops where id = ?1", [id], |row| row.get(0))?))
        .unwrap()
}

/// KOB-426: a database, its view, rows, relation edge, history and comment move in with the ids and
/// creation times they came with, through the change log, and the database reads as any other.
#[test]
fn kept_database_rows_move_into_their_tables_through_the_change_log() {
    let w = World::new("database-move-in");
    let (db, view, edge) =
        (new_id(Table::Databases), new_id(Table::DatabaseViews), new_id(Table::DatabaseRelationEdges));
    let (acme, lead) = (new_id(Table::DatabaseRows), new_id(Table::DatabaseRows));
    let (change, comment) = (new_id(Table::DatabaseChanges), new_id(Table::DatabaseComments));
    let properties = json!([
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "company", "name": "Company", "type": "relation", "settings": { "relation": { "databaseId": db, "twoWay": false } } },
    ]);
    // Children first, so the move's own order is what puts each database before its rows.
    kept(
        &w,
        "databaseComments",
        &comment,
        1793927225005.0,
        json!({ "workspaceId": w.ws, "databaseId": db, "rowId": lead,
        "body": "Call them", "authorId": w.me }),
    );
    kept(
        &w,
        "databaseRows",
        &lead,
        1793927225003.5,
        json!({ "workspaceId": w.ws, "databaseId": db, "sequence": 2,
        "order": 2048, "archived": false, "values": { "company": [acme], "title": "Lead" }, "createdBy": w.me,
        "editedBy": w.me, "editedAt": 1793927225003.0_f64 }),
    );
    kept(
        &w,
        "databaseRows",
        &acme,
        1793927225002.0,
        json!({ "workspaceId": w.ws, "databaseId": db, "sequence": 1,
        "order": 1024, "archived": false, "values": { "title": "Acme" }, "createdBy": w.me, "editedBy": w.me,
        "editedAt": 1793927225002.0_f64 }),
    );
    kept(
        &w,
        "databaseRelationEdges",
        &edge,
        1793927225006.0,
        json!({ "workspaceId": w.ws, "sourceDatabaseId": db,
        "sourceId": lead, "propertyId": "company", "targetDatabaseId": db, "targetId": acme }),
    );
    kept(
        &w,
        "databaseChanges",
        &change,
        1793927225004.0,
        json!({ "workspaceId": w.ws, "databaseId": db, "rowId": lead,
        "propertyId": "__created", "kind": "created", "before": null, "after": null, "by": w.me,
        "at": 1793927225004.0_f64, "batchId": "b1", "undoDatabaseId": db }),
    );
    kept(
        &w,
        "databaseViews",
        &view,
        1793927225001.0,
        json!({ "workspaceId": w.ws, "databaseId": db, "name": "Table",
        "type": "table", "config": {}, "order": 0 }),
    );
    kept(
        &w,
        "databases",
        &db,
        1793927225000.0,
        json!({ "workspaceId": w.ws, "name": "Leads", "properties": properties,
        "rowCount": 2, "nextSequence": 3, "timeRefreshAt": 1793927300000.0_f64, "createdBy": w.me }),
    );
    // A row another table's id names stays where it is, and holds nothing up.
    let stray = new_id(Table::Docs);
    kept(&w, "databaseRows", &stray, 1793927225007.0, json!({ "workspaceId": w.ws, "databaseId": db, "values": {} }));
    // And the tables the core has no port of yet stay too.
    let template = format!("j{}", &new_id(Table::Users)[1..]);
    kept(&w, "databaseTemplates", &template, 1793927225008.0, json!({ "workspaceId": w.ws, "databaseId": db }));

    run(&w, json!({}));

    assert_eq!(still_kept(&w), [format!("databaseRows {stray}"), format!("databaseTemplates {template}")]);
    assert!(follow_ups(&w).is_empty());
    let get = |table: Table, id: &str| w.app.store.read(|r| r.get(table, id)).unwrap().unwrap();
    let database = get(Table::Databases, &db);
    assert_eq!((database["_creationTime"].clone(), database.get("timeRefreshAt")), (json!(1793927225000_i64), None));
    assert_eq!(get(Table::DatabaseRows, &lead)["_creationTime"], json!(1793927225003.5));
    assert_eq!(get(Table::DatabaseRows, &lead)["values"], json!({ "company": [acme], "title": "Lead" }));
    for (table, id) in
        [(Table::DatabaseViews, &view), (Table::DatabaseChanges, &change), (Table::DatabaseComments, &comment)]
    {
        get(table, id);
    }
    assert_eq!(get(Table::DatabaseRelationEdges, &edge)["targetId"], json!(acme));
    // Each is in the change log, so sync sends it on.
    for id in [&db, &view, &acme, &lead, &edge, &change, &comment] {
        assert!(logged(&w, id) > 0, "{id}");
    }
    // The database reads as any other: its rows, its relation, and its history.
    let row = w.ok(&w.owner, "databases:row", json!({ "databaseId": db, "rowId": lead }));
    assert_eq!(row["relations"]["company"]["rows"][0]["title"], "Acme");
    let history = w.ok(&w.owner, "databases:history", json!({ "databaseId": db, "rowId": lead }));
    assert_eq!(history["page"][0]["propertyId"], "__created");

    // A copy of a row that has moved in already (here, or on a device sync brought it from) goes,
    // and the row is left as it is.
    kept(&w, "databases", &db, 1793927225000.0, json!({ "workspaceId": w.ws, "name": "Older name" }));
    w.ok(&w.owner, "databases:update", json!({ "databaseId": db, "name": "Renamed" }));
    run(&w, json!({}));
    assert_eq!(get(Table::Databases, &db)["name"], "Renamed");
    assert_eq!(still_kept(&w), [format!("databaseRows {stray}"), format!("databaseTemplates {template}")]);
}

/// A run moves a batch, and hands on to the next after the last row it looked at.
#[test]
fn a_full_batch_hands_on_to_the_next() {
    let w = World::new("database-move-in-batch");
    let db = new_id(Table::Databases);
    kept(
        &w,
        "databases",
        &db,
        1.0,
        json!({ "workspaceId": w.ws, "name": "Big", "properties": [
        { "id": "title", "name": "Name", "type": "title" }] }),
    );
    let mut rows: Vec<String> = (0..205).map(|_| new_id(Table::DatabaseRows)).collect();
    for (i, id) in rows.iter().enumerate() {
        kept(
            &w,
            "databaseRows",
            id,
            2.0 + i as f64,
            json!({ "workspaceId": w.ws, "databaseId": db,
            "values": { "title": format!("Row {i}") } }),
        );
    }
    rows.sort();
    run(&w, json!({}));
    let next = follow_ups(&w);
    assert_eq!(next.len(), 1);
    // The database and 199 rows, in id order.
    assert_eq!(next[0]["args"][0], json!({ "table": "databaseRows", "after": rows[198] }));
    assert_eq!(still_kept(&w).len(), 6);
    run(&w, next[0]["args"][0].clone());
    assert!(still_kept(&w).is_empty());
    assert_eq!(follow_ups(&w).len(), 1);
    let count = w.app.store.read(|r| r.count(Table::DatabaseRows, &[("databaseId", json!(db))])).unwrap();
    assert_eq!(count, 205);
}
