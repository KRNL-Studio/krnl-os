//! TS: hub/convex/lib/blocknote.ts: Markdown and BlockNote blocks, both ways, without a DOM.
//! Agents read and write docs as Markdown; rich blocks travel in a reversible `atlas-block` JSON
//! fence. Regular expressions are today's, with JavaScript's `\s`, `\d` and `\b`; the ones with a
//! lookahead (which Rust's regex has not) are written out by hand.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use krnl_core::{AppError, AppResult};
use markdown::mdast::{AlignKind, InlineCode, List, Node};
use markdown::{Options, ParseOptions};
use regex::{Captures, Regex};
use serde_json::{json, Value};

use crate::document::parse_stored_json;
use crate::js::{
    blocknote_key_order, is_js_space, js_key_order, js_trim, number_text, utf16_len, write_json, write_json_string,
    JS_SPACE_CHARS,
};
use crate::pm::model::truthy;

// ------------------------------------------------------------ markdown -> blocks

/// Today's styles: `bold`, `italic`, `strike`, `code`, each true when set.
#[derive(Clone, Copy, Default)]
struct Styles {
    bold: bool,
    italic: bool,
    strike: bool,
    code: bool,
}

impl Styles {
    fn json(self) -> Value {
        let mut m = serde_json::Map::new();
        for (k, on) in [("bold", self.bold), ("italic", self.italic), ("strike", self.strike), ("code", self.code)] {
            if on {
                m.insert(k.into(), Value::Bool(true));
            }
        }
        Value::Object(m)
    }
}

fn text_inline(text: &str, styles: Styles) -> Value {
    json!({ "type": "text", "text": text, "styles": styles.json() })
}

/// Reading one Markdown text: its reference definitions (`[label]: url`), by identifier. Today keeps
/// the last of two with one identifier (`Map.set` in tree order).
struct Reader<'s> {
    definitions: HashMap<String, String>,
    /// The text markdown-rs read, for what its tree leaves out.
    source: &'s str,
}

impl Reader<'_> {
    fn collect(&mut self, node: &Node) {
        if let Node::Definition(d) = node {
            self.definitions.insert(d.identifier.clone(), d.url.clone());
        }
        for c in node.children().into_iter().flatten() {
            self.collect(c);
        }
    }

    /// TS: lib/blocknote.ts:57 linked: a link's text as one link; the link wins over code.
    fn linked(href: &str, items: Vec<Value>) -> Value {
        let mut content = Vec::new();
        for c in items {
            match c["type"].as_str() {
                Some("text") => content.push(c),
                Some("mention") => {
                    let name = c["props"]["name"].as_str().unwrap_or("");
                    content.push(text_inline(&format!("@{name}"), Styles::default()));
                }
                _ => content.extend(c["content"].as_array().cloned().unwrap_or_default()),
            }
        }
        if content.is_empty() {
            content.push(text_inline(href, Styles::default()));
        }
        json!({ "type": "link", "href": href, "content": content })
    }

    /// TS: lib/blocknote.ts:65 inline. `in_link` is set for the text of a link.
    fn inline(&self, nodes: &[Node], styles: Styles, in_link: bool) -> Vec<Value> {
        let mut out = Vec::new();
        for n in nodes {
            match n {
                Node::LinkReference(r) => match self.definitions.get(&r.identifier) {
                    // With no definition it is plain text, as in CommonMark.
                    None => out.extend(self.inline(&r.children, styles, in_link)),
                    Some(href) => out.push(Self::linked(href, self.inline(&r.children, styles, true))),
                },
                Node::ImageReference(r) => match self.definitions.get(&r.identifier) {
                    None => out.push(text_inline(&r.alt, styles)),
                    Some(href) => {
                        let text = if r.alt.is_empty() { href } else { &r.alt };
                        out.push(json!({ "type": "link", "href": href, "content": [text_inline(text, styles)] }));
                    }
                },
                Node::FootnoteReference(f) => {
                    let label = f.label.as_deref().unwrap_or(&f.identifier);
                    out.push(text_inline(&format!("[^{label}]"), styles));
                }
                Node::Text(t) => out.push(text_inline(&t.value, styles)),
                Node::Strong(x) => out.extend(self.inline(&x.children, Styles { bold: true, ..styles }, in_link)),
                Node::Emphasis(x) => out.extend(self.inline(&x.children, Styles { italic: true, ..styles }, in_link)),
                Node::Delete(x) => out.extend(self.inline(&x.children, Styles { strike: true, ..styles }, in_link)),
                // Outside a link, code takes the span alone: the code mark excludes the others.
                Node::InlineCode(c) => out.push(text_inline(
                    &code_text(self.source, c),
                    if in_link { styles } else { Styles { code: true, ..Styles::default() } },
                )),
                Node::Break(_) => out.push(text_inline("\n", styles)),
                Node::Link(l) => {
                    let content = self.inline(&l.children, styles, true);
                    let member = if in_link { None } else { mention_id(&l.url) };
                    let text: String = content
                        .iter()
                        .map(|c| if c["type"] == "text" { c["text"].as_str().unwrap_or("") } else { "" })
                        .collect();
                    match member {
                        Some(id) if text.starts_with('@') => {
                            let name = js_slice(js_trim(&text[1..]), 200);
                            out.push(json!({ "type": "mention", "props": { "memberId": id, "name": name } }));
                        }
                        _ => out.push(Self::linked(&l.url, content)),
                    }
                }
                Node::Image(i) => {
                    let text = if i.alt.is_empty() { &i.url } else { &i.alt };
                    out.push(json!({ "type": "link", "href": i.url, "content": [text_inline(text, styles)] }));
                }
                other => match value_of(other) {
                    Some(v) => out.push(text_inline(v, styles)),
                    None => {
                        out.extend(self.inline(other.children().map(Vec::as_slice).unwrap_or(&[]), styles, in_link))
                    }
                },
            }
        }
        out
    }

    /// TS: lib/blocknote.ts:135 listBlocks.
    fn list(&self, list: &List) -> AppResult<Vec<Value>> {
        let mut out = Vec::new();
        for (index, item) in list.children.iter().enumerate() {
            let Node::ListItem(item) = item else { continue };
            let ty = if item.checked.is_some() {
                "checkListItem"
            } else if list.ordered {
                "numberedListItem"
            } else {
                "bulletListItem"
            };
            let first = item.children.first();
            let (content, rest) = match first {
                Some(Node::Paragraph(p)) => (self.inline(&p.children, Styles::default(), false), &item.children[1..]),
                Some(_) => (Vec::new(), &item.children[..]),
                None => (Vec::new(), &item.children[..]),
            };
            let mut children = Vec::new();
            for c in rest {
                children.extend(self.block(c)?);
            }
            let mut b = json!({ "type": ty, "content": content, "children": children });
            if ty == "checkListItem" {
                b["props"] = json!({ "checked": item.checked == Some(true) });
            } else if list.ordered && index == 0 {
                if let Some(start) = list.start.filter(|s| *s != 1) {
                    b["props"] = json!({ "start": start });
                }
            }
            out.push(b);
        }
        Ok(out)
    }

    /// TS: lib/blocknote.ts:156 block.
    fn block(&self, node: &Node) -> AppResult<Vec<Value>> {
        let plain = Styles::default();
        Ok(match node {
            Node::Heading(h) => {
                vec![
                    json!({ "type": "heading", "props": { "level": h.depth }, "content": self.inline(&h.children, plain, false) }),
                ]
            }
            Node::Paragraph(p) => match p.children.as_slice() {
                [Node::Image(i)] => vec![json!({ "type": "image", "props": { "url": i.url, "caption": i.alt } })],
                [Node::ImageReference(r)] if self.definitions.contains_key(&r.identifier) => {
                    vec![
                        json!({ "type": "image", "props": { "url": self.definitions[&r.identifier], "caption": r.alt } }),
                    ]
                }
                children => vec![json!({ "type": "paragraph", "content": self.inline(children, plain, false) })],
            },
            Node::List(l) => self.list(l)?,
            Node::Code(c) => match c.lang.as_deref() {
                Some("atlas-database-view") => {
                    let json: Vec<&str> = c.value.split('\n').skip(2).collect();
                    let value =
                        parse_stored_json(&json.join("\n")).map_err(|e| AppError::Internal(anyhow::anyhow!("{e}")))?;
                    if value.get("type") != Some(&Value::String("databaseView".into())) {
                        return Err(AppError::Internal(anyhow::anyhow!("Invalid database view reference")));
                    }
                    vec![value]
                }
                Some("atlas-block") => {
                    let value = parse_stored_json(&c.value)
                        .map_err(|_| AppError::Internal(anyhow::anyhow!("Invalid atlas-block JSON")))?;
                    if !value.get("type").is_some_and(Value::is_string) {
                        return Err(AppError::Internal(anyhow::anyhow!("Invalid atlas-block")));
                    }
                    vec![value]
                }
                lang => vec![
                    json!({ "type": "codeBlock", "props": { "language": lang.unwrap_or("text") }, "content": c.value }),
                ],
            },
            Node::Blockquote(q) => {
                // The quote's leading paragraphs are its text, one line each; the rest keep their
                // own structure as blocks inside it.
                let lead = q.children.iter().position(|c| !matches!(c, Node::Paragraph(_))).unwrap_or(q.children.len());
                let mut content = Vec::new();
                for (i, c) in q.children[..lead].iter().enumerate() {
                    if i > 0 {
                        content.push(text_inline("\n", plain));
                    }
                    if let Node::Paragraph(p) = c {
                        content.extend(self.inline(&p.children, plain, false));
                    }
                }
                let mut b = json!({ "type": "quote", "content": content });
                if lead < q.children.len() {
                    let mut children = Vec::new();
                    for c in &q.children[lead..] {
                        children.extend(self.block(c)?);
                    }
                    b["children"] = Value::Array(children);
                }
                vec![b]
            }
            Node::FootnoteDefinition(f) => {
                // A footnote stays where it was written, labelled as it was.
                let mut blocks = Vec::new();
                for c in &f.children {
                    blocks.extend(self.block(c)?);
                }
                let label = f.label.as_deref().unwrap_or(&f.identifier);
                let label = text_inline(&format!("[^{label}]: "), plain);
                match blocks.first_mut() {
                    Some(first) if first["type"] == "paragraph" && first["content"].is_array() => {
                        first["content"].as_array_mut().expect("an array").insert(0, label);
                        blocks
                    }
                    _ => {
                        let mut out = vec![json!({ "type": "paragraph", "content": [label] })];
                        out.extend(blocks);
                        out
                    }
                }
            }
            Node::ThematicBreak(_) => vec![json!({ "type": "divider" })],
            Node::Table(t) => {
                let rows: Vec<Value> = t
                    .children
                    .iter()
                    .map(|row| {
                        let cells: Vec<Value> = row
                            .children()
                            .into_iter()
                            .flatten()
                            .enumerate()
                            .map(|(i, cell)| {
                                let children = cell.children().map(Vec::as_slice).unwrap_or(&[]);
                                let mut content = self.inline(children, plain, false);
                                // A pipe in a bare URL has to be escaped in a table. The hub also
                                // escapes the colon so the backslash stays out of the link target.
                                if let [Node::Text(text)] = children {
                                    if let Some(link) = cell_address(&text.value) {
                                        content = vec![Self::linked(link, content)];
                                    }
                                }
                                match t.align.get(i) {
                                    Some(AlignKind::Left) => cell_with("left", content),
                                    Some(AlignKind::Center) => cell_with("center", content),
                                    Some(AlignKind::Right) => cell_with("right", content),
                                    _ => Value::Array(content),
                                }
                            })
                            .collect();
                        json!({ "cells": cells })
                    })
                    .collect();
                vec![json!({ "type": "table", "content": { "type": "tableContent", "headerRows": 1, "rows": rows } })]
            }
            other => {
                let text = text_of(other);
                if text.is_empty() {
                    vec![]
                } else {
                    vec![json!({ "type": "paragraph", "content": [text_inline(&text, plain)] })]
                }
            }
        })
    }
}

// Let GFM decide if the whole unescaped cell is a web address. Never reinterpret
// code, a link label, or a sentence that only starts with an address.
fn cell_address(text: &str) -> Option<&str> {
    if !text.contains('|') || !(text.starts_with("https://") || text.starts_with("http://")) {
        return None;
    }
    let tree = markdown::to_mdast(text, &ParseOptions::gfm()).ok()?;
    let [Node::Paragraph(p)] = tree.children()?.as_slice() else { return None };
    let [Node::Link(link)] = p.children.as_slice() else { return None };
    (link.url == text).then_some(text)
}

fn cell_with(align: &str, content: Vec<Value>) -> Value {
    json!({ "type": "tableCell", "content": content, "props": { "textAlignment": align } })
}

/// A code span's text as micromark gives it: one space or line ending at each end is padding, taken
/// off when there is other text between. markdown-rs takes off only a space at each end, so a span
/// padded with a line ending is redone from its source.
// TS: micromark-core-commonmark/lib/code-text.js:24 resolveCodeText
fn code_text(source: &str, c: &InlineCode) -> String {
    let eol = |ch: char| ch == '\n' || ch == '\r';
    let v = &c.value;
    let Some(src) = c.position.as_ref().and_then(|p| source.get(p.start.offset..p.end.offset)) else {
        return v.clone();
    };
    let fence = src.bytes().take_while(|b| *b == b'`').count();
    let Some(inner) = src.get(fence..src.len().saturating_sub(fence).max(fence)) else {
        return v.clone();
    };
    // Ends on a line ending: the closing backticks start their line (after any container's marks).
    let last_is_eol = inner.trim_end_matches([' ', '\t', '>']).ends_with(eol);
    match inner.chars().next() {
        // markdown-rs left both ends as they were.
        Some(ch) if eol(ch) => micromark_padding(v),
        Some(' ') if last_is_eol => micromark_padding(v),
        // markdown-rs took a space off each end, as micromark does, unless nothing else was
        // between but spaces and line endings.
        Some(' ') if inner.ends_with(' ') && v.chars().any(eol) && v.chars().all(|ch| ch == ' ' || eol(ch)) => {
            format!(" {v} ")
        }
        _ => v.clone(),
    }
}

/// resolveCodeText's padding: the first and last tokens (a space, or a line ending, `\r\n` being
/// one) go when another character is between them.
fn micromark_padding(v: &str) -> String {
    let end = |s: &str, at_start: bool| -> usize {
        let crlf = if at_start { s.starts_with("\r\n") } else { s.ends_with("\r\n") };
        let one = if at_start { s.starts_with([' ', '\n', '\r']) } else { s.ends_with([' ', '\n', '\r']) };
        if crlf {
            2
        } else if one {
            1
        } else {
            0
        }
    };
    let (head, tail) = (end(v, true), end(v, false));
    if head == 0 || tail == 0 || head + tail > v.len() {
        return v.to_owned();
    }
    let between = &v[head..v.len() - tail];
    if between.chars().any(|ch| ch != ' ' && ch != '\n' && ch != '\r') {
        between.to_owned()
    } else {
        v.to_owned()
    }
}

/// A node's `value`, for the kinds that have one.
fn value_of(n: &Node) -> Option<&str> {
    Some(match n {
        Node::Text(x) => &x.value,
        Node::InlineCode(x) => &x.value,
        Node::Html(x) => &x.value,
        Node::Code(x) => &x.value,
        Node::InlineMath(x) => &x.value,
        Node::Math(x) => &x.value,
        Node::Yaml(x) => &x.value,
        Node::Toml(x) => &x.value,
        _ => return None,
    })
}

/// TS: lib/blocknote.ts:129 textOf.
fn text_of(n: &Node) -> String {
    match value_of(n) {
        Some(v) => v.to_owned(),
        None => n.children().into_iter().flatten().map(text_of).collect(),
    }
}

/// `s.slice(0, n)` in UTF-16 units, never splitting a character.
fn js_slice(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        units += c.len_utf16();
        if units > n {
            return &s[..i];
        }
    }
    s
}

/// TS: lib/blocknote.ts:243 FRONT_MATTER: YAML front matter at the very start. JavaScript's `.`
/// leaves out every line terminator, and `\w` is ASCII.
fn front_matter() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, || {
        let dot = r"[^\n\r\u{2028}\u{2029}]";
        let line = format!(r"(?:[A-Za-z0-9_-]+:{dot}*|[ \t-]{dot}*|[ \t]*)");
        format!(r"\A---[ \t]*\r?\n({line}(?:\r?\n{line})*)\r?\n---[ \t]*(?:\r?\n|\z)")
    })
}

/// How deep a Markdown tree may nest. Today's code walks the tree recursively and stops with a
/// RangeError, which callers see as a server error, once V8's stack runs out: between 2,000 and
/// 5,000 nested quotes on today's server. This stops at a fixed depth instead (KOB-275). A page
/// nested more than 32 blocks deep is refused later anyway, as "Invalid document nesting".
pub const MAX_MARKDOWN_DEPTH: usize = 1_000;

/// The stack the conversion runs on, so `MAX_MARKDOWN_DEPTH` levels of recursion fit whichever
/// thread calls it (a tokio worker has 2 MiB).
const STACK_BYTES: usize = 64 << 20;

/// TS: lib/blocknote.ts:245 markdownToBlocks.
pub fn markdown_to_blocks(markdown: &str) -> AppResult<Vec<Value>> {
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new()
            .stack_size(STACK_BYTES)
            .spawn_scoped(scope, || read_markdown(markdown))
            .map_err(|e| AppError::Internal(e.into()))?;
        worker.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

/// The depth of a tree, without recursion, or `None` past `limit`.
fn depth_within(root: &Node, limit: usize) -> Option<usize> {
    let mut deepest = 0;
    let mut stack = vec![(root, 1)];
    while let Some((node, depth)) = stack.pop() {
        if depth > limit {
            return None;
        }
        deepest = deepest.max(depth);
        stack.extend(node.children().into_iter().flatten().map(|c| (c, depth + 1)));
    }
    Some(deepest)
}

/// Takes a tree apart without recursion: dropping one nested past `MAX_MARKDOWN_DEPTH` the usual
/// way could overflow the stack.
fn dismantle(root: Node) {
    let mut stack = vec![root];
    while let Some(mut node) = stack.pop() {
        if let Some(children) = node.children_mut() {
            stack.append(children);
        }
    }
}

/// How many lookups of a footnote call among the footnotes (calls times footnotes) the HTML may
/// need for captions to be restored: markdown-rs looks each call up in turn.
const MAX_NOTE_LOOKUPS: usize = 1_000_000;

/// An image's caption with the captions of the images inside it. remark's caption is the text of
/// the image's label with each image in it by its own caption (mdast-util-to-string), so
/// `![foo ![bar](/url)](/url2)` is "foo bar"; markdown-rs's tree leaves the inner images out
/// ("foo "). Its HTML writes the whole caption as the `alt` attribute, so when an image may have
/// another inside, the text is written as HTML once and each such image takes the alt of its own
/// `<img>`. The HTML lists the page's images in page order, then the footnotes' at the end, in the
/// order they are first called: a call to each footnote ahead of the text puts them in the order
/// they are written, which the footnotes' ids then confirm. Each `<img>` must also show the
/// address of the image it is matched with, and a caption only replaces one it holds all of, in
/// order. Where the order could still differ (a footnote inside another, a label a call might not
/// read as one, two labels with one id) or the counts or addresses do (two footnotes with one
/// label, a table row's extra cell), recover each caption from its own source span.
/// TS: lib/blocknote.ts:161 (`only.alt`, from mdast-util-from-markdown's `resume`)
fn restore_nested_captions(tree: &mut Node, source: &str) {
    let mut page = Vec::new();
    let mut notes = Vec::new();
    let mut notes_named = Vec::new();
    let mut notes_in_order = true;
    let mut calls_written = 0;
    // Each definition's address, the first of a label as both readers take it.
    let mut addresses: HashMap<String, String> = HashMap::new();
    let mut definitions = String::new();
    let mut stack = vec![(tree, false)];
    while let Some((node, in_note)) = stack.pop() {
        if matches!(node, Node::Image(_) | Node::ImageReference(_)) {
            if in_note {
                notes.push(node)
            } else {
                page.push(node)
            }
            continue;
        }
        match &*node {
            Node::Definition(d) => {
                addresses.entry(d.identifier.clone()).or_insert_with(|| {
                    if let Some(written) = d.position.as_ref().and_then(|p| source.get(p.start.offset..p.end.offset)) {
                        definitions.push_str(written);
                        definitions.push_str("\n\n");
                    }
                    d.url.clone()
                });
            }
            Node::FootnoteReference(_) => calls_written += 1,
            Node::FootnoteDefinition(d) => {
                // Code and HTML are read before calls, so a backtick or `<` could join two calls.
                let plain = |c: char| !c.is_whitespace() && !matches!(c, '[' | ']' | '\\' | '`' | '<');
                notes_in_order &= !in_note && !d.identifier.is_empty() && d.identifier.chars().all(plain);
                notes_named.push(d.identifier.clone());
            }
            _ => {}
        }
        let in_note = in_note || matches!(node, Node::FootnoteDefinition(_));
        if let Some(children) = node.children_mut() {
            stack.extend(children.iter_mut().rev().map(|c| (c, in_note)));
        }
    }
    let nested = |node: &Node| nested_image(node, source);
    if !page.iter().chain(&notes).any(|n| nested(n)) {
        return;
    }
    let lookups = |calls: usize| calls.saturating_mul(notes_named.len());
    let render_page = lookups(calls_written) <= MAX_NOTE_LOOKUPS;
    let wanted: Vec<String> = notes_named.iter().map(|id| markdown::sanitize(&id.to_lowercase())).collect();
    let distinct = wanted.iter().collect::<HashSet<_>>().len() == wanted.len();
    if !notes_in_order
        || !distinct
        || lookups(calls_written + notes_named.len()) > MAX_NOTE_LOOKUPS
        || !notes.iter().any(|n| nested(n))
    {
        notes_named.clear();
    }
    let (html, mark) = if render_page {
        let spans: Vec<(usize, usize)> = page
            .iter()
            .chain(&notes)
            .filter(|n| nested(n))
            .filter_map(|n| n.position().map(|p| (p.start.offset, p.end.offset)))
            .collect();
        let (marked, mark) = marked_breaks(source, &spans);
        let text = if notes_named.is_empty() {
            marked
        } else {
            let calls: Vec<String> = notes_named.iter().map(|id| format!("[^{id}]")).collect();
            // A byte order mark is read only at the very start, so the calls go after it.
            let (bom, rest) = marked.strip_prefix('\u{FEFF}').map_or(("", &*marked), |rest| ("\u{FEFF}", rest));
            format!("{bom}{}\n\n{rest}", calls.join(" "))
        };
        (markdown::to_html_with_options(&text, &Options::gfm()).unwrap_or_default(), mark)
    } else {
        (String::new(), None)
    };
    let (page_html, notes_html) = html.split_once("<section data-footnotes=").unwrap_or((&html, ""));
    // The footnotes as the HTML lists them, by the id markdown-rs's generate_footnote_item writes.
    let listed: Vec<&str> = notes_html
        .split("<li id=\"user-content-fn-")
        .skip(1)
        .filter_map(|li| li.split_once('"'))
        .map(|(id, _)| id)
        .collect();
    let notes_html = if !notes_named.is_empty() && listed == wanted { notes_html } else { "" };
    // Each source span is disjoint. Bound the total work of appending shared reference definitions to them.
    let mut remaining = source.len().saturating_mul(2);
    for (images, html) in [(page, page_html), (notes, notes_html)] {
        let shown: Vec<(&str, Option<String>)> = html
            .split("<img src=\"")
            .skip(1)
            .map(|img| (img.split_once('"').map_or("", |(src, _)| src), html_alt(img)))
            .collect();
        let matched = shown.len() == images.len()
            && images
                .iter()
                .zip(&shown)
                .all(|(node, (src, _))| image_address(node, &addresses).is_some_and(|url| shown_src(url) == *src));
        for (index, node) in images.into_iter().enumerate() {
            if !nested(node) {
                continue;
            }
            let caption = if matched {
                shown[index].1.as_deref().map(|caption| unmarked(caption, mark))
            } else {
                image_caption_from_span(node, source, &definitions, &addresses, &mut remaining)
            };
            let Some(caption) = caption else { continue };
            let Some(read) = image_alt(node) else { continue };
            // The HTML's caption adds the inner images' captions to markdown-rs's; one that would
            // lose any of its text (a line ending in code, read as a space) is not taken.
            if !holds_in_order(&caption, read) {
                continue;
            }
            match node {
                Node::Image(i) => i.alt = caption,
                Node::ImageReference(r) => r.alt = caption,
                _ => {}
            }
        }
    }
}

/// Render only this image so that another image at the same address cannot lend it a caption.
fn image_caption_from_span(
    node: &Node,
    source: &str,
    definitions: &str,
    addresses: &HashMap<String, String>,
    remaining: &mut usize,
) -> Option<String> {
    let position = node.position()?;
    let written = source.get(position.start.offset..position.end.offset)?;
    *remaining = remaining.checked_sub(written.len() + definitions.len())?;
    let text = format!("{written}\n\n{definitions}");
    // An isolated label must still parse exactly as it did within its table, quote or footnote.
    let standalone = markdown::to_mdast(&text, &ParseOptions::gfm()).ok()?;
    let same_label = match standalone.children().and_then(|nodes| nodes.first()) {
        Some(Node::Paragraph(p)) => match p.children.as_slice() {
            [image] => image_alt(image) == image_alt(node),
            _ => false,
        },
        _ => false,
    };
    dismantle(standalone);
    if !same_label {
        return None;
    }
    let (marked, mark) = marked_breaks(&text, &[(0, written.len())]);
    let html = markdown::to_html_with_options(&marked, &Options::gfm()).ok()?;
    let image = html.trim_end().strip_prefix("<p><img src=\"")?.strip_suffix(" /></p>")?;
    let (src, _) = image.split_once('"')?;
    if image.contains('>') || shown_src(image_address(node, addresses)?) != src {
        return None;
    }
    html_alt(image).map(|caption| unmarked(&caption, mark))
}

fn image_alt(node: &Node) -> Option<&str> {
    match node {
        Node::Image(i) => Some(&i.alt),
        Node::ImageReference(r) => Some(&r.alt),
        _ => None,
    }
}

/// An image's address, a reference's by the first definition of its label.
fn image_address<'a>(node: &'a Node, addresses: &'a HashMap<String, String>) -> Option<&'a str> {
    match node {
        Node::Image(i) => Some(&i.url),
        Node::ImageReference(r) => addresses.get(&r.identifier).map(String::as_str),
        _ => None,
    }
}

/// Whether an image's label may hold another image: `![` after its own.
fn nested_image(node: &Node, source: &str) -> bool {
    node.position()
        .and_then(|p| source.get(p.start.offset + 2..p.end.offset))
        .is_some_and(|written| written.contains("!["))
}

/// Whether `whole` has every character of `part`, in order.
fn holds_in_order(whole: &str, part: &str) -> bool {
    let mut whole = whole.chars();
    part.chars().all(|c| whole.any(|w| w == c))
}

/// An image's address as markdown-rs's HTML writes it in `src`: encoded, and left out when its
/// protocol is not http or https, as markdown-rs's `sanitize_with_protocols` does.
fn shown_src(url: &str) -> String {
    let value = markdown::sanitize(url);
    let end = value.find(['?', '#', '/']);
    match value.find(':') {
        Some(colon) if end.is_none_or(|end| colon < end) => {
            let protocol = value[..colon].to_lowercase();
            if matches!(protocol.as_str(), "http" | "https") {
                value
            } else {
                String::new()
            }
        }
        _ => value,
    }
}

/// The `alt` of an `<img>` as markdown-rs writes it, `src="…" alt="…"`, from just after `src="`.
/// It escapes `&`, `"`, `<` and `>` in both.
fn html_alt(img: &str) -> Option<String> {
    let (_, rest) = img.split_once("\" alt=\"")?;
    let (alt, _) = rest.split_once('"')?;
    Some(alt.replace("&quot;", "\"").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&"))
}

/// The text with the line ending of each hard line break inside `spans` (images with images in
/// them) written as a lone carriage return, or a lone line feed in a text whose line endings are
/// carriage returns, and that mark. In a caption remark leaves a hard break out with its line
/// ending (mdast-util-to-string of a `break` is nothing), where markdown-rs's HTML keeps the line
/// ending: marked, those are the ones `unmarked` takes out. A hard break is a line ending after an
/// odd number of backslashes or after two spaces, outside code and HTML. Those are found by
/// reading the text again with each `![` in the spans as `\[`, the same length, so the images'
/// labels read as plain text. A text with both a lone carriage return and a lone line feed (or a
/// character reference to one) has no mark to spare, and is left as it is.
fn marked_breaks(source: &str, spans: &[(usize, usize)]) -> (String, Option<u8>) {
    let unchanged = || (source.to_owned(), None);
    let text = source.as_bytes();
    // Each line ending in the spans that follows a backslash or two spaces: (start, end).
    let mut endings = Vec::new();
    for &(start, end) in spans {
        let mut i = start;
        while i < end.min(text.len()) {
            let len = match text[i] {
                b'\r' if text.get(i + 1) == Some(&b'\n') => 2,
                b'\r' | b'\n' => 1,
                _ => {
                    i += 1;
                    continue;
                }
            };
            let before = &text[start..i];
            let slashes = before.iter().rev().take_while(|b| **b == b'\\').count();
            if slashes % 2 == 1 || before.ends_with(b"  ") {
                endings.push((i, i + len));
            }
            i += len;
        }
    }
    if endings.is_empty() {
        return unchanged();
    }
    // A caption can also have a carriage return or line feed by a character reference.
    static REFERENCE: OnceLock<Regex> = OnceLock::new();
    let referenced: Vec<u32> = re(&REFERENCE, || r"&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|(NewLine));".into())
        .captures_iter(source)
        .filter_map(|c| match (c.get(1), c.get(2)) {
            (Some(hex), _) => u32::from_str_radix(hex.as_str(), 16).ok(),
            (_, Some(decimal)) => decimal.as_str().parse().ok(),
            _ => Some(0x0A),
        })
        .collect();
    let lone = |mark: u8| {
        referenced.contains(&u32::from(mark))
            || (0..text.len()).any(|i| {
                text[i] == mark
                    && if mark == b'\r' { text.get(i + 1) != Some(&b'\n') } else { i == 0 || text[i - 1] != b'\r' }
            })
    };
    let mark = if !lone(b'\r') {
        b'\r'
    } else if !lone(b'\n') {
        b'\n'
    } else {
        return unchanged();
    };
    let mut bytes = text.to_vec();
    for &(start, end) in spans {
        for i in start..end.min(bytes.len() - 1) {
            if bytes[i] != b'!' || bytes[i + 1] != b'[' {
                continue;
            }
            // `\![` is text, `\\![` an image.
            if bytes[..i].iter().rev().take_while(|b| **b == b'\\').count() % 2 == 0 {
                bytes[i] = b'\\';
            }
        }
    }
    let Ok(plain) = String::from_utf8(bytes) else { return unchanged() };
    let Ok(tree) = markdown::to_mdast(&plain, &ParseOptions::gfm()) else { return unchanged() };
    // A line ending in code or HTML is no break.
    let mut literal = Vec::new();
    let mut stack = vec![&tree];
    while let Some(node) = stack.pop() {
        if let (Node::InlineCode(_) | Node::Html(_), Some(p)) = (node, node.position()) {
            literal.push((p.start.offset, p.end.offset));
        }
        stack.extend(node.children().into_iter().flatten());
    }
    dismantle(tree);
    // A footnote's images come after the page's, wherever the footnote is written.
    endings.sort_unstable();
    endings.dedup();
    literal.sort_unstable();
    // Code and HTML never overlap, so the last range to start at or before an ending is the only
    // one that could hold it.
    endings.retain(|&(at, _)| {
        let before = literal.partition_point(|&(start, _)| start <= at);
        before == 0 || literal[before - 1].1 <= at
    });
    let mut out = Vec::with_capacity(text.len());
    let mut at = 0;
    for (start, end) in endings {
        out.extend_from_slice(&text[at..start]);
        out.push(mark);
        at = end;
    }
    out.extend_from_slice(&text[at..]);
    match String::from_utf8(out) {
        Ok(marked) => (marked, Some(mark)),
        Err(_) => unchanged(),
    }
}

/// A caption without `marked_breaks`' marks: each lone carriage return, or lone line feed.
fn unmarked(caption: &str, mark: Option<u8>) -> String {
    let Some(mark) = mark.map(char::from) else { return caption.to_owned() };
    let chars: Vec<char> = caption.chars().collect();
    let lone = |i: usize| match mark {
        '\r' => chars.get(i + 1) != Some(&'\n'),
        _ => i == 0 || chars[i - 1] != '\r',
    };
    chars.iter().enumerate().filter(|&(i, c)| *c != mark || !lone(i)).map(|(_, c)| c).collect()
}

fn read_markdown(markdown: &str) -> AppResult<Vec<Value>> {
    static KEY: OnceLock<Regex> = OnceLock::new();
    let mut header = Vec::new();
    let mut body = markdown;
    if let Some(front) = front_matter().captures(markdown) {
        // Front matter is kept as a YAML code block rather than read as a rule and a heading.
        if re(&KEY, || r"(?m)^[A-Za-z0-9_-]+:".into()).is_match(&front[1]) {
            header.push(json!({ "type": "codeBlock", "props": { "language": "yaml" }, "content": &front[1] }));
            body = &markdown[front.get(0).expect("the whole match").end()..];
        }
    }
    // micromark reads NUL as U+FFFD; markdown-rs keeps it.
    // TS: micromark/lib/preprocess.js (codes.nul)
    let body = body.replace('\0', "\u{FFFD}");
    let mut tree = markdown::to_mdast(&body, &ParseOptions::gfm())
        .map_err(|e| AppError::Internal(anyhow::anyhow!("Markdown: {e}")))?;
    if depth_within(&tree, MAX_MARKDOWN_DEPTH).is_none() {
        dismantle(tree);
        return Err(AppError::Internal(anyhow::anyhow!("Markdown nests deeper than {MAX_MARKDOWN_DEPTH}")));
    }
    restore_nested_captions(&mut tree, &body);
    let mut reader = Reader { definitions: HashMap::new(), source: &body };
    reader.collect(&tree);
    let mut blocks = header;
    for c in tree.children().into_iter().flatten() {
        blocks.extend(reader.block(c)?);
    }
    if blocks.is_empty() {
        blocks.push(json!({ "type": "paragraph", "content": [] }));
    }
    Ok(blocks)
}

// ------------------------------------------------------------ blocks -> markdown

fn re(cell: &'static OnceLock<Regex>, pattern: impl FnOnce() -> String) -> &'static Regex {
    cell.get_or_init(|| Regex::new(&pattern()).expect("a valid pattern"))
}

/// TS: lib/blocknote.ts:284 BARE_URL. `\b` is JavaScript's ASCII word boundary.
fn bare_url() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, || {
        let s = JS_SPACE_CHARS;
        format!(r#"(?-u:\b)(?:https?://|www\.)[^{s}<>]*[^{s}<>.,:;"')\]*_~?!]"#)
    })
}

/// TS: lib/blocknote.ts:287 ENTITY.
fn entity(c: char) -> Option<&'static str> {
    Some(match c {
        '\\' => "&bsol;",
        '`' => "&grave;",
        '*' => "&ast;",
        '_' => "&lowbar;",
        '~' => "&tilde;",
        '[' => "&lsqb;",
        ']' => "&rsqb;",
        '#' => "&num;",
        '!' => "&excl;",
        '<' => "&lt;",
        '>' => "&gt;",
        '|' => "&vert;",
        _ => return None,
    })
}

/// TS: lib/blocknote.ts:292 escape: Markdown's special characters escaped, web addresses left as
/// typed.
fn escape(text: &str) -> String {
    let mut out = String::new();
    let mut at = 0;
    for m in bare_url().find_iter(text) {
        // A match never starts on the character an entity took: it starts at a word boundary.
        out.push_str(&escape_text(&text[at..m.start()]));
        out.push_str(m.as_str());
        at = m.end();
        if let Some(e) = text[at..].chars().next().and_then(entity) {
            out.push_str(e);
            at += 1;
        }
    }
    out.push_str(&escape_text(&text[at..]));
    out
}

/// The byte offsets where a line starts: `(^|\n)` without the `m` flag.
fn line_starts(s: &str) -> impl Iterator<Item = usize> + '_ {
    std::iter::once(0).chain(s.match_indices('\n').map(|(i, _)| i + 1))
}

/// Inserts a backslash at each offset.
fn backslash_at(s: &str, mut at: Vec<usize>) -> String {
    at.sort_unstable();
    let mut out = String::with_capacity(s.len() + at.len());
    let mut last = 0;
    for i in at {
        out.push_str(&s[last..i]);
        out.push('\\');
        last = i;
    }
    out.push_str(&s[last..]);
    out
}

/// TS: lib/blocknote.ts:307 escapeText.
fn escape_text(text: &str) -> String {
    static SPECIAL: OnceLock<Regex> = OnceLock::new();
    let s = re(&SPECIAL, || r"[\\`*_~\[\]#!<>|]".into()).replace_all(text, "\\$0").into_owned();
    // `/&(?=#?\w+;)/g`: an entity typed as text stays text.
    let entity_like = |rest: &str| {
        let rest = rest.strip_prefix('#').unwrap_or(rest);
        let word = rest.bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count();
        word > 0 && rest.as_bytes().get(word) == Some(&b';')
    };
    let at: Vec<usize> = s.match_indices('&').filter(|(i, _)| entity_like(&s[i + 1..])).map(|(i, _)| i).collect();
    let s = backslash_at(&s, at);
    // `/(^|\n)(\d+)([.)])(?=\s)/g`: a line that would start a numbered list.
    let next_is_space = |s: &str, i: usize| s[i..].chars().next().is_some_and(is_js_space);
    let at: Vec<usize> = line_starts(&s)
        .filter_map(|start| {
            let digits = s[start..].bytes().take_while(u8::is_ascii_digit).count();
            let mark = start + digits;
            (digits > 0 && matches!(s.as_bytes().get(mark), Some(b'.' | b')')) && next_is_space(&s, mark + 1))
                .then_some(mark)
        })
        .collect();
    let s = backslash_at(&s, at);
    // `/(^|\n)([-+])(?=\s)/g`: a line that would start a bullet.
    let at: Vec<usize> = line_starts(&s)
        .filter(|&start| matches!(s.as_bytes().get(start), Some(b'-' | b'+')) && next_is_space(&s, start + 1))
        .collect();
    let s = backslash_at(&s, at);
    // `/(^|\n)([=-]{3,})(?=\n|$)/g`: a line that would underline a heading or be a rule.
    let at: Vec<usize> = line_starts(&s)
        .filter(|&start| {
            let line = s[start..].split('\n').next().unwrap_or("");
            line.len() >= 3 && line.bytes().all(|b| b == b'=' || b == b'-')
        })
        .collect();
    backslash_at(&s, at)
}

/// TS: lib/blocknote.ts:317 codeInline.
fn code_inline(text: &str) -> String {
    let longest_run = text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(if longest_run > 0 { longest_run + 1 } else { 1 });
    // `/^ .+ $/`: a space, at least one character that is not a line terminator, a space.
    let spaced = text.len() >= 3
        && text.starts_with(' ')
        && text.ends_with(' ')
        && !text[1..text.len() - 1].contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    let padding =
        if text.starts_with('`') || text.ends_with('`') || (spaced && !js_trim(text).is_empty()) { " " } else { "" };
    format!("{fence}{padding}{text}{padding}{fence}")
}

/// `String(value)` for what a block carries.
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => number_text(n.as_f64().unwrap_or(f64::NAN)),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".into(),
        Value::Array(items) => {
            items.iter().map(|i| if i.is_null() { String::new() } else { js_string(i) }).collect::<Vec<_>>().join(",")
        }
        Value::Object(_) => "[object Object]".into(),
    }
}

/// TS: lib/blocknote.ts:378 propText: a string or number as text, anything else dropped.
fn prop_text(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(n @ Value::Number(_)) => js_string(n),
        _ => String::new(),
    }
}

/// `a?.b`: a field of an object, `None` for anything else.
fn field<'a>(v: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    v.and_then(|v| v.as_object()).and_then(|o| o.get(key))
}

/// `a ?? b`.
fn or<'a>(v: Option<&'a Value>, default: &'a Value) -> &'a Value {
    match v {
        None | Some(Value::Null) => default,
        Some(v) => v,
    }
}

/// TS: lib/blocknote.ts:323 inlineMd.
fn inline_md(content: Option<&Value>) -> String {
    let items = match content {
        Some(Value::String(s)) => return escape(s),
        Some(Value::Array(items)) => items,
        _ => return String::new(),
    };
    let empty = Value::Array(Vec::new());
    let none = Value::String(String::new());
    let mut joined = String::new();
    for c in items {
        let kind = field(Some(c), "type");
        if kind == Some(&Value::String("link".into())) {
            let href = js_string(or(field(Some(c), "href"), &none));
            let target = if href.contains(|ch: char| is_js_space(ch) || ch == '(' || ch == ')') {
                format!("<{href}>")
            } else {
                href
            };
            joined.push_str(&format!("[{}]({target})", inline_md(Some(or(field(Some(c), "content"), &empty)))));
            continue;
        }
        if kind == Some(&Value::String("mention".into())) {
            let props = field(Some(c), "props");
            joined.push_str(&format!(
                "[@{}](mention:{})",
                escape(&prop_text(field(props, "name"))),
                prop_text(field(props, "memberId"))
            ));
            continue;
        }
        if kind != Some(&Value::String("text".into())) {
            continue;
        }
        let styles = field(Some(c), "styles");
        let style = |k: &str| truthy(field(styles, k));
        let text = js_string(or(field(Some(c), "text"), &none));
        let t = if style("code") { code_inline(&text) } else { escape(&text) };
        if js_trim(&t).is_empty() {
            joined.push_str(&t);
            continue;
        }
        let (leading, trailing) = if style("code") {
            ("", "")
        } else {
            let body = t.trim_start_matches(is_js_space);
            let lead = &t[..t.len() - body.len()];
            let tail = &t[t.trim_end_matches(is_js_space).len()..];
            (lead, tail)
        };
        let mut t = t[leading.len()..t.len() - trailing.len()].to_owned();
        if style("strike") {
            t = format!("~~{t}~~");
        }
        if style("italic") {
            t = format!("*{t}*");
        }
        if style("bold") {
            t = format!("**{t}**");
        }
        joined.push_str(leading);
        joined.push_str(&t);
        joined.push_str(trailing);
    }
    let joined = joined.replace('\n', "  \n");
    // Markdown drops spaces at the start of a line; as character references they are kept.
    static LEAD: OnceLock<Regex> = OnceLock::new();
    re(&LEAD, || r"(\A|  \n)([ \t]+)".into())
        .replace_all(&joined, |c: &Captures| format!("{}{}", &c[1], c[2].replace(' ', "&#32;").replace('\t', "&#9;")))
        .into_owned()
}

/// TS: lib/blocknote.ts:27 MENTION_HREF `/^mention:([a-z0-9]{10,64})$/`.
pub fn mention_id(href: &str) -> Option<&str> {
    let id = href.strip_prefix("mention:")?;
    ((10..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())).then_some(id)
}

/// TS: lib/blocknote.ts:353 ordinaryInline: content plain Markdown carries exactly.
fn ordinary_inline(content: Option<&Value>) -> bool {
    let items = match content {
        Some(Value::String(_)) => return true,
        Some(Value::Array(items)) => items,
        _ => return false,
    };
    items.iter().all(|value| {
        let kind = field(Some(value), "type").and_then(Value::as_str);
        match kind {
            Some("link") => {
                matches!(field(Some(value), "href"), Some(Value::String(h)) if !h.contains(['<', '>', '\n']))
                    && ordinary_inline(field(Some(value), "content"))
            }
            Some("mention") => {
                let props = field(Some(value), "props");
                matches!(field(props, "memberId"), Some(Value::String(id)) if mention_id(&format!("mention:{id}")).is_some())
                    && matches!(field(props, "name"), Some(Value::String(n)) if !n.contains(['\n', '\r']))
            }
            Some("text") => {
                let Some(Value::String(text)) = field(Some(value), "text") else { return false };
                let styles = field(Some(value), "styles");
                let style = |k: &str| truthy(field(styles, k));
                let spaced = text.starts_with(is_js_space) || text.ends_with(is_js_space);
                !(style("code") && text.contains('\n'))
                    && !((style("bold") || style("italic") || style("strike")) && spaced)
                    && match styles {
                        None | Some(Value::Null) => true,
                        Some(Value::Object(o)) => o.iter().all(|(k, v)| {
                            ["bold", "italic", "strike", "code"].contains(&k.as_str()) && *v == Value::Bool(true)
                        }),
                        // `Object.entries` of a string or array lists its items, of a number nothing.
                        Some(Value::String(s)) => s.is_empty(),
                        Some(Value::Array(a)) => a.is_empty(),
                        Some(_) => true,
                    }
            }
            _ => false,
        }
    })
}

/// `'`'.repeat(Math.max(min, ...runs of backticks + 1))`.
fn fence(text: &str, min: usize) -> String {
    let longest = text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    "`".repeat(min.max(if longest > 0 { longest + 1 } else { 0 }))
}

fn kind(b: &Value) -> &str {
    field(Some(b), "type").and_then(Value::as_str).unwrap_or("")
}

fn children(b: &Value) -> &[Value] {
    field(Some(b), "children").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn props(b: &Value) -> Option<&serde_json::Map<String, Value>> {
    field(Some(b), "props").and_then(Value::as_object)
}

const LISTS: [&str; 3] = ["bulletListItem", "numberedListItem", "checkListItem"];

/// TS: lib/blocknote.ts:381 ALIGN.
fn align_rule(a: &str) -> Option<&'static str> {
    match a {
        "left" => Some("---"),
        "center" => Some(":---:"),
        "right" => Some("---:"),
        _ => None,
    }
}

/// TS: lib/blocknote.ts:384 simpleTable: the alignment row of a table GFM carries exactly (one
/// header row, single-line plain cells, one alignment per column), or `None`.
fn simple_table(b: &Value) -> Option<Vec<&'static str>> {
    if kind(b) != "table" || !children(b).is_empty() {
        return None;
    }
    if props(b).is_some_and(|p| p.iter().any(|(k, v)| !(k == "textColor" && v == "default"))) {
        return None;
    }
    let table = field(Some(b), "content");
    let rows = field(table, "rows").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    fn cells(row: &Value) -> &[Value] {
        field(Some(row), "cells").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
    }
    let width = rows.first().map(|r| cells(r).len()).unwrap_or(0);
    let column_widths = field(table, "columnWidths").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    if field(table, "type") != Some(&Value::String("tableContent".into()))
        || field(table, "headerRows").and_then(Value::as_f64) != Some(1.0)
        || truthy(field(table, "headerCols"))
        || column_widths.iter().any(|w| !w.is_null())
        || width == 0
        || rows.iter().any(|r| cells(r).len() != width)
    {
        return None;
    }
    let one = |v: Option<&Value>| v.is_none() || v.and_then(Value::as_f64) == Some(1.0);
    let plain = |v: Option<&Value>| v.is_none() || v == Some(&Value::String("default".into()));
    let mut align: Vec<Option<&'static str>> = vec![None; width];
    for row in rows {
        for (i, raw) in cells(row).iter().enumerate() {
            let (cell_type, content, p) = match raw {
                Value::Array(_) => (None, Some(raw), None),
                _ => (field(Some(raw), "type"), field(Some(raw), "content"), field(Some(raw), "props")),
            };
            let empty = Value::Array(Vec::new());
            let content = or(content, &empty);
            let a = or(field(p, "textAlignment"), &Value::Null);
            let a = match a {
                Value::Null => Some("left"),
                Value::String(s) => Some(s.as_str()),
                _ => None,
            };
            let rule = a.and_then(align_rule);
            let json = blocknote_json(content);
            if cell_type.is_some_and(|t| t != "tableCell")
                || !one(field(p, "colspan"))
                || !one(field(p, "rowspan"))
                || !plain(field(p, "backgroundColor"))
                || !plain(field(p, "textColor"))
                || rule.is_none()
                || align[i].is_some_and(|x| Some(x) != rule)
                || !ordinary_inline(Some(content))
                // A web address keeps a "|" as typed, which a table would read as a new cell.
                || url_then_pipe(&json)
                || json.contains("\\n")
            {
                return None;
            }
            align[i] = rule;
        }
    }
    Some(align.into_iter().map(|a| a.expect("every column has a cell")).collect())
}

/// `/(?:https?:\/\/|www\.)[^\s<>]*\|/`.
fn url_then_pipe(text: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    re(&R, || format!(r"(?:https?://|www\.)[^{}<>]*\|", JS_SPACE_CHARS)).is_match(text)
}

/// TS: lib/blocknote.ts:426 needsFence: whether a block needs the atlas-block fence to come back
/// exactly.
fn needs_fence(b: &Value) -> bool {
    let t = kind(b);
    if t == "table" {
        return simple_table(b).is_none();
    }
    if !["paragraph", "heading", "bulletListItem", "numberedListItem", "checkListItem", "quote", "codeBlock", "divider"]
        .contains(&t)
    {
        return true;
    }
    for (key, value) in props(b).into_iter().flatten() {
        let normal = match key.as_str() {
            "textColor" | "backgroundColor" => Some(Value::String("default".into())),
            "textAlignment" => Some(Value::String("left".into())),
            "isToggleable" => Some(Value::Bool(false)),
            _ => None,
        };
        if normal.as_ref() == Some(value) {
            continue;
        }
        let n = value.as_f64();
        if key == "level" && t == "heading" && n.is_some_and(|n| n.fract() == 0.0 && (1.0..=6.0).contains(&n)) {
            continue;
        }
        if key == "checked" && t == "checkListItem" && value.is_boolean() {
            continue;
        }
        if key == "language"
            && t == "codeBlock"
            && value
                .as_str()
                .is_some_and(|l| !l.is_empty() && l != "atlas-block" && !l.contains(|c| is_js_space(c) || c == '`'))
        {
            continue;
        }
        // A list start is represented only on the first item.
        if key == "start"
            && t == "numberedListItem"
            && n.is_some_and(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 && n >= 0.0)
        {
            continue;
        }
        return true;
    }
    if let Some(content) = field(Some(b), "content") {
        if !ordinary_inline(Some(content)) {
            return true;
        }
    }
    let kids = children(b);
    // A paragraph right inside a quote would read back as part of its text.
    if t == "quote" && !kids.is_empty() {
        return kids.iter().any(|c| kind(c) == "paragraph" || kind(c) == "table" || needs_fence(c));
    }
    !kids.is_empty() && (!LISTS.contains(&t) || kids.iter().any(|c| !LISTS.contains(&kind(c)) || needs_fence(c)))
}

/// `JSON.stringify(JSON.parse(stableSerialize(b)), null, 2)` (shared/databases.ts:416): keys
/// sorted, which JavaScript then lists with array-index keys first.
fn stable_json(b: &Value) -> String {
    let mut out = String::new();
    write_pretty(&mut out, b, 0);
    out
}

fn write_pretty(out: &mut String, v: &Value, depth: usize) {
    let pad = |n: usize| "  ".repeat(n);
    match v {
        Value::Array(items) if !items.is_empty() => {
            out.push_str("[\n");
            for (i, item) in items.iter().enumerate() {
                out.push_str(&pad(depth + 1));
                write_pretty(out, item, depth + 1);
                out.push_str(if i + 1 < items.len() { ",\n" } else { "\n" });
            }
            out.push_str(&pad(depth));
            out.push(']');
        }
        Value::Object(o) if !o.is_empty() => {
            out.push_str("{\n");
            let keys = js_key_order(o.keys().map(String::as_str).collect(), true);
            for (i, key) in keys.iter().enumerate() {
                out.push_str(&pad(depth + 1));
                write_json_string(out, key);
                out.push_str(": ");
                write_pretty(out, &o[*key], depth + 1);
                out.push_str(if i + 1 < keys.len() { ",\n" } else { "\n" });
            }
            out.push_str(&pad(depth));
            out.push('}');
        }
        other => write_json(out, other, &|keys| js_key_order(keys, true)),
    }
}

/// `JSON.stringify(content)` of inline content as documentBlocks gives it, in BlockNote's key
/// order (serde_json's map has lost it).
fn blocknote_json(content: &Value) -> String {
    let mut out = String::new();
    write_json(&mut out, content, &blocknote_key_order);
    out
}

/// TS: lib/blocknote.ts:483 blockMd. `indent` is what the block's own lines start with.
fn block_md(b: &Value, indent: &str, ordinal: f64, force_fence: bool) -> String {
    let pad = indent;
    let p = props(b);
    let prop = |k: &str| p.and_then(|p| p.get(k));
    let lined = |json: &str| json.split('\n').map(|line| format!("{pad}{line}")).collect::<Vec<_>>().join("\n");
    if kind(b) == "databaseView" {
        let json = stable_json(b);
        let fence = fence(&json, 3);
        let or_text = |a: String, b: String, c: &str| {
            if !a.is_empty() {
                a
            } else if !b.is_empty() {
                b
            } else {
                c.into()
            }
        };
        let name = or_text(prop_text(prop("databaseName")), prop_text(prop("databaseId")), "Database")
            .replace(['\r', '\n'], " ");
        let view = or_text(prop_text(prop("viewName")), prop_text(prop("viewId")), "View").replace(['\r', '\n'], " ");
        let url = prop_text(prop("url")).replace(['\r', '\n'], "");
        return format!(
            "{pad}{fence}atlas-database-view\n{pad}{name} · {view}\n{pad}{url}\n{}\n{pad}{fence}",
            lined(&json)
        );
    }
    // atlas-block: a lossless JSON fence for what standard Markdown cannot carry.
    if force_fence || needs_fence(b) {
        let json = stable_json(b);
        let fence = fence(&json, 3);
        return format!("{pad}{fence}atlas-block\n{}\n{pad}{fence}", lined(&json));
    }
    let child_indent = if kind(b) == "numberedListItem" {
        format!("{indent}{}", " ".repeat(utf16_len(&number_text(ordinal)) + 2))
    } else {
        format!("{indent}  ")
    };
    let kids = render_blocks(children(b), &child_indent);
    let kids = kids.trim_end_matches(is_js_space);
    let with_kids = |line: String| if kids.is_empty() { line } else { format!("{line}\n{kids}") };
    let content = field(Some(b), "content");
    let none = Value::String(String::new());
    match kind(b) {
        "heading" => {
            let level = prop("level").and_then(Value::as_f64).filter(|l| *l >= 1.0).map(|l| l as usize).unwrap_or(1);
            with_kids(format!("{pad}{} {}", "#".repeat(level), inline_md(content)))
        }
        "bulletListItem" | "toggleListItem" => with_kids(format!("{pad}- {}", inline_md(content))),
        "numberedListItem" => with_kids(format!("{pad}{}. {}", number_text(ordinal), inline_md(content))),
        "checkListItem" => {
            let mark = if truthy(prop("checked")) { 'x' } else { ' ' };
            with_kids(format!("{pad}- [{mark}] {}", inline_md(content)))
        }
        "quote" => {
            let text = format!("{pad}> {}", inline_md(content).replace('\n', &format!("\n{pad}> ")));
            if children(b).is_empty() {
                return text;
            }
            let inner = render_blocks(children(b), "");
            let inner = inner.trim_end_matches(is_js_space);
            let lines: Vec<String> = inner
                .split('\n')
                .map(|l| if l.is_empty() { format!("{pad}>") } else { format!("{pad}> {l}") })
                .collect();
            format!("{text}\n{pad}>\n{}", lines.join("\n"))
        }
        "codeBlock" => {
            let text = match content {
                // `c.text ?? ''`, joined.
                Some(Value::Array(items)) => {
                    items.iter().map(|c| js_string(or(field(Some(c), "text"), &none))).collect()
                }
                other => prop_text(other),
            };
            let lang = if prop("language") != Some(&Value::String("text".into())) {
                prop_text(prop("language"))
            } else {
                String::new()
            };
            let fence = fence(&text, 3);
            with_kids(format!("{pad}{fence}{lang}\n{text}\n{pad}{fence}"))
        }
        "divider" => format!("{pad}---"),
        "image" | "video" | "audio" | "file" => {
            if !truthy(prop("url")) {
                return String::new();
            }
            let caption = match prop("caption") {
                None | Some(Value::Null) => prop("name"),
                c => c,
            };
            format!("{pad}![{}]({})", prop_text(caption), prop_text(prop("url")))
        }
        "table" => {
            let rows = field(content, "rows").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
            let mut lines: Vec<String> = rows
                .iter()
                .map(|r| {
                    let cells = field(Some(r), "cells").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                    let cells: Vec<String> =
                        cells.iter().map(|c| inline_md(Some(or(field(Some(c), "content"), c)))).collect();
                    format!("| {} |", cells.join(" | "))
                })
                .collect();
            let align: Vec<&str> = match simple_table(b) {
                Some(a) => a,
                None => lines.first().map(|r| r.split(" | ").map(|_| "---").collect()).unwrap_or_default(),
            };
            if !lines.is_empty() {
                lines.insert(1, format!("| {} |", align.join(" | ")));
            }
            lines.iter().map(|r| format!("{pad}{r}")).collect::<Vec<_>>().join("\n")
        }
        _ => with_kids(format!("{pad}{}", inline_md(content))),
    }
}

/// TS: lib/blocknote.ts:555 renderBlocks.
fn render_blocks(blocks: &[Value], indent: &str) -> String {
    let list = |t: &str| LISTS.contains(&t) || t == "toggleListItem";
    let mut parts = String::new();
    for (i, b) in blocks.iter().enumerate() {
        let t = kind(b);
        let mut first = i;
        if t == "numberedListItem" {
            while first > 0 && kind(&blocks[first - 1]) == "numberedListItem" {
                first -= 1;
            }
        }
        let start = field(field(Some(&blocks[first]), "props"), "start");
        let ordinal = js_number(or(start, &Value::from(1))) + (i - first) as f64;
        // Markdown has one start per list; a later item's own start keeps the exact form.
        let exceptional = t == "numberedListItem" && first != i && props(b).is_some_and(|p| p.contains_key("start"));
        let md = block_md(b, indent, ordinal, exceptional);
        if md.is_empty() && t == "paragraph" {
            parts.push('\n');
            continue;
        }
        if i > 0 && !(list(t) && kind(&blocks[i - 1]) == t) {
            parts.push('\n');
        }
        parts.push_str(&md);
        parts.push('\n');
    }
    parts
}

/// `Number(value)` for a list start.
fn js_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) => {
            let s = js_trim(s);
            if s.is_empty() {
                0.0
            } else {
                s.parse().unwrap_or(f64::NAN)
            }
        }
        Value::Null => 0.0,
        _ => f64::NAN,
    }
}

/// TS: lib/blocknote.ts:578 blocksToMarkdown.
pub fn blocks_to_markdown(blocks: &[Value]) -> String {
    format!("{}\n", js_trim(&render_blocks(blocks, "")))
}
