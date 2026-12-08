//! krnl-docs' search helpers against today's. `tests/fixtures/knowledge.json` is what
//! hub/convex/lib/knowledge.ts gives for a corpus; it is made by
//! `krnl/tools/docs-oracle/gen-knowledge.ts`.

use krnl_core::{AppError, AppResult};
use krnl_docs::js::JsValue;
use krnl_docs::knowledge::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn fixtures() -> Value {
    serde_json::from_str(include_str!("../fixtures/knowledge.json")).unwrap()
}

/// A result as the fixture holds it: `{value}` or `{error}`.
fn result<T: serde::Serialize>(r: AppResult<T>) -> Value {
    match r {
        Ok(v) => json!({ "value": v }),
        Err(AppError::App { message, .. }) => json!({ "error": message }),
        Err(e) => panic!("not an app error: {e}"),
    }
}

/// The fixture's expectation, without the inputs stored beside it.
fn expected(case: &Value) -> Value {
    match case.get("error") {
        Some(e) => json!({ "error": e }),
        None => json!({ "value": case["value"] }),
    }
}

fn number(v: &Value) -> f64 {
    match v {
        Value::String(s) if s == "NaN" => f64::NAN,
        Value::String(s) if s == "Infinity" => f64::INFINITY,
        v => v.as_f64().unwrap(),
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_owned()).collect()
}

#[test]
fn page_sizes_and_review_dates_are_checked_as_today() {
    let all = fixtures();
    for case in all["pageSize"].as_array().unwrap() {
        assert_eq!(result(page_size(number(&case["n"]))), expected(case), "pageSize({})", case["n"]);
    }
    for case in all["reviewDate"].as_array().unwrap() {
        let v = match &case["v"] {
            Value::Null => None,
            Value::String(s) if s == "undefined" => None,
            v => Some(number(v)),
        };
        // JSON keeps 0 and 0.0 apart; JavaScript has one number.
        let got = review_date(v).map(|d| d.map(|d| if d.fract() == 0.0 { json!(d as i64) } else { json!(d) }));
        assert_eq!(result(got), expected(case), "reviewDate({})", case["v"]);
    }
}

#[test]
fn search_words_are_read_as_today() {
    for case in fixtures()["searchWords"].as_array().unwrap() {
        let q = case["q"].as_str().unwrap();
        assert_eq!(result(search_words(q)), expected(case), "searchWords({q:?})");
    }
}

#[test]
fn matching_ranking_and_snippets_are_todays() {
    let all = fixtures();
    let texts = strings(&all["texts"]);
    let word_sets: Vec<Vec<String>> = all["wordSets"].as_array().unwrap().iter().map(strings).collect();
    let mut checked = 0;
    for (i, text) in texts.iter().enumerate() {
        for (j, words) in word_sets.iter().enumerate() {
            let cell = &all["matrix"][i][j];
            let at = format!("text {i} {:?}, words {words:?}", &text.chars().take(30).collect::<String>());
            assert_eq!(json!(matches_words(text, words)), cell["matches"]["value"], "matchesWords: {at}");
            // Exact, not close: the same operations in the same order.
            let r = relevance(text, words);
            assert_eq!(r, cell["relevance"]["value"].as_f64().unwrap(), "relevance: {at}");
            assert_eq!(json!(snippet(text, words)), cell["snippet"]["value"], "snippet: {at}");
            checked += 1;
        }
    }
    assert_eq!(checked, texts.len() * word_sets.len());
    assert!(checked > 300);
}

fn expand(recipe: &Value) -> String {
    recipe
        .as_array()
        .unwrap()
        .iter()
        .map(|part| match part {
            Value::Array(p) => p[0].as_str().unwrap().repeat(p[1].as_u64().unwrap() as usize),
            p => {
                let prefix = p["numbered"].as_str().unwrap();
                (0..p["count"].as_u64().unwrap()).map(|i| format!("{prefix}{i}")).collect::<Vec<_>>().join(" ")
            }
        })
        .collect()
}

#[test]
fn search_tails_are_todays() {
    for (n, case) in fixtures()["searchTail"].as_array().unwrap().iter().enumerate() {
        let tail = search_tail(&expand(&case["recipe"]));
        match case.get("sha256") {
            Some(sha) => {
                let tail = tail.unwrap();
                assert_eq!(tail.encode_utf16().count() as u64, case["length"].as_u64().unwrap(), "tail {n}: length");
                assert_eq!(&hex::encode(Sha256::digest(tail.as_bytes())), sha, "tail {n}");
            }
            None => assert_eq!(json!(tail), case["value"], "tail {n}"),
        }
    }
}

#[test]
fn rich_text_reads_blocks_and_boards_as_today() {
    for case in fixtures()["richText"].as_array().unwrap() {
        let text = case["json"].as_str().unwrap();
        assert_eq!(result(rich_text_json(text)), expected(case), "richText({text:.60})");
    }
}

#[test]
fn markdown_text_tags_and_links_are_todays() {
    let all = fixtures();
    for case in all["markdownText"].as_array().unwrap() {
        let md = case["markdown"].as_str().unwrap();
        assert_eq!(json!(markdown_text(md)), case["value"], "markdownText({md:?})");
    }
    for case in all["tags"].as_array().unwrap() {
        let input = case["input"].as_array().map(|_| strings(&case["input"]));
        assert_eq!(result(tags(input.as_deref())), expected(case), "tags({})", case["input"]);
    }
    for case in all["internalDocTargets"].as_array().unwrap() {
        let md = case["markdown"].as_str().unwrap();
        let blocks = case["blocks"].as_str().map(|b| JsValue::parse(b).unwrap());
        assert_eq!(result(internal_doc_targets(md, blocks.as_ref())), expected(case), "internalDocTargets({md:.40})");
    }
}

// TS: hub/convex/knowledge.test.ts:1266
#[test]
fn formatting_inside_a_word_does_not_split_it_its_runs_read_as_one_word_and_blocks_stay_apart() {
    let blocks = JsValue::parse(
        r#"[
          { "id": "a", "type": "paragraph", "content": [{ "type": "text", "text": "download", "styles": {} }] },
          { "id": "b", "type": "paragraph", "content": [{ "type": "text", "text": "down", "styles": { "bold": true } }, { "type": "text", "text": "load", "styles": {} }] },
          { "id": "c", "type": "table", "content": { "type": "tableContent", "rows": [{ "cells": [[{ "type": "text", "text": "Up", "styles": {} }], [{ "type": "text", "text": "load", "styles": {} }]] }] } }
        ]"#,
    )
    .unwrap();
    let text = rich_text(&blocks).unwrap();
    assert_eq!(text.split('\n').collect::<Vec<_>>(), ["download", "download", "Up", "load"]);
}
