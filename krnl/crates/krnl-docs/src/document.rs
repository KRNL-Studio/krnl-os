//! The port of `hub/convex/lib/document.ts`: what a document may hold, checked before it is stored,
//! and the conversions between a document node, its blocks and its stored JSON.

use std::collections::HashSet;

use krnl_core::{AppError, AppResult};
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

/// TS: lib/document.ts tableContent.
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
                        && !(prop.is_number() && !prop.as_f64().is_some_and(f64::is_finite))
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
    if len16(&doc.to_json_string()) > 2_000_000 {
        return Err(AppError::app("bad_request", "Document is too large").into());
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

/// TS: lib/document.ts blocksNode: blocks as a checked document.
pub fn blocks_node(blocks: &Value) -> AppResult<Node> {
    validate_blocks(blocks, &mut HashSet::new(), 0, &mut 0)?;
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

/// TS: lib/document.ts parseDocument: stored JSON as a checked document.
pub fn parse_document(content: &str) -> AppResult<Node> {
    if len16(content) > 2_000_000 {
        return fail("Document is too large");
    }
    let parsed = serde_json::from_str::<Value>(content).map_err(|e| PmError(e.to_string()));
    match parsed.and_then(|json| Node::from_json(&json)).map_err(CheckError::Pm).and_then(check_document) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_block_is_named_by_its_position() {
        let blocks = json!([
            { "type": "paragraph", "content": "fine" },
            { "type": "paragraph", "content": [{ "type": "link", "href": "x", "content": [{ "type": "text", "text": "code link", "styles": { "code": true } }] }] }
        ]);
        let e = blocks_node(&blocks).unwrap_err();
        assert_eq!(e.to_string(), "Invalid document block content in block 2 (paragraph): \"code link\"");
    }

    #[test]
    fn unknown_props_are_refused_before_conversion() {
        let e = blocks_node(&json!([{ "type": "heading", "props": { "level": 7 } }])).unwrap_err();
        assert_eq!(e.to_string(), "Invalid heading property: level");
    }
}
