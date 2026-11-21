use super::*;
type Case = (String, String, String, Option<String>, Option<String>);
#[test]
fn operations_and_inverses_match_the_typescript_including_key_order() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    for (start, op, want, inverse, error) in cases {
        let mut board = parse_board_json(&start, "Invalid board snapshot").unwrap();
        let op = parse_board_json(&op, "Invalid board change").unwrap();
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
    let mut deep: Node = parse_board_json("{\"cards\":[]}", "Invalid board snapshot").unwrap();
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

#[test]
fn replay_refuses_deep_containers_before_deserializing() {
    let nested = format!("{}{}", "[".repeat(20_000), "]".repeat(20_000));
    let snapshot = format!(r#"{{"cards":[],"metadata":{nested}}}"#);
    let change = format!(r#"{{"type":"noop","metadata":{nested}}}"#);
    for (board, changes) in [(snapshot.as_str(), vec![]), ("{}", vec![change])] {
        assert_eq!(replay_board(board, &changes).unwrap_err().to_string(), "Board nesting is too deep");
    }
}
