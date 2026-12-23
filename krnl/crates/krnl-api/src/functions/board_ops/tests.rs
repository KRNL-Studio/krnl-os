use super::*;
type Case = (String, String, String, Option<String>, Option<String>);
#[test]
fn operations_and_inverses_match_the_typescript_including_key_order() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    for (start, op, want, inverse, error) in cases {
        let mut board = parse_board_json(&start, "Invalid canvas snapshot").unwrap();
        let op = parse_board_json(&op, "Invalid canvas change").unwrap();
        let got = apply_board_op(&mut board, &op);
        // The TypeScript recording predates the rename. Only this message changed.
        let expected = match error.as_deref() {
            Some("Unsupported board change; save a board snapshot first") => {
                Some("Unsupported canvas change; save a canvas snapshot first")
            }
            other => other,
        };
        match expected {
            Some(e) => assert_eq!(got.unwrap_err().to_string(), e, "{}", op.json()),
            None => assert_eq!(got.unwrap().map(|n| n.json()), inverse, "inverse {}", op.json()),
        }
        assert_eq!(board.json(), want, "board {}", op.json());
    }
}
#[test]
fn replay_checks_limits_content_ids_and_changes() {
    for (snapshot, ops, message) in [
        ("{".to_owned(), vec![], "Invalid canvas snapshot"),
        ("[]".into(), vec![], "Invalid canvas content"),
        ("{\"cards\":null}".into(), vec![], "Invalid canvas content"),
        ("{}".into(), vec!["{".into()], "Invalid canvas change"),
        ("{}".into(), vec!["[]".into()], "Invalid canvas change"),
        ("{}".into(), vec!["{\"type\":\"explode\"}".into()], "Unsupported canvas change; save a canvas snapshot first"),
        (
            " ".repeat(MAX_REPLAY_CHARS + 1),
            vec![],
            "Canvas changes are too large to read; open the canvas in KRNL OS to save it first",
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
    let mut deep: Node = parse_board_json("{\"cards\":[]}", "Invalid canvas snapshot").unwrap();
    for _ in 0..102 {
        deep = obj(&[("cards", Node::Array(vec![obj(&[("children", deep.get("cards").clone())])]))]);
    }
    assert_eq!(find_card(&deep, &Node::text("missing")).unwrap_err().to_string(), "Canvas nesting is too deep");
}

#[test]
fn legacy_replay_reads_past_the_typescript_write_nesting_guard() {
    let snapshot = format!("{}0{}", "{\"next\":".repeat(202), "}".repeat(202));
    assert_eq!(
        parse_board_json::<Node>(&snapshot, "Invalid canvas snapshot").unwrap_err().to_string(),
        "Canvas nesting is too deep"
    );
    assert!(replay_board(&snapshot, &[]).unwrap().get("cards").array());
}

#[test]
fn replay_refuses_deep_new_operations_before_deserializing() {
    for (depth, error) in [(300, "Canvas nesting is too deep"), (20_000, "Invalid canvas change")] {
        let nested = format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        let change = format!(r#"{{"type":"noop","metadata":{nested}}}"#);
        assert_eq!(replay_board("{}", &[change]).unwrap_err().to_string(), error);
    }
}

// The native guard for new JSON and the stack-safe reader for legacy snapshots have different limits.
#[test]
fn json_nested_past_the_limit_is_refused_unread() {
    let arrays = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n));
    let objects = |n: usize| format!("{}1{}", "{\"a\":".repeat(n), "}".repeat(n));
    let native_limit = krnl_docs::document::MAX_STORED_JSON_DEPTH;
    let (deepest_arrays, deepest_objects) = (arrays(native_limit), objects(native_limit));
    std::thread::Builder::new()
        .stack_size(2 * 1024 * 1024)
        .spawn(move || {
            assert!(parse_board_snapshot(&deepest_arrays, "Invalid canvas snapshot").is_ok());
            assert!(parse_board_snapshot(&deepest_objects, "Invalid canvas snapshot").is_ok());
        })
        .unwrap()
        .join()
        .unwrap();
    for deep in [arrays(native_limit + 1), arrays(200_000), objects(100_000)] {
        assert_eq!(replay_board("{}", &[deep]).unwrap_err().to_string(), "Invalid canvas change");
    }
    for depth in [native_limit + 1, 200_000] {
        assert_eq!(replay_board(&arrays(depth), &[]).unwrap_err().to_string(), "Invalid canvas content");
    }
    assert!(replay_board(&objects(100_000), &[]).is_ok());
    // Brackets inside a string are text, not nesting.
    assert!(parse_board_json::<Node>(&format!("\"{}\"", "[".repeat(10_000)), "Invalid JSON").is_ok());
}

#[test]
fn a_wide_object_reads_in_js_key_order_without_sorting_per_key() {
    // 2000 index keys, largest first, around keys that stay in the order they came, and a repeat of "5":
    // JS puts index keys first, ascending, keeps the first place of a repeated key and takes its last value.
    let mut fields = vec![r#""b":0"#.to_owned()];
    fields.extend((0..2000).rev().map(|n| format!(r#""{n}":{n}"#)));
    fields.extend([r#""a":0"#, r#""5":"last""#, r#""4294967295":0"#, r#""01":0"#].map(str::to_owned));
    let object = format!("{{{}}}", fields.join(","));
    let mut want: Vec<String> = (0..2000).map(|n| n.to_string()).collect();
    want.extend(["b", "a", "4294967295", "01"].map(str::to_owned));

    // Shallow (serde) and past MAX_JSON_DEPTH (the legacy frame reader) read it the same way.
    let deep = format!("{}{object}{}", "[".repeat(MAX_JSON_DEPTH + 4), "]".repeat(MAX_JSON_DEPTH + 4));
    for (text, depth) in [(object.clone(), 0), (deep, MAX_JSON_DEPTH + 4)] {
        INDEX_KEYS.with(|n| n.set(0));
        let mut node = parse_board_snapshot(&text, "Invalid canvas snapshot").unwrap();
        // Each key's place is worked out once. Sorting again on every new key worked it out about
        // 2000 * 2000 * 11 / 2 times.
        assert!(INDEX_KEYS.with(std::cell::Cell::get) <= want.len(), "depth {depth}");
        for _ in 0..depth {
            node = node.arr()[0].clone();
        }
        let keys: Vec<&str> = node.entries().iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, want, "depth {depth}");
        assert_eq!(node.get("5").str(), Some("last"), "depth {depth}");
        assert_eq!(node.get("1999").scalar(), Some(&Value::from(1999)), "depth {depth}");
    }
}
