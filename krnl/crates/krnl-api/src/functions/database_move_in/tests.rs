//! Database rows an earlier import kept aside in `importedRows`, moved into their tables. The kept
//! rows are put in as krnl-import kept them: the hosted app's ids, creation times and fields.

use krnl_core::{new_id, Table};
use krnl_store::rusqlite::params;
use serde_json::{json, Value};

use super::move_in;
use crate::functions::purge::{purge, Options, Root, RootKind};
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
        json!({ "sourceId": lead, "propertyId": "company", "targetId": acme, "databaseId": db }),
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

/// A database moves in whole, whatever the batch; a run that has moved a batch of rows hands on to the
/// next after the database it ended with.
#[test]
fn a_database_moves_in_whole_and_a_full_batch_hands_on_to_the_next() {
    let w = World::new("database-move-in-batch");
    let mut dbs = [new_id(Table::Databases), new_id(Table::Databases)];
    dbs.sort();
    let title = json!([{ "id": "title", "name": "Name", "type": "title" }]);
    for (db, rows) in [(&dbs[0], 205), (&dbs[1], 1)] {
        kept(&w, "databases", db, 1.0, json!({ "workspaceId": w.ws, "name": "Big", "properties": title }));
        for i in 0..rows {
            let values = json!({ "title": format!("Row {i}") });
            let doc = json!({ "workspaceId": w.ws, "databaseId": db, "values": values });
            kept(&w, "databaseRows", &new_id(Table::DatabaseRows), 2.0 + i as f64, doc);
        }
    }
    let count = |db: &str| w.app.store.read(|r| r.count(Table::DatabaseRows, &[("databaseId", json!(db))])).unwrap();
    run(&w, json!({}));
    let next = follow_ups(&w);
    assert_eq!(next.len(), 1);
    assert_eq!(next[0]["args"][0], json!({ "after": dbs[0] }));
    assert_eq!((count(&dbs[0]), count(&dbs[1])), (205, 0));
    run(&w, next[0]["args"][0].clone());
    assert_eq!((count(&dbs[0]), count(&dbs[1])), (205, 1));
    assert!(still_kept(&w).is_empty());
    assert_eq!(follow_ups(&w).len(), 1);
}

/// An edge whose row's cell no longer names its target is stale: it goes, and only the others move in.
#[test]
fn a_stale_relation_edge_goes() {
    let w = World::new("database-move-in-edges");
    let db = new_id(Table::Databases);
    let (acme, other, lead) = (new_id(Table::DatabaseRows), new_id(Table::DatabaseRows), new_id(Table::DatabaseRows));
    let (kept_edge, stale) = (new_id(Table::DatabaseRelationEdges), new_id(Table::DatabaseRelationEdges));
    let properties = json!([
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "company", "name": "Company", "type": "relation", "settings": { "relation": { "databaseId": db, "twoWay": false } } },
    ]);
    kept(&w, "databases", &db, 1.0, json!({ "workspaceId": w.ws, "name": "Leads", "properties": properties }));
    for (id, name) in [(&acme, "Acme"), (&other, "Other")] {
        kept(
            &w,
            "databaseRows",
            id,
            2.0,
            json!({ "workspaceId": w.ws, "databaseId": db, "values": { "title": name } }),
        );
    }
    kept(
        &w,
        "databaseRows",
        &lead,
        3.0,
        json!({ "workspaceId": w.ws, "databaseId": db, "values": { "title": "Lead", "company": [acme] } }),
    );
    let edge = |source: &str, target: &str| json!({ "sourceId": source, "propertyId": "company", "targetId": target, "databaseId": db });
    kept(&w, "databaseRelationEdges", &kept_edge, 4.0, edge(&lead, &acme));
    // Lead's cell named Other once; the edge stayed behind when it changed.
    kept(&w, "databaseRelationEdges", &stale, 5.0, edge(&lead, &other));
    run(&w, json!({}));
    let get = |id: &str| w.app.store.read(|r| r.get(Table::DatabaseRelationEdges, id)).unwrap();
    assert!(get(&kept_edge).is_some());
    assert!(get(&stale).is_none());
    assert!(still_kept(&w).is_empty());
    // One an import wrote straight into its table, stale too.
    let written = w
        .app
        .store
        .write(|t| t.insert(Table::DatabaseRelationEdges, edge(&lead, &other).as_object().unwrap().clone()))
        .unwrap();
    // Archiving a target clears the cells that name it, and ends: a stale edge would be read again
    // on every pass.
    for id in [&other, &acme] {
        w.ok(
            &w.owner,
            "databases:rowsUpdate",
            json!({ "databaseId": db, "edits": [{ "rowId": id, "values": {}, "archived": true }] }),
        );
    }
    let lead_row = w.app.store.read(|r| r.get(Table::DatabaseRows, &lead)).unwrap().unwrap();
    assert_eq!(lead_row["values"]["company"], json!([]));
    assert!(get(&written).is_none());
}

/// A row the store refuses keeps its place, and the rest of its database moves in.
#[test]
fn a_row_the_store_refuses_stays_kept() {
    let w = World::new("database-move-in-refused");
    let db = new_id(Table::Databases);
    let (fine, odd) = (new_id(Table::DatabaseRows), new_id(Table::DatabaseRows));
    kept(&w, "databases", &db, 1.0, json!({ "workspaceId": w.ws, "name": "Leads", "properties": [] }));
    kept(&w, "databaseRows", &fine, 2.0, json!({ "workspaceId": w.ws, "databaseId": db, "values": {} }));
    // A field the change log would read as one key of the row's values.
    kept(&w, "databaseRows", &odd, 3.0, json!({ "workspaceId": w.ws, "databaseId": db, "values.title": "x" }));
    // A page that is not here, or not this row's: an earlier import never asked it to be in the file.
    let (paged, page) = (new_id(Table::DatabaseRows), new_id(Table::Docs));
    kept(
        &w,
        "databaseRows",
        &paged,
        4.0,
        json!({ "workspaceId": w.ws, "databaseId": db, "pageId": page, "values": {} }),
    );
    let duplicate = new_id(Table::DatabaseRows);
    let body = json!({"workspaceId":w.ws,"databaseId":db,"values":{}});
    kept(&w, "databaseRows", &duplicate, 5.0, body.clone());
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into databaseRows(id,created,doc) values(?1,5,?2)",
                params![duplicate, body.to_string()],
            )?)
        })
        .unwrap();
    run(&w, json!({}));
    let mut refused =
        [format!("databaseRows {odd}"), format!("databaseRows {paged}"), format!("databaseRows {duplicate}")];
    refused.sort();
    assert_eq!(still_kept(&w), refused);
    assert!(w.app.store.read(|r| r.get(Table::DatabaseRows, &fine)).unwrap().is_some());
}

/// A database whose formulas read the clock starts its round again once it has moved in, as one an
/// import moves in does. TS: hub/convex/lib/databaseComputed.ts:405 scheduleTimeRefresh
#[test]
fn a_clock_round_starts_again_once_the_databases_are_in() {
    let w = World::new("database-move-in-clock");
    let (db, imported) = (new_id(Table::Databases), new_id(Table::Databases));
    let clock = json!({ "id": "clock", "name": "Clock", "type": "formula",
        "settings": { "formula": { "expression": "dateAdd(now(), 1, \"days\")", "resultType": "date", "bindings": {} } } });
    let properties = json!([{ "id": "title", "name": "Name", "type": "title" }, clock]);
    kept(
        &w,
        "databases",
        &db,
        1.0,
        json!({ "workspaceId": w.ws, "name": "Clocks", "properties": properties, "storedComputed": ["clock"],
            "timeRefreshAt": 1793927300000.0_f64 }),
    );
    // One an import moved in, and noted.
    w.app
        .store
        .write(|t| {
            t.insert_moved(
                Table::Databases,
                &imported,
                2.0,
                json!({ "workspaceId": w.ws, "name": "Imported", "properties": properties, "storedComputed": ["clock"] })
                    .as_object()
                    .unwrap()
                    .clone(),
            )?;
            Ok(t.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'databases.timeRefresh', 2, '{}', ?2)",
                params![imported, w.ws],
            )?)
        })
        .unwrap();
    run(&w, json!({}));
    assert!(still_kept(&w).is_empty());
    let jobs: Vec<Value> = w
        .app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select doc from _scheduled_functions where json_extract(doc, '$.name') = 'databases:refreshTimeFormulas'",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        })
        .unwrap();
    let mut due: Vec<&str> = jobs.iter().map(|j| j["args"][0]["databaseId"].as_str().unwrap()).collect();
    due.sort_unstable();
    let mut both = [db.as_str(), imported.as_str()];
    both.sort_unstable();
    assert_eq!(due, both);
    for id in [&db, &imported] {
        let database = w.app.store.read(|r| r.get(Table::Databases, id)).unwrap().unwrap();
        assert!(database["timeRefreshAt"].as_f64().unwrap() > 1793927300000.0, "{id}");
    }
}

fn purge_all(w: &World, root: Root) {
    let mut deletion_id = None;
    for _ in 0..100 {
        let progress = w
            .app
            .store
            .write(|t| {
                purge(t, &root, Options { by: None, deletion_id: deletion_id.clone() }).map_err(anyhow::Error::from)
            })
            .unwrap();
        if progress.done {
            return;
        }
        deletion_id = Some(progress.deletion_id);
    }
    panic!("the purge never finished");
}

/// A kept database, with a row and a view, in `ws` and perhaps a project.
fn kept_database(w: &World, ws: &str, project: Option<&str>) -> String {
    let db = new_id(Table::Databases);
    let mut doc = json!({ "workspaceId": ws, "name": "Kept", "properties": [{ "id": "title", "name": "Name", "type": "title" }] });
    if let Some(p) = project {
        doc["projectId"] = json!(p);
    }
    let rows = [
        ("databases", db.clone(), doc),
        (
            "databaseRows",
            new_id(Table::DatabaseRows),
            json!({ "workspaceId": ws, "databaseId": db, "values": { "title": "Row" } }),
        ),
        (
            "databaseViews",
            new_id(Table::DatabaseViews),
            json!({ "workspaceId": ws, "databaseId": db, "name": "Table", "type": "table", "config": {}, "order": 0 }),
        ),
    ];
    w.app
        .store
        .write(|t| {
            for (table, id, doc) in &rows {
                t.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, 1.0, ?3, ?4)",
                    params![id, table, doc.to_string(), ws],
                )?;
            }
            Ok(())
        })
        .unwrap();
    db
}

fn kept_of(w: &World, ws: &str) -> (i64, i64) {
    w.app
        .store
        .read(|r| {
            let count = |sql: &str| r.conn().query_row(sql, [ws], |row| row.get::<_, i64>(0));
            Ok((
                count("select count(*) from importedRows where workspaceId = ?1")?,
                count("select count(*) from importedFiles where workspaceId = ?1")?,
            ))
        })
        .unwrap()
}

/// A kept database whose project was deleted for good while it waited does not come back: it goes with
/// its kept rows, as it went with the project in the hosted app. One in a project still here moves in,
/// and so does one naming a project that was never here (an earlier import did not ask for it); a row
/// another workspace kept that names the database stays.
#[test]
fn a_kept_database_whose_project_was_purged_goes_and_does_not_move_in() {
    let w = World::new("database-move-in-purged");
    let side = w.ok(&w.owner, "workspaces:create", json!({ "name": "Side" })).as_str().unwrap().to_owned();
    let gone = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Gone" }));
    let here = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Here" }));
    let lost = kept_database(&w, &w.ws, gone.as_str());
    let moved = kept_database(&w, &w.ws, here.as_str());
    let never = kept_database(&w, &w.ws, Some(&new_id(Table::Projects)));
    let theirs = new_id(Table::DatabaseComments);
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'databaseComments', 1.0, ?2, ?3)",
                params![theirs, json!({ "workspaceId": side, "databaseId": lost, "body": "theirs" }).to_string(), side],
            )?)
        })
        .unwrap();
    purge_all(&w, Root { kind: RootKind::Project, id: gone.as_str().unwrap().to_owned() });
    run(&w, json!({}));
    let get = |id: &str| w.app.store.read(|r| r.get(Table::Databases, id)).unwrap();
    assert!(get(&lost).is_none());
    assert_eq!(logged(&w, &lost), 0, "nothing of it was written");
    assert!(get(&moved).is_some() && get(&never).is_some());
    assert_eq!(w.app.store.read(|r| r.count(Table::DatabaseRows, &[("databaseId", json!(lost))])).unwrap(), 0);
    assert_eq!(still_kept(&w), vec![format!("databaseComments {theirs}")]);
}

/// A database here already (it moved in, or came by sync) whose kept copy still names a project purged
/// since, as when it was moved to another project first: its kept rows still move in.
#[test]
fn a_kept_database_that_is_here_already_keeps_its_rows_whatever_its_kept_copy_names() {
    let w = World::new("database-move-in-here");
    let gone = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Gone" }));
    let now = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Now" }));
    let db = kept_database(&w, &w.ws, gone.as_str());
    w.app
        .store
        .write(|t| {
            let fields = json!({ "workspaceId": w.ws, "projectId": now, "name": "Kept",
                "properties": [{ "id": "title", "name": "Name", "type": "title" }] });
            t.insert_moved(Table::Databases, &db, 1.0, fields.as_object().unwrap().clone())
        })
        .unwrap();
    purge_all(&w, Root { kind: RootKind::Project, id: gone.as_str().unwrap().to_owned() });
    run(&w, json!({}));
    assert_eq!(w.app.store.read(|r| r.count(Table::DatabaseRows, &[("databaseId", json!(db))])).unwrap(), 1);
    assert_eq!(w.app.store.read(|r| r.count(Table::DatabaseViews, &[("databaseId", json!(db))])).unwrap(), 1);
    assert!(still_kept(&w).is_empty(), "{:?}", still_kept(&w));
}

/// Purging a workspace takes what krnl-import kept aside for it, rows and files, and nothing another
/// workspace kept.
#[test]
fn purging_a_workspace_takes_its_kept_rows_and_files_and_no_other_workspaces() {
    let w = World::new("database-move-in-workspace");
    let side = w.ok(&w.owner, "workspaces:create", json!({ "name": "Side" })).as_str().unwrap().to_owned();
    for ws in [&w.ws, &side] {
        kept_database(&w, ws, None);
        w.app
            .store
            .write(|t| {
                t.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'boards', 1.0, '{}', ?2)",
                    params![format!("board-{ws}"), ws],
                )?;
                t.conn().execute(
                    "insert into importedFiles (id, workspaceId, contentType, size, sha256, content) values (?1, ?2, 'image/png', 3, 'x', x'010203')",
                    params![format!("file-{ws}"), ws],
                )?;
                Ok(())
            })
            .unwrap();
    }
    assert_eq!(kept_of(&w, &w.ws), (4, 1));
    purge_all(&w, Root { kind: RootKind::Workspace, id: w.ws.clone() });
    assert_eq!(kept_of(&w, &w.ws), (0, 0));
    assert_eq!(kept_of(&w, &side), (4, 1));
}

// Not in TS: a kept database's templates move in with it (lib/purge.ts:392).
#[test]
fn database_move_in_takes_kept_templates() {
    let world = World::new("move-in-templates");
    let db = new_id(Table::Databases);
    let template = new_id(Table::DatabaseTemplates);
    world
        .app
        .store
        .write(|w| {
            for (table, id, doc) in [
                (
                    "databases",
                    &db,
                    json!({
                        "workspaceId": world.ws,
                        "name": "Leads",
                        "properties": [],
                        "rowCount": 0,
                        "nextSequence": 0,
                        "createdBy": world.me,
                    }),
                ),
                (
                    "databaseTemplates",
                    &template,
                    json!({
                        "workspaceId": world.ws,
                        "databaseId": db,
                        "name": "Inbound",
                        "values": {},
                        "order": 0,
                    }),
                ),
            ] {
                w.conn().execute(
                    "insert into importedRows (id,tbl,created,doc,workspaceId) values (?1,?2,1,?3,?4)",
                    params![id, table, doc.to_string(), world.ws],
                )?;
            }
            move_in(&world.app, w, json!({}))?;
            assert!(w.get(Table::DatabaseTemplates, &template)?.is_some());
            let kept: i64 =
                w.conn().query_row("select count(*) from importedRows where id = ?1", [&template], |r| r.get(0))?;
            assert_eq!(kept, 0);
            Ok(())
        })
        .unwrap();
}

/// A form's own actor, as the app makes one: an agent of the workspace, named for the form.
fn form_actor(w: &World, ws: &str, name: &str) -> String {
    w.put(
        Table::Members,
        json!({ "workspaceId": ws, "name": format!("Form: {name}"), "kind": "agent", "role": "member" }),
    )
}

fn kept_form(w: &World, id: &str, created: f64, db: &str, actor: &str) {
    let doc = json!({ "workspaceId": w.ws, "databaseId": db, "name": "Contact", "fields": [], "defaults": {},
                      "thankYou": "", "enabled": false, "actorId": actor });
    kept(w, "databaseForms", id, created, doc);
}

/// A form an earlier import kept while the core had no table for it moves in: with its database when that
/// is kept too, on its own when its database is here already. One whose database is neither here nor kept
/// goes. TS: hub/convex/lib/purge.ts:388 (a form goes with its database)
#[test]
fn kept_forms_move_in_with_their_database_or_after_it() {
    let w = World::new("database-move-in-forms");
    let title = json!([{ "id": "title", "name": "Name", "type": "title" }]);
    let kept_db = new_id(Table::Databases);
    kept(&w, "databases", &kept_db, 1.0, json!({ "workspaceId": w.ws, "name": "Kept", "properties": title }));
    let with_kept = new_id(Table::DatabaseForms);
    kept_form(&w, &with_kept, 2.0, &kept_db, &form_actor(&w, &w.ws, "Contact"));
    let here = w.ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": "Here" }));
    let with_here = new_id(Table::DatabaseForms);
    kept_form(&w, &with_here, 3.0, here.as_str().unwrap(), &form_actor(&w, &w.ws, "Contact"));
    let lost = new_id(Table::DatabaseForms);
    kept_form(&w, &lost, 4.0, &new_id(Table::Databases), &form_actor(&w, &w.ws, "Contact"));
    run(&w, json!({}));
    let get = |id: &str| w.app.store.read(|r| r.get(Table::DatabaseForms, id)).unwrap();
    assert_eq!(get(&with_kept).unwrap()["databaseId"], json!(kept_db));
    assert_eq!(get(&with_here).unwrap()["databaseId"], here);
    assert!(get(&lost).is_none());
    assert!(still_kept(&w).is_empty());
    assert!(logged(&w, &with_here) > 0);
    assert_eq!(logged(&w, &lost), 0);
    let listed = w.ok(&w.owner, "databaseForms:list", json!({ "databaseId": here }));
    assert_eq!(listed.as_array().unwrap().len(), 1);
}

/// A kept form whose actor is a person, misnamed, of another workspace, missing or another form's stays
/// kept, on both paths, so deleting it can never mark a person removed.
#[test]
fn a_kept_form_without_an_actor_of_its_own_stays_kept() {
    let w = World::new("database-move-in-form-actors");
    let title = json!([{ "id": "title", "name": "Name", "type": "title" }]);
    let kept_db = new_id(Table::Databases);
    kept(&w, "databases", &kept_db, 1.0, json!({ "workspaceId": w.ws, "name": "Kept", "properties": title }));
    let here = w.ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": "Here" }));
    let here = here.as_str().unwrap();
    let elsewhere = w.ok(&w.owner, "workspaces:create", json!({ "name": "Elsewhere" }));
    let shared = form_actor(&w, &w.ws, "Contact");
    let bad = [
        w.me.clone(),
        form_actor(&w, &w.ws, "Newsletter"),
        form_actor(&w, elsewhere.as_str().unwrap(), "Contact"),
        new_id(Table::Members),
    ];
    let mut expected = Vec::new();
    let mut n = 2.0;
    for db in [kept_db.as_str(), here] {
        for actor in &bad {
            let id = new_id(Table::DatabaseForms);
            kept_form(&w, &id, n, db, actor);
            expected.push(format!("databaseForms {id}"));
            n += 1.0;
        }
    }
    let (first, second) = (new_id(Table::DatabaseForms), new_id(Table::DatabaseForms));
    kept_form(&w, &first, n, &kept_db, &shared);
    kept_form(&w, &second, n + 1.0, here, &shared);
    expected.push(format!("databaseForms {second}"));
    expected.sort();
    run(&w, json!({}));
    assert_eq!(still_kept(&w), expected);
    assert!(w.app.store.read(|r| r.get(Table::DatabaseForms, &first)).unwrap().is_some());
    assert_eq!(w.app.store.read(|r| r.get(Table::Members, &w.me)).unwrap().unwrap().get("removed"), None);
}

/// A kept row of another workspace that names a database of this one never moves into it: it stays kept,
/// and the database moves in with its own rows.
#[test]
fn a_kept_child_moves_in_only_into_its_own_workspace() {
    let w = World::new("database-move-in-workspace");
    let side = w.ok(&w.owner, "workspaces:create", json!({ "name": "Side" })).as_str().unwrap().to_owned();
    let db = new_id(Table::Databases);
    kept(&w, "databases", &db, 1.0, json!({ "workspaceId": w.ws, "name": "Leads", "properties": [] }));
    let (own_view, stray_view, stray_form) =
        (new_id(Table::DatabaseViews), new_id(Table::DatabaseViews), new_id(Table::DatabaseForms));
    let view = |ws: &str| json!({ "workspaceId": ws, "databaseId": db, "name": "Table", "type": "table", "config": {}, "order": 0 });
    kept(&w, "databaseViews", &own_view, 2.0, view(&w.ws));
    kept(&w, "databaseViews", &stray_view, 3.0, view(&side));
    let actor = form_actor(&w, &side, "Contact");
    kept(
        &w,
        "databaseForms",
        &stray_form,
        4.0,
        json!({ "workspaceId": side, "databaseId": db, "name": "Contact", "fields": [], "defaults": {},
                "thankYou": "", "enabled": false, "actorId": actor }),
    );
    run(&w, json!({}));
    let here = |t: Table, id: &str| w.app.store.read(|r| r.get(t, id)).unwrap().is_some();
    assert!(here(Table::Databases, &db) && here(Table::DatabaseViews, &own_view));
    assert!(!here(Table::DatabaseViews, &stray_view) && !here(Table::DatabaseForms, &stray_form));
    let mut expected = vec![format!("databaseForms {stray_form}"), format!("databaseViews {stray_view}")];
    expected.sort();
    assert_eq!(still_kept(&w), expected);
}

/// A kept form that names no workspace is never of its database's workspace: it stays kept.
#[test]
fn a_kept_form_without_a_workspace_stays_kept() {
    let w = World::new("database-move-in-form-no-workspace");
    let here = w.ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": "Here" }));
    let form = new_id(Table::DatabaseForms);
    let actor = form_actor(&w, &w.ws, "Contact");
    kept(
        &w,
        "databaseForms",
        &form,
        2.0,
        json!({ "databaseId": here, "name": "Contact", "fields": [], "defaults": {}, "thankYou": "",
                "enabled": false, "actorId": actor }),
    );
    run(&w, json!({}));
    assert_eq!(still_kept(&w), vec![format!("databaseForms {form}")]);
}

/// A kept form is taken for an orphan, and goes, only when its own id is a form's and its database's a
/// database's: one with an id of another table, or naming a database by what is not a database id, stays.
#[test]
fn only_a_kept_form_known_to_be_an_orphan_goes() {
    let w = World::new("database-move-in-form-orphans");
    let actor = form_actor(&w, &w.ws, "Contact");
    let orphan = new_id(Table::DatabaseForms);
    let other_table = new_id(Table::DatabaseViews);
    let (not_an_id, a_row) = (new_id(Table::DatabaseForms), new_id(Table::DatabaseForms));
    kept_form(&w, &orphan, 2.0, &new_id(Table::Databases), &actor);
    kept_form(&w, &other_table, 3.0, &new_id(Table::Databases), &actor);
    kept_form(&w, &not_an_id, 4.0, "not-a-database", &actor);
    kept_form(&w, &a_row, 5.0, &new_id(Table::DatabaseRows), &actor);
    run(&w, json!({}));
    let mut expected: Vec<String> =
        [&other_table, &not_an_id, &a_row].iter().map(|id| format!("databaseForms {id}")).collect();
    expected.sort();
    assert_eq!(still_kept(&w), expected);
}

type KeptRow = (String, String, f64, String, String);
type KeptFile = (String, String, String, i64, String, Vec<u8>);

#[test]
fn parent_boundary_quarantine_keeps_existing_clock_notes_until_repair() {
    let w = World::new("quarantine-clock-note");
    let db = kept_database(&w, &w.ws, None);
    let props = json!([{"id":"clock","name":"Clock","type":"formula","settings":{"formula":{
        "expression":"dateAdd(now(), 1, \"days\")","resultType":"date","bindings":{}}}}]);
    w.app
        .store
        .write(|tx| {
            let text: String = tx.conn().query_row("select doc from importedRows where id=?1", [&db], |r| r.get(0))?;
            let mut fields: serde_json::Map<String, Value> = serde_json::from_str(&text)?;
            fields.insert("properties".into(), props);
            fields.insert("storedComputed".into(), json!(["clock"]));
            tx.insert_moved(Table::Databases, &db, 1.0, fields)?;
            tx.conn()
                .execute("update importedRows set tbl=?2, doc='{}' where id=?1", params![db, super::TIME_REFRESH])?;
            Ok(())
        })
        .unwrap();
    let bad = new_id(Table::DatabaseRows);
    kept(&w, "databaseRows", &bad, 2.0, json!({"workspaceId":w.ws,"databaseId":db,"values":{"bad\u{0}":1}}));
    let before = raw_kept(&w);
    let history = w.app.store.ops_since(0, 10000).unwrap();
    run(&w, json!({}));
    assert_eq!(raw_kept(&w), before, "quarantine must retain its existing clock note");
    assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), history);
    w.app
        .store
        .write(|tx| {
            Ok(tx.conn().execute(
                "update importedRows set doc=?2 where id=?1",
                params![bad, json!({"workspaceId":w.ws,"databaseId":db,"values":{}}).to_string()],
            )?)
        })
        .unwrap();
    run(&w, json!({}));
    assert!(still_kept(&w).is_empty());
    assert!(w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap().unwrap().get("timeRefreshAt").is_some());
}

#[test]
fn parent_boundary_quarantined_families_obey_the_continuation_budget() {
    let w = World::new("quarantine-budget");
    let mut ids: Vec<_> = (0..super::BATCH + 2).map(|_| new_id(Table::Databases)).collect();
    ids.sort();
    w.app
        .store
        .write(|tx| {
            for (i, id) in ids.iter().enumerate() {
                let name = if i + 1 == ids.len() { "Healthy" } else { "old\u{0}" };
                tx.conn().execute(
                    "insert into importedRows(id,tbl,created,doc,workspaceId) values(?1,'databases',1,?2,?3)",
                    params![id, json!({"workspaceId":w.ws,"name":name,"properties":[]}).to_string(), w.ws],
                )?;
            }
            Ok(())
        })
        .unwrap();
    let before = raw_kept(&w);
    run(&w, json!({}));
    let jobs = follow_ups(&w);
    assert_eq!(jobs.len(), 1);
    assert_eq!(jobs[0]["args"][0]["after"], ids[super::BATCH - 1]);
    assert_eq!(raw_kept(&w), before, "first pass should inspect only quarantined families");
    run(&w, jobs[0]["args"][0].clone());
    assert!(w.app.store.read(|r| r.get(Table::Databases, ids.last().unwrap())).unwrap().is_some());
    assert_eq!(raw_kept(&w), before[..before.len() - 1]);
    assert_eq!(follow_ups(&w).len(), 1, "continuation must finish without another zero-progress job");
}

#[test]
fn parent_boundary_continuations_preserve_quarantined_id_bytes() {
    let w = World::new("quarantine-id-budget");
    let mut valid = [new_id(Table::Databases), new_id(Table::Databases)];
    valid.sort();
    let ids: Vec<_> = (1..=super::BATCH + 1).map(|n| format!("{}{}", valid[0], "\0".repeat(n))).collect();
    w.app
        .store
        .write(|tx| {
            for id in ids.iter().chain(std::iter::once(&valid[1])) {
                tx.conn().execute(
                    "insert into importedRows(id,tbl,created,doc,workspaceId) values(?1,'databases',1,?2,?3)",
                    params![id, json!({"workspaceId":w.ws,"name":"Kept","properties":[]}).to_string(), w.ws],
                )?;
            }
            Ok(())
        })
        .unwrap();
    run(&w, json!({}));
    let jobs = follow_ups(&w);
    assert_eq!(jobs.len(), 1);
    let raw = jobs[0]["args"][0]["afterJson"].as_str().unwrap();
    assert_eq!(serde_json::from_str::<String>(raw).unwrap(), ids[super::BATCH - 1]);
    assert!(!raw.contains('\0'));
    assert!(w.app.store.read(|r| r.get(Table::Databases, &valid[1])).unwrap().is_none());
    run(&w, jobs[0]["args"][0].clone());
    assert!(w.app.store.read(|r| r.get(Table::Databases, &valid[1])).unwrap().is_some());
    assert_eq!(raw_kept(&w).len(), ids.len());
    assert_eq!(follow_ups(&w).len(), 1, "the stored continuation must advance past the exact raw id");
}

#[test]
fn parent_boundary_known_purged_home_removes_even_tainted_kept_data() {
    let w = World::new("quarantine-purged-home");
    let project = w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"Gone"}));
    purge_all(&w, Root { kind: RootKind::Project, id: project.as_str().unwrap().to_owned() });
    // Simulate leftovers from an older purge that did not sweep the kept pile.
    let db = kept_database(&w, &w.ws, project.as_str());
    let bad = new_id(Table::DatabaseRows);
    kept(
        &w,
        "databaseRows",
        &bad,
        2.0,
        json!({"workspaceId":w.ws,"databaseId":db,"values":{"bad\u{0}key":"raw\u{0}"}}),
    );
    let stray = new_id(Table::DatabaseRows);
    kept(&w, "databaseRows", &stray, 3.0, json!({"workspaceId":w.ws,"databaseId":format!("{db}\u{0}"),"values":{}}));
    let history = w.app.store.ops_since(0, 10000).unwrap();
    run(&w, json!({}));
    assert_eq!(still_kept(&w), [format!("databaseRows {stray}")], "only the proven family should be deleted");
    assert!(w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap().is_none());
    assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), history);
}

fn raw_kept(w: &World) -> Vec<KeptRow> {
    w.app
        .store
        .read(|r| {
            let mut s = r.conn().prepare("select id,tbl,created,doc,workspaceId from importedRows order by tbl,id")?;
            let rows = s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

fn raw_files(w: &World) -> Vec<KeptFile> {
    w.app
        .store
        .read(|r| {
            let mut s = r
                .conn()
                .prepare("select id,workspaceId,contentType,size,sha256,content from importedFiles order by id")?;
            let rows = s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

#[test]
fn legacy_boundary_kept_references_and_ids_are_quarantined_without_cleanup() {
    for kind in 0..4 {
        let w = World::new("boundary-kept-nul");
        let db = kept_database(&w, &w.ws, None);
        let row = new_id(Table::DatabaseRows);
        let row = if kind == 2 { format!("{row}\0") } else { row };
        let mut fields =
            json!({"workspaceId":w.ws,"databaseId":db,"values":{"rel":[format!("{}\0",new_id(Table::DatabaseRows))]}});
        if kind == 2 {
            fields["values"] = json!({});
        }
        kept(&w, "databaseRows", &row, 3.5, fields);
        if kind == 0 {
            w.app.store.write(|t|Ok(t.conn().execute(
                "update importedRows set doc=json_set(doc,'$.properties',json(?2)) where id=?1",
                params![db,json!([{"id":"rel","name":"Link","type":"relation","settings":{"relation":{"databaseId":format!("{}\0",new_id(Table::Databases)),"twoWay":false}}}]).to_string()])?)).unwrap();
        }
        if kind == 3 {
            w.app
                .store
                .write(|t| {
                    Ok(t.conn().execute(
                        "update importedRows set doc=?2 where id=?1",
                        params![
                            row,
                            json!({"workspaceId":w.ws,"databaseId":db,"values":{r"literal\u0000":["ok"]}}).to_string()
                        ],
                    )?)
                })
                .unwrap();
        }
        w.app.store.write(|t|Ok(t.conn().execute(
            "insert into importedFiles(id,workspaceId,contentType,size,sha256,content) values('file',?1,'text/plain',3,'sha',x'000102')",
            [&w.ws])?)).unwrap();
        let before = raw_kept(&w);
        let files = raw_files(&w);
        let log = w.app.store.ops_since(0, 10000).unwrap();
        for _ in 0..2 {
            run(&w, json!({}));
            if kind < 3 {
                assert_eq!(raw_kept(&w), before, "unsafe family changed");
                assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
                assert!(w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap().is_none());
            } else {
                assert!(still_kept(&w).is_empty(), "literal escapes are safe");
            }
            assert_eq!(raw_files(&w), files);
            assert!(follow_ups(&w).is_empty(), "quarantine must not reschedule itself");
        }
    }
}

#[test]
fn legacy_boundary_kept_family_retry_and_live_parent_pending_children() {
    for already_live in [false, true] {
        let w = World::new("boundary-kept-retry");
        let db = kept_database(&w, &w.ws, None);
        if already_live {
            let doc = raw_kept(&w).into_iter().find(|r| r.0 == db).unwrap().3;
            w.app
                .store
                .write(|t| {
                    t.insert_moved(Table::Databases, &db, 1.0, serde_json::from_str(&doc)?)?;
                    Ok(t.conn().execute("delete from importedRows where id=?1", [&db])?)
                })
                .unwrap();
        }
        let row = new_id(Table::DatabaseRows);
        let target = new_id(Table::DatabaseRows);
        let edge = new_id(Table::DatabaseRelationEdges);
        let bad = json!({"workspaceId":w.ws,"databaseId":db,"values":{"bad\u{0}key":1,"rel":[target]}});
        kept(&w, "databaseRows", &row, 4.5, bad.clone());
        kept(
            &w,
            "databaseRelationEdges",
            &edge,
            5.5,
            json!({"databaseId":db,"sourceId":row,"propertyId":"rel","targetId":target}),
        );
        let snapshot = raw_kept(&w);
        let log = w.app.store.ops_since(0, 10000).unwrap();
        for _ in 0..2 {
            run(&w, json!({}));
            assert_eq!(raw_kept(&w), snapshot, "keep the retry anchor, sibling, view and edge");
            assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
        }
        let mut repaired = bad;
        repaired["values"].as_object_mut().unwrap().remove("bad\u{0}key");
        w.app
            .store
            .write(|t| {
                Ok(t.conn()
                    .execute("update importedRows set doc=?2 where id=?1", params![row, repaired.to_string()])?)
            })
            .unwrap();
        run(&w, json!({}));
        assert!(still_kept(&w).is_empty(), "repaired ordinary children must be rediscovered");
        assert!(w.app.store.read(|r| r.get(Table::DatabaseRelationEdges, &edge)).unwrap().is_some());
        assert_eq!(w.app.store.read(|r| r.get(Table::DatabaseRows, &row)).unwrap().unwrap()["_creationTime"], 4.5);
        let moved = w.app.store.ops_since(0, 10000).unwrap();
        run(&w, json!({}));
        assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), moved, "no duplicate move ops");
    }
}

#[test]
fn legacy_boundary_invalid_project_does_not_poison_batch_or_continuation() {
    let w = World::new("boundary-kept-project");
    let mut ids = [new_id(Table::Databases), new_id(Table::Databases), new_id(Table::Databases)];
    ids.sort();
    for (i, id) in ids.iter().enumerate() {
        let mut fields = json!({"workspaceId":w.ws,"name":"Family","properties":[]});
        if i == 1 {
            fields["projectId"] = json!(format!("{}\0", new_id(Table::Projects)));
        }
        kept(&w, "databases", id, 1.0, fields);
    }
    for _ in 0..201 {
        kept(
            &w,
            "databaseRows",
            &new_id(Table::DatabaseRows),
            2.0,
            json!({"workspaceId":w.ws,"databaseId":ids[0],"values":{}}),
        );
    }

    let unsafe_row = new_id(Table::DatabaseRows);
    kept(
        &w,
        "databaseRows",
        &unsafe_row,
        3.0,
        json!({"workspaceId":w.ws,"databaseId":ids[1],"values":{"rel":["kept"]}}),
    );
    kept(
        &w,
        "databaseViews",
        &new_id(Table::DatabaseViews),
        4.0,
        json!({"workspaceId":w.ws,"databaseId":ids[1],"name":"Kept"}),
    );
    kept(
        &w,
        "databaseRelationEdges",
        &new_id(Table::DatabaseRelationEdges),
        5.0,
        json!({"databaseId":ids[1],"sourceId":unsafe_row,"propertyId":"rel","targetId":"kept"}),
    );
    let unsafe_before: Vec<_> = raw_kept(&w)
        .into_iter()
        .filter(|r| r.0 == ids[1] || serde_json::from_str::<Value>(&r.3).unwrap()["databaseId"] == ids[1])
        .collect();
    run(&w, json!({}));
    let jobs = follow_ups(&w);
    assert_eq!(jobs.len(), 1);
    run(&w, jobs[0]["args"][0].clone());
    for _ in 0..2 {
        run(&w, json!({}));
    }
    assert_eq!(raw_kept(&w), unsafe_before);
    for id in [&ids[0], &ids[2]] {
        assert!(w.app.store.read(|r| r.get(Table::Databases, id)).unwrap().is_some());
    }
    assert_eq!(follow_ups(&w).len(), 1, "no zero-progress continuation");
}

#[test]
fn legacy_boundary_late_storage_failure_rolls_back_whole_move() {
    for clock in [false, true] {
        let w = World::new("boundary-kept-sql-failure");
        let db = kept_database(&w, &w.ws, None);
        if clock {
            let props = json!([{"id":"clock","name":"Clock","type":"formula","settings":{"formula":{
                "expression":"dateAdd(now(), 1, \"days\")","resultType":"date","bindings":{}}}}]);
            w.app.store.write(|t|Ok(t.conn().execute(
                "update importedRows set doc=json_set(doc,'$.properties',json(?2),'$.storedComputed',json('[\"clock\"]')) where id=?1",
                params![db,props.to_string()])?)).unwrap();
        }
        let before = raw_kept(&w);
        let log = w.app.store.ops_since(0, 10000).unwrap();
        let sql = if clock {
            "create trigger fail_move before insert on _scheduled_functions begin select raise(abort,'injected late move failure'); end;".to_owned()
        } else {
            format!(
            "create trigger fail_move before insert on ops when new.tbl = {} begin select raise(abort,'injected late move failure'); end;",
            Table::DatabaseRows.number())
        };
        w.app.store.write(|t| Ok(t.conn().execute_batch(&sql)?)).unwrap();
        let error = w
            .app
            .store
            .write(|t| move_in(&w.app, t, json!({})).map_err(anyhow::Error::from))
            .expect_err("unexpected late SQL failures must propagate");
        assert!(format!("{error:#}").contains("injected late move failure"), "{error:#}");
        assert_eq!(raw_kept(&w), before);
        assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
        assert!(w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap().is_none());
    }
}

#[test]
fn legacy_boundary_deferred_page_source_keeps_edge_until_repair() {
    let w = World::new("boundary-deferred-edge");
    let db = w.ok(&w.owner, "databases:create", json!({"workspaceId":w.ws,"name":"Live"}));
    let row = new_id(Table::DatabaseRows);
    let target = new_id(Table::DatabaseRows);
    let page = new_id(Table::Docs);
    let edge = new_id(Table::DatabaseRelationEdges);
    kept(
        &w,
        "databaseRows",
        &row,
        4.0,
        json!({"workspaceId":w.ws,"databaseId":db,"pageId":page,"values":{"rel":[target]}}),
    );
    kept(
        &w,
        "databaseRelationEdges",
        &edge,
        5.0,
        json!({"databaseId":db,"sourceId":row,"propertyId":"rel","targetId":target}),
    );
    let before = raw_kept(&w);
    for _ in 0..2 {
        run(&w, json!({}));
        assert_eq!(raw_kept(&w), before);
    }
    w.app
        .store
        .write(|t| {
            t.insert_moved(
                Table::Docs,
                &page,
                3.0,
                serde_json::from_value(json!({"workspaceId":w.ws,"databaseRowId":row,"title":"Owned"})).unwrap(),
            )
        })
        .unwrap();
    run(&w, json!({}));
    assert!(still_kept(&w).is_empty());
    assert!(w.app.store.read(|r| r.get(Table::DatabaseRelationEdges, &edge)).unwrap().is_some());
}

fn external_foreign_ops(w: &World, ids: [&str; 5]) -> Vec<String> {
    w.app
        .store
        .read(|r| {
            let mut s = r
                .conn()
                .prepare("select seq,hlc,tbl,id,field,value from ops where id in (?1,?2,?3,?4,?5) order by seq")?;
            let rows = s.query_map(ids, |row| {
                let values = (
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                );
                Ok(serde_json::to_string(&values).unwrap())
            })?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

fn external_provenance_foreign_stamped_edges_do_not_quarantine_move_or_delete_with_b_family(tainted: bool) {
    let w = World::new("external-foreign-edge");
    let foreign = w.ok(&w.owner, "workspaces:create", json!({"name":"Foreign A"}));
    let db = kept_database(&w, &w.ws, None);
    let source = new_id(Table::DatabaseRows);
    let target = new_id(Table::DatabaseRows);
    let owned = new_id(Table::DatabaseRelationEdges);
    let alien = new_id(Table::DatabaseRelationEdges);
    for (row, values) in [(&source, json!({"rel":[target]})), (&target, json!({}))] {
        kept(&w, "databaseRows", row, 2.0, json!({"workspaceId":w.ws,"databaseId":db,"values":values}));
    }
    kept(
        &w,
        "databaseRelationEdges",
        &owned,
        3.0,
        json!({"databaseId":db,"sourceId":source,"targetId":target,"propertyId":"rel"}),
    );
    // A's live source and target belong to A; only the old edge names the later B database.
    let a_db = w.put(Table::Databases, json!({"workspaceId":foreign,"name":"A","properties":[]}));
    let a_target = w.put(Table::DatabaseRows, json!({"workspaceId":foreign,"databaseId":a_db,"values":{}}));
    let a_source =
        w.put(Table::DatabaseRows, json!({"workspaceId":foreign,"databaseId":a_db,"values":{"rel":[a_target]}}));
    kept(
        &w,
        "databaseRelationEdges",
        &alien,
        5.0,
        json!({"databaseId":db,"sourceId":a_source,"targetId":a_target,"propertyId":if tainted {"rel\0"}else{"rel"}}),
    );
    let stale_alien = new_id(Table::DatabaseRelationEdges);
    kept(
        &w,
        "databaseRelationEdges",
        &stale_alien,
        6.0,
        json!({"databaseId":db,"sourceId":a_source,"targetId":a_target,"propertyId":"stale"}),
    );
    w.app.store.write(|tx| {
        tx.conn().execute("update importedRows set workspaceId=?2 where id in (?1,?3)",params![alien,foreign.as_str().unwrap(),stale_alien])?;
        tx.conn().execute("insert into importedFiles(id,workspaceId,contentType,size,sha256,content) values('foreign-file',?1,'text/plain',3,'fixture',x'610062')",params![foreign.as_str().unwrap()])?;
        let text:String=tx.conn().query_row("select doc from importedRows where id=?1",[&db],|r|r.get(0))?;
        let mut fields:serde_json::Map<String,Value>=serde_json::from_str(&text)?;
        fields.insert("properties".into(),json!([{"id":"clock","name":"Clock","type":"formula","settings":{"formula":{"expression":"dateAdd(now(), 1, \"days\")","resultType":"date","bindings":{}}}}]));
        fields.insert("storedComputed".into(),json!(["clock"]));
        tx.insert_moved(Table::Databases,&db,1.0,fields)?;
        tx.conn().execute("update importedRows set tbl=?2,doc='{}' where id=?1",params![db,super::TIME_REFRESH])?;
        Ok(())
    }).unwrap();
    let foreign_before: Vec<_> = raw_kept(&w).into_iter().filter(|r| r.4 == foreign.as_str().unwrap()).collect();
    let files = raw_files(&w);
    let foreign_ids = [alien.as_str(), stale_alien.as_str(), a_source.as_str(), a_target.as_str(), a_db.as_str()];
    let foreign_ops = external_foreign_ops(&w, foreign_ids);
    let a_rows = w
        .app
        .store
        .read(|r| {
            Ok((
                r.get(Table::Databases, &a_db)?,
                r.get(Table::DatabaseRows, &a_source)?,
                r.get(Table::DatabaseRows, &a_target)?,
            ))
        })
        .unwrap();
    for _ in 0..2 {
        run(&w, json!({}));
        assert_eq!(raw_kept(&w), foreign_before, "neither matching nor stale foreign edges may move or be deleted");
        assert_eq!(raw_files(&w), files);
        assert_eq!(external_foreign_ops(&w, foreign_ids), foreign_ops);
    }
    assert!(
        w.app.store.read(|r| r.get(Table::DatabaseRows, &source)).unwrap().is_some(),
        "foreign taint stalled healthy B"
    );
    assert!(w.app.store.read(|r| r.get(Table::DatabaseRelationEdges, &owned)).unwrap().is_some());
    assert!(w.app.store.read(|r| r.get(Table::DatabaseRelationEdges, &alien)).unwrap().is_none());
    assert!(w.app.store.read(|r| r.get(Table::DatabaseRelationEdges, &stale_alien)).unwrap().is_none());
    assert_eq!(raw_kept(&w), foreign_before, "foreign edges and rows must not move or be called stale");
    assert_eq!(raw_files(&w), files);
    assert_eq!(external_foreign_ops(&w, foreign_ids), foreign_ops);
    assert_eq!(
        w.app
            .store
            .read(|r| Ok((
                r.get(Table::Databases, &a_db)?,
                r.get(Table::DatabaseRows, &a_source)?,
                r.get(Table::DatabaseRows, &a_target)?
            )))
            .unwrap(),
        a_rows
    );
    let database = w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap().unwrap();
    let at = database.get("timeRefreshAt").expect("B clock must progress");
    let jobs = w
        .app
        .store
        .read(|r| {
            let mut s = r.conn().prepare("select doc from _scheduled_functions")?;
            let rows = s.query_map([], |r| r.get::<_, String>(0))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .unwrap();
    assert!(jobs.iter().map(|s| serde_json::from_str::<Value>(s).unwrap()).any(|j| j["name"]
        == "databases:refreshTimeFormulas"
        && j["args"][0]["databaseId"] == db
        && j["args"][0]["at"] == *at
        && j["state"]["kind"] == "pending"));
}

#[test]
fn external_provenance_foreign_tainted_edge_progress() {
    external_provenance_foreign_stamped_edges_do_not_quarantine_move_or_delete_with_b_family(true);
}
#[test]
fn external_provenance_foreign_clean_edge_stays_foreign() {
    external_provenance_foreign_stamped_edges_do_not_quarantine_move_or_delete_with_b_family(false);
}

#[test]
fn external_provenance_owned_tainted_edge_quarantines_family_control() {
    let w = World::new("external-owned-edge");
    let db = kept_database(&w, &w.ws, None);
    let row = new_id(Table::DatabaseRows);
    let edge = new_id(Table::DatabaseRelationEdges);
    kept(&w, "databaseRows", &row, 2.0, json!({"workspaceId":w.ws,"databaseId":db,"values":{}}));
    kept(
        &w,
        "databaseRelationEdges",
        &edge,
        3.0,
        json!({"databaseId":db,"sourceId":row,"targetId":row,"propertyId":"rel\0"}),
    );
    let before = raw_kept(&w);
    let ops = w.app.store.ops_since(0, 10000).unwrap();
    for _ in 0..2 {
        run(&w, json!({}));
    }
    assert_eq!(raw_kept(&w), before);
    assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), ops);
}

fn collision_parent(w: &World, logged_parent: bool, keep_parent: bool) -> String {
    let db = kept_database(w, &w.ws, None);
    kept_form(w, &new_id(Table::DatabaseForms), 2.0, &db, &form_actor(w, &w.ws, "Contact"));
    let live = json!({"workspaceId":w.ws,"name":"Independent live copy",
        "properties":[{"id":"title","name":"Name","type":"title"}]});
    w.app
        .store
        .write(|tx| {
            if logged_parent {
                tx.insert_moved(Table::Databases, &db, 20.0, serde_json::from_value(live.clone())?)?;
            } else {
                // Older independently materialised state, with no operation proving a move.
                tx.conn()
                    .execute("insert into databases(id,created,doc) values(?1,20,?2)", params![db, live.to_string()])?;
            }
            if !keep_parent {
                tx.conn().execute("delete from importedRows where id=?1 and tbl='databases'", [&db])?;
            }
            tx.conn().execute(
                "insert into importedFiles(id,workspaceId,contentType,size,sha256,content)
            values('collision-file',?1,'text/plain',3,'sha',x'000102')",
                [&w.ws],
            )?;
            Ok(())
        })
        .unwrap();
    db
}

#[test]
fn retry_boundary_unlogged_live_collision_retains_the_kept_parent_family() {
    let w = World::new("kept-parent-collision");
    let db = collision_parent(&w, false, true);
    assert_eq!(logged(&w, &db), 0);
    let before = raw_kept(&w);
    let files = raw_files(&w);
    let ops = w.app.store.ops_since(0, 10000).unwrap();
    let live = w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap();
    assert_eq!(before.len(), 4, "the kept parent, row, view and form must be present");
    for _ in 0..2 {
        run(&w, json!({}));
        assert_eq!(raw_kept(&w), before, "an unlogged collision must retain the original parent and children");
        assert_eq!(raw_files(&w), files);
        assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), ops);
        assert_eq!(w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap(), live);
        assert_eq!(w.app.store.read(|r| r.count(Table::DatabaseRows, &[("databaseId", json!(db))])).unwrap(), 0);
        assert!(follow_ups(&w).is_empty());
    }
}

#[test]
fn retry_boundary_logged_or_live_only_parents_still_retry_children() {
    for (logged_parent, keep_parent) in [(true, true), (false, false), (true, false)] {
        let w = World::new("kept-parent-retry-control");
        let db = collision_parent(&w, logged_parent, keep_parent);
        let live = w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap();
        let parent_ops = logged(&w, &db);
        let files = raw_files(&w);
        run(&w, json!({}));
        assert!(still_kept(&w).is_empty());
        assert_eq!(w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap(), live);
        assert_eq!(logged(&w, &db), parent_ops, "retry must not rewrite the live parent");
        for table in [Table::DatabaseRows, Table::DatabaseViews, Table::DatabaseForms] {
            assert_eq!(w.app.store.read(|r| r.count(table, &[("databaseId", json!(db))])).unwrap(), 1);
        }
        let moved = w.app.store.ops_since(0, 10000).unwrap();
        run(&w, json!({}));
        assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), moved, "retry must not duplicate child operations");
        assert_eq!(raw_files(&w), files);
    }
}
