//! hub/convex/boardComments.test.ts, and what no test there reaches: each refusal, the card's name in an
//! inbox item, and a board purged with its comments.
//!
//! boardComments.test.ts:207, "an agent comments on a card, replies, resolves, reads and deletes", goes
//! through the agent API's board_comments, board_comment and board_comment_delete, so it is ported beside
//! them, in agent_api/boards_tests.rs.

use super::*;
use crate::functions::purge::{purge, Options, Root, RootKind};
use crate::functions::world::{person, World};
use crate::Identity;

fn card(id: &str, x: i64, words: &str) -> Value {
    json!({
        "id": id, "x": x, "y": 0,
        "width": { "mode": "fixed", "value": 300 }, "height": { "mode": "hug" },
        "chrome": { "background": true, "border": true, "fill": "white" },
        "components": [{ "id": format!("k{id}"), "kind": "text", "text": words }],
        "children": [],
    })
}

struct X {
    w: World,
    board: Value,
}

/// As the TS test's `world()`: Rohan, his workspace, and a board Plan with cards c1 (Scope) and c2 (Build).
fn world(name: &str) -> X {
    let w = World::new(name);
    let board = json!({
        "id": "b", "name": "Plan", "theme": "paper", "links": [], "arrows": [],
        "cards": [card("c1", 0, "Scope"), card("c2", 400, "Build")],
    })
    .to_string();
    let board = w.ok(&w.owner, "boards:create", json!({ "workspaceId": w.ws, "name": "Plan", "board": board }));
    X { w, board }
}

fn perms(boards: &str) -> Value {
    json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": boards, "agents": "view" })
}

impl X {
    /// Someone let in with a room code, then given `boards` access at `level`.
    fn join(&self, letters: &str, level: &str) -> (Identity, String) {
        let w = &self.w;
        let code = w.ok(&w.owner, "rooms:createCode", json!({ "workspaceId": w.ws }));
        let who = person(letters);
        w.ok(&who, "users:ensure", json!({}));
        w.ok(&who, "rooms:enter", json!({ "code": code["display"] }));
        let member = self.member(&who.name);
        self.set_boards(&member, level);
        (who, member)
    }

    fn member(&self, name: &str) -> String {
        let members = self.w.ok(&self.w.owner, "members:list", json!({ "workspaceId": self.w.ws }));
        let found = members.as_array().unwrap().iter().find(|m| m["member"]["name"] == json!(name)).unwrap();
        found["member"]["_id"].as_str().unwrap().to_owned()
    }

    fn set_boards(&self, member: &str, level: &str) {
        self.w.ok(&self.w.owner, "members:setAccess", json!({ "memberId": member, "perms": perms(level) }));
    }

    fn add(&self, who: &Identity, card: &str, body: &str) -> AppResult<Value> {
        self.w.call(who, "boardComments:add", json!({ "boardId": self.board, "cardId": card, "body": body }))
    }

    fn reply(&self, who: &Identity, thread: &Value, body: &str) -> AppResult<Value> {
        self.w.call(who, "boardComments:reply", json!({ "threadId": thread, "body": body }))
    }

    fn resolve(&self, who: &Identity, thread: &Value, resolved: bool) -> AppResult<Value> {
        self.w.call(who, "boardComments:resolve", json!({ "threadId": thread, "resolved": resolved }))
    }

    fn remove(&self, who: &Identity, comment: &Value) -> AppResult<Value> {
        self.w.call(who, "boardComments:remove", json!({ "commentId": comment }))
    }

    fn read(&self, who: &Identity) -> Value {
        self.w.ok(who, "boardComments:list", json!({ "boardId": self.board }))
    }

    fn inbox(&self, who: &Identity) -> Vec<Value> {
        let items = self.w.ok(who, "inbox:list", json!({ "workspaceId": self.w.ws, "done": false }));
        items.as_array().unwrap().clone()
    }

    fn rows(&self, table: Table) -> Vec<Doc> {
        self.w
            .app
            .store
            .read(|r| {
                let mut stmt = r.conn().prepare(&format!("select id, doc from {}", table.name()))?;
                let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
                let mut out = Vec::new();
                for row in rows {
                    let (id, doc) = row?;
                    let mut doc = fields(serde_json::from_str(&doc)?);
                    doc.insert("_id".into(), json!(id));
                    out.push(doc);
                }
                Ok(out)
            })
            .unwrap()
    }
}

fn err(r: AppResult<Value>) -> String {
    match r {
        Err(e) => e.to_string(),
        Ok(v) => panic!("not refused: {v}"),
    }
}

/// Each thread as [card, resolved, [[author, body]]].
fn shape(list: &Value) -> Value {
    let threads = list["threads"].as_array().unwrap();
    json!(threads
        .iter()
        .map(|t| {
            let comments: Vec<Value> =
                t["comments"].as_array().unwrap().iter().map(|c| json!([c["author"], c["body"]])).collect();
            json!([t["cardId"], t["resolved"], comments])
        })
        .collect::<Vec<_>>())
}

// TS: hub/convex/boardComments.test.ts:49
#[test]
fn a_comment_on_a_card_is_read_replied_to_and_resolved_by_others_and_leaves_the_card_as_it_was() {
    let x = world("board-comments-read");
    let owner = x.w.owner.clone();
    let (bea, _) = x.join("bea", "comment");
    let (cal, _) = x.join("cal", "view");
    let before = x.w.ok(&owner, "boards:load", json!({ "boardId": x.board }))["board"].clone();

    let thread = x.add(&owner, "c1", "  Is the scope too wide?  ").unwrap();
    // Bea, who may comment, and Cal, who may only look, both read it, on its card.
    for who in [&bea, &cal] {
        assert_eq!(shape(&x.read(who)), json!([["c1", false, [["Rohan", "Is the scope too wide?"]]]]));
    }
    assert_eq!(x.read(&bea)["canComment"], json!(true));
    assert_eq!(x.read(&cal)["canComment"], json!(false));

    // Bea replies and resolves it.
    x.reply(&bea, &thread, "Cut the importer").unwrap();
    x.resolve(&bea, &thread, true).unwrap();
    let t = x.read(&owner)["threads"][0].clone();
    assert_eq!((&t["resolved"], &t["resolvedBy"]), (&json!(true), &json!("Bea")));
    let bodies: Vec<&Value> = t["comments"].as_array().unwrap().iter().map(|c| &c["body"]).collect();
    assert_eq!(bodies, [&json!("Is the scope too wide?"), &json!("Cut the importer")]);

    // A reply opens a resolved thread again; resolving and reopening are Bea's to do too.
    x.reply(&owner, &thread, "And the export?").unwrap();
    let t = x.read(&owner)["threads"][0].clone();
    assert_eq!((&t["resolved"], &t["resolvedBy"]), (&json!(false), &Value::Null));
    x.resolve(&bea, &thread, true).unwrap();
    x.resolve(&bea, &thread, false).unwrap();
    assert_eq!(x.read(&owner)["threads"][0]["resolved"], json!(false));

    // Cal may only look.
    assert_eq!(err(x.add(&cal, "c2", "Hi")), "You cannot comment on this canvas");
    assert_eq!(err(x.reply(&cal, &thread, "Hi")), "You cannot comment on this canvas");
    assert_eq!(err(x.resolve(&cal, &thread, true)), "You cannot comment on this canvas");

    // The board itself is as it was: commenting writes no change to it.
    assert_eq!(x.w.ok(&owner, "boards:load", json!({ "boardId": x.board }))["board"], before);
    assert_eq!(x.w.ok(&owner, "boards:ops", json!({ "boardId": x.board, "after": 0 })), json!([]));

    // The card moves; the thread is still on it.
    let op = json!({ "type": "moveCard", "cardId": "c1", "x": 900, "y": 600 }).to_string();
    let inv = json!({ "type": "moveCard", "cardId": "c1", "x": 0, "y": 0 }).to_string();
    x.w.ok(
        &owner,
        "boards:appendOps",
        json!({ "boardId": x.board, "ops": [{ "hid": "h1", "label": "Move card", "op": op, "inv": inv }] }),
    );
    let list = x.read(&cal);
    let cards: Vec<&Value> = list["threads"].as_array().unwrap().iter().map(|t| &t["cardId"]).collect();
    assert_eq!(cards, [&json!("c1")]);
}

// TS: hub/convex/boardComments.test.ts:111
#[test]
fn a_comment_is_removed_by_whoever_wrote_it_an_editor_or_an_admin_and_the_first_one_takes_its_thread() {
    let x = world("board-comments-remove");
    let owner = x.w.owner.clone();
    let (bea, _) = x.join("bea", "comment");
    let (eve, _) = x.join("eve", "edit");
    let thread = x.add(&owner, "c1", "Start").unwrap();
    let beas = x.reply(&bea, &thread, "Bea here").unwrap();
    let second = x.add(&bea, "c2", "Another").unwrap();
    x.reply(&bea, &second, "And a reply").unwrap();

    // Bea cannot remove Rohan's comment, but can remove her own.
    assert_eq!(err(x.remove(&bea, &thread)), "You can only remove your own comment");
    x.remove(&bea, &beas).unwrap();
    // Eve edits the board, so she can remove Bea's thread, replies and all.
    x.remove(&eve, &second).unwrap();
    let list = x.read(&owner);
    let threads: Vec<Value> = list["threads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| json!([t["cardId"], t["comments"].as_array().unwrap().iter().map(|c| &c["body"]).collect::<Vec<_>>()]))
        .collect();
    assert_eq!(threads, [json!(["c1", ["Start"]])]);
    assert_eq!(x.rows(Table::BoardComments).len(), 1);
    // A reply's id is not a thread.
    let reply = x.reply(&owner, &thread, "Reply").unwrap();
    assert_eq!(err(x.reply(&owner, &reply, "x")), "No such comment thread");
    assert_eq!(err(x.add(&owner, "c1", "   ")), "Write a comment of 10,000 characters or less");
    assert_eq!(err(x.add(&owner, "c 1", "x")), "cardId must be the id of a card on the canvas");
}

// TS: hub/convex/boardComments.test.ts:140
#[test]
fn someone_who_cannot_see_the_board_reads_nothing_and_cannot_comment() {
    let x = world("board-comments-stranger");
    let owner = x.w.owner.clone();
    let stranger = person("stranger");
    x.w.ok(&stranger, "users:ensure", json!({}));
    let other = x.w.ok(&stranger, "workspaces:create", json!({ "name": "Other" }));
    assert!(other.is_string());
    let thread = x.add(&owner, "c1", "Private").unwrap();
    assert_eq!(x.read(&stranger), Value::Null);
    assert_eq!(err(x.add(&stranger, "c1", "x")), "You are not in this workspace");
    assert_eq!(err(x.reply(&stranger, &thread, "x")), "You are not in this workspace");
    // An archived board's comments are not shown either.
    x.w.ok(&owner, "boards:update", json!({ "boardId": x.board, "archived": true }));
    assert_eq!(x.read(&owner), Value::Null);
}

// TS: hub/convex/boardComments.test.ts:154
#[test]
fn a_reply_tells_the_others_in_the_thread_and_a_mention_tells_who_it_names_never_the_writer() {
    let x = world("board-comments-tell");
    let owner = x.w.owner.clone();
    let (bea, _) = x.join("bea", "comment");
    let (cal, cal_id) = x.join("cal", "comment");

    let thread = x.add(&owner, "c1", "Too much for one week").unwrap();
    assert!(x.inbox(&bea).is_empty());
    x.reply(&bea, &thread, "Cut the importer").unwrap();

    // The thread's starter hears of the reply, under the board and the card; the writer hears nothing.
    let told = x.inbox(&owner);
    assert_eq!(told.len(), 1);
    let told = &told[0];
    assert_eq!((&told["source"]["kind"], &told["source"]["name"]), (&json!("board"), &json!("Plan: Scope")));
    assert_eq!(told["source"]["key"], json!(format!("board:{}:c1", x.board.as_str().unwrap())));
    assert_eq!(told["actor"]["name"], json!("Bea"));
    let n = &told["n"];
    assert_eq!(
        (&n["kind"], &n["preview"], &n["boardId"], &n["cardId"]),
        (&json!("comment"), &json!("Cut the importer"), &x.board, &json!("c1"))
    );
    assert!(x.inbox(&bea).is_empty());

    // A second reply tells both who wrote before it. A mention of someone new reads as a mention, with their name.
    assert_eq!(x.member("Cal"), cal_id);
    x.reply(&owner, &thread, &format!("Agreed, <@{cal_id}> can you check?")).unwrap();
    assert_eq!(x.inbox(&bea)[0]["n"]["kind"], json!("comment"));
    let mention = x.inbox(&cal);
    assert_eq!(mention.len(), 1);
    assert_eq!(
        (&mention[0]["n"]["kind"], &mention[0]["n"]["preview"]),
        (&json!("mention"), &json!("Agreed, @Cal can you check?"))
    );

    // Removing the comment removes what quotes it.
    x.remove(&owner, &mention[0]["n"]["boardCommentId"]).unwrap();
    assert!(x.inbox(&cal).is_empty());
    let quoting = x.rows(Table::Notifications).into_iter().filter(|n| str_of(n, "preview").contains("Agreed")).count();
    assert_eq!(quoting, 0);
}

/// The store keeps a comment without U+0000, as today's backend does (runtime.ts:100, storedJson), and
/// tellPeople reads the mentions from the comment as stored (boardComments.ts:179), so one with U+0000
/// inside a mention still tells the person it names. Not in the TS tests.
#[test]
fn a_mention_with_u0000_inside_it_still_tells_who_it_names() {
    let x = world("board-comments-nul");
    let owner = x.w.owner.clone();
    let (cal, cal_id) = x.join("cal", "comment");
    let (head, tail) = cal_id.split_at(4);
    x.add(&owner, "c1", &format!("Over to <@{head}\u{0}{tail}>")).unwrap();
    let told = x.inbox(&cal);
    assert_eq!(told.len(), 1);
    assert_eq!((&told[0]["n"]["kind"], &told[0]["n"]["preview"]), (&json!("mention"), &json!("Over to @Cal")));
    assert_eq!(shape(&x.read(&owner))[0][2][0][1], json!(format!("Over to <@{cal_id}>")));
}

// TS: hub/convex/boardComments.test.ts:186
#[test]
fn nobody_hears_of_a_comment_on_a_board_they_cannot_see() {
    let x = world("board-comments-unseen");
    let owner = x.w.owner.clone();
    let (dee, dee_id) = x.join("dee", "comment");

    // She wrote in the thread, then lost the board: neither a reply nor a mention reaches her.
    let thread = x.add(&dee, "c1", "First").unwrap();
    x.set_boards(&dee_id, "none");
    x.reply(&owner, &thread, &format!("Hello <@{dee_id}>")).unwrap();
    assert!(x.inbox(&dee).is_empty());

    // An item from when she could see it goes out of sight with the board.
    x.set_boards(&dee_id, "comment");
    x.reply(&owner, &thread, "Now you can see this").unwrap();
    assert_eq!(x.inbox(&dee).len(), 1);
    x.set_boards(&dee_id, "none");
    assert!(x.inbox(&dee).is_empty());
}

/// Refusals no TS test reaches, each with its exact words.
#[test]
fn each_refusal_says_what_today_says() {
    let x = world("board-comments-refusals");
    let owner = x.w.owner.clone();
    let (cal, _) = x.join("cal", "view");
    let gone_board = json!(krnl_core::new_id(Table::Boards));
    let gone_comment = json!(krnl_core::new_id(Table::BoardComments));

    let on_gone = x.w.call(&owner, "boardComments:add", json!({ "boardId": gone_board, "cardId": "c1", "body": "x" }));
    assert_eq!(err(on_gone), "No such canvas");
    assert_eq!(x.w.ok(&owner, "boardComments:list", json!({ "boardId": gone_board })), Value::Null);
    assert_eq!(err(x.reply(&owner, &gone_comment, "x")), "No such comment");
    assert_eq!(err(x.resolve(&owner, &gone_comment, true)), "No such comment");
    assert_eq!(err(x.remove(&owner, &gone_comment)), "No such comment");

    // At most 10,000 characters, after trimming; a card id of at most 64.
    assert_eq!(err(x.add(&owner, "c1", &"a".repeat(10_001))), "Write a comment of 10,000 characters or less");
    x.add(&owner, "c1", &format!("  {}  ", "a".repeat(10_000))).unwrap();
    x.add(&owner, &"c".repeat(64), "x").unwrap();
    assert_eq!(err(x.add(&owner, &"c".repeat(65), "x")), "cardId must be the id of a card on the canvas");
    assert_eq!(err(x.add(&owner, "", "x")), "cardId must be the id of a card on the canvas");
    // The card id is checked before the board, and the body after it.
    assert_eq!(err(x.add(&cal, "c 1", "")), "cardId must be the id of a card on the canvas");
    assert_eq!(err(x.add(&cal, "c1", "")), "You cannot comment on this canvas");

    // Only an editor's check refuses with "change": no public function asks for it, the agent API may.
    let ctx = Ctx::new(&x.w.app, &cal);
    let me = x.w.app.store.read(|r| Ok(crate::access::require_member(&ctx, r, &x.w.ws)?)).unwrap();
    let board_id = x.board.as_str().unwrap();
    let at = |need: Level| {
        x.w.app.store.read(|r| Ok(commentable_board(&ctx, r, &me, r.get(Table::Boards, board_id)?, need))).unwrap()
    };
    assert_eq!(at(Level::View).unwrap()["_id"], x.board);
    assert_eq!(at(Level::Edit).unwrap_err().to_string(), "You cannot change this canvas");

    // An archived board, and one in a folder that shuts the caller out, are not there.
    let thread = x.add(&owner, "c1", "Before").unwrap();
    x.w.ok(&owner, "boards:update", json!({ "boardId": x.board, "archived": true }));
    assert_eq!(err(x.add(&owner, "c1", "x")), "No such canvas");
    assert_eq!(err(x.reply(&owner, &thread, "x")), "No such canvas");
    assert_eq!(err(x.remove(&owner, &thread)), "No such canvas");
    x.w.ok(&owner, "boards:update", json!({ "boardId": x.board, "archived": false }));
    let project = x.w.ok(&owner, "projects:create", json!({ "workspaceId": x.w.ws, "name": "Shut" }));
    let folder = x.w.ok(&owner, "folders:create", json!({ "projectId": project, "name": "Owners" }));
    x.w.ok(&owner, "folders:setAccess", json!({ "folderId": folder, "members": [] }));
    x.w.patch(Table::Boards, board_id, json!({ "projectId": project, "folderId": folder }));
    let (bea, _) = x.join("bea", "comment");
    assert_eq!(x.read(&bea), Value::Null);
    assert_eq!(err(x.add(&bea, "c1", "x")), "No such canvas");
    assert_eq!(err(x.reply(&bea, &thread, "x")), "No such canvas");
}

/// A resolve that changes nothing writes nothing; an editor or an admin removes anyone's comment, and a
/// reply removed on its own leaves its thread.
#[test]
fn resolving_twice_is_one_change_and_an_admin_removes_any_comment() {
    let x = world("board-comments-resolve");
    let owner = x.w.owner.clone();
    let (bea, _) = x.join("bea", "comment");
    let thread = x.add(&bea, "c1", "Mine").unwrap();
    let reply = x.reply(&bea, &thread, "Also mine").unwrap();
    x.resolve(&bea, &thread, false).unwrap();
    assert!(x.rows(Table::BoardComments).iter().all(|c| c.get("resolvedAt").is_none()));
    x.resolve(&bea, &thread, true).unwrap();
    let at = |id: &Value| {
        x.rows(Table::BoardComments).into_iter().find(|c| c["_id"] == *id).unwrap().get("resolvedAt").cloned()
    };
    let first = at(&thread).unwrap();
    x.resolve(&owner, &thread, true).unwrap();
    assert_eq!(at(&thread), Some(first));
    assert_eq!(x.read(&owner)["threads"][0]["resolvedBy"], json!("Bea"));
    // Rohan is the owner: Bea's reply goes, and her thread stays.
    x.remove(&owner, &reply).unwrap();
    assert_eq!(shape(&x.read(&owner)), json!([["c1", true, [["Bea", "Mine"]]]]));
    let list = x.read(&bea);
    assert_eq!(list["threads"][0]["comments"][0]["canRemove"], json!(true));
    assert_eq!(list["truncated"], json!(false));
}

/// What a card is called in an inbox item: its first line of words as the board stands with its later
/// changes, at most 60 characters, or "Untitled card".
#[test]
fn an_inbox_item_names_the_card_as_the_board_stands_now() {
    let x = world("board-comments-card-name");
    let owner = x.w.owner.clone();
    let (bea, _) = x.join("bea", "comment");
    let me = x.member("Rohan");
    let long = "w".repeat(70);
    let patch = json!({ "type": "patchComponent", "cardId": "c2", "cmpId": "kc2", "patch": { "text": format!("  {long}\nlater") } });
    let undo = json!({ "type": "patchComponent", "cardId": "c2", "cmpId": "kc2", "patch": { "text": "Build" } });
    x.w.ok(
        &owner,
        "boards:appendOps",
        json!({ "boardId": x.board, "ops": [{ "hid": "h1", "label": "Edit", "op": patch.to_string(), "inv": undo.to_string() }] }),
    );
    x.add(&bea, "c2", &format!("<@{me}> look")).unwrap();
    x.add(&bea, "c9", &format!("<@{me}> and here")).unwrap();
    let mut names: Vec<String> =
        x.inbox(&owner).iter().map(|i| i["source"]["name"].as_str().unwrap().to_owned()).collect();
    names.sort();
    assert_eq!(names, ["Plan: Untitled card".to_owned(), format!("Plan: {}", "w".repeat(60))]);
    assert!(x.inbox(&owner).iter().all(|i| i["n"]["kind"] == json!("mention") && i["n"]["preview"] != Value::Null));
}

/// The card's name is read from the board as it replays, so a value nested deeper than serde_json reads
/// (128 levels) in a later part leaves the first part's words to name it.
#[test]
fn a_card_holding_a_deeply_nested_value_keeps_its_name() {
    let x = world("board-comments-deep-card");
    let (bea, _) = x.join("bea", "comment");
    let me = x.member("Rohan");
    let deep = format!("{}{}", "[".repeat(130), "]".repeat(130));
    let board = format!(
        r#"{{"id":"b","name":"Plan","theme":"paper","links":[],"arrows":[],"cards":[{{"id":"c1","x":0,"y":0,"components":[{{"id":"k1","kind":"text","text":"Scope"}},{{"id":"k2","kind":"text","deep":{deep}}}],"children":[]}}]}}"#
    );
    x.w.patch(Table::Boards, x.board.as_str().unwrap(), json!({ "board": board }));
    x.add(&bea, "c1", &format!("<@{me}> look")).unwrap();
    let told = x.inbox(&x.w.owner);
    assert_eq!(told.len(), 1);
    assert_eq!(told[0]["source"]["name"], json!("Plan: Scope"));
}

/// A comment the hosted app stored without a field still lists, the field read as null.
#[test]
fn a_comment_stored_without_its_body_or_card_still_lists() {
    let x = world("board-comments-missing-field");
    let owner = x.w.owner.clone();
    let thread = x.add(&owner, "c1", "Too wide?").unwrap();
    let reply = x.reply(&owner, &thread, "Cut it").unwrap();
    x.w.patch(Table::BoardComments, thread.as_str().unwrap(), json!({ "body": null, "cardId": null }));
    x.w.patch(Table::BoardComments, reply.as_str().unwrap(), json!({ "body": null }));
    assert!(x.rows(Table::BoardComments).iter().all(|c| !c.contains_key("body")));
    assert_eq!(shape(&x.read(&owner)), json!([[null, false, [["Rohan", null], ["Rohan", null]]]]));
}

// TS: hub/tests/purge-map.test.ts:244, on a real store: a board takes its comments, and they take the inbox
// items that quote them.
#[test]
fn purging_a_board_takes_its_comments_and_what_quotes_them() {
    let x = world("board-comments-purge");
    let owner = x.w.owner.clone();
    let (bea, _) = x.join("bea", "comment");
    let me = x.member("Rohan");
    let thread = x.add(&bea, "c1", &format!("<@{me}> first")).unwrap();
    x.reply(&owner, &thread, "Seen").unwrap();
    assert_eq!(x.rows(Table::BoardComments).len(), 2);
    assert!(x.rows(Table::Notifications).iter().any(|n| n.contains_key("boardCommentId")));
    let root = Root { kind: RootKind::Board, id: x.board.as_str().unwrap().to_owned() };
    x.w.app.store.write(|w| Ok(purge(w, &root, Options { by: None, deletion_id: None })?)).unwrap();
    assert!(x.rows(Table::BoardComments).is_empty());
    assert!(!x.rows(Table::Notifications).iter().any(|n| n.contains_key("boardCommentId")));
}

// TS: boardComments.test.ts, "a guest's comment names and tells only the members their directory shows"
#[test]
fn a_guests_comment_names_and_tells_only_the_members_their_directory_shows() {
    let x = world("board-comment-directory");
    let w = &x.w;
    let project = |name: &str| w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": name }));
    let (vale, ops) = (project("Vale"), project("Ops"));
    let plan = json!({ "id": "v", "name": "Vale plan", "theme": "paper", "links": [], "arrows": [],
                       "cards": [card("c1", 0, "Scope")] })
    .to_string();
    let board = w.ok(
        &w.owner,
        "boards:create",
        json!({ "workspaceId": w.ws, "projectId": vale, "name": "Vale plan", "board": plan }),
    );
    let guest = |letters: &str, project: &Value| {
        let who = person(letters);
        w.ok(&who, "users:ensure", json!({}));
        let code = w.ok(
            &w.owner,
            "rooms:createCode",
            json!({ "workspaceId": w.ws, "projectId": project, "perms": crate::access::Perms::ALL_EDIT }),
        );
        w.ok(&who, "rooms:enter", json!({ "code": code["display"] }));
        who
    };
    let gita = guest("gita", &vale);
    guest("olu", &ops);
    // An agent on Rohan's device holds a workspace-wide grant: it sees the board, and a guest of Vale does not see it.
    let key = w.put(
        Table::ApiKeys,
        json!({ "workspaceId": w.ws, "createdBy": w.me, "perms": crate::access::Perms::ALL_EDIT }),
    );
    let codex = w.add_agent("codex@rog");
    w.patch(Table::Members, &codex, json!({ "agent": { "keyId": key } }));
    w.put(Table::Grants, json!({ "workspaceId": w.ws, "memberId": codex, "perms": crate::access::Perms::ALL_EDIT }));
    let olu = x.member("Olu");
    let told = |id: &str| {
        x.rows(Table::Notifications).into_iter().filter(|n| str_of(n, "recipientId") == id).collect::<Vec<_>>()
    };

    let body = format!("<@{}> <@{olu}> <@{codex}> scope?", w.me);
    w.ok(&gita, "boardComments:add", json!({ "boardId": board, "cardId": "c1", "body": body }));
    let rohans: Vec<String> = told(&w.me).iter().map(|n| str_of(n, "preview").to_owned()).collect();
    assert_eq!(rohans, ["@Rohan @someone @someone scope?"]);
    assert!(told(&codex).is_empty());
    // Rohan's comment naming the same agent tells it, by name.
    w.ok(
        &w.owner,
        "boardComments:add",
        json!({ "boardId": board, "cardId": "c1", "body": format!("<@{codex}> scope?") }),
    );
    let codexs: Vec<String> = told(&codex).iter().map(|n| str_of(n, "preview").to_owned()).collect();
    assert_eq!(codexs, ["@codex@rog scope?"]);
}
