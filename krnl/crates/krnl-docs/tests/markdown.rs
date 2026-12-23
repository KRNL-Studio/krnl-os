//! krnl-docs' Markdown against today's. `tests/fixtures/markdown.json` is what
//! hub/convex/lib/blocknote.ts gives for every CommonMark and GFM spec example and a corpus of
//! its own; it is made by `krnl/tools/docs-oracle/gen-markdown.ts`.

use krnl_core::AppError;
use krnl_docs::blocknote::{blocks_to_markdown, markdown_to_blocks};
use krnl_docs::document::{blocks_node, document_blocks, parse_document};
use serde_json::{json, Value};

fn fixtures() -> Value {
    serde_json::from_str(include_str!("fixtures/markdown.json")).unwrap()
}

fn message(e: AppError) -> String {
    match e {
        AppError::App { message, .. } => message,
        other => format!("not an app error: {other}"),
    }
}

/// Ids in order, as the fixture script adds them, counted from 1 in each page.
fn with_ids(blocks: &[Value], next: &mut u32) -> Value {
    Value::Array(
        blocks
            .iter()
            .map(|b| {
                let mut b = b.clone();
                if b.get("id").is_none_or(Value::is_null) {
                    *next += 1;
                    b["id"] = json!(format!("md-{next}"));
                }
                let kids = b.get("children").and_then(Value::as_array).cloned().unwrap_or_default();
                b["children"] = with_ids(&kids, next);
                b
            })
            .collect(),
    )
}

fn page_markdown(blocks: &Value) -> Result<String, String> {
    let doc = blocks_node(blocks).map_err(message)?;
    Ok(blocks_to_markdown(&document_blocks(&doc).map_err(message)?))
}

/// Where markdown-rs reads Markdown differently from today's micromark, and krnl-docs does not
/// correct it (KOB-283). Each must still differ, so the list stays true.
const KNOWN_DIFFERENCES: [&str; 5] = ["commonmark 5", "commonmark 6", "commonmark 7", "commonmark 606", "own: tabs"];

/// Every case is checked and every difference listed, so one run shows the whole picture.
fn report(failures: Vec<String>, checked: usize) {
    if !failures.is_empty() {
        let shown: Vec<&str> = failures.iter().take(25).map(String::as_str).collect();
        panic!("{} of {checked} differ:\n\n{}", failures.len(), shown.join("\n\n"));
    }
}

/// A save uses the page that `blocks_node` makes as it is, so it must be the page its stored text gives.
#[test]
fn a_page_made_from_blocks_is_the_page_its_text_gives() {
    let mut checked = 0;
    for case in fixtures()["parse"].as_array().unwrap() {
        let Ok(blocks) = markdown_to_blocks(case["markdown"].as_str().unwrap()) else { continue };
        let Ok(made) = blocks_node(&with_ids(&blocks, &mut 0)) else { continue };
        let text = made.to_json_string();
        let read = parse_document(&text).map_err(message).unwrap();
        assert_eq!((&read, read.to_json_string()), (&made, text), "{}", case["source"]);
        checked += 1;
    }
    assert!(checked > 600, "only {checked} pages were checked");
}

#[test]
fn markdown_becomes_todays_blocks_and_page() {
    let all = fixtures();
    let cases = all["parse"].as_array().unwrap();
    let mut failures = Vec::new();
    let mut known = Vec::new();
    for case in cases {
        let source = case["source"].as_str().unwrap();
        let md = case["markdown"].as_str().unwrap();
        if KNOWN_DIFFERENCES.contains(&source) {
            known.push(source);
            match markdown_to_blocks(md) {
                Ok(blocks) if case["blocks"].as_array() == Some(&blocks) => {
                    failures.push(format!("{source}: now matches today; take it off KNOWN_DIFFERENCES"))
                }
                _ => {}
            }
            continue;
        }
        match markdown_to_blocks(md) {
            // Today throws a plain Error, which callers see as a server error.
            Err(e) => {
                if case.get("error").is_none() || !matches!(e, AppError::Internal(_)) {
                    failures.push(format!("{source} {md:?}: refused with {e:?}"));
                }
            }
            Ok(_) if case.get("error").is_some() => {
                failures.push(format!("{source} {md:?}: today refuses with {}", case["error"]));
            }
            Ok(blocks) => {
                let got = Value::Array(blocks.clone());
                if got != case["blocks"] {
                    failures.push(format!("{source} {md:?}: blocks\n  ours   {got}\n  theirs {}", case["blocks"]));
                    continue;
                }
                let want = match (case.get("markdownOut"), case.get("docError")) {
                    (Some(m), _) => Ok(m.as_str().unwrap().to_owned()),
                    (_, Some(e)) => Err(e.as_str().unwrap().to_owned()),
                    _ => panic!("{source}: neither markdownOut nor docError"),
                };
                let got = page_markdown(&with_ids(&blocks, &mut 0));
                if got != want {
                    failures.push(format!("{source} {md:?}: page\n  ours   {got:?}\n  theirs {want:?}"));
                }
            }
        }
    }
    report(failures, cases.len());
    assert_eq!(known.len(), KNOWN_DIFFERENCES.len());
    assert!(cases.len() > 700);
}

#[test]
fn pages_become_todays_markdown() {
    let all = fixtures();
    let mut failures = Vec::new();
    let mut checked = 0;
    for case in all["print"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let blocks: Vec<Value> = serde_json::from_str(case["blocks"].as_str().unwrap()).unwrap();
        let got = blocks_to_markdown(&blocks);
        if got != case["markdown"].as_str().unwrap() {
            failures.push(format!("{name}:\n  ours   {got:?}\n  theirs {:?}", case["markdown"]));
        }
        checked += 1;
    }
    // The document corpus too: its blocks as documentBlocks gives them, and documentMarkdown.
    let documents: Value = serde_json::from_str(include_str!("fixtures/documents.json")).unwrap();
    for case in documents["cases"].as_array().unwrap() {
        if !case["error"].is_null() {
            continue;
        }
        let name = case["name"].as_str().unwrap();
        let got = blocks_to_markdown(case["blocksOut"].as_array().unwrap());
        if got != case["markdown"].as_str().unwrap() {
            failures.push(format!("document {name}:\n  ours   {got:?}\n  theirs {:?}", case["markdown"]));
        }
        checked += 1;
    }
    report(failures, checked);
    assert!(checked > 80);
}

/// Today stops with a server error somewhere past 2,000 nested quotes, when V8's stack runs out;
/// here the limit is fixed, and nothing deep can overflow the stack of the thread that asks.
#[test]
fn deep_markdown_is_refused_without_overflowing_the_stack() {
    use krnl_docs::blocknote::MAX_MARKDOWN_DEPTH;
    let quotes = |n: usize| format!("{} deep", ">".repeat(n));
    // The root, the quotes, a paragraph and its text.
    let blocks = markdown_to_blocks(&quotes(MAX_MARKDOWN_DEPTH - 3)).unwrap();
    let mut depth = 0;
    let mut b = &blocks[0];
    while let Some(kid) = b.get("children").and_then(|c| c.get(0)) {
        depth += 1;
        b = kid;
    }
    assert_eq!(depth, MAX_MARKDOWN_DEPTH - 4);
    assert!(matches!(markdown_to_blocks(&quotes(MAX_MARKDOWN_DEPTH - 2)), Err(AppError::Internal(_))));
    assert!(matches!(markdown_to_blocks(&quotes(5_000)), Err(AppError::Internal(_))));
    let list: String = (0..400).map(|i| format!("{}- level {i}\n", "  ".repeat(i))).collect();
    assert_eq!(markdown_to_blocks(&list).unwrap()[0]["type"], "bulletListItem");
    let stars = format!("{}x{}", "*".repeat(600), "*".repeat(600));
    assert!(markdown_to_blocks(&stars).is_ok());
    // A fence's JSON past serde_json's own limit of 128 levels: today's JSON.parse has none.
    let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
    let fence = format!("```atlas-block\n{{\"type\":\"paragraph\",\"props\":{{\"x\":{deep}}}}}\n```");
    assert_eq!(markdown_to_blocks(&fence).unwrap()[0]["type"], "paragraph");
}

#[test]
fn a_whole_web_address_with_an_escaped_pipe_becomes_a_link_in_a_table_cell() {
    let blocks =
        markdown_to_blocks("| Link | Code |\n| --- | --- |\n| https\\://example.com/?q=a\\|b | `a \\| b` |").unwrap();
    let cells = &blocks[0]["content"]["rows"][1]["cells"];
    let address = "https://example.com/?q=a|b";
    assert_eq!(cells[0][0]["type"], "link");
    assert_eq!(cells[0][0]["href"], address);
    assert_eq!(cells[0][0]["content"][0]["text"], address);
    assert_eq!(cells[1][0]["text"], "a | b");
    assert_eq!(cells[1][0]["styles"]["code"], true);
}
