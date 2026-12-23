//! What `/api/rpc` answers for calls and arguments today's backend refuses, and how it reads
//! `paginationOpts`. Each expectation was checked against today's backend over HTTP on
//! 5 November 2026.

use krnl_store::test_support::{test_dir, TempDir};
use std::sync::Arc;

use krnl_api::rpc::{self, Identity};
use krnl_api::App;
use krnl_core::{new_id, Table};
use krnl_store::Store;
use serde_json::{json, Value};

fn server_error() -> Value {
    json!({ "status": "error", "errorMessage": "Server Error" })
}

fn bad_call() -> Value {
    json!({ "status": "error", "errorMessage": "Bad call" })
}

struct Local {
    app: Arc<App>,
    _dir: TempDir,
}

fn local() -> Local {
    let dir = test_dir("krnl-api-calls-");
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[9u8; 32]).unwrap();
    let me = Identity {
        token_identifier: "local|calls".into(),
        name: "Verify Owner".into(),
        email: "owner@example.com".into(),
    };
    Local { app: Arc::new(App::new(store, me, None)), _dir: dir }
}

impl Local {
    async fn raw(&self, call: Value) -> Value {
        rpc::handle(self.app.clone(), json!({ "calls": [call] })).await["results"][0].clone()
    }

    async fn call(&self, kind: &str, path: &str, args: Value) -> Value {
        self.raw(json!({ "kind": kind, "path": path, "args": args })).await
    }

    async fn ok(&self, kind: &str, path: &str, args: Value) -> Value {
        let r = self.call(kind, path, args).await;
        assert_eq!(r["status"], "success", "{path}: {r}");
        r["value"].clone()
    }

    /// Refused before the function runs: "Server Error", with no `errorData` and no `code`.
    async fn server_error(&self, kind: &str, path: &str, args: Value) {
        let r = self.call(kind, path, args.clone()).await;
        assert_eq!(r, server_error(), "{path} {args}");
    }

    /// Signed in, with a workspace, its Launch project and the project's channel.
    async fn launch(&self) -> (String, String, String) {
        self.ok("mutation", "users:ensure", json!({})).await;
        let ws = self.ok("mutation", "workspaces:create", json!({ "name": "Studio" })).await;
        let project = self.ok("mutation", "projects:create", json!({ "workspaceId": ws, "name": "Launch" })).await;
        let got = self.ok("query", "workspaces:get", json!({ "workspaceId": ws })).await;
        let channel =
            got["channels"].as_array().unwrap().iter().find(|c| c["projectId"] == project).unwrap()["_id"].clone();
        let s = |v: &Value| v.as_str().unwrap().to_owned();
        (s(&ws), s(&project), s(&channel))
    }
}

/// The first launch: the window can ask for these before `users:ensure` has made the account.
/// Today's backend answers no account with null and no workspaces with [] (KOB-236).
#[tokio::test(flavor = "multi_thread")]
async fn the_shell_asks_before_the_account_exists() {
    let l = local();
    assert_eq!(l.ok("query", "users:me", json!({})).await, Value::Null);
    assert_eq!(l.ok("query", "workspaces:mine", json!({})).await, json!([]));
    l.ok("mutation", "users:ensure", json!({})).await;
    assert_eq!(l.ok("query", "workspaces:mine", json!({})).await, json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn calls_of_the_wrong_shape_are_bad_calls() {
    let l = local();
    let (ws, ..) = l.launch().await;
    assert_eq!(l.raw(json!({ "kind": "other", "path": "users:me", "args": {} })).await, bad_call());
    assert_eq!(l.raw(json!({ "kind": "query", "path": 5, "args": {} })).await, bad_call());
    assert_eq!(l.raw(json!("users:me")).await, bad_call());
    // A function that does not exist, or not of that kind, is named back.
    let missing = json!({ "status": "error", "errorMessage": "Could not find public function for 'users:me'" });
    assert_eq!(l.raw(json!({ "kind": "mutation", "path": "users:me", "args": {} })).await, missing);
    assert_eq!(l.raw(json!({ "kind": "action", "path": "users:me", "args": {} })).await, missing);
    // `opId` is for mutations only, and must look like one.
    let visit = |op: Value| json!({ "kind": "mutation", "path": "workspaces:visit", "args": { "workspaceId": ws }, "opId": op });
    assert_eq!(
        l.raw(json!({ "kind": "query", "path": "users:me", "args": {}, "opId": "0123456789abcdef" })).await,
        bad_call()
    );
    for bad in [json!("short"), json!("has a space in it, so no"), json!(null), json!(7), json!("x".repeat(65))] {
        assert_eq!(l.raw(visit(bad.clone())).await, bad_call(), "{bad}");
    }
    assert_eq!(l.raw(visit(json!("3b0f6c3e-0f1a-4d7e-9b2a-6f1c2d3e4f5a"))).await["status"], "success");
    // Missing arguments are no arguments.
    assert_eq!(l.raw(json!({ "kind": "query", "path": "users:me" })).await["status"], "success");
}

// TS: hub/convex/databases.ts:591 and hub/server/engine/runtime.ts:1162-1189.
#[tokio::test(flavor = "multi_thread")]
async fn rows_add_receipts_replay_the_cleaned_batch_id() {
    let l = local();
    let (ws, ..) = l.launch().await;
    let db = l.ok("mutation", "databases:create", json!({"workspaceId": ws, "name": "Receipts"})).await;
    let op_id = "rows-add-receipt-01";
    let call = json!({
        "kind": "mutation",
        "path": "databases:rowsAdd",
        "args": {"databaseId": db, "rows": [{"title": "One row"}], "batchId": "batch\0id"},
        "opId": op_id
    });
    // How far the core has read is newer in a replay. All else is the same answer.
    let ask = async || {
        let mut answer = l.raw(call.clone()).await;
        assert!(answer.as_object_mut().unwrap().remove("at").is_some(), "{answer}");
        answer
    };
    let first = ask().await;
    assert_eq!(first["status"], "success", "{first}");
    assert_eq!(first["value"]["batchId"], "batch\0id");
    let mut expected = first.clone();
    expected["value"]["batchId"] = json!("batchid");
    let stored: Value = l
        .app
        .store
        .read(|r| {
            let text: String =
                r.conn().query_row("select result from receipts where op_id = ?1", [op_id], |row| row.get(0))?;
            Ok(serde_json::from_str(&text)?)
        })
        .unwrap();
    assert_eq!(stored, expected["value"]);
    assert_eq!(ask().await, expected);

    l.app
        .store
        .write(|w| {
            // Model an outstanding receipt written by a version that kept the raw answer.
            w.conn()
                .execute("update receipts set result = ?2 where op_id = ?1", [op_id, &first["value"].to_string()])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(ask().await, expected);
}

/// The four kinds of argument failure, and arguments that are not an object, on the shell's
/// functions: each a "Server Error" with no `errorData`.
#[tokio::test(flavor = "multi_thread")]
async fn the_shells_arguments_are_checked_as_the_validators_check_them() {
    let l = local();
    let (ws, project, channel) = l.launch().await;
    // An id of another table.
    l.server_error("query", "workspaces:get", json!({ "workspaceId": project })).await;
    l.server_error("mutation", "workspaces:visit", json!({ "workspaceId": channel })).await;
    l.server_error("query", "members:mentionable", json!({ "workspaceId": project })).await;
    l.server_error("query", "inbox:unreadCount", json!({ "workspaceId": "nope" })).await;
    l.server_error("query", "issueViews:list", json!({ "projectId": ws })).await;
    l.server_error("query", "runLimits:availability", json!({ "workspaceId": project })).await;
    l.server_error("mutation", "projects:create", json!({ "workspaceId": project, "name": "x" })).await;
    l.server_error("mutation", "channels:create", json!({ "workspaceId": ws, "projectId": ws, "name": "x" })).await;
    l.server_error("mutation", "channels:create", json!({ "workspaceId": ws, "folderId": project, "name": "x" })).await;
    // A field the validator does not name.
    l.server_error("query", "users:me", json!({ "x": 1 })).await;
    l.server_error("query", "workspaces:mine", json!({ "x": 1 })).await;
    l.server_error("query", "workspaces:get", json!({ "workspaceId": ws, "x": 1 })).await;
    l.server_error("query", "inbox:snoozed", json!({ "workspaceId": ws, "done": true })).await;
    l.server_error("query", "presence:room", json!({ "roomId": ws, "x": 1 })).await;
    l.server_error("mutation", "workspaces:create", json!({ "name": "x", "color": "#000" })).await;
    l.server_error("mutation", "users:ensure", json!({ "picture": "https://example.com/a.png" })).await;
    // Null where the validator takes a value or nothing.
    l.server_error("mutation", "users:ensure", json!({ "name": null })).await;
    l.server_error("mutation", "projects:create", json!({ "workspaceId": ws, "name": "x", "color": null })).await;
    l.server_error("mutation", "channels:create", json!({ "workspaceId": ws, "name": "x", "topic": null })).await;
    l.server_error("query", "inbox:list", json!({ "workspaceId": ws, "done": null })).await;
    l.server_error("query", "runLimits:availability", json!({ "workspaceId": ws, "refreshAt": null })).await;
    // Arguments that are not an object.
    l.server_error("query", "users:me", json!([])).await;
    l.server_error("query", "users:me", json!(null)).await;
    l.server_error("query", "messages:channel", json!([channel])).await;
    l.server_error("query", "workspaces:get", json!([ws])).await;

    // What the validators do take.
    assert_eq!(l.ok("query", "inbox:list", json!({ "workspaceId": ws, "done": true })).await, json!([]));
    assert_eq!(l.ok("query", "runLimits:availability", json!({ "workspaceId": ws, "refreshAt": 5 })).await, json!([]));
    assert_eq!(l.ok("query", "issueViews:list", json!({ "projectId": project })).await, json!([]));
    assert_eq!(l.ok("query", "issueViews:list", json!({ "projectId": new_id(Table::Projects) })).await, json!([]));
    // presence:room takes any string and refuses a room itself, as the app talking.
    let room = l.call("query", "presence:room", json!({ "roomId": project })).await;
    assert_eq!(
        room,
        json!({ "status": "error", "errorMessage": r#"{"code":"bad_request","message":"Unknown room"}"#, "errorData": { "code": "bad_request", "message": "Unknown room" } })
    );
}

/// A link to an issue that is gone, and one that is not an issue id at all, answered as today's backend answers them
/// (hub/server/engine/runtime.ts checks `v.id('issues')` by the id's table number before the function runs). A gone
/// issue is null and an empty page, which the issue page shows as not found. Text that is not an id of the table is
/// refused with a plain "Server Error", so the issue page checks the id itself and never asks (hub/src/lib/ids.ts).
#[tokio::test(flavor = "multi_thread")]
async fn a_broken_issue_link_is_not_found_or_refused_as_the_engine_refuses_it() {
    let l = local();
    let (_, project, _) = l.launch().await;
    let page = |id: &str| json!({ "issueId": id, "paginationOpts": { "cursor": null, "numItems": 50 } });

    let gone = new_id(Table::Issues);
    assert_eq!(l.ok("query", "issues:get", json!({ "issueId": gone })).await, Value::Null);
    let activity = l.ok("query", "issues:activity", page(&gone)).await;
    assert_eq!(activity["page"], json!([]));
    assert_eq!(activity["isDone"], json!(true));

    // The visual audit's link: 33 characters, so no table's id. Then a cut-off id, and an id of another table.
    let made = l.ok("mutation", "issues:create", json!({ "projectId": project, "title": "Real" })).await;
    let real = made["id"].as_str().unwrap().to_owned();
    for id in ["k17000000000000000000000000000000", &real[..31], "not-an-id", &project] {
        l.server_error("query", "issues:get", json!({ "issueId": id })).await;
        l.server_error("query", "issues:activity", page(id)).await;
    }
}

/// `databases:update` takes a name, an icon and a description; properties are set with `databases:properties`. A
/// properties list sent to `databases:update` is a field its validator does not name, refused as today's backend
/// refuses it, and nothing changes. The visual audit's seed script made this call.
#[tokio::test(flavor = "multi_thread")]
async fn database_properties_go_through_their_own_call() {
    let l = local();
    let (ws, _, _) = l.launch().await;
    let db = l.ok("mutation", "databases:create", json!({ "workspaceId": ws, "name": "Pages" })).await;
    let properties = json!([
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "owner", "name": "Owner", "type": "text" },
        { "id": "words", "name": "Words", "type": "number" },
    ]);
    let before = l.ok("query", "databases:get", json!({ "databaseId": db })).await;
    l.server_error("mutation", "databases:update", json!({ "databaseId": db, "properties": properties })).await;
    l.server_error(
        "mutation",
        "databases:update",
        json!({ "databaseId": db, "name": "Renamed", "properties": properties }),
    )
    .await;
    assert_eq!(l.ok("query", "databases:get", json!({ "databaseId": db })).await, before);

    l.ok("mutation", "databases:properties", json!({ "databaseId": db, "properties": properties })).await;
    let after = l.ok("query", "databases:get", json!({ "databaseId": db })).await;
    let names: Vec<&str> =
        after["database"]["properties"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["Name", "Owner", "Words"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn pagination_options_are_read_as_the_engine_reads_them() {
    let l = local();
    let (_, project, channel) = l.launch().await;
    for i in 0..4 {
        l.ok("mutation", "messages:send", json!({ "body": format!("m{i}"), "channelId": channel })).await;
    }
    let issue =
        l.ok("mutation", "issues:create", json!({ "projectId": project, "title": "Paged" })).await["id"].clone();
    let list = |opts: Value| json!({ "channelId": channel, "paginationOpts": opts });
    let bodies = |v: &Value| {
        v["page"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["message"]["body"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };

    // `cursor` must be given, if only as null, and nothing the validator does not name.
    l.server_error("query", "messages:list", list(json!({ "numItems": 2 }))).await;
    l.server_error("query", "messages:list", list(json!({ "cursor": null }))).await;
    l.server_error("query", "messages:list", list(json!({ "cursor": null, "numItems": 2, "foo": 1 }))).await;
    l.server_error("query", "messages:list", json!({ "channelId": channel })).await;
    l.server_error("query", "issues:activity", json!({ "issueId": issue, "paginationOpts": { "numItems": 2 } })).await;
    // A cursor the engine cannot read fails the query rather than starting from the top.
    l.server_error("query", "messages:list", list(json!({ "cursor": "garbage", "numItems": 2 }))).await;
    l.server_error("query", "messages:list", list(json!({ "cursor": "123", "numItems": 2 }))).await;
    l.server_error("query", "messages:list", list(json!({ "cursor": null, "endCursor": "garbage", "numItems": 2 })))
        .await;
    l.server_error(
        "query",
        "issues:activity",
        json!({ "issueId": issue, "paginationOpts": { "cursor": "garbage", "numItems": 2 } }),
    )
    .await;
    // `paginate` refuses a negative size.
    l.server_error("query", "messages:list", list(json!({ "cursor": null, "numItems": -1 }))).await;

    // An empty cursor is the top, and the options the validator names are taken.
    let top = l.ok("query", "messages:list", list(json!({ "cursor": "", "numItems": 2 }))).await;
    assert_eq!(bodies(&top), ["m3", "m2"]);
    let named = l.ok("query", "messages:list", list(json!({ "cursor": null, "endCursor": null, "numItems": 2, "id": 3, "maximumRowsRead": 10, "maximumBytesRead": 10 }))).await;
    assert_eq!(bodies(&named), ["m3", "m2"]);
    // The page ends once it holds `numItems` rows: 0 takes one row, 1.5 takes two.
    assert_eq!(bodies(&l.ok("query", "messages:list", list(json!({ "cursor": null, "numItems": 0 }))).await), ["m3"]);
    let half = l.ok("query", "messages:list", list(json!({ "cursor": null, "numItems": 1.5 }))).await;
    assert_eq!(bodies(&half), ["m3", "m2"]);
    assert_eq!(half["isDone"], false);
    // A real cursor still reads, and "_end_cursor" as the end means no end.
    let next = l
        .ok(
            "query",
            "messages:list",
            list(json!({ "cursor": half["continueCursor"], "endCursor": "_end_cursor", "numItems": 5 })),
        )
        .await;
    assert_eq!(bodies(&next), ["m1", "m0"]);
    assert_eq!(next["isDone"], true);
}

// TS: boards.ts:236-260 raw JSONB NUL or split-surrogate refusal maps to the generic RPC error.
#[tokio::test(flavor = "multi_thread")]
async fn board_nul_hid_rpc_refusal_is_generic_and_rolls_back_the_batch() {
    let l = local();
    let (ws, ..) = l.launch().await;
    let board = l.ok("mutation", "boards:create", json!({"workspaceId":ws,"name":"RPC rollback"})).await;
    let op = |hid: &str| json!({"hid":hid,"label":"step","op":"{\"type\":\"noop\"}","inv":"{\"type\":\"noop\"}"});
    let before = l.app.store.read(|r| r.get(Table::Boards, board.as_str().unwrap())).unwrap();
    // RPC records its generic error separately in clientErrors after the mutation rolls back.
    let mutation_log = || {
        l.app
            .store
            .ops_since(0, 10000)
            .unwrap()
            .0
            .into_iter()
            .filter(|op| op.table != Table::ClientErrors.number())
            .collect::<Vec<_>>()
    };
    let log = mutation_log();
    let split = format!("{}😀", "p".repeat(79));
    let mut bad_label = op("new-label");
    bad_label["label"] = json!(split);
    for batch in [
        vec![op("h\u{0}id"), op("h\u{0}id")],
        vec![op("h\u{0}id")],
        vec![op("staged"), op("h\u{0}id")],
        vec![op(&split)],
        vec![op("staged"), op(&split)],
        vec![bad_label.clone()],
        vec![op("staged"), bad_label],
    ] {
        assert_eq!(l.call("mutation", "boards:appendOps", json!({"boardId":board,"ops":batch})).await, server_error());
        assert_eq!(l.ok("query", "boards:ops", json!({"boardId":board,"after":0})).await, json!([]));
        assert_eq!(l.app.store.read(|r| r.get(Table::Boards, board.as_str().unwrap())).unwrap(), before);
        assert_eq!(mutation_log(), log);
    }
}
