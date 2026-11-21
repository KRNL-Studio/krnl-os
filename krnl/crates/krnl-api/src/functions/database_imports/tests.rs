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
    fn worker_args(&self, id: &str) -> Value {
        let worker = self
            .w
            .app
            .store
            .read(|r| Ok(r.get(Table::DatabaseImports, id)?.and_then(|job| job.get("workerId").cloned())))
            .unwrap();
        json!({"importId":id,"scheduledId":worker})
    }
    fn step(&self, id: &str) -> AppResult<Value> {
        let args = self.worker_args(id);
        ActionCtx::new(&self.w.app, None).write(|w| process(&self.w.app, w, args))
    }
    fn work(&self, id: &str) {
        work(&ActionCtx::new(&self.w.app, None), self.worker_args(id)).unwrap();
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

// TS: hub/convex/databaseImports.test.ts:70. All backend assertions including Undo;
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
// TS: hub/convex/databaseImports.test.ts:86. Backend bad-row numbering, messages, no writes,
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
// TS: hub/convex/databaseImports.test.ts:109. Same 1200/1210 row key update and chunk sizes;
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
// TS: hub/convex/databaseImports.test.ts:119. Backend duplicate-key failure with seeded records,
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
// TS: hub/convex/databaseImports.test.ts:134. All backend ownership, conflict, order, replay,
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

// TS: hub/convex/databaseImports.test.ts:159
#[test]
fn cancellation_clears_more_than_101_chunks() {
    let t = ImportWorld::new();
    let id = t.start(103);
    for offset in 0..103 {
        t.upload(&id, offset, json!([["Lead"]]));
    }
    t.call("cancel", json!({"importId":id}));
    for _ in 0..103 {
        if t.count(Table::DatabaseImportChunks) == 0 {
            break;
        }
        for action in scheduler::run_due(&t.w.app, now_ms() + 60_000.0).unwrap().actions {
            action.join().unwrap();
        }
    }
    assert_eq!(t.job(&id)["status"], "failed");
    assert_eq!(t.count(Table::DatabaseImportChunks), 0);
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

// TS: hub/convex/databaseImports.ts:148. A failed import keeps the rows it added in its batch, and
// databases:undo with that batch takes them back where nothing changed them since.
#[test]
fn a_failed_import_is_undone_by_its_batch_and_later_edits_stay() {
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
    let undone =
        t.w.ok(&t.w.owner, "databases:undo", json!({"databaseId":t.db,"batchId":"batch","undoId":"undo-partial"}));
    assert_eq!(undone["restored"], 1);
    assert_eq!(undone["conflicts"], 1);
    let rows = t.rows();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().any(|r| r["_id"] == prior["ids"][0]));
    assert!(rows.iter().any(|r| r["values"]["title"] == "Keep later edit"));
}

// TS: hub/convex/databaseImports.test.ts:204
#[test]
fn staged_arrays_and_existing_json_strings_are_both_readable() {
    let t = ImportWorld::new();
    let mut a = t.start_args(2);
    a["columns"] = json!(["title", "email"]);
    a["keyProperty"] = json!("email");
    let id = t.call("start", a).as_str().unwrap().to_owned();
    let first = json!([["First", "first@example.com"]]);
    let second = json!([["Second", "second@example.com"]]);
    t.upload(&id, 0, first.clone());
    t.upload(&id, 1, second.clone());
    t.w.app
        .store
        .write(|w| {
            let range = Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?.eq("importId", id.as_str());
            let chunks = take_rows(w.walk(&range, Order::Asc, None)?, 2);
            assert_eq!(chunks[0]["records"], first);
            w.patch(
                Table::DatabaseImportChunks,
                str_of(&chunks[1], "_id"),
                fields(json!({"records":second.to_string(), "originalRecords":null})),
            )?;
            Ok(())
        })
        .unwrap();
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    assert_eq!(t.rows().len(), 2);
}

fn legacy_chunk(t: &ImportWorld, import_id: &str, records: Value) {
    t.w.app
        .store
        .write(|w| {
            let range = Index::get(Table::DatabaseImportChunks, "by_importId_and_offset")?.eq("importId", import_id);
            let chunk = take_rows(w.walk(&range, Order::Asc, None)?, 1).pop().unwrap();
            w.patch(
                Table::DatabaseImportChunks,
                str_of(&chunk, "_id"),
                fields(json!({"records":records,"originalRecords":null})),
            )?;
            Ok(())
        })
        .unwrap();
}

// TS: hub/convex/databaseImports.test.ts:204
#[test]
fn a_fresh_or_legacy_chunk_cannot_alias_a_key_or_person() {
    let t = ImportWorld::new();
    let member = t.w.add_agent("Known");
    t.w.ok(
        &t.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":t.db,"rows":[{"title":"Original","email":"old@example.com"}]}),
    );
    for (property, raw, clean) in [
        ("email", "old\u{0}@example.com".to_owned(), "old@example.com"),
        ("person", "Kn\u{0}own".to_owned(), "Known"),
        ("person", format!("{member}\u{0}"), member.as_str()),
    ] {
        for legacy in [false, true] {
            let mut a = t.start_args(1);
            a["columns"] = json!(["title", property]);
            if property == "email" {
                a["keyProperty"] = json!(property);
            } else {
                let database = t.w.app.store.read(|r| r.get(Table::Databases, &t.db)).unwrap().unwrap();
                if !database.get("properties").unwrap().as_array().unwrap().iter().any(|p| p["id"] == property) {
                    a["newProperties"] = json!([{"id":property,"name":"Person","type":"person"}]);
                }
            }
            let id = t.call("start", a).as_str().unwrap().to_owned();
            if !legacy {
                let name = if property == "email" { "Email" } else { "Person" };
                t.refuses(
                    "addChunk",
                    json!({"importId":id,"offset":0,"records":[["Replacement",raw]]}),
                    &format!("Row 2: {name}: A null character changes the imported value."),
                );
                t.call("cancel", json!({"importId":id}));
                continue;
            }
            t.upload(&id, 0, json!([["Replacement", clean]]));
            legacy_chunk(&t, &id, json!([["Replacement", clean]]));
            t.call("run", json!({"importId":id}));
            t.work(&id);
            let job = t.job(&id);
            assert_eq!(job["status"], "checking");
            assert_eq!(job["sourceNeeded"], 1);
            assert_eq!(job["added"], 0);
            assert_eq!(job["updated"], 0);
            t.call("cancel", json!({"importId":id}));
            assert_eq!(t.rows().len(), 1);
            assert_eq!(t.rows()[0]["values"]["title"], "Original");
        }
    }
}

// TS: hub/convex/databaseImports.ts:225-235. Count cells as sent. Free text still loses null
// characters when it is parsed, while clean person references still resolve by name and ID.
#[test]
fn records_lose_nul_only_after_the_limits_count_them_as_sent() {
    let t = ImportWorld::new();
    let member = t.w.add_agent("Known");
    let mut a = t.start_args(2);
    a["newProperties"] =
        json!([{"id":"person","name":"Person","type":"person"},{"id":"notes","name":"Notes","type":"text"}]);
    a["columns"] = json!(["title", "person", "notes"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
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
    t.upload(&id, 0, json!([["By name\u{0}", "Known", "a\u{0}b"], ["By ID", member, "clean"]]));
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

// TS: hub/convex/databaseImports.ts:188 propertiesFor prunes template presets; a stored template without
// values must not panic, and a later refusal in start rolls the new property and the prune back.
#[test]
fn start_prunes_a_template_without_values_and_rolls_back_a_later_refusal() {
    let t = ImportWorld::new();
    let save = |name: &str, values: Value| {
        t.w.ok(&t.w.owner, "databaseTemplates:save", json!({"databaseId":t.db,"name":name,"values":values}))
    };
    let missing = save("Missing values", json!({}));
    let valid = save("Valid preset", json!({"title":"Keep preset"}));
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

// TS: hub/convex/databaseImports.ts:60 (mappingOf) and :193. Null and empty columns are skipped, and a
// property added after start changes nothing.
#[test]
fn skipped_columns_and_an_unrelated_new_property_import() {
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

// TS: hub/convex/databaseImports.test.ts:273. Also cover old jobs that stored the raw NUL.
#[test]
fn headers_with_only_nul_use_the_column_number() {
    for legacy in [true, false] {
        let t = ImportWorld::new();
        let mut a = t.start_args(1);
        a["columns"] = json!(["title", "notes"]);
        a["headers"] = json!(["Company", "\0"]);
        a["newProperties"] = json!([{"id":"notes","name":"Notes","type":"text"}]);
        let id = t.call("start", a).as_str().unwrap().to_owned();
        if legacy {
            t.patch(Table::DatabaseImports, &id, json!({"headers":["Company","\0"]}));
        } else {
            assert_eq!(t.job(&id)["headers"], json!(["Company", ""]));
        }
        t.upload(&id, 0, json!([["Acme", "Keep this"]]));
        t.w.ok(&t.w.owner, "databases:properties", json!({"databaseId":t.db,"properties":properties()}));
        t.call("run", json!({"importId":id}));
        t.work(&id);
        let job = t.job(&id);
        assert_eq!(job["status"], "failed");
        assert_eq!(job["added"], 0);
        assert_eq!(job["message"], "The column 2 can no longer be imported: its property was removed.");
        assert!(t.rows().is_empty());
    }
}

// TS: hub/convex/databaseImports.test.ts:293. The client sends the compact labels.
#[test]
fn headers_for_skipped_columns_are_stored_as_empty_placeholders() {
    let t = ImportWorld::new();
    let mut a = t.start_args(1);
    a["columns"] = json!(["title", null, "email"]);
    let label = "😀".repeat(100);
    a["headers"] = json!(["Name", "Skipped", label]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Acme", "ignore", "lead@example.com"]]));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    let job = t.job(&id);
    assert_eq!(job["headers"], json!(["Name", "", label]));
    assert_eq!(job["status"], "done");
    assert_eq!(job["added"], 1);
    assert_eq!(t.rows()[0]["values"]["title"], "Acme");
}

// TS: hub/convex/databaseImports.test.ts:312
#[test]
fn headers_over_the_start_limit_are_refused_for_mapped_and_skipped_columns() {
    let t = ImportWorld::new();
    for column in [Some("email"), None] {
        let mut a = t.start_args(1);
        a["columns"] = json!(["title", column]);
        a["headers"] = json!(["Name", "😀".repeat(101)]);
        t.refuses("start", a, "Invalid import");
    }
}

// TS: hub/convex/databaseImports.test.ts:180
#[test]
fn a_property_removed_after_start_stops_checking() {
    let t = ImportWorld::new();
    let mut a = t.start_args(1);
    a["newProperties"] = json!([{"id":"notes","name":"Notes","type":"text"}]);
    a["columns"] = json!(["title", "notes"]);
    a["headers"] = json!(["Company", "Sales notes"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Acme", "Keep this"]]));
    t.w.ok(&t.w.owner, "databases:properties", json!({"databaseId":t.db,"properties":properties()}));
    t.call("run", json!({"importId":id}));
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "failed");
    assert_eq!(t.job(&id)["message"], "The column Sales notes can no longer be imported: its property was removed.");
    assert!(t.rows().is_empty());
}

// TS: hub/convex/databaseImports.test.ts:180
#[test]
fn a_property_made_automatic_after_checking_stops_writing() {
    let t = ImportWorld::new();
    let mut a = t.start_args(1);
    a["newProperties"] = json!([{"id":"notes","name":"Notes","type":"text"}]);
    a["columns"] = json!(["title", "notes"]);
    a["headers"] = json!(["Company", "Sales notes"]);
    let id = t.call("start", a).as_str().unwrap().to_owned();
    t.upload(&id, 0, json!([["Acme", "Keep this"]]));
    t.call("run", json!({"importId":id}));
    assert_eq!(t.step(&id).unwrap(), json!({"finished":false}));
    assert_eq!(t.job(&id)["status"], "writing");
    t.w.ok(
        &t.w.owner,
        "databases:convertProperty",
        json!({"databaseId":t.db,"property":{"id":"notes","name":"Notes","type":"created_time"},"batchId":"make-automatic"}),
    );
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "failed");
    assert_eq!(
        t.job(&id)["message"],
        "The column Sales notes can no longer be imported: its property is now filled in automatically."
    );
    assert!(t.rows().is_empty());
}

// TS: hub/convex/databaseImports.ts:312-330. process refuses a departed member before it looks for the
// chunk, and a lost chunk after that.
#[test]
fn process_refuses_a_departed_member_before_a_lost_chunk() {
    let t = ImportWorld::new();
    let id = t.start(1);
    t.upload(&id, 0, json!([["Lost"]]));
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

// TS: hub/convex/databaseImports.ts:168-171, :249-251 and :53. start needs a member with edit access;
// latest, and get through mineFor, need a member.
#[test]
fn start_and_latest_refuse_outsiders_and_viewers() {
    let t = ImportWorld::new();
    let outsider = person("outsider");
    t.w.ok(&outsider, "users:ensure", json!({}));
    assert_eq!(t.w.refused(&outsider, "databaseImports:start", t.start_args(1)), "You are not in this workspace");
    assert_eq!(
        t.w.refused(&outsider, "databaseImports:latest", json!({"databaseId":t.db})),
        "You are not in this workspace"
    );
    let id = t.start(1);
    assert_eq!(t.w.refused(&outsider, "databaseImports:get", json!({"importId":id})), "You are not in this workspace");
    t.call("cancel", json!({"importId":id}));
    let (viewer, member) = t.w.join("viewer");
    t.w.ok(&t.w.owner,"members:setAccess",json!({"memberId":member,"perms":{"docs":"view","chat":"none","issues":"none","boards":"none","agents":"none"}}));
    assert_eq!(t.w.refused(&viewer, "databaseImports:start", t.start_args(1)), "You need edit access to docs here");
    assert_eq!(t.w.ok(&viewer, "databaseImports:latest", json!({"databaseId":t.db})), Value::Null);
    assert_eq!(t.count(Table::DatabaseImports), 1);
}

// TS: hub/convex/databaseImports.test.ts:234
#[test]
fn a_fresh_or_legacy_chunk_cannot_alias_a_relation_or_option() {
    let t = ImportWorld::new();
    let related_id = t.w.ok(
        &t.w.owner,
        "databases:create",
        json!({
            "workspaceId":t.w.ws, "name":"Companies", "properties":properties()
        }),
    );
    t.w.ok(&t.w.owner, "databases:rowsAdd", json!({"databaseId":related_id,"rows":[{"title":"Acme"}]}));
    let related_rows = t.w.ok(&t.w.owner, "databases:view", json!({"databaseId":related_id,"request":{"limit":1}}));
    for (i, (property, reference)) in [
        ("company", "Acme"),
        ("company", related_rows["rows"][0]["_id"].as_str().unwrap()),
        ("stage", "New"),
        ("stage", "new"),
        ("tags", "hot, cold"),
    ]
    .into_iter()
    .enumerate()
    {
        for legacy in [false, true] {
            let mut a = t.start_args(1);
            a["columns"] = json!(["title", property]);
            if i == 0 && !legacy {
                a["newProperties"] = json!([{
                    "id":property, "name":"Company", "type":"relation",
                    "settings":{"relation":{"databaseId":related_id,"twoWay":false}}
                }]);
            }
            let id = t.call("start", a).as_str().unwrap().to_owned();
            let raw = format!("{}\u{0}{}", &reference[..1], &reference[1..]);
            if !legacy {
                let name = match property {
                    "company" => "Company",
                    "tags" => "Tags",
                    _ => "Stage",
                };
                t.refuses(
                    "addChunk",
                    json!({"importId":id,"offset":0,"records":[["Unsafe",raw]]}),
                    &format!("Row 2: {name}: A null character changes the imported value."),
                );
                t.call("cancel", json!({"importId":id}));
                continue;
            }
            t.upload(&id, 0, json!([["Unsafe", reference]]));
            legacy_chunk(&t, &id, json!([["Unsafe", reference]]));
            t.call("run", json!({"importId":id}));
            t.work(&id);
            let job = t.job(&id);
            assert_eq!(job["status"], "checking");
            assert_eq!(job["sourceNeeded"], 1);
            assert_eq!(job["added"], 0);
            assert_eq!(job["updated"], 0);
            t.call("cancel", json!({"importId":id}));
            assert!(t.rows().is_empty());
        }
    }
}

// TS: hub/convex/databaseImports.test.ts (a partial legacy import resumes)
#[test]
fn a_partial_legacy_import_resumes_from_the_original_rows_in_its_own_batch() {
    let t = ImportWorld::new();
    let mut args = t.start_args(2);
    args["columns"] = json!(["title", "stage"]);
    let id = t.call("start", args).as_str().unwrap().to_owned();
    let records = json!([["Second", "Won"]]);
    t.upload(&id, 0, json!([["First", "New"]]));
    t.upload(&id, 1, records.clone());
    t.patch(Table::DatabaseImports, &id, json!({"status":"checking"}));
    for _ in 0..3 {
        assert_eq!(t.step(&id).unwrap()["finished"], false);
    }
    // The first chunk was removed when it committed, so the remaining chunk is first.
    legacy_chunk(&t, &id, records.clone());
    assert_eq!(t.step(&id).unwrap()["finished"], true);
    let paused = t.job(&id);
    assert_eq!(paused["status"], "writing");
    assert_eq!(paused["sourceNeeded"], 1);
    assert_eq!(paused["done"], 1);
    assert_eq!(paused["added"], 1);
    t.refuses(
        "addChunk",
        json!({"importId":id,"offset":1,"records":[["Wrong","Won"]]}),
        "These rows do not match the staged import. Choose the original source.",
    );
    t.refuses(
        "addChunk",
        json!({"importId":id,"offset":1,"records":[["Second","W\u{0}on"]]}),
        "Row 3: Stage: A null character changes the imported value.",
    );
    assert_eq!(t.rows().len(), 1);
    t.upload(&id, 1, records);
    t.work(&id);
    assert_eq!(t.job(&id)["status"], "done");
    assert_eq!(t.job(&id)["added"], 2);
    assert_eq!(t.rows().len(), 2);
    let undo =
        t.w.ok(&t.w.owner, "databases:undo", json!({"databaseId":t.db,"batchId":"batch","undoId":"undo-resumed"}));
    assert_eq!(undo["restored"], 2);
    assert_eq!(undo["conflicts"], 0);
}
