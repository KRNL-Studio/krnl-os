//! The smallest edit between two pages: it says what the new page says, it leaves alone what did not change, and
//! an open page can apply it.

use std::collections::HashSet;

use krnl_docs::document::{blocks_node, parse_document};
use krnl_docs::guards::transform_steps;
use krnl_docs::pm::model::Node;
use krnl_docs::smallest::smallest_edit;
use serde::Deserialize;
use serde_json::{json, Value};

/// A page's JSON without its block ids, and the ids.
fn said(doc: &Node) -> (Value, Vec<String>) {
    fn strip(value: &mut Value, ids: &mut Vec<String>) {
        if let Some(attrs) = value.get_mut("attrs").and_then(Value::as_object_mut) {
            ids.extend(attrs.remove("id").and_then(|id| id.as_str().map(str::to_owned)));
        }
        if let Some(content) = value.get_mut("content").and_then(Value::as_array_mut) {
            content.iter_mut().for_each(|child| strip(child, ids));
        }
    }
    let mut ids = Vec::new();
    // The corpus has pages nested deeper than serde_json reads by itself.
    let text = doc.to_json_string();
    let mut reader = serde_json::Deserializer::from_str(&text);
    reader.disable_recursion_limit();
    let mut value = Value::deserialize(&mut reader).unwrap();
    strip(&mut value, &mut ids);
    (value, ids)
}

/// The edit from `old` to `new`, checked: the steps make a page that says what `new` says, with no id twice.
fn edit(old: &Node, new: &Node) -> Vec<Value> {
    let (steps, doc) = smallest_edit(old, new).unwrap().expect("a page this alike is never replaced whole");
    assert_eq!(said(&doc).0, said(new).0, "{steps:?}");
    let ids = said(&doc).1;
    assert_eq!(ids.iter().collect::<HashSet<_>>().len(), ids.len(), "an id is used twice: {ids:?}");
    assert_eq!(transform_steps(old, &steps).unwrap(), doc, "{steps:?}");
    steps.iter().map(|step| serde_json::from_str(step).unwrap_or(Value::Null)).collect()
}

fn page(blocks: Value) -> Node {
    blocks_node(&blocks).unwrap()
}

fn line(id: &str, text: &str) -> Value {
    json!({ "id": id, "type": "paragraph", "content": text })
}

/// What a page's steps put in, as text.
fn put_in(steps: &[Value]) -> Vec<String> {
    fn text(value: &Value, out: &mut String) {
        if let Some(t) = value["text"].as_str() {
            out.push_str(t);
        }
        value["content"].as_array().into_iter().flatten().for_each(|child| text(child, out));
    }
    let one = |step: &Value| {
        let mut out = String::new();
        text(&step["slice"], &mut out);
        out
    };
    steps.iter().map(one).collect()
}

#[test]
fn a_page_that_says_the_same_changes_nothing() {
    let old = page(json!([line("a", "One"), line("b", "Two")]));
    let new = page(json!([line("x", "One"), line("y", "Two")]));
    assert!(edit(&old, &new).is_empty());
}

#[test]
fn a_changed_word_changes_only_its_letters() {
    let old = page(json!([line("a", "One"), line("b", "Everyone gets a week"), line("c", "Three")]));
    let new = page(json!([line("x", "One"), line("y", "Everyone gets a month"), line("z", "Three")]));
    let steps = edit(&old, &new);
    assert_eq!(put_in(&steps), ["month"]);
    let (_, doc) = smallest_edit(&old, &new).unwrap().unwrap();
    assert_eq!(said(&doc).1, ["a", "b", "c"], "every block is still the block it was");
}

#[test]
fn edits_at_both_ends_leave_the_middle_alone() {
    let old = page(json!([line("a", "First line"), line("b", "Mine"), line("c", "Last line")]));
    let new = page(json!([line("x", "First line."), line("y", "Mine"), line("z", "Last line."), line("n", "New")]));
    let steps = edit(&old, &new);
    assert_eq!(put_in(&steps), ["New", ".", "."], "the last change is made first, so each place still holds");
}

#[test]
fn a_block_added_before_a_changed_one_is_not_taken_for_it() {
    let old = page(json!([line("a", "The price is seven pounds"), line("b", "End")]));
    let new = page(json!([line("x", "A new line"), line("y", "The price is eight pounds"), line("z", "End")]));
    assert_eq!(put_in(&edit(&old, &new)), ["eight", "A new line"]);
}

#[test]
fn another_kind_of_block_keeps_the_words() {
    let old = page(json!([line("a", "Prices"), line("b", "Seven")]));
    let new = page(
        json!([{ "id": "x", "type": "heading", "props": { "level": 2 }, "content": "Prices" }, line("y", "Seven")]),
    );
    let steps = edit(&old, &new);
    assert_eq!((steps.len(), &steps[0]["stepType"]), (1, &json!("replaceAround")));

    let ticked =
        |checked: bool| json!([{ "type": "checkListItem", "props": { "checked": checked }, "content": "Do it" }]);
    let steps = edit(&page(ticked(false)), &page(ticked(true)));
    assert_eq!((steps.len(), &steps[0]["stepType"], &steps[0]["attr"]), (1, &json!("attr"), &json!("checked")));
}

#[test]
fn blocks_under_a_block_and_cells_in_a_table_are_edited_in_place() {
    let nested = |text: &str| json!([{ "type": "bulletListItem", "content": "Top", "children": [line_only("One"), line_only(text)] }]);
    assert_eq!(put_in(&edit(&page(nested("Two")), &page(nested("Two more")))), [" more"]);

    let table = |cell: &str| {
        let cells = |a: &str, b: &str| json!({ "cells": [[{ "type": "text", "text": a, "styles": {} }], [{ "type": "text", "text": b, "styles": {} }]] });
        json!([{ "type": "table", "content": { "type": "tableContent", "rows": [cells("Name", "Price"), cells("Tea", cell)] } }])
    };
    assert_eq!(put_in(&edit(&page(table("7")), &page(table("8")))), ["8"]);
}

fn line_only(text: &str) -> Value {
    json!({ "type": "bulletListItem", "content": text })
}

#[test]
fn blocks_that_say_the_same_and_blocks_that_moved_keep_one_id_each() {
    let old = page(json!([line("a", ""), line("b", ""), line("c", "Same"), line("d", "Same"), line("e", "End")]));
    let new = page(json!([line("b", ""), line("x", "Same"), line("c", "Same"), line("e", "End"), line("a", "")]));
    edit(&old, &new);
    edit(&new, &old);
}

#[test]
fn letters_of_two_units_are_never_cut() {
    edit(&page(json!([line("a", "Go 👍🏽 now")])), &page(json!([line("b", "Go 👍 now")])));
    edit(&page(json!([line("a", "😀😀")])), &page(json!([line("b", "😁😀")])));
}

/// Every page that today's steps make from the corpus, and the way back.
#[test]
fn every_edit_in_the_corpus_is_made_again() {
    let all: Value = serde_json::from_str(include_str!("fixtures/steps.json")).unwrap();
    let documents: Vec<Node> = all["documents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| parse_document(d["content"].as_str().unwrap()).unwrap())
        .collect();
    let mut checked = 0;
    for case in all["cases"].as_array().unwrap() {
        let Some(new) = case["result"].as_str().and_then(|text| parse_document(text).ok()) else { continue };
        let old = &documents[case["doc"].as_u64().unwrap() as usize];
        if said(&new).1.iter().collect::<HashSet<_>>().len() != said(&new).1.len() {
            continue;
        }
        edit(old, &new);
        edit(&new, old);
        checked += 1;
    }
    assert!(checked > 500, "only {checked} pages");
}
