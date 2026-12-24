//! The refusals of agentBoards.ts that no TS test reaches, each with its exact words. The ones the TS
//! tests reach are in agent_api/boards_tests.rs.

use krnl_core::{AppError, AppResult};
use serde_json::{json, Value};

use super::super::board_ops::Node;
use super::*;

fn said<T>(r: AppResult<T>) -> String {
    match r {
        Err(AppError::App { message, .. }) => message,
        Err(e) => panic!("{e:?}"),
        Ok(_) => panic!("not refused"),
    }
}

fn node(v: Value) -> Node {
    from_arg(Some(&v))
}

/// What the tools say a card, a part and an edit take, against what the core takes. The text is short, so nothing
/// may drop out of it unseen.
#[test]
fn the_canvas_tools_list_every_field_there_is() {
    let tools = krnl_mcp::agent_tools();
    let tool = |name: &str| tools.iter().find(|t| t.name == name).unwrap();
    let names = |schema: &Value| {
        let mut names: Vec<String> = schema["properties"].as_object().unwrap().keys().cloned().collect();
        names.sort();
        names
    };
    fn sorted(mut names: Vec<&str>) -> Vec<&str> {
        names.sort_unstable();
        names.dedup();
        names
    }
    let mut parts = vec![];
    for name in ["board_create", "board_add"] {
        let card = &tool(name).input_schema["properties"]["cards"]["items"];
        assert_eq!(names(card), sorted(cards::CARD_FIELDS.to_vec()), "{name}");
        assert_eq!(card["properties"]["fill"]["enum"], json!(FILLS));
        assert_eq!(card["properties"]["textSize"]["enum"], json!(TEXT_SIZES));
        parts.push(card["properties"]["parts"]["description"].as_str().unwrap());
    }
    let edit = tool("board_edit");
    let item = &edit.input_schema["properties"]["edits"]["items"];
    assert_eq!(item["properties"]["op"]["enum"], json!(edits::EDIT_OPS));
    assert_eq!(names(item), sorted(edits::EDIT_OPS.iter().flat_map(|op| edits::edit_fields(op)).collect()));
    for op in edits::EDIT_OPS {
        // Each edit begins a line or a sentence, so "board {" is not the part of that name.
        let told = edit
            .description
            .match_indices(&format!("{op} {{"))
            .find(|(at, _)| edit.description[..*at].ends_with(['\n', ' ']) && !edit.description[..*at].ends_with("; "));
        let (at, _) = told.unwrap_or_else(|| panic!("{op} is not told"));
        let takes = edit.description[at..].split('.').next().unwrap();
        for field in edits::edit_fields(op)
            .iter()
            .filter(|f| **f != "op" && (op != "add_part" || !edits::PART_FIELDS.contains(f)))
        {
            assert!(takes.contains(field), "{op} takes {field}, not told in {takes:?}");
        }
    }
    parts.push(&edit.description);
    for text in parts {
        assert!(text.contains("textSize"));
        for kind in item["properties"]["kind"]["enum"].as_array().unwrap() {
            let kind = kind.as_str().unwrap();
            assert!(PART_KINDS.contains(&kind) && text.contains(kind), "{kind}");
            for field in cards::part_takes(kind) {
                assert!(text.contains(field), "a {kind} takes {field}");
            }
        }
    }
}

fn card(spec: Value) -> String {
    said(card_from(&node(spec), "cards[0]", &mut PartLookups::default()))
}

#[test]
fn a_card_and_its_parts_are_refused_field_by_field() {
    let cases = [
        (
            json!({ "parts": [{ "kind": "wave" }] }),
            "cards[0].parts[0].kind: must be one of title, headline, text, quote, code, bullets, checklist, link, image, divider, toggle, board, not \"wave\"",
        ),
        (json!({ "parts": [{ "kind": "bullets", "items": [] }] }), "cards[0].parts[0].items: needs at least one item"),
        (json!({ "parts": [{ "kind": "link" }] }), "cards[0].parts[0].url: is required"),
        (
            json!({ "parts": [{ "kind": "toggle", "text": "a", "parts": [{ "kind": "toggle", "text": "b", "parts": [
                { "kind": "toggle", "text": "c", "parts": [{ "kind": "toggle", "text": "d" }] }] }] }] }),
            "cards[0].parts[0].parts[0].parts[0].parts[0].parts: toggles nest at most 3 deep",
        ),
        (json!({ "parts": [{ "kind": "board" }] }), "cards[0].parts[0].board: is required: a board id or name"),
        (json!({ "bullets": [] }), "cards[0].bullets: needs at least one item"),
        (
            json!({}),
            "cards[0]: a card needs at least one of title, headline, text, bullets, checklist, quote, code, link, image or parts",
        ),
        (json!({ "parts": vec![json!({ "kind": "divider" }); 41] }), "cards[0].parts has 41 items; the limit is 40"),
        (
            json!({ "title": "x", "parts": vec![json!({ "kind": "divider" }); 40] }),
            "cards[0]: at most 40 parts on a card",
        ),
        (json!({ "title": "x", "bare": true, "border": true }), "cards[0].border: a bare card has no border; leave border out"),
        (json!({ "key": 5, "title": "x" }), "cards[0].key: must be text, not 5"),
        (json!({ "key": "k".repeat(81), "title": "x" }), "cards[0].key: at most 80 characters"),
        (json!({ "title": 5 }), "cards[0].title: must be text, not 5"),
        (json!({ "title": "x", "bare": "yes" }), "cards[0].bare: must be true or false, not \"yes\""),
        (json!({ "title": "x", "x": "1", "y": 2 }), "cards[0].x: must be a number, not \"1\""),
        (json!({ "title": "x", "x": 2e6, "y": 0 }), "cards[0].x: must be from -1000000 to 1000000 (it is 2000000)"),
        (json!({ "title": "x", "parts": "a" }), "cards[0].parts: must be a list, not \"a\""),
        (json!({ "title": "x", "textSize": "xl" }), "cards[0].textSize: must be s, m or l, not \"xl\""),
        (json!({ "checklist": [{ "done": true }] }), "cards[0].checklist[0].text: is required"),
        (json!({ "bullets": ["x".repeat(501)] }), "cards[0].bullets[0] is 501 characters; the limit is 500"),
        (json!({ "link": 5 }), "cards[0].link: must be an object, not number"),
        (json!({ "link": [] }), "cards[0].link: must be an object, not a list"),
    ];
    for (spec, words) in cases {
        assert_eq!(card(spec), words);
    }
}

#[test]
fn the_cards_and_arrows_of_a_call_are_refused_as_a_whole() {
    let cards = |raw: Value, required: bool| said(cards_from(&node(raw), &mut PartLookups::default(), required));
    assert_eq!(
        said(cards_from(&Node::Undefined, &mut PartLookups::default(), true)),
        "cards is required: [{ title, text, bullets, … }]"
    );
    assert_eq!(cards(json!("x"), false), "cards: must be a list, not \"x\"");
    assert_eq!(cards(json!([]), true), "cards: needs at least one card");
    assert_eq!(
        cards(json!([{ "key": "a", "title": "x" }, { "key": "a", "title": "y" }]), true),
        "cards[1].key: \"a\" is used by another card in this call"
    );
    let arrows = |raw: Value| said(arrows_from(&node(raw), "arrows", 3));
    assert_eq!(arrows(json!("x")), "arrows: must be a list of {from, to}, not \"x\"");
    assert_eq!(arrows(json!([{}, {}, {}, {}])), "arrows has 4 items; the limit is 3");
    assert_eq!(arrows(json!([{ "from": 1 }])), "arrows[0]: needs from and to");
    assert_eq!(arrows(json!([{ "from": 1, "to": 2, "via": 3 }])), "arrows[0].via: not a field here. Use: from, to");

    let fresh =
        cards_from(&node(json!([{ "title": "a" }, { "title": "b" }])), &mut PartLookups::default(), true).unwrap();
    let names = CardNames::new(&Node::object(), &fresh).unwrap();
    assert_eq!(
        said(names.resolve(&Node::object(), &json_node(5), "arrows[0].from")),
        "arrows[0].from: there is no card 5 in this call's cards (it has 2, counted from 0)"
    );
    assert_eq!(
        said(names.resolve(&Node::object(), &node(json!({})), "arrows[0].from")),
        "arrows[0].from: must name a card: a key, a place in cards, or a card id, not {}"
    );
}

fn json_node(n: i64) -> Node {
    node(json!(n))
}

/// A board with these cards, as board_create writes it, and their ids.
fn board(specs: Value) -> (BoardWriter, Vec<String>) {
    let fresh = cards_from(&node(specs), &mut PartLookups::default(), true).unwrap();
    let start = object(vec![("id", text("b1")), ("arrows", Node::Array(vec![])), ("cards", Node::Array(vec![]))]);
    let mut w = BoardWriter::new(start);
    for c in &fresh {
        w.add_card(&c.card).unwrap();
    }
    w.ops.clear();
    (w, fresh.iter().map(NewCard::id).collect())
}

fn edit(w: &mut BoardWriter, e: Value) -> AppResult<Value> {
    let mut none = |_: &PartLookups| -> AppResult<Vec<(String, String)>> { Ok(vec![]) };
    apply_edit(w, &node(e), "edits[0]", &mut none)
}

fn parts(w: &BoardWriter, card: usize) -> Vec<Value> {
    read_board(&w.board)["cards"][card]["parts"].as_array().unwrap().clone()
}

#[test]
fn the_writer_refuses_an_op_the_board_cannot_take_and_one_too_large_to_store() {
    let (mut w, _) = board(json!([{ "title": "A" }]));
    let op = object(vec![("type", text("setChrome")), ("cardId", text("cnope")), ("patch", Node::object())]);
    assert_eq!(said(w.apply(op, None)), "That change cannot be made to this board (setChrome)");
    let big = vec![json!({ "kind": "code", "text": "x".repeat(20000) }); 11];
    let huge = card_from(&node(json!({ "parts": big })), "cards[0]", &mut PartLookups::default()).unwrap();
    assert_eq!(said(w.add_card(&huge.card)), "One change is too large; make the card smaller");
}

#[test]
fn an_edit_is_refused_with_the_field_it_names() {
    let (mut w, ids) = board(json!([
        { "title": "A", "text": "words" },
        { "checklist": ["x", "y"] },
        { "parts": [{ "kind": "toggle", "text": "t", "parts": [{ "kind": "text", "text": "in" }] },
                    { "kind": "toggle", "text": "u" }] },
        { "title": "D" },
    ]));
    let (a, b, c, d) = (&ids[0], &ids[1], &ids[2], &ids[3]);
    let first = parts(&w, 0)[0]["id"].clone();
    let list = parts(&w, 1)[0]["id"].clone();
    let toggle = parts(&w, 2)[0]["id"].clone();
    let cases = [
        (json!({ "op": "text", "card": 5 }), "edits[0].card: must be a card id from board_read, not 5".to_owned()),
        (json!({ "op": "edit_frame", "frame": 5 }), "edits[0].frame: must be a frame id from board_read, not 5".into()),
        (
            json!({ "op": "frame", "name": "f".repeat(81), "cards": [a] }),
            "edits[0].name: is 81 characters, and a frame's name has at most 80".into(),
        ),
        (json!({ "op": "frame", "name": "F", "cards": [] }), "edits[0].cards: must list at least one card id from board_read".into()),
        (json!({ "op": "text", "card": a, "part": 5 }), "edits[0].part: must be a part id from board_read, not 5".into()),
        (
            json!({ "op": "text", "card": a, "part": "knope", "text": "x" }),
            format!("edits[0].part: no part \"knope\" on card {a}. board_read lists each card's parts"),
        ),
        (
            json!({ "op": "text", "card": b, "part": list, "text": "x" }),
            format!(
                "edits[0].part: part {} is \"checklist\"; text works on title, headline, text, quote, code, toggle, accordion",
                list.as_str().unwrap()
            ),
        ),
        (json!({ "op": "tick", "card": a, "item": 0 }), format!("edits[0]: card {a} has no checklist part; add one with add_part")),
        (
            json!({ "op": "add_part", "card": a, "inside": 5, "kind": "divider" }),
            "edits[0].inside: must be a toggle's part id, not 5".into(),
        ),
        (
            json!({ "op": "add_part", "card": a, "inside": "knope", "kind": "divider" }),
            format!("edits[0].inside: no toggle \"knope\" on card {a}"),
        ),
        (json!({ "op": "add_part", "card": a, "kind": "divider", "index": 1.5 }), "edits[0].index: must be a whole number, not 1.5".into()),
        (json!({ "op": "add_part", "card": a, "kind": "divider", "index": 5 }), "edits[0].index: must be from 0 to 2 (it is 5)".into()),
        (json!({ "op": "text", "card": d }), "edits[0].text: is required".into()),
        (json!({ "op": "items", "card": b, "items": [] }), "edits[0].items: needs at least one item".into()),
        (
            json!({ "op": "tick", "card": b, "item": 5 }),
            "edits[0].item: there is no item 5 (the list has 2, counted from 0)".into(),
        ),
        (
            json!({ "op": "tick", "card": b, "item": true }),
            "edits[0].item: must be the item's place (from 0) or its text, not true".into(),
        ),
        (json!({ "op": "style", "card": a }), "edits[0]: give at least one of fill, border, bare, shape or textSize".into()),
        (
            json!({ "op": "style", "card": a, "part": first, "fill": "sky" }),
            "edits[0].part: only textSize changes one part; the rest is the whole card".into(),
        ),
        (
            json!({ "op": "style", "card": a, "bare": true, "fill": "sky" }),
            "edits[0]: a bare card has no colour or border; leave fill and border out".into(),
        ),
        (
            json!({ "op": "style", "card": a, "bare": true, "shape": "diamond" }),
            "edits[0]: a bare card has no outline to draw a shape with".into(),
        ),
        (
            json!({ "op": "style", "card": a, "shape": "star" }),
            "edits[0].shape: must be one of rectangle, ellipse, diamond or none, not \"star\"".into(),
        ),
        (
            json!({ "op": "resize", "card": a }),
            "edits[0]: give width, height or both: pixels, or \"hug\" to fit the content".into(),
        ),
        (json!({ "op": "remove_part", "card": a }), "edits[0].part: is required".into()),
        (json!({ "op": "move_part", "card": a }), "edits[0].part: is required".into()),
        (
            json!({ "op": "move_part", "card": c, "part": toggle, "inside": toggle, "index": 0 }),
            "edits[0].inside: a part cannot go inside itself".into(),
        ),
        (json!({ "op": "move_part", "card": a, "part": first }), "edits[0].index: is required: where the part goes, from 0".into()),
        (json!({ "op": "disconnect", "arrow": "x", "from": a }), "edits[0]: give arrow, or from and to, not both".into()),
        (
            json!({ "op": "disconnect", "arrow": "anope" }),
            "edits[0].arrow: no arrow \"anope\" on this board. board_read lists them".into(),
        ),
        (json!({ "op": "disconnect", "from": a }), "edits[0]: give the arrow id, or from and to".into()),
        (json!({ "op": "disconnect", "from": a, "to": b }), format!("edits[0]: no arrow from \"{a}\" to \"{b}\"")),
    ];
    for (e, words) in cases {
        assert_eq!(said(edit(&mut w, e)), words);
    }
    assert!(w.ops.is_empty(), "a refused edit writes nothing");
}

#[test]
fn frames_and_toggles_are_refused_past_what_the_canvas_holds() {
    let (mut w, ids) = board(json!([
        { "title": "A" },
        { "parts": [{ "kind": "toggle", "text": "t" }, { "kind": "toggle", "text": "u" }] },
    ]));
    let (a, c) = (&ids[0], &ids[1]);
    // Two frames of one name are named by id.
    for _ in 0..2 {
        edit(&mut w, json!({ "op": "frame", "name": "F", "cards": [a] })).unwrap();
    }
    assert_eq!(
        said(edit(&mut w, json!({ "op": "edit_frame", "frame": "F", "name": "G" }))),
        "edits[0].frame: 2 frames are called \"F\". Use its id from board_read"
    );
    // Only cards on the board itself can be framed.
    let inner = card_from(&node(json!({ "title": "Inner" })), "cards[0]", &mut PartLookups::default()).unwrap();
    let nested = inner.id();
    w.apply(object(vec![("type", text("createCard")), ("parentId", text(a)), ("card", inner.card)]), None).unwrap();
    assert_eq!(
        said(edit(&mut w, json!({ "op": "frame", "name": "H", "cards": [nested] }))),
        format!("edits[0].cards[0]: card \"{nested}\" is inside another card, and only cards on the board itself can be framed")
    );
    // Three toggles deep, and no deeper.
    // The nested card reads after its parent, so the toggles' card is third.
    let top = parts(&w, 2)[0]["id"].clone();
    let other = parts(&w, 2)[1]["id"].clone();
    let one =
        edit(&mut w, json!({ "op": "add_part", "card": c, "inside": top, "kind": "toggle", "text": "1" })).unwrap();
    let two =
        edit(&mut w, json!({ "op": "add_part", "card": c, "inside": one["part"], "kind": "toggle", "text": "2" }))
            .unwrap();
    assert_eq!(
        said(edit(
            &mut w,
            json!({ "op": "add_part", "card": c, "inside": two["part"], "kind": "toggle", "text": "3" })
        )),
        "edits[0].parts: toggles nest at most 3 deep"
    );
    assert_eq!(
        said(edit(&mut w, json!({ "op": "move_part", "card": c, "part": top, "inside": other, "index": 0 }))),
        "edits[0].inside: toggles nest at most 3 deep, and this would put a part 4 deep"
    );
}
