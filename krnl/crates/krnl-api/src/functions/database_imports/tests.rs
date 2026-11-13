use super::*;
use crate::functions::world::{person, World};

fn properties() -> Value {
    json!([
        {"id":"title","name":"Name","type":"title"},
        {"id":"email","name":"Email","type":"email"},
        {"id":"stage","name":"Stage","type":"select","settings":{"options":[{"id":"new","name":"New","color":"blue"},{"id":"won","name":"Won","color":"blue"}]}},
        {"id":"deal","name":"Deal value","type":"number"},
        {"id":"score","name":"Score","type":"number"},
        {"id":"follow","name":"Follow up on","type":"date"},
        {"id":"tags","name":"Tags","type":"multi_select","settings":{"options":[{"id":"hot","name":"hot","color":"blue"},{"id":"cold","name":"cold","color":"blue"}]}}
    ])
}
struct ImportWorld {
    w: World,
    db: String,
}
impl ImportWorld {
    fn new() -> Self {
        let w = World::new("database-imports");
        let db = w
            .ok(&w.owner, "databases:create", json!({"workspaceId":w.ws,"name":"Leads","properties":properties()}))
            .as_str()
            .unwrap()
            .to_owned();
        Self { w, db }
    }
    fn call(&self, name: &str, a: Value) -> Value {
        self.w.ok(&self.w.owner, &format!("databaseImports:{name}"), a)
    }
    fn refuses(&self, name: &str, a: Value, message: &str) {
        assert_eq!(self.w.refused(&self.w.owner, &format!("databaseImports:{name}"), a), message);
    }
    fn start_args(&self, total: usize) -> Value {
        json!({"databaseId":self.db,"batchId":"batch","total":total,"columns":["title"],"newProperties":[]})
    }
    fn start(&self, total: usize) -> String {
        self.call("start", self.start_args(total)).as_str().unwrap().into()
    }
    fn upload(&self, id: &str, offset: usize, rows: Value) -> Value {
        self.call("addChunk", json!({"importId":id,"offset":offset,"records":rows}))
    }
    fn job(&self, id: &str) -> Value {
        self.call("get", json!({"importId":id}))
    }
    fn patch(&self, table: Table, id: &str, patch: Value) {
        self.w
            .app
            .store
            .write(|w| {
                w.patch(table, id, fields(patch))?;
                Ok(())
            })
            .unwrap();
    }
    fn step(&self, id: &str) -> AppResult<Value> {
        ActionCtx::new(&self.w.app, None).write(|w| process(&self.w.app, w, json!({"importId":id})))
    }
    fn work(&self, id: &str) {
        work(&ActionCtx::new(&self.w.app, None), json!({"importId":id})).unwrap();
    }
    fn rows(&self) -> Vec<Value> {
        self.w.ok(&self.w.owner, "databases:view", json!({"databaseId":self.db,"request":{"limit":500}}))["rows"]
            .as_array()
            .unwrap()
            .clone()
    }
    fn count(&self, table: Table) -> i64 {
        self.w
            .app
            .store
            .read(|r| Ok(r.conn().query_row(&format!("select count(*) from {}", table.name()), [], |r| r.get(0))?))
            .unwrap()
    }
    // Equivalent server inputs only. readCsv and client importMapping are deliberately excluded.
    fn audit(&self, n: usize, chunk: usize, key: bool) -> String {
        let mut a = self.start_args(n);
        a["columns"] = json!(["title", "email", "stage", "deal", "score", "follow", "tags", "notes"]);
        let database = self.w.app.store.read(|r| r.get(Table::Databases, &self.db)).unwrap().unwrap();
        if !database.get("properties").unwrap().as_array().unwrap().iter().any(|p| p["id"] == "notes") {
            a["newProperties"] = json!([{"id":"notes","name":"Notes","type":"text"}]);
        }
        if key {
            a["keyProperty"] = json!("email");
            a["batchId"] = json!("batch-again");
        }
        let id = self.call("start", a).as_str().unwrap().to_owned();
        let records: Vec<_> = (1..=n)
            .map(|i| {
                json!([
                    format!("Lead {i}"),
                    format!("lead{i}@example.com"),
                    if i % 2 == 1 { "New" } else { "Won" },
                    (i * 100).to_string(),
                    if i % 3 == 0 { "0.5" } else { "" },
                    if i % 4 == 0 { "2026-12-01" } else { "" },
                    "hot",
                    format!("{} {i}", if key { "again" } else { "note" })
                ])
            })
            .collect();
        for (i, rows) in records.chunks(chunk).enumerate() {
            self.upload(&id, i * chunk, json!(rows));
        }
        self.call("run", json!({"importId":id}));
        self.work(&id);
        id
    }
}

// TS: hub/convex/databaseImports.test.ts:72. All backend assertions including Undo;
// excludes raw readCsv parsing and client inference/importMapping, seeds their equivalent output.
#[test]
fn audit_28_rows_and_undo() {
    let t = ImportWorld::new();
    let id = t.audit(28, 500, false);
    let job = t.job(&id);
    for (key, value) in [
        ("status", json!("done")),
        ("total", json!(28)),
        ("done", json!(28)),
        ("added", json!(28)),
        ("updated", json!(0)),
        ("errorCount", json!(0)),
    ] {
        assert_eq!(job[key], value);
    }
    let rows = t.rows();
    assert_eq!(rows.len(), 28);
    let first = rows.iter().find(|r| r["values"]["title"] == "Lead 1").unwrap();
    assert_eq!(first["values"]["deal"], 100);
    assert_eq!(first["values"]["score"], Value::Null);
    assert_eq!(first["values"]["follow"], Value::Null);
    assert_eq!(first["values"]["notes"], "note 1");
    let database = t.w.app.store.read(|r| r.get(Table::Databases, &t.db)).unwrap().unwrap();
    assert!(database.get("properties").unwrap().as_array().unwrap().iter().any(|p| p["name"] == "Notes"));
    let undo =
        t.w.ok(&t.w.owner, "databases:undo", json!({"databaseId":t.db,"batchId":"batch","undoId":"undo-import"}));
    assert_eq!(undo["restored"], 28);
    assert_eq!(undo["conflicts"], 0);
    assert!(t.rows().is_empty());
}
// TS: hub/convex/databaseImports.test.ts:88. Backend bad-row numbering, messages, no writes,
// and latest ending; excludes CSV parser and client mapping.
#[test]
fn bad_rows_write_nothing_and_latest_reports_errors() {
    let t = ImportWorld::new();
    let mut a = t.start_args(4);
    a["columns"] = json!(["title", "deal", "follow", "stage"]);
    let id = t.call("start", a);
    t.upload(
        id.as_str().unwrap(),
        0,
        json!([
            ["Fine", "100", "2026-11-01", "New"],
            ["Bad number", "abc", "2026-11-03", "New"],
            ["Bad date", "100", "31/12/2026", "New"],
            ["Unknown stage", "100", "2026-11-05", "Maybe"]
        ]),
    );
    t.call("run", json!({"importId":id}));
    t.work(id.as_str().unwrap());
    let job = t.call("get", json!({"importId":id}));
    assert_eq!(job["status"], "failed");
    assert_eq!(job["errorCount"], 3);
    assert_eq!(job["added"], 0);
    assert_eq!(
        job["errors"],
        json!([{"row":3,"message":"Deal value needs a number"},{"row":4,"message":"Follow up on needs a valid date or range"},{"row":5,"message":"Stage: Unknown option"}])
    );
    assert!(job["message"].as_str().unwrap().contains("Nothing was imported"));
    assert!(t.rows().is_empty());
    assert_eq!(t.call("latest", json!({"databaseId":t.db})), job);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
}
// TS: hub/convex/databaseImports.test.ts:111. Same 1200/1210 row key update and chunk sizes;
// equivalent records and mapped Notes property replace CSV parsing/client mapping.
#[test]
fn chunked_key_import_updates_1200_and_adds_10() {
    let t = ImportWorld::new();
    let first = t.audit(1200, 400, false);
    assert_eq!(t.job(&first)["added"], 1200);
    let second = t.audit(1210, 500, true);
    let job = t.job(&second);
    assert_eq!(job["status"], "done");
    assert_eq!(job["added"], 10);
    assert_eq!(job["updated"], 1200);
    let db = t.w.app.store.read(|r| r.get(Table::Databases, &t.db)).unwrap().unwrap();
    assert_eq!(db.get("rowCount"), Some(&json!(1210)));
}
// TS: hub/convex/databaseImports.test.ts:121. Backend duplicate-key failure with seeded records,
// excludes raw CSV parsing and client mapping.
#[test]
fn duplicate_key_write_fails_after_successful_check() {
    let t = ImportWorld::new();
    t.w.ok(&t.w.owner,"databases:rowsAdd",json!({"databaseId":t.db,"rows":[{"title":"One","email":"same@example.com"},{"title":"Two","email":"same@example.com"}]}));
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", "email"]);
    a["keyProperty"] = json!("email");
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Three", "same@example.com"]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    let job = t.job(&id);
    assert_eq!(job["status"], "failed");
    assert_eq!(job["added"], 0);
    assert_eq!(job["message"], "Key matches several rows");
    let mut titles: Vec<_> = t.rows().iter().map(|r| r["values"]["title"].as_str().unwrap().to_owned()).collect();
    titles.sort();
    assert_eq!(titles, vec!["One", "Two"]);
}
// TS: hub/convex/databaseImports.test.ts:136. All backend ownership, conflict, order, replay,
// cancel and restart assertions; no CSV parser/client mapping in this test.
#[test]
fn one_job_owner_order_replay_cancel() {
    let t = ImportWorld::new();
    let id = t.start(1);
    t.refuses("start", t.start_args(1), "Another import into this database is still running.");
    let other = person("other");
    t.w.ok(&other, "users:ensure", json!({}));
    assert!(t.w.call(&other, "databaseImports:get", json!({"importId":id})).is_err());
    assert!(t.w.call(&other, "databaseImports:addChunk", json!({"importId":id,"offset":0,"records":[["x"]]})).is_err());
    t.refuses("addChunk", json!({"importId":id,"offset":5,"records":[["x"]]}), "Rows arrived out of order");
    assert_eq!(t.upload(&id, 0, json!([["Only"]])), json!({"received":1}));
    assert_eq!(t.upload(&id, 0, json!([["Only"]])), json!({"received":1}));
    assert_eq!(t.count(Table::DatabaseImportChunks), 1);
    t.call("cancel", json!({"importId":id}));
    let job = t.job(&id);
    assert_eq!(job["status"], "failed");
    assert_eq!(job["message"], "The import was cancelled.");
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    t.start(1);
}
#[test]
fn validators_and_start_refusals_are_literal() {
    let t = ImportWorld::new();
    for total in [0.0, -1.0, 0.5, 50001.0, 1e300] {
        let mut a = t.start_args(1);
        a["total"] = json!(total);
        t.refuses("start", a, "Import 1 to 50,000 rows at a time");
    }
    for batch in [String::new(), "😀".repeat(101)] {
        let mut a = t.start_args(1);
        a["batchId"] = json!(batch);
        t.refuses("start", a, "Invalid import");
    }
    for (columns, key, message) in [
        (json!(["absent"]), None, "A column maps to a property that does not exist"),
        (json!(["email"]), None, "Map a column to the title property."),
        (json!(["title", "title"]), None, "Map each property once."),
        (json!(["title"]), Some("email"), "Choose a key column that is imported"),
    ] {
        let mut a = t.start_args(1);
        a["columns"] = columns;
        if let Some(k) = key {
            a["keyProperty"] = json!(k);
        }
        t.refuses("start", a, message);
    }
    for patch in [
        json!({"extra":true}),
        json!({"keyProperty":null}),
        json!({"columns":[3]}),
        json!({"newProperties":[{"id":"x","name":"X","type":"text","extra":true}]}),
        json!({"total":{"$float":"NaN"}}),
        json!({"databaseId":t.w.ws}),
    ] {
        let mut a = t.start_args(1);
        a.as_object_mut().unwrap().extend(fields(patch));
        assert!(matches!(t.w.call(&t.w.owner, "databaseImports:start", a), Err(AppError::BadArgs(_))));
    }
    let mut a = t.start_args(1);
    a["columns"] = json!(vec![Value::Null; 101]);
    t.refuses("start", a, "Invalid import");
    assert_eq!(t.call("latest", json!({"databaseId":krnl_core::new_id(Table::Databases)})), Value::Null);
    t.refuses("get", json!({"importId":krnl_core::new_id(Table::DatabaseImports)}), "No such import");
}
#[test]
fn chunks_replay_before_limits_and_validate_utf16() {
    let t = ImportWorld::new();
    let id = t.start(2);
    t.refuses("run", json!({"importId":id}), "Not every row arrived. Start the import again.");
    for offset in [0.5, 1e300] {
        t.refuses("addChunk", json!({"importId":id,"offset":offset,"records":[]}), "Rows arrived out of order");
    }
    for records in [json!([]), json!(vec![vec!["x"]; 501]), json!([["x"], ["y"], ["z"]])] {
        t.refuses("addChunk", json!({"importId":id,"offset":0,"records":records}), "Invalid chunk of rows");
    }
    t.refuses(
        "addChunk",
        json!({"importId":id,"offset":0,"records":[["x","y"]]}),
        "A row has more cells than the header.",
    );
    t.refuses(
        "addChunk",
        json!({"importId":id,"offset":0,"records":[["😀".repeat(1_000_001)]]}),
        "These rows are too large to send together",
    );
    t.upload(&id, 0, json!([["😀".repeat(1_000_000)]]));
    assert_eq!(
        t.call("addChunk", json!({"importId":id,"offset":-0.5,"records":vec![vec!["x","y"];501]})),
        json!({"received":1})
    );
    assert!(matches!(
        t.w.call(&t.w.owner, "databaseImports:addChunk", json!({"importId":id,"offset":0,"records":[],"extra":1})),
        Err(AppError::BadArgs(_))
    ));
    t.upload(&id, 1, json!([["last"]]));
    t.call("run", json!({"importId":id}));
    t.call("run", json!({"importId":id}));
    t.refuses("addChunk", json!({"importId":id,"offset":0,"records":[]}), "This import is no longer taking rows");
}
#[test]
fn stale_jobs_and_new_properties_roll_back_before_mapping_refusal() {
    let t = ImportWorld::new();
    let id = t.start(1);
    t.upload(&id, 0, json!([["old"]]));
    t.patch(Table::DatabaseImports, &id, json!({"startedAt":now_ms()-STALE_UPLOAD_MS-1000.0}));
    let mut a = t.start_args(1);
    a["newProperties"] = json!([{"id":"notes","name":"Notes","type":"text"}]);
    a["columns"] = json!(["missing"]);
    t.refuses("start", a, "A column maps to a property that does not exist");
    assert_eq!(t.job(&id)["status"], "uploading");
    assert_eq!(t.count(Table::DatabaseImportChunks), 1);
    let db = t.w.app.store.read(|r| r.get(Table::Databases, &t.db)).unwrap().unwrap();
    assert_eq!(db.get("properties"), Some(&properties()));
    let next = t.start(1);
    assert_eq!(t.job(&id)["status"], "failed");
    assert_eq!(t.job(&id)["message"], "The import stopped before it finished.");
    t.patch(Table::DatabaseImports, &next, json!({"status":"checking","startedAt":now_ms()-STALE_UPLOAD_MS-1000.0}));
    t.refuses("start", t.start_args(1), "Another import into this database is still running.");
    t.patch(Table::DatabaseImports, &next, json!({"startedAt":now_ms()-STALE_MS-1000.0}));
    t.start(1);
    assert_eq!(t.job(&next)["status"], "failed");
}
#[test]
fn checking_visits_every_chunk_and_caps_errors_before_any_write() {
    let t = ImportWorld::new();
    let mut a = t.start_args(103);
    a["columns"] = json!(["title", "deal"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["good", "1"]]));
    t.upload(&id, 1, json!(vec![vec!["bad", "abc"]; 102]));
    t.call("run", json!({"importId":id}));
    assert_eq!(t.step(&id).unwrap(), json!({"finished":false}));
    assert!(t.rows().is_empty());
    assert_eq!(t.job(&id)["done"], 1);
    assert_eq!(t.step(&id).unwrap(), json!({"finished":true}));
    let job = t.job(&id);
    assert_eq!(job["errorCount"], 102);
    assert_eq!(job["errors"].as_array().unwrap().len(), 100);
    assert_eq!(job["errors"][0]["row"], 3);
    assert!(t.rows().is_empty());
}
#[test]
fn writing_step_rolls_back_and_work_keeps_previous_committed_chunks() {
    let t = ImportWorld::new();
    let id = t.start(3);
    t.upload(&id, 0, json!([["first"]]));
    t.upload(&id, 1, json!([["second"], ["third"]]));
    t.call("run", json!({"importId":id}));
    t.step(&id).unwrap();
    t.step(&id).unwrap();
    assert!(t.rows().is_empty());
    assert_eq!(t.job(&id)["status"], "writing");
    t.step(&id).unwrap();
    assert_eq!(t.rows().len(), 1);
    // The first new row stages successfully; the second refuses. No row or count from this step survives.
    t.patch(Table::Databases, &t.db, json!({"rowCount":49999}));
    assert_eq!(t.step(&id).unwrap_err().to_string(), "Database row limit reached");
    assert_eq!(t.rows().len(), 1);
    assert_eq!(t.job(&id)["added"], 1);
    assert_eq!(t.count(Table::DatabaseImportChunks), 1);
    t.work(&id);
    let job = t.job(&id);
    assert_eq!(job["status"], "failed");
    assert_eq!(job["message"], "Database row limit reached 1 rows were already added; Undo removes them.");
    assert_eq!(t.rows().len(), 1);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    assert_eq!(indian_count(12345678.0), "1,23,45,678");
}
#[test]
fn missing_chunks_removed_member_and_cancellation_end_work() {
    let t = ImportWorld::new();
    let id = t.start(1);
    t.patch(Table::DatabaseImports, &id, json!({"status":"checking"}));
    t.work(&id);
    assert_eq!(t.job(&id)["message"], "Some of the rows were lost. Start the import again.");
    let id = t.start(1);
    t.upload(&id, 0, json!([["x"]]));
    t.call("run", json!({"importId":id}));
    t.patch(Table::Members, &t.w.me, json!({"removed":true}));
    t.work(&id);
    t.patch(Table::Members, &t.w.me, json!({"removed":false}));
    assert_eq!(t.job(&id)["message"], "The member who started this import has left the workspace");
    let id = t.start(1);
    t.upload(&id, 0, json!([["x"]]));
    t.call("run", json!({"importId":id}));
    t.call("cancel", json!({"importId":id}));
    t.work(&id);
    assert!(t.rows().is_empty());
    t.call("cancel", json!({"importId":id}));
    assert_eq!(t.job(&id)["message"], "The import was cancelled.");
    assert_eq!(message_text(&"😀".repeat(151)).encode_utf16().count(), 300);
    assert_eq!(message_text(""), "Something went wrong");
}
#[test]
fn csv_values_default_parsing_people_and_duplicate_mapping() {
    let ps = json!([{"id":"n","name":"Number","type":"number"},{"id":"p","name":"Person","type":"person"},{"id":"a","type":"created_time"}]);
    let ps = ps.as_array().unwrap();
    let members = vec![json!({"id":"m1","name":"ALICE"})];
    let values = csv_values(
        &["1,25,000".into(), "alice,Unknown".into(), "ignored".into()],
        &[Some(&ps[0]), Some(&ps[1]), Some(&ps[2])],
        &members,
    )
    .unwrap();
    assert_eq!(values.get("n"), Some(&json!(125000)));
    assert_eq!(values.get("p"), Some(&json!(["m1", "Unknown"])));
    assert_eq!(
        csv_values(&["1".into(), "2".into()], &[Some(&ps[0]), Some(&ps[0])], &[]).unwrap_err(),
        "Map each property to one column."
    );
}
#[test]
fn new_tables_are_local_and_cascade_in_parent_order() {
    assert!(Table::DatabaseImports.in_workspace());
    assert!(!Table::DatabaseImportChunks.in_workspace());
    assert!(Table::DatabaseImports.is_local());
    assert!(Table::DatabaseImportChunks.is_local());
    let t = ImportWorld::new();
    let id = t.start(1);
    t.upload(&id, 0, json!([["x"]]));
    let logged: i64 = t
        .w
        .app
        .store
        .read(|r| Ok(r.conn().query_row("select count(*) from ops where tbl in (10250,10251)", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(logged, 0);
    // The normal database removeForever path must discover chunks through their import parent.
    let result = ActionCtx::new(&t.w.app, None).write(|w| {
        crate::functions::purge::purge(
            w,
            &crate::functions::purge::Root { kind: crate::functions::purge::RootKind::Database, id: t.db.clone() },
            Default::default(),
        )
    });
    assert!(result.unwrap().done);
    assert_eq!(t.count(Table::DatabaseImports), 0);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
}

#[test]
fn latest_walks_50_rows_and_job_access_is_creator_only_even_for_owner() {
    let t = ImportWorld::new();
    let mine = t.start(1);
    t.call("cancel", json!({"importId":mine}));
    let (member, member_id) = t.w.join("importmember");
    let args = t.start_args(1);
    let id = t.w.ok(&member, "databaseImports:start", args).as_str().unwrap().to_owned();
    for path in ["get", "run", "cancel"] {
        assert_eq!(
            t.w.refused(&t.w.owner, &format!("databaseImports:{path}"), json!({"importId":id})),
            "No such import"
        );
    }
    t.refuses("addChunk", json!({"importId":id,"offset":0,"records":[]}), "No such import");
    let mut other = t.w.ok(&member, "databaseImports:get", json!({"importId":id}));
    t.w.ok(&member, "databaseImports:cancel", json!({"importId":id}));
    assert_eq!(t.call("latest", json!({"databaseId":t.db}))["_id"], mine);
    other.as_object_mut().unwrap().remove("_id");
    other.as_object_mut().unwrap().remove("_creationTime");
    other["status"] = json!("done");
    // 49 newer foreign rows plus the real foreign job put mine beyond the budget.
    for _ in 0..49 {
        t.w.put(Table::DatabaseImports, other.clone());
    }
    assert_eq!(t.call("latest", json!({"databaseId":t.db})), Value::Null);
    assert_eq!(t.w.ok(&member, "databaseImports:latest", json!({"databaseId":t.db}))["createdBy"], member_id);
    t.patch(Table::Databases, &t.db, json!({"archived":true}));
    assert_eq!(t.job(&mine)["createdBy"], t.w.me); // get needs membership, not database access.
}

#[test]
fn actual_row_writes_and_chunk_deletion_rollback_if_progress_patch_fails() {
    let t = ImportWorld::new();
    let id = t.start(1);
    t.upload(&id, 0, json!([["first"]]));
    t.call("run", json!({"importId":id}));
    t.step(&id).unwrap();
    t.w.app.store.write(|w|Ok(w.conn().execute_batch("create trigger import_step_refusal before update on databaseImports when new.doc ->> '$.status' = 'done' begin select raise(abort, 'progress write refused'); end;")?)).unwrap();
    assert!(t.step(&id).unwrap_err().to_string().contains("progress write refused"));
    assert!(t.rows().is_empty());
    assert_eq!(t.count(Table::DatabaseChanges), 0);
    assert_eq!(t.count(Table::DatabaseImportChunks), 1);
    assert_eq!(t.job(&id)["done"], 0);
    t.w.app.store.write(|w| Ok(w.conn().execute_batch("drop trigger import_step_refusal")?)).unwrap();
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    assert_eq!(t.rows().len(), 1);
}

#[test]
fn automatic_mapping_key_empty_and_first_invalid_column() {
    let t = ImportWorld::new();
    let mut a = t.start_args(1);
    a["newProperties"] = json!([{"id":"created","name":"Created","type":"created_time"}]);
    a["columns"] = json!(["title", "created"]);
    t.refuses("start", a, "Automatic properties cannot be imported");
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", "email"]);
    a["keyProperty"] = json!("email");
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["x", ""]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["errors"][0]["message"], "Email is empty, and it is the key column");
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", "stage", "email"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["x", "invalid", "invalid"]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["errors"][0]["message"], "Stage: Unknown option");
}

#[test]
fn default_template_files_and_rows_rollback_with_failed_process() {
    use crate::storage::{self, UploadRecord};
    let t = ImportWorld::new();
    let template = t.w.ok(
        &t.w.owner,
        "databaseTemplates:save",
        json!({"databaseId":t.db,"name":"Default","values":{"email":"preset@example.com"}}),
    );
    t.w.ok(&t.w.owner, "databaseTemplates:configure", json!({"databaseId":t.db,"defaultId":template}));
    let source = t.w.ok(&t.w.owner, "databaseTemplates:list", json!({"databaseId":t.db}))[0]["pageId"].clone();
    let file =
        t.w.app
            .store
            .write(|w| {
                storage::put_bytes(w, "import-template-image", b"img")?;
                storage::record_upload(
                    w,
                    &UploadRecord {
                        path: "import-template-image".into(),
                        store: "postgres".into(),
                        key: "import-template-image".into(),
                        workspace_id: t.w.ws.clone(),
                        owner: t.w.me.clone(),
                        size: 3,
                        sha256: "test".into(),
                        content_type: Some("image/png".into()),
                        grant: None,
                    },
                )
            })
            .unwrap();
    t.w.put(Table::DocMedia,json!({"workspaceId":t.w.ws,"docId":source,"storageId":file,"createdBy":t.w.me,"name":"Image","size":3,"contentType":"image/png"}));
    let before = (t.count(Table::Storage), t.count(Table::Docs), t.count(Table::DocMedia));
    let chunks = || {
        t.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select count(*) from fileChunks", [], |r| r.get::<_, i64>(0))?))
            .unwrap()
    };
    let before_chunks = chunks();
    let id = t.start(1);
    t.upload(&id, 0, json!([["Imported"]]));
    t.call("run", json!({"importId":id}));
    t.step(&id).unwrap();
    t.w.app.store.write(|w|Ok(w.conn().execute_batch("create trigger import_template_refusal before update on databaseImports when new.doc ->> '$.status' = 'done' begin select raise(abort, 'template progress refused'); end;")?)).unwrap();
    assert!(t.step(&id).unwrap_err().to_string().contains("template progress refused"));
    assert_eq!((t.count(Table::Storage), t.count(Table::Docs), t.count(Table::DocMedia)), before);
    assert_eq!(chunks(), before_chunks);
    assert!(t.rows().is_empty());
    t.w.app.store.write(|w| Ok(w.conn().execute_batch("drop trigger import_template_refusal")?)).unwrap();
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    assert_eq!(t.rows()[0]["values"]["email"], "preset@example.com");
    assert_eq!(t.count(Table::Storage), before.0 + 1);
    assert_eq!(chunks(), before_chunks + 1);
}

#[test]
fn a_changed_cell_after_check_stops_writing_with_the_exact_row_number() {
    let t = ImportWorld::new();
    let mut a = t.start_args(2);
    a["columns"] = json!(["title", "deal"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["first", "1"]]));
    t.upload(&id, 1, json!([["second", "2"]]));
    t.call("run", json!({"importId":id}));
    t.step(&id).unwrap();
    t.step(&id).unwrap();
    t.step(&id).unwrap();
    let mut props = properties();
    props[3]["settings"] = json!({"max":1});
    t.patch(Table::Databases, &t.db, json!({"properties":props}));
    t.work(&id);
    assert_eq!(
        t.job(&id)["message"],
        "Row 3: Deal value needs a number within its bounds 1 rows were already added; Undo removes them."
    );
    assert_eq!(t.rows().len(), 1);
    let id = t.start(2);
    t.upload(&id, 0, json!([["kept before cancellation"]]));
    t.upload(&id, 1, json!([["cancelled"]]));
    t.call("run", json!({"importId":id}));
    t.step(&id).unwrap();
    t.step(&id).unwrap();
    t.step(&id).unwrap();
    t.call("cancel", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.rows().len(), 2);
    assert_eq!(t.job(&id)["message"], "The import was cancelled. 1 rows were already added; Undo removes them.");
    assert_eq!(t.step(&krnl_core::new_id(Table::DatabaseImports)).unwrap(), json!({"finished":true}));
}

#[test]
fn members_of_uses_kind_order_and_filters_removed_members_while_walking() {
    let t = ImportWorld::new();
    let (_, human) = t.w.join("importhuman");
    let agent = t.w.add_agent("Agent");
    let removed = t.w.add_agent("Removed");
    t.patch(Table::Members, &removed, json!({"removed":true}));
    let members =
        t.w.app.store.read(|r| Ok(members_of(r, &r.get(Table::Members, &t.w.me)?.unwrap()).unwrap())).unwrap();
    assert_eq!(members.first().unwrap()["id"], agent);
    assert!(members.iter().any(|m| m["id"] == human));
    assert!(members.iter().all(|m| m["id"] != removed));
}

// Integration: process -> addFor copies a linked default page through the helper supplied by #382.
#[test]
fn import_copies_a_default_template_with_a_configured_linked_database() {
    let t = ImportWorld::new();
    let view = t.w.ok(&t.w.owner, "databases:get", json!({"databaseId":t.db}))["views"][0]["_id"].clone();
    let template =
        t.w.ok(&t.w.owner, "databaseTemplates:save", json!({"databaseId":t.db,"name":"Linked default","values":{}}));
    let source = t.w.ok(&t.w.owner, "databaseTemplates:list", json!({"databaseId":t.db}))[0]["pageId"].clone();
    t.w.app.store.write(|tx| {
        let page = source.as_str().unwrap();
        let row = tx.get(Table::Docs, page)?.unwrap();
        let me = tx.get(Table::Members, &t.w.me)?.unwrap();
        let live = super::super::prosemirror::live_document(tx, page)?;
        let blocks = json!([{"type":"databaseView","props":{"databaseId":t.db,"viewId":view,"config":"{}"}}]);
        super::super::prosemirror::commit_prepared_document(
            &Ctx::new(&t.w.app, &t.w.owner), tx, &me,
            json!({"docId":page,"content":krnl_docs::document::blocks_node(&blocks)?.to_json_string(),
                   "baseVersion":live.version,"expectedRevision":row.get("revision"),"reason":"linked import template"}),
        )?;
        Ok(())
    }).unwrap();
    t.w.ok(&t.w.owner, "databaseTemplates:configure", json!({"databaseId":t.db,"defaultId":template}));
    let import = t.start(1);
    t.upload(&import, 0, json!([["Imported with a linked page"]]));
    t.call("run", json!({"importId":import}));
    t.work(&import);
    assert_eq!(t.job(&import)["status"], "done");
    let rows = t.rows();
    assert_eq!(rows.len(), 1);
    assert_ne!(rows[0]["pageId"], source);
    let linked = t.w.ok(
        &t.w.owner,
        "databaseLinked:open",
        json!({
            "docId":rows[0]["pageId"],"databaseId":t.db,"viewId":view,"config":{}
        }),
    );
    assert_eq!(linked["status"], "ready");
    assert_eq!(linked["initial"]["rows"][0]["values"]["title"], "Imported with a linked page");
}

#[test]
fn import_repair_a_partial_batch_undo_preserves_prior_work_and_later_edits() {
    let t = ImportWorld::new();
    let prior = t.w.ok(
        &t.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":t.db,"batchId":"prior","rows":[{"title":"Prior"}]}),
    );
    let id = t.start(3);
    t.upload(&id, 0, json!([["Imported"], ["Later edited"]]));
    t.upload(&id, 2, json!([["Cannot write"]]));
    t.call("run", json!({"importId":id}));
    t.step(&id).unwrap();
    t.step(&id).unwrap();
    t.step(&id).unwrap();
    let edited = t.rows().into_iter().find(|r| r["values"]["title"] == "Later edited").unwrap();
    t.w.ok(&t.w.owner, "databases:rowsUpdate", json!({"databaseId":t.db,"batchId":"later","edits":[{"rowId":edited["_id"],"values":{"title":"Keep later edit"}}]}));
    t.w.app.store.write(|w|Ok(w.conn().execute_batch("create trigger partial_import_refusal before insert on databaseRows when new.doc ->> '$.values.title' = 'Cannot write' begin select raise(abort, 'write refused'); end;")?)).unwrap();
    t.work(&id);
    let job = t.call("latest", json!({"databaseId":t.db}));
    assert_eq!(job["status"], "failed");
    assert_eq!(job["added"], 2);
    assert_eq!(job["batchId"], "batch");
    let undone = t.w.ok(
        &t.w.owner,
        "databases:undo",
        json!({"databaseId":t.db,"batchId":job["batchId"],"undoId":"explicit-partial"}),
    );
    assert_eq!(undone["restored"], 1);
    assert_eq!(undone["conflicts"], 1);
    let rows = t.rows();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().any(|r| r["_id"] == prior["ids"][0]));
    assert!(rows.iter().any(|r| r["values"]["title"] == "Keep later edit"));
}

#[test]
fn import_repair_b_fresh_key_nul_updates_without_rewriting_legacy_bytes() {
    let mut t = ImportWorld::new();
    t.db = t.w.ok(&t.w.owner,"databases:create",json!({"workspaceId":t.w.ws,"name":"Text keys","properties":[{"id":"title","name":"Name","type":"title"},{"id":"key","name":"Key","type":"text"}]})).as_str().unwrap().to_owned();
    t.w.ok(&t.w.owner, "databases:rowsAdd", json!({"databaseId":t.db,"rows":[{"title":"Existing","key":"ab"},{"title":"Legacy\u{0} untouched","key":"legacy"}]}));
    let legacy = t.rows().into_iter().find(|r| r["values"]["key"] == "legacy").unwrap();
    let raw = || {
        t.w.app
            .store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select doc from databaseRows where id=?1",
                    [legacy["_id"].as_str().unwrap()],
                    |r| r.get::<_, String>(0),
                )?)
            })
            .unwrap()
    };
    let before = raw();
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", "key"]);
    a["keyProperty"] = json!("key");
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Updated", "a\u{0}b"]]));
    t.call("run", json!({"importId":id}));
    for action in scheduler::run_due(&t.w.app, now_ms() + 1000.0).unwrap().actions {
        action.join().unwrap();
    }
    let job = t.job(&id);
    eprintln!("fresh NUL key job={job}, rows={:?}", t.rows());
    assert_eq!(job["status"], "done");
    assert_eq!((job["updated"].clone(), job["added"].clone()), (json!(1), json!(0)));
    assert_eq!(t.rows().len(), 2);
    assert_eq!(raw(), before);
}

#[test]
fn import_repair_b_fresh_records_clean_ids_names_and_nonkeys_after_raw_limits() {
    let t = ImportWorld::new();
    let member = t.w.add_agent("Known");
    let mut a = t.start_args(2);
    a["newProperties"] =
        json!([{"id":"person","name":"Person","type":"person"},{"id":"notes","name":"Notes","type":"text"}]);
    a["columns"] = json!(["title", "person", "notes"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    // Limits apply to raw input, even though persistence will remove every NUL.
    t.refuses(
        "addChunk",
        json!({"importId":id,"offset":1,"records":[["\u{0}".repeat(2_000_001)]]}),
        "Rows arrived out of order",
    );
    t.refuses(
        "addChunk",
        json!({"importId":id,"offset":0,"records":[["\u{0}".repeat(2_000_001)]]}),
        "These rows are too large to send together",
    );
    t.upload(
        &id,
        0,
        json!([["By name\u{0}", "Kn\u{0}own", "a\u{0}b"], ["By ID", format!("{}\u{0}", member), "clean"]]),
    );
    assert_eq!(
        t.call("addChunk", json!({"importId":id,"offset":0,"records":[["\u{0}".repeat(2_000_001)]]})),
        json!({"received":2})
    );
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    let rows = t.rows();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|r| r["values"]["person"] == json!([member])));
    assert!(rows.iter().any(|r| r["values"]["title"] == "By name" && r["values"]["notes"] == "ab"));
}

fn reopen_import_world(t: ImportWorld) -> ImportWorld {
    let path = t.w.app.store.path().to_owned();
    let World { app, owner, ws, general, me } = t.w;
    drop(app);
    let app = std::sync::Arc::new(App::new(krnl_store::Store::open(&path, &[6; 32]).unwrap(), owner.clone(), None));
    ImportWorld { w: World { app, owner, ws, general, me }, db: t.db }
}
fn drain_import_jobs(t: &ImportWorld) {
    for _ in 0..10 {
        for action in scheduler::run_due(&t.w.app, now_ms() + 1000.0).unwrap().actions {
            action.join().unwrap();
        }
    }
}

#[test]
fn import_repair_d_cancel_cleanup_continues_after_reopen() {
    let t = ImportWorld::new();
    let id = t.start(205);
    for i in 0..205 {
        t.upload(&id, i, json!([[format!("row {i}")]]));
    }
    t.call("cancel", json!({"importId":id}));
    t.call("cancel", json!({"importId":id}));
    assert_eq!(t.count(Table::DatabaseImportChunks), 104, "the first mutation stays bounded");
    let t = reopen_import_world(t);
    let active = t.start(1);
    t.upload(&active, 0, json!([["Other active upload"]]));
    drain_import_jobs(&t);
    assert_eq!(t.count(Table::DatabaseImportChunks), 1, "only the different active import remains");
    assert_eq!(t.job(&id)["message"], "The import was cancelled.");
    t.call("cancel", json!({"importId":active}));
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
}

#[test]
fn import_repair_d_failed_check_cleanup_is_durable_and_idempotent() {
    let t = ImportWorld::new();
    let mut a = t.start_args(205);
    a["columns"] = json!(["title", "deal"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    for i in 0..205 {
        t.upload(&id, i, json!([["bad", "abc"]]));
    }
    t.call("run", json!({"importId":id}));
    for _ in 0..205 {
        t.step(&id).unwrap();
    }
    assert_eq!(t.job(&id)["errorCount"], 205);
    assert_eq!(t.count(Table::DatabaseImportChunks), 104);
    let t = reopen_import_world(t);
    drain_import_jobs(&t);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    t.call("cancel", json!({"importId":id}));
    drain_import_jobs(&t);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    assert_eq!(t.job(&id)["message"], "Nothing was imported. Fix the rows below and import the file again.");
    assert!(t.rows().is_empty());
}

#[test]
fn import_repair_e_carried_member_missing_name_never_matches_a_blank_token() {
    let t = ImportWorld::new();
    // NOTE 2E: identical materialised shape to the paired krnl-import carried-member test.
    let (_, malformed) = t.w.join("nameless");
    t.patch(Table::Members, &malformed, json!({"name":null}));
    let known = t.w.add_agent("Known");
    t.w.add_agent(&malformed); // A name must not take precedence over this member's actual ID.
    let mut a = t.start_args(1);
    a["newProperties"] = json!([{"id":"person","name":"Person","type":"person"}]);
    a["columns"] = json!(["title", "person"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Reject blank", "Known,"]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    eprintln!("missing-name CSV job={}, rows={:?}", t.job(&id), t.rows());
    assert_eq!(t.job(&id)["status"], "failed");
    assert!(t.rows().is_empty());
    // Matching by ID does not consume name. Normal case-insensitive names still work.
    let mut a = t.start_args(2);
    a["columns"] = json!(["title", "person"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["By ID", malformed], ["By name", "kNoWn"]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    assert!(t.rows().iter().any(|r| r["values"]["title"] == "By ID" && r["values"]["person"] == json!([malformed])));
    assert!(t.rows().iter().any(|r| r["values"]["person"] == json!([known])));
}

fn cleanup_step(t: &ImportWorld, id: &str) {
    let Some(Job::Mutation(f)) = super::super::job("databaseImports:cleanup") else { panic!("registered cleanup") };
    ActionCtx::new(&t.w.app, None).write(|w| f(&t.w.app, w, json!({"importId":id}))).unwrap();
}

#[test]
fn import_repair_d_cleanup_guards_active_completed_missing_and_purged_jobs() {
    let t = ImportWorld::new();
    let small = t.start(101);
    for i in 0..101 {
        t.upload(&small, i, json!([["small"]]));
    }
    t.call("cancel", json!({"importId":small}));
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    let id = t.start(205);
    for i in 0..205 {
        t.upload(&id, i, json!([["large"]]));
    }
    t.call("cancel", json!({"importId":id}));
    for status in ["uploading", "checking", "writing", "done"] {
        t.patch(Table::DatabaseImports, &id, json!({"status":status}));
        cleanup_step(&t, &id);
        assert_eq!(t.count(Table::DatabaseImportChunks), 104);
    }
    cleanup_step(&t, &krnl_core::new_id(Table::DatabaseImports));
    assert_eq!(t.count(Table::DatabaseImportChunks), 104);
    let purged = ActionCtx::new(&t.w.app, None)
        .write(|w| {
            super::super::purge::purge(
                w,
                &super::super::purge::Root { kind: super::super::purge::RootKind::Database, id: t.db.clone() },
                Default::default(),
            )
        })
        .unwrap();
    assert!(purged.done);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    drain_import_jobs(&t);
    assert_eq!(t.count(Table::DatabaseImports), 0);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
}

#[test]
fn import_repair_d_scheduling_cleanup_and_the_terminal_state_roll_back_together() {
    let t = ImportWorld::new();
    let id = t.start(102);
    for i in 0..102 {
        t.upload(&id, i, json!([["large"]]));
    }
    t.w.app.store.write(|w|Ok(w.conn().execute_batch("create trigger cleanup_refusal before insert on _scheduled_functions when new.doc ->> '$.name' = 'databaseImports:cleanup' begin select raise(abort, 'cleanup refused'); end;")?)).unwrap();
    assert!(t.w.refused(&t.w.owner, "databaseImports:cancel", json!({"importId":id})).contains("cleanup refused"));
    assert_eq!(t.job(&id)["status"], "uploading");
    assert_eq!(t.count(Table::DatabaseImportChunks), 102);
    t.w.app.store.write(|w| Ok(w.conn().execute_batch("drop trigger cleanup_refusal")?)).unwrap();
    t.call("cancel", json!({"importId":id}));
    drain_import_jobs(&t);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
}

#[test]
fn import_repair_d_partial_writes_survive_the_cleanup_continuation() {
    let t = ImportWorld::new();
    let id = t.start(104);
    for i in 0..104 {
        t.upload(&id, i, json!([[format!("r{i}")]]));
    }
    t.call("run", json!({"importId":id}));
    for _ in 0..105 {
        t.step(&id).unwrap();
    }
    assert_eq!(t.job(&id)["added"], 1);
    t.w.app.store.write(|w|Ok(w.conn().execute_batch("create trigger partial_cleanup_refusal before insert on databaseRows when new.doc ->> '$.values.title' = 'r1' begin select raise(abort, 'write refused'); end;")?)).unwrap();
    let rows = t.rows();
    let history = t.count(Table::DatabaseChanges);
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "failed");
    assert_eq!(t.count(Table::DatabaseImportChunks), 2);
    let t = reopen_import_world(t);
    drain_import_jobs(&t);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    assert_eq!(t.rows(), rows);
    assert_eq!(t.count(Table::DatabaseChanges), history);
    assert_eq!(t.job(&id)["added"], 1);
}

#[test]
fn import_start_prunes_a_carried_template_without_values_and_rolls_back_a_later_refusal() {
    let t = ImportWorld::new();
    let save = |name: &str, values: Value| {
        t.w.ok(&t.w.owner, "databaseTemplates:save", json!({"databaseId":t.db,"name":name,"values":values}))
    };
    let missing = save("Carried missing values", json!({}));
    let valid = save("Valid preset", json!({"title":"Keep preset"}));
    // NOTE 2E: the paired importer regression accepts this identical missing-values shape.
    t.patch(Table::DatabaseTemplates, missing.as_str().unwrap(), json!({"values":null}));
    let template =
        |id: &Value| t.w.app.store.read(|r| r.get(Table::DatabaseTemplates, id.as_str().unwrap())).unwrap().unwrap();
    assert!(template(&missing).get("values").is_none());
    let original = template(&valid);
    let operations = || {
        t.w.app.store.read(|r| Ok(r.conn().query_row("select count(*) from ops", [], |r| r.get::<_, i64>(0))?)).unwrap()
    };
    let before = operations();
    let mut a = t.start_args(1);
    a["newProperties"] = json!([{"id":"notes","name":"Notes","type":"text"}]);
    a["columns"] = json!(["title", "missing"]);
    t.refuses("start", a.clone(), "A column maps to a property that does not exist");
    assert!(template(&missing).get("values").is_none());
    assert_eq!(template(&valid), original);
    assert_eq!(operations(), before);
    assert_eq!(t.count(Table::DatabaseImports), 0);
    let database = t.w.app.store.read(|r| r.get(Table::Databases, &t.db)).unwrap().unwrap();
    assert!(!database["properties"].as_array().unwrap().iter().any(|p| p["id"] == "notes"));
    a["columns"] = json!(["title", "notes"]);
    let id = t.call("start", a);
    assert_eq!(t.job(id.as_str().unwrap())["status"], "uploading");
    assert_eq!(template(&missing).get("values"), Some(&json!({})));
    assert_eq!(template(&valid), original);
    assert!(t.rows().is_empty());
    assert_eq!(t.count(Table::DatabaseChanges), 0);
}

#[test]
fn import_integrity1_shared_batch_preserves_earlier_import_and_ordinary_rows() {
    let t = ImportWorld::new();
    let ordinary = t.w.ok(
        &t.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":t.db,"batchId":"batch","rows":[{"title":"Ordinary"}]}),
    );
    let first = t.start(1);
    t.upload(&first, 0, json!([["Earlier import"]]));
    t.call("run", json!({"importId":first}));
    t.work(&first);
    let earlier = t.rows().into_iter().find(|r| r["values"]["title"] == "Earlier import").unwrap();
    let id = t.start(2);
    t.upload(&id, 0, json!([["Partial"]]));
    t.upload(&id, 1, json!([["Unwritten"]]));
    t.call("run", json!({"importId":id}));
    for _ in 0..3 {
        t.step(&id).unwrap();
    }
    t.call("cancel", json!({"importId":id}));
    let undo = t.w.ok(
        &t.w.owner,
        "databases:undo",
        json!({"databaseId":t.db,"batchId":"batch","undoId":"scoped","importId":id}),
    );
    eprintln!("integrity1 undo={undo}, rows={:?}, earlier={earlier}", t.rows());
    assert_eq!(undo["restored"], 1);
    assert!(t.rows().iter().any(|r| r["_id"] == ordinary["ids"][0]));
    assert!(t.rows().iter().any(|r| r["_id"] == earlier["_id"]));
}

#[test]
fn import_integrity2_legacy_key_alias_refuses_without_changing_either_row() {
    let mut t = ImportWorld::new();
    t.db = t.w.ok(&t.w.owner,"databases:create",json!({"workspaceId":t.w.ws,"name":"Alias keys","properties":[{"id":"title","name":"Name","type":"title"},{"id":"key","name":"Key","type":"text"}]})).as_str().unwrap().to_owned();
    let seeded = t.w.ok(
        &t.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":t.db,"rows":[{"title":"Legacy"},{"title":"Clean"}]}),
    );
    t.patch(
        Table::DatabaseRows,
        seeded["ids"][0].as_str().unwrap(),
        json!({"values":{"title":"Legacy","key":"a\u{0}b"}}),
    );
    t.patch(Table::DatabaseRows, seeded["ids"][1].as_str().unwrap(), json!({"values":{"title":"Clean","key":"ab"}}));
    let before = t.rows();
    let bytes = raw_table_rows(&t, Table::DatabaseRows);
    let mut a = t.start_args(1);
    a["keyProperty"] = json!("key");
    a["columns"] = json!(["title", "key"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Wrong target", "a\u{0}b"]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    eprintln!("integrity2 key job={}, exact rows={:?}", t.job(&id), t.rows());
    assert_eq!(t.job(&id)["status"], "failed");
    assert_eq!(t.rows(), before);
    assert_eq!(raw_table_rows(&t, Table::DatabaseRows), bytes);
}

#[test]
fn import_integrity2_legacy_person_alias_refuses_wrong_member() {
    let t = ImportWorld::new();
    let raw = t.w.add_agent("a\u{0}b");
    let clean = t.w.add_agent("ab");
    let bytes = raw_table_rows(&t, Table::Members);
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", "person"]);
    a["newProperties"] = json!([{"id":"person","name":"Person","type":"person"}]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Imported", "a\u{0}b"]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    let listed = t.w.ok(&t.w.owner, "members:list", json!({"workspaceId":t.w.ws}));
    eprintln!("integrity2 public members={listed}");
    let members = t.w.app.store.read(|r| Ok((r.get(Table::Members, &raw)?, r.get(Table::Members, &clean)?))).unwrap();
    eprintln!("integrity2 person job={}, rows={:?}, members={members:?}", t.job(&id), t.rows());
    assert_eq!(t.job(&id)["status"], "failed");
    assert!(t.rows().is_empty());
    assert_eq!(raw_table_rows(&t, Table::Members), bytes);
    assert_eq!(members.0.unwrap().get("name"), Some(&json!("a\u{0}b")));
    assert_eq!(members.1.unwrap().get("name"), Some(&json!("ab")));
}

fn removed_mapping_refuses(partial: bool) {
    let t = ImportWorld::new();
    let mut a = t.start_args(2);
    a["columns"] = json!(["title", "deal"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["First", "10"]]));
    t.upload(&id, 1, json!([["Second", "20"]]));
    t.call("run", json!({"importId":id}));
    if partial {
        for _ in 0..3 {
            t.step(&id).unwrap();
        }
    }
    let props: Vec<_> = properties().as_array().unwrap().iter().filter(|p| p["id"] != "deal").cloned().collect();
    t.w.ok(&t.w.owner, "databases:properties", json!({"databaseId":t.db,"properties":props}));
    t.work(&id);
    eprintln!("integrity3 partial={partial} job={}, rows={:?}", t.job(&id), t.rows());
    assert_eq!(t.job(&id)["status"], "failed");
    assert_eq!(t.job(&id)["added"], if partial { 1 } else { 0 });
    assert_eq!(t.rows().len(), usize::from(partial));
}
#[test]
fn import_integrity3_removed_before_check_refuses() {
    removed_mapping_refuses(false);
}
#[test]
fn import_integrity3_removed_between_writes_refuses() {
    removed_mapping_refuses(true);
}

fn finish_records(t: &ImportWorld, batch: &str, columns: Value, records: Value, key: Option<&str>) -> String {
    let mut a = t.start_args(records.as_array().unwrap().len());
    a["batchId"] = json!(batch);
    a["columns"] = columns;
    if let Some(key) = key {
        a["keyProperty"] = json!(key);
    }
    let id = t.call("start", a).as_str().unwrap().to_owned();
    for (i, chunk) in records.as_array().unwrap().chunks(500).enumerate() {
        t.upload(&id, i * 500, json!(chunk));
    }
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    id
}
fn scoped_undo(t: &ImportWorld, id: &str, batch: &str, undo: &str, cursor: Option<&str>) -> Value {
    let mut a = json!({"databaseId":t.db,"batchId":batch,"undoId":undo,"importId":id});
    if let Some(c) = cursor {
        a["cursor"] = json!(c);
    }
    t.w.ok(&t.w.owner, "databases:undo", a)
}
#[test]
fn import_scope_upsert_never_archives_an_earlier_imports_row() {
    let t = ImportWorld::new();
    finish_records(&t, "batch", json!(["title", "deal"]), json!([["Stable", "0"]]), None);
    let row = t.rows()[0]["_id"].clone();
    let id = finish_records(&t, "batch", json!(["title", "deal"]), json!([["Stable", "1"]]), Some("title"));
    assert_eq!(scoped_undo(&t, &id, "batch", "undo", None)["restored"], 1);
    assert_eq!(t.rows().len(), 1);
    assert_eq!(t.rows()[0]["_id"], row);
    assert_eq!(t.rows()[0]["values"]["deal"], 0);
}
#[test]
fn import_scope_same_batch_later_import_and_ordinary_aba_edits_stay_protected() {
    for later_import in [false, true] {
        let t = ImportWorld::new();
        finish_records(&t, "batch", json!(["title", "deal"]), json!([["Stable", "0"]]), None);
        let row = t.rows()[0]["_id"].clone();
        let id = finish_records(&t, "batch", json!(["title", "deal"]), json!([["Stable", "1"]]), Some("title"));
        if later_import {
            finish_records(&t, "batch", json!(["title", "deal"]), json!([["Stable", "2"]]), Some("title"));
        } else {
            t.w.ok(
                &t.w.owner,
                "databases:rowsUpdate",
                json!({"databaseId":t.db,"batchId":"batch","edits":[{"rowId":row,"values":{"deal":2}}]}),
            );
        }
        t.w.ok(
            &t.w.owner,
            "databases:rowsUpdate",
            json!({"databaseId":t.db,"batchId":"batch","edits":[{"rowId":row,"values":{"deal":1}}]}),
        );
        let result = scoped_undo(&t, &id, "batch", "undo", None);
        assert_eq!(result, json!({"restored":0,"conflicts":1,"cursor":null}));
        assert_eq!(t.rows()[0]["values"]["deal"], 1);
    }
}
#[test]
fn import_scope_ordinary_writes_during_and_after_import_are_not_owned() {
    let t = ImportWorld::new();
    let id = t.start(2);
    t.upload(&id, 0, json!([["Edited"]]));
    t.upload(&id, 1, json!([["Plain"]]));
    t.call("run", json!({"importId":id}));
    for _ in 0..3 {
        t.step(&id).unwrap();
    }
    let edited = t.rows()[0]["_id"].clone();
    t.w.ok(&t.w.owner, "databases:rowsAdd", json!({"databaseId":t.db,"batchId":"batch","rows":[{"title":"During"}]}));
    t.w.ok(
        &t.w.owner,
        "databases:rowsUpdate",
        json!({"databaseId":t.db,"batchId":"batch","edits":[{"rowId":edited,"values":{"title":"Keep"}}]}),
    );
    t.work(&id);
    t.w.ok(&t.w.owner, "databases:rowsAdd", json!({"databaseId":t.db,"batchId":"batch","rows":[{"title":"After"}]}));
    let result = scoped_undo(&t, &id, "batch", "undo", None);
    assert_eq!(result["restored"], 1);
    assert_eq!(result["conflicts"], 1);
    let mut titles: Vec<_> = t.rows().iter().map(|r| r["values"]["title"].as_str().unwrap().to_owned()).collect();
    titles.sort();
    assert_eq!(titles, vec!["After", "During", "Keep"]);
}
#[test]
fn import_scope_old_shared_jobs_and_invalid_scope_refuse_without_generic_fallback() {
    let t = ImportWorld::new();
    let id = finish_records(&t, "batch", json!(["title"]), json!([["Imported"]]), None);
    let args = json!({"databaseId":t.db,"batchId":"batch","undoId":"undo","importId":id});
    t.patch(Table::DatabaseImports, &id, json!({"status":"failed"}));
    for patch in [json!({"importGroup":null}), json!({"importGroup":"invalid"})] {
        t.patch(Table::DatabaseImports, &id, patch);
        assert_eq!(
            t.w.refused(&t.w.owner, "databases:undo", args.clone()),
            "This import has no reliable Undo provenance. Use row history instead."
        );
        assert_eq!(t.rows().len(), 1);
    }
    t.patch(Table::DatabaseImports, &id, json!({"status":"writing"}));
    assert_eq!(t.w.refused(&t.w.owner, "databases:undo", args.clone()), "Only a finished import can be undone");
    let mut bad = args.clone();
    bad["batchId"] = json!("other");
    assert_eq!(t.w.refused(&t.w.owner, "databases:undo", bad), "The import batch does not match");
    let other = t.w.ok(&t.w.owner, "databases:create", json!({"workspaceId":t.w.ws,"name":"Other"}));
    let mut bad = args.clone();
    bad["databaseId"] = other;
    assert_eq!(t.w.refused(&t.w.owner, "databases:undo", bad), "No such import");
    let (peer, _) = t.w.join("Peer");
    assert_eq!(t.w.refused(&peer, "databases:undo", args.clone()), "No such import");
    let foreign = person("foreign");
    t.w.ok(&foreign, "users:ensure", json!({}));
    assert!(t.w.call(&foreign, "databases:undo", args.clone()).is_err());
    let mut bad = args;
    bad["importId"] = json!("malformed");
    assert!(t.w.call(&t.w.owner, "databases:undo", bad).is_err());
    // Omitting importId keeps the original batch API, even for old jobs.
    assert_eq!(
        t.w.ok(&t.w.owner, "databases:undo", json!({"databaseId":t.db,"batchId":"batch","undoId":"generic"}))
            ["restored"],
        1
    );
}
#[test]
fn import_scope_database_refusals_precede_job_provenance_and_readonly_cannot_undo() {
    let t = ImportWorld::new();
    let id = t.start(1);
    t.patch(Table::DatabaseImports, &id, json!({"importGroup":null}));
    let args = json!({"databaseId":t.db,"batchId":"batch","undoId":"undo","importId":id});
    t.patch(Table::Databases, &t.db, json!({"conversion":{"batchId":"convert"}}));
    assert_eq!(
        t.w.refused(&t.w.owner, "databases:undo", args.clone()),
        "A property is being converted. Try again when it finishes."
    );
    t.patch(Table::Databases, &t.db, json!({"conversion":null}));
    let (peer, member) = t.w.join("Readonly");
    t.patch(Table::DatabaseImports, &id, json!({"createdBy":member}));
    t.w.app
        .store
        .write(|w| {
            let grant = crate::access::unique(w, Table::Grants, &[("memberId", json!(member))])?.unwrap();
            w.patch(
                Table::Grants,
                str_of(&grant, "_id"),
                fields(json!({"perms":{"chat":"none","issues":"none","docs":"view","boards":"none","agents":"none"}})),
            )?;
            Ok(())
        })
        .unwrap();
    assert!(t.w.refused(&peer, "databases:undo", args).contains("edit"));
}
#[test]
fn import_scope_pages_retry_and_transaction_rollback_count_only_its_changes() {
    let t = ImportWorld::new();
    t.w.ok(&t.w.owner, "databases:rowsAdd", json!({"databaseId":t.db,"batchId":"batch","rows":[{"title":"Ordinary"}]}));
    let records: Vec<_> = (0..501).map(|i| json!([format!("Imported {i}")])).collect();
    let id = finish_records(&t, "batch", json!(["title"]), json!(records), None);
    let before = t.rows();
    let count = t.count(Table::DatabaseChanges);
    t.w.app.store.write(|w|Ok(w.conn().execute_batch("create trigger scoped_undo_fail before update on databaseRows when new.doc ->> '$.archived' = 1 begin select raise(abort,'undo refused');end;")?)).unwrap();
    assert!(t
        .w
        .call(&t.w.owner, "databases:undo", json!({"databaseId":t.db,"batchId":"batch","undoId":"undo","importId":id}))
        .is_err());
    assert_eq!(t.rows(), before);
    assert_eq!(t.count(Table::DatabaseChanges), count);
    t.w.app.store.write(|w| Ok(w.conn().execute_batch("drop trigger scoped_undo_fail;")?)).unwrap();
    let first = scoped_undo(&t, &id, "batch", "undo", None);
    assert_eq!(first["restored"], 500);
    assert_eq!(first["conflicts"], 0);
    let cursor = first["cursor"].as_str().unwrap();
    let next = scoped_undo(&t, &id, "batch", "undo", Some(cursor));
    assert_eq!(next["restored"], 1);
    assert_eq!(next["conflicts"], 0);
    assert_eq!(scoped_undo(&t, &id, "batch", "undo", Some(cursor))["restored"], 0);
    assert_eq!(t.rows().len(), 1);
    assert_eq!(t.rows()[0]["values"]["title"], "Ordinary");
}
#[test]
fn import_scope_unrelated_invalid_history_is_skipped_before_validation() {
    let t = ImportWorld::new();
    let id = finish_records(&t, "batch", json!(["title"]), json!([["Imported"]]), None);
    let ordinary = t.w.ok(
        &t.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":t.db,"batchId":"ordinary","rows":[{"title":"Ordinary"}]}),
    );
    let row = ordinary["ids"][0].clone();
    t.w.put(Table::DatabaseChanges,json!({"workspaceId":t.w.ws,"databaseId":t.db,"rowId":row,"propertyId":"missing","before":"invalid","after":"invalid","by":t.w.me,"at":now_ms(),"batchId":"batch","undoDatabaseId":t.db}));
    assert_eq!(scoped_undo(&t, &id, "batch", "undo", None), json!({"restored":1,"conflicts":0,"cursor":null}));
}
#[test]
fn import_alias_clean_intent_unmapped_text_and_exact_ids_preserve_legacy_data() {
    let mut t = ImportWorld::new();
    t.db=t.w.ok(&t.w.owner,"databases:create",json!({"workspaceId":t.w.ws,"name":"Selectors","properties":[{"id":"title","name":"Name","type":"title"},{"id":"key","name":"Key","type":"text"},{"id":"person","name":"Person","type":"person"},{"id":"text","name":"Text","type":"text"}]})).as_str().unwrap().to_owned();
    let old = t.w.ok(
        &t.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":t.db,"rows":[{"title":"Legacy","key":"a\u{0}b"},{"title":"Clean","key":"ab"}]}),
    )["ids"][0]
        .clone();
    let legacy = t.w.add_agent("a\u{0}b");
    let clean = t.w.add_agent("ab");
    let original = t.w.ok(&t.w.owner, "databases:row", json!({"databaseId":t.db,"rowId":old}));
    let id = finish_records(
        &t,
        "clean",
        json!(["title", "key", "person", "text"]),
        json!([["Updated", "ab", "AB", "fresh\u{0}text"]]),
        Some("key"),
    );
    assert_eq!(t.job(&id)["updated"], 1);
    let changed = t.rows().into_iter().find(|r| r["values"]["key"] == "ab").unwrap();
    assert_eq!(changed["values"]["person"], json!([clean]));
    assert_eq!(changed["values"]["text"], "freshtext");
    finish_records(&t, "ids", json!(["title", "person"]), json!([["By ID", legacy]]), None);
    assert_eq!(t.w.ok(&t.w.owner, "databases:row", json!({"databaseId":t.db,"rowId":old})), original);
}
#[test]
fn import_alias_old_and_malformed_staging_have_explicit_safe_policies() {
    for source in [None, Some(json!("not JSON")), Some(json!("[[\"Other\"]]"))] {
        let t = ImportWorld::new();
        let mut a = t.start_args(1);
        a["columns"] = json!(["title", "deal"]);
        a["keyProperty"] = json!("title");
        let id = t.call("start", a).as_str().unwrap().to_owned();
        t.upload(&id, 0, json!([["Row", "1"]]));
        let chunk = t
            .w
            .app
            .store
            .read(|r| {
                Ok(take_rows(
                    r.walk(
                        &Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?.eq("importId", id.as_str()),
                        Order::Asc,
                        None,
                    )?,
                    1,
                )[0]
                .clone())
            })
            .unwrap();
        t.patch(Table::DatabaseImportChunks, str_of(&chunk, "_id"), json!({"sourceRecords":source}));
        t.call("run", json!({"importId":id}));
        t.work(&id);
        assert_eq!(t.job(&id)["status"], "failed");
        assert!(t.rows().is_empty());
    }
    let t = ImportWorld::new();
    let id = t.start(1);
    t.upload(&id, 0, json!([["Old text only"]]));
    let chunk =
        t.w.app
            .store
            .read(|r| {
                Ok(take_rows(
                    r.walk(
                        &Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?.eq("importId", id.as_str()),
                        Order::Asc,
                        None,
                    )?,
                    1,
                )[0]
                .clone())
            })
            .unwrap();
    t.patch(Table::DatabaseImportChunks, str_of(&chunk, "_id"), json!({"sourceRecords":null}));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
}
#[test]
fn import_mapping_deliberate_skips_and_unrelated_schema_changes_work() {
    let t = ImportWorld::new();
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", null, ""]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Keep", "Skipped", "Skipped"]]));
    let mut props = properties().as_array().unwrap().clone();
    props.push(json!({"id":"extra","name":"Extra","type":"text"}));
    t.w.ok(&t.w.owner, "databases:properties", json!({"databaseId":t.db,"properties":props}));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    assert_eq!(t.rows()[0]["values"]["title"], "Keep");
}

#[test]
fn import_scope_bad_tagged_history_rolls_back_prior_selected_restorations() {
    let t = ImportWorld::new();
    let ordinary = t.w.ok(&t.w.owner, "databases:rowsAdd", json!({"databaseId":t.db,"rows":[{"title":"Ordinary"}]}));
    let id = t.start(1);
    t.upload(&id, 0, json!([["Imported"]]));
    let group =
        t.w.app
            .store
            .read(|r| Ok(r.get(Table::DatabaseImports, &id)?.unwrap().get("importGroup").cloned()))
            .unwrap()
            .unwrap();
    let other = t.w.add_agent("Other");
    t.w.put(Table::DatabaseChanges,json!({"workspaceId":t.w.ws,"databaseId":t.db,"rowId":ordinary["ids"][0],"propertyId":"missing","before":"bad","after":"bad","by":other,"at":now_ms(),"batchId":"batch","undoDatabaseId":t.db,"importGroup":group}));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    let before = t.rows();
    let changes = t.count(Table::DatabaseChanges);
    assert_eq!(
        t.w.refused(
            &t.w.owner,
            "databases:undo",
            json!({"databaseId":t.db,"batchId":"batch","undoId":"undo","importId":id})
        ),
        "Import history provenance is invalid"
    );
    assert_eq!(t.rows(), before);
    assert_eq!(t.count(Table::DatabaseChanges), changes);
}
#[test]
fn import_alias_malformed_writing_evidence_preserves_committed_rows_and_can_be_undone() {
    let t = ImportWorld::new();
    let id = t.start(2);
    t.upload(&id, 0, json!([["First"]]));
    t.upload(&id, 1, json!([["Second"]]));
    t.call("run", json!({"importId":id}));
    for _ in 0..3 {
        t.step(&id).unwrap();
    }
    let before = t.rows();
    let chunk =
        t.w.app
            .store
            .read(|r| {
                Ok(take_rows(
                    r.walk(
                        &Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?
                            .eq("importId", id.as_str())
                            .eq("offset", 1),
                        Order::Asc,
                        None,
                    )?,
                    1,
                )[0]
                .clone())
            })
            .unwrap();
    t.patch(Table::DatabaseImportChunks, str_of(&chunk, "_id"), json!({"sourceRecords":"malformed"}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "failed");
    assert_eq!(t.job(&id)["added"], 1);
    assert_eq!(t.job(&id)["done"], 1);
    assert_eq!(t.rows(), before);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    assert_eq!(scoped_undo(&t, &id, "batch", "undo", None)["restored"], 1);
    assert!(t.rows().is_empty());
}
#[test]
fn import_alias_evidence_is_private_escaped_bounded_and_access_checks_still_win() {
    let t = ImportWorld::new();
    let id = t.start(1);
    t.upload(&id, 0, json!([["Fresh\u{0}text"]]));
    assert!(t.job(&id).get("importGroup").is_none());
    assert!(t.call("latest", json!({"databaseId":t.db})).get("sourceRecords").is_none());
    let chunk =
        t.w.app
            .store
            .read(|r| {
                Ok(take_rows(
                    r.walk(
                        &Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?.eq("importId", id.as_str()),
                        Order::Asc,
                        None,
                    )?,
                    1,
                )[0]
                .clone())
            })
            .unwrap();
    let encoded = chunk.get("sourceRecords").and_then(Value::as_str).unwrap();
    assert!(!encoded.contains('\0'));
    assert_eq!(serde_json::from_str::<Value>(encoded).unwrap(), json!([["Fresh\u{0}text"]]));
    t.patch(Table::DatabaseImportChunks, str_of(&chunk, "_id"), json!({"sourceRecords":"malformed"}));
    t.call("run", json!({"importId":id}));
    t.patch(Table::Members, &t.w.me, json!({"removed":true}));
    assert_eq!(message_of(&t.step(&id).unwrap_err()), "The member who started this import has left the workspace");
}

fn raw_table_rows(t: &ImportWorld, table: Table) -> Vec<String> {
    t.w.app
        .store
        .read(|r| {
            let mut q = r.conn().prepare(&format!("select doc from {} order by id", table.name()))?;
            let rows =
                q.query_map([], |row| row.get::<_, String>(0))?.collect::<krnl_store::rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })
        .unwrap()
}
#[test]
fn import_alias_invalid_rows_keep_the_ordinary_error_report_without_consuming_a_selector() {
    let t = ImportWorld::new();
    t.w.ok(&t.w.owner, "databases:rowsAdd", json!({"databaseId":t.db,"rows":[{"title":"a\u{0}b"},{"title":"ab"}]}));
    let before = raw_table_rows(&t, Table::DatabaseRows);
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", "deal"]);
    a["keyProperty"] = json!("title");
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["a\u{0}b", "abc"]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    let job = t.job(&id);
    assert_eq!(job["status"], "failed");
    assert_eq!(job["errorCount"], 1);
    assert_eq!(job["errors"], json!([{"row":2,"message":"Deal value needs a number"}]));
    assert_eq!(job["added"], 0);
    assert_eq!(raw_table_rows(&t, Table::DatabaseRows), before);
}

#[test]
fn import_alias_person_tokens_cannot_hide_an_added_wrong_member_behind_an_explicit_id() {
    let mut t = ImportWorld::new();
    t.db=t.w.ok(&t.w.owner,"databases:create",json!({"workspaceId":t.w.ws,"name":"Person tokens","properties":[{"id":"title","name":"Name","type":"title"},{"id":"person","name":"Person","type":"person"}]})).as_str().unwrap().to_owned();
    let legacy = t.w.add_agent("a\u{0}b");
    let clean = t.w.add_agent("ab");
    let other = t.w.add_agent("cd");
    t.w.add_agent("\u{0}");
    let bytes = raw_table_rows(&t, Table::Members);
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", "person"]);
    let id = t.call("start", a.clone()).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Must refuse", format!("a\u{0}b,{legacy}")]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    eprintln!("person token alias: legacy={legacy}, clean={clean}, job={}, rows={:?}", t.job(&id), t.rows());
    assert_eq!(t.job(&id)["status"], "failed");
    assert!(t.rows().is_empty());
    // A legacy member selected by its ID must not block an unrelated fresh NUL name.
    let fresh = t.call("start", a.clone()).as_str().unwrap().to_owned();
    t.upload(&fresh, 0, json!([["Allowed", format!("{legacy},c\u{0}d")]]));
    t.call("run", json!({"importId":fresh}));
    t.work(&fresh);
    assert_eq!(t.job(&fresh)["status"], "done");
    assert_eq!(t.rows()[0]["values"]["person"], json!([legacy, other]));
    let blank = t.call("start", a.clone()).as_str().unwrap().to_owned();
    t.upload(&blank, 0, json!([["Fresh blank", ""]]));
    t.call("run", json!({"importId":blank}));
    t.work(&blank);
    assert_eq!(t.job(&blank)["status"], "done");
    let old = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&old, 0, json!([["Lost source", "\u{0}"]]));
    let chunk = t
        .w
        .app
        .store
        .read(|r| {
            Ok(take_rows(
                r.walk(
                    &Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?.eq("importId", old.as_str()),
                    Order::Asc,
                    None,
                )?,
                1,
            )[0]
            .clone())
        })
        .unwrap();
    t.patch(Table::DatabaseImportChunks, str_of(&chunk, "_id"), json!({"sourceRecords":null}));
    t.call("run", json!({"importId":old}));
    t.work(&old);
    assert_eq!(t.job(&old)["status"], "failed");
    assert!(t.job(&old)["message"].as_str().unwrap().contains("provenance is unavailable"));
    assert_eq!(t.rows().len(), 2);
    assert_eq!(raw_table_rows(&t, Table::Members), bytes);
}

fn automatic_import_fixture(t: &ImportWorld, partial: bool) -> String {
    let mut a = t.start_args(2);
    a["columns"] = json!(["title", "deal"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["First", "10"]]));
    t.upload(&id, 1, json!([["Second", "20"]]));
    if partial {
        t.call("run", json!({"importId":id}));
        for _ in 0..3 {
            t.step(&id).unwrap();
        }
    }
    let converted = t.w.ok(&t.w.owner, "databases:convertProperty", json!({"databaseId":t.db,"property":{"id":"deal","name":"Deal value","type":"created_time"},"batchId":"make-automatic"}));
    assert_eq!(converted["cursor"], Value::Null);
    let database = t.w.app.store.read(|r| r.get(Table::Databases, &t.db)).unwrap().unwrap();
    assert!(database["properties"]
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p["id"] == "deal" && p["type"] == "created_time"));
    id
}
fn automatic_import_refuses(partial: bool) {
    let t = ImportWorld::new();
    let id = automatic_import_fixture(&t, partial);
    let before = t.rows();
    t.call("run", json!({"importId":id}));
    t.work(&id);
    let job = t.job(&id);
    eprintln!("automatic mapped property partial={partial}, job={job}, rows={:?}", t.rows());
    assert_eq!(job["status"], "failed");
    assert_eq!(job["added"], usize::from(partial));
    assert_eq!(job["done"], usize::from(partial));
    assert_eq!(
        job["message"],
        if partial {
            "A mapped property can no longer be imported. Start the import again. 1 rows were already added; Undo removes them."
        } else {
            "A mapped property can no longer be imported. Start the import again."
        }
    );
    assert_eq!(t.rows(), before);
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
    let undo = scoped_undo(&t, &id, "batch", "undo-converted-import", None);
    // Conversion is a later user edit; import Undo must retain that committed row.
    assert_eq!(undo, json!({"restored":0,"conflicts":usize::from(partial),"cursor":null}));
    assert_eq!(t.rows(), before);
}
#[test]
fn import_mapped_property_converted_to_automatic_before_checking_refuses() {
    automatic_import_refuses(false);
}
#[test]
fn import_mapped_property_converted_to_automatic_between_writes_refuses() {
    automatic_import_refuses(true);
}
#[test]
fn import_recreated_same_id_manual_property_still_consumes_its_column() {
    let t = ImportWorld::new();
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", "deal"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Manual", "10"]]));
    let without: Vec<_> = properties().as_array().unwrap().iter().filter(|p| p["id"] != "deal").cloned().collect();
    t.w.ok(&t.w.owner, "databases:properties", json!({"databaseId":t.db,"properties":without}));
    t.w.ok(&t.w.owner, "databases:properties", json!({"databaseId":t.db,"properties":properties()}));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    assert_eq!(t.rows()[0]["values"]["deal"], 10);
}
#[test]
fn import_automatic_mapping_keeps_member_and_missing_chunk_refusal_order() {
    let t = ImportWorld::new();
    let id = automatic_import_fixture(&t, false);
    t.call("run", json!({"importId":id}));
    t.w.app
        .store
        .write(|w| {
            let chunk = w.first(Table::DatabaseImportChunks, &[("importId", json!(id))])?.unwrap();
            w.delete(Table::DatabaseImportChunks, str_of(&chunk, "_id"))?;
            Ok(())
        })
        .unwrap();
    t.patch(Table::Members, &t.w.me, json!({"removed":true}));
    assert_eq!(message_of(&t.step(&id).unwrap_err()), "The member who started this import has left the workspace");
    t.patch(Table::Members, &t.w.me, json!({"removed":false}));
    assert_eq!(message_of(&t.step(&id).unwrap_err()), "Some of the rows were lost. Start the import again.");
    assert!(t.rows().is_empty());
}
