//! What a small picture of a row shows: the first rows of a table, where the cards of a canvas are and the blocks of an
//! app page. The lines at the top of a page are kept beside it (krnl-store's pages.rs). Lengths and places only, never
//! the words, so a list of a hundred rows stays small. The hub draws them (hub/src/knowledge/picture.ts).

use std::cell::{Cell, RefCell};

use krnl_core::access::Visible;
use krnl_core::{AppResult, Table};
use krnl_store::{line_length as length, Doc, Index, IndexRange, Order, Read};
use serde_json::{json, Value};

use super::super::boards::snapshot_summary;
use super::super::js::truthy;
use super::super::str_of;
use crate::access::{in_workspace, viewer_for};

const ROWS: usize = 6;
/// Rows read at a time once the first ones were archived. No batch is larger (`Read::walk_projected_batch`).
const MORE: usize = 64;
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
    let rows = first_rows(r, me, &range)?;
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

/// The first rows that are not archived. A few are read at first, as few tables begin with archived rows, and more at a
/// time after that.
fn first_rows(r: &Read, me: &Doc, range: &IndexRange) -> AppResult<Vec<Doc>> {
    const FIELDS: &[&str] = &["workspaceId", "databaseId", "values", "archived"];
    let mut rows = Vec::new();
    let (mut last, mut wanted) = (RefCell::new(None), ROWS);
    loop {
        let read = Cell::new(0);
        let batch = r.walk_projected_batch(range, Order::Asc, FIELDS, last.get_mut().take().as_ref(), wanted)?;
        let live = batch.filter(|row| {
            read.set(read.get() + 1);
            last.replace(Some(range.index().cursor(row)));
            !truthy(row.get("archived"))
        });
        rows.extend(
            live.visible_take(&viewer_for(me), &in_workspace, ROWS - rows.len()).into_iter().map(Visible::into_inner),
        );
        if rows.len() == ROWS || read.get() < wanted {
            return Ok(rows);
        }
        wanted = MORE;
    }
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
    let Ok((_, cards, preview)) = snapshot_summary(str_of(board, "board")) else { return (0, json!([])) };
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
