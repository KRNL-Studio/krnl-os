//! TS: hub/convex/lib/knowledge.ts: how a search reads its words, matches and ranks text, and
//! reads text out of pages and boards. Lengths and positions are in UTF-16 units, as today.

use std::sync::OnceLock;

use krnl_core::{AppError, AppResult};
use regex::Regex;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::js::{is_js_space, js_trim, utf16_len, JsValue};
use crate::pm::model::truthy;
use crate::stored_text;

pub const MAX_LINKS: usize = 500;
pub const MAX_RELATIONS: usize = 100;
pub const MAX_DOCUMENT_DEPTH: usize = 32;

/// TS: lib/knowledge.ts:81. The engine indexes only the start of a long field.
pub const INDEXED_CHARS: usize = 100_000;

fn bad(message: &str) -> AppError {
    AppError::app("bad_request", message)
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

/// `text.normalize('NFKC').toLowerCase()`. A search folds the whole text of every page it ranks, and most of that
/// is plain ASCII, which NFKC leaves alone. Only the rest is normalised, with the letter before it, as a mark may
/// join that letter.
fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while !rest.is_empty() {
        let plain = rest.bytes().position(|b| !b.is_ascii()).unwrap_or(rest.len());
        let alone = if plain == rest.len() { plain } else { plain.saturating_sub(1) };
        out.push_str(&rest[..alone]);
        rest = &rest[alone..];
        let end = rest.bytes().skip(plain - alone).position(|b| b.is_ascii());
        let (mixed, after) = rest.split_at(end.map_or(rest.len(), |at| plain - alone + at));
        out.extend(mixed.nfkc());
        rest = after;
    }
    out.make_ascii_lowercase();
    if out.chars().all(|c| c.is_ascii() || c.to_lowercase().eq([c])) {
        out
    } else {
        out.to_lowercase()
    }
}

/// TS: lib/knowledge.ts:43 `/[\p{L}\p{N}]+/gu`.
fn token() -> &'static Regex {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    TOKEN.get_or_init(|| Regex::new(r"[\p{L}\p{N}]+").expect("a valid pattern"))
}

fn in_token(c: char) -> bool {
    if c.is_ascii() {
        c.is_ascii_alphanumeric()
    } else {
        token().is_match(c.encode_utf8(&mut [0; 4]))
    }
}

/// Every token of a text, in order. A piece between ASCII marks and spaces is one when it is all ASCII, so the
/// pattern reads only the pieces that are not.
fn tokens(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| c.is_ascii() && !c.is_ascii_alphanumeric()).filter(|piece| !piece.is_empty()).flat_map(
        |piece| {
            let plain = piece.is_ascii();
            let mixed = (!plain).then(|| token().find_iter(piece).map(|m| m.as_str()));
            plain.then_some(piece).into_iter().chain(mixed.into_iter().flatten())
        },
    )
}

/// `s.replace(/\s+/g, ' ')`.
fn squash_spaces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_space = false;
    for c in s.chars() {
        let space = is_js_space(c);
        if !space {
            out.push(c);
        } else if !in_space {
            out.push(' ');
        }
        in_space = space;
    }
    out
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
    for token in tokens(&fold(query)) {
        if !words.iter().any(|w| w == token) {
            words.push(token.to_owned());
        }
    }
    if words.len() > 32 {
        return Err(bad("Search must contain at most 32 words"));
    }
    Ok(words)
}

/// TS: lib/knowledge.ts:30 matchesWords: every word starts a token of the text.
pub fn matches_words(text: &str, words: &[String]) -> bool {
    Folded::new(text).matches(words)
}

/// A text as a search compares it with its words, made once for all that is asked of it.
pub struct Folded(String);

impl Folded {
    pub fn new(text: &str) -> Self {
        Folded(fold(text))
    }

    /// `matches_words` of the text.
    pub fn matches(&self, words: &[String]) -> bool {
        !words.is_empty() && words.iter().all(|word| self.has(word))
    }

    /// Whether a token begins with the word. Most texts do not hold it at all, so they are not cut into tokens.
    fn has(&self, word: &str) -> bool {
        let begins = |(at, _): (usize, _)| !self.0[..at].chars().next_back().is_some_and(in_token);
        word.chars().all(in_token) && self.0.match_indices(word).any(begins)
    }

    /// `relevance` of the text.
    pub fn relevance(&self, words: &[String]) -> f64 {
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
        for token in tokens(&self.0) {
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
            total += if count != 0.0 {
                (count * (k1 + 1.0)) / (count + k1 * (1.0 - b + (b * length) / typical))
            } else {
                0.0
            };
        }
        total / words.len() as f64 + if found { 0.8 } else { 0.0 }
    }
}

/// TS: lib/knowledge.ts:51 relevance: BM25-saturated matches per word, plus 0.8 when the words
/// stand together in order.
pub fn relevance(text: &str, words: &[String]) -> f64 {
    Folded::new(text).relevance(words)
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
    for token in tokens(&folded) {
        if set.contains(token) {
            continue;
        }
        let len = utf16_len(token);
        if size + len + 1 > INDEXED_CHARS {
            break;
        }
        set.insert(token);
        seen.push(token);
        size += len + 1;
    }
    Some(seen.join(" "))
}

/// TS: lib/knowledge.ts:103 richText: the words a person reads in blocks or a board, one line
/// per block, cell, item or separate string, with adjacent inline runs joined.
pub fn rich_text(value: &JsValue) -> AppResult<String> {
    rich_text_with_limit(value, BLOCKS_DEPTH)
}

/// How deep blocks may be nested.
pub(crate) const BLOCKS_DEPTH: usize = 100;

/// The fields whose strings a person reads.
pub(crate) const TEXT_KEYS: [&str; 11] =
    ["text", "title", "name", "caption", "description", "label", "content", "value", "items", "body", "boardName"];

/// Read visible text using the nesting limit of the content format.
pub fn rich_text_with_limit(value: &JsValue, max_depth: usize) -> AppResult<String> {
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
    fn visit(r: &mut Reader, node: &JsValue, depth: usize, max_depth: usize, text: bool) -> AppResult<()> {
        if depth > max_depth {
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
                    visit(r, child, depth + 1, max_depth, text)?;
                }
                r.flush();
            }
            JsValue::Object(entries) => {
                let inline = inline_node(entries);
                if !inline {
                    r.flush();
                }
                for (key, child) in entries {
                    // A board and its first card can both lack a type. The card starts a new line.
                    if key == "cards" {
                        r.flush();
                    }
                    visit(r, child, depth + 1, max_depth, TEXT_KEYS.contains(&key.as_str()))?;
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
    visit(&mut r, value, 0, max_depth, true)?;
    r.flush();
    Ok(r.out.join("\n"))
}

/// `richText(JSON.parse(text))` for stored JSON text. Nesting serde_json refuses to read (past
/// 128) is past what richText reads (100), so it gets richText's refusal.
pub fn rich_text_json(text: &str) -> AppResult<String> {
    if let Some(words) = stored_text::read(text) {
        return Ok(words);
    }
    match JsValue::parse(text) {
        Ok(v) => rich_text(&v),
        Err(e) if e.to_string().starts_with("recursion limit exceeded") => {
            Err(bad("Content nesting is too deep to search"))
        }
        Err(e) => Err(AppError::Internal(anyhow::anyhow!("stored content is not JSON: {e}"))),
    }
}

/// What a page's blocks say, from their JSON as it is stored. None: it has none, and only its Markdown.
pub fn stored_blocks_text(blocks: Option<&str>) -> AppResult<Option<String>> {
    match blocks {
        Some(blocks) if blocks.starts_with(['[', '{']) => rich_text_json(blocks).map(Some),
        // Not blocks at all.
        Some(odd) => {
            let odd: Value = serde_json::from_str(odd)?;
            truthy(Some(&odd)).then(|| rich_text(&serde_json::from_value(odd)?)).transpose()
        }
        None => Ok(None),
    }
}

/// What a page says: its blocks, or its Markdown where it has none. The store keeps this beside each page, so a change
/// to what it answers needs a migration that fills `page_text` again (krnl-store's schema/library.rs).
pub fn page_text(blocks: Option<&str>, markdown: &str) -> AppResult<String> {
    Ok(stored_blocks_text(blocks)?.unwrap_or_else(|| markdown_text(markdown)))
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Every page's text is in people's databases as this gives it. If it is to give something else, add a migration that
    /// fills `page_text` again (krnl-store's schema/library.rs), or a search reads new pages one way and old ones another.
    #[test]
    fn what_a_page_says_is_what_databases_already_hold() {
        let blocks = r#"[
            {"id":"a","type":"heading","props":{"level":2},"content":[{"type":"text","text":"Launch  plan","styles":{}}]},
            {"id":"b","type":"paragraph","content":[{"type":"text","text":"half","styles":{"bold":true}},
                {"type":"link","href":"https://example.test","content":[{"type":"text","text":"-bold","styles":{}}]}],
                "children":[{"id":"c","type":"databaseView","props":{"databaseId":"d","name":"Animals"}}]},
            {"id":"e","type":"image","props":{"url":"https://example.test/a.png","caption":"\u65e5本"}}]"#;
        let markdown =
            "# Launch  plan\n\nla**un**ch, <b>`now`</b> on [our site](https://example.test)\n> ![A map](a.png)\n";
        assert_eq!(page_text(Some(blocks), markdown).unwrap(), "Launch  plan\nhalf-bold\nAnimals\n日本");
        for none in [None, Some("\"\""), Some("0"), Some("false")] {
            assert_eq!(page_text(none, markdown).unwrap(), "Launch plan la un ch, now on our site A map");
        }
        assert_eq!(page_text(Some("[]"), markdown).unwrap(), "");
    }

    /// The quick ways to read a page's words give what the plain definitions give, whatever the text holds.
    #[test]
    fn folding_splitting_and_squashing_are_their_plain_definitions() {
        let spaces = Regex::new(&format!("[{}]+", crate::js::JS_SPACE_CHARS)).unwrap();
        let pieces = [
            "Plain",
            " ",
            "\n\t ",
            "e\u{301}",
            "\u{301}",
            "\u{327}\u{301}",
            "\u{3a3}",
            "\u{39f}\u{394}\u{39f}\u{3a3}",
            "ﬁ",
            "\u{212a}",
            "İ",
            "É",
            "ß",
            "ẞ",
            "가",
            "\u{1100}\u{1161}",
            "\u{11a8}",
            "日本語",
            "हिन्दी",
            "Ⅳ",
            "²",
            "x²",
            "—",
            "-",
            "_",
            "5",
            "Ａ",
            "🎉",
            "\u{a0}",
            "\u{3000}",
            "\u{feff}",
            "a",
            "Z",
            "\u{344}",
            "\u{1e9b}\u{323}",
        ];
        let (mut seed, mut found) = (7_u64, [0; 2]);
        for _ in 0..20_000 {
            let mut text = String::new();
            for _ in 0..8 {
                seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
                text += pieces[(seed >> 33) as usize % pieces.len()];
            }
            let folded = text.nfkc().collect::<String>().to_lowercase();
            assert_eq!(fold(&text), folded, "{text:?}");
            let words: Vec<&str> = token().find_iter(&folded).map(|m| m.as_str()).collect();
            assert_eq!(tokens(&folded).collect::<Vec<_>>(), words, "{folded:?}");
            assert_eq!(squash_spaces(&text), spaces.replace_all(&text, " "), "{text:?}");
            // A word of the text, the start of one, or one of the pieces, and the same with another beside it.
            let mut sought = Vec::new();
            for _ in 0..2 {
                seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
                let at = (seed >> 33) as usize;
                let word = words.get(at % 9).copied().unwrap_or(pieces[at % pieces.len()]);
                sought.push(word.chars().take(1 + at / 9 % 4).collect::<String>());
                let plain = sought.iter().all(|w| words.iter().any(|token| token.starts_with(w.as_str())));
                assert_eq!(Folded::new(&text).matches(&sought), plain, "{sought:?} in {folded:?}");
                found[usize::from(plain)] += 1;
            }
        }
        assert!(found.iter().all(|&n| n > 5_000), "{found:?} not found and found");
    }
}
