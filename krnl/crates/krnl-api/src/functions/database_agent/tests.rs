use super::*;
use crate::functions::agent_api::tests::{Studio, World};
const AS: &str = "codex@test";
struct Fixture {
    w: World,
    s: Studio,
    key: String,
    db: Value,
}
fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, AS, "checkin", json!({}));
    let db=w.ok(&key,AS,"db_create",json!({"name":"Leads","properties":[{"id":"title","name":"Name","type":"title"},{"id":"amount","name":"Amount","type":"number"},{"id":"notes","name":"Notes","type":"text"},{"id":"status","name":"Status","type":"select","settings":{"options":[{"id":"new","name":"New","color":"blue"},{"id":"done","name":"Done","color":"green"}]}}]}))["id"].clone();
    Fixture { w, s, key, db }
}
impl Fixture {
    fn call(&self, action: &str, more: Value) -> Value {
        self.run(action, more).unwrap_or_else(|e| panic!("{action}: {e}"))
    }
    fn run(&self, action: &str, more: Value) -> AppResult<Value> {
        let identity =
            crate::rpc::Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
        let ctx = Ctx::new(&self.w.app, &identity);
        let args = self.args(more);
        let call =
            crate::functions::agent_api::Call { token_hash: &self.key, agent: AS, action, args: &args, session: None };
        self.w
            .app
            .store
            .write(|w| {
                crate::functions::agent_api::handle_call(&ctx, w, &call, || Ok(()))
                    .map(krnl_core::access::Visible::into_inner)
                    .map_err(anyhow::Error::from)
            })
            .map_err(|e| match e.downcast::<AppError>() {
                Ok(e) => e,
                Err(e) => AppError::Internal(e),
            })
    }
    fn routed(&self, action: &str, more: Value) -> Value {
        match self.w.dispatch(&self.key, AS, action, self.args(more)) {
            crate::functions::agent_dispatch::Reply::Result(value) => value,
            other => panic!("{action}: {other:?}"),
        }
    }
    fn args(&self, more: Value) -> Value {
        let mut a = more.as_object().unwrap().clone();
        a.entry("database").or_insert_with(|| self.db.clone());
        json!(a)
    }
    fn err(&self, action: &str, more: Value) -> String {
        self.run(action, more).unwrap_err().to_string()
    }
    fn refuses(&self, action: &str, more: Value, message: &str) {
        let e = self.err(action, more);
        assert!(e.contains(message), "{action}: {e:?}, expected {message:?}");
    }
    fn get(&self, table: Table, id: &Value) -> Value {
        json!(self.w.app.store.read(|r| r.get(table, id.as_str().unwrap())).unwrap().unwrap())
    }
    fn add(&self, rows: Value) -> Value {
        self.call("db_rows_add", json!({"rows":rows}))["ids"].clone()
    }
    fn prop(&self, p: Value) -> Value {
        self.call("db_property_add", json!({"property":p}))
    }
    fn rows(&self) -> Vec<Value> {
        self.call("db_query", json!({}))["rows"].as_array().unwrap().clone()
    }
}
// TS: hub/convex/databaseAgent.test.ts:39. The MCP catalogue checks are outside this unit.
// The HTTP append is exercised through the same action handler; the HTTP transport is left out.
#[test]
fn typed_databases_paging_and_guarded_rich_pages() {
    let d = fixture("db-typed");
    let t = d.call("db_template_save", json!({"name":"Agent lead","values":{"Notes":"From template","Amount":30}}));
    let templates = d.call("db_templates", json!({}));
    assert_eq!(templates[0]["id"], t["id"]);
    assert_eq!(templates[0]["name"], "Agent lead");
    assert_eq!(d.call("db_list", json!({}))[0]["id"], d.db);
    assert_eq!(templates[0]["default"], false);
    let form = d.w.ui(
        "databaseForms:save",
        json!({"databaseId":d.db,"name":"Website","fields":[{"propertyId":"title","label":"Name","help":"","required":true}],"defaults":{},"thankYou":"Thanks"}),
    );
    let forms = d.call("db_forms", json!({}));
    assert_eq!((&forms[0]["id"], &forms[0]["name"], &forms[0]["public"]), (&form, &json!("Website"), &json!(false)));
    assert!(d.run("db_form_publish", json!({"form":form,"enabled":true})).is_err());
    assert_eq!(d.call("db_list", json!({}))[0]["rowCount"], 0);
    let ids=d.add(json!([{"Name":"Acme","Amount":"25","Status":"New","Notes":"quoted"},{"Name":"Bee","Amount":100,"Status":"Done"}]));
    let request = json!({"sorts":[{"property":"Amount","direction":"asc"}],"totals":{"Amount":"sum"},"limit":1});
    let first = d.call("db_query", request.clone());
    assert_eq!(first["rows"][0]["id"], ids[0]);
    assert_eq!(first["rows"][0]["values"]["Name"], "Acme");
    assert_eq!(first["rows"][0]["values"]["Amount"], 25);
    assert_eq!(first["rows"][0]["values"]["Status"], "New");
    assert_eq!(first["aggregates"]["Amount"], 125);
    let mut next = request;
    next["cursor"] = first["cursor"].clone();
    assert_eq!(d.call("db_query", next)["rows"][0]["values"]["Name"], "Bee");
    assert_eq!(d.call("db_query", json!({"filters":{"property":"Status","op":"equals","value":"New"}}))["total"], 1);
    d.refuses("db_rows_add", json!({"rows":[{"Amount":"bad"}]}), "plain number");
    assert_eq!(
        d.call("db_row_page", json!({"row":ids[0]})),
        json!({"pageId":null,"revision":0,"baseVersion":0,"markdown":"","blocks":[]})
    );
    let read_args = d.args(json!({"row":ids[0],"markdown":"read cannot write"}));
    let ctx = Ctx::new(&d.w.app, &d.w.app.identity);
    let e =
        d.w.app
            .store
            .read(|r| {
                Ok(crate::functions::agent_api::handle_read(
                    &ctx,
                    r,
                    &crate::functions::agent_api::Call {
                        token_hash: &d.key,
                        agent: AS,
                        action: "db_row_page",
                        args: &read_args,
                        session: None,
                    },
                )
                .err()
                .unwrap()
                .to_string())
            })
            .unwrap();
    assert!(e.contains("not a read"));
    d.refuses("db_row_page", json!({"row":ids[0],"markdown":"unguarded"}), "Read the page");
    let result =
        d.call("db_row_page", json!({"row":ids[0],"markdown":"## Call\n\nAn exact quote.","expectedRevision":0}));
    assert!(result["revision"].as_i64().unwrap() > 0);
    let live = d.call("db_row_page", json!({"row":ids[0]}));
    assert!(live["markdown"].as_str().unwrap().contains("An exact quote."));
    assert_eq!(live["blocks"][0]["type"], "heading");
    assert!(!d.err("db_row_page", json!({"row":ids[0],"markdown":"stale","expectedRevision":0})).is_empty());
    d.call("db_row_page",json!({"row":ids[0],"blocks":[{"id":"rich","type":"paragraph","content":[{"type":"text","text":"Bold note","styles":{"bold":true}}]}],"mode":"append"}));
    assert!(d.call("db_row_page", json!({"row":ids[0]}))["blocks"].to_string().contains("\"bold\":true"));
    let added = d.prop(json!({"name":"Email","type":"email"}));
    assert!(d.call("db_schema", json!({}))["properties"].as_array().unwrap().iter().any(|p| p["id"] == added["id"]));
    d.call("db_row_page", json!({"row":ids[1],"markdown":"HTTP append","mode":"append"}));
    assert!(d.call("db_row_page", json!({"row":ids[1]}))["markdown"].as_str().unwrap().contains("HTTP append"));
}
// TS: hub/convex/databaseAgent.test.ts:127. Nothing left out.
#[test]
fn previews_bind_values_schema_caller_state_expiry_and_one_use_and_undo() {
    let d = fixture("db-preview");
    let ids = d.add(json!((0..60).map(|i| json!({"Name":format!("Lead {i}"),"Amount":i})).collect::<Vec<_>>()));
    let update = json!({"filters":{"property":"Amount","op":"gte","value":0},"values":{"Status":"Done"}});
    let preview = d.call("db_rows_update", update.clone());
    assert_eq!(preview["dryRun"], true);
    assert_eq!(preview["count"], 60);
    assert_eq!(preview["totalMatched"], 60);
    assert_eq!(d.call("db_query", json!({"filters":{"property":"Status","op":"equals","value":"Done"}}))["total"], 0);
    let mut confirmed = update.clone();
    confirmed["confirmation"] = preview["confirmation"].clone();
    let mut changed = confirmed.clone();
    changed["values"] = json!({"Amount":500});
    d.refuses("db_rows_update", changed, "exact update");
    d.w.ok(&d.key, "claude-code@test", "checkin", json!({}));
    assert!(d
        .w
        .call(&d.key, "claude-code@test", "db_rows_update", d.args(confirmed.clone()))
        .unwrap_err()
        .to_string()
        .contains("exact update"));
    d.w.ui(
        "databases:rowsUpdate",
        json!({"databaseId":d.db,"edits":[{"rowId":ids[0],"values":{"notes":"Later edit"}}]}),
    );
    d.refuses("db_rows_update", confirmed, "Rows changed");
    let fresh = d.call("db_rows_update", update.clone());
    let mut confirmed = update.clone();
    confirmed["confirmation"] = fresh["confirmation"].clone();
    let applied = d.call("db_rows_update", confirmed.clone());
    assert_eq!(applied["updated"], 60);
    d.refuses("db_rows_update", confirmed, "exact update");
    assert_eq!(
        d.w.ui("databases:undo", json!({"databaseId":d.db,"batchId":applied["batchId"],"undoId":"agent-undo"}))
            ["restored"],
        60
    );
    let expiring = d.call("db_rows_update", update.clone());
    d.w.patch(Table::DatabaseConfirmations, expiring["confirmation"].as_str().unwrap(), json!({"expiresAt":0}));
    let mut confirmed = update.clone();
    confirmed["confirmation"] = expiring["confirmation"].clone();
    d.refuses("db_rows_update", confirmed, "exact update");
    let other = d.call("db_create", json!({"name":"Other"}))["id"].clone();
    d.refuses("db_rows_update", json!({"database":other,"row_ids":[ids[0]],"values":{"Name":"Stolen"}}), "unavailable");
    let current = d.call("db_rows_update", update.clone());
    d.prop(json!({"name":"Phone","type":"phone"}));
    let mut confirmed = update;
    confirmed["confirmation"] = current["confirmation"].clone();
    d.refuses("db_rows_update", confirmed, "exact update");
}
// TS: hub/convex/databaseAgent.test.ts:174. Search/knowledge assertions belong to knowledge; retained row writes and ACL refusals.
#[test]
fn row_writes_and_current_private_folder_access() {
    let d = fixture("db-private");
    let project = d.w.project(&d.s, "Sales");
    let folder = d.w.ui("folders:create", json!({"projectId":project,"name":"Private"}));
    let hidden = d.w.ui(
        "databases:create",
        json!({"workspaceId":d.s.ws,"projectId":project,"folderId":folder,"name":"Private leads"}),
    );
    let ids = d.add(json!([{"Name":"Cobalt public","Notes":"quoted invoice"}]));
    d.call("db_row_page", json!({"row":ids[0],"markdown":"Riverboat quote in the page body","mode":"append"}));
    assert!(d.call("db_row_page", json!({"row":ids[0]}))["markdown"].as_str().unwrap().contains("Riverboat quote"));
    d.w.ui("folders:setAccess", json!({"folderId":folder,"members":[]}));
    assert!(d.w.call(&d.key, AS, "db_schema", json!({"database":hidden})).is_err());
    let member = d.w.member(&d.s, AS);
    d.w.ui("members:remove", json!({"memberId":member}));
    assert!(d.w.call(&d.key, AS, "db_query", json!({"database":d.db})).is_err());
}
fn relation_fixture(d: &Fixture) -> (Value, Value) {
    let target=d.call("db_create",json!({"name":"Invoices","properties":[{"id":"title","name":"Name","type":"title"},{"id":"amount","name":"Amount","type":"number"}]}))["id"].clone();
    let invoices = d.w.ok(
        &d.key,
        AS,
        "db_rows_add",
        json!({"database":target,"rows":[{"Name":"Invoice A","Amount":4},{"Name":"Invoice B","Amount":6}]}),
    )["ids"]
        .clone();
    d.prop(json!({"id":"rel","name":"Invoices","type":"relation","settings":{"relation":{"databaseId":target}}}));
    d.prop(json!({"id":"total","name":"Total","type":"rollup","settings":{"rollup":{"relationId":"rel","propertyId":"amount","operation":"sum"}}}));
    d.prop(json!({"id":"score","name":"Score","type":"formula","settings":{"formula":{"expression":"prop(\"Total\") * 2","resultType":"number"}}}));
    (target, invoices)
}
// TS: hub/convex/databaseAgent.test.ts:220. CSV parsing and export transport left to their modules; relation values and archive links checked in storage.
#[test]
fn relation_titles_computed_values_and_archive_links() {
    let d = fixture("db-relations");
    let (target, invoices) = relation_fixture(&d);
    let ids = d.add(json!([{"Name":"CSV lead","Invoices":"Invoice A, Invoice B"}]));
    let result = d.call("db_query", json!({"filters":{"property":"Invoices","op":"contains","value":"Invoice A"}}));
    assert_eq!(result["rows"][0]["values"]["Invoices"], invoices);
    assert_eq!(result["rows"][0]["values"]["Total"], 10);
    assert_eq!(result["rows"][0]["values"]["Score"], 20);
    assert_eq!(
        result["rows"][0]["relations"]["Invoices"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["title"].clone())
            .collect::<Vec<_>>(),
        vec![json!("Invoice A"), json!("Invoice B")]
    );
    let dispatched = d.routed("db_query", json!({}));
    assert_eq!(dispatched["rows"][0]["values"]["Total"], 10);
    assert_eq!(dispatched["rows"][0]["values"]["Score"], 20);
    assert_eq!(d.routed("db_rows_update", json!({"row_ids":ids,"values":{"Invoices":["Invoice B"]}}))["updated"], 1);
    assert_eq!(d.rows()[0]["values"]["Total"], 6);
    d.routed("db_row_page", json!({"row":ids[0],"markdown":"Shared dispatch append","mode":"append"}));
    assert!(d.routed("db_row_page", json!({"row":ids[0]}))["markdown"]
        .as_str()
        .unwrap()
        .contains("Shared dispatch append"));
    assert_eq!(d.get(Table::DatabaseRows, &ids[0])["values"]["rel"], json!([invoices[1]]));
    let source = d.get(Table::Databases, &d.db);
    let pair = &source["properties"].as_array().unwrap().iter().find(|p| p["id"] == "rel").unwrap()["settings"]
        ["relation"]["pairedPropertyId"];
    assert_eq!(d.get(Table::DatabaseRows, &invoices[1])["values"][pair.as_str().unwrap()], ids);
    assert_eq!(
        source["properties"].as_array().unwrap().iter().find(|p| p["id"] == "rel").unwrap()["settings"]["relation"]
            ["databaseId"],
        target
    );
    assert!(!d.err("db_rows_add", json!({"rows":[{"Name":"Bad","Total":99}]})).is_empty());
}
#[test]
fn a_rollup_may_name_its_relation_and_what_it_reads() {
    let d = fixture("db-rollup-names");
    let (target, _) = relation_fixture(&d);
    d.add(json!([{"Name":"Lead","Invoices":"Invoice A, Invoice B"}]));
    let rollup = |name: &str, relation: &str, property: &str| {
        json!({"name":name,"type":"rollup",
            "settings":{"rollup":{"relationId":relation,"propertyId":property,"operation":"sum"}}})
    };
    let settings = |p: &Value| p["settings"]["rollup"].clone();
    let ids = json!({"relationId":"rel","propertyId":"amount","operation":"sum"});
    assert_eq!(settings(&d.prop(rollup("Billed", "Invoices", "amount"))), ids);
    assert_eq!(settings(&d.prop(rollup("Billed too", "rel", "Amount"))), ids);
    assert_eq!(d.rows()[0]["values"]["Billed"], 10);
    // Changing one later takes names too.
    d.call(
        "db_property_update",
        json!({"property":"Billed","settings":{"rollup":{"relationId":"Invoices","propertyId":"Amount","operation":"max"}}}),
    );
    assert_eq!(d.rows()[0]["values"]["Billed"], 6);
    // And so does a new database, whose relation has no ID yet.
    let made = d.call(
        "db_create",
        json!({"name":"Clients","properties":[{"name":"Name","type":"title"},
            {"name":"Bills","type":"relation","settings":{"relation":{"databaseId":target}}}, rollup("Owed", "Bills", "Amount")]}),
    );
    let made = d.get(Table::Databases, &made["id"]);
    assert_eq!(settings(&made["properties"][2])["relationId"], made["properties"][1]["id"]);
    assert_eq!(settings(&made["properties"][2])["propertyId"], "amount");
    // What is not there is refused in words that say what to give.
    let refused = |p: Value| d.err("db_property_add", json!({"property":p}));
    assert!(
        refused(rollup("Lost", "Bills", "Amount")).contains("A rollup's relationId is a relation on the same database")
    );
    let mut total = rollup("Wrong", "Invoices", "Amount");
    total["settings"]["rollup"]["operation"] = json!("total");
    assert!(refused(total).contains("A rollup's operation is one of count, count_values, sum"));
}
// TS: hub/convex/databaseAgent.test.ts:306. Nothing left out.
#[test]
fn confirmations_bind_resolved_relation_ids() {
    let d = fixture("db-rel-preview");
    let target = d.call("db_create", json!({"name":"Companies"}))["id"].clone();
    let original = d.w.ok(&d.key, AS, "db_rows_add", json!({"database":target,"rows":[{"Name":"Acme"}]}));
    d.prop(json!({"id":"company","name":"Company","type":"relation","settings":{"relation":{"databaseId":target}}}));
    let ids = d.add(json!((0..60).map(|i| json!({"Name":format!("Lead {i}")})).collect::<Vec<_>>()));
    let mut update = json!({"row_ids":ids,"values":{"Company":["Acme"]}});
    let preview = d.call("db_rows_update", update.clone());
    assert_eq!(preview["count"], 60);
    d.w.ui(
        "databases:rowsUpdate",
        json!({"databaseId":target,"edits":[{"rowId":original["ids"][0],"values":{"title":"Renamed"}}]}),
    );
    d.w.ok(&d.key, AS, "db_rows_add", json!({"database":target,"rows":[{"Name":"Acme"}]}));
    update["confirmation"] = preview["confirmation"].clone();
    d.refuses("db_rows_update", update, "Preview this exact update");
    assert!(d.rows().iter().all(|r| r["values"]["Company"].is_null()));
}
// TS: hub/convex/databaseAgent.test.ts:331. Nothing left out: the remote catalogue the core serves marks the
// reads read-only and the form writes not, and the reads run as reads (READ_ACTIONS).
#[test]
fn template_defaults_and_overrides() {
    let d = fixture("db-defaults");
    let t = d.call("db_template_save", json!({"name":"Inbound","values":{"Status":"New","Amount":20}}));
    d.call("db_templates_set", json!({"default":"Inbound"}));
    let ids =
        d.call("db_rows_add", json!({"template":"Inbound","rows":[{"Name":"Agent lead","Amount":40}]}))["ids"].clone();
    let row = &d.rows()[0];
    assert_eq!(row["id"], ids[0]);
    assert_eq!(row["values"]["Name"], "Agent lead");
    assert_eq!(row["values"]["Amount"], 40);
    assert_eq!(row["values"]["Status"], "New");
    d.refuses("db_rows_add", json!({"template":"Missing","rows":[{}]}), "No template Missing");
    assert_eq!(d.get(Table::Databases, &d.db)["defaultTemplateId"], t["id"]);
    for name in ["db_templates", "db_forms"] {
        assert!(crate::functions::agent_api::READ_ACTIONS.contains(&name), "{name}");
    }
    for (name, read_only) in
        [("db_templates", true), ("db_forms", true), ("db_form_save", false), ("db_form_delete", false)]
    {
        let tool = krnl_mcp::find_tool(krnl_mcp::remote_tools(), name).unwrap_or_else(|| panic!("{name}"));
        assert_eq!(tool.read_only, read_only, "{name}");
    }
}
// TS: hub/convex/databaseAgent.test.ts:352. Nothing left out.
#[test]
fn preview_snapshots_exclude_read_time_formula_values() {
    let d = fixture("db-formula-preview");
    d.add(json!((0..60).map(|i| json!({"Name":format!("Lead {i}"),"Amount":i})).collect::<Vec<_>>()));
    d.prop(json!({"id":"double","name":"Double","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") * 2","resultType":"number"}}}));
    let mut update = json!({"filters":{"property":"Amount","op":"gte","value":0},"values":{"Status":"Done"}});
    let preview = d.call("db_rows_update", update.clone());
    assert_eq!(preview["dryRun"], true);
    assert_eq!(preview["count"], 60);
    update["confirmation"] = preview["confirmation"].clone();
    assert_eq!(d.call("db_rows_update", update)["updated"], 60);
}
// TS: hub/convex/databaseAgent.test.ts:373. Nothing left out.
#[test]
fn multi_page_updates_cannot_change_their_sort() {
    let d = fixture("db-sort");
    d.add(json!((0..500).map(|i| json!({"Name":format!("Lead {}",i+1),"Amount":i+1})).collect::<Vec<_>>()));
    d.add(json!([{"Name":"Lead 501","Amount":501}]));
    let mut sorted = json!({"filters":{"property":"Amount","op":"gte","value":0},"sorts":[{"property":"Amount","direction":"asc"}],"values":{"Amount":1000}});
    d.refuses("db_rows_update", sorted.clone(), "sort of more rows");
    sorted["values"] = json!({"Status":"Done"});
    let p = d.call("db_rows_update", sorted);
    assert_eq!(p["totalMatched"], 501);
    assert!(!p["cursor"].is_null());
}
// TS: hub/convex/databaseAgent.test.ts:387. CSV helpers are outside this unit; ported the agent setup and whole comma-containing values.
#[test]
fn comma_containing_titles_and_options_stay_whole() {
    let d = fixture("db-commas");
    let target = d.call("db_create", json!({"name":"People"}))["id"].clone();
    let people = d.w.ok(
        &d.key,
        AS,
        "db_rows_add",
        json!({"database":target,"rows":[{"Name":"Smith, John"},{"Name":"Asha"},{"Name":"Smith"}]}),
    );
    d.prop(json!({"id":"rel","name":"Contacts","type":"relation","settings":{"relation":{"databaseId":target}}}));
    d.prop(json!({"id":"tags","name":"Tags","type":"multi_select","settings":{"options":[{"id":"big","name":"Big, urgent","color":"red"},{"id":"new","name":"New","color":"blue"}]}}));
    let ids=d.add(json!([{"Name":"Lead","Contacts":"Smith, John, Asha","Tags":"Big, urgent, New"},{"Name":"Two","Contacts":"Smith, Asha"}]));
    assert_eq!(d.get(Table::DatabaseRows, &ids[0])["values"]["rel"], json!([people["ids"][0], people["ids"][1]]));
    assert_eq!(d.get(Table::DatabaseRows, &ids[0])["values"]["tags"], json!(["big", "new"]));
    assert_eq!(d.get(Table::DatabaseRows, &ids[1])["values"]["rel"], json!([people["ids"][2], people["ids"][1]]));
}
// TS: hub/convex/databaseAgent.test.ts:426. Nothing left out.
#[test]
fn strict_numbers_refuse_ambiguous_text_without_storing_it() {
    let d = fixture("db-numbers");
    let fine = ["25", "1.5", "-3", ".5", "7000", "₹1500.50", "1e3", " 42 ", "50%"];
    let ids = d.add(json!(fine
        .iter()
        .enumerate()
        .map(|(i, n)| json!({"Name":format!("Fine {i}"),"Amount":n}))
        .collect::<Vec<_>>()));
    let rows = d.call("db_query", json!({"sorts":[{"property":"Name","direction":"asc"}]}));
    assert_eq!(
        rows["rows"].as_array().unwrap().iter().map(|r| r["values"]["Amount"].as_f64().unwrap()).collect::<Vec<_>>(),
        vec![25.0, 1.5, -3.0, 0.5, 7000.0, 1500.5, 1000.0, 42.0, 0.5]
    );
    assert_eq!(ids.as_array().unwrap().len(), fine.len());
    for amount in ["1,5", "7 000", "1,000", "1,25,000", "1 000.5", "1.2.3", "abc"] {
        d.refuses("db_rows_add", json!({"rows":[{"Name":"Ambiguous","Amount":amount}]}), "plain number");
    }
    d.refuses("db_rows_add", json!({"rows":[{"Name":"Ambiguous","Amount":"1,5"}]}), "1.5 or 7000");
    assert_eq!(d.call("db_query", json!({}))["total"], fine.len());
    d.refuses("db_rows_update", json!({"row_ids":[ids[0]],"values":{"Amount":"7 000"}}), "plain number");
    d.refuses("db_query", json!({"filters":{"property":"Amount","op":"gt","value":"1,5"}}), "plain number");
}
// TS: hub/convex/databaseAgent.test.ts:456. Nothing left out.
#[test]
fn blank_titles_are_refused() {
    let d = fixture("db-blank");
    let ids = d.add(json!([{"Name":"Keep me"}]));
    for name in [json!(""), json!("   "), json!("\n"), Value::Null] {
        d.refuses("db_rows_add", json!({"rows":[{"Name":name,"Amount":1}]}), "required");
    }
    d.refuses("db_rows_update", json!({"row_ids":[ids[0]],"values":{"Name":"  "}}), "Name is required");
    assert_eq!(d.rows().iter().map(|r| r["values"]["Name"].clone()).collect::<Vec<_>>(), vec![json!("Keep me")]);
}
// TS: hub/convex/databaseAgent.test.ts:471. Nothing left out.
#[test]
fn groups_show_option_labels() {
    let d = fixture("db-groups");
    d.add(json!([{"Name":"A","Status":"New"},{"Name":"B","Status":"New"},{"Name":"C","Status":"Done"},{"Name":"D"}]));
    let result = d.call("db_query", json!({"group_by":"Status"}));
    let groups = result["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 3);
    for (value, count) in [(json!("New"), 2), (json!("Done"), 1), (Value::Null, 1)] {
        assert_eq!(groups.iter().find(|g| g["value"] == value).unwrap()["count"], count);
    }
    assert_eq!(
        result["rows"].as_array().unwrap().iter().find(|r| r["values"]["Name"] == "A").unwrap()["values"]["Status"],
        "New"
    );
}
// TS: hub/convex/knowledgeBulk.test.ts:169. Delete-for-ever assertions are outside this unit; all duplicate assertions retained.
#[test]
fn duplicates_copy_values_pages_and_parent() {
    let d = fixture("db-copy");
    let ids = d.add(json!([{"Name":"Acme","Notes":"quoted"},{"Name":"Bee"},{"Name":"Cove"}]));
    let child = d.call("db_rows_add", json!({"parent":ids[1],"rows":[{"Name":"Bee follow-up"}]}))["ids"][0].clone();
    d.call("db_row_page", json!({"row":ids[0]}));
    d.call("db_row_page", json!({"row":ids[0],"markdown":"Met at the fair.","expectedRevision":0}));
    let copies = d.call("db_rows_duplicate", json!({"rows":[ids[0],child]}));
    assert_eq!(copies["duplicated"], 2);
    let row = d.rows().into_iter().find(|r| r["id"] == copies["ids"][0]).unwrap();
    assert_eq!(row["values"]["Name"], "Acme");
    assert_eq!(row["values"]["Notes"], "quoted");
    assert!(d.call("db_row_page", json!({"row":copies["ids"][0]}))["markdown"]
        .as_str()
        .unwrap()
        .contains("Met at the fair."));
    assert_eq!(d.get(Table::DatabaseRows, &copies["ids"][1])["parentId"], ids[1]);
}
fn docs_access(d: &Fixture, level: &str) {
    let member = d.w.member(&d.s, AS);
    d.w.set_access(&member, None, json!({"chat":"edit","issues":"edit","docs":level,"boards":"edit","agents":"edit"}));
}
// TS: hub/convex/agentParity.test.ts:173. Nothing left out.
#[test]
fn rename_database_requires_edit_access() {
    let d = fixture("db-rename");
    assert_eq!(
        d.call("db_update", json!({"name":"  Roadmap  ","icon":"🗺️","description":"What ships when"})),
        json!({"id":d.db,"name":"Roadmap","icon":"🗺️","description":"What ships when"})
    );
    d.refuses("db_update", json!({"name":"x".repeat(201)}), "at most 200");
    d.refuses("db_update", json!({"icon":7}), "Icon must be text");
    docs_access(&d, "view");
    d.refuses("db_update", json!({"name":"Mine now"}), "edit access to docs");
    let elsewhere = d.w.studio("Private");
    let hidden = d.w.ui("databases:create", json!({"workspaceId":elsewhere.ws,"name":"Private"}));
    d.refuses("db_update", json!({"database":hidden,"name":"Taken"}), "No such database");
    assert_eq!(d.get(Table::Databases, &d.db)["name"], "Roadmap");
    assert_eq!(d.get(Table::Databases, &hidden)["name"], "Private");
}
// TS: hub/convex/agentParity.test.ts:301. Nothing left out.
#[test]
fn subitems_move_between_levels_and_refuse_cycles_depth_and_foreign_parent() {
    let d = fixture("db-levels");
    let launch = d.add(json!([{"Name":"Launch"}]))[0].clone();
    let children =
        d.call("db_rows_add", json!({"parent":launch,"rows":[{"Name":"Venue"},{"Name":"Invites"}]}))["ids"].clone();
    for id in children.as_array().unwrap() {
        assert_eq!(d.get(Table::DatabaseRows, id)["parentId"], launch);
    }
    let list = d.call("db_rows_add", json!({"parent":children[1],"rows":[{"Name":"Guest list"}]}))["ids"][0].clone();
    d.call("db_row_move", json!({"row":children[1],"parent":children[0]}));
    assert_eq!(d.get(Table::DatabaseRows, &list)["ancestors"], json!([launch, children[0], children[1]]));
    assert!(d.call("db_row_move", json!({"row":children[1],"parent":null}))["batchId"].is_string());
    assert!(d.get(Table::DatabaseRows, &children[1]).get("parentId").is_none());
    d.refuses("db_row_move", json!({"row":launch,"parent":children[0]}), "its own ancestor");
    let mut deepest = launch.clone();
    for i in 0..4 {
        deepest = d.call("db_rows_add", json!({"parent":deepest,"rows":[{"Name":format!("Level {}",i+2)}]}))["ids"][0]
            .clone();
    }
    d.refuses("db_rows_add", json!({"parent":deepest,"rows":[{"Name":"Too deep"}]}), "five levels deep");
    let other = d.call("db_create", json!({"name":"Other"}))["id"].clone();
    let elsewhere =
        d.w.ok(&d.key, AS, "db_rows_add", json!({"database":other,"rows":[{"Name":"Other row"}]}))["ids"][0].clone();
    d.refuses("db_row_move", json!({"row":children[0],"parent":elsewhere}), "No such parent");
    d.refuses("db_row_move", json!({"row":"not-a-row","parent":null}), "No such row");
    docs_access(&d, "comment");
    d.refuses("db_row_move", json!({"row":children[0],"parent":null}), "edit access to docs");
    assert_eq!(d.get(Table::DatabaseRows, &children[0])["parentId"], launch);
}
// TS: hub/convex/agentParity.test.ts:338. Nothing left out.
#[test]
fn template_crud_presets_tokens_order_and_acl() {
    let d = fixture("db-template-crud");
    d.prop(json!({"name":"Due","type":"date"}));
    let owner = d.prop(json!({"name":"Owner","type":"person"}));
    let bug = d
        .call("db_template_save", json!({"name":"Bug report","values":{"Name":"Bug: ","Due":"@today","Owner":"@me"}}))
        ["id"]
        .clone();
    d.call("db_template_save", json!({"name":"Idea","values":{}}));
    let listed = d.call("db_templates", json!({}));
    assert_eq!(
        listed.as_array().unwrap().iter().map(|t| t["name"].clone()).collect::<Vec<_>>(),
        vec![json!("Bug report"), json!("Idea")]
    );
    assert_eq!(listed[0]["presets"], json!({"Name":"Bug: ","Due":{"start":"@today"},"Owner":["@me"]}));
    assert_eq!(listed[1]["presets"], json!({}));
    d.call("db_templates_set", json!({"default":"Bug report","order":["Idea","Bug report"]}));
    let row = d.w.ok(&d.key, "claude@test", "db_rows_add", d.args(json!({"rows":[{}]})))["ids"][0].clone();
    assert_eq!(
        d.get(Table::DatabaseRows, &row)["values"][owner["id"].as_str().unwrap()],
        json!([d.w.member(&d.s, "claude@test")])
    );
    let due_id =
        d.call("db_schema", json!({}))["properties"].as_array().unwrap().iter().find(|p| p["name"] == "Due").unwrap()
            ["id"]
            .as_str()
            .unwrap()
            .to_owned();
    let today = crate::functions::js::to_iso_string(now_ms()).unwrap()[..10].to_owned();
    assert_eq!(d.get(Table::DatabaseRows, &row)["values"][&due_id], json!({"start":today}));
    let listed = d.call("db_templates", json!({}));
    assert_eq!(listed[0]["name"], "Idea");
    assert_eq!(listed[0]["default"], false);
    assert_eq!(listed[1]["name"], "Bug report");
    assert_eq!(listed[1]["default"], true);
    assert_eq!(d.call("db_template_save", json!({"template":bug,"name":"Bug"})), json!({"id":bug}));
    assert_eq!(d.call("db_template_duplicate", json!({"template":"Bug"}))["name"], "Bug copy");
    d.refuses("db_template_save", json!({"name":"Idea"}), "unique template name");
    d.refuses("db_templates_set", json!({"order":["Idea"]}), "every template once");
    d.refuses("db_template_save", json!({"name":"Auto","values":{"Missing":1}}), "No property Missing");
    assert_eq!(d.call("db_template_delete", json!({"template":"Bug"})), json!({"ok":true}));
    assert!(d.get(Table::Databases, &d.db).get("defaultTemplateId").is_none());
    assert_eq!(
        d.call("db_templates", json!({})).as_array().unwrap().iter().map(|t| t["name"].clone()).collect::<Vec<_>>(),
        vec![json!("Idea"), json!("Bug copy")]
    );
    docs_access(&d, "comment");
    d.refuses("db_template_delete", json!({"template":"Idea"}), "edit access to docs");
    d.refuses("db_templates_set", json!({"default":null}), "edit access to docs");
}
// TS: hub/convex/agentParity.test.ts:392. Nothing left out; fixture already has Notes and more properties, all included in its order.
#[test]
fn property_changes_keep_option_ids_and_remove_stale_values() {
    let d = fixture("db-props");
    let stage = d.prop(json!({"name":"Stage","type":"select","settings":{"options":["Open","Closed"]}}));
    let ids = d.add(json!([{"Name":"Crash","Stage":"Open","Notes":"On save"},{"Name":"Typo","Stage":"Closed"}]));
    let renamed=d.call("db_property_update",json!({"property":"Stage","name":"State","settings":{"options":["Open",{"name":"Won’t fix","color":"#ef4444"}]}}));
    let state = renamed.as_array().unwrap().iter().find(|p| p["id"] == stage["id"]).unwrap();
    assert_eq!(state["name"], "State");
    assert_eq!(
        state["settings"]["options"].as_array().unwrap().iter().map(|o| o["name"].clone()).collect::<Vec<_>>(),
        vec![json!("Open"), json!("Won’t fix")]
    );
    assert_eq!(state["settings"]["options"][1]["color"], "#ef4444");
    assert_eq!(state["settings"]["options"][0]["id"], stage["settings"]["options"][0]["id"]);
    assert!(state["settings"]["options"][1]["id"].as_str().unwrap().starts_with("o_"));
    assert_eq!(
        d.get(Table::DatabaseRows, &ids[0])["values"][stage["id"].as_str().unwrap()],
        stage["settings"]["options"][0]["id"]
    );
    assert!(d.get(Table::DatabaseRows, &ids[1])["values"][stage["id"].as_str().unwrap()].is_null());
    let updated=d.call("db_property_update",json!({"property":"State","settings":{"options":[{"id":stage["settings"]["options"][0]["id"],"name":"To do"},"Won’t fix"]}}));
    assert_eq!(
        updated.as_array().unwrap().iter().find(|p| p["id"] == stage["id"]).unwrap()["settings"]["options"][0]["name"],
        "To do"
    );
    assert_eq!(
        updated.as_array().unwrap().iter().find(|p| p["id"] == stage["id"]).unwrap()["settings"]["options"][0]["id"],
        stage["settings"]["options"][0]["id"]
    );
    d.refuses("db_property_update", json!({"property":"State","type":"text"}), "changed with db_property (op convert)");
    d.refuses("db_property_update", json!({"property":"Missing","name":"X"}), "No property Missing");
    let order = d.call("db_properties_order", json!({"order":["Notes","Name","State","Amount","Status"]}));
    assert_eq!(
        order.as_array().unwrap().iter().map(|p| p["name"].clone()).collect::<Vec<_>>(),
        vec![json!("Notes"), json!("Name"), json!("State"), json!("Amount"), json!("Status")]
    );
    d.refuses("db_properties_order", json!({"order":["Notes","Name"]}), "every property once");
    d.refuses("db_property_remove", json!({"property":"Name"}), "title property");
    let remaining = d.call("db_property_remove", json!({"property":"Notes"}));
    assert_eq!(
        remaining.as_array().unwrap().iter().map(|p| p["name"].clone()).collect::<Vec<_>>(),
        vec![json!("Name"), json!("State"), json!("Amount"), json!("Status")]
    );
    assert!(d.get(Table::DatabaseRows, &ids[0])["values"].get("notes").is_none());
    docs_access(&d, "comment");
    d.refuses("db_property_update", json!({"property":"State","name":"S"}), "edit access to docs");
}
// TS: hub/convex/agentParity.test.ts:465. Nothing left out.
#[test]
fn saved_views_merge_named_config_and_keep_personal_views_private() {
    let d = fixture("db-views");
    let due = d.prop(json!({"name":"Due","type":"date"}));
    let board=d.call("db_view_save",json!({"name":"Open by stage","type":"board","filters":{"property":"Status","op":"equals","value":"New"},"sorts":[{"property":"Due","direction":"asc"}],"group_by":"Status","properties":["Name","Due"],"settings":{"cardSize":"large","dateProperty":"Due"}}));
    assert_eq!(board["config"]["filters"], json!({"propertyId":"status","op":"equals","value":"new"}));
    assert_eq!(board["config"]["visibleProperties"], json!(["title", due["id"]]));
    assert_eq!(board["name"], "Open by stage");
    assert_eq!(board["config"]["sorts"], json!([{"propertyId":due["id"],"direction":"asc"}]));
    assert_eq!(board["config"]["settings"], json!({"cardSize":"large","dateProperty":due["id"]}));
    let changed = d.call(
        "db_view_save",
        json!({"view":"open by stage","name":"Open","group_by":null,"settings":{"cardSize":"small"}}),
    );
    assert_eq!(board["type"], "board");
    assert_eq!(board["visibility"], "shared");
    assert_eq!(board["config"]["groupBy"], "status");
    assert_eq!(changed["id"], board["id"]);
    assert!(changed["config"].get("groupBy").is_none());
    assert_eq!(changed["config"]["sorts"], board["config"]["sorts"]);
    assert_eq!(changed["config"]["settings"], json!({"cardSize":"small","dateProperty":due["id"]}));
    d.refuses("db_view_save", json!({"type":"map"}), "one of table");
    d.refuses("db_view_save", json!({"view":"Nope"}), "No view Nope");
    d.refuses("db_view_save", json!({"group_by":"Missing"}), "No property Missing");
    let opened = d.w.ui("databases:open", json!({"databaseId":d.db}));
    assert_eq!(opened["views"].as_array().unwrap().iter().find(|v| v["_id"] == board["id"]).unwrap()["name"], "Open");
    docs_access(&d, "comment");
    let mine = d.call("db_view_save", json!({"name":"Mine","visibility":"personal"}));
    assert_eq!(mine["visibility"], "personal");
    let other = d.w.ok(&d.key, "claude@test", "db_schema", d.args(json!({})));
    assert!(!other["views"].as_array().unwrap().iter().any(|v| v["name"] == "Mine"));
    assert!(d.call("db_schema", json!({}))["views"].as_array().unwrap().iter().any(|v| v["name"] == "Mine"));
    d.refuses("db_view_save", json!({"view":"Open","name":"Closed"}), "edit access to docs");
    d.refuses("db_view_delete", json!({"view":"Open"}), "edit access to docs");
    assert_eq!(d.call("db_view_delete", json!({"view":"Mine"})), json!({"ok":true}));
    assert!(!d.call("db_schema", json!({}))["views"].as_array().unwrap().iter().any(|v| v["name"] == "Mine"));
    assert_eq!(d.w.ok(&d.key, "claude@test", "db_view_delete", d.args(json!({"view":"Open"}))), json!({"ok":true}));
    let last = d.w.ok(&d.key, "claude@test", "db_schema", d.args(json!({})))["views"][0]["id"].clone();
    assert!(d
        .w
        .call(&d.key, "claude@test", "db_view_delete", d.args(json!({"view":last})))
        .unwrap_err()
        .to_string()
        .contains("at least one shared view"));
}
// TS: hub/convex/agentParity.test.ts:542. Nothing left out.
#[test]
fn conversion_pages_schema_and_cancel() {
    let d = fixture("db-convert");
    d.prop(json!({"name":"Stage","type":"text"}));
    d.add(json!((0..150)
        .map(|i| json!({"Name":format!("Bug {i}"),"Stage":if i%3==0{"Stuck"}else{"Open"}}))
        .collect::<Vec<_>>()));
    let first = d.call(
        "db_property_convert",
        json!({"property":"Stage","type":"select","settings":{"options":["Open","Closed"]}}),
    );
    assert_eq!(first["done"], false);
    assert!(first["cursor"].is_string());
    assert!(first["batch_id"].is_string());
    assert_eq!(
        d.call("db_schema", json!({}))["conversion"],
        json!({"property":"Stage","type":"select","batch_id":first["batch_id"],"cursor":first["cursor"]})
    );
    d.refuses("db_property_update", json!({"property":"Stage","name":"S"}), "convert");
    d.refuses("db_property_convert", json!({"batch_id":"another","cursor":first["cursor"]}), "No such conversion");
    let last = d.call("db_property_convert", json!({"batch_id":first["batch_id"],"cursor":first["cursor"]}));
    assert_eq!(last["done"], true);
    assert!(last["cursor"].is_null());
    assert_eq!(
        d.call("db_schema", json!({}))["properties"].as_array().unwrap().iter().find(|p| p["name"] == "Stage").unwrap()
            ["type"],
        "select"
    );
    assert_eq!(first["cleared"].as_u64().unwrap() + last["cleared"].as_u64().unwrap(), 50);
    assert!(d.call("db_schema", json!({})).get("conversion").is_none());
    assert_eq!(
        d.call("db_query", json!({"filters":{"property":"Stage","op":"equals","value":"Open"},"limit":500}))["total"],
        100
    );
    d.refuses("db_property_convert", json!({"property":"Stage","type":"select"}), "select property already");
    assert_eq!(d.call("db_property_convert", json!({"property":"Stage","type":"text"}))["done"], false);
    assert_eq!(d.call("db_property_convert_cancel", json!({})), json!({"ok":true,"cancelled":true}));
    let schema = d.call("db_schema", json!({}));
    assert!(schema.get("conversion").is_none());
    assert_eq!(
        schema["properties"].as_array().unwrap().iter().find(|p| p["name"] == "Stage").unwrap()["type"],
        "select"
    );
    assert_eq!(d.call("db_query", json!({"filters":{"property":"Stage","op":"equals","value":"Open"}}))["total"], 100);
    assert_eq!(d.call("db_property_convert_cancel", json!({}))["cancelled"], false);
    docs_access(&d, "comment");
    d.refuses("db_property_convert", json!({"property":"Stage","type":"text"}), "edit access to docs");
    d.refuses("db_property_convert_cancel", json!({}), "edit access to docs");
}
fn attach(d: &Fixture, page: &Value, name: &str) -> String {
    attach_to_page(&d.w, &d.s, &d.w.member(&d.s, AS), page, name)
}
/// A file on a page, as an upload leaves it.
pub(crate) fn attach_to_page(w: &World, s: &Studio, by: &str, page: &Value, name: &str) -> String {
    use crate::storage::{self, UploadRecord};
    let id = w
        .app
        .store
        .write(|w| {
            storage::put_bytes(w, name, b"img")?;
            storage::record_upload(
                w,
                &UploadRecord {
                    path: name.into(),
                    store: "postgres".into(),
                    key: name.into(),
                    workspace_id: s.ws.clone(),
                    owner: "unused-owner".into(),
                    size: 3,
                    sha256: "test".into(),
                    content_type: Some("image/png".into()),
                    grant: None,
                },
            )
        })
        .unwrap();
    w.put(Table::DocMedia,json!({"workspaceId":s.ws,"docId":page,"storageId":id,"name":name,"size":3,"contentType":"image/png","createdBy":by}));
    id
}
// TS: hub/convex/agentParity.test.ts:609. Postgres storage setup replaced by the core's upload store; all action assertions retained.
#[test]
fn row_files_accept_only_attachments_on_that_page() {
    let d = fixture("db-files");
    let screens = d.prop(json!({"name":"Screens","type":"files"}));
    let ids = d.add(json!([{"Name":"Crash"},{"Name":"Typo"}]));
    let page = d.call("db_row_files", json!({"row":ids[0]}))["pageId"].clone();
    assert_eq!(d.get(Table::Docs, &page)["databaseRowId"], ids[0]);
    assert_eq!(d.call("db_row_files", json!({"row":ids[0]}))["pageId"], page);
    let other = d.call("db_row_files", json!({"row":ids[1]}))["pageId"].clone();
    let first = attach(&d, &page, "agent-a");
    let second = attach(&d, &page, "agent-b");
    let elsewhere = attach(&d, &other, "agent-c");
    assert!(d.call("db_row_files", json!({"row":ids[0],"property":"Screens","files":[first]}))["batchId"].is_string());
    d.call("db_row_files", json!({"row":ids[0],"property":"screens","files":[second,first]}));
    assert_eq!(d.get(Table::DatabaseRows, &ids[0])["values"][screens["id"].as_str().unwrap()], json!([first, second]));
    d.refuses(
        "db_row_files",
        json!({"row":ids[0],"property":"Screens","files":[elsewhere]}),
        "Attach files to this row page first",
    );
    d.refuses("db_row_files", json!({"row":ids[0],"property":"Name","files":[first]}), "Choose a files property");
    d.refuses("db_row_files", json!({"row":"nope","property":"Screens","files":[first]}), "No such row");
    docs_access(&d, "comment");
    let third = d.w.ui("databases:rowsAdd", json!({"databaseId":d.db,"rows":[{}]}))["ids"][0].clone();
    assert!(d.call("db_row_files", json!({"row":third}))["pageId"].is_string());
    d.refuses("db_row_files", json!({"row":ids[0],"property":"Screens","files":[first]}), "edit access to docs");
}
// TS: hub/convex/agentParity.test.ts:919. Nothing left out.
#[test]
fn database_names_share_the_app_limit() {
    let d = fixture("db-name-limit");
    let args = json!({"databaseId":d.db,"name":"n".repeat(201)});
    assert!(d.w.ui_as(&d.w.app.identity, "databases:update", args).unwrap_err().to_string().contains("at most 200"));
    d.w.ui("databases:update", json!({"databaseId":d.db,"name":format!("  {}  ","n".repeat(200))}));
    assert_eq!(d.get(Table::Databases, &d.db)["name"], "n".repeat(200));
    d.refuses("db_update", json!({"name":"n".repeat(201)}), "at most 200");
}
// TS: hub/convex/agentParity.test.ts:933. Nothing left out.
#[test]
fn row_archive_order_restore() {
    let d = fixture("db-archive");
    let row = d.add(json!([{"Name":"Row"}]))[0].clone();
    d.call("db_rows_update", json!({"edits":[{"id":row,"order":123}]}));
    assert_eq!(d.get(Table::DatabaseRows, &row)["order"], 123);
    d.call("db_rows_update", json!({"edits":[{"id":row,"archived":true}]}));
    assert_eq!(d.get(Table::DatabaseRows, &row)["archived"], true);
    d.refuses("db_rows_update", json!({"edits":[{"id":row,"values":{"Name":"Changed"}}]}), "unavailable");
    d.call("db_rows_update", json!({"edits":[{"id":row,"archived":false}]}));
    assert_eq!(d.get(Table::DatabaseRows, &row)["archived"], false);
    d.refuses("db_rows_update", json!({"edits":[{"id":row,"archived":"no"}]}), "archived must be true or false");
}
// TS: hub/convex/agentParity.test.ts:954. Nothing left out.
#[test]
fn ambiguous_view_names_never_delete_a_view() {
    let d = fixture("db-view-names");
    let data = json!({"databaseId":d.db,"name":"Sign up","fields":[{"propertyId":"title","label":"Name","help":"","required":true}],"defaults":{},"thankYou":""});
    let first = d.w.ui("databaseForms:save", data.clone());
    d.w.ui("databaseForms:save", data);
    d.refuses("db_form_delete", json!({"form":"sign up"}), "2 forms are called sign up. Use its ID from db_read");
    assert_eq!(d.w.ui("databaseForms:list", json!({"databaseId":d.db})).as_array().unwrap().len(), 2);
    assert_eq!(d.call("db_form_delete", json!({"form":first})), json!({"ok":true}));
    d.w.ui("databases:saveView", json!({"databaseId":d.db,"name":"Table","type":"table","config":{}}));
    let before = d.call("db_schema", json!({}))["views"].clone();
    d.refuses("db_view_delete", json!({"view":"Table"}), "views are called Table");
    assert_eq!(d.call("db_schema", json!({}))["views"], before);
}
// TS: hub/convex/agentParity.test.ts:982. Nothing left out.
#[test]
fn conversion_continuations_must_match_the_original_request() {
    let d = fixture("db-convert-match");
    d.prop(json!({"name":"Stage","type":"text"}));
    d.prop(json!({"name":"Other","type":"text"}));
    d.add(json!((0..101).map(|i| json!({"Name":format!("Row {i}"),"Stage":"10","Other":"20"})).collect::<Vec<_>>()));
    let first = d.call("db_property_convert", json!({"property":"Stage","type":"number"}));
    assert_eq!(first["done"], false);
    d.refuses(
        "db_property_convert",
        json!({"cursor":first["cursor"],"batch_id":first["batch_id"],"property":"Other","type":"checkbox"}),
        "makes Stage a number property. Carry it on with only its cursor and batch_id",
    );
    d.refuses(
        "db_property_convert",
        json!({"cursor":first["cursor"],"batch_id":first["batch_id"],"type":"number"}),
        "Carry it on",
    );
    assert_eq!(
        d.call(
            "db_property_convert",
            json!({"cursor":first["cursor"],"batch_id":first["batch_id"],"property":"Stage","type":"number"})
        )["done"],
        true
    );
    let schema = d.call("db_schema", json!({}));
    for (name, ty) in [("Stage", "number"), ("Other", "text")] {
        assert_eq!(schema["properties"].as_array().unwrap().iter().find(|p| p["name"] == name).unwrap()["type"], ty);
    }
}
// TS: hub/convex/agentParity.test.ts:1018. Nothing left out.
#[test]
fn files_property_is_checked_before_page_creation() {
    let d = fixture("db-files-first");
    let row = d.add(json!([{"Name":"Row"}]))[0].clone();
    d.refuses("db_row_files", json!({"row":row,"property":"Name"}), "Choose a files property");
    assert!(d.get(Table::DatabaseRows, &row).get("pageId").is_none());
}
// TS: hub/convex/agentParity.test.ts:1029. Nothing left out; parent setup uses db_row_move.
#[test]
fn preview_binds_subitems_and_restore_only_restores_the_named_row() {
    let d = fixture("db-sub-preview");
    let parents = d.add(json!((0..51).map(|i| json!({"Name":format!("Parent {i}")})).collect::<Vec<_>>()));
    let extra = d.add(json!([{"Name":"Child"},{"Name":"Late"}]));
    d.call("db_row_move", json!({"row":extra[0],"parent":parents[0]}));
    let mut update = json!({"edits":parents.as_array().unwrap().iter().map(|id|json!({"id":id,"archived":true,"archive_children":true})).collect::<Vec<_>>()});
    let preview = d.call("db_rows_update", update.clone());
    assert_eq!(preview["count"], 51);
    d.call("db_row_move", json!({"row":extra[1],"parent":parents[0]}));
    let mut confirm = update.clone();
    confirm["confirmation"] = preview["confirmation"].clone();
    d.refuses("db_rows_update", confirm, "Rows changed after the preview");
    assert_eq!(d.get(Table::DatabaseRows, &extra[1])["archived"], false);
    let preview = d.call("db_rows_update", update.clone());
    update["confirmation"] = preview["confirmation"].clone();
    let done = d.call("db_rows_update", update);
    assert_eq!(done["updated"], 51);
    let mut children = done["archivedSubitems"].as_array().unwrap().clone();
    children.sort_by_key(ToString::to_string);
    let mut expected = extra.as_array().unwrap().clone();
    expected.sort_by_key(ToString::to_string);
    assert_eq!(children, expected);
    assert_eq!(d.get(Table::DatabaseRows, &extra[1])["archived"], true);
    d.refuses(
        "db_rows_update",
        json!({"edits":[{"id":parents[0],"archived":false,"archive_children":true}]}),
        "archive_children goes with archived: true",
    );
    d.call("db_rows_update", json!({"edits":[{"id":parents[0],"archived":false}]}));
    assert_eq!(d.get(Table::DatabaseRows, &parents[0])["archived"], false);
    assert_eq!(d.get(Table::DatabaseRows, &extra[0])["archived"], true);
    d.call("db_rows_update", json!({"edits":[{"id":extra[0],"archived":false}]}));
    assert_eq!(d.get(Table::DatabaseRows, &extra[0])["archived"], false);
    d.refuses(
        "db_rows_update",
        json!({"row_ids":[extra[0]],"values":{},"dry_run":"true"}),
        "dry_run must be true or false",
    );
}
// TS: hub/convex/agentParity.test.ts:1067. Nothing left out.
#[test]
fn query_prepare_stores_formula_and_viewer_can_make_row_page() {
    let d = fixture("db-prepare");
    d.prop(json!({"name":"Double","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") * 2","resultType":"number"}}}));
    let ids = d.add(json!([{"Name":"Low","Amount":1},{"Name":"High","Amount":5}]));
    let filter = json!({"filters":{"property":"Double","op":"gt","value":4}});
    d.refuses(
        "db_query",
        filter.clone(),
        "Double must be stored before a query can use it. Call db_query again with prepare: true",
    );
    let mut prepare = filter.clone();
    prepare["prepare"] = json!(true);
    assert_eq!(d.call("db_query", prepare)["rows"][0]["id"], ids[1]);
    assert_eq!(d.call("db_query", filter)["rows"][0]["id"], ids[1]);
    docs_access(&d, "view");
    assert!(d.call("db_row_files", json!({"row":ids[0]}))["pageId"].is_string());
    d.refuses("db_rows_update", json!({"row_ids":[ids[0]],"values":{"Amount":2}}), "edit access to docs");
}
// TS: hub/convex/agentParity.test.ts:1093. Board, issue and inbox actions left out because they are outside this unit.
#[test]
fn view_widths_merge_and_reset() {
    let d = fixture("db-widths");
    let v = d.call("db_view_save", json!({"name":"Wide","widths":{"Name":350}}));
    assert_eq!(v["config"]["widths"], json!({"title":350}));
    assert_eq!(d.call("db_view_save", json!({"view":v["id"],"widths":{"Name":null}}))["config"]["widths"], json!({}));
    d.refuses("db_view_save", json!({"view":v["id"],"widths":{"Name":20}}), "Invalid column width");
}
// TS: hub/convex/agentParity.test.ts:1147. Board, doc, project and folder changes left out as outside this unit.
#[test]
fn database_and_view_limits_do_not_cut_values() {
    let d = fixture("db-limits");
    d.refuses(
        "db_view_save",
        json!({"name":"v".repeat(150)}),
        "A view name is at most 100 characters; this one is 150",
    );
    d.refuses("db_view_save", json!({"name":"Frozen","frozen":true}), "frozen must be a number");
    assert_eq!(d.call("db_update", json!({"name":format!("  {}  ","n".repeat(200))}))["name"], "n".repeat(200));
    d.refuses("db_update", json!({"description":"d".repeat(5001)}), "description is at most 5000 characters");
    assert!(d
        .w
        .ui_as(&d.w.app.identity, "databases:update", json!({"databaseId":d.db,"description":"d".repeat(5001)}))
        .is_err());
    let row = d.add(json!([{"Name":"Row"}]))[0].clone();
    assert!(d.call("db_row_files", json!({"row":row}))["pageId"].is_string());
}
// TS: hub/convex/agentParity.test.ts:1196. Nothing left out.
#[test]
fn edits_keep_id_order_and_refuse_unknown_fields_and_mixed_confirmation() {
    let d = fixture("db-edit-order");
    for children in [false, true] {
        let ids = d.add(json!([{"Name":"Parent"},{"Name":"Child"}]));
        d.call("db_row_move", json!({"row":ids[1],"parent":ids[0]}));
        d.call("db_rows_update",json!({"edits":[{"id":ids[1],"archived":true,"archive_children":children},{"id":ids[0],"archived":true,"archive_children":children}]}));
        let child = d.get(Table::DatabaseRows, &ids[1]);
        assert_eq!(child["archived"], true);
        assert_eq!(child["parentId"], ids[0]);
        assert_eq!(d.get(Table::DatabaseRows, &ids[0])["archived"], true);
    }
    let ids = d.add(json!([{"Name":"Parent"},{"Name":"Child"}]));
    d.refuses(
        "db_rows_update",
        json!({"edits":[{"id":ids[1],"archive":true}]}),
        "An edit takes id, values, order, archived, archive_children, expect; not archive",
    );
    d.refuses(
        "db_form_save",
        json!({"name":"Intake","questions":[{"property":"Name","requred":true}]}),
        "A question takes property, label, help, required; not requred",
    );
    assert_eq!(d.call("db_forms", json!({})), json!([]));
    d.refuses(
        "db_rows_update",
        json!({"row_ids":[ids[1]],"values":{"Name":"X"},"dry_run":true,"confirmation":"x"}),
        "dry_run previews and confirmation applies",
    );
    assert_eq!(d.get(Table::DatabaseRows, &ids[1])["archived"], false);
}
// TS: hub/convex/agentParity.test.ts:1236. Board, doc, inbox, project and message changes left out as outside this unit.
#[test]
fn database_icons_share_the_app_limit() {
    let d = fixture("db-icons");
    d.refuses("db_update", json!({"icon":"i".repeat(33)}), "A database icon is at most 32 characters");
    assert!(d
        .w
        .ui_as(&d.w.app.identity, "databases:update", json!({"databaseId":d.db,"icon":"i".repeat(33)}))
        .unwrap_err()
        .to_string()
        .contains("A database icon is at most 32 characters"));
}
// TS: hub/convex/agentParity.test.ts:1291. Nothing left out.
#[test]
fn list_skips_archived_rows_and_reports_read_budget() {
    let d = fixture("db-list-budget");
    let mut copy = d.get(Table::Databases, &d.db).as_object().unwrap().clone();
    copy.remove("_id");
    copy.remove("_creationTime");
    let insert = |start, end| {
        d.w.app
            .store
            .write(|w| {
                for i in start..end {
                    let mut row = copy.clone();
                    row.insert("name".into(), json!(format!("Old {i}")));
                    row.insert("archived".into(), json!(true));
                    w.insert(Table::Databases, row)?;
                }
                Ok(())
            })
            .unwrap()
    };
    insert(0, 1000);
    let last = d.call("db_create", json!({"name":"Last"}))["id"].clone();
    assert_eq!(
        d.call("db_list", json!({})).as_array().unwrap().iter().map(|r| r["id"].clone()).collect::<Vec<_>>(),
        vec![d.db.clone(), last]
    );
    insert(1000, 5000);
    d.refuses("db_list", json!({}), "too many databases here to list them all at once");
}
// TS: hub/convex/agentParity.test.ts:1358. Document icon changes left out as outside this unit.
#[test]
fn template_names_trim_and_repeated_conversion_keeps_options() {
    let d = fixture("db-repeat-convert");
    let t = d.call("db_template_save", json!({"name":format!("{}From app{}"," ".repeat(110)," ".repeat(110))}));
    assert_eq!(d.get(Table::DatabaseTemplates, &t["id"])["name"], "From app");
    d.prop(json!({"name":"Stage","type":"text"}));
    d.add(json!((0..101).map(|i| json!({"Name":format!("Bug {i}"),"Stage":"Open"})).collect::<Vec<_>>()));
    d.refuses(
        "db_property_convert",
        json!({"property":"Stage","type":"select","batch_id":false}),
        "batch_id carries on a conversion with its cursor",
    );
    assert!(d.get(Table::Databases, &d.db).get("conversion").is_none());
    let mut asked = json!({"property":"Stage","type":"select","settings":{"options":["Open","Closed"]}});
    let first = d.call("db_property_convert", asked.clone());
    assert_eq!(first["done"], false);
    asked["cursor"] = first["cursor"].clone();
    asked["batch_id"] = first["batch_id"].clone();
    assert_eq!(d.call("db_property_convert", asked)["done"], true);
    assert!(d.get(Table::Databases, &d.db).get("conversion").is_none());
}
// TS: hub/convex/agentParity.test.ts:1390. Nothing left out.
#[test]
fn settings_and_options_refuse_misspellings_and_invalid_values() {
    let d = fixture("db-settings");
    d.prop(json!({"name":"Stage","type":"status","settings":{"options":["Open"]}}));
    d.refuses(
        "db_view_save",
        json!({"name":"Cards","type":"gallery","settings":{"cardSize":"giant"}}),
        "Invalid card size",
    );
    assert!(d
        .w
        .ui_as(
            &d.w.app.identity,
            "databases:saveView",
            json!({"databaseId":d.db,"name":"Cards","type":"gallery","config":{"settings":{"cardSize":"giant"}}})
        )
        .is_err());
    d.refuses("db_view_save", json!({"name":"Cards","type":"gallery","settings":{"cardsize":"small"}}), "not cardsize");
    d.refuses(
        "db_view_save",
        json!({"name":"Month","type":"calendar","settings":{"calendarMode":"year"}}),
        "Invalid calendar mode",
    );
    assert!(d.call("db_view_save", json!({"name":"Cards","type":"gallery","settings":{"cardSize":"small"}}))["id"]
        .is_string());
    d.refuses(
        "db_property_update",
        json!({"property":"Stage","settings":{"options":["Open",{"name":"Shipped","gruop":"done"}]}}),
        "An option takes id, name, color, group; not gruop",
    );
    d.refuses(
        "db_property_add",
        json!({"property":{"name":"Kind","type":"select","settings":{"options":[{"name":"Bug","colour":"red"}]}}}),
        "An option takes id, name, color, group; not colour",
    );
    let props = d.call(
        "db_property_update",
        json!({"property":"Stage","settings":{"options":["Open",{"name":"Shipped","group":"done"}]}}),
    );
    let stage = props.as_array().unwrap().iter().find(|p| p["name"] == "Stage").unwrap();
    assert_eq!(stage["settings"]["options"][0]["group"], "todo");
    assert_eq!(stage["settings"]["options"][1]["group"], "done");
}
// TS: hub/convex/agentParity.test.ts:1435. Nothing left out.
#[test]
fn row_selection_has_one_source_and_per_row_values() {
    let d = fixture("db-select");
    let ids = d.add(json!([{"Name":"One"},{"Name":"Two"}]));
    d.refuses("db_rows_update",json!({"row_ids":[ids[0]],"filters":{"property":"Name","op":"equals","value":"Two"},"values":{"Name":"Changed"}}),"Choose rows with one of edits, row_ids or filters; not row_ids and filters");
    d.refuses(
        "db_rows_update",
        json!({"edits":[{"id":ids[1],"values":{"Name":"Changed"}}],"row_ids":[ids[1]]}),
        "not edits and row_ids",
    );
    d.refuses(
        "db_rows_update",
        json!({"edits":[{"id":ids[1],"archived":true}],"values":{"Name":"Changed"}}),
        "Each edit has its own values",
    );
    assert!(!json!(d.rows()).to_string().contains("Changed"));
}
// TS: hub/convex/agentParity.test.ts:1454. File, document, board and project actions left out as outside this unit.
#[test]
fn property_settings_and_option_ids_are_never_ignored() {
    let d = fixture("db-setting-keys");
    let before = d.call("db_schema", json!({}))["properties"].clone();
    for (p, msg) in [
        (json!({"name":"Score","type":"number","settings":{"minn":0}}), "not minn"),
        (
            json!({"name":"Total","type":"formula","settings":{"formula":{"expresion":"1","resultType":"number"}}}),
            "settings.formula takes expression, resultType, bindings, relatedBindings; not expresion",
        ),
        (json!({"name":"Extra","type":"text","setings":{}}), "A property takes id, name, type, settings; not setings"),
    ] {
        d.refuses("db_property_add", json!({"property":p}), msg);
    }
    assert_eq!(d.call("db_schema", json!({}))["properties"], before);
    let stage = d.prop(json!({"name":"Stage","type":"status","settings":{"options":["Open"],"pinned":true}}));
    d.refuses("db_property_update", json!({"property":"Stage","settings":{"hideWhenEmty":false}}), "not hideWhenEmty");
    d.refuses(
        "db_property_update",
        json!({"property":"Stage","settings":{"hideWhenEmpty":"false"}}),
        "hideWhenEmpty is true or false",
    );
    d.refuses(
        "db_property_add",
        json!({"property":{"name":"Due","type":"date","settings":{"relative":"false"}}}),
        "relative is true or false",
    );
    d.refuses("db_property_add",json!({"property":{"name":"Total","type":"formula","settings":{"formula":{"expression":"1","resultType":"number","bindings":{"x":5}}}}}),"Total: formula.bindings maps names to property IDs, each as text");
    let mut invalid_pinned = d.call("db_schema", json!({}))["properties"].clone();
    invalid_pinned.as_array_mut().unwrap().iter_mut().find(|p| p["name"] == "Stage").unwrap()["settings"]["pinned"] =
        json!(1);
    assert!(d
        .w
        .ui_as(&d.w.app.identity, "databases:properties", json!({"databaseId":d.db,"properties":invalid_pinned}))
        .unwrap_err()
        .to_string()
        .contains("pinned is true or false"));
    let updated = d.call("db_property_update", json!({"property":"Stage","settings":{"hideWhenEmpty":false}}));
    let s = updated.as_array().unwrap().iter().find(|p| p["name"] == "Stage").unwrap();
    assert_eq!(s["settings"]["hideWhenEmpty"], false);
    assert_eq!(s["settings"]["pinned"], true);
    d.refuses(
        "db_property_update",
        json!({"property":"Stage","settings":{"options":[{"id":"o_mine","name":"Open"}]}}),
        &format!("The option Open has the id {}, not o_mine", stage["settings"]["options"][0]["id"].as_str().unwrap()),
    );
    d.prop(json!({"name":"Kind","type":"text"}));
    d.add(json!((0..101).map(|i| json!({"Name":format!("Bug {i}"),"Kind":"Crash"})).collect::<Vec<_>>()));
    let mut asked = json!({"property":"Kind","type":"select","settings":{"options":["Crash"]}});
    let first = d.call("db_property_convert", asked.clone());
    asked["cursor"] = first["cursor"].clone();
    asked["batch_id"] = first["batch_id"].clone();
    let mut wrong = asked.clone();
    wrong["settings"] = json!({"options":[{"id":"o_mine","name":"Crash"}]});
    d.refuses("db_property_convert", wrong, "not o_mine");
    assert_eq!(d.call("db_property_convert", asked)["done"], true);
}
// TS: hub/convex/agentParity.test.ts:1526. Folder ordering left out as outside this unit.
#[test]
fn legacy_null_view_settings_and_filtered_update_paging() {
    let d = fixture("db-legacy-view");
    let v = d.call("db_view_save", json!({"name":"Cards","type":"gallery"}));
    d.w.patch(Table::DatabaseViews,v["id"].as_str().unwrap(),json!({"config":{"settings":{"cardSize":null,"calendarMode":null,"timelineTable":null,"showEmptyGroups":null}}}));
    assert_eq!(d.call("db_view_save", json!({"view":"Cards","name":"All cards"}))["name"], "All cards");
    d.refuses(
        "db_view_save",
        json!({"name":"Plan","type":"timeline","settings":{"timelineZoom":false}}),
        "Invalid timeline zoom",
    );
    d.refuses("db_view_save",json!({"name":"Open","filters":{"op":"and","filters":[{"property":"Name","op":"not_empty"}],"exclude":{"property":"Name","op":"equals","value":"Secret"}}}),"A filter group takes op, filters; not exclude");
    d.refuses(
        "db_query",
        json!({"filters":{"property":"Name","op":"equals","value":"x","negate":true}}),
        "A filter takes property, propertyId, op, value; not negate",
    );
    d.refuses("db_query", json!({"sorts":[{"property":"Name","direction":"asc","nulls":"last"}]}), "not nulls");
    assert!(!d.call("db_schema", json!({}))["views"].as_array().unwrap().iter().any(|v| v["name"] == "Open"));
    d.add(json!([{"Name":"One"},{"Name":"Two"},{"Name":"Three"}]));
    assert!(d.call(
        "db_rows_update",
        json!({"filters":{"property":"Name","op":"not_empty"},"values":{"Name":"Seen"},"limit":2})
    )["cursor"]
        .is_string());
    assert_eq!(d.rows().iter().filter(|r| r["values"]["Name"] == "Seen").count(), 2);
    d.prop(json!({"name":"Edited","type":"edited_time"}));
    d.refuses("db_rows_update",json!({"filters":{"property":"Name","op":"not_empty"},"sorts":[{"property":"Edited","direction":"asc"}],"values":{"Name":"Again"},"limit":1}),"changes the sort of more rows than one page holds");
    d.prop(json!({"name":"Kind","type":"text"}));
    d.add(json!((0..101).map(|i| json!({"Name":format!("Bug {i}")})).collect::<Vec<_>>()));
    let ids = d.add(json!([{"Name":"Parent"},{"Name":"Child"}]));
    assert_eq!(d.call("db_property_convert", json!({"property":"Kind","type":"select"}))["done"], false);
    d.refuses("db_row_move", json!({"row":ids[1],"parent":ids[0]}), "A property is being converted");
    d.call("db_property_convert_cancel", json!({}));
}
// TS: hub/convex/agentParity.test.ts:1587. App-only schema validation cases left out; retained agent changes and unchanged schema save.
#[test]
fn legacy_invalid_settings_allow_unrelated_changes() {
    let d = fixture("db-legacy-setting");
    let mut props = d.call("db_schema", json!({}))["properties"].clone();
    for p in props.as_array_mut().unwrap() {
        if p["name"] == "Notes" {
            p["settings"] = json!({"relative":"false"});
        }
    }
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"properties":props}));
    d.call("db_property_update", json!({"property":"Amount","name":"Points"}));
    d.call("db_property_update", json!({"property":"Notes","name":"Remarks"}));
    assert_eq!(d.call("db_property_convert", json!({"property":"Points","type":"text"}))["done"], true);
    let props = d.call("db_schema", json!({}))["properties"].clone();
    d.w.ui("databases:properties", json!({"databaseId":d.db,"properties":props}));
    d.refuses(
        "db_property_update",
        json!({"property":"Remarks","settings":{"relative":"no"}}),
        "Remarks: relative is true or false",
    );
}
// TS: hub/convex/agentParity.test.ts:1616. Nothing left out; pair uses the fixture database name.
#[test]
fn conflicting_selectors_merged_nulls_and_search_beside_ids_are_refused() {
    let d = fixture("db-selectors");
    let flag = d.prop(json!({"name":"Flag","type":"checkbox"}));
    d.refuses(
        "db_view_save",
        json!({"name":"Alpha","filters":{"property":"Name","propertyId":flag["id"],"op":"equals","value":"Alpha"}}),
        "A filter names two properties: Name and",
    );
    d.refuses(
        "db_query",
        json!({"sorts":[{"property":"Name","propertyId":flag["id"],"direction":"asc"}]}),
        "A sort names two properties",
    );
    assert_eq!(
        d.call("db_query", json!({"sorts":[{"property":"Name","propertyId":"title","direction":"asc"}]}))["rows"],
        json!([])
    );
    d.call("db_view_save", json!({"name":"Cards","type":"gallery","settings":{"cardSize":"large"}}));
    for key in ["settings", "widths"] {
        let mut a = json!({"view":"Cards"});
        a[key] = Value::Null;
        d.refuses("db_view_save", a, &format!("{key} takes the ones to change"));
    }
    let ids = d.add(json!([{"Name":"Secret"},{"Name":"Public"}]));
    d.refuses(
        "db_rows_update",
        json!({"row_ids":[ids[1]],"search":"Secret","values":{"Name":"Changed"}}),
        "search goes with filters",
    );
    d.prop(json!({"name":"Blocks","type":"relation","settings":{"relation":{"databaseId":d.db}}}));
    d.refuses("db_rows_update",json!({"filters":{"property":"Name","op":"not_empty"},"sorts":[{"property":"Leads (Blocks)","direction":"asc"}],"values":{"Blocks":[ids[0]]},"limit":1}),"changes the sort of more rows than one page holds");
}
// TS: hub/convex/agentParity.test.ts:1647. Nothing left out.
#[test]
fn undo_waits_for_conversion() {
    let d = fixture("db-convert-undo");
    let row = d.add(json!([{"Name":"Public"}]))[0].clone();
    d.prop(json!({"name":"Kind","type":"text"}));
    d.add(json!((0..101).map(|i| json!({"Name":format!("Bug {i}"),"Kind":"1"})).collect::<Vec<_>>()));
    d.call("db_rows_update", json!({"row_ids":[row],"values":{"Kind":"2"},"batch_id":"kind-2"}));
    assert_eq!(d.call("db_property_convert", json!({"property":"Kind","type":"number"}))["done"], false);
    assert!(d
        .w
        .ui_as(&d.w.app.identity, "databases:undo", json!({"databaseId":d.db,"batchId":"kind-2","undoId":"undo"}))
        .unwrap_err()
        .to_string()
        .contains("convert"));
    d.call("db_property_convert_cancel", json!({}));
    assert_eq!(d.w.ui("databases:undo", json!({"databaseId":d.db,"batchId":"kind-2","undoId":"undo"}))["restored"], 1);
}
// TS: hub/convex/agentParity.test.ts:1679. Channel/file actions left out as outside this unit.
#[test]
fn property_name_id_collisions_are_never_guessed() {
    let d = fixture("db-crossed");
    d.prop(json!({"id":"alpha","name":"State","type":"text"}));
    d.prop(json!({"id":"State","name":"Confidential","type":"text"}));
    for (action, a) in [
        ("db_query", json!({"filters":{"property":"State","op":"empty"}})),
        ("db_rows_add", json!({"rows":[{"Name":"Example","State":"Open"}]})),
        ("db_property_remove", json!({"property":"State"})),
    ] {
        d.refuses(action, a, "State is the ID of Confidential and the name of another property");
    }
    let row = d.add(json!([{"Name":"Example","alpha":"Open","Confidential":"Hidden"}]))[0].clone();
    assert_eq!(d.get(Table::DatabaseRows, &row)["values"]["alpha"], "Open");
    assert_eq!(d.get(Table::DatabaseRows, &row)["values"]["State"], "Hidden");
    d.refuses(
        "db_query",
        json!({"filters":{"property":"Confidential","propertyId":"alpha","op":"empty"}}),
        "A filter names two properties: Confidential and alpha",
    );
    d.call("db_property_remove", json!({"property":"alpha"}));
    assert!(!d.call("db_schema", json!({}))["properties"].as_array().unwrap().iter().any(|p| p["id"] == "alpha"));
    d.refuses(
        "db_query",
        json!({"filters":{"propertyId":"Confidential","op":"empty"}}),
        "No property with the ID Confidential",
    );
}
// TS: hub/convex/agentParity.test.ts:1712. Doc, board, file and MCP catalogue assertions left out as outside this unit.
#[test]
fn null_relation_flag_and_narrowing_without_filter_are_refused() {
    let d = fixture("db-null-relation");
    d.refuses("db_property_add",json!({"property":{"name":"Blocks","type":"relation","settings":{"relation":{"databaseId":d.db,"twoWay":null}}}}),"Blocks: relation.twoWay is true or false");
    let row = d.add(json!([{"Name":"One"}]))[0].clone();
    d.refuses(
        "db_rows_update",
        json!({"row_ids":[row],"values":{"Name":"Two"},"group_by":"Nope"}),
        "group_by goes with filters",
    );
}
// TS: hub/convex/agentParity.test.ts:1742. Board, doc and file selectors left out as outside this unit.
#[test]
fn template_and_option_id_collisions_and_null_selectors_are_refused() {
    let d = fixture("db-reference-collisions");
    let a = d.call("db_template_save", json!({"name":"A","values":{}}))["id"].clone();
    let b = d.call("db_template_save", json!({"name":"B","values":{}}))["id"].clone();
    d.refuses(
        "db_template_save",
        json!({"template":a,"name":b}),
        "is the ID of the template B. Give this template another name",
    );
    d.w.patch(Table::DatabaseTemplates, a.as_str().unwrap(), json!({"name":b}));
    d.refuses("db_template_delete", json!({"template":b}), "Or name it by template_id");
    d.refuses(
        "db_rows_add",
        json!({"template":b,"rows":[{"Name":"From a template"}]}),
        "is the ID of B and the name of another template",
    );
    let templates = d.call("db_templates", json!({}));
    assert_eq!(templates.as_array().unwrap().len(), 2);
    assert_eq!(
        templates.as_array().unwrap().iter().map(|t| t["id"].clone()).collect::<HashSet<_>>(),
        HashSet::from([a.clone(), b.clone()])
    );
    d.call("db_template_save", json!({"template_id":a,"name":"A again"}));
    d.refuses("db_template_delete", json!({"template":"B","template_id":b}), "template or template_id, not both");
    d.call("db_template_delete", json!({"template":"B"}));
    assert_eq!(
        d.call("db_templates", json!({})).as_array().unwrap().iter().map(|t| t["id"].clone()).collect::<Vec<_>>(),
        vec![a]
    );
    let crossed = json!({"options":[{"id":"o_done","name":"o_open","color":"gray"},{"id":"o_open","name":"Open","color":"blue"}]});
    d.refuses(
        "db_property_add",
        json!({"property":{"name":"Stage","type":"select","settings":crossed}}),
        "o_open is the ID of the option Open in Stage",
    );
    let stage=d.prop(json!({"name":"Stage","type":"select","settings":{"options":[{"id":"o_done","name":"Done","color":"gray"},{"id":"o_open","name":"Open","color":"blue"}]}}));
    let mut props = d.call("db_schema", json!({}))["properties"].clone();
    props.as_array_mut().unwrap().iter_mut().find(|p| p["id"] == stage["id"]).unwrap()["settings"] = crossed;
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"properties":props}));
    d.refuses(
        "db_rows_add",
        json!({"rows":[{"Name":"One","Stage":"o_open"}]}),
        "o_open is the ID of Open and the name of another option of Stage",
    );
    d.refuses(
        "db_query",
        json!({"filters":{"property":"Stage","op":"equals","value":"o_open"}}),
        "o_open is the ID of Open and the name of another option of Stage",
    );
    let row = d.add(json!([{"Name":"Two","Stage":"Open"}]))[0].clone();
    assert_eq!(d.get(Table::DatabaseRows, &row)["values"][stage["id"].as_str().unwrap()], "o_open");
    assert_eq!(
        d.call("db_query", json!({"filters":{"property":"Stage","op":"equals","value":"Open"}}))["rows"][0]["id"],
        row
    );
    d.refuses(
        "db_query",
        json!({"filters":{"property":"Name","propertyId":null,"op":"empty"}}),
        "leave one out rather than null",
    );
    d.refuses("db_query", json!({"sorts":[{"property":null,"propertyId":"title"}]}), "leave one out rather than null");
}
// TS: hub/convex/agentParity.test.ts:1812. Issue and file actions left out as outside this unit.
#[test]
fn explicit_property_ids_and_ambiguous_comma_options() {
    let d = fixture("db-explicit-ids");
    d.refuses(
        "db_property_add",
        json!({"property":{"name":"title","type":"text"}}),
        "title is the ID of the property Name",
    );
    let title = d.prop(json!({"name":"Title","type":"text"}));
    let mut props = d.call("db_schema", json!({}))["properties"].as_array().unwrap().clone();
    props
        .extend([json!({"id":"alpha","name":"beta","type":"text"}), json!({"id":"beta","name":"alpha","type":"text"})]);
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"properties":props}));
    d.refuses(
        "db_rows_add",
        json!({"rows":[{"Name":"One","beta":"x"}]}),
        "rename one with db_property (op update) and property_id",
    );
    d.refuses(
        "db_property_update",
        json!({"property":"alpha","property_id":"alpha","name":"Gamma"}),
        "property or property_id, not both",
    );
    d.call("db_property_update", json!({"property_id":"alpha","name":"Gamma"}));
    let one = d.add(json!([{"Name":"One","Gamma":"g","beta":"a"}]))[0].clone();
    assert_eq!(d.get(Table::DatabaseRows, &one)["values"]["alpha"], "g");
    assert_eq!(d.get(Table::DatabaseRows, &one)["values"]["beta"], "a");
    d.call("db_property_remove", json!({"property_id":"beta"}));
    assert!(!d.call("db_schema", json!({}))["properties"].as_array().unwrap().iter().any(|p| p["id"] == "beta"));
    let mut values = json!({"Name":"Requested","Title":"Asked"});
    values[title["id"].as_str().unwrap()] = json!("Overwrites");
    d.refuses(
        "db_rows_add",
        json!({"rows":[values.clone()]}),
        "names Title, which has a value already in this row; give it once",
    );
    d.refuses(
        "db_rows_update",
        json!({"row_ids":[one],"values":values.clone()}),
        "names Title, which has a value already",
    );
    d.refuses("db_template_save", json!({"name":"T","values":values}), "give it once");
    assert_eq!(d.get(Table::DatabaseRows, &one)["values"]["alpha"], "g");
    let colour=d.prop(json!({"name":"Colour","type":"select","settings":{"options":[{"id":"o_first","name":"Red","color":"red"},{"id":"o_second","name":"Red","color":"pink"}]}}));
    let pink = d.add(json!([{"Name":"Pink","Colour":"o_second"}]))[0].clone();
    d.refuses(
        "db_property_update",
        json!({"property":"Colour","settings":{"options":["Red"]}}),
        "2 options of Colour are called Red. Give each as {id, name}",
    );
    assert_eq!(d.get(Table::DatabaseRows, &pink)["values"][colour["id"].as_str().unwrap()], "o_second");
    d.call("db_property_update", json!({"property":"Colour","settings":{"options":[{"id":"o_second","name":"Pink"}]}}));
    assert_eq!(d.get(Table::DatabaseRows, &pink)["values"][colour["id"].as_str().unwrap()], "o_second");
    let tags=d.prop(json!({"name":"Tags","type":"multi_select","settings":{"options":[{"id":"o_rg","name":"Red, green","color":"red"},{"id":"o_red","name":"Red","color":"red"},{"id":"o_blue","name":"Blue","color":"blue"}]}}));
    let mixed = d.add(json!([{"Name":"Mixed","Tags":"Red, green, Blue"}]))[0].clone();
    assert_eq!(d.get(Table::DatabaseRows, &mixed)["values"][tags["id"].as_str().unwrap()], json!(["o_rg", "o_blue"]));
    let red = d.add(json!([{"Name":"Red","Tags":"red"}]))[0].clone();
    assert_eq!(d.get(Table::DatabaseRows, &red)["values"][tags["id"].as_str().unwrap()], json!(["o_red"]));
    d.call("db_property_update",json!({"property":"Tags","settings":{"options":[{"id":"o_rg","name":"Red, green"},{"id":"o_red","name":"Red, green"},{"id":"o_blue","name":"Blue"}]}}));
    for tags in [json!("Red, green"), json!(["Red, green"])] {
        d.refuses(
            "db_rows_add",
            json!({"rows":[{"Name":"Two","Tags":tags}]}),
            "2 options of Tags are called Red, green. Use its ID from db_read",
        );
    }
}
// TS: hub/convex/databaseDataBugs.test.ts:284. Nothing left out; uses New/Done as the fixture's options.
#[test]
fn option_set_filters_resolve_labels_and_refuse_unknown_options() {
    let d = fixture("db-option-filters");
    d.prop(json!({"id":"tags","name":"Tags","type":"multi_select","settings":{"options":[{"id":"hot","name":"Hot","color":"red"}]}}));
    d.add(json!([{"Name":"A","Status":"New","Tags":["Hot"]},{"Name":"B","Status":"New"},{"Name":"C","Status":"Done"}]));
    for (filter, total) in [
        (json!({"property":"Status","op":"any_of","value":["Done"]}), 1),
        (json!({"property":"Status","op":"none_of","value":["done"]}), 2),
        (json!({"property":"Status","op":"any_of","value":"New"}), 2),
        (json!({"property":"Tags","op":"any_of","value":["Hot"]}), 1),
        (json!({"property":"Status","op":"not_equals","value":"done"}), 2),
        (json!({"property":"Tags","op":"contains","value":"hot"}), 1),
    ] {
        assert_eq!(d.call("db_query", json!({"filters":filter}))["total"], total);
    }
    for filter in [
        json!({"property":"Status","op":"none_of","value":["Lost"]}),
        json!({"property":"Status","op":"not_equals","value":"Lost"}),
    ] {
        d.refuses("db_query", json!({"filters":filter}), "No option Lost");
    }
    d.refuses(
        "db_rows_update",
        json!({"filters":{"property":"Status","op":"none_of","value":["Lost"]},"values":{"Status":"Done"}}),
        "No option Lost",
    );
}
// Left out: hub/convex/agentParity.test.ts:256,688,878 cover only row comments/forms.
// Left out: hub/tests/agent-parity.test.ts:256,263,271,277 check the MCP catalogue, coverage and reasons.
// Left out: hub/tests/agent-run-tools.test.ts:8,34 check the run tool catalogue, not action answers.
macro_rules! refusal_test {
    ($name:ident,$action:literal,$args:expr,$message:literal)=>{
        #[test] fn $name(){let d=fixture(stringify!($name));
let row=d.add(json!([{"Name":"One"}]))[0].clone();
let mut a=$args;
if let Some(o)=a.as_object_mut(){for v in o.values_mut(){if *v==json!("$row"){*v=row.clone();
}}}assert_eq!(d.err($action,a),$message);
}
    };
}
refusal_test!(missing_database_is_refused, "db_schema", json!({"database":"nope"}), "No such database");
refusal_test!(
    properties_must_be_a_list,
    "db_create",
    json!({"name":"Bad","properties":{}}),
    "Properties must be a list"
);
refusal_test!(rows_add_is_bounded, "db_rows_add", json!({"rows":false}), "Add up to 500 rows");
refusal_test!(row_duplicate_takes_ids, "db_rows_duplicate", json!({"rows":[false]}), "rows must be a list of row IDs");
refusal_test!(row_duplicate_refuses_invalid_id, "db_rows_duplicate", json!({"rows":["bad"]}), "No such row bad");
refusal_test!(
    files_takes_a_list,
    "db_row_files",
    json!({"row":"$row","property":"Name","files":false}),
    "files must be a list of storage IDs"
);
refusal_test!(
    template_id_must_exist,
    "db_template_delete",
    json!({"template_id":"missing"}),
    "No template with the ID missing"
);
refusal_test!(template_save_needs_name, "db_template_save", json!({}), "Give the template a name");
refusal_test!(templates_set_needs_something, "db_templates_set", json!({}), "Give default or order");
refusal_test!(
    template_order_takes_a_list,
    "db_templates_set",
    json!({"order":false}),
    "order must be a list of template names"
);
refusal_test!(
    property_id_must_exist,
    "db_property_remove",
    json!({"property_id":"missing"}),
    "No property with the ID missing"
);
refusal_test!(
    property_update_needs_change,
    "db_property_update",
    json!({"property":"Name"}),
    "Give a new name or settings"
);
refusal_test!(
    property_options_take_a_list,
    "db_property_update",
    json!({"property":"Status","settings":{"options":false}}),
    "options must be a list"
);
refusal_test!(
    property_order_takes_a_list,
    "db_properties_order",
    json!({"order":false}),
    "order must be a list of property names"
);
refusal_test!(
    property_changes_need_items,
    "db_properties_update",
    json!({"changes":[]}),
    "changes must be a list of property changes"
);
refusal_test!(
    property_changes_are_bounded,
    "db_properties_update",
    json!({"changes":vec![json!({});
201]}),
    "changes has 201 items; the limit is 200"
);
refusal_test!(
    property_changes_refuse_duplicate,
    "db_properties_update",
    json!({"changes":[{"property":"Name","name":"Title"},{"property":"Name","name":"Again"}]}),
    "changes[1]: Name is changed twice. Give each property once."
);
refusal_test!(view_delete_needs_name, "db_view_delete", json!({}), "Name the view to delete");
refusal_test!(
    view_visibility_is_checked,
    "db_view_save",
    json!({"visibility":"public"}),
    "visibility is shared or personal"
);
refusal_test!(view_properties_take_list, "db_view_save", json!({"properties":false}), "properties must be a list");
refusal_test!(
    view_widths_take_numbers,
    "db_view_save",
    json!({"widths":{"Name":false}}),
    "A column width is a number of pixels"
);
refusal_test!(
    page_mode_is_checked,
    "db_row_page",
    json!({"row":"$row","markdown":"body","mode":"edit"}),
    "Use append or replace"
);
refusal_test!(
    page_needs_one_body,
    "db_row_page",
    json!({"row":"$row","markdown":"body","blocks":[]}),
    "Provide markdown or blocks"
);
refusal_test!(page_markdown_is_checked, "db_row_page", json!({"row":"$row","markdown":false}), "Invalid page body");
refusal_test!(page_blocks_take_list, "db_row_page", json!({"row":"$row","blocks":false}), "Blocks must be a list");
refusal_test!(edits_are_bounded, "db_rows_update", json!({"edits":false}), "Edit up to 500 rows");
refusal_test!(row_id_is_checked, "db_rows_update", json!({"edits":[{"id":"bad"}]}), "Invalid row ID");
refusal_test!(
    row_order_is_numeric,
    "db_rows_update",
    json!({"edits":[{"id":missing_row_id(),"order":false}]}),
    "order must be a number"
);
refusal_test!(row_ids_are_bounded, "db_rows_update", json!({"row_ids":false,"values":{}}), "Use up to 500 row IDs");
refusal_test!(row_selection_is_required, "db_rows_update", json!({"values":{}}), "Choose row_ids, edits, or filters");
fn missing_row_id() -> String {
    krnl_core::id::new_id(Table::DatabaseRows)
}

#[test]
fn helper_refusals_keep_exact_messages_and_order() {
    let p = vec![json!({"id":"p","name":"People","type":"person"})];
    assert_eq!(text(Some(&json!("x".repeat(201))), "Property").unwrap_err().to_string(), "Property must be text");
    assert_eq!(words(Some(&Value::Null), "Name").unwrap_err().to_string(), "Name must be text");
    assert_eq!(yes_no(&json!("true"), "prepare").unwrap_err().to_string(), "prepare must be true or false");
    assert_eq!(object(Some(&json!([]))).unwrap_err().to_string(), "Expected an object");
    assert_eq!(
        values_for(&[json!({"id":"auto","name":"Auto","type":"created_time"})], Some(&json!({"Auto":1})), &[], false)
            .unwrap_err()
            .to_string(),
        "Automatic properties cannot be written"
    );
    assert_eq!(
        values_for(&[json!({"id":"auto","name":"Auto","type":"created_time"})], Some(&json!({"Auto":1})), &[], true)
            .unwrap_err()
            .to_string(),
        "Automatic properties cannot be preset"
    );
    assert_eq!(choice_for(&p[0], &json!("Nobody"), &[]).unwrap_err().to_string(), "No person Nobody");
    assert_eq!(filter_for(&p, &json!({}), &[], 9).unwrap_err().to_string(), "Too many filter groups");
    assert_eq!(
        filter_for(&p, &json!({"op":"and","filters":false}), &[], 0).unwrap_err().to_string(),
        "Invalid filter group"
    );
    assert_eq!(
        filter_for(&p, &json!({"op":"empty"}), &[], 0).unwrap_err().to_string(),
        "A filter needs property or propertyId"
    );
    for op in ["any_of", "none_of"] {
        assert_eq!(
            filter_for(&p, &json!({"property":"People","op":op,"value":false}), &[], 0).unwrap_err().to_string(),
            format!("{op} needs a list of values")
        );
    }
    assert_eq!(request_for(&p, &fields(json!({"sorts":false})), &[]).unwrap_err().to_string(), "Use at most ten sorts");
    assert_eq!(request_for(&p, &fields(json!({"cursor":false})), &[]).unwrap_err().to_string(), "Invalid cursor");
}
#[test]
fn expiry_removes_only_expired_confirmations() {
    let d = fixture("db-expire");
    let row = d.add(json!([{"Name":"One"}]))[0].clone();
    let a = json!({"row_ids":[row],"values":{},"dry_run":true});
    let first = d.call("db_rows_update", a.clone());
    let second = d.call("db_rows_update", a);
    d.w.patch(Table::DatabaseConfirmations, first["confirmation"].as_str().unwrap(), json!({"expiresAt":0}));
    d.w.app
        .store
        .write(|w| {
            expire(&d.w.app, w, json!({"confirmation":first["confirmation"]}))?;
            expire(&d.w.app, w, json!({"confirmation":second["confirmation"]}))?;
            Ok(())
        })
        .unwrap();
    assert!(d
        .w
        .app
        .store
        .read(|r| r.get(Table::DatabaseConfirmations, first["confirmation"].as_str().unwrap()))
        .unwrap()
        .is_none());
    assert!(d
        .w
        .app
        .store
        .read(|r| r.get(Table::DatabaseConfirmations, second["confirmation"].as_str().unwrap()))
        .unwrap()
        .is_some());
}
#[test]
fn no_database_action_is_unported() {
    let d = fixture("db-dispatch");
    for action in [
        "db_list",
        "db_create",
        "db_templates",
        "db_forms",
        "db_schema",
        "db_query",
        "db_update",
        "db_rows_add",
        "db_rows_duplicate",
        "db_rows_update",
        "db_row_move",
        "db_row_page",
        "db_property_add",
        "db_property_update",
        "db_properties_update",
        "db_property_remove",
        "db_properties_order",
        "db_property_convert",
        "db_property_convert_cancel",
        "db_row_files",
        "db_form_save",
        "db_form_delete",
        "db_view_save",
        "db_view_delete",
        "db_template_save",
        "db_template_duplicate",
        "db_template_delete",
        "db_templates_set",
        "db_row_comments",
        "db_row_comment",
        "db_row_comment_delete",
    ] {
        assert!(!matches!(d.w.call(&d.key, AS, action, json!({})), Err(AppError::Unported(_))), "{action}");
    }
}
#[test]
fn human_computed_query_refusal_names_the_app_step() {
    let d = fixture("db-human-query");
    d.prop(json!({"name":"Double","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") * 2","resultType":"number"}}}));
    let a = fields(d.args(json!({"filters":{"property":"Double","op":"gt","value":4}})));
    let e =
        d.w.app
            .store
            .read(|r| {
                let me = r.get(Table::Members, &d.s.owner)?.unwrap();
                Ok(database_action(&Ctx::new(&d.w.app, &d.w.app.identity), r, None, &me, "db_query", &a)
                    .unwrap_err()
                    .to_string())
            })
            .unwrap();
    assert_eq!(e,"Double must be stored before a query can use it. Open a view with this filter in KRNL OS once, which stores them.");
}
#[test]
fn row_page_checks_the_linked_document() {
    let d = fixture("db-broken-page");
    let row = d.add(json!([{"Name":"One"}]))[0].clone();
    d.w.patch(Table::DatabaseRows, row.as_str().unwrap(), json!({"pageId":krnl_core::id::new_id(Table::Docs)}));
    assert_eq!(d.err("db_row_page", json!({"row":row})), "No such row page");
}
#[test]
fn unknown_database_action_is_refused_after_context() {
    let d = fixture("db-unknown-action");
    let a = fields(d.args(json!({})));
    let member = d.w.member(&d.s, AS);
    let e =
        d.w.app
            .store
            .read(|r| {
                let me = r.get(Table::Members, &member)?.unwrap();
                Ok(database_action(&Ctx::new(&d.w.app, &d.w.app.identity), r, None, &me, "db_unknown", &a)
                    .unwrap_err()
                    .to_string())
            })
            .unwrap();
    assert_eq!(e, "Unknown database action");
}
#[test]
fn multi_select_contains_refuses_unknown_label() {
    let d = fixture("db-multi-unknown");
    d.prop(json!({"name":"Tags","type":"multi_select","settings":{"options":["One"]}}));
    assert_eq!(
        d.err("db_query", json!({"filters":{"property":"Tags","op":"contains","value":"Missing"}})),
        "No option Missing in Tags. It has: One."
    );
}
/// A row's own choice is refused with the ones there are, so the next call can be right.
#[test]
fn a_choice_a_row_cannot_have_is_named_with_those_it_can() {
    let d = fixture("db-choices");
    d.prop(json!({"name":"Tags","type":"multi_select"}));
    let many: Vec<String> = (1..=40).map(|n| format!("Area {n}")).collect();
    d.prop(json!({"name":"Area","type":"select","settings":{"options":many}}));
    let row = d.add(json!([{"Name":"A"}]))[0].clone();
    for (values, said) in [
        (json!({"Name":"B","Status":"Lost"}), "No option Lost in Status. It has: New, Done."),
        (json!({"Name":"B","Tags":["Hot"]}), "No option Hot in Tags, which has none yet. Give it options first."),
    ] {
        assert_eq!(d.err("db_rows_add", json!({"rows":[values]})), said);
        assert_eq!(d.err("db_rows_update", json!({"row_ids":[row],"values":values})), said);
    }
    let said = d.err("db_rows_add", json!({"rows":[{"Name":"B","Area":"Elsewhere"}]}));
    assert!(said.starts_with("No option Elsewhere in Area. It has: Area 1, Area 2,"), "{said}");
    assert!(said.ends_with("Area 30 and 10 more."), "{said}");
    assert_eq!(d.rows().len(), 1);
}

// TS: hub/convex/agentApi.ts:3149. The route prepares computed values in a mutation, then reads them in a snapshot.
#[test]
fn prepared_query_through_agent_route_writes_and_plain_query_uses_read_path() {
    use crate::functions::agent_api::{handle_read, Answered, Call};
    use crate::functions::agent_dispatch::Reply;
    let d = fixture("db-route-prepare");
    let formula=d.prop(json!({"name":"Double","type":"formula","settings":{"formula":{"expression":"prop(\"Amount\") * 2","resultType":"number"}}}));
    let ids = d.add(json!([{"Name":"Low","Amount":1},{"Name":"High","Amount":5}]));
    let (_, key) = d.w.key(&d.s, "Query route");
    let mut args = d.args(json!({"filters":{"property":"Double","op":"gt","value":4}}));
    assert!(!d.get(Table::Databases, &d.db)["storedComputed"]
        .as_array()
        .is_some_and(|ids| ids.contains(&formula["id"])));
    args["prepare"] = json!(true);
    let Reply::Result(prepared) = d.w.dispatch(&key, "query-route", "db_query", args.clone()) else {
        panic!("prepared query was refused")
    };
    assert_eq!(prepared["rows"].as_array().unwrap().len(), 1);
    assert_eq!(prepared["rows"][0]["id"], ids[1]);
    assert!(d.get(Table::Databases, &d.db)["storedComputed"].as_array().unwrap().contains(&formula["id"]));
    assert_eq!(d.get(Table::DatabaseRows, &ids[0])["values"][formula["id"].as_str().unwrap()], 2);
    assert_eq!(d.get(Table::DatabaseRows, &ids[1])["values"][formula["id"].as_str().unwrap()], 10);
    let member = d.w.member(&d.s, "query-route");
    assert_eq!(d.get(Table::Members, &json!(member))["name"], "query-route");
    args.as_object_mut().unwrap().remove("prepare");
    let identity = crate::rpc::Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let ctx = Ctx::new(&d.w.app, &identity);
    let read =
        d.w.app
            .store
            .read(|r| {
                let result = handle_read(
                    &ctx,
                    r,
                    &Call { token_hash: &key, agent: "query-route", action: "db_query", args: &args, session: None },
                )?;
                let Answered::Done(value) = result else { panic!("the route did not make its first member") };
                Ok(value.into_inner())
            })
            .unwrap();
    assert_eq!(read, prepared);
    assert_eq!(d.w.dispatch(&key, "query-route", "db_query", args), Reply::Result(read));
}

// TS: hub/convex/agentParity.test.ts:688. Nothing left out.
#[test]
fn an_agent_makes_changes_and_deletes_a_form_which_stays_unpublished() {
    let d = fixture("db-agent-forms");
    let database = d.w.ui("databases:create", json!({"workspaceId":d.s.ws,"name":"Leads"}));
    let on = |more: Value| {
        let mut a = more;
        a["database"] = database.clone();
        a
    };
    d.call("db_property_add", on(json!({"property":{"name":"Email","type":"email"}})));
    d.call(
        "db_property_add",
        on(json!({"property":{"name":"Stage","type":"select","settings":{"options":["New","Called"]}}})),
    );
    d.call("db_property_add", on(json!({"property":{"name":"Owner","type":"person"}})));
    let form = d.call(
        "db_form_save",
        on(json!({"name":"Sign up","questions":["Name",{"property":"email","label":"Your email","required":true}],
            "defaults":{"Stage":"New"},"thank_you":"Thanks, we will be in touch.","redirect":"https://example.com/thanks"})),
    );
    assert_eq!(form["name"], "Sign up");
    assert_eq!(form["public"], false);
    assert_eq!(
        form["questions"],
        json!([{"property":"Name","label":"Name","help":"","required":false},{"property":"Email","label":"Your email","help":"","required":true}])
    );
    assert_eq!(form["defaults"], json!({"Stage":"New"}));
    assert_eq!(form["thankYou"], "Thanks, we will be in touch.");
    assert_eq!(form["redirect"], "https://example.com/thanks");
    assert_eq!(d.w.ok(&d.key, "claude@test", "db_forms", on(json!({}))), json!([form]));
    // A change replaces only what it gives, and null takes the redirect away.
    let changed = d.call("db_form_save", on(json!({"form":"sign up","name":"Enquiries","redirect":null})));
    assert_eq!((&changed["id"], &changed["name"]), (&form["id"], &json!("Enquiries")));
    assert_eq!((&changed["questions"], &changed["defaults"]), (&form["questions"], &json!({"Stage":"New"})));
    assert!(changed.get("redirect").is_none());
    let actor = d.get(Table::DatabaseForms, &form["id"])["actorId"].clone();
    assert_eq!(d.get(Table::Members, &actor)["name"], "Form: Enquiries");
    d.refuses("db_form_save", on(json!({"name":"Empty"})), "its questions");
    d.refuses("db_form_save", on(json!({"name":"X","questions":["Missing"]})), "No property Missing");
    d.refuses("db_form_save", on(json!({"name":"X","questions":["Owner"]})), "Invalid form field");
    d.refuses("db_form_save", on(json!({"form":form["id"],"redirect":"ftp://example.com"})), "http or https");
    d.refuses("db_form_delete", on(json!({"form":"Nope"})), "No form Nope");
    docs_access(&d, "comment");
    d.refuses("db_form_delete", on(json!({"form":form["id"]})), "edit access to docs");
    assert_eq!(d.w.ok(&d.key, "claude@test", "db_form_delete", on(json!({"form":"Enquiries"}))), json!({"ok":true}));
    assert_eq!(d.w.ok(&d.key, "claude@test", "db_forms", on(json!({}))), json!([]));
    assert_eq!(d.get(Table::Members, &actor)["removed"], true);
}
// TS: hub/convex/agentParity.test.ts:878. Nothing left out.
#[test]
fn a_form_takes_the_apps_text_refuses_what_is_not_a_boolean_or_number_and_keeps_what_is_left_out() {
    let d = fixture("db-form-text");
    let form = d.call(
        "db_form_save",
        json!({"name":"Sign up","questions":[{"property":"Name","help":"h".repeat(250)}],"thank_you":"t".repeat(250),
            "redirect":format!("https://example.com/{}", "r".repeat(220)),"daily_limit":20}),
    );
    assert_eq!(form["questions"][0]["help"].as_str().unwrap().len(), 250);
    assert_eq!(form["thankYou"].as_str().unwrap().len(), 250);
    d.refuses(
        "db_form_save",
        json!({"name":"X","questions":[{"property":"Name","required":"true"}]}),
        "required must be true or false",
    );
    d.refuses("db_form_save", json!({"form":form["id"],"daily_limit":true}), "daily_limit must be a number");
    let renamed = d.call("db_form_save", json!({"form":form["id"],"name":"Enquiries"}));
    assert_eq!(renamed["dailyLimit"], 20);
}
// Not in TS: a published form, as an agent reads it, carries neither its link's token nor the token's hash.
#[test]
fn the_agents_forms_carry_neither_token_nor_hash() {
    let d = fixture("db-form-secrets");
    let form = d.w.ui(
        "databaseForms:save",
        json!({"databaseId":d.db,"name":"Website","fields":[{"propertyId":"title","label":"Name","help":"","required":true}],"defaults":{},"thankYou":"Thanks"}),
    );
    d.w.ui("databaseForms:publish", json!({"databaseId":d.db,"formId":form,"enabled":true}));
    let (token, hash): (String, String) =
        d.w.app
            .store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select token, tokenHash from databaseFormPublications where formId = ?1",
                    [form.as_str().unwrap()],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?)
            })
            .unwrap();
    let forms = d.call("db_forms", json!({}));
    assert_eq!((&forms[0]["id"], &forms[0]["public"]), (&form, &json!(true)));
    assert!(forms[0].get("token").is_none() && forms[0].get("tokenHash").is_none());
    let shown = forms.to_string();
    assert!(!shown.contains(&token) && !shown.contains(&hash), "{shown}");
}
