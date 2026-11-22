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

// TS: hub/convex/databases.test.ts:35
#[test]
fn an_unchanged_property_save_records_no_batch_and_the_rename_remains_reversible() {
    let d = fixture("undo-rename");
    let row_id = &ids(&d.add(json!([{ "title": "Before", "text": "Already set" }])))[0];
    let rename = d.update(json!([{ "rowId": row_id, "values": { "title": "After" } }]));
    let unchanged = d.update(json!([{ "rowId": row_id, "values": { "text": "Already set" } }]));
    assert_eq!(rename["changed"], true);
    assert_eq!(unchanged["changed"], false);
    assert_eq!(d.undo(&rename["batchId"], "undo-rename")["restored"], 1);
    assert_eq!(d.row(row_id)["values"]["title"], "Before");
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

// DatabasePage and its nested ImportExport mount these reads together. The missing latest
// handler used to fail the whole page even after databases:open had succeeded.
#[tokio::test]
async fn database_detail_startup_queries_resolve_with_imports() {
    let w = World::new("detail-startup");
    let db = w.ok(&w.owner, "databases:create", json!({ "workspaceId": w.ws, "name": "Untitled database" }));
    for populated in [false, true] {
        if populated {
            w.ok(&w.owner, "databases:rowsAdd", json!({ "databaseId": db, "rows": [{ "title": "Acme" }] }));
        }
        let paths = [
            ("databases:open", json!({ "databaseId": db })),
            ("databaseImports:latest", json!({ "databaseId": db })),
            ("members:list", json!({ "workspaceId": w.ws })),
            ("agents:archivedNames", json!({ "workspaceId": w.ws })),
            ("databaseTemplates:list", json!({ "databaseId": db })),
            ("databaseRelations:targets", json!({ "databaseId": db })),
            ("workspaces:get", json!({ "workspaceId": w.ws })),
        ];
        let calls: Vec<_> =
            paths.iter().map(|(path, args)| json!({ "kind": "query", "path": path, "args": args })).collect();
        let reply = crate::rpc::handle(w.app.clone(), json!({ "calls": calls })).await;
        for (i, (path, _)) in paths.iter().enumerate() {
            assert_eq!(reply["results"][i]["status"], "success", "{path}: {}", reply["results"][i]);
        }
        let open = &reply["results"][0]["value"];
        assert_eq!(open["initial"]["total"], usize::from(populated));
        assert_eq!(reply["results"][1]["value"], Value::Null);
        assert_eq!(titles(&open["initial"]), if populated { vec![json!("Acme")] } else { vec![] });
        let view = w.ok(&w.owner, "databases:view", json!({ "databaseId": db, "request": open["request"] }));
        assert_eq!(titles(&view), titles(&open["initial"]));
    }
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

// TS: hub/convex/databases.test.ts:382
#[test]
fn pasted_fractional_dates_use_postgres_rounded_milliseconds_in_a_view() {
    let d = fixture("fractional-date");
    d.properties(leads_with(json!([{ "id": "date", "name": "Date", "type": "date" }])));
    d.add(json!([
        { "title": "Pasted", "date": { "start": "2026-11-21T10:00:00.0009999Z" } },
        { "title": "Below carry", "date": { "start": "2026-11-21T10:00:00.0009994Z" } },
    ]));
    for (ms, title) in [("000", "Below carry"), ("001", "Pasted")] {
        let page = d.view(json!({"filters":{"op":"and","filters":[
            {"propertyId":"date","op":"equals","value":{"start":format!("2026-11-21T10:00:00.{ms}Z")}}
        ]}}));
        assert_eq!(titles(&page), [json!(title)]);
    }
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

// TS: hub/convex/databases.ts:490-515
#[test]
fn bulk_add_keeps_the_staged_creation_times_at_the_original_input_positions() {
    let w = World::new("bulk-created-time");
    let db = create(
        &w,
        "Leads",
        json!([
            {"id":"title","name":"Name","type":"title"},
            {"id":"made","name":"Created","type":"created_time"},
        ]),
    );
    let d = Db { w, db };
    let (_, before) = d.w.app.store.ops_since(0, 1000).unwrap();
    let added = d.call(
        "databases:rowsAdd",
        json!({
            "keyProperty":"title","rows":[{"title":"First"},{"title":"First"},{"title":"Third"}],
        }),
    );
    let ids = ids(&added);
    assert_eq!(ids[0], ids[1]);
    assert_ne!(ids[0], ids[2]);
    let page = d.view(json!({}));
    let rows = page["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    let staged = rows[0]["editedAt"].as_f64().unwrap();
    let log = d.w.app.store.ops_since(before, 1000).unwrap().0;
    for (row, position) in rows.iter().zip([0.0, 2.0]) {
        let expected = staged + position / 1000.0;
        assert_eq!(row["_creationTime"].as_f64(), Some(expected));
        assert_eq!(row["values"]["made"].as_f64(), Some(expected));
        let creation = log.iter().find(|op| op.field == "_creationTime" && row["_id"] == op.id).unwrap();
        assert_eq!(creation.value.as_ref().and_then(Value::as_f64), Some(expected));
    }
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
    assert!(row["values"].get("company").is_none());
    let view = w.ok(
        &guest,
        "databases:view",
        json!({"databaseId": l.d.db, "request":{"sorts":[{"propertyId":"company","direction":"asc"}]}}),
    );
    assert_eq!(view["rows"][0]["relations"]["company"], row["relations"]["company"]);
    let history = w.ok(&guest, "databases:history", json!({"databaseId":l.d.db,"rowId":source}));
    let archive = w.ok(&guest, "databaseExport:archivePage", json!({"databaseId":l.d.db}));
    for id in &l.targets {
        let id = id.as_str().unwrap();
        assert!(!view.to_string().contains(id));
        assert!(!history.to_string().contains(id));
        assert!(!archive.to_string().contains(id));
    }
    let db = w.ok(&guest, "databases:get", json!({"databaseId":l.d.db}));
    let company = db["database"]["properties"].as_array().unwrap().iter().find(|p| p["id"] == "company").unwrap();
    assert_eq!(company["name"], "Restricted relation");
    assert_eq!(l.d.row(&source)["values"]["company"], json!(l.targets));
    w.refused(&guest, "databaseRelations:pick", json!({ "databaseId": l.b }));
    l.d.refused("databases:rowsAdd", json!({ "rows": [{ "title": "Invalid", "company": [source] }] }));
    let paired = l.paired();
    w.patch(Table::Databases, &l.b, json!({ "projectId": null, "folderId": null }));
    w.patch(Table::Databases, &l.d.db, json!({ "projectId": project, "folderId": folder }));
    let reciprocal = w.ok(&guest, "databases:get", json!({"databaseId":l.b}));
    let property = reciprocal["database"]["properties"].as_array().unwrap().iter().find(|p| p["id"] == paired).unwrap();
    assert_eq!(property["name"], "Restricted relation");
    let paired_row = w.ok(&guest, "databases:row", json!({"databaseId":l.b,"rowId":l.targets[0]}));
    assert_eq!(paired_row["relations"][paired], json!({"rows":[],"hidden":1,"available":false}));
    assert!(!paired_row.to_string().contains(source.as_str().unwrap()));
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
fn computed_filters_wait_for_their_related_database_only() {
    let w = World::new("dirty-computed-dependencies");
    let target = amounts_db(&w, "Inputs");
    let unrelated = amounts_db(&w, "Unrelated");
    let db = create(
        &w,
        "Output",
        json!([
            {"id":"title","name":"Name","type":"title"},
            {"id":"rel","name":"Inputs","type":"relation","settings":{"relation":{"databaseId":target}}},
            {"id":"total","name":"Total","type":"rollup","settings":{"rollup":{
                "relationId":"rel","propertyId":"amount","operation":"sum"}}}
        ]),
    );
    at(
        &w,
        &db,
        "databases:saveView",
        json!({
            "name":"Sorted","type":"table","config":{"sorts":[{"propertyId":"total","direction":"asc"}]}
        }),
    );
    w.app
        .store
        .write(|tx| {
            tx.enable_sync_capture_v2([9; 32])?;
            tx.conn().execute(
                "insert into sync_dirty_v2 (tbl,id) values (?1,?2)",
                (Table::Databases.number(), &unrelated),
            )?;
            Ok(())
        })
        .unwrap();
    let query = json!({"databaseId":db,"request":{"filters":{"propertyId":"total","op":"gt","value":0}}});
    w.ok(&w.owner, "databases:view", query.clone());

    w.app
        .store
        .write(|tx| {
            tx.conn().execute("update sync_dirty_v2 set id=?1 where id=?2", (&target, &unrelated))?;
            Ok(())
        })
        .unwrap();
    let error = w.call(&w.owner, "databases:view", query).unwrap_err();
    assert_eq!(error.to_result()["errorData"]["code"], "conflict");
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
/// databases. TS: hub/convex/lib/purge.ts:366 (the databases' part of the map)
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

#[test]
fn shared_profile_changes_view_visibility_through_separate_row_incarnations() {
    let w = World::new("view-publication");
    w.app.store.write(|tx| tx.enable_sync_capture_v2([9; 32])).unwrap();
    let db = create(&w, "Leads", leads());
    let f = Db { w, db };
    let save = |id: Option<&Value>, visibility| {
        let mut args = json!({"name":"My leads","type":"table","config":{},"visibility":visibility});
        if let Some(id) = id {
            args["viewId"] = id.clone();
        }
        f.call("databases:saveView", args)
    };
    let personal = save(None, "personal");
    let shared = save(Some(&personal), "shared");
    let me = f.me();
    f.w.app
        .store
        .read(|r| {
            let old = referenced_view(r, &f.db, personal.as_str().unwrap(), &me)?.unwrap();
            assert_eq!(old["_id"], shared);
            assert!(old.get(VIEW_ALIASES).is_none());
            Ok(())
        })
        .unwrap();
    let (editor, editor_id) = f.w.join("editor");
    let withdrawn = f.w.ok(
        &editor,
        "databases:saveView",
        json!({
            "databaseId":f.db, "viewId":shared, "name":"My leads", "type":"table", "config":{}, "visibility":"personal"
        }),
    );
    assert_ne!(personal, shared);
    assert_ne!(shared, withdrawn);
    f.w.app
        .store
        .read(|r| {
            assert!(r.get(Table::DatabaseViews, personal.as_str().unwrap())?.is_none());
            assert!(r.get(Table::DatabaseViews, shared.as_str().unwrap())?.is_none());
            let row = r.get(Table::DatabaseViews, withdrawn.as_str().unwrap())?.unwrap();
            assert_eq!(row["name"], "My leads");
            assert_eq!(row["visibility"], "personal");
            assert_eq!(row["createdBy"], editor_id);
            let editor = r.get(Table::Members, &editor_id)?.unwrap();
            for old in [&personal, &shared] {
                assert_eq!(referenced_view(r, &f.db, old.as_str().unwrap(), &editor)?.unwrap()["_id"], withdrawn);
                assert!(referenced_view(r, &f.db, old.as_str().unwrap(), &me)?.is_none());
            }
            Ok(())
        })
        .unwrap();
}

fn relation_folder(l: &Linked) -> Value {
    let w = &l.d.w;
    let project = w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"Private"}));
    let folder = w.ok(&w.owner, "folders:create", json!({"projectId":project,"name":"Hidden"}));
    w.patch(Table::Databases, &l.b, json!({"projectId":project,"folderId":folder}));
    folder
}

fn restrict_folder(w: &World, folder: &Value) {
    w.ok(&w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
}

// TS: hub/convex/databaseRelations.test.ts:210 open, linked open and the picker project saved relation filters
#[test]
fn restricted_relation_open_projects_the_schema_filters_and_request() {
    let l = linked("relation-open", false);
    let w = &l.d.w;
    let (guest, _) = w.join("guest");
    let folder = relation_folder(&l);
    let row = ids(&l.d.add(json!([{"title":"Lead","company":[l.targets[0]]}])))[0].clone();
    let view = l.d.call("databases:get", json!({}))["views"][0]["_id"].clone();
    let doc = w.ok(&w.owner, "docs:create", json!({"workspaceId":w.ws,"title":"Linked"}));
    let config = json!({"filters":{"propertyId":"company","op":"contains","value":l.targets[0]}});
    l.d.call("databases:saveView", json!({"viewId":view,"name":"Table","type":"table","config":config}));
    restrict_folder(w, &folder);
    let opened = w.ok(&guest, "databases:open", json!({"databaseId":l.d.db}));
    let linked =
        w.ok(&guest, "databaseLinked:open", json!({"docId":doc,"databaseId":l.d.db,"viewId":view,"config":config}));
    let picker = w.ok(&guest, "databaseLinked:picker", json!({"workspaceId":w.ws}));
    let picked = picker.as_array().unwrap().iter().find(|p| p["database"]["_id"] == l.d.db).unwrap();
    for answer in [&opened, &linked, picked] {
        let json = answer.to_string();
        for secret in [l.b.as_str(), l.targets[0].as_str().unwrap(), "Company"] {
            assert!(!json.contains(secret), "{json}");
        }
        assert_eq!(answer["database"]["properties"][1]["name"], "Restricted relation");
    }
    assert_eq!(opened["initial"]["rows"][0]["_id"], row);
    assert_eq!(linked["initial"]["rows"][0]["_id"], row);
    assert_eq!(l.d.call("databases:open", json!({}))["views"][0]["config"]["filters"], config["filters"]);
}

// TS: hub/convex/databaseRelations.test.ts:230 computed dependencies cannot disclose a private relation
#[test]
fn restricted_relation_is_redacted_from_computed_rows_and_schemas() {
    let l = linked("relation-computed", false);
    let w = &l.d.w;
    let (guest, _) = w.join("guest");
    let folder = relation_folder(&l);
    let row = ids(&l.d.add(json!([{"title":"Lead","company":[l.targets[0]]}])))[0].clone();
    let mut props = l.d.call("databases:get", json!({}))["database"]["properties"].clone();
    props.as_array_mut().unwrap().push(json!({"id":"formatted","name":"Formatted","type":"formula",
        "settings":{"formula":{"expression":"format(prop(\"Company\"))","resultType":"text"}}}));
    l.d.properties(props);
    let target = l.targets[0].as_str().unwrap();
    assert!(l.d.row(&row)["values"]["formatted"].as_str().unwrap().contains(target));
    restrict_folder(w, &folder);
    let single = w.ok(&guest, "databases:row", json!({"databaseId":l.d.db,"rowId":row}));
    let view = w.ok(&guest, "databases:view", json!({"databaseId":l.d.db,"request":{}}));
    let changed = w.ok(&guest, "databases:changedRows", json!({"databaseId":l.d.db,"rowIds":[row],"request":{}}));
    for result in [&single, &view["rows"][0], &changed["rows"][0]] {
        assert!(result["values"].get("company").is_none());
        assert_eq!(result["values"].get("formatted"), Some(&Value::Null));
        assert!(!result.to_string().contains(target));
    }
    for path in ["databases:get", "databaseExport:archivePage"] {
        assert!(!w.ok(&guest, path, json!({"databaseId":l.d.db})).to_string().contains("Company"));
    }
    let doc = w.ok(&w.owner, "docs:create", json!({"workspaceId":w.ws,"title":"Linked"}));
    let view = l.d.call("databases:get", json!({}))["views"][0]["_id"].clone();
    assert_eq!(
        w.refused(
            &guest,
            "databaseLinked:open",
            json!({"docId":doc,"databaseId":l.d.db,"viewId":view,
        "config":{"sorts":[{"propertyId":"formatted","direction":"asc"}]}})
        ),
        "Computed filter uses a restricted database"
    );
}

// TS: hub/convex/databaseRelations.test.ts:260 realtime recovers on access changes
#[test]
fn restricted_relation_realtime_dependencies_and_notices_hide_row_ids() {
    let l = linked("relation-notices", false);
    let w = &l.d.w;
    let (guest, _) = w.join("guest");
    let folder = relation_folder(&l);
    let row = ids(&l.d.add(json!([{"title":"Lead","company":[l.targets[0]]}])))[0].clone();
    let read = || {
        let ctx = Ctx::new(&w.app, &guest);
        w.app
            .store
            .read_tracked(|r| {
                super::row(&ctx, r, json!({"databaseId":l.d.db,"rowId":row}))?;
                Ok(())
            })
            .unwrap()
            .1
    };
    let scope = format!("id:{}", l.b);
    assert!(read().0.contains_key(&scope));
    restrict_folder(w, &folder);
    assert!(!read().0.contains_key(&scope));
    assert!(read().0[&format!("ws:{}", w.ws)].contains("databaseAccess"));
    let (_, writes) = w
        .app
        .store
        .write_tracked(|tx| {
            rows_update(
                &Ctx::new(&w.app, &w.owner),
                tx,
                json!({"databaseId":l.b,
            "edits":[{"rowId":l.targets[0],"values":{"title":"Changed"}}]}),
            )
            .map_err(Into::into)
        })
        .unwrap();
    assert!(writes.0[&scope].contains("databaseRows"));
    let notices = w.app.store.read(|r| w.app.topics.deps(r, &writes, None)).unwrap();
    assert!(!json!(notices).to_string().contains(l.targets[0].as_str().unwrap()));
    let mut receipt = krnl_store::Scopes::default();
    receipt.add(scope.clone(), format!("databaseRow:{}", l.targets[0].as_str().unwrap()));
    let notices = w.app.store.read(|r| w.app.topics.deps(r, &receipt, None)).unwrap();
    assert_eq!(notices[0]["tables"], json!(["databaseRows"]));
}

// TS: hub/convex/databaseRelations.test.ts:283 history checks removed relations using their original target
#[test]
fn restricted_relation_history_checks_original_and_legacy_targets_after_removal() {
    let l = linked("relation-history", false);
    let w = &l.d.w;
    let (guest, _) = w.join("guest");
    let folder = relation_folder(&l);
    let row = ids(&l.d.add(json!([{"title":"Lead","company":[l.targets[0]]}])))[0].clone();
    let edit = l.d.update(json!([{"rowId":row,"values":{"company":l.targets}}]));
    l.d.properties(json!([{"id":"title","name":"Name","type":"title"}]));
    restrict_folder(w, &folder);
    let history = |who: &Identity| {
        let h = w.ok(who, "databases:history", json!({"databaseId":l.d.db,"rowId":row}));
        h["page"].as_array().unwrap().iter().find(|c| c["batchId"] == edit["batchId"]).unwrap().clone()
    };
    let owner_history = history(&w.owner);
    assert_eq!(owner_history["after"], json!(l.targets));
    assert!(history(&guest)["after"].is_null());
    w.patch(Table::DatabaseChanges, owner_history["_id"].as_str().unwrap(), json!({"relationDatabaseId":null}));
    assert_eq!(history(&w.owner)["after"], json!(l.targets));
    assert!(history(&guest)["after"].is_null());
    w.app.store.write(|tx| tx.delete(Table::DatabaseRows, l.targets[1].as_str().unwrap()).map(|_| ())).unwrap();
    assert!(history(&w.owner)["after"].is_null());
}

// TS: hub/convex/databaseRelations.test.ts:301 browser edits keep a restricted public form default
#[test]
fn restricted_relation_form_edit_keeps_the_default_and_agent_reply_hides_it() {
    let l = linked("relation-form", false);
    let w = &l.d.w;
    let (guest, guest_id) = w.join("guest");
    let folder = relation_folder(&l);
    let fields = json!([{"propertyId":"title","label":"Name","help":"","required":true}]);
    let form = l.d.call(
        "databaseForms:save",
        json!({"name":"Form","fields":fields,"defaults":{"company":[l.targets[0]]},"thankYou":"Thanks"}),
    );
    l.d.call("databaseForms:publish", json!({"formId":form,"enabled":true}));
    let token = l.d.call("databaseForms:list", json!({}))[0]["token"].as_str().unwrap().to_owned();
    restrict_folder(w, &folder);
    let visible = w.ok(&guest, "databaseForms:list", json!({"databaseId":l.d.db}));
    assert_eq!(visible[0]["defaults"], json!({}));
    let ctx = Ctx::new(&w.app, &guest);
    let result = w
        .app
        .store
        .write(|tx| {
            let member = tx.get(Table::Members, &guest_id)?.unwrap();
            super::super::database_agent::database_action(
                &ctx,
                tx,
                Some(tx),
                &member,
                "db_form_save",
                json!({"database":l.d.db,"form":form,"name":"Renamed"}).as_object().unwrap(),
            )
            .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(result["defaults"], json!({}));
    w.ok(
        &guest,
        "databaseForms:save",
        json!({"databaseId":l.d.db,"formId":form,"name":"Renamed",
        "fields":fields,"defaults":visible[0]["defaults"],"thankYou":"Updated"}),
    );
    assert_eq!(l.d.call("databaseForms:list", json!({}))[0]["defaults"], json!({"company":[l.targets[0]]}));
    w.app
        .store
        .write(|tx| {
            super::super::database_forms::submit(
                &Ctx::new(&w.app, &w.owner),
                tx,
                super::super::database_forms::FormLink { token: &token, workspace: None },
                &json!({"title":"Submission"}),
                now_ms(),
            )
            .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(l.d.view(json!({}))["rows"][0]["values"]["company"], json!([l.targets[0]]));
}
