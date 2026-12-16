//! The port of `hub/convex/lib/document.ts`: what a document may hold, checked before it is stored,
//! and the conversions between a document node, its blocks and its stored JSON.

use std::collections::HashSet;

use krnl_core::{AppError, AppResult};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::nodes::{block_to_node, blocknote, node_to_block};
use crate::pm::model::{js_value, len16, Fragment, Node, PmError};
use crate::pm::schema::schema;

fn fail<T>(message: impl Into<String>) -> AppResult<T> {
    Err(AppError::app("bad_request", message))
}

fn object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn fields(value: &Map<String, Value>, allowed: &[&str]) -> AppResult<()> {
    if value.keys().any(|k| !allowed.contains(&k.as_str())) {
        return fail("Unknown document content field");
    }
    Ok(())
}

/// `typeof value` for a JSON value.
fn type_of(value: &Value) -> &'static str {
    match value {
        Value::String(_) => "string",
        Value::Number(_) => "number",
        Value::Bool(_) => "boolean",
        _ => "object",
    }
}

/// `Number.isSafeInteger`.
fn safe_integer(value: Option<&Value>) -> Option<i64> {
    let n = value?.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0).then_some(n as i64)
}

/// TS: lib/document.ts inlineContent.
fn inline_content(value: &Value, links: bool) -> AppResult<()> {
    if value.is_string() {
        return Ok(());
    }
    let Value::Array(items) = value else { return fail("Invalid inline content") };
    let styles = &blocknote().styles;
    for item in items {
        if item.is_string() {
            continue;
        }
        let Some(item) = object(item) else { return fail("Invalid inline content") };
        let ty = item.get("type").and_then(Value::as_str);
        if ty == Some("link") && links {
            fields(item, &["type", "href", "content"])?;
            if !item.get("href").is_some_and(Value::is_string) {
                return fail("Invalid document link");
            }
            inline_content(item.get("content").unwrap_or(&Value::Null), false)?;
        } else if ty == Some("mention") && links {
            fields(item, &["type", "props", "content"])?;
            let Some(props) = item.get("props").and_then(object) else { return fail("Invalid mention") };
            fields(props, &["memberId", "name"])?;
            let member_ok = props.get("memberId").and_then(Value::as_str).is_some_and(|id| {
                (10..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            });
            let name_ok = props.get("name").and_then(Value::as_str).is_some_and(|n| len16(n) <= 200);
            let content_ok = match item.get("content") {
                None => true,
                Some(Value::Array(c)) => c.is_empty(),
                Some(_) => false,
            };
            if !(member_ok && name_ok && content_ok) {
                return fail("Invalid mention");
            }
        } else if ty == Some("text") {
            fields(item, &["type", "text", "styles"])?;
            let style_map = match item.get("styles") {
                None => None,
                Some(Value::Object(m)) => Some(m),
                Some(_) => return fail("Invalid styled text"),
            };
            if !item.get("text").is_some_and(Value::is_string) {
                return fail("Invalid styled text");
            }
            for (key, style) in style_map.into_iter().flatten() {
                match styles.get(key) {
                    Some(spec) if type_of(style) == spec.prop_schema => {}
                    _ => return fail("Unsupported or invalid text style"),
                }
            }
        } else {
            return fail("Unsupported inline content type");
        }
    }
    Ok(())
}

/// The most grid columns a table may take, spans counted: as many as it may give widths for. The
/// editor lays a table out on a grid as wide as its widest row, and finding each cell's place on it
/// costs a scan of the row, so this bounds both the grid's memory and the time to lay it out.
pub(crate) const MAX_TABLE_COLUMNS: u64 = 1000;

/// The refusal for a table wider than `MAX_TABLE_COLUMNS`. A page stored before the limit (or by
/// today's backend, which has none) can hold such a table, so callers that move a stored page tell it
/// apart with `is_table_too_wide` and say which page it is.
pub const TABLE_TOO_WIDE: &str = "A table is wider than 1,000 columns, spans counted. Split it into narrower tables";

/// Whether `e` is the refusal for a table wider than `MAX_TABLE_COLUMNS`.
pub fn is_table_too_wide(e: &AppError) -> bool {
    matches!(e, AppError::App { code: "bad_request", message } if message == TABLE_TOO_WIDE)
}

/// TS: lib/document.ts tableContent. The core's own width limit is `table_widths`, checked once the
/// whole document has passed today's checks.
fn table_content(value: &Value) -> AppResult<()> {
    let Some(table) = object(value) else { return fail("Invalid table content") };
    let rows = match table.get("rows") {
        Some(Value::Array(rows)) if table.get("type") == Some(&json!("tableContent")) => rows,
        _ => return fail("Invalid table content"),
    };
    if rows.is_empty() || rows.len() > 1000 {
        return fail("Invalid table content");
    }
    fields(table, &["type", "rows", "columnWidths", "headerRows", "headerCols"])?;
    for key in ["headerRows", "headerCols"] {
        if let Some(v) = table.get(key) {
            if !safe_integer(Some(v)).is_some_and(|n| (0..=1000).contains(&n)) {
                return fail("Invalid table header");
            }
        }
    }
    if let Some(widths) = table.get("columnWidths") {
        let ok = widths.as_array().is_some_and(|w| {
            w.len() <= 1000
                && w.iter().all(|width| {
                    width.is_null() || width.as_f64().is_some_and(|n| n.is_finite() && n > 0.0 && n <= 20_000.0)
                })
        });
        if !ok {
            return fail("Invalid table column widths");
        }
    }
    let mut cells = 0;
    for row in rows {
        let row = match object(row) {
            Some(r) => r,
            None => return fail("Invalid table row"),
        };
        let row_cells = match row.get("cells") {
            Some(Value::Array(c)) if !c.is_empty() && c.len() <= 1000 => c,
            _ => return fail("Invalid table row"),
        };
        cells += row_cells.len();
        if cells > 10_000 {
            return fail("Invalid table row");
        }
        fields(row, &["cells"])?;
        for cell in row_cells {
            if cell.is_null() {
                continue;
            }
            let Some(cell) = object(cell) else {
                inline_content(cell, true)?;
                continue;
            };
            fields(cell, &["type", "content", "props"])?;
            if cell.get("type") != Some(&json!("tableCell")) {
                return fail("Invalid table cell");
            }
            if let Some(content) = cell.get("content") {
                inline_content(content, true)?;
            }
            if let Some(props) = cell.get("props") {
                let Some(props) = object(props) else { return fail("Invalid table cell props") };
                fields(props, &["colspan", "rowspan", "backgroundColor", "textColor", "textAlignment"])?;
                for (key, prop) in props {
                    if key == "colspan" || key == "rowspan" {
                        if !safe_integer(Some(prop)).is_some_and(|n| (1..=1000).contains(&n)) {
                            return fail("Invalid table cell span");
                        }
                    } else if !prop.is_string()
                        || (key == "textAlignment"
                            && !["left", "center", "right", "justify"].contains(&prop.as_str().unwrap()))
                    {
                        return fail("Invalid table cell style");
                    }
                }
            }
        }
    }
    Ok(())
}

/// TS: lib/document.ts validateBlocks: checked before conversion, since BlockNote would otherwise
/// drop unknown props without a word.
pub fn validate_blocks(blocks: &Value, ids: &mut HashSet<String>, depth: usize, count: &mut usize) -> AppResult<()> {
    let specs = &blocknote().blocks;
    let Value::Array(blocks) = blocks else { return fail("Invalid document nesting") };
    if depth > 32 {
        return fail("Invalid document nesting");
    }
    for value in blocks {
        *count += 1;
        let b = match object(value) {
            Some(b) if *count <= 10_000 => b,
            _ => return fail("Invalid document blocks"),
        };
        if b.keys().any(|k| !["id", "type", "props", "content", "children"].contains(&k.as_str())) {
            return fail("Unknown block field");
        }
        let Some((ty, spec)) = b.get("type").and_then(Value::as_str).and_then(|t| specs.get(t).map(|s| (t, s))) else {
            return fail("Unsupported block type");
        };
        if let Some(id) = b.get("id") {
            match id.as_str() {
                Some(id) if !id.is_empty() && len16(id) <= 200 && ids.insert(id.to_string()) => {}
                _ => return fail("Block IDs must be nonempty and unique"),
            }
        }
        if let Some(props) = b.get("props") {
            let Some(props) = object(props) else { return fail("Invalid block props") };
            for (key, prop) in props {
                let ok = spec.prop_schema.get(key).is_some_and(|p| {
                    let expected = match (&p.ty, p.default_value()) {
                        (Some(t), _) => t.as_str(),
                        (None, Some(d)) => type_of(d),
                        (None, None) => "undefined",
                    };
                    let value = js_value(prop.clone());
                    type_of(prop) == expected
                        && (!prop.is_number() || prop.as_f64().is_some_and(f64::is_finite))
                        && p.values.as_ref().is_none_or(|values| values.iter().any(|v| js_value(v.clone()) == value))
                });
                if !ok {
                    return fail(format!("Invalid {ty} property: {key}"));
                }
            }
        }
        if let Some(content) = b.get("content") {
            match spec.content.as_str() {
                "table" => table_content(content)?,
                "none" => {
                    let empty = content == "" || content.as_array().is_some_and(Vec::is_empty);
                    if !empty {
                        return fail("This block has no text content");
                    }
                }
                kind => {
                    inline_content(content, true)?;
                    if kind == "plain" {
                        if let Value::Array(items) = content {
                            let formatted = items.iter().any(|c| {
                                !c.is_string()
                                    && (c.get("type") != Some(&json!("text"))
                                        || !c.is_object()
                                        || c.get("styles")
                                            .and_then(Value::as_object)
                                            .is_some_and(|s| s.values().any(|v| crate::pm::model::truthy(Some(v)))))
                            });
                            if formatted {
                                return fail("Plain blocks cannot carry inline formatting");
                            }
                        }
                    }
                }
            }
        }
        if let Some(children) = b.get("children") {
            validate_blocks(children, ids, depth + 1, count)?;
        }
    }
    Ok(())
}

/// What a check that is not an app error becomes: a bug, as an uncaught exception is today.
fn internal(e: PmError) -> AppError {
    AppError::Internal(anyhow_error(e))
}

fn anyhow_error(e: PmError) -> anyhow::Error {
    anyhow::Error::new(e)
}

/// Either an app error (today's ConvexError, which callers pass on) or a ProseMirror error (a
/// RangeError, which callers turn into their own message).
pub enum CheckError {
    App(AppError),
    Pm(PmError),
}

impl From<PmError> for CheckError {
    fn from(e: PmError) -> Self {
        CheckError::Pm(e)
    }
}

impl From<AppError> for CheckError {
    fn from(e: AppError) -> Self {
        CheckError::App(e)
    }
}

/// TS: lib/document.ts checkDocument.
pub fn check_document(doc: Node) -> Result<Node, CheckError> {
    doc.check()?;
    let s = schema();
    if doc.ty != s.top || doc.child_count() != 1 || doc.first_child().map(|c| c.type_name()) != Some("blockGroup") {
        return Err(AppError::app("bad_request", "Invalid document structure").into());
    }
    let mut ids = HashSet::new();
    let mut problem: Option<&'static str> = None;
    doc.descendants(&mut |node, _, _, _| {
        if problem.is_some() {
            return false;
        }
        if node.node_type().in_group("bnBlock") {
            match node.attr("id").and_then(Value::as_str) {
                Some(id) if !id.is_empty() && len16(id) <= 200 && ids.insert(id.to_string()) => {}
                _ => problem = Some("Block IDs must be nonempty and unique"),
            }
            if problem.is_none() && ids.len() > 10_000 {
                problem = Some("Too many document blocks");
            }
        }
        true
    });
    if let Some(message) = problem {
        return Err(AppError::app("bad_request", message).into());
    }
    let json = doc.to_json_string();
    if len16(&json) > 2_000_000 {
        return Err(AppError::app("bad_request", "Document is too large").into());
    }
    // Never a page that parse_document would not read back.
    if !nests_within(&json, MAX_STORED_JSON_DEPTH) {
        return Err(AppError::app("bad_request", "Invalid document content").into());
    }
    Ok(doc)
}

/// TS: lib/document.ts withoutDerivedLinkProps: a linked database's name, view name and URL are
/// looked up for each reader, so they are never stored in a page.
pub fn without_derived_link_props(blocks: &[Value]) -> Vec<Value> {
    blocks
        .iter()
        .map(|item| {
            let Some(block) = item.as_object() else { return item.clone() };
            let mut out = block.clone();
            if block.get("type") == Some(&json!("databaseView")) {
                if let Some(Value::Object(props)) = block.get("props").filter(|p| crate::pm::model::truthy(Some(p))) {
                    let mut props = props.clone();
                    for key in ["databaseName", "viewName", "url"] {
                        props.insert(key.into(), json!(""));
                    }
                    out.insert("props".into(), Value::Object(props));
                }
            }
            if let Some(Value::Array(children)) = block.get("children") {
                out.insert("children".into(), Value::Array(without_derived_link_props(children)));
            }
            Value::Object(out)
        })
        .collect()
}

/// TS: lib/document.ts ownText: the text a block shows itself, without its children.
fn own_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(own_text).collect(),
        Value::Object(o) => {
            if let Some(Value::String(t)) = o.get("text") {
                t.clone()
            } else if let Some(c) = o.get("content") {
                own_text(c)
            } else if let Some(Value::Array(rows)) = o.get("rows") {
                rows.iter().map(own_text).collect::<Vec<_>>().join(" ")
            } else if let Some(Value::Array(cells)) = o.get("cells") {
                cells.iter().map(own_text).collect::<Vec<_>>().join(" | ")
            } else {
                String::new()
            }
        }
        _ => String::new(),
    }
}

/// The first `n` UTF-16 units of `s`, never splitting a character.
fn slice_units(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..i];
        }
    }
    s
}

/// TS: lib/document.ts blockFailure.
fn block_failure(value: &Value, position: &str) -> String {
    let text = own_text(value.get("content").unwrap_or(&Value::Null)).replace("\r\n", " ").replace('\n', " ");
    let start = if len16(&text) > 80 { format!("{}...", slice_units(&text, 80)) } else { text };
    let ty = match value.get("type") {
        Some(Value::String(t)) => t.clone(),
        other => other.map(Value::to_string).unwrap_or_else(|| "undefined".into()),
    };
    if start.is_empty() {
        format!("Invalid document block content in block {position} ({ty})")
    } else {
        format!("Invalid document block content in block {position} ({ty}): \"{start}\"")
    }
}

/// TS: lib/document.ts locateBlock: names the first block that cannot be stored.
fn locate_block(value: &Value, position: &str) -> AppResult<()> {
    if block_to_node(value).and_then(|n| n.check()).is_err() {
        if let Some(Value::Array(children)) = value.get("children") {
            for (i, child) in children.iter().enumerate() {
                locate_block(child, &format!("{position}.{}", i + 1))?;
            }
        }
        return fail(block_failure(value, position));
    }
    Ok(())
}

/// The core's own limit, after today's checks of each block (so every refusal they make comes first, as
/// today's) and before the page is laid out: no table row wider than `MAX_TABLE_COLUMNS` grid columns,
/// spans counted. The editor lays a
/// table out on a grid as wide as its widest row, so a few wide spans could otherwise ask for gigabytes.
fn table_widths(blocks: &Value) -> AppResult<()> {
    for block in blocks.as_array().into_iter().flatten() {
        if block.get("type") == Some(&json!("table")) {
            let rows = block.get("content").and_then(|c| c.get("rows")).and_then(Value::as_array);
            for row in rows.into_iter().flatten() {
                let cells = row.get("cells").and_then(Value::as_array).into_iter().flatten();
                // Checked already: each span is from 1 to 1000, and a row has at most 1000 cells.
                let width: i64 =
                    cells.map(|cell| safe_integer(cell.get("props").and_then(|p| p.get("colspan"))).unwrap_or(1)).sum();
                if width > MAX_TABLE_COLUMNS as i64 {
                    return fail(TABLE_TOO_WIDE);
                }
            }
        }
        if let Some(children) = block.get("children") {
            table_widths(children)?;
        }
    }
    Ok(())
}

/// Whether `blocks` hold a table the core will not lay out as a page again, nested ones included: more
/// than 1,000 rows, more than 1,000 cells in a row, more than 10,000 cells, more than 1,000 column widths,
/// a span over 1,000, or a row wider than `MAX_TABLE_COLUMNS` grid columns, spans counted. Today's checks
/// (`table_content`) and the core's width limit (`table_widths`) refuse each. The editor never runs them,
/// so a stored page, a revision or an archive can hold such a table; callers that move one use this to
/// name the page and say what to do (DECISIONS.md, 16 Dec 2026). The device kit's preflight
/// (hub/public/agent/atlas-knowledge.mjs `largeTable`) measures the same.
pub fn holds_oversized_table(blocks: &Value) -> bool {
    blocks.as_array().into_iter().flatten().any(|block| {
        (block.get("type") == Some(&json!("table")) && oversized_table(block.get("content")))
            || block.get("children").is_some_and(holds_oversized_table)
    })
}

fn oversized_table(content: Option<&Value>) -> bool {
    let limit = MAX_TABLE_COLUMNS as usize;
    let Some(content) = content else { return false };
    if content.get("columnWidths").and_then(Value::as_array).is_some_and(|w| w.len() > limit) {
        return true;
    }
    let rows = content.get("rows").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if rows.len() > limit {
        return true;
    }
    let mut cells = 0;
    for row in rows {
        let row = row.get("cells").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        cells += row.len();
        if row.len() > limit || cells > 10_000 {
            return true;
        }
        let mut width = 0;
        for cell in row {
            let prop = |name: &str| cell.get("props").and_then(|p| p.get(name));
            // Any number past 1,000, whole or not (1e300, say).
            let past = |name: &str| prop(name).and_then(Value::as_f64).is_some_and(|n| n > 1000.0);
            if past("colspan") || past("rowspan") {
                return true;
            }
            // A span the checks refuse (0, negative, fractional) is refused for that, not for size.
            width += safe_integer(prop("colspan")).filter(|n| *n > 1).unwrap_or(1);
        }
        if width > MAX_TABLE_COLUMNS as i64 {
            return true;
        }
    }
    false
}

/// TS: lib/document.ts blocksNode: blocks as a checked document.
pub fn blocks_node(blocks: &Value) -> AppResult<Node> {
    validate_blocks(blocks, &mut HashSet::new(), 0, &mut 0)?;
    table_widths(blocks)?;
    let blocks = blocks.as_array().unwrap();
    let values = if blocks.is_empty() {
        vec![json!({ "type": "paragraph", "content": [] })]
    } else {
        without_derived_link_props(blocks)
    };
    let s = schema();
    let built = (|| -> Result<Node, CheckError> {
        let containers = values.iter().map(block_to_node).collect::<Result<Vec<_>, _>>()?;
        let group = Node::create_checked(s.id("blockGroup"), None, Fragment::from_array(containers), Vec::new())?;
        let doc = Node::create_checked(s.top, None, Fragment::from_array(vec![group]), Vec::new())?;
        check_document(doc)
    })();
    match built {
        Ok(doc) => Ok(doc),
        Err(CheckError::App(e)) => Err(e),
        Err(CheckError::Pm(_)) => {
            for (i, value) in values.iter().enumerate() {
                locate_block(value, &(i + 1).to_string())?;
            }
            fail("Invalid document block content")
        }
    }
}

/// How deep stored JSON may nest. Today's parseDocument has no limit of its own: it reads a page
/// as deep as V8's stack allows (about 1,100 blocks in Node 22) and calls a deeper one "Invalid
/// document content". Here the limit is fixed, at 126 blocks of plain paragraphs, so reading any
/// page fits a 2 MiB thread stack (a tokio worker's) even in a debug build; a release build reads
/// 1,000 blocks on one. Pages written as blocks stop at 32 anyway. KOB-277.
pub const MAX_STORED_JSON_DEPTH: usize = 512;

/// Whether JSON text nests no deeper than `limit`, counted without parsing it.
pub fn nests_within(text: &str, limit: usize) -> bool {
    let (mut depth, mut in_string, mut escaped) = (0usize, false, false);
    for b in text.bytes() {
        if in_string {
            match b {
                _ if escaped => escaped = false,
                b'\\' => escaped = true,
                b'"' => in_string = false,
                _ => {}
            }
        } else {
            match b {
                b'"' => in_string = true,
                b'[' | b'{' => {
                    depth += 1;
                    if depth > limit {
                        return false;
                    }
                }
                b']' | b'}' => depth = depth.saturating_sub(1),
                _ => {}
            }
        }
    }
    true
}

/// `JSON.parse` for stored JSON, without serde_json's own nesting limit of 128: a page 31 blocks
/// deep is 129 levels of ProseMirror JSON.
pub(crate) fn parse_stored_json(content: &str) -> Result<Value, PmError> {
    if !nests_within(content, MAX_STORED_JSON_DEPTH) {
        return Err(PmError(format!("JSON nests deeper than {MAX_STORED_JSON_DEPTH}")));
    }
    let mut de = serde_json::Deserializer::from_str(content);
    de.disable_recursion_limit();
    Value::deserialize(&mut de).and_then(|v| de.end().map(|()| v)).map_err(|e| PmError(e.to_string()))
}

/// TS: lib/document.ts:262 parseDocument: stored JSON as a checked document.
pub fn parse_document(content: &str) -> AppResult<Node> {
    if len16(content) > 2_000_000 {
        return fail("Document is too large");
    }
    match parse_stored_json(content)
        .and_then(|json| Node::from_json(&json))
        .map_err(CheckError::Pm)
        .and_then(check_document)
    {
        Ok(doc) => Ok(doc),
        Err(CheckError::App(e)) => Err(e),
        Err(CheckError::Pm(_)) => fail("Invalid document content"),
    }
}

/// TS: lib/document.ts documentBlocks.
pub fn document_blocks(doc: &Node) -> AppResult<Vec<Value>> {
    let mut blocks = Vec::new();
    if let Some(group) = doc.first_child() {
        for node in group.content.iter() {
            blocks.push(node_to_block(node).map_err(internal)?);
        }
    }
    Ok(without_derived_link_props(&blocks))
}

/// TS: lib/document.ts:279 documentMarkdown.
pub fn document_markdown(doc: &Node) -> AppResult<String> {
    Ok(crate::blocknote::blocks_to_markdown(&document_blocks(doc)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table(rows: Vec<Value>) -> Value {
        json!([{ "type": "table", "content": { "type": "tableContent", "rows": rows } }])
    }

    fn spanned(colspan: u64) -> Value {
        json!({ "type": "tableCell", "content": [], "props": { "colspan": colspan } })
    }

    #[test]
    fn a_table_wider_than_its_column_limit_is_refused_before_it_is_laid_out() {
        // Two cells each a thousand columns wide, over 600 rows: a grid of 1.2 million cells, where
        // the same spans over a thousand rows would ask for gigabytes.
        let mut rows = vec![json!({ "cells": [spanned(1000), spanned(1000)] })];
        rows.extend((0..600).map(|_| json!({ "cells": ["x"] })));
        let e = blocks_node(&table(rows)).unwrap_err();
        assert!(is_table_too_wide(&e), "{e}");
        let e = blocks_node(&table(vec![json!({ "cells": [spanned(999), "a", "b"] })])).unwrap_err();
        assert!(is_table_too_wide(&e), "{e}");
        // Today's own refusals come first, as today's backend makes them, even in a row past the limit.
        for row in [json!({ "cells": [spanned(1001)] }), json!({ "cells": [spanned(600), spanned(600), spanned(0)] })] {
            let e = blocks_node(&table(vec![row])).unwrap_err();
            assert_eq!(e.to_string(), "Invalid table cell span");
        }
        let e = blocks_node(&table(vec![json!({ "cells": [spanned(600), spanned(600), 7] })])).unwrap_err();
        assert!(!is_table_too_wide(&e), "{e}");
        // A wide table nested under another block is found too.
        let nested =
            json!([{ "type": "paragraph", "children": table(vec![json!({ "cells": [spanned(600), spanned(600)] })]) }]);
        assert!(is_table_too_wide(&blocks_node(&nested).unwrap_err()));
        // A thousand columns, spans counted, is still a table.
        blocks_node(&table(vec![json!({ "cells": [spanned(998), "a", "b"] })])).unwrap();
    }

    /// A table as the editor stores one and `node_to_block` reads it back: every row `columns` cells,
    /// and a width for each column.
    fn even_table(rows: usize, columns: usize) -> Value {
        let row = json!({ "cells": vec![json!("x"); columns] });
        json!([{ "type": "table", "content": { "type": "tableContent", "columnWidths": vec![Value::Null; columns],
            "rows": vec![row; rows] } }])
    }

    #[test]
    fn a_table_too_large_to_lay_out_is_told_apart_from_its_blocks_whatever_refuses_it() {
        for (blocks, too_large) in [
            (even_table(2, 1000), false),
            (even_table(1000, 10), false),
            (even_table(10, 1000), false),
            // The editor's own shape, which today's checks refuse for its column widths or its cells.
            (even_table(2, 1001), true),
            (even_table(1001, 1), true),
            (even_table(11, 1000), true),
            (table(vec![json!({ "cells": [spanned(600), spanned(600)] })]), true),
            (table(vec![json!({ "cells": [spanned(1001)] })]), true),
            (
                table(vec![json!({ "cells": [{ "type": "tableCell", "content": [], "props": { "rowspan": 1001 } }] })]),
                true,
            ),
            (table(vec![json!({ "cells": [spanned(500), spanned(500)] })]), false),
            (
                table(vec![
                    json!({ "cells": [{ "type": "tableCell", "content": [], "props": { "colspan": 1e300 } }] }),
                ]),
                true,
            ),
            // A span the checks refuse for what it is, not for its size.
            (table(vec![json!({ "cells": [spanned(0), "x"] })]), false),
            (json!([{ "type": "paragraph", "children": even_table(2, 1001) }]), true),
            (json!([{ "type": "paragraph", "content": "no table" }]), false),
        ] {
            assert_eq!(holds_oversized_table(&blocks), too_large, "{blocks:.200}");
            if too_large {
                assert!(blocks_node(&blocks).is_err());
            }
        }
        blocks_node(&even_table(2, 1000)).unwrap();
    }

    #[test]
    fn a_refused_block_is_named_by_its_position() {
        let blocks = json!([
            { "type": "paragraph", "content": "fine" },
            { "type": "paragraph", "content": [{ "type": "link", "href": "x", "content": [{ "type": "text", "text": "code link", "styles": { "code": true } }] }] }
        ]);
        let e = blocks_node(&blocks).unwrap_err();
        assert_eq!(e.to_string(), "Invalid document block content in block 2 (paragraph): \"code link\"");
    }

    /// A page `levels` blocks deep, each block inside the one before, as stored: 4 levels of JSON
    /// for each block, and 5 more.
    fn nested_page(levels: usize) -> String {
        let mut inner = format!(
            r#"{{"type":"blockContainer","attrs":{{"id":"b{levels}"}},"content":[{{"type":"paragraph","content":[{{"type":"text","text":"deep"}}]}}]}}"#
        );
        for i in (1..levels).rev() {
            inner = format!(
                r#"{{"type":"blockContainer","attrs":{{"id":"b{i}"}},"content":[{{"type":"paragraph","content":[{{"type":"text","text":"x"}}]}},{{"type":"blockGroup","content":[{inner}]}}]}}"#
            );
        }
        format!(r#"{{"type":"doc","content":[{{"type":"blockGroup","content":[{inner}]}}]}}"#)
    }

    // TS: lib/document.ts:262 parseDocument reads every one of these today.
    #[test]
    fn stored_pages_past_serde_jsons_nesting_limit_are_read_up_to_a_fixed_one() {
        assert!(serde_json::from_str::<Value>(&nested_page(31)).is_err(), "past serde_json's own limit");
        // A 2 MiB stack, as a tokio worker has, so the deepest page is read anywhere.
        let run = std::thread::Builder::new().stack_size(2 << 20).spawn(|| {
            for levels in [31, 33, 126] {
                let doc = parse_document(&nested_page(levels)).unwrap();
                let json = doc.to_json_string();
                assert_eq!(parse_document(&json).unwrap().to_json_string(), json);
                assert_eq!(document_blocks(&doc).unwrap().len(), 1);
                let y = crate::yjs::YDoc::new(1);
                y.write(&doc, &mut Default::default());
                assert_eq!(y.read().doc.to_json_string(), json);
            }
            assert!(nests_within(&nested_page(126), MAX_STORED_JSON_DEPTH));
            assert!(!nests_within(&nested_page(127), MAX_STORED_JSON_DEPTH));
            for refused in [nested_page(127), format!("{}{}", "[".repeat(100_000), "]".repeat(100_000))] {
                assert_eq!(parse_document(&refused).unwrap_err().to_string(), "Invalid document content");
            }
            // Nor is a page that deep checked for storing, however it was made.
            let deep = nested_page(127);
            let mut de = serde_json::Deserializer::from_str(&deep);
            de.disable_recursion_limit();
            let doc = Node::from_json(&Value::deserialize(&mut de).unwrap()).unwrap();
            match check_document(doc) {
                Err(CheckError::App(e)) => assert_eq!(e.to_string(), "Invalid document content"),
                _ => panic!("a page past the limit was checked for storing"),
            }
            // Brackets inside strings are text, not nesting.
            assert!(nests_within(r#"["[[[\"[[[", "{{{"]"#, 1));
        });
        run.unwrap().join().unwrap();
    }

    #[test]
    fn unknown_props_are_refused_before_conversion() {
        let e = blocks_node(&json!([{ "type": "heading", "props": { "level": 7 } }])).unwrap_err();
        assert_eq!(e.to_string(), "Invalid heading property: level");
    }
}
