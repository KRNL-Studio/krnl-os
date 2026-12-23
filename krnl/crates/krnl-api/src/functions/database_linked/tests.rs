//! hub/convex/databaseLinked.test.ts and linked query answers in databaseCombined.test.ts,
//! databasePersonal.test.ts and hub/tests/backend.test.ts. Linked writes, reader descriptions
//! and exports use their production helpers. Transport omissions are stated at their tests.

use super::*;
use crate::functions::database_computed::sync_stored_computed;
use crate::functions::docs_node;
use crate::functions::world::{person, World};
use crate::rpc::ActionCtx;
use crate::Identity;
use krnl_core::AppResult;
use krnl_docs::blocknote::markdown_to_blocks;
use krnl_docs::document::{blocks_node, document_blocks, document_markdown, without_derived_link_props};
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
    fn check(&self, blocks: Value, previous: Value) -> AppResult<Value> {
        self.w
            .app
            .store
            .write(|w| {
                let me = w.get(Table::Members, &self.w.me)?.unwrap();
                super::super::prosemirror::check_linked_blocks(
                    &Ctx::new(&self.w.app, &self.w.owner),
                    w,
                    &me,
                    blocks.as_array().unwrap(),
                    previous.as_array().unwrap(),
                )
                .map(|()| Value::Null)
                .map_err(anyhow::Error::from)
            })
            .map_err(crate::rpc::app_error)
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
        self.w.ok(
            &self.w.owner,
            "databaseSubitems:setParent",
            json!({"databaseId":self.db,"rowId":ids[1],"parentId":ids[0]}),
        );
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

// TS: hub/convex/databaseLinked.test.ts:8. The full stored/exported block round trip.
#[test]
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

// TS: hub/convex/databaseLinked.test.ts:30. Agent reads, the agent's guarded Markdown write,
// export and local query answers.
#[test]
fn linked_reads_use_local_settings_without_changing_source_settings() {
    let f = fixture("linked-settings");
    f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":f.db,"rows":[{"title":"Acme"},{"title":"Bee"}]}));
    let config = json!({"filters":{"propertyId":"title","op":"equals","value":"Acme"},"visibleProperties":["title"]});
    f.write(json!([f.linked(json!(config.to_string()))]), &f.read()["revision"]).unwrap();
    let key = f.w.ok(&f.w.owner, "keys:create", json!({"workspaceId":f.w.ws,"label":"Linked test"}));
    let token = super::super::agent_dispatch::sha256_hex(key["key"].as_str().unwrap());
    let http = |action: &str, args: Value| {
        use super::super::agent_dispatch::{dispatch, Dispatch, Reply};
        match dispatch(
            &f.w.app,
            &Dispatch {
                token_hash: &token,
                agent: "linked-agent",
                action,
                arg_keys: args.as_object().unwrap().keys().cloned().collect(),
                args: &args,
                grant_token_hash: None,
                session: None,
            },
        ) {
            Reply::Result(value) => value,
            other => panic!("{action}: {other:?}"),
        }
    };
    http("checkin", json!({}));
    let current = http("doc_read", json!({"id":f.doc}));
    let exact = http("doc_read", json!({"id":f.doc,"format":"blocks"}));
    assert_eq!(exact["blocks"][0]["type"], "databaseView");
    assert_eq!(exact["blocks"][0]["props"]["databaseId"], f.db);
    assert_eq!(exact["blocks"][0]["props"]["viewId"], f.view);
    let markdown = current["markdown"].as_str().unwrap();
    assert!(markdown.contains("Pipeline · Table"));
    assert!(markdown.contains(&format!("/databases/{}", f.db)));
    let node = blocks_node(&json!(markdown_to_blocks(markdown).unwrap())).unwrap();
    let blocks = document_blocks(&node).unwrap();
    for key in ["databaseName", "viewName", "url"] {
        assert_eq!(blocks[0]["props"][key], "");
    }
    assert_eq!(blocks[0]["props"]["databaseId"], f.db);
    assert_eq!(blocks[0]["props"]["viewId"], f.view);
    assert!(document_markdown(&node).unwrap().contains(&f.db));
    http("doc_write", json!({"id":f.doc,"markdown":markdown,"expectedRevision":current["revision"]}));
    let exported = f.w.ok(&f.w.owner, "knowledge:exportPage", json!({"docId":f.doc}));
    assert_eq!(exported["blocks"][0]["type"], "databaseView");
    assert_eq!(exported["blocks"][0]["props"]["databaseId"], f.db);
    assert_eq!(exported["blocks"][0]["props"]["viewId"], f.view);
    assert_eq!(exported["blocks"][0]["props"]["config"], config.to_string());
    assert_eq!(blocks, without_derived_link_props(exported["blocks"].as_array().unwrap().clone()));
    let linked = f.open(config.clone());
    assert_eq!(linked["status"], "ready");
    assert_eq!(linked["views"][0]["config"]["filters"], config["filters"]);
    assert_eq!(
        linked["initial"]["rows"].as_array().unwrap().iter().map(|r| r["values"]["title"].clone()).collect::<Vec<_>>(),
        vec![json!("Acme")]
    );
    assert_eq!(f.get()["views"][0]["config"], json!({}));
}

// TS: hub/convex/databaseLinked.test.ts:86. Source ACL, described Markdown after revocation,
// picker and open answers, and the outside caller's doc refusal.
#[test]
fn linked_reads_and_picker_enforce_source_acl_and_doc_access() {
    let f = fixture("linked-acl");
    let (viewer, _) = view_member(&f.w);
    let project = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Project"}));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":project,"name":"Secret"}));
    f.w.patch(Table::Databases, &f.db, json!({"projectId":project,"folderId":folder,"name":"Secret pipeline"}));
    f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":f.db,"rows":[{"title":"Secret lead"}]}));
    assert_eq!(f.w.ok(&viewer, "databaseLinked:open", f.args(json!({})))["status"], "ready");
    f.write(json!([f.linked(json!("{}"))]), &f.read()["revision"]).unwrap();
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    assert_eq!(f.w.ok(&viewer, "databaseLinked:open", f.args(json!({}))), json!({"status":"no_access"}));
    assert_eq!(f.w.ok(&viewer, "databaseLinked:picker", json!({"workspaceId":f.w.ws})), json!([]));
    let read = docs_node::read_document(&ActionCtx::new(&f.w.app, Some(&viewer)), json!({"docId":f.doc})).unwrap();
    let markdown = read["markdown"].as_str().unwrap();
    assert!(markdown.contains("No access"));
    assert!(!markdown.contains("Secret pipeline"));
    assert!(!markdown.contains("Secret lead"));
    refusal(
        f.w.call(&person("outside"), "databaseLinked:open", f.args(json!({}))),
        "forbidden",
        "You are not in this workspace",
    );
}

// TS: hub/convex/databaseLinked.test.ts:140. Placeholder save, described read and the following
// half-configured reference refusal. The standalone refusal regression below also covers it.
#[test]
fn an_unconfigured_database_block_is_an_accepted_placeholder() {
    let f = fixture("linked-placeholder");
    let blocks = json!([
        {"id":"empty","type":"databaseView","props":{"databaseId":"","viewId":"","config":"{}"}},
        {"id":"text","type":"paragraph","content":[{"type":"text","text":"Still saving","styles":{}}]}
    ]);
    f.write(blocks, &f.read()["revision"]).unwrap();
    let saved = f.read();
    assert!(saved["markdown"].as_str().unwrap().contains("Still saving"));
    let stored = f.w.ok(&f.w.owner, "docs:get", json!({"docId":f.doc}));
    assert_eq!(stored["doc"]["blocks"][0]["props"]["databaseId"], "");
    let partial = json!([{"id":"partial","type":"databaseView","props":{"databaseId":f.db,"viewId":"","config":"{}"}}]);
    refusal(f.write(partial, &saved["revision"]), "not_found", "No such view");
}

// TS: hub/convex/databaseLinked.test.ts:166. Broken JSON and settings that are not text.
#[test]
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

// TS: hub/convex/databaseLinked.test.ts:140. The half-configured reference's exact refusal.
#[test]
fn a_half_configured_database_reference_is_refused() {
    let f = fixture("linked-partial");
    let blocks = json!([{"id":"partial","type":"databaseView","props":{
        "databaseId":f.db,"viewId":"","config":"{}"
    }}]);
    refusal(f.write(blocks, &f.read()["revision"]), "not_found", "No such view");
}

// No TS test reaches null config in open. cleanConfig throws at config.settings; open catches it.
#[test]
fn open_refuses_null_config() {
    let f = fixture("linked-null-config");
    assert_eq!(f.open(Value::Null), json!({"status":"invalid_config"}));
}

// TS: hub/convex/databasePersonal.test.ts:5. Only databaseLinked picker/open answers are in this
// unit. Personal-view administration/export assertions belong to their modules. The owner
// writes a personal linked view before the other reader opens it, as the TS does.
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
    let mut block = f.linked(json!("{}"));
    block["props"]["viewId"] = own.clone();
    f.write(json!([block]), &f.read()["revision"]).unwrap();
    args["viewId"] = own;
    assert_eq!(f.w.ok(&viewer, "databaseLinked:open", args), json!({"status":"no_access"}));
}

// TS: hub/convex/databaseCombined.test.ts:6. All linked open answers and the write that prepares
// local computed keys. Other API refusals at the end of the TS test are outside this unit.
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
    f.write(json!([f.linked(json!(config.to_string()))]), &f.read()["revision"]).unwrap();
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
    f.transaction(|_, w| {
        let expired = json!([{"propertyId":"score","expiresAt":0}]).to_string();
        let changed = w
            .conn()
            .execute("update databaseComputedLeasesLocal set leases = ?2 where databaseId = ?1", (&f.db, expired))
            .map_err(anyhow::Error::from)?;
        assert_eq!(changed, 1);
        sync_stored_computed(w, &f.db)
    });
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

// The kept-reference rule uses === on all four fields, including undefined versus null and
// object identity. Revoking a source must still let an unchanged reference survive a page edit.
#[test]
fn linked_validation_keeps_only_the_same_reference_with_strict_equality() {
    let f = fixture("linked-kept");
    let block = f.linked(json!("{}"));
    f.write(json!([block]), &f.read()["revision"]).unwrap();
    f.w.patch(Table::Databases, &f.db, json!({"archived":true}));
    f.w.ok(&f.w.owner, "docs:write", json!({"docId":f.doc,"markdown":"Still saving","mode":"append"}));
    let kept = f.read();
    assert!(kept["markdown"].as_str().unwrap().contains("Still saving"));
    assert_eq!(kept["blocks"][0]["props"]["databaseName"], "No access");
    for key in ["id", "databaseId", "viewId", "config"] {
        let mut changed = block.clone();
        if key == "id" {
            changed[key] = json!("changed");
        } else {
            changed["props"][key] = json!("changed");
        }
        refusal(f.check(json!([changed]), json!([block])), "forbidden", "You cannot link this database");
    }
    let mut missing = block.clone();
    missing["props"].as_object_mut().unwrap().remove("config");
    let mut null_config = missing.clone();
    null_config["props"]["config"] = Value::Null;
    refusal(f.check(json!([null_config]), json!([missing])), "forbidden", "You cannot link this database");
    for value in [json!({}), json!([])] {
        let object = f.linked(value);
        refusal(f.check(json!([object]), json!([object])), "forbidden", "You cannot link this database");
    }
    let mut number = block.clone();
    number["id"] = json!(1);
    let mut floating = number.clone();
    floating["id"] = json!(1.0);
    f.check(json!([number]), json!([floating])).unwrap();
}

// Each refusal not reached by databaseLinked.test.ts, including the order of database, view,
// JSON and config checks. Direct helper calls reach non-text settings before block validation.
#[test]
fn linked_validation_refuses_sources_views_and_settings_in_typescript_order() {
    let f = fixture("linked-validation");
    let check = |block| f.check(json!([block]), json!([]));
    let mut block = f.linked(json!("{bad"));
    block["props"]["databaseId"] = json!("bad id");
    refusal(check(block), "forbidden", "You cannot link this database");
    let mut block = f.linked(json!("{bad"));
    block["props"]["viewId"] = json!("bad id");
    refusal(check(block), "not_found", "No such view");
    let other_ws = f.w.ok(&f.w.owner, "workspaces:create", json!({"name":"Other"}));
    let other_db = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":other_ws,"name":"Other"}));
    let mut block = f.linked(json!("{}"));
    block["props"]["databaseId"] = other_db;
    refusal(check(block), "forbidden", "You cannot link this database");
    let own_other = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    let other_view = f.w.ok(&f.w.owner, "databases:get", json!({"databaseId":own_other}))["views"][0]["_id"].clone();
    let mut block = f.linked(json!("{}"));
    block["props"]["viewId"] = other_view;
    refusal(check(block), "not_found", "No such view");
    let (viewer, _) = view_member(&f.w);
    let private = f.w.ok(
        &viewer,
        "databases:saveView",
        json!({"databaseId":f.db,"name":"Private","type":"table","visibility":"personal","config":{}}),
    );
    let mut block = f.linked(json!("{}"));
    block["props"]["viewId"] = private;
    refusal(check(block), "not_found", "No such view");
    for config in [Value::Null, json!(5), json!({}), json!("{bad")] {
        refusal(check(f.linked(config)), "bad_request", "Invalid linked view settings");
    }
    refusal(check(f.linked(json!("{\"sorts\":true}"))), "bad_request", "Use at most 10 sorts");
    let error = check(f.linked(json!("null"))).unwrap_err();
    assert_eq!(error.to_string(), "Cannot read properties of null (reading 'filters')");
    assert!(matches!(error, AppError::Internal(_)));
    let mut absent = f.linked(json!("{}"));
    absent["props"].as_object_mut().unwrap().remove("config");
    check(absent).unwrap();
    f.check(json!([{"type":"databaseView"}]), json!([])).unwrap();
    for config in [Value::Null, json!("{}")] {
        f.check(json!([{"type":"databaseView","props":{"config":config}}]), json!([])).unwrap();
    }
    refusal(
        check(json!({"type":"databaseView","props":{"config":" {}"}})),
        "forbidden",
        "You cannot link this database",
    );
    let (editor, _) = f.w.join("editor");
    let project = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Private"}));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":project,"name":"Private"}));
    f.write(json!([f.linked(json!("{}"))]), &f.read()["revision"]).unwrap();
    f.w.patch(Table::Databases, &f.db, json!({"projectId":project,"folderId":folder}));
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    f.w.ok(&editor, "docs:write", json!({"docId":f.doc,"markdown":"Retained","mode":"append"}));
    let kept = f.read()["blocks"][0].clone();
    let mut again = f.linked(json!("{}"));
    again["id"] = json!("new-reference");
    refusal(
        f.w.call(
            &editor,
            "docs:write",
            json!({"docId":f.doc,"blocks":[kept, again],"expectedRevision":f.read()["revision"]}),
        ),
        "forbidden",
        "You cannot link this database",
    );
    // The same link written under another name is the one already there, so nothing is added.
    f.w.ok(&editor, "docs:write", json!({"docId":f.doc,"blocks":[again],"expectedRevision":f.read()["revision"]}));
    assert_eq!(f.read()["blocks"], json!([kept]));
}

#[test]
fn docs_node_describes_nested_links_projects_and_hidden_or_missing_views() {
    let f = fixture("linked-described");
    let (viewer, _) = view_member(&f.w);
    let project = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Project"}));
    let private = f.w.ok(
        &f.w.owner,
        "databases:saveView",
        json!({"databaseId":f.db,"name":"Private","type":"table","visibility":"personal","config":{}}),
    );
    let mut child = f.linked(json!("{}"));
    child["id"] = json!("child");
    let mut parent = f.linked(json!("{}"));
    parent["props"]["viewId"] = private.clone();
    parent["children"] = json!([child]);
    f.write(json!([{"type":"paragraph","id":"outer","children":[parent]}]), &f.read()["revision"]).unwrap();
    let read = f.read();
    let linked = &read["blocks"][0]["children"][0];
    assert_eq!(linked["props"]["databaseName"], "Pipeline");
    assert_eq!(linked["props"]["viewName"], "Private");
    assert_eq!(linked["props"]["url"], format!("/w/{}/databases/{}", f.w.ws, f.db));
    // map descends into ordinary blocks, but a database block's children stay as stored.
    assert_eq!(linked["children"][0]["props"]["databaseName"], "");
    f.w.patch(Table::Databases, &f.db, json!({"projectId":project}));
    let read = docs_node::read_document(&ActionCtx::new(&f.w.app, Some(&viewer)), json!({"docId":f.doc})).unwrap();
    let props = &read["blocks"][0]["children"][0]["props"];
    assert_eq!(props["databaseName"], "Pipeline");
    assert_eq!(props["viewName"], "");
    assert_eq!(props["url"], format!("/w/{}/p/{}/databases/{}", f.w.ws, project.as_str().unwrap(), f.db));
    f.w.app.store.write(|w| w.delete(Table::DatabaseViews, private.as_str().unwrap())).unwrap();
    assert_eq!(f.read()["blocks"][0]["children"][0]["props"]["viewName"], "");
    f.w.patch(Table::Databases, &f.db, json!({"archived":true}));
    let read = f.read();
    let props = &read["blocks"][0]["children"][0]["props"];
    assert_eq!(props["databaseName"], "No access");
    assert_eq!(props["viewName"], "");
    assert_eq!(props["url"], "");
}

// TS: hub/convex/lib/databaseValues.ts:392, databases.ts:890 and lib/databaseRelations.ts:365. A null stored config
// throws in both schema-sync callers. Their transactions must roll back any preceding work.
#[test]
fn database_values_null_config_fails_schema_sync_and_paired_removal() {
    let f = fixture("linked-null-callers");
    let error = "Cannot read properties of null (reading 'settings')";
    assert_eq!(clean_config(&json!([]), &Value::Null).unwrap_err().to_string(), error);
    let title = json!([{"id":"title","name":"Name","type":"title"}]);
    let target = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Target"}));
    f.w.ok(
        &f.w.owner,
        "databases:properties",
        json!({"databaseId":f.db,"properties":[
            title[0], {"id":"rel","name":"Relation","type":"relation","settings":{"relation":{"databaseId":target}}}
        ]}),
    );
    let before = f.get()["database"]["properties"].clone();
    let target_config = f.w.ok(&f.w.owner, "databases:get", json!({"databaseId":target}))["views"][0]["config"].clone();
    let bad = |database: &Value| {
        f.w.put(
            Table::DatabaseViews,
            json!({
                "workspaceId":f.w.ws,"databaseId":database,"name":"Imported","type":"table","order":1,"config":null
            }),
        )
    };
    let bad_source = bad(&json!(f.db));
    let err = f.w.call(&f.w.owner, "databases:properties", json!({"databaseId":f.db,"properties":before})).unwrap_err();
    assert_eq!(err.to_string(), error);
    assert!(matches!(err, AppError::Internal(_)));
    f.w.app.store.write(|w| w.delete(Table::DatabaseViews, &bad_source)).unwrap();
    bad(&target);
    let err = f.w.call(&f.w.owner, "databases:properties", json!({"databaseId":f.db,"properties":title})).unwrap_err();
    assert_eq!(err.to_string(), error);
    assert!(matches!(err, AppError::Internal(_)));
    assert_eq!(f.get()["database"]["properties"], before);
    let after = f.w.ok(&f.w.owner, "databases:get", json!({"databaseId":target}));
    assert_eq!(after["views"][0]["config"], target_config);
    assert_eq!(after["database"]["properties"].as_array().unwrap().len(), 2);
}
