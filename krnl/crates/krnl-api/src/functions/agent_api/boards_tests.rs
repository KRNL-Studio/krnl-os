//! The agent board actions, from hub/convex/agentBoards.test.ts, hub/convex/boardImages.test.ts and the
//! board parts of the other agent API tests.

use base64::Engine;
use krnl_core::{AppError, Table};
use krnl_store::{Doc, Order};
use regex::Regex;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::tests::{message, sha256, Studio, World};
use crate::functions::agent_boards::{rid, value};
use crate::functions::agent_dispatch::Reply;
use crate::functions::board_ops::replay_board;
use crate::functions::{now_ms, str_of};
use crate::storage::{self, UploadGrant, UploadRecord};

const BOT: &str = "claude@rog";

/// An owner, a full-access device key, and the agent checked in with it.
fn world(name: &str) -> (World, Studio, String) {
    let w = World::new(name);
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, BOT, "checkin", json!({}));
    (w, s, key)
}

/// `internal.agentApi.read`.
fn read(w: &World, key: &str, agent: &str, action: &str, args: Value) -> Result<Value, String> {
    let nobody = crate::Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let ctx = crate::rpc::Ctx::new(&w.app, &nobody);
    let call = super::Call { token_hash: key, agent, action, args: &args, session_id: None };
    match w.app.store.read(|r| Ok(super::handle_read(&ctx, r, &call))).unwrap() {
        Ok(super::Answered::Done(v)) => Ok(v.into_inner()),
        Ok(super::Answered::NeedsMember) => panic!("{action}: no member yet"),
        Err(e) => Err(message(e)),
    }
}

fn seen(w: &World, key: &str, id: &Value) -> Value {
    read(w, key, BOT, "board_read", json!({ "id": id })).unwrap()
}

fn refused(w: &World, key: &str, agent: &str, action: &str, args: Value) -> String {
    match w.call(key, agent, action, args) {
        Err(e) => message(e),
        Ok(v) => panic!("{action} was not refused: {v}"),
    }
}

/// Refused with a message `pattern` (a TS test's regular expression) finds.
fn refused_like(w: &World, key: &str, action: &str, args: Value, pattern: &str) {
    let m = refused(w, key, BOT, action, args);
    assert!(Regex::new(pattern).unwrap().is_match(&m), "{m:?} does not match /{pattern}/");
}

fn row(w: &World, table: Table, id: &Value) -> Doc {
    w.app.store.read(|r| r.get(table, id.as_str().unwrap())).unwrap().unwrap()
}

/// The board's stored ops, oldest first.
fn ops(w: &World, board: &Value) -> Vec<Doc> {
    w.app
        .store
        .read(|r| {
            let walk = r.scan(Table::BoardOps, &[("boardId", board.clone())], Order::Asc, None)?;
            Ok(super::names::decide(walk, usize::MAX))
        })
        .unwrap()
}

/// Jest's `toMatchObject`: every field `want` names is there and alike; lists alike item by item.
fn like(got: &Value, want: &Value) -> bool {
    match (got, want) {
        (Value::Object(g), Value::Object(e)) => e.iter().all(|(k, v)| g.get(k).is_some_and(|x| like(x, v))),
        (Value::Array(g), Value::Array(e)) => g.len() == e.len() && g.iter().zip(e).all(|(x, y)| like(x, y)),
        _ => got == want,
    }
}

#[track_caller]
fn assert_like(got: &Value, want: Value) {
    assert!(like(got, &want), "{got:#}\ndoes not match\n{want:#}");
}

fn without_nulls(x: &Value) -> Value {
    match x {
        Value::Array(a) => Value::Array(a.iter().map(without_nulls).collect()),
        Value::Object(o) => {
            Value::Object(o.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), without_nulls(v))).collect())
        }
        other => other.clone(),
    }
}

/// The board as `start` and then every op, undone newest first.
fn undone(start: &str, stored: &[Doc]) -> Value {
    let mut list: Vec<String> = stored.iter().map(|o| str_of(o, "op").to_owned()).collect();
    list.extend(stored.iter().rev().map(|o| str_of(o, "inv").to_owned()));
    without_nulls(&value(&replay_board(start, &list).unwrap()).unwrap())
}

fn card_of(board: &Value, id: &Value) -> Value {
    board["cards"].as_array().unwrap().iter().find(|c| &c["id"] == id).cloned().unwrap_or(Value::Null)
}

fn pairs(arrows: &Value) -> Vec<(Value, Value)> {
    arrows.as_array().unwrap().iter().map(|a| (a["from"].clone(), a["to"].clone())).collect()
}

fn ids(list: &Value) -> Vec<Value> {
    list.as_array().unwrap().iter().map(|x| x["id"].clone()).collect()
}

fn plan() -> Value {
    json!({
        "name": "Launch plan",
        "cards": [
            { "key": "head", "title": "Launch in three steps", "bare": true, "textSize": "l" },
            { "key": "scope", "title": "Scope", "text": "What ships on day one", "fill": "butter" },
            { "key": "build", "title": "Build", "checklist": ["API", { "text": "Canvas", "done": true }], "fill": "sky", "width": 420 },
            {
                "key": "tell",
                "headline": "Tell people",
                "fill": "green",
                "parts": [
                    { "kind": "link", "url": "https://example.com/notes", "title": "Release notes" },
                    { "kind": "toggle", "text": "Channels", "parts": [{ "kind": "bullets", "items": ["Blog", "Email"] }] },
                ],
            },
        ],
        "arrows": [{ "from": "scope", "to": "build" }, { "from": "build", "to": 3 }],
    })
}

// TS: hub/convex/agentBoards.test.ts:66
#[test]
fn an_agent_builds_a_plan_board_and_reads_every_part_of_it_back_with_ids() {
    let (w, _, key) = world("boards-plan");
    let made = w.ok(&key, BOT, "board_create", plan());
    let keys = &made["keys"];
    let mut names: Vec<&String> = keys.as_object().unwrap().keys().collect();
    names.sort();
    assert_eq!(names, ["build", "head", "scope", "tell"]);
    assert_eq!(made["cards"], json!(["head", "scope", "build", "tell"].map(|k| keys[k].clone())));
    assert_like(
        &made["arrows"],
        json!([{ "from": keys["scope"], "to": keys["build"] }, { "from": keys["build"], "to": keys["tell"] }]),
    );

    let board = seen(&w, &key, &made["id"]);
    let card = |k: &str| card_of(&board, &keys[k]);
    assert_like(
        &card("head"),
        json!({ "bare": true, "border": false, "parts": [{ "kind": "title", "text": "Launch in three steps", "textSize": "l" }] }),
    );
    assert_like(
        &card("scope"),
        json!({ "fill": "butter", "border": true, "width": 380, "height": "hug", "text": "Scope\nWhat ships on day one" }),
    );
    assert_like(
        &card("build"),
        json!({ "fill": "sky", "width": 420,
                "parts": [{ "kind": "title" }, { "kind": "checklist", "items": ["API", "Canvas"], "done": [false, true] }] }),
    );
    // Toggle contents and link addresses are read, not dropped.
    let tell = card("tell");
    assert_eq!(tell["fill"], "sage");
    assert_like(
        &tell["parts"][1],
        json!({ "kind": "link", "url": "https://example.com/notes", "title": "Release notes" }),
    );
    assert_like(
        &tell["parts"][2],
        json!({ "kind": "toggle", "text": "Channels", "open": true, "parts": [{ "kind": "bullets", "items": ["Blog", "Email"] }] }),
    );
    assert!(tell["text"].as_str().unwrap().contains("• Email"));
    for c in board["cards"].as_array().unwrap() {
        for p in c["parts"].as_array().unwrap() {
            assert!(p["id"].as_str().unwrap().starts_with('k'), "{p}");
        }
    }
    assert_eq!(ids(&board["arrows"]), ids(&made["arrows"]));
}

// TS: hub/convex/agentBoards.test.ts:110
#[test]
fn board_add_joins_new_cards_to_existing_and_nested_ones_by_key_place_or_id_and_arrows_can_come_alone() {
    let (w, _, key) = world("boards-add");
    let made = w.ok(&key, BOT, "board_create", plan());
    let keys = &made["keys"];
    // A card inside another, as the canvas can make; its id is found like any other.
    let mut stored: Value = serde_json::from_str(str_of(&row(&w, Table::Boards, &made["id"]), "board")).unwrap();
    stored["cards"][1]["children"].as_array_mut().unwrap().push(json!({
        "id": "cnested",
        "width": { "mode": "hug" },
        "height": { "mode": "hug" },
        "chrome": { "background": true, "border": true, "fill": "white" },
        "components": [{ "id": "knested", "kind": "text", "text": "Inside scope" }],
        "children": [],
    }));
    w.patch(Table::Boards, made["id"].as_str().unwrap(), json!({ "board": stored.to_string() }));
    let nested = json!("cnested");
    let before = seen(&w, &key, &made["id"]);
    assert_like(&card_of(&before, &nested), json!({ "parent": keys["scope"], "text": "Inside scope" }));

    let added = w.ok(
        &key,
        BOT,
        "board_add",
        json!({
            "id": made["id"],
            "cards": [{ "key": "review", "title": "Review", "x": 900, "y": 40 }, { "title": "Ship it" }],
            "arrows": [{ "from": keys["tell"], "to": "review" }, { "from": "review", "to": 1 }, { "from": nested, "to": "0" }],
        }),
    );
    let (first, second) = (&added["added"][0], &added["added"][1]);
    assert_eq!(added["keys"], json!({ "review": first }));
    assert_eq!(
        pairs(&added["arrows"]),
        [(keys["tell"].clone(), first.clone()), (first.clone(), second.clone()), (nested.clone(), first.clone())]
    );

    // Arrows alone, with no cards; an arrow that is already there is reused, not doubled.
    let joined = w.ok(
        &key,
        BOT,
        "board_add",
        json!({ "id": made["id"], "arrows": [{ "from": keys["head"], "to": keys["scope"] }], "link": [{ "from": first, "to": second }] }),
    );
    assert_eq!(joined["added"], json!([]));
    assert_like(&joined["arrows"][1], json!({ "existed": true, "id": added["arrows"][1]["id"] }));
    let after = seen(&w, &key, &made["id"]);
    assert_eq!(after["arrows"].as_array().unwrap().len(), 2 + 3 + 1);
    assert_like(&card_of(&after, first), json!({ "x": 900, "y": 40 }));

    refused_like(
        &w,
        &key,
        "board_add",
        json!({ "id": made["id"], "arrows": [{ "from": "review", "to": keys["scope"] }] }),
        r"arrows\[0\]\.from: no card .{1,2}review",
    );
    refused_like(
        &w,
        &key,
        "board_add",
        json!({ "id": made["id"], "cards": [{ "key": keys["scope"], "title": "Clash" }] }),
        "already the id of a card",
    );
    refused_like(&w, &key, "board_add", json!({ "id": made["id"] }), "Give cards, arrows or both");
}

// TS: hub/convex/agentBoards.test.ts:171
#[test]
fn board_edit_changes_words_ticks_colours_sizes_places_parts_and_arrows_and_each_change_undoes() {
    let (w, _, key) = world("boards-edit");
    let made = w.ok(&key, BOT, "board_create", plan());
    let keys = &made["keys"];
    let start = str_of(&row(&w, Table::Boards, &made["id"]), "board").to_owned();
    let board = seen(&w, &key, &made["id"]);
    let card = |k: &str| card_of(&board, &keys[k]);
    let toggle = card("tell")["parts"][2].clone();

    let done = w.ok(
        &key,
        BOT,
        "board_edit",
        json!({
            "id": made["id"],
            "edits": [
                { "op": "text", "card": keys["scope"], "part": card("scope")["parts"][1]["id"], "text": "Day one: boards and agents" },
                { "op": "tick", "card": keys["build"], "item": "api" },
                { "op": "tick", "card": keys["build"], "item": 1, "done": false },
                { "op": "items", "card": keys["build"], "items": ["API", "Canvas", "Docs"] },
                { "op": "style", "card": keys["scope"], "fill": "pink", "border": false, "textSize": "s" },
                { "op": "resize", "card": keys["build"], "width": "hug", "height": 300 },
                { "op": "move", "card": keys["head"], "x": -400, "y": 0 },
                { "op": "add_part", "card": keys["tell"], "inside": toggle["id"], "kind": "text", "text": "Post in #launch", "index": 0 },
                { "op": "move_part", "card": keys["tell"], "part": card("tell")["parts"][1]["id"], "index": 0 },
                { "op": "connect", "from": keys["head"], "to": keys["scope"] },
                { "op": "connect", "from": keys["scope"], "to": keys["build"] },
                { "op": "disconnect", "from": keys["build"], "to": keys["tell"] },
                { "op": "delete", "card": keys["tell"] },
            ],
        }),
    );
    let done_ops: Vec<&str> = done["edits"].as_array().unwrap().iter().map(|e| e["op"].as_str().unwrap()).collect();
    assert_eq!(
        done_ops,
        [
            "text",
            "tick",
            "tick",
            "items",
            "style",
            "resize",
            "move",
            "add_part",
            "move_part",
            "connect",
            "connect",
            "disconnect",
            "delete"
        ]
    );
    assert_like(&done["edits"][10], json!({ "existed": true }));
    assert!(done["edits"][7]["part"].as_str().unwrap().starts_with('k'));

    let after = seen(&w, &key, &made["id"]);
    let now = |k: &str| card_of(&after, &keys[k]);
    assert_like(
        &now("scope"),
        json!({ "fill": "blush", "border": false,
                "parts": [{ "textSize": "s" }, { "text": "Day one: boards and agents", "textSize": "s" }] }),
    );
    // Ticks follow their item: Canvas was unticked by place, and API ticked by its text.
    assert_like(
        &now("build"),
        json!({ "width": "hug", "height": 300, "parts": [{}, { "items": ["API", "Canvas", "Docs"], "done": [true, false, false] }] }),
    );
    assert_like(&now("head"), json!({ "x": -400, "y": 0 }));
    assert!(now("tell").is_null());
    assert_eq!(
        pairs(&after["arrows"]),
        [(keys["scope"].clone(), keys["build"].clone()), (keys["head"].clone(), keys["scope"].clone())]
    );

    // One call is one step in the History tab: its ops share a group and a label.
    let stored = ops(&w, &made["id"]);
    let groups: std::collections::HashSet<&str> =
        stored.iter().map(|o| str_of(o, "hid").split('~').next().unwrap()).collect();
    assert_eq!(groups.len(), 1);
    let labels: std::collections::HashSet<&str> = stored.iter().map(|o| str_of(o, "label")).collect();
    assert_eq!(labels, ["Edit board"].into());
    // Every op carries its inverse: undone newest first, the board is as it was. A card the canvas had
    // not placed yet comes back with a null place, which the canvas reads as not placed.
    assert_eq!(undone(&start, &stored), serde_json::from_str::<Value>(&start).unwrap());
}

// TS: hub/convex/agentBoards.test.ts:246
#[test]
fn an_agent_frames_cards_renames_the_frame_changes_its_cards_and_removes_it_each_undoing_as_one_step() {
    let (w, _, key) = world("boards-frames");
    let made = w.ok(&key, BOT, "board_create", plan());
    let id = &made["id"];
    let cards = ids(&seen(&w, &key, id)["cards"]);
    let edit = |e: Value| w.call(&key, BOT, "board_edit", json!({ "id": id, "edits": [e] }));

    let added = edit(json!({ "op": "frame", "name": " Launch ", "cards": [cards[0], cards[1], cards[0]] })).unwrap();
    let frame_id = added["edits"][0]["frame"].clone();
    assert_eq!(
        seen(&w, &key, id)["frames"],
        json!([{ "id": frame_id, "name": "Launch", "cards": [cards[0], cards[1]] }])
    );

    edit(json!({ "op": "edit_frame", "frame": "Launch", "name": "Talk" })).unwrap();
    edit(json!({ "op": "edit_frame", "frame": frame_id, "cards": [cards[1]] })).unwrap();
    assert_eq!(seen(&w, &key, id)["frames"], json!([{ "id": frame_id, "name": "Talk", "cards": [cards[1]] }]));

    let no = |e: Value, pattern: &str| {
        refused_like(&w, &key, "board_edit", json!({ "id": id, "edits": [e] }), pattern);
    };
    no(json!({ "op": "frame", "name": "x", "cards": ["nope"] }), r"cards\[0\].*no card .*nope");
    no(json!({ "op": "frame", "cards": [cards[0]] }), r"edits\[0\]\.name");
    no(json!({ "op": "edit_frame", "frame": frame_id }), "give name, cards or both");
    no(json!({ "op": "remove_frame", "frame": "Nothing" }), "no frame .*Nothing");

    edit(json!({ "op": "remove_frame", "frame": "Talk" })).unwrap();
    assert!(seen(&w, &key, id).get("frames").is_none());

    // Four calls, four changes, and each one's inverse puts back what was there.
    let stored = ops(&w, id);
    let frames: Vec<&Doc> = stored
        .iter()
        .filter(|o| serde_json::from_str::<Value>(str_of(o, "op")).unwrap()["type"] == "setFrame")
        .collect();
    let labels: Vec<&str> = frames.iter().map(|o| str_of(o, "label")).collect();
    assert_eq!(labels, ["Frame cards", "Rename frame", "Change frame", "Remove frame"]);
    let inverse = |o: &Doc| serde_json::from_str::<Value>(str_of(o, "inv")).unwrap();
    assert_eq!(inverse(frames[0]), json!({ "type": "setFrame", "frameId": frame_id }));
    assert_like(
        &inverse(frames[3])["frame"],
        json!({ "id": frame_id, "name": "Talk", "members": [{ "cardId": cards[1] }] }),
    );
}

// TS: hub/convex/agentBoards.test.ts:275
#[test]
fn board_edit_is_all_or_nothing_and_names_the_edit_and_field_it_refuses() {
    let (w, _, key) = world("boards-all-or-nothing");
    let made = w.ok(&key, BOT, "board_create", plan());
    let keys = &made["keys"];
    let before = ops(&w, &made["id"]).len();
    let scope = &keys["scope"];
    let cases = [
        (
            json!([{ "op": "text", "card": keys["head"], "text": "fine" }, { "op": "paint", "card": scope }]),
            r"edits\[1\]\.op: must be one of",
        ),
        (json!([{ "op": "text", "card": "cnope", "text": "x" }]), r"edits\[0\]\.card: no card .{1,2}cnope"),
        (json!([{ "op": "text", "card": scope, "text": "x" }]), r"edits\[0\]\.part: card \S+ has 2 parts"),
        (json!([{ "op": "tick", "card": keys["build"], "item": "Nothing" }]), r"edits\[0\]\.item: no item"),
        (
            json!([{ "op": "style", "card": scope, "fill": "purple" }]),
            r"edits\[0\]\.fill: must be one of white, butter, sage, sky, blush, paper",
        ),
        (json!([{ "op": "resize", "card": scope, "width": 5 }]), r"edits\[0\]\.width: must be from 180 to 1200"),
        (json!([{ "op": "move", "card": scope, "x": 1 }]), r"edits\[0\]: needs x and y"),
        (json!([{ "op": "connect", "from": scope, "to": scope }]), "an arrow needs two different cards"),
        (
            json!([{ "op": "add_part", "card": scope, "kind": "text", "items": ["x"] }]),
            r"edits\[0\]\.items: not a field here",
        ),
        (
            json!([{ "op": "text", "card": scope, "part": "k", "text": "x", "colour": "red" }]),
            r"edits\[0\]\.colour: not a field here",
        ),
        (json!([null]), r"edits\[0\]: must be an object, not null"),
    ];
    for (edits, error) in cases {
        refused_like(&w, &key, "board_edit", json!({ "id": made["id"], "edits": edits }), error);
    }
    assert_eq!(ops(&w, &made["id"]).len(), before);
    assert_eq!(card_of(&seen(&w, &key, &made["id"]), scope)["text"], "Scope\nWhat ships on day one");
}

// TS: hub/convex/agentBoards.test.ts:309
#[test]
fn cards_are_checked_field_by_field_nothing_is_cut_short_dropped_or_turned_into_object_object() {
    let (w, _, key) = world("boards-cards");
    let make = |cards: Value| json!({ "name": "Checks", "cards": cards });
    let no = |cards: Value, pattern: &str| refused_like(&w, &key, "board_create", make(cards), pattern);
    no(json!([{ "title": "One" }, null]), r"cards\[1\]: must be an object, not null");
    no(json!([{ "title": "x".repeat(301) }]), r"cards\[0\]\.title is 301 characters; the limit is 300");
    no(json!([{ "bullets": vec!["b"; 51] }]), r"cards\[0\]\.bullets has 51 items; the limit is 50");
    no(json!([{ "checklist": [{ "label": "x" }] }]), r"cards\[0\]\.checklist\[0\]\.label: not a field here");
    no(json!([{ "bullets": [{ "text": "x" }] }]), r"cards\[0\]\.bullets\[0\]: must be text");
    no(json!([{ "title": "x", "colour": "red" }]), r"cards\[0\]\.colour: not a field here");
    no(json!([{ "title": "x", "fill": "purple" }]), r"cards\[0\]\.fill: must be one of");
    no(json!([{ "title": "x", "x": 3 }]), "give both x and y");
    no(json!([{ "key": "7", "title": "x" }]), r"cards\[0\]\.key: must not be only digits");
    no(json!([{ "link": "javascript:alert(1)" }]), r"cards\[0\]\.link\.url: must be a web address");
    no(
        json!([{ "parts": [{ "kind": "toggle", "text": "t", "parts": [{ "kind": "text" }] }] }]),
        r"cards\[0\]\.parts\[0\]\.parts\[0\]\.text: is required",
    );
    no(
        json!(vec![json!({ "title": "x" }); 201]),
        r"cards has 201 items; the limit is 200\. Add the rest with board_add",
    );
    // Checklist items given as objects keep their text and ticks.
    let ok = w.ok(&key, BOT, "board_create", make(json!([{ "checklist": ["a", { "text": "b", "done": true }] }])));
    assert_eq!(ok["cards"].as_array().unwrap().len(), 1);
}

// TS: hub/convex/agentBoards.test.ts:339
#[test]
fn older_prompts_still_work_a_theme_is_accepted_and_kept_and_ink_is_grey() {
    let (w, _, key) = world("boards-theme");
    let made = w.ok(
        &key,
        BOT,
        "board_create",
        json!({ "name": "Old style", "theme": "marker", "cards": [{ "title": "Ink", "fill": "ink" }] }),
    );
    assert_eq!(row(&w, Table::Boards, &made["id"])["theme"], "marker");
    assert_eq!(seen(&w, &key, &made["id"])["cards"][0]["fill"], "paper");
}

// TS: hub/convex/agentBoards.test.ts:350
#[test]
fn a_name_that_two_boards_share_is_refused_the_id_still_finds_each() {
    let (w, _, key) = world("boards-names");
    let first = w.ok(&key, BOT, "board_create", json!({ "name": "Roadmap", "cards": [{ "title": "One" }] }));
    w.ok(&key, BOT, "board_create", json!({ "name": "roadmap", "cards": [{ "title": "Two" }] }));
    let m = read(&w, &key, BOT, "board_read", json!({ "id": "Roadmap" })).unwrap_err();
    assert!(m.contains("More than one board is called"), "{m}");
    refused_like(
        &w,
        &key,
        "board_add",
        json!({ "id": "ROADMAP", "cards": [{ "title": "Three" }] }),
        "More than one board is called",
    );
    assert_eq!(seen(&w, &key, &first["id"])["cards"][0]["text"], "One");
    w.ok(&key, BOT, "board_create", json!({ "name": "Only one", "cards": [{ "title": "Here" }] }));
    assert_eq!(seen(&w, &key, &json!("only one"))["cards"][0]["text"], "Here");
}

// TS: hub/convex/agentBoards.test.ts:363
#[test]
fn a_board_never_grows_past_what_a_snapshot_can_hold() {
    let (w, _, key) = world("boards-size");
    let made = w.ok(&key, BOT, "board_create", json!({ "name": "Big", "cards": [{ "title": "Start" }] }));
    let before = ops(&w, &made["id"]).len();
    let huge: Vec<Value> =
        (0..46).map(|i| json!({ "title": format!("Card {i}"), "code": "x".repeat(20000) })).collect();
    let add = |cards: &[Value]| w.call(&key, BOT, "board_add", json!({ "id": made["id"], "cards": cards }));
    let m = message(add(&huge).unwrap_err());
    assert!(m.contains("over the 900000 it can hold"), "{m}");
    assert_eq!(ops(&w, &made["id"]).len(), before);
    // Half of it fits.
    add(&huge[..23]).unwrap();
    let m = message(add(&huge[..23]).unwrap_err());
    assert!(m.contains("over the 900000"), "{m}");
}

// TS: hub/convex/agentBoards.test.ts:375
#[test]
fn a_long_run_of_agent_changes_is_folded_into_the_snapshot_and_the_canvas_still_opens_the_same_board() {
    let (w, _, key) = world("boards-fold");
    let made = w.ok(&key, BOT, "board_create", json!({ "name": "Busy", "cards": [{ "key": "a", "title": "A" }] }));
    for i in 0..2 {
        let cards: Vec<Value> = (0..160).map(|j| json!({ "title": format!("Card {i}.{j}") })).collect();
        w.ok(&key, BOT, "board_add", json!({ "id": made["id"], "cards": cards }));
    }
    let before = seen(&w, &key, &made["id"]);
    w.ok(
        &key,
        BOT,
        "board_edit",
        json!({ "id": made["id"], "edits": [{ "op": "text", "card": made["cards"][0], "text": "A, renamed" }] }),
    );
    let load = w.ui("boards:load", json!({ "boardId": made["id"] }));
    assert!(load["snapshotAt"].as_f64().unwrap() > 0.0);
    let tail = w.ui("boards:ops", json!({ "boardId": made["id"], "after": load["snapshotAt"] }));
    let tail: Vec<String> = tail.as_array().unwrap().iter().map(|o| o["op"].as_str().unwrap().to_owned()).collect();
    assert_eq!(tail.len(), 1);
    let opened = value(&replay_board(load["board"].as_str().unwrap(), &tail).unwrap()).unwrap();
    assert_eq!(opened["cards"].as_array().unwrap().len(), before["cards"].as_array().unwrap().len());
    assert_eq!(seen(&w, &key, &made["id"])["cards"][0]["text"], "A, renamed");
}

// TS: hub/convex/agentBoards.test.ts:397
#[test]
fn a_part_can_link_to_another_board_the_agent_can_see_by_name() {
    let (w, _, key) = world("boards-link");
    let target = w.ok(&key, BOT, "board_create", json!({ "name": "Research", "cards": [{ "title": "Notes" }] }));
    let made = w.ok(
        &key,
        BOT,
        "board_create",
        json!({ "name": "Index", "cards": [{ "title": "See", "parts": [{ "kind": "board", "board": "Research" }] }] }),
    );
    let part = seen(&w, &key, &made["id"])["cards"][0]["parts"][1].clone();
    assert_like(&part, json!({ "kind": "board", "board": { "name": "Research" } }));
    assert!(part["board"]["key"].as_str().unwrap().starts_with('b'));
    refused_like(
        &w,
        &key,
        "board_edit",
        json!({ "id": made["id"], "edits": [{ "op": "add_part", "card": made["cards"][0], "kind": "board", "board": "Nowhere" }] }),
        "No board .{1,2}Nowhere",
    );
    assert!(target["id"].is_string());
}

// TS: hub/convex/agentBoards.test.ts:416. The core has no OAuth grants or remoteCall/remoteRead, so a
// full device key stands in for the write grant and a read-only workspace key for the read grant; the
// read key's refusal is the core's own wording for a read-only key, not "write scope".
#[test]
fn a_key_with_write_access_can_build_and_edit_boards_and_a_read_only_one_cannot() {
    let (w, s, key) = world("boards-scopes");
    let vale = w.project(&s, "Vale");
    let made = w.ok(
        &key,
        BOT,
        "board_create",
        json!({ "project": "Vale", "name": "From Claude.ai", "cards": [{ "key": "a", "title": "One" }, { "key": "b", "title": "Two" }],
                "arrows": [{ "from": "a", "to": "b" }] }),
    );
    w.ok(
        &key,
        BOT,
        "board_edit",
        json!({ "id": made["id"], "edits": [{ "op": "style", "card": made["keys"]["a"], "fill": "sage" }] }),
    );
    let (reader, read_key) = w.key(&s, "Reader");
    w.patch(Table::ApiKeys, &reader, json!({ "scope": { "projects": [vale], "level": "read", "expiresAt": 4.0e12 } }));
    w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "kind": "agent", "name": "reader", "role": "member",
                "agent": { "runtime": "local", "keyId": reader, "createdBy": s.owner } }),
    );
    let Reply::Result(read_back) = w.dispatch(&read_key, "codex@test", "board_read", json!({ "id": made["id"] }))
    else {
        panic!("the read key cannot read the board")
    };
    assert_eq!(read_back["cards"][0]["fill"], "sage");
    let Reply::Refused { code, message, .. } = w.dispatch(
        &read_key,
        "codex@test",
        "board_edit",
        json!({ "id": made["id"], "edits": [{ "op": "delete", "card": made["keys"]["a"] }] }),
    ) else {
        panic!("a read-only key edited a board")
    };
    assert_eq!(code, "forbidden");
    assert_eq!(message, "level: this workspace API key is read-only, so it cannot use board_edit");
}

// TS: hub/convex/agentBoards.test.ts:473
#[test]
fn an_agent_draws_a_decision_diagram_with_shapes_changes_one_and_reads_them_back() {
    let (w, _, key) = world("boards-shapes");
    let made = w.ok(
        &key,
        BOT,
        "board_create",
        json!({
            "name": "Release flow",
            "cards": [
                { "key": "start", "text": "Build ready", "shape": "ellipse" },
                { "key": "ask", "text": "Tests pass?", "shape": "diamond", "width": 330, "fill": "yellow" },
                { "key": "ship", "text": "Ship it", "shape": "rectangle" },
                { "key": "note", "text": "A plain card" },
            ],
            "arrows": [{ "from": "start", "to": "ask" }, { "from": "ask", "to": "ship" }],
        }),
    );
    let keys = &made["keys"];
    let board = seen(&w, &key, &made["id"]);
    let card = |k: &str| card_of(&board, &keys[k]);
    assert_like(&card("start"), json!({ "shape": "ellipse", "width": 200, "height": 120 }));
    // A wider diamond keeps its proportions.
    assert_like(&card("ask"), json!({ "shape": "diamond", "width": 330, "height": 225, "fill": "butter" }));
    assert_like(&card("ship"), json!({ "shape": "rectangle", "width": 200, "height": 110 }));
    assert!(card("note").get("shape").is_none());
    assert_eq!(board["arrows"].as_array().unwrap().len(), 2);

    let start = str_of(&row(&w, Table::Boards, &made["id"]), "board").to_owned();
    let before = ops(&w, &made["id"]).len();
    w.ok(
        &key,
        BOT,
        "board_edit",
        json!({ "id": made["id"], "edits": [
            { "op": "style", "card": keys["note"], "shape": "diamond" },
            { "op": "style", "card": keys["start"], "shape": "none" },
            { "op": "style", "card": keys["ship"], "shape": "rectangle" },
        ] }),
    );
    let after = seen(&w, &key, &made["id"]);
    assert_eq!(card_of(&after, &keys["note"])["shape"], "diamond");
    assert!(card_of(&after, &keys["start"]).get("shape").is_none());
    // The same shape again is no change, so it writes nothing.
    let stored = ops(&w, &made["id"])[before..].to_vec();
    assert_eq!(stored.len(), 2);
    // Undone, the board is as it was, shape and all.
    assert_eq!(undone(&start, &stored), undone(&start, &[]));

    refused_like(
        &w,
        &key,
        "board_add",
        json!({ "id": made["id"], "cards": [{ "text": "x", "shape": "star" }] }),
        r"cards\[0\]\.shape: must be one of rectangle, ellipse, diamond, not",
    );
    refused_like(
        &w,
        &key,
        "board_add",
        json!({ "id": made["id"], "cards": [{ "text": "x", "shape": "ellipse", "bare": true }] }),
        "no outline to draw a shape with",
    );
}

// TS: hub/convex/agentBoards.test.ts:526
#[test]
fn a_frame_a_person_draws_is_read_back_by_an_agent_with_its_name_and_cards() {
    let (w, _, key) = world("boards-person-frame");
    let made = w.ok(
        &key,
        BOT,
        "board_create",
        json!({ "name": "Talk", "cards": [
            { "key": "intro", "text": "Hello" }, { "key": "why", "text": "Why it matters" }, { "key": "how", "text": "How it works" },
        ] }),
    );
    let keys = &made["keys"];
    assert!(seen(&w, &key, &made["id"]).get("frames").is_none());
    let frame = json!({ "name": "Opening", "members": [{ "cardId": keys["intro"] }, { "cardId": keys["why"] }] });
    w.ui(
        "boards:appendOps",
        json!({ "boardId": made["id"], "ops": [{
            "hid": "h-frame",
            "label": "Frame cards",
            "op": json!({ "type": "setFrame", "frameId": "f1", "frame": frame }).to_string(),
            "inv": json!({ "type": "setFrame", "frameId": "f1" }).to_string(),
        }] }),
    );
    assert_eq!(
        seen(&w, &key, &made["id"])["frames"],
        json!([{ "id": "f1", "name": "Opening", "cards": [keys["intro"], keys["why"]] }])
    );
}

// ------------------------------------------------------------ board images

/// A stored upload, granted to `board` as the upload link would grant it: the board's editor.
fn upload(w: &World, bytes: &str, content_type: &str, board: &Value) -> String {
    let b = row(w, Table::Boards, board);
    let (ws, by) = (str_of(&b, "workspaceId").to_owned(), str_of(&b, "createdBy").to_owned());
    let grant = UploadGrant { target: board.as_str().unwrap().into(), owner: by.clone(), workspace: ws.clone() };
    stored(w, bytes, content_type, &ws, &by, Some(grant))
}

fn stored(w: &World, bytes: &str, content_type: &str, ws: &str, owner: &str, grant: Option<UploadGrant>) -> String {
    let path = format!("test-{}", rid(""));
    let record = UploadRecord {
        path: path.clone(),
        store: "postgres".into(),
        key: path.clone(),
        workspace_id: ws.into(),
        owner: owner.into(),
        size: bytes.len() as u64,
        sha256: base64::engine::general_purpose::STANDARD.encode(Sha256::digest(bytes.as_bytes())),
        content_type: Some(content_type.into()),
        grant,
    };
    w.app
        .store
        .write(|db| {
            storage::put_bytes(db, &path, bytes.as_bytes())?;
            storage::record_upload(db, &record)
        })
        .unwrap()
}

fn still_stored(w: &World, id: &str) -> bool {
    w.app.store.read(|r| r.get(Table::Storage, id)).unwrap().is_some()
}

// TS: hub/convex/boardImages.test.ts:30
#[test]
fn an_agent_puts_a_screenshot_on_a_board_as_a_captioned_card_joined_by_an_arrow() {
    let (w, _, key) = world("images-place");
    let board = w.ok(
        &key,
        BOT,
        "board_create",
        json!({ "name": "Customer flow", "cards": [{ "key": "start", "title": "Landing page" }] }),
    );
    let start = seen(&w, &key, &board["id"])["cards"][0]["id"].clone();

    let storage_id = upload(&w, "fake-png-bytes", "image/png", &board["id"]);
    let placed = w.ok(
        &key,
        BOT,
        "board_image",
        json!({ "id": board["id"], "storageId": storage_id, "title": "Free review result", "text": "Score and fixes",
                "after": start, "width": 420 }),
    );
    assert!(Regex::new(r"^[a-f0-9]{40}\.png$").unwrap().is_match(placed["media"].as_str().unwrap()), "{placed}");
    assert_eq!(placed["arrows"], 1);

    let after = seen(&w, &key, &board["id"]);
    let texts: Vec<&str> = after["cards"].as_array().unwrap().iter().map(|c| c["text"].as_str().unwrap()).collect();
    assert!(texts.contains(&"Free review result\nScore and fixes"), "{texts:?}");
    assert!(pairs(&after["arrows"]).contains(&(start.clone(), placed["card"].clone())));

    // The same picture again reuses the stored media; a later card can link to the image card.
    let again = w.ok(
        &key,
        BOT,
        "board_image",
        json!({ "id": board["id"], "storageId": upload(&w, "fake-png-bytes", "image/png", &board["id"]), "title": "Same screen",
                "after": placed["card"] }),
    );
    assert_eq!(again["media"], placed["media"]);

    // board_add can reuse a board's image and link to cards that so far exist only as ops.
    let added = w.ok(
        &key,
        BOT,
        "board_add",
        json!({ "id": board["id"], "cards": [{ "image": placed["media"], "title": "Reused" }],
                "link": [{ "from": again["card"], "to": placed["card"] }] }),
    );
    assert_eq!(added["added"].as_array().unwrap().len(), 1);
}

// TS: hub/convex/boardImages.test.ts:54
#[test]
fn board_images_refuse_non_images_unknown_media_unknown_cards_and_new_boards_with_images() {
    let (w, _, key) = world("images-refusals");
    let board = w.ok(&key, BOT, "board_create", json!({ "name": "Flow", "cards": [{ "title": "One" }] }));
    let id = &board["id"];
    let pdf = upload(&w, "%PDF-1.7", "application/pdf", id);
    refused_like(&w, &key, "board_image", json!({ "id": id, "storageId": pdf }), "not a PNG, JPEG, GIF or WebP");
    let jpeg = upload(&w, "img", "image/jpeg", id);
    refused_like(
        &w,
        &key,
        "board_image",
        json!({ "id": id, "storageId": jpeg, "after": "c-missing" }),
        r"after\.from: no card .{1,2}c-missing",
    );
    let unknown = format!("{}.png", "a".repeat(40));
    refused_like(
        &w,
        &key,
        "board_add",
        json!({ "id": id, "cards": [{ "image": unknown }] }),
        r"cards\[0\]\.image: no image",
    );
    refused_like(
        &w,
        &key,
        "board_add",
        json!({ "id": id, "cards": [{ "image": "../etc/passwd" }] }),
        "board media name",
    );
    refused_like(&w, &key, "board_create", json!({ "name": "Bad", "cards": [{ "image": unknown }] }), "no images yet");
}

// TS: hub/convex/boardImages.test.ts:70
#[test]
fn an_upload_claimed_by_one_board_cannot_be_placed_on_another() {
    let (w, _, key) = world("images-claimed");
    let first = w.ok(&key, BOT, "board_create", json!({ "name": "First", "cards": [{ "title": "A" }] }));
    let second = w.ok(&key, BOT, "board_create", json!({ "name": "Second", "cards": [{ "title": "B" }] }));
    let storage_id = upload(&w, "screen", "image/webp", &first["id"]);
    w.ok(&key, BOT, "board_image", json!({ "id": first["id"], "storageId": storage_id, "title": "Mine" }));
    refused_like(
        &w,
        &key,
        "board_image",
        json!({ "id": second["id"], "storageId": storage_id, "title": "Not mine" }),
        "another board",
    );
}

// TS: hub/convex/boardImages.test.ts:79
#[test]
fn an_agent_reads_a_board_with_every_unsaved_edit_deletion_and_checklist_tick_not_only_additions() {
    let (w, _, key) = world("images-unsaved");
    let board = w.ok(
        &key,
        BOT,
        "board_create",
        json!({ "name": "Launch",
                "cards": [{ "key": "a", "title": "Plan", "text": "Old words" }, { "key": "b", "checklist": ["Ship", "Tell people"] },
                          { "key": "c", "title": "Scrap" }],
                "arrows": [{ "from": "a", "to": "b" }, { "from": "b", "to": "c" }] }),
    );
    let stored: Value = serde_json::from_str(str_of(&row(&w, Table::Boards, &board["id"]), "board")).unwrap();
    let (plan, list, scrap) = (&stored["cards"][0], &stored["cards"][1], &stored["cards"][2]);
    let text_part = plan["components"].as_array().unwrap().iter().find(|k| k["kind"] == "text").unwrap()["id"].clone();
    let list_part = list["components"][0]["id"].clone();
    let op = |v: Value| json!({ "hid": rid(""), "label": "edit", "op": v.to_string(), "inv": "{\"type\":\"noop\"}" });
    w.ui(
        "boards:appendOps",
        json!({ "boardId": board["id"], "ops": [
            op(json!({ "type": "patchComponent", "cardId": plan["id"], "cmpId": text_part, "patch": { "text": "New words" } })),
            op(json!({ "type": "patchComponent", "cardId": list["id"], "cmpId": list_part, "patch": { "done": [true, false] } })),
            op(json!({ "type": "deleteCard", "cardId": scrap["id"] })),
        ] }),
    );
    let after = seen(&w, &key, &board["id"]);
    let texts: Vec<&str> = after["cards"].as_array().unwrap().iter().map(|c| c["text"].as_str().unwrap()).collect();
    assert_eq!(texts, ["Plan\nNew words", "[x] Ship\n[ ] Tell people"]);
    assert_eq!(pairs(&after["arrows"]), [(plan["id"].clone(), list["id"].clone())]);
}

// TS: hub/convex/boardImages.test.ts:104
#[test]
fn a_duplicate_picture_never_deletes_the_copy_another_board_is_using() {
    let (w, _, key) = world("images-duplicate");
    let same = "identical-screenshot";
    let a = w.ok(&key, BOT, "board_create", json!({ "name": "Board A", "cards": [{ "title": "A" }] }));
    let b = w.ok(&key, BOT, "board_create", json!({ "name": "Board B", "cards": [{ "title": "B" }] }));
    // Each board gets its own upload of the same bytes; both are claimed.
    let for_a = upload(&w, same, "image/png", &a["id"]);
    w.ok(&key, BOT, "board_image", json!({ "id": a["id"], "storageId": for_a, "title": "Copy A" }));
    let b_storage = upload(&w, same, "image/png", &b["id"]);
    let placed_b = w.ok(&key, BOT, "board_image", json!({ "id": b["id"], "storageId": b_storage, "title": "Copy B" }));

    // Board A already has this picture under the same name. Passing B's upload must not delete it.
    refused_like(
        &w,
        &key,
        "board_image",
        json!({ "id": a["id"], "storageId": b_storage, "title": "Stolen" }),
        "another board",
    );
    assert!(still_stored(&w, &b_storage));
    let media = w.first(Table::BoardMedia, &[("storageId", json!(b_storage))]).unwrap();
    assert_eq!(media["name"], placed_b["media"]);
}

// TS: hub/convex/boardImages.test.ts:122
#[test]
fn an_upload_granted_to_one_board_or_to_another_member_cannot_be_placed_on_a_board() {
    let (w, _, key) = world("images-grants");
    let board = w.ok(&key, BOT, "board_create", json!({ "name": "Mine", "cards": [{ "title": "A" }] }));
    let other = w.ok(&key, BOT, "board_create", json!({ "name": "Other", "cards": [{ "title": "B" }] }));
    let ungranted = stored(&w, "abc", "image/png", "unused", "unused", None);
    refused_like(
        &w,
        &key,
        "board_image",
        json!({ "id": board["id"], "storageId": ungranted }),
        "not made for this board",
    );
    let for_other = upload(&w, "fresh-bytes", "image/png", &other["id"]);
    refused_like(
        &w,
        &key,
        "board_image",
        json!({ "id": board["id"], "storageId": for_other }),
        "not made for this board",
    );
    assert!(still_stored(&w, &for_other));
}

// ------------------------------------------------------------ the agent API tests' board parts

fn studio_board(w: &World, s: &Studio, project: Option<&str>, name: &str) -> Value {
    let mut args = json!({ "workspaceId": s.ws, "name": name });
    if let Some(p) = project {
        args["projectId"] = json!(p);
    }
    w.ui("boards:create", args)
}

fn archived(w: &World, board: &Value) -> Value {
    row(w, Table::Boards, board)["archived"].clone()
}

// TS: hub/convex/agentParity.test.ts:99
#[test]
fn an_agent_renames_archives_and_restores_a_board_it_may_edit_and_finds_an_archived_one_only_by_its_id() {
    let w = World::new("boards-update");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohit's device");
    let id = studio_board(&w, &s, None, "Launch map");
    let codex = |args: Value| w.call(&key, "codex@test", "board_update", args);
    let no = |agent: &str, args: Value, pattern: &str| {
        let m = refused(&w, &key, agent, "board_update", args);
        assert!(Regex::new(pattern).unwrap().is_match(&m), "{m:?} does not match /{pattern}/");
    };

    assert_eq!(
        codex(json!({ "id": id, "name": "  Launch plan  " })).unwrap(),
        json!({ "id": id, "name": "Launch plan", "archived": false })
    );
    assert_like(&codex(json!({ "id": "Launch plan", "archived": true })).unwrap(), json!({ "archived": true }));
    no("codex@test", json!({ "id": "Launch plan", "archived": false }), "No board");
    assert_like(&codex(json!({ "id": id, "archived": false })).unwrap(), json!({ "archived": false }));
    assert_eq!(archived(&w, &id), false);
    no("codex@test", json!({ "id": id, "archived": "yes" }), "archived must be true or false");

    // Seeing boards is not enough to change one, archived or not.
    w.set_access(
        &w.member(&s, "codex@test"),
        None,
        json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "view", "agents": "edit" }),
    );
    no("codex@test", json!({ "id": id, "name": "Mine now" }), "cannot edit");
    w.ok(&key, "claude@test", "board_update", json!({ "id": id, "archived": true }));
    no("codex@test", json!({ "id": id, "archived": false }), "edit access to boards");
    assert_eq!(archived(&w, &id), true);

    let elsewhere = w.studio("Private");
    let (_, theirs) = w.key(&elsewhere, "Priya's device");
    let hidden = studio_board(&w, &elsewhere, None, "Private");
    no("claude@test", json!({ "id": hidden, "name": "Taken" }), "No board");
    w.ok(&theirs, "codex@priya", "board_update", json!({ "id": hidden, "archived": true }));
    no("claude@test", json!({ "id": hidden, "archived": false }), "No board");
    assert_eq!(row(&w, Table::Boards, &hidden)["name"], "Private");
}

// TS: hub/convex/agentParity.test.ts:902, its board part (doc_update and project_update are elsewhere).
#[test]
fn an_empty_board_name_becomes_the_default_as_in_the_app() {
    let w = World::new("boards-default-name");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohit's device");
    let board = studio_board(&w, &s, None, "Board");
    assert_eq!(w.ok(&key, "codex@test", "board_update", json!({ "id": board, "name": "" }))["name"], "Untitled board");
}

// TS: hub/convex/agentParity.test.ts:1093, its board part (views, issues and the inbox are elsewhere).
#[test]
fn an_agent_sets_board_wrapping_and_overlap_as_one_op() {
    let w = World::new("boards-wrap");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohit's device");
    let board = studio_board(&w, &s, None, "Map");
    w.ok(
        &key,
        "codex@test",
        "board_edit",
        json!({ "id": board, "edits": [{ "op": "board", "wrap": false, "overlap": true }] }),
    );
    // Agents append ops, as the canvas does; the next browser to open the board folds them in.
    let written = ops(&w, &board);
    let parsed: Vec<Value> = written.iter().map(|o| serde_json::from_str(str_of(o, "op")).unwrap()).collect();
    assert_eq!(parsed, [json!({ "type": "setBoard", "patch": { "wrap": false, "push": false } })]);
    assert_like(&serde_json::from_str(str_of(&written[0], "inv")).unwrap(), json!({ "type": "setBoard" }));
    let m = refused(&w, &key, "codex@test", "board_edit", json!({ "id": board, "edits": [{ "op": "board" }] }));
    assert!(m.contains("give wrap, overlap or both"), "{m}");
}

// TS: hub/convex/agentParity.test.ts:1147 and :1236, their board parts.
#[test]
fn null_and_the_wrong_type_are_refused_before_a_board_changes() {
    let w = World::new("boards-null");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohit's device");
    let board = studio_board(&w, &s, None, "Board");
    let m = refused(&w, &key, "codex@test", "board_update", json!({ "id": board, "name": null }));
    assert!(m.contains("name must be text"), "{m}");
    let m =
        refused(&w, &key, "codex@test", "board_update", json!({ "id": board, "name": "Renamed", "archived": null }));
    assert!(m.contains("archived must be true or false; got null"), "{m}");
    assert_eq!(row(&w, Table::Boards, &board)["name"], "Board");
}

// TS: hub/convex/agentParity.test.ts:1340, its board part.
#[test]
fn a_field_board_update_does_not_take_is_refused_before_anything_changes() {
    let w = World::new("boards-fields");
    let s = w.studio("KRNL");
    let (_, key) = w.key(&s, "Rohit's device");
    let id = studio_board(&w, &s, None, "Before");
    assert_eq!(
        w.dispatch(&key, "codex@test", "board_update", json!({ "id": id, "name": "After", "archive": true })),
        Reply::Refused {
            code: "bad_request".into(),
            message: "board_update does not take \"archive\". It takes: id, project, name, archived.".into(),
            status: 400,
            retry_after: None,
        }
    );
    assert_eq!(row(&w, Table::Boards, &id)["name"], "Before");
    let Reply::Result(done) =
        w.dispatch(&key, "codex@test", "board_update", json!({ "id": id, "name": "After", "archived": true }))
    else {
        panic!("board_update was refused")
    };
    assert_like(&done, json!({ "name": "After", "archived": true }));
}

/// A refusal whose message has `text` in it.
fn no(w: &World, key: &str, action: &str, args: Value, text: &str) {
    let m = refused(w, key, "codex@test", action, args);
    assert!(m.contains(text), "{m:?} has no {text:?}");
}

// TS: hub/convex/agentParity.test.ts:1454, :1712 and :1742, their board parts: a project that is not
// text, null or empty is refused, and a restore by id still reads it first.
#[test]
fn a_project_beside_a_board_must_name_one_even_on_a_restore() {
    let w = World::new("boards-project-arg");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    let (_, key) = w.key(&s, "Rohit's device");
    let board = studio_board(&w, &s, None, "Map");
    let one = "project must name one";
    no(&w, &key, "board_update", json!({ "id": board, "project": {}, "name": "Renamed" }), one);
    w.ok(&key, "codex@test", "board_update", json!({ "id": board, "archived": true }));
    no(&w, &key, "board_update", json!({ "id": board, "archived": false, "project": { "unknown": true } }), one);
    assert_eq!(archived(&w, &board), true);
    w.ok(&key, "codex@test", "board_update", json!({ "id": board, "archived": false }));
    assert_eq!(row(&w, Table::Boards, &board)["name"], "Map");

    let in_vale = studio_board(&w, &s, Some(&vale), "Map");
    no(&w, &key, "board_update", json!({ "id": in_vale, "project": null, "name": "Renamed" }), one);
    no(&w, &key, "board_read", json!({ "id": in_vale, "project": null }), one);
    w.ok(&key, "codex@test", "board_update", json!({ "id": in_vale, "archived": true }));
    no(&w, &key, "board_update", json!({ "id": in_vale, "project": null, "archived": false }), one);
    assert_eq!(archived(&w, &in_vale), true);
    w.ok(&key, "codex@test", "board_update", json!({ "id": in_vale, "archived": false }));
    // Empty text beside an item names no project, so it is refused like null.
    no(&w, &key, "board_update", json!({ "id": in_vale, "project": "", "name": "Changed" }), one);
}

// TS: hub/convex/agentParity.test.ts:1660, its board part.
#[test]
fn a_project_named_beside_a_board_must_be_its_own() {
    let w = World::new("boards-own-project");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    w.project(&s, "Ops");
    let (_, key) = w.key(&s, "Rohit's device");
    let board = studio_board(&w, &s, Some(&vale), "Map");
    no(&w, &key, "board_update", json!({ "id": board, "project": "Ops", "name": "Moved" }), "That board is not in Ops");
    w.ok(&key, "codex@test", "board_update", json!({ "id": board, "archived": true }));
    no(&w, &key, "board_update", json!({ "id": board, "archived": false, "project": "Nowhere" }), "No project");
    assert_eq!(archived(&w, &board), true);
    assert_like(
        &w.ok(&key, "codex@test", "board_update", json!({ "id": board, "archived": false, "project": "Vale" })),
        json!({ "archived": false, "name": "Map" }),
    );
}

// TS: hub/convex/agentApi.test.ts:340, its boards half (the docs half is in tests.rs).
#[test]
fn agent_boards_are_not_crowded_out_by_500_archived_ones() {
    let w = World::new("boards-archived");
    let s = w.studio("Atlas");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let now = now_ms();
    w.app
        .store
        .write(|tx| {
            let by = |name: String, archived: bool| {
                crate::functions::fields(json!({ "workspaceId": s.ws, "createdBy": s.owner, "updatedBy": s.owner,
                    "updatedAt": now, "name": name, "theme": "light", "board": "{}", "snapshotAt": 0, "archived": archived }))
            };
            for i in 1..=500 {
                tx.insert(Table::Boards, by(format!("Old {i}"), true))?;
            }
            tx.insert(Table::Boards, by("Current".into(), false))?;
            Ok(())
        })
        .unwrap();
    let boards = w.ok(&key, "codex@test", "boards", json!({}));
    let names: Vec<&str> = boards.as_array().unwrap().iter().map(|b| b["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["Current"]);
}

// TS: hub/convex/agentApi.test.ts:388, its board_create step (post is in writes_tests.rs).
#[test]
fn a_new_board_in_a_project_that_does_not_exist_is_refused_not_a_new_project() {
    let w = World::new("boards-no-project");
    let s = w.studio("Atlas");
    w.project(&s, "Launch");
    let (_, key) = w.key(&s, "Test device");
    w.ok(&key, "codex@test", "checkin", json!({}));
    let projects = || w.app.store.read(|r| r.count(Table::Projects, &[])).unwrap();
    let before = projects();
    let m = refused(&w, &key, "codex@test", "board_create", json!({ "name": "Plan", "project": "Lanch" }));
    assert!(Regex::new("No project .{1,2}Lanch").unwrap().is_match(&m), "{m}");
    assert_eq!(projects(), before);
}

/// ResumeGuru with an Admin folder only its owner may open, and the Hiring plan board filed in it.
fn shut_board(w: &World, s: &Studio) -> Value {
    let res = w.project(s, "ResumeGuru");
    let admin = w.ui("folders:create", json!({ "projectId": res, "name": "Admin" }));
    w.ui("folders:setAccess", json!({ "folderId": admin, "members": [s.owner] }));
    w.ui("boards:create", json!({ "workspaceId": s.ws, "projectId": res, "folderId": admin, "name": "Hiring plan" }))
}

// TS: hub/convex/folders.test.ts:71, the agent's board list and board_read.
#[test]
fn a_board_in_a_restricted_folder_is_invisible_to_an_agent_it_does_not_name() {
    let (w, s, key) = world("boards-restricted");
    let board = shut_board(&w, &s);
    assert_eq!(read(&w, &key, BOT, "boards", json!({ "project": "ResumeGuru" })).unwrap(), json!([]));
    let m = read(&w, &key, BOT, "board_read", json!({ "id": board })).unwrap_err();
    assert!(m.contains("No board"), "{m}");
}

// TS: hub/convex/folders.security.test.ts:230, its board_read line.
#[test]
fn a_hidden_board_and_a_missing_one_are_answered_alike() {
    let (w, s, key) = world("boards-hidden");
    shut_board(&w, &s);
    let quoted = Regex::new("\"[^\"]*\"").unwrap();
    let missing = |id: &str| {
        let m = read(&w, &key, BOT, "board_read", json!({ "id": id, "project": "ResumeGuru" })).unwrap_err();
        quoted.replace(&m, "\"X\"").into_owned()
    };
    assert_eq!(missing("Hiring plan"), missing("Nope"));
}

// TS: hub/convex/folders.test.ts:203, its board_create step.
#[test]
fn an_agent_makes_a_board_in_a_folder() {
    let (w, s, key) = world("boards-folder");
    let res = w.project(&s, "ResumeGuru");
    w.ui("folders:create", json!({ "projectId": res, "name": "Marketing" }));
    let board = w.ok(
        &key,
        BOT,
        "board_create",
        json!({ "project": "ResumeGuru", "name": "Funnel", "folder": "Marketing", "cards": [{ "title": "Visit" }] }),
    );
    assert_eq!(board["folder"], "Marketing");
}

// TS: hub/convex/knowledgeBulk.test.ts:202, file with a board among its items and a single selector
// beside them refused (archive and delete_forever are not ported yet).
#[test]
fn an_agent_files_a_board_and_a_doc_together() {
    let (w, s, key) = world("boards-file-items");
    let vale = w.project(&s, "Vale");
    let hr = w.ui("folders:create", json!({ "projectId": vale, "name": "HR" }));
    let a = w.ui("docs:create", json!({ "workspaceId": s.ws, "projectId": vale, "title": "A" }));
    let board = studio_board(&w, &s, Some(&vale), "Map");
    assert_eq!(
        w.ok(
            &key,
            BOT,
            "file",
            json!({ "items": [{ "kind": "doc", "id": a }, { "kind": "board", "id": board }], "folder": "HR" })
        ),
        json!({ "filed": 2, "skipped": [], "folder": "HR" })
    );
    assert_eq!(row(&w, Table::Boards, &board)["folderId"], hr);
    let b = w.ui("docs:create", json!({ "workspaceId": s.ws, "projectId": vale, "title": "B" }));
    let m = refused(&w, &key, BOT, "file", json!({ "items": [{ "kind": "doc", "id": a }], "doc": b, "folder": "HR" }));
    assert!(m.contains("not both"), "{m}");
}

// TS: hub/convex/runLevels.test.ts:122 and hub/convex/promptInjection.test.ts:108, their board_upload_url
// lines: a chat run cannot upload from its device, an edit run is not refused for that, and a chat run
// another member started is refused through the dispatcher with 403, as over HTTP. The hostile content
// that run was handed in TS is left out: it plays no part in this refusal.
#[test]
fn a_chat_run_cannot_ask_for_a_board_upload_link_and_an_edit_run_can() {
    let (w, s, key) = world("boards-run-levels");
    let device = w.first(Table::ApiKeys, &[("tokenHash", json!(key))]).unwrap();
    let run_by = |level: &str, starter: &str| {
        let hash = sha256(&format!("atlasrun_{level}_{starter}"));
        w.put(
            Table::Runs,
            json!({ "workspaceId": s.ws, "agentId": w.member(&s, BOT), "deviceKeyId": device["_id"], "requestedBy": starter,
                    "starterId": starter, "tokenHash": hash, "status": "running", "heartbeatAt": now_ms(), "level": level }),
        );
        hash
    };
    let run = |level: &str| run_by(level, &s.owner);
    let chat = run("chat");
    match w.call(&chat, BOT, "board_upload_url", json!({ "id": "nothing" })) {
        Err(AppError::App { code, message }) => {
            assert_eq!((code, message.as_str()), ("forbidden", crate::functions::run_policy::CHAT_NO_FILES))
        }
        other => panic!("{other:?}"),
    }
    w.patch(
        Table::Runs,
        &w.id_of(Table::Runs, &[("tokenHash", json!(chat))]),
        json!({ "status": "done", "endedAt": now_ms() }),
    );
    let edit = run("edit");
    let m = refused(&w, &edit, BOT, "board_upload_url", json!({ "id": "nothing" }));
    assert_ne!(m, crate::functions::run_policy::CHAT_NO_FILES);
    w.patch(
        Table::Runs,
        &w.id_of(Table::Runs, &[("tokenHash", json!(edit))]),
        json!({ "status": "done", "endedAt": now_ms() }),
    );

    let user = w.put(Table::Users, json!({ "tokenIdentifier": "local|priya", "name": "Priya" }));
    let priya = w.put(
        Table::Members,
        json!({ "workspaceId": s.ws, "userId": user, "kind": "human", "name": "Priya", "role": "member" }),
    );
    let theirs = run_by("chat", &priya);
    match w.dispatch(&theirs, BOT, "board_upload_url", json!({ "id": "any" })) {
        Reply::Refused { status, message, .. } => {
            assert_eq!((status, message.as_str()), (403, crate::functions::run_policy::CHAT_NO_FILES))
        }
        other => panic!("{other:?}"),
    }
}

/// A board as boards:create stores it, with one card whose only part is `part`.
fn parts_board(w: &World, s: &Studio, name: &str, parts: Value) -> Value {
    let card = json!({ "id": "c1", "x": 0, "y": 0, "width": { "mode": "hug" }, "height": { "mode": "hug" },
        "chrome": { "background": true, "border": true, "fill": "white" }, "components": parts, "children": [] });
    let document = json!({ "id": "b-one", "name": name, "theme": "paper", "links": [], "arrows": [], "cards": [card] });
    w.ui("boards:create", json!({ "workspaceId": s.ws, "name": name, "board": document.to_string() }))
}

// A saved part whose id is not a plain value, edited without naming it, is found by where it is.
#[test]
fn a_text_edit_finds_the_only_text_part_by_place_whatever_its_id_is() {
    let (w, s, key) = world("boards-odd-ids");
    let edit = |board: &Value| {
        w.ok(&key, BOT, "board_edit", json!({ "id": board, "edits": [{ "op": "text", "card": "c1", "text": "new" }] }))
    };
    // An id that is an object, as only a hand-made snapshot has. The answer is the TS one; the op names
    // the part by that id, which neither side's replay of the stored JSON finds, so the words read back
    // unchanged on both. The core's own inverse is a noop where TS's is the patch's.
    let object_id = parts_board(&w, &s, "Object id", json!([{ "id": { "x": 1 }, "kind": "text", "text": "old" }]));
    let done = edit(&object_id);
    assert_eq!(done["changes"], 1);
    assert_eq!(done["edits"], json!([{ "op": "text", "card": "c1", "part": { "x": 1 } }]));
    assert_eq!(seen(&w, &key, &object_id)["cards"][0]["text"], "old");
    assert_eq!(str_of(&ops(&w, &object_id)[0], "inv"), "{\"type\":\"noop\"}");
    // No id at all: the op names none, which finds the part on both sides, and the answer has no part.
    let no_id = parts_board(&w, &s, "No id", json!([{ "kind": "text", "text": "old" }]));
    let done = edit(&no_id);
    assert_eq!(done["edits"], json!([{ "op": "text", "card": "c1" }]));
    assert_eq!(seen(&w, &key, &no_id)["cards"][0]["text"], "new");
}

// Two parts share an id, and only the second is text. TS's partAt answers findPart(card, "a"), the
// first part with that id, which is the image, and patchComponent writes the words onto that same
// image; the text part keeps its own. The core does the same.
#[test]
fn a_text_edit_on_a_shared_id_writes_where_ts_writes() {
    let (w, s, key) = world("boards-shared-id");
    let parts = json!([{ "id": "a", "kind": "image", "media": "m1" }, { "id": "a", "kind": "text", "text": "old" }]);
    let board = parts_board(&w, &s, "Shared", parts);
    let done =
        w.ok(&key, BOT, "board_edit", json!({ "id": board, "edits": [{ "op": "text", "card": "c1", "text": "new" }] }));
    assert_eq!(done["edits"], json!([{ "op": "text", "card": "c1", "part": "a" }]));
    let parts = seen(&w, &key, &board)["cards"][0]["parts"].clone();
    assert_eq!(parts[0], json!({ "id": "a", "kind": "image", "text": "new", "image": "m1" }));
    assert_eq!(parts[1]["text"], "old");
}

// ------------------------------------------------------------ refusals no TS test reaches

#[test]
fn board_calls_refuse_what_the_ts_tests_never_send() {
    let (w, _, key) = world("boards-refusals");
    let made = w.ok(&key, BOT, "board_create", plan());
    let id = &made["id"];
    let says = |action: &str, args: Value, text: &str| assert_eq!(refused(&w, &key, BOT, action, args), text);
    says("board_add", json!({}), "Give a board id or name");
    says("board_read", json!({ "id": "Nowhere" }), "No board \"Nowhere\". The boards tool lists them.");
    says("board_edit", json!({ "id": id }), "edits is required: a list like [{op: \"text\", card, text}]");
    says("board_edit", json!({ "id": id, "edits": [] }), "edits is required: a list like [{op: \"text\", card, text}]");
    let many: Vec<Value> = (0..201).map(|_| json!({ "op": "delete", "card": "c" })).collect();
    says("board_edit", json!({ "id": id, "edits": many }), "edits has 201 items; the limit is 200");
    let arrows: Vec<Value> = (0..201).map(|_| json!({ "from": 0, "to": 1 })).collect();
    says(
        "board_add",
        json!({ "id": id, "arrows": arrows, "link": arrows }),
        "arrows and link have 402 items together; the limit is 400",
    );
    says("board_create", json!({ "name": "Plan" }), "cards is required: [{ title, text, bullets, … }]");

    // A board never opened has no key to link by yet.
    let other = w.ok(&key, BOT, "board_create", json!({ "name": "Notes", "cards": [{ "title": "N" }] }));
    w.patch(Table::Boards, other["id"].as_str().unwrap(), json!({ "board": "{\"cards\":[]}" }));
    says(
        "board_edit",
        json!({ "id": id, "edits": [{ "op": "add_part", "card": made["keys"]["head"], "kind": "board", "board": "Notes" }] }),
        "edits[0].board: that board cannot be linked to yet; open it in KRNL OS once first",
    );
}

#[test]
fn a_board_links_only_to_boards_in_its_own_project() {
    let (w, s, key) = world("boards-link-project");
    w.project(&s, "Vale");
    w.ok(&key, BOT, "board_create", json!({ "project": "Vale", "name": "Research", "cards": [{ "title": "R" }] }));
    let target = w.first(Table::Boards, &[("name", json!("Research"))]).unwrap();
    let m = refused(
        &w,
        &key,
        BOT,
        "board_create",
        json!({ "name": "Index", "cards": [{ "parts": [{ "kind": "board", "board": target["_id"] }] }] }),
    );
    assert_eq!(
        m,
        "cards[0].parts[0].board: \"Research\" is in another project; a board can link only to boards in its own project"
    );
}

#[test]
fn a_board_past_two_thousand_unsaved_changes_must_be_saved_first() {
    let (w, s, key) = world("boards-unsaved");
    let made = w.ok(&key, BOT, "board_create", json!({ "name": "Busy", "cards": [{ "title": "A" }] }));
    let me = w.member(&s, BOT);
    w.app
        .store
        .write(|tx| {
            for i in 0..2001 {
                tx.insert(
                    Table::BoardOps,
                    crate::functions::fields(
                        json!({ "boardId": made["id"], "hid": format!("h{i}"), "by": me, "label": "Edit",
                        "op": "{\"type\":\"setBoard\",\"patch\":{}}", "inv": "{\"type\":\"setBoard\",\"patch\":{}}" }),
                    ),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let m = read(&w, &key, BOT, "board_read", json!({ "id": made["id"] })).unwrap_err();
    assert_eq!(m, "This board has too many unsaved changes; open it in KRNL OS to save it");
}

#[test]
fn board_image_refuses_a_large_old_or_missing_upload_and_one_a_document_holds() {
    let (w, s, key) = world("images-limits");
    let board = w.ok(&key, BOT, "board_create", json!({ "name": "Flow", "cards": [{ "title": "One" }] }));
    let id = &board["id"];
    let place = |storage: &str| refused(&w, &key, BOT, "board_image", json!({ "id": id, "storageId": storage }));
    assert_eq!(
        place(&krnl_core::new_id(Table::Storage)),
        "No such upload. Get a link with board_upload_url and upload the image first."
    );
    assert_eq!(place("not-an-id"), "No such upload. Get a link with board_upload_url and upload the image first.");
    let big = upload(&w, "x", "image/png", id);
    w.patch(Table::Storage, &big, json!({ "size": 4 * 1024 * 1024 + 1 }));
    // Through the dispatcher a refusal undoes the call, the upload's deletion with it, as a refused TS
    // mutation does; World::call keeps what the call wrote, so it shows the deletion.
    let Reply::Refused { message, .. } = w.dispatch(&key, BOT, "board_image", json!({ "id": id, "storageId": big }))
    else {
        panic!("a large picture was placed")
    };
    assert_eq!(message, "Images are limited to 4 MB");
    assert!(still_stored(&w, &big));
    assert_eq!(place(&big), "Images are limited to 4 MB");
    assert!(!still_stored(&w, &big));
    // Only a fresh upload can be claimed: one from more than an hour ago is refused.
    let b = row(&w, Table::Boards, id);
    let old = krnl_core::new_id(Table::Storage);
    let grant = json!({ "target": id, "owner": b["createdBy"], "workspace": b["workspaceId"] });
    let record = json!({ "path": "old", "store": "postgres", "key": "old", "workspaceId": b["workspaceId"], "owner": b["createdBy"],
        "size": 1, "sha256": "eQ==", "contentType": "image/png", "grant": grant });
    w.app.store.write(|tx| tx.insert_moved(Table::Storage, &old, 1.0, crate::functions::fields(record))).unwrap();
    assert_eq!(place(&old), "That upload is too old; upload the image again");
    let page = w.ui("docs:create", json!({ "workspaceId": s.ws, "title": "Notes" }));
    let held = upload(&w, "z", "image/png", id);
    w.put(Table::DocMedia, json!({ "docId": page, "storageId": held, "name": "z.png" }));
    assert_eq!(place(&held), "That upload belongs to a document or an issue");
}

#[test]
fn an_upload_this_board_holds_under_another_name_is_not_taken_twice() {
    let (w, _, key) = world("images-renamed");
    let board = w.ok(&key, BOT, "board_create", json!({ "name": "Flow", "cards": [{ "title": "One" }] }));
    let storage = upload(&w, "renamed", "image/png", &board["id"]);
    w.put(Table::BoardMedia, json!({ "boardId": board["id"], "name": "0123456789abcdef.png", "storageId": storage }));
    assert_eq!(
        refused(&w, &key, BOT, "board_image", json!({ "id": board["id"], "storageId": storage })),
        "That upload already belongs to another board"
    );
}

// ------------------------------------------------------------ the comment actions

fn comment_card(id: &str, x: i64, words: &str) -> Value {
    json!({
        "id": id, "x": x, "y": 0,
        "width": { "mode": "fixed", "value": 300 }, "height": { "mode": "hug" },
        "chrome": { "background": true, "border": true, "fill": "white" },
        "components": [{ "id": format!("k{id}"), "kind": "text", "text": words }],
        "children": [],
    })
}

/// As boardComments.test.ts `world()`, with the agent checked in: Rohit's board Plan, cards c1 (Scope)
/// and c2 (Build).
fn comment_world(name: &str) -> (World, Studio, String, Value) {
    let (w, s, key) = world(name);
    let board = json!({
        "id": "b", "name": "Plan", "theme": "paper", "links": [], "arrows": [],
        "cards": [comment_card("c1", 0, "Scope"), comment_card("c2", 400, "Build")],
    })
    .to_string();
    let board = w.ui("boards:create", json!({ "workspaceId": s.ws, "name": "Plan", "board": board }));
    (w, s, key, board)
}

fn board_comments(w: &World, key: &str, args: Value) -> Value {
    read(w, key, BOT, "board_comments", args).unwrap()
}

fn comment_rows(w: &World) -> u64 {
    w.app.store.read(|r| r.count(Table::BoardComments, &[])).unwrap()
}

// TS: hub/convex/boardComments.test.ts:207. Nothing left out.
#[test]
fn an_agent_comments_on_a_card_replies_resolves_reads_and_deletes_as_a_person_may() {
    let (w, _, key, board) = comment_world("board-comments-agent");
    let made = w.ok(&key, BOT, "board_comment", json!({ "id": board, "card": "c2", "text": "Who builds this?" }));
    assert_eq!(made["thread"], made["id"]);
    refused_like(
        &w,
        &key,
        "board_comment",
        json!({ "id": board, "card": "gone", "text": "x" }),
        "gone.{0,3} on that board",
    );
    refused_like(&w, &key, "board_comment", json!({ "id": board, "card": "c2", "resolved": true }), "needs the thread");
    refused_like(&w, &key, "board_comment", json!({ "thread": made["thread"] }), "Give text to reply");
    let reply = w.ui("boardComments:reply", json!({ "threadId": made["thread"], "body": "Eve does" }));
    assert_like(
        &w.ok(&key, BOT, "board_comment", json!({ "thread": made["thread"], "text": "Thanks", "resolved": true })),
        json!({ "thread": made["thread"], "resolved": true }),
    );

    let all = board_comments(&w, &key, json!({ "id": board }));
    let threads = all["threads"].as_array().unwrap();
    assert_eq!(threads.len(), 1);
    assert_like(
        &threads[0],
        json!({ "id": made["thread"], "card": "c2", "resolved": true, "resolvedBy": "claude@rog" }),
    );
    let said: Vec<Value> =
        threads[0]["comments"].as_array().unwrap().iter().map(|c| json!([c["author"], c["text"]])).collect();
    assert_eq!(
        said,
        [json!(["claude@rog", "Who builds this?"]), json!(["Rohit", "Eve does"]), json!(["claude@rog", "Thanks"])]
    );
    assert_eq!(board_comments(&w, &key, json!({ "id": board, "card": "c1" }))["threads"], json!([]));

    assert_eq!(w.ok(&key, BOT, "board_comment_delete", json!({ "comment": reply })), json!({ "ok": true }));
    assert_eq!(w.ok(&key, BOT, "board_comment_delete", json!({ "comment": made["thread"] })), json!({ "ok": true }));
    assert_eq!(board_comments(&w, &key, json!({ "id": board }))["threads"], json!([]));
    assert_eq!(comment_rows(&w), 0);
}

/// Each answer in full: a thread's fields, a reply, a resolve and a reopen alone, and what is left out.
#[test]
fn the_comment_actions_answer_in_full() {
    let (w, _, key, board) = comment_world("board-comments-agent-shapes");
    let made = w.ok(&key, BOT, "board_comment", json!({ "id": board, "card": "c1", "text": "  Too wide?  " }));
    assert_eq!(made, json!({ "id": made["id"], "thread": made["id"] }));
    let thread = made["thread"].clone();
    let reply = w.ok(&key, BOT, "board_comment", json!({ "thread": thread, "text": "Cut it" }));
    assert_eq!(reply, json!({ "thread": thread, "id": reply["id"] }));
    assert_ne!(reply["id"], thread);
    assert_eq!(
        w.ok(&key, BOT, "board_comment", json!({ "thread": thread, "resolved": true })),
        json!({ "thread": thread, "resolved": true })
    );
    // Resolving what is resolved changes nothing, and says so the same way.
    assert_eq!(
        w.ok(&key, BOT, "board_comment", json!({ "thread": thread, "resolved": true })),
        json!({ "thread": thread, "resolved": true })
    );
    let all = board_comments(&w, &key, json!({ "id": board }));
    let at = |i: usize| all["threads"][0]["comments"][i]["at"].clone();
    assert!(at(0).is_number() && at(1).is_number());
    let me = |id: &Value, text: &str, at: Value| json!({ "id": id, "author": BOT, "text": text, "at": at, "canRemove": true });
    assert_eq!(
        all,
        json!({ "id": board, "threads": [{ "id": thread, "card": "c1", "resolved": true, "resolvedBy": BOT,
            "comments": [me(&thread, "Too wide?", at(0)), me(&reply["id"], "Cut it", at(1))] }] })
    );
    // Opened again, a thread names no one who resolved it.
    assert_eq!(
        w.ok(&key, BOT, "board_comment", json!({ "thread": thread, "resolved": false })),
        json!({ "thread": thread, "resolved": false })
    );
    let open = board_comments(&w, &key, json!({ "id": "Plan" }));
    assert_eq!(open["threads"][0]["resolved"], json!(false));
    assert!(open["threads"][0].get("resolvedBy").is_none());
    assert!(open.get("truncated").is_none());
    // A reply to a resolved thread opens it; resolved: true in the same call closes it again.
    w.ok(&key, BOT, "board_comment", json!({ "thread": thread, "resolved": true }));
    w.ok(&key, BOT, "board_comment", json!({ "thread": thread, "text": "More" }));
    assert_eq!(board_comments(&w, &key, json!({ "id": board }))["threads"][0]["resolved"], json!(false));
}

/// Every refusal of the three actions that the TS test does not reach, in the TS's order of checks.
#[test]
fn each_comment_action_refuses_in_the_order_today_does() {
    let (w, _, key, board) = comment_world("board-comments-agent-refusals");
    let no = |action: &str, args: Value| refused(&w, &key, BOT, action, args);
    let made = w.ok(&key, BOT, "board_comment", json!({ "id": board, "card": "c1", "text": "Start" }));
    let thread = made["thread"].clone();
    let reply = w.ok(&key, BOT, "board_comment", json!({ "thread": thread, "text": "A reply" }))["id"].clone();
    let gone = json!(krnl_core::new_id(Table::BoardComments));

    // resolved is read first, then the thread.
    assert_eq!(
        no("board_comment", json!({ "thread": 5, "resolved": "yes" })),
        "resolved must be true or false; got \"yes\""
    );
    assert_eq!(
        no("board_comment", json!({ "thread": thread, "resolved": null })),
        "resolved must be true or false; got null"
    );
    assert_eq!(no("board_comment", json!({ "thread": 5 })), "thread must be text");
    for not_a_thread in [json!("nonsense"), board.clone(), gone.clone(), reply.clone()] {
        assert_eq!(no("board_comment", json!({ "thread": not_a_thread, "text": "x" })), "No such comment thread");
    }
    // An id of another table is refused before the text is read.
    assert_eq!(no("board_comment", json!({ "thread": board, "text": 5 })), "No such comment thread");
    assert_eq!(no("board_comment", json!({ "thread": thread, "text": 5 })), "text must be text");
    assert_eq!(
        no("board_comment", json!({ "thread": thread, "text": "x".repeat(10_001) })),
        "text is 10,001 characters; the limit is 10,000"
    );
    assert_eq!(
        no("board_comment", json!({ "thread": thread, "text": "" })),
        "Give text to reply, or resolved: true or false"
    );
    assert_eq!(
        no("board_comment", json!({ "thread": thread, "text": "   " })),
        "Write a comment of 10,000 characters or less"
    );
    // An empty thread is none: the call is about a card.
    assert_eq!(no("board_comment", json!({ "thread": "", "resolved": true })), "resolved needs the thread it is for");

    // On a card: the board, then the card, then that it is on the board, then the text.
    assert_eq!(no("board_comment", json!({ "card": "c1", "text": "x" })), "Give a board id or name");
    assert_eq!(no("board_comment", json!({ "id": "Nope" })), "No board \"Nope\". The boards tool lists them.");
    assert_eq!(no("board_comment", json!({ "id": board })), "card is required");
    assert_eq!(
        no("board_comment", json!({ "id": board, "card": "c".repeat(65) })),
        "card is 65 characters; the limit is 64"
    );
    assert_eq!(
        no("board_comment", json!({ "id": board, "card": "c 1" })),
        "No card \"c 1\" on that board. board_read lists the cards with their ids."
    );
    assert_eq!(no("board_comment", json!({ "id": board, "card": "c2" })), "text is required");
    assert_eq!(
        no("board_comment", json!({ "id": board, "card": "c2", "text": "x".repeat(10_001) })),
        "text is 10,001 characters; the limit is 10,000"
    );
    assert_eq!(
        no("board_comment", json!({ "id": board, "card": "c2", "text": "  " })),
        "Write a comment of 10,000 characters or less"
    );

    // board_comments: the board, then the card's length.
    assert_eq!(refused_read(&w, &key, json!({})), "Give a board id or name");
    assert_eq!(refused_read(&w, &key, json!({ "id": board, "card": 5 })), "card must be text");
    assert_eq!(
        refused_read(&w, &key, json!({ "id": board, "card": "c".repeat(65) })),
        "card is 65 characters; the limit is 64"
    );
    assert_eq!(board_comments(&w, &key, json!({ "id": board, "card": "" }))["threads"].as_array().unwrap().len(), 1);
    assert_eq!(board_comments(&w, &key, json!({ "id": board, "card": "c9" }))["threads"], json!([]));

    // board_comment_delete.
    assert_eq!(no("board_comment_delete", json!({})), "comment is required");
    for not_a_comment in [json!("nonsense"), board.clone(), gone] {
        assert_eq!(no("board_comment_delete", json!({ "comment": not_a_comment })), "No such comment");
    }

    // An archived board is not there, by any of the three.
    w.ui("boards:update", json!({ "boardId": board, "archived": true }));
    let missing = format!("No board \"{}\". The boards tool lists them.", board.as_str().unwrap());
    assert_eq!(refused_read(&w, &key, json!({ "id": board })), missing);
    assert_eq!(no("board_comment", json!({ "id": board, "card": "c1", "text": "x" })), missing);
    assert_eq!(no("board_comment", json!({ "thread": thread, "text": "x" })), "No such board");
    assert_eq!(no("board_comment", json!({ "thread": thread, "resolved": true })), "No such board");
    assert_eq!(no("board_comment_delete", json!({ "comment": reply })), "No such board");
    w.ui("boards:update", json!({ "boardId": board, "archived": false }));

    // A thread in another workspace is not one.
    let other = w.studio("Other");
    let elsewhere = w.ui(
        "boards:create",
        json!({ "workspaceId": other.ws, "name": "Away", "board": json!({ "id": "a", "name": "Away", "theme": "paper",
            "links": [], "arrows": [], "cards": [comment_card("c1", 0, "There")] }).to_string() }),
    );
    let theirs = w.ui("boardComments:add", json!({ "boardId": elsewhere, "cardId": "c1", "body": "Not yours" }));
    assert_eq!(no("board_comment", json!({ "thread": theirs, "text": "x" })), "No such comment thread");
    assert_eq!(no("board_comment_delete", json!({ "comment": theirs })), "No such comment");
}

fn refused_read(w: &World, key: &str, args: Value) -> String {
    read(w, key, BOT, "board_comments", args).unwrap_err()
}

/// What an agent may do follows its key's level for boards: one that may look reads and is refused the
/// rest; one that may comment removes only its own comment.
#[test]
fn an_agent_comments_only_as_far_as_its_key_lets_it() {
    let (w, s, key, board) = comment_world("board-comments-agent-levels");
    let thread =
        w.ok(&key, BOT, "board_comment", json!({ "id": board, "card": "c1", "text": "Start" }))["thread"].clone();
    let limited = |label: &str, agent: &str, boards: &str| {
        let (id, hash) = w.key(&s, label);
        let perms = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": boards, "agents": "edit" });
        w.patch(Table::ApiKeys, &id, json!({ "perms": perms }));
        w.ok(&hash, agent, "checkin", json!({}));
        hash
    };
    let looker = limited("Looker", "looker@rog", "view");
    let commenter = limited("Commenter", "commenter@rog", "comment");

    let seen = read(&w, &looker, "looker@rog", "board_comments", json!({ "id": board })).unwrap();
    assert_eq!(seen["threads"][0]["comments"][0]["canRemove"], json!(false));
    for args in [
        json!({ "id": board, "card": "c1", "text": "x" }),
        json!({ "thread": thread, "text": "x" }),
        json!({ "thread": thread, "resolved": true }),
    ] {
        assert_eq!(refused(&w, &looker, "looker@rog", "board_comment", args), "You cannot comment on this board");
    }
    assert_eq!(
        refused(&w, &looker, "looker@rog", "board_comment_delete", json!({ "comment": thread })),
        "You cannot comment on this board"
    );

    let own = w.ok(
        &commenter,
        "commenter@rog",
        "board_comment",
        json!({ "thread": thread, "text": "Mine", "resolved": true }),
    );
    assert_eq!(own, json!({ "thread": thread, "id": own["id"], "resolved": true }));
    assert_eq!(
        refused(&w, &commenter, "commenter@rog", "board_comment_delete", json!({ "comment": thread })),
        "You can only remove your own comment"
    );
    assert_eq!(
        w.ok(&commenter, "commenter@rog", "board_comment_delete", json!({ "comment": own["id"] })),
        json!({ "ok": true })
    );
    let left = board_comments(&w, &key, json!({ "id": board }));
    assert_eq!(left["threads"][0]["resolvedBy"], json!("commenter@rog"));
    assert_eq!(left["threads"][0]["comments"].as_array().unwrap().len(), 1);
}

/// board_comments is a read: it answers through `read`, and a read-only key may use it.
#[test]
fn board_comments_is_a_read_and_the_other_two_are_not() {
    let (w, _, key, board) = comment_world("board-comments-agent-read");
    assert!(super::READ_ACTIONS.contains(&"board_comments"));
    let Reply::Result(listed) = w.dispatch(&key, BOT, "board_comments", json!({ "id": board })) else {
        panic!("board_comments did not answer")
    };
    assert_eq!(listed, json!({ "id": board, "threads": [] }));
    for action in ["board_comment", "board_comment_delete"] {
        assert_eq!(read(&w, &key, BOT, action, json!({})).unwrap_err(), format!("\"{action}\" is not a read"));
    }
}

/// A comment the hosted app stored without its words or its card lists without them, as TS leaves an
/// undefined field out of an answer, and no card filter finds it.
#[test]
fn a_comment_stored_without_a_field_lists_without_it() {
    let (w, _, key, board) = comment_world("board-comments-agent-missing");
    let thread =
        w.ok(&key, BOT, "board_comment", json!({ "id": board, "card": "c1", "text": "Too wide?" }))["thread"].clone();
    w.patch(Table::BoardComments, thread.as_str().unwrap(), json!({ "body": null, "cardId": null }));
    let all = board_comments(&w, &key, json!({ "id": board }));
    let t = all["threads"][0].as_object().unwrap();
    assert!(!t.contains_key("card"));
    let c = t["comments"][0].as_object().unwrap();
    assert!(!c.contains_key("text"));
    assert_eq!(c["author"], json!(BOT));
    assert_eq!(board_comments(&w, &key, json!({ "id": board, "card": "c1" }))["threads"], json!([]));
}

/// Past 2,000 comments the oldest are left out, and the answer says so.
#[test]
fn a_board_with_more_comments_than_are_shown_says_it_is_truncated() {
    let (w, s, key, board) = comment_world("board-comments-agent-truncated");
    let ws = s.ws.clone();
    w.app
        .store
        .write(|tx| {
            for i in 0..2001 {
                let row = json!({ "workspaceId": ws, "boardId": board, "cardId": "c1", "body": format!("n{i}"), "by": s.owner });
                tx.insert(Table::BoardComments, crate::functions::fields(row))?;
            }
            Ok(())
        })
        .unwrap();
    let all = board_comments(&w, &key, json!({ "id": board }));
    assert_eq!(all["truncated"], json!(true));
    let threads = all["threads"].as_array().unwrap();
    assert_eq!(threads.len(), 2000);
    assert_eq!(threads[0]["comments"][0]["text"], json!("n1"));
}
