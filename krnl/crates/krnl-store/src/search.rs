//! Convex's `withSearchIndex`, as today's backend runs it (hub/server/engine/runtime.ts openStream
//! and fillStream, sql.ts tsvExpr, tsQuery and compare): the rows whose searched field matches the
//! search text, each of its words as a prefix, among the rows equal to the filters, best first.
//!
//! - The searched text is the field as `left(coalesce(doc->>'field', ''), 100000)` gives it, and
//!   the words, the match and the rank are krnl-core's `text_search`, which agrees with Postgres 17.
//! - A filter is sql.ts `compare(p, k, '=', v)`: `undefined` (a null here, as in `IndexRange::eq`)
//!   matches a row without the field, null (`eq_null`) only a row whose field holds null, and any
//!   other value a field of equal JSON, compared as jsonb compares (numbers by value, objects by
//!   their fields in any order).
//! - Rows come best first: `ts_rank` descending, then creation time descending. Postgres leaves the
//!   order of rows equal in both open; here the greater id comes first.
//! - At most 1024 rows (`SEARCH_LIMIT`). A `.filter()` or `.take(n)` after the search applies to
//!   those alone: fillStream fetches `min(filters ? 1024 : take ?? 1024, 1024)` rows, which are the
//!   first of these 1024. There is no cursor: today's backend refuses to paginate a search
//!   (runtime.ts:905).
//!
//! `words.rs` keeps the words of every index, and says how. What follows is how a workspace of an older version keeps
//! them until they have moved.
//!
//! Why it is fast enough to search as you type. Each search index has a words table,
//! `<table>_<name>`, with one row per lexeme of each row's field, keyed by lexeme. A search looks up
//! each word of its query there as one range of that key (every lexeme the word is a prefix of), so
//! ranks only rows that hold such a lexeme. As with the hosted GIN index, the words identify
//! candidates and the vector gives the exact match and rank. The ranking table keeps each row's
//! vector, creation time and filters. Search checks the filters first and holds only one decoded
//! vector and the best 1024 hit keys at a time. The walk loads documents as callers read them.
//!
//! Both tables are derived data: triggers on the row's table keep them (schema/mod.rs),
//! so it is in step with every write however it arrives (an insert, a patch, a delete, a change
//! applied from another device), and the migration that makes it fills it from the rows already
//! there. They are computed on this device by `register`'s functions and do not enter the change log.
//!
//! The lexemes are read from `TsVector`'s Display, Postgres's text form, which text_search's own
//! tests check against Postgres. A change to the tokeniser or vector format needs a migration that
//! refills both tables so earlier rows are ranked with the same rules.

use std::cmp::Ordering;
use std::collections::{BinaryHeap, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::{anyhow, bail, Result};
use krnl_core::access::Walk;
use krnl_core::text_search::{engine_query, matches, rank, to_tsvector, TsQuery, TsVector, SEARCH_INDEX_CHARS};
use krnl_core::Table;
use rusqlite::functions::FunctionFlags;
use rusqlite::types::Value as Sql;
use rusqlite::Connection;
use serde_json::Value;

use crate::docs::{row_to_doc, Rows, Tracked};
use crate::{track, Doc, Read};

pub(crate) mod words;

/// The most rows a search gives (runtime.ts fillStream).
pub const SEARCH_LIMIT: usize = 1024;

/// A search index as hub/convex/schema.ts declares it: `.searchIndex(name, { searchField,
/// filterFields })`. Its words table and triggers are made by `search!` in a migration of the
/// module that declares it (schema/mod.rs).
#[derive(Debug, PartialEq, Eq)]
pub struct SearchIndex {
    table: Table,
    name: &'static str,
    search_field: &'static str,
    filter_fields: &'static [&'static str],
}

impl SearchIndex {
    /// A search index as a module declares it (`schema::SEARCH_INDEXES`).
    // Only the store's tests declare one so far; each module adds its own (schema/mod.rs).
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) const fn new(
        table: Table,
        name: &'static str,
        search_field: &'static str,
        filter_fields: &'static [&'static str],
    ) -> SearchIndex {
        SearchIndex { table, name, search_field, filter_fields }
    }

    /// The search index `name` on `table`, named as in hub/convex/schema.ts.
    pub fn get(table: Table, name: &str) -> Result<&'static SearchIndex> {
        // TS: hub/server/engine/runtime.ts:832-835
        crate::schema::search_indexes()
            .find(|i| i.table == table && i.name == name)
            .ok_or_else(|| anyhow!("Search index \"{name}\" is not declared on \"{}\"", table.name()))
    }

    pub fn table(&self) -> Table {
        self.table
    }

    pub fn name(&self) -> &'static str {
        self.name
    }

    pub fn search_field(&self) -> &'static str {
        self.search_field
    }

    pub fn filter_fields(&self) -> &'static [&'static str] {
        self.filter_fields
    }

    /// `q.search(field, text)`, where `field` is the index's search field.
    pub fn search(&'static self, field: &str, text: impl Into<String>) -> SearchQuery {
        let mut query = SearchQuery { index: self, text: text.into(), eq: Vec::new(), mistake: None };
        if field != self.search_field {
            query.fail(format!("search on {field} where the index searches {}", self.search_field));
        }
        query
    }

    /// Its words table (schema/mod.rs, `search!`).
    pub(crate) fn sql_name(&self) -> String {
        format!("{}_{}", self.table.name(), self.name)
    }

    fn rank_table(&self) -> String {
        format!("rank_{}", self.sql_name())
    }

    /// Whether its words are kept as counts (`words.rs`). All are, but for the one that the tests of the tables this file
    /// describes use.
    pub(crate) fn keeps_counts(&self) -> bool {
        !cfg!(test) || self.name != "search_test_body"
    }

    /// The first filter, the workspace or person a row belongs to.
    fn scope_field(&self) -> &'static str {
        self.filter_fields.first().copied().unwrap_or_default()
    }

    fn other_filters(&self) -> &'static [&'static str] {
        self.filter_fields.get(1..).unwrap_or_default()
    }
}

/// What a filter asks of a field (sql.ts compare, `=`).
#[derive(Clone, Debug, PartialEq)]
enum Want {
    /// `undefined`: `doc->'field' is null`, a row without the field.
    Absent,
    /// `doc->'field' = value::jsonb`, null included.
    Equal(Value),
}

impl Want {
    /// Whether a row whose field has this JSON (None when it has no such field) passes.
    fn admits(&self, json: Option<&str>) -> Result<bool> {
        Ok(match (self, json) {
            (Want::Absent, found) => found.is_none(),
            (Want::Equal(_), None) => false,
            (Want::Equal(want), Some(found)) => jsonb_eq(want, &serde_json::from_str(found)?),
        })
    }
}

/// A search on a search index, as Convex's `withSearchIndex` builds it: the search text, then
/// equal values for some of the index's filter fields. A mistake (a field the index does not
/// search or filter on) is reported by `Read::search`, as `IndexRange`'s are by `Read::walk`.
#[derive(Clone, Debug)]
pub struct SearchQuery {
    index: &'static SearchIndex,
    text: String,
    eq: Vec<(&'static str, Want)>,
    mistake: Option<String>,
}

impl SearchQuery {
    pub fn index(&self) -> &'static SearchIndex {
        self.index
    }

    /// `.eq(field, value)` on one of the index's filter fields. Null means `undefined`, a row
    /// without the field, as in `IndexRange::eq`; for a field that holds null use `eq_null`.
    pub fn eq(self, field: &str, value: impl Into<Value>) -> SearchQuery {
        let want = match value.into() {
            Value::Null => Want::Absent,
            v => Want::Equal(v),
        };
        self.filter(field, want)
    }

    /// `.eq(field, null)`: rows whose field holds null, not those without it.
    pub fn eq_null(self, field: &str) -> SearchQuery {
        self.filter(field, Want::Equal(Value::Null))
    }

    fn filter(mut self, field: &str, want: Want) -> SearchQuery {
        let Some(field) = self.index.filter_fields.iter().copied().find(|f| *f == field) else {
            self.fail(format!("{field} is not one of the index's filter fields"));
            return self;
        };
        // TS: hub/server/engine/runtime.ts:837-838, the filters are a Map: a second eq on a field replaces the first, in its place.
        match self.eq.iter_mut().find(|(f, _)| *f == field) {
            Some(slot) => slot.1 = want,
            None => self.eq.push((field, want)),
        }
        self
    }

    fn fail(&mut self, mistake: String) {
        self.mistake.get_or_insert(mistake);
    }
}

/// A row a search matched, before it is read out.
#[derive(Clone)]
pub(crate) struct Hit {
    rank: f32,
    created: f64,
    id: String,
}

impl Hit {
    /// A row that is wanted for its place in a list and not for its words.
    pub(crate) fn listed(id: String, created: f64) -> Self {
        Hit { rank: 0.0, created, id }
    }
}

impl PartialEq for Hit {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Hit {}

impl PartialOrd for Hit {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Hit {
    /// Best first: rank, then creation time, both descending (runtime.ts fillStream), then the id.
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .rank
            .total_cmp(&self.rank)
            .then_with(|| other.created.total_cmp(&self.created))
            .then_with(|| other.id.cmp(&self.id))
    }
}

/// The best `SEARCH_LIMIT` hits so far.
#[derive(Default)]
struct Best(BinaryHeap<Hit>);

impl Best {
    fn add(&mut self, hit: Hit) {
        // The worst is at the top, so a better hit takes its place without growing the heap.
        if self.0.len() < SEARCH_LIMIT {
            self.0.push(hit);
        } else if let Some(mut worst) = self.0.peek_mut().filter(|worst| hit < **worst) {
            *worst = hit;
        }
    }

    /// Best first.
    fn first(self) -> Vec<Hit> {
        self.0.into_sorted_vec()
    }
}

impl<'c> Read<'c> {
    /// The rows `query` finds, best first, at most `SEARCH_LIMIT`. Like `walk`, it is a `Walk`, and
    /// it notes its read as today's backend notes a search's (runtime.ts streamNext,
    /// noteRangeRead): pinned on the first filter that is an id, otherwise row by row, and as a
    /// global read when it is pinned to nothing and finds nothing.
    pub fn search<'r>(&'r self, query: &SearchQuery) -> Result<Walk<Tracked<'r, 'c>>> {
        self.search_body(query, format!("select doc from {} where id = ?1", query.index.table.name()))
    }

    /// Read just the metadata used for access and display in a scoped search.
    pub fn search_projected<'r>(&'r self, query: &SearchQuery, fields: &[&str]) -> Result<Walk<Tracked<'r, 'c>>> {
        self.search_body(query, crate::docs::projected_row(query.index.table, fields))
    }

    fn search_body<'r>(&'r self, query: &SearchQuery, row: String) -> Result<Walk<Tracked<'r, 'c>>> {
        let index = query.index;
        if let Some(m) = &query.mistake {
            bail!("{}.{}: {m}", index.table.name(), index.name);
        }
        let eq: Vec<(String, Value)> = query
            .eq
            .iter()
            .map(|(f, want)| {
                let v = match want {
                    Want::Absent => Value::Null,
                    Want::Equal(v) => v.clone(),
                };
                ((*f).to_owned(), v)
            })
            .collect();
        let pinned = track::note_range_read(self, index.table, &eq)?;
        let hits = self.hits(query)?;
        // Today's read is also global when rows were found but a `.filter()` left them all out. Here,
        // as in every walk, `Tracked` notes each row as it gives it, before a `.filter()` sees it.
        if hits.is_empty() && !pinned {
            self.reads.borrow_mut().add("global", index.table.name());
        }
        Ok(Walk::new(Tracked::new(self, index.table, pinned, Rows::Search(hits.into_iter(), row))))
    }

    /// The rows that match, best first, at most `SEARCH_LIMIT`.
    fn hits(&self, query: &SearchQuery) -> Result<Vec<Hit>> {
        // TS: hub/server/engine/runtime.ts:862, no words means no rows.
        let Some(tsquery) = engine_query(&query.text) else { return Ok(Vec::new()) };
        // TS builds/casts filter parameters only after the no-words return.
        for (_, want) in &query.eq {
            if let Want::Equal(value) = want {
                crate::docs::refuse_nul(value, true)?;
            }
        }
        let probes = probes(&tsquery);
        if probes.is_empty() {
            return Ok(Vec::new());
        }
        // Find ranks the same pages twice, for their own sake and for the table rows they belong to. The answer
        // stands until this connection writes.
        let asked = format!("{} {:?}", self.conn.total_changes(), (query.index.sql_name(), &query.text, &query.eq));
        if let Some(hits) = self.ranked.borrow().get(&asked) {
            return Ok(hits.clone());
        }
        let hits = match scope(query) {
            None if query.index.keeps_counts() => {
                bail!("a search of {} names its {}", query.index.sql_name(), query.index.scope_field())
            }
            Some(scope) if query.index.keeps_counts() && words::whole(self.conn, query.index)? => {
                words::hits(self.conn, query, scope, &tsquery)?
            }
            _ => self.ranked_by_vector(query, &tsquery, &probes)?,
        };
        self.ranked.borrow_mut().insert(asked, hits.clone());
        Ok(hits)
    }

    /// `hits` for an index with a ranking table.
    fn ranked_by_vector(&self, query: &SearchQuery, tsquery: &TsQuery, probes: &[String]) -> Result<Vec<Hit>> {
        let (sql, params) = candidates(query, probes);
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let mut rows = stmt.query(rusqlite::params_from_iter(params))?;
        let mut hits = Best::default();
        'rows: while let Some(row) = rows.next()? {
            for (i, (_, want)) in filters(query).enumerate() {
                if !want.admits(row.get_ref(3 + i)?.as_str_or_null()?)? {
                    continue 'rows;
                }
            }
            #[cfg(test)]
            tests::VECTORS_READ.with(|n| n.set(n.get() + 1));
            let vector = TsVector::stored(row.get_ref(2)?.as_str()?, probes)?;
            if !matches(&vector, tsquery) {
                continue;
            }
            // `+ 0.0` makes a negative zero positive, as Postgres orders the two as equal.
            hits.add(Hit { rank: rank(&vector, tsquery) + 0.0, id: row.get(0)?, created: row.get(1)? });
        }
        Ok(hits.first())
    }

    pub(crate) fn search_row(&self, hit: Hit, row: &str) -> Result<Doc> {
        let body: String = self.conn.prepare_cached(row)?.query_row([&hit.id], |r| r.get(0))?;
        row_to_doc(hit.id, hit.created, &body)
    }
}

/// The string a query wants its index's first filter to equal, which its scoped postings are keyed by.
fn scope(query: &SearchQuery) -> Option<&str> {
    query.eq.iter().find_map(|(f, want)| match want {
        Want::Equal(Value::String(value)) if Some(f) == query.index.filter_fields.first() => Some(value.as_str()),
        _ => None,
    })
}

/// The filters still to check on a row the postings gave. The scoped postings hold only rows whose first filter
/// is that string, so it is not among them.
fn filters(query: &SearchQuery) -> impl Iterator<Item = &(&'static str, Want)> {
    let scoped = scope(query).and(query.index.filter_fields.first());
    query.eq.iter().filter(move |(f, _)| Some(f) != scoped)
}

/// The rows that have a lexeme one of `probes` begins, among those equal to the query's string
/// filters, with their id, creation time, vector and filter fields as JSON. Nothing reads the source document.
///
/// The postings give each row once, however many of its words a probe finds, and in the order the ranking table
/// keeps its rows. A row's vector is most of what a search reads, so it is read once and next to its neighbours.
fn candidates(query: &SearchQuery, probes: &[String]) -> (String, Vec<Sql>) {
    let mut params = Vec::new();
    let mut text = |value: &str| {
        params.push(Sql::Text(value.to_owned()));
        params.len()
    };
    let words_table = query.index.sql_name();
    let (table, scoped) = match scope(query) {
        Some(value) => (format!("scope_{words_table}"), format!("scope = ?{} and ", text(value))),
        None => (words_table, String::new()),
    };
    let words: Vec<String> = probes
        .iter()
        .map(|p| {
            let from = format!("select id from {table} where {scoped}lexeme >= ?{}", text(p));
            match successor(p) {
                Some(end) => format!("{from} and lexeme < ?{}", text(&end)),
                None => from,
            }
        })
        .collect();
    let mut columns = "r.id, r.created, r.vector".to_owned();
    let mut wanted = String::new();
    for (field, want) in filters(query) {
        columns += &format!(", r.filter_{field}");
        if let Want::Equal(Value::String(value)) = want {
            wanted +=
                &format!(" and json_type(r.filter_{field}) = 'text' and (r.filter_{field} ->> '$') = ?{}", text(value));
        }
    }
    let sql = format!(
        "with found (id) as materialized (select distinct id from ({}) order by id)
         select {columns} from found cross join {} r on r.id = found.id where true{wanted}",
        words.join(" union all "),
        query.index.rank_table()
    );
    (sql, params)
}

/// The words to look up: the query's operands (all prefixes), leaving out any that another of them
/// begins, as every lexeme the longer finds the shorter finds too.
fn probes(query: &TsQuery) -> Vec<String> {
    let mut words = quoted(&query.to_string());
    words.sort();
    words.dedup();
    let mut out: Vec<String> = Vec::new();
    for w in words {
        // Sorted, a word another begins comes after it, with only words it also begins between.
        if !out.last().is_some_and(|p| w.starts_with(p.as_str())) {
            out.push(w);
        }
    }
    out
}

/// The least string above every string `prefix` begins, in byte order (which is code point order),
/// or None when there is none: so `prefix <= s < successor(prefix)` is `s.starts_with(prefix)`.
fn successor(prefix: &str) -> Option<String> {
    let mut chars: Vec<char> = prefix.chars().collect();
    while let Some(c) = chars.pop() {
        let next = match c {
            '\u{d7ff}' => Some('\u{e000}'),
            c => char::from_u32(c as u32 + 1),
        };
        if let Some(n) = next {
            chars.push(n);
            return Some(chars.into_iter().collect());
        }
    }
    None
}

/// The quoted strings of Postgres's text form of a tsvector or tsquery (`'a':1 'b':2,3`,
/// `'a':* | 'b':*`), with the `''` and `\\` it writes for a quote and a backslash undone (PG:
/// tsvector.c tsvectorout, tsquery.c infix; text_search.rs `quote`).
fn quoted(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\'' {
            continue;
        }
        let mut word = String::new();
        while let Some(c) = chars.next() {
            match c {
                '\\' => word.extend(chars.next()),
                '\'' if chars.peek() == Some(&'\'') => {
                    chars.next();
                    word.push('\'');
                }
                '\'' => break,
                c => word.push(c),
            }
        }
        out.push(word);
    }
    out
}

/// The text a search index holds for a field, from the field's JSON (None when the row has no such
/// field): sql.ts textExpr and tsvExpr, `left(coalesce(doc->>'field', ''), 100000)`, which cuts by
/// characters. For a value other than a string, null or nothing Postgres gives its jsonb text;
/// today's backend never stores one, as schema.ts declares every search field a string and every
/// write is checked against the schema (runtime.ts:676), so here it is the JSON's own text.
fn indexed_text(json: Option<&str>) -> Result<String> {
    let mut text = match json.map(serde_json::from_str::<Value>).transpose()? {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s,
        Some(other) => other.to_string(),
    };
    if let Some((cut, _)) = text.char_indices().nth(SEARCH_INDEX_CHARS) {
        text.truncate(cut);
    }
    Ok(text)
}

/// The words of the last few long fields that a connection's triggers read. Each of a field's tables asks for the
/// old words, the new ones or both, and a long page takes a while to split.
#[derive(Default)]
struct Split(Mutex<VecDeque<(String, Arc<TsVector>)>>);

impl Split {
    /// A shorter field is quicker to split again than to look for.
    const LONG: usize = 4096;
    /// A page's `markdown` and `searchTail`, before and after.
    const KEPT: usize = 4;

    /// The words of a field, from its JSON (None when the row has no such field).
    fn vector(&self, json: Option<&str>) -> Result<Arc<TsVector>> {
        let split = || -> Result<_> {
            #[cfg(test)]
            tests::TEXTS_SPLIT.with(|n| n.set(n.get() + 1));
            Ok(Arc::new(to_tsvector(&indexed_text(json)?)))
        };
        let Some(text) = json.filter(|json| json.len() >= Self::LONG) else { return split() };
        let mut kept = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some((_, vector)) = kept.iter().find(|(seen, _)| seen == text) {
            return Ok(vector.clone());
        }
        let vector = split()?;
        kept.truncate(Self::KEPT - 1);
        kept.push_front((text.to_owned(), vector.clone()));
        Ok(vector)
    }
}

/// The lexemes of a field.
fn lexemes(vector: &TsVector) -> Vec<String> {
    quoted(&vector.to_string())
}

/// Equality as Postgres's jsonb `=` has it: numbers by value (1 is 1.0), objects by their fields in
/// any order, strings by their bytes.
fn jsonb_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            let whole = |n: &serde_json::Number| n.as_i64().map(i128::from).or_else(|| n.as_u64().map(i128::from));
            match (whole(x), whole(y)) {
                (Some(p), Some(q)) => p == q,
                _ => x.as_f64() == y.as_f64(),
            }
        }
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| jsonb_eq(p, q)),
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, p)| y.get(k).is_some_and(|q| jsonb_eq(p, q)))
        }
        _ => a == b,
    }
}

/// Register each connection's search trigger functions and JSONB equality for compound scan keys.
pub(crate) fn register(conn: &Connection) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_INNOCUOUS;
    let split = Arc::new(Split::default());
    words::register(conn, split.clone())?;
    let ranked = split.clone();
    conn.create_scalar_function("krnl_search_lexemes", 1, flags, move |ctx| {
        let json = ctx.get_raw(0).as_str_or_null().map_err(|e| rusqlite::Error::UserFunctionError(e.into()))?;
        let words = split.vector(json).map_err(|e| rusqlite::Error::UserFunctionError(e.into()))?;
        Ok(Value::from(lexemes(&words)).to_string())
    })?;
    conn.create_scalar_function("krnl_jsonb_eq", 2, flags, |ctx| {
        let Some(left) = ctx.get::<Option<String>>(0)? else {
            return Ok(false);
        };
        let right: String = ctx.get(1)?;
        let parse = |text: &str| serde_json::from_str(text).map_err(|e| rusqlite::Error::UserFunctionError(e.into()));
        Ok(jsonb_eq(&parse(&left)?, &parse(&right)?))
    })?;
    conn.create_scalar_function("krnl_search_vector", 1, flags, move |ctx| {
        let data = || -> Result<String> {
            let json = ctx.get_raw(0).as_str_or_null()?;
            Ok(serde_json::to_string(&*ranked.vector(json)?)?)
        };
        data().map_err(|e| rusqlite::Error::UserFunctionError(e.into()))
    })
}

// Search ranking data, local to the store like the words table. Keep the exact JSON of each
// filter, including the distinction between an absent field and JSON null.
#[rustfmt::skip]
macro_rules! search_ranking {
    ($table:literal, $name:literal, $field:literal, $($filter:literal),+ $(,)?) => {
        concat!(
            "create table rank_", $table, "_", $name,
            " (id text primary key, created real not null, vector text not null",
            $( ", filter_", $filter, " text", )+
            ") without rowid;\n",

            "insert into rank_", $table, "_", $name,
            " select id, created, krnl_search_vector(doc -> '$.", $field, "')",
            $( ", doc -> '$.", $filter, "'", )+
            " from ", $table, ";\n",

            "create trigger rank_", $table, "_", $name, "_insert after insert on ", $table, " begin",
            " insert into rank_", $table, "_", $name,
            " values (new.id, new.created, krnl_search_vector(new.doc -> '$.", $field, "')",
            $( ", new.doc -> '$.", $filter, "'", )+
            "); end;\n",

            "create trigger rank_", $table, "_", $name, "_update after update of created, doc on ", $table,
            " when old.created is not new.created",
            " or old.doc -> '$.", $field, "' is not new.doc -> '$.", $field, "'",
            $( " or old.doc -> '$.", $filter, "' is not new.doc -> '$.", $filter, "'", )+
            " begin update rank_", $table, "_", $name, " set created = new.created,",
            " vector = case when old.doc -> '$.", $field, "' is not new.doc -> '$.", $field, "'",
            " then krnl_search_vector(new.doc -> '$.", $field, "') else vector end",
            $( ", filter_", $filter, " = new.doc -> '$.", $filter, "'", )+
            " where id = new.id; end;\n",

            "create trigger rank_", $table, "_", $name, "_delete after delete on ", $table, " begin",
            " delete from rank_", $table, "_", $name, " where id = old.id; end;\n",
        )
    };
}
pub(crate) use search_ranking;

/// Postings keyed by their first scope filter, so a prefix seeks inside one workspace or user.
#[rustfmt::skip]
macro_rules! scoped_search {
    ($table:literal, $name:literal, $field:literal, $scope:literal) => {
        concat!(
            "create table scope_", $table, "_", $name,
            " (scope text not null, lexeme text not null, id text not null, primary key (scope, lexeme, id)) without rowid;\n",
            "insert into scope_", $table, "_", $name,
            " select t.doc ->> '$.", $scope, "', w.lexeme, w.id from ", $table, "_", $name,
            " w join ", $table, " t on t.id = w.id where json_type(t.doc, '$.", $scope, "') = 'text';\n",
            "create trigger scope_", $table, "_", $name, "_insert after insert on ", $table, " begin",
            " insert into scope_", $table, "_", $name, " select new.doc ->> '$.", $scope, "', value, new.id",
            " from json_each(krnl_search_lexemes(new.doc -> '$.", $field, "')) where json_type(new.doc, '$.", $scope, "') = 'text'; end;\n",
            "create trigger scope_", $table, "_", $name, "_update after update of doc on ", $table,
            " when old.doc -> '$.", $field, "' is not new.doc -> '$.", $field, "' or old.doc -> '$.", $scope,
            "' is not new.doc -> '$.", $scope, "' begin",
            " delete from scope_", $table, "_", $name, " where scope = old.doc ->> '$.", $scope, "' and id = old.id and lexeme in",
            " (select value from json_each(krnl_search_lexemes(old.doc -> '$.", $field, "')));",
            " insert into scope_", $table, "_", $name, " select new.doc ->> '$.", $scope, "', value, new.id",
            " from json_each(krnl_search_lexemes(new.doc -> '$.", $field, "')) where json_type(new.doc, '$.", $scope, "') = 'text'; end;\n",
            "create trigger scope_", $table, "_", $name, "_delete after delete on ", $table, " begin",
            " delete from scope_", $table, "_", $name, " where scope = old.doc ->> '$.", $scope, "' and id = old.id and lexeme in",
            " (select value from json_each(krnl_search_lexemes(old.doc -> '$.", $field, "'))); end;\n",
        )
    };
}
pub(crate) use scoped_search;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{SCHEMAS, SEARCH_INDEXES};
    use crate::{temp_db, Op, Store};
    use krnl_core::access::{Viewer, Visible};
    use krnl_core::Clock;
    use serde_json::json;

    thread_local! {
        /// How many search vectors `hits` read on this thread.
        pub(super) static VECTORS_READ: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        /// How many texts `Split` split into words on this thread.
        pub(super) static TEXTS_SPLIT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    fn obj(v: Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    fn anyone() -> Viewer {
        Viewer { user_id: "u".into(), memberships: Default::default() }
    }

    fn all(_: &Viewer, _: &Doc) -> bool {
        true
    }

    /// The test schema's index: messages' bodies, filtered by workspace and channel.
    fn index() -> &'static SearchIndex {
        SearchIndex::get(Table::Messages, "search_test_body").unwrap()
    }

    fn in_w(text: &str) -> SearchQuery {
        index().search("body", text).eq("workspaceId", "w")
    }

    /// The ids a search gives, best first.
    fn found(store: &Store, query: &SearchQuery) -> Vec<String> {
        store
            .read(|r| {
                let (rows, _) = r.search(query)?.visible_page(&anyone(), &all, usize::MAX);
                Ok(rows.iter().map(|d| d.get()["_id"].as_str().unwrap().to_owned()).collect())
            })
            .unwrap()
    }

    /// The lexemes the words table holds for a row.
    fn words(store: &Store, id: &str) -> Vec<String> {
        store
            .read(|r| {
                let sql = format!("select lexeme from {} where id = ?1 order by lexeme", index().sql_name());
                Ok(r.conn().prepare(&sql)?.query_map([id], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?)
            })
            .unwrap()
    }

    fn sync(from: &Store, to: &Store) {
        let (ops, _) = from.ops_since(0, 100_000).unwrap();
        to.write(|w| w.apply(&ops)).unwrap();
    }

    #[test]
    fn a_take_loads_only_the_ranked_documents_it_reaches() {
        let (_store_dir, store_path) = temp_db("search-lazy");
        let store = Store::open_for_test(&store_path, &[21u8; 32]).unwrap();
        let first = store
            .write(|w| {
                let first = w.insert(Table::Messages, obj(json!({"workspaceId":"w","body":"status status"})))?;
                // SQLite can index this document as JSON5. Rust refuses it as a document when read.
                w.conn().execute(
                    "insert into messages (id, created, doc) values (?1, 10, ?2)",
                    ("damaged", r#"{"workspaceId":"w","body":"status",}"#),
                )?;
                Ok(first)
            })
            .unwrap();
        let read = |n| store.read(|r| Ok(r.search(&in_w("status"))?.visible_take(&anyone(), &all, n)));
        assert_eq!(read(1).unwrap()[0].get()["_id"], first);
        assert!(read(2).is_err());
    }

    #[test]
    fn many_large_documents_rank_from_the_projection_and_keep_only_the_hit_cap() {
        let (_store_dir, store_path) = temp_db("search-large");
        let store = Store::open_for_test(&store_path, &[22u8; 32]).unwrap();
        let body = format!("status {}", "x".repeat(48_000));
        let large = json!({"workspaceId":"w","body":body}).to_string();
        let small = json!({"workspaceId":"w","body":"status"}).to_string();
        store
            .write(|w| {
                let mut insert = w.conn().prepare("insert into messages (id, created, doc) values (?1, ?2, ?3)")?;
                for i in 0..SEARCH_LIMIT + 16 {
                    // Large bodies occur on both sides of the cutoff. The other rows
                    // exercise the real hit limit without building 50 MB of search text.
                    let doc = if (8..SEARCH_LIMIT + 8).contains(&i) { &small } else { &large };
                    insert.execute((format!("row{i}"), i, doc))?;
                }
                Ok(())
            })
            .unwrap();
        store
            .read(|r| {
                let query = in_w("status");
                let hits = r.hits(&query)?;
                assert_eq!(hits.len(), SEARCH_LIMIT);
                let ranked_bytes: usize = r.conn().query_row(
                    "select max(length(vector)) from rank_messages_search_test_body",
                    [],
                    |row| row.get(0),
                )?;
                assert!(ranked_bytes < 128);
                let first = r.search(&query)?.visible_take(&anyone(), &all, 1);
                assert_eq!(first[0].get()["_id"], format!("row{}", SEARCH_LIMIT + 15));
                assert_eq!(first[0].get()["body"], body);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_search_asked_again_is_ranked_once_until_something_is_written() {
        let (_store_dir, store_path) = temp_db("search-again");
        let store = Store::open_for_test(&store_path, &[25u8; 32]).unwrap();
        let add = |w: &crate::Write| w.insert(Table::Messages, obj(json!({"workspaceId":"w","body":"status"})));
        store
            .write(|w| {
                add(w)?;
                VECTORS_READ.with(|n| n.set(0));
                assert_eq!(w.hits(&in_w("status"))?.len(), 1);
                assert_eq!(w.hits(&in_w("status"))?.len(), 1);
                assert_eq!(VECTORS_READ.with(std::cell::Cell::get), 1);
                // Another word is another search.
                assert_eq!(w.hits(&in_w("other"))?.len(), 0);
                add(w)?;
                assert_eq!(w.hits(&in_w("status"))?.len(), 2);
                Ok(())
            })
            .unwrap();
    }

    /// Saving a page splits its new text once, and writes only the words that changed.
    #[test]
    fn saving_a_page_splits_it_once_and_writes_the_words_that_changed() {
        let (_store_dir, store_path) = temp_db("search-page");
        let store = Store::open_for_test(&store_path, &[26u8; 32]).unwrap();
        let text = |word: &str| (0..900).map(|i| format!("word{i}")).collect::<Vec<_>>().join(" ") + " " + word;
        let page = |word: &str| obj(json!({"markdown": text(word), "blocks": [{"text": text(word)}]}));
        store
            .write(|w| {
                let id = w.insert(Table::Docs, obj(json!({"workspaceId": "w", "title": "Page"})))?;
                w.patch(Table::Docs, &id, page("old"))?;
                TEXTS_SPLIT.with(|n| n.set(0));
                let postings = |w: &crate::Write| -> Result<i64> {
                    Ok(w.conn().query_row("select count(*) from find_words_docs_search_markdown", [], |r| r.get(0))?)
                };
                let before = (w.conn().total_changes(), postings(w)?);
                w.patch(Table::Docs, &id, page("new"))?;
                assert_eq!(TEXTS_SPLIT.with(std::cell::Cell::get), 1, "the old words are still known");
                // The row, what is kept of the change for other devices, a word out and a word in.
                let written = w.conn().total_changes() - before.0;
                assert!(written < 10, "{written} rows written");
                assert_eq!((before.1, postings(w)?), (901, 901));
                Ok(())
            })
            .unwrap();
        for (word, hits) in [("old", 0), ("new", 1), ("word899", 1)] {
            let query = SearchIndex::get(Table::Docs, "search_markdown")
                .unwrap()
                .search("markdown", word)
                .eq("workspaceId", "w");
            assert_eq!(store.read(|r| r.hits(&query)).unwrap().len(), hits, "{word}");
        }
    }

    #[test]
    fn a_row_with_many_matching_words_is_read_and_ranked_once() {
        let (_store_dir, store_path) = temp_db("search-once");
        let store = Store::open_for_test(&store_path, &[24u8; 32]).unwrap();
        // Ten words that "stat" begins in every row, and more rows than the hit cap, so some rows rank
        // outside the kept hits.
        let body = "station stationery statue statute stature statistic static statin stator statehood";
        let rows = SEARCH_LIMIT + 50;
        store
            .write(|w| {
                for _ in 0..rows {
                    w.insert(Table::Messages, obj(json!({"workspaceId":"w","body":body})))?;
                }
                Ok(())
            })
            .unwrap();
        store
            .read(|r| {
                let query = in_w("stat");
                VECTORS_READ.with(|n| n.set(0));
                assert_eq!(r.hits(&query)?.len(), SEARCH_LIMIT);
                // Before, each of the 50 rows outside the cap was read once per word: about 500 more.
                assert_eq!(VECTORS_READ.with(std::cell::Cell::get), rows);
                Ok(())
            })
            .unwrap();
        // The newest rows win the tie, as before.
        let found = found(&store, &in_w("stat"));
        assert_eq!(found.len(), SEARCH_LIMIT);
    }

    /// How many pages of the database `f` read from the file, past this connection's cache.
    pub(super) fn pages_read(conn: &Connection, f: impl FnOnce()) -> i64 {
        use rusqlite::ffi;
        let read = || {
            let (mut now, mut most) = (0, 0);
            // SAFETY: the connection is open and the two counters are this function's own.
            let rc = unsafe {
                ffi::sqlite3_db_status(conn.handle(), ffi::SQLITE_DBSTATUS_CACHE_MISS, &mut now, &mut most, 0)
            };
            assert_eq!(rc, ffi::SQLITE_OK);
            i64::from(now)
        };
        let before = read();
        f();
        read() - before
    }

    // A vector fills pages of its own, and the workspace filter sits behind it in the row. Checking that filter in
    // SQL for each matching word read every vector once per word: a two letter prefix in a large workspace read
    // 2.3 GB to answer from 86 MB.
    #[test]
    fn a_prefix_of_many_words_reads_each_vector_from_the_file_once() {
        let (_store_dir, store_path) = temp_db("search-pages");
        let store = Store::open_for_test(&store_path, &[26u8; 32]).unwrap();
        let long: String = (0..1500).map(|n| format!(" filler{n}")).collect();
        let body = format!("station stationery statue statute stature statistic static statin stator statehood{long}");
        store
            .write(|w| {
                for _ in 0..40 {
                    w.insert(Table::Messages, obj(json!({"workspaceId":"w","body":body})))?;
                }
                Ok(())
            })
            .unwrap();
        store
            .read(|r| {
                let table: i64 = r.conn().query_row(
                    "select count(*) from dbstat where name = 'rank_messages_search_test_body'",
                    [],
                    |row| row.get(0),
                )?;
                assert!(table > 40 * 10, "the vectors are long: {table} pages");
                // Room for a few rows, as the cache of a large workspace has.
                r.conn().pragma_update(None, "cache_size", 100)?;
                let read = pages_read(r.conn(), || assert_eq!(r.hits(&in_w("stat")).unwrap().len(), 40));
                assert!(read < table * 3 / 2, "{read} pages read, of a table of {table}");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn upgrade_ranks_already_indexed_documents_and_keeps_filters_in_step() {
        let (_path_dir, path) = temp_db("search-vector-upgrade");
        let key = [23u8; 32];
        let id = {
            let store = Store::open_for_test(&path, &key).unwrap();
            store
                .write(|w| {
                    w.conn().execute_batch(
                        "drop trigger rank_messages_search_test_body_insert;
                         drop trigger rank_messages_search_test_body_update;
                         drop trigger rank_messages_search_test_body_delete;
                         drop table rank_messages_search_test_body;
                         delete from migrations where name = 'search_test/002-rank-vectors';",
                    )?;
                    w.insert(Table::Messages, obj(json!({"workspaceId":"w","body":"upgrade text"})))
                })
                .unwrap()
        };
        let store = Store::open_for_test(&path, &key).unwrap();
        assert_eq!(found(&store, &in_w("upgrade")).as_slice(), std::slice::from_ref(&id));
        store
            .write(|w| {
                w.patch(Table::Messages, &id, obj(json!({"workspaceId":"other"})))?;
                Ok(())
            })
            .unwrap();
        assert!(found(&store, &in_w("upgrade")).is_empty());
        let query = index().search("body", "upgrade").eq("workspaceId", "other");
        assert_eq!(found(&store, &query), [id]);
    }

    #[test]
    fn every_declared_search_index_is_built_by_its_module() {
        let (_store_dir, store_path) = temp_db("search-plan");
        let store = Store::open_for_test(&store_path, &[20u8; 32]).unwrap();
        let mut declared = 0;
        for &(schema, index) in SEARCH_INDEXES {
            declared += 1;
            assert!(
                SCHEMAS.iter().any(|s| std::ptr::eq(*s, schema)),
                "{}'s schema is not in SCHEMAS",
                index.sql_name()
            );
            if index.keeps_counts() {
                continue; // `words::tests` checks these.
            }
            let words = index.sql_name();
            assert!(
                schema.migrations.iter().any(|m| m.sql.contains(&format!("create table {words} ("))),
                "{words} has no migration in {}'s schema",
                schema.owner()
            );
            let triggers: Vec<(String, String)> = store
                .read(|r| {
                    let mut stmt = r.conn().prepare(
                        "select name, sql from sqlite_master where type = 'trigger' and tbl_name = ?1
                         and name glob ?2 || '_*' order by name",
                    )?;
                    let rows = stmt.query_map((index.table.name(), &words), |row| Ok((row.get(0)?, row.get(1)?)))?;
                    Ok(rows.collect::<rusqlite::Result<_>>()?)
                })
                .unwrap();
            let names: Vec<&str> = triggers.iter().map(|(n, _)| n.as_str()).collect();
            assert_eq!(names, [format!("{words}_delete"), format!("{words}_insert"), format!("{words}_update")]);
            for (name, sql) in &triggers {
                assert!(
                    sql.contains(&format!("doc -> '$.{}'", index.search_field)),
                    "{name} reads another field: {sql}"
                );
            }
            // The plan: each word a range of the words table's key, then each row it names by id, and
            // never a pass over the whole table.
            let mut query = index.search(index.search_field, "ship monday");
            for f in index.filter_fields {
                query = query.eq(f, "x");
            }
            let probes = probes(&engine_query(&query.text).unwrap());
            let (sql, params) = candidates(&query, &probes);
            let plan: Vec<String> = store
                .read(|r| {
                    let mut stmt = r.conn().prepare(&format!("explain query plan {sql}"))?;
                    let rows = stmt.query_map(rusqlite::params_from_iter(params), |row| row.get(3))?;
                    Ok(rows.collect::<rusqlite::Result<_>>()?)
                })
                .unwrap();
            let plan = plan.join("; ");
            assert!(plan.contains("SEARCH r USING PRIMARY KEY (id=?)"), "{plan}");
            assert_eq!(
                plan.matches(&format!("SEARCH scope_{words} USING PRIMARY KEY (scope=? AND lexeme>? AND lexeme<?)"))
                    .count(),
                2,
                "{plan}"
            );
            // It walks only the ids it found, after sorting them once to give each row once.
            let mut scans: Vec<&str> = plan.split("; ").filter(|step| step.contains("SCAN")).collect();
            scans.sort_unstable();
            assert_eq!(scans, ["SCAN (subquery-2)", "SCAN found"], "{plan}");
            assert_eq!(plan.matches("TEMP B-TREE").count(), 1, "{plan}");
            assert!(!plan.contains("LIST SUBQUERY"), "{plan}");
        }
        assert!(declared > 0);
    }

    /// Insert, patch and delete each keep the words, and none of it is in the change log.
    #[test]
    fn the_words_follow_every_write() {
        let (_store_dir, store_path) = temp_db("search-writes");
        let store = Store::open_for_test(&store_path, &[21u8; 32]).unwrap();
        let (a, b) = store
            .write(|w| {
                let a = w.insert(
                    Table::Messages,
                    obj(json!({"workspaceId": "w", "channelId": "c", "body": "Ship the release on Friday"})),
                )?;
                let b =
                    w.insert(Table::Messages, obj(json!({"workspaceId": "w", "channelId": "c", "body": "lunch?"})))?;
                Ok((a, b))
            })
            .unwrap();
        assert_eq!(found(&store, &in_w("ship")), [a.as_str()]);
        assert_eq!(found(&store, &in_w("fri")), [a.as_str()]);
        assert_eq!(found(&store, &in_w("lunch")), [b.as_str()]);

        store.write(|w| w.patch(Table::Messages, &a, obj(json!({"body": "Release moved to Monday"})))).unwrap();
        assert!(found(&store, &in_w("ship")).is_empty());
        assert_eq!(found(&store, &in_w("monday")), [a.as_str()]);
        assert_eq!(words(&store, &a), ["monday", "moved", "release", "to"]);

        // A patch of another field leaves the words as they were; one that removes the body takes them.
        store.write(|w| w.patch(Table::Messages, &a, obj(json!({"channelId": "d"})))).unwrap();
        assert_eq!(words(&store, &a), ["monday", "moved", "release", "to"]);
        store.write(|w| w.patch(Table::Messages, &b, obj(json!({"body": null})))).unwrap();
        assert!(words(&store, &b).is_empty());
        assert!(found(&store, &in_w("lunch")).is_empty());

        assert!(store.write(|w| w.delete(Table::Messages, &a)).unwrap().is_some());
        assert!(found(&store, &in_w("monday")).is_empty());
        assert!(words(&store, &a).is_empty());

        // The log holds the rows' fields and nothing of their words: two inserts of a creation time and
        // three fields each, three patches and a tombstone.
        let (ops, _) = store.ops_since(0, 1000).unwrap();
        assert_eq!(ops.len(), 12);
        let fields = ["_creationTime", "workspaceId", "channelId", "body", "_deleted"];
        assert!(ops.iter().all(|op| op.table == Table::Messages.number() && fields.contains(&op.field.as_str())));
    }

    /// A search reads the words of its workspace and does not look at the rows again, so the words must go with the row.
    #[test]
    fn a_row_that_changes_workspace_is_found_in_the_new_one_only() {
        let (_dir, path) = temp_db("search-moves");
        let store = Store::open_for_test(&path, &[7u8; 32]).unwrap();
        for index in crate::schema::search_indexes() {
            let (field, scope) = (index.search_field, index.scope_field());
            let ids_in = |place: &str| found(&store, &index.search(field, "quokka").eq(scope, place));
            let id = store.write(|w| w.insert(index.table, obj(json!({field: "a quokka", scope: "old"})))).unwrap();
            assert_eq!((ids_in("old"), ids_in("new")), (vec![id.clone()], vec![]), "{}", index.name);
            store.write(|w| w.patch(index.table, &id, obj(json!({scope: "new"})))).unwrap();
            assert_eq!((ids_in("old"), ids_in("new")), (vec![], vec![id.clone()]), "{}", index.name);
            store.write(|w| w.delete(index.table, &id)).unwrap();
            assert_eq!((ids_in("old"), ids_in("new")), (vec![], vec![]), "{}", index.name);
        }
    }

    /// Changes applied from another device keep the words as that device's own writes do.
    #[test]
    fn a_change_from_another_device_is_found() {
        let (_a_dir, a_path) = temp_db("search-sync-a");
        let a = Store::open_for_test(&a_path, &[22u8; 32]).unwrap();
        let (_b_dir, b_path) = temp_db("search-sync-b");
        let b = Store::open_for_test(&b_path, &[23u8; 32]).unwrap();
        let id = a
            .write(|w| w.insert(Table::Messages, obj(json!({"workspaceId": "w", "body": "Ship it on Friday"}))))
            .unwrap();
        sync(&a, &b);
        assert_eq!(found(&b, &in_w("friday")), [id.as_str()]);
        a.write(|w| w.patch(Table::Messages, &id, obj(json!({"body": "Ship it on Monday"})))).unwrap();
        sync(&a, &b);
        assert!(found(&b, &in_w("friday")).is_empty());
        assert_eq!(found(&b, &in_w("monday")), [id.as_str()]);
        a.write(|w| w.delete(Table::Messages, &id)).unwrap();
        sync(&a, &b);
        assert!(found(&b, &in_w("monday")).is_empty());
        assert!(words(&b, &id).is_empty());
        assert_eq!(b.ops_since(0, 1000).unwrap().0, a.ops_since(0, 1000).unwrap().0);
    }

    /// The migration fills the words table from the rows already there.
    #[test]
    fn rows_from_before_the_index_are_found() {
        let (_path_dir, path) = temp_db("search-backfill");
        let key = [24u8; 32];
        let (old, older) = {
            let store = Store::open_for_test(&path, &key).unwrap();
            store
                .write(|w| {
                    // As a database from before the index: no words table, no triggers, no record of it.
                    w.conn().execute_batch(
                        "drop trigger messages_search_test_body_insert;
                         drop trigger messages_search_test_body_update;
                         drop trigger messages_search_test_body_delete;
                         drop table messages_search_test_body;
                         delete from migrations where name = 'search_test/001-message-bodies';",
                    )?;
                    let old =
                        w.insert(Table::Messages, obj(json!({"workspaceId": "w", "body": "Older than the index"})))?;
                    let older = w.insert(Table::Messages, obj(json!({"workspaceId": "w", "body": "older still"})))?;
                    w.insert(Table::Messages, obj(json!({"workspaceId": "w"})))?;
                    Ok((old, older))
                })
                .unwrap()
        };
        let store = Store::open_for_test(&path, &key).unwrap();
        assert_eq!(found(&store, &in_w("older")), [older, old.clone()]);
        assert_eq!(words(&store, &old), ["index", "older", "than", "the"]);
    }

    /// Filters as sql.ts compare: undefined is a missing field, null only a null one, numbers by value.
    #[test]
    fn filters_as_todays_compare() {
        let (_store_dir, store_path) = temp_db("search-filters");
        let store = Store::open_for_test(&store_path, &[25u8; 32]).unwrap();
        let rows = [
            json!({"workspaceId": "w", "channelId": "c", "body": "alpha"}),
            json!({"workspaceId": "w", "body": "alpha"}),
            json!({"workspaceId": "w", "channelId": null, "body": "alpha"}),
            json!({"workspaceId": "v", "channelId": "c", "body": "alpha"}),
            json!({"channelId": 1, "body": "alpha"}),
            json!({"workspaceId": null, "channelId": {"y": [1, 2], "x": 1.5}, "body": "alpha"}),
            json!({"workspaceId": "w", "channelId": "C", "body": "alpha"}),
        ];
        let ids: Vec<String> =
            store.write(|w| rows.iter().map(|r| w.insert(Table::Messages, obj(r.clone()))).collect()).unwrap();
        let of = |picked: &[usize]| picked.iter().map(|&i| ids[i].clone()).collect::<Vec<_>>();
        let alpha = || index().search("body", "alpha");
        assert_eq!(found(&store, &alpha()), of(&[6, 5, 4, 3, 2, 1, 0]));
        assert_eq!(found(&store, &alpha().eq("workspaceId", "w")), of(&[6, 2, 1, 0]));
        assert_eq!(found(&store, &alpha().eq("workspaceId", "w").eq("channelId", "c")), of(&[0]));
        assert_eq!(found(&store, &alpha().eq("workspaceId", "w").eq("channelId", Value::Null)), of(&[1]));
        assert_eq!(found(&store, &alpha().eq("workspaceId", "w").eq_null("channelId")), of(&[2]));
        assert_eq!(found(&store, &alpha().eq("workspaceId", Value::Null)), of(&[4]));
        assert_eq!(found(&store, &alpha().eq_null("workspaceId")), of(&[5]));
        assert_eq!(found(&store, &alpha().eq("channelId", 1.0)), of(&[4]));
        assert_eq!(found(&store, &alpha().eq("channelId", json!({"x": 1.5, "y": [1.0, 2]}))), of(&[5]));
        assert_eq!(found(&store, &alpha().eq("channelId", json!({"x": 1.5}))), of(&[]));
        // A second eq on a field replaces the first.
        assert_eq!(found(&store, &alpha().eq("workspaceId", "v").eq("workspaceId", "w")), of(&[6, 2, 1, 0]));

        let mistake = |q: SearchQuery| store.read(|r| r.search(&q).map(|_| ())).unwrap_err().to_string();
        assert_eq!(
            mistake(alpha().eq("body", "x")),
            "messages.search_test_body: body is not one of the index's filter fields"
        );
        assert_eq!(
            mistake(index().search("title", "alpha")),
            "messages.search_test_body: search on title where the index searches body"
        );
        assert_eq!(
            SearchIndex::get(Table::Messages, "search_title").unwrap_err().to_string(),
            "Search index \"search_title\" is not declared on \"messages\""
        );
    }

    #[test]
    fn raw_nul_filters_refuse_only_when_search_has_words() {
        let (_store_dir, store_path) = temp_db("search-nul-filter");
        let store = Store::open_for_test(&store_path, &[36u8; 32]).unwrap();
        let id = store
            .write(|w| w.insert(Table::Messages, obj(json!({"workspaceId":"w","channelId":"c","body":"alpha"}))))
            .unwrap();
        let log = store.ops_since(0, 10000).unwrap();
        for value in [json!("c\u{0}"), json!(["c\u{0}"]), json!({"bad\u{0}key":"c"})] {
            for text in ["alpha", "no_matches"] {
                let query = in_w(text).eq("channelId", value.clone());
                let error = store.read(|r| r.search(&query).map(|_| ())).unwrap_err();
                assert!(error.to_string().contains("U+0000"), "{error:#}");
            }
            for text in ["", "!!!"] {
                assert!(found(&store, &in_w(text).eq("channelId", value.clone())).is_empty());
            }
        }
        assert!(found(&store, &in_w("alpha").eq("channelId", r"c\u0000")).is_empty());
        assert_eq!(found(&store, &in_w("alpha").eq("channelId", "c\u{0}").eq("channelId", "c")), [id]);
        let wrong_field = in_w("alpha").eq("channelId", "c\u{0}").eq("body", "x");
        let error = store.read(|r| r.search(&wrong_field).map(|_| ())).unwrap_err();
        assert!(error.to_string().contains("not one of the index's filter fields"));
        assert_eq!(store.ops_since(0, 10000).unwrap(), log);
    }

    /// At most 1024 rows, and a `.filter()` after the search sees only those.
    #[test]
    fn at_most_1024_rows_and_a_filter_sees_only_those() {
        let (_store_dir, store_path) = temp_db("search-limit");
        let store = Store::open_for_test(&store_path, &[26u8; 32]).unwrap();
        let ids: Vec<String> = store
            .write(|w| {
                (0..1100)
                    .map(|n| {
                        w.insert(Table::Messages, obj(json!({"workspaceId": "w", "n": n, "body": "status update"})))
                    })
                    .collect()
            })
            .unwrap();
        let newest: Vec<String> = ids.iter().rev().cloned().collect();
        assert_eq!(found(&store, &in_w("status")), newest[..SEARCH_LIMIT]);
        let (early, take) = store
            .read(|r| {
                let early = r
                    .search(&in_w("status"))?
                    .filter(|d| d["n"].as_i64().unwrap() < 100)
                    .visible_page(&anyone(), &all, usize::MAX)
                    .0;
                let take = r.search(&in_w("update"))?.visible_take(&anyone(), &all, 3);
                Ok((early.into_iter().map(Visible::into_inner).collect::<Vec<_>>(), take))
            })
            .unwrap();
        let early: Vec<i64> = early.iter().map(|d| d["n"].as_i64().unwrap()).collect();
        assert_eq!(early, (76..100).rev().collect::<Vec<_>>());
        assert_eq!(
            take.iter().map(|d| d.get()["n"].clone()).collect::<Vec<_>>(),
            [json!(1099), json!(1098), json!(1097)]
        );
    }

    /// No words, or only words the parser drops, find nothing, and the read is still noted.
    #[test]
    fn a_search_without_words_finds_nothing() {
        let (_store_dir, store_path) = temp_db("search-empty");
        let store = Store::open_for_test(&store_path, &[27u8; 32]).unwrap();
        let ws = store
            .write(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                w.insert(Table::Messages, obj(json!({"workspaceId": ws, "body": "_ !!! — anything"})))?;
                Ok(ws)
            })
            .unwrap();
        for text in ["", "  ", "!!!", "—", "_", "__ _"] {
            let (n, reads) = store
                .read_tracked(|r| {
                    Ok(r.search(&index().search("body", text))?.visible_page(&anyone(), &all, 10).0.len())
                })
                .unwrap();
            assert_eq!(n, 0, "{text:?}");
            assert_eq!(reads.0.keys().collect::<Vec<_>>(), ["global"], "{text:?}");
            let (_, pinned) = store
                .read_tracked(|r| {
                    Ok(r.search(&index().search("body", text).eq("workspaceId", ws.as_str()))?
                        .visible_page(&anyone(), &all, 10)
                        .0
                        .len())
                })
                .unwrap();
            assert_eq!(pinned.0.keys().collect::<Vec<_>>(), [&format!("ws:{ws}")], "{text:?}");
        }
    }

    /// Each word of the search is a prefix of a word in the row, in any case; any word will do.
    #[test]
    fn words_match_as_prefixes() {
        let (_store_dir, store_path) = temp_db("search-prefix");
        let store = Store::open_for_test(&store_path, &[28u8; 32]).unwrap();
        let bodies = [
            "shipping the new release",
            "Relationship goals",
            "Café au lait",
            "foo-bar baz",
            "mail rohan@example.com today",
            "Москва зимой",
        ];
        let ids: Vec<String> = store
            .write(|w| {
                bodies.iter().map(|b| w.insert(Table::Messages, obj(json!({"workspaceId": "w", "body": b})))).collect()
            })
            .unwrap();
        let of = |picked: &[usize]| picked.iter().map(|&i| ids[i].clone()).collect::<Vec<_>>();
        assert_eq!(found(&store, &in_w("ship")), of(&[0]));
        assert_eq!(found(&store, &in_w("SHIP")), of(&[0]));
        assert_eq!(found(&store, &in_w("hip")), of(&[]));
        assert_eq!(found(&store, &in_w("rel")), of(&[1, 0]));
        assert_eq!(found(&store, &in_w("ship zebra")), of(&[0]));
        assert_eq!(found(&store, &in_w("lait, rel")), of(&[2, 1, 0]));
        assert_eq!(found(&store, &in_w("CAF")), of(&[2]));
        assert_eq!(found(&store, &in_w("bar")), of(&[3]));
        assert_eq!(found(&store, &in_w("rohan")), of(&[4]));
        assert_eq!(found(&store, &in_w("моск")), of(&[5]));
        assert_eq!(found(&store, &in_w("zebra")), of(&[]));
    }

    /// Best match first, then the newest, then (where Postgres leaves it open) the greater id.
    #[test]
    fn best_first_then_newest() {
        let (_store_dir, store_path) = temp_db("search-order");
        let store = Store::open_for_test(&store_path, &[29u8; 32]).unwrap();
        let ids: Vec<String> = store
            .write(|w| {
                ["ship ship ship", "ship", "ship", "ship it", "shipping ships"]
                    .iter()
                    .map(|b| w.insert(Table::Messages, obj(json!({"workspaceId": "w", "body": b}))))
                    .collect()
            })
            .unwrap();
        let q = engine_query("ship").unwrap();
        let ranks: Vec<f32> =
            ["ship ship ship", "ship", "shipping ships"].iter().map(|b| rank(&to_tsvector(b), &q)).collect();
        assert!(ranks[2] > ranks[0] && ranks[0] > ranks[1], "{ranks:?}");
        let order: Vec<String> = [4, 0, 3, 2, 1].iter().map(|&i| ids[i].clone()).collect();
        assert_eq!(found(&store, &in_w("ship")), order);

        // Two rows from another device made at the same moment, equal in rank.
        let mut clock = Clock::new(7);
        let mut ops = Vec::new();
        for id in ["tie-a", "tie-b"] {
            for (field, value) in [("_creationTime", json!(5.5)), ("workspaceId", json!("t")), ("body", json!("ship"))]
            {
                let hlc = clock.now().encode();
                ops.push(Op {
                    hlc,
                    table: Table::Messages.number(),
                    id: id.into(),
                    field: field.into(),
                    value: Some(value),
                });
            }
        }
        store.write(|w| w.apply(&ops)).unwrap();
        assert_eq!(found(&store, &index().search("body", "ship").eq("workspaceId", "t")), ["tie-b", "tie-a"]);
    }

    /// Only the first 100 000 characters of a field are searched, counted as characters, not bytes.
    #[test]
    fn only_the_first_100000_characters_are_searched() {
        let (_store_dir, store_path) = temp_db("search-cut");
        let store = Store::open_for_test(&store_path, &[30u8; 32]).unwrap();
        let id = store
            .write(|w| {
                let body = format!("{}zebra", "aé ".repeat(33_332));
                w.insert(Table::Messages, obj(json!({"workspaceId": "w", "body": body})))
            })
            .unwrap();
        assert_eq!(found(&store, &in_w("zebr")), [id.as_str()]);
        assert!(found(&store, &in_w("zebra")).is_empty());
        assert_eq!(words(&store, &id), ["aé", "zebr"]);
    }

    /// A search pinned to a workspace is woken by a write to a row in it, and only by such a write.
    #[test]
    fn a_write_in_the_range_wakes_the_search() {
        let (_store_dir, store_path) = temp_db("search-track");
        let store = Store::open_for_test(&store_path, &[31u8; 32]).unwrap();
        let (ws, other) = store
            .write(|w| {
                Ok((
                    w.insert(Table::Workspaces, obj(json!({"name": "S"})))?,
                    w.insert(Table::Workspaces, obj(json!({"name": "T"})))?,
                ))
            })
            .unwrap();
        let search = index().search("body", "ship").eq("workspaceId", ws.as_str());
        let (n, reads) =
            store.read_tracked(|r| Ok(r.search(&search)?.visible_page(&anyone(), &all, 10).0.len())).unwrap();
        assert_eq!(n, 0);
        let scope = format!("ws:{ws}");
        assert_eq!(reads.0.keys().collect::<Vec<_>>(), [&scope]);
        assert!(reads.0[&scope].contains("messages"));

        let (_, here) = store
            .write_tracked(|w| w.insert(Table::Messages, obj(json!({"workspaceId": ws, "body": "Ship it"}))))
            .unwrap();
        assert!(here.0.get(&scope).is_some_and(|t| t.contains("messages")));
        let (_, elsewhere) = store
            .write_tracked(|w| w.insert(Table::Messages, obj(json!({"workspaceId": other, "body": "Ship it"}))))
            .unwrap();
        assert!(!elsewhere.0.contains_key(&scope));

        // Pinned to nothing, it notes the rows it gives, each by its workspace.
        let (n, reads) = store
            .read_tracked(|r| Ok(r.search(&index().search("body", "ship"))?.visible_page(&anyone(), &all, 10).0.len()))
            .unwrap();
        assert_eq!(n, 2);
        let mut both = [scope, format!("ws:{other}")];
        both.sort();
        assert_eq!(reads.0.keys().collect::<Vec<_>>(), [&both[0], &both[1]]);
    }

    #[test]
    fn the_text_form_reads_back() {
        assert_eq!(quoted(r"'a''b':1 'c\\d':2,3 'é':4"), ["a'b", r"c\d", "é"]);
        assert_eq!(quoted("'''':* | ( 'x':* & 'y' )"), ["'", "x", "y"]);
        assert_eq!(successor("ab").as_deref(), Some("ac"));
        assert_eq!(successor("a\u{10ffff}").as_deref(), Some("b"));
        assert_eq!(successor("\u{d7ff}").as_deref(), Some("\u{e000}"));
        assert_eq!(successor("\u{10ffff}"), None);
        assert_eq!(probes(&engine_query("ship shipping SHIRT shi ab-c").unwrap()), ["ab", "c", "shi"]);
        assert_eq!(indexed_text(None).unwrap(), "");
        assert_eq!(indexed_text(Some("null")).unwrap(), "");
        assert_eq!(indexed_text(Some(r#""a\nb""#)).unwrap(), "a\nb");
    }

    /// On every text search case Postgres answered (krnl-core), the lexemes read back are Postgres's,
    /// and each document Postgres matched has a lexeme a probe of the query begins: the words table
    /// misses none of them.
    #[test]
    fn the_words_table_misses_no_match() {
        const CASES: &str = include_str!("../../krnl-core/src/text_search_cases.json");
        let cases: Vec<Value> = serde_json::from_str(CASES).unwrap();
        let mut matched = 0;
        for case in &cases {
            let (doc, text, vector) = (case[0].as_str().unwrap(), case[1].as_str().unwrap(), case[2].as_str().unwrap());
            let theirs = quoted(vector);
            // Postgres made each case's vector without the cut at 100 000 characters.
            if doc.chars().count() <= SEARCH_INDEX_CHARS {
                assert_eq!(lexemes(&to_tsvector(doc)), theirs, "{doc:?}");
            }
            if case[4] == json!(true) {
                matched += 1;
                let probes = probes(&engine_query(text).unwrap());
                assert!(theirs.iter().any(|l| probes.iter().any(|p| l.starts_with(p.as_str()))), "{doc:?} {text:?}");
            }
        }
        assert!(matched > 100, "{matched}");
    }

    /// The same documents and searches as Postgres running today's engine's SQL
    /// (krnl/tools/search-index-cases.mjs): the same ids in the same order.
    #[test]
    fn answers_as_postgres() {
        const CASES: &str = include_str!("search_cases.json");
        let cases: Value = serde_json::from_str(CASES).unwrap();
        let (_store_dir, store_path) = temp_db("search-oracle");
        let store = Store::open_for_test(&store_path, &[32u8; 32]).unwrap();
        let mut clock = Clock::new(9);
        let mut ops = Vec::new();
        for doc in cases["docs"].as_array().unwrap() {
            let id = doc[0].as_str().unwrap();
            let mut fields = vec![("_creationTime".to_owned(), doc[1].clone())];
            fields.extend(doc[2].as_object().unwrap().iter().map(|(k, v)| (k.clone(), v.clone())));
            for (field, value) in fields {
                let hlc = clock.now().encode();
                ops.push(Op { hlc, table: Table::Messages.number(), id: id.into(), field, value: Some(value) });
            }
        }
        store.write(|w| w.apply(&ops)).unwrap();
        let searches = cases["searches"].as_array().unwrap();
        let mut rows = 0;
        for case in searches {
            let mut query = index().search("body", case[0].as_str().unwrap());
            for f in case[1].as_array().unwrap() {
                let (field, value) = (f[0].as_str().unwrap(), &f[1]);
                query = match value {
                    Value::Object(o) if o.contains_key("$undefined") => query.eq(field, Value::Null),
                    Value::Null => query.eq_null(field),
                    v => query.eq(field, v.clone()),
                };
            }
            let even = case[3] == json!("even");
            let got: Vec<String> = store
                .read(|r| {
                    let walk = r.search(&query)?.filter(|d| !even || d["n"].as_i64().unwrap() % 2 == 0);
                    let rows = match case[2].as_u64() {
                        Some(n) => walk.visible_take(&anyone(), &all, n as usize),
                        None => walk.visible_page(&anyone(), &all, usize::MAX).0,
                    };
                    Ok(rows.iter().map(|d| d.get()["_id"].as_str().unwrap().to_owned()).collect())
                })
                .unwrap();
            let want: Vec<String> = serde_json::from_value(case[4].clone()).unwrap();
            assert_eq!(got, want, "{case}");
            rows += want.len();
        }
        assert!(searches.len() >= 300 && rows > 3000, "{} searches, {rows} rows", searches.len());
    }

    /// Search as you type over 50 000 messages in one workspace. Run it built for release:
    /// `cargo test --release -p krnl-store search_as_you_type -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn search_as_you_type_over_50000_messages() {
        const COMMON: &[&str] = &[
            "the", "a", "to", "and", "is", "it", "we", "on", "for", "this", "that", "in", "of", "you", "i", "be",
            "with", "at", "can", "will", "ship", "release", "friday", "monday", "review", "merge", "build", "test",
            "deploy", "issue", "board", "doc", "search", "index", "fix", "bug", "update", "status", "meeting", "today",
            "tomorrow", "please", "thanks", "done", "shipping", "shipped", "shirt", "she", "show", "should",
        ];
        const SYLLABLES: &[&str] =
            &["ka", "ro", "shi", "ta", "ne", "mo", "ri", "su", "lo", "pe", "an", "ex", "qu", "zi", "ve", "da"];
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = move |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % n as u64) as usize
        };
        let vocabulary: Vec<String> =
            (0..5000).map(|_| (0..2 + next(3)).map(|_| SYLLABLES[next(SYLLABLES.len())]).collect()).collect();
        let bodies: Vec<String> = (0..50_000)
            .map(|_| {
                let words: Vec<&str> = (0..3 + next(25))
                    .map(|_| match next(2) {
                        // Common words, the first ones most often.
                        0 => {
                            let upto = next(COMMON.len()) + 1;
                            COMMON[next(upto)]
                        }
                        _ => vocabulary[next(vocabulary.len())].as_str(),
                    })
                    .collect();
                words.join(" ")
            })
            .collect();
        let chars: usize = bodies.iter().map(|b| b.chars().count()).sum();
        let (_store_dir, store_path) = temp_db("search-speed");
        let store = Store::open_for_test(&store_path, &[33u8; 32]).unwrap();
        let start = std::time::Instant::now();
        store
            .write(|w| {
                for b in &bodies {
                    w.insert(Table::Messages, obj(json!({"workspaceId": "w", "channelId": "c", "body": b})))?;
                }
                Ok(())
            })
            .unwrap();
        println!("50 000 messages ({} characters on average) written in {:?}", chars / 50_000, start.elapsed());
        for text in ["sh", "shi", "ship", "th", "the", "re", "rel", "release fr", "kashi", "zz", "s"] {
            let start = std::time::Instant::now();
            let n = store.read(|r| Ok(r.search(&in_w(text))?.visible_take(&anyone(), &all, 10).len())).unwrap();
            let took = start.elapsed();
            let probes = probes(&engine_query(text).unwrap());
            let read: i64 = store
                .read(|r| {
                    let mut rows = 0;
                    for p in &probes {
                        let sql = format!(
                            "select count(distinct id) from {} where lexeme >= ?1 and lexeme < ?2",
                            index().sql_name()
                        );
                        rows += r.conn().query_row(&sql, (p, successor(p)), |row| row.get::<_, i64>(0))?;
                    }
                    Ok(rows)
                })
                .unwrap();
            let start = std::time::Instant::now();
            let tsquery = engine_query(text).unwrap();
            let matched = store
                .read(|r| {
                    let (sql, params) = candidates(&in_w(text), &probes);
                    let mut stmt = r.conn().prepare(&sql)?;
                    let mut rows = stmt.query(rusqlite::params_from_iter(params))?;
                    let mut matched = 0;
                    while let Some(row) = rows.next()? {
                        #[cfg(test)]
                        tests::VECTORS_READ.with(|n| n.set(n.get() + 1));
                        let vector: TsVector = serde_json::from_str(row.get_ref(2)?.as_str()?)?;
                        matched += usize::from(matches(&vector, &tsquery));
                    }
                    Ok(matched)
                })
                .unwrap();
            println!(
                "{text:>12}: {read} candidates, {matched} match, first {n} in {took:?}; vector scan and match {:?}",
                start.elapsed()
            );
        }
    }
}
