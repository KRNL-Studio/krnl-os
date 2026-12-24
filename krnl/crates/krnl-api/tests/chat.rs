//! Chat through `/api/rpc`, called the way the UI calls it, checked against the shapes today's
//! backend gave in the captured traffic (messages:channel, list, thread and deliver).

use krnl_store::test_support::{test_dir, TempDir};
use std::sync::Arc;

use krnl_api::{App, Identity};
use krnl_core::{new_id, Table};
use krnl_store::Store;
use serde_json::{json, Value};

/// The fields each answer had in the capture, sorted.
const CHANNEL_ANSWER: &[&str] = &["canPost", "channel"];
const PAGE: &[&str] = &["continueCursor", "isDone", "page", "pageStatus", "splitCursor"];
const ITEM: &[&str] = &["author", "message", "names"];
const AUTHOR: &[&str] = &["_id", "kind", "name"];
const MESSAGE: &[&str] = &["_creationTime", "_id", "authorId", "body", "channelId", "kind", "mentions", "workspaceId"];
const ROOT_WITH_REPLY: &[&str] = &[
    "_creationTime",
    "_id",
    "authorId",
    "body",
    "channelId",
    "kind",
    "lastReplyAt",
    "mentions",
    "replyCount",
    "voices",
    "workspaceId",
];
const REPLY: &[&str] =
    &["_creationTime", "_id", "authorId", "body", "channelId", "kind", "mentions", "parentId", "workspaceId"];
const THREAD: &[&str] = &["hasEarlier", "replies", "root"];
const DELIVERED: &[&str] = &["id", "nobodyTold", "notTold"];

fn open(name: &str) -> (TempDir, Arc<App>) {
    let dir = test_dir(&format!("krnl-chat-test-{name}-"));
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[5u8; 32]).unwrap();
    let me = Identity {
        token_identifier: "local|owner".into(),
        name: "Verify Owner".into(),
        email: "owner@example.com".into(),
    };
    (dir, Arc::new(App::new(store, me, None)))
}

async fn call(app: &Arc<App>, kind: &str, path: &str, args: Value) -> Value {
    let out =
        krnl_api::rpc::handle(app.clone(), json!({ "calls": [{ "kind": kind, "path": path, "args": args }] })).await;
    out["results"][0].clone()
}

async fn query(app: &Arc<App>, path: &str, args: Value) -> Value {
    let r = call(app, "query", path, args).await;
    assert_eq!(r["status"], "success", "{path}: {r}");
    r["value"].clone()
}

async fn mutation(app: &Arc<App>, path: &str, args: Value) -> Value {
    let r = call(app, "mutation", path, args).await;
    assert_eq!(r["status"], "success", "{path}: {r}");
    r["value"].clone()
}

/// A refusal's `{code, message}`.
async fn refused(app: &Arc<App>, path: &str, args: Value) -> Value {
    let r = call(app, "mutation", path, args).await;
    assert_eq!(r["status"], "error", "{path}: {r}");
    r["errorData"].clone()
}

/// A call refused before it ran: an argument its validator does not take.
async fn server_error(app: &Arc<App>, kind: &str, path: &str, args: Value) {
    let r = call(app, kind, path, args).await;
    assert_eq!(r, json!({ "status": "error", "errorMessage": "Server Error" }), "{path}");
}

fn doc(v: Value) -> krnl_store::Doc {
    v.as_object().unwrap().clone()
}

/// Whether any of a result's deps or writes names `table`.
fn names_table(deps: &Value, table: &str) -> bool {
    deps.as_array().unwrap().iter().any(|d| d["tables"].as_array().unwrap().iter().any(|t| t == table))
}

fn keys(v: &Value) -> Vec<&str> {
    let mut k: Vec<&str> =
        v.as_object().unwrap_or_else(|| panic!("not an object: {v}")).keys().map(String::as_str).collect();
    k.sort();
    k
}

fn bodies(page: &Value) -> Vec<&str> {
    page.as_array().unwrap().iter().map(|i| i["message"]["body"].as_str().unwrap()).collect()
}

struct World {
    app: Arc<App>,
    ws: String,
    me: String,
    channel: String,
    _dir: TempDir,
}

/// As the UI starts: the person, their workspace, a project and its channel.
async fn world(name: &str) -> World {
    let (dir, app) = open(name);
    mutation(&app, "users:ensure", json!({})).await;
    let ws = mutation(&app, "workspaces:create", json!({ "name": "Verify" })).await;
    let project = mutation(&app, "projects:create", json!({ "workspaceId": ws, "name": "Launch" })).await;
    let got = query(&app, "workspaces:get", json!({ "workspaceId": ws })).await;
    let channel =
        got["channels"].as_array().unwrap().iter().find(|c| c["projectId"] == project).unwrap()["_id"].clone();
    World {
        ws: ws.as_str().unwrap().into(),
        me: got["me"]["_id"].as_str().unwrap().into(),
        channel: channel.as_str().unwrap().into(),
        app,
        _dir: dir,
    }
}

fn list_args(channel: &str, opts: Value) -> Value {
    json!({ "channelId": channel, "paginationOpts": opts })
}

#[tokio::test(flavor = "multi_thread")]
async fn posting_and_reading_match_todays_shapes() {
    let World { _dir, app, ws, me, channel } = world("shapes").await;
    assert!(app.store.path().is_file());

    let before = query(&app, "messages:channel", json!({ "channelId": channel })).await;
    assert_eq!(keys(&before), CHANNEL_ANSWER);
    assert_eq!(before["canPost"], true);
    assert_eq!(keys(&before["channel"]), ["_creationTime", "_id", "name", "projectId", "topic", "workspaceId"]);

    let empty = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(
        empty,
        json!({ "continueCursor": "_end_cursor", "isDone": true, "page": [], "pageStatus": null, "splitCursor": null })
    );

    // c-send
    let sent = mutation(
        &app,
        "messages:deliver",
        json!({ "body": "hello from capture", "channelId": channel, "needsReply": false }),
    )
    .await;
    assert_eq!(keys(&sent), DELIVERED);
    assert_eq!(sent["nobodyTold"], false);
    assert_eq!(sent["notTold"], json!([]));
    let root = sent["id"].as_str().unwrap().to_owned();

    // The first post marks the channel active, in whole milliseconds as Date.now() gives them.
    let after = query(&app, "messages:channel", json!({ "channelId": channel })).await;
    let active = after["channel"]["lastMessageAt"].as_i64().expect("lastMessageAt is a whole number");

    let page = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(keys(&page), PAGE);
    assert_eq!(page["isDone"], true);
    assert_eq!(page["continueCursor"], "_end_cursor");
    let item = &page["page"][0];
    assert_eq!(keys(item), ITEM);
    assert_eq!(item["author"], json!({ "_id": me, "kind": "human", "name": "Verify Owner" }));
    assert_eq!(keys(&item["author"]), AUTHOR);
    assert_eq!(keys(&item["message"]), MESSAGE);
    assert_eq!(item["message"]["_id"], root.as_str());
    assert_eq!(item["message"]["authorId"], me.as_str());
    assert_eq!(item["message"]["body"], "hello from capture");
    assert_eq!(item["message"]["channelId"], channel.as_str());
    assert_eq!(item["message"]["kind"], "note");
    assert_eq!(item["message"]["mentions"], json!([]));
    assert_eq!(item["message"]["workspaceId"], ws.as_str());
    assert_eq!(item["names"], json!({}));

    // c-thread-open
    let thread = query(&app, "messages:thread", json!({ "limit": 200, "rootId": root })).await;
    assert_eq!(keys(&thread), THREAD);
    assert_eq!(thread["hasEarlier"], false);
    assert_eq!(thread["replies"], json!([]));
    assert_eq!(&thread["root"], item);

    // c-thread-reply
    let reply = mutation(
        &app,
        "messages:deliver",
        json!({ "body": "thread reply from capture", "channelId": channel, "parentId": root }),
    )
    .await;
    assert_eq!(keys(&reply), DELIVERED);
    assert_eq!(reply["nobodyTold"], false);
    let thread = query(&app, "messages:thread", json!({ "limit": 200, "rootId": root })).await;
    assert_eq!(thread["hasEarlier"], false);
    let replies = thread["replies"].as_array().unwrap();
    assert_eq!(replies.len(), 1);
    assert_eq!(keys(&replies[0]), ITEM);
    assert_eq!(keys(&replies[0]["message"]), REPLY);
    assert_eq!(replies[0]["message"]["parentId"], root.as_str());
    assert_eq!(replies[0]["message"]["_id"], reply["id"]);
    let root_now = &thread["root"]["message"];
    assert_eq!(keys(root_now), ROOT_WITH_REPLY);
    assert_eq!(root_now["replyCount"], 1);
    assert_eq!(root_now["voices"], json!([me]));
    assert!(root_now["lastReplyAt"].is_i64(), "{root_now}");

    // Replies stay in the thread; the list shows the root with its count.
    let page = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(bodies(&page["page"]), ["hello from capture"]);
    assert_eq!(&page["page"][0]["message"], root_now);

    // Within a minute of the last touch the channel row is left alone, so open views are not woken.
    let again = query(&app, "messages:channel", json!({ "channelId": channel })).await;
    assert_eq!(again["channel"]["lastMessageAt"].as_i64(), Some(active));

    // `send` answers with the id alone.
    let id = mutation(&app, "messages:send", json!({ "body": "seeded", "channelId": channel })).await;
    assert!(id.as_str().is_some_and(|s| s.len() == 32), "{id}");
}

#[tokio::test(flavor = "multi_thread")]
async fn pages_run_newest_first_and_threads_show_the_newest_replies() {
    let World { _dir, app, channel, me, .. } = world("pages").await;
    let mut ids = Vec::new();
    for i in 0..5 {
        ids.push(mutation(&app, "messages:send", json!({ "body": format!("m{i}"), "channelId": channel })).await);
    }

    let p1 = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 2 }))).await;
    assert_eq!(bodies(&p1["page"]), ["m4", "m3"]);
    assert_eq!(p1["isDone"], false);
    let c1 = p1["continueCursor"].as_str().unwrap().to_owned();
    let p2 = query(&app, "messages:list", list_args(&channel, json!({ "cursor": c1, "numItems": 2 }))).await;
    assert_eq!(bodies(&p2["page"]), ["m2", "m1"]);
    let c2 = p2["continueCursor"].as_str().unwrap().to_owned();
    let p3 = query(&app, "messages:list", list_args(&channel, json!({ "cursor": c2, "numItems": 2 }))).await;
    assert_eq!(bodies(&p3["page"]), ["m0"]);
    assert_eq!(p3["isDone"], true);
    assert_eq!(p3["continueCursor"], "_end_cursor");

    // After loadMore the first page is bounded by its end cursor: a new message joins it, and the
    // second page neither overlaps nor leaves a gap.
    mutation(&app, "messages:send", json!({ "body": "m5", "channelId": channel })).await;
    let held =
        query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 2, "endCursor": c1 })))
            .await;
    assert_eq!(bodies(&held["page"]), ["m5", "m4", "m3"]);
    assert_eq!(held["continueCursor"], c1.as_str());

    // A thread shows its newest replies, oldest first, and says when earlier ones exist.
    let root = ids[0].as_str().unwrap();
    let mut replies = Vec::new();
    for i in 0..3 {
        replies.push(
            mutation(&app, "messages:send", json!({ "body": format!("r{i}"), "channelId": channel, "parentId": root }))
                .await,
        );
    }
    let two = query(&app, "messages:thread", json!({ "limit": 2, "rootId": root })).await;
    assert_eq!(two["hasEarlier"], true);
    assert_eq!(bodies(&two["replies"]), ["r1", "r2"]);
    let all = query(&app, "messages:thread", json!({ "rootId": root })).await;
    assert_eq!(all["hasEarlier"], false);
    assert_eq!(bodies(&all["replies"]), ["r0", "r1", "r2"]);

    // Threads are one level deep: a reply to a reply goes to the root.
    let deep =
        mutation(&app, "messages:send", json!({ "body": "r3", "channelId": channel, "parentId": replies[0] })).await;
    let all = query(&app, "messages:thread", json!({ "rootId": root })).await;
    assert_eq!(all["replies"][3]["message"]["_id"], deep);
    assert_eq!(all["replies"][3]["message"]["parentId"], root);
    assert_eq!(all["root"]["message"]["replyCount"], 4);
    assert_eq!(all["root"]["message"]["voices"], json!([me]));
}

#[tokio::test(flavor = "multi_thread")]
async fn mentions_questions_and_refusals() {
    let World { _dir, app, ws, me, channel } = world("rules").await;

    // A mention of oneself is kept and named; one from another workspace, or of no one, is ignored.
    let elsewhere = mutation(&app, "workspaces:create", json!({ "name": "Elsewhere" })).await;
    let there = query(&app, "workspaces:get", json!({ "workspaceId": elsewhere })).await["me"]["_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let nobody = new_id(Table::Members);
    let body = format!("<@{me}> look, <@{there}> and <@{nobody}>");
    let sent = mutation(&app, "messages:deliver", json!({ "body": body, "channelId": channel })).await;
    assert_eq!(sent["notTold"], json!([]));
    let thread = query(&app, "messages:thread", json!({ "rootId": sent["id"] })).await;
    assert_eq!(thread["root"]["message"]["mentions"], json!([me]));
    assert_eq!(thread["root"]["names"], json!({ me.clone(): "Verify Owner" }));

    // A question nobody else can hear says so, on the answer and on the message.
    let asked = mutation(
        &app,
        "messages:deliver",
        json!({ "body": "Anyone?", "channelId": channel, "needsReply": true, "kind": "question" }),
    )
    .await;
    assert_eq!(asked["nobodyTold"], true);
    let thread = query(&app, "messages:thread", json!({ "rootId": asked["id"] })).await;
    assert_eq!(thread["root"]["message"]["needsReply"], true);
    assert_eq!(thread["root"]["message"]["noOneAsked"], true);
    assert_eq!(thread["root"]["message"]["kind"], "question");
    let in_thread = mutation(
        &app,
        "messages:deliver",
        json!({ "body": "Still nobody?", "channelId": channel, "needsReply": true, "parentId": asked["id"] }),
    )
    .await;
    assert_eq!(in_thread["nobodyTold"], true);

    // A system message from the app is posted as a note, and the body is trimmed.
    let sys =
        mutation(&app, "messages:send", json!({ "body": "  hi \n", "channelId": channel, "kind": "system" })).await;
    let thread = query(&app, "messages:thread", json!({ "rootId": sys })).await;
    assert_eq!(thread["root"]["message"]["kind"], "note");
    assert_eq!(thread["root"]["message"]["body"], "hi");

    // Refusals, with today's codes and messages.
    let say = refused(&app, "messages:deliver", json!({ "body": "   ", "channelId": channel })).await;
    assert_eq!(say, json!({ "code": "bad_request", "message": "Say something first" }));
    let long = refused(&app, "messages:deliver", json!({ "body": "a".repeat(20_001), "channelId": channel })).await;
    assert_eq!(long, json!({ "code": "bad_request", "message": "That message is too long" }));
    let general = query(&app, "workspaces:get", json!({ "workspaceId": ws })).await["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c.get("projectId").is_none())
        .unwrap()["_id"]
        .clone();
    let other_root = mutation(&app, "messages:send", json!({ "body": "over here", "channelId": general })).await;
    let wrong =
        refused(&app, "messages:deliver", json!({ "body": "hi", "channelId": channel, "parentId": other_root })).await;
    assert_eq!(wrong, json!({ "code": "not_found", "message": "No such thread" }));
    let gone = refused(&app, "messages:deliver", json!({ "body": "hi", "channelId": new_id(Table::Channels) })).await;
    assert_eq!(gone, json!({ "code": "not_found", "message": "No such channel" }));
    let bad = call(&app, "mutation", "messages:deliver", json!({ "body": "hi", "channelId": "nope" })).await;
    assert_eq!(bad, json!({ "status": "error", "errorMessage": "Server Error" }));

    // An archived channel can be read but not posted in.
    let archived = json!({ "archivedAt": 1_793_892_400_000i64 }).as_object().unwrap().clone();
    app.store.write(|w| w.patch(Table::Channels, &channel, archived)).unwrap();
    let shown = query(&app, "messages:channel", json!({ "channelId": channel })).await;
    assert_eq!(shown["canPost"], false);
    let closed = refused(&app, "messages:deliver", json!({ "body": "hi", "channelId": channel })).await;
    assert_eq!(
        closed,
        json!({ "code": "bad_request", "message": "#general is archived. An owner or admin can restore it." })
    );

    // A channel the caller cannot read: today's own empty answers.
    let unknown = new_id(Table::Channels);
    assert_eq!(query(&app, "messages:channel", json!({ "channelId": unknown })).await, Value::Null);
    let none = query(&app, "messages:list", list_args(&unknown, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(none, json!({ "continueCursor": "", "isDone": true, "page": [] }));
    assert_eq!(query(&app, "messages:thread", json!({ "rootId": new_id(Table::Messages) })).await, Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn pages_follow_the_engines_cursor_rules() {
    let World { _dir, app, channel, .. } = world("cursors").await;
    for i in 0..4 {
        mutation(&app, "messages:send", json!({ "body": format!("m{i}"), "channelId": channel })).await;
    }

    // The end cursor is an empty, finished page.
    let end =
        query(&app, "messages:list", list_args(&channel, json!({ "cursor": "_end_cursor", "numItems": 40 }))).await;
    assert_eq!(
        end,
        json!({ "continueCursor": "_end_cursor", "isDone": true, "page": [], "pageStatus": null, "splitCursor": null })
    );

    // Exactly a page's worth left is done: nothing follows the last row.
    let all = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 4 }))).await;
    assert_eq!(bodies(&all["page"]), ["m3", "m2", "m1", "m0"]);
    assert_eq!(all["isDone"], true);
    assert_eq!(all["continueCursor"], "_end_cursor");

    // Three pages loaded one after another, each pinned to its end once the next is asked for.
    let p1 = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 1 }))).await;
    let c1 = p1["continueCursor"].as_str().unwrap().to_owned();
    let p2 = query(&app, "messages:list", list_args(&channel, json!({ "cursor": c1, "numItems": 1 }))).await;
    assert_eq!(bodies(&p2["page"]), ["m2"]);
    let c2 = p2["continueCursor"].as_str().unwrap().to_owned();
    // A middle page bounded at both ends keeps exactly its rows, whatever numItems says.
    let pinned =
        query(&app, "messages:list", list_args(&channel, json!({ "cursor": c1, "endCursor": c2, "numItems": 1 })))
            .await;
    assert_eq!(bodies(&pinned["page"]), ["m2"]);
    assert_eq!(pinned["isDone"], false);
    assert_eq!(pinned["continueCursor"], c2.as_str());
    let p3 = query(&app, "messages:list", list_args(&channel, json!({ "cursor": c2, "numItems": 5 }))).await;
    assert_eq!(bodies(&p3["page"]), ["m1", "m0"]);
    assert_eq!(p3["isDone"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_channel_whose_project_is_being_deleted_is_closed() {
    let World { _dir, app, ws, channel, .. } = world("closing").await;
    let root = mutation(&app, "messages:send", json!({ "body": "before", "channelId": channel })).await;

    // The channel's project is read, so a change to it re-runs the channel's queries.
    let seen = call(&app, "query", "messages:channel", json!({ "channelId": channel })).await;
    assert!(names_table(&seen["deps"], "projects"), "{seen}");
    let project = seen["value"]["channel"]["projectId"].as_str().unwrap().to_owned();

    // liveProject: nothing in a project being deleted is read or added to.
    app.store
        .write(|w| w.patch(Table::Projects, &project, doc(json!({ "deletingAt": 1_793_892_400_000i64 }))))
        .unwrap();
    assert_eq!(query(&app, "messages:channel", json!({ "channelId": channel })).await, Value::Null);
    let none = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(none, json!({ "continueCursor": "", "isDone": true, "page": [] }));
    assert_eq!(query(&app, "messages:thread", json!({ "rootId": root })).await, Value::Null);
    let shut = refused(&app, "messages:deliver", json!({ "body": "after", "channelId": channel })).await;
    assert_eq!(shut, json!({ "code": "forbidden", "message": "You need comment access to chat here" }));

    // The workspace's own channel is not in a project and stays open.
    let general = query(&app, "workspaces:get", json!({ "workspaceId": ws })).await["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c.get("projectId").is_none())
        .unwrap()["_id"]
        .clone();
    let ok = mutation(&app, "messages:deliver", json!({ "body": "still here", "channelId": general })).await;
    assert_eq!(keys(&ok), DELIVERED);
}

#[tokio::test(flavor = "multi_thread")]
async fn authors_and_mentions_as_todays_backend_gives_them() {
    let World { _dir, app, ws, me, channel } = world("authors").await;
    let got = query(&app, "workspaces:get", json!({ "workspaceId": ws })).await;
    let user = got["me"]["userId"].as_str().unwrap().to_owned();

    // authorOf: a person's picture comes with them.
    app.store
        .write(|w| w.patch(Table::Users, &user, doc(json!({ "avatarUrl": "https://example.com/me.png" }))))
        .unwrap();
    mutation(&app, "messages:send", json!({ "body": "with a face", "channelId": channel })).await;
    let page = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(
        page["page"][0]["author"],
        json!({ "_id": me, "avatarUrl": "https://example.com/me.png", "kind": "human", "name": "Verify Owner" })
    );

    // A member gone from the database keeps their id and reads as Someone.
    let gone = new_id(Table::Members);
    let old = doc(
        json!({ "workspaceId": ws, "channelId": channel, "authorId": gone, "body": "from long ago", "kind": "note", "mentions": [] }),
    );
    app.store.write(|w| w.insert(Table::Messages, old)).unwrap();
    let page = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(page["page"][0]["message"]["body"], "from long ago");
    assert_eq!(page["page"][0]["author"], json!({ "_id": gone, "kind": "human", "name": "Someone" }));

    // A removed member is not mentioned at all; an archived agent keeps its mention and is told nothing.
    let (agent, left) = app
        .store
        .write(|w| {
            let agent = w.insert(Table::Members, doc(json!({ "workspaceId": ws, "kind": "agent", "name": "claude-code@rog", "role": "member", "archivedAt": 1_793_892_400_000i64 })))?;
            let left = w.insert(Table::Members, doc(json!({ "workspaceId": ws, "kind": "human", "name": "Former", "role": "member", "removed": true })))?;
            Ok((agent, left))
        })
        .unwrap();
    let asked = mutation(
        &app,
        "messages:deliver",
        json!({ "body": format!("<@{agent}> <@{left}> anyone?"), "channelId": channel, "needsReply": true }),
    )
    .await;
    assert_eq!(asked["notTold"], json!([]));
    assert_eq!(asked["nobodyTold"], true);
    let thread = query(&app, "messages:thread", json!({ "rootId": asked["id"] })).await;
    assert_eq!(thread["root"]["message"]["mentions"], json!([agent]));
    assert_eq!(thread["root"]["names"], json!({ agent.clone(): "claude-code@rog" }));
    assert_eq!(thread["root"]["message"]["noOneAsked"], true);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_from_before_voices_were_kept() {
    let World { _dir, app, ws, me, channel } = world("voices").await;
    // A root and replies written before roots kept their voices and count.
    let (first, second) = (new_id(Table::Members), new_id(Table::Members));
    let root = app
        .store
        .write(|w| {
            let root = w.insert(Table::Messages, doc(json!({ "workspaceId": ws, "channelId": channel, "authorId": first, "body": "old root", "kind": "note", "mentions": [] })))?;
            for author in [&second, &first] {
                w.insert(Table::Messages, doc(json!({ "workspaceId": ws, "channelId": channel, "parentId": root, "authorId": author, "body": "old reply", "kind": "note", "mentions": [] })))?;
            }
            Ok(root)
        })
        .unwrap();
    mutation(&app, "messages:deliver", json!({ "body": "new reply", "channelId": channel, "parentId": root })).await;
    let thread = query(&app, "messages:thread", json!({ "rootId": root })).await;
    let r = &thread["root"]["message"];
    // threadVoices: the root's author, then each replier in order, read once and kept.
    assert_eq!(r["voices"], json!([first, second, me]));
    // The count starts from what the root kept, as today's backend counts it.
    assert_eq!(r["replyCount"], 1);
    assert!(r["lastReplyAt"].is_i64(), "{r}");
    assert_eq!(bodies(&thread["replies"]), ["old reply", "old reply", "new reply"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_channel_is_marked_active_again_after_a_minute() {
    let World { _dir, app, channel, .. } = world("active").await;
    let first =
        call(&app, "mutation", "messages:deliver", json!({ "body": "one", "channelId": channel, "needsReply": false }))
            .await;
    assert!(names_table(&first["writes"], "channels"), "{first}");
    let quiet =
        call(&app, "mutation", "messages:deliver", json!({ "body": "two", "channelId": channel, "needsReply": false }))
            .await;
    assert!(!names_table(&quiet["writes"], "channels"), "{quiet}");

    let then = query(&app, "messages:channel", json!({ "channelId": channel })).await["channel"]["lastMessageAt"]
        .as_i64()
        .unwrap();
    let stale = then - 61_000;
    app.store.write(|w| w.patch(Table::Channels, &channel, doc(json!({ "lastMessageAt": stale })))).unwrap();
    let later = call(
        &app,
        "mutation",
        "messages:deliver",
        json!({ "body": "three", "channelId": channel, "needsReply": false }),
    )
    .await;
    assert!(names_table(&later["writes"], "channels"), "{later}");
    let now = query(&app, "messages:channel", json!({ "channelId": channel })).await["channel"]["lastMessageAt"]
        .as_i64()
        .unwrap();
    assert!(now >= then, "{now} < {then}");
}

#[tokio::test(flavor = "multi_thread")]
async fn arguments_are_checked_as_the_validators_check_them() {
    let World { _dir, app, channel, .. } = world("validators").await;
    let root = mutation(&app, "messages:send", json!({ "body": "root", "channelId": channel })).await;
    for i in 0..3 {
        mutation(&app, "messages:send", json!({ "body": format!("r{i}"), "channelId": channel, "parentId": root }))
            .await;
    }

    // v.optional takes a missing field, not null; v.object takes no field it does not name.
    server_error(
        &app,
        "mutation",
        "messages:deliver",
        json!({ "body": "hi", "channelId": channel, "needsReply": null }),
    )
    .await;
    server_error(&app, "mutation", "messages:deliver", json!({ "body": "hi", "channelId": channel, "parentId": null }))
        .await;
    server_error(&app, "mutation", "messages:deliver", json!({ "body": "hi", "channelId": channel, "kind": "shout" }))
        .await;
    server_error(
        &app,
        "mutation",
        "messages:deliver",
        json!({ "body": "hi", "channelId": channel, "issueId": new_id(Table::Issues) }),
    )
    .await;
    server_error(&app, "mutation", "messages:send", json!({ "body": "hi", "channelId": channel, "parentId": channel }))
        .await;
    server_error(&app, "query", "messages:thread", json!({ "rootId": root, "limit": null })).await;
    server_error(&app, "query", "messages:thread", json!({ "rootId": channel })).await;
    server_error(&app, "query", "messages:channel", json!({ "channelId": root })).await;
    server_error(
        &app,
        "query",
        "messages:list",
        json!({ "channelId": channel, "paginationOpts": { "cursor": null, "numItems": 40 }, "extra": 1 }),
    )
    .await;

    // The limit is floored and kept between 1 and 2000.
    let one = query(&app, "messages:thread", json!({ "rootId": root, "limit": 0 })).await;
    assert_eq!(bodies(&one["replies"]), ["r2"]);
    assert_eq!(one["hasEarlier"], true);
    let two = query(&app, "messages:thread", json!({ "rootId": root, "limit": 2.9 })).await;
    assert_eq!(bodies(&two["replies"]), ["r1", "r2"]);
    let most = query(&app, "messages:thread", json!({ "rootId": root, "limit": 5000 })).await;
    assert_eq!(bodies(&most["replies"]), ["r0", "r1", "r2"]);
    assert_eq!(most["hasEarlier"], false);
}

// Editing, resolving and deleting (messages:edit, resolve, remove, removeMany), checked against what
// today's backend answered for the same steps.

const EDITED: &[&str] =
    &["_creationTime", "_id", "authorId", "body", "channelId", "editedAt", "kind", "mentions", "workspaceId"];
/// A deleted root kept for its replies: its words, mentions and question state go; its thread stays.
const DELETED_ROOT: &[&str] = &[
    "_creationTime",
    "_id",
    "authorId",
    "body",
    "channelId",
    "deletedAt",
    "kind",
    "lastReplyAt",
    "mentions",
    "replyCount",
    "voices",
    "workspaceId",
];
const DELETED_BODY: &str = "_This message was deleted._";

/// Whether a mutation's writes wake a query with these deps: a topic in both, naming `table` in both.
fn wakes(deps: &Value, writes: &Value, table: &str) -> bool {
    let named = |e: &Value| e["tables"].as_array().unwrap().iter().any(|t| t == table);
    let writes = writes.as_array().unwrap_or_else(|| panic!("no writes: {writes}"));
    deps.as_array()
        .unwrap()
        .iter()
        .filter(|d| named(d))
        .any(|d| writes.iter().any(|w| w["topic"] == d["topic"] && named(w)))
}

fn insert(app: &Arc<App>, table: Table, v: Value) -> String {
    app.store.write(|w| w.insert(table, doc(v))).unwrap()
}

fn patch(app: &Arc<App>, table: Table, id: &str, v: Value) {
    app.store.write(|w| w.patch(table, id, doc(v))).unwrap();
}

fn exists(app: &Arc<App>, table: Table, id: &str) -> bool {
    app.store.read(|r| r.get(table, id)).unwrap().is_some()
}

/// The rows the change log says were deleted, which is what sync passes on.
fn tombstones(app: &Arc<App>) -> Vec<String> {
    let (ops, _) = app.store.ops_since(0, 1_000_000).unwrap();
    ops.into_iter().filter(|o| o.is_tombstone()).map(|o| o.id).collect()
}

fn thread_args(root: &Value) -> Value {
    json!({ "limit": 200, "rootId": root })
}

async fn general_of(app: &Arc<App>, ws: &str) -> String {
    let got = query(app, "workspaces:get", json!({ "workspaceId": ws })).await;
    got["channels"].as_array().unwrap().iter().find(|c| c.get("projectId").is_none()).unwrap()["_id"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn editing_as_todays_backend_answers() {
    let World { _dir, app, me, channel, .. } = world("edit").await;
    let id = mutation(&app, "messages:send", json!({ "body": "first", "channelId": channel })).await;
    let open =
        call(&app, "query", "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;

    let edited = call(&app, "mutation", "messages:edit", json!({ "body": "  first, edited  ", "id": id })).await;
    assert_eq!(edited["value"], json!({ "nobodyTold": false, "notTold": [] }));
    assert!(wakes(&open["deps"], &edited["writes"], "messages"), "{edited}");
    let m = query(&app, "messages:thread", thread_args(&id)).await["root"]["message"].clone();
    assert_eq!(keys(&m), EDITED);
    assert_eq!(m["body"], "first, edited");
    assert!(m["editedAt"].is_i64(), "{m}");

    let empty = refused(&app, "messages:edit", json!({ "body": " \n ", "id": id })).await;
    assert_eq!(empty, json!({ "code": "bad_request", "message": "A message cannot be empty; delete it instead" }));
    let long = refused(&app, "messages:edit", json!({ "body": "a".repeat(20_001), "id": id })).await;
    assert_eq!(long, json!({ "code": "bad_request", "message": "That message is too long" }));
    let gone = refused(&app, "messages:edit", json!({ "body": "hi", "id": new_id(Table::Messages) })).await;
    assert_eq!(gone, json!({ "code": "not_found", "message": "That message is gone" }));

    // A question nobody heard keeps saying so until an edit mentions someone new, the asker included,
    // as today's backend does.
    let asked =
        mutation(&app, "messages:deliver", json!({ "body": "anyone?", "channelId": channel, "needsReply": true }))
            .await["id"]
            .clone();
    mutation(&app, "messages:edit", json!({ "body": "still nobody?", "id": asked })).await;
    let still = query(&app, "messages:thread", thread_args(&asked)).await;
    assert_eq!(still["root"]["message"]["noOneAsked"], true);
    let named = mutation(&app, "messages:edit", json!({ "body": format!("<@{me}> anyone?"), "id": asked })).await;
    assert_eq!(named, json!({ "nobodyTold": false, "notTold": [] }));
    let thread = query(&app, "messages:thread", thread_args(&asked)).await;
    let m = &thread["root"]["message"];
    assert!(m.get("noOneAsked").is_none(), "{m}");
    assert_eq!(m["needsReply"], true);
    assert_eq!(m["mentions"], json!([me]));
    assert_eq!(thread["root"]["names"], json!({ me.clone(): "Verify Owner" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn resolving_closes_and_reopens_a_question() {
    let World { _dir, app, channel, .. } = world("resolve").await;
    let asked =
        mutation(&app, "messages:deliver", json!({ "body": "done yet?", "channelId": channel, "needsReply": true }))
            .await["id"]
            .clone();
    let open = call(&app, "query", "messages:thread", thread_args(&asked)).await;

    let closed = call(&app, "mutation", "messages:resolve", json!({ "id": asked, "resolved": true })).await;
    assert_eq!(closed["value"], Value::Null);
    assert!(wakes(&open["deps"], &closed["writes"], "messagesItself"), "{closed}");
    assert_eq!(query(&app, "messages:thread", thread_args(&asked)).await["root"]["message"]["resolved"], true);
    // A reopened question keeps the field, as false.
    assert_eq!(mutation(&app, "messages:resolve", json!({ "id": asked, "resolved": false })).await, Value::Null);
    assert_eq!(query(&app, "messages:thread", thread_args(&asked)).await["root"]["message"]["resolved"], false);

    let gone = refused(&app, "messages:resolve", json!({ "id": new_id(Table::Messages), "resolved": true })).await;
    assert_eq!(gone, json!({ "code": "not_found", "message": "That message is gone" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn deleting_a_reply_counts_its_thread_down() {
    let World { _dir, app, me, channel, .. } = world("reply").await;
    let root = mutation(&app, "messages:send", json!({ "body": "root", "channelId": channel })).await;
    let r1 = mutation(&app, "messages:send", json!({ "body": "r1", "channelId": channel, "parentId": root })).await;
    mutation(&app, "messages:send", json!({ "body": "r2", "channelId": channel, "parentId": root })).await;
    let open = call(&app, "query", "messages:thread", thread_args(&root)).await;
    let before = open["value"]["root"]["message"].clone();
    let threads =
        call(&app, "query", "messages:threads", list_args(&channel, json!({ "cursor": null, "numItems": 20 }))).await;
    assert_eq!(threads["value"]["page"][0]["message"], before);
    assert_eq!(before["replyCount"], 2);

    let removed = call(&app, "mutation", "messages:remove", json!({ "id": r1 })).await;
    assert_eq!(removed["value"], Value::Null, "{removed}");
    assert!(wakes(&open["deps"], &removed["writes"], "messages"), "{removed}");
    assert!(wakes(&threads["deps"], &removed["writes"], "messages"), "{removed}");
    let thread = query(&app, "messages:thread", thread_args(&root)).await;
    assert_eq!(bodies(&thread["replies"]), ["r2"]);
    let after = &thread["root"]["message"];
    assert_eq!(after["replyCount"], 1);
    // When it was last replied to, and who has spoken in it, stay as they were.
    assert_eq!(after["lastReplyAt"], before["lastReplyAt"]);
    assert_eq!(after["voices"], json!([me]));
    assert!(!exists(&app, Table::Messages, r1.as_str().unwrap()));
    assert!(tombstones(&app).contains(&r1.as_str().unwrap().to_owned()));

    let again = refused(&app, "messages:remove", json!({ "id": r1 })).await;
    assert_eq!(again, json!({ "code": "not_found", "message": "That message is gone" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn deleting_a_root_with_replies_leaves_a_deleted_line() {
    let World { _dir, app, me, channel, .. } = world("root").await;
    let root = mutation(
        &app,
        "messages:deliver",
        json!({ "body": format!("<@{me}> root?"), "channelId": channel, "needsReply": true }),
    )
    .await["id"]
        .clone();
    mutation(&app, "messages:send", json!({ "body": "reply", "channelId": channel, "parentId": root })).await;
    mutation(&app, "messages:resolve", json!({ "id": root, "resolved": true })).await;
    mutation(&app, "messages:edit", json!({ "body": "root, edited", "id": root })).await;
    let before = query(&app, "messages:thread", thread_args(&root)).await["root"]["message"].clone();

    assert_eq!(mutation(&app, "messages:remove", json!({ "id": root })).await, Value::Null);
    let thread = query(&app, "messages:thread", thread_args(&root)).await;
    let m = &thread["root"]["message"];
    assert_eq!(keys(m), DELETED_ROOT);
    assert_eq!(m["body"], DELETED_BODY);
    assert_eq!(m["mentions"], json!([]));
    assert!(m["deletedAt"].is_i64(), "{m}");
    for kept in ["replyCount", "lastReplyAt", "voices"] {
        assert_eq!(m[kept], before[kept], "{kept}");
    }
    assert_eq!(thread["root"]["names"], json!({}));
    assert_eq!(bodies(&thread["replies"]), ["reply"]);
    let page = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(bodies(&page["page"]), [DELETED_BODY]);
    assert!(!tombstones(&app).contains(&root.as_str().unwrap().to_owned()));

    // Nobody can edit it back. Resolving and deleting again still go through, as today.
    let back = refused(&app, "messages:edit", json!({ "body": "back", "id": root })).await;
    assert_eq!(back, json!({ "code": "bad_request", "message": "That message was deleted, so it cannot be edited" }));
    mutation(&app, "messages:resolve", json!({ "id": root, "resolved": false })).await;
    mutation(&app, "messages:remove", json!({ "id": root })).await;
    let again = query(&app, "messages:thread", thread_args(&root)).await["root"]["message"].clone();
    assert_eq!(keys(&again), DELETED_ROOT);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_last_reply_of_a_deleted_root_takes_the_root_with_it() {
    let World { _dir, app, ws, me, channel } = world("last").await;
    let root = mutation(&app, "messages:send", json!({ "body": "root", "channelId": channel })).await;
    let r1 = mutation(&app, "messages:send", json!({ "body": "r1", "channelId": channel, "parentId": root })).await;
    let r2 = mutation(&app, "messages:send", json!({ "body": "r2", "channelId": channel, "parentId": root })).await;
    // What hangs off the root: an inbox item about it, and a finished run in its thread with its own item.
    let about = insert(
        &app,
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "mention", "messageId": root, "channelId": channel }),
    );
    let run = insert(
        &app,
        Table::Runs,
        json!({ "workspaceId": ws, "channelId": channel, "threadId": root, "status": "done", "agentId": me, "requestedBy": me }),
    );
    let run_item = insert(
        &app,
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "run", "runId": run }),
    );
    let hanging = [(Table::Notifications, &about), (Table::Runs, &run), (Table::Notifications, &run_item)];
    mutation(&app, "messages:remove", json!({ "id": root })).await;

    // While a reply is left, the deleted line stays and counts down, and keeps what hangs off it.
    mutation(&app, "messages:remove", json!({ "id": r1 })).await;
    let thread = query(&app, "messages:thread", thread_args(&root)).await;
    assert_eq!(thread["root"]["message"]["body"], DELETED_BODY);
    assert_eq!(thread["root"]["message"]["replyCount"], 1);
    for (table, id) in hanging {
        assert!(exists(&app, table, id), "{} {id}", table.name());
    }

    let open =
        call(&app, "query", "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    let removed = call(&app, "mutation", "messages:remove", json!({ "id": r2 })).await;
    assert_eq!(removed["value"], Value::Null, "{removed}");
    assert!(wakes(&open["deps"], &removed["writes"], "messages"), "{removed}");
    assert_eq!(query(&app, "messages:thread", thread_args(&root)).await, Value::Null);
    let page = query(&app, "messages:list", list_args(&channel, json!({ "cursor": null, "numItems": 40 }))).await;
    assert_eq!(page["page"], json!([]));
    let dead = tombstones(&app);
    for id in [&root, &r1, &r2] {
        assert!(dead.contains(&id.as_str().unwrap().to_owned()), "{id}");
    }
    // The root is purged as any message is: what hung off it goes with it.
    for (table, id) in hanging {
        assert!(!exists(&app, table, id), "{} {id}", table.name());
        assert!(dead.contains(id), "{} {id}", table.name());
    }
    let gone = refused(&app, "messages:remove", json!({ "id": root })).await;
    assert_eq!(gone, json!({ "code": "not_found", "message": "That message is gone" }));

    // A root deleted before `deletedAt` existed is known by its words, and goes the same way.
    let old = insert(
        &app,
        Table::Messages,
        json!({ "workspaceId": ws, "channelId": channel, "authorId": me, "body": DELETED_BODY, "editedAt": 1_793_892_400_000i64, "kind": "note", "mentions": [], "replyCount": 1 }),
    );
    let reply = insert(
        &app,
        Table::Messages,
        json!({ "workspaceId": ws, "channelId": channel, "parentId": old, "authorId": me, "body": "left", "kind": "note", "mentions": [] }),
    );
    let skipped = mutation(&app, "messages:removeMany", json!({ "ids": [old], "workspaceId": ws })).await;
    assert_eq!(skipped, json!({ "deleted": 0, "skipped": [{ "id": old, "reason": "already deleted" }] }));
    mutation(&app, "messages:remove", json!({ "id": reply })).await;
    assert!(!exists(&app, Table::Messages, &old));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_purge_takes_what_hangs_off_the_message() {
    let World { _dir, app, ws, me, channel } = world("purge").await;
    let lone = mutation(&app, "messages:send", json!({ "body": "lone", "channelId": channel })).await;
    let lone = lone.as_str().unwrap().to_owned();
    let about = insert(
        &app,
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "mention", "messageId": lone, "channelId": channel }),
    );
    let elsewhere = insert(
        &app,
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "mention", "channelId": channel }),
    );
    let run = insert(
        &app,
        Table::Runs,
        json!({ "workspaceId": ws, "channelId": channel, "threadId": lone, "status": "done", "agentId": me, "requestedBy": me }),
    );
    let run_item = insert(
        &app,
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "run", "runId": run }),
    );
    // Another message in the same channel, with its own inbox item and a finished run in its thread.
    let other = mutation(&app, "messages:send", json!({ "body": "other", "channelId": channel })).await;
    let other = other.as_str().unwrap().to_owned();
    let about_other = insert(
        &app,
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "mention", "messageId": other, "channelId": channel }),
    );
    let other_run = insert(
        &app,
        Table::Runs,
        json!({ "workspaceId": ws, "channelId": channel, "threadId": other, "status": "done", "agentId": me, "requestedBy": me }),
    );
    let other_run_item = insert(
        &app,
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "run", "runId": other_run }),
    );

    let removed = call(&app, "mutation", "messages:remove", json!({ "id": lone })).await;
    assert_eq!(removed["value"], Value::Null, "{removed}");
    assert!(names_table(&removed["writes"], "notifications") && names_table(&removed["writes"], "runs"), "{removed}");
    assert_eq!(query(&app, "messages:thread", json!({ "rootId": lone })).await, Value::Null);
    for (table, id) in [
        (Table::Messages, &lone),
        (Table::Notifications, &about),
        (Table::Runs, &run),
        (Table::Notifications, &run_item),
    ] {
        assert!(!exists(&app, table, id), "{} {id}", table.name());
        assert!(tombstones(&app).contains(id), "{} {id}", table.name());
    }
    // Nothing else goes.
    for (table, id) in [
        (Table::Notifications, &elsewhere),
        (Table::Messages, &other),
        (Table::Notifications, &about_other),
        (Table::Runs, &other_run),
        (Table::Notifications, &other_run_item),
    ] {
        assert!(exists(&app, table, id), "{} {id}", table.name());
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_working_in_a_thread_stops_its_purge() {
    let World { _dir, app, ws, me, channel } = world("live-run").await;
    let asked = mutation(&app, "messages:send", json!({ "body": "summoned", "channelId": channel })).await;
    let run = json!({ "workspaceId": ws, "channelId": channel, "threadId": asked, "status": "running", "agentId": me, "requestedBy": me });
    insert(&app, Table::Runs, run.clone());
    // Runs that have ended do not hold it.
    for status in ["done", "failed", "cancelled"] {
        let mut ended = run.clone();
        ended["status"] = json!(status);
        insert(&app, Table::Runs, ended);
    }

    let stop = refused(&app, "messages:remove", json!({ "id": asked })).await;
    assert_eq!(stop, json!({ "code": "conflict", "message": "Stop the runs on this first (1 running or queued)" }));
    // A refusal is not a skip: the whole call fails, and what it deleted before comes back.
    let before = mutation(&app, "messages:send", json!({ "body": "deletable", "channelId": channel })).await;
    let many = refused(&app, "messages:removeMany", json!({ "ids": [before, asked], "workspaceId": ws })).await;
    assert_eq!(many, stop);
    assert!(exists(&app, Table::Messages, before.as_str().unwrap()));
    assert!(!tombstones(&app).contains(&before.as_str().unwrap().to_owned()));
    assert!(exists(&app, Table::Messages, asked.as_str().unwrap()));
    // A hundred are counted exactly; past that the count says "100+".
    let queued = json!({ "workspaceId": ws, "channelId": channel, "threadId": asked, "status": "queued", "agentId": me, "requestedBy": me });
    for _ in 0..99 {
        insert(&app, Table::Runs, queued.clone());
    }
    let hundred = refused(&app, "messages:remove", json!({ "id": asked })).await;
    assert_eq!(hundred["message"], "Stop the runs on this first (100 running or queued)");
    insert(&app, Table::Runs, queued);
    let most = refused(&app, "messages:remove", json!({ "id": asked })).await;
    assert_eq!(most["message"], "Stop the runs on this first (100+ running or queued)");

    // A deleted root whose thread has a live run stays when its last reply goes, and counts down to none.
    let root = mutation(&app, "messages:send", json!({ "body": "root", "channelId": channel })).await;
    let reply =
        mutation(&app, "messages:send", json!({ "body": "reply", "channelId": channel, "parentId": root })).await;
    let mut held = run.clone();
    held["threadId"] = root.clone();
    insert(&app, Table::Runs, held);
    mutation(&app, "messages:remove", json!({ "id": root })).await;
    mutation(&app, "messages:remove", json!({ "id": reply })).await;
    let thread = query(&app, "messages:thread", thread_args(&root)).await;
    assert_eq!(thread["root"]["message"]["body"], DELETED_BODY);
    assert_eq!(thread["root"]["message"]["replyCount"], 0);
    assert_eq!(thread["replies"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_many_skips_what_cannot_go() {
    let World { _dir, app, ws, channel, .. } = world("many").await;
    let send = |body: &'static str, parent: Option<Value>| {
        let app = app.clone();
        let channel = channel.clone();
        async move {
            let mut a = json!({ "body": body, "channelId": channel });
            if let Some(p) = parent {
                a["parentId"] = p;
            }
            mutation(&app, "messages:send", a).await
        }
    };
    let root = send("root", None).await;
    let reply = send("reply", Some(root.clone())).await;
    let (a, b) = (send("a", None).await, send("b", None).await);

    // Each id counts once, in the order given; a root with replies becomes a deleted line.
    let first = mutation(&app, "messages:removeMany", json!({ "ids": [a, b, a, root], "workspaceId": ws })).await;
    assert_eq!(first, json!({ "deleted": 3, "skipped": [] }));
    assert_eq!(query(&app, "messages:thread", thread_args(&root)).await["root"]["message"]["body"], DELETED_BODY);
    let missing = new_id(Table::Messages);
    let second =
        mutation(&app, "messages:removeMany", json!({ "ids": [root, reply, a, missing], "workspaceId": ws })).await;
    assert_eq!(
        second,
        json!({ "deleted": 1, "skipped": [{ "id": root, "reason": "already deleted" }, { "id": a, "reason": "gone" }, { "id": missing, "reason": "gone" }] })
    );
    // The reply was the deleted root's last, so the root went with it.
    assert_eq!(query(&app, "messages:thread", thread_args(&root)).await, Value::Null);
    assert_eq!(
        mutation(&app, "messages:removeMany", json!({ "ids": [], "workspaceId": ws })).await,
        json!({ "deleted": 0, "skipped": [] })
    );

    let c = send("c", None).await;
    let too_many: Vec<Value> = (0..101).map(|_| c.clone()).collect();
    let over = refused(&app, "messages:removeMany", json!({ "ids": too_many, "workspaceId": ws })).await;
    assert_eq!(over, json!({ "code": "bad_request", "message": "ids: delete at most 100 messages at once" }));

    // A message in another workspace is gone from this one's point of view.
    let other = mutation(&app, "workspaces:create", json!({ "name": "Elsewhere" })).await;
    let there = general_of(&app, other.as_str().unwrap()).await;
    let theirs = mutation(&app, "messages:send", json!({ "body": "there", "channelId": there })).await;
    let skipped = mutation(&app, "messages:removeMany", json!({ "ids": [theirs, c], "workspaceId": ws })).await;
    assert_eq!(skipped, json!({ "deleted": 1, "skipped": [{ "id": theirs, "reason": "gone" }] }));
    assert!(exists(&app, Table::Messages, theirs.as_str().unwrap()));
}

#[tokio::test(flavor = "multi_thread")]
async fn who_may_change_or_delete_a_message() {
    let World { _dir, app, ws, me, channel } = world("who").await;
    let other =
        insert(&app, Table::Members, json!({ "workspaceId": ws, "kind": "human", "name": "Other", "role": "member" }));
    let theirs = |body: &str| {
        insert(
            &app,
            Table::Messages,
            json!({ "workspaceId": ws, "channelId": channel, "authorId": other, "body": body, "kind": "note", "mentions": [] }),
        )
    };
    let mine = mutation(&app, "messages:send", json!({ "body": "mine", "channelId": channel })).await;

    // Only the author edits; an owner or admin may delete anyone's.
    let first = theirs("first");
    let edit = refused(&app, "messages:edit", json!({ "body": "x", "id": first })).await;
    assert_eq!(edit, json!({ "code": "forbidden", "message": "You can only edit your own messages" }));
    mutation(&app, "messages:resolve", json!({ "id": first, "resolved": true })).await;
    mutation(&app, "messages:remove", json!({ "id": first })).await;
    assert!(!exists(&app, Table::Messages, &first));

    // A member deletes only their own. A member sees and writes in chat only by a grant.
    patch(&app, Table::Members, &me, json!({ "role": "member" }));
    let level =
        |chat: &str| json!({ "agents": "none", "boards": "none", "chat": chat, "docs": "none", "issues": "none" });
    let grant = insert(&app, Table::Grants, json!({ "workspaceId": ws, "memberId": me, "perms": level("comment") }));
    let second = theirs("second");
    let remove = refused(&app, "messages:remove", json!({ "id": second })).await;
    assert_eq!(remove, json!({ "code": "forbidden", "message": "You can only delete your own messages" }));
    let many = mutation(&app, "messages:removeMany", json!({ "ids": [second], "workspaceId": ws })).await;
    assert_eq!(many, json!({ "deleted": 0, "skipped": [{ "id": second, "reason": "not yours" }] }));

    // A guest who may read but not write cannot change their own messages either.
    patch(&app, Table::Members, &me, json!({ "role": "guest" }));
    patch(&app, Table::Grants, &grant, json!({ "perms": level("view") }));
    let need = json!({ "code": "forbidden", "message": "You need comment access to chat here" });
    assert_eq!(refused(&app, "messages:edit", json!({ "body": "x", "id": mine })).await, need);
    assert_eq!(refused(&app, "messages:resolve", json!({ "id": mine, "resolved": true })).await, need);
    assert_eq!(refused(&app, "messages:remove", json!({ "id": mine })).await, need);
    let many = mutation(&app, "messages:removeMany", json!({ "ids": [mine], "workspaceId": ws })).await;
    assert_eq!(many, json!({ "deleted": 0, "skipped": [{ "id": mine, "reason": "you cannot write in its channel" }] }));
    patch(&app, Table::Members, &me, json!({ "role": "owner" }));

    // In an archived channel a message can be deleted and nothing else.
    let kept = mutation(&app, "messages:send", json!({ "body": "kept", "channelId": channel })).await;
    patch(&app, Table::Channels, &channel, json!({ "archivedAt": 1_793_892_400_000i64 }));
    let archived =
        json!({ "code": "bad_request", "message": "#general is archived. An owner or admin can restore it." });
    assert_eq!(refused(&app, "messages:edit", json!({ "body": "x", "id": mine })).await, archived);
    assert_eq!(refused(&app, "messages:resolve", json!({ "id": mine, "resolved": true })).await, archived);
    assert_eq!(mutation(&app, "messages:remove", json!({ "id": mine })).await, Value::Null);
    assert_eq!(
        mutation(&app, "messages:removeMany", json!({ "ids": [kept], "workspaceId": ws })).await,
        json!({ "deleted": 1, "skipped": [] })
    );

    // In a project being deleted, a message is gone.
    let left = theirs("left");
    let project = query(&app, "messages:channel", json!({ "channelId": channel })).await["channel"]["projectId"]
        .as_str()
        .unwrap()
        .to_owned();
    patch(&app, Table::Projects, &project, json!({ "deletingAt": 1_793_892_400_000i64 }));
    let gone = json!({ "code": "not_found", "message": "That message is gone" });
    assert_eq!(refused(&app, "messages:remove", json!({ "id": left })).await, gone);
    assert_eq!(refused(&app, "messages:edit", json!({ "body": "x", "id": left })).await, gone);
    let many = mutation(&app, "messages:removeMany", json!({ "ids": [left], "workspaceId": ws })).await;
    assert_eq!(many, json!({ "deleted": 0, "skipped": [{ "id": left, "reason": "gone" }] }));

    // A workspace the caller is not in says so before anything about the message.
    let (outside, message) = app
        .store
        .write(|w| {
            let outside = w.insert(Table::Workspaces, doc(json!({ "name": "Outside" })))?;
            let c = w.insert(Table::Channels, doc(json!({ "workspaceId": outside, "name": "general" })))?;
            let m = w.insert(Table::Messages, doc(json!({ "workspaceId": outside, "channelId": c, "authorId": me, "body": "hi", "kind": "note", "mentions": [] })))?;
            Ok((outside, m))
        })
        .unwrap();
    let not_in = json!({ "code": "forbidden", "message": "You are not in this workspace" });
    assert_eq!(refused(&app, "messages:edit", json!({ "body": "x", "id": message })).await, not_in);
    assert_eq!(refused(&app, "messages:remove", json!({ "id": message })).await, not_in);
    assert_eq!(refused(&app, "messages:removeMany", json!({ "ids": [message], "workspaceId": outside })).await, not_in);
}

#[tokio::test(flavor = "multi_thread")]
async fn chat_actions_check_their_arguments() {
    let World { _dir, app, ws, channel, .. } = world("action-args").await;
    let id = mutation(&app, "messages:send", json!({ "body": "hi", "channelId": channel })).await;
    for (path, args) in [
        ("messages:edit", json!({ "id": id })),
        ("messages:edit", json!({ "id": id, "body": "x", "extra": 1 })),
        ("messages:edit", json!({ "id": channel, "body": "x" })),
        ("messages:edit", json!({ "id": id, "body": null })),
        ("messages:resolve", json!({ "id": id })),
        ("messages:resolve", json!({ "id": id, "resolved": "yes" })),
        ("messages:resolve", json!({ "id": id, "resolved": null })),
        ("messages:remove", json!({})),
        ("messages:remove", json!({ "id": channel })),
        ("messages:remove", json!({ "id": id, "extra": 1 })),
        ("messages:remove", json!([id])),
        ("messages:removeMany", json!({ "workspaceId": ws })),
        ("messages:removeMany", json!({ "workspaceId": ws, "ids": [channel] })),
        ("messages:removeMany", json!({ "workspaceId": ws, "ids": [null] })),
        ("messages:removeMany", json!({ "workspaceId": ws, "ids": id })),
        ("messages:removeMany", json!({ "workspaceId": channel, "ids": [] })),
    ] {
        server_error(&app, "mutation", path, args).await;
    }
    // None of them ran.
    assert!(exists(&app, Table::Messages, id.as_str().unwrap()));
    assert_eq!(call(&app, "query", "messages:remove", json!({ "id": id })).await["status"], "error");
}
