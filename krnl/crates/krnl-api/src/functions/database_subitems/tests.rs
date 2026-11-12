//! Answer tests from the sub-item suites. Backend client caching and UI flattening are outside this module.
use super::*;
use crate::functions::database_shared::{compare_keys, row_keys};
use crate::functions::world::{person, World};

struct Fixture {
    w: World,
    db: String,
}

impl Fixture {
    fn new(name: &str, properties: Value) -> Self {
        let w = World::new(name);
        let db = w.ok(&w.owner, "databases:create", json!({"workspaceId":w.ws,"name":name,"properties":properties}));
        Self { w, db: db.as_str().unwrap().into() }
    }
    fn simple(name: &str) -> Self {
        Self::new(name, json!([{"id":"title","name":"Name","type":"title"}]))
    }
    fn ui(&self, path: &str, more: Value) -> Value {
        let mut a = fields(more);
        a.insert("databaseId".into(), json!(self.db));
        self.w.ok(&self.w.owner, path, Value::Object(a))
    }
    fn add(&self, rows: Value) -> Value {
        self.ui("databases:rowsAdd", json!({"rows":rows}))
    }
    fn parent(&self, row: &Value, parent: &Value) -> Value {
        self.ui("databaseSubitems:setParent", json!({"rowId":row,"parentId":parent}))
    }
    fn row(&self, id: &Value) -> Value {
        self.ui("databases:row", json!({"rowId":id}))
    }
    fn view(&self, request: Value) -> Value {
        self.ui("databases:view", json!({"request":request}))
    }
    fn count(&self) -> f64 {
        self.ui("databases:get", json!({}))["database"]["rowCount"].as_f64().unwrap()
    }
    fn stored_state(&self) -> Value {
        self.w
            .app
            .store
            .read(|r| {
                let mut state = serde_json::Map::new();
                for table in [
                    Table::Databases,
                    Table::DatabaseRows,
                    Table::DatabaseChanges,
                    Table::Docs,
                    Table::DocUpdates,
                    Table::DocMedia,
                ] {
                    let rows = super::super::prosemirror::take_rows(
                        r.scan(table, &[], krnl_store::Order::Asc, None)?,
                        usize::MAX,
                    );
                    state.insert(table.name().into(), json!(rows));
                }
                Ok(Value::Object(state))
            })
            .unwrap()
    }
    fn refused(&self, path: &str, more: Value, code: &str, message: &str) {
        self.refused_as(&self.w.owner, path, more, code, message);
    }
    fn refused_as(&self, who: &crate::Identity, path: &str, more: Value, code: &str, message: &str) {
        let mut a = fields(more);
        a.insert("databaseId".into(), json!(self.db));
        match self.w.call(who, path, Value::Object(a)).unwrap_err() {
            AppError::App { code: c, message: m } => {
                assert_eq!(c, code);
                assert_eq!(m, message);
            }
            e => panic!("{e:?}"),
        }
    }
    fn edit(&self, edits: Value) -> Value {
        self.ui("databases:rowsUpdate", json!({"edits":edits}))
    }
}
fn row_ids(page: &Value) -> Vec<Value> {
    page["rows"].as_array().unwrap().iter().map(|r| r["_id"].clone()).collect()
}
fn matching_ids(page: &Value) -> Vec<Value> {
    page["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| !truthy(r.get("contextOnly")))
        .map(|r| r["_id"].clone())
        .collect()
}
fn sorted(rows: &[Value], request: &Value, all: &[Value]) -> Vec<Value> {
    let keys = |r: &Value| {
        let root = r
            .get("ancestors")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(|id| all.iter().find(|r| r.get("_id") == Some(id)))
            .unwrap_or(r);
        let mut r = r.clone();
        r["values"] = root["values"].clone();
        row_keys(&r, request)
    };
    let mut rows = rows.to_vec();
    rows.sort_by(|a, b| {
        compare_keys(keys(a).as_array().unwrap(), keys(b).as_array().unwrap(), request).partial_cmp(&0.0).unwrap()
    });
    rows.iter().map(|r| r["_id"].clone()).collect()
}
fn pages(f: &Fixture, request: &Value, count: usize, sum: f64) -> Vec<Value> {
    let mut request = request.clone();
    let mut actual = vec![];
    loop {
        let page = f.view(request.clone());
        assert_eq!(page["total"].as_u64().unwrap(), count as u64);
        assert_eq!(page["aggregates"]["score"].as_f64().unwrap(), sum);
        actual.extend(matching_ids(&page));
        assert!(actual.len() <= count);
        if !truthy(page.get("cursor")) {
            break;
        }
        request["cursor"] = page["cursor"].clone();
    }
    actual
}

// TS: hub/convex/databaseSubitems.test.ts:7 typed computed root sorts, relation filters, numeric paths and date ranges.
#[test]
fn nested_keyset_pages() {
    let f = Fixture::simple("nested-keys");
    let target = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Inputs"}));
    let inputs = f.w.ok(
        &f.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":target,"rows":[{"title":"First"},{"title":"Second"}]}),
    )["ids"]
        .clone();
    let props = json!([
        {"id":"title","name":"Name","type":"title"}, {"id":"amount","name":"Amount","type":"number"},
        {"id":"when","name":"When","type":"date"}, {"id":"end","name":"End","type":"date"},
        {"id":"rel","name":"Inputs","type":"relation","settings":{"relation":{"databaseId":target}}},
        {"id":"score","name":"Score","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\")","resultType":"number"}}},
        {"id":"label","name":"Label","type":"formula","settings":{"formula":{"expression":"prop(\"Name\")","resultType":"text"}}},
        {"id":"date","name":"Computed date","type":"formula","settings":{"formula":{"expression":"prop(\"When\")","resultType":"date"}}},
        {"id":"checked","name":"Checked","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") > 5","resultType":"checkbox"}}},
        {"id":"count","name":"Count","type":"rollup","settings":{"rollup":{"relationId":"rel","operation":"count"}}}
    ]);
    let db = f.w.ok(
        &f.w.owner,
        "databases:create",
        json!({"workspaceId":f.w.ws,"name":"Computed hierarchy","properties":props}),
    );
    let f = Fixture { w: f.w, db: db.as_str().unwrap().into() };
    let ids = f.add(json!([
        {"title":"éclair","amount":2,"when":{"start":"2026-10-02","end":"2026-10-31"},"end":{"start":"2026-11-05"},"rel":inputs},
        {"title":"Zebra","amount":10,"when":{"start":"2026-10-10"},"end":{"start":"2026-11-02"},"rel":[inputs[0]]},
        {"title":"Alpha","amount":10,"when":{"start":"2026-10-01"},"rel":inputs},
        {"title":"Missing","rel":[inputs[0]]},
        {"title":"Child high","amount":999,"when":{"start":"2026-12-01"},"rel":[inputs[0]]},
        {"title":"Child low","amount":-1,"when":{"start":"2026-01-01","end":"2026-10-05"},"end":{"start":"2026-11-01"},"rel":inputs}
    ]))["ids"].clone();
    let orders = [2, 10, 1, -2];
    f.edit(json!((0..4).map(|i| json!({"rowId":ids[i],"values":{},"order":orders[i]})).collect::<Vec<_>>()));
    f.parent(&ids[4], &ids[0]);
    f.parent(&ids[5], &ids[1]);
    let sorts = ["score", "label", "date", "checked", "count"].map(|p| json!({"propertyId":p,"direction":"asc"}));
    f.ui("databases:saveView", json!({"name":"Stored computed keys","type":"table","config":{"sorts":sorts}}));
    let rows = f.view(json!({}))["rows"].as_array().unwrap().clone();
    for property in ["score", "label", "date", "checked", "count", "rel"] {
        for direction in ["asc", "desc"] {
            let request = json!({"nested":true,"sorts":[{"propertyId":property,"direction":direction},{"propertyId":"rel","direction":"asc"}],"filters":{"propertyId":"rel","op":"contains","value":inputs[0]},"groupBy":"rel","totals":{"score":"sum"},"limit":1});
            assert_eq!(pages(&f, &request, 6, 1020.0), sorted(&rows, &request, &rows));
            for timeline in [false, true] {
                let (start, end) = if timeline { ("2026-11-01", "2026-11-30") } else { ("2026-10-01", "2026-10-31") };
                let mut ranged = request.clone();
                ranged["dateRange"] = json!({"propertyId":"when","start":start,"end":end});
                if timeline {
                    ranged["dateRange"]["endPropertyId"] = json!("end");
                }
                ranged["filters"] =
                    json!({"op":"and","filters":[request["filters"],{"propertyId":"score","op":"gte","value":-2}]});
                let matches: Vec<_> = rows
                    .iter()
                    .filter(|r| {
                        let Some(s) = r.pointer("/values/when/start").and_then(Value::as_str) else { return false };
                        let e = r
                            .pointer(if timeline { "/values/end/start" } else { "/values/when/end" })
                            .and_then(Value::as_str)
                            .unwrap_or(s);
                        s <= end && e >= start && r["values"]["score"].as_f64().is_some_and(|n| n >= -2.0)
                    })
                    .cloned()
                    .collect();
                let sum = matches.iter().map(|r| r["values"]["score"].as_f64().unwrap()).sum();
                assert_eq!(pages(&f, &ranged, matches.len(), sum), sorted(&matches, &ranged, &rows));
            }
        }
    }
}

// TS: hub/convex/databaseSubitems.test.ts:160 context, move, explicit archive choices and undo. UI collapse is omitted.
#[test]
fn nested_matching_move_archive() {
    let f = Fixture::new(
        "nested-move",
        json!([{"id":"title","name":"Name","type":"title"},{"id":"edited","name":"Edited","type":"edited_time"},{"id":"editor","name":"Editor","type":"edited_by"}]),
    );
    let ids = f.add(json!([{"title":"Parent"},{"title":"Child"},{"title":"Other"}]))["ids"].clone();
    f.parent(&ids[1], &ids[0]);
    let child = f.row(&ids[1]);
    assert_eq!(child["values"]["edited"], child["editedAt"]);
    assert_eq!(child["values"]["editor"], child["editedBy"]);
    let page = f.view(json!({"nested":true,"search":"Child","limit":1}));
    assert_eq!(page["total"], 1);
    assert_eq!(row_ids(&page), vec![ids[0].clone(), ids[1].clone()]);
    assert_eq!(page["rows"][0]["contextOnly"], true);
    f.edit(json!([{"rowId":ids[0],"values":{},"order":9000}]));
    assert_eq!(f.row(&ids[1])["hierarchyOrder"], json!([9000, 2048]));
    let all = f.view(json!({"nested":true,"limit":1}));
    assert_eq!(all["rows"][0]["_id"], ids[2]);
    let ordered = f.view(json!({"nested":true}));
    assert_eq!(
        sorted(ordered["rows"].as_array().unwrap(), &json!({"nested":true}), ordered["rows"].as_array().unwrap()),
        row_ids(&ordered)
    );
    assert_eq!(f.view(json!({"nested":true,"cursor":all["cursor"],"limit":1}))["rows"][0]["_id"], ids[0]);
    f.refused(
        "databases:rowsUpdate",
        json!({"edits":[{"rowId":ids[0],"values":{},"archived":true}]}),
        "bad_request",
        "Choose whether to archive the sub-items",
    );
    let archive = f.edit(json!([{"rowId":ids[0],"values":{},"archived":true,"archiveChildren":false}]));
    assert!(f.row(&ids[1]).get("parentId").is_none());
    f.ui("databases:undo", json!({"batchId":archive["batchId"],"undoId":"undo-archive"}));
    assert_eq!(f.row(&ids[1])["parentId"], ids[0]);
    f.edit(json!([{"rowId":ids[0],"values":{},"archived":true,"archiveChildren":true}]));
    assert_eq!(f.count(), 1.0);
}

// TS: hub/convex/databaseSubitems.test.ts:219 depth, cycles, membership, permissions and atomic add.
#[test]
fn depth_cycles_membership_atomicity() {
    let f = Fixture::simple("nested-depth");
    let ids = f.add(json!((0..6).map(|i| json!({"title":format!("Row {i}")})).collect::<Vec<_>>()))["ids"].clone();
    for i in 1..5 {
        f.parent(&ids[i], &ids[i - 1]);
    }
    f.refused(
        "databaseSubitems:setParent",
        json!({"rowId":ids[5],"parentId":ids[4]}),
        "bad_request",
        "Sub-items can be at most five levels deep",
    );
    f.refused(
        "databaseSubitems:setParent",
        json!({"rowId":ids[0],"parentId":ids[4]}),
        "bad_request",
        "A row cannot be its own ancestor",
    );
    let before = f.ui("databases:get", json!({}))["database"].clone();
    f.refused(
        "databaseSubitems:add",
        json!({"rowId":ids[4]}),
        "bad_request",
        "Sub-items can be at most five levels deep",
    );
    assert_eq!(f.count(), 6.0);
    assert_eq!(f.ui("databases:get", json!({}))["database"]["nextSequence"], before["nextSequence"]);
    let stranger = person("stranger");
    f.w.ok(&stranger, "users:ensure", json!({}));
    for (path, a) in [
        ("databaseSubitems:add", json!({"rowId":ids[0]})),
        ("databaseSubitems:setParent", json!({"rowId":ids[1],"parentId":null})),
    ] {
        f.refused_as(&stranger, path, a, "forbidden", "You are not in this workspace");
    }
    let other = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    let e = f.w.refused(
        &f.w.owner,
        "databaseSubitems:setParent",
        json!({"databaseId":other,"rowId":ids[1],"parentId":null}),
    );
    assert!(e.contains("No such row"));
}

// TS: hub/convex/databaseSubitems.test.ts:248 viewer refusals, including archive decisions.
#[test]
fn viewer_refused() {
    let f = Fixture::simple("nested-viewer");
    let (viewer, member) = f.w.join("viewer");
    f.w.ok(&f.w.owner,"members:setAccess",json!({"memberId":member,"perms":{"docs":"view","chat":"none","issues":"none","boards":"none","agents":"none"}}));
    let ids = f.add(json!([{}]))["ids"].clone();
    for (path, a) in [
        ("databaseSubitems:add", json!({"rowId":ids[0]})),
        ("databaseSubitems:setParent", json!({"rowId":ids[0],"parentId":null})),
        (
            "databases:rowsUpdate",
            json!({"edits":[{"rowId":ids[0],"values":{},"archived":true,"archiveChildren":true}]}),
        ),
    ] {
        assert!(f
            .w
            .refused(&viewer, path, {
                let mut a = fields(a);
                a.insert("databaseId".into(), json!(f.db));
                Value::Object(a)
            })
            .contains("edit access to docs"));
    }
}

// TS: hub/convex/databaseSubitems.test.ts:284 undoing a parent creation keeps later children visible.
#[test]
fn undo_parent_creation() {
    let f = Fixture::simple("nested-undo");
    let parent = f.add(json!([{"title":"Parent"}]));
    let child = f.ui("databaseSubitems:add", json!({"rowId":parent["ids"][0]}));
    assert_eq!(child["added"], 1);
    assert_eq!(child["updated"], 0);
    f.ui("databases:undo", json!({"batchId":parent["batchId"],"undoId":"undo-created-parent"}));
    let page = f.view(json!({"nested":true}));
    assert_eq!(json!(row_ids(&page)), child["ids"]);
    assert!(page["rows"][0].get("parentId").is_none());
    assert_eq!(page["total"], 1);
}

// TS: hub/convex/databaseSubitems.test.ts:297 stored formulas follow edited time after reparenting.
#[test]
fn reparent_refreshes_computed() {
    let f = Fixture::new(
        "nested-computed",
        json!([{"id":"title","name":"Name","type":"title"},{"id":"edited","name":"Edited","type":"edited_time"},{"id":"stamp","name":"Stamp","type":"formula","settings":{"formula":{"expression":"prop(\"Edited\") / 1000","resultType":"number"}}}]),
    );
    let ids = f.add(json!([{"title":"Parent"},{"title":"Child"}]))["ids"].clone();
    let view = f.ui("databases:get", json!({}))["views"][0]["_id"].clone();
    f.ui("databases:saveView",json!({"viewId":view,"name":"Table","type":"table","config":{"sorts":[{"propertyId":"stamp","direction":"asc"}]}}));
    // Make the old stamps distinct from the move's time without a clock-dependent sleep.
    f.w.patch(Table::DatabaseRows, ids[0].as_str().unwrap(), json!({"values":{"title":"Parent","edited":0,"stamp":0}}));
    f.w.patch(Table::DatabaseRows, ids[1].as_str().unwrap(), json!({"values":{"title":"Child","edited":0,"stamp":0}}));
    f.parent(&ids[1], &ids[0]);
    let row = f.row(&ids[1]);
    assert_eq!(row["values"]["stamp"].as_f64().unwrap(), row["values"]["edited"].as_f64().unwrap() / 1000.0);
    assert_eq!(
        row_ids(&f.view(json!({"filters":{"propertyId":"stamp","op":"equals","value":row["values"]["stamp"]}}))),
        vec![ids[1].clone()]
    );
}

// TS: hub/convex/databaseSubitems.test.ts:337 flat views omit ancestors kept only for context.
#[test]
fn flat_view_omits_context() {
    let f = Fixture::simple("nested-flat");
    let ids = f.add(json!([{"title":"Project"},{"title":"Child one"},{"title":"Child two"}]))["ids"].clone();
    f.parent(&ids[1], &ids[0]);
    f.parent(&ids[2], &ids[0]);
    let filters = json!({"propertyId":"title","op":"contains","value":"Child"});
    assert!(f.view(json!({"filters":filters,"nested":true}))["rows"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| truthy(r.get("contextOnly"))));
    let flat = f.view(json!({"filters":filters,"nested":false}));
    assert_eq!(row_ids(&flat), vec![ids[1].clone(), ids[2].clone()]);
    assert!(!flat["rows"].as_array().unwrap().iter().any(|r| truthy(r.get("contextOnly"))));
}

// Extra coverage: missing and archived databases fail before row checks, for both public functions.
#[test]
fn missing_and_archived_database() {
    let f = Fixture::simple("nested-no-db");
    let row = json!(krnl_core::new_id(Table::DatabaseRows));
    for path in ["databaseSubitems:setParent", "databaseSubitems:add"] {
        let mut a = json!({"databaseId":krnl_core::new_id(Table::Databases),"rowId":row});
        if path.ends_with("setParent") {
            a["parentId"] = Value::Null;
        }
        let err = f.w.call(&f.w.owner, path, a).unwrap_err();
        assert!(matches!(err,AppError::App{code:"not_found",message} if message=="No such database"));
    }
    f.w.patch(Table::Databases, &f.db, json!({"archived":true}));
    f.refused("databaseSubitems:setParent", json!({"rowId":row,"parentId":null}), "not_found", "No such database");
    f.refused("databaseSubitems:add", json!({"rowId":row}), "not_found", "No such database");
}

// Extra coverage: a conversion wins over row/parent refusals and neither call writes anything.
#[test]
fn converting_database() {
    let f = Fixture::simple("nested-converting");
    f.w.patch(Table::Databases, &f.db, json!({"conversion":{"batchId":"conversion"}}));
    let missing = krnl_core::new_id(Table::DatabaseRows);
    let before = f.stored_state();
    for (path, a) in [
        ("databaseSubitems:setParent", json!({"rowId":missing,"parentId":missing})),
        ("databaseSubitems:add", json!({"rowId":missing})),
    ] {
        f.refused(path, a, "conflict", "A property is being converted. Try again when it finishes.");
        assert_eq!(f.stored_state(), before);
    }
    assert_eq!(f.count(), 0.0);
}

// Extra coverage: absent, archived and foreign rows/parents; add's staged row and history roll back.
#[test]
fn invalid_rows_and_parents() {
    let f = Fixture::simple("nested-invalid");
    let ids = f.add(json!([{"title":"Live"},{"title":"Archived"}]))["ids"].clone();
    f.edit(json!([{"rowId":ids[1],"values":{},"archived":true}]));
    let other = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    let foreign = f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":other,"rows":[{}]}))["ids"][0].clone();
    for invalid in [json!(krnl_core::new_id(Table::DatabaseRows)), ids[1].clone(), foreign] {
        let before = f.stored_state();
        f.refused("databaseSubitems:setParent", json!({"rowId":invalid,"parentId":ids[0]}), "not_found", "No such row");
        f.refused(
            "databaseSubitems:setParent",
            json!({"rowId":ids[0],"parentId":invalid}),
            "not_found",
            "No such parent",
        );
        f.refused("databaseSubitems:add", json!({"rowId":invalid}), "not_found", "No such parent");
        assert_eq!(f.stored_state(), before);
        assert_eq!(f.count(), 1.0);
    }
    f.refused(
        "databaseSubitems:setParent",
        json!({"rowId":ids[0],"parentId":ids[0]}),
        "bad_request",
        "A row cannot be its own ancestor",
    );
    assert!(f.row(&ids[0]).get("parentId").is_none());
}

// Extra coverage: moving a subtree can exceed five levels even when its root would fit.
#[test]
fn descendant_depth_limit() {
    let f = Fixture::simple("nested-subtree-depth");
    let ids = f.add(json!([{}, {}, {}, {}, {}, {}]))["ids"].clone();
    f.parent(&ids[1], &ids[0]);
    f.parent(&ids[2], &ids[1]);
    f.parent(&ids[3], &ids[2]);
    f.parent(&ids[5], &ids[4]);
    f.refused(
        "databaseSubitems:setParent",
        json!({"rowId":ids[4],"parentId":ids[3]}),
        "bad_request",
        "Sub-items can be at most five levels deep",
    );
    assert_eq!(f.row(&ids[5])["ancestors"], json!([ids[4]]));
    assert!(f.row(&ids[4]).get("parentId").is_none());
}

// Extra coverage: addFor's canonical count limit is checked before the proposed parent is read.
#[test]
fn row_limit() {
    let f = Fixture::simple("nested-full");
    f.w.patch(Table::Databases, &f.db, json!({"rowCount":50000}));
    f.refused(
        "databaseSubitems:add",
        json!({"rowId":krnl_core::new_id(Table::DatabaseRows)}),
        "bad_request",
        "Database row limit reached",
    );
    assert_eq!(f.count(), 50000.0);
}

// Extra coverage: validator shape, required nullable parent, and all three table-specific id validators.
#[test]
fn arguments_are_checked() {
    let f = Fixture::simple("nested-args");
    let id = krnl_core::new_id(Table::DatabaseRows);
    for (path, a) in [
        ("databaseSubitems:setParent", json!({"databaseId":f.db,"rowId":id})),
        ("databaseSubitems:setParent", json!({"databaseId":f.db,"rowId":id,"parentId":null,"extra":true})),
        ("databaseSubitems:setParent", json!({"databaseId":id,"rowId":id,"parentId":null})),
        ("databaseSubitems:setParent", json!({"databaseId":f.db,"rowId":f.db,"parentId":null})),
        ("databaseSubitems:setParent", json!({"databaseId":f.db,"rowId":id,"parentId":f.db})),
        ("databaseSubitems:add", json!({"databaseId":f.db,"rowId":id,"parentId":null})),
        ("databaseSubitems:add", json!({"databaseId":id,"rowId":id})),
        ("databaseSubitems:add", json!({"databaseId":f.db,"rowId":f.db})),
        ("databaseSubitems:add", json!({"databaseId":f.db,"rowId":null})),
    ] {
        assert!(matches!(f.w.call(&f.w.owner, path, a), Err(AppError::BadArgs(_))));
    }
}

// Extra coverage: legacy rows without ancestry/order paths, archived descendants, history and detach.
#[test]
fn legacy_paths_descendants_and_history() {
    let f = Fixture::simple("nested-legacy");
    let ids = f.add(json!([{}, {}, {}, {}, {}]))["ids"].clone();
    f.parent(&ids[1], &ids[0]);
    f.parent(&ids[2], &ids[1]);
    f.w.patch(Table::DatabaseRows, ids[2].as_str().unwrap(), json!({"archived":true}));
    let moved = f.parent(&ids[1], &ids[3]);
    assert_eq!(f.row(&ids[1])["ancestors"], json!([ids[3]]));
    let stored =
        |id: &Value| f.w.app.store.read(|r| r.get(Table::DatabaseRows, id.as_str().unwrap())).unwrap().unwrap();
    assert_eq!(stored(&ids[2]).get("ancestors"), Some(&json!([ids[3], ids[1]])));
    assert_eq!(stored(&ids[2]).get("hierarchyOrder"), Some(&json!([4096, 2048, 3072])));
    let history = f.ui("databases:history", json!({"rowId":ids[1]}));
    let change = history["page"].as_array().unwrap().iter().find(|c| c["batchId"] == moved["batchId"]).unwrap();
    assert_eq!(change["propertyId"], "__parent");
    assert_eq!(change["before"], ids[0]);
    assert_eq!(change["after"], ids[3]);
    assert_eq!(change["by"], f.w.me);
    assert_eq!(change["undoDatabaseId"], f.db);
    f.parent(&ids[1], &Value::Null);
    assert!(f.row(&ids[1]).get("parentId").is_none());
    assert_eq!(stored(&ids[2]).get("ancestors"), Some(&json!([ids[1]])));
    assert_eq!(stored(&ids[2]).get("hierarchyOrder"), Some(&json!([2048, 3072])));
    // Imported rows may have none of these optional fields, including archived and values.
    let legacy = f.w.put(Table::DatabaseRows, json!({"workspaceId":f.w.ws,"databaseId":f.db,"order":7000}));
    f.parent(&json!(legacy), &ids[4]);
    assert_eq!(f.row(&json!(legacy))["hierarchyOrder"], json!([5120, 7000]));
    let legacy_parent = f.w.put(Table::DatabaseRows, json!({"workspaceId":f.w.ws,"databaseId":f.db,"order":9000}));
    let legacy_child = f.w.put(
        Table::DatabaseRows,
        json!({"workspaceId":f.w.ws,"databaseId":f.db,"order":8000,"parentId":legacy,"ancestors":[ids[4],legacy]}),
    );
    f.parent(&json!(legacy), &json!(legacy_parent));
    assert_eq!(f.row(&json!(legacy))["ancestors"], json!([legacy_parent]));
    assert_eq!(f.row(&json!(legacy))["hierarchyOrder"], json!([9000, 7000]));
    assert_eq!(f.row(&json!(legacy_child))["ancestors"], json!([legacy_parent, legacy]));
    // TS slices the missing descendant path's [order] fallback after the old ancestry prefix.
    assert_eq!(f.row(&json!(legacy_child))["hierarchyOrder"], json!([9000, 7000]));
}

// Regression: addFor copies the default template through the linked-block checks supplied by #382.
#[test]
fn add_copies_default_template_with_linked_database() {
    let f = Fixture::simple("nested-linked-template");
    let parent = f.add(json!([{"title":"Parent"}]))["ids"][0].clone();
    let view = f.ui("databases:get", json!({}))["views"][0]["_id"].clone();
    let template = f.ui("databaseTemplates:save", json!({"name":"Linked","values":{}}));
    let source_page = f.ui("databaseTemplates:list", json!({}))[0]["pageId"].clone();
    f.w.app
        .store
        .write(|w| {
            let page = source_page.as_str().unwrap();
            let doc = w.get(Table::Docs, page)?.unwrap();
            let me = w.get(Table::Members, &f.w.me)?.unwrap();
            let live = super::super::prosemirror::live_document(w, page)?;
            let blocks = json!([{"type":"databaseView","props":{"databaseId":f.db,"viewId":view,"config":"{}"}}]);
            super::super::prosemirror::commit_prepared_document(
                &Ctx::new(&f.w.app, &f.w.owner),
                w,
                &me,
                json!({"docId":page,"content":krnl_docs::document::blocks_node(&blocks)?.to_json_string(),
                "baseVersion":live.version,"expectedRevision":doc.get("revision"),"reason":"test template"}),
            )?;
            Ok(())
        })
        .unwrap();
    f.ui("databaseTemplates:configure", json!({"defaultId":template}));
    let child = f.ui("databaseSubitems:add", json!({"rowId":parent}));
    let row = f.row(&child["ids"][0]);
    assert_eq!(row["parentId"], parent);
    assert_ne!(row["pageId"], source_page);
    let linked = f.w.ok(
        &f.w.owner,
        "databaseLinked:open",
        json!({
            "docId":row["pageId"],"databaseId":f.db,"viewId":view,"config":{}
        }),
    );
    assert_eq!(linked["status"], "ready");
    assert_eq!(linked["initial"]["rows"].as_array().unwrap().len(), 2);
}

// TS: hub/convex/databaseSubitems.performance.test.ts:11 all answer assertions on 10k rows/2k sub-items.
// SQL EXPLAIN, p95 timing, repeated timing samples and report output are engine/performance checks, omitted.
#[test]
fn ten_thousand_rows_answers() {
    let properties = std::iter::once(json!({"id":"title","name":"Name","type":"title"}))
        .chain((0..24).map(|j| json!({"id":format!("p{j}"),"name":format!("Property {j}"),"type":"number"})))
        .collect::<Vec<_>>();
    let f = Fixture::new("nested-10k", json!(properties));
    let ids: Vec<_> = (0..10000).map(|_| krnl_core::new_id(Table::DatabaseRows)).collect();
    f.w.app.store.write(|w| {
        for (i, id) in ids.iter().enumerate() {
            let mut values=fields(json!({"title":format!("Lead {i}")}));
            for j in 0..24 {values.insert(format!("p{j}"),json!(if j==3 {i%3} else {(i*(j+1))%10000}));}
            let mut row=json!({"workspaceId":f.w.ws,"databaseId":f.db,"values":values,"order":i,"sequence":i+1,"createdBy":f.w.me,"editedBy":f.w.me,"editedAt":now_ms(),"archived":false,"searchText":format!("Lead {i}")});
            if i>=8000 {let parent=i-8000;row["parentId"]=json!(ids[parent]);row["ancestors"]=json!([ids[parent]]);row["hierarchyOrder"]=json!([parent,i]);}
            w.insert_moved(Table::DatabaseRows,id,now_ms()+i as f64/1000.0,fields(row))?;
        }
        Ok(())
    }).unwrap();
    let page=f.view(json!({"nested":true,"filters":{"propertyId":"p0","op":"gte","value":8000},"sorts":[{"propertyId":"p1","direction":"desc"},{"propertyId":"p2","direction":"asc"}],"groupBy":"p3","totals":{"p4":"sum"}}));
    assert_eq!(page["total"], 2000);
    assert_eq!(matching_ids(&page).len(), 100);
    assert!(page["rows"].as_array().unwrap().iter().any(|r| truthy(r.get("contextOnly"))));
    let page = f.view(json!({"nested":true,"limit":500}));
    assert_eq!(page["rows"].as_array().unwrap().len(), 500);
    assert_eq!(&row_ids(&page)[..4], &[json!(ids[0]), json!(ids[8000]), json!(ids[1]), json!(ids[8001])]);
}

// TS: hub/tests/backend.test.ts:336 answer assertions after child and parent edits, then losing the match.
// Browser subscriptions, patch delivery and request counts belong to the client and are omitted.
#[test]
fn nested_live_page_answers() {
    let f = Fixture::simple("nested-live");
    let ids = f.add(json!([{"title":"Parent"},{"title":"Matching child"}]))["ids"].clone();
    f.parent(&ids[1], &ids[0]);
    let request = json!({"nested":true,"search":"Matching","limit":1});
    assert_eq!(f.view(request.clone())["rows"].as_array().unwrap().len(), 2);
    f.edit(json!([{"rowId":ids[1],"values":{"title":"Matching edited"}}]));
    let page = f.view(request.clone());
    assert_eq!(page["rows"].as_array().unwrap().len(), 2);
    assert_eq!(page["rows"][0]["contextOnly"], true);
    f.edit(json!([{"rowId":ids[0],"values":{"title":"Updated parent"}}]));
    let page = f.view(request.clone());
    assert_eq!(page["rows"][0]["values"]["title"], "Updated parent");
    assert_eq!(page["rows"][1]["values"]["title"], "Matching edited");
    f.edit(json!([{"rowId":ids[1],"values":{"title":"No match"}}]));
    let page = f.view(request);
    assert_eq!(page["rows"], json!([]));
    assert_eq!(page["total"], 0);
}

// TS: hub/tests/backend.test.ts:374 hasChildren after add and detach; client fetch counts are omitted.
#[test]
fn parent_expansion_answers() {
    let f = Fixture::simple("nested-expansion");
    let id = f.add(json!([{"title":"Parent"}]))["ids"][0].clone();
    let request = json!({"nested":true,"search":"Parent"});
    assert_eq!(f.view(request.clone())["rows"][0]["hasChildren"], false);
    let child = f.ui("databaseSubitems:add", json!({"rowId":id}));
    assert_eq!(f.row(&child["ids"][0])["parentId"], id);
    assert_eq!(f.view(request.clone())["rows"][0]["hasChildren"], true);
    f.parent(&child["ids"][0], &Value::Null);
    assert_eq!(f.view(request)["rows"][0]["hasChildren"], false);
    let history = f.ui("databases:history", json!({"rowId":child["ids"][0]}));
    let created = history["page"].as_array().unwrap().iter().find(|c| c["propertyId"] == "__created").unwrap();
    let attached =
        history["page"].as_array().unwrap().iter().find(|c| c["propertyId"] == "__parent" && c["after"] == id).unwrap();
    assert_eq!(created["batchId"], child["batchId"]);
    assert_eq!(attached["batchId"], child["batchId"]);
}

// TS: hub/convex/databaseCombined.test.ts:6 nested hierarchy, hydration and unchanged source settings.
// These hierarchy checks use databases:view with the prepared request. Linked opening, personal-view
// selection and link lifecycle/ACL are covered by database_linked::tests on this PR's base, not here.
#[test]
fn combined_nested_answers() {
    let f = Fixture::simple("nested-combined");
    let target = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Targets"}));
    let targets =
        f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":target,"rows":[{"title":"Acme"}]}))["ids"].clone();
    let db=f.w.ok(&f.w.owner,"databases:create",json!({"workspaceId":f.w.ws,"name":"Source","properties":[
        {"id":"title","name":"Name","type":"title"},{"id":"amount","name":"Amount","type":"number"},
        {"id":"rel","name":"Company","type":"relation","settings":{"relation":{"databaseId":target}}},
        {"id":"score","name":"Score","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") * 2","resultType":"number"}}},
        {"id":"error","name":"Error","type":"formula","settings":{"formula":{"expression":"1 / 0","resultType":"number"}}},
        {"id":"count","name":"Count","type":"rollup","settings":{"rollup":{"relationId":"rel","operation":"count"}}}
    ]}));
    let f = Fixture { w: f.w, db: db.as_str().unwrap().into() };
    let ids = f.add(json!([{"title":"Parent","amount":9},{"title":"Child","amount":2,"rel":targets}]))["ids"].clone();
    f.parent(&ids[1], &ids[0]);
    let config = json!({"sorts":[{"propertyId":"score","direction":"desc"}],"filters":{"op":"and","filters":[{"propertyId":"score","op":"gte","value":4},{"propertyId":"rel","op":"contains","value":"Acme"}]}});
    let source = f.ui("databases:get", json!({}))["views"][0].clone();
    f.ui("databases:prepareView", json!({"request":config}));
    let mut request = config.clone();
    request["nested"] = json!(true);
    let page = f.view(request.clone());
    assert_eq!(json!(row_ids(&page)), ids);
    assert_eq!(page["rows"][0]["contextOnly"], true);
    assert_eq!(page["rows"][1]["relations"]["rel"]["rows"][0]["title"], "Acme");
    assert!(page["rows"][1]["computedErrors"]["error"].as_str().unwrap().contains("finite"));
    assert_eq!(page["total"], 1);
    let personal =
        f.ui("databases:saveView", json!({"name":"Personal","type":"table","visibility":"personal","config":config}));
    assert_eq!(json!(row_ids(&f.view(request.clone()))), ids);
    f.ui("databases:deleteView", json!({"viewId":personal}));
    assert_eq!(json!(row_ids(&f.view(request.clone()))), ids);
    assert_eq!(f.ui("databases:get", json!({}))["views"][0]["config"], source["config"]);
    f.w.patch(Table::Databases, &f.db, json!({"computedLeases":[{"propertyId":"score","expiresAt":0}]}));
    f.w.app.store.write(|w| Ok(super::super::database_computed::sync_stored_computed(w, &f.db)?)).unwrap();
    assert_eq!(f.ui("databases:get", json!({}))["database"]["storedComputed"], json!([]));
    f.ui("databases:prepareView", json!({"request":config}));
    assert_eq!(json!(row_ids(&f.view(request.clone()))), ids);
    f.edit(json!([{"rowId":ids[1],"values":{"amount":3}}]));
    assert_eq!(f.view(request)["rows"][1]["values"]["score"], 6);
}

// TS: hub/tests/backend.test.ts:431 computed root key changes follow setParent's hierarchy.
// Linked opening and browser subscriptions/fetch counts are omitted; view supplies its answer.
#[test]
fn nested_computed_root_keys() {
    let f = Fixture::new(
        "nested-live-computed",
        json!([{"id":"title","name":"Name","type":"title"},{"id":"amount","name":"Amount","type":"number"},{"id":"score","name":"Score","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") * 2","resultType":"number"}}}]),
    );
    let ids = f.add(json!([{"title":"Parent","amount":9},{"title":"Matching child","amount":2}]))["ids"].clone();
    f.parent(&ids[1], &ids[0]);
    let request = json!({"nested":true,"sorts":[{"propertyId":"score","direction":"desc"}],"filters":{"propertyId":"title","op":"contains","value":"Matching"}});
    f.ui("databases:prepareView", json!({"request":request}));
    let page = f.view(request.clone());
    assert_eq!(json!(row_ids(&page)), ids);
    assert_eq!(page["rows"][1]["nestedKeys"][0], 18);
    f.edit(json!([{"rowId":ids[0],"values":{"amount":5}}]));
    let page = f.view(request);
    assert_eq!(json!(row_ids(&page)), ids);
    assert_eq!(page["rows"][0]["contextOnly"], true);
    assert_eq!(page["rows"][0]["values"]["score"], 10);
    assert_eq!(page["rows"][1]["nestedKeys"][0], 10);
}

struct AgentFixture {
    w: crate::functions::agent_api::tests::World,
    key: String,
    db: Value,
}
impl AgentFixture {
    fn new(name: &str) -> Self {
        let w = crate::functions::agent_api::tests::World::new(name);
        let s = w.studio("Sub-items");
        let (_, key) = w.key(&s, "Test device");
        w.ok(&key, "codex@test", "checkin", json!({}));
        let db = w.ui("databases:create", json!({"workspaceId":s.ws,"name":"Tasks"}));
        Self { w, key, db }
    }
    fn call(&self, action: &str, more: Value) -> Value {
        let mut a = fields(more);
        a.insert("database".into(), self.db.clone());
        self.w.ok(&self.key, "codex@test", action, Value::Object(a))
    }
    fn add(&self, rows: Value) -> Value {
        self.call("db_rows_add", json!({"rows":rows}))["ids"].clone()
    }
    fn parent(&self, child: &Value, parent: &Value) {
        self.w.ui("databaseSubitems:setParent", json!({"databaseId":self.db,"rowId":child,"parentId":parent}));
    }
    fn row(&self, id: &Value) -> Value {
        json!(self.w.app.store.read(|r| r.get(Table::DatabaseRows, id.as_str().unwrap())).unwrap().unwrap())
    }
}

// TS: hub/convex/agentParity.test.ts:1029 parent changes invalidate a preview and the confirmed archive includes both children.
// The independent restore/type validation assertions are already in database_agent::tests and are outside these mutations.
#[test]
fn agent_preview_sees_new_children() {
    let d = AgentFixture::new("nested-preview");
    let parents = d.add(json!((0..51).map(|i| json!({"Name":format!("Parent {i}")})).collect::<Vec<_>>()));
    let extra = d.add(json!([{"Name":"Child"},{"Name":"Late"}]));
    d.parent(&extra[0], &parents[0]);
    let update = json!({"edits":parents.as_array().unwrap().iter().map(|id|json!({"id":id,"archived":true,"archive_children":true})).collect::<Vec<_>>()});
    let preview = d.call("db_rows_update", update.clone());
    assert_eq!(preview["dryRun"], true);
    assert_eq!(preview["count"], 51);
    d.parent(&extra[1], &parents[0]);
    let mut confirm = update.clone();
    confirm["confirmation"] = preview["confirmation"].clone();
    confirm["database"] = d.db.clone();
    assert!(d
        .w
        .call(&d.key, "codex@test", "db_rows_update", confirm)
        .unwrap_err()
        .to_string()
        .contains("Rows changed after the preview"));
    assert_eq!(d.row(&extra[1])["archived"], false);
    let preview = d.call("db_rows_update", update.clone());
    let mut confirm = update;
    confirm["confirmation"] = preview["confirmation"].clone();
    let done = d.call("db_rows_update", confirm);
    assert_eq!(done["updated"], 51);
    let mut actual = done["archivedSubitems"].as_array().unwrap().clone();
    actual.sort_by_key(ToString::to_string);
    let mut expected = extra.as_array().unwrap().clone();
    expected.sort_by_key(ToString::to_string);
    assert_eq!(actual, expected);
    assert_eq!(d.row(&extra[1])["archived"], true);
}

// TS: hub/convex/agentParity.test.ts:1196 child-first archive preserves the parent set by this mutation.
// Unrelated form/argument validation assertions are already in database_agent::tests and are omitted here.
#[test]
fn agent_child_first_archives() {
    let d = AgentFixture::new("nested-child-first");
    for children in [false, true] {
        let ids = d.add(json!([{"Name":"Parent"},{"Name":"Child"}]));
        d.parent(&ids[1], &ids[0]);
        d.call("db_rows_update",json!({"edits":[{"id":ids[1],"archived":true,"archive_children":children},{"id":ids[0],"archived":true,"archive_children":children}]}));
        assert_eq!(d.row(&ids[1])["archived"], true);
        assert_eq!(d.row(&ids[1])["parentId"], ids[0]);
        assert_eq!(d.row(&ids[0])["archived"], true);
    }
}

// TS: hub/convex/databases.test.ts:567 creation undo takes the hierarchy change recorded in the creation batch.
// Page archiving and incoming relations are already in databases::tests::creation_undo_keeps_page_hierarchy_and_incoming_relation_side_effects.
#[test]
fn creation_batch_hierarchy_undo() {
    let f = Fixture::simple("nested-batch-undo");
    let added = f.add(json!([{"title":"Parent"},{"title":"Child"}]));
    let ctx = Ctx::new(&f.w.app, &f.w.owner);
    f.w.app
        .store
        .write(|w| {
            let me = w.get(Table::Members, &f.w.me)?.unwrap();
            Ok(set_parent_for(
                &ctx,
                w,
                &me,
                &f.db,
                added["ids"][1].as_str().unwrap(),
                Some(added["ids"][0].as_str().unwrap()),
                added["batchId"].as_str().unwrap(),
            )?)
        })
        .unwrap();
    let undone = f.ui("databases:undo", json!({"batchId":added["batchId"],"undoId":"creation undo"}));
    assert_eq!(undone["conflicts"], 0);
    assert_eq!(f.count(), 0.0);
    assert_eq!(f.view(json!({"nested":true}))["rows"], json!([]));
}
