//! TS: hub/convex/lib/knowledge.ts: how a search reads its words, matches and ranks text, and
//! reads text out of pages and boards. Lengths and positions are in UTF-16 units, as today.

use std::sync::OnceLock;

use krnl_core::{AppError, AppResult};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::js::JsValue;

pub const MAX_LINKS: usize = 500;
pub const MAX_RELATIONS: usize = 100;
pub const MAX_DOCUMENT_DEPTH: usize = 32;

/// TS: lib/knowledge.ts:81. The engine indexes only the start of a long field.
pub const INDEXED_CHARS: usize = 100_000;

fn bad(message: &str) -> AppError {
    AppError::app("bad_request", message)
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The byte offset of UTF-16 unit `at`, rounded up to the next character when `at` falls inside
/// a surrogate pair (JavaScript would keep half a pair there, which no token or word contains).
fn utf16_offset(s: &str, at: usize) -> usize {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        if units >= at {
            return i;
        }
        units += c.len_utf16();
    }
    s.len()
}

/// `text.normalize('NFKC').toLowerCase()`.
fn fold(text: &str) -> String {
    text.nfkc().collect::<String>().to_lowercase()
}

/// TS: lib/knowledge.ts:43 `/[\p{L}\p{N}]+/gu`.
fn token() -> &'static Regex {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    TOKEN.get_or_init(|| Regex::new(r"[\p{L}\p{N}]+").expect("a valid pattern"))
}

/// JavaScript's `\s`: WhiteSpace and LineTerminator, which is not Rust's White_Space (JavaScript
/// counts U+FEFF and not U+0085).
const JS_SPACE: &str =
    "[\t\n\u{0B}\u{0C}\r \u{A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]";

fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
    )
}

/// `String.prototype.trim`.
fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// `s.replace(/\s+/g, ' ')`.
fn squash_spaces(s: &str) -> String {
    static SPACES: OnceLock<Regex> = OnceLock::new();
    let re = SPACES.get_or_init(|| Regex::new(&format!("{JS_SPACE}+")).expect("a valid pattern"));
    re.replace_all(s, " ").into_owned()
}

/// TS: lib/knowledge.ts:10 pageSize.
pub fn page_size(n: f64) -> AppResult<i64> {
    if n.fract() != 0.0 || !n.is_finite() || !(1.0..=100.0).contains(&n) {
        return Err(bad("Page size must be 1–100"));
    }
    Ok(n as i64)
}

/// TS: lib/knowledge.ts:15 searchWords: the distinct words of a search, in the order typed.
pub fn search_words(query: &str) -> AppResult<Vec<String>> {
    if utf16_len(query) > 500 {
        return Err(bad("Search is too long"));
    }
    let mut words: Vec<String> = Vec::new();
    for m in token().find_iter(&fold(query)) {
        if !words.iter().any(|w| w == m.as_str()) {
            words.push(m.as_str().to_owned());
        }
    }
    if words.len() > 32 {
        return Err(bad("Search must contain at most 32 words"));
    }
    Ok(words)
}

/// TS: lib/knowledge.ts:30 matchesWords: every word starts a token of the text.
pub fn matches_words(text: &str, words: &[String]) -> bool {
    if words.is_empty() {
        return false;
    }
    let mut remaining: Vec<&str> = Vec::new();
    for w in words {
        if !remaining.contains(&w.as_str()) {
            remaining.push(w);
        }
    }
    for m in token().find_iter(&fold(text)) {
        remaining.retain(|w| !m.as_str().starts_with(w));
        if remaining.is_empty() {
            return true;
        }
    }
    false
}

/// TS: lib/knowledge.ts:51 relevance: BM25-saturated matches per word, plus 0.8 when the words
/// stand together in order.
pub fn relevance(text: &str, words: &[String]) -> f64 {
    if words.is_empty() {
        return 0.0;
    }
    // `new Map(words.map(...))`: one count per distinct word, in first-seen order.
    let mut keys: Vec<&str> = Vec::new();
    for w in words {
        if !keys.contains(&w.as_str()) {
            keys.push(w);
        }
    }
    let mut counts = vec![0.0; keys.len()];
    let mut length = 0.0;
    let mut phrase: i64 = if words.len() > 1 { 0 } else { -1 };
    let mut found = false;
    for m in token().find_iter(&fold(text)) {
        let token = m.as_str();
        length += 1.0;
        for word in words {
            let k = keys.iter().position(|key| key == word).expect("every word has a count");
            if token == word {
                counts[k] += 1.0;
            } else if token.starts_with(word.as_str()) {
                counts[k] += 0.5;
            }
        }
        if phrase >= 0 && !found {
            if token.starts_with(words[phrase as usize].as_str()) {
                phrase += 1;
            } else {
                phrase = if token.starts_with(words[0].as_str()) { 1 } else { 0 };
            }
            if phrase as usize == words.len() {
                found = true;
            }
        }
    }
    let (k1, b, typical) = (1.2, 0.75, 300.0);
    let mut total = 0.0;
    for &count in &counts {
        total +=
            if count != 0.0 { (count * (k1 + 1.0)) / (count + k1 * (1.0 - b + (b * length) / typical)) } else { 0.0 };
    }
    total / words.len() as f64 + if found { 0.8 } else { 0.0 }
}

/// TS: lib/knowledge.ts:88 searchTail: the distinct words past what the engine indexes.
pub fn search_tail(markdown: &str) -> Option<String> {
    if utf16_len(markdown) <= INDEXED_CHARS {
        return None;
    }
    let tail = &markdown[utf16_offset(markdown, INDEXED_CHARS - 200)..];
    let mut seen: Vec<&str> = Vec::new();
    let mut set = std::collections::HashSet::new();
    let folded = fold(tail);
    let mut size = 0;
    for m in token().find_iter(&folded) {
        if set.contains(m.as_str()) {
            continue;
        }
        let len = utf16_len(m.as_str());
        if size + len + 1 > INDEXED_CHARS {
            break;
        }
        set.insert(m.as_str());
        seen.push(m.as_str());
        size += len + 1;
    }
    Some(seen.join(" "))
}

/// TS: lib/knowledge.ts:103 richText: the words a person reads in blocks or a board, one line
/// per block, cell, item or separate string, with adjacent inline runs joined.
pub fn rich_text(value: &JsValue) -> AppResult<String> {
    const KEYS: [&str; 11] =
        ["text", "title", "name", "caption", "description", "label", "content", "value", "items", "body", "boardName"];
    struct Reader {
        out: Vec<String>,
        run: String,
    }
    impl Reader {
        fn flush(&mut self) {
            if !self.run.is_empty() {
                self.out.push(std::mem::take(&mut self.run));
            }
        }
    }
    fn inline_node(entries: &[(String, JsValue)]) -> bool {
        match entries.iter().find(|(k, _)| k == "type") {
            None => true,
            Some((_, JsValue::String(t))) => t == "text" || t == "link",
            Some(_) => false,
        }
    }
    fn visit(r: &mut Reader, node: &JsValue, depth: usize, text: bool) -> AppResult<()> {
        if depth > 100 {
            return Err(bad("Content nesting is too deep to search"));
        }
        match node {
            JsValue::String(s) => {
                if text {
                    r.run.push_str(s);
                }
            }
            JsValue::Array(items) => {
                for child in items {
                    let breaks = match child {
                        JsValue::String(_) | JsValue::Array(_) => true,
                        JsValue::Object(entries) => !inline_node(entries),
                        _ => false,
                    };
                    if breaks {
                        r.flush();
                    }
                    visit(r, child, depth + 1, text)?;
                }
                r.flush();
            }
            JsValue::Object(entries) => {
                let inline = inline_node(entries);
                if !inline {
                    r.flush();
                }
                for (key, child) in entries {
                    visit(r, child, depth + 1, KEYS.contains(&key.as_str()))?;
                }
                if !inline {
                    r.flush();
                }
            }
            _ => {}
        }
        Ok(())
    }
    let mut r = Reader { out: Vec::new(), run: String::new() };
    visit(&mut r, value, 0, true)?;
    r.flush();
    Ok(r.out.join("\n"))
}

/// `richText(JSON.parse(text))` for stored JSON text. Nesting serde_json refuses to read (past
/// 128) is past what richText reads (100), so it gets richText's refusal.
pub fn rich_text_json(text: &str) -> AppResult<String> {
    match JsValue::parse(text) {
        Ok(v) => rich_text(&v),
        Err(e) if e.to_string().starts_with("recursion limit exceeded") => {
            Err(bad("Content nesting is too deep to search"))
        }
        Err(e) => Err(AppError::Internal(anyhow::anyhow!("stored content is not JSON: {e}"))),
    }
}

/// TS: lib/knowledge.ts:160 markdownText: Markdown as plain words, links as their text.
pub fn markdown_text(markdown: &str) -> String {
    static RES: OnceLock<[Regex; 3]> = OnceLock::new();
    let [links, tags, marks] = RES.get_or_init(|| {
        [
            Regex::new(r"!?\[([^\]]*)\]\([^)]*\)").expect("a valid pattern"),
            Regex::new(r"<[^>]*>").expect("a valid pattern"),
            Regex::new(r"[#>*_`]").expect("a valid pattern"),
        ]
    });
    let s = links.replace_all(markdown, "$1");
    let s = tags.replace_all(&s, " ");
    let s = marks.replace_all(&s, " ");
    js_trim(&squash_spaces(&s)).to_owned()
}

/// TS: lib/knowledge.ts:169 snippet: about 260 characters around the first token the longest
/// word starts.
///
/// Today's slice can cut a surrogate pair and send half of it, which the browser shows as U+FFFD;
/// a Rust string cannot hold half a pair, so the half is U+FFFD here.
pub fn snippet(text: &str, words: &[String]) -> String {
    let plain = squash_spaces(text);
    let plain = js_trim(&plain);
    // `[...words].sort((a, b) => b.length - a.length)[0]`: a stable sort, so the first longest.
    let longest = words.iter().fold(None::<&String>, |best, w| match best {
        Some(b) if utf16_len(b) >= utf16_len(w) => Some(b),
        _ => Some(w),
    });
    let units: Vec<u16> = plain.encode_utf16().collect();
    let mut at = 0;
    if let Some(longest) = longest.filter(|l| !l.is_empty()) {
        for m in token().find_iter(plain) {
            if fold(m.as_str()).starts_with(longest.as_str()) {
                at = utf16_len(&plain[..m.start()]);
                break;
            }
        }
    }
    let start = at.saturating_sub(60);
    let end = (start + 260).min(units.len());
    let body = String::from_utf16_lossy(&units[start.min(units.len())..end]);
    format!("{}{}{}", if start > 0 { "…" } else { "" }, body, if units.len() > start + 260 { "…" } else { "" })
}

/// TS: lib/knowledge.ts:188 tags: trimmed, distinct, in order. `None` stays `None`.
pub fn tags(value: Option<&[String]>) -> AppResult<Option<Vec<String>>> {
    let Some(value) = value else { return Ok(None) };
    if value.len() > 50 || value.iter().any(|t| utf16_len(t) > 100 || js_trim(t).is_empty()) {
        return Err(bad("Use at most 50 nonempty tags, each at most 100 characters"));
    }
    let mut out: Vec<String> = Vec::new();
    for t in value {
        let t = js_trim(t);
        if !out.iter().any(|o| o == t) {
            out.push(t.to_owned());
        }
    }
    Ok(Some(out))
}

/// TS: lib/knowledge.ts:196 reviewDate. Null and undefined both become `None`.
pub fn review_date(value: Option<f64>) -> AppResult<Option<f64>> {
    match value {
        Some(v) if !v.is_finite() || v < 0.0 => Err(bad("Invalid review date")),
        v => Ok(v),
    }
}

/// TS: lib/knowledge.ts:203 internalDocTargets: the pages a document links to, first seen first.
///
/// Today reads the blocks as `JSON.stringify` writes them. A link never spans two JSON strings
/// (a quote ends it), and what stringify escapes ends a link as the raw character would, so
/// reading each string of the blocks in stringify's order (keys too) finds the same links.
pub fn internal_doc_targets(markdown: &str, blocks: Option<&JsValue>) -> AppResult<Vec<String>> {
    static LINK: OnceLock<Regex> = OnceLock::new();
    let re = LINK.get_or_init(|| Regex::new(r"(?:/docs/|atlas://doc/)([a-zA-Z0-9]+)").expect("a valid pattern"));
    let mut targets: Vec<String> = Vec::new();
    let mut add = |s: &str| {
        for c in re.captures_iter(s) {
            let t = &c[1];
            if !targets.iter().any(|x| x == t) {
                targets.push(t.to_owned());
            }
        }
    };
    add(markdown);
    fn strings<'a>(v: &'a JsValue, out: &mut Vec<&'a str>) {
        match v {
            JsValue::String(s) => out.push(s),
            JsValue::Array(items) => items.iter().for_each(|i| strings(i, out)),
            JsValue::Object(entries) => {
                for (k, v) in entries {
                    out.push(k);
                    strings(v, out);
                }
            }
            _ => {}
        }
    }
    if let Some(blocks) = blocks {
        let mut all = Vec::new();
        strings(blocks, &mut all);
        all.into_iter().for_each(&mut add);
    }
    if targets.len() > MAX_LINKS {
        return Err(bad(&format!("A document may link to at most {MAX_LINKS} pages")));
    }
    Ok(targets)
}
