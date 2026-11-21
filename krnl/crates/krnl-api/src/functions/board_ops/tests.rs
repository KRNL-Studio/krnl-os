use super::*;
type Case = (String, String, String, Option<String>, Option<String>);
#[test]
fn operations_and_inverses_match_the_typescript_including_key_order() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    for (start, op, want, inverse, error) in cases {
        let mut board = Node::parse(&start).unwrap();
        let op = Node::parse(&op).unwrap();
        let got = apply_board_op(&mut board, &op);
        match error {
            Some(e) => assert_eq!(got.unwrap_err().to_string(), e, "{}", op.json()),
            None => assert_eq!(got.unwrap().map(|n| n.json()), inverse, "inverse {}", op.json()),
        }
        assert_eq!(board.json(), want, "board {}", op.json());
    }
}
#[test]
fn replay_checks_limits_content_ids_and_changes() {
    for (snapshot, ops, message) in [
        ("{".to_owned(), vec![], "Invalid board snapshot"),
        ("[]".into(), vec![], "Invalid board content"),
        ("{\"cards\":null}".into(), vec![], "Invalid board content"),
        ("{}".into(), vec!["{".into()], "Invalid board change"),
        ("{}".into(), vec!["[]".into()], "Invalid board change"),
        ("{}".into(), vec!["{\"type\":\"explode\"}".into()], "Unsupported board change; save a board snapshot first"),
        (
            " ".repeat(MAX_REPLAY_CHARS + 1),
            vec![],
            "Board changes are too large to read; open the board in KRNL OS to save it first",
        ),
    ] {
        assert_eq!(replay_board(&snapshot, &ops).unwrap_err().to_string(), message);
    }
    let b = replay_board(
        r#"{"id":"b.1","cards":[{"id":"c.1","x":1}]}"#,
        &[r#"{"type":"moveCard","cardId":"c.1","x":2,"y":3}"#.into()],
    )
    .unwrap();
    assert_eq!(b.json(), r#"{"id":"b_1","cards":[{"id":"c_1","x":2,"y":3}]}"#);
    let mut deep = Node::object();
    assert_eq!(safe_ids(&mut deep, 201).unwrap_err().to_string(), "Board nesting is too deep");
    let mut deep = Node::parse("{\"cards\":[]}").unwrap();
    for _ in 0..102 {
        deep = obj(&[("cards", Node::Array(vec![obj(&[("children", deep.get("cards").clone())])]))]);
    }
    assert_eq!(find_card(&deep, &Node::text("missing")).unwrap_err().to_string(), "Board nesting is too deep");
}

#[test]
fn replay_reaches_the_typescript_nesting_guard_past_jsons_default_limit() {
    let snapshot = format!("{}0{}", "{\"next\":".repeat(202), "}".repeat(202));
    assert_eq!(replay_board(&snapshot, &[]).unwrap_err().to_string(), "Board nesting is too deep");
}

// Not in TS (krnl/DECISIONS.md, "board JSON past 512 levels is refused unread").
#[test]
fn json_nested_past_the_limit_is_refused_unread() {
    let arrays = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n));
    let objects = |n: usize| format!("{}1{}", "{\"a\":".repeat(n), "}".repeat(n));
    // The deepest text that is read, on a stack the size of a tokio worker's.
    let (deepest_arrays, deepest_objects) = (arrays(MAX_JSON_DEPTH), objects(MAX_JSON_DEPTH));
    std::thread::Builder::new()
        .stack_size(2 * 1024 * 1024)
        .spawn(move || {
            assert!(Node::parse(&deepest_arrays).is_ok());
            assert!(Node::parse(&deepest_objects).is_ok());
        })
        .unwrap()
        .join()
        .unwrap();
    for deep in [arrays(MAX_JSON_DEPTH + 1), arrays(200_000), objects(100_000)] {
        assert!(Node::parse(&deep).is_err());
        assert_eq!(replay_board(&deep, &[]).unwrap_err().to_string(), "Invalid board snapshot");
        assert_eq!(replay_board("{}", &[deep]).unwrap_err().to_string(), "Invalid board change");
    }
    // Brackets inside a string are text, not nesting.
    assert!(Node::parse(&format!("\"{}\"", "[".repeat(10_000))).is_ok());
}
