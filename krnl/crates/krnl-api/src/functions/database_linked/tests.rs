//! hub/convex/databaseLinked.test.ts and linked query answers in databaseCombined.test.ts,
//! databasePersonal.test.ts and hub/tests/backend.test.ts. Block writes and descriptions still
//! reach existing unported paths. Tests needing them are ignored or state the omitted assertions.

use super::*;
use crate::functions::database_computed::sync_stored_computed;
use crate::functions::database_subitems::set_parent_for;
use crate::functions::docs_node;
use crate::functions::world::{person, World};
use crate::rpc::ActionCtx;
use crate::Identity;
use krnl_core::AppResult;
use krnl_docs::document::{blocks_node, document_blocks, document_markdown};
use krnl_store::Write;

struct Fixture {
    w: World,
    db: String,
    view: String,
    doc: String,
}

fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    let db = w.ok(&w.owner, "databases:create", json!({"workspaceId":w.ws,"name":"Pipeline"}));
    let view = w.ok(&w.owner, "databases:get", json!({"databaseId":db}))["views"][0]["_id"].clone();
    let doc = w.ok(&w.owner, "docs:create", json!({"workspaceId":w.ws,"title":"Dashboard"}));
    for job in crate::scheduler::run_due(&w.app, now_ms() + 1.0).unwrap().actions {
        job.join().unwrap();
    }
    Fixture {
        w,
        db: db.as_str().unwrap().into(),
        view: view.as_str().unwrap().into(),
        doc: doc.as_str().unwrap().into(),
    }
}

impl Fixture {
    fn args(&self, config: Value) -> Value {
        json!({"docId":self.doc,"databaseId":self.db,"viewId":self.view,"config":config})
    }
    fn open(&self, config: Value) -> Value {
        self.w.ok(&self.w.owner, "databaseLinked:open", self.args(config))
    }
    fn get(&self) -> Value {
        self.w.ok(&self.w.owner, "databases:get", json!({"databaseId":self.db}))
    }
    fn read(&self) -> Value {
        docs_node::read_document(&ActionCtx::new(&self.w.app, Some(&self.w.owner)), json!({"docId":self.doc})).unwrap()
    }
    fn write(&self, blocks: Value, revision: &Value) -> AppResult<Value> {
        docs_node::write_document(
            &ActionCtx::new(&self.w.app, Some(&self.w.owner)),
            json!({
                "docId":self.doc,"blocks":blocks,"expectedRevision":revision
            }),
        )
    }
    fn linked(&self, config: Value) -> Value {
        json!({"id":"linked","type":"databaseView","props":{
            "databaseId":self.db,"viewId":self.view,"config":config
        }})
    }
    fn transaction(&self, f: impl FnOnce(&Ctx, &Write) -> AppResult<()>) {
        let ctx = Ctx::new(&self.w.app, &self.w.owner);
        self.w.app.store.write(|w| f(&ctx, w).map_err(anyhow::Error::from)).unwrap();
    }
    fn prepare(&self, config: Value) {
        self.w.ok(&self.w.owner, "databases:prepareView", json!({"databaseId":self.db,"request":config}));
    }
    fn nest(&self, ids: &Value) {
        self.transaction(|ctx, w| {
            let me = w.get(Table::Members, &self.w.me)?.unwrap();
            set_parent_for(
                ctx,
                w,
                &me,
                &self.db,
                ids[1].as_str().unwrap(),
                Some(ids[0].as_str().unwrap()),
                "linked-parent",
            )
        });
    }
}

fn view_member(w: &World) -> (Identity, String) {
    let who = person("viewer");
    let user = w.put(Table::Users, json!({"tokenIdentifier":who.token_identifier,"name":who.name}));
    let member =
        w.put(Table::Members, json!({"workspaceId":w.ws,"userId":user,"name":who.name,"kind":"human","role":"member"}));
    w.put(
        Table::Grants,
        json!({"workspaceId":w.ws,"memberId":member,"perms":{
            "docs":"view","chat":"none","issues":"none","boards":"none","agents":"none"
        }}),
    );
    (who, member)
}

fn refusal(result: AppResult<Value>, code: &str, message: &str) {
    assert_eq!(result.unwrap_err().to_result()["errorData"], json!({"code":code,"message":message}));
}

// TS: hub/convex/databaseLinked.test.ts:8. Full stored/exported block round trip. Block validation
// and describe are existing unported paths; this test retains the TS assertions for that work.
#[test]
#[ignore = "checkLinkedBlocks and describe still stop at linked databases"]
fn a_page_never_stores_a_linked_database_name_or_url() {
    let f = fixture("linked-stored");
    f.w.patch(Table::Databases, &f.db, json!({"name":"Private pipeline"}));
    f.write(json!([f.linked(json!("{}"))]), &f.read()["revision"]).unwrap();
    let exported = f.w.ok(&f.w.owner, "knowledge:exportPage", json!({"docId":f.doc}));
    assert_eq!(exported["blocks"][0]["props"]["databaseName"], "Private pipeline");
    f.write(exported["blocks"].clone(), &f.read()["revision"]).unwrap();
    let stored = f.w.ok(&f.w.owner, "docs:get", json!({"docId":f.doc}))["doc"].clone();
    assert!(!stored["blocks"].to_string().contains("Private pipeline"));
    assert!(!stored["blocks"].to_string().contains("/databases/"));
    assert!(!stored["markdown"].as_str().unwrap().contains("Private pipeline"));
    assert_eq!(stored["blocks"][0]["props"]["databaseId"], f.db);
    assert_eq!(stored["blocks"][0]["props"]["databaseName"], "");
}

// TS: hub/convex/databaseLinked.test.ts:30. Ports the linked query's filtered initial rows and
// unchanged source config, plus derived-prop stripping. Agent writes/reads and exports need the
// existing checkLinkedBlocks/describe ports to handle references, and are left out.
#[test]
fn linked_reads_use_local_settings_without_changing_source_settings() {
    let f = fixture("linked-settings");
    f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":f.db,"rows":[{"title":"Acme"},{"title":"Bee"}]}));
    let config = json!({"filters":{"propertyId":"title","op":"equals","value":"Acme"},"visibleProperties":["title"]});
    let node = blocks_node(&json!([f.linked(json!(config.to_string()))])).unwrap();
    let blocks = document_blocks(&node).unwrap();
    for key in ["databaseName", "viewName", "url"] {
        assert_eq!(blocks[0]["props"][key], "");
    }
    assert_eq!(blocks[0]["props"]["databaseId"], f.db);
    assert_eq!(blocks[0]["props"]["viewId"], f.view);
    assert!(document_markdown(&node).unwrap().contains(&f.db));
    let linked = f.open(config.clone());
    assert_eq!(linked["status"], "ready");
    assert_eq!(linked["views"][0]["config"]["filters"], config["filters"]);
    assert_eq!(
        linked["initial"]["rows"].as_array().unwrap().iter().map(|r| r["values"]["title"].clone()).collect::<Vec<_>>(),
        vec![json!("Acme")]
    );
    assert_eq!(f.get()["views"][0]["config"], json!({}));
}

// TS: hub/convex/databaseLinked.test.ts:86. Ports picker/open ACL answers and the outside caller's
// doc refusal. The linked write and redacted Markdown read need checkLinkedBlocks/describe.
#[test]
fn linked_reads_and_picker_enforce_source_acl_and_doc_access() {
    let f = fixture("linked-acl");
    let (viewer, _) = view_member(&f.w);
    let project = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Project"}));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":project,"name":"Secret"}));
    f.w.patch(Table::Databases, &f.db, json!({"projectId":project,"folderId":folder,"name":"Secret pipeline"}));
    f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":f.db,"rows":[{"title":"Secret lead"}]}));
    assert_eq!(f.w.ok(&viewer, "databaseLinked:open", f.args(json!({})))["status"], "ready");
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    assert_eq!(f.w.ok(&viewer, "databaseLinked:open", f.args(json!({}))), json!({"status":"no_access"}));
    assert_eq!(f.w.ok(&viewer, "databaseLinked:picker", json!({"workspaceId":f.w.ws})), json!([]));
    refusal(
        f.w.call(&person("outside"), "databaseLinked:open", f.args(json!({}))),
        "forbidden",
        "You are not in this workspace",
    );
}

// TS: hub/convex/databaseLinked.test.ts:140. The placeholder save and following text are covered.
// A half-configured reference reaches checkLinkedBlocks's existing unported path, so its
// "No such view" assertion and the described read are left out.
#[test]
fn an_unconfigured_database_block_is_an_accepted_placeholder() {
    let f = fixture("linked-placeholder");
    let blocks = json!([
        {"id":"empty","type":"databaseView","props":{"databaseId":"","viewId":"","config":"{}"}},
        {"id":"text","type":"paragraph","content":[{"type":"text","text":"Still saving","styles":{}}]}
    ]);
    let saved = f.write(blocks, &f.read()["revision"]).unwrap();
    assert!(saved["markdown"].as_str().unwrap().contains("Still saving"));
    let stored = f.w.ok(&f.w.owner, "docs:get", json!({"docId":f.doc}));
    assert_eq!(stored["doc"]["blocks"][0]["props"]["databaseId"], "");
}

// TS: hub/convex/databaseLinked.test.ts:166. These exact refusals cannot be reached until the
// existing checkLinkedBlocks port handles references; no substitute refusal is asserted.
#[test]
#[ignore = "checkLinkedBlocks still stops before linked config validation"]
fn linked_view_settings_that_are_not_json_text_are_refused() {
    let f = fixture("linked-json");
    let revision = f.read()["revision"].clone();
    refusal(f.write(json!([f.linked(json!("{not json"))]), &revision), "bad_request", "Invalid linked view settings");
    for config in [json!({"visibleProperties":["title"]}), json!(5)] {
        assert_eq!(
            f.write(json!([f.linked(config)]), &revision).unwrap_err().to_result()["errorData"]["code"],
            "bad_request"
        );
    }
}

// TS: hub/convex/databaseLinked.test.ts:140. The half-configured reference's refusal, blocked
// by the existing checkLinkedBlocks implementation before it looks up the view.
#[test]
#[ignore = "checkLinkedBlocks still stops before looking up a linked view"]
fn a_half_configured_database_reference_is_refused() {
    let f = fixture("linked-partial");
    let blocks = json!([{"id":"partial","type":"databaseView","props":{
        "databaseId":f.db,"viewId":"","config":"{}"
    }}]);
    refusal(f.write(blocks, &f.read()["revision"]), "not_found", "No such view");
}

// No TS test reaches null config in open. cleanConfig reads config.settings in TS, which throws;
// its existing Rust port treats null as an empty config. Fixing that helper is outside this unit.
#[test]
#[ignore = "the existing clean_config port accepts null instead of throwing"]
fn open_refuses_null_config() {
    let f = fixture("linked-null-config");
    assert_eq!(f.open(Value::Null), json!({"status":"invalid_config"}));
}

// TS: hub/convex/databasePersonal.test.ts:6. Only databaseLinked picker/open answers are in this
// unit. The personal-view administration/export assertions belong to their modules; the linked
// block write is blocked by checkLinkedBlocks. Views are made through the existing saveView port.
#[test]
fn personal_views_are_creator_only_in_picker_and_open() {
    let f = fixture("linked-personal");
    let (viewer, _) = view_member(&f.w);
    let personal = f.w.ok(
        &viewer,
        "databases:saveView",
        json!({"databaseId":f.db,"name":"My leads","type":"table","visibility":"personal","config":{}}),
    );
    let picker = f.w.ok(&f.w.owner, "databaseLinked:picker", json!({"workspaceId":f.w.ws}));
    assert!(picker[0]["views"].as_array().unwrap().iter().all(|v| v["_id"] != personal));
    let mut args = f.args(json!({}));
    args["viewId"] = personal;
    assert_eq!(f.w.ok(&f.w.owner, "databaseLinked:open", args.clone()), json!({"status":"no_access"}));
    let own = f.w.ok(
        &f.w.owner,
        "databases:saveView",
        json!({"databaseId":f.db,"name":"Owner private","type":"timeline","visibility":"personal","config":{}}),
    );
    args["viewId"] = own;
    assert_eq!(f.w.ok(&viewer, "databaseLinked:open", args), json!({"status":"no_access"}));
}

// TS: hub/convex/databaseCombined.test.ts:6. Ports all linked open answers. prepareView calls
// the existing local-computed helper instead of the blocked linked block write. set_parent_for
// is the existing helper behind the still unregistered setParent mutation. Other API refusals
// at the end of the TS test are outside this unit.
#[test]
fn linked_nested_pages_hydrate_relations_errors_and_local_computed_keys() {
    let f = fixture("linked-combined");
    let target = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Targets"}));
    let targets = f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":target,"rows":[{"title":"Acme"}]}));
    f.w.ok(&f.w.owner, "databases:properties", json!({"databaseId":f.db,"properties":[
        {"id":"title","name":"Name","type":"title"},
        {"id":"amount","name":"Amount","type":"number"},
        {"id":"rel","name":"Company","type":"relation","settings":{"relation":{"databaseId":target}}},
        {"id":"score","name":"Score","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") * 2","resultType":"number"}}},
        {"id":"error","name":"Error","type":"formula","settings":{"formula":{"expression":"1 / 0","resultType":"number"}}},
        {"id":"count","name":"Count","type":"rollup","settings":{"rollup":{"relationId":"rel","operation":"count"}}}
    ]}));
    let ids = f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":f.db,"rows":[{"title":"Parent","amount":9},{"title":"Child","amount":2,"rel":targets["ids"]}]}))["ids"].clone();
    f.nest(&ids);
    let source = f.get()["views"][0].clone();
    let config = json!({"sorts":[{"propertyId":"score","direction":"desc"}],"filters":{"op":"and","filters":[
        {"propertyId":"score","op":"gte","value":4},{"propertyId":"rel","op":"contains","value":"Acme"}
    ]}});
    let unopened = f.open(config.clone());
    assert_eq!(unopened["status"], "ready");
    assert!(unopened.get("initial").is_none());
    f.prepare(config.clone());
    let check = |view: &Value| {
        let mut a = f.args(config.clone());
        a["viewId"] = view.clone();
        let linked = f.w.ok(&f.w.owner, "databaseLinked:open", a);
        assert_eq!(linked["request"]["nested"], true);
        let rows = linked["initial"]["rows"].as_array().unwrap();
        assert_eq!(json!(rows.iter().map(|r| r["_id"].clone()).collect::<Vec<_>>()), ids);
        assert_eq!(rows[0]["contextOnly"], true);
        assert_eq!(rows[1]["relations"]["rel"]["rows"][0]["title"], "Acme");
        assert!(rows[1]["computedErrors"]["error"].as_str().unwrap().contains("finite"));
        assert_eq!(linked["initial"]["total"], 1);
    };
    check(&json!(f.view));
    let personal = f.w.ok(
        &f.w.owner,
        "databases:saveView",
        json!({"databaseId":f.db,"name":"Personal","type":"table","visibility":"personal","config":config}),
    );
    check(&personal);
    f.w.ok(&f.w.owner, "databases:deleteView", json!({"databaseId":f.db,"viewId":personal}));
    check(&json!(f.view));
    assert_eq!(f.get()["views"][0]["config"], source["config"]);
    f.w.patch(Table::Databases, &f.db, json!({"computedLeases":[{"propertyId":"score","expiresAt":0}]}));
    f.transaction(|_, w| sync_stored_computed(w, &f.db));
    assert_eq!(f.get()["database"]["storedComputed"], json!([]));
    f.prepare(config.clone());
    check(&json!(f.view));
    f.w.ok(
        &f.w.owner,
        "databases:rowsUpdate",
        json!({"databaseId":f.db,"edits":[{"rowId":ids[1],"values":{"amount":3}}]}),
    );
    assert_eq!(f.open(config)["initial"]["rows"][1]["values"]["score"], 6);
}

// TS: hub/tests/backend.test.ts:396. Ports the function's initial and updated row answers.
// Client priming, subscriptions, patches and request counts are browser-client behaviour.
#[test]
fn linked_initial_pages_return_updated_rows() {
    let f = fixture("linked-live");
    let ids =
        f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":f.db,"rows":[{"title":"Before"}]}))["ids"].clone();
    assert_eq!(f.open(json!({}))["initial"]["rows"][0]["values"]["title"], "Before");
    f.w.ok(
        &f.w.owner,
        "databases:rowsUpdate",
        json!({"databaseId":f.db,"edits":[{"rowId":ids[0],"values":{"title":"After"}}]}),
    );
    assert_eq!(f.open(json!({}))["initial"]["rows"][0]["values"]["title"], "After");
}

// TS: hub/tests/backend.test.ts:431. Ports the linked function's unprepared/prepared/updated
// nested answers. Client refresh scheduling and request counts are outside this unit.
#[test]
fn linked_nested_pages_return_changed_computed_root_keys() {
    let f = fixture("linked-live-nested");
    f.w.ok(&f.w.owner, "databases:properties", json!({"databaseId":f.db,"properties":[
        {"id":"title","name":"Name","type":"title"},{"id":"amount","name":"Amount","type":"number"},
        {"id":"score","name":"Score","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") * 2","resultType":"number"}}}
    ]}));
    let ids = f.w.ok(
        &f.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":f.db,"rows":[{"title":"Parent","amount":9},{"title":"Matching child","amount":2}]}),
    )["ids"]
        .clone();
    f.nest(&ids);
    let config = json!({"sorts":[{"propertyId":"score","direction":"desc"}],"filters":{"propertyId":"title","op":"contains","value":"Matching"}});
    let unopened = f.open(config.clone());
    assert_eq!(unopened["status"], "ready");
    assert!(unopened.get("initial").is_none());
    f.prepare(config.clone());
    let ready = f.open(config.clone());
    let rows = ready["initial"]["rows"].as_array().unwrap();
    assert_eq!(json!(rows.iter().map(|r| r["_id"].clone()).collect::<Vec<_>>()), ids);
    assert_eq!(rows[1]["nestedKeys"][0], 18);
    f.w.ok(
        &f.w.owner,
        "databases:rowsUpdate",
        json!({"databaseId":f.db,"edits":[{"rowId":ids[0],"values":{"amount":5}}]}),
    );
    let updated = f.open(config);
    let rows = updated["initial"]["rows"].as_array().unwrap();
    assert_eq!(json!(rows.iter().map(|r| r["_id"].clone()).collect::<Vec<_>>()), ids);
    assert_eq!(rows[0]["contextOnly"], true);
    assert_eq!(rows[0]["values"]["score"], 10);
    assert_eq!(rows[1]["nestedKeys"][0], 10);
}

// No TS test reaches these open status branches or their precedence.
#[test]
fn open_checks_source_then_view_then_config() {
    let f = fixture("linked-refusals");
    let missing_view = krnl_core::new_id(Table::DatabaseViews);
    let mut a = f.args(json!({"sorts":"bad"}));
    a["viewId"] = json!(missing_view);
    f.w.patch(Table::Databases, &f.db, json!({"archived":true}));
    assert_eq!(f.w.ok(&f.w.owner, "databaseLinked:open", a.clone()), json!({"status":"no_access"}));
    f.w.patch(Table::Databases, &f.db, json!({"archived":false}));
    assert_eq!(f.w.ok(&f.w.owner, "databaseLinked:open", a.clone()), json!({"status":"missing_view"}));
    a["viewId"] = json!(f.view);
    assert_eq!(f.w.ok(&f.w.owner, "databaseLinked:open", a.clone()), json!({"status":"invalid_config"}));
    for config in [json!({"today":"bad"}), json!({"filters":{"op":"and","filters":null}})] {
        assert_eq!(f.open(config), json!({"status":"invalid_config"}));
    }
    let other_db = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    a["viewId"] = f.w.ok(&f.w.owner, "databases:get", json!({"databaseId":other_db}))["views"][0]["_id"].clone();
    assert_eq!(f.w.ok(&f.w.owner, "databaseLinked:open", a.clone()), json!({"status":"missing_view"}));
    a["databaseId"] = json!(krnl_core::new_id(Table::Databases));
    assert_eq!(f.w.ok(&f.w.owner, "databaseLinked:open", a.clone()), json!({"status":"no_access"}));
    let ws2 = f.w.ok(&f.w.owner, "workspaces:create", json!({"name":"Elsewhere"}));
    let foreign = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":ws2,"name":"Foreign"}));
    a["databaseId"] = foreign;
    assert_eq!(f.w.ok(&f.w.owner, "databaseLinked:open", a.clone()), json!({"status":"no_access"}));
    a["docId"] = json!(krnl_core::new_id(Table::Docs));
    refusal(f.w.call(&f.w.owner, "databaseLinked:open", a), "not_found", "No such doc");
}

// No TS linked test covers a document denied to a workspace member, permission flags or a
// computed dependency refused by open before its optional initial query.
#[test]
fn open_checks_doc_permissions_and_computed_dependencies() {
    let f = fixture("linked-permissions");
    let (viewer, _) = view_member(&f.w);
    let open = f.w.ok(&viewer, "databaseLinked:open", f.args(json!({})));
    assert_eq!((open["canEdit"].clone(), open["canComment"].clone()), (json!(false), json!(false)));
    assert_eq!(
        (f.open(json!({}))["canEdit"].clone(), f.open(json!({}))["canComment"].clone()),
        (json!(true), json!(true))
    );
    let project = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Private"}));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":project,"name":"Private"}));
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    f.w.patch(Table::Docs, &f.doc, json!({"projectId":project,"folderId":folder}));
    refusal(f.w.call(&viewer, "databaseLinked:open", f.args(json!({}))), "forbidden", "You cannot read this doc");
    let public_doc = f.w.ok(&f.w.owner, "docs:create", json!({"workspaceId":f.w.ws,"title":"Public"}));
    let target = f.w.ok(
        &f.w.owner,
        "databases:create",
        json!({"workspaceId":f.w.ws,"projectId":project,"folderId":folder,"name":"Restricted"}),
    );
    f.w.ok(
        &f.w.owner,
        "databases:properties",
        json!({"databaseId":f.db,"properties":[
            {"id":"title","name":"Name","type":"title"},
            {"id":"rel","name":"Company","type":"relation","settings":{"relation":{"databaseId":target}}},
            {"id":"count","name":"Count","type":"rollup","settings":{"rollup":{"relationId":"rel","operation":"count"}}}
        ]}),
    );
    let mut a = f.args(json!({"sorts":[{"propertyId":"count","direction":"asc"}]}));
    a["docId"] = public_doc;
    refusal(f.w.call(&viewer, "databaseLinked:open", a), "forbidden", "Computed filter uses a restricted database");
    assert!(f.get()["database"]["storedComputed"].as_array().is_none_or(|s| s.is_empty()));
}

#[test]
fn picker_walks_past_refused_rows_and_limits_visible_results() {
    let f = fixture("linked-picker-limit");
    f.w.patch(Table::Databases, &f.db, json!({"archived":true}));
    f.transaction(|_, w| {
        for i in 0..1003 {
            w.insert(
                Table::Databases,
                super::super::fields(
                    json!({"workspaceId":f.w.ws,"name":format!("Database {i}"),"properties":[],"archived":i < 2}),
                ),
            )?;
        }
        Ok(())
    });
    let picker = f.w.ok(&f.w.owner, "databaseLinked:picker", json!({"workspaceId":f.w.ws}));
    let rows = picker.as_array().unwrap();
    assert_eq!(rows.len(), 1000);
    assert_eq!(rows[0]["database"]["name"], "Database 2");
    assert_eq!(rows.last().unwrap()["database"]["name"], "Database 1001");
    assert_eq!(rows[0]["views"], json!([]));
    assert_eq!(f.w.ok(&person("outside"), "databaseLinked:picker", json!({"workspaceId":f.w.ws})), json!([]));
}

#[test]
fn arguments_are_validated_before_access_and_imported_rows_can_lack_optional_fields() {
    let f = fixture("linked-args");
    for (path, a) in [
        ("databaseLinked:picker", json!({"workspaceId":f.w.ws,"extra":true})),
        ("databaseLinked:picker", json!({"workspaceId":f.db})),
        ("databaseLinked:open", json!({"docId":f.doc,"databaseId":f.db,"viewId":f.view})),
        ("databaseLinked:open", json!({"docId":f.doc,"databaseId":f.db,"viewId":f.view,"config":{},"extra":1})),
        ("databaseLinked:open", json!({"docId":f.db,"databaseId":f.db,"viewId":f.view,"config":{}})),
        ("databaseLinked:open", json!({"docId":f.doc,"databaseId":f.doc,"viewId":f.view,"config":{}})),
        ("databaseLinked:open", json!({"docId":f.doc,"databaseId":f.db,"viewId":f.db,"config":{}})),
    ] {
        assert!(matches!(f.w.call(&person("outside"), path, a), Err(AppError::BadArgs(_))));
    }
    f.w.patch(Table::Databases, &f.db, json!({"archived":null,"storedComputed":null}));
    f.w.patch(Table::DatabaseViews, &f.view, json!({"visibility":null,"createdBy":null}));
    assert_eq!(f.open(json!({}))["status"], "ready");
    assert_eq!(f.w.ok(&f.w.owner, "databaseLinked:picker", json!({"workspaceId":f.w.ws})).as_array().unwrap().len(), 1);
}
