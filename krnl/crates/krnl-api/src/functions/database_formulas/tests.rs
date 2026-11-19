//! Preview assertions from hub/convex/databaseComputed.test.ts, plus the preview contract.
use super::*;
use crate::functions::world::{person, World};
use crate::functions::{fields, now_ms};
use crate::Identity;

struct Fixture {
    w: World,
    db: Value,
}

fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    let db = w.ok(
        &w.owner,
        "databases:create",
        json!({
            "workspaceId": w.ws, "name": "Preview", "properties": [
                {"id":"title", "name":"Name", "type":"title"},
                {"id":"amount", "name":"Amount", "type":"number"}
            ]
        }),
    );
    Fixture { w, db }
}

impl Fixture {
    fn args(&self, expression: &str, result_type: &str) -> Value {
        json!({"databaseId":self.db, "propertyId":"preview", "name":"Preview",
            "expression":expression, "resultType":result_type})
    }
    fn preview(&self, expression: &str, result_type: &str) -> Value {
        self.w.ok(&self.w.owner, "databaseFormulas:preview", self.args(expression, result_type))
    }
    fn add(&self, rows: Value) -> Value {
        self.w.ok(&self.w.owner, "databases:rowsAdd", json!({"databaseId":self.db, "rows":rows}))["ids"].clone()
    }
    fn refuse(&self, who: &Identity, args: Value, code: &str, message: &str) {
        let result = self.w.call(who, "databaseFormulas:preview", args);
        assert!(
            matches!(&result,
            Err(AppError::App { code: c, message: m }) if *c == code && m == message),
            "{result:?}"
        );
    }
    fn member(&self, name: &str, docs: &str) -> (Identity, String) {
        let who = person(name);
        let user = self.w.put(Table::Users, json!({"tokenIdentifier":who.token_identifier, "name":who.name}));
        let member = self.w.put(
            Table::Members,
            json!({"workspaceId":self.w.ws, "userId":user,
            "kind":"human", "role":"member", "name":who.name}),
        );
        self.w.put(
            Table::Grants,
            json!({"workspaceId":self.w.ws, "memberId":member,
            "perms":{"docs":docs, "chat":"none", "issues":"none", "boards":"none", "agents":"none"}}),
        );
        (who, member)
    }
}

// TS: hub/convex/databaseComputed.test.ts:95,137-152: both preview assertions only.
// Materialisation, refresh, cycle rejection and non-preview row assertions belong to database_computed.
#[test]
fn typed_formulas_preview_errors() {
    let d = fixture("formula-preview-ts");
    let target = d.w.ok(
        &d.w.owner,
        "databases:create",
        json!({"workspaceId":d.w.ws,
        "name":"Invoices", "properties":[{"id":"title","name":"Name","type":"title"},
            {"id":"amount","name":"Amount","type":"number"}]}),
    );
    let invoices = d.w.ok(
        &d.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":target,
        "rows":[{"title":"One","amount":3}]}),
    );
    d.w.ok(
        &d.w.owner,
        "databases:properties",
        json!({"databaseId":d.db, "properties":[
            {"id":"title","name":"Name","type":"title"},
            {"id":"rel","name":"Invoices","type":"relation","settings":{"relation":{"databaseId":target}}},
            {"id":"total","name":"Total","type":"formula","settings":{"formula":{
                "expression":"sum(prop(\"Invoices\").prop(\"Amount\")) * 2", "resultType":"number"}}},
            {"id":"label","name":"Label","type":"formula","settings":{"formula":{
                "expression":"prop(\"Name\") + \" \" + format(prop(\"Total\"))", "resultType":"text"}}}
        ]}),
    );
    let rows = d.add(json!([{"title":"Acme","rel":invoices["ids"]}]));
    let preview = d.preview("1 / 0", "number");
    assert!(preview["rows"][0]["error"].as_str().unwrap().contains("finite"));
    assert_eq!(
        preview,
        json!({"rows":[{"id":rows[0], "title":"Acme", "value":null,
        "error":"Math result is not finite"}]})
    );
    let bad = d.preview("eval(\"1\")", "number");
    assert!(bad["error"].as_str().unwrap().contains("Unknown"));
    assert_eq!(bad, json!({"error":"Unknown expression eval at 0", "rows":[]}));
}

// TS: hub/convex/databaseFormulas.ts:25-27: parsing and dependency validation are returned errors.
#[test]
fn parse_and_dependency_errors_precede_sampling_even_when_empty() {
    let d = fixture("formula-preview-parse");
    assert_eq!(d.preview("1 +", "number"), json!({"error":"Unknown expression at end at 3", "rows":[]}));
    assert_eq!(d.preview("prop(1)", "number"), json!({"error":"Property names must be quoted", "rows":[]}));
}

// TS: hub/convex/databaseFormulas.ts:37-46: exact result shapes, nulls and per-row errors.
#[test]
fn all_result_types_and_row_errors() {
    let d = fixture("formula-preview-types");
    let rows = d.add(json!([{"title":"Acme","amount":3}, {"title":"Bee","amount":0}]));
    for (expression, ty, values) in [
        ("prop(\"Amount\") * 2", "number", json!([6, 0])),
        ("prop(\"Name\") + \"!\"", "text", json!(["Acme!", "Bee!"])),
        (
            "date(\"2026-10-09\")",
            "date",
            json!([{"start":"2026-10-09T00:00:00.000Z"}, {"start":"2026-10-09T00:00:00.000Z"}]),
        ),
        ("prop(\"Amount\") > 0", "checkbox", json!([true, false])),
        ("null", "number", json!([null, null])),
    ] {
        assert_eq!(
            d.preview(expression, ty),
            json!({"rows":[
                {"id":rows[0], "title":"Acme", "value":values[0]},
                {"id":rows[1], "title":"Bee", "value":values[1]}
            ]})
        );
    }
    assert_eq!(
        d.preview("6 / prop(\"Amount\")", "number"),
        json!({"rows":[
            {"id":rows[0], "title":"Acme", "value":2},
            {"id":rows[1], "title":"Bee", "value":null, "error":"Math result is not finite"}
        ]})
    );
    for (expression, ty, error) in [
        ("prop(\"Absent\")", "number", "Unknown property Absent"),
        ("true", "number", "Expected a number"),
        ("1", "text", "Expected text"),
        ("1", "checkbox", "Expected a checkbox"),
        ("1", "date", "Expected an ISO date"),
    ] {
        assert_eq!(
            d.preview(expression, ty),
            json!({"rows":[
                {"id":rows[0], "title":"Acme", "value":null, "error":error},
                {"id":rows[1], "title":"Bee", "value":null, "error":error}
            ]})
        );
    }
}

// TS: hub/convex/databaseFormulas.ts:37-38: the original view supplies five live rows in order.
#[test]
fn sample_is_five_in_view_order_and_includes_children() {
    let d = fixture("formula-preview-sample");
    let rows = d.add(json!((0..8).map(|n| json!({"title":format!("Row {n}"), "amount":n})).collect::<Vec<_>>()));
    for (n, order) in [70, 10, 50, 20, 60, 30, 40, 0].iter().enumerate() {
        d.w.patch(Table::DatabaseRows, rows[n].as_str().unwrap(), json!({"order":order, "archived":n == 7}));
    }
    d.w.patch(Table::DatabaseRows, rows[3].as_str().unwrap(), json!({"parentId":rows[1], "ancestors":[rows[1]]}));
    let expected: Vec<Value> =
        [1, 3, 5, 6, 2].iter().map(|&n| json!({"id":rows[n], "title":format!("Row {n}"), "value":n})).collect();
    assert_eq!(d.preview("prop(\"Amount\")", "number"), json!({"rows":expected}));
}

// TS: hub/convex/databaseFormulas.ts:29-45: replace only the draft property, preserving bindings.
#[test]
fn draft_retains_local_and_related_bindings_and_does_not_write() {
    let d = fixture("formula-preview-bindings");
    let target = d.w.ok(
        &d.w.owner,
        "databases:create",
        json!({"workspaceId":d.w.ws,
        "name":"Invoices", "properties":[{"id":"title","name":"Name","type":"title"},
            {"id":"amount","name":"Renamed amount","type":"number"}]}),
    );
    let invoices =
        d.w.ok(&d.w.owner, "databases:rowsAdd", json!({"databaseId":target, "rows":[{"title":"One","amount":3}]}));
    d.w.patch(
        Table::Databases,
        d.db.as_str().unwrap(),
        json!({"properties":[
            {"id":"title","name":"Name","type":"title"},
            {"id":"amount","name":"Renamed amount","type":"number"},
            {"id":"rel","name":"Renamed invoices","type":"relation","settings":{"relation":{"databaseId":target}}},
            {"id":"preview","name":"Saved","type":"formula","settings":{"formula":{
                "expression":"1", "resultType":"number", "bindings":{"Old amount":"amount","Invoices":"rel"},
                "relatedBindings":{"Invoices:Amount":"amount"}}}}
        ]}),
    );
    let rows = d.add(json!([{"title":"Acme","amount":2,"rel":invoices["ids"]}]));
    let snapshot = || {
        d.w.app
            .store
            .read(|r| {
                Ok((
                    r.get(Table::Databases, d.db.as_str().unwrap())?,
                    r.get(Table::DatabaseRows, rows[0].as_str().unwrap())?,
                ))
            })
            .unwrap()
    };
    let before = snapshot();
    assert_eq!(
        d.preview("prop(\"Old amount\") + sum(prop(\"Invoices\").prop(\"Amount\"))", "number"),
        json!({"rows":[{"id":rows[0], "title":"Acme", "value":5}]})
    );
    assert_eq!(snapshot(), before);
    let mut a = d.args("\"Draft title\"", "text");
    a["propertyId"] = json!("title");
    assert_eq!(
        d.w.ok(&d.w.owner, "databaseFormulas:preview", a),
        json!({"rows":[
            {"id":rows[0], "title":"Draft title", "value":"Draft title"}
        ]})
    );
    assert_eq!(snapshot(), before);
}

// TS: hub/convex/databaseFormulas.ts:37-46: no rows, and imported rows with absent fields.
#[test]
fn empty_database_and_imported_missing_fields() {
    let d = fixture("formula-preview-imported");
    assert_eq!(d.preview("1", "number"), json!({"rows":[]}));
    let id =
        d.w.put(Table::DatabaseRows, json!({"databaseId":d.db, "workspaceId":d.w.ws, "order":1, "archived":false}));
    assert_eq!(d.preview("prop(\"Amount\") * 2", "number"), json!({"rows":[{"id":id,"title":"","value":null}]}));
}

// TS: hub/convex/databaseFormulas.ts:20-23: absence precedes membership; membership precedes archive and parse.
#[test]
fn missing_database_and_non_members_refused_in_order() {
    let d = fixture("formula-preview-membership");
    let out = person("outsider");
    d.w.ok(&out, "users:ensure", json!({}));
    let missing = d.w.put(Table::Databases, json!({"workspaceId":d.w.ws}));
    d.w.app.store.write(|w| w.delete(Table::Databases, &missing)).unwrap();
    let mut a = d.args("eval(\"1\")", "number");
    a["databaseId"] = json!(missing);
    d.refuse(&out, a, "not_found", "No such database");
    d.refuse(&out, d.args("1", "number"), "forbidden", "You are not in this workspace");
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"archived":true}));
    d.refuse(&out, d.args("eval(\"1\")", "number"), "forbidden", "You are not in this workspace");
    d.refuse(&d.w.owner, d.args("eval(\"1\")", "number"), "not_found", "No such database");
    let (removed, member) = d.member("removed", "view");
    d.w.patch(Table::Members, &member, json!({"removed":true}));
    d.refuse(&removed, d.args("1", "number"), "forbidden", "You are not in this workspace");
}

// TS: hub/convex/databaseFormulas.ts:23 databaseFor: view is sufficient; no docs access is refused before parse.
#[test]
fn view_only_and_no_access_callers() {
    let d = fixture("formula-preview-permissions");
    let rows = d.add(json!([{"title":"Acme"}]));
    let (viewer, _) = d.member("viewer", "view");
    assert_eq!(
        d.w.ok(&viewer, "databaseFormulas:preview", d.args("1", "number")),
        json!({"rows":[{"id":rows[0],"title":"Acme","value":1}]})
    );
    let (denied, _) = d.member("denied", "none");
    d.refuse(&denied, d.args("eval(\"1\")", "number"), "forbidden", "You need view access to docs here");
    let at = 1_795_651_200_000.0;
    d.w.patch(Table::Workspaces, &d.w.ws, json!({"deletion":{"at":at}}));
    d.refuse(
        &denied,
        d.args("1", "number"),
        "read_only",
        "This workspace is read-only: it will be deleted on 26 November 2026. An owner can cancel in Settings.",
    );
}

// TS: hub/convex/databaseFormulas.ts:23 databaseFor: dead projects and closed folders are absent.
#[test]
fn dead_projects_and_restricted_folders() {
    let d = fixture("formula-preview-place");
    let project = d.w.ok(&d.w.owner, "projects:create", json!({"workspaceId":d.w.ws,"name":"Private"}));
    let folder = d.w.ok(&d.w.owner, "folders:create", json!({"projectId":project,"name":"Hidden"}));
    d.w.ok(&d.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"projectId":project,"folderId":folder}));
    let (viewer, _) = d.member("viewer", "view");
    d.refuse(&viewer, d.args("eval(\"1\")", "number"), "not_found", "No such database");
    d.w.patch(Table::Projects, project.as_str().unwrap(), json!({"deletingAt":now_ms()}));
    d.refuse(&d.w.owner, d.args("1", "number"), "not_found", "No such database");
    d.w.app.store.write(|w| w.delete(Table::Projects, project.as_str().unwrap())).unwrap();
    d.refuse(&d.w.owner, d.args("1", "number"), "not_found", "No such database");
}

// TS: hub/convex/databaseFormulas.ts:11-16: argument validators run before the handler.
#[test]
fn validators_reject_wrong_ids_types_missing_and_unknown_fields() {
    let d = fixture("formula-preview-args");
    for (key, value) in [
        ("databaseId", json!(d.w.ws)),
        ("databaseId", json!("invalid")),
        ("propertyId", Value::Null),
        ("name", json!(1)),
        ("expression", json!(false)),
        ("resultType", json!("title")),
        ("extra", json!(true)),
    ] {
        let mut a = d.args("1", "number");
        a[key] = value;
        assert!(matches!(d.w.call(&d.w.owner, "databaseFormulas:preview", a), Err(AppError::BadArgs(_))));
    }
    for key in ["databaseId", "propertyId", "name", "expression", "resultType"] {
        let mut a = fields(d.args("1", "number"));
        a.remove(key);
        assert!(matches!(d.w.call(&d.w.owner, "databaseFormulas:preview", json!(a)), Err(AppError::BadArgs(_))));
    }
}
