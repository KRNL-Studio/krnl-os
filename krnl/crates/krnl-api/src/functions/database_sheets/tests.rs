//! hub/convex/databaseSheets.test.ts. The sheet is answered from a route table, as the TS tests answer it
//! with a stubbed `fetch`.

use std::sync::{Arc, Mutex, Weak};

use super::*;
use crate::functions::agent_api::tests::{sha256 as key_hash, Studio, World};
use crate::functions::agent_dispatch::tests::{agent_tool, mcp_result, mcp_tool, AgentRoute};
use crate::functions::agent_dispatch::Reply;
use crate::functions::google_sheets::PRIVATE_SHEET;
use crate::outbound::{Response, Routes};
use crate::{App, Identity};

const LINK: &str = "https://docs.google.com/spreadsheets/d/test_sheet/edit#gid=7";
const AS: &str = "codex@test";

/// A change made to the store while the sheet is being fetched.
type During = Box<dyn FnOnce(&App) + Send>;

/// What the stubbed sheet answers next: its CSV or a status, and a change made while it is fetched.
struct Source {
    csv: String,
    status: u16,
    during: Option<During>,
}

struct Fixture {
    w: World,
    s: Studio,
    database: String,
    key_id: String,
    key: String,
    source: Arc<Mutex<Source>>,
    routes: Arc<Routes>,
}

fn properties() -> Value {
    json!([{ "id": "title", "name": "Name", "type": "title" }, { "id": "amount", "name": "Amount", "type": "number" }])
}

// TS: hub/convex/databaseSheets.test.ts:19 fixture
fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    let s = w.studio("Sheets");
    let database =
        w.ui("databases:create", json!({ "workspaceId": s.ws, "name": "Leads", "properties": properties() }));
    let (key_id, key) = w.key(&s, "Device");
    let source = Arc::new(Mutex::new(Source {
        csv: "Name,Amount,Unknown\nAcme,25,a@example.com\nBee,40,b@example.com".into(),
        status: 200,
        during: None,
    }));
    let (sheet, app) = (source.clone(), Arc::downgrade(&w.app));
    let routes = w.app.outbound.route(Routes::new().on("", move |_| Ok(answer(&sheet, &app))));
    Fixture { w, s, database: database.as_str().unwrap().into(), key_id, key, source, routes }
}

fn answer(source: &Mutex<Source>, app: &Weak<App>) -> Response {
    let during = source.lock().unwrap().during.take();
    if let (Some(during), Some(app)) = (during, app.upgrade()) {
        during(&app);
    }
    let s = source.lock().unwrap();
    if s.status != 200 {
        return Response::new(s.status, "");
    }
    Response::new(200, s.csv.as_str()).with_header("content-type", "text/csv")
}

impl Fixture {
    fn set_csv(&self, csv: &str) {
        self.source.lock().unwrap().csv = csv.into();
    }

    fn during(&self, change: impl FnOnce(&App) + Send + 'static) {
        self.source.lock().unwrap().during = Some(Box::new(change));
    }

    fn fetched(&self) -> usize {
        self.routes.seen().len()
    }

    /// `db_import_sheet` through the dispatcher, with the fixture's request under `more`.
    fn send(&self, more: Value, agent: &str) -> Reply {
        let mut a = json!({ "database": self.database, "sheet_link": LINK, "key_property": "Name" });
        for (k, v) in more.as_object().unwrap() {
            a[k] = v.clone();
        }
        self.w.dispatch(&self.key, agent, "db_import_sheet", a)
    }

    fn call(&self, more: Value) -> Value {
        match self.send(more.clone(), AS) {
            Reply::Result(v) => v,
            other => panic!("{more}: {other:?}"),
        }
    }

    fn refused(&self, more: Value, agent: &str) -> (String, String) {
        match self.send(more.clone(), agent) {
            Reply::Refused { code, message, .. } => (code, message),
            other => panic!("{more}: {other:?}"),
        }
    }

    fn code(&self, more: Value) -> String {
        self.refused(more, AS).0
    }

    fn rows(&self) -> Vec<Value> {
        let view = self.w.ui("databases:view", json!({ "databaseId": self.database, "request": { "limit": 500 } }));
        view["rows"].as_array().unwrap().clone()
    }

    fn db(&self, id: &str) -> Value {
        self.w.ui("databases:get", json!({ "databaseId": id }))["database"].clone()
    }

    fn load(&self, who: &Identity, database: &str) -> AppResult<Value> {
        self.w.ui_as(who, "databaseSheets:load", json!({ "databaseId": database, "link": LINK }))
    }
}

/// Whether `value` has each field of `expected`, as `toMatchObject` asks.
fn matches(value: &Value, expected: Value) {
    for (k, v) in expected.as_object().unwrap() {
        assert_eq!(&value[k.as_str()], v, "{k} in {value}");
    }
}

fn message(e: AppError) -> String {
    match e {
        AppError::App { message, .. } => message,
        other => panic!("not an app error: {other:?}"),
    }
}

// TS: hub/convex/databaseSheets.test.ts:60
#[test]
fn headers_are_mapped_unknown_columns_reported_and_reimports_upsert_without_touching_unchanged_rows() {
    let f = fixture("sheets-map");
    let tool = krnl_mcp::kit_tools().iter().find(|t| t.name == "db_import_sheet").unwrap();
    assert_eq!((tool.action.as_str(), tool.read_only), ("db_import_sheet", false));
    assert_eq!(tool.input_schema["required"], json!(["database", "sheet_link"]));
    let first = f.call(json!({}));
    matches(&first, json!({ "added": 2, "updated": 0, "count": 2, "unknownColumns": ["Unknown"], "cursor": null }));
    let original = f.rows()[0].clone();
    matches(&f.call(json!({})), json!({ "added": 0, "updated": 0, "count": 0 }));
    assert_eq!(f.rows()[0]["editedAt"], original["editedAt"]);
    f.set_csv("Name,Amount\nAcme,75\nBee,40");
    matches(&f.call(json!({})), json!({ "added": 0, "updated": 1, "count": 1 }));
    let amounts: Vec<Value> = f.rows().iter().map(|r| r["values"]["amount"].clone()).collect();
    assert_eq!(amounts, [json!(75), json!(40)]);
    assert_eq!(f.db(&f.database)["properties"].as_array().unwrap().len(), 2);
    assert_eq!(f.call(json!({ "create_properties": true }))["createdProperties"], json!([]));
}

// TS: hub/convex/databaseSheets.test.ts:77
#[test]
fn new_properties_are_inferred_only_when_asked_and_a_dry_run_changes_nothing() {
    let f = fixture("sheets-infer");
    let preview = f.call(json!({ "create_properties": true, "dry_run": true }));
    matches(&preview, json!({ "dryRun": true, "count": 2, "createdProperties": ["Unknown"] }));
    assert!(f.rows().is_empty());
    assert_eq!(f.db(&f.database)["properties"].as_array().unwrap().len(), 2);
    let result = f.call(json!({ "create_properties": true, "confirmation": preview["confirmation"] }));
    matches(&result, json!({ "added": 2, "dryRun": false, "createdProperties": ["Unknown"] }));
    let schema = f.db(&f.database)["properties"].clone();
    let property = schema.as_array().unwrap().iter().find(|p| p["name"] == "Unknown").unwrap().clone();
    assert_eq!(property["type"], "email");
    assert_eq!(f.rows()[0]["values"][property["id"].as_str().unwrap()], "a@example.com");
    matches(&f.call(json!({ "create_properties": true })), json!({ "count": 0, "createdProperties": [] }));
}

// TS: hub/shared/databaseCsv.ts:63 and hub/convex/lib/databaseValues.ts:216-235.
#[test]
fn invalid_cells_are_reported_in_csv_column_order() {
    let mut f = fixture("sheets-validation-order");
    let database = f.w.ui(
        "databases:create",
        json!({"workspaceId": f.s.ws, "name": "Contacts", "properties": [
            {"id": "title", "name": "Name", "type": "title"},
            {"id": "aUrl", "name": "URL", "type": "url"},
            {"id": "zEmail", "name": "Email", "type": "email"}
        ]}),
    );
    f.database = database.as_str().unwrap().into();
    for (csv, error) in [
        ("Name,Email,URL\nAcme,invalid,ftp://example.com", "Invalid email"),
        ("Name,URL,Email\nAcme,ftp://example.com,invalid", "Use an http or https URL"),
    ] {
        f.set_csv(csv);
        assert_eq!(f.refused(json!({}), AS), ("bad_request".into(), error.into()));
    }
    assert!(f.rows().is_empty());
}

// TS: hub/shared/databaseCsv.ts:35-37 and hub/shared/databases.ts:245-251.
#[test]
fn new_columns_infer_double_sign_text_and_validate_colonless_offset_dates() {
    let f = fixture("sheets-inference-grammar");
    f.set_csv("Name,Offset date\nAcme,2026-11-20T12:34+0530");
    assert_eq!(
        f.refused(json!({"create_properties": true}), AS),
        ("bad_request".into(), "Offset date needs a valid date or range".into())
    );
    assert!(f.rows().is_empty());

    f.set_csv("Name,Double sign\nAcme,--1");
    let result = f.call(json!({"create_properties": true}));
    assert_eq!(result["added"], 1);
    let schema = f.db(&f.database)["properties"].clone();
    let p = schema.as_array().unwrap().iter().find(|p| p["name"] == "Double sign").unwrap();
    assert_eq!(p["type"], "text");
    assert_eq!(f.rows()[0]["values"][p["id"].as_str().unwrap()], "--1");
}

// TS: hub/convex/databaseSheets.test.ts:92
#[test]
fn past_fifty_changed_rows_each_page_is_previewed_in_one_undo_batch_and_a_changed_sheet_is_refused() {
    let f = fixture("sheets-pages");
    let many = format!("Name,Amount\n{}", (0..551).map(|i| format!("Lead {i},{i}")).collect::<Vec<_>>().join("\n"));
    f.set_csv(&many);
    let preview = f.call(json!({ "batch_id": "sheet-batch" }));
    matches(&preview, json!({ "dryRun": true, "count": 500, "processed": 500, "totalMatched": 551 }));
    assert!(f.rows().is_empty());
    let first = f.call(json!({ "batch_id": "sheet-batch", "confirmation": preview["confirmation"] }));
    matches(&first, json!({ "added": 500, "dryRun": false, "batchId": "sheet-batch", "cursor": preview["cursor"] }));
    let page = json!({ "cursor": first["cursor"], "batch_id": first["batchId"] });
    f.set_csv("Name,Amount\nChanged,99");
    assert_eq!(f.code(page.clone()), "conflict");
    f.set_csv(&many);
    let last = f.call(page.clone());
    matches(&last, json!({ "dryRun": true, "count": 51, "processed": 51, "cursor": null }));
    let mut confirm = page;
    confirm["confirmation"] = last["confirmation"].clone();
    matches(&f.call(confirm), json!({ "added": 51, "cursor": null }));
    assert_eq!(f.db(&f.database)["rowCount"], 551);
    let created: std::collections::HashSet<String> =
        f.w.app
            .store
            .read(|r| {
                let range = Index::get(Table::DatabaseChanges, "by_databaseId_and_batchId")?
                    .eq("databaseId", f.database.as_str())
                    .eq("batchId", "sheet-batch");
                Ok(take_rows(r.walk(&range, Order::Asc, None)?, 2000))
            })
            .unwrap()
            .into_iter()
            .filter(|c| c["propertyId"] == "__created")
            .map(|c| str_of(&c, "rowId").to_owned())
            .collect();
    assert_eq!(created.len(), 551);
}

// TS: hub/convex/databaseSheets.test.ts:119
#[test]
fn one_undo_batch_restores_the_upserts_and_archives_the_additions() {
    let f = fixture("sheets-undo");
    f.w.ui("databases:rowsAdd", json!({ "databaseId": f.database, "rows": [{ "title": "Acme", "amount": 100 }] }));
    let imported = f.call(json!({}));
    matches(&imported, json!({ "updated": 1, "added": 1 }));
    let undo = f.w.ui(
        "databases:undo",
        json!({ "databaseId": f.database, "batchId": imported["batchId"], "undoId": "sheet-undo" }),
    );
    assert_eq!(undo["cursor"], Value::Null);
    let values: Vec<Value> = f.rows().iter().map(|r| r["values"].clone()).collect();
    assert_eq!(values, [json!({ "title": "Acme", "amount": 100 })]);
}

// TS: hub/convex/databaseSheets.test.ts:132
#[test]
fn exactly_fifty_changed_rows_apply_at_once_and_repeated_keys_coalesce() {
    let f = fixture("sheets-fifty");
    let rows = (0..50).map(|i| format!("Lead {i},{i}")).collect::<Vec<_>>().join("\n");
    f.set_csv(&format!("Name,Amount\n{rows}\nLead 0,99"));
    matches(&f.call(json!({})), json!({ "count": 50, "added": 50, "processed": 51, "dryRun": false }));
    assert_eq!(f.rows()[0]["values"]["amount"], 99);
}

// TS: hub/convex/databaseSheets.test.ts:138
#[test]
fn malformed_csv_and_unmatched_headers_are_clear_bad_requests_that_write_nothing() {
    let f = fixture("sheets-malformed");
    f.set_csv("Name,Amount\n\"unterminated");
    let (code, refusal) = f.refused(json!({}), AS);
    assert!(code == "bad_request" && refusal.contains("CSV"), "{code}: {refusal}");
    f.set_csv("Name,Amount\nAcme,wrong");
    assert_eq!(f.code(json!({})), "bad_request");
    f.set_csv("Unknown\nAcme");
    let (code, refusal) = f.refused(json!({}), AS);
    assert!(code == "bad_request" && refusal.contains("Unknown columns: Unknown"), "{code}: {refusal}");
    assert!(f.rows().is_empty());
}

// TS: hub/convex/databaseSheets.test.ts:150
#[test]
fn a_confirmation_binds_caller_source_schema_target_rows_and_expiry_and_is_used_once() {
    let f = fixture("sheets-confirm");
    let preview = f.call(json!({ "dry_run": true }));
    let confirm = json!({ "confirmation": preview["confirmation"] });
    assert_eq!(f.refused(confirm.clone(), "claude-code@test").0, "conflict");
    f.set_csv("Name,Amount\nAcme,26");
    assert_eq!(f.code(confirm.clone()), "conflict");
    f.set_csv("Name,Amount,Unknown\nAcme,25,a@example.com\nBee,40,b@example.com");
    let mut more = properties();
    more.as_array_mut().unwrap().push(json!({ "id": "notes", "name": "Notes", "type": "text" }));
    f.w.ui("databases:properties", json!({ "databaseId": f.database, "properties": more }));
    assert_eq!(f.code(confirm), "conflict");
    let fresh = f.call(json!({ "dry_run": true }));
    f.w.ui("databases:rowsAdd", json!({ "databaseId": f.database, "rows": [{ "title": "Acme", "amount": 100 }] }));
    assert_eq!(f.code(json!({ "confirmation": fresh["confirmation"] })), "conflict");
    let expired = f.call(json!({ "dry_run": true }));
    f.w.patch(Table::DatabaseConfirmations, expired["confirmation"].as_str().unwrap(), json!({ "expiresAt": 0 }));
    assert_eq!(f.code(json!({ "confirmation": expired["confirmation"] })), "conflict");
    let current = f.call(json!({ "dry_run": true }));
    assert_eq!(f.call(json!({ "confirmation": current["confirmation"] }))["updated"], 1);
    assert_eq!(f.code(json!({ "confirmation": current["confirmation"] })), "conflict");
}

// TS: hub/convex/databaseSheets.test.ts:174
#[test]
fn a_fetch_needs_edit_access_keys_can_be_denied_and_access_is_checked_again_after_it() {
    let f = fixture("sheets-access");
    let user = f.w.put(Table::Users, json!({ "tokenIdentifier": "local|viewer", "name": "Viewer" }));
    let member = f.w.put(
        Table::Members,
        json!({ "workspaceId": f.s.ws, "userId": user, "name": "Viewer", "kind": "human", "role": "member" }),
    );
    let view_only = json!({ "docs": "view", "chat": "none", "issues": "none", "boards": "none", "agents": "none" });
    f.w.put(Table::Grants, json!({ "workspaceId": f.s.ws, "memberId": member, "perms": view_only }));
    let viewer = Identity { token_identifier: "local|viewer".into(), name: "Viewer".into(), email: String::new() };
    let refused = message(f.load(&viewer, &f.database).unwrap_err());
    assert!(refused.contains("edit"), "{refused}");
    assert_eq!(f.fetched(), 0);
    let (denied, denied_key) = f.w.key(&f.s, "Viewer key");
    f.w.patch(Table::ApiKeys, &denied, json!({ "perms": view_only }));
    let a = json!({ "database": f.database, "sheet_link": LINK, "key_property": "Name" });
    let Reply::Refused { code, .. } = f.w.dispatch(&denied_key, "viewer@test", "db_import_sheet", a) else { panic!() };
    assert_eq!(code, "forbidden");
    assert_eq!(f.fetched(), 0);
    let key_id = f.key_id.clone();
    f.during(move |app| {
        app.store.write(|w| w.patch(Table::ApiKeys, &key_id, fields(json!({ "revoked": true }))).map(|_| ())).unwrap();
    });
    f.set_csv("Name,Amount\nAcme,25");
    assert_eq!(f.code(json!({})), "unauthorized");
    assert!(f.rows().is_empty());
}

// TS: hub/convex/databaseSheets.test.ts:218
#[test]
fn the_fetch_budget_is_kept_per_member_across_databases() {
    let f = fixture("sheets-budget");
    let other = f.w.ui("databases:create", json!({ "workspaceId": f.s.ws, "name": "Other" }));
    let me = f.w.app.identity.clone();
    for i in 0..20 {
        let database = if i % 2 == 1 { other.as_str().unwrap() } else { f.database.as_str() };
        f.load(&me, database).unwrap();
    }
    let refused = message(f.load(&me, &f.database).unwrap_err());
    assert!(refused.contains("Too many sheet requests"), "{refused}");
    assert_eq!(f.fetched(), 20);
}

// TS: hub/convex/databaseSheets.test.ts:228
#[test]
fn a_private_sheet_gives_agents_and_people_the_same_instructions() {
    let f = fixture("sheets-private");
    f.source.lock().unwrap().status = 403;
    let Reply::Refused { code, message: refusal, status, .. } = f.send(json!({}), AS) else { panic!() };
    assert_eq!((code.as_str(), refusal.as_str(), status), ("forbidden", PRIVATE_SHEET, 403));
    let me = f.w.app.identity.clone();
    assert_eq!(message(f.load(&me, &f.database).unwrap_err()), PRIVATE_SHEET);
}

// TS: hub/convex/databaseSheets.test.ts:236
#[test]
fn private_folders_and_grants_are_checked_again_before_a_confirmed_import() {
    let f = fixture("sheets-folder");
    let project = f.w.ui("projects:create", json!({ "workspaceId": f.s.ws, "name": "Sales" }));
    let folder = f.w.ui("folders:create", json!({ "projectId": project, "name": "Private" }));
    let hidden = f.w.ui(
        "databases:create",
        json!({ "workspaceId": f.s.ws, "projectId": project, "folderId": folder, "name": "Restricted", "properties": properties() }),
    );
    let preview = f.call(json!({ "database": hidden, "dry_run": true }));
    assert_eq!(preview["dryRun"], true);
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [] }));
    let before = f.fetched();
    assert_eq!(f.code(json!({ "database": hidden, "confirmation": preview["confirmation"] })), "not_found");
    assert_eq!(f.fetched(), before);
    assert_eq!(f.db(hidden.as_str().unwrap())["rowCount"], 0);
}

// TS: hub/convex/databaseSheets.test.ts:257
#[test]
fn a_confirmation_binds_the_resolved_relation_ids_not_a_row_title() {
    let f = fixture("sheets-relation");
    let target = f.w.ui("databases:create", json!({ "workspaceId": f.s.ws, "name": "Companies" }));
    let original = f.w.ui("databases:rowsAdd", json!({ "databaseId": target, "rows": [{ "title": "Acme" }] }));
    let mut schema = properties();
    schema.as_array_mut().unwrap().push(json!({
        "id": "company", "name": "Company", "type": "relation",
        "settings": { "relation": { "databaseId": target, "twoWay": false } },
    }));
    f.w.ui("databases:properties", json!({ "databaseId": f.database, "properties": schema }));
    f.set_csv("Name,Amount,Company\nLead,25,Acme");
    let preview = f.call(json!({ "dry_run": true }));
    f.w.ui(
        "databases:rowsUpdate",
        json!({ "databaseId": target, "edits": [{ "rowId": original["ids"][0], "values": { "title": "Renamed" } }] }),
    );
    f.w.ui("databases:rowsAdd", json!({ "databaseId": target, "rows": [{ "title": "Acme" }] }));
    assert_eq!(f.code(json!({ "confirmation": preview["confirmation"] })), "conflict");
    assert!(f.rows().is_empty());
}

/// The checks before `apply`'s, in its order, with the words today's backend uses.
#[test]
fn each_argument_is_refused_in_order_with_todays_words() {
    let f = fixture("sheets-args");
    let refused = |more: Value| f.refused(more, AS).1;
    assert_eq!(refused(json!({ "database": 5 })), "Invalid database");
    assert_eq!(refused(json!({ "sheet_link": "" })), "Invalid sheet link");
    assert_eq!(refused(json!({ "tab": null })), "Invalid tab");
    assert_eq!(refused(json!({ "database": "nope" })), "No such database");
    assert_eq!(f.fetched(), 0);
    assert_eq!(
        refused(json!({ "sheet_link": "https://example.com/x" })),
        "Paste a Google Sheets link from docs.google.com/spreadsheets/d/…"
    );
    assert_eq!(refused(json!({ "dry_run": "yes" })), "dry_run must be a boolean");
    assert_eq!(refused(json!({ "cursor": "500:abc" })), "Invalid import cursor");
    let hash = key_hash("Name,Amount,Unknown\nAcme,25,a@example.com\nBee,40,b@example.com");
    assert_eq!(refused(json!({ "cursor": format!("250:{hash}") })), "Invalid import cursor");
    assert_eq!(refused(json!({ "cursor": format!("500:{hash}") })), "Import cursor is past the last row");
    assert_eq!(
        refused(json!({ "cursor": format!("0:{}", "0".repeat(64)) })),
        "The sheet changed between batches. Start a new import."
    );
    assert_eq!(refused(json!({ "key_property": 5 })), "Invalid key property");
    assert_eq!(refused(json!({ "key_property": "Unknown" })), "Choose an imported key property");
    assert_eq!(refused(json!({ "batch_id": 5 })), "Invalid batch ID");
    assert_eq!(
        refused(json!({ "confirmation": "nope" })),
        "The sheet or database changed. Preview this exact import again."
    );
    let Reply::Refused { code, message, status, .. } = f.w.dispatch(&f.key, AS, "db_import_sheet", json!([1])) else {
        panic!()
    };
    assert_eq!((code.as_str(), message.as_str(), status), ("bad_request", "args must be an object", 400));
}

// TS: hub/convex/databaseSheets.test.ts:283-321
#[tokio::test]
async fn oauth_write_scope_is_required_and_revoked_grants_cannot_finish_a_fetched_import() {
    let f = fixture("sheets-oauth");
    let member = f.w.first(Table::Members, &[("workspaceId", json!(f.s.ws)), ("kind", json!("human"))]).unwrap();
    let grant = f.w.put(
        Table::McpGrants,
        json!({ "clientId": "test-client", "userId": member["userId"], "memberId": member["_id"],
                "workspaceId": f.s.ws, "scope": "read", "resource": "https://atlas.test/api/mcp",
                "createdAt": now_ms() }),
    );
    const TOKEN: &str = "test-oauth-token";
    let token_hash = key_hash(TOKEN);
    f.w.put(
        Table::McpTokens,
        json!({ "tokenHash": token_hash, "grantId": grant, "kind": "access", "family": "test-family",
                "expiresAt": now_ms() + 60_000.0 }),
    );
    let nobody = crate::functions::prosemirror::nobody();
    let args = json!({ "database": f.database, "sheet_link": LINK, "key_property": "Name" });
    let call = || {
        let req = Request {
            token_hash: "",
            agent: "",
            args: &args,
            grant_token_hash: None,
            mcp_token_hash: Some(&token_hash),
        };
        super::call(&ActionCtx::new(&f.w.app, Some(&nobody)), &req)
    };
    assert!(message(call().unwrap_err()).contains("write scope"));
    let action = "db_import_sheet";
    let app = &f.w.app;
    let (status, reply) = mcp_tool(app, TOKEN, None, action, args.clone()).await;
    assert_eq!(
        (status, &reply["error"]),
        (
            403,
            &json!({
                "code": -32602, "message": "OAuth write scope is required"
            })
        )
    );
    assert_eq!(f.fetched(), 0);

    let invalid = "wrong-device-key";
    let (status, reply) = agent_tool(app, invalid, AS, action, args.clone()).await;
    assert_eq!(status, 401, "{reply}");
    assert_eq!(reply["error"]["code"], "unauthorized");
    let (status, reply) = mcp_tool(app, invalid, Some(AS), action, args.clone()).await;
    assert_eq!(status, 401, "{reply}");
    assert_eq!(f.fetched(), 0);

    let scoped = f.w.studio("Another workspace");
    let other = f.w.ui(
        "databases:create",
        json!({ "workspaceId": scoped.ws, "name": "Other leads",
        "properties": properties() }),
    );
    let (id, _) = f.w.key(&f.s, "Read only");
    f.w.patch(Table::ApiKeys, &id, json!({ "scope": { "projects": [], "level": "read", "expiresAt": 4.0e12 } }));
    let readonly = f.w.raw_key("Read only");
    let (status, reply) = agent_tool(app, &readonly, AS, action, args.clone()).await;
    let denied = "level: this workspace API key is read-only, so it cannot use db_import_sheet";
    assert_eq!((status, &reply["error"]), (403, &json!({ "code": "forbidden", "message": denied })));
    assert_eq!(AgentRoute::Mcp.call(app, &readonly, AS, action, args.clone()).await.unwrap_err(), denied);

    f.w.patch(Table::McpGrants, &grant, json!({ "scope": "write" }));
    let mut elsewhere = args.clone();
    elsewhere["database"] = other;
    let (status, reply) = mcp_tool(app, TOKEN, None, action, elsewhere).await;
    assert_eq!(mcp_result(status, &reply), Err("KRNL OS denied or could not complete this request.".into()));
    assert_eq!(f.fetched(), 0);

    let device = f.w.raw_key("Device");
    let mut preview = args.clone();
    preview["dry_run"] = json!(true);
    for route in [AgentRoute::Http, AgentRoute::Mcp] {
        let answer = route.call(app, &device, AS, action, preview.clone()).await.unwrap();
        matches(&answer, json!({ "dryRun": true, "count": 2 }));
        assert!(f.rows().is_empty());
    }
    let (status, reply) = mcp_tool(app, TOKEN, None, action, args.clone()).await;
    matches(&mcp_result(status, &reply).unwrap(), json!({ "added": 2 }));
    let revoked = grant.clone();
    f.during(move |app| {
        let patch = fields(json!({ "revokedAt": now_ms() }));
        app.store.write(|w| w.patch(Table::McpGrants, &revoked, patch).map(|_| ())).unwrap();
    });
    f.set_csv("Name,Amount\nAcme,100");
    assert!(message(call().unwrap_err()).contains("invalid or expired"));
    assert_eq!(f.rows()[0]["values"]["amount"], json!(25));
    let fetched = f.fetched();
    let (status, reply) = mcp_tool(app, TOKEN, None, action, args).await;
    assert_eq!(status, 401, "{reply}");
    assert_eq!(f.fetched(), fetched);
}
