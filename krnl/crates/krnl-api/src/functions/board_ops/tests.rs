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

/// `levels` objects, each the only value of the one before, around a 0.
fn nested(levels: usize) -> String {
    format!("{}0{}", "{\"next\":".repeat(levels), "}".repeat(levels))
}

/// Run `f` on a thread with the stack a call runs on: tokio's blocking threads and the scheduler's
/// job threads both get 2 MiB.
fn on_a_call_stack(f: impl FnOnce() + Send + 'static) {
    std::thread::Builder::new().stack_size(2 << 20).spawn(f).unwrap().join().unwrap();
}

#[test]
fn a_board_at_the_nesting_bound_parses_clones_writes_and_drops_on_a_call_stack() {
    on_a_call_stack(|| {
        let lists = format!("{}{}", "[".repeat(MAX_NESTING), "]".repeat(MAX_NESTING));
        for text in [nested(MAX_NESTING), lists] {
            let node = Node::parse(&text).unwrap();
            let copy = node.clone();
            assert_eq!(copy.json(), text);
            assert!(copy == node);
            drop(copy);
            drop(node);
            let value: Value = parse_json(&text).unwrap();
            let copy = value.clone();
            assert_eq!(copy.to_string(), text);
            assert_eq!(copy, value);
        }
        // The walks stop at their own depths, well inside the bound.
        let board = format!("{{\"cards\":[],\"extra\":{}}}", nested(MAX_NESTING - 1));
        assert_eq!(replay_board(&board, &[]).unwrap_err().to_string(), "Board nesting is too deep");
        // Past the bound nothing is parsed, however deep, and the answer is the one TS gives.
        let far = format!("{{\"cards\":[],\"extra\":{}{}}}", "[".repeat(100_000), "]".repeat(100_000));
        for snapshot in [format!("{{\"cards\":[],\"extra\":{}}}", nested(MAX_NESTING)), far] {
            assert!(matches!(Node::parse(&snapshot), Err(ParseError::Deep(_))));
            assert_eq!(replay_board(&snapshot, &[]).unwrap_err().to_string(), "Board nesting is too deep");
        }
    });
}

#[test]
fn json_past_the_nesting_bound_is_answered_by_its_top_level() {
    let deep = nested(MAX_NESTING);
    for (snapshot, ops, message) in [
        // Not JSON at all, deep or not.
        (format!("{{\"cards\":[],\"extra\":{deep}"), vec![], "Invalid board snapshot"),
        (format!("{deep} x"), vec![], "Invalid board snapshot"),
        // JSON, but not a board.
        (format!("[{deep}]"), vec![], "Invalid board content"),
        (format!("{{\"cards\":{{\"a\":{deep}}}}}"), vec![], "Invalid board content"),
        (format!("{{\"cards\":[],\"x\":{deep},\"cards\":\"no\"}}"), vec![], "Invalid board content"),
        (format!("{{\"cards\":[{deep}]}}"), vec![], "Board nesting is too deep"),
        // A change too deep: an object reaches safeIds, anything else is not a change.
        ("{}".into(), vec![format!("{{\"type\":\"noop\",\"x\":{deep}}}")], "Board nesting is too deep"),
        ("{}".into(), vec![format!("[{deep}]")], "Invalid board change"),
        ("{}".into(), vec![format!("{{\"x\":{deep}")], "Invalid board change"),
        // Changes are read in order: one before the deep one fails first.
        (
            "{}".into(),
            vec!["{\"type\":\"explode\"}".into(), format!("{{\"x\":{deep}}}")],
            "Unsupported board change; save a board snapshot first",
        ),
    ] {
        let start: String = snapshot.chars().take(20).collect();
        assert_eq!(replay_board(&snapshot, &ops).unwrap_err().to_string(), message, "{start}");
    }
    let Err(ParseError::Deep(top)) = Node::parse(&format!("{{\"id\":\"b1\",\"id\":\"b2\",\"x\":{deep}}}")) else {
        panic!("parsed past the bound")
    };
    assert_eq!(top.text("id"), Some("b2"));
    // Brackets inside strings are text, not nesting.
    let text = format!("{{\"cards\":[],\"note\":\"{}\\\"{}\"}}", "[{".repeat(MAX_NESTING), "]".repeat(3));
    assert!(Node::parse(&text).is_ok());
}

#[test]
fn malformed_partial_values_unwind_on_a_call_stack_at_and_below_the_bound() {
    on_a_call_stack(|| {
        for depth in [MAX_NESTING - 1, MAX_NESTING] {
            let deep = nested(depth - 1);
            let lists = format!("{}0{}", "[".repeat(depth - 1), "]".repeat(depth - 1));
            for text in [
                // A deep completed child must drop while its parent's parse fails.
                format!("{{\"built\":{deep},\"bad\":}}"),
                format!("[{lists},]"),
                // Every ancestor has built a sibling when the deepest value fails.
                format!("{}!{}", "{\"built\":0,\"next\":".repeat(depth), "}".repeat(depth)),
                format!("{}!{}", "[0,".repeat(depth), "]".repeat(depth)),
                // A fully built value is dropped when trailing input is refused.
                format!("{} x", nested(depth)),
                // Duplicate replacement drops the deep child before the next error.
                format!("{{\"x\":{deep},\"x\":0,\"bad\":}}"),
            ] {
                assert!(matches!(Node::parse(&text), Err(ParseError::Invalid)));
                assert!(matches!(parse_json::<Value>(&text), Err(ParseError::Invalid)));
            }
        }
    });
}
