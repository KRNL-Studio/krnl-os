//! hub/convex/databases.test.ts. Calls are made the way `/api/rpc` makes them, by `World`. Two calls
//! the TypeScript test makes "at once" (Promise.all) run one after the other here, as the store runs
//! every write in turn. Rows the core has no function for yet (a row's comment, a page's written
//! revision, a page's file) are put in the store as today's functions write them. The SQL half of
//! the Phase 1 case (compileDatabaseView) has nothing to test here: the core filters in Rust, with
//! no SQL text to inject into.

use super::*;
use crate::functions::purge::{self, Options, Root, RootKind};
use crate::functions::world::{person, World};
use crate::storage::{self, UploadRecord};
use crate::Identity;

fn leads() -> Value {
    json!([
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "amount", "name": "Amount", "type": "number", "settings": { "min": 0 } },
        { "id": "status", "name": "Status", "type": "status", "settings": { "options": [
            { "id": "new", "name": "New", "color": "blue", "group": "todo" },
            { "id": "done", "name": "Done", "color": "green", "group": "done" },
        ] } },
        { "id": "text", "name": "Notes", "type": "text" },
        { "id": "unique", "name": "ID", "type": "unique_id", "settings": { "prefix": "LEAD-" } },
    ])
}

/// `[...properties, ...more]`.
fn leads_with(more: Value) -> Value {
    let mut all = leads().as_array().unwrap().clone();
    all.extend(more.as_array().unwrap().iter().cloned());
    Value::Array(all)
}

struct Db {
    w: World,
    db: String,
}

/// The test file's `fixture()`: the owner's workspace and its Leads database.
fn fixture(name: &str) -> Db {
    let w = World::new(name);
    let db = create(&w, "Leads", leads());
    Db { w, db }
}

fn create(w: &World, name: &str, properties: Value) -> String {
    let id = w.ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": name, "properties": properties }));
    id.as_str().unwrap().to_owned()
}

/// A stranger who signed in and is in no one's workspace.
fn stranger() -> Identity {
    person("stranger")
}

fn ids(added: &Value) -> Vec<Value> {
    added["ids"].as_array().unwrap().clone()
}

fn many(n: usize, row: impl Fn(usize) -> Value) -> Value {
    Value::Array((0..n).map(row).collect())
}

impl Db {
    fn owner(&self) -> &Identity {
        &self.w.owner
    }

    fn call(&self, path: &str, more: Value) -> Value {
        let mut a = json!({ "databaseId": self.db });
        a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.w.ok(self.owner(), path, a)
    }

    fn refused(&self, path: &str, more: Value) -> String {
        let mut a = json!({ "databaseId": self.db });
        a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.w.refused(self.owner(), path, a)
    }

    fn add(&self, rows: Value) -> Value {
        self.call("databases:rowsAdd", json!({ "rows": rows }))
    }

    fn update(&self, edits: Value) -> Value {
        self.call("databases:rowsUpdate", json!({ "edits": edits }))
    }

    fn view(&self, request: Value) -> Value {
        self.call("databases:view", json!({ "request": request }))
    }

    fn row(&self, row_id: &Value) -> Value {
        self.call("databases:row", json!({ "rowId": row_id }))
    }

    fn history(&self, row_id: &Value) -> Vec<Value> {
        self.call("databases:history", json!({ "rowId": row_id }))["page"].as_array().unwrap().clone()
    }

    fn undo(&self, batch_id: &Value, undo_id: &str) -> Value {
        self.call("databases:undo", json!({ "batchId": batch_id, "undoId": undo_id }))
    }

    fn row_count(&self) -> Value {
        self.call("databases:get", json!({}))["database"]["rowCount"].clone()
    }

    fn properties(&self, properties: Value) {
        self.call("databases:properties", json!({ "properties": properties }));
    }

    fn stored(&self, table: Table, id: &Value) -> Value {
        let id = id.as_str().unwrap();
        Value::Object(self.w.app.store.read(|r| r.get(table, id)).unwrap().unwrap())
    }

    fn me(&self) -> Doc {
        self.w.app.store.read(|r| r.get(Table::Members, &self.w.me)).unwrap().unwrap()
    }
}

fn titles(page: &Value) -> Vec<Value> {
    page["rows"].as_array().unwrap().iter().map(|r| r["values"]["title"].clone()).collect()
}

fn amounts(page: &Value) -> Vec<Value> {
    page["rows"].as_array().unwrap().iter().map(|r| r["values"]["amount"].clone()).collect()
}

fn find<'a>(history: &'a [Value], property: &str) -> &'a Value {
    history.iter().find(|c| c["propertyId"] == property).unwrap_or_else(|| panic!("no {property} change"))
}

#[test]
fn typed_rows_nested_filters_numeric_sorts_groups_aggregates_search_and_keysets() {
    let d = fixture("typed-rows");
    d.add(json!([
        { "title": "Acme", "amount": 2, "status": "new", "text": "quoted" },
        { "title": "Bee", "amount": 10, "status": "done" },
        { "title": "Cat", "amount": 20, "status": "new" },
    ]));
    let request = json!({
        "filters": { "op": "or", "filters": [
            { "propertyId": "status", "op": "equals", "value": "new" },
            { "op": "and", "filters": [
                { "propertyId": "amount", "op": "gte", "value": 10 },
                { "propertyId": "amount", "op": "lt", "value": 20 },
            ] },
        ] },
        "sorts": [{ "propertyId": "amount", "direction": "desc" }],
        "groupBy": "status",
        "totals": { "amount": "sum" },
        "limit": 2,
    });
    let first = d.view(request.clone());
    assert_eq!(amounts(&first), [json!(20), json!(10)]);
    assert_eq!(first["total"], 3);
    assert_eq!(first["aggregates"]["amount"], 32);
    assert_eq!(first["groups"].as_array().unwrap().len(), 2);
    let mut next = request;
    next["cursor"] = first["cursor"].clone();
    let second = d.view(next);
    assert_eq!(amounts(&second), [json!(2)]);
    assert!(second["cursor"].is_null());
    assert_eq!(d.view(json!({ "search": "quot" }))["rows"][0]["values"]["unique"], "LEAD-1");
    assert_eq!(d.view(json!({ "search": &d.db[..6] }))["total"], 0);
    d.refused("databases:rowsAdd", json!({ "rows": [{ "title": "Bad", "amount": -1 }] }));
    d.refused("databases:rowsAdd", json!({ "rows": [{ "title": "Bad", "unique": "FORGED" }] }));
}

#[test]
fn outsiders_restricted_folders_and_cross_database_row_ids_fail_closed() {
    let d = fixture("outsiders");
    let stranger = stranger();
    d.w.ok(&stranger, "users:ensure", json!({}));
    d.w.refused(&stranger, "databases:get", json!({ "databaseId": d.db }));
    d.w.refused(&stranger, "databases:view", json!({ "databaseId": d.db, "request": {} }));
    assert_eq!(d.w.ok(&stranger, "databases:list", json!({ "workspaceId": d.w.ws })), json!([]));
    d.w.refused(&stranger, "databases:rowsAdd", json!({ "databaseId": d.db, "rows": [{ "title": "No" }] }));
    let other = create(&d.w, "Other", json!([{ "id": "title", "name": "Name", "type": "title" }]));
    let added = d.w.ok(d.owner(), "databases:rowsAdd", json!({ "databaseId": other, "rows": [{ "title": "Other" }] }));
    let stolen = ids(&added)[0].clone();
    d.refused("databases:rowsUpdate", json!({ "edits": [{ "rowId": stolen, "values": { "title": "Stolen" } }] }));
    assert!(d.row(&stolen).is_null());
}

#[test]
fn negative_zero_remains_a_numeric_value_in_filters_sorts_totals_and_manual_order() {
    let d = fixture("negative-zero");
    let added = d.add(json!([{ "title": "Zero", "amount": -0.0 }, { "title": "One", "amount": 1 }]));
    d.update(json!([{ "rowId": ids(&added)[0], "values": {}, "order": -0.0 }]));
    let page = d.view(json!({
        "filters": { "propertyId": "amount", "op": "equals", "value": -0.0 },
        "sorts": [{ "propertyId": "amount", "direction": "asc" }],
        "totals": { "amount": "sum" },
    }));
    assert_eq!(page["total"], 1);
    assert_eq!(page["aggregates"]["amount"], 0);
    assert!(!page["rows"][0]["values"]["amount"].as_f64().unwrap().is_sign_negative());
    let order = d.view(json!({}))["rows"][0]["order"].as_f64().unwrap();
    assert!(order == 0.0 && !order.is_sign_negative());
}

#[test]
fn cell_history_atomic_rollback_key_upsert_and_batch_undo_preserve_later_writes() {
    let d = fixture("cell-history");
    let row = ids(&d.add(json!([{ "title": "Acme", "amount": 2 }])))[0].clone();
    let upsert =
        d.call("databases:rowsAdd", json!({ "rows": [{ "title": "Acme", "amount": 5 }], "keyProperty": "title" }));
    assert_eq!(upsert["added"], 0);
    let update = d.update(json!([{ "rowId": row, "values": { "amount": 7, "text": "Agent quote" } }]));
    d.update(json!([{ "rowId": row, "values": { "amount": 9 } }]));
    let undone = d.undo(&update["batchId"], "undo-1");
    assert_eq!(undone["conflicts"], 1);
    assert_eq!(undone["restored"], 1);
    let after = d.row(&row);
    assert_eq!(after["values"]["amount"], 9);
    assert!(after["values"]["text"].is_null());
    d.refused(
        "databases:rowsUpdate",
        json!({ "edits": [{ "rowId": row, "values": { "amount": 100 } }, { "rowId": row, "values": { "status": "invalid" } }] }),
    );
    assert_eq!(d.row(&row)["values"]["amount"], 9);
    assert!(d.history(&row).iter().any(|c| c["propertyId"] == "amount" && c["before"] == 5 && c["after"] == 7));
}

#[test]
fn row_history_says_how_many_rows_each_batch_touched() {
    let d = fixture("batch-rows");
    let imported = d.add(json!([{ "title": "Acme" }, { "title": "Bee" }, { "title": "Cat" }]));
    let row = ids(&imported)[0].clone();
    d.update(json!([{ "rowId": row, "values": { "amount": 4 } }]));
    let history = d.history(&row);
    let created = find(&history, "__created");
    assert_eq!(created["batchId"], imported["batchId"]);
    assert_eq!(created["batchRows"], 3);
    assert_eq!(created["batchMore"], false);
    let edited = find(&history, "amount");
    assert_eq!(edited["batchRows"], 1);
    assert_eq!(edited["batchMore"], false);
}

/// KOB-34.
#[test]
fn undo_counts_and_reverts_one_batch_only_and_the_count_follows_what_is_left() {
    let d = fixture("undo-one-batch");
    let first = d.add(json!([{ "title": "A1" }, { "title": "A2" }]));
    let second = d.add(json!([{ "title": "B1" }, { "title": "B2" }, { "title": "B3" }, { "title": "B4" }]));
    // B2 is edited by a later batch, so Undo keeps it.
    d.update(json!([{ "rowId": ids(&second)[1], "values": { "amount": 3 } }]));
    let created = |row: &Value| find(&d.history(row), "__created").clone();
    assert_eq!(created(&ids(&second)[0])["batchId"], second["batchId"]);
    assert_eq!(created(&ids(&second)[0])["batchRows"], 4);
    assert_eq!(created(&ids(&first)[0])["batchRows"], 2);

    let undone = d.undo(&second["batchId"], "undo-second");
    assert_eq!((&undone["restored"], &undone["conflicts"], &undone["cursor"]), (&json!(3), &json!(1), &Value::Null));
    let mut left: Vec<String> = titles(&d.view(json!({}))).iter().map(|t| t.as_str().unwrap().to_owned()).collect();
    left.sort();
    assert_eq!(left, ["A1", "A2", "B2"]);
    // The other batch is untouched, and the kept row now says it is the only one left to revert.
    assert_eq!(created(&ids(&first)[0])["batchRows"], 2);
    let kept = created(&ids(&second)[1]);
    assert_eq!(kept["batchId"], second["batchId"]);
    assert_eq!(kept["batchRows"], 1);
}

/// The validating half of 'all Phase 1 types validate and untrusted SQL inputs remain parameters'.
#[test]
fn all_phase_one_types_validate_and_a_property_id_cannot_carry_sql() {
    assert_eq!(PROPERTY_TYPES[..18].len(), 18);
    let values = json!({
        "title": "Name", "text": "A [link](https://example.com)", "number": 10, "select": "yes",
        "multi_select": ["yes"], "status": "yes",
        "date": { "start": "2026-10-08", "end": "2026-10-09", "timeZone": "Asia/Kolkata" },
        "person": ["member"], "checkbox": true, "url": "https://example.com", "email": "a@b.com",
        "phone": "+91 1234567890", "files": ["storage"],
    });
    for ty in PROPERTY_TYPES[..18].iter().filter(|t| !automatic(&json!(t))) {
        let p = json!({ "id": ty, "name": ty, "type": ty,
            "settings": { "options": [{ "id": "yes", "name": "Yes", "color": "blue" }] } });
        validate_cell(&p, &values[*ty]).unwrap_or_else(|e| panic!("{ty}: {e}"));
    }
    let attack = json!([{ "id": "x');drop table atlas.documents;--", "name": "Title", "type": "title" }]);
    assert!(validate_properties(&attack, None).is_err());
}

#[test]
fn project_folder_restrictions_apply_to_every_database_path() {
    let d = fixture("folder-restrictions");
    let owner = d.owner().clone();
    let ws = d.w.ws.clone();
    let project = d.w.ok(&owner, "projects:create", json!({ "workspaceId": ws, "name": "Private" }));
    let code = d.w.ok(&owner, "rooms:createCode", json!({ "workspaceId": ws }));
    let guest = person("guest");
    d.w.ok(&guest, "users:ensure", json!({}));
    d.w.ok(&guest, "rooms:enter", json!({ "code": code["display"] }));
    let folder = d.w.ok(&owner, "folders:create", json!({ "projectId": project, "name": "Restricted" }));
    d.w.ok(&owner, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    let db = d.w.ok(
        &owner,
        "databases:create",
        json!({ "workspaceId": ws, "projectId": project, "folderId": folder, "name": "Private leads" }),
    );
    assert_eq!(d.w.ok(&guest, "databases:list", json!({ "workspaceId": ws, "projectId": project })), json!([]));
    d.w.refused(&guest, "databases:view", json!({ "databaseId": db, "request": {} }));
    d.w.refused(
        &guest,
        "databases:saveView",
        json!({ "databaseId": db, "name": "Leak", "type": "table", "config": {} }),
    );
    d.w.refused(
        &guest,
        "databases:create",
        json!({ "workspaceId": ws, "projectId": project, "folderId": folder, "name": "Cannot create" }),
    );
}

#[test]
fn missing_values_page_consistently_in_both_directions_and_cell_edits_merge() {
    let d = fixture("missing-values");
    let added =
        d.add(json!([{ "title": "Missing" }, { "title": "Low", "amount": 2 }, { "title": "High", "amount": 9 }]));
    for direction in ["asc", "desc"] {
        let mut cursor = Value::Null;
        let mut seen = Vec::new();
        loop {
            let page = d.view(json!({ "sorts": [{ "propertyId": "amount", "direction": direction }], "limit": 1,
                "cursor": cursor }));
            seen.push(page["rows"][0]["values"]["amount"].clone());
            cursor = page["cursor"].clone();
            if !truthy(Some(&cursor)) {
                break;
            }
        }
        let want = if direction == "asc" { json!([null, 2, 9]) } else { json!([null, 9, 2]) };
        assert_eq!(Value::Array(seen), want, "{direction}");
    }
    let row = ids(&added)[1].clone();
    d.update(json!([{ "rowId": row, "values": { "amount": 4 } }]));
    d.update(json!([{ "rowId": row, "values": { "text": "Concurrent" } }]));
    let after = d.row(&row);
    assert_eq!(after["values"]["amount"], 4);
    assert_eq!(after["values"]["text"], "Concurrent");
}

#[test]
fn conversion_stages_values_blocks_edits_keeps_history_and_cleans_removed_view_properties() {
    let d = fixture("conversion");
    let converted = json!({ "id": "text", "name": "Notes", "type": "number" });
    let added = d.add(many(101, |i| {
        let text = if i == 100 { "Cannot convert".to_owned() } else { i.to_string() };
        json!({ "title": format!("Lead {i}"), "text": text })
    }));
    let rows = ids(&added);
    let first = d.call("databases:convertProperty", json!({ "property": converted, "batchId": "convert-1" }));
    assert!(truthy(Some(&first["cursor"])));
    assert_eq!(d.row(&rows[0])["values"]["text"], "0");
    let refused =
        d.refused("databases:rowsUpdate", json!({ "edits": [{ "rowId": rows[0], "values": { "text": "No" } }] }));
    assert!(refused.contains("converted"), "{refused}");
    let last = d.call(
        "databases:convertProperty",
        json!({ "property": converted, "batchId": "convert-1", "cursor": first["cursor"] }),
    );
    assert!(last["cursor"].is_null());
    assert_eq!(last["cleared"], 1);
    assert_eq!(d.row(&rows[0])["values"]["text"], 0);
    assert!(d.history(&rows[100]).iter().any(|c| c["before"] == "Cannot convert" && c["after"].is_null()));
    let view = d.call(
        "databases:saveView",
        json!({ "name": "Numbers", "type": "table",
            "config": { "filters": { "propertyId": "text", "op": "gt", "value": 10 }, "totals": { "text": "sum" } } }),
    );
    let kept: Vec<Value> = leads().as_array().unwrap().iter().filter(|p| p["id"] != "text").cloned().collect();
    d.properties(Value::Array(kept));
    let open = d.call("databases:open", json!({}));
    let saved = open["views"].as_array().unwrap().iter().find(|v| v["_id"] == view).unwrap();
    assert_eq!(saved["config"]["totals"], json!({}));
}

#[test]
fn opening_cursor_can_continue_through_the_regular_view_query() {
    let d = fixture("opening-cursor");
    d.add(many(101, |i| json!({ "title": format!("Lead {i}") })));
    let open = d.call("databases:open", json!({}));
    assert_eq!(open["initial"]["rows"].as_array().unwrap().len(), 100);
    let mut request = open["request"].clone();
    request["cursor"] = open["initial"]["cursor"].clone();
    assert_eq!(d.view(request)["rows"].as_array().unwrap().len(), 1);
}

#[test]
fn row_attachment_pages_are_lazy_idempotent_scoped_and_follow_row_archival() {
    let d = fixture("row-pages");
    let stranger = stranger();
    d.w.ok(&stranger, "users:ensure", json!({}));
    let row = ids(&d.add(json!([{ "title": "Acme" }])))[0].clone();
    assert!(d.row(&row).get("pageId").is_none());
    d.w.refused(&stranger, "databases:ensurePage", json!({ "databaseId": d.db, "rowId": row }));
    let a = d.call("databases:ensurePage", json!({ "rowId": row }));
    let b = d.call("databases:ensurePage", json!({ "rowId": row }));
    assert_eq!(a, b);
    assert!(d.w.ok(&stranger, "docs:get", json!({ "docId": a })).is_null());
    assert_eq!(d.w.ok(d.owner(), "docs:get", json!({ "docId": a }))["doc"]["title"], "Acme");
    d.update(json!([{ "rowId": row, "values": { "title": "Acme Ltd" } }]));
    assert_eq!(d.w.ok(d.owner(), "docs:get", json!({ "docId": a }))["doc"]["title"], "Acme Ltd");
    d.update(json!([{ "rowId": row, "values": {}, "archived": true }]));
    let refused = d.w.refused(d.owner(), "prosemirror:getSnapshot", json!({ "id": a }));
    assert!(refused.contains("row page"), "{refused}");
}

#[test]
fn calendar_paging_includes_overlapping_date_ranges_and_rejects_unsafe_property_paths() {
    let d = fixture("calendar-paging");
    d.properties(leads_with(json!([{ "id": "date", "name": "Date", "type": "date" }])));
    d.add(json!([
        { "title": "Overlap", "date": { "start": "2026-09-29", "end": "2026-10-02" } },
        { "title": "Outside", "date": { "start": "2026-10-10" } },
        { "title": "Undated" },
    ]));
    let range = json!({ "propertyId": "date", "start": "2026-10-01", "end": "2026-10-07" });
    assert_eq!(titles(&d.view(json!({ "dateRange": range }))), [json!("Overlap")]);
    let mut unsafe_range = range;
    unsafe_range["propertyId"] = json!("date'); delete from documents;--");
    d.refused("databases:view", json!({ "request": { "dateRange": unsafe_range } }));
}

#[test]
fn batched_imports_roll_back_invalid_rows_merge_repeated_keys_and_keep_undo_history() {
    let d = fixture("batched-imports");
    let bad = many(500, |i| json!({ "title": format!("Lead {i}"), "amount": if i == 499 { -1 } else { i as i64 } }));
    d.refused("databases:rowsAdd", json!({ "rows": bad }));
    assert_eq!(d.row_count(), 0);
    let imported = d.call(
        "databases:rowsAdd",
        json!({ "keyProperty": "title", "rows": [
            { "title": "Acme", "amount": 1 }, { "title": "Acme", "amount": 2 }, { "title": "Bee", "amount": 3 },
        ] }),
    );
    assert_eq!(imported["added"], 2);
    assert_eq!(imported["updated"], 1);
    let rows = ids(&imported);
    assert_eq!(rows[0], rows[1]);
    assert_eq!(d.row(&rows[0])["values"]["amount"], 2);
    let repeated = d.call(
        "databases:rowsAdd",
        json!({ "keyProperty": "title", "rows": [{ "title": "Acme", "amount": 5 }, { "title": "Bee", "amount": 6 }] }),
    );
    assert_eq!(repeated["added"], 0);
    d.undo(&repeated["batchId"], "undo-import");
    assert_eq!(d.row(&rows[0])["values"]["amount"], 2);
}

#[test]
fn bulk_creations_record_one_event_and_later_history_keeps_escaped_text_and_rollback() {
    let d = fixture("bulk-creations");
    let me = d.me();
    let text = "A tab\tand newline\nwith \\ and \"quotes\" ₹";
    let rows = many(500, |i| json!({ "title": format!("Lead {i}"), "text": text, "amount": i }));
    let ctx = Ctx::new(&d.w.app, d.owner());
    let failed = d.w.app.store.write(|w| {
        add_for(&ctx, w, &me, &d.db, &rows, AddRows::default())?;
        Err::<(), _>(anyhow::anyhow!("Rollback after COPY"))
    });
    assert!(failed.unwrap_err().to_string().contains("Rollback after COPY"));
    assert_eq!(d.view(json!({}))["total"], 0);
    let added = d.add(rows);
    let row = ids(&added)[0].clone();
    let history = d.history(&row);
    assert_eq!(history.len(), 1);
    assert_eq!(history[0]["propertyId"], "__created");
    assert_eq!(history[0]["kind"], "created");
    assert_eq!(history[0]["batchId"], added["batchId"]);
    assert_eq!(d.row(&row)["values"]["text"], text);
    d.update(json!([{ "rowId": row, "values": { "text": "Changed" } }]));
    let latest = &d.history(&row)[0];
    assert_eq!(
        (&latest["propertyId"], &latest["before"], &latest["after"]),
        (&json!("text"), &json!(text), &json!("Changed"))
    );
}

#[test]
fn mixed_import_undo_batches_creations_restores_changed_upsert_cells_and_protects_later_writes() {
    let d = fixture("mixed-import-undo");
    let existing = ids(&d.add(json!([{ "title": "Existing", "amount": 1, "text": "Same" }])))[0].clone();
    let imported = d.call(
        "databases:rowsAdd",
        json!({ "keyProperty": "title", "rows": [
            { "title": "Existing", "amount": 2, "text": "Same" },
            { "title": "Fresh", "amount": 3 },
            { "title": "Fresh", "amount": 4 },
            { "title": "Keep later", "amount": 5 },
        ] }),
    );
    let rows = ids(&imported);
    let mine: Vec<Value> = d.history(&existing).into_iter().filter(|c| c["batchId"] == imported["batchId"]).collect();
    assert_eq!(mine.len(), 1);
    assert_eq!(
        (&mine[0]["propertyId"], &mine[0]["before"], &mine[0]["after"]),
        (&json!("amount"), &json!(1), &json!(2))
    );
    assert_eq!(d.history(&rows[1]).len(), 1);
    d.update(json!([{ "rowId": rows[3], "values": { "text": "Later write" } }]));
    let result = d.undo(&imported["batchId"], "mixed undo");
    assert_eq!((&result["restored"], &result["conflicts"], &result["cursor"]), (&json!(2), &json!(1), &Value::Null));
    assert_eq!(d.row_count(), 2);
    assert_eq!(d.row(&existing)["values"]["amount"], 1);
    let fresh = d.stored(Table::DatabaseRows, &rows[1]);
    assert_eq!((&fresh["archived"], &fresh["values"]["amount"]), (&json!(true), &json!(4)));
    let later = d.stored(Table::DatabaseRows, &rows[3]);
    assert_eq!((&later["archived"], &later["values"]["text"]), (&json!(false), &json!("Later write")));
    let repeated = d.undo(&imported["batchId"], "mixed undo again");
    assert_eq!(repeated["restored"], 0);
    assert_eq!(d.row_count(), 2);
}

#[test]
fn creation_undo_handles_more_than_one_history_page_and_reads_legacy_per_cell_creations() {
    let d = fixture("large-creation-undo");
    let batch = json!("large creation batch");
    for offset in [0, 500] {
        let rows = many(500, |i| json!({ "title": format!("Row {}", offset + i), "amount": i }));
        d.call("databases:rowsAdd", json!({ "batchId": batch, "rows": rows }));
    }
    let result = d.undo(&batch, "large undo");
    assert_eq!(result, json!({ "cursor": null, "restored": 1000, "conflicts": 0 }));
    assert_eq!(d.row_count(), 0);
    assert_eq!(d.view(json!({}))["total"], 0);
    let legacy = d.add(json!([{ "title": "Legacy", "amount": 7 }]));
    let row = ids(&legacy)[0].clone();
    d.w.app
        .store
        .write(|w| {
            let range = Index::get(Table::DatabaseChanges, "by_rowId")?.eq("rowId", row.clone());
            let creation = first(w, &range, Order::Asc, |_| true)?.unwrap();
            let id = creation["_id"].as_str().unwrap().to_owned();
            w.patch(Table::DatabaseChanges, &id, fields(json!({ "kind": null, "undoDatabaseId": null })))?;
            let mut copy = creation.clone();
            for key in ["_id", "_creationTime", "kind", "undoDatabaseId"] {
                copy.remove(key);
            }
            copy.insert("propertyId".into(), json!("amount"));
            copy.insert("before".into(), Value::Null);
            copy.insert("after".into(), json!(7));
            w.insert(Table::DatabaseChanges, copy)?;
            Ok(())
        })
        .unwrap();
    let history = d.history(&row);
    assert_eq!(history.len(), 2);
    assert!(history.iter().any(|c| c["propertyId"] == "amount" && c["after"] == 7));
    d.undo(&legacy["batchId"], "legacy undo");
    assert_eq!(d.row_count(), 0);
}

#[test]
fn creation_undo_keeps_page_hierarchy_and_incoming_relation_side_effects() {
    let d = fixture("complex-creation-undo");
    let added = d.add(json!([{ "title": "Page" }, { "title": "Parent" }, { "title": "Child" }, { "title": "Target" }]));
    let rows = ids(&added);
    let page = d.call("databases:ensurePage", json!({ "rowId": rows[0] }));
    let me = d.me();
    let ctx = Ctx::new(&d.w.app, d.owner());
    let (child, parent, batch) =
        (rows[2].as_str().unwrap(), rows[1].as_str().unwrap(), added["batchId"].as_str().unwrap());
    d.w.app.store.write(|w| Ok(set_parent_for(&ctx, w, &me, &d.db, child, Some(parent), batch)?)).unwrap();
    let linked = create(
        &d.w,
        "Links",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "target", "name": "Target", "type": "relation",
              "settings": { "relation": { "databaseId": d.db, "twoWay": false } } },
            { "id": "count", "name": "Count", "type": "rollup",
              "settings": { "rollup": { "relationId": "target", "operation": "count" } } },
        ]),
    );
    let source = d.w.ok(
        d.owner(),
        "databases:rowsAdd",
        json!({ "databaseId": linked, "rows": [{ "title": "Source", "target": [rows[3]] }] }),
    );
    d.w.ok(
        d.owner(),
        "databases:saveView",
        json!({ "databaseId": linked, "name": "Count", "type": "table",
            "config": { "sorts": [{ "propertyId": "count", "direction": "asc" }] } }),
    );
    let result = d.undo(&added["batchId"], "complex creation undo");
    assert_eq!(result["conflicts"], 0);
    assert_eq!(d.row_count(), 0);
    assert_eq!(d.stored(Table::Docs, &page)["archived"], true);
    let values =
        &d.w.ok(d.owner(), "databases:row", json!({ "databaseId": linked, "rowId": ids(&source)[0] }))["values"];
    assert_eq!((&values["target"], &values["count"]), (&json!([]), &json!(0)));
    let counted = d.w.ok(
        d.owner(),
        "databases:view",
        json!({ "databaseId": linked, "request": { "filters": { "propertyId": "count", "op": "equals", "value": 0 } } }),
    );
    assert_eq!(counted["total"], 1);
}

#[test]
fn undoing_an_early_edit_conflicts_with_a_later_edit_that_returned_the_cell_to_the_same_value() {
    let d = fixture("undo-aba");
    let row = ids(&d.add(json!([{ "title": "Cell", "amount": 0 }])))[0].clone();
    let edit = |amount: i64| d.update(json!([{ "rowId": row, "values": { "amount": amount } }]));
    let first = edit(1);
    edit(2);
    edit(1);
    let undone = d.undo(&first["batchId"], "undo-aba");
    assert_eq!((&undone["conflicts"], &undone["restored"]), (&json!(1), &json!(0)));
    assert_eq!(d.row(&row)["values"]["amount"], 1);
}

#[test]
fn an_undone_later_edit_does_not_block_undoing_the_earlier_one() {
    let d = fixture("undo-undone-later");
    let row = ids(&d.add(json!([{ "title": "Cell", "amount": 0 }])))[0].clone();
    let edit = |amount: i64| d.update(json!([{ "rowId": row, "values": { "amount": amount } }]));
    let first = edit(1);
    let second = edit(2);
    d.undo(&second["batchId"], "undo-second");
    let undone = d.undo(&first["batchId"], "undo-first");
    assert_eq!((&undone["conflicts"], &undone["restored"]), (&json!(0), &json!(1)));
    assert_eq!(d.row(&row)["values"]["amount"], 0);
}

/// The page edit is put in as a revision a write leaves, since that call is not on the core yet.
#[test]
fn undoing_a_row_import_leaves_rows_that_gained_a_comment_or_a_page_edit_alone() {
    let d = fixture("undo-row-work");
    let commented = d.add(json!([{ "title": "Commented" }]));
    d.call("databasePages:comment", json!({ "rowId": ids(&commented)[0], "body": "Follow up" }));
    let undone = d.undo(&commented["batchId"], "undo-commented");
    assert_eq!((&undone["conflicts"], &undone["restored"]), (&json!(1), &json!(0)));
    let edited = d.add(json!([{ "title": "Edited page" }]));
    let page = d.call("databases:ensurePage", json!({ "rowId": ids(&edited)[0] }));
    let revision = d.w.ok(d.owner(), "docs:get", json!({ "docId": page }))["doc"]["revision"].as_f64().unwrap();
    d.w.put(
        Table::DocRevisions,
        json!({ "workspaceId": d.w.ws, "docId": page, "revision": revision + 1.0, "reason": "write",
            "createdBy": d.w.me, "markdown": "Written after import" }),
    );
    let undone = d.undo(&edited["batchId"], "undo-edited");
    assert_eq!((&undone["conflicts"], &undone["restored"]), (&json!(1), &json!(0)));
    let plain = d.add(json!([{ "title": "Plain page" }]));
    d.call("databases:ensurePage", json!({ "rowId": ids(&plain)[0] }));
    let undone = d.undo(&plain["batchId"], "undo-plain");
    assert_eq!((&undone["conflicts"], &undone["restored"]), (&json!(0), &json!(1)));
}

#[test]
fn converting_text_to_a_person_clears_values_that_are_not_workspace_members() {
    let d = fixture("convert-person");
    d.properties(leads_with(json!([{ "id": "owner", "name": "Owner", "type": "text" }])));
    let row = ids(&d.add(json!([{ "title": "Assigned", "owner": "not-a-member" }])))[0].clone();
    let converted = d.call(
        "databases:convertProperty",
        json!({ "property": { "id": "owner", "name": "Owner", "type": "person" }, "batchId": "convert-owner" }),
    );
    assert_eq!((&converted["cursor"], &converted["cleared"]), (&Value::Null, &json!(1)));
    assert!(d.row(&row)["values"]["owner"].is_null());
}

#[test]
fn removing_an_option_clears_it_from_rows_and_stored_formulas_and_keeps_other_options() {
    let d = fixture("remove-option");
    let with_tags = leads_with(json!([
        { "id": "tags", "name": "Tags", "type": "multi_select", "settings": { "options": [
            { "id": "design", "name": "Design", "color": "blue" }, { "id": "ops", "name": "Ops", "color": "green" },
        ] } },
        { "id": "label", "name": "Label", "type": "formula",
          "settings": { "formula": { "expression": "format(prop(\"Status\")) + \"!\"", "resultType": "text" } } },
    ]));
    d.properties(with_tags.clone());
    d.add(json!([
        { "title": "A", "status": "new", "tags": ["design", "ops"] },
        { "title": "B", "status": "done", "tags": ["ops"] },
        { "title": "C", "status": "new", "tags": [] },
    ]));
    d.call(
        "databases:saveView",
        json!({ "name": "By label", "type": "table", "config": { "sorts": [{ "propertyId": "label", "direction": "asc" }] } }),
    );
    let usage = |property: &str| d.call("databases:optionUsage", json!({ "propertyId": property }));
    assert_eq!(usage("status"), json!({ "new": 2, "done": 1 }));
    assert_eq!(usage("tags"), json!({ "design": 1, "ops": 2 }));
    let trimmed: Vec<Value> = with_tags
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            let gone = match p["id"].as_str() {
                Some("status") => "new",
                Some("tags") => "design",
                _ => return p.clone(),
            };
            let options: Vec<Value> =
                p["settings"]["options"].as_array().unwrap().iter().filter(|o| o["id"] != gone).cloned().collect();
            let mut p = p.clone();
            p["settings"] = json!({ "options": options });
            p
        })
        .collect();
    d.properties(Value::Array(trimmed));
    let page = d.view(json!({ "sorts": [{ "propertyId": "title", "direction": "asc" }] }));
    let rows = page["rows"].as_array().unwrap();
    let cells: Vec<Value> = rows.iter().map(|r| json!([r["values"]["status"], r["values"]["tags"]])).collect();
    assert_eq!(Value::Array(cells), json!([[null, ["ops"]], ["done", ["ops"]], [null, []]]));
    // The stored formula is recomputed from the cleared cell, so it no longer shows the removed name.
    let labels: Vec<Value> = rows.iter().map(|r| r["values"]["label"].clone()).collect();
    assert_eq!(labels, [json!("!"), json!("Done!"), json!("!")]);
    assert_eq!(usage("status"), json!({ "done": 1 }));
    assert_eq!(usage("tags"), json!({ "ops": 2 }));
}

#[test]
fn removing_an_option_that_many_rows_use_clears_every_row_across_pages() {
    let d = fixture("remove-option-pages");
    d.add(many(250, |i| json!({ "title": format!("Row {i}"), "status": "new" })));
    let mut trimmed = leads();
    trimmed[2]["settings"]["options"] = json!([{ "id": "done", "name": "Done", "color": "green", "group": "done" }]);
    d.properties(trimmed);
    assert_eq!(d.call("databases:optionUsage", json!({ "propertyId": "status" })), json!({}));
    let page = d.view(json!({ "limit": 500 }));
    assert_eq!(page["total"], 250);
    assert!(page["rows"].as_array().unwrap().iter().all(|r| r["values"]["status"].is_null()));
}

#[test]
fn group_metadata_stops_at_200_groups_and_200_characters_and_small_groupings_are_complete() {
    let d = fixture("group-metadata");
    let pad = |s: String| format!("{s:x<1000}");
    let mut rows: Vec<Value> =
        (0..210).map(|i| json!({ "title": format!("Long {i}"), "text": pad(i.to_string()) })).collect();
    rows.extend((0..5).map(|i| json!({ "title": format!("Popular {i}"), "text": "popular" })));
    d.add(Value::Array(rows));
    let page =
        d.view(json!({ "groupBy": "text", "limit": 5, "sorts": [{ "propertyId": "title", "direction": "asc" }] }));
    assert_eq!(page["groupsTruncated"], true);
    assert_eq!(page["groupsTotal"], 211);
    let groups = page["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 200);
    assert_eq!(groups[0], json!({ "value": "popular", "count": 5 }));
    assert!(groups.iter().all(|g| js_len(g["value"].as_str().unwrap()) <= 200));
    // Rows are still whole, with their full values, and the page keeps its limit.
    assert_eq!(page["rows"].as_array().unwrap().len(), 5);
    assert_eq!(page["rows"][0]["values"]["text"], pad("0".into()));
    assert_eq!(page["total"], 215);
    let statuses = d.view(json!({ "groupBy": "status" }));
    assert_eq!(statuses["groupsTruncated"], false);
    assert_eq!(statuses["groupsTotal"], statuses["groups"].as_array().unwrap().len());
}

#[test]
fn automatic_properties_added_after_rows_exist_fill_those_rows_and_a_prefix_change_rewrites_unique_id() {
    let w = World::new("automatic-later");
    let db = create(&w, "Automatic", json!([{ "id": "title", "name": "Name", "type": "title" }]));
    let d = Db { w, db };
    d.add(json!([{ "title": "First" }, { "title": "Second" }]));
    let automatic = |prefix: &str| {
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "made", "name": "Created", "type": "created_time" },
            { "id": "by", "name": "Created by", "type": "created_by" },
            { "id": "edited", "name": "Edited", "type": "edited_time" },
            { "id": "editor", "name": "Edited by", "type": "edited_by" },
            { "id": "uid", "name": "ID", "type": "unique_id", "settings": { "prefix": prefix } },
        ])
    };
    d.properties(automatic("TASK-"));
    let member = d.call("databases:get", json!({}))["memberId"].clone();
    let sorted = json!({ "sorts": [{ "propertyId": "uid", "direction": "asc" }] });
    let page = d.view(sorted.clone());
    let rows = page["rows"].as_array().unwrap();
    let uids: Vec<Value> = rows.iter().map(|r| r["values"]["uid"].clone()).collect();
    assert_eq!(uids, [json!("TASK-1"), json!("TASK-2")]);
    for row in rows {
        assert_eq!(row["values"]["made"].as_f64(), row["_creationTime"].as_f64());
        assert_eq!(row["values"]["by"], member);
        assert_eq!(row["values"]["edited"].as_f64(), row["editedAt"].as_f64());
        assert_eq!(row["values"]["editor"], member);
    }
    // Filters and sorts on the new values see them, not blanks.
    let found = d.view(json!({ "filters": { "propertyId": "uid", "op": "equals", "value": "TASK-2" } }));
    assert_eq!(titles(&found), [json!("Second")]);
    d.properties(automatic("JOB-"));
    let renamed = d.view(sorted);
    let uids: Vec<Value> = renamed["rows"].as_array().unwrap().iter().map(|r| r["values"]["uid"].clone()).collect();
    assert_eq!(uids, [json!("JOB-1"), json!("JOB-2")]);
}

#[test]
fn file_uploads_to_one_row_both_survive_and_a_file_from_another_row_page_is_refused() {
    let w = World::new("append-files");
    let db = create(
        &w,
        "Files",
        json!([{ "id": "title", "name": "Name", "type": "title" }, { "id": "docs", "name": "Docs", "type": "files" }]),
    );
    let d = Db { w, db };
    let rows = ids(&d.add(json!([{ "title": "Row" }, { "title": "Other" }])));
    let page = d.call("databases:ensurePage", json!({ "rowId": rows[0] }));
    let other_page = d.call("databases:ensurePage", json!({ "rowId": rows[1] }));
    let attach = |name: &str, doc: &Value| -> String {
        d.w.app
            .store
            .write(|w| {
                storage::put_bytes(w, name, b"img")?;
                let id = storage::record_upload(
                    w,
                    &UploadRecord {
                        path: name.into(),
                        store: "postgres".into(),
                        key: name.into(),
                        workspace_id: d.w.ws.clone(),
                        owner: "unused-owner".into(),
                        size: 3,
                        sha256: "test".into(),
                        content_type: Some("image/png".into()),
                        grant: None,
                    },
                )?;
                w.insert(
                    Table::DocMedia,
                    fields(json!({ "workspaceId": d.w.ws, "docId": doc, "storageId": id, "name": name, "size": 3,
                        "contentType": "image/png", "createdBy": d.w.me })),
                )?;
                Ok(id)
            })
            .unwrap()
    };
    let first = attach("append-a", &page);
    let second = attach("append-b", &page);
    let elsewhere = attach("append-c", &other_page);
    let append = |storage_ids: Value| {
        d.w.call(
            d.owner(),
            "databases:appendFiles",
            json!({ "databaseId": d.db, "rowId": rows[0], "propertyId": "docs", "storageIds": storage_ids }),
        )
    };
    // Two sessions each add a file from a value they read before the other finished.
    append(json!([first])).unwrap();
    append(json!([second])).unwrap();
    let docs = || {
        let mut files: Vec<String> =
            d.row(&rows[0])["values"]["docs"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().into()).collect();
        files.sort();
        files
    };
    let mut both = vec![first.clone(), second];
    both.sort();
    assert_eq!(docs(), both);
    // Adding a file that is already there keeps one copy.
    append(json!([first])).unwrap();
    assert_eq!(docs().len(), 2);
    let refused = append(json!([elsewhere])).unwrap_err().to_string();
    assert!(refused.contains("Attach files to this row page first"), "{refused}");
    assert_eq!(docs().len(), 2);
}

/// A later page of the clock refresh starts after the last row the page before stored, as
/// .gt('_creationTime', after) does. TS: hub/convex/databases.ts:1062 refreshTimeFormulas
#[test]
fn a_clock_refresh_page_starts_after_the_last_one() {
    let dir = std::env::temp_dir().join(format!("krnl-time-refresh-{}", krnl_core::new_id(Table::Users)));
    std::fs::create_dir_all(&dir).unwrap();
    let store = krnl_store::Store::open(&dir.join("krnl.db"), &[7u8; 32]).unwrap();
    let me = crate::Identity { token_identifier: "test|me".into(), name: "Me".into(), email: String::new() };
    let app = App::new(store, me, None);
    let clock = json!({ "id": "clock", "name": "Clock", "type": "formula",
        "settings": { "formula": { "expression": "dateAdd(now(), 1, \"days\")", "resultType": "date", "bindings": {} } } });
    let (db, rows) = app
        .store
        .write(|w| {
            let ws = w.insert(Table::Workspaces, fields(json!({ "name": "S" })))?;
            let db = w.insert(
                Table::Databases,
                fields(json!({ "workspaceId": ws, "name": "Clocks", "storedComputed": ["clock"],
                    "timeRefreshAt": 5, "properties": [{ "id": "title", "name": "Name", "type": "title" }, clock] })),
            )?;
            let mut rows = Vec::new();
            for title in ["one", "two", "three"] {
                rows.push(w.insert(
                    Table::DatabaseRows,
                    fields(json!({ "workspaceId": ws, "databaseId": db, "values": { "title": title } })),
                )?);
            }
            Ok((db, rows))
        })
        .unwrap();
    let second = app.store.read(|r| r.get(Table::DatabaseRows, &rows[1])).unwrap().unwrap();
    let after = second["_creationTime"].clone();
    app.store
        .write(|w| {
            refresh_time_formulas(&app, w, json!({ "databaseId": db, "at": 5, "after": after }))
                .map_err(|e| anyhow::anyhow!("{e:?}"))
        })
        .unwrap();
    let stored: Vec<bool> = rows
        .iter()
        .map(|id| {
            let row = app.store.read(|r| r.get(Table::DatabaseRows, id)).unwrap().unwrap();
            row["values"].get("clock").is_some()
        })
        .collect();
    assert_eq!(stored, [false, false, true]);
    let _ = std::fs::remove_dir_all(&dir);
}

// hub/convex/databaseRelations.test.ts

/// The relations test file's `fixture()`: Leads, which links to Companies (or to itself) by a
/// two-way Company relation, and Companies' two rows.
struct Linked {
    d: Db,
    b: String,
    targets: Vec<Value>,
    paired: Value,
}

fn linked(name: &str, own: bool) -> Linked {
    let w = World::new(name);
    let a = w
        .ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": "Leads" }))
        .as_str()
        .unwrap()
        .to_owned();
    let b = if own {
        a.clone()
    } else {
        w.ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": "Companies" }))
            .as_str()
            .unwrap()
            .to_owned()
    };
    let targets = ids(&w.ok(
        &w.owner,
        "databases:rowsAdd",
        json!({ "databaseId": b, "rows": [{ "title": "Acme" }, { "title": "Bee" }] }),
    ));
    let d = Db { w, db: a };
    d.properties(json!([
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "company", "name": "Company", "type": "relation", "settings": { "relation": { "databaseId": b } } },
    ]));
    let database = d.call("databases:get", json!({}))["database"].clone();
    let company = database["properties"].as_array().unwrap().iter().find(|p| p["id"] == "company").unwrap().clone();
    let paired = company["settings"]["relation"]["pairedPropertyId"].clone();
    Linked { d, b, targets, paired }
}

impl Linked {
    fn on_b(&self, path: &str, more: Value) -> Value {
        let mut a = json!({ "databaseId": self.b });
        a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.d.w.ok(self.d.owner(), path, a)
    }

    fn paired(&self) -> &str {
        self.paired.as_str().unwrap()
    }
}

#[test]
fn deleting_a_two_way_relation_also_cleans_the_other_database_views_that_used_its_reciprocal() {
    let l = linked("relation-delete", false);
    let first = l.on_b("databases:get", json!({}))["views"][0].clone();
    l.on_b(
        "databases:saveView",
        json!({ "viewId": first["_id"], "name": "Table", "type": "table",
            "config": { "sorts": [{ "propertyId": l.paired, "direction": "asc" }] } }),
    );
    l.d.properties(json!([{ "id": "title", "name": "Name", "type": "title" }]));
    let opened = l.on_b("databases:open", json!({}));
    assert!(!opened["database"]["properties"].as_array().unwrap().iter().any(|p| p["id"] == l.paired));
    let sorts = &opened["views"][0]["config"]["sorts"];
    assert!(sorts.is_null() || *sorts == json!([]), "{sorts}");
}

#[test]
fn relation_equality_filters_accept_titles_and_match_the_same_rows_as_their_row_ids() {
    let l = linked("relation-equals", false);
    l.d.add(json!([{ "title": "Lead", "company": ["Acme"] }]));
    l.d.add(json!([{ "title": "Unassigned" }]));
    let titled = |op: &str, value: Value| {
        titles(&l.d.view(json!({ "filters": { "propertyId": "company", "op": op, "value": value } })))
    };
    assert_eq!(titled("equals", json!(["Acme"])), [json!("Lead")]);
    assert_eq!(titled("equals", json!([l.targets[0]])), [json!("Lead")]);
    assert_eq!(titled("not_equals", json!(["Acme"])), [json!("Unassigned")]);
}

#[test]
fn reciprocal_relations_resolve_titles_update_either_side_filter_archive_and_undo() {
    let l = linked("relation-reciprocal", false);
    let row = ids(&l.d.add(json!([{ "title": "Lead", "company": ["Acme"] }])))[0].clone();
    let target = |i: usize| l.on_b("databases:row", json!({ "rowId": l.targets[i] }));
    assert_eq!(target(0)["values"][l.paired()], json!([row]));
    assert_eq!(l.d.row(&row)["relations"]["company"]["rows"][0]["title"], "Acme");
    let filtered = l.d.view(json!({ "filters": { "propertyId": "company", "op": "contains", "value": l.targets[0] } }));
    assert_eq!(filtered["total"], 1);
    let mut values = Map::new();
    values.insert(l.paired().to_owned(), json!([row]));
    let edit = l.on_b("databases:rowsUpdate", json!({ "edits": [{ "rowId": l.targets[1], "values": values }] }));
    assert_eq!(l.d.row(&row)["values"]["company"], json!(l.targets));
    l.on_b("databases:undo", json!({ "batchId": edit["batchId"], "undoId": "undo-edit" }));
    assert_eq!(l.d.row(&row)["values"]["company"], json!([l.targets[0]]));
    let archive =
        l.on_b("databases:rowsUpdate", json!({ "edits": [{ "rowId": l.targets[0], "values": {}, "archived": true }] }));
    assert_eq!(l.d.row(&row)["values"]["company"], json!([]));
    l.on_b("databases:undo", json!({ "batchId": archive["batchId"], "undoId": "undo-archive" }));
    assert_eq!(l.d.row(&row)["values"]["company"], json!([l.targets[0]]));
}

#[test]
fn self_relations_and_undo_of_creation_keep_both_sides_in_step() {
    let l = linked("relation-self", true);
    let source = l.d.add(json!([{ "title": "Self", "company": [l.targets[0]] }]));
    assert_eq!(l.d.row(&l.targets[0])["values"][l.paired()], source["ids"]);
    l.d.undo(&source["batchId"], "undo-created");
    assert_eq!(l.d.row(&l.targets[0])["values"][l.paired()], json!([]));
}

#[test]
fn revoked_target_access_shows_a_count_picker_fails_closed_and_foreign_ids_roll_back() {
    let l = linked("relation-revoked", false);
    let w = &l.d.w;
    let owner = w.owner.clone();
    let source = ids(&l.d.add(json!([{ "title": "Lead", "company": l.targets }])))[0].clone();
    let code = w.ok(&owner, "rooms:createCode", json!({ "workspaceId": w.ws }));
    let guest = person("guest");
    w.ok(&guest, "users:ensure", json!({}));
    w.ok(&guest, "rooms:enter", json!({ "code": code["display"] }));
    let project = w.ok(&owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Private" }));
    let folder = w.ok(&owner, "folders:create", json!({ "projectId": project, "name": "Hidden" }));
    w.ok(&owner, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    w.patch(Table::Databases, &l.b, json!({ "projectId": project, "folderId": folder }));
    let row = w.ok(&guest, "databases:row", json!({ "databaseId": l.d.db, "rowId": source }));
    assert_eq!(row["relations"]["company"], json!({ "rows": [], "hidden": 2, "available": false }));
    w.refused(&guest, "databaseRelations:pick", json!({ "databaseId": l.b }));
    l.d.refused("databases:rowsAdd", json!({ "rows": [{ "title": "Invalid", "company": [source] }] }));
}

#[test]
fn one_way_incoming_links_clean_and_restore_across_databases_and_phase_one_history_is_undoable() {
    let l = linked("relation-one-way", false);
    let mut properties = l.d.call("databases:get", json!({}))["database"]["properties"].clone();
    properties.as_array_mut().unwrap().push(json!({ "id": "oneway", "name": "One way", "type": "relation",
        "settings": { "relation": { "databaseId": l.b, "twoWay": false } } }));
    l.d.properties(properties);
    let source = ids(&l.d.add(json!([{ "title": "One way source", "oneway": [l.targets[0]] }])))[0].clone();
    let archive =
        l.on_b("databases:rowsUpdate", json!({ "edits": [{ "rowId": l.targets[0], "values": {}, "archived": true }] }));
    assert_eq!(l.d.row(&source)["values"]["oneway"], json!([]));
    l.on_b("databases:undo", json!({ "batchId": archive["batchId"], "undoId": "restore-oneway" }));
    assert_eq!(l.d.row(&source)["values"]["oneway"], json!([l.targets[0]]));
    let history = l.d.history(&source);
    let restored = history.iter().find(|c| c["batchId"] == "restore-oneway").unwrap();
    assert_eq!(restored["databaseId"], l.d.db);
    let edit = l.d.update(json!([{ "rowId": source, "values": { "title": "Changed" } }]));
    let (db, batch) = (l.d.db.clone(), edit["batchId"].clone());
    l.d.w
        .app
        .store
        .write(|w| {
            let range = Index::get(Table::DatabaseChanges, "by_databaseId_and_batchId")?
                .eq("databaseId", json!(db))
                .eq("batchId", batch.clone());
            let changes: Vec<Doc> = w
                .walk(&range, Order::Asc, None)?
                .visible_take(&anyone(), &|_: &Viewer, _: &Doc| true, 100)
                .into_iter()
                .map(Visible::into_inner)
                .collect();
            for change in changes {
                w.patch(Table::DatabaseChanges, str_of(&change, "_id"), fields(json!({ "undoDatabaseId": null })))?;
            }
            Ok(())
        })
        .unwrap();
    l.d.undo(&edit["batchId"], "legacy-undo");
    assert_eq!(l.d.row(&source)["values"]["title"], "One way source");
}

// hub/convex/databaseComputed.test.ts, after its rollup case (in database_computed.rs). The cases'
// preview calls (databaseFormulas:preview), the export page (databaseExport:archivePage) and the
// test runner's write notices have no counterpart on the core yet, so those lines are left out.

/// A call on database `db` by the owner.
fn at(w: &World, db: &str, path: &str, more: Value) -> Value {
    let mut a = json!({ "databaseId": db });
    a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    w.ok(&w.owner, path, a)
}

/// A row as the store holds it, with only the computed values a view stored.
fn stored_values(w: &World, row: &Value) -> Value {
    let row = w.app.store.read(|r| r.get(Table::DatabaseRows, row.as_str().unwrap())).unwrap().unwrap();
    row["values"].clone()
}

fn amounts_db(w: &World, name: &str) -> String {
    create(
        w,
        name,
        json!([{ "id": "title", "name": "Name", "type": "title" }, { "id": "amount", "name": "Amount", "type": "number" }]),
    )
}

/// A guest in by a workspace code, and `db` moved into a project folder no one but the owner sees.
fn hide(w: &World, db: &str) -> Identity {
    let owner = w.owner.clone();
    let code = w.ok(&owner, "rooms:createCode", json!({ "workspaceId": w.ws }));
    let guest = person("guest");
    w.ok(&guest, "users:ensure", json!({}));
    w.ok(&guest, "rooms:enter", json!({ "code": code["display"] }));
    let project = w.ok(&owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Private" }));
    let folder = w.ok(&owner, "folders:create", json!({ "projectId": project, "name": "Hidden" }));
    w.ok(&owner, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    w.patch(Table::Databases, db, json!({ "projectId": project, "folderId": folder }));
    guest
}

#[test]
fn rollups_compute_on_pages_store_only_on_view_use_and_refresh_after_edit_link_change_and_undo() {
    let w = World::new("rollups-refresh");
    let target = amounts_db(&w, "Invoices");
    let invoices = ids(&at(
        &w,
        &target,
        "databases:rowsAdd",
        json!({ "rows": [{ "title": "One", "amount": 2 }, { "title": "Two", "amount": 4 }] }),
    ));
    let db = w
        .ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": "Companies" }))
        .as_str()
        .unwrap()
        .to_owned();
    at(
        &w,
        &db,
        "databases:properties",
        json!({ "properties": [
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "invoices", "name": "Invoices", "type": "relation", "settings": { "relation": { "databaseId": target } } },
        { "id": "total", "name": "Total", "type": "rollup",
          "settings": { "rollup": { "relationId": "invoices", "propertyId": "amount", "operation": "sum" } } },
    ] }),
    );
    let row = ids(&at(&w, &db, "databases:rowsAdd", json!({ "rows": [{ "title": "Acme", "invoices": invoices }] })))[0]
        .clone();
    assert_eq!(at(&w, &db, "databases:row", json!({ "rowId": row }))["values"]["total"], 6);
    assert!(stored_values(&w, &row).get("total").is_none());
    let config = json!({ "sorts": [{ "propertyId": "total", "direction": "desc" }],
        "filters": { "propertyId": "total", "op": "gte", "value": 1 } });
    at(&w, &db, "databases:saveView", json!({ "name": "Totals", "type": "table", "config": config }));
    assert_eq!(stored_values(&w, &row)["total"], 6);
    let edit = at(
        &w,
        &target,
        "databases:rowsUpdate",
        json!({ "edits": [{ "rowId": invoices[0], "values": { "amount": 10 } }] }),
    );
    assert_eq!(stored_values(&w, &row)["total"], 14);
    assert_eq!(at(&w, &db, "databases:view", json!({ "request": config }))["rows"][0]["values"]["total"], 14);
    at(&w, &target, "databases:undo", json!({ "batchId": edit["batchId"], "undoId": "undo-amount" }));
    assert_eq!(stored_values(&w, &row)["total"], 6);
    at(
        &w,
        &db,
        "databases:rowsUpdate",
        json!({ "edits": [{ "rowId": row, "values": { "invoices": [invoices[1]] } }] }),
    );
    assert_eq!(stored_values(&w, &row)["total"], 4);
    w.refused(
        &w.owner,
        "databases:rowsUpdate",
        json!({ "databaseId": db, "edits": [{ "rowId": row, "values": { "total": 99 } }] }),
    );
}

#[test]
fn typed_formulas_compute_related_values_materialize_and_refresh_and_reject_cycles() {
    let w = World::new("typed-formulas");
    let target = amounts_db(&w, "Invoices");
    let invoices = ids(&at(&w, &target, "databases:rowsAdd", json!({ "rows": [{ "title": "One", "amount": 3 }] })));
    let db = w
        .ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": "Companies" }))
        .as_str()
        .unwrap()
        .to_owned();
    at(
        &w,
        &db,
        "databases:properties",
        json!({ "properties": [
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "rel", "name": "Invoices", "type": "relation", "settings": { "relation": { "databaseId": target } } },
        { "id": "total", "name": "Total", "type": "formula",
          "settings": { "formula": { "expression": "sum(prop(\"Invoices\").prop(\"Amount\")) * 2", "resultType": "number" } } },
        { "id": "label", "name": "Label", "type": "formula",
          "settings": { "formula": { "expression": "prop(\"Name\") + \" \" + format(prop(\"Total\"))", "resultType": "text" } } },
    ] }),
    );
    let row =
        ids(&at(&w, &db, "databases:rowsAdd", json!({ "rows": [{ "title": "Acme", "rel": invoices }] })))[0].clone();
    let values = at(&w, &db, "databases:row", json!({ "rowId": row }))["values"].clone();
    assert_eq!((&values["total"], &values["label"]), (&json!(6), &json!("Acme 6")));
    at(
        &w,
        &db,
        "databases:saveView",
        json!({ "name": "Totals", "type": "table",
        "config": { "sorts": [{ "propertyId": "total", "direction": "desc" }] } }),
    );
    at(&w, &target, "databases:rowsUpdate", json!({ "edits": [{ "rowId": invoices[0], "values": { "amount": 5 } }] }));
    assert_eq!(stored_values(&w, &row)["total"], 10);
    let current = at(&w, &db, "databases:get", json!({}))["database"]["properties"].clone();
    let cyclic: Vec<Value> = current
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            let mut p = p.clone();
            if p["id"] == "total" {
                p["settings"] = json!({ "formula": { "expression": "prop(\"Label\")", "resultType": "text" } });
            }
            p
        })
        .collect();
    let refused = w.refused(&w.owner, "databases:properties", json!({ "databaseId": db, "properties": cyclic }));
    assert!(refused.contains("Circular"), "{refused}");
}

#[test]
fn computed_reads_and_view_predicates_do_not_reveal_restricted_related_inputs() {
    let w = World::new("restricted-computed");
    let target = amounts_db(&w, "Secret amounts");
    let inputs =
        ids(&at(&w, &target, "databases:rowsAdd", json!({ "rows": [{ "title": "Secret title", "amount": 900 }] })));
    let db = create(
        &w,
        "Visible",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "rel", "name": "Inputs", "type": "relation", "settings": { "relation": { "databaseId": target } } },
            { "id": "total", "name": "Total", "type": "rollup",
              "settings": { "rollup": { "relationId": "rel", "propertyId": "amount", "operation": "sum" } } },
            { "id": "formula", "name": "Formula", "type": "formula",
              "settings": { "formula": { "expression": "prop(\"Total\") * 2", "resultType": "number" } } },
        ]),
    );
    let source = ids(&at(&w, &db, "databases:rowsAdd", json!({ "rows": [{ "title": "Visible row", "rel": inputs }] })))
        [0]
    .clone();
    at(
        &w,
        &db,
        "databases:saveView",
        json!({ "name": "Formula sorted", "type": "table",
        "config": { "sorts": [{ "propertyId": "formula", "direction": "desc" }] } }),
    );
    let guest = hide(&w, &target);
    let row = w.ok(&guest, "databases:row", json!({ "databaseId": db, "rowId": source }));
    assert!(row["values"]["total"].is_null());
    assert!(row["values"]["formula"].is_null());
    assert!(row["computedErrors"]["total"].as_str().unwrap().contains("restricted"));
    assert!(!row.to_string().contains("Secret title"));
    let refused = w.refused(
        &guest,
        "databases:view",
        json!({ "databaseId": db, "request": { "filters": { "propertyId": "formula", "op": "gt", "value": 0 } } }),
    );
    assert!(refused.contains("restricted"), "{refused}");
}

#[test]
fn formula_bindings_survive_local_and_related_renames() {
    let w = World::new("formula-renames");
    let target = amounts_db(&w, "Inputs");
    let inputs = ids(&at(&w, &target, "databases:rowsAdd", json!({ "rows": [{ "title": "Input", "amount": 4 }] })));
    let db = create(
        &w,
        "Output",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "rel", "name": "Inputs", "type": "relation", "settings": { "relation": { "databaseId": target } } },
            { "id": "formula", "name": "Formula", "type": "formula",
              "settings": { "formula": { "expression": "sum(prop(\"Inputs\").prop(\"Amount\"))", "resultType": "number" } } },
        ]),
    );
    let source =
        ids(&at(&w, &db, "databases:rowsAdd", json!({ "rows": [{ "title": "Output", "rel": inputs }] })))[0].clone();
    let rename = |db: &str, id: &str, name: &str| {
        let current = at(&w, db, "databases:get", json!({}))["database"]["properties"].clone();
        let renamed: Vec<Value> = current
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                let mut p = p.clone();
                if p["id"] == id {
                    p["name"] = json!(name);
                }
                p
            })
            .collect();
        at(&w, db, "databases:properties", json!({ "properties": renamed }));
    };
    rename(&db, "rel", "Renamed relation");
    rename(&target, "amount", "Renamed amount");
    at(&w, &target, "databases:rowsUpdate", json!({ "edits": [{ "rowId": inputs[0], "values": { "amount": 8 } }] }));
    assert_eq!(at(&w, &db, "databases:row", json!({ "rowId": source }))["values"]["formula"], 8);
    assert!(stored_values(&w, &source).get("formula").is_none());
}

#[test]
fn computed_values_go_after_the_last_view_reference_and_conversions_keep_old_inputs_in_history() {
    let w = World::new("stored-lifecycle");
    let db = create(
        &w,
        "Values",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "amount", "name": "Amount", "type": "number" },
            { "id": "text", "name": "Old text", "type": "text" },
        ]),
    );
    let row = ids(&at(
        &w,
        &db,
        "databases:rowsAdd",
        json!({ "rows": [{ "title": "One", "amount": 3, "text": "Original" }] }),
    ))[0]
        .clone();
    let property = json!({ "id": "text", "name": "Score", "type": "formula",
        "settings": { "formula": { "expression": "prop(\"Amount\") * 2", "resultType": "number" } } });
    at(&w, &db, "databases:convertProperty", json!({ "property": property, "batchId": "to-formula" }));
    assert_eq!(at(&w, &db, "databases:row", json!({ "rowId": row }))["values"]["text"], 6);
    assert!(stored_values(&w, &row).get("text").is_none());
    let history = at(&w, &db, "databases:history", json!({ "rowId": row }))["page"].clone();
    assert!(history.as_array().unwrap().iter().any(|c| c["batchId"] == "to-formula" && c["before"] == "Original"));
    let view = at(
        &w,
        &db,
        "databases:saveView",
        json!({ "name": "Score", "type": "table",
        "config": { "sorts": [{ "propertyId": "text", "direction": "desc" }] } }),
    );
    assert_eq!(stored_values(&w, &row)["text"], 6);
    at(&w, &db, "databases:saveView", json!({ "viewId": view, "name": "Score", "type": "table", "config": {} }));
    assert!(stored_values(&w, &row).get("text").is_none());
    at(
        &w,
        &db,
        "databases:convertProperty",
        json!({ "property": { "id": "text", "name": "Score", "type": "number" },
        "batchId": "to-number" }),
    );
    assert_eq!(at(&w, &db, "databases:row", json!({ "rowId": row }))["values"]["text"], 6);
}

#[test]
fn batched_inserts_materialize_formulas_and_key_upserts_refresh_foreign_rollups_through_plain_targets() {
    let w = World::new("batch-computed");
    let target = amounts_db(&w, "Plain targets");
    let added = ids(&at(&w, &target, "databases:rowsAdd", json!({ "rows": [{ "title": "Existing", "amount": 2 }] })));
    let source = create(
        &w,
        "Rollups",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "rel", "name": "Targets", "type": "relation",
              "settings": { "relation": { "databaseId": target, "twoWay": false } } },
            { "id": "total", "name": "Total", "type": "rollup",
              "settings": { "rollup": { "relationId": "rel", "propertyId": "amount", "operation": "sum" } } },
        ]),
    );
    let linked =
        ids(&at(&w, &source, "databases:rowsAdd", json!({ "rows": [{ "title": "Linked", "rel": added }] })))[0].clone();
    at(
        &w,
        &source,
        "databases:saveView",
        json!({ "name": "Totals", "type": "table",
        "config": { "sorts": [{ "propertyId": "total", "direction": "desc" }] } }),
    );
    let upsert = at(
        &w,
        &target,
        "databases:rowsAdd",
        json!({ "keyProperty": "title",
        "rows": [{ "title": "Existing", "amount": 7 }, { "title": "Fresh", "amount": 3 }] }),
    );
    assert_eq!((&upsert["added"], &upsert["updated"]), (&json!(1), &json!(1)));
    assert_eq!(stored_values(&w, &linked)["total"], 7);
    at(&w, &target, "databases:undo", json!({ "batchId": upsert["batchId"], "undoId": "undo-key-upsert" }));
    assert_eq!(stored_values(&w, &linked)["total"], 2);

    let formulas = create(
        &w,
        "Local formulas",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "amount", "name": "Amount", "type": "number" },
            { "id": "double", "name": "Double", "type": "formula",
              "settings": { "formula": { "expression": "prop(\"Amount\") * 2", "resultType": "number" } } },
        ]),
    );
    at(
        &w,
        &formulas,
        "databases:saveView",
        json!({ "name": "Doubles", "type": "table",
        "config": { "sorts": [{ "propertyId": "double", "direction": "desc" }] } }),
    );
    let imported = ids(&at(
        &w,
        &formulas,
        "databases:rowsAdd",
        json!({ "rows": many(500, |i| json!({ "title": format!("Formula {i}"), "amount": i })) }),
    ));
    assert_eq!(stored_values(&w, &imported[499])["double"], 998);
    let page = at(
        &w,
        &formulas,
        "databases:view",
        json!({ "request": {
        "filters": { "propertyId": "double", "op": "gte", "value": 996 },
        "sorts": [{ "propertyId": "double", "direction": "desc" }],
    } }),
    );
    assert_eq!(page["total"], 2);
    let doubles: Vec<Value> = page["rows"].as_array().unwrap().iter().map(|r| r["values"]["double"].clone()).collect();
    assert_eq!(doubles, [json!(998), json!(996)]);
}

#[test]
fn a_text_result_formula_supports_contains_filters_as_its_result_type_does() {
    let w = World::new("text-formula");
    let db = create(
        &w,
        "Notes",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "greeting", "name": "Greeting", "type": "formula",
              "settings": { "formula": { "expression": "\"hello\"", "resultType": "text" } } },
        ]),
    );
    at(&w, &db, "databases:rowsAdd", json!({ "rows": [{ "title": "One" }] }));
    let filter = json!({ "propertyId": "greeting", "op": "contains", "value": "ell" });
    let view = at(&w, &db, "databases:get", json!({}))["views"][0]["_id"].clone();
    at(
        &w,
        &db,
        "databases:saveView",
        json!({ "viewId": view, "name": "Table", "type": "table", "config": { "filters": filter } }),
    );
    let page = at(&w, &db, "databases:view", json!({ "request": { "filters": filter } }));
    assert_eq!(page["total"], 1);
    assert_eq!(page["rows"][0]["values"]["greeting"], "hello");
}

#[test]
fn a_rollup_of_a_rollup_across_two_relation_hops_returns_the_same_totals_as_direct_reads() {
    let w = World::new("rollup-hops");
    let parts = amounts_db(&w, "Parts");
    at(
        &w,
        &parts,
        "databases:rowsAdd",
        json!({ "rows": [
        { "title": "P1", "amount": 1 }, { "title": "P2", "amount": 2 }, { "title": "P3", "amount": 3 }] }),
    );
    let orders = create(
        &w,
        "Orders",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "parts", "name": "Parts", "type": "relation", "settings": { "relation": { "databaseId": parts } } },
            { "id": "partsTotal", "name": "Parts total", "type": "rollup",
              "settings": { "rollup": { "relationId": "parts", "propertyId": "amount", "operation": "sum" } } },
        ]),
    );
    at(
        &w,
        &orders,
        "databases:rowsAdd",
        json!({ "rows": [
        { "title": "O1", "parts": ["P1", "P2"] }, { "title": "O2", "parts": ["P2", "P3"] }] }),
    );
    let customers = create(
        &w,
        "Customers",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "orders", "name": "Orders", "type": "relation", "settings": { "relation": { "databaseId": orders } } },
            { "id": "total", "name": "Total", "type": "rollup",
              "settings": { "rollup": { "relationId": "orders", "propertyId": "partsTotal", "operation": "sum" } } },
        ]),
    );
    let customer =
        ids(&at(&w, &customers, "databases:rowsAdd", json!({ "rows": [{ "title": "Acme", "orders": ["O1", "O2"] }] })));
    assert_eq!(at(&w, &customers, "databases:row", json!({ "rowId": customer[0] }))["values"]["total"], 8);
}

fn formula(id: &str, name: &str, expression: &str, result_type: &str) -> Value {
    json!({ "id": id, "name": name, "type": "formula",
        "settings": { "formula": { "expression": expression, "resultType": result_type } } })
}

fn option(id: &str, name: &str) -> Value {
    json!({ "id": id, "name": name, "color": "gray" })
}

/// `expect(values).toMatchObject(want)`.
fn matches(values: &Value, want: Value) {
    for (k, v) in want.as_object().unwrap() {
        assert_eq!(&values[k], v, "{k} in {values}");
    }
}

#[test]
fn formulas_compare_select_and_status_values_by_label_or_option_id_and_output_labels() {
    let w = World::new("formula-labels");
    // The two formulas as they are written in Notion, plus the same logic written against option ids.
    let due = "if(prop(\"Status\") == \"Scheduled\" and not(empty(prop(\"Due at\"))), dateBetween(prop(\"Due at\"), date(\"2026-01-01T00:00:00Z\"), \"minutes\"), null)";
    let sent = "if(prop(\"Direction\") == \"Outbound\" and not(empty(prop(\"Sent at\"))) and prop(\"Status\") != \"Scheduled\" and prop(\"Status\") != \"Cancelled (not sent)\", dateBetween(prop(\"Sent at\"), date(\"2026-01-01T00:00:00Z\"), \"minutes\"), null)";
    let db = create(
        &w,
        "Email Touches",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "status", "name": "Status", "type": "status",
              "settings": { "options": [option("o0", "Scheduled"), option("o1", "Sent"), option("o6", "Cancelled (not sent)")] } },
            { "id": "direction", "name": "Direction", "type": "select",
              "settings": { "options": [option("o0", "Outbound"), option("o1", "Inbound")] } },
            { "id": "tags", "name": "Tags", "type": "multi_select",
              "settings": { "options": [option("t1", "Urgent"), option("t2", "Follow up")] } },
            { "id": "due", "name": "Due at", "type": "date" },
            { "id": "sent", "name": "Sent at", "type": "date" },
            formula("dueByName", "Due minutes", due, "number"),
            formula("sentByName", "Sent minutes", sent, "number"),
            formula("dueById", "Due by id", &due.replacen("\"Scheduled\"", "\"o0\"", 1), "number"),
            formula("notCancelled", "Not cancelled", "prop(\"Status\") != \"Cancelled (not sent)\"", "checkbox"),
            formula("urgent", "Urgent", "if(contains(prop(\"Tags\"), \"Urgent\"), 1, 0)", "number"),
            formula("followById", "Follow up by id", "if(contains(prop(\"Tags\"), \"t2\"), 1, 0)", "number"),
            formula("statusText", "Status text", "concat(prop(\"Status\"), \"!\")", "text"),
            formula("statusFormat", "Status format", "format(prop(\"Status\")) + \" / \" + format(prop(\"Direction\"))", "text"),
            formula("inboundById", "Inbound by id", "if(prop(\"Direction\") == \"o1\", 1, 0)", "number"),
            formula("beforeSent", "Status id before o1", "if(prop(\"Status\") < \"o1\", 1, 0)", "number"),
        ]),
    );
    let added = ids(&at(
        &w,
        &db,
        "databases:rowsAdd",
        json!({ "rows": [
        { "title": "Scheduled", "status": "o0", "direction": "o0", "due": { "start": "2026-01-02T00:00:00Z" }, "tags": ["t1"] },
        { "title": "Sent", "status": "o1", "direction": "o0", "sent": { "start": "2026-01-03T00:00:00Z" }, "tags": ["t1", "t2"] },
        { "title": "Cancelled", "status": "o6", "direction": "o0", "sent": { "start": "2026-01-03T00:00:00Z" } },
        { "title": "Inbound", "status": "o1", "direction": "o1", "sent": { "start": "2026-01-03T00:00:00Z" } },
    ] }),
    ));
    let page = at(&w, &db, "databases:view", json!({ "request": {} }));
    let by_title = |title: &str| {
        page["rows"].as_array().unwrap().iter().find(|r| r["values"]["title"] == title).unwrap()["values"].clone()
    };
    matches(
        &by_title("Scheduled"),
        json!({ "dueByName": 1440, "dueById": 1440, "sentByName": null, "urgent": 1, "followById": 0 }),
    );
    matches(
        &by_title("Sent"),
        json!({ "dueByName": null, "sentByName": 2880, "notCancelled": true, "urgent": 1,
        "followById": 1, "statusText": "Sent!", "statusFormat": "Sent / Outbound" }),
    );
    matches(
        &by_title("Cancelled"),
        json!({ "sentByName": null, "notCancelled": false, "statusText": "Cancelled (not sent)!" }),
    );
    matches(&by_title("Inbound"), json!({ "sentByName": null, "inboundById": 1 }));
    assert_eq!(by_title("Scheduled")["beforeSent"], 1);
    assert_eq!(by_title("Sent")["beforeSent"], 0);
    // A saved view that sorts by a formula stores its value on the row. Plant a value a pre-fix build could
    // have stored, then save the property again (what the property editor's Save sends): the stored value is rewritten.
    let view = at(&w, &db, "databases:get", json!({}))["views"][0]["_id"].clone();
    at(
        &w,
        &db,
        "databases:saveView",
        json!({ "viewId": view, "name": "Table", "type": "table",
        "config": { "sorts": [{ "propertyId": "dueByName", "direction": "asc" }] } }),
    );
    let scheduled = &added[0];
    assert_eq!(stored_values(&w, scheduled)["dueByName"], 1440);
    let mut planted = stored_values(&w, scheduled);
    planted["dueByName"] = Value::Null;
    w.app
        .store
        .write(|tx| {
            tx.patch(Table::DatabaseRows, scheduled.as_str().unwrap(), fields(json!({ "values": planted })))?;
            Ok(())
        })
        .unwrap();
    assert!(stored_values(&w, scheduled)["dueByName"].is_null());
    let properties = at(&w, &db, "databases:get", json!({}))["database"]["properties"].clone();
    at(&w, &db, "databases:properties", json!({ "properties": properties }));
    assert_eq!(stored_values(&w, scheduled)["dueByName"], 1440);
}

#[test]
fn a_formula_reads_a_related_select_by_label_or_option_id() {
    let w = World::new("related-labels");
    let contacts = create(
        &w,
        "Contacts",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "stage", "name": "Stage", "type": "select",
              "settings": { "options": [{ "id": "o0", "name": "Lead", "color": "gray" }, { "id": "o1", "name": "Customer", "color": "gray" }] } },
        ]),
    );
    let people = ids(&at(
        &w,
        &contacts,
        "databases:rowsAdd",
        json!({ "rows": [{ "title": "Ana", "stage": "o1" }, { "title": "Ben", "stage": "o0" }] }),
    ));
    let deals = create(
        &w,
        "Deals",
        json!([
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "contact", "name": "Contact", "type": "relation", "settings": { "relation": { "databaseId": contacts } } },
            formula("isCustomer", "Is customer", "contains(prop(\"Contact\").prop(\"Stage\"), \"Customer\")", "checkbox"),
            formula("isCustomerById", "Is customer by id", "contains(prop(\"Contact\").prop(\"Stage\"), \"o1\")", "checkbox"),
            formula("stageText", "Stage text", "concat(\"Stage: \", format(prop(\"Contact\").prop(\"Stage\")))", "text"),
        ]),
    );
    let added = ids(&at(
        &w,
        &deals,
        "databases:rowsAdd",
        json!({ "rows": [
        { "title": "Deal 1", "contact": [people[0]] }, { "title": "Deal 2", "contact": [people[1]] }] }),
    ));
    let values = |row: &Value| at(&w, &deals, "databases:row", json!({ "rowId": row }))["values"].clone();
    matches(&values(&added[0]), json!({ "isCustomer": true, "isCustomerById": true, "stageText": "Stage: Customer" }));
    matches(&values(&added[1]), json!({ "isCustomer": false, "isCustomerById": false, "stageText": "Stage: Lead" }));
}

// Cases from the review of #343.

/// A page of history that fills with older pending changes still to come is not the last, as the
/// engine's `.filter(...).paginate` reads them; the next page is empty. TS: databases.ts:1096
#[test]
fn a_history_page_followed_only_by_pending_changes_is_not_the_last() {
    let d = fixture("history-pending");
    let row = ids(&d.add(json!([{ "title": "Busy" }])))[0].clone();
    let created = find(&d.history(&row), "__created")["_id"].as_str().unwrap().to_owned();
    d.w.patch(Table::DatabaseChanges, &created, json!({ "pending": true }));
    for i in 0..100 {
        d.update(json!([{ "rowId": row, "values": { "amount": i + 1 } }]));
    }
    let first = d.call("databases:history", json!({ "rowId": row }));
    assert_eq!((first["page"].as_array().unwrap().len(), &first["isDone"]), (100, &json!(false)));
    let next = d.call("databases:history", json!({ "rowId": row, "cursor": first["continueCursor"] }));
    assert_eq!((next["page"].as_array().unwrap().len(), &next["isDone"]), (0, &json!(true)));
}

/// `settings: v.optional(v.any())` takes null, which the schema reads as no settings.
#[test]
fn a_property_may_have_null_settings() {
    let w = World::new("null-settings");
    let db = create(&w, "Plain", json!([{ "id": "title", "name": "Name", "type": "title", "settings": null }]));
    at(&w, &db, "databases:rowsAdd", json!({ "rows": [{ "title": "One" }] }));
}

/// Archiving a row clears its relations' cells in the schema's order, as `input[p.id] = []` appends them.
#[test]
fn archiving_clears_relations_in_the_schemas_order() {
    let w = World::new("archive-order");
    let target = create(&w, "Targets", json!([{ "id": "title", "name": "Name", "type": "title" }]));
    let targets = ids(&at(&w, &target, "databases:rowsAdd", json!({ "rows": [{ "title": "T" }] })));
    let relation = |id: &str| json!({ "id": id, "name": id, "type": "relation", "settings": { "relation": { "databaseId": target, "twoWay": false } } });
    let db = create(
        &w,
        "Sources",
        json!([{ "id": "title", "name": "Name", "type": "title" }, relation("z"), relation("a")]),
    );
    let row = ids(&at(&w, &db, "databases:rowsAdd", json!({ "rows": [{ "a": targets, "title": "S", "z": targets }] })))
        [0]
    .clone();
    at(
        &w,
        &db,
        "databases:rowsUpdate",
        json!({ "batchId": "archive", "edits": [{ "rowId": row, "values": {}, "archived": true }] }),
    );
    let history = at(&w, &db, "databases:history", json!({ "rowId": row }))["page"].clone();
    let cleared: Vec<&str> = history
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["batchId"] == "archive" && c["propertyId"] != "__archived")
        .map(|c| c["propertyId"].as_str().unwrap())
        .collect();
    // Newest first: `a` was cleared after `z`.
    assert_eq!(cleared, ["a", "z"]);
}

// Deleting for good (purge.rs), over what these calls write rather than rows put in by hand.

type Rows = std::collections::BTreeMap<String, (Table, Value)>;

/// Every row, without the scheduler's own.
fn snapshot(w: &World) -> Rows {
    w.app
        .store
        .read(|r| {
            let mut out = Rows::new();
            for table in Table::ALL.into_iter().filter(|t| *t != Table::ScheduledFunctions) {
                let mut stmt = r.conn().prepare(&format!("select id, doc from {}", table.name()))?;
                let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
                for row in rows {
                    let (id, doc) = row?;
                    out.insert(id, (table, serde_json::from_str(&doc)?));
                }
            }
            Ok(out)
        })
        .unwrap()
}

/// Purge a root to the end, one call after another, as deletions:step carries it on.
fn purge_all(w: &World, root: Root) {
    let mut deletion_id = None;
    for _ in 0..100 {
        let progress = w
            .app
            .store
            .write(|tx| {
                purge::purge(tx, &root, Options { by: None, deletion_id: deletion_id.clone() })
                    .map_err(anyhow::Error::from)
            })
            .unwrap();
        if progress.done {
            return;
        }
        deletion_id = Some(progress.deletion_id);
    }
    panic!("the purge never finished");
}

/// The tables a database's rows are in, with the page a row holds and the files on it.
const DATABASE_TABLES: [Table; 7] = [
    Table::Databases,
    Table::DatabaseRows,
    Table::DatabaseViews,
    Table::DatabaseRelationEdges,
    Table::DatabaseChanges,
    Table::DatabaseComments,
    Table::DatabaseConfirmations,
];

/// A database made through the calls, at `place`: rows (one with a page and a file on it), an edit, a
/// view, a comment. Returns its id and its rows.
fn filled(w: &World, ws: &str, place: Value, name: &str) -> (String, Vec<Value>) {
    let mut a = json!({ "workspaceId": ws, "name": name, "properties": [
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "docs", "name": "Docs", "type": "files" },
    ] });
    a.as_object_mut().unwrap().extend(place.as_object().unwrap().clone());
    let db = w.ok(&w.owner, "databases:create", a).as_str().unwrap().to_owned();
    let call = |path: &str, more: Value| {
        let mut a = json!({ "databaseId": db });
        a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        w.ok(&w.owner, path, a)
    };
    let rows = ids(&call("databases:rowsAdd", json!({ "rows": [{ "title": "One" }, { "title": "Two" }] })));
    call("databases:rowsUpdate", json!({ "edits": [{ "rowId": rows[1], "values": { "title": "Two, edited" } }] }));
    call("databases:saveView", json!({ "name": "Board", "type": "board", "config": {} }));
    let page = call("databases:ensurePage", json!({ "rowId": rows[0] }));
    let key = format!("{name}-file");
    let file = w
        .app
        .store
        .write(|tx| {
            storage::put_bytes(tx, &key, b"img")?;
            let id = storage::record_upload(
                tx,
                &UploadRecord {
                    path: key.clone(),
                    store: "postgres".into(),
                    key: key.clone(),
                    workspace_id: ws.to_owned(),
                    owner: "unused-owner".into(),
                    size: 3,
                    sha256: "test".into(),
                    content_type: Some("image/png".into()),
                    grant: None,
                },
            )?;
            tx.insert(
                Table::DocMedia,
                fields(json!({ "workspaceId": ws, "docId": page, "storageId": id, "name": key, "size": 3,
                    "contentType": "image/png", "createdBy": w.me })),
            )?;
            Ok(id)
        })
        .unwrap();
    call("databases:appendFiles", json!({ "rowId": rows[0], "propertyId": "docs", "storageIds": [file] }));
    call("databasePages:comment", json!({ "rowId": rows[1], "body": "a note" }));
    (db, rows)
}

/// Purging a project takes the databases filed in it and in its folders, with their rows, row pages and
/// files, views, comments, relation edges and history; a database of the workspace outside the project
/// stays, and so does every row of another workspace. Purging the workspace then takes the rest of its
/// databases. TS: hub/convex/lib/purge.ts:364 (the databases' part of the map)
#[test]
fn purging_a_project_or_a_workspace_takes_its_databases_and_nothing_of_another_workspace() {
    let w = World::new("purge-databases");
    let base = snapshot(&w);
    let side = w.ok(&w.owner, "workspaces:create", json!({ "name": "Side" })).as_str().unwrap().to_owned();
    filled(&w, &side, json!({}), "Side leads");
    let side_rows: Rows = snapshot(&w).into_iter().filter(|(id, _)| !base.contains_key(id)).collect();
    let (outside, outside_rows) = filled(&w, &w.ws, json!({}), "Outside");
    let keep = snapshot(&w);

    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let folder = w.ok(&w.owner, "folders:create", json!({ "projectId": project, "name": "Specs" }));
    let (filed, _) = filled(&w, &w.ws, json!({ "projectId": project, "folderId": folder }), "Filed");
    let (loose, loose_rows) = filled(&w, &w.ws, json!({ "projectId": project }), "Loose");
    // A two-way relation inside the project, and a one-way one from outside it to one of its rows.
    w.ok(
        &w.owner,
        "databases:properties",
        json!({ "databaseId": filed, "properties": [
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "docs", "name": "Docs", "type": "files" },
            { "id": "loose", "name": "Loose", "type": "relation", "settings": { "relation": { "databaseId": loose } } },
        ] }),
    );
    let filed_rows = ids(&w.ok(
        &w.owner,
        "databases:rowsAdd",
        json!({ "databaseId": filed, "rows": [{ "title": "Linked", "loose": [loose_rows[0]] }] }),
    ));
    w.ok(
        &w.owner,
        "databases:properties",
        json!({ "databaseId": outside, "properties": [
            { "id": "title", "name": "Name", "type": "title" },
            { "id": "docs", "name": "Docs", "type": "files" },
            { "id": "in", "name": "In", "type": "relation", "settings": { "relation": { "databaseId": loose, "twoWay": false } } },
        ] }),
    );
    w.ok(
        &w.owner,
        "databases:rowsUpdate",
        json!({ "databaseId": outside, "edits": [{ "rowId": outside_rows[0], "values": { "in": [loose_rows[1]] } }] }),
    );
    let all = snapshot(&w);
    let edges = |rows: &Rows| rows.values().filter(|(t, _)| *t == Table::DatabaseRelationEdges).count();
    assert!(edges(&all) >= 3, "the relations wrote their edges");
    let linked = filed_rows[0].as_str().unwrap();
    assert_eq!(all[linked].1["databaseId"], json!(filed), "the linked row is the filed database's");

    purge_all(&w, Root { kind: RootKind::Project, id: project.as_str().unwrap().to_owned() });
    let after = snapshot(&w);
    // Everything written since `keep` went, bar the history of the outside row's edit, which is that row's.
    let left: Vec<String> = all
        .iter()
        .filter(|(id, _)| !keep.contains_key(*id) && after.contains_key(*id))
        .filter(|(_, (t, row))| !(*t == Table::DatabaseChanges && row["databaseId"] == json!(outside)))
        .map(|(id, (t, row))| format!("{} {id} {row}", t.name()))
        .collect();
    assert!(left.is_empty(), "the project left rows behind: {left:#?}");
    // What stays is as it was, the outside row's cell that named a row that went included.
    for (id, row) in keep.iter().filter(|(_, (t, _))| *t != Table::Deletions) {
        let was = &all[id];
        assert_eq!(after.get(id), Some(was), "{} {id} changed", row.0.name());
    }
    // The database outside the project is among what stayed, in every table it has rows in.
    for table in
        [Table::Databases, Table::DatabaseRows, Table::DatabaseViews, Table::DatabaseChanges, Table::DatabaseComments]
    {
        let of_outside = |(id, (t, row)): (&String, &(Table, Value))| {
            *t == table && (*id == outside || row["databaseId"] == json!(outside))
        };
        assert!(keep.iter().any(of_outside) && after.iter().any(of_outside), "{}", table.name());
    }

    purge_all(&w, Root { kind: RootKind::Workspace, id: w.ws.clone() });
    let after = snapshot(&w);
    for (id, (table, row)) in &after {
        if DATABASE_TABLES.contains(table)
            || *table == Table::Docs
            || *table == Table::DocMedia
            || *table == Table::Storage
        {
            assert!(side_rows.contains_key(id), "{} {id} of the purged workspace is left: {row}", table.name());
        }
    }
    for (id, row) in &side_rows {
        assert_eq!(after.get(id), Some(row), "{} {id} of the other workspace changed", row.0.name());
    }
    assert!(side_rows.values().any(|(t, _)| *t == Table::DatabaseRows), "the other workspace has rows to keep");
}

// Upgrade-only local settings: JSONB could never hold these old NUL keys/values.
#[test]
fn legacy_settings_can_be_carried_edited_and_explicitly_replaced_without_relaxing_new_writes() {
    let d = fixture("legacy-settings");
    let mut properties = leads();
    let bad = json!({"raw":"old\u{0}","nested":[1,"kept\u{0}"]});
    properties[1]["settings"]["bad\u{0}key"] = bad.clone();
    let mut database = d.stored(Table::Databases, &json!(d.db));
    database.as_object_mut().unwrap().remove("_id");
    database.as_object_mut().unwrap().remove("_creationTime");
    database["properties"] = properties.clone();
    d.w.app
        .store
        .write(|tx| {
            tx.conn().execute("update databases set doc = ?2 where id = ?1", [&d.db, &database.to_string()])?;
            tx.conn().execute(
                "update ops set value = ?2 where id = ?1 and field = 'properties'",
                [&d.db, &properties.to_string()],
            )?;
            Ok(())
        })
        .unwrap();
    let history = d.w.app.store.ops_since(0, 10000).unwrap();
    // Public schema save carries the whole properties/settings object while editing siblings.
    properties[0]["name"] = json!("New\u{0} name");
    properties[1]["settings"]["min"] = json!(1);
    properties[1]["settings"]["note"] = json!("new\u{0} text");
    properties[1]["settings"]["literal"] = json!("\\u0000");
    d.properties(properties.clone());
    properties[0]["name"] = json!("New name");
    properties[1]["settings"]["note"] = json!("new text");
    assert_eq!(d.stored(Table::Databases, &json!(d.db))["properties"], properties);
    assert_eq!(properties[1]["settings"]["bad\u{0}key"], bad);
    let after = d.w.app.store.ops_since(0, 10000).unwrap();
    assert_eq!(&after.0[..history.0.len()], history.0.as_slice());
    assert!(after.0[history.0.len()..].iter().all(|op| !op.field.contains('\0')));
    let view = d.call("databases:get", json!({}))["views"][0]["_id"].clone();
    let before_db = d.stored(Table::Databases, &json!(d.db));
    let before_view = d.stored(Table::DatabaseViews, &view);
    let log = d.w.app.store.ops_since(0, 10000).unwrap();
    let mut changed = properties.clone();
    changed[1]["settings"]["bad\u{0}key"]["raw"] = json!("changed");
    let mut new_key = properties.clone();
    new_key[1]["settings"]["new\u{0}key"] = json!(1);
    let mut copied = properties.clone();
    copied[3]["settings"] = properties[1]["settings"].clone();
    let mut relocated = properties.clone();
    relocated[1]["settings"]["copy"] = json!({"bad\u{0}key":bad});
    for invalid in [changed, new_key, copied, relocated] {
        // Run the registered public handler after an earlier staged edit in the same transaction.
        let ctx = Ctx::new(&d.w.app, d.owner());
        let error =
            d.w.app
                .store
                .write(|tx| {
                    tx.patch(Table::DatabaseViews, view.as_str().unwrap(), fields(json!({"name":"staged"})))?;
                    assert_eq!(
                        tx.get(Table::DatabaseViews, view.as_str().unwrap())?.unwrap().get("name"),
                        Some(&json!("staged"))
                    );
                    Ok(save_properties(&ctx, tx, json!({"databaseId":d.db,"properties":invalid}))?)
                })
                .unwrap_err();
        assert!(format!("{error:#}").contains("U+0000"), "{error:#}");
        assert_eq!(d.stored(Table::Databases, &json!(d.db)), before_db);
        assert_eq!(d.stored(Table::DatabaseViews, &view), before_view);
        assert_eq!(d.w.app.store.ops_since(0, 10000).unwrap(), log);
    }
    // Deliberately replacing a valid settings parent removes its malformed descendants.
    properties[1]["settings"] = json!({"min":2});
    d.properties(properties.clone());
    assert_eq!(d.stored(Table::Databases, &json!(d.db))["properties"], properties);
    properties[1].as_object_mut().unwrap().remove("settings");
    d.properties(properties.clone());
    assert_eq!(d.stored(Table::Databases, &json!(d.db))["properties"], properties);
    assert_eq!(&d.w.app.store.ops_since(0, 10000).unwrap().0[..history.0.len()], history.0.as_slice());
}

#[test]
fn legacy_boundary_reordered_relation_refuses_without_activating_hidden_target() {
    let d = fixture("legacy-boundary-reorder");
    let other = stranger();
    d.w.ok(&other, "users:ensure", json!({}));
    let ws = d.w.ok(&other, "workspaces:create", json!({"name":"Hidden"}));
    let target = d.w.ok(&other, "databases:create", json!({"workspaceId":ws,"name":"Secret"}));
    let target_row =
        ids(&d.w.ok(&other, "databases:rowsAdd", json!({"databaseId":target,"rows":[{"title":"Hidden row"}]})))[0]
            .clone();
    assert!(d.w.call(d.owner(), "databases:get", json!({"databaseId":target})).is_err());
    let source_row = ids(&d.add(json!([{"title":"Source"}])))[0].clone();
    let mut source_body = d.stored(Table::DatabaseRows, &source_row);
    source_body["values"]["rel"] = json!([target_row]);
    source_body.as_object_mut().unwrap().remove("_id");
    source_body.as_object_mut().unwrap().remove("_creationTime");
    d.w.app
        .store
        .write(|w| {
            Ok(w.conn().execute(
                "update databaseRows set doc=?2 where id=?1",
                [source_row.as_str().unwrap(), &source_body.to_string()],
            )?)
        })
        .unwrap();
    let relation = json!({"id":"rel","name":"Link","type":"relation","settings":{"relation":{
        "databaseId":format!("{}\0",target.as_str().unwrap()),"twoWay":true,"pairedPropertyId":"back"}}});
    let mut props = leads();
    props.as_array_mut().unwrap().push(relation);
    let mut source = d.stored(Table::Databases, &json!(d.db));
    source["properties"] = props.clone();
    let mut hidden = d.stored(Table::Databases, &target);
    hidden["properties"].as_array_mut().unwrap().push(json!({"id":"back","name":"Back","type":"relation",
        "settings":{"relation":{"databaseId":d.db,"twoWay":true,"pairedPropertyId":"rel"}}}));
    d.w.app
        .store
        .write(|w| {
            for (id, mut doc) in [(json!(d.db), source.clone()), (target.clone(), hidden.clone())] {
                doc.as_object_mut().unwrap().remove("_id");
                doc.as_object_mut().unwrap().remove("_creationTime");
                w.conn()
                    .execute("update databases set doc=?2 where id=?1", [id.as_str().unwrap(), &doc.to_string()])?;
            }
            Ok(())
        })
        .unwrap();
    let source_before = d.stored(Table::Databases, &json!(d.db));
    let target_before = d.stored(Table::Databases, &target);
    let row_before = d.stored(Table::DatabaseRows, &target_row);
    let history = d.w.app.store.ops_since(0, 10000).unwrap();
    props.as_array_mut().unwrap().rotate_right(1);
    let ctx = Ctx::new(&d.w.app, d.owner());
    let error =
        d.w.app
            .store
            .write(|w| {
                w.patch(Table::DatabaseRows, target_row.as_str().unwrap(), fields(json!({"searchText":"staged"})))?;
                assert_eq!(w.get(Table::DatabaseRows, target_row.as_str().unwrap())?.unwrap()["searchText"], "staged");
                Ok(save_properties(&ctx, w, json!({"databaseId":d.db,"properties":props}))?)
            })
            .expect_err("reordering must refuse displaced legacy reference");
    assert!(format!("{error:#}").contains("U+0000"), "{error:#}");
    assert_eq!(d.stored(Table::Databases, &json!(d.db)), source_before);
    assert_eq!(d.stored(Table::Databases, &target), target_before);
    assert_eq!(d.stored(Table::DatabaseRows, &target_row), row_before);
    assert_eq!(d.w.app.store.ops_since(0, 10000).unwrap(), history);
    assert_eq!(d.w.app.store.read(|r| r.count(Table::DatabaseRelationEdges, &[])).unwrap(), 0);
    let shown = d.row(&source_row);
    assert_eq!(shown["relations"]["rel"]["rows"], json!([]), "hidden target must not be exposed");
    assert_eq!(shown["relations"]["rel"]["available"], false);
    assert_eq!(d.stored(Table::DatabaseRows, &source_row)["values"]["rel"], json!([target_row]));
    // A valid paired relation can be reordered and still edits its permitted target.
    let l = linked("legacy-boundary-reorder-control", false);
    let mut good = l.d.call("databases:get", json!({}))["database"]["properties"].clone();
    good.as_array_mut().unwrap().rotate_right(1);
    l.d.properties(good);
    let added = ids(&l.d.add(json!([{"title":"Allowed","company":[l.targets[0]]}])))[0].clone();
    assert!(l.on_b("databases:row", json!({"rowId":l.targets[0]}))["values"][l.paired()]
        .as_array()
        .unwrap()
        .contains(&added));
}

#[test]
fn legacy_boundary_public_migrations_preserve_null_extras() {
    for automatic in [false, true] {
        let d = fixture("legacy-boundary-null-migration");
        let id = ids(&d.add(json!([{"title":"Row","text":"Remove"}])))[0].clone();
        let mut row = d.stored(Table::DatabaseRows, &id);
        row["bad\u{0}extra"] = Value::Null;
        row["ordinaryNull"] = Value::Null;
        row.as_object_mut().unwrap().remove("_id");
        row.as_object_mut().unwrap().remove("_creationTime");
        d.w.app
            .store
            .write(|w| {
                Ok(w.conn()
                    .execute("update databaseRows set doc=?2 where id=?1", [id.as_str().unwrap(), &row.to_string()])?)
            })
            .unwrap();
        let history = d.w.app.store.ops_since(0, 10000).unwrap();
        let mut props = leads();
        if automatic {
            props.as_array_mut().unwrap().push(json!({"id":"made","name":"Made","type":"created_time"}));
        } else {
            props.as_array_mut().unwrap().retain(|p| p["id"] != "text");
        }
        d.properties(props);
        let after = d.stored(Table::DatabaseRows, &id);
        assert_eq!(after.get("bad\u{0}extra"), Some(&Value::Null));
        assert_eq!(after.get("ordinaryNull"), Some(&Value::Null));
        if automatic {
            assert!(after["values"]["made"].is_number());
        } else {
            assert!(after["values"].get("text").is_none());
        }
        let log = d.w.app.store.ops_since(0, 10000).unwrap();
        assert_eq!(&log.0[..history.0.len()], history.0.as_slice());
        assert!(log.0[history.0.len()..].iter().all(|o| !o.field.contains('\0')));
    }
}

#[test]
fn legacy_boundary_numeric_settings_browser_roundtrip() {
    for (old, next) in [(json!(1.0), json!(1)), (json!(1), json!(1.0)), (json!(-0.0), json!(0))] {
        let d = fixture("legacy-boundary-number");
        let mut props = leads();
        props[1]["settings"]["bad\u{0}key"] = old;
        let mut db = d.stored(Table::Databases, &json!(d.db));
        db["properties"] = props.clone();
        db.as_object_mut().unwrap().remove("_id");
        db.as_object_mut().unwrap().remove("_creationTime");
        d.w.app
            .store
            .write(|w| Ok(w.conn().execute("update databases set doc=?2 where id=?1", [&d.db, &db.to_string()])?))
            .unwrap();
        props[1]["settings"]["bad\u{0}key"] = next;
        props[0]["name"] = json!("Renamed");
        d.properties(props.clone());
        props[1]["settings"]["new\u{0}key"] = json!(1);
        assert!(d.w.call(d.owner(), "databases:properties", json!({"databaseId":d.db,"properties":props})).is_err());
    }
}

#[test]
fn parent_boundary_undo_history_must_not_activate_a_legacy_reference() {
    let l = linked("legacy-history-reference", false);
    let w = &l.d.w;
    let source = ids(&l.d.add(json!([{"title":"Source"}])))[0].clone();
    let raw = format!("{}\u{0}", l.targets[0].as_str().unwrap());
    let mut row = l.d.stored(Table::DatabaseRows, &source);
    row["values"]["company"] = json!([raw]);
    row.as_object_mut().unwrap().remove("_id");
    row.as_object_mut().unwrap().remove("_creationTime");
    w.app
        .store
        .write(|tx| {
            Ok(tx
                .conn()
                .execute("update databaseRows set doc=?2 where id=?1", [source.as_str().unwrap(), &row.to_string()])?)
        })
        .unwrap();
    let code = w.ok(&w.owner, "rooms:createCode", json!({"workspaceId":w.ws}));
    let guest = person("history-guest");
    w.ok(&guest, "users:ensure", json!({}));
    w.ok(&guest, "rooms:enter", json!({"code":code["display"]}));
    let project = w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"Private"}));
    let folder = w.ok(&w.owner, "folders:create", json!({"projectId":project,"name":"Hidden"}));
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    w.patch(Table::Databases, &l.b, json!({"projectId":project,"folderId":folder}));
    assert!(w.call(&guest, "databases:get", json!({"databaseId":l.b})).is_err());
    let target_before = l.d.stored(Table::DatabaseRows, &l.targets[0]);
    let source_before = l.d.stored(Table::DatabaseRows, &source);
    let log = w.app.store.ops_since(0, 10000).unwrap();
    match w.call(
        &guest,
        "databases:rowsUpdate",
        json!({"databaseId":l.d.db,"edits":[{"rowId":source,"values":{"company":[]}}]}),
    ) {
        Err(error) => {
            assert!(error.to_string().contains("U+0000"), "{error}");
            assert_eq!(l.d.stored(Table::DatabaseRows, &source), source_before);
            assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), log);
        }
        Ok(changed) => {
            w.ok(
                &guest,
                "databases:undo",
                json!({"databaseId":l.d.db,"batchId":changed["batchId"],"undoId":"legacy-reference-undo"}),
            );
            assert_eq!(
                l.d.stored(Table::DatabaseRows, &l.targets[0]),
                target_before,
                "undo must not mutate the inaccessible paired row"
            );
            assert!(!l.d.stored(Table::DatabaseRows, &source)["values"]["company"]
                .as_array()
                .unwrap()
                .contains(&l.targets[0]));
        }
    }
    assert_eq!(l.d.stored(Table::DatabaseRows, &l.targets[0]), target_before);
}

// Old persisted data is seeded through SQL: new history insertion already refuses it.
fn external_raw(w: &World, table: Table, id: &str, mut doc: Value) {
    if let Some(o) = doc.as_object_mut() {
        o.remove("_id");
        o.remove("_creationTime");
    }
    w.app
        .store
        .write(|tx| {
            Ok(tx.conn().execute(&format!("update {} set doc=?2 where id=?1", table.name()), [id, &doc.to_string()])?)
        })
        .unwrap();
}

fn external_documents(w: &World) -> Vec<(String, String, f64, String)> {
    w.app
        .store
        .read(|r| {
            let mut out = Vec::new();
            for table in Table::ALL {
                let mut s = r.conn().prepare(&format!("select id,created,doc from {} order by id", table.name()))?;
                let rows = s.query_map([], |r| Ok((table.name().to_owned(), r.get(0)?, r.get(1)?, r.get(2)?)))?;
                out.extend(rows.collect::<Result<Vec<_>, _>>()?);
            }
            let mut ops = r.conn().prepare("select seq,hlc,tbl,id,field,value from ops order by seq")?;
            let rows = ops.query_map([], |row| {
                let values = (
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                );
                Ok(("ops".to_owned(), values.0.to_string(), 0.0, serde_json::to_string(&values).unwrap()))
            })?;
            out.extend(rows.collect::<Result<Vec<_>, _>>()?);
            Ok(out)
        })
        .unwrap()
}

#[test]
fn external_provenance_old_history_refuses_hidden_relation_and_rolls_back_earlier_undo() {
    let l = linked("external-history", false);
    let w = &l.d.w;
    let source = ids(&l.d.add(json!([{"title":"Source","company":[]}])))[0].clone();
    let earlier = ids(&l.d.add(json!([{"title":"Earlier"}])))[0].clone();
    let (guest, _) = w.join("external-guest");
    let project = w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"Private"}));
    let folder = w.ok(&w.owner, "folders:create", json!({"projectId":project,"name":"Hidden"}));
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    w.patch(Table::Databases, &l.b, json!({"projectId":project,"folderId":folder}));
    assert!(w.call(&guest, "databases:get", json!({"databaseId":l.b})).is_err());
    assert!(w.call(&guest, "databaseRelations:pick", json!({"databaseId":l.b})).is_err());
    let raw = format!("{}\0", l.targets[0].as_str().unwrap());
    w.app
        .store
        .write(|tx| {
            // Ascending creation times make the safe title change run first in descending undo.
            for (created, row, property, before, after) in [
                (now_ms() + 1000.0, source.clone(), "company", json!([raw]), json!([])),
                (now_ms() + 2000.0, earlier.clone(), "title", json!("Before"), json!("Earlier")),
            ] {
                tx.conn().execute(
                    "insert into databaseChanges(id,created,doc) values(?1,?2,?3)",
                    krnl_store::rusqlite::params![
                        krnl_core::new_id(Table::DatabaseChanges),
                        created,
                        json!({"workspaceId":w.ws,"databaseId":l.d.db,"rowId":row,"propertyId":property,
                "before":before,"after":after,"by":w.me,"at":created,"batchId":"old-history"})
                        .to_string()
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(l.d.stored(Table::DatabaseRows, &source)["values"]["company"], json!([]));
    let docs = external_documents(w);
    let ops = w.app.store.ops_since(0, 10000).unwrap();
    let target = l.d.stored(Table::DatabaseRows, &l.targets[0]);
    let result =
        w.call(&guest, "databases:undo", json!({"databaseId":l.d.db,"batchId":"old-history","undoId":"restore-old"}));
    // On the baseline this fails on the actual hidden reciprocal write, before the refusal assertion.
    assert_eq!(
        l.d.stored(Table::DatabaseRows, &l.targets[0]),
        target,
        "old history activated an inaccessible reciprocal row: {result:?}"
    );
    let error = result.expect_err("unsafe old history must refuse");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(external_documents(w), docs, "source, hidden row, edges, history and scheduled effects roll back");
    assert_eq!(w.app.store.ops_since(0, 10000).unwrap(), ops);
}

// TS: databaseRelations.test.ts:59,128. Valid undo still inherits the source edit's permission.
#[test]
fn external_provenance_normal_history_undo_control() {
    let l = linked("external-history-control", false);
    let row = ids(&l.d.add(json!([{"title":"Normal","company":[l.targets[0]]}])))[0].clone();
    let edited = l.d.update(json!([{"rowId":row,"values":{"company":[]}}]));
    let (guest, _) = l.d.w.join("undo-control");
    let project = l.d.w.ok(l.d.owner(), "projects:create", json!({"workspaceId":l.d.w.ws,"name":"Private"}));
    let folder = l.d.w.ok(l.d.owner(), "folders:create", json!({"projectId":project,"name":"Hidden"}));
    l.d.w.ok(l.d.owner(), "folders:setAccess", json!({"folderId":folder,"members":[]}));
    l.d.w.patch(Table::Databases, &l.b, json!({"projectId":project,"folderId":folder}));
    assert!(l.d.w.call(&guest, "databases:get", json!({"databaseId":l.b})).is_err());
    let result = l.d.w.ok(
        &guest,
        "databases:undo",
        json!({"databaseId":l.d.db,"batchId":edited["batchId"],"undoId":"valid-undo"}),
    );
    assert_eq!(result["restored"], 1);
    assert_eq!(l.d.stored(Table::DatabaseRows, &l.targets[0])["values"][l.paired()], json!([row]));
}

#[test]
fn external_provenance_cancel_does_not_alias_colliding_conversion_batch() {
    let d = fixture("external-cancel");
    let added = d.add(many(101, |i| json!({"title":format!("Row {i}"),"text":i.to_string()})));
    let rows = ids(&added);
    let property = json!({"id":"text","name":"Notes","type":"number"});
    let first = d.call("databases:convertProperty", json!({"property":property,"batchId":"X"}));
    let original = d.stored(Table::Databases, &json!(d.db));
    let mut old = original.clone();
    old["conversion"]["batchId"] = json!("X\0");
    external_raw(&d.w, Table::Databases, &d.db, old);
    let legacy = krnl_core::new_id(Table::DatabaseChanges);
    let mut staged = d.stored(Table::DatabaseRows, &rows[100]);
    staged["pendingConversion"] = json!({"propertyId":"text","batchId":"X\0","value":100,"searchText":"legacy"});
    external_raw(&d.w, Table::DatabaseRows, rows[100].as_str().unwrap(), staged);
    d.w.app
        .store
        .write(|tx| {
            Ok(tx.conn().execute(
                "insert into databaseChanges(id,created,doc) values(?1,1,?2)",
                krnl_store::rusqlite::params![
                    legacy,
                    json!({"workspaceId":d.w.ws,"databaseId":d.db,"rowId":rows[100],"propertyId":"text",
        "before":"100","after":100,"pending":true,"batchId":"X\0"})
                    .to_string()
                ],
            )?)
        })
        .unwrap();
    let docs = external_documents(&d.w);
    let ops = d.w.app.store.ops_since(0, 10000).unwrap();
    let result = d.w.call(d.owner(), "databases:cancelConversion", json!({"databaseId":d.db}));
    if result.is_ok() {
        for _ in 0..3 {
            crate::scheduler::run_due(&d.w.app, now_ms() + 10000.0).unwrap();
        }
        let staged = d.stored(Table::DatabaseRows, &rows[0]).get("pendingConversion").is_some();
        d.w.patch(Table::Databases, &d.db, json!({"conversion":original["conversion"]}));
        let finished =
            d.call("databases:convertProperty", json!({"property":property,"batchId":"X","cursor":first["cursor"]}));
        assert!(finished["cursor"].is_null());
        assert_eq!(d.stored(Table::DatabaseRows,&rows[0])["values"]["text"],json!(0),
            "cancel of raw X+NUL deleted X staging (present={staged}); conversion finished with an old text value under the number schema");
    }
    let error = result.expect_err("legacy conversion must refuse before unlocking/scheduling");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(external_documents(&d.w), docs);
    assert_eq!(d.w.app.store.ops_since(0, 10000).unwrap(), ops);
    // Explicitly repair only the legacy batch, cancel it, then resume the distinct valid conversion.
    d.w.app
        .store
        .write(|tx| {
            for (table, id) in [
                (Table::Databases, d.db.as_str()),
                (Table::DatabaseRows, rows[100].as_str().unwrap()),
                (Table::DatabaseChanges, legacy.as_str()),
            ] {
                let text: String =
                    tx.conn()
                        .query_row(&format!("select doc from {} where id=?1", table.name()), [id], |r| r.get(0))?;
                tx.conn().execute(
                    &format!("update {} set doc=?2 where id=?1", table.name()),
                    [id, &text.replace("X\\u0000", "legacy-X")],
                )?;
            }
            Ok(())
        })
        .unwrap();
    d.call("databases:cancelConversion", json!({}));
    for _ in 0..3 {
        crate::scheduler::run_due(&d.w.app, now_ms() + 10000.0).unwrap();
    }
    assert!(d.stored(Table::DatabaseRows, &rows[100]).get("pendingConversion").is_none());
    assert!(d.stored(Table::DatabaseRows, &rows[0]).get("pendingConversion").is_some());
    assert!(d.w.app.store.read(|r| r.get(Table::DatabaseChanges, &legacy)).unwrap().is_none());
    assert_eq!(
        d.w.app
            .store
            .read(|r| r.count(Table::DatabaseChanges, &[("databaseId", json!(d.db)), ("batchId", json!("X"))]))
            .unwrap(),
        100
    );
    d.w.patch(Table::Databases, &d.db, json!({"conversion":original["conversion"]}));
    let last = d.call("databases:convertProperty", json!({"property":property,"batchId":"X","cursor":first["cursor"]}));
    assert!(last["cursor"].is_null());
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(d.stored(Table::DatabaseRows, row)["values"]["text"], json!(i));
        assert!(d.stored(Table::DatabaseRows, row).get("pendingConversion").is_none());
    }
    assert_eq!(
        d.w.app
            .store
            .read(|r| r.count(Table::DatabaseChanges, &[("databaseId", json!(d.db)), ("batchId", json!("X"))]))
            .unwrap(),
        101
    );
    assert_eq!(
        d.call("databases:get", json!({}))["database"]["properties"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "text")
            .unwrap()["type"],
        "number"
    );
}

#[test]
fn external_provenance_persisted_discard_rows_job_refuses_before_continuation() {
    let d = fixture("external-discard-job");
    d.add(many(201, |i| json!({"title":format!("Row {i}")})));
    let job=d.w.put(Table::ScheduledFunctions,json!({"name":"databases:discardConversion","args":[{"databaseId":d.db,"batchId":"raw"}],"state":{"kind":"pending"},"scheduledTime":0}));
    let mut stored = d.stored(Table::ScheduledFunctions, &json!(job));
    stored["args"][0]["batchId"] = json!("X\0");
    stored["args"][0]["rows"] = json!(true);
    external_raw(&d.w, Table::ScheduledFunctions, &job, stored.clone());
    let docs = external_documents(&d.w);
    let ops = d.w.app.store.ops_since(0, 10000).unwrap();
    let error =
        d.w.app
            .store
            .write(|tx| discard_conversion(&d.w.app, tx, stored["args"][0].clone()).map_err(anyhow::Error::from))
            .expect_err("raw persisted rows job must refuse before emitting a cleaned X continuation");
    assert!(format!("{error:#}").contains("U+0000"), "{error:#}");
    assert_eq!(external_documents(&d.w), docs);
    assert_eq!(d.w.app.store.ops_since(0, 10000).unwrap(), ops);
}

// TS: databases.ts:529 stages intermediate input before runtime.ts:550 stores history.
#[test]
fn staging_boundary_repeated_existing_key_keeps_fresh_text_history() {
    let d = fixture("fresh-upsert-history");
    let row = ids(&d.add(json!([{"title":"Same","text":"old"}])))[0].clone();
    let added = d.call(
        "databases:rowsAdd",
        json!({"keyProperty":"title","batchId":"fresh-history","rows":[
        {"title":"Same","text":"new\0"},{"title":"Same","text":"final"}]}),
    );
    assert_eq!(added["ids"], json!([row, row]));
    assert_eq!(d.row(&row)["values"]["text"], "final");
    let mut changes: Vec<_> =
        d.history(&row).into_iter().filter(|c| c["batchId"] == "fresh-history" && c["propertyId"] == "text").collect();
    changes.sort_by(|a, b| a["_creationTime"].as_f64().unwrap().total_cmp(&b["_creationTime"].as_f64().unwrap()));
    assert_eq!(changes.len(), 2);
    assert_eq!((&changes[0]["before"], &changes[0]["after"]), (&json!("old"), &json!("new")));
    assert_eq!((&changes[1]["before"], &changes[1]["after"]), (&json!("new"), &json!("final")));
}

#[test]
fn staging_boundary_persisted_before_still_refuses_upsert_atomically() {
    let d = fixture("borrowed-upsert-history");
    let row = ids(&d.add(json!([{"title":"Same","text":"old"}])))[0].clone();
    let mut old = d.stored(Table::DatabaseRows, &row);
    old["values"]["text"] = json!("old\0");
    external_raw(&d.w, Table::DatabaseRows, row.as_str().unwrap(), old);
    let before = external_documents(&d.w);
    let error =
        d.w.call(
            d.owner(),
            "databases:rowsAdd",
            json!({"databaseId":d.db,"keyProperty":"title","rows":[
        {"title":"First","text":"staged"},{"title":"Same","text":"new\0"},{"title":"Same","text":"final"}]}),
        )
        .unwrap_err();
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(external_documents(&d.w), before);
}

#[test]
fn staging_boundary_resumed_legacy_conversion_does_not_feed_other_cleanup() {
    let d = fixture("borrowed-resume");
    let rows = ids(&d.add(many(201, |i| json!({"title":format!("Row {i}"),"text":i.to_string()}))));
    let property = json!({"id":"text","name":"Notes","type":"number"});
    let first = d.call("databases:convertProperty", json!({"property":property,"batchId":"X"}));
    d.w.app
        .store
        .write(|w| {
            // Simulate old persisted conversion/staging, keeping exact raw batch bytes.
            for table in [Table::Databases, Table::DatabaseRows, Table::DatabaseChanges] {
                let mut s = w.conn().prepare(&format!("select id,doc from {}", table.name()))?;
                let rows = s
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                for (id, text) in rows {
                    w.conn().execute(
                        &format!("update {} set doc=?2 where id=?1", table.name()),
                        [&id, &text.replace("\"batchId\":\"X\"", "\"batchId\":\"X\\u0000\"")],
                    )?;
                }
            }
            Ok(())
        })
        .unwrap();
    d.w.put(Table::ScheduledFunctions,json!({"name":"databases:discardConversion","args":[{"databaseId":d.db,"batchId":"X"}],"state":{"kind":"pending"},"scheduledTime":0}));
    let before = external_documents(&d.w);
    let result = d.w.call(
        d.owner(),
        "databases:convertProperty",
        json!({"databaseId":d.db,"property":property,"batchId":"X\0","cursor":first["cursor"]}),
    );
    if let Ok(next) = &result {
        assert!(!next["cursor"].is_null());
        let staged = d.stored(Table::DatabaseRows, &rows[100]);
        assert_eq!(staged["pendingConversion"]["batchId"], "X");
        for _ in 0..3 {
            crate::scheduler::run_due(&d.w.app, now_ms() + 10000.0).unwrap();
        }
        assert_eq!(
            d.stored(Table::DatabaseRows, &rows[100]),
            staged,
            "a different cleanup batch removed resumed staging"
        );
    }
    let error = result.expect_err("unsafe persisted conversion must refuse before staging");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(external_documents(&d.w), before);
}

#[test]
fn staging_boundary_fresh_conversion_batch_input_retains_hosted_cleanup() {
    let d = fixture("fresh-conversion-batch");
    let rows = ids(&d.add(many(201, |i| json!({"title":format!("Row {i}"),"text":i.to_string()}))));
    let property = json!({"id":"text","name":"Notes","type":"number"});
    let mut page = d.call("databases:convertProperty", json!({"property":property,"batchId":"fresh\0"}));
    assert_eq!(d.stored(Table::Databases, &json!(d.db))["conversion"]["batchId"], "fresh");
    while !page["cursor"].is_null() {
        page =
            d.call("databases:convertProperty", json!({"property":property,"batchId":"fresh","cursor":page["cursor"]}));
    }
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(d.row(row)["values"]["text"], json!(i));
    }
}

#[test]
fn staging_boundary_direct_template_preset_does_not_alias_an_option() {
    let d = fixture("borrowed-select-preset");
    let mut database = d.stored(Table::Databases, &json!(d.db));
    database["properties"][2]["settings"]["options"] = json!([
        {"id":"X\0","name":"Old option","color":"blue","group":"todo"},
        {"id":"X","name":"Different option","color":"green","group":"done"}]);
    external_raw(&d.w, Table::Databases, &d.db, database);
    let template = d.call("databaseTemplates:save", json!({"name":"Legacy","values":{"status":"X"}}));
    let mut old = d.stored(Table::DatabaseTemplates, &template);
    old["values"]["status"] = json!("X\0");
    external_raw(&d.w, Table::DatabaseTemplates, template.as_str().unwrap(), old);
    let before = external_documents(&d.w);
    let result = d.w.call(d.owner(), "databases:rowsAdd", json!({"databaseId":d.db,"template":"Legacy","rows":[{}]}));
    if let Ok(created) = &result {
        assert_eq!(
            d.row(&created["ids"][0])["values"]["status"],
            "X\0",
            "direct template use selected a different option"
        );
    }
    let error = result.expect_err("unsafe borrowed default must refuse");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(external_documents(&d.w), before);
    let mut repaired = d.stored(Table::DatabaseTemplates, &template);
    repaired["values"]["status"] = json!("X");
    external_raw(&d.w, Table::DatabaseTemplates, template.as_str().unwrap(), repaired);
    let added = d.call("databases:rowsAdd", json!({"template":"Legacy","rows":[{"text":"fresh\0"}]}));
    assert_eq!(d.row(&added["ids"][0])["values"]["status"], "X");
    assert_eq!(d.row(&added["ids"][0])["values"]["text"], "fresh");
}

fn unused_legacy_default(name: &str) -> (Db, Value) {
    let d = fixture(name);
    let row = ids(&d.add(json!([{"title":"Same","text":"old"}])))[0].clone();
    let template = d.call("databaseTemplates:save", json!({"name":"Legacy","values":{"text":"safe"}}));
    let mut old = d.stored(Table::DatabaseTemplates, &template);
    old["values"]["text"] = json!("A\0");
    external_raw(&d.w, Table::DatabaseTemplates, template.as_str().unwrap(), old);
    (d, row)
}

#[test]
fn retry_boundary_existing_key_does_not_consume_legacy_template_defaults() {
    let (d, row) = unused_legacy_default("unused-default-upsert");
    let added = d.call(
        "databases:rowsAdd",
        json!({"template":"Legacy","keyProperty":"title",
        "rows":[{"title":"Same","amount":3}]}),
    );
    assert_eq!(added["ids"], json!([row]));
    assert_eq!(d.row_count(), 1);
    let values = d.row(&row)["values"].clone();
    assert_eq!(values["text"], "old");
    assert_eq!(values["amount"], 3);
}

#[test]
fn retry_boundary_explicit_cells_override_legacy_template_defaults() {
    let (d, _) = unused_legacy_default("unused-default-override");
    let added = d.call(
        "databases:rowsAdd",
        json!({"template":"Legacy","rows":[
        {"title":"Fresh","text":"fresh\0"},{"title":"Null","text":null}]}),
    );
    assert_eq!(d.row(&added["ids"][0])["values"]["text"], "fresh");
    assert_eq!(d.row(&added["ids"][1])["values"]["text"], Value::Null);
}

#[test]
fn retry_boundary_used_legacy_default_refuses_with_earlier_edit_rollback() {
    let (d, _) = unused_legacy_default("used-default-rollback");
    let before = external_documents(&d.w);
    let result = d.w.call(
        d.owner(),
        "databases:rowsAdd",
        json!({"databaseId":d.db,"template":"Legacy",
        "keyProperty":"title","rows":[{"title":"Same","text":"updated"},{"title":"Needs default"}]}),
    );
    let error = result.expect_err("a copied old default must not be cleaned into new data");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(external_documents(&d.w), before);
}

#[test]
fn retry_boundary_default_consumption_guard_keeps_input_validation_order() {
    let (d, _) = unused_legacy_default("unused-default-validation");
    let without = d.refused("databases:rowsAdd", json!({"template":"","rows":[{"amount":"invalid"}]}));
    let with = d.refused("databases:rowsAdd", json!({"template":"Legacy","rows":[{"amount":"invalid"}]}));
    assert_eq!(with, without, "validate defaults and inputs before deciding which defaults will be copied");
}

#[test]
fn lookup_boundary_raw_key_refuses_before_creating_a_clean_duplicate() {
    let d = fixture("raw-key-lookup");
    let row = ids(&d.add(json!([{"title":"A"}])))[0].clone();
    let before = external_documents(&d.w);
    let result = d.w.call(
        d.owner(),
        "databases:rowsAdd",
        json!({"databaseId":d.db,"keyProperty":"title","rows":[{"title":"A\0","text":"fresh\0"}]}),
    );
    assert_eq!(d.row_count(), 1, "raw key lookup created a second clean A row: {result:?}");
    let error = result.expect_err("hosted key lookup refuses the raw JSONB parameter");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(external_documents(&d.w), before);
    let updated = d.call("databases:rowsAdd", json!({"keyProperty":"title","rows":[{"title":"A","text":"fresh\0"}]}));
    assert_eq!(updated["ids"], json!([row]));
    assert_eq!(updated["added"], 0);
    assert_eq!(d.row(&row)["values"]["text"], "fresh");
}

fn lookup_boundary_enum_input(ty: &str, mode: &str) {
    let d = fixture("raw-option-input");
    let row = ids(&d.add(json!([{"title":"A"}])))[0].clone();
    let mut database = d.stored(Table::Databases, &json!(d.db));
    database["properties"][2]["type"] = json!(ty);
    database["properties"][2]["settings"]["options"] = json!([
        {"id":"X\0","name":"Old","color":"blue","group":"todo"},
        {"id":"X","name":"Other","color":"green","group":"done"}]);
    external_raw(&d.w, Table::Databases, &d.db, database);
    let raw = if ty == "multi_select" { json!(["X\0", "X"]) } else { json!("X\0") };
    let before = external_documents(&d.w);
    let (path, args) = if mode == "edit" {
        ("databases:rowsUpdate", json!({"databaseId":d.db,"edits":[{"rowId":row,"values":{"status":raw}}]}))
    } else {
        let mut args = json!({"databaseId":d.db,"rows":[{"title":"A","status":raw}]});
        if mode == "upsert" {
            args["keyProperty"] = json!("title");
        }
        ("databases:rowsAdd", args)
    };
    let result = d.w.call(d.owner(), path, args);
    if let Ok(added) = &result {
        let id = if mode == "edit" { row.clone() } else { added["ids"][0].clone() };
        assert_eq!(d.row(&id)["values"]["status"], raw, "{ty}/{mode} changed the selected option ids");
    }
    let error = result.expect_err("old raw option ids cannot alias clean ids");
    assert!(error.to_string().contains("U+0000"), "{ty}/{mode}: {error}");
    assert_eq!(external_documents(&d.w), before);
    let clean = if ty == "multi_select" { json!(["X"]) } else { json!("X") };
    d.update(json!([{"rowId":row,"values":{"status":clean,"text":"fresh\0"}}]));
    assert_eq!(d.row(&row)["values"]["status"], clean);
    assert_eq!(d.row(&row)["values"]["text"], "fresh");
}

macro_rules! enum_input_case {
    ($name:ident,$ty:literal,$mode:literal) => {
        #[test]
        fn $name() {
            lookup_boundary_enum_input($ty, $mode);
        }
    };
}
enum_input_case!(lookup_boundary_select_edit, "select", "edit");
enum_input_case!(lookup_boundary_select_add, "select", "add");
enum_input_case!(lookup_boundary_select_upsert, "select", "upsert");
enum_input_case!(lookup_boundary_status_edit, "status", "edit");
enum_input_case!(lookup_boundary_status_add, "status", "add");
enum_input_case!(lookup_boundary_status_upsert, "status", "upsert");
enum_input_case!(lookup_boundary_multi_edit, "multi_select", "edit");
enum_input_case!(lookup_boundary_multi_add, "multi_select", "add");
enum_input_case!(lookup_boundary_multi_upsert, "multi_select", "upsert");

fn derived_formula(id: &str, name: &str, expression: &str, result_type: &str) -> Value {
    json!({"id":id,"name":name,"type":"formula",
        "settings":{"formula":{"expression":expression,"resultType":result_type}}})
}

fn derived_fixture(name: &str, expression: &str) -> Db {
    let w = World::new(name);
    let db = create(
        &w,
        "Derived",
        json!([
            {"id":"title","name":"Name","type":"title"},
            {"id":"text","name":"Notes","type":"text"},
            {"id":"unused","name":"Unused","type":"text"},
            derived_formula("calc", "Computed", expression, "text"),
        ]),
    );
    Db { w, db }
}

fn derived_raw_cell(d: &Db, row: &Value, key: &str, value: Value) {
    let mut old = d.stored(Table::DatabaseRows, row);
    old["values"][key] = value;
    external_raw(&d.w, Table::DatabaseRows, row.as_str().unwrap(), old);
}

fn derived_view(d: &Db, property: &str) -> Value {
    json!({"databaseId":d.db,"name":"Stored computation","type":"table",
        "config":{"sorts":[{"propertyId":property,"direction":"asc"}]}})
}

// Old-core-only regression at TS databases.ts:907 and databaseComputed.ts:269/414.
// Hosted JSONB cannot seed this dependency; the public conversion must not clean its provenance away.
#[test]
fn derived_persistence_conversion_refuses_legacy_dependency_before_staging_or_completion() {
    let d = derived_fixture("derived-convert", r#"prop("Notes") + "!""#);
    let rows = ids(&d.add(many(101, |i| json!({"title":format!("Row {i}"),"text":"A"}))));
    for row in &rows {
        derived_raw_cell(&d, row, "text", json!("A\0"));
    }
    assert_eq!(d.row(&rows[0])["values"]["calc"], "A\0!");
    let before = external_documents(&d.w);
    let property = json!({"id":"calc","name":"Computed","type":"text"});
    // Invoke the actual public handler in a real store transaction, after an earlier write/job.
    let ctx = Ctx::new(&d.w.app, &d.w.owner);
    let result = d.w.app.store.write(|tx| {
        tx.patch(Table::DatabaseRows, rows[0].as_str().unwrap(), fields(json!({"order":42})))?;
        crate::scheduler::run_after(tx, 60_000.0, "databases:refreshTimeFormulas", json!({"databaseId":d.db,"at":1}))?;
        convert_property(&ctx, tx, json!({"databaseId":d.db,"property":property,"batchId":"derived"}))
            .map_err(anyhow::Error::from)
    });
    if let Ok(first) = &result {
        let staged = rows
            .iter()
            .map(|r| d.stored(Table::DatabaseRows, r))
            .find(|r| r.get("pendingConversion").is_some())
            .unwrap();
        assert_eq!(staged["values"]["text"], "A\0");
        assert_eq!(staged["pendingConversion"]["value"], "A!");
        let pending_history = external_documents(&d.w).into_iter().any(|(table, _, _, doc)| {
            let h: Value = serde_json::from_str(&doc).unwrap();
            table == "databaseChanges"
                && h["rowId"] == staged["_id"]
                && h["batchId"] == "derived"
                && h["pending"] == true
                && h["before"] == "A!"
                && h["after"] == "A!"
        });
        assert!(pending_history, "the raw staged history must already have lost the NUL");
        d.call("databases:convertProperty", json!({"property":property,"batchId":"derived","cursor":first["cursor"]}));
        assert_eq!(d.stored(Table::DatabaseRows, &staged["_id"])["values"]["calc"], "A!");
        panic!("baseline staged/history/final A! from computed A+NUL+!; source A+NUL remains");
    }
    let error = result.unwrap_err();
    assert!(error.to_string().contains("U+0000"), "{error:#}");
    assert_eq!(
        external_documents(&d.w),
        before,
        "source, computed cells, schema/conversion, history, jobs and raw ops roll back, including the earlier write"
    );
}

#[test]
fn derived_persistence_view_materialization_refuses_legacy_dependency_atomically() {
    let d = derived_fixture("derived-materialize", r#"prop("Notes") + "!""#);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    derived_raw_cell(&d, &row, "text", json!("A\0"));
    let before = external_documents(&d.w);
    let result = d.w.call(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    if result.is_ok() {
        assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["calc"], "A!");
        panic!("baseline saveView/store_computed/store_rows persisted A! from A+NUL+!");
    }
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(external_documents(&d.w), before, "view, storedComputed, rows, history, jobs and ops roll back");
}

#[test]
fn derived_persistence_refresh_refusal_rolls_back_earlier_public_edit_and_history() {
    let d = derived_fixture("derived-refresh", r#"prop("Notes") + "!""#);
    let row = ids(&d.add(json!([{"title":"Before","text":"A"}])))[0].clone();
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    derived_raw_cell(&d, &row, "text", json!("A\0"));
    let before = external_documents(&d.w);
    let result = d.w.call(
        d.owner(),
        "databases:rowsUpdate",
        json!({"databaseId":d.db,
        "edits":[{"rowId":row,"values":{"title":"Earlier staged edit"}}]}),
    );
    if result.is_ok() {
        assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["calc"], "A!");
        panic!("baseline rowsUpdate/refresh_computed/store_rows committed A! and the earlier edit");
    }
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(external_documents(&d.w), before, "edit, cell history, computed errors/values and ops roll back");
}

// TS databaseComputed.test.ts typed formula materialisation/conversion controls, plus storedJson's
// fresh output boundary (runtime.ts:100). The expression itself contains ASCII backslash-u0000.
#[test]
fn derived_persistence_fresh_escaped_output_keeps_read_answers_and_cleans_on_writes() {
    let expression = r#"prop("Notes") + "\u0000!""#;
    assert!(!expression.contains('\0'));
    let d = derived_fixture("derived-fresh", expression);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    derived_raw_cell(&d, &row, "unused", json!("unread\0"));
    assert_eq!(d.row(&row)["values"]["calc"], "A\0!");
    let view = d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["calc"], "A!");
    d.update(json!([{"rowId":row,"values":{"text":"B"}}]));
    assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["calc"], "B!");
    assert_eq!(d.row(&row)["values"]["calc"], "B\0!");
    // Match the existing TS lifecycle: remove the stored reference before changing its type.
    d.call("databases:saveView", json!({"viewId":view,"name":"Stored computation","type":"table","config":{}}));
    d.call(
        "databases:convertProperty",
        json!({"property":{"id":"calc","name":"Computed","type":"text"},"batchId":"fresh-output"}),
    );
    assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["calc"], "B!");
    assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["unused"], "unread\0");
    assert!(d
        .history(&row)
        .iter()
        .any(|h| h["batchId"] == "fresh-output" && h["before"] == "B!" && h["after"] == "B!"));
}

#[test]
fn derived_persistence_lazy_unvisited_and_unstored_computations_do_not_freeze_other_values() {
    let d = derived_fixture("derived-lazy", r#"if(false, prop("Notes"), "fresh\u0000!")"#);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    // Another computed property is evaluated for display but neither stored nor read by calc.
    let mut db = d.stored(Table::Databases, &json!(d.db));
    db["properties"].as_array_mut().unwrap().push(derived_formula("other", "Other", r#"prop("Notes") + "?""#, "text"));
    external_raw(&d.w, Table::Databases, &d.db, db);
    derived_raw_cell(&d, &row, "text", json!("A\0"));
    assert_eq!(d.row(&row)["values"]["other"], "A\0?");
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["calc"], "fresh!");
    assert!(d.stored(Table::DatabaseRows, &row)["values"].get("other").is_none());
    d.call(
        "databases:convertProperty",
        json!({"property":{"id":"calc","name":"Computed","type":"text"},"batchId":"lazy-output"}),
    );
    assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["text"], "A\0");
}

#[test]
fn derived_persistence_selected_lazy_branch_refuses_legacy_input() {
    let d = derived_fixture("derived-selected", r#"if(true, prop("Notes"), "fresh\u0000!") + "!""#);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    derived_raw_cell(&d, &row, "text", json!("A\0"));
    let before = external_documents(&d.w);
    let result = d.w.call(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert!(
        result.is_err(),
        "selected dependency was cleaned to {:?}",
        d.stored(Table::DatabaseRows, &row)["values"]["calc"]
    );
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(external_documents(&d.w), before);
}

#[test]
fn derived_persistence_transitive_dependency_cannot_reuse_unchecked_read_cache() {
    let d = derived_fixture("derived-transitive", r#""placeholder""#);
    // Install both valid dependencies together; Middle is displayed before calc, warming the read cache.
    let mut db = d.stored(Table::Databases, &json!(d.db));
    db["properties"][3] = derived_formula("calc", "Computed", r#"prop("Middle") + "!""#, "text");
    db["properties"]
        .as_array_mut()
        .unwrap()
        .insert(3, derived_formula("middle", "Middle", r#"prop("Notes") + "?""#, "text"));
    external_raw(&d.w, Table::Databases, &d.db, db);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    derived_raw_cell(&d, &row, "text", json!("A\0"));
    assert_eq!(d.row(&row)["values"]["calc"], "A\0?!");
    let before = external_documents(&d.w);
    let result = d.w.call(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert!(
        result.is_err(),
        "read-evaluated Middle laundered the stored calc to {:?}",
        d.stored(Table::DatabaseRows, &row)["values"]["calc"]
    );
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(external_documents(&d.w), before);
    derived_raw_cell(&d, &row, "text", json!("A"));
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert_eq!(d.stored(Table::DatabaseRows, &row)["values"]["calc"], "A?!");
}

fn derived_related_case(option: bool, rollup: bool) {
    let w = World::new("derived-related");
    let input = if option {
        json!({"id":"input","name":"Input","type":"select","settings":{"options":[{"id":"x","name":"A","color":"blue"}]}})
    } else {
        json!({"id":"input","name":"Input","type":"text"})
    };
    let middle = if rollup { r#"length(prop("Input"))"# } else { r#"prop("Input") + "?""# };
    let target = create(
        &w,
        "Inputs",
        json!([
            {"id":"title","name":"Name","type":"title"}, input,
            derived_formula("middle", "Middle", middle, if rollup {"number"} else {"text"}),
        ]),
    );
    let linked = ids(&at(
        &w,
        &target,
        "databases:rowsAdd",
        json!({"rows":[{"title":"Input","input":if option {"x"} else {"A"}}]}),
    ))[0]
        .clone();
    let output = if rollup {
        json!({"id":"calc","name":"Computed","type":"rollup","settings":{"rollup":{"relationId":"rel","propertyId":"middle","operation":"sum"}}})
    } else {
        derived_formula("calc", "Computed", r#"format(prop("Links").prop("Middle")) + "!""#, "text")
    };
    let db = create(
        &w,
        "Outputs",
        json!([
            {"id":"title","name":"Name","type":"title"},
            {"id":"rel","name":"Links","type":"relation","settings":{"relation":{"databaseId":target}}},output,
        ]),
    );
    let d = Db { w, db };
    let row = ids(&d.add(json!([{"title":"Output","rel":[linked]}])))[0].clone();
    let valid = if rollup { json!(1) } else { json!("A?!") };
    assert_eq!(d.row(&row)["values"]["calc"], valid);
    if option {
        let mut old = d.stored(Table::Databases, &json!(target));
        old["properties"][1]["settings"]["options"][0]["name"] = json!("A\0");
        external_raw(&d.w, Table::Databases, &target, old);
    } else {
        let mut old = d.stored(Table::DatabaseRows, &linked);
        old["values"]["input"] = json!("A\0");
        external_raw(&d.w, Table::DatabaseRows, linked.as_str().unwrap(), old);
    }
    assert_eq!(d.row(&row)["values"]["calc"], if rollup { json!(2) } else { json!("A\0?!") });
    let before = external_documents(&d.w);
    let result = d.w.call(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert!(
        result.is_err(),
        "baseline related intermediate (option={option}, rollup={rollup}) persisted {:?}",
        stored_values(&d.w, &row)["calc"]
    );
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(external_documents(&d.w), before);
    if option {
        let mut old = d.stored(Table::Databases, &json!(target));
        old["properties"][1]["settings"]["options"][0]["name"] = json!("A");
        external_raw(&d.w, Table::Databases, &target, old);
    } else {
        let mut old = d.stored(Table::DatabaseRows, &linked);
        old["values"]["input"] = json!("A");
        external_raw(&d.w, Table::DatabaseRows, linked.as_str().unwrap(), old);
    }
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert_eq!(stored_values(&d.w, &row)["calc"], valid);
}

#[test]
fn derived_persistence_related_intermediate_refuses_legacy_text() {
    derived_related_case(false, false);
}

#[test]
fn derived_persistence_related_intermediate_refuses_consumed_option_metadata() {
    derived_related_case(true, false);
}

#[test]
fn derived_persistence_rollup_through_intermediate_refuses_legacy_dependency() {
    derived_related_case(false, true);
}

#[test]
fn derived_persistence_raw_formula_metadata_is_borrowed_but_escaped_literal_is_fresh() {
    let d = derived_fixture("derived-config", r#""A\u0000!""#);
    let row = ids(&d.add(json!([{"title":"Row"}])))[0].clone();
    let mut old = d.stored(Table::Databases, &json!(d.db));
    old["properties"][3]["settings"]["formula"]["expression"] = json!("\"A\0!\"");
    external_raw(&d.w, Table::Databases, &d.db, old);
    assert_eq!(d.row(&row)["values"]["calc"], "A\0!");
    let before = external_documents(&d.w);
    let result = d.w.call(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert!(result.is_err(), "baseline borrowed raw expression persisted {:?}", stored_values(&d.w, &row)["calc"]);
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(external_documents(&d.w), before);
}

#[test]
fn derived_persistence_clock_refresh_refuses_and_rolls_back_the_handler_transaction() {
    let d = derived_fixture("derived-clock", r#"if(empty(now()), "", prop("Notes") + "!")"#);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    derived_raw_cell(&d, &row, "text", json!("A\0"));
    let at = d.stored(Table::Databases, &json!(d.db))["timeRefreshAt"].clone();
    assert!(at.is_number());
    let before = external_documents(&d.w);
    let result = d.w.app.store.write(|tx| {
        tx.patch(Table::DatabaseRows, row.as_str().unwrap(), fields(json!({"order":77})))?;
        refresh_time_formulas(&d.w.app, tx, json!({"databaseId":d.db,"at":at})).map_err(anyhow::Error::from)
    });
    if result.is_ok() {
        assert_eq!(stored_values(&d.w, &row)["calc"], "A!");
        panic!("baseline clock handler/store_computed_rows/store_rows persisted A! and rescheduled");
    }
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(external_documents(&d.w), before, "handler writes, clock schedule, values and ops roll back");
}

#[test]
fn derived_persistence_fresh_intermediate_output_is_not_mistaken_for_borrowed_data() {
    let d = derived_fixture("derived-fresh-middle", r#""placeholder""#);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    let mut db = d.stored(Table::Databases, &json!(d.db));
    db["properties"][3] = derived_formula("calc", "Computed", r#"prop("Middle") + "!""#, "text");
    db["properties"].as_array_mut().unwrap().insert(3, derived_formula("middle", "Middle", r#""A\u0000?""#, "text"));
    external_raw(&d.w, Table::Databases, &d.db, db);
    derived_raw_cell(&d, &row, "text", json!("unread\0"));
    assert_eq!(d.row(&row)["values"]["calc"], "A\0?!");
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert_eq!(stored_values(&d.w, &row)["calc"], "A?!");
    assert_eq!(d.row(&row)["values"]["calc"], "A\0?!");
}

#[test]
fn derived_persistence_normal_formula_errors_still_materialize_null_without_visiting_later_inputs() {
    let d = derived_fixture("derived-error", r#"if(1 / 0 > 0, prop("Notes"), "")"#);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    derived_raw_cell(&d, &row, "text", json!("unvisited\0"));
    let read = d.row(&row);
    assert!(read["values"]["calc"].is_null());
    assert!(read["computedErrors"]["calc"].as_str().unwrap().contains("not finite"));
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    let stored = d.stored(Table::DatabaseRows, &row);
    assert!(stored["values"]["calc"].is_null());
    assert_eq!(stored["computedErrors"]["calc"], read["computedErrors"]["calc"]);
    assert_eq!(stored["values"]["text"], "unvisited\0");
}

#[test]
fn derived_persistence_representable_related_sql_failure_is_fatal_and_atomic() {
    let w = World::new("derived-sql");
    let target = amounts_db(&w, "Inputs");
    let linked = ids(&at(&w, &target, "databases:rowsAdd", json!({"rows":[{"title":"Input","amount":3}]})))[0].clone();
    let db = create(
        &w,
        "Outputs",
        json!([
            {"id":"title","name":"Name","type":"title"},
            {"id":"rel","name":"Links","type":"relation","settings":{"relation":{"databaseId":target}}},
            derived_formula("calc", "Computed", r#"sum(prop("Links").prop("Amount"))"#, "number"),
        ]),
    );
    let d = Db { w, db };
    let row = ids(&d.add(json!([{"title":"Output","rel":[linked]}])))[0].clone();
    let original = d.stored(Table::DatabaseRows, &row);
    let mut database = d.stored(Table::Databases, &json!(d.db));
    database["storedComputed"] = json!(["calc"]);
    let before = external_documents(&d.w);
    let result = d.w.app.store.write(|tx| {
        crate::scheduler::run_after(tx, 60_000.0, "databases:refreshTimeFormulas", json!({"databaseId":d.db,"at":1}))?;
        // Test-only transactional fault: preload ignores it, actual related evaluation must propagate it.
        tx.conn().execute_batch("drop table databaseRows")?;
        store_computed_rows(tx, &database, &[original]).map_err(anyhow::Error::from)
    });
    let error = result.unwrap_err();
    assert!(format!("{error:#}").contains("no such table"), "{error:#}");
    assert_eq!(external_documents(&d.w), before, "SQL schema fault injection, earlier job and ops all roll back");
}

#[test]
fn derived_persistence_runtime_cycles_and_depth_limits_remain_cell_errors() {
    for cycle in [true, false] {
        let d = derived_fixture("derived-runtime-errors", r#""placeholder""#);
        let row = ids(&d.add(json!([{"title":"Row"}])))[0].clone();
        let mut db = d.stored(Table::Databases, &json!(d.db));
        db["properties"][3] = derived_formula(
            "calc",
            "Computed",
            if cycle { r#"prop("Computed")"# } else { r#"prop("Depth 0")"# },
            "text",
        );
        if !cycle {
            for i in 0..26 {
                let expression = if i == 25 { r#""end""#.to_owned() } else { format!("prop(\"Depth {}\")", i + 1) };
                db["properties"].as_array_mut().unwrap().push(derived_formula(
                    &format!("depth{i}"),
                    &format!("Depth {i}"),
                    &expression,
                    "text",
                ));
            }
        }
        external_raw(&d.w, Table::Databases, &d.db, db);
        let read = d.row(&row);
        let expected = if cycle { "Circular computed dependency" } else { "Computed dependency limit reached" };
        assert!(read["values"]["calc"].is_null());
        assert_eq!(read["computedErrors"]["calc"], expected);
        d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
        let stored = d.stored(Table::DatabaseRows, &row);
        assert!(stored["values"]["calc"].is_null());
        assert_eq!(stored["computedErrors"]["calc"], expected);
    }
}

#[test]
fn derived_persistence_related_fresh_escaped_output_keeps_unread_legacy_fields() {
    let w = World::new("derived-related-fresh");
    let target = create(
        &w,
        "Inputs",
        json!([
            {"id":"title","name":"Name","type":"title"},
            {"id":"text","name":"Notes","type":"text"},
            derived_formula("middle", "Middle", r#""A\u0000?""#, "text"),
        ]),
    );
    let linked = ids(&at(&w, &target, "databases:rowsAdd", json!({"rows":[{"title":"Input","text":"A"}]})))[0].clone();
    let db = create(
        &w,
        "Outputs",
        json!([
            {"id":"title","name":"Name","type":"title"},
            {"id":"rel","name":"Links","type":"relation","settings":{"relation":{"databaseId":target}}},
            derived_formula("calc", "Computed", r#"format(prop("Links").prop("Middle")) + "!""#, "text"),
        ]),
    );
    let d = Db { w, db };
    let row = ids(&d.add(json!([{"title":"Output","rel":[linked]}])))[0].clone();
    let mut old = d.stored(Table::DatabaseRows, &linked);
    old["values"]["text"] = json!("unread\0");
    external_raw(&d.w, Table::DatabaseRows, linked.as_str().unwrap(), old);
    assert_eq!(d.row(&row)["values"]["calc"], "A\0?!");
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert_eq!(stored_values(&d.w, &row)["calc"], "A?!");
    assert_eq!(d.row(&row)["values"]["calc"], "A\0?!");
    assert_eq!(stored_values(&d.w, &linked)["text"], "unread\0");
}

#[test]
fn derived_persistence_binding_keys_are_checked_only_when_consumed() {
    let d = derived_fixture("derived-binding", r#""placeholder""#);
    let row = ids(&d.add(json!([{"title":"Row","text":"A"}])))[0].clone();
    let mut db = d.stored(Table::Databases, &json!(d.db));
    db["properties"][3]["settings"]["formula"] =
        json!({"expression":r#"prop("\u0000") + "!""#,"resultType":"text","bindings":{"\0":"text"}});
    external_raw(&d.w, Table::Databases, &d.db, db.clone());
    assert_eq!(d.row(&row)["values"]["calc"], "A!");
    let before = external_documents(&d.w);
    let result = d.w.call(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(external_documents(&d.w), before);
    db["properties"][3]["settings"]["formula"]["expression"] = json!(r#"if(false, prop("\u0000"), "fresh\u0000!")"#);
    // Put an unrequested, unsafe computation before calc to exercise provenance isolation between roots.
    db["properties"]
        .as_array_mut()
        .unwrap()
        .insert(3, derived_formula("other", "Other", r#"prop("Notes") + "?""#, "text"));
    external_raw(&d.w, Table::Databases, &d.db, db);
    derived_raw_cell(&d, &row, "text", json!("unread\0"));
    d.w.ok(d.owner(), "databases:saveView", derived_view(&d, "calc"));
    assert_eq!(stored_values(&d.w, &row)["calc"], "fresh!");
}
