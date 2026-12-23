//! What a small picture of a row shows: the first rows of a table, where the cards of a canvas are and the blocks of an
//! app page. The lines at the top of a page are kept beside it (krnl-store's pages.rs). Lengths and places only, never
//! the words, so a list of a hundred rows stays small. The hub draws them (hub/src/knowledge/picture.ts).

use krnl_core::access::Visible;
use krnl_core::{AppResult, Table};
use krnl_store::{line_length as length, Doc, Index, Order, Read};
use serde_json::{json, Value};

use super::super::board_ops::parse_board_snapshot;
use super::super::boards::board_summary;
use super::super::js::truthy;
use super::super::str_of;
use crate::access::{in_workspace, viewer_for};

const ROWS: usize = 6;
const BLOCKS: usize = 8;

/// The first rows of a table: how long each name is, then either a number beside the largest of them (`bars`) or how
/// long the next column's words are (`words`).
pub(super) fn table(r: &Read, me: &Doc, database: &Doc) -> AppResult<Value> {
    let properties = database.get("properties").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    let of = |kinds: &[&str]| properties.iter().find(|p| p["type"].as_str().is_some_and(|t| kinds.contains(&t)));
    let id = |p: Option<&Value>| p.and_then(|p| p["id"].as_str()).unwrap_or_default().to_owned();
    let title = id(of(&["title"]));
    let numbers = of(&["number"]);
    let beside = numbers.or_else(|| of(&["status", "select", "text", "date", "email", "url", "phone"]));
    let range = Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", str_of(database, "_id"));
    let rows = r.walk(&range, Order::Asc, None)?.filter(|row| !truthy(row.get("archived"))).visible_take(
        &viewer_for(me),
        &in_workspace,
        ROWS,
    );
    let rows: Vec<Doc> = rows.into_iter().map(Visible::into_inner).collect();
    let value = |row: &Doc, property: &str| row.get("values").map(|v| v[property].clone()).unwrap_or_default();
    let beside_id = id(beside);
    let amounts: Vec<f64> = rows.iter().map(|row| value(row, &beside_id).as_f64().unwrap_or(0.0).abs()).collect();
    let most = amounts.iter().copied().fold(0.0, f64::max);
    let lines: Vec<Value> = rows
        .iter()
        .zip(&amounts)
        .map(|(row, amount)| {
            let name = value(row, &title).as_str().map_or(0, length);
            let next = if numbers.is_some() {
                json!(if most > 0.0 { (amount / most * 100.0).round() / 100.0 } else { 0.0 })
            } else {
                json!(words_of(beside, &value(row, &beside_id)))
            };
            json!([name, next])
        })
        .collect();
    Ok(json!({ "of": if numbers.is_some() { "bars" } else { "words" }, "rows": lines }))
}

/// How long a value reads: a choice by its name, never its id.
fn words_of(property: Option<&Value>, value: &Value) -> usize {
    let Some(text) = value.as_str() else { return 0 };
    let choices = property.and_then(|p| p["settings"]["options"].as_array());
    let chosen =
        choices.into_iter().flatten().find(|o| o["id"].as_str() == Some(text)).and_then(|o| o["name"].as_str());
    length(chosen.unwrap_or(text))
}

/// How many cards a canvas has, and where its first ones are: `[x, y, width, height, words]`.
pub(super) fn canvas(board: &Doc) -> (usize, Value) {
    let Ok(parsed) = parse_board_snapshot(str_of(board, "board"), "Canvas is not valid JSON") else {
        return (0, json!([]));
    };
    let (_, cards, preview) = board_summary(&parsed);
    let boxes = preview
        .iter()
        .map(|c| json!([c["x"], c["y"], c["w"], c["h"], c["label"].as_str().map_or(0, length)]))
        .collect();
    (cards, Value::Array(boxes))
}

/// The kinds of block an app page shows, in reading order: a number, a chart, a table and so on.
pub(super) fn app(page: &Doc) -> Value {
    fn walk(block: &Value, out: &mut Vec<Value>) {
        if out.len() >= BLOCKS {
            return;
        }
        // Of tabs, the one that opens first.
        let shown = if block["tabs"].is_array() { &block["tabs"][0] } else { block };
        match shown["children"].as_array() {
            Some(children) => children.iter().for_each(|child| walk(child, out)),
            None => out.extend(block["type"].as_str().map(Value::from)),
        }
    }
    let mut out = Vec::new();
    if let Some(spec) = page.get("spec") {
        walk(&spec["root"], &mut out);
    }
    Value::Array(out)
}
