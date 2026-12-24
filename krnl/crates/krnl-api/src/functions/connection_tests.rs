//! What an AI connection may do, the calls its person is asked about, and what becomes of each answer:
//! through the public MCP and agent routes, and the functions the Inbox uses.
use super::*;
use crate::functions::agent_dispatch::tests::{agent_tool, mcp_result, mcp_tool, AgentRoute};
use crate::functions::github_management::tests::post as http;
use krnl_core::{AppError, AppResult};

const RESOURCE: &str = "http://127.0.0.1:5173/api/mcp";

/// A person's own AI connection.
struct Ai {
    grant: String,
    token: String,
}

impl Runs {
    /// A connection from before there were settings: its row has none.
    fn ai(&self, member: &str, name: &str, scope: &str) -> Ai {
        self.w.app.set_mcp_origin("http://127.0.0.1:5173");
        let (token, client) = (uuid::Uuid::new_v4().to_string(), uuid::Uuid::new_v4().to_string());
        self.w.put(Table::McpClients, json!({ "clientId": client, "name": name }));
        let grant = self.w.put(
            Table::McpGrants,
            json!({ "clientId": client, "memberId": member, "workspaceId": self.s.ws, "scope": scope,
                    "userId": self.row(Table::Members, member)["userId"], "resource": RESOURCE }),
        );
        self.w.put(Table::McpTokens, json!({ "tokenHash": sha256(&token), "grantId": grant, "kind": "access" }));
        Ai { grant, token }
    }

    async fn call(&self, ai: &Ai, action: &str, args: Value) -> Result<Value, String> {
        let (status, body) = mcp_tool(&self.w.app, &ai.token, None, action, args).await;
        mcp_result(status, &body)
    }

    /// A call that must wait: its request id.
    async fn held(&self, ai: &Ai, action: &str, args: Value) -> String {
        request_of(self.call(ai, action, args).await.unwrap())
    }

    async fn answer(&self, ai: &Ai, request: &str) -> Value {
        self.call(ai, "approval", json!({ "id": request, "seconds": 0 })).await.unwrap()
    }

    fn set(&self, connection: &str, group: &str, setting: &str) {
        let args = json!({ "connectionId": connection, "group": group, "setting": setting });
        self.w.ui("permissions:set", args);
    }

    fn setting(&self, connection: &str, group: &str) -> Value {
        let got = self.w.ui("permissions:get", json!({ "connectionId": connection }));
        got["groups"].as_array().unwrap().iter().find(|g| g["group"] == group).unwrap()["setting"].clone()
    }

    fn asked(&self, who: &Identity) -> Vec<Value> {
        self.w.ui_as(who, "approvals:list", json!({ "workspaceId": self.s.ws })).unwrap().as_array().unwrap().clone()
    }

    fn mine(&self) -> Vec<Value> {
        self.asked(&self.w.app.identity)
    }

    fn decide_as(&self, who: &Identity, request: &str, decision: &str) -> AppResult<Value> {
        self.w.ui_as(who, "approvals:decide", json!({ "requestId": request, "decision": decision }))
    }

    fn decide(&self, request: &str, decision: &str) -> Value {
        self.decide_as(&self.w.app.identity, request, decision).unwrap()
    }

    /// An issue the app's person makes, as its id and key.
    fn new_issue(&self, title: &str) -> (String, String) {
        let made = self.w.ui("issues:create", json!({ "projectId": self.res, "title": title }));
        (made["id"].as_str().unwrap().to_owned(), made["key"].as_str().unwrap().to_owned())
    }

    fn there(&self, table: Table, id: &str) -> bool {
        self.w.app.store.read(|r| r.get(table, id)).unwrap().is_some()
    }

    fn count(&self, table: Table) -> u64 {
        self.w.app.store.read(|r| r.count(table, &[])).unwrap()
    }

    fn activity(&self, issue: &str) -> Vec<Value> {
        let page = json!({ "cursor": null, "numItems": 50 });
        let got = self.w.ui("issues:activity", json!({ "issueId": issue, "paginationOpts": page }));
        got["page"].as_array().unwrap().clone()
    }

    fn previews(&self, who: &Identity) -> Vec<String> {
        let items = self.w.ui_as(who, "inbox:list", json!({ "workspaceId": self.s.ws })).unwrap();
        let preview = |i: &Value| i["n"]["preview"].as_str().unwrap_or_default().to_owned();
        items.as_array().unwrap().iter().map(preview).collect()
    }
}

/// An agent on a person's own device, with every group asking first.
struct Laptop<'a> {
    x: &'a Runs,
    raw: String,
}

impl<'a> Laptop<'a> {
    async fn of(x: &'a Runs, who: &Identity) -> Laptop<'a> {
        let made = x.w.ui("keys:create", json!({ "workspaceId": x.s.ws, "label": "Names" }));
        let person = x.w.member(&x.s, &who.name);
        x.w.patch(Table::ApiKeys, made["id"].as_str().unwrap(), json!({ "createdBy": person }));
        let it = Laptop { x, raw: made["key"].as_str().unwrap().to_owned() };
        it.call("checkin", json!({})).await;
        for group in ["issues", "docs", "databases", "boards", "workspace"] {
            let args = json!({ "connectionId": made["id"], "group": group, "setting": "ask" });
            x.w.ui_as(who, "permissions:set", args).unwrap();
        }
        it
    }

    async fn call(&self, action: &str, args: Value) -> Value {
        let said = AgentRoute::Mcp.call(&self.x.w.app, &self.raw, "codex@names", action, args).await;
        said.unwrap_or_else(|e| panic!("{action}: {e}"))
    }

    /// A call that waits, as the person who made the key is shown it.
    async fn held(&self, who: &Identity, action: &str, args: Value) -> Value {
        let request = request_of(self.call(action, args).await);
        self.x.asked(who).into_iter().find(|q| q["_id"] == json!(request)).unwrap()
    }
}

fn request_of(reply: Value) -> String {
    assert_eq!(reply["status"], "waiting", "{reply}");
    reply["request"].as_str().unwrap().to_owned()
}

/// Delete an issue for good. Its key is what a person would type to confirm.
fn delete(key: &str) -> Value {
    json!({ "kind": "issue", "id": key, "confirm": key })
}

fn gone(result: AppResult<Value>) {
    assert!(matches!(result, Err(AppError::App { code: "not_found", .. })), "{result:?}");
}

/* ------------------------------------------------------------- issues as the person */

#[tokio::test]
async fn an_ai_files_changes_comments_on_closes_and_reopens_an_issue_as_its_person_and_is_named() {
    let x = Runs::new("connection-issues");
    let (bea, _) = x.join("bea");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    x.w.ui("folders:create", json!({ "projectId": x.res, "name": "Launch" }));
    let other = x.w.project(&x.s, "Website");
    let (parent, parent_key) = x.new_issue("Launch week");
    let made = x
        .call(
            &ai,
            "issue_add",
            json!({ "project": "ResumeGuru", "title": "Write the post", "assignee": "me", "priority": 2,
                    "due": "2030-02-01", "labels": ["copy"], "folder": "Launch", "parent": parent_key }),
        )
        .await
        .unwrap();
    let key = made[0]["key"].as_str().unwrap().to_owned();
    let id = x.w.id_of(Table::Issues, &[("title", json!("Write the post"))]);
    let row = x.row(Table::Issues, &id);
    assert_eq!((&row["creatorId"], &row["assigneeId"]), (&json!(x.s.owner), &json!(x.s.owner)));
    assert_eq!((&row["mcpClient"], &row["mcpVia"]), (&json!("Claude"), &json!("Rohan")));
    assert_eq!((&row["parentId"], &row["priority"]), (&json!(parent), &json!(2)));

    x.call(&ai, "issue_update", json!({ "id": key, "assignee": "bea", "status": "in_progress", "priority": 1 }))
        .await
        .unwrap();
    x.call(&ai, "issue_comment", json!({ "id": key, "text": "Draft is in the doc" })).await.unwrap();
    for (status, now) in [("done", "done"), ("todo", "todo")] {
        x.call(&ai, "issue_update", json!({ "id": key, "status": status })).await.unwrap();
        assert_eq!(x.row(Table::Issues, &id)["status"], now);
    }
    let named = |e: &Value| e["entry"]["mcpClient"] == "Claude" && e["entry"]["mcpVia"] == "Rohan";
    let lines = x.activity(&id);
    assert!(lines.len() >= 5 && lines.iter().all(named), "{lines:?}");
    assert!(lines.iter().all(|e| e["author"]["name"] == "Rohan"));
    let told = x.previews(&bea);
    assert!(told.contains(&"Claude via Rohan assigned this to you".to_owned()), "{told:?}");
    assert!(told.contains(&"Claude via Rohan: Draft is in the doc".to_owned()), "{told:?}");

    // The person's own change says nothing of an app.
    x.w.ui("issues:comment", json!({ "issueId": id, "body": "Reads well" }));
    let own = x.activity(&id).into_iter().find(|e| e["entry"]["body"] == "Reads well").unwrap();
    assert!(own["entry"].get("mcpClient").is_none());
    assert!(x.previews(&bea).contains(&"Reads well".to_owned()));

    // Each notice names the app too, so the inbox can. The person's own does not.
    let items = x.w.ui_as(&bea, "inbox:list", json!({ "workspaceId": x.s.ws })).unwrap();
    let of = |text: &str| &items.as_array().unwrap().iter().find(|i| i["n"]["preview"] == text).unwrap()["n"];
    for text in ["Claude via Rohan assigned this to you", "Claude via Rohan: Draft is in the doc"] {
        assert_eq!((&of(text)["mcpClient"], &of(text)["mcpVia"]), (&json!("Claude"), &json!("Rohan")));
    }
    assert!(of("Reads well").get("mcpClient").is_none());

    // Several at once, put back, then moved to another project.
    let many = json!({ "ids": [key, parent_key], "priority": 4 });
    let undo = x.call(&ai, "issue_update", many).await.unwrap()["undo"].clone();
    assert_eq!(x.row(Table::Issues, &id)["priority"], 4);
    x.call(&ai, "issue_undo", json!({ "undo": undo })).await.unwrap();
    assert_eq!(x.row(Table::Issues, &id)["priority"], 1);
    x.call(&ai, "issue_move", json!({ "ids": [parent_key], "project": "Website" })).await.unwrap();
    assert_eq!(x.row(Table::Issues, &parent)["projectId"], json!(other));
}

/* ------------------------------------------------------------------- the default */

#[tokio::test]
async fn an_old_connection_asks_before_it_deletes_or_starts_an_agent_and_may_do_the_rest() {
    let x = Runs::new("connection-default");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let got = x.w.ui("permissions:get", json!({ "connectionId": ai.grant }));
    assert_eq!(got["readOnly"], false);
    for g in got["groups"].as_array().unwrap() {
        let asks = g["group"] == "delete" || g["group"] == "agents";
        assert_eq!(g["setting"], if asks { "ask" } else { "allow" }, "{g}");
        assert_eq!(g["setting"], g["default"]);
    }
    let own = x.call(&ai, "permissions", json!({})).await.unwrap();
    assert_eq!((&own["access"], own["permissions"].as_array().unwrap().len()), (&json!("edit"), 10));

    // The key a device was paired with has the same groups, and its creator sets them.
    let key = x.w.id_of(Table::ApiKeys, &[("label", json!("MacBook"))]);
    assert_eq!((x.setting(&key, "delete"), x.setting(&key, "docs")), (json!("ask"), json!("allow")));

    let reader = x.ai(&x.s.owner, "Reader", "read");
    assert_eq!(x.w.ui("permissions:get", json!({ "connectionId": reader.grant }))["readOnly"], true);
    assert_eq!(x.call(&reader, "permissions", json!({})).await.unwrap()["access"], "read");
    let args = json!({ "project": "ResumeGuru", "title": "Nope" });
    assert_eq!(mcp_tool(&x.w.app, &reader.token, None, "issue_add", args).await.0, 403);
    assert!(x.mine().is_empty());
}

/* -------------------------------------------------------------- asking, and the answer */

#[tokio::test]
async fn a_delete_waits_for_the_person_and_allow_once_makes_exactly_that_call_once() {
    let x = Runs::new("connection-once");
    let (bea, _) = x.join("bea");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let (id, key) = x.new_issue("Old plan");
    let (_, second) = x.new_issue("Older plan");
    let tokens = x.count(Table::McpTokens);

    // What is wrong with a call is said at once, and nobody is asked.
    let wrong = json!({ "kind": "issue", "id": key, "confirm": "Old plan" });
    let wrong = x.call(&ai, "delete_forever", wrong).await.unwrap_err();
    assert!(wrong.contains(&format!("Type {key}")), "{wrong}");
    assert_eq!(x.call(&ai, "delete_forever", delete("RES-99")).await.unwrap_err(), "No such issue");
    assert!(x.mine().is_empty());

    let reply = x.call(&ai, "delete_forever", delete(&key)).await.unwrap();
    assert_eq!((&reply["asked"], &reply["permission"]), (&json!("Rohan"), &json!("Delete")));
    let request = request_of(reply);
    // The same call is the same question, whatever order its fields came in.
    let again = json!({ "confirm": key, "id": key, "kind": "issue" });
    assert_eq!(x.held(&ai, "delete_forever", again).await, request);
    assert!(x.there(Table::Issues, &id));

    let waiting = x.mine();
    assert_eq!(waiting.len(), 1);
    let q = &waiting[0];
    assert_eq!((&q["asker"], &q["does"]), (&json!("Claude"), &json!("delete something forever")));
    assert_eq!((&q["groupName"], &q["args"]["id"]), (&json!("Delete"), &json!(key)));
    assert_eq!((&q["about"][0]["id"], &q["about"][0]["title"]), (&json!(id), &json!(format!("{key} Old plan"))));
    assert_eq!(q["names"], json!({}), "me is the one who is asked");
    assert_eq!(q["about"][0]["place"], "ResumeGuru");
    assert!(q["about"][0]["path"].as_str().unwrap().ends_with(&format!("/issues/{id}")));
    assert_eq!(x.w.ui("inbox:badgeCounts", json!({ "workspaceId": x.s.ws }))["waiting"], 1);
    // It is no question about a run, and nobody else hears of it.
    assert_eq!(x.w.ui("runRequests:list", json!({ "workspaceId": x.s.ws })), json!([]));
    assert!(x.asked(&bea).is_empty());
    gone(x.decide_as(&bea, &request, "once"));

    assert_eq!(x.answer(&ai, &request).await["status"], "waiting");
    assert_eq!(x.decide(&request, "once"), json!({ "status": "done" }));
    assert!(!x.there(Table::Issues, &id));
    let answer = x.answer(&ai, &request).await;
    assert_eq!((&answer["status"], &answer["result"]["ok"]), (&json!("allowed"), &json!(true)));
    assert_eq!(x.count(Table::McpTokens), tokens, "the call's own credential is gone");
    gone(x.decide_as(&x.w.app.identity, &request, "once"));
    assert!(x.mine().is_empty());
    // It was for that call only.
    x.held(&ai, "delete_forever", delete(&second)).await;
}

#[tokio::test]
async fn always_allows_that_group_on_that_connection_only_and_no_changes_nothing() {
    let x = Runs::new("connection-always");
    let (ai, other) = (x.ai(&x.s.owner, "Claude", "write"), x.ai(&x.s.owner, "Codex", "write"));
    let issues = ["One", "Two", "Three"].map(|t| x.new_issue(t));
    let args = |n: usize| delete(&issues[n].1);

    let no = x.held(&ai, "delete_forever", args(0)).await;
    assert_eq!(x.decide(&no, "no"), json!({ "status": "refused" }));
    assert!(x.there(Table::Issues, &issues[0].0));
    let answer = x.answer(&ai, &no).await;
    assert!(answer["status"] == "refused" && answer["note"].as_str().unwrap().contains("Rohan said no"));
    assert_eq!(x.setting(&ai.grant, "delete"), "ask");

    // A no is no answer to the next question.
    let yes = x.held(&ai, "delete_forever", args(0)).await;
    assert_ne!(yes, no);
    assert_eq!(x.decide(&yes, "always")["status"], "done");
    assert_eq!((x.setting(&ai.grant, "delete"), x.setting(&ai.grant, "agents")), (json!("allow"), json!("ask")));
    x.call(&ai, "delete_forever", args(1)).await.unwrap();
    assert!(!x.there(Table::Issues, &issues[1].0));
    assert_eq!(x.setting(&other.grant, "delete"), "ask");
    x.held(&other, "delete_forever", args(2)).await;
}

/// A question's things, as `(id, title)`.
fn about(q: &Value) -> Vec<(String, String)> {
    let word = |v: &Value| v.as_str().unwrap_or_default().to_owned();
    q["about"].as_array().unwrap().iter().map(|a| (word(&a["id"]), word(&a["title"]))).collect()
}

#[tokio::test]
async fn a_question_names_each_thing_with_its_id_a_folder_by_its_path_and_the_things_in_a_list() {
    let x = Runs::new("connection-names");
    let me = &x.w.app.identity;
    let laptop = Laptop::of(&x, me).await;
    let folder = |name: &str, parent: Option<&Value>| {
        let mut args = json!({ "projectId": x.res, "name": name });
        args.as_object_mut().unwrap().extend(parent.map(|p| ("parentId".to_owned(), p.clone())));
        x.w.ui("folders:create", args)
    };
    let marketing = folder("Marketing", None);
    let campaigns = folder("Campaigns", Some(&marketing));
    let place = json!({ "workspaceId": x.s.ws, "projectId": x.res });
    let with = |more: Value| {
        let mut args = place.clone();
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        args
    };
    let doc = |title: &str| x.w.ui("docs:create", with(json!({ "title": title })));
    let one = doc("Launch plan");
    let written = json!({ "project": "ResumeGuru", "title": "Press list", "markdown": "Names" });
    let q = laptop.held(me, "doc_write", written).await;
    assert_eq!(x.decide(q["_id"].as_str().unwrap(), "once")["status"], "done");
    let two = json!(x.w.id_of(Table::Docs, &[("title", json!("Press list"))]));
    let board = x.w.ui("boards:create", with(json!({ "name": "Sketch" })));
    let (issue, key) = x.new_issue("Book the hall");
    let other = x.w.project(&x.s, "Website");
    let word = |v: &Value| v.as_str().unwrap().to_owned();
    let asked = |args: Value, action: &'static str| laptop.held(me, action, args);

    // A folder is named by its path, and opens.
    let q = asked(json!({ "project": "ResumeGuru", "folder": campaigns }), "folder_delete").await;
    let project = (x.res.clone(), "ResumeGuru".to_owned());
    let path = (word(&campaigns), "Marketing / Campaigns".to_owned());
    assert_eq!(about(&q), [path.clone(), project.clone()]);
    let opens = format!("/w/{}/p/{}/f/{}", x.s.ws, x.res, word(&campaigns));
    assert_eq!((&q["about"][0]["place"], &q["about"][0]["path"]), (&json!("ResumeGuru"), &json!(opens)));

    let q = asked(json!({ "ids": [key], "project": "ResumeGuru", "folder": campaigns }), "issue_move").await;
    assert_eq!(about(&q), [path.clone(), (issue, format!("{key} Book the hall")), project.clone()]);

    // A project goes by its key too, so what the call says is given its name.
    let res =
        x.w.first(Table::Projects, &[("name", json!("ResumeGuru"))]).unwrap()["key"].as_str().unwrap().to_lowercase();
    let q = asked(json!({ "project": res, "folder": campaigns }), "folder_delete").await;
    assert_eq!((&about(&q)[1], &q["names"][&res]), (&project, &json!("ResumeGuru")));

    // The records of a list name things as the fields beside them do: by id, an issue by key, a project by name.
    let targets = json!([
        { "kind": "doc", "id": one }, { "kind": "board", "id": board }, { "kind": "project", "id": "Website" },
        { "kind": "doc", "id": one },
    ]);
    let q = asked(json!({ "targets": targets, "archived": true }), "archive").await;
    let website = (other, "Website".to_owned());
    assert_eq!(about(&q), [(word(&one), "Launch plan".into()), (word(&board), "Sketch".into()), website]);
    let items = json!([{ "kind": "doc", "id": two }, { "kind": "issue", "id": key }]);
    let q = asked(json!({ "project": "ResumeGuru", "folder": campaigns, "items": items }), "file").await;
    let titles = about(&q).into_iter().map(|(_, title)| title).collect::<Vec<_>>();
    assert_eq!(titles, ["Marketing / Campaigns", "ResumeGuru", "Press list", &format!("{key} Book the hall")]);

    // A title alone writes over the document that has it, so that is the one it is about.
    let write = |title: &str| json!({ "project": "ResumeGuru", "title": title, "markdown": "New", "mode": "append" });
    assert_eq!(about(&asked(write("Press list"), "doc_write").await)[0], (word(&two), "Press list".into()));
    assert_eq!(about(&asked(write("Another"), "doc_write").await), std::slice::from_ref(&project));
    let mut again = write("Press list");
    again["create"] = json!(true);
    assert_eq!(about(&asked(again, "doc_write").await), [project]);
    assert_eq!(x.count(Table::Docs), 2);
}

/// Each thing a merged tool writes, as (the tool and op, the tool behind it, its arguments), in an order they can all
/// be done in.
fn merged_writes(db: &str, [row, other, comment, file]: [&str; 4]) -> Vec<(&'static str, &'static str, Value)> {
    let with = |more: Value| {
        let mut args = json!({ "database": db });
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        args
    };
    let price = json!([{ "property": "Price", "name": "Cost" }]);
    let views = json!({ "name": "Cheap", "type": "table", "visibility": "shared" });
    vec![
        ("db_property add", "db_property_add", with(json!({ "property": { "name": "Note", "type": "text" } }))),
        ("db_property update", "db_property_update", with(json!({ "property": "Note", "name": "Notes" }))),
        ("db_property update_many", "db_properties_update", with(json!({ "changes": price }))),
        ("db_property order", "db_properties_order", with(json!({ "order": ["Name", "Notes", "Cost", "Files"] }))),
        ("db_property convert", "db_property_convert", with(json!({ "property": "Cost", "type": "text" }))),
        ("db_property stop_convert", "db_property_convert_cancel", with(json!({}))),
        ("db_property remove", "db_property_remove", with(json!({ "property": "Notes" }))),
        ("db_row write_page", "db_row_page", with(json!({ "row": row, "markdown": "Seen", "mode": "append" }))),
        ("db_row move", "db_row_move", with(json!({ "row": other, "parent": row }))),
        ("db_row copy", "db_rows_duplicate", with(json!({ "rows": [other] }))),
        ("db_row attach", "db_row_files", with(json!({ "row": row, "property": "Files", "files": [file] }))),
        ("db_row comment", "db_row_comment", with(json!({ "row": row, "text": "Order more" }))),
        ("db_row delete_comment", "db_row_comment_delete", json!({ "id": comment })),
        ("db_view save", "db_view_save", with(views)),
        ("db_view delete", "db_view_delete", with(json!({ "view": "Cheap" }))),
        ("db_form save", "db_form_save", with(json!({ "name": "Ask", "questions": ["Name"] }))),
        ("db_form delete", "db_form_delete", with(json!({ "form": "Ask" }))),
        ("db_template save", "db_template_save", with(json!({ "name": "Chair", "values": { "Name": "New chair" } }))),
        ("db_template copy", "db_template_duplicate", with(json!({ "template": "Chair" }))),
        ("db_template set", "db_templates_set", with(json!({ "default": "Chair" }))),
        ("db_template delete", "db_template_delete", with(json!({ "template": "Chair" }))),
    ]
}

/// What a person set for a connection holds for each op of a merged tool as it does for the tool behind it: Off is
/// refused, Ask waits on the same question, Allow does it, and a read-only key does none of it.
#[tokio::test]
async fn a_persons_setting_holds_for_each_thing_a_merged_tool_writes() {
    let x = Runs::new("connection-merged");
    let me = &x.w.app.identity;
    let laptop = Laptop::of(&x, me).await;
    let key = x.w.id_of(Table::ApiKeys, &[("label", json!("Names"))]);
    let set = |setting: &str| ["databases", "delete"].iter().for_each(|group| x.set(&key, group, setting));
    set("allow");
    let properties = json!([
        { "name": "Name", "type": "title" }, { "name": "Price", "type": "number" }, { "name": "Files", "type": "files" },
    ]);
    laptop.call("db_create", json!({ "name": "Stock", "project": "ResumeGuru", "properties": properties })).await;
    let db = x.w.id_of(Table::Databases, &[("name", json!("Stock"))]);
    let rows = json!([{ "Name": "Blue chairs", "Price": 40 }, { "Name": "Red chairs", "Price": 45 }]);
    laptop.call("db_rows_add", json!({ "database": db, "rows": rows })).await;
    let found = laptop.call("db_query", json!({ "database": db })).await;
    let row = |n: usize| found["rows"][n]["id"].as_str().unwrap().to_owned();
    laptop.call("db_row_comment", json!({ "database": db, "row": row(0), "text": "First" })).await;
    let comments = laptop.call("db_read", json!({ "what": "comments", "database": db, "row": row(0) })).await;
    let comment = comments["comments"][0]["id"].as_str().unwrap_or_else(|| panic!("{comments}")).to_owned();
    let page = laptop.call("db_row_files", json!({ "database": db, "row": row(0) })).await["pageId"].clone();
    let by = x.w.member(&x.s, "codex@names");
    let file = crate::functions::database_agent::tests::attach_to_page(&x.w, &x.s, &by, &page, "chairs.png");
    let writes = merged_writes(&db, [&row(0), &row(1), &comment, &file]);

    // None is left out. A file on the device is uploaded by its own kit, which then calls db_row_files.
    let all = krnl_mcp::merged_tools().iter().filter(|m| !m.read_only);
    let all = all.flat_map(|m| m.ops.iter().map(move |o| (format!("{} {}", m.name, o.op), o.tool.as_str())));
    let all: Vec<_> = all.filter(|(op, _)| op != "db_row attach_file").collect();
    assert_eq!(all.len(), writes.len());
    for (op, tool, _) in &writes {
        assert!(all.contains(&((*op).to_owned(), tool)), "{op}");
    }

    let say = |op: &str, args: &Value| {
        let (tool, op) = op.split_once(' ').unwrap();
        let mut args = args.clone();
        args["op"] = json!(op);
        (tool.to_owned(), args)
    };
    let try_as =
        async |raw: &str, name: &str, args: Value| AgentRoute::Mcp.call(&x.w.app, raw, "codex@names", name, args).await;
    let state = async || {
        let mut now = vec![laptop.call("db_query", json!({ "database": db })).await];
        for what in ["schema", "templates", "forms", "row", "comments"] {
            let on_row = ["row", "comments"].contains(&what).then(|| row(0));
            let mut args = json!({ "what": what, "database": db });
            on_row.into_iter().for_each(|r| args["row"] = json!(r));
            now.push(laptop.call("db_read", args).await);
        }
        now
    };
    let before = state().await;

    set("off");
    for (op, tool, args) in &writes {
        let (name, merged) = say(op, args);
        let refused = try_as(&laptop.raw, &name, merged).await.unwrap_err();
        assert!(refused.contains("turned off"), "{op}: {refused}");
        assert_eq!(try_as(&laptop.raw, tool, args.clone()).await.unwrap_err(), refused, "{op}");
    }
    assert!(x.mine().is_empty());

    let reader = x.w.ui("keys:create", json!({ "workspaceId": x.s.ws, "label": "Reader" }));
    let scope = json!({ "scope": { "projects": [x.res], "level": "read", "expiresAt": 4.0e12 } });
    x.w.patch(Table::ApiKeys, reader["id"].as_str().unwrap(), scope);
    let reader = reader["key"].as_str().unwrap();
    for (op, tool, args) in &writes {
        let (name, merged) = say(op, args);
        let refused = try_as(reader, &name, merged).await.unwrap_err();
        assert!(refused.contains("read-only"), "{op}: {refused}");
        assert_eq!(try_as(reader, tool, args.clone()).await.unwrap_err(), refused, "{op}");
    }
    assert_eq!(state().await, before);

    // Each waits for an answer, and is done once it is allowed. The same call by its old name is the same question.
    for (op, tool, args) in &writes {
        let (name, merged) = say(op, args);
        set("ask");
        let request =
            request_of(try_as(&laptop.raw, &name, merged.clone()).await.unwrap_or_else(|e| panic!("{op}: {e}")));
        assert_eq!(request_of(try_as(&laptop.raw, tool, args.clone()).await.unwrap()), request, "{op}");
        x.decide(&request, "no");
        set("allow");
        let done = try_as(&laptop.raw, &name, merged).await.unwrap_or_else(|e| panic!("{op}: {e}"));
        assert_ne!(done["status"], "waiting", "{op}");
    }
    assert_ne!(state().await, before);
}

#[tokio::test]
async fn a_long_list_is_named_as_far_as_fifty_and_never_hides_where_it_goes() {
    let x = Runs::new("connection-names-many");
    let me = &x.w.app.identity;
    let laptop = Laptop::of(&x, me).await;
    let folder = x.w.ui("folders:create", json!({ "projectId": x.res, "name": "Later" }));
    let ids: Vec<String> = (0..52).map(|n| x.new_issue(&format!("Issue {n}")).0).collect();
    let into = json!({ "ids": ids, "project": "ResumeGuru", "folder": folder });
    let named = about(&laptop.held(me, "issue_move", into).await);
    assert_eq!((named[0].1.as_str(), named.last().unwrap().1.as_str()), ("Later", "ResumeGuru"));
    assert_eq!(named.len(), 51);
}

#[tokio::test]
async fn a_question_says_nothing_of_a_thing_its_reader_may_no_longer_see() {
    let x = Runs::new("connection-names-hidden");
    let (bea, _) = x.join("bea");
    let laptop = Laptop::of(&x, &bea).await;
    let folder = x.w.ui("folders:create", json!({ "projectId": x.res, "name": "Secret pay" }));
    let doc = |title: &str| x.w.ui("docs:create", json!({ "workspaceId": x.s.ws, "projectId": x.res, "title": title }));
    let (open, closed) = (doc("Open notes"), doc("Pay table"));
    let item = |id: &Value| json!({ "kind": "doc", "id": id });
    let both = json!([item(&open), item(&closed)]);
    let into = json!({ "project": "ResumeGuru", "folder": folder, "items": both });
    let titles = |q: &Value| about(q).into_iter().map(|(_, title)| title).collect::<Vec<_>>();
    assert_eq!(titles(&laptop.held(&bea, "file", into).await)[0], "Secret pay");
    laptop.held(&bea, "archive", json!({ "targets": both, "archived": true })).await;
    let rename = json!({ "project": "ResumeGuru", "folder": folder, "name": "Pay" });
    laptop.held(&bea, "folder_update", rename).await;

    // The folder closes to her, with one of the two pages in it.
    x.w.ui("folders:file", json!({ "kind": "doc", "id": closed, "folderId": folder }));
    x.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [x.s.owner] }));
    let asked = x.asked(&bea);
    assert_eq!(asked.len(), 3);
    for q in &asked {
        let expected: &[&str] = match q["action"].as_str().unwrap() {
            "file" => &["ResumeGuru", "Open notes"],
            "archive" => &["Open notes"],
            _ => &["ResumeGuru"],
        };
        assert_eq!(titles(q), expected);
        let said = q.to_string();
        assert!(!said.contains("Secret pay") && !said.contains("Pay table"), "{said}");
    }
}

#[tokio::test]
async fn the_ids_inside_a_database_and_a_board_have_the_names_a_person_knows_them_by() {
    let x = Runs::new("connection-names-inside");
    let me = &x.w.app.identity;
    let laptop = Laptop::of(&x, me).await;
    let made = |answer: Value| x.decide(answer["_id"].as_str().unwrap(), "once");
    let properties = json!([
        { "id": "p_title", "name": "Name", "type": "title" }, { "id": "p_price", "name": "Price", "type": "number" },
    ]);
    let stock = json!({ "name": "Stock", "project": "ResumeGuru", "properties": properties });
    made(laptop.held(me, "db_create", stock).await);
    let database = x.w.id_of(Table::Databases, &[("name", json!("Stock"))]);
    let rows = json!([{ "Name": "Blue chairs", "Price": 40 }]);
    made(laptop.held(me, "db_rows_add", json!({ "database": database, "rows": rows })).await);
    let row = x.w.id_of(Table::DatabaseRows, &[("databaseId", json!(database))]);

    let remove = json!({ "database": database, "property_id": "p_price" });
    let q = laptop.held(me, "db_property_remove", remove).await;
    assert_eq!(about(&q), [(database.clone(), "Stock".to_owned())]);
    assert_eq!(q["names"], json!({ "me": "codex@names", "p_price": "Price" }));
    let edits = json!([{ "id": row, "values": { "p_price": 45 } }]);
    let args = json!({ "database": database, "by_id": true, "edits": edits });
    let q = laptop.held(me, "db_rows_update", args).await;
    assert_eq!(about(&q)[1], (row, "\u{201c}Blue chairs\u{201d} in Stock".to_owned()));
    assert_eq!(q["names"]["p_price"], "Price");

    let cards = json!([{ "key": "old", "title": "Old stock", "text": "Sell it" }, { "key": "new", "title": "New" }]);
    let arrows = json!([{ "from": "old", "to": "new" }]);
    let plan = json!({ "name": "Plan", "project": "ResumeGuru", "cards": cards, "arrows": arrows });
    made(laptop.held(me, "board_create", plan).await);
    let board = laptop.call("board_read", json!({ "id": "Plan", "project": "ResumeGuru" })).await;
    let old = board["cards"].as_array().unwrap().iter().find(|c| c["text"] != "New").unwrap();
    let (card, arrow) = (old["id"].as_str().unwrap(), board["arrows"][0]["id"].as_str().unwrap());
    let edits = json!([{ "op": "disconnect", "arrow": arrow }, { "op": "delete", "card": card }]);
    let q = laptop.held(me, "board_edit", json!({ "id": board["id"], "edits": edits })).await;
    let between = "from \u{201c}Old stock\u{201d} to \u{201c}New\u{201d}";
    let names = json!({ "me": "codex@names", card: "\u{201c}Old stock\u{201d}", arrow: between });
    assert_eq!(q["names"], names);
}

#[tokio::test]
async fn off_refuses_hides_the_tool_and_ends_what_was_waiting() {
    let x = Runs::new("connection-off");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let (id, key) = x.new_issue("Kept");
    let request = x.held(&ai, "delete_forever", delete(&key)).await;
    for group in ["delete", "docs", "boards"] {
        x.set(&ai.grant, group, "off");
    }
    assert!(x.mine().is_empty());
    gone(x.decide_as(&x.w.app.identity, &request, "once"));
    assert_eq!(x.answer(&ai, &request).await["status"], "ended");
    let refused = x.call(&ai, "delete_forever", delete(&key)).await.unwrap_err();
    assert!(refused.contains("\"Delete\" is turned off for this connection"), "{refused}");
    let write = json!({ "project": "ResumeGuru", "title": "A", "markdown": "B", "create": true });
    assert!(x.call(&ai, "doc_write", write).await.unwrap_err().contains("\"Docs\" is turned off"));
    // Removing a card also changes the canvas, so its own setting still counts.
    x.set(&ai.grant, "delete", "allow");
    let board = x.w.ui("boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.res, "name": "Plan" }));
    let edits = json!({ "id": board, "edits": [{ "op": "delete", "card": "a" }] });
    assert!(x.call(&ai, "board_edit", edits).await.unwrap_err().contains("\"Canvases\" is turned off"));
    assert!(x.there(Table::Issues, &id));

    let listed = x.listed(&ai).await;
    let note = |name: &str| listed.iter().find(|(n, _)| n == name).map(|(_, d)| d.as_str());
    assert!(note("doc_write").is_none() && note("board_edit").is_none());
    assert!(note("doc_read").is_some() && note("permissions").is_some() && note("approval").is_some());
    assert!(note("summon").unwrap().contains("The person is asked first"));
    assert!(!note("delete_forever").unwrap().contains("The person is asked first"));
    assert!(note("issue_add").unwrap().contains("Starting an agent with it asks the person first"));
}

#[tokio::test]
async fn saving_a_decision_keeps_to_docs_and_about_me_only_to_its_own_setting() {
    let x = Runs::new("connection-memory");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let decision = json!({ "what": "Ship on Friday", "why": "The team is in", "project": "ResumeGuru" });
    let decisions = || {
        let args = json!({ "workspaceId": x.s.ws, "projectId": x.res });
        x.w.ui("decisions:list", args)["decisions"].as_array().unwrap().clone()
    };
    x.set(&ai.grant, "docs", "ask");
    let request = x.held(&ai, "decision_write", decision.clone()).await;
    assert!(decisions().is_empty());
    assert_eq!(x.mine()[0]["does"], "save a decision");
    // One that would be refused says so at once, and nobody is asked.
    let bad = json!({ "what": "Ship", "why": "Now", "project": "Nowhere" });
    assert!(x.call(&ai, "decision_write", bad).await.is_err() && x.mine().len() == 1);
    assert_eq!(x.decide(&request, "once"), json!({ "status": "done" }));
    let saved = decisions();
    assert_eq!((saved.len(), &saved[0]["savedBy"]), (1, &json!("Claude via Rohan")));

    for group in krnl_mcp::Group::ALL {
        x.set(&ai.grant, group.key(), "off");
    }
    assert!(x.call(&ai, "decision_write", decision).await.unwrap_err().contains("\"Docs\" is turned off"));
    let line = |text: &str| json!({ "change": "add", "text": text });
    x.call(&ai, "about_me_write", line("Likes tea")).await.unwrap();
    let listed = x.listed(&ai).await;
    let offered = |name: &str| listed.iter().any(|(n, _)| n == name);
    assert!(offered("about_me_write") && offered("brief") && !offered("decision_write"));
    x.w.ui("aboutMe:setMode", json!({ "mode": "read" }));
    let refused = x.call(&ai, "about_me_write", line("Likes coffee")).await.unwrap_err();
    assert!(refused.contains("keeps About me themselves"), "{refused}");
    let page = x.w.ui("aboutMe:get", json!({}));
    assert_eq!(
        (&page["lines"][0]["text"], &page["lines"][0]["writtenBy"]),
        (&json!("Likes tea"), &json!("Claude via Rohan"))
    );
    assert_eq!(page["lines"].as_array().unwrap().len(), 1);
    // A connection that may only read changes neither.
    let reader = x.ai(&x.s.owner, "ChatGPT", "read");
    x.w.ui("aboutMe:setMode", json!({ "mode": "write" }));
    let (status, _) = mcp_tool(&x.w.app, &reader.token, None, "about_me_write", line("Likes coffee")).await;
    assert_eq!(status, 403);
}

impl Runs {
    /// The tools a connection is offered, with their descriptions.
    async fn listed(&self, ai: &Ai) -> Vec<(String, String)> {
        use tower::ServiceExt;
        let port = self.w.app.port.get().copied().unwrap_or(0);
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": { "_meta": {
            "io.modelcontextprotocol/protocolVersion": krnl_mcp::MCP_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {} } } });
        let req = axum::http::Request::post("/api/mcp")
            .header("host", format!("127.0.0.1:{port}"))
            .header("authorization", format!("Bearer {}", ai.token))
            .header("accept", "application/json, text/event-stream")
            .header("content-type", "application/json")
            .header("mcp-protocol-version", krnl_mcp::MCP_VERSION)
            .header("mcp-method", "tools/list")
            .body(axum::body::Body::from(body.to_string()))
            .unwrap();
        let res = crate::router(self.w.app.clone()).oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 22).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        let text = |v: &Value| v.as_str().unwrap().to_owned();
        let tools = body["result"]["tools"].as_array().unwrap();
        tools.iter().map(|t| (text(&t["name"]), text(&t["description"]))).collect()
    }
}

/* ------------------------------------------------------------------ starting agents */

#[tokio::test]
async fn a_call_that_would_start_an_agent_is_held_whole_and_runs_once_when_allowed() {
    let x = Runs::new("connection-agents");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let messages = x.count(Table::Messages);
    let mention = json!({ "channel_id": x.general, "text": format!("@{LEAD} is it ready?") });
    let request = x.held(&ai, "post", mention).await;
    let (_, key) = x.new_issue("Check the build");
    let given = x.held(&ai, "issue_update", json!({ "id": key, "assignee": LEAD })).await;
    let summoned = x.held(&ai, "summon", json!({ "to": LEAD, "prompt": "Check it", "project": "ResumeGuru" })).await;
    assert_eq!(x.count(Table::Messages), messages, "nothing was posted");
    assert!(x.runs_of(&x.lead).is_empty());
    assert!(x.mine().iter().all(|q| q["group"] == "agents"));
    // What starts nobody is not held.
    x.call(&ai, "post", json!({ "channel_id": x.general, "text": "Morning" })).await.unwrap();

    assert_eq!(x.decide(&request, "once")["status"], "done");
    let run = x.last_run(&x.lead);
    assert_eq!(run["starterId"], x.s.owner);
    assert!(run["prompt"].as_str().unwrap().contains("Claude via Rohan"));
    assert_eq!(x.count(Table::Messages), messages + 2);
    let answer = x.answer(&ai, &request).await;
    assert_eq!(answer["result"]["thread"], run["threadId"], "the AI can wait on the thread it opened");
    for request in [given, summoned] {
        assert_eq!(x.decide(&request, "once")["status"], "done");
    }
    assert!(x.runs_of(&x.lead).iter().all(|r| r["starterId"] == x.s.owner));

    x.set(&ai.grant, "agents", "off");
    let refused = x.call(&ai, "post", json!({ "channel_id": x.general, "text": format!("@{LEAD} again") })).await;
    assert!(refused.unwrap_err().contains("\"Start agents\" is turned off"));
}

#[tokio::test]
async fn a_runs_own_token_is_no_connection_and_asks_nobody() {
    let x = Runs::new("connection-run");
    let key = x.w.id_of(Table::ApiKeys, &[("label", json!("MacBook"))]);
    x.set(&key, "chat", "off");
    x.w.ui("runs:start", json!({ "agentId": x.lead, "prompt": "Tidy up" }));
    let run = x.claim(&x.last_run(&x.lead));
    let post = json!({ "channel": "general", "project": "ResumeGuru", "text": "Done" });
    let sent = x.w.dispatch(&sha256(&run), "", "post", post.clone());
    let Reply::Result(sent) = sent else { panic!("{sent:?}") };
    let scout = x.w.member(&x.s, SCOUT);
    let handed = json!({ "reply_to": sent["id"], "text": format!("@{SCOUT} please check") });
    assert!(matches!(x.w.dispatch(&sha256(&run), "", "post", handed), Reply::Result(_)));
    assert_eq!(x.runs_of(&scout).len(), 1);
    let refused = x.w.dispatch(&x.hash, LEAD, "post", post);
    assert!(matches!(&refused, Reply::Refused { code, .. } if code == "permission_off"), "{refused:?}");
    assert!(x.mine().is_empty());
}

/// A run is no connection, so a request that waits, its answer and the settings behind it are none of its business:
/// not those of the key it runs on, nor of its starter's own AI.
#[tokio::test]
async fn a_run_hears_nothing_of_a_request_and_waits_on_none() {
    let x = Runs::new("connection-run-approval");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let (_, one) = x.new_issue("Private pay");
    let (_, two) = x.new_issue("Private plans");
    let theirs = x.held(&ai, "delete_forever", delete(&one)).await;
    let Reply::Result(own) = x.w.dispatch(&x.hash, LEAD, "delete_forever", delete(&two)) else {
        panic!("the key's own call waits")
    };
    let own = request_of(own);
    x.set(&ai.grant, "issues", "ask");
    let comment = x.held(&ai, "issue_comment", json!({ "id": two, "text": "a" })).await;
    x.w.ui("runs:start", json!({ "agentId": x.lead, "prompt": "Look around" }));
    let run = x.claim(&x.last_run(&x.lead));
    let call = |action, args| AgentRoute::Http.call(&x.w.app, &run, "", action, args);
    let nothing = call("approval", json!({ "id": krnl_core::new_id(Table::RunRequests) })).await.unwrap();
    assert_eq!(nothing["status"], "ended");
    for request in [&theirs, &own, &comment] {
        // At once: it does not wait for a request that is somebody else's, and says what it says of none.
        assert_eq!(call("approval", json!({ "id": request })).await.unwrap(), nothing);
    }
    let settings = call("permissions", json!({})).await.unwrap();
    assert_eq!(settings.as_object().unwrap().keys().collect::<Vec<_>>(), ["note"]);
    // The MCP server takes a connection's credential, and a run's is not one.
    for action in ["approval", "permissions"] {
        let (status, _) = mcp_tool(&x.w.app, &run, Some(LEAD), action, json!({ "id": theirs })).await;
        assert_eq!(status, 401, "{action}");
    }
    assert_eq!(x.mine().len(), 3);
}

/* ----------------------------------------------- what can change before the answer */

#[tokio::test]
async fn a_connection_that_has_ended_runs_nothing_it_was_waiting_for() {
    let x = Runs::new("connection-ended");
    let (bea, member) = x.join("bea");
    let (id, key) = x.new_issue("Still here");
    let ask = |ai: Ai| {
        let args = delete(&key);
        let x = &x;
        async move { (x.held(&ai, "delete_forever", args).await, ai) }
    };
    // Disconnected in Settings: the question goes with it.
    let (request, ai) = ask(x.ai(&x.s.owner, "A", "write")).await;
    x.w.ui("mcpOAuth:revoke", json!({ "grantId": ai.grant }));
    assert!(x.mine().is_empty());
    gone(x.decide_as(&x.w.app.identity, &request, "once"));

    // Every credential it had has run out.
    let (request, ai) = ask(x.ai(&x.s.owner, "B", "write")).await;
    let token = x.w.id_of(Table::McpTokens, &[("grantId", json!(ai.grant))]);
    x.w.patch(Table::McpTokens, &token, json!({ "expiresAt": 1 }));
    let failed = x.decide(&request, "always");
    assert_eq!(
        (&failed["status"], &failed["message"]),
        (&json!("failed"), &json!("This connection has ended. Nothing ran."))
    );
    assert_eq!(x.setting(&ai.grant, "delete"), "ask", "nothing it asked for changed");

    // A device disconnected on the Agents page.
    let (key_id, _) = x.w.key(&x.s, "Laptop");
    let raw = x.w.raw_key("Laptop");
    agent_tool(&x.w.app, &raw, "codex@laptop", "checkin", json!({})).await;
    let args = delete(&key);
    let request =
        request_of(AgentRoute::Http.call(&x.w.app, &raw, "codex@laptop", "delete_forever", args).await.unwrap());
    x.w.ui("keys:revoke", json!({ "keyId": key_id }));
    gone(x.decide_as(&x.w.app.identity, &request, "once"));

    // Its person left the workspace.
    x.w.ui("members:setRole", json!({ "memberId": member, "role": "admin" }));
    let (request, _) = ask(x.ai(&member, "C", "write")).await;
    x.w.ui("members:remove", json!({ "memberId": member }));
    assert!(x.decide_as(&bea, &request, "once").is_err());
    assert!(x.there(Table::Issues, &id));
}

#[tokio::test]
async fn an_answer_checks_the_persons_access_and_the_thing_itself_again() {
    let x = Runs::new("connection-recheck");
    let (bea, member) = x.join("bea");
    x.w.ui("members:setRole", json!({ "memberId": member, "role": "admin" }));
    let ai = x.ai(&member, "Claude", "write");
    let (id, key) = x.new_issue("Budget");

    // Bea may no longer delete it.
    let request = x.held(&ai, "delete_forever", delete(&key)).await;
    x.w.ui("members:setRole", json!({ "memberId": member, "role": "member" }));
    let failed = x.decide_as(&bea, &request, "once").unwrap();
    assert_eq!(failed["status"], "failed");
    let answer = x.answer(&ai, &request).await;
    assert_eq!((&answer["status"], &answer["error"]), (&json!("failed"), &failed["message"]));
    x.w.ui("members:setRole", json!({ "memberId": member, "role": "admin" }));

    // It changed after she was asked, so the delete is not of what she saw.
    let request = x.held(&ai, "delete_forever", delete(&key)).await;
    x.w.ui("issues:update", json!({ "issueId": id, "description": "The real numbers" }));
    let failed = x.decide_as(&bea, &request, "once").unwrap();
    assert!(failed["message"].as_str().unwrap().contains("has changed since it was asked"), "{failed}");
    assert!(x.there(Table::Issues, &id));

    // A comment is not about the text, so a change does not matter; a delete does.
    x.w.ui_as(&bea, "permissions:set", json!({ "connectionId": ai.grant, "group": "issues", "setting": "ask" }))
        .unwrap();
    let comment = |text: &str| json!({ "id": key, "text": text });
    let first = x.held(&ai, "issue_comment", comment("Noted")).await;
    x.w.ui("issues:update", json!({ "issueId": id, "description": "Newer numbers" }));
    assert_eq!(x.decide_as(&bea, &first, "once").unwrap()["status"], "done");
    assert!(x.activity(&id).iter().any(|e| e["entry"]["body"] == "Noted" && e["entry"]["mcpVia"] == json!(bea.name)));
    let second = x.held(&ai, "issue_comment", comment("Too late")).await;
    x.w.app.store.write(|w| w.delete(Table::Issues, &id).map(|_| ())).unwrap();
    assert_eq!(x.decide_as(&bea, &second, "once").unwrap()["status"], "failed");
    assert_eq!(x.count(Table::McpTokens), 1);
}

#[tokio::test]
async fn a_request_ends_after_a_week_and_an_answer_after_a_day() {
    let x = Runs::new("connection-expiry");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let (id, key) = x.new_issue("Kept");
    let request = x.held(&ai, "delete_forever", delete(&key)).await;
    x.w.patch(Table::RunRequests, &request, json!({ "expiresAt": 1 }));
    assert!(x.mine().is_empty());
    gone(x.decide_as(&x.w.app.identity, &request, "once"));
    assert_eq!(x.answer(&ai, &request).await["status"], "ended");
    let run_expiry = |at: f64| {
        for job in crate::scheduler::run_due(&x.w.app, at).unwrap().actions {
            job.join().unwrap();
        }
    };
    let now = crate::functions::now_ms();
    let week = 7.0 * 24.0 * 3_600_000.0;
    run_expiry(now + week + 60_000.0);
    assert!(!x.there(Table::RunRequests, &request) && x.there(Table::Issues, &id));
}

/* ------------------------------------------------------------------ one answer only */

#[test]
fn answers_at_the_same_moment_run_the_call_once() {
    let x = Runs::new("connection-race");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    x.set(&ai.grant, "issues", "ask");
    let (id, key) = x.new_issue("Raced");
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let request = runtime.block_on(x.held(&ai, "issue_comment", json!({ "id": key, "text": "Only once" })));
    let gate = std::sync::Barrier::new(8);
    let done = std::thread::scope(|scope| {
        let answers: Vec<_> = (0..8)
            .map(|_| {
                scope.spawn(|| {
                    gate.wait();
                    x.decide_as(&x.w.app.identity, &request, "once")
                })
            })
            .collect();
        answers.into_iter().map(|a| a.join().unwrap()).filter(Result::is_ok).count()
    });
    assert_eq!(done, 1);
    assert_eq!(x.activity(&id).iter().filter(|e| e["entry"]["body"] == "Only once").count(), 1);
}

#[tokio::test]
async fn an_ai_cannot_answer_its_own_request_or_change_its_own_settings() {
    let x = Runs::new("connection-self");
    let (bea, _) = x.join("bea");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let (id, key) = x.new_issue("Kept");
    let request = x.held(&ai, "delete_forever", delete(&key)).await;
    let device = x.w.ui("keys:create", json!({ "workspaceId": x.s.ws, "label": "Pad" }))["key"].clone();
    let decide = json!({ "requestId": request, "decision": "always" });
    let set = json!({ "connectionId": ai.grant, "group": "delete", "setting": "allow" });
    for bearer in [ai.token.as_str(), device.as_str().unwrap()] {
        for (kind, path, args) in [("action", "approvals:decide", &decide), ("mutation", "permissions:set", &set)] {
            let body = json!({ "kind": kind, "path": path, "args": args });
            assert_eq!(http(&x.w.app, "/api/rpc", Some(bearer), body).await.0, 401, "{path}");
        }
        for (action, args) in [("approvals:decide", &decide), ("permissions:set", &set)] {
            assert_ne!(agent_tool(&x.w.app, bearer, "codex@pad", action, args.clone()).await.0, 200);
            assert_ne!(
                mcp_tool(&x.w.app, bearer, Some("codex@pad"), action, args.clone()).await.1["result"]["isError"],
                false
            );
        }
    }
    // Nor can anybody else in the workspace, whose own connection it is not.
    assert!(x.w.ui_as(&bea, "permissions:set", set).is_err());
    assert!(x.w.ui_as(&bea, "permissions:get", json!({ "connectionId": ai.grant })).is_err());
    assert_eq!(x.setting(&ai.grant, "delete"), "ask");
    assert!(x.there(Table::Issues, &id));
    // One connection cannot read another's request.
    let other = x.ai(&x.s.owner, "Codex", "write");
    assert_eq!(x.answer(&other, &request).await["status"], "ended");
    assert_eq!(x.answer(&ai, &request).await["status"], "waiting");
}

/* ------------------------------------------------------- never more than the person */

/// On a server someone runs, and on KRNL Cloud.
#[tokio::test]
async fn a_guests_connection_reaches_what_the_guest_reaches_whatever_it_is_allowed() {
    for cloud in [false, true] {
        guests_connection(cloud).await;
    }
}

async fn guests_connection(cloud: bool) {
    let mut x = Runs::new(if cloud { "connection-guest-cloud" } else { "connection-guest" });
    let shown = x.w.project(&x.s, "Shared");
    let perms = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "none" });
    let code = x.w.ui("rooms:createCode", json!({ "workspaceId": x.s.ws, "projectId": shown, "perms": perms }));
    let who = person("guest");
    x.w.ui_as(&who, "users:ensure", json!({})).unwrap();
    x.w.ui_as(&who, "rooms:enter", json!({ "code": code["display"] })).unwrap();
    let guest = x.w.member(&x.s, &who.name);
    if cloud {
        crate::functions::hub_contract_tests::on_cloud(&mut x.w.app);
    }
    let ai = x.ai(&guest, "Claude", "write");
    for group in ["delete", "agents"] {
        let args = json!({ "connectionId": ai.grant, "group": group, "setting": "allow" });
        x.w.ui_as(&who, "permissions:set", args).unwrap();
    }
    let (hidden, key) = x.new_issue("Private pay");
    let add = |project: &str| json!({ "project": project, "title": "From a guest" });
    x.call(&ai, "issue_add", add("Shared")).await.unwrap();
    assert!(x.call(&ai, "issue_add", add("ResumeGuru")).await.is_err());
    for (action, args) in [
        ("issue_update", json!({ "id": key, "status": "done" })),
        ("issue_comment", json!({ "id": hidden, "text": "Hello" })),
        ("delete_forever", delete(&key)),
        ("issue_move", json!({ "ids": [key], "project": "Shared" })),
    ] {
        let said = x.call(&ai, action, args).await;
        assert!(!format!("{said:?}").contains("Private pay"), "{action}: {said:?}");
        assert!(said.is_err() || action == "issue_move", "{action}: {said:?}");
    }
    let row = x.row(Table::Issues, &hidden);
    assert_eq!((&row["status"], &row["projectId"]), (&json!("todo"), &json!(x.res)));
    // Another person's issue in the shared project stays theirs to delete.
    let theirs = x.w.ui("issues:create", json!({ "projectId": shown, "title": "Keep" }));
    let theirs = theirs["key"].as_str().unwrap();
    assert!(x.call(&ai, "delete_forever", delete(theirs)).await.is_err());
    // What it reads names nobody and nothing from elsewhere.
    for (action, args) in [
        ("members", json!({})),
        ("projects", json!({})),
        ("issues", json!({})),
        ("knowledge_search", json!({ "query": "Private" })),
        ("runs", json!({})),
        ("invites", json!({})),
    ] {
        let (_, said) = mcp_tool(&x.w.app, &ai.token, None, action, args).await;
        let said = said.to_string();
        assert!(
            !said.contains(LEAD) && !said.contains("Private pay") && !said.contains("ResumeGuru"),
            "{action}: {said}"
        );
    }
    // It lets nobody in and raises nobody's access.
    let held = |r: Table| json!(x.w.app.store.read(|s| every(s, r, "workspaceId", json!(x.s.ws))).unwrap());
    let before = [Table::RoomCodes, Table::Grants, Table::Members].map(held);
    for (action, args) in [
        ("invite_create", json!({ "project": "Shared" })),
        ("member_access", json!({ "member": who.name, "project": "ResumeGuru", "perms": { "docs": "edit" } })),
        ("member_role", json!({ "member": who.name, "role": "member" })),
        ("member_remove", json!({ "member": who.name, "confirm": who.name })),
    ] {
        mcp_tool(&x.w.app, &ai.token, None, action, args).await;
    }
    assert_eq!(before, [Table::RoomCodes, Table::Grants, Table::Members].map(held));

    // The gate asks this guest, and nobody else.
    x.w.ui_as(&who, "permissions:set", json!({ "connectionId": ai.grant, "group": "issues", "setting": "ask" }))
        .unwrap();
    let held = |text: &str| json!({ "id": theirs, "text": text });
    let asked = x.held(&ai, "issue_comment", held("Yes")).await;
    assert!(x.mine().is_empty());
    assert_eq!(x.asked(&who).len(), 1);
    assert_eq!(x.decide_as(&who, &asked, "once").unwrap()["status"], "done");

    // A lower level holds for the connection at once, for a call that waited too.
    let asked = x.held(&ai, "issue_comment", held("Too late")).await;
    let to = |level: &str| json!({ "projectId": shown, "memberId": guest, "level": level });
    x.w.ui("sharing:setLevel", to("view"));
    assert_eq!(x.decide_as(&who, &asked, "once").unwrap()["status"], "failed");
    assert!(x.call(&ai, "issues", json!({ "project": "Shared" })).await.is_ok());
    assert!(x.call(&ai, "issue_add", add("Shared")).await.is_err());
    x.w.ui("sharing:setLevel", to("edit"));
    // Stopping ends the connection, with whatever was waiting.
    let asked = x.held(&ai, "issue_comment", held("Too late")).await;
    assert_eq!(x.w.ui("sharing:stop", json!({ "projectId": shown, "memberId": guest }))["leftWorkspace"], true);
    let (status, body) = mcp_tool(&x.w.app, &ai.token, None, "issues", json!({})).await;
    assert_eq!(status, 401, "{body}");
    assert!(x.decide_as(&who, &asked, "once").is_err());
    let kept = x.w.first(Table::Issues, &[("title", json!("Keep"))]).unwrap();
    let said = json!(x.activity(id(&kept))).to_string();
    assert!(said.contains("Yes") && !said.contains("Too late"), "{said}");
}

/// A person's AI is told which table is not there. It must hear the same of one its person may not see.
#[tokio::test]
async fn a_table_a_person_may_not_see_is_answered_as_one_that_is_not_there() {
    let x = Runs::new("connection-hidden-table");
    let shown = x.w.project(&x.s, "Shared");
    let code = x.w.ui(
        "rooms:createCode",
        json!({ "workspaceId": x.s.ws, "projectId": shown,
                "perms": { "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "none" } }),
    );
    let who = person("guest");
    x.w.ui_as(&who, "users:ensure", json!({})).unwrap();
    x.w.ui_as(&who, "rooms:enter", json!({ "code": code["display"] })).unwrap();
    let ai = x.ai(&x.w.member(&x.s, &who.name), "Claude", "write");
    let table = |project: &str| {
        x.w.ui("databases:create", json!({ "workspaceId": x.s.ws, "projectId": project, "name": "Pay" }))
    };
    let (hidden, missing) = (table(&x.res), table(&shown));
    let gone = missing.as_str().unwrap().to_owned();
    x.w.app.store.write(|w| w.delete(Table::Databases, &gone)).unwrap();
    let row = hidden.as_str().unwrap().replace("databases", "databaseRows");
    let mut told = 0;
    for tool in krnl_mcp::remote_tools() {
        if tool.input_schema.pointer("/properties/database").is_none() {
            continue;
        }
        let of = |database: &Value| json!({ "database": database, "row": row, "url": "https://example.com" });
        let known = tool.input_schema["properties"].as_object().unwrap();
        let mut said = Vec::new();
        for database in [&hidden, &missing] {
            let mut args = of(database);
            args.as_object_mut().unwrap().retain(|name, _| known.contains_key(name));
            // As it is answered, so a refusal of any kind is compared. Only the id of the call is its own.
            let (status, body) = mcp_tool(&x.w.app, &ai.token, None, &tool.action, args).await;
            said.push(format!("{status} {} {}", body["error"], body["result"]));
        }
        assert_eq!(said[0], said[1], "{}", tool.action);
        told += usize::from(said[0].contains("No such database"));
    }
    assert!(told >= 5, "{told} tools named the table as missing");
}

#[tokio::test]
async fn a_connection_reaches_nothing_in_another_workspace() {
    let x = Runs::new("connection-elsewhere");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    x.set(&ai.grant, "delete", "allow");
    let other = x.w.ui("workspaces:create", json!({ "name": "Other" }));
    let project = x.w.ui("projects:create", json!({ "workspaceId": other, "name": "Elsewhere" }));
    let issue = x.w.ui("issues:create", json!({ "projectId": project, "title": "Not here" }))["id"].clone();
    for (action, args) in [
        ("issue_add", json!({ "project": project, "title": "A" })),
        ("issue_update", json!({ "id": issue, "status": "done" })),
        ("issue_comment", json!({ "id": issue, "text": "A" })),
        ("delete_forever", json!({ "kind": "issue", "id": issue, "confirm": "ELS-1" })),
        ("issues", json!({ "workspaceId": other })),
    ] {
        assert!(x.call(&ai, action, args).await.is_err(), "{action}");
    }
    assert!(x.there(Table::Issues, issue.as_str().unwrap()));
    // Asked about, it names nothing from there either.
    x.set(&ai.grant, "issues", "ask");
    let (_, key) = x.new_issue("Here");
    x.held(&ai, "issue_comment", json!({ "id": key, "text": issue })).await;
    assert_eq!(x.mine()[0]["about"].as_array().unwrap().len(), 1);
}

/* --------------------------------------------------------------- agent connections */

#[tokio::test]
async fn an_agents_key_asks_the_person_who_made_it_on_both_routes_and_its_own_connection_has_its_own_settings() {
    let x = Runs::new("connection-agent-key");
    let (key_id, _) = x.w.key(&x.s, "Laptop");
    let raw = x.w.raw_key("Laptop");
    let me = "codex@laptop";
    for route in [AgentRoute::Http, AgentRoute::Mcp] {
        route.call(&x.w.app, &raw, me, "checkin", json!({})).await.unwrap();
        let made = route
            .call(
                &x.w.app,
                &raw,
                me,
                "issue_add",
                json!({ "project": "ResumeGuru", "title": "Mine", "not_duplicate": true }),
            )
            .await
            .unwrap();
        let args = delete(made[0]["key"].as_str().unwrap());
        let request = request_of(route.call(&x.w.app, &raw, me, "delete_forever", args).await.unwrap());
        assert_eq!(x.mine()[0]["asker"], me);
        assert_eq!(x.mine()[0]["names"], json!({ "me": me }));
        assert_eq!(x.decide(&request, "once")["status"], "done");
        let answer = route.call(&x.w.app, &raw, me, "approval", json!({ "id": request, "seconds": 0 })).await.unwrap();
        assert_eq!(answer["status"], "allowed");
        let settings = route.call(&x.w.app, &raw, me, "permissions", json!({})).await.unwrap();
        assert_eq!(settings["access"], "edit");
    }
    // The same agent through an OAuth connection: that connection's settings count, not the key's.
    let ai = x.ai(&x.s.owner, "Claude", "write");
    x.w.patch(Table::McpGrants, &ai.grant, json!({ "agentKeyId": key_id, "agentName": me }));
    x.set(&ai.grant, "issues", "off");
    let args = json!({ "project": "ResumeGuru", "title": "Through OAuth" });
    assert!(x.call(&ai, "issue_add", args.clone()).await.unwrap_err().contains("\"Issues\" is turned off"));
    AgentRoute::Http.call(&x.w.app, &raw, me, "issue_add", args).await.unwrap();
    x.set(&ai.grant, "issues", "ask");
    let request = x.held(&ai, "issue_add", json!({ "project": "ResumeGuru", "title": "Allowed" })).await;
    assert_eq!(x.decide(&request, "once")["status"], "done");
    let made = x.w.first(Table::Issues, &[("title", json!("Allowed"))]).unwrap();
    assert_eq!(made["creatorId"], json!(x.w.member(&x.s, me)), "it is the agent's own change");

    // The person who made the key has left: there is nobody to ask, and that is said.
    let (_, member) = x.join("bea");
    x.w.patch(Table::ApiKeys, &key_id, json!({ "createdBy": member }));
    x.w.patch(Table::Members, &member, json!({ "removed": true }));
    let (_, key) = x.new_issue("Kept");
    let said = AgentRoute::Http.call(&x.w.app, &raw, me, "delete_forever", delete(&key)).await.unwrap_err();
    assert!(x.mine().is_empty() && !said.is_empty(), "{said}");
}

/// A long answer costs an AI every word of it, so what tells it nothing is left out (krnl-mcp/src/lean.rs). A
/// script that calls the agent API gets all of it, as it always has.
#[tokio::test]
async fn an_ai_is_given_a_lean_answer_and_a_script_the_whole_of_it() {
    let x = Runs::new("connection-lean");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    x.w.key(&x.s, "Laptop");
    let raw = x.w.raw_key("Laptop");
    AgentRoute::Http.call(&x.w.app, &raw, "codex@laptop", "checkin", json!({})).await.unwrap();
    let (id, key) = x.new_issue("Fix the label");
    let page = x.w.ui("docs:create", json!({ "workspaceId": x.s.ws, "projectId": x.res, "title": "Plan" }));
    let ask = |action: &'static str, lean: bool| {
        let body =
            json!({ "agent": "codex@laptop", "action": action, "args": { "project": "ResumeGuru" }, "lean": lean });
        http(&x.w.app, "/api/agent", Some(&raw), body)
    };
    let said = |(status, body): (u16, Value)| {
        assert_eq!(status, 200, "{body}");
        body["result"].clone()
    };
    let whole = said(ask("issues", false).await)["issues"][0].clone();
    assert_eq!((&whole["id"], &whole["key"]), (&json!(id), &json!(key)));
    assert_eq!((&whole["labels"], &whole["description_revision"]), (&json!([]), &json!(0)));

    let row = json!({ "key": key, "title": "Fix the label", "status": whole["status"], "project": "ResumeGuru" });
    let args = json!({ "project": "ResumeGuru" });
    for lean in [
        said(ask("issues", true).await),
        x.call(&ai, "issues", args.clone()).await.unwrap(),
        AgentRoute::Mcp.call(&x.w.app, &raw, "codex@laptop", "issues", args.clone()).await.unwrap(),
    ] {
        let mut listed = lean["issues"][0].clone();
        listed.as_object_mut().unwrap().remove("assignee");
        assert_eq!(listed, row);
        assert_eq!(lean["nextCursor"], Value::Null);
    }
    // The key it is left with is all the next call needs.
    assert_eq!(x.call(&ai, "issue", json!({ "id": key })).await.unwrap()["id"], json!(id));

    let whole = said(ask("docs_page", false).await);
    assert_eq!((&whole["page"][0]["_id"], &whole["documents"][0]["id"]), (&page, &page));
    let lean = x.call(&ai, "docs_page", args).await.unwrap();
    assert_eq!(lean, said(ask("docs_page", true).await));
    assert_eq!((lean.get("page"), &lean["documents"][0]["id"]), (None, &page));
}

#[tokio::test]
async fn a_key_two_projects_share_is_refused_with_where_to_find_the_id() {
    let x = Runs::new("connection-shared-key");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let (id, key) = x.new_issue("Fix the label");
    let shared = key.split('-').next().unwrap();
    let other = x.w.ui("projects:create", json!({ "workspaceId": x.s.ws, "name": "Second" }));
    x.w.patch(Table::Projects, other.as_str().unwrap(), json!({ "key": shared }));
    let told = x.call(&ai, "issue_update", json!({ "id": key, "priority": 1 })).await.unwrap_err();
    assert_eq!(told, format!("{shared} is the key of more than one project: ResumeGuru, Second. Use the issue's id, which a search gives, or rename a key in project settings."));
    let found = x.call(&ai, "knowledge_search", json!({ "query": "Fix the label" })).await.unwrap();
    assert_eq!(found["results"][0]["id"], json!(id));
    x.call(&ai, "issue_update", json!({ "id": id, "priority": 1 })).await.unwrap();
}

#[tokio::test]
async fn a_connection_keeps_at_most_25_questions_and_the_person_reads_them_safely() {
    let x = Runs::new("connection-many");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    x.set(&ai.grant, "issues", "ask");
    let (_, key) = x.new_issue("Busy");
    let long = "a".repeat(9000);
    x.held(&ai, "issue_comment", json!({ "id": key, "text": long })).await;
    let shown = x.mine()[0]["args"]["text"].as_str().unwrap().to_owned();
    assert!(shown.len() < 4200 && shown.ends_with("and 5000 more characters"));
    // A secret in a call is kept for the call and not shown.
    x.set(&ai.grant, "workspace", "ask");
    let wake = json!({ "member": "me", "url": "https://example.com/hook", "secret": "whsec_dGVzdA" });
    x.w.patch(
        Table::RunRequests,
        x.mine()[0]["_id"].as_str().unwrap(),
        json!({ "action": "agent_wake_set", "args": wake }),
    );
    let listed = x.mine()[0].clone();
    assert_eq!((&listed["args"]["secret"], &listed["args"]["url"]), (&json!("(hidden)"), &wake["url"]));
    for n in 1..25 {
        x.held(&ai, "issue_comment", json!({ "id": key, "text": format!("{n}") })).await;
    }
    let full = x.call(&ai, "issue_comment", json!({ "id": key, "text": "One more" })).await.unwrap_err();
    assert!(full.contains("25 requests already wait for Rohan"), "{full}");
    assert_eq!(x.mine().len(), 25);
}

#[tokio::test]
async fn approval_hears_the_answer_while_it_waits() {
    let x = Runs::new("connection-wait");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let (_, key) = x.new_issue("Old");
    let request = x.held(&ai, "delete_forever", delete(&key)).await;
    let waiter = x.call(&ai, "approval", json!({ "id": request }));
    tokio::pin!(waiter);
    let decided = std::cell::Cell::new(false);
    let person = async {
        while !x.w.app.hub.has_subscribers() {
            tokio::task::yield_now().await;
        }
        let (app, args) = (x.w.app.clone(), json!({ "requestId": request, "decision": "no" }));
        let who = app.identity.clone();
        let Some(crate::functions::Run::Action(decide)) = crate::functions::find("approvals:decide", "action") else {
            panic!("no approvals:decide")
        };
        decided.set(true);
        tokio::task::spawn_blocking(move || decide(&crate::rpc::ActionCtx::new(&app, Some(&who)), args))
            .await
            .unwrap()
            .unwrap();
    };
    // The one who waits can hear the answer before the person's own call has come back.
    let heard = tokio::select! {
        heard = &mut waiter => {
            assert!(decided.get(), "it ended before the answer: {heard:?}");
            heard
        }
        () = person => waiter.await,
    };
    assert_eq!(heard.unwrap()["status"], "refused");
}

/* -------------------------------------------------------------- nothing left out */

#[test]
fn every_write_action_has_a_group_and_each_group_has_an_action() {
    use crate::functions::{agent_api, agent_dispatch};
    let writes = |action: &str| krnl_mcp::write_action(action).is_some();
    let lists = [krnl_mcp::kit_tools(), krnl_mcp::agent_tools(), krnl_mcp::remote_tools()];
    let tools: Vec<_> = lists.into_iter().flatten().collect();
    for tool in &tools {
        let reads = tool.read_only || agent_api::READ_ACTIONS.contains(&tool.action.as_str());
        assert!(reads || writes(&tool.action), "{} belongs to no permission group", tool.action);
        assert!(!(tool.read_only && writes(&tool.action)), "{} is listed as a read", tool.action);
    }
    for action in agent_api::actions().chain(agent_dispatch::apart_actions()) {
        let reads =
            agent_api::READ_ACTIONS.contains(&action) || tools.iter().any(|t| t.action == action && t.read_only);
        assert!(reads || writes(action), "{action} changes something and belongs to no permission group");
    }
    for w in krnl_mcp::WRITES {
        // A local client makes other calls of a tool that takes a file, so only the catalogue has its name.
        let known = agent_api::known(w.action)
            || agent_dispatch::apart_actions().any(|a| a == w.action)
            || tools.iter().any(|t| t.action == w.action);
        assert!(known, "{} is no action", w.action);
    }
    for group in krnl_mcp::Group::ALL {
        assert!(krnl_mcp::WRITES.iter().any(|w| w.group == Some(group)), "{} has no action", group.key());
    }
}

/* ---------------------------------------------------------------- what the gate costs */

/// 1,000 connections and 200,000 rows, beside a workspace with almost none:
/// `cargo test --release -p krnl-api --lib gate_cost -- --ignored --nocapture`.
#[tokio::test]
#[ignore = "a measurement, not a check"]
async fn gate_cost() {
    use crate::functions::permissions::{stored, Gate};
    use crate::functions::{agent_api, fields, mcp_oauth};
    let x = Runs::new("gate-cost");
    let ai = x.ai(&x.s.owner, "Claude", "write");
    let grant = x.row(Table::McpGrants, &ai.grant);
    let (_, key) = x.new_issue("Measured");
    let spread = |mut times: Vec<f64>| {
        times.sort_by(f64::total_cmp);
        format!("p50 {:.1} µs, p95 {:.1} µs", times[times.len() / 2], times[times.len() * 95 / 100])
    };
    let timed = |n: usize, f: &dyn Fn()| {
        let one = |_| {
            let at = std::time::Instant::now();
            f();
            at.elapsed().as_secs_f64() * 1e6
        };
        spread((0..n).map(one).collect())
    };
    for full in [false, true] {
        if full {
            let add = |table: Table, n: usize, row: &dyn Fn(usize) -> Value| {
                x.w.app.store.write(|w| (0..n).try_for_each(|i| w.insert(table, fields(row(i))).map(|_| ()))).unwrap();
            };
            for n in 0..999 {
                let one = x.ai(&x.s.owner, &format!("App {n}"), "write");
                let waiting = |i: usize| {
                    json!({ "workspaceId": x.s.ws, "connectionId": one.grant, "ownerId": x.lead, "state": "waiting",
                            "group": "delete", "digest": i.to_string(), "expiresAt": 9e15 })
                };
                add(Table::RunRequests, 25, &waiting);
            }
            let line =
                |i: usize| json!({ "issueId": format!("other{}", i % 5000), "kind": "comment", "body": "Noted" });
            for _ in 0..9 {
                add(Table::IssueActivity, 20_000, &line);
            }
        }
        let rows: u64 = Table::ALL.into_iter().map(|t| x.count(t)).sum();
        println!("\n{} connections, {rows} rows", x.count(Table::McpGrants));
        let read = |f: &dyn Fn(&Read) -> AppResult<()>| x.w.app.store.read(|r| Ok(f(r))).unwrap().unwrap();
        let client = grant["clientId"].as_str().unwrap();
        let args = json!({ "id": key, "text": "Noted" });
        let gate = |r: &Read| {
            let operator = Some((mcp_oauth::client_label(r, client)?, "Rohan".to_owned()));
            Gate::of(&stored(&grant), "issue_comment", &args, operator, false).map(|_| ())
        };
        println!("  gate, a person's connection    {}", timed(5000, &|| read(&gate)));
        let settings = || drop(Gate::of(&stored(&grant), "issue_comment", &args, None, false).unwrap());
        println!("  gate, an agent's key, extra    {}", timed(5000, &settings));
        let key_read = |r: &Read| agent_api::key_by_hash(r, &x.hash).map(|_| ());
        println!("  the key read it already made   {}", timed(5000, &|| read(&key_read)));
        let me = json!({ "workspaceId": x.s.ws });
        println!("  Inbox count                    {}", timed(500, &|| drop(x.w.ui("inbox:badgeCounts", me.clone()))));
        let mut whole = vec![];
        // A fresh token, so the write limit is not what is measured.
        let token = format!("fresh-{full}");
        x.w.put(Table::McpTokens, json!({ "tokenHash": sha256(&token), "grantId": ai.grant, "kind": "access" }));
        let ai = Ai { grant: ai.grant.clone(), token };
        for n in 0..90 {
            let at = std::time::Instant::now();
            x.call(&ai, "issue_comment", json!({ "id": key, "text": format!("{full} {n}") })).await.unwrap();
            whole.push(at.elapsed().as_secs_f64() * 1e6);
        }
        println!("  issue_comment over MCP, whole  {}", spread(whole));
        let mut held = vec![];
        for n in 0..20 {
            let (_, key) = x.new_issue(&format!("Held {full} {n}"));
            let at = std::time::Instant::now();
            x.held(&ai, "delete_forever", delete(&key)).await;
            held.push(at.elapsed().as_secs_f64() * 1e6);
        }
        println!("  delete_forever, held and filed {}", spread(held));
        x.set(&ai.grant, "delete", "off");
        x.set(&ai.grant, "delete", "ask");
    }
}
