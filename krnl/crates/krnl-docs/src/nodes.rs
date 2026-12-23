//! BlockNote's conversions between blocks and ProseMirror nodes (@blocknote/core 0.55,
//! `src/api/nodeConversions/blockToNode.ts` and `nodeToBlock.ts`), for today's schema. Blocks are
//! JSON values in the shape the API takes and gives. The block, inline content and style schemas
//! come from `schema/blocknote.json`, dumped from the backend's own editor by `krnl/tools/docs-oracle`.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::pm::model::{allowed_marks, truthy, Fragment, Mark, Node, PmError, PmResult};
use crate::pm::schema::schema;

#[derive(Deserialize, Debug)]
pub struct PropSpec {
    /// `"__undefined__"` in the file where the default is `undefined`.
    pub default: Value,
    #[serde(rename = "type")]
    pub ty: Option<String>,
    pub values: Option<Vec<Value>>,
}

impl PropSpec {
    pub fn default_value(&self) -> Option<&Value> {
        (self.default != "__undefined__").then_some(&self.default)
    }
}

#[derive(Deserialize, Debug)]
pub struct BlockSpec {
    #[serde(rename = "type")]
    pub ty: String,
    /// `inline`, `table`, `plain` or `none`.
    pub content: String,
    #[serde(rename = "propSchema")]
    pub prop_schema: HashMap<String, PropSpec>,
}

#[derive(Deserialize, Debug)]
#[serde(untagged)]
pub enum InlineSpec {
    Builtin(String),
    Custom {
        #[serde(rename = "type")]
        ty: String,
        content: String,
        #[serde(rename = "propSchema")]
        prop_schema: HashMap<String, Value>,
    },
}

#[derive(Deserialize, Debug)]
pub struct StyleSpec {
    #[serde(rename = "propSchema")]
    pub prop_schema: String,
}

#[derive(Deserialize, Debug)]
pub struct BlockNoteSchema {
    pub blocks: HashMap<String, BlockSpec>,
    pub inline: HashMap<String, InlineSpec>,
    pub styles: HashMap<String, StyleSpec>,
}

/// The editor's block, inline content and style schemas.
pub fn blocknote() -> &'static BlockNoteSchema {
    static SCHEMA: OnceLock<BlockNoteSchema> = OnceLock::new();
    SCHEMA.get_or_init(|| serde_json::from_str(include_str!("schema/blocknote.json")).expect("blocknote.json is valid"))
}

fn fail<T>(message: impl Into<String>) -> PmResult<T> {
    Err(PmError(message.into()))
}

/// A new block id: `UniqueID.options.generateID`, a version 4 UUID on the server.
pub fn generate_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// TS: pmUtil.ts isPlainContentNodeType.
fn is_plain_content(type_name: &str) -> bool {
    let bn = blocknote();
    if bn.blocks.get(type_name).is_some_and(|b| b.content == "plain") {
        return true;
    }
    matches!(bn.inline.get(type_name), Some(InlineSpec::Custom { content, .. }) if content == "plain")
}

fn node_id(name: &str) -> PmResult<u16> {
    match schema().node_type(name) {
        Some(t) => Ok(t.id),
        None => fail(format!("node type {name} not found in schema")),
    }
}

// ---------------------------------------------------------------- blocks to nodes

/// TS: blockToNode.ts styledTextToNodes.
fn styled_text_to_nodes(text: &str, styles: Option<&Value>, block_type: Option<&str>) -> PmResult<Vec<Node>> {
    let bn = blocknote();
    let mut marks = Vec::new();
    if let Some(Value::Object(styles)) = styles.filter(|s| truthy(Some(s))) {
        for (style, value) in styles {
            let Some(config) = bn.styles.get(style) else {
                return fail(format!("style {style} not found in styleSchema"));
            };
            if !truthy(Some(value)) {
                continue;
            }
            match config.prop_schema.as_str() {
                "boolean" => marks.push(Mark::named(style, None)?),
                "string" => marks.push(Mark::named(style, Some(&json!({ "stringValue": value })))?),
                other => return fail(format!("Unreachable case: {other}")),
            }
        }
    }
    let plain = block_type.is_some_and(|t| schema().node_type(t).is_some() && is_plain_content(t));
    let allowed = if plain { allowed_marks(node_id(block_type.unwrap())?, marks) } else { marks };
    if plain {
        return Ok(if text.is_empty() { Vec::new() } else { vec![Node::text_node(text, allowed)?] });
    }
    let mut nodes = Vec::new();
    // `.split(/(\n)/g)`, without the empty strings.
    let mut rest = text;
    while !rest.is_empty() {
        match rest.find('\n') {
            Some(0) => {
                nodes.push(Node::create_checked(node_id("hardBreak")?, None, Fragment::empty(), Vec::new())?);
                rest = &rest[1..];
            }
            Some(i) => {
                nodes.push(Node::text_node(&rest[..i], allowed.clone())?);
                rest = &rest[i..];
            }
            None => {
                nodes.push(Node::text_node(rest, allowed.clone())?);
                rest = "";
            }
        }
    }
    Ok(nodes)
}

fn styled_text(item: &Value, block_type: Option<&str>) -> PmResult<Vec<Node>> {
    match item.get("text") {
        Some(Value::String(t)) => styled_text_to_nodes(t, item.get("styles"), block_type),
        _ => fail("Cannot read the text of styled text"),
    }
}

/// TS: blockToNode.ts styledTextArrayToNodes.
fn styled_text_array_to_nodes(content: &Value, block_type: Option<&str>) -> PmResult<Vec<Node>> {
    match content {
        Value::String(s) => styled_text_to_nodes(s, None, block_type),
        Value::Array(items) => {
            let mut nodes = Vec::new();
            for item in items {
                nodes.extend(styled_text(item, block_type)?);
            }
            Ok(nodes)
        }
        _ => fail("content is not iterable"),
    }
}

/// TS: blockToNode.ts linkToNodes.
fn link_to_nodes(link: &Value) -> PmResult<Vec<Node>> {
    let href = link.get("href").cloned().unwrap_or(Value::Null);
    let link_mark = Mark::named("link", Some(&json!({ "href": href })))?;
    let content = link.get("content").cloned().unwrap_or(Value::Null);
    styled_text_array_to_nodes(&content, None)?
        .into_iter()
        .map(|node| match node.type_name() {
            "text" => {
                let mut marks = node.marks.to_vec();
                marks.push(link_mark.clone());
                Ok(node.mark(marks))
            }
            "hardBreak" => Ok(node),
            _ => fail("unexpected node type"),
        })
        .collect()
}

fn item_type(item: &Value) -> Option<&str> {
    item.get("type").and_then(Value::as_str)
}

/// TS: blockToNode.ts inlineContentToNodes.
pub fn inline_content_to_nodes(content: &[Value], block_type: Option<&str>) -> PmResult<Vec<Node>> {
    let mut nodes = Vec::new();
    for item in content {
        match item {
            Value::String(_) => nodes.extend(styled_text_array_to_nodes(item, block_type)?),
            Value::Null => return fail("Cannot read properties of null (reading 'type')"),
            _ if item_type(item) == Some("link") => nodes.extend(link_to_nodes(item)?),
            _ if item_type(item) == Some("text") => nodes.extend(styled_text(item, block_type)?),
            _ => nodes.push(block_or_inline_content_to_content_node(item)?),
        }
    }
    Ok(nodes)
}

/// A table cell given as an object of type `tableCell`. TS: util/table.ts isPartialTableCell.
fn is_partial_table_cell(cell: &Value) -> bool {
    cell.is_object() && item_type(cell) == Some("tableCell")
}

/// TS: util/table.ts isTableCell: a cell with both props and content.
fn is_table_cell(cell: &Value) -> bool {
    is_partial_table_cell(cell) && cell.get("props").is_some() && cell.get("content").is_some()
}

fn span(cell: &Value, name: &str) -> PmResult<usize> {
    if !is_table_cell(cell) {
        return Ok(1);
    }
    match cell.get("props").and_then(|p| p.get(name)) {
        None | Some(Value::Null) => Ok(1),
        Some(v) => v.as_u64().map(|n| n as usize).ok_or_else(|| PmError(format!("Invalid {name}"))),
    }
}

/// The `{row, col}` each relative cell takes in the table's grid. TS: tables.ts
/// getTableCellOccupancyGrid (with util/table.ts mapTableCell).
/// Each grid cell's `(row, col)` in the table's rows, or `None` where no cell covers it.
type Grid = Vec<Vec<Option<(usize, usize)>>>;

/// The grid, and the grid column each relative cell starts at (as getAbsoluteTableCells finds it:
/// the first grid cell it covers, row by row, is the top left of its span).
fn occupancy_grid(rows: &[Vec<Value>]) -> PmResult<(Grid, Vec<Vec<usize>>)> {
    let height = rows.len();
    let mut width = 0;
    for row in rows {
        let mut w = 0;
        for cell in row {
            w += span(cell, "colspan")?;
        }
        width = width.max(w);
    }
    if width as u64 > crate::document::MAX_TABLE_COLUMNS {
        return fail(crate::document::TABLE_TOO_WIDE);
    }
    let mut grid: Vec<Vec<Option<(usize, usize)>>> = vec![vec![None; width]; height];
    let mut starts: Vec<Vec<usize>> = rows.iter().map(|cells| Vec::with_capacity(cells.len())).collect();
    for (row, cells) in rows.iter().enumerate() {
        for (col, raw) in cells.iter().enumerate() {
            // mapTableCell gives every cell props, so a partial cell's own spans count here.
            let mapped_span = |name: &str| -> PmResult<usize> {
                if is_partial_table_cell(raw) {
                    match raw.get("props").and_then(|p| p.get(name)) {
                        None | Some(Value::Null) => Ok(1),
                        Some(v) => v.as_u64().map(|n| n as usize).ok_or_else(|| PmError(format!("Invalid {name}"))),
                    }
                } else {
                    Ok(1)
                }
            };
            let (rowspan, colspan) = (mapped_span("rowspan")?, mapped_span("colspan")?);
            let mut start = None;
            'find: for (i, grid_row) in grid.iter().enumerate().skip(row) {
                for j in col..width {
                    if grid_row.get(j).is_none_or(Option::is_none) {
                        start = Some((i, j));
                        break 'find;
                    }
                }
            }
            let Some((start_row, start_col)) = start else {
                return fail("Unable to create occupancy grid for table, no more available cells");
            };
            starts[row].push(start_col);
            for i in start_row..start_row + rowspan {
                let Some(grid_row) = grid.get_mut(i) else {
                    return fail("Cannot read properties of undefined");
                };
                for j in start_col..start_col + colspan {
                    if grid_row.len() <= j {
                        grid_row.resize(j + 1, None);
                    }
                    if grid_row[j].is_some() {
                        return fail(format!(
                            "Unable to create occupancy grid for table, cell at {i},{j} is already occupied"
                        ));
                    }
                    grid_row[j] = Some((row, col));
                }
            }
        }
    }
    Ok((grid, starts))
}

/// TS: tables.ts getAbsoluteTableCells: the grid column of a relative cell. Read from where the
/// grid placed it, rather than by scanning the whole grid for each cell.
fn absolute_col(starts: &[Vec<usize>], row: usize, col: usize) -> PmResult<usize> {
    match starts.get(row).and_then(|r| r.get(col)) {
        Some(&c) => Ok(c),
        None => fail(format!(
            "Unable to resolve relative table cell indices for table, cell at {row},{col} is not occupied"
        )),
    }
}

/// TS: blockToNode.ts tableContentToNodes.
pub fn table_content_to_nodes(table: &Value) -> PmResult<Vec<Node>> {
    let count = |key: &str| table.get(key).and_then(Value::as_u64).unwrap_or(0) as usize;
    let (header_rows, header_cols) = (count("headerRows"), count("headerCols"));
    let widths: Vec<Value> = table.get("columnWidths").and_then(Value::as_array).cloned().unwrap_or_default();
    let Some(Value::Array(row_values)) = table.get("rows") else { return fail("Invalid table rows") };
    let rows: Vec<Vec<Value>> =
        row_values.iter().map(|r| r.get("cells").and_then(Value::as_array).cloned().unwrap_or_default()).collect();
    let (_, starts) = occupancy_grid(&rows)?;
    let width_at = |i: usize| widths.get(i).cloned().unwrap_or(Value::Null);
    let mut row_nodes = Vec::new();
    for (row_index, cells) in rows.iter().enumerate() {
        let mut column_nodes = Vec::new();
        for (cell_index, cell) in cells.iter().enumerate() {
            let abs = absolute_col(&starts, row_index, cell_index)?;
            let mut colwidth = if truthy(widths.get(abs)) { Value::Array(vec![width_at(abs)]) } else { Value::Null };
            let mut content: Vec<Node> = Vec::new();
            if !truthy(Some(cell)) {
            } else if let Value::String(s) = cell {
                content = vec![Node::text_node(s.clone(), Vec::new())?];
            } else if is_partial_table_cell(cell) {
                if let Some(c) = cell.get("content").filter(|c| truthy(Some(c))) {
                    content = inline_value_to_nodes(c, Some("tableParagraph"))?;
                }
                let colspan = span(cell, "colspan")?;
                if colspan > 1 {
                    colwidth = Value::Array((0..colspan).map(|i| width_at(abs + i)).collect());
                }
            } else {
                content = inline_value_to_nodes(cell, Some("tableParagraph"))?;
            }
            let mut attrs = match cell.get("props") {
                Some(Value::Object(p)) if is_partial_table_cell(cell) => p.clone(),
                _ => Map::new(),
            };
            attrs.insert("colwidth".into(), colwidth);
            let header = cell_index < header_cols || row_index < header_rows;
            let paragraph =
                Node::create_checked(node_id("tableParagraph")?, None, Fragment::from_array(content), Vec::new())?;
            column_nodes.push(Node::create_checked(
                node_id(if header { "tableHeader" } else { "tableCell" })?,
                Some(&Value::Object(attrs)),
                Fragment::from_array(vec![paragraph]),
                Vec::new(),
            )?);
        }
        row_nodes.push(Node::create_checked(
            node_id("tableRow")?,
            Some(&json!({})),
            Fragment::from_array(column_nodes),
            Vec::new(),
        )?);
    }
    Ok(row_nodes)
}

/// Inline content given as an array, or a string (whose characters JavaScript iterates, which comes
/// to the same nodes as the whole string).
fn inline_value_to_nodes(content: &Value, block_type: Option<&str>) -> PmResult<Vec<Node>> {
    match content {
        Value::Array(items) => inline_content_to_nodes(items, block_type),
        Value::String(_) => inline_content_to_nodes(std::slice::from_ref(content), block_type),
        _ => fail("content is not iterable"),
    }
}

/// TS: blockToNode.ts blockOrInlineContentToContentNode.
fn block_or_inline_content_to_content_node(block: &Value) -> PmResult<Node> {
    let ty = match block.get("type") {
        None => "paragraph".to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    };
    let id = node_id(&ty)?;
    let props = block.get("props");
    let content = block.get("content");
    if !truthy(content) {
        return Node::create_checked(id, props, Fragment::empty(), Vec::new());
    }
    let content = content.unwrap();
    let nodes = match content {
        Value::String(_) => inline_content_to_nodes(std::slice::from_ref(content), Some(&ty))?,
        Value::Array(items) => inline_content_to_nodes(items, Some(&ty))?,
        _ if item_type(content) == Some("tableContent") => table_content_to_nodes(content)?,
        _ => return fail(format!("Unreachable case: {}", content.get("type").unwrap_or(&Value::Null))),
    };
    Node::create_checked(id, props, Fragment::from_array(nodes), Vec::new())
}

/// TS: blockToNode.ts blockToNode.
pub fn block_to_node(block: &Value) -> PmResult<Node> {
    let id = match block.get("id") {
        None => Value::String(generate_id()),
        Some(v) => v.clone(),
    };
    let mut children = Vec::new();
    if let Some(list) = block.get("children").filter(|c| truthy(Some(c))) {
        let Value::Array(list) = list else { return fail("children is not iterable") };
        for child in list {
            children.push(block_to_node(child)?);
        }
    }
    let s = schema();
    let ty = block.get("type").filter(|t| truthy(Some(t)));
    let block_content = match ty {
        None => true,
        Some(t) => match s.node_type(t.as_str().unwrap_or_default()) {
            Some(nt) => nt.in_group("blockContent"),
            None => return fail("Cannot read properties of undefined (reading 'isInGroup')"),
        },
    };
    let mut attrs = Map::new();
    attrs.insert("id".into(), id);
    if let Some(Value::Object(props)) = block.get("props") {
        for (k, v) in props {
            attrs.insert(k.clone(), v.clone());
        }
    }
    if block_content {
        let content_node = block_or_inline_content_to_content_node(block)?;
        let mut content = vec![content_node];
        if !children.is_empty() {
            content.push(Node::create_checked(
                node_id("blockGroup")?,
                Some(&json!({})),
                Fragment::from_array(children),
                Vec::new(),
            )?);
        }
        return Node::create_checked(
            node_id("blockContainer")?,
            Some(&Value::Object(attrs)),
            Fragment::from_array(content),
            Vec::new(),
        );
    }
    let nt = s.node_type(ty.unwrap().as_str().unwrap_or_default()).unwrap();
    if nt.in_group("bnBlock") {
        return Node::create(nt.id, Some(&Value::Object(attrs)), Fragment::from_array(children), Vec::new());
    }
    fail(format!("block type {} doesn't match blockContent or bnBlock group", nt.name))
}

// ---------------------------------------------------------------- nodes to blocks

/// Styles of a text node, in the order of its marks, and the link it is in.
type Styles = Vec<(String, Value)>;

fn text_styles(node: &Node) -> PmResult<(Styles, Option<Value>)> {
    let bn = blocknote();
    let mut styles: Vec<(String, Value)> = Vec::new();
    let mut link = None;
    for mark in node.marks.iter() {
        let name = mark.name();
        if name == "link" {
            link = Some(mark.attr("href").cloned().unwrap_or(Value::Null));
            continue;
        }
        let Some(config) = bn.styles.get(name) else { return fail(format!("style {name} not found in styleSchema")) };
        let value = match config.prop_schema.as_str() {
            "boolean" => Some(Value::Bool(true)),
            "string" => mark.attr("stringValue").cloned(),
            other => return fail(format!("Unreachable case: {other}")),
        };
        styles.retain(|(k, _)| k != name);
        if let Some(value) = value {
            styles.push((name.to_string(), value));
        }
    }
    Ok((styles, link))
}

fn styles_json(styles: &[(String, Value)]) -> Value {
    Value::Object(styles.iter().cloned().collect())
}

fn text_json(text: String, styles: &[(String, Value)]) -> Value {
    object([("type", "text".into()), ("text", text.into()), ("styles", styles_json(styles))])
}

enum Inline {
    Text { text: String, styles: Vec<(String, Value)> },
    Link { href: Value, content: Vec<(String, Vec<(String, Value)>)> },
    Custom(Value),
}

impl Inline {
    fn into_json(self) -> Value {
        match self {
            Inline::Text { text, styles } => text_json(text, &styles),
            Inline::Link { href, content } => {
                let content: Vec<Value> = content.into_iter().map(|(text, styles)| text_json(text, &styles)).collect();
                object([("type", "link".into()), ("href", href), ("content", Value::Array(content))])
            }
            Inline::Custom(v) => v,
        }
    }
}

/// An object that takes its values as they are. `json!` copies each value it is given, which at
/// every level of a page would copy the page over and over.
fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
    Value::Object(fields.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

/// TS: nodeToBlock.ts contentNodeToInlineContent.
fn content_node_to_inline(content_node: &Node) -> PmResult<Vec<Inline>> {
    let bn = blocknote();
    let mut content: Vec<Inline> = Vec::new();
    let mut current: Option<Inline> = None;
    for node in content_node.content.iter() {
        let name = node.type_name();
        if name == "hardBreak" {
            match current.as_mut() {
                Some(Inline::Text { text, .. }) => text.push('\n'),
                Some(Inline::Link { content, .. }) => content.last_mut().unwrap().0.push('\n'),
                Some(Inline::Custom(_)) => return fail("unexpected"),
                None => current = Some(Inline::Text { text: "\n".into(), styles: Vec::new() }),
            }
            continue;
        }
        if name != "link" && name != "text" {
            if !bn.inline.contains_key(name) {
                continue;
            }
            if let Some(c) = current.take() {
                content.push(c);
            }
            content.push(Inline::Custom(node_to_custom_inline(node)?));
            continue;
        }
        let (styles, link) = text_styles(node)?;
        let text = node.text_content();
        current = Some(match (current.take(), link) {
            (Some(Inline::Text { text: mut t, styles: s }), None) if s == styles => {
                t.push_str(&text);
                Inline::Text { text: t, styles: s }
            }
            (Some(Inline::Link { href, content: mut c }), Some(l)) if href == l => {
                match c.last_mut() {
                    Some((t, s)) if *s == styles => t.push_str(&text),
                    _ => c.push((text, styles)),
                }
                Inline::Link { href, content: c }
            }
            (previous, link) => {
                if let Some(p) = previous {
                    content.push(p);
                }
                match link {
                    None => Inline::Text { text, styles },
                    Some(href) => Inline::Link { href, content: vec![(text, styles)] },
                }
            }
        });
    }
    if let Some(c) = current {
        content.push(c);
    }
    Ok(content)
}

/// TS: nodeToBlock.ts nodeToCustomInlineContent.
fn node_to_custom_inline(node: &Node) -> PmResult<Value> {
    let Some(InlineSpec::Custom { content, prop_schema, .. }) = blocknote().inline.get(node.type_name()) else {
        return fail(format!("ic node is of an unrecognized type: {}", node.type_name()));
    };
    let mut props = Map::new();
    for (attr, value) in node.node_type().attrs.iter().zip(node.attrs.iter()) {
        if let (true, Some(v)) = (prop_schema.contains_key(&attr.name), value) {
            props.insert(attr.name.clone(), v.clone());
        }
    }
    let mut out = Map::new();
    out.insert("type".into(), node.type_name().into());
    out.insert("props".into(), Value::Object(props));
    match content.as_str() {
        "styled" => {
            let inline: Vec<Value> = content_node_to_inline(node)?.into_iter().map(Inline::into_json).collect();
            out.insert("content".into(), Value::Array(inline));
        }
        "plain" => {
            out.insert("content".into(), node.text_content().into());
        }
        _ => {}
    }
    Ok(Value::Object(out))
}

/// TS: nodeToBlock.ts contentNodeToTableContent.
fn content_node_to_table(content_node: &Node) -> PmResult<Value> {
    let mut column_widths: Vec<Value> = Vec::new();
    let mut header_matrix: Vec<Vec<bool>> = Vec::new();
    let mut rows = Vec::new();
    for (row_index, row_node) in content_node.content.iter().enumerate() {
        if row_index == 0 {
            for cell in row_node.content.iter() {
                match cell.attr("colwidth") {
                    None | Some(Value::Null) => {
                        let colspan = cell.attr("colspan").and_then(Value::as_u64).unwrap_or(1) as usize;
                        column_widths.extend(std::iter::repeat_n(Value::Null, colspan));
                    }
                    Some(Value::Array(w)) => column_widths.extend(w.iter().cloned()),
                    Some(_) => return fail("colWidth is not iterable"),
                }
            }
        }
        let mut cells = Vec::new();
        let mut headers = Vec::new();
        for cell in row_node.content.iter() {
            headers.push(cell.type_name() == "tableHeader");
            let mut merged: Vec<Inline> = Vec::new();
            for child in cell.content.iter() {
                let mut part = content_node_to_inline(child)?.into_iter();
                if merged.is_empty() {
                    merged.extend(part);
                    continue;
                }
                let first = part.next();
                match (merged.last_mut(), first) {
                    (Some(Inline::Text { text: t, styles: s }), Some(Inline::Text { text, styles }))
                        if *s == styles =>
                    {
                        t.push('\n');
                        t.push_str(&text);
                    }
                    (_, Some(first)) => merged.push(first),
                    (_, None) => {}
                }
                merged.extend(part);
            }
            let mut props = Map::new();
            for name in ["colspan", "rowspan", "backgroundColor", "textColor", "textAlignment"] {
                if let Some(v) = cell.attr(name) {
                    props.insert(name.into(), v.clone());
                }
            }
            cells.push(object([
                ("type", "tableCell".into()),
                ("content", merged.into_iter().map(Inline::into_json).collect()),
                ("props", Value::Object(props)),
            ]));
        }
        header_matrix.push(headers);
        rows.push(object([("cells", Value::Array(cells))]));
    }
    let mut header_rows = 0;
    for row in &header_matrix {
        if row.iter().all(|h| *h) {
            header_rows += 1;
        }
    }
    let mut header_cols = 0;
    if let Some(first) = header_matrix.first() {
        for i in 0..first.len() {
            if header_matrix.iter().all(|row| row.get(i).copied().unwrap_or(false)) {
                header_cols += 1;
            }
        }
    }
    let mut out = Map::new();
    out.insert("type".into(), "tableContent".into());
    out.insert("columnWidths".into(), Value::Array(column_widths));
    if header_rows > 0 {
        out.insert("headerRows".into(), header_rows.into());
    }
    if header_cols > 0 {
        out.insert("headerCols".into(), header_cols.into());
    }
    out.insert("rows".into(), Value::Array(rows));
    Ok(Value::Object(out))
}

/// TS: nodeToBlock.ts nodeToBlock, as JSON (so `undefined` is left out).
pub fn node_to_block(node: &Node) -> PmResult<Value> {
    let t = node.node_type();
    if !t.in_group("bnBlock") {
        return fail(format!("Node should be a bnBlock, but is instead: {}", t.name));
    }
    // blockContainer is the only bnBlock in today's schema (pinned by a test below). A new one, such as
    // a column, needs its own reading here before the schema may carry it.
    if t.name != "blockContainer" {
        return fail(format!("Unknown bnBlock node {}", t.name));
    }
    // TS: getBlockInfoFromPos.ts getBlockInfoWithManualOffset: the last content and the last group.
    let mut block_content = None;
    let mut group = None;
    for child in node.content.iter() {
        if child.node_type().group == "blockContent" {
            block_content = Some(child);
        } else if child.type_name() == "blockGroup" {
            group = Some(child);
        }
    }
    let Some(block_content) = block_content else {
        return fail("blockContainer node does not contain a blockContent node in its children");
    };
    let id = match node.attr("id") {
        Some(v) if truthy(Some(v)) => v.clone(),
        _ => Value::String(generate_id()),
    };
    let Some(spec) = blocknote().blocks.get(block_content.type_name()) else {
        return fail(format!("Block is of an unrecognized type: {}", block_content.type_name()));
    };
    let mut props = Map::new();
    for (attr, value) in block_content.node_type().attrs.iter().zip(block_content.attrs.iter()) {
        if let (Some(_), Some(v)) = (spec.prop_schema.get(&attr.name), value) {
            props.insert(attr.name.clone(), v.clone());
        }
    }
    let mut children = Vec::new();
    if let Some(group) = group {
        for child in group.content.iter() {
            children.push(node_to_block(child)?);
        }
    }
    let content = match spec.content.as_str() {
        "inline" => {
            Some(Value::Array(content_node_to_inline(block_content)?.into_iter().map(Inline::into_json).collect()))
        }
        "table" => Some(content_node_to_table(block_content)?),
        "plain" => {
            let text = block_content.text_content();
            Some(if text.is_empty() { json!([]) } else { json!([{ "type": "text", "text": text, "styles": {} }]) })
        }
        "none" => None,
        other => return fail(format!("Unreachable case: {other}")),
    };
    let mut block = Map::new();
    block.insert("id".into(), id);
    block.insert("type".into(), spec.ty.clone().into());
    block.insert("props".into(), Value::Object(props));
    if let Some(content) = content {
        block.insert("content".into(), content);
    }
    block.insert("children".into(), Value::Array(children));
    Ok(Value::Object(block))
}

#[cfg(test)]
mod tests {
    use crate::pm::schema::schema;

    /// `node_to_block` reads only `blockContainer`. If the schema gains another bnBlock (multi-column
    /// blocks, say), this fails so that node gets a reading of its own rather than a refusal at run time.
    #[test]
    fn block_container_is_the_only_bn_block() {
        let groups: Vec<&str> =
            schema().nodes.iter().filter(|t| t.in_group("bnBlock")).map(|t| t.name.as_str()).collect();
        assert_eq!(groups, ["blockContainer"]);
    }
}
