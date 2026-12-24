//! Postgres full-text search, as the hub's search indexes use it.
//!
//! The TypeScript backend answers `withSearchIndex` in SQL (hub/server/engine/sql.ts and
//! runtime.ts): the document side is `to_tsvector('simple', field)`, the query side is
//! `to_tsquery('simple', ...)` over the search text's words, each made a prefix and joined
//! with `|`, and results come back ordered by `ts_rank`. This file ports the parts of
//! PostgreSQL 17 that take part, so the Rust core matches the same documents and ranks them
//! with the same `float4` values, ties included:
//!
//! - the default parser (wparser_def.c), a table-driven state machine with its special
//!   handlers for hyphenated words, hosts, e-mail addresses, URLs, paths, versions, tags
//!   and entities, including the text it skips inside `<script>` and `<style>`;
//! - `parsetext` (ts_parse.c) and the 'simple' configuration: which token types are
//!   indexed, lower-casing, word length limits, position numbering;
//! - the tsvector a document becomes (to_tsany.c `uniqueWORD`, tsvector.c output);
//! - `to_tsquery` for the strings sql.ts builds (to_tsany.c `pushval_morph`, tsquery.c,
//!   tsquery_cleanup.c), `@@` (tsvector_op.c `TS_execute`) and `ts_rank` with
//!   normalisation 0 (tsrank.c), doing in `f32` and `f64` exactly what the C does.
//!
//! Character classes follow the reference server, the `postgres:17-alpine` image the hub's
//! CI uses, with database locale en_US.utf8 and the libc provider. There the parser's
//! `iswalpha`, `iswspace` and the dictionary's `towlower` are musl's. They are built here on
//! Rust's Unicode tables (Unicode 17, the same version as Node 24's regular expressions)
//! plus the measured differences: musl counts non-ASCII decimal digits and the whole of
//! U+20000..U+2FFFD as letters, misses letters added in recent Unicode versions and a few
//! others (Thai U+0E2F and U+0E46 among them), and leaves some upper-case letters alone.
//! A glibc-based server would differ on such characters. `iswdigit` is ASCII only.
//!
//! Inputs Postgres cannot store are handled as follows: a NUL character is a word break.
//! The caller still truncates the field to `SEARCH_INDEX_CHARS` characters first, as sql.ts
//! does; Postgres's 1 MB tsvector limit is not enforced here.

use std::collections::HashMap;
use std::fmt;

/// sql.ts `SEARCH_INDEX_CHARS`: only this many characters of a field are indexed.
pub const SEARCH_INDEX_CHARS: usize = 100_000;

// PG: ts_type.h
const MAXSTRLEN: usize = (1 << 11) - 1;
const MAXENTRYPOS: u16 = 1 << 14;
const MAXNUMPOS: usize = 256;

fn limitpos(pos: u32) -> u16 {
    if pos >= MAXENTRYPOS as u32 {
        MAXENTRYPOS - 1
    } else {
        pos as u16
    }
}

/// A document as `to_tsvector('simple', text)` makes it: lexemes in byte order, each with
/// its positions (1-based, ascending, capped at 16383, at most 255 kept).
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct TsVector {
    entries: Vec<Entry>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
struct Entry {
    lexeme: String,
    positions: Vec<u16>,
}

impl TsVector {
    /// A stored vector (this type's JSON) with only the lexemes that begin with one of `prefixes`. For a query whose
    /// words all begin so, `matches` and `rank` read nothing else of it, and a long page has thousands of others.
    pub fn stored(json: &str, prefixes: &[String]) -> serde_json::Result<TsVector> {
        use serde::de::{DeserializeSeed, Deserializer, Error, IgnoredAny, MapAccess, SeqAccess, Visitor};
        use std::borrow::Cow;

        #[derive(serde::Deserialize)]
        struct Word<'a>(#[serde(borrow)] Cow<'a, str>);

        #[derive(Clone, Copy)]
        struct Wanted<'p>(&'p [String]);
        /// `{"entries":[..]}`, then the list in it.
        struct Entries<'p>(Wanted<'p>);

        impl<'de> DeserializeSeed<'de> for Wanted<'_> {
            type Value = Option<Entry>;
            fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
                d.deserialize_map(self)
            }
        }
        impl<'de> Visitor<'de> for Wanted<'_> {
            type Value = Option<Entry>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a lexeme and its positions")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut lexeme = None;
                let mut positions = Vec::new();
                while let Some(Word(field)) = map.next_key()? {
                    if field == "lexeme" {
                        lexeme = Some(map.next_value::<Word>()?.0);
                    } else if lexeme.as_ref().is_some_and(|w| !self.0.iter().any(|p| w.starts_with(p.as_str()))) {
                        map.next_value::<IgnoredAny>()?;
                    } else {
                        positions = map.next_value()?;
                    }
                }
                let lexeme = lexeme.ok_or_else(|| A::Error::missing_field("lexeme"))?;
                Ok(self
                    .0
                    .iter()
                    .any(|p| lexeme.starts_with(p.as_str()))
                    .then(|| Entry { lexeme: lexeme.into_owned(), positions }))
            }
        }
        impl<'de> DeserializeSeed<'de> for Entries<'_> {
            type Value = Vec<Entry>;
            fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Self::Value, D::Error> {
                d.deserialize_any(self)
            }
        }
        impl<'de> Visitor<'de> for Entries<'_> {
            type Value = Vec<Entry>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a stored vector")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let Some(Word(_)) = map.next_key()? else { return Err(A::Error::missing_field("entries")) };
                map.next_value_seed(self)
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut out = Vec::new();
                while let Some(entry) = seq.next_element_seed(self.0)? {
                    out.extend(entry);
                }
                Ok(out)
            }
        }
        let mut json = serde_json::Deserializer::from_str(json);
        let entries = Entries(Wanted(prefixes)).deserialize(&mut json)?;
        json.end()?;
        Ok(TsVector { entries })
    }
}

/// A search as the hub runs it: `to_tsquery('simple', ...)` of sql.ts `tsQuery(text)`.
///
/// Kept as the C keeps it, a flat list of operands and operators, here in postfix order,
/// so that no step recurses: a long search text can make a phrase thousands deep. Empty
/// when every word was dropped (Postgres's empty tsquery, which matches nothing).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TsQuery {
    items: Vec<Item>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Item {
    Val {
        lexeme: String,
        prefix: bool,
    },
    /// A word the dictionary dropped; removed again before the query is used.
    Stop,
    Op(Op),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Op {
    And,
    Or,
    Phrase(i16),
}

/// `to_tsvector('simple', text)`.
pub fn to_tsvector(text: &str) -> TsVector {
    vector(text, |_| true)
}

fn vector(text: &str, wanted: impl Fn(&str) -> bool) -> TsVector {
    // PG: to_tsany.c uniqueWORD, which sorts every word of the text. Their places already come in order, so here each
    // is put with its lexeme and only the lexemes are sorted.
    let mut found: HashMap<String, Vec<u16>> = HashMap::new();
    parsetext(text, |lexeme, pos| {
        if !wanted(lexeme) {
            return;
        }
        match found.get_mut(lexeme) {
            Some(positions) => {
                let last = positions[positions.len() - 1];
                if positions.len() < MAXNUMPOS - 1 && last != MAXENTRYPOS - 1 && last != pos {
                    positions.push(pos);
                }
            }
            None => {
                found.insert(lexeme.to_owned(), vec![pos]);
            }
        }
    });
    let mut entries: Vec<Entry> = found.into_iter().map(|(lexeme, positions)| Entry { lexeme, positions }).collect();
    entries.sort_unstable_by(|a, b| a.lexeme.as_bytes().cmp(b.lexeme.as_bytes()));
    TsVector { entries }
}

/// The hub's search query for `text`: sql.ts `tsQuery`, then `to_tsquery('simple', ...)`.
/// `None` when the text has no words, in which case the hub returns no results.
pub fn engine_query(text: &str) -> Option<TsQuery> {
    // sql.ts: text.toLowerCase().match(/[\p{L}\p{N}_]+/gu).slice(0, 16)
    let lower = text.to_lowercase();
    let mut terms: Vec<&str> = Vec::new();
    let mut start = None;
    for (i, c) in lower.char_indices() {
        if js_word_char(c) {
            start.get_or_insert(i);
        } else if let Some(s) = start.take() {
            terms.push(&lower[s..i]);
        }
    }
    if let Some(s) = start {
        terms.push(&lower[s..]);
    }
    terms.truncate(16);
    if terms.is_empty() {
        return None;
    }
    // The query string is `t1:* | t2:* | ...`, each term only letters, digits and '_'.
    // For it the tsquery reader (tsquery.c gettoken_query_standard) yields each term as a
    // prefix operand, and makepol joins them left to right with OR.
    let mut items = Vec::new();
    for (i, term) in terms.iter().enumerate() {
        pushval_morph(term, true, &mut items);
        if i > 0 {
            items.push(Item::Op(Op::Or));
        }
    }
    // PG: tsquery.c parse_tsquery, cleanup_tsquery_stopwords
    if items.contains(&Item::Stop) {
        items = clean_stopwords(items);
    }
    Some(TsQuery { items })
}

impl TsVector {
    /// `to_tsvector('simple', text)` with only the lexemes that begin with one of the query's words, which are all that
    /// `matches` reads of it, and `rank` where it matches.
    pub fn asked(text: &str, q: &TsQuery) -> TsVector {
        let words = q.words();
        vector(text, |lexeme| words.iter().any(|word| lexeme.starts_with(word)))
    }

    /// Each lexeme, in byte order, and how many of its places are kept: all `rank` needs to know of a row when a query
    /// has no phrase.
    pub fn counts(&self) -> impl Iterator<Item = (&str, u32)> {
        self.entries.iter().map(|e| (e.lexeme.as_str(), e.positions.len() as u32))
    }
}

impl TsQuery {
    /// The query's words, each a prefix, once each and in the order `rank` adds them up.
    pub fn words(&self) -> Vec<&str> {
        operands(&self.items).into_iter().map(|(word, _)| word).collect()
    }

    pub fn has_phrase(&self) -> bool {
        self.items.iter().any(|it| matches!(it, Item::Op(Op::Phrase(_))))
    }

    /// Whether `rank` only adds up counts (`more_rank`), then divides by the number of words.
    pub fn ranks_by_count(&self) -> bool {
        !matches!(self.items.last(), Some(Item::Op(Op::And | Op::Phrase(_))))
    }

    /// Whether a row that has lexemes beginning with some of the words, those `has` names, matches: taking each
    /// phrase whose words are all there as found (`phrases`), or none of them.
    pub fn met(&self, has: &dyn Fn(&str) -> bool, phrases: bool) -> bool {
        let mut stack: Vec<bool> = Vec::new();
        for item in &self.items {
            let met = match item {
                Item::Val { lexeme, .. } => has(lexeme),
                Item::Stop => unreachable!("stop words are removed before matching"),
                Item::Op(op) => {
                    let r = stack.pop().expect("right operand");
                    let l = stack.pop().expect("left operand");
                    match op {
                        Op::Or => l || r,
                        Op::And => l && r,
                        Op::Phrase(_) => phrases && l && r,
                    }
                }
            };
            stack.push(met);
        }
        stack.pop().unwrap_or(false)
    }
}

/// `vector @@ query`.
pub fn matches(v: &TsVector, q: &TsQuery) -> bool {
    // PG: tsvector_op.c ts_match_vq, an empty query matches nothing
    !q.items.is_empty() && execute(&q.items, v)
}

/// `ts_rank(vector, query)`: default weights, normalisation 0.
pub fn rank(v: &TsVector, q: &TsQuery) -> f32 {
    // PG: tsrank.c calc_rank
    let Some(root) = q.items.last() else { return 0.0 };
    if v.entries.is_empty() {
        return 0.0;
    }
    let operands = operands(&q.items);
    let res = match root {
        Item::Op(Op::And | Op::Phrase(_)) => rank_and(v, &operands),
        _ => rank_or(v, &operands),
    };
    if res < 0.0 {
        1e-20
    } else {
        res
    }
}

// PG: tsrank.c SortAndUniqItems, by tsCompareString (bytes, then length)
fn operands(items: &[Item]) -> Vec<(&str, bool)> {
    let mut operands: Vec<(&str, bool)> = items
        .iter()
        .filter_map(|it| match it {
            Item::Val { lexeme, prefix } => Some((lexeme.as_str(), *prefix)),
            _ => None,
        })
        .collect();
    operands.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    operands.dedup_by(|a, b| a.0 == b.0);
    operands
}

impl fmt::Display for TsVector {
    /// Postgres's text output, `'a':1 'b':2,3` (tsvector.c tsvectorout).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut out = String::new();
        for (i, e) in self.entries.iter().enumerate() {
            if i > 0 {
                out.push(' ');
            }
            quote(&e.lexeme, &mut out);
            out.push(':');
            for (k, p) in e.positions.iter().enumerate() {
                if k > 0 {
                    out.push(',');
                }
                out.push_str(&p.to_string());
            }
        }
        f.write_str(&out)
    }
}

impl fmt::Display for TsQuery {
    /// Postgres's text output, `'a':* | 'b':* <-> 'c':*` (tsquery.c tsqueryout).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&infix(&self.items))
    }
}

// PG: tsquery.c infix, bottom up: a subtree is bracketed when its operator binds less
// tightly than its parent's, or when it is a phrase on the right of a phrase.
fn infix(items: &[Item]) -> String {
    let priority = |op: Op| match op {
        Op::Or => 1,
        Op::And => 2,
        Op::Phrase(_) => 3,
    };
    let mut stack: Vec<(String, Option<Op>)> = Vec::new();
    for item in items {
        match item {
            Item::Val { lexeme, prefix } => {
                let mut s = String::new();
                quote(lexeme, &mut s);
                if *prefix {
                    s.push_str(":*");
                }
                stack.push((s, None));
            }
            Item::Stop => unreachable!("stop words are removed before output"),
            Item::Op(op) => {
                let (r, rop) = stack.pop().expect("right operand");
                let (l, lop) = stack.pop().expect("left operand");
                let p = priority(*op);
                let is_phrase = matches!(op, Op::Phrase(_));
                let mut s = match lop {
                    Some(lop) if priority(lop) < p => format!("( {l} )"),
                    _ => l,
                };
                match op {
                    Op::Or => s.push_str(" | "),
                    Op::And => s.push_str(" & "),
                    Op::Phrase(1) => s.push_str(" <-> "),
                    Op::Phrase(d) => s.push_str(&format!(" <{d}> ")),
                }
                match rop {
                    Some(rop) if priority(rop) < p || (is_phrase && matches!(rop, Op::Phrase(_))) => {
                        s.push_str("( ");
                        s.push_str(&r);
                        s.push_str(" )");
                    }
                    _ => s.push_str(&r),
                }
                stack.push((s, Some(*op)));
            }
        }
    }
    stack.pop().map(|(s, _)| s).unwrap_or_default()
}

fn quote(lexeme: &str, out: &mut String) {
    out.push('\'');
    for c in lexeme.chars() {
        if c == '\'' || c == '\\' {
            out.push(c);
        }
        out.push(c);
    }
    out.push('\'');
}

// PG: tsquery.c infix

// ---- Parsing text into lexemes -----------------------------------------------------------

// PG: wparser_def.c token types
const ASCIIWORD: u8 = 1;
const WORD_T: u8 = 2;
const NUMWORD: u8 = 3;
const EMAIL: u8 = 4;
const URL_T: u8 = 5;
const HOST: u8 = 6;
const SCIENTIFIC: u8 = 7;
const VERSIONNUMBER: u8 = 8;
const NUMPARTHWORD: u8 = 9;
const PARTHWORD: u8 = 10;
const ASCIIPARTHWORD: u8 = 11;
const SPACE: u8 = 12;
const TAG_T: u8 = 13;
const PROTOCOL: u8 = 14;
const NUMHWORD: u8 = 15;
const ASCIIHWORD: u8 = 16;
const HWORD: u8 = 17;
const URLPATH: u8 = 18;
const FILEPATH: u8 = 19;
const DECIMAL_T: u8 = 20;
const SIGNEDINT: u8 = 21;
const UNSIGNEDINT: u8 = 22;
const XMLENTITY: u8 = 23;

/// Token types the 'simple' configuration maps to its dictionary (pg_ts_config_map).
fn indexed(ty: u8) -> bool {
    !matches!(ty, SPACE | TAG_T | PROTOCOL | XMLENTITY)
}

struct Word {
    lexeme: String,
    pos: u16,
}

/// Each lexeme of the text and its place, in order.
// PG: ts_parse.c parsetext with the 'simple' configuration and dict_simple.c
fn parsetext(text: &str, mut each: impl FnMut(&str, u16)) {
    let mut lexeme = String::new();
    let mut pos: u32 = 0;
    let mut prs = parser::Parser::new(text);
    while let Some((ty, token)) = prs.next_token() {
        // PG: ts_parse.c:382 (17.11), a token of MAXSTRLEN bytes or more is skipped and
        // takes no position. Later 17.x releases skip only tokens longer than MAXSTRLEN.
        if token.len() >= MAXSTRLEN || !indexed(ty) {
            continue;
        }
        // PG: ts_locale.c lowerstr_with_len, towlower on every character
        lexeme.clear();
        if token.is_ascii() {
            lexeme.push_str(token);
            lexeme.make_ascii_lowercase();
        } else {
            lexeme.extend(token.chars().map(libc_tolower));
        }
        pos += 1;
        // PG: ts_parse.c:407, a lexeme too long once lower-cased still used up its position
        if lexeme.is_empty() || lexeme.len() > MAXSTRLEN {
            continue;
        }
        each(&lexeme, limitpos(pos));
    }
}

// ---- Building the query ------------------------------------------------------------------

// PG: to_tsany.c pushval_morph, pushing in postfix order (tsquery.c keeps the reverse)
fn pushval_morph(term: &str, prefix: bool, out: &mut Vec<Item>) {
    let mut words = Vec::new();
    parsetext(term, |lexeme, pos| words.push(Word { lexeme: lexeme.to_owned(), pos }));
    if words.is_empty() {
        out.push(Item::Stop);
        return;
    }
    let (mut pos, mut cntpos, mut count) = (0u16, 0, 0);
    while count < words.len() {
        // Placeholders for positions whose lexeme was dropped, joined by phrase operators.
        if pos > 0 && pos + 1 < words[count].pos {
            while pos + 1 < words[count].pos {
                out.push(Item::Stop);
                if cntpos > 0 {
                    out.push(Item::Op(Op::Phrase(1)));
                }
                cntpos += 1;
                pos += 1;
            }
        }
        pos = words[count].pos;
        // Every lexeme of the simple dictionary is variant 0, so the lexemes sharing a
        // position (only possible once positions reach the cap) are joined with AND.
        let mut cnt = 0;
        while count < words.len() && pos == words[count].pos {
            out.push(Item::Val { lexeme: words[count].lexeme.clone(), prefix });
            if cnt > 0 {
                out.push(Item::Op(Op::And));
            }
            cnt += 1;
            count += 1;
        }
        if cntpos > 0 {
            out.push(Item::Op(Op::Phrase(1)));
        }
        cntpos += 1;
    }
}

// PG: tsquery_cleanup.c clean_stopword_intree, bottom up over the postfix list. A dropped
// word inside a phrase widens the distance of the phrase operator that survives it.
fn clean_stopwords(items: Vec<Item>) -> Vec<Item> {
    struct Sub {
        kept: bool,
        ladd: i16,
        radd: i16,
    }
    let mut out = Vec::new();
    let mut stack: Vec<Sub> = Vec::new();
    for item in items {
        let sub = match item {
            Item::Val { .. } => {
                out.push(item);
                Sub { kept: true, ladd: 0, radd: 0 }
            }
            Item::Stop => Sub { kept: false, ladd: 0, radd: 0 },
            Item::Op(op) => {
                let r = stack.pop().expect("right operand");
                let l = stack.pop().expect("left operand");
                let (is_phrase, nd) = match op {
                    Op::Phrase(d) => (true, d),
                    _ => (false, 0),
                };
                let sum = |a: i16, b: i16, c: i16| a.wrapping_add(b).wrapping_add(c);
                match (l.kept, r.kept) {
                    (false, false) => {
                        let add = if is_phrase { sum(l.ladd, nd, r.ladd) } else { l.ladd.max(r.ladd) };
                        Sub { kept: false, ladd: add, radd: add }
                    }
                    (false, true) if is_phrase => Sub { kept: true, ladd: sum(l.ladd, nd, r.ladd), radd: r.radd },
                    (false, true) => Sub { kept: true, ladd: r.ladd, radd: r.radd },
                    (true, false) if is_phrase => Sub { kept: true, ladd: l.ladd, radd: sum(l.radd, nd, r.radd) },
                    (true, false) => Sub { kept: true, ladd: l.ladd, radd: l.radd },
                    (true, true) if is_phrase => {
                        out.push(Item::Op(Op::Phrase(sum(nd, l.radd, r.ladd))));
                        Sub { kept: true, ladd: l.ladd, radd: r.radd }
                    }
                    (true, true) => {
                        out.push(Item::Op(op));
                        Sub { kept: true, ladd: 0, radd: 0 }
                    }
                }
            }
        };
        stack.push(sub);
    }
    out
}

// ---- Matching ----------------------------------------------------------------------------

impl TsVector {
    /// The entries an operand matches: the exact lexeme, or for a prefix every lexeme that
    /// starts with its bytes (tsvector_op.c checkcondition_str, tsrank.c find_wordentry).
    fn find(&self, lexeme: &str, prefix: bool) -> &[Entry] {
        let key = lexeme.as_bytes();
        let start = self.entries.partition_point(|e| e.lexeme.as_bytes() < key);
        let end = if prefix {
            start + self.entries[start..].iter().take_while(|e| e.lexeme.as_bytes().starts_with(key)).count()
        } else if self.entries.get(start).is_some_and(|e| e.lexeme.as_bytes() == key) {
            start + 1
        } else {
            start
        };
        &self.entries[start..end]
    }
}

/// Positions where a phrase sub-query matches (the end of each match) and its width.
/// Positions are kept as stored WordEntryPos values and read through `WEP_GETPOS`.
struct PhraseMatch {
    pos: Vec<u16>,
    width: i32,
}

/// One evaluated subtree: TS_execute_recurse's answer and, when the query has a phrase
/// operator, TS_phrase_execute's (`None` for TS_NO).
struct Eval {
    found: bool,
    phrase: Option<PhraseMatch>,
}

// PG: tsvector_op.c TS_execute. No NOT or weights occur and every lexeme has positions,
// so there is no TS_MAYBE. Both sides are always evaluated; nothing has side effects.
fn execute(items: &[Item], v: &TsVector) -> bool {
    let need_positions = items.iter().any(|it| matches!(it, Item::Op(Op::Phrase(_))));
    let mut stack: Vec<Eval> = Vec::new();
    for item in items {
        let eval = match item {
            Item::Val { lexeme, prefix } => {
                let found = v.find(lexeme, *prefix);
                let phrase = (need_positions && !found.is_empty()).then(|| {
                    // PG: checkcondition_str, a prefix collects every match's positions
                    let mut pos: Vec<u16> = found.iter().flat_map(|e| e.positions.iter().copied()).collect();
                    if *prefix {
                        pos.sort_by_key(|&p| wep_getpos(p));
                        pos.dedup_by_key(|p| wep_getpos(*p));
                    }
                    PhraseMatch { pos, width: 0 }
                });
                Eval { found: !found.is_empty(), phrase }
            }
            Item::Stop => unreachable!("stop words are removed before matching"),
            Item::Op(op) => {
                let r = stack.pop().expect("right operand");
                let l = stack.pop().expect("left operand");
                let phrase = if need_positions { phrase_execute(*op, l.phrase, r.phrase) } else { None };
                let found = match op {
                    Op::Or => l.found || r.found,
                    Op::And => l.found && r.found,
                    Op::Phrase(_) => phrase.is_some(),
                };
                Eval { found, phrase }
            }
        };
        stack.push(eval);
    }
    stack.pop().is_some_and(|e| e.found)
}

const TSPO_L_ONLY: u8 = 1;
const TSPO_R_ONLY: u8 = 2;
const TSPO_BOTH: u8 = 4;

fn wep_getpos(p: u16) -> i32 {
    (p & 0x3fff) as i32
}

// PG: tsvector_op.c TS_phrase_execute for one operator, given its operands' matches
fn phrase_execute(op: Op, l: Option<PhraseMatch>, r: Option<PhraseMatch>) -> Option<PhraseMatch> {
    let (l, r, emit, loffset, roffset, width) = match op {
        Op::Or => {
            if l.is_none() && r.is_none() {
                return None;
            }
            let none = || PhraseMatch { pos: Vec::new(), width: 0 };
            let (l, r) = (l.unwrap_or_else(none), r.unwrap_or_else(none));
            let width = l.width.max(r.width);
            let (lo, ro) = (width - l.width, width - r.width);
            (l, r, TSPO_BOTH | TSPO_L_ONLY | TSPO_R_ONLY, lo, ro, width)
        }
        Op::And => {
            let (l, r) = (l?, r?);
            let width = l.width.max(r.width);
            let (lo, ro) = (width - l.width, width - r.width);
            (l, r, TSPO_BOTH, lo, ro, width)
        }
        Op::Phrase(d) => {
            let (l, r) = (l?, r?);
            let d = d as i32;
            let (lo, width) = (d + r.width, d + l.width + r.width);
            (l, r, TSPO_BOTH, lo, 0, width)
        }
    };
    let pos = phrase_output(&l, &r, emit, loffset, roffset);
    (!pos.is_empty()).then_some(PhraseMatch { pos, width })
}

// PG: tsvector_op.c TS_phrase_output
fn phrase_output(l: &PhraseMatch, r: &PhraseMatch, emit: u8, loffset: i32, roffset: i32) -> Vec<u16> {
    let (mut li, mut ri) = (0, 0);
    let mut out = Vec::new();
    while li < l.pos.len() || ri < r.pos.len() {
        let lpos = if li < l.pos.len() {
            wep_getpos(l.pos[li]) + loffset
        } else if emit & TSPO_R_ONLY == 0 {
            break;
        } else {
            i32::MAX
        };
        let rpos = if ri < r.pos.len() {
            wep_getpos(r.pos[ri]) + roffset
        } else if emit & TSPO_L_ONLY == 0 {
            break;
        } else {
            i32::MAX
        };
        let mut output = 0;
        if lpos < rpos {
            if emit & TSPO_L_ONLY != 0 {
                output = lpos;
            }
            li += 1;
        } else if lpos == rpos {
            if emit & TSPO_BOTH != 0 {
                output = rpos;
            }
            li += 1;
            ri += 1;
        } else {
            if emit & TSPO_R_ONLY != 0 {
                output = rpos;
            }
            ri += 1;
        }
        if output > 0 {
            // Stored into a uint16 WordEntryPos, as the C does.
            out.push(output as u16);
        }
    }
    out
}

// ---- Ranking -----------------------------------------------------------------------------

/// tsrank.c `weights[]` for D, the weight every lexeme from `to_tsvector` has.
const WEIGHT_D: f32 = 0.1;

// PG: tsrank.c word_distance
fn word_distance(w: i32) -> f32 {
    if w > 100 {
        return 1e-30;
    }
    (1.0 / (1.005 + 0.05 * ((w as f32 as f64) / 1.5 - 2.0).exp())) as f32
}

/// What the words before it add up to, and one more that occurs `times` times.
// PG: tsrank.c calc_rank_or, one entry. Every weight is the same, so the first place is the best one.
pub fn more_rank(res: f32, times: u32) -> f32 {
    let w = WEIGHT_D;
    let mut resj: f32 = 0.0;
    for j in 1..=times as i32 {
        resj += w / (j * j) as f32;
    }
    // float arithmetic, then the double constant: (float)(res + (double)x / 1.64...)
    let x = w + resj - w;
    (res as f64 + x as f64 / 1.64493406685) as f32
}

// PG: tsrank.c calc_rank_or
fn rank_or(v: &TsVector, items: &[(&str, bool)]) -> f32 {
    let mut res: f32 = 0.0;
    for &(lexeme, prefix) in items {
        for entry in v.find(lexeme, prefix) {
            res = more_rank(res, entry.positions.len() as u32);
        }
    }
    if !items.is_empty() {
        res /= items.len() as f32;
    }
    res
}

// PG: tsrank.c calc_rank_and
fn rank_and(v: &TsVector, items: &[(&str, bool)]) -> f32 {
    if items.len() < 2 {
        return rank_or(v, items);
    }
    let w = WEIGHT_D;
    let mut pos: Vec<Option<&[u16]>> = vec![None; items.len()];
    let mut res: f32 = -1.0;
    for (i, &(lexeme, prefix)) in items.iter().enumerate() {
        // Each matching entry replaces pos[i] in turn, so later items see the last one.
        for entry in v.find(lexeme, prefix) {
            pos[i] = Some(&entry.positions);
            for ct in pos[..i].iter().flatten() {
                for &l in &entry.positions {
                    for &p in ct.iter() {
                        let dist = (wep_getpos(l) - wep_getpos(p)).abs();
                        if dist != 0 {
                            let curw = ((w * w * word_distance(dist)) as f64).sqrt() as f32;
                            res =
                                if res < 0.0 { curw } else { (1.0 - (1.0 - res as f64) * (1.0 - curw as f64)) as f32 };
                        }
                    }
                }
            }
        }
    }
    res
}

// ---- Character classes -------------------------------------------------------------------

fn in_ranges(table: &[(u32, u32)], c: u32) -> bool {
    let i = table.partition_point(|&(_, hi)| hi < c);
    i < table.len() && table[i].0 <= c
}

/// musl `iswalpha`.
fn libc_alpha(c: char) -> bool {
    let u = c as u32;
    if u < 0x80 {
        return c.is_ascii_alphabetic();
    }
    if u >= 0x20000 {
        // musl iswalpha.c: everything in planes 2 and 3 up to U+2FFFD, nothing above.
        return u < 0x2fffe;
    }
    in_ranges(&LIBC_EXTRA_ALPHA, u) || (c.is_alphabetic() && !in_ranges(&LIBC_NOT_ALPHA, u))
}

/// musl `iswdigit`: ASCII digits only.
fn libc_digit(c: char) -> bool {
    c.is_ascii_digit()
}

/// musl `iswspace`.
fn libc_space(c: char) -> bool {
    matches!(c as u32, 0x09..=0x0d | 0x20 | 0x85 | 0x2000..=0x2006 | 0x2008..=0x200a | 0x2028 | 0x2029 | 0x205f | 0x3000)
}

/// Postgres `lower(text)` on the reference server: musl `towlower` on each character (PG: formatting.c
/// str_tolower with the libc provider). So `lower('İ')` is `i`, and a final sigma stays `σ`.
pub fn pg_lower(text: &str) -> String {
    text.chars().map(libc_tolower).collect()
}

/// musl `towlower`.
fn libc_tolower(c: char) -> char {
    if c.is_ascii() {
        return c.to_ascii_lowercase();
    }
    if c == '\u{130}' {
        return 'i';
    }
    if in_ranges(&LIBC_NO_LOWER, c as u32) {
        return c;
    }
    let mut lower = c.to_lowercase();
    match (lower.next(), lower.next()) {
        (Some(l), None) => l,
        _ => c,
    }
}

/// wparser_def.c p_isspecial: display width 0 (pg_dsplen) or a listed spacing mark.
fn pg_special(c: char) -> bool {
    let u = c as u32;
    u >= 0xad && (in_ranges(&NONSPACING, u) || (u <= 0xffff && STRANGE_LETTER.binary_search(&(u as u16)).is_ok()))
}

/// A character of sql.ts's `[\p{L}\p{N}_]`.
fn js_word_char(c: char) -> bool {
    if c.is_ascii() {
        return c.is_ascii_alphanumeric() || c == '_';
    }
    c.is_numeric() || (c.is_alphabetic() && !in_ranges(&JS_NOT_WORD, c as u32))
}

// ---- The default parser ------------------------------------------------------------------

mod parser {
    //! PG: wparser_def.c, the default text search parser. The action tables are the C ones
    //! row for row; `Parser::get` is TParserGet.

    use std::sync::LazyLock;

    use super::*;
    use Sp::*;
    use St::*;
    use T::*;

    /// Character tests (the C `p_is*` functions); `Any` is the C NULL that always matches.
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum T {
        Eof,
        Eq(u8),
        Ignore,
        Asclet,
        Alpha,
        Digit,
        Alnum,
        NotAlnum,
        Special,
        Space,
        Xdigit,
        StopHost,
        Host,
        UrlPath,
        UrlChar,
        Any,
    }

    /// The special handler a row calls; `Plain` is the C's NULL.
    #[derive(Clone, Copy)]
    enum Sp {
        Plain,
        Tags,
        Furl,
        Hyphen,
        VerVersion,
    }

    const NEXT: u8 = 0x00;
    const BINGO: u8 = 0x01;
    const POP: u8 = 0x02;
    const PUSH: u8 = 0x04;
    const RERUN: u8 = 0x08;
    const CLEAR: u8 = 0x10;
    const MERGE: u8 = 0x20;
    const CLRALL: u8 = 0x40;

    struct Act {
        test: T,
        flags: u8,
        to: St,
        ty: u8,
        special: Sp,
    }

    const fn a(test: T, flags: u8, to: St, ty: u8, special: Sp) -> Act {
        Act { test, flags, to, ty, special }
    }

    /// TParserPosition.
    #[derive(Clone, Copy)]
    struct Pos {
        posbyte: usize,
        charlen: usize,
        lenbytetoken: usize,
        lenchartoken: usize,
        state: St,
        /// The row of `state`'s table that pushed the position above this one.
        pushed_at: Option<usize>,
    }

    pub(super) struct Parser<'a> {
        s: &'a str,
        /// The C linked list of positions, current one last.
        stack: Vec<Pos>,
        ignore: bool,
        wanthost: bool,
        token: usize,
        lenbytetoken: usize,
        lenchartoken: usize,
        ty: u8,
        /// The row whose p_ishost or p_isURLPath test waits for a sub-parser.
        waiting: Option<usize>,
    }

    /// Where TParserGet stops: with its result, or to have a sub-parser read a token first.
    enum Step<'a> {
        Done(bool),
        Sub(Parser<'a>),
    }

    impl<'a> Parser<'a> {
        pub(super) fn new(s: &'a str) -> Self {
            let base = Pos { posbyte: 0, charlen: 0, lenbytetoken: 0, lenchartoken: 0, state: Base, pushed_at: None };
            Parser {
                s,
                stack: vec![base],
                ignore: false,
                wanthost: false,
                token: 0,
                lenbytetoken: 0,
                lenchartoken: 0,
                ty: 0,
                waiting: None,
            }
        }

        /// prsd_nexttoken: the next token and its type, or `None` at the end.
        pub(super) fn next_token(&mut self) -> Option<(u8, &'a str)> {
            self.plain_token().or_else(|| self.table_token())
        }

        /// The next token, where a look at what follows shows that the table could cut it in one way only: a word, a
        /// number, or what stands between two. Most of a text is that, and the table asks up to 15 questions of each
        /// character. `None` leaves it to the table: a host, a path, a hyphenated word and all the rest.
        ///
        /// Each arm is what the rows of the state named beside it come to.
        pub(super) fn plain_token(&mut self) -> Option<(u8, &'a str)> {
            if self.ignore || self.stack.len() != 1 || !matches!(self.top().state, Base) {
                return None;
            }
            let from = self.top().posbyte;
            let text = &self.s[from..];
            let bytes = text.as_bytes();
            let wide = |at: usize| text[at..].chars().next().expect("a character");
            // What makes a host, a file or a decimal of the word before a dot, or a URL of one before a colon.
            let joins =
                |at: usize| bytes.get(at).is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'/'));
            let first = *bytes.first()?;
            let mut at = 0;
            let ty = if first.is_ascii_digit() {
                // InUnsignedInt
                loop {
                    match bytes.get(at) {
                        Some(b) if b.is_ascii_digit() => at += 1,
                        None => break,
                        Some(b'.') if joins(at + 1) => return None,
                        Some(b'-' | b'_' | b'@' | b'/') => return None,
                        Some(b) if b.is_ascii_alphabetic() => return None,
                        Some(b) if b.is_ascii() => break,
                        Some(_) if libc_alpha(wide(at)) || pg_special(wide(at)) => return None,
                        Some(_) => break,
                    }
                }
                UNSIGNEDINT
            } else if first.is_ascii_alphabetic() || !first.is_ascii() && libc_alpha(wide(0)) {
                // InAsciiWord, and InWord from the first character that is not ASCII
                let mut ty = ASCIIWORD;
                loop {
                    match bytes.get(at) {
                        Some(b) if b.is_ascii_alphabetic() => at += 1,
                        None => break,
                        Some(b'0'..=b'9' | b'-') => return None,
                        Some(b'.' | b':') if ty == ASCIIWORD && joins(at + 1) => return None,
                        Some(b'_' | b'@' | b'/') if ty == ASCIIWORD => return None,
                        Some(b) if b.is_ascii() => break,
                        Some(_) if libc_alpha(wide(at)) || pg_special(wide(at)) => {
                            ty = WORD_T;
                            at += wide(at).len_utf8();
                        }
                        Some(_) => break,
                    }
                }
                ty
            } else {
                // Base, for what may begin something else
                match first {
                    b'<' | b'&' | b'~' | b'/' => return None,
                    b'-' | b'+' if bytes.get(1).is_some_and(u8::is_ascii_digit) => return None,
                    b'.' if matches!(bytes.get(1), Some(b'.' | b'/')) => return None,
                    _ => at += utf8_len(first),
                }
                // InSpace
                loop {
                    match bytes.get(at) {
                        None | Some(b'<' | b'-' | b'+' | b'&' | b'/') => break,
                        Some(b) if b.is_ascii_alphanumeric() => break,
                        Some(b) if b.is_ascii() => at += 1,
                        Some(_) if libc_alpha(wide(at)) => break,
                        Some(_) => at += wide(at).len_utf8(),
                    }
                }
                SPACE
            };
            self.top().posbyte += at;
            Some((ty, &text[..at]))
        }

        /// The same by the table, for any token.
        pub(super) fn table_token(&mut self) -> Option<(u8, &'a str)> {
            if !self.get() {
                return None;
            }
            Some((self.ty, &self.s[self.token..self.token + self.lenbytetoken]))
        }

        fn top(&mut self) -> &mut Pos {
            self.stack.last_mut().expect("parser position")
        }

        /// TParserGet. Where the C recurses into a sub-parser (p_ishost, p_isURLPath) the
        /// sub-parsers wait here on the heap instead: `1a@1a@...` nests one per '@'.
        fn get(&mut self) -> bool {
            let mut subs: Vec<Parser<'a>> = Vec::new();
            let mut finished = None;
            loop {
                let cur = match subs.last_mut() {
                    Some(sub) => sub,
                    None => &mut *self,
                };
                match cur.step(finished.take()) {
                    Step::Sub(sub) => subs.push(sub),
                    Step::Done(bingo) => match subs.pop() {
                        Some(sub) => finished = Some((bingo, sub)),
                        None => return bingo,
                    },
                }
            }
        }

        fn test(&mut self, test: T, ch: Option<char>) -> bool {
            match test {
                Ignore => self.ignore,
                StopHost => std::mem::take(&mut self.wanthost),
                Host | UrlPath => unreachable!("sub-parser tests are run by get"),
                kind => is(kind, ch),
            }
        }

        /// The fresh parser p_ishost and p_isURLPath start at the current character.
        fn sub_parser(&mut self, test: T) -> Parser<'a> {
            let from = self.top().posbyte;
            let mut sub = Parser::new(&self.s[from..]);
            if let Host = test {
                sub.wanthost = true;
            } else {
                let pos = Pos { state: InURLPathFirst, ..sub.stack[0] };
                sub.stack.push(pos);
            }
            sub
        }

        /// The rest of p_ishost and p_isURLPath: a token of the wanted type joins the
        /// current one.
        fn take_sub_token(&mut self, test: T, bingo: bool, sub: &mut Parser<'a>) -> bool {
            let want = if let Host = test { HOST } else { URLPATH };
            if !(bingo && sub.ty == want) {
                return false;
            }
            let charlen = sub.top().charlen;
            let top = self.top();
            top.posbyte += sub.lenbytetoken;
            top.lenbytetoken += sub.lenbytetoken;
            top.lenchartoken += sub.lenchartoken;
            top.charlen = charlen;
            true
        }

        // PG: wparser_def.c SpecialTags, SpecialFURL, SpecialHyphen, SpecialVerVersion
        fn special(&mut self, special: Sp) {
            let token = &self.s.as_bytes()[self.token..];
            let starts = |p: &str| token.len() >= p.len() && token[..p.len()].eq_ignore_ascii_case(p.as_bytes());
            match special {
                Plain => {}
                Tags => match self.top().lenchartoken {
                    8 if starts("</script") => self.ignore = false,
                    7 if starts("</style") => self.ignore = false,
                    7 if starts("<script") => self.ignore = true,
                    6 if starts("<style") => self.ignore = true,
                    _ => {}
                },
                Furl => {
                    self.wanthost = true;
                    let top = self.top();
                    top.posbyte -= top.lenbytetoken;
                }
                Hyphen => {
                    let top = self.top();
                    top.posbyte -= top.lenbytetoken;
                }
                VerVersion => {
                    let top = self.top();
                    top.posbyte -= top.lenbytetoken;
                    top.lenbytetoken = 0;
                    top.lenchartoken = 0;
                }
            }
        }

        // PG: wparser_def.c TParserGet, up to the next sub-parser. `finished` is the
        // sub-parser the waiting test asked for, and whether it found a token.
        fn step(&mut self, finished: Option<(bool, Parser<'a>)>) -> Step<'a> {
            let len = self.s.len();
            // A row and whether its test matched, when coming back to the test loop.
            let mut resume = None;
            match finished {
                None => {
                    if self.top().posbyte >= len {
                        return Step::Done(false);
                    }
                    self.token = self.top().posbyte;
                    self.top().pushed_at = None;
                }
                Some((bingo, mut sub)) => {
                    let i = self.waiting.take().expect("a test waits for the sub-parser");
                    let test = ACTIONS[self.top().state as usize][i].test;
                    resume = Some((i, self.take_sub_token(test, bingo, &mut sub)));
                }
            }
            loop {
                let table = ACTIONS[self.top().state as usize];
                let (mut i, mut matched) = match resume.take() {
                    Some((i, true)) => (i, true),
                    Some((i, false)) => (i + 1, false),
                    None => {
                        // After a POP, pick up at the row after the one that pushed.
                        let from = self.top().pushed_at.take().map_or(0, |k| k + 1);
                        let first = &FIRST[self.top().state as usize];
                        let bytes = self.s.as_bytes();
                        let top = self.top();
                        let row = |at: usize| bytes.get(at).and_then(|b| first.get(*b as usize)).filter(|_| from == 0);
                        while row(top.posbyte).is_some_and(|r| r & STAYS != 0) {
                            top.posbyte += 1;
                            top.lenbytetoken += 1;
                            top.lenchartoken += 1;
                        }
                        top.charlen = bytes.get(top.posbyte).map_or(0, |b| utf8_len(*b));
                        (row(top.posbyte).map_or(from, |r| *r as usize), false)
                    }
                };
                let top = *self.top();
                let ch = if top.charlen == 0 { None } else { self.s[top.posbyte..].chars().next() };
                while !matched {
                    match table[i].test {
                        test @ (Host | UrlPath) => {
                            self.waiting = Some(i);
                            return Step::Sub(self.sub_parser(test));
                        }
                        test if self.test(test, ch) => matched = true,
                        _ => i += 1,
                    }
                }
                let item = &table[i];
                self.special(item.special);
                if item.flags & BINGO != 0 {
                    let top = *self.top();
                    self.lenbytetoken = top.lenbytetoken;
                    self.lenchartoken = top.lenchartoken;
                    self.top().lenbytetoken = 0;
                    self.top().lenchartoken = 0;
                    self.ty = item.ty;
                }
                if item.flags & POP != 0 {
                    self.stack.pop();
                } else if item.flags & PUSH != 0 {
                    self.top().pushed_at = Some(i);
                    let pos = Pos { pushed_at: None, ..*self.top() };
                    self.stack.push(pos);
                } else if item.flags & CLEAR != 0 {
                    let below = self.stack.len() - 2;
                    self.stack.remove(below);
                } else if item.flags & CLRALL != 0 {
                    let top = *self.top();
                    self.stack.clear();
                    self.stack.push(top);
                } else if item.flags & MERGE != 0 {
                    let ptr = self.stack.pop().expect("merged position");
                    let top = self.top();
                    top.posbyte = ptr.posbyte;
                    top.charlen = ptr.charlen;
                    top.lenbytetoken = ptr.lenbytetoken;
                    top.lenchartoken = ptr.lenchartoken;
                }
                if !matches!(item.to, Null) {
                    self.top().state = item.to;
                }
                if item.flags & BINGO != 0 || (self.top().posbyte >= len && item.flags & RERUN == 0) {
                    return Step::Done(item.flags & BINGO != 0);
                }
                if item.flags & (RERUN | POP) != 0 {
                    continue;
                }
                let top = self.top();
                if top.charlen != 0 {
                    top.posbyte += top.charlen;
                    top.lenbytetoken += top.charlen;
                    top.lenchartoken += 1;
                }
            }
        }
    }

    /// Whether a character, `None` at the end, is of the kind a row asks for.
    fn is(kind: T, ch: Option<char>) -> bool {
        let alnum = |c: char| libc_alpha(c) || libc_digit(c);
        match kind {
            Any => true,
            Eof => ch.is_none(),
            Eq(c) => ch == Some(c as char),
            Asclet => ch.is_some_and(|c| c.is_ascii_alphabetic()),
            Alpha => ch.is_some_and(libc_alpha),
            Digit => ch.is_some_and(libc_digit),
            Alnum => ch.is_some_and(alnum),
            NotAlnum => !ch.is_some_and(alnum),
            // At the end the C looks at the terminating NUL, whose display width is 0.
            Special => ch.is_none_or(pg_special),
            Space => ch.is_some_and(libc_space),
            Xdigit => ch.is_some_and(|c| c.is_ascii_hexdigit()),
            UrlChar => ch.is_some_and(|c| {
                matches!(c, '!'..='~') && !matches!(c, '"' | '<' | '>' | '\\' | '^' | '`' | '{' | '|' | '}')
            }),
            Ignore | StopHost | Host | UrlPath => unreachable!("not a question about a character"),
        }
    }

    /// For each state and ASCII character, the first row that may take it: the rows before it, up to 18, ask for other
    /// characters. With `STAYS`, all that row does is go to the next character.
    static FIRST: LazyLock<Vec<[u8; 128]>> = LazyLock::new(|| {
        let first = |state: usize, c: u8| {
            let may = |row: &Act| match row.test {
                Ignore | StopHost | Host | UrlPath => true,
                kind => is(kind, Some(c as char)),
            };
            let at = ACTIONS[state].iter().position(may).expect("a last row that takes anything");
            let row = &ACTIONS[state][at];
            let asked = !matches!(row.test, Ignore | StopHost | Host | UrlPath);
            let same = matches!(row.to, Null) || row.to as usize == state;
            at as u8 | if asked && same && row.flags == NEXT && matches!(row.special, Plain) { STAYS } else { 0 }
        };
        (0..ACTIONS.len()).map(|state| std::array::from_fn(|c| first(state, c as u8))).collect()
    });
    const STAYS: u8 = 0x80;

    fn utf8_len(first: u8) -> usize {
        match first {
            0x00..=0x7f => 1,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            _ => 4,
        }
    }

    // PG: wparser_def.c TParserState
    #[derive(Clone, Copy)]
    enum St {
        Base = 0,
        InNumWord,
        InAsciiWord,
        InWord,
        InUnsignedInt,
        InSignedIntFirst,
        InSignedInt,
        InSpace,
        InUDecimalFirst,
        InUDecimal,
        InDecimalFirst,
        InDecimal,
        InVerVersion,
        InSVerVersion,
        InVersionFirst,
        InVersion,
        InMantissaFirst,
        InMantissaSign,
        InMantissa,
        InXMLEntityFirst,
        InXMLEntity,
        InXMLEntityNumFirst,
        InXMLEntityNum,
        InXMLEntityHexNumFirst,
        InXMLEntityHexNum,
        InXMLEntityEnd,
        InTagFirst,
        InXMLBegin,
        InTagCloseFirst,
        InTagName,
        InTagBeginEnd,
        InTag,
        InTagEscapeK,
        InTagEscapeKK,
        InTagBackSleshed,
        InTagEnd,
        InCommentFirst,
        InCommentLast,
        InComment,
        InCloseCommentFirst,
        InCloseCommentLast,
        InCommentEnd,
        InHostFirstDomain,
        InHostDomainSecond,
        InHostDomain,
        InPortFirst,
        InPort,
        InHostFirstAN,
        InHost,
        InEmail,
        InFileFirst,
        InFileTwiddle,
        InPathFirst,
        InPathFirstFirst,
        InPathSecond,
        InFile,
        InFileNext,
        InURLPathFirst,
        InURLPathStart,
        InURLPath,
        InFURL,
        InProtocolFirst,
        InProtocolSecond,
        InProtocolEnd,
        InHyphenAsciiWordFirst,
        InHyphenAsciiWord,
        InHyphenWordFirst,
        InHyphenWord,
        InHyphenNumWordFirst,
        InHyphenNumWord,
        InHyphenDigitLookahead,
        InParseHyphen,
        InParseHyphenHyphen,
        InHyphenWordPart,
        InHyphenAsciiWordPart,
        InHyphenNumWordPart,
        InHyphenUnsignedInt,
        Null,
    }

    // PG: wparser_def.c Actions[], in TParserState order
    static ACTIONS: [&[Act]; 77] = [
        // TPS_Base
        &[
            a(Eof, NEXT, Null, 0, Plain),
            a(Eq(b'<'), PUSH, InTagFirst, 0, Plain),
            a(Ignore, NEXT, InSpace, 0, Plain),
            a(Asclet, NEXT, InAsciiWord, 0, Plain),
            a(Alpha, NEXT, InWord, 0, Plain),
            a(Digit, NEXT, InUnsignedInt, 0, Plain),
            a(Eq(b'-'), PUSH, InSignedIntFirst, 0, Plain),
            a(Eq(b'+'), PUSH, InSignedIntFirst, 0, Plain),
            a(Eq(b'&'), PUSH, InXMLEntityFirst, 0, Plain),
            a(Eq(b'~'), PUSH, InFileTwiddle, 0, Plain),
            a(Eq(b'/'), PUSH, InFileFirst, 0, Plain),
            a(Eq(b'.'), PUSH, InPathFirstFirst, 0, Plain),
            a(Any, NEXT, InSpace, 0, Plain),
        ],
        // TPS_InNumWord
        &[
            a(Eof, BINGO, Base, NUMWORD, Plain),
            a(Alnum, NEXT, InNumWord, 0, Plain),
            a(Special, NEXT, InNumWord, 0, Plain),
            a(Eq(b'@'), PUSH, InEmail, 0, Plain),
            a(Eq(b'/'), PUSH, InFileFirst, 0, Plain),
            a(Eq(b'.'), PUSH, InFileNext, 0, Plain),
            a(Eq(b'-'), PUSH, InHyphenNumWordFirst, 0, Plain),
            a(Any, BINGO, Base, NUMWORD, Plain),
        ],
        // TPS_InAsciiWord
        &[
            a(Eof, BINGO, Base, ASCIIWORD, Plain),
            a(Asclet, NEXT, Null, 0, Plain),
            a(Eq(b'.'), PUSH, InHostFirstDomain, 0, Plain),
            a(Eq(b'.'), PUSH, InFileNext, 0, Plain),
            a(Eq(b'-'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'-'), PUSH, InHyphenAsciiWordFirst, 0, Plain),
            a(Eq(b'_'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'@'), PUSH, InEmail, 0, Plain),
            a(Eq(b':'), PUSH, InProtocolFirst, 0, Plain),
            a(Eq(b'/'), PUSH, InFileFirst, 0, Plain),
            a(Digit, PUSH, InHost, 0, Plain),
            a(Digit, NEXT, InNumWord, 0, Plain),
            a(Alpha, NEXT, InWord, 0, Plain),
            a(Special, NEXT, InWord, 0, Plain),
            a(Any, BINGO, Base, ASCIIWORD, Plain),
        ],
        // TPS_InWord
        &[
            a(Eof, BINGO, Base, WORD_T, Plain),
            a(Alpha, NEXT, Null, 0, Plain),
            a(Special, NEXT, Null, 0, Plain),
            a(Digit, NEXT, InNumWord, 0, Plain),
            a(Eq(b'-'), PUSH, InHyphenWordFirst, 0, Plain),
            a(Any, BINGO, Base, WORD_T, Plain),
        ],
        // TPS_InUnsignedInt
        &[
            a(Eof, BINGO, Base, UNSIGNEDINT, Plain),
            a(Digit, NEXT, Null, 0, Plain),
            a(Eq(b'.'), PUSH, InHostFirstDomain, 0, Plain),
            a(Eq(b'.'), PUSH, InUDecimalFirst, 0, Plain),
            a(Eq(b'e'), PUSH, InMantissaFirst, 0, Plain),
            a(Eq(b'E'), PUSH, InMantissaFirst, 0, Plain),
            a(Eq(b'-'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'_'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'@'), PUSH, InEmail, 0, Plain),
            a(Asclet, PUSH, InHost, 0, Plain),
            a(Alpha, NEXT, InNumWord, 0, Plain),
            a(Special, NEXT, InNumWord, 0, Plain),
            a(Eq(b'/'), PUSH, InFileFirst, 0, Plain),
            a(Any, BINGO, Base, UNSIGNEDINT, Plain),
        ],
        // TPS_InSignedIntFirst
        &[a(Eof, POP, Null, 0, Plain), a(Digit, NEXT | CLEAR, InSignedInt, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InSignedInt
        &[
            a(Eof, BINGO, Base, SIGNEDINT, Plain),
            a(Digit, NEXT, Null, 0, Plain),
            a(Eq(b'.'), PUSH, InDecimalFirst, 0, Plain),
            a(Eq(b'e'), PUSH, InMantissaFirst, 0, Plain),
            a(Eq(b'E'), PUSH, InMantissaFirst, 0, Plain),
            a(Any, BINGO, Base, SIGNEDINT, Plain),
        ],
        // TPS_InSpace
        &[
            a(Eof, BINGO, Base, SPACE, Plain),
            a(Eq(b'<'), BINGO, Base, SPACE, Plain),
            a(Ignore, NEXT, Null, 0, Plain),
            a(Eq(b'-'), BINGO, Base, SPACE, Plain),
            a(Eq(b'+'), BINGO, Base, SPACE, Plain),
            a(Eq(b'&'), BINGO, Base, SPACE, Plain),
            a(Eq(b'/'), BINGO, Base, SPACE, Plain),
            a(NotAlnum, NEXT, InSpace, 0, Plain),
            a(Any, BINGO, Base, SPACE, Plain),
        ],
        // TPS_InUDecimalFirst
        &[a(Eof, POP, Null, 0, Plain), a(Digit, CLEAR, InUDecimal, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InUDecimal
        &[
            a(Eof, BINGO, Base, DECIMAL_T, Plain),
            a(Digit, NEXT, InUDecimal, 0, Plain),
            a(Eq(b'.'), PUSH, InVersionFirst, 0, Plain),
            a(Eq(b'e'), PUSH, InMantissaFirst, 0, Plain),
            a(Eq(b'E'), PUSH, InMantissaFirst, 0, Plain),
            a(Any, BINGO, Base, DECIMAL_T, Plain),
        ],
        // TPS_InDecimalFirst
        &[a(Eof, POP, Null, 0, Plain), a(Digit, CLEAR, InDecimal, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InDecimal
        &[
            a(Eof, BINGO, Base, DECIMAL_T, Plain),
            a(Digit, NEXT, InDecimal, 0, Plain),
            a(Eq(b'.'), PUSH, InVerVersion, 0, Plain),
            a(Eq(b'e'), PUSH, InMantissaFirst, 0, Plain),
            a(Eq(b'E'), PUSH, InMantissaFirst, 0, Plain),
            a(Any, BINGO, Base, DECIMAL_T, Plain),
        ],
        // TPS_InVerVersion
        &[a(Eof, POP, Null, 0, Plain), a(Digit, RERUN, InSVerVersion, 0, VerVersion), a(Any, POP, Null, 0, Plain)],
        // TPS_InSVerVersion
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Digit, BINGO | CLRALL, InUnsignedInt, SPACE, Plain),
            a(Any, NEXT, Null, 0, Plain),
        ],
        // TPS_InVersionFirst
        &[a(Eof, POP, Null, 0, Plain), a(Digit, CLEAR, InVersion, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InVersion
        &[
            a(Eof, BINGO, Base, VERSIONNUMBER, Plain),
            a(Digit, NEXT, InVersion, 0, Plain),
            a(Eq(b'.'), PUSH, InVersionFirst, 0, Plain),
            a(Any, BINGO, Base, VERSIONNUMBER, Plain),
        ],
        // TPS_InMantissaFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Digit, CLEAR, InMantissa, 0, Plain),
            a(Eq(b'+'), NEXT, InMantissaSign, 0, Plain),
            a(Eq(b'-'), NEXT, InMantissaSign, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InMantissaSign
        &[a(Eof, POP, Null, 0, Plain), a(Digit, CLEAR, InMantissa, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InMantissa
        &[
            a(Eof, BINGO, Base, SCIENTIFIC, Plain),
            a(Digit, NEXT, InMantissa, 0, Plain),
            a(Any, BINGO, Base, SCIENTIFIC, Plain),
        ],
        // TPS_InXMLEntityFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'#'), NEXT, InXMLEntityNumFirst, 0, Plain),
            a(Asclet, NEXT, InXMLEntity, 0, Plain),
            a(Eq(b':'), NEXT, InXMLEntity, 0, Plain),
            a(Eq(b'_'), NEXT, InXMLEntity, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InXMLEntity
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Alnum, NEXT, InXMLEntity, 0, Plain),
            a(Eq(b':'), NEXT, InXMLEntity, 0, Plain),
            a(Eq(b'_'), NEXT, InXMLEntity, 0, Plain),
            a(Eq(b'.'), NEXT, InXMLEntity, 0, Plain),
            a(Eq(b'-'), NEXT, InXMLEntity, 0, Plain),
            a(Eq(b';'), NEXT, InXMLEntityEnd, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InXMLEntityNumFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'x'), NEXT, InXMLEntityHexNumFirst, 0, Plain),
            a(Eq(b'X'), NEXT, InXMLEntityHexNumFirst, 0, Plain),
            a(Digit, NEXT, InXMLEntityNum, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InXMLEntityNum
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Digit, NEXT, InXMLEntityNum, 0, Plain),
            a(Eq(b';'), NEXT, InXMLEntityEnd, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InXMLEntityHexNumFirst
        &[a(Eof, POP, Null, 0, Plain), a(Xdigit, NEXT, InXMLEntityHexNum, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InXMLEntityHexNum
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Xdigit, NEXT, InXMLEntityHexNum, 0, Plain),
            a(Eq(b';'), NEXT, InXMLEntityEnd, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InXMLEntityEnd
        &[a(Any, BINGO | CLEAR, Base, XMLENTITY, Plain)],
        // TPS_InTagFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'/'), PUSH, InTagCloseFirst, 0, Plain),
            a(Eq(b'!'), PUSH, InCommentFirst, 0, Plain),
            a(Eq(b'?'), PUSH, InXMLBegin, 0, Plain),
            a(Asclet, PUSH, InTagName, 0, Plain),
            a(Eq(b':'), PUSH, InTagName, 0, Plain),
            a(Eq(b'_'), PUSH, InTagName, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InXMLBegin
        &[a(Eof, POP, Null, 0, Plain), a(Eq(b'x'), NEXT, InTag, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InTagCloseFirst
        &[a(Eof, POP, Null, 0, Plain), a(Asclet, NEXT, InTagName, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InTagName
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'/'), NEXT, InTagBeginEnd, 0, Plain),
            a(Eq(b'>'), NEXT, InTagEnd, 0, Tags),
            a(Space, NEXT, InTag, 0, Tags),
            a(Alnum, NEXT, Null, 0, Plain),
            a(Eq(b':'), NEXT, Null, 0, Plain),
            a(Eq(b'_'), NEXT, Null, 0, Plain),
            a(Eq(b'.'), NEXT, Null, 0, Plain),
            a(Eq(b'-'), NEXT, Null, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InTagBeginEnd
        &[a(Eof, POP, Null, 0, Plain), a(Eq(b'>'), NEXT, InTagEnd, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InTag
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'>'), NEXT, InTagEnd, 0, Tags),
            a(Eq(b'\''), NEXT, InTagEscapeK, 0, Plain),
            a(Eq(b'"'), NEXT, InTagEscapeKK, 0, Plain),
            a(Asclet, NEXT, Null, 0, Plain),
            a(Digit, NEXT, Null, 0, Plain),
            a(Eq(b'='), NEXT, Null, 0, Plain),
            a(Eq(b'-'), NEXT, Null, 0, Plain),
            a(Eq(b'_'), NEXT, Null, 0, Plain),
            a(Eq(b'#'), NEXT, Null, 0, Plain),
            a(Eq(b'/'), NEXT, Null, 0, Plain),
            a(Eq(b':'), NEXT, Null, 0, Plain),
            a(Eq(b'.'), NEXT, Null, 0, Plain),
            a(Eq(b'&'), NEXT, Null, 0, Plain),
            a(Eq(b'?'), NEXT, Null, 0, Plain),
            a(Eq(b'%'), NEXT, Null, 0, Plain),
            a(Eq(b'~'), NEXT, Null, 0, Plain),
            a(Space, NEXT, Null, 0, Tags),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InTagEscapeK
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'\\'), PUSH, InTagBackSleshed, 0, Plain),
            a(Eq(b'\''), NEXT, InTag, 0, Plain),
            a(Any, NEXT, InTagEscapeK, 0, Plain),
        ],
        // TPS_InTagEscapeKK
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'\\'), PUSH, InTagBackSleshed, 0, Plain),
            a(Eq(b'"'), NEXT, InTag, 0, Plain),
            a(Any, NEXT, InTagEscapeKK, 0, Plain),
        ],
        // TPS_InTagBackSleshed
        &[a(Eof, POP, Null, 0, Plain), a(Any, MERGE, Null, 0, Plain)],
        // TPS_InTagEnd
        &[a(Any, BINGO | CLRALL, Base, TAG_T, Plain)],
        // TPS_InCommentFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'-'), NEXT, InCommentLast, 0, Plain),
            a(Eq(b'D'), NEXT, InTag, 0, Plain),
            a(Eq(b'd'), NEXT, InTag, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InCommentLast
        &[a(Eof, POP, Null, 0, Plain), a(Eq(b'-'), NEXT, InComment, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InComment
        &[a(Eof, POP, Null, 0, Plain), a(Eq(b'-'), NEXT, InCloseCommentFirst, 0, Plain), a(Any, NEXT, Null, 0, Plain)],
        // TPS_InCloseCommentFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'-'), NEXT, InCloseCommentLast, 0, Plain),
            a(Any, NEXT, InComment, 0, Plain),
        ],
        // TPS_InCloseCommentLast
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'-'), NEXT, Null, 0, Plain),
            a(Eq(b'>'), NEXT, InCommentEnd, 0, Plain),
            a(Any, NEXT, InComment, 0, Plain),
        ],
        // TPS_InCommentEnd
        &[a(Any, BINGO | CLRALL, Base, TAG_T, Plain)],
        // TPS_InHostFirstDomain
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Asclet, NEXT, InHostDomainSecond, 0, Plain),
            a(Digit, NEXT, InHost, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InHostDomainSecond
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Asclet, NEXT, InHostDomain, 0, Plain),
            a(Digit, PUSH, InHost, 0, Plain),
            a(Eq(b'-'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'_'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'.'), PUSH, InHostFirstDomain, 0, Plain),
            a(Eq(b'@'), PUSH, InEmail, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InHostDomain
        &[
            a(Eof, BINGO | CLRALL, Base, HOST, Plain),
            a(Asclet, NEXT, InHostDomain, 0, Plain),
            a(Digit, PUSH, InHost, 0, Plain),
            a(Eq(b':'), PUSH, InPortFirst, 0, Plain),
            a(Eq(b'-'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'_'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'.'), PUSH, InHostFirstDomain, 0, Plain),
            a(Eq(b'@'), PUSH, InEmail, 0, Plain),
            a(Digit, POP, Null, 0, Plain),
            a(StopHost, BINGO | CLRALL, InURLPathStart, HOST, Plain),
            a(Eq(b'/'), PUSH, InFURL, 0, Plain),
            a(Any, BINGO | CLRALL, Base, HOST, Plain),
        ],
        // TPS_InPortFirst
        &[a(Eof, POP, Null, 0, Plain), a(Digit, NEXT, InPort, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InPort
        &[
            a(Eof, BINGO | CLRALL, Base, HOST, Plain),
            a(Digit, NEXT, InPort, 0, Plain),
            a(StopHost, BINGO | CLRALL, InURLPathStart, HOST, Plain),
            a(Eq(b'/'), PUSH, InFURL, 0, Plain),
            a(Any, BINGO | CLRALL, Base, HOST, Plain),
        ],
        // TPS_InHostFirstAN
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Digit, NEXT, InHost, 0, Plain),
            a(Asclet, NEXT, InHost, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InHost
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Digit, NEXT, InHost, 0, Plain),
            a(Asclet, NEXT, InHost, 0, Plain),
            a(Eq(b'@'), PUSH, InEmail, 0, Plain),
            a(Eq(b'.'), PUSH, InHostFirstDomain, 0, Plain),
            a(Eq(b'-'), PUSH, InHostFirstAN, 0, Plain),
            a(Eq(b'_'), PUSH, InHostFirstAN, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InEmail
        &[a(StopHost, POP, Null, 0, Plain), a(Host, BINGO | CLRALL, Base, EMAIL, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InFileFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Asclet, NEXT, InFile, 0, Plain),
            a(Digit, NEXT, InFile, 0, Plain),
            a(Eq(b'.'), NEXT, InPathFirst, 0, Plain),
            a(Eq(b'_'), NEXT, InFile, 0, Plain),
            a(Eq(b'~'), PUSH, InFileTwiddle, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InFileTwiddle
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Asclet, NEXT, InFile, 0, Plain),
            a(Digit, NEXT, InFile, 0, Plain),
            a(Eq(b'_'), NEXT, InFile, 0, Plain),
            a(Eq(b'/'), NEXT, InFileFirst, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InPathFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Asclet, NEXT, InFile, 0, Plain),
            a(Digit, NEXT, InFile, 0, Plain),
            a(Eq(b'_'), NEXT, InFile, 0, Plain),
            a(Eq(b'.'), NEXT, InPathSecond, 0, Plain),
            a(Eq(b'/'), NEXT, InFileFirst, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InPathFirstFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Eq(b'.'), NEXT, InPathSecond, 0, Plain),
            a(Eq(b'/'), NEXT, InFileFirst, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InPathSecond
        &[
            a(Eof, BINGO | CLEAR, Base, FILEPATH, Plain),
            a(Eq(b'/'), NEXT | PUSH, InFileFirst, 0, Plain),
            a(Eq(b'/'), BINGO | CLEAR, Base, FILEPATH, Plain),
            a(Space, BINGO | CLEAR, Base, FILEPATH, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InFile
        &[
            a(Eof, BINGO, Base, FILEPATH, Plain),
            a(Asclet, NEXT, InFile, 0, Plain),
            a(Digit, NEXT, InFile, 0, Plain),
            a(Eq(b'.'), PUSH, InFileNext, 0, Plain),
            a(Eq(b'_'), NEXT, InFile, 0, Plain),
            a(Eq(b'-'), NEXT, InFile, 0, Plain),
            a(Eq(b'/'), PUSH, InFileFirst, 0, Plain),
            a(Any, BINGO, Base, FILEPATH, Plain),
        ],
        // TPS_InFileNext
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Asclet, CLEAR, InFile, 0, Plain),
            a(Digit, CLEAR, InFile, 0, Plain),
            a(Eq(b'_'), CLEAR, InFile, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InURLPathFirst
        &[a(Eof, POP, Null, 0, Plain), a(UrlChar, NEXT, InURLPath, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InURLPathStart
        &[a(Any, NEXT, InURLPath, 0, Plain)],
        // TPS_InURLPath
        &[
            a(Eof, BINGO, Base, URLPATH, Plain),
            a(UrlChar, NEXT, InURLPath, 0, Plain),
            a(Any, BINGO, Base, URLPATH, Plain),
        ],
        // TPS_InFURL
        &[a(Eof, POP, Null, 0, Plain), a(UrlPath, BINGO | CLRALL, Base, URL_T, Furl), a(Any, POP, Null, 0, Plain)],
        // TPS_InProtocolFirst
        &[a(Eof, POP, Null, 0, Plain), a(Eq(b'/'), NEXT, InProtocolSecond, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InProtocolSecond
        &[a(Eof, POP, Null, 0, Plain), a(Eq(b'/'), NEXT, InProtocolEnd, 0, Plain), a(Any, POP, Null, 0, Plain)],
        // TPS_InProtocolEnd
        &[a(Any, BINGO | CLRALL, Base, PROTOCOL, Plain)],
        // TPS_InHyphenAsciiWordFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Asclet, NEXT, InHyphenAsciiWord, 0, Plain),
            a(Alpha, NEXT, InHyphenWord, 0, Plain),
            a(Digit, NEXT, InHyphenDigitLookahead, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InHyphenAsciiWord
        &[
            a(Eof, BINGO | CLRALL, InParseHyphen, ASCIIHWORD, Hyphen),
            a(Asclet, NEXT, InHyphenAsciiWord, 0, Plain),
            a(Alpha, NEXT, InHyphenWord, 0, Plain),
            a(Special, NEXT, InHyphenWord, 0, Plain),
            a(Digit, NEXT, InHyphenNumWord, 0, Plain),
            a(Eq(b'-'), PUSH, InHyphenAsciiWordFirst, 0, Plain),
            a(Any, BINGO | CLRALL, InParseHyphen, ASCIIHWORD, Hyphen),
        ],
        // TPS_InHyphenWordFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Alpha, NEXT, InHyphenWord, 0, Plain),
            a(Digit, NEXT, InHyphenDigitLookahead, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InHyphenWord
        &[
            a(Eof, BINGO | CLRALL, InParseHyphen, HWORD, Hyphen),
            a(Alpha, NEXT, InHyphenWord, 0, Plain),
            a(Special, NEXT, InHyphenWord, 0, Plain),
            a(Digit, NEXT, InHyphenNumWord, 0, Plain),
            a(Eq(b'-'), PUSH, InHyphenWordFirst, 0, Plain),
            a(Any, BINGO | CLRALL, InParseHyphen, HWORD, Hyphen),
        ],
        // TPS_InHyphenNumWordFirst
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Alpha, NEXT, InHyphenNumWord, 0, Plain),
            a(Digit, NEXT, InHyphenDigitLookahead, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InHyphenNumWord
        &[
            a(Eof, BINGO | CLRALL, InParseHyphen, NUMHWORD, Hyphen),
            a(Alnum, NEXT, InHyphenNumWord, 0, Plain),
            a(Special, NEXT, InHyphenNumWord, 0, Plain),
            a(Eq(b'-'), PUSH, InHyphenNumWordFirst, 0, Plain),
            a(Any, BINGO | CLRALL, InParseHyphen, NUMHWORD, Hyphen),
        ],
        // TPS_InHyphenDigitLookahead
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Digit, NEXT, InHyphenDigitLookahead, 0, Plain),
            a(Alpha, NEXT, InHyphenNumWord, 0, Plain),
            a(Special, NEXT, InHyphenNumWord, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InParseHyphen
        &[
            a(Eof, RERUN, Base, 0, Plain),
            a(Asclet, NEXT, InHyphenAsciiWordPart, 0, Plain),
            a(Alpha, NEXT, InHyphenWordPart, 0, Plain),
            a(Digit, PUSH, InHyphenUnsignedInt, 0, Plain),
            a(Eq(b'-'), PUSH, InParseHyphenHyphen, 0, Plain),
            a(Any, RERUN, Base, 0, Plain),
        ],
        // TPS_InParseHyphenHyphen
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Alnum, BINGO | CLEAR, InParseHyphen, SPACE, Plain),
            a(Special, BINGO | CLEAR, InParseHyphen, SPACE, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
        // TPS_InHyphenWordPart
        &[
            a(Eof, BINGO, Base, PARTHWORD, Plain),
            a(Alpha, NEXT, InHyphenWordPart, 0, Plain),
            a(Special, NEXT, InHyphenWordPart, 0, Plain),
            a(Digit, NEXT, InHyphenNumWordPart, 0, Plain),
            a(Any, BINGO, InParseHyphen, PARTHWORD, Plain),
        ],
        // TPS_InHyphenAsciiWordPart
        &[
            a(Eof, BINGO, Base, ASCIIPARTHWORD, Plain),
            a(Asclet, NEXT, InHyphenAsciiWordPart, 0, Plain),
            a(Alpha, NEXT, InHyphenWordPart, 0, Plain),
            a(Special, NEXT, InHyphenWordPart, 0, Plain),
            a(Digit, NEXT, InHyphenNumWordPart, 0, Plain),
            a(Any, BINGO, InParseHyphen, ASCIIPARTHWORD, Plain),
        ],
        // TPS_InHyphenNumWordPart
        &[
            a(Eof, BINGO, Base, NUMPARTHWORD, Plain),
            a(Alnum, NEXT, InHyphenNumWordPart, 0, Plain),
            a(Special, NEXT, InHyphenNumWordPart, 0, Plain),
            a(Any, BINGO, InParseHyphen, NUMPARTHWORD, Plain),
        ],
        // TPS_InHyphenUnsignedInt
        &[
            a(Eof, POP, Null, 0, Plain),
            a(Digit, NEXT, Null, 0, Plain),
            a(Alpha, CLEAR, InHyphenNumWordPart, 0, Plain),
            a(Special, CLEAR, InHyphenNumWordPart, 0, Plain),
            a(Any, POP, Null, 0, Plain),
        ],
    ];
}

// ---- Character tables -------------------------------------------------------------------
// Derived for Unicode 17 (see the module doc); the test unicode_version pins it.

/// Below U+20000: letters by Rust's `is_alphabetic` that musl's `iswalpha` rejects.
#[rustfmt::skip]
static LIBC_NOT_ALPHA: [(u32, u32); 124] = [
    (0x0363, 0x036F), (0x0870, 0x0887), (0x0889, 0x088F), (0x0897, 0x0897), (0x08B5, 0x08B5), (0x08BE, 0x08C9),
    (0x0C04, 0x0C04), (0x0C5C, 0x0C5D), (0x0CDC, 0x0CDD), (0x0CF3, 0x0CF3), (0x0D04, 0x0D04), (0x0D81, 0x0D81),
    (0x0E2F, 0x0E2F), (0x0E46, 0x0E46), (0x0F82, 0x0F83), (0x170D, 0x170D), (0x171F, 0x171F), (0x1ABF, 0x1AC0),
    (0x1ACC, 0x1ACE), (0x1B4C, 0x1B4C), (0x1C89, 0x1C8A), (0x1DD3, 0x1DE6), (0x2C2F, 0x2C2F), (0x2C5F, 0x2C5F),
    (0x31BB, 0x31BF), (0x4DB6, 0x4DBF), (0x9FF0, 0x9FFF), (0xA7C0, 0xA7C1), (0xA7C7, 0xA7DC), (0xA7F1, 0xA7F6),
    (0xAB68, 0xAB69), (0x10570, 0x1057A), (0x1057C, 0x1058A), (0x1058C, 0x10592), (0x10594, 0x10595), (0x10597, 0x105A1),
    (0x105A3, 0x105B1), (0x105B3, 0x105B9), (0x105BB, 0x105BC), (0x105C0, 0x105F3), (0x10780, 0x10785), (0x10787, 0x107B0),
    (0x107B2, 0x107BA), (0x10940, 0x10959), (0x10D4A, 0x10D65), (0x10D69, 0x10D69), (0x10D6F, 0x10D85), (0x10E80, 0x10EA9),
    (0x10EAB, 0x10EAC), (0x10EB0, 0x10EB1), (0x10EC2, 0x10EC7), (0x10EFA, 0x10EFC), (0x10F70, 0x10F81), (0x10FB0, 0x10FC4),
    (0x11071, 0x11075), (0x11080, 0x11081), (0x110C2, 0x110C2), (0x11147, 0x11147), (0x111CE, 0x111CF), (0x1123F, 0x11241),
    (0x11380, 0x11389), (0x1138B, 0x1138B), (0x1138E, 0x1138E), (0x11390, 0x113B5), (0x113B7, 0x113C0), (0x113C2, 0x113C2),
    (0x113C5, 0x113C5), (0x113C7, 0x113CA), (0x113CC, 0x113CD), (0x113D1, 0x113D1), (0x113D3, 0x113D3), (0x11460, 0x11461),
    (0x11740, 0x11746), (0x11900, 0x11906), (0x11909, 0x11909), (0x1190C, 0x11913), (0x11915, 0x11916), (0x11918, 0x11935),
    (0x11937, 0x11938), (0x1193B, 0x1193C), (0x1193F, 0x11942), (0x11AB0, 0x11ABF), (0x11B60, 0x11B67), (0x11BC0, 0x11BE0),
    (0x11DB0, 0x11DDB), (0x11F00, 0x11F10), (0x11F12, 0x11F3A), (0x11F3E, 0x11F40), (0x11FB0, 0x11FB0), (0x12F90, 0x12FF0),
    (0x1342F, 0x1342F), (0x13441, 0x13446), (0x13460, 0x143FA), (0x16100, 0x1612E), (0x16A70, 0x16ABE), (0x16D40, 0x16D6C),
    (0x16EA0, 0x16EB8), (0x16EBB, 0x16ED3), (0x16FF0, 0x16FF6), (0x187F8, 0x187FF), (0x18AF3, 0x18CD5), (0x18CFF, 0x18D1E),
    (0x18D80, 0x18DF2), (0x1AFF0, 0x1AFF3), (0x1AFF5, 0x1AFFB), (0x1AFFD, 0x1AFFE), (0x1B11F, 0x1B122), (0x1B132, 0x1B132),
    (0x1B155, 0x1B155), (0x1DF00, 0x1DF1E), (0x1DF25, 0x1DF2A), (0x1E030, 0x1E06D), (0x1E08F, 0x1E08F), (0x1E290, 0x1E2AD),
    (0x1E4D0, 0x1E4EB), (0x1E5D0, 0x1E5ED), (0x1E5F0, 0x1E5F0), (0x1E6C0, 0x1E6DE), (0x1E6E0, 0x1E6F5), (0x1E6FE, 0x1E6FF),
    (0x1E7E0, 0x1E7E6), (0x1E7E8, 0x1E7EB), (0x1E7ED, 0x1E7EE), (0x1E7F0, 0x1E7FE),
];
/// Below U+20000: not alphabetic to Rust but letters to musl's `iswalpha` (decimal digits).
#[rustfmt::skip]
static LIBC_EXTRA_ALPHA: [(u32, u32); 58] = [
    (0x0660, 0x0669), (0x06F0, 0x06F9), (0x07C0, 0x07C9), (0x0966, 0x096F), (0x09E6, 0x09EF), (0x0A66, 0x0A6F),
    (0x0AE6, 0x0AEF), (0x0B66, 0x0B6F), (0x0BE6, 0x0BEF), (0x0C66, 0x0C6F), (0x0CE6, 0x0CEF), (0x0D66, 0x0D6F),
    (0x0DE6, 0x0DEF), (0x0E50, 0x0E59), (0x0ED0, 0x0ED9), (0x0F20, 0x0F29), (0x1040, 0x1049), (0x1090, 0x1099),
    (0x17E0, 0x17E9), (0x1810, 0x1819), (0x1946, 0x194F), (0x19D0, 0x19D9), (0x1A80, 0x1A89), (0x1A90, 0x1A99),
    (0x1B50, 0x1B59), (0x1BB0, 0x1BB9), (0x1C40, 0x1C49), (0x1C50, 0x1C59), (0xA620, 0xA629), (0xA8D0, 0xA8D9),
    (0xA900, 0xA909), (0xA9D0, 0xA9D9), (0xA9F0, 0xA9F9), (0xAA50, 0xAA59), (0xABF0, 0xABF9), (0xFF10, 0xFF19),
    (0x104A0, 0x104A9), (0x10D30, 0x10D39), (0x11066, 0x1106F), (0x110F0, 0x110F9), (0x11136, 0x1113F), (0x111D0, 0x111D9),
    (0x112F0, 0x112F9), (0x11450, 0x11459), (0x114D0, 0x114D9), (0x11650, 0x11659), (0x116C0, 0x116C9), (0x11730, 0x11739),
    (0x118E0, 0x118E9), (0x11C50, 0x11C59), (0x11D50, 0x11D59), (0x11DA0, 0x11DA9), (0x16A60, 0x16A69), (0x16B50, 0x16B59),
    (0x1D7CE, 0x1D7FF), (0x1E140, 0x1E149), (0x1E2F0, 0x1E2F9), (0x1E950, 0x1E959),
];
/// Upper-case letters that musl's `towlower` leaves alone.
#[rustfmt::skip]
static LIBC_NO_LOWER: [(u32, u32); 22] = [
    (0x1C89, 0x1C89), (0x24B6, 0x24CF), (0x2C2F, 0x2C2F), (0xA7C0, 0xA7C0), (0xA7C7, 0xA7C7), (0xA7C9, 0xA7C9),
    (0xA7CB, 0xA7CC), (0xA7CE, 0xA7CE), (0xA7D0, 0xA7D0), (0xA7D2, 0xA7D2), (0xA7D4, 0xA7D4), (0xA7D6, 0xA7D6),
    (0xA7D8, 0xA7D8), (0xA7DA, 0xA7DA), (0xA7DC, 0xA7DC), (0xA7F5, 0xA7F5), (0x10570, 0x1057A), (0x1057C, 0x1058A),
    (0x1058C, 0x10592), (0x10594, 0x10595), (0x10D50, 0x10D65), (0x16EA0, 0x16EB8),
];
/// Alphabetic to Rust but outside JavaScript's `[\p{L}\p{N}_]`.
#[rustfmt::skip]
static JS_NOT_WORD: [(u32, u32); 255] = [
    (0x0345, 0x0345), (0x0363, 0x036F), (0x05B0, 0x05BD), (0x05BF, 0x05BF), (0x05C1, 0x05C2), (0x05C4, 0x05C5),
    (0x05C7, 0x05C7), (0x0610, 0x061A), (0x064B, 0x0657), (0x0659, 0x065F), (0x0670, 0x0670), (0x06D6, 0x06DC),
    (0x06E1, 0x06E4), (0x06E7, 0x06E8), (0x06ED, 0x06ED), (0x0711, 0x0711), (0x0730, 0x073F), (0x07A6, 0x07B0),
    (0x0816, 0x0817), (0x081B, 0x0823), (0x0825, 0x0827), (0x0829, 0x082C), (0x0897, 0x0897), (0x08D4, 0x08DF),
    (0x08E3, 0x08E9), (0x08F0, 0x0903), (0x093A, 0x093B), (0x093E, 0x094C), (0x094E, 0x094F), (0x0955, 0x0957),
    (0x0962, 0x0963), (0x0981, 0x0983), (0x09BE, 0x09C4), (0x09C7, 0x09C8), (0x09CB, 0x09CC), (0x09D7, 0x09D7),
    (0x09E2, 0x09E3), (0x0A01, 0x0A03), (0x0A3E, 0x0A42), (0x0A47, 0x0A48), (0x0A4B, 0x0A4C), (0x0A51, 0x0A51),
    (0x0A70, 0x0A71), (0x0A75, 0x0A75), (0x0A81, 0x0A83), (0x0ABE, 0x0AC5), (0x0AC7, 0x0AC9), (0x0ACB, 0x0ACC),
    (0x0AE2, 0x0AE3), (0x0AFA, 0x0AFC), (0x0B01, 0x0B03), (0x0B3E, 0x0B44), (0x0B47, 0x0B48), (0x0B4B, 0x0B4C),
    (0x0B56, 0x0B57), (0x0B62, 0x0B63), (0x0B82, 0x0B82), (0x0BBE, 0x0BC2), (0x0BC6, 0x0BC8), (0x0BCA, 0x0BCC),
    (0x0BD7, 0x0BD7), (0x0C00, 0x0C04), (0x0C3E, 0x0C44), (0x0C46, 0x0C48), (0x0C4A, 0x0C4C), (0x0C55, 0x0C56),
    (0x0C62, 0x0C63), (0x0C81, 0x0C83), (0x0CBE, 0x0CC4), (0x0CC6, 0x0CC8), (0x0CCA, 0x0CCC), (0x0CD5, 0x0CD6),
    (0x0CE2, 0x0CE3), (0x0CF3, 0x0CF3), (0x0D00, 0x0D03), (0x0D3E, 0x0D44), (0x0D46, 0x0D48), (0x0D4A, 0x0D4C),
    (0x0D57, 0x0D57), (0x0D62, 0x0D63), (0x0D81, 0x0D83), (0x0DCF, 0x0DD4), (0x0DD6, 0x0DD6), (0x0DD8, 0x0DDF),
    (0x0DF2, 0x0DF3), (0x0E31, 0x0E31), (0x0E34, 0x0E3A), (0x0E4D, 0x0E4D), (0x0EB1, 0x0EB1), (0x0EB4, 0x0EB9),
    (0x0EBB, 0x0EBC), (0x0ECD, 0x0ECD), (0x0F71, 0x0F83), (0x0F8D, 0x0F97), (0x0F99, 0x0FBC), (0x102B, 0x1036),
    (0x1038, 0x1038), (0x103B, 0x103E), (0x1056, 0x1059), (0x105E, 0x1060), (0x1062, 0x1064), (0x1067, 0x106D),
    (0x1071, 0x1074), (0x1082, 0x108D), (0x108F, 0x108F), (0x109A, 0x109D), (0x1712, 0x1713), (0x1732, 0x1733),
    (0x1752, 0x1753), (0x1772, 0x1773), (0x17B6, 0x17C8), (0x1885, 0x1886), (0x18A9, 0x18A9), (0x1920, 0x192B),
    (0x1930, 0x1938), (0x1A17, 0x1A1B), (0x1A55, 0x1A5E), (0x1A61, 0x1A74), (0x1ABF, 0x1AC0), (0x1ACC, 0x1ACE),
    (0x1B00, 0x1B04), (0x1B35, 0x1B43), (0x1B80, 0x1B82), (0x1BA1, 0x1BA9), (0x1BAC, 0x1BAD), (0x1BE7, 0x1BF1),
    (0x1C24, 0x1C36), (0x1DD3, 0x1DF4), (0x24B6, 0x24E9), (0x2DE0, 0x2DFF), (0xA674, 0xA67B), (0xA69E, 0xA69F),
    (0xA802, 0xA802), (0xA80B, 0xA80B), (0xA823, 0xA827), (0xA880, 0xA881), (0xA8B4, 0xA8C3), (0xA8C5, 0xA8C5),
    (0xA8FF, 0xA8FF), (0xA926, 0xA92A), (0xA947, 0xA952), (0xA980, 0xA983), (0xA9B4, 0xA9BF), (0xA9E5, 0xA9E5),
    (0xAA29, 0xAA36), (0xAA43, 0xAA43), (0xAA4C, 0xAA4D), (0xAA7B, 0xAA7D), (0xAAB0, 0xAAB0), (0xAAB2, 0xAAB4),
    (0xAAB7, 0xAAB8), (0xAABE, 0xAABE), (0xAAEB, 0xAAEF), (0xAAF5, 0xAAF5), (0xABE3, 0xABEA), (0xFB1E, 0xFB1E),
    (0x10376, 0x1037A), (0x10A01, 0x10A03), (0x10A05, 0x10A06), (0x10A0C, 0x10A0F), (0x10D24, 0x10D27), (0x10D69, 0x10D69),
    (0x10EAB, 0x10EAC), (0x10EFA, 0x10EFC), (0x11000, 0x11002), (0x11038, 0x11045), (0x11073, 0x11074), (0x11080, 0x11082),
    (0x110B0, 0x110B8), (0x110C2, 0x110C2), (0x11100, 0x11102), (0x11127, 0x11132), (0x11145, 0x11146), (0x11180, 0x11182),
    (0x111B3, 0x111BF), (0x111CE, 0x111CF), (0x1122C, 0x11234), (0x11237, 0x11237), (0x1123E, 0x1123E), (0x11241, 0x11241),
    (0x112DF, 0x112E8), (0x11300, 0x11303), (0x1133E, 0x11344), (0x11347, 0x11348), (0x1134B, 0x1134C), (0x11357, 0x11357),
    (0x11362, 0x11363), (0x113B8, 0x113C0), (0x113C2, 0x113C2), (0x113C5, 0x113C5), (0x113C7, 0x113CA), (0x113CC, 0x113CD),
    (0x11435, 0x11441), (0x11443, 0x11445), (0x114B0, 0x114C1), (0x115AF, 0x115B5), (0x115B8, 0x115BE), (0x115DC, 0x115DD),
    (0x11630, 0x1163E), (0x11640, 0x11640), (0x116AB, 0x116B5), (0x1171D, 0x1172A), (0x1182C, 0x11838), (0x11930, 0x11935),
    (0x11937, 0x11938), (0x1193B, 0x1193C), (0x11940, 0x11940), (0x11942, 0x11942), (0x119D1, 0x119D7), (0x119DA, 0x119DF),
    (0x119E4, 0x119E4), (0x11A01, 0x11A0A), (0x11A35, 0x11A39), (0x11A3B, 0x11A3E), (0x11A51, 0x11A5B), (0x11A8A, 0x11A97),
    (0x11B60, 0x11B67), (0x11C2F, 0x11C36), (0x11C38, 0x11C3E), (0x11C92, 0x11CA7), (0x11CA9, 0x11CB6), (0x11D31, 0x11D36),
    (0x11D3A, 0x11D3A), (0x11D3C, 0x11D3D), (0x11D3F, 0x11D41), (0x11D43, 0x11D43), (0x11D47, 0x11D47), (0x11D8A, 0x11D8E),
    (0x11D90, 0x11D91), (0x11D93, 0x11D96), (0x11EF3, 0x11EF6), (0x11F00, 0x11F01), (0x11F03, 0x11F03), (0x11F34, 0x11F3A),
    (0x11F3E, 0x11F40), (0x1611E, 0x1612E), (0x16F4F, 0x16F4F), (0x16F51, 0x16F87), (0x16F8F, 0x16F92), (0x16FF0, 0x16FF1),
    (0x1BC9E, 0x1BC9E), (0x1E000, 0x1E006), (0x1E008, 0x1E018), (0x1E01B, 0x1E021), (0x1E023, 0x1E024), (0x1E026, 0x1E02A),
    (0x1E08F, 0x1E08F), (0x1E6E3, 0x1E6E3), (0x1E6E6, 0x1E6E6), (0x1E6EE, 0x1E6EF), (0x1E6F5, 0x1E6F5), (0x1E947, 0x1E947),
    (0x1F130, 0x1F149), (0x1F150, 0x1F169), (0x1F170, 0x1F189),
];
/// PG: unicode_nonspacing_table.h (characters of display width zero).
#[rustfmt::skip]
static NONSPACING: [(u32, u32); 322] = [
    (0x00AD, 0x00AD), (0x0300, 0x036F), (0x0483, 0x0489), (0x0591, 0x05BD), (0x05BF, 0x05BF), (0x05C1, 0x05C2),
    (0x05C4, 0x05C5), (0x05C7, 0x05C7), (0x0600, 0x0605), (0x0610, 0x061A), (0x061C, 0x061C), (0x064B, 0x065F),
    (0x0670, 0x0670), (0x06D6, 0x06DD), (0x06DF, 0x06E4), (0x06E7, 0x06E8), (0x06EA, 0x06ED), (0x070F, 0x070F),
    (0x0711, 0x0711), (0x0730, 0x074A), (0x07A6, 0x07B0), (0x07EB, 0x07F3), (0x07FD, 0x07FD), (0x0816, 0x0819),
    (0x081B, 0x0823), (0x0825, 0x0827), (0x0829, 0x082D), (0x0859, 0x085B), (0x0890, 0x089F), (0x08CA, 0x0902),
    (0x093A, 0x093A), (0x093C, 0x093C), (0x0941, 0x0948), (0x094D, 0x094D), (0x0951, 0x0957), (0x0962, 0x0963),
    (0x0981, 0x0981), (0x09BC, 0x09BC), (0x09C1, 0x09C4), (0x09CD, 0x09CD), (0x09E2, 0x09E3), (0x09FE, 0x0A02),
    (0x0A3C, 0x0A3C), (0x0A41, 0x0A51), (0x0A70, 0x0A71), (0x0A75, 0x0A75), (0x0A81, 0x0A82), (0x0ABC, 0x0ABC),
    (0x0AC1, 0x0AC8), (0x0ACD, 0x0ACD), (0x0AE2, 0x0AE3), (0x0AFA, 0x0B01), (0x0B3C, 0x0B3C), (0x0B3F, 0x0B3F),
    (0x0B41, 0x0B44), (0x0B4D, 0x0B56), (0x0B62, 0x0B63), (0x0B82, 0x0B82), (0x0BC0, 0x0BC0), (0x0BCD, 0x0BCD),
    (0x0C00, 0x0C00), (0x0C04, 0x0C04), (0x0C3C, 0x0C3C), (0x0C3E, 0x0C40), (0x0C46, 0x0C56), (0x0C62, 0x0C63),
    (0x0C81, 0x0C81), (0x0CBC, 0x0CBC), (0x0CBF, 0x0CBF), (0x0CC6, 0x0CC6), (0x0CCC, 0x0CCD), (0x0CE2, 0x0CE3),
    (0x0D00, 0x0D01), (0x0D3B, 0x0D3C), (0x0D41, 0x0D44), (0x0D4D, 0x0D4D), (0x0D62, 0x0D63), (0x0D81, 0x0D81),
    (0x0DCA, 0x0DCA), (0x0DD2, 0x0DD6), (0x0E31, 0x0E31), (0x0E34, 0x0E3A), (0x0E47, 0x0E4E), (0x0EB1, 0x0EB1),
    (0x0EB4, 0x0EBC), (0x0EC8, 0x0ECE), (0x0F18, 0x0F19), (0x0F35, 0x0F35), (0x0F37, 0x0F37), (0x0F39, 0x0F39),
    (0x0F71, 0x0F7E), (0x0F80, 0x0F84), (0x0F86, 0x0F87), (0x0F8D, 0x0FBC), (0x0FC6, 0x0FC6), (0x102D, 0x1030),
    (0x1032, 0x1037), (0x1039, 0x103A), (0x103D, 0x103E), (0x1058, 0x1059), (0x105E, 0x1060), (0x1071, 0x1074),
    (0x1082, 0x1082), (0x1085, 0x1086), (0x108D, 0x108D), (0x109D, 0x109D), (0x135D, 0x135F), (0x1712, 0x1714),
    (0x1732, 0x1733), (0x1752, 0x1753), (0x1772, 0x1773), (0x17B4, 0x17B5), (0x17B7, 0x17BD), (0x17C6, 0x17C6),
    (0x17C9, 0x17D3), (0x17DD, 0x17DD), (0x180B, 0x180F), (0x1885, 0x1886), (0x18A9, 0x18A9), (0x1920, 0x1922),
    (0x1927, 0x1928), (0x1932, 0x1932), (0x1939, 0x193B), (0x1A17, 0x1A18), (0x1A1B, 0x1A1B), (0x1A56, 0x1A56),
    (0x1A58, 0x1A60), (0x1A62, 0x1A62), (0x1A65, 0x1A6C), (0x1A73, 0x1A7F), (0x1AB0, 0x1B03), (0x1B34, 0x1B34),
    (0x1B36, 0x1B3A), (0x1B3C, 0x1B3C), (0x1B42, 0x1B42), (0x1B6B, 0x1B73), (0x1B80, 0x1B81), (0x1BA2, 0x1BA5),
    (0x1BA8, 0x1BA9), (0x1BAB, 0x1BAD), (0x1BE6, 0x1BE6), (0x1BE8, 0x1BE9), (0x1BED, 0x1BED), (0x1BEF, 0x1BF1),
    (0x1C2C, 0x1C33), (0x1C36, 0x1C37), (0x1CD0, 0x1CD2), (0x1CD4, 0x1CE0), (0x1CE2, 0x1CE8), (0x1CED, 0x1CED),
    (0x1CF4, 0x1CF4), (0x1CF8, 0x1CF9), (0x1DC0, 0x1DFF), (0x200B, 0x200F), (0x202A, 0x202E), (0x2060, 0x206F),
    (0x20D0, 0x20F0), (0x2CEF, 0x2CF1), (0x2D7F, 0x2D7F), (0x2DE0, 0x2DFF), (0x302A, 0x302D), (0x3099, 0x309A),
    (0xA66F, 0xA672), (0xA674, 0xA67D), (0xA69E, 0xA69F), (0xA6F0, 0xA6F1), (0xA802, 0xA802), (0xA806, 0xA806),
    (0xA80B, 0xA80B), (0xA825, 0xA826), (0xA82C, 0xA82C), (0xA8C4, 0xA8C5), (0xA8E0, 0xA8F1), (0xA8FF, 0xA8FF),
    (0xA926, 0xA92D), (0xA947, 0xA951), (0xA980, 0xA982), (0xA9B3, 0xA9B3), (0xA9B6, 0xA9B9), (0xA9BC, 0xA9BD),
    (0xA9E5, 0xA9E5), (0xAA29, 0xAA2E), (0xAA31, 0xAA32), (0xAA35, 0xAA36), (0xAA43, 0xAA43), (0xAA4C, 0xAA4C),
    (0xAA7C, 0xAA7C), (0xAAB0, 0xAAB0), (0xAAB2, 0xAAB4), (0xAAB7, 0xAAB8), (0xAABE, 0xAABF), (0xAAC1, 0xAAC1),
    (0xAAEC, 0xAAED), (0xAAF6, 0xAAF6), (0xABE5, 0xABE5), (0xABE8, 0xABE8), (0xABED, 0xABED), (0xFB1E, 0xFB1E),
    (0xFE00, 0xFE0F), (0xFE20, 0xFE2F), (0xFEFF, 0xFEFF), (0xFFF9, 0xFFFB), (0x101FD, 0x101FD), (0x102E0, 0x102E0),
    (0x10376, 0x1037A), (0x10A01, 0x10A0F), (0x10A38, 0x10A3F), (0x10AE5, 0x10AE6), (0x10D24, 0x10D27), (0x10EAB, 0x10EAC),
    (0x10EFD, 0x10EFF), (0x10F46, 0x10F50), (0x10F82, 0x10F85), (0x11001, 0x11001), (0x11038, 0x11046), (0x11070, 0x11070),
    (0x11073, 0x11074), (0x1107F, 0x11081), (0x110B3, 0x110B6), (0x110B9, 0x110BA), (0x110BD, 0x110BD), (0x110C2, 0x110CD),
    (0x11100, 0x11102), (0x11127, 0x1112B), (0x1112D, 0x11134), (0x11173, 0x11173), (0x11180, 0x11181), (0x111B6, 0x111BE),
    (0x111C9, 0x111CC), (0x111CF, 0x111CF), (0x1122F, 0x11231), (0x11234, 0x11234), (0x11236, 0x11237), (0x1123E, 0x1123E),
    (0x11241, 0x11241), (0x112DF, 0x112DF), (0x112E3, 0x112EA), (0x11300, 0x11301), (0x1133B, 0x1133C), (0x11340, 0x11340),
    (0x11366, 0x11374), (0x11438, 0x1143F), (0x11442, 0x11444), (0x11446, 0x11446), (0x1145E, 0x1145E), (0x114B3, 0x114B8),
    (0x114BA, 0x114BA), (0x114BF, 0x114C0), (0x114C2, 0x114C3), (0x115B2, 0x115B5), (0x115BC, 0x115BD), (0x115BF, 0x115C0),
    (0x115DC, 0x115DD), (0x11633, 0x1163A), (0x1163D, 0x1163D), (0x1163F, 0x11640), (0x116AB, 0x116AB), (0x116AD, 0x116AD),
    (0x116B0, 0x116B5), (0x116B7, 0x116B7), (0x1171D, 0x1171F), (0x11722, 0x11725), (0x11727, 0x1172B), (0x1182F, 0x11837),
    (0x11839, 0x1183A), (0x1193B, 0x1193C), (0x1193E, 0x1193E), (0x11943, 0x11943), (0x119D4, 0x119DB), (0x119E0, 0x119E0),
    (0x11A01, 0x11A0A), (0x11A33, 0x11A38), (0x11A3B, 0x11A3E), (0x11A47, 0x11A47), (0x11A51, 0x11A56), (0x11A59, 0x11A5B),
    (0x11A8A, 0x11A96), (0x11A98, 0x11A99), (0x11C30, 0x11C3D), (0x11C3F, 0x11C3F), (0x11C92, 0x11CA7), (0x11CAA, 0x11CB0),
    (0x11CB2, 0x11CB3), (0x11CB5, 0x11CB6), (0x11D31, 0x11D45), (0x11D47, 0x11D47), (0x11D90, 0x11D91), (0x11D95, 0x11D95),
    (0x11D97, 0x11D97), (0x11EF3, 0x11EF4), (0x11F00, 0x11F01), (0x11F36, 0x11F3A), (0x11F40, 0x11F40), (0x11F42, 0x11F42),
    (0x13430, 0x13440), (0x13447, 0x13455), (0x16AF0, 0x16AF4), (0x16B30, 0x16B36), (0x16F4F, 0x16F4F), (0x16F8F, 0x16F92),
    (0x16FE4, 0x16FE4), (0x1BC9D, 0x1BC9E), (0x1BCA0, 0x1CF46), (0x1D167, 0x1D169), (0x1D173, 0x1D182), (0x1D185, 0x1D18B),
    (0x1D1AA, 0x1D1AD), (0x1D242, 0x1D244), (0x1DA00, 0x1DA36), (0x1DA3B, 0x1DA6C), (0x1DA75, 0x1DA75), (0x1DA84, 0x1DA84),
    (0x1DA9B, 0x1DAAF), (0x1E000, 0x1E02A), (0x1E08F, 0x1E08F), (0x1E130, 0x1E136), (0x1E2AE, 0x1E2AE), (0x1E2EC, 0x1E2EF),
    (0x1E4EC, 0x1E4EF), (0x1E8D0, 0x1E8D6), (0x1E944, 0x1E94A), (0xE0001, 0xE01EF),
];
/// PG: wparser_def.c p_isspecial, strange_letter (spacing combining marks that do not break a word).
static STRANGE_LETTER: [u16; 228] = [
    0x0903, 0x093E, 0x093F, 0x0940, 0x0949, 0x094A, 0x094B, 0x094C, 0x0982, 0x0983, 0x09BE, 0x09BF, 0x09C0, 0x09C7,
    0x09C8, 0x09CB, 0x09CC, 0x09D7, 0x0A03, 0x0A3E, 0x0A3F, 0x0A40, 0x0A83, 0x0ABE, 0x0ABF, 0x0AC0, 0x0AC9, 0x0ACB,
    0x0ACC, 0x0B02, 0x0B03, 0x0B3E, 0x0B40, 0x0B47, 0x0B48, 0x0B4B, 0x0B4C, 0x0B57, 0x0BBE, 0x0BBF, 0x0BC1, 0x0BC2,
    0x0BC6, 0x0BC7, 0x0BC8, 0x0BCA, 0x0BCB, 0x0BCC, 0x0BD7, 0x0C01, 0x0C02, 0x0C03, 0x0C41, 0x0C42, 0x0C43, 0x0C44,
    0x0C82, 0x0C83, 0x0CBE, 0x0CC0, 0x0CC1, 0x0CC2, 0x0CC3, 0x0CC4, 0x0CC7, 0x0CC8, 0x0CCA, 0x0CCB, 0x0CD5, 0x0CD6,
    0x0D02, 0x0D03, 0x0D3E, 0x0D3F, 0x0D40, 0x0D46, 0x0D47, 0x0D48, 0x0D4A, 0x0D4B, 0x0D4C, 0x0D57, 0x0D82, 0x0D83,
    0x0DCF, 0x0DD0, 0x0DD1, 0x0DD8, 0x0DD9, 0x0DDA, 0x0DDB, 0x0DDC, 0x0DDD, 0x0DDE, 0x0DDF, 0x0DF2, 0x0DF3, 0x0F3E,
    0x0F3F, 0x0F7F, 0x102B, 0x102C, 0x1031, 0x1038, 0x103B, 0x103C, 0x1056, 0x1057, 0x1062, 0x1063, 0x1064, 0x1067,
    0x1068, 0x1069, 0x106A, 0x106B, 0x106C, 0x106D, 0x1083, 0x1084, 0x1087, 0x1088, 0x1089, 0x108A, 0x108B, 0x108C,
    0x108F, 0x17B6, 0x17BE, 0x17BF, 0x17C0, 0x17C1, 0x17C2, 0x17C3, 0x17C4, 0x17C5, 0x17C7, 0x17C8, 0x1923, 0x1924,
    0x1925, 0x1926, 0x1929, 0x192A, 0x192B, 0x1930, 0x1931, 0x1933, 0x1934, 0x1935, 0x1936, 0x1937, 0x1938, 0x19B0,
    0x19B1, 0x19B2, 0x19B3, 0x19B4, 0x19B5, 0x19B6, 0x19B7, 0x19B8, 0x19B9, 0x19BA, 0x19BB, 0x19BC, 0x19BD, 0x19BE,
    0x19BF, 0x19C0, 0x19C8, 0x19C9, 0x1A19, 0x1A1A, 0x1A1B, 0x1B04, 0x1B35, 0x1B3B, 0x1B3D, 0x1B3E, 0x1B3F, 0x1B40,
    0x1B41, 0x1B43, 0x1B44, 0x1B82, 0x1BA1, 0x1BA6, 0x1BA7, 0x1BAA, 0x1C24, 0x1C25, 0x1C26, 0x1C27, 0x1C28, 0x1C29,
    0x1C2A, 0x1C2B, 0x1C34, 0x1C35, 0xA823, 0xA824, 0xA827, 0xA880, 0xA881, 0xA8B4, 0xA8B5, 0xA8B6, 0xA8B7, 0xA8B8,
    0xA8B9, 0xA8BA, 0xA8BB, 0xA8BC, 0xA8BD, 0xA8BE, 0xA8BF, 0xA8C0, 0xA8C1, 0xA8C2, 0xA8C3, 0xA952, 0xA953, 0xAA2F,
    0xAA30, 0xAA33, 0xAA34, 0xAA4D,
];

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// Cases from krnl/tools/text-search-cases.mjs, answered by Postgres 17.
    const CASES: &str = include_str!("text_search_cases.json");

    #[test]
    fn a_stored_vector_read_for_a_query_ranks_as_the_whole_one() {
        let texts = [
            "",
            "Customer flow audit: the customers' flows, audited \\ twice",
            "flow\"s \u{65e5}\u{672c}\u{8a9e} \u{939}\u{93f}\u{928}\u{94d}\u{926}\u{940} \u{1f389} caf\u{e9} CAFE",
            "nothing here speaks of it",
            "the audit_flow flow_audit, flow-audit and <b>flow</b> audit",
        ];
        for text in texts {
            let whole = to_tsvector(text);
            let json = serde_json::to_string(&whole).unwrap();
            for query in ["customer flow audit", "flow_audit", "cu", "flow", "caf\u{e9}", "\u{65e5}", "absent", "a"] {
                let q = engine_query(query).unwrap();
                let words: Vec<String> = q
                    .items
                    .iter()
                    .filter_map(|it| match it {
                        Item::Val { lexeme, .. } => Some(lexeme.clone()),
                        _ => None,
                    })
                    .collect();
                let part = TsVector::stored(&json, &words).unwrap();
                assert!(part.entries.iter().all(|e| words.iter().any(|w| e.lexeme.starts_with(w.as_str()))));
                assert_eq!(matches(&part, &q), matches(&whole, &q), "{text:?} {query:?}");
                // Only a text that matches is ranked.
                if matches(&whole, &q) {
                    assert_eq!(rank(&part, &q), rank(&whole, &q), "{text:?} {query:?}");
                }
                assert_eq!(TsVector::asked(text, &q), part, "{text:?} {query:?}");
            }
        }
        assert!(TsVector::stored("{}", &[]).is_err() && TsVector::stored("[1", &[]).is_err());
    }

    #[test]
    fn agrees_with_postgres() {
        let cases: Vec<[Value; 6]> = serde_json::from_str(CASES).unwrap();
        assert_eq!(cases.len(), 300);
        let mut failures = Vec::new();
        for (i, f) in cases.iter().enumerate() {
            let (Some(doc), Some(text), Some(want_vector)) = (f[0].as_str(), f[1].as_str(), f[2].as_str()) else {
                panic!("case {i}: bad fields")
            };
            let v = to_tsvector(doc);
            if v.to_string() != *want_vector {
                failures.push(format!(
                    "case {i} vector of {}\n  got  {}\n  want {}",
                    short(doc),
                    short(&v.to_string()),
                    short(want_vector)
                ));
            }
            match (engine_query(text), &f[3], &f[4], &f[5]) {
                (None, Value::Null, Value::Null, Value::Null) => {}
                (Some(q), Value::String(want_query), Value::Bool(want_match), Value::String(want_rank)) => {
                    if q.to_string() != *want_query {
                        failures.push(format!("case {i} query of {}\n  got  {q}\n  want {want_query}", short(text)));
                    }
                    let want_vector = to_tsvector(doc);
                    if matches(&want_vector, &q) != *want_match {
                        failures.push(format!(
                            "case {i} match of {} in {}: want {want_match}",
                            short(text),
                            short(doc)
                        ));
                    }
                    let bits = u32::from_str_radix(want_rank, 16).expect("rank bits");
                    let got = rank(&want_vector, &q);
                    if got.to_bits() != bits {
                        failures.push(format!(
                            "case {i} rank of {} in {}: got {got:e} want {:e}",
                            short(text),
                            short(doc),
                            f32::from_bits(bits)
                        ));
                    }
                }
                (q, ..) => failures.push(format!("case {i} query of {}: got {q:?}, want {:?}", short(text), f[3])),
            }
        }
        assert!(
            failures.is_empty(),
            "{} of {} cases differ:\n{}",
            failures.len(),
            cases.len(),
            failures[..failures.len().min(20)].join("\n")
        );
    }

    fn short(s: &str) -> String {
        let cut: String = s.chars().take(160).collect();
        if cut.len() < s.len() {
            format!("{cut:?}... ({} bytes)", s.len())
        } else {
            format!("{s:?}")
        }
    }

    /// The tokens of a text by the table alone, and as they are read, where most do not need it.
    fn agree(text: &str) {
        let (mut table, mut quick) = (parser::Parser::new(text), parser::Parser::new(text));
        loop {
            let (want, got) = (table.table_token(), quick.next_token());
            assert_eq!(got, want, "{text:?}");
            if want.is_none() {
                break;
            }
        }
    }

    // One of each kind of character that a row of the table asks about, and one that only `Any` takes.
    const KINDS: [&str; 24] = [
        "a", "e", "7", " ", "\n", ".", "-", "+", "_", "@", ":", "/", "<", ">", "&", ";", "~", "\"", "#", "\0",
        // Letters outside ASCII, a mark that takes no width, a mark that Postgres lists, and one that is neither.
        "\u{e9}", "\u{301}", "\u{93f}", "\u{2019}",
    ];

    #[test]
    fn plain_tokens_are_cut_as_the_table_cuts_them() {
        // Every text of up to four characters.
        let mut texts = vec![String::new()];
        for _ in 0..4 {
            texts = texts.iter().flat_map(|t| KINDS.iter().map(move |k| format!("{t}{k}"))).collect();
            texts.iter().for_each(|t| agree(t));
        }
    }

    #[test]
    fn prose_never_needs_the_table() {
        // A long page took 20 ms to cut by the table, on a fast machine.
        let text = "The hall is booked from 4, and (so far) nobody has \"seen\" the caterer's numbers.\n\n\
                    - Ask Priya: is it Friday?\n- Caf\u{e9} tables, 12 of them\u{2026} \u{939}\u{93f}\u{928}\u{94d}\u{926}\u{940}!\n";
        let mut parser = parser::Parser::new(text);
        let mut read = 0;
        while let Some((_, token)) = parser.plain_token() {
            read += token.len();
        }
        assert_eq!(read, text.len(), "{:?} went to the table", &text[read..]);
    }

    #[test]
    fn longer_texts_are_cut_as_the_table_cuts_them() {
        let parts = [
            "word",
            "Launch",
            "caf\u{e9}",
            "\u{939}\u{93f}\u{928}\u{94d}\u{926}\u{940}",
            "\u{65e5}\u{672c}",
            "\u{1f389}",
            "12",
            "3.14",
            "1e5",
            "0.1.6",
            " ",
            " ",
            " ",
            "\n",
            ". ",
            ", ",
            ": ",
            "- ",
            "-",
            "'s",
            "\u{2019}",
            "\u{2014}",
            "launch_date",
            "e-mail",
            "a@b.co",
            "http://",
            "example.test/a?b=c",
            "/usr/bin",
            "../",
            "~/",
            "<script>",
            "</script>",
            "<b a='",
            "'>",
            "<!-- ",
            " -->",
            "&amp;",
            "&#12;",
            "\u{a0}",
            "\u{130}",
            "\0",
            "+4",
            "-5",
        ];
        // The same texts each time.
        let mut seed: u64 = 1;
        let mut next = |below: usize| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) as usize % below
        };
        for _ in 0..20_000 {
            let text: String = (0..1 + next(24)).map(|_| parts[next(parts.len())]).collect();
            agree(&text);
        }
    }

    #[test]
    fn positions_are_capped() {
        // Checked against Postgres 17: positions stop at 16383 and 255 are kept per lexeme.
        let doc = format!("{}y z", "x ".repeat(16400));
        let want: Vec<String> = (1..=255).map(|p| p.to_string()).collect();
        assert_eq!(to_tsvector(&doc).to_string(), format!("'x':{} 'y':16383 'z':16383", want.join(",")));
    }

    #[test]
    fn urls_hosts_and_hyphens() {
        let v = to_tsvector("Hello wörld 1.5e3 foo-bar <b>x</b> &amp; http://a.com/x");
        assert_eq!(
            v.to_string(),
            "'/x':10 '1.5e3':3 'a.com':9 'a.com/x':8 'bar':6 'foo':5 'foo-bar':4 'hello':1 'wörld':2 'x':7"
        );
        let q = engine_query("Foo_bar, A.COM").unwrap();
        assert_eq!(q.to_string(), "'foo':* <-> 'bar':* | 'a':* | 'com':*");
        assert!(matches(&v, &q));
        assert!(engine_query(" !? ").is_none());
    }

    #[test]
    fn unicode_version() {
        // The character tables are differences from Rust's Unicode 17 properties (and the
        // query side relies on them equalling Node 24's); regenerate them on a change.
        assert_eq!(char::UNICODE_VERSION, (17, 0, 0));
    }
}
