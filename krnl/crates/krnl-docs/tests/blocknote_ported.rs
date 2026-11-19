//! hub/convex/blocknote.test.ts, ported test for test. Each test keeps today's title in snake case
//! and every assertion it makes; a comment above each names the line it comes from.

use krnl_core::{AppError, AppResult};
use krnl_docs::blocknote::{blocks_to_markdown, markdown_to_blocks};
use krnl_docs::document::{blocks_node, document_blocks, document_markdown};
use krnl_docs::pm::model::Node;
use regex::Regex;
use serde_json::{json, Value};

/// `markdownToBlocks`, which these tests expect to succeed.
fn md_blocks(md: &str) -> Vec<Value> {
    markdown_to_blocks(md).unwrap()
}

/// `blocksNode` on a list of blocks, which these tests expect to succeed.
fn node(blocks: &[Value]) -> Node {
    blocks_node(&Value::Array(blocks.to_vec())).unwrap()
}

fn round(md: &str) -> String {
    blocks_to_markdown(&md_blocks(md))
}

/// The blocks a Markdown document holds once stored, as the document reads them back.
fn stored_blocks(md: &str) -> Vec<Value> {
    document_blocks(&node(&md_blocks(md))).unwrap()
}

/// A stored document, exported to Markdown and read again: its blocks before and after, IDs included.
fn read_back(md: &str) -> (Vec<Value>, Vec<Value>) {
    let doc = node(&md_blocks(md));
    let again = node(&md_blocks(&document_markdown(&doc).unwrap()));
    (document_blocks(&doc).unwrap(), document_blocks(&again).unwrap())
}

/// The content of a document's first block, as the document stores it.
fn first_content(md: &str) -> Value {
    stored_blocks(md).remove(0)["content"].clone()
}

/// The code and message a failed document write sends to the client. Today's ConvexError is an
/// `AppError::App` here.
fn failure_of<T>(write: AppResult<T>) -> Value {
    match write {
        Err(AppError::App { code, message }) => json!({ "code": code, "message": message }),
        Err(other) => panic!("Expected an app error, got {other:?}"),
        Ok(_) => panic!("Expected the write to fail"),
    }
}

fn via_editor(md: &str) -> String {
    document_markdown(&node(&md_blocks(md))).unwrap()
}

fn exported(text: &str) -> String {
    document_markdown(&node(&[
        json!({ "type": "paragraph", "content": [{ "type": "text", "text": text, "styles": {} }] }),
    ]))
    .unwrap()
}

/// The stored blocks as JSON, without their ids and props. serde_json sorts object keys where
/// `JSON.stringify` keeps them in the order they were made, which these tests never depend on: they
/// only look for text.
fn plain(md: &str) -> String {
    let json = serde_json::to_string(&stored_blocks(md)).unwrap();
    Regex::new(r#""(id|props)":(\{[^}]*\}|"[^"]*"),?"#).unwrap().replace_all(&json, "").into_owned()
}

/// Stands in an expected value for `expect.any(Array)`: any array matches it.
const ANY_ARRAY: &str = "expect.any(Array)";

/// Vitest's `toMatchObject`: each key the expected object names must be in the actual one and
/// match in the same way, so an empty object matches anything; arrays must be as long and match
/// item by item; numbers compare by value; anything else must be equal.
fn matches_object(actual: &Value, expected: &Value) -> bool {
    match expected {
        Value::String(s) if s == ANY_ARRAY => actual.is_array(),
        Value::Object(want) => want.iter().all(|(k, v)| actual.get(k).is_some_and(|a| matches_object(a, v))),
        Value::Array(want) => actual
            .as_array()
            .is_some_and(|got| got.len() == want.len() && got.iter().zip(want).all(|(a, w)| matches_object(a, w))),
        Value::Number(n) => actual.as_f64().is_some_and(|a| Some(a) == n.as_f64()),
        _ => actual == expected,
    }
}

#[track_caller]
fn assert_matches_object(actual: &Value, expected: &Value) {
    assert!(matches_object(actual, expected), "does not match\n  actual   {actual}\n  expected {expected}");
}

/// The `type` of each block, as `blocks.map((b) => b.type)` gives them.
fn types(blocks: &[Value]) -> Vec<Value> {
    blocks.iter().map(|b| b["type"].clone()).collect()
}

// TS: hub/convex/blocknote.test.ts:36
#[test]
fn markdown_survives_a_round_trip_through_blocks() {
    let md = [
        "# Launch plan",
        "",
        "Ship **Atlas** to *everyone*, see [site](https://example.com) and `code`.",
        "",
        "- one",
        "  - nested",
        "- two",
        "",
        "1. first",
        "2. second",
        "",
        "- [x] done",
        "- [ ] todo",
        "",
        "> quote",
        "",
        "```ts",
        "const a = 1;",
        "```",
        "",
        "---",
        "",
    ]
    .join("\n");
    assert_eq!(round(&md), md);
}

// TS: hub/convex/blocknote.test.ts:64
#[test]
fn text_that_only_looks_like_syntax_stays_text() {
    let blocks =
        [json!({ "type": "paragraph", "content": [{ "type": "text", "text": "# not a heading", "styles": {} }] })];
    let md = blocks_to_markdown(&blocks);
    assert_eq!(md, "\\# not a heading\n");
    assert_eq!(md_blocks(&md)[0]["type"], "paragraph");
}

// TS: hub/convex/blocknote.test.ts:71
#[test]
fn ordinary_block_ids_keep_markdown_readable() {
    assert_eq!(
        blocks_to_markdown(&[json!({
            "id": "heading-id",
            "type": "heading",
            "props": {
                "level": 4,
                "textColor": "default",
                "backgroundColor": "default",
                "textAlignment": "left",
                "isToggleable": false,
            },
            "content": [{ "type": "text", "text": "Readable", "styles": {} }],
            "children": [],
        })]),
        "#### Readable\n"
    );
}

// TS: hub/convex/blocknote.test.ts:91
#[test]
fn rich_block_markdown_retains_kinds_ids_media_metadata_tables_and_toggle_children() {
    let text = |value: &str| json!([{ "type": "text", "text": value, "styles": {} }]);
    let mut blocks = vec![json!({
        "id": "toggle",
        "type": "toggleListItem",
        "props": { "textColor": "red" },
        "content": text("Details"),
        "children": [{ "id": "child", "type": "paragraph", "content": text("Hidden text") }],
    })];
    blocks.extend(["file", "audio", "video", "image"].map(|ty| {
        json!({
            "id": ty,
            "type": ty,
            "props": { "url": format!("https://example.com/{ty}"), "name": ty, "caption": "Caption ``` with ticks" },
        })
    }));
    blocks.push(json!({
        "id": "table",
        "type": "table",
        "content": {
            "type": "tableContent",
            "headerRows": 1,
            "columnWidths": [160, 240],
            "rows": [{ "cells": [text("A|B"), text("C")] }, { "cells": [text("D"), text("E")] }],
        },
    }));
    assert_eq!(md_blocks(&blocks_to_markdown(&blocks)), blocks);
}

// TS: hub/convex/blocknote.test.ts:120
#[test]
fn unrepresentable_formatting_and_paragraph_children_roundtrip_using_rich_fences() {
    let blocks = vec![json!({
        "id": "parent",
        "type": "paragraph",
        "props": { "textAlignment": "center" },
        "content": [{ "type": "text", "text": "Emphasis", "styles": { "underline": true } }],
        "children": [{ "id": "child", "type": "paragraph", "content": [] }],
    })];
    assert_eq!(md_blocks(&blocks_to_markdown(&blocks)), blocks);
}

// TS: hub/convex/blocknote.test.ts:133
#[test]
fn fenced_code_preserves_embedded_fences_and_repeated_blank_lines() {
    let content = "first\n\n\n```\nlast";
    let md = blocks_to_markdown(&[json!({ "type": "codeBlock", "props": { "language": "ts" }, "content": content })]);
    assert_matches_object(
        &md_blocks(&md)[0],
        &json!({ "type": "codeBlock", "props": { "language": "ts" }, "content": content }),
    );
}

// TS: hub/convex/blocknote.test.ts:140
// Today's `test.each` runs this once for each text; here one test checks them all in turn.
#[test]
fn paragraph_syntax_remains_literal() {
    for text in ["1. plain text", "- plain text", "---", "# plain text", "~~plain text~~"] {
        let parsed = md_blocks(&blocks_to_markdown(&[json!({
            "type": "paragraph",
            "content": [{ "type": "text", "text": text, "styles": {} }],
        })]));
        assert_matches_object(
            &parsed[0],
            &json!({ "type": "paragraph", "content": [{ "type": "text", "text": text, "styles": {} }] }),
        );
    }
}

// TS: hub/convex/blocknote.test.ts:150
#[test]
fn inline_code_handles_embedded_ticks_and_tables_retain_their_header_row() {
    let parsed = md_blocks(&blocks_to_markdown(&[json!({
        "type": "paragraph",
        "content": [{ "type": "text", "text": "`a`", "styles": { "code": true } }],
    })]));
    assert_eq!(parsed[0]["content"], json!([{ "type": "text", "text": "`a`", "styles": { "code": true } }]));
    assert_matches_object(
        &md_blocks("| Header | Value |\n| --- | --- |\n| One | Two |")[0],
        &json!({
            "type": "table",
            "content": { "headerRows": 1, "rows": [{ "cells": ANY_ARRAY }, { "cells": ANY_ARRAY }] },
        }),
    );
}

// TS: hub/convex/blocknote.test.ts:161
#[test]
fn invalid_rich_notation_is_rejected_instead_of_silently_becoming_text() {
    // Today throws a plain Error, which is `AppError::Internal` here.
    let e = markdown_to_blocks("```atlas-block\n{\"type\":\n```").unwrap_err();
    assert!(e.to_string().contains("Invalid atlas-block JSON"), "{e}");
    assert!(matches!(e, AppError::Internal(_)), "{e:?}");
}

// TS: hub/convex/blocknote.test.ts:165
#[test]
fn ordered_list_starts_table_alignment_and_formatting_whitespace_remain_reversible() {
    assert_eq!(round("41. First\n42. Second\n"), "41. First\n42. Second\n");
    let table = md_blocks("| Left | Right |\n| :--- | ---: |\n| One | Two |").remove(0);
    assert_matches_object(
        &table["content"],
        &json!({
            "rows": [
                { "cells": [{ "props": { "textAlignment": "left" } }, { "props": { "textAlignment": "right" } }] },
                { "cells": ANY_ARRAY },
            ],
        }),
    );
    let blocks = vec![json!({
        "id": "styled",
        "type": "paragraph",
        "content": [{ "type": "text", "text": " bold ", "styles": { "bold": true } }],
    })];
    assert_eq!(md_blocks(&blocks_to_markdown(&blocks)), blocks);
}

// TS: hub/convex/blocknote.test.ts:180
#[test]
fn the_reserved_rich_fence_language_cannot_turn_a_code_block_into_another_kind() {
    let blocks = vec![json!({
        "id": "literal-extension",
        "type": "codeBlock",
        "props": { "language": "atlas-block" },
        "content": r#"{"type":"file","props":{"url":"https://example.com/a"}}"#,
    })];
    assert_eq!(md_blocks(&blocks_to_markdown(&blocks)), blocks);
}

// TS: hub/convex/blocknote.test.ts:192
#[test]
fn a_plain_table_reads_as_a_markdown_table_and_a_styled_one_keeps_the_lossless_fence() {
    let md = "| Step | Price | Notes |\n| --- | :---: | ---: |\n| Review | Free | No **signup** |\n| Report | ₹149 | a \\| pipe |\n";
    let once = document_markdown(&node(&md_blocks(md))).unwrap();
    assert_eq!(once, md);
    assert_eq!(document_markdown(&node(&md_blocks(&once))).unwrap(), once);
    let mut blocks = document_blocks(&node(&md_blocks(md))).unwrap();
    blocks[0]["content"]["rows"][1]["cells"][0]["props"]["backgroundColor"] = json!("yellow");
    let styled = document_markdown(&node(&blocks)).unwrap();
    assert!(styled.contains("```atlas-block"), "{styled}");
    assert_eq!(document_blocks(&node(&md_blocks(&styled))).unwrap(), blocks);
}

// TS: hub/convex/blocknote.test.ts:207
#[test]
fn reference_style_images_and_links_resolve_against_their_definitions() {
    let blocks = md_blocks(
        "![Plan][img]\n\nSee [Atlas][a] for more.\n\n[img]: https://example.com/plan.png\n[a]: https://atlas.example/start",
    );
    assert_eq!(
        blocks[0],
        json!({ "type": "image", "props": { "url": "https://example.com/plan.png", "caption": "Plan" } })
    );
    assert_matches_object(
        &blocks[1],
        &json!({
            "type": "paragraph",
            "content": [
                { "type": "text", "text": "See " },
                { "type": "link", "href": "https://atlas.example/start", "content": [{ "type": "text", "text": "Atlas" }] },
                { "type": "text", "text": " for more." },
            ],
        }),
    );
    // A reference with no definition is literal text, as CommonMark has it.
    assert!(serde_json::to_string(&md_blocks("[Missing][nope]")).unwrap().contains("Missing"));
}

// TS: hub/convex/blocknote.test.ts:224
#[test]
fn nested_numbered_lists_export_under_their_markers_and_read_back_with_the_same_nesting() {
    let source = "1. Parent\n   1. Nested\n      - Deep\n2. Second\n";
    let once = md_blocks(source);
    let exported = blocks_to_markdown(&once);
    assert!(exported.contains("   1. Nested"), "{exported:?}");
    assert!(exported.contains("      - Deep"), "{exported:?}");
    assert_eq!(md_blocks(&exported), once);
    assert_eq!(once.len(), 2);
    assert_matches_object(&once[0]["children"][0]["children"][0], &json!({ "type": "bulletListItem" }));
}

// TS: hub/convex/blocknote.test.ts:235
#[test]
fn a_numbered_item_past_nine_keeps_its_children_under_the_wider_marker() {
    let source = "9. Nine\n10. Ten\n    - Under ten\n";
    let once = md_blocks(source);
    let exported = blocks_to_markdown(&once);
    assert_eq!(md_blocks(&exported), once);
}

// TS: hub/convex/blocknote.test.ts:242
#[test]
fn a_database_block_whose_names_are_not_text_falls_back_to_its_ids_instead_of_printing_an_object() {
    let md = blocks_to_markdown(&[json!({
        "type": "databaseView",
        "props": { "databaseName": { "forged": true }, "databaseId": "db1", "viewName": ["Board"], "url": { "href": "x" } },
    })]);
    assert_eq!(md.split('\n').skip(1).take(2).collect::<Vec<_>>(), vec!["db1 · View", ""]);
    assert!(!md.contains("[object Object]"), "{md}");
}

// TS: hub/convex/blocknote.test.ts:259
#[test]
fn import_keeps_lists_code_and_nested_quotes_inside_a_quote() {
    let md = "> Intro\n>\n> - one\n> - two\n>\n> ```js\n> code()\n> ```\n>\n> > inner **bold**\n";
    assert_eq!(via_editor(md), md);
    let quote = md_blocks(md).remove(0);
    assert_eq!(
        quote["children"].as_array().map(|children| types(children)),
        Some(vec![json!("bulletListItem"), json!("bulletListItem"), json!("codeBlock"), json!("quote")])
    );
}

// TS: hub/convex/blocknote.test.ts:271
#[test]
fn import_keeps_inline_image_addresses_footnotes_and_front_matter() {
    assert_eq!(via_editor("See ![diagram](https://x.test/a.png) here"), "See [diagram](https://x.test/a.png) here\n");
    assert_eq!(via_editor("![alt][img] inline\n\n[img]: https://x.test/i.png"), "[alt](https://x.test/i.png) inline\n");
    let footnote = via_editor("Claim[^1] here.\n\n[^1]: The source.");
    assert!(plain(&footnote).contains("Claim[^1] here."), "{footnote:?}");
    assert!(plain(&footnote).contains("[^1]: The source."), "{footnote:?}");
    assert_eq!(
        via_editor("---\ntitle: Hello\ntags: [a]\n---\n\nBody"),
        "```yaml\ntitle: Hello\ntags: [a]\n```\n\nBody\n"
    );
    // Dividers around ordinary text are not front matter.
    assert_eq!(
        types(&md_blocks("---\n\nIntro\n\n---\n\nText")),
        vec![json!("divider"), json!("paragraph"), json!("divider"), json!("paragraph")]
    );
}

// TS: hub/convex/blocknote.test.ts:289
#[test]
fn export_keeps_entities_angle_brackets_addresses_and_leading_spaces_as_typed() {
    for text in [
        "Type &amp; to get & and &lt; or &#169;",
        "Use <Widget> and <b>bold</b>",
        "<https://x.test>",
        "see https://x.test/a_b_c, then (www.x.test/p*q).",
        "https://x.test/a_b|c",
        "    indented words\n  second line",
    ] {
        let back = document_blocks(&node(&md_blocks(&exported(text)))).unwrap();
        // As `join` has it, a missing text reads as the empty string.
        let read: String = back[0]["content"]
            .as_array()
            .expect("inline content")
            .iter()
            .map(|c| {
                if c["type"] == "link" {
                    let inner = c["content"].as_array().expect("link content");
                    inner.iter().map(|x| x["text"].as_str().unwrap_or("")).collect::<String>()
                } else {
                    c["text"].as_str().unwrap_or("").to_owned()
                }
            })
            .collect();
        assert_eq!(read, text);
    }
    // An address keeps its underscores rather than gaining backslashes.
    assert_eq!(exported("see https://x.test/a_b_c"), "see https://x.test/a_b_c\n");
}

// TS: hub/convex/blocknote.test.ts:310
#[test]
fn a_table_cell_with_an_address_holding_a_pipe_keeps_the_exact_form_not_a_broken_row() {
    let cell = |text: &str| json!([{ "type": "text", "text": text, "styles": {} }]);
    let md = document_markdown(&node(&[json!({
        "type": "table",
        "content": {
            "type": "tableContent",
            "headerRows": 1,
            "rows": [{ "cells": [cell("Link")] }, { "cells": [cell("https://x.test/a|b")] }],
        },
    })]))
    .unwrap();
    assert!(md.contains("atlas-block"), "{md}");
    assert!(md.contains("https://x.test/a|b"), "{md}");
}

// TS: hub/convex/blocknote.test.ts:328
#[test]
fn code_inside_bold_the_code_keeps_its_own_span_and_the_bold_text_around_it_stays_bold() {
    let md = "**needs `reopen: true`** to claim";
    assert_eq!(
        first_content(md),
        json!([
            { "type": "text", "text": "needs ", "styles": { "bold": true } },
            { "type": "text", "text": "reopen: true", "styles": { "code": true } },
            { "type": "text", "text": " to claim", "styles": {} },
        ])
    );
    assert_eq!(
        first_content("Ship **keep `code` bold** now"),
        json!([
            { "type": "text", "text": "Ship ", "styles": {} },
            { "type": "text", "text": "keep ", "styles": { "bold": true } },
            { "type": "text", "text": "code", "styles": { "code": true } },
            { "type": "text", "text": " bold", "styles": { "bold": true } },
            { "type": "text", "text": " now", "styles": {} },
        ])
    );
    let (before, after) = read_back(md);
    assert_eq!(after, before);
}

// TS: hub/convex/blocknote.test.ts:346
#[test]
fn code_inside_italic_the_code_keeps_its_own_span_and_the_italic_text_around_it_stays_italic() {
    assert_eq!(
        first_content("*italic `code` mid* end"),
        json!([
            { "type": "text", "text": "italic ", "styles": { "italic": true } },
            { "type": "text", "text": "code", "styles": { "code": true } },
            { "type": "text", "text": " mid", "styles": { "italic": true } },
            { "type": "text", "text": " end", "styles": {} },
        ])
    );
}

// TS: hub/convex/blocknote.test.ts:355
#[test]
fn a_link_around_code_is_one_link_the_url_stays_and_the_code_is_plain_text_inside_it() {
    assert_eq!(
        first_content("[a `b` c](https://example.com) end"),
        json!([
            { "type": "link", "href": "https://example.com", "content": [{ "type": "text", "text": "a b c", "styles": {} }] },
            { "type": "text", "text": " end", "styles": {} },
        ])
    );
    assert_eq!(
        first_content("[`npm run lint`](https://example.com/lint) before a PR"),
        json!([
            {
                "type": "link",
                "href": "https://example.com/lint",
                "content": [{ "type": "text", "text": "npm run lint", "styles": {} }],
            },
            { "type": "text", "text": " before a PR", "styles": {} },
        ])
    );
}

// TS: hub/convex/blocknote.test.ts:366
#[test]
fn a_reference_link_around_code_behaves_the_same_way() {
    assert_eq!(
        first_content("[`npm run lint`][lint] now\n\n[lint]: https://example.com/lint"),
        json!([
            {
                "type": "link",
                "href": "https://example.com/lint",
                "content": [{ "type": "text", "text": "npm run lint", "styles": {} }],
            },
            { "type": "text", "text": " now", "styles": {} },
        ])
    );
    assert_eq!(
        first_content("[a `b` c][ref] end\n\n[ref]: https://example.com/r"),
        json!([
            { "type": "link", "href": "https://example.com/r", "content": [{ "type": "text", "text": "a b c", "styles": {} }] },
            { "type": "text", "text": " end", "styles": {} },
        ])
    );
}

// TS: hub/convex/blocknote.test.ts:377
#[test]
fn a_link_inside_bold_keeps_its_bold_code_included() {
    assert_eq!(
        first_content("**[bold `code` link](https://example.com)**"),
        json!([
            {
                "type": "link",
                "href": "https://example.com",
                "content": [{ "type": "text", "text": "bold code link", "styles": { "bold": true } }],
            },
        ])
    );
}

// TS: hub/convex/blocknote.test.ts:387
#[test]
fn code_in_a_table_cell_keeps_its_span_with_bold_text_beside_it_in_the_same_cell() {
    let md = "| Step | Note |\n| --- | --- |\n| Check | **needs `reopen`** to claim |\n| Plain | `code` |\n";
    let table = stored_blocks(md).remove(0);
    assert_eq!(
        table["content"]["rows"][1]["cells"][1]["content"],
        json!([
            { "type": "text", "text": "needs ", "styles": { "bold": true } },
            { "type": "text", "text": "reopen", "styles": { "code": true } },
            { "type": "text", "text": " to claim", "styles": {} },
        ])
    );
    let (before, after) = read_back(md);
    assert_eq!(after, before);
}

// TS: hub/convex/blocknote.test.ts:399
#[test]
fn a_block_the_document_cannot_hold_is_named_by_its_position_and_its_first_80_characters() {
    let text = "Abcdefghij".repeat(10);
    let broken = json!({ "type": "text", "text": text, "styles": { "bold": true, "code": true } });
    assert_eq!(
        failure_of(blocks_node(&json!([
            { "type": "paragraph", "content": [{ "type": "text", "text": "Intro", "styles": {} }] },
            { "type": "paragraph", "content": [broken] },
        ]))),
        json!({
            "code": "bad_request",
            "message": format!("Invalid document block content in block 2 (paragraph): \"{}...\"", &text[..80]),
        })
    );
    // Position counts every top-level block, including the ones that convert.
    let mut blocks = vec![
        json!({ "type": "divider" }),
        json!({ "type": "image", "props": { "url": "https://x.test/a.png" } }),
        json!({ "type": "paragraph", "content": [{ "type": "text", "text": "Hi", "styles": {} }] }),
    ];
    blocks.push(json!({ "type": "paragraph", "content": [{ "type": "text", "text": "a", "styles": { "bold": true, "code": true } }] }));
    assert_matches_object(
        &failure_of(blocks_node(&Value::Array(blocks))),
        &json!({ "message": "Invalid document block content in block 4 (paragraph): \"a\"" }),
    );
}

// TS: hub/convex/blocknote.test.ts:429
#[test]
fn a_nested_block_the_document_cannot_hold_is_named_by_its_dotted_position() {
    let broken = json!({ "type": "text", "text": "needs `reopen`", "styles": { "bold": true, "code": true } });
    assert_matches_object(
        &failure_of(blocks_node(&json!([
            {
                "type": "bulletListItem",
                "content": [{ "type": "text", "text": "Parent", "styles": {} }],
                "children": [
                    { "type": "paragraph", "content": [{ "type": "text", "text": "Fine", "styles": {} }] },
                    { "type": "paragraph", "content": [broken] },
                ],
            },
        ]))),
        &json!({ "message": "Invalid document block content in block 1.2 (paragraph): \"needs `reopen`\"" }),
    );
}

// TS: hub/convex/blocknote.test.ts:447
#[test]
fn a_mention_is_a_mention_member_id_link_both_ways_kept_by_a_stored_page_read_back_kob_60() {
    let id = "k17abcdefghijklmnop";
    let md = format!("Ask [@Asha \\[ops\\] \\*K\\*](mention:{id}) first.\n");
    assert_eq!(
        first_content(&md),
        json!([
            { "type": "text", "text": "Ask ", "styles": {} },
            { "type": "mention", "props": { "memberId": id, "name": "Asha [ops] *K*" } },
            { "type": "text", "text": " first.", "styles": {} },
        ])
    );
    assert_eq!(round(&md), md);
    let (before, after) = read_back(&format!(
        "- [ ] [@Asha](mention:{id}) books the room\n\n| Who | What |\n| --- | --- |\n| [@Asha](mention:{id}) | Venue |\n"
    ));
    // Plain blocks get new ids when read from Markdown; everything else, mentions included, is kept.
    fn no_ids(value: &Value) -> Value {
        match value {
            Value::Object(o) => {
                Value::Object(o.iter().filter(|(k, _)| *k != "id").map(|(k, v)| (k.clone(), no_ids(v))).collect())
            }
            Value::Array(items) => Value::Array(items.iter().map(no_ids).collect()),
            other => other.clone(),
        }
    }
    assert_eq!(no_ids(&Value::Array(after)), no_ids(&Value::Array(before.clone())));
    assert_eq!(serde_json::to_string(&before).unwrap().matches(r#""type":"mention""#).count(), 2);
}

// TS: hub/convex/blocknote.test.ts:463
#[test]
fn only_an_at_name_linked_to_a_member_id_is_a_mention_other_links_stay_links() {
    let content = |md: &str| md_blocks(md).remove(0)["content"].clone();
    assert_eq!(
        content("[Asha](mention:k17abcdefghijklmnop)"),
        json!([
            {
                "type": "link",
                "href": "mention:k17abcdefghijklmnop",
                "content": [{ "type": "text", "text": "Asha", "styles": {} }],
            },
        ])
    );
    assert_eq!(
        content("[@Asha](mention:not-an-id)"),
        json!([
            { "type": "link", "href": "mention:not-an-id", "content": [{ "type": "text", "text": "@Asha", "styles": {} }] },
        ])
    );
    assert_eq!(
        content("[@Asha](https://example.com)"),
        json!([
            { "type": "link", "href": "https://example.com", "content": [{ "type": "text", "text": "@Asha", "styles": {} }] },
        ])
    );
}
