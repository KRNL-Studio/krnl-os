//! How a search index keeps its words: which rows have each word and how often, and nothing else.
//!
//! The words of a search are joined by OR, and `ts_rank` of such a query only adds up how often each word occurs. So
//! reading the postings of the words ranks every row that has one, and no row is read to be ranked. A phrase is the one
//! thing that needs to know where words are (`launch_date` is one, launch and then date). The rows that could hold it
//! are few, and their text is read again.
//!
//! - `find_rows_<table>` numbers a table's rows and keeps what a search sorts and filters them by.
//! - `find_words_<table>_<name>` has one posting for each word of each row of an index: the scope, the word, the row,
//!   and how many times.
//! - `find_scopes`, shared by all, numbers the workspaces and people that rows belong to.
//!
//! The numbers matter: a posting is about 20 bytes, where one with the two ids it stands for is about 90.
//!
//! An index's first filter is its scope, the workspace or the person, and every search names it. A row whose scope is
//! not a string is not indexed, since no search could ask for it.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, PoisonError};

use anyhow::{Context, Result};
use krnl_core::text_search::{matches, more_rank, rank, to_tsvector, TsQuery, TsVector};
use rusqlite::functions::FunctionFlags;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, Statement};
use serde_json::value::RawValue;

use super::{filters, indexed_text, successor, Best, Hit, SearchIndex, SearchQuery, Split, SEARCH_LIMIT};
use crate::schema::Migration;
use crate::Store;

/// The rows that match, best first, at most `SEARCH_LIMIT`.
pub(super) fn hits(conn: &Connection, query: &SearchQuery, scope: &str, asked: &TsQuery) -> Result<Vec<Hit>> {
    let (index, table) = (query.index.sql_name(), query.index.table.name());
    let scope: Option<i64> = conn
        .prepare_cached("select n from find_scopes where value = ?1")?
        .query_row([scope], |r| r.get(0))
        .optional()?;
    let Some(scope) = scope else { return Ok(Vec::new()) };

    let words = asked.words();
    let phrases = asked.has_phrase();
    let mut ranks: HashMap<i64, f32> = HashMap::new();
    // Which of the words each row has, for a phrase.
    let mut held: HashMap<i64, Vec<usize>> = HashMap::new();
    for (i, word) in words.iter().enumerate() {
        // In the order of the key, which is the order `ts_rank` adds a row's words up in.
        let from = format!("select n, times from find_words_{index} where scope = ?1 and lexeme >= ?2");
        let end = successor(word);
        let (mut stmt, mut rows);
        match &end {
            Some(end) => {
                stmt = conn.prepare_cached(&format!("{from} and lexeme < ?3 order by lexeme, n"))?;
                rows = stmt.query((scope, word, end))?;
            }
            None => {
                stmt = conn.prepare_cached(&format!("{from} order by lexeme, n"))?;
                rows = stmt.query((scope, word))?;
            }
        }
        while let Some(row) = rows.next()? {
            let n = row.get(0)?;
            let rank = ranks.entry(n).or_default();
            *rank = more_rank(*rank, row.get(1)?);
            if phrases {
                let held = held.entry(n).or_default();
                if held.last() != Some(&i) {
                    held.push(i);
                }
            }
        }
    }
    let mut unsure = Vec::new();
    if phrases {
        ranks.retain(|n, _| {
            let has = |word: &str| words.binary_search(&word).is_ok_and(|i| held[n].contains(&i));
            if asked.ranks_by_count() && asked.met(&has, false) {
                return true;
            }
            if asked.met(&has, true) {
                unsure.push(*n);
            }
            false
        });
    }
    for rank in ranks.values_mut() {
        *rank /= words.len() as f32;
    }
    if !unsure.is_empty() {
        let mut stmt = conn.prepare_cached(&format!(
            "select r.n, t.doc from json_each(?1) j cross join find_rows_{table} r on r.n = j.value
             cross join {table} t on t.id = r.id"
        ))?;
        let mut rows = stmt.query([numbers(&mut unsure)?])?;
        while let Some(row) = rows.next()? {
            // SQLite's own `->` has it read every field.
            let fields: BTreeMap<String, &RawValue> = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
            let text = fields.get(query.index.search_field).map(|text| text.get());
            let vector = TsVector::asked(&indexed_text(text)?, asked);
            if matches(&vector, asked) {
                // `+ 0.0` makes a negative zero positive, as Postgres orders the two as equal.
                ranks.insert(row.get(0)?, rank(&vector, asked) + 0.0);
            }
        }
    }

    let wanted: Vec<_> = filters(query).collect();
    let mut found: Vec<i64> = ranks.keys().copied().collect();
    if wanted.is_empty() && found.len() > SEARCH_LIMIT {
        // Rows that rank the same go by age, so every row that ties with the last one shown is read too.
        found.select_nth_unstable_by(SEARCH_LIMIT - 1, |a, b| ranks[b].total_cmp(&ranks[a]));
        let last = ranks[&found[SEARCH_LIMIT - 1]];
        found.retain(|n| ranks[n] >= last);
    }
    let columns: String = wanted.iter().map(|(field, _)| format!(", r.filter_{field}")).collect();
    let mut stmt = conn.prepare_cached(&format!(
        "select r.n, r.id, r.created{columns} from json_each(?1) j cross join find_rows_{table} r on r.n = j.value"
    ))?;
    let mut rows = stmt.query([numbers(&mut found)?])?;
    let mut best = Best::default();
    'rows: while let Some(row) = rows.next()? {
        for (i, (_, want)) in wanted.iter().enumerate() {
            if !want.admits(row.get_ref(3 + i)?.as_str_or_null()?)? {
                continue 'rows;
            }
        }
        best.add(Hit { rank: ranks[&row.get(0)?], id: row.get(1)?, created: row.get(2)? });
    }
    Ok(best.first())
}

/// Row numbers for `json_each`, in the order the rows are kept.
fn numbers(of: &mut [i64]) -> Result<String> {
    of.sort_unstable();
    Ok(serde_json::to_string(of)?)
}

/// Each word of a field and how often it occurs, as the triggers read it: `{"word": times}`.
fn as_json<'a>(counts: impl Iterator<Item = (&'a str, u32)>) -> Result<String> {
    Ok(serde_json::to_string(&counts.collect::<BTreeMap<_, _>>())?)
}

/// What the triggers call.
pub(super) fn register(conn: &Connection, split: Arc<Split>) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_INNOCUOUS;
    let failed = |e: anyhow::Error| rusqlite::Error::UserFunctionError(e.into());
    let kept = split.clone();
    conn.create_scalar_function("krnl_search_counts", 1, flags, move |ctx| {
        let words = || as_json(kept.vector(ctx.get_raw(0).as_str_or_null()?)?.counts());
        words().map_err(failed)
    })?;
    // The words that occur another number of times in the new text, none when they are gone.
    conn.create_scalar_function("krnl_search_changes", 2, flags, move |ctx| {
        let changes = || -> Result<String> {
            let [old, new] = [ctx.get_raw(0).as_str_or_null()?, ctx.get_raw(1).as_str_or_null()?];
            if old == new {
                return Ok("{}".to_owned());
            }
            let (old, new) = (split.vector(old)?, split.vector(new)?);
            let (old, new): (BTreeMap<_, _>, BTreeMap<_, _>) = (old.counts().collect(), new.counts().collect());
            let gone = old.keys().filter(|word| !new.contains_key(*word)).map(|word| (*word, 0));
            let other = new.iter().filter(|(word, times)| old.get(*word) != Some(times)).map(|(w, n)| (*w, *n));
            as_json(gone.chain(other))
        };
        changes().map_err(failed)
    })
}

/// A table and the indexes on it. They share its numbered rows and its triggers.
struct Kept {
    table: &'static str,
    indexes: Vec<&'static SearchIndex>,
}

/// Every table with an index that keeps counts.
fn kept() -> Vec<Kept> {
    let mut all: Vec<Kept> = Vec::new();
    for index in crate::schema::search_indexes().filter(|i| i.keeps_counts()) {
        let table = index.table.name();
        match all.iter_mut().find(|kept| kept.table == table) {
            Some(kept) => kept.indexes.push(index),
            None => all.push(Kept { table, indexes: vec![index] }),
        }
    }
    all
}

impl Kept {
    fn named(table: &str) -> Result<Kept> {
        kept().into_iter().find(|kept| kept.table == table).context("a table that this build has")
    }

    /// The field that says whose a row is, the same for each index of a table (`a_search_and_a_write_seek`).
    fn scope(&self) -> &'static str {
        self.indexes[0].scope_field()
    }

    /// The other fields that a search of one of the indexes filters by.
    fn filters(&self) -> Vec<&'static str> {
        let mut all: Vec<_> = self.indexes.iter().flat_map(|i| i.other_filters()).copied().collect();
        all.sort_unstable();
        all.dedup();
        all
    }

    fn each_filter(&self, text: impl Fn(&str) -> String) -> String {
        self.filters().into_iter().map(text).collect()
    }

    fn tables(&self) -> String {
        let table = self.table;
        let mut sql = format!(
            "create table find_rows_{table} (n integer primary key, id text not null unique, scope integer not null,
                 created real not null{});",
            self.each_filter(|f| format!(", filter_{f} text"))
        );
        for index in &self.indexes {
            sql += &format!(
                "create table find_words_{} (scope integer not null, lexeme text not null, n integer not null,
                     times integer not null, primary key (scope, lexeme, n)) without rowid;",
                index.sql_name()
            );
        }
        sql
    }

    /// Where a row's postings are, once `lexeme` is given too: the whole key, so nothing else is passed over.
    fn postings_of(&self, id: &str) -> String {
        let table = self.table;
        format!(
            "scope = (select scope from find_rows_{table} where id = {id})
                 and n = (select n from find_rows_{table} where id = {id})"
        )
    }

    /// The triggers that keep the indexes in step with every write to the table, however the write arrives. They keep
    /// the rows that are in `find_rows_<table>`, and do nothing for one that is not.
    fn triggers(&self) -> String {
        let (table, scope) = (self.table, self.scope());
        let mut put = format!(
            "insert into find_scopes (value) select new.doc ->> '$.{scope}'
                 where json_type(new.doc, '$.{scope}') = 'text'
                 and not exists (select 1 from find_scopes where value = new.doc ->> '$.{scope}');
             insert into find_rows_{table} (id, scope, created{})
                 select new.id, n, new.created{} from find_scopes
                 where value = new.doc ->> '$.{scope}' and json_type(new.doc, '$.{scope}') = 'text';",
            self.each_filter(|f| format!(", filter_{f}")),
            self.each_filter(|f| format!(", new.doc -> '$.{f}'")),
        );
        let (mut take, mut change, mut changed) = (String::new(), String::new(), Vec::new());
        for index in &self.indexes {
            let (name, field) = (index.sql_name(), index.search_field);
            put += &format!(
                "insert into find_words_{name} (scope, lexeme, n, times)
                     select r.scope, w.key, r.n, w.value from find_rows_{table} r
                     cross join json_each(krnl_search_counts(new.doc -> '$.{field}')) w where r.id = new.id;"
            );
            take += &format!(
                "delete from find_words_{name} where {}
                     and lexeme in (select key from json_each(krnl_search_counts(old.doc -> '$.{field}')));",
                self.postings_of("old.id")
            );
            let changes = format!("json_each(krnl_search_changes(old.doc -> '$.{field}', new.doc -> '$.{field}'))");
            change += &format!(
                "delete from find_words_{name} where {} and lexeme in (select key from {changes} where value = 0);
                 insert into find_words_{name} (scope, lexeme, n, times)
                     select r.scope, w.key, r.n, w.value from find_rows_{table} r cross join {changes} w
                     where r.id = new.id and w.value > 0
                     on conflict (scope, lexeme, n) do update set times = excluded.times;",
                self.postings_of("new.id")
            );
            changed.push(format!("old.doc -> '$.{field}' is not new.doc -> '$.{field}'"));
        }
        take += &format!("delete from find_rows_{table} where id = old.id;");
        let same_scope = format!("old.doc -> '$.{scope}' is new.doc -> '$.{scope}'");
        format!(
            "create trigger find_{table}_insert after insert on {table} begin {put} end;
             create trigger find_{table}_delete after delete on {table} begin {take} end;
             create trigger find_{table}_scope after update of doc on {table} when not ({same_scope})
             begin {take} {put} end;
             create trigger find_{table}_words after update of doc on {table} when {same_scope} and ({})
             begin {change} end;
             create trigger find_{table}_row after update of created, doc on {table}
                 when old.created is not new.created{}
             begin update find_rows_{table} set created = new.created{} where id = new.id; end;",
            changed.join(" or "),
            self.each_filter(|f| format!(" or old.doc -> '$.{f}' is not new.doc -> '$.{f}'")),
            self.each_filter(|f| format!(", filter_{f} = new.doc -> '$.{f}'")),
        )
    }
}

/// The step that makes these tables. It is recorded when the first of them is made, not when the workspace opens
/// (`Store::move_search_on`), so until then the version before this one can still open the workspace.
pub(crate) const MIGRATION: Migration = Migration {
    name: "search/001-counted-words",
    // `find_moving` has the tables whose rows are still to be numbered, with the last one that was, and the indexes
    // whose words are still to be copied, with the last posting that was.
    sql: "create table find_scopes (n integer primary key, value text not null unique);
          create table find_moving (name text primary key, scope integer not null default 0,
              lexeme text not null default '', id text not null default '') without rowid;",
};

/// Whether this index's counts are whole. Until they are, its old tables are kept in step too, and answer for it.
pub(super) fn whole(conn: &Connection, index: &SearchIndex) -> Result<bool> {
    Ok(begun(conn)?
        && conn
            .prepare_cached("select not exists(select 1 from find_moving where name = ?1)")?
            .query_row([index.sql_name()], |r| r.get(0))?)
}

fn begun(conn: &Connection) -> Result<bool> {
    Ok(conn
        .prepare_cached("select exists(select 1 from migrations where name = ?1)")?
        .query_row([MIGRATION.name], |r| r.get(0))?)
}

fn begin(conn: &Connection) -> Result<()> {
    conn.execute_batch(MIGRATION.sql)?;
    let mut add = conn.prepare("insert into find_moving (name) values (?1)")?;
    for kept in kept() {
        conn.execute_batch(&kept.tables())?;
        conn.execute_batch(&kept.triggers())?;
        add.execute([kept.table])?;
        for index in &kept.indexes {
            add.execute([index.sql_name()])?;
        }
    }
    conn.execute("insert into migrations (name, at) values (?1, ?2)", (MIGRATION.name, crate::now_ms()))?;
    Ok(())
}

/// A new database has no rows to move, so it starts with these tables alone.
pub(crate) fn start_new(conn: &Connection) -> Result<()> {
    begin(conn)?;
    conn.execute("delete from find_moving", [])?;
    for index in kept().iter().flat_map(|kept| &kept.indexes) {
        for old in old_tables(&index.sql_name()) {
            conn.execute_batch(&format!("{} drop table if exists {old};", drop_triggers(&old)))?;
        }
    }
    Ok(())
}

/// What the next step of the move does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SearchMove {
    /// Make the new tables, all empty. From here on every new row goes into them as well.
    Begin,
    /// Number some more of a table's rows. From here on every change to one of them goes into the new tables.
    Rows(String),
    /// Copy some more words of an index, or change over to the new tables when there are none left.
    Words(String),
    /// Take some of an old table that nothing uses any more.
    Clear(String),
}

/// A workspace of an older version is moved to these tables while it is in use, in short transactions. A stop at any
/// point loses nothing: the next start goes on with the same step.
///
/// The words are copied from the old scoped table, which has them in the order of the new one, so each page of it is
/// written once. A posting that is there already is right: a trigger wrote it, after the row changed. The old table does
/// not say how often a word occurs, so the rows are read for that first (`Repeats`), without holding up a write.
impl Store {
    /// The next step, or None when all is moved. An index's old tables go before the next one is moved, which then has
    /// their room.
    pub fn next_search_move(&self) -> Result<Option<SearchMove>> {
        self.read(|r| next_move(r.conn()))
    }

    /// Take the next step. False when there was none.
    pub fn move_search_on(&self) -> Result<bool> {
        let mut repeats = self.search_repeats.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(next) = self.next_search_move()? else {
            *repeats = Repeats::default();
            return Ok(false);
        };
        let ready = self.read(|r| {
            let conn = r.conn();
            // What the step is about to read is read here first, so that a write never waits for this from the disk.
            match &next {
                SearchMove::Begin => {}
                SearchMove::Rows(table) => {
                    each_row_to_number(conn, &Kept::named(table)?, |_| Ok(()))?;
                }
                SearchMove::Words(name) => {
                    let index = index_named(name)?;
                    if !repeats.know(conn, index)? {
                        return Ok(false);
                    }
                    let mut words = words_to_copy(conn, index)?;
                    let mut words = words.query({
                        let (scope, lexeme, id) = copied(conn, name)?;
                        (scope, lexeme, id, COPIED)
                    })?;
                    while words.next()?.is_some() {}
                }
                SearchMove::Clear(table) => {
                    last_to_clear(conn, table)?;
                }
            }
            Ok(true)
        })?;
        if ready {
            // It is still the next step: `repeats` is locked, and nothing else moves the search on.
            self.write(|w| match &next {
                SearchMove::Begin => begin(w.conn()),
                SearchMove::Rows(table) => number_rows(w.conn(), table),
                SearchMove::Words(name) => copy_words(w.conn(), index_named(name)?, &repeats),
                SearchMove::Clear(table) => clear(w.conn(), table),
            })?;
        }
        Ok(true)
    }
}

fn index_named(name: &str) -> Result<&'static SearchIndex> {
    crate::schema::search_indexes().find(|i| i.sql_name() == name).context("an index that this build has")
}

fn next_move(conn: &Connection) -> Result<Option<SearchMove>> {
    if !begun(conn)? {
        return Ok(Some(SearchMove::Begin));
    }
    let moving: HashSet<String> = conn
        .prepare_cached("select name from find_moving")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let kept = kept();
    for name in kept.iter().flat_map(|kept| &kept.indexes).map(|i| i.sql_name()).filter(|name| !moving.contains(name)) {
        for table in old_tables(&name) {
            if exists(conn, &table)? {
                return Ok(Some(SearchMove::Clear(table)));
            }
        }
    }
    for kept in &kept {
        if moving.contains(kept.table) {
            return Ok(Some(SearchMove::Rows(kept.table.to_owned())));
        }
        if let Some(name) = kept.indexes.iter().map(|i| i.sql_name()).find(|name| moving.contains(name)) {
            return Ok(Some(SearchMove::Words(name)));
        }
    }
    Ok(None)
}

/// What one step reads of a table, in rows and in bytes of them. One long row can be more.
const READ_ROWS: usize = if cfg!(test) { 7 } else { 1000 };
const READ_BYTES: usize = 1 << 20;

/// Read the next rows of a table, as many as one step takes: the id, the age, the scope if the row is still to be
/// numbered, and the filters. Gives the last id, or None when there are no more.
fn each_row_to_number(
    conn: &Connection,
    kept: &Kept,
    mut take: impl FnMut(&Row) -> Result<()>,
) -> Result<Option<String>> {
    let (table, scope) = (kept.table, kept.scope());
    let upto: String = conn.query_row("select id from find_moving where name = ?1", [table], |r| r.get(0))?;
    let mut rows = conn.prepare(&format!(
        "select id, created,
             case when json_type(doc, '$.{scope}') = 'text'
                 and not exists (select 1 from find_rows_{table} f where f.id = t.id) then doc ->> '$.{scope}' end{},
             octet_length(doc) as bytes
         from {table} t where id > ?1 order by id limit {READ_ROWS}",
        kept.each_filter(|f| format!(", doc -> '$.{f}'")),
    ))?;
    let (mut last, mut bytes) = (None, 0);
    let mut rows = rows.query([upto])?;
    while let Some(row) = rows.next()? {
        take(row)?;
        last = Some(row.get(0)?);
        bytes += row.get::<_, usize>("bytes")?;
        if bytes > READ_BYTES {
            break;
        }
    }
    Ok(last)
}

/// Number the next rows of a table that no write has numbered yet.
fn number_rows(conn: &Connection, table: &str) -> Result<()> {
    let kept = Kept::named(table)?;
    let filters = kept.filters().len();
    let mut add_scope = conn.prepare("insert into find_scopes (value) values (?1) on conflict (value) do nothing")?;
    let mut add_row = conn.prepare(&format!(
        "insert into find_rows_{table} (scope, id, created{})
             values ((select n from find_scopes where value = ?1), ?2, ?3{})",
        kept.each_filter(|f| format!(", filter_{f}")),
        (0..filters).map(|i| format!(", ?{}", 4 + i)).collect::<String>(),
    ))?;
    let last = each_row_to_number(conn, &kept, |row| {
        let Some(scope) = row.get_ref(2)?.as_str_or_null()? else { return Ok(()) };
        add_scope.execute([scope])?;
        add_row.raw_bind_parameter(1, scope)?;
        add_row.raw_bind_parameter(2, row.get_ref(0)?.as_str()?)?;
        add_row.raw_bind_parameter(3, row.get::<_, f64>(1)?)?;
        for i in 0..filters {
            add_row.raw_bind_parameter(4 + i, row.get_ref(3 + i)?.as_str_or_null()?)?;
        }
        add_row.raw_execute()?;
        Ok(())
    })?;
    match last {
        Some(last) => conn.execute("update find_moving set id = ?1 where name = ?2", [&last, table])?,
        None => conn.execute("delete from find_moving where name = ?1", [table])?,
    };
    Ok(())
}

/// A place in an index's words: the scope and the word.
type Place = (i64, String);

/// How many times the words of an index occur in each row, where that is more than once. It is read from the rows a
/// little at a time, and again after a restart.
#[derive(Default)]
pub(crate) struct Repeats {
    index: String,
    /// The places it covers. A very large index is copied in rounds, so that this stays small.
    from: Place,
    until: Option<Place>,
    /// The last row read, or None when every row has been.
    upto: Option<String>,
    /// By place, the number of the row and how many times.
    times: BTreeMap<Place, Vec<(i64, u32)>>,
    bytes: usize,
}

const REPEATS_BYTES: usize = if cfg!(test) { 2000 } else { 32 << 20 };

impl Repeats {
    /// Whether it covers what `index` copies next. If not it reads some more rows.
    fn know(&mut self, conn: &Connection, index: &SearchIndex) -> Result<bool> {
        let name = index.sql_name();
        let (scope, lexeme, _) = copied(conn, &name)?;
        let at = (scope, lexeme);
        if self.index != name || at < self.from || self.until.as_ref().is_some_and(|until| at >= *until) {
            *self = Repeats { index: name, from: at, upto: Some(String::new()), ..Default::default() };
        }
        let Some(upto) = self.upto.take() else { return Ok(true) };
        let table = index.table.name();
        let mut rows = conn.prepare_cached(&format!(
            "select t.id, octet_length(t.doc), r.scope, r.n, t.doc -> '$.{}'
             from {table} t left join find_rows_{table} r on r.id = t.id
             where t.id > ?1 order by t.id limit {READ_ROWS}",
            index.search_field
        ))?;
        let mut rows = rows.query([upto])?;
        let mut bytes = 0;
        while let Some(row) = rows.next()? {
            self.upto = Some(row.get(0)?);
            bytes += row.get::<_, usize>(1)?;
            if let Some(scope) = row.get::<_, Option<i64>>(2)? {
                let vector = to_tsvector(&indexed_text(row.get_ref(4)?.as_str_or_null()?)?);
                for (word, times) in vector.counts().filter(|(_, times)| *times > 1) {
                    self.add((scope, word.to_owned()), row.get(3)?, times);
                }
            }
            if bytes > READ_BYTES {
                break;
            }
        }
        if self.upto.is_none() {
            self.times.values_mut().for_each(|rows| rows.sort_unstable());
        }
        Ok(self.upto.is_none())
    }

    fn add(&mut self, place: Place, n: i64, times: u32) {
        let size = |place: &Place, rows: usize| 64 + place.1.len() + rows * std::mem::size_of::<(i64, u32)>();
        if place < self.from || self.until.as_ref().is_some_and(|until| place >= *until) {
            return;
        }
        let rows = self.times.entry(place.clone()).or_default();
        self.bytes += if rows.is_empty() { size(&place, 1) } else { size(&place, 1) - size(&place, 0) };
        rows.push((n, times));
        while self.bytes > REPEATS_BYTES && self.times.len() > 1 {
            let (last, rows) = self.times.pop_last().expect("more than one");
            self.bytes -= size(&last, rows.len());
            self.until = Some(last);
        }
    }
}

/// The postings one step copies.
const COPIED: usize = if cfg!(test) { 50 } else { 10_000 };

/// The last posting that was copied: its scope, word and row.
fn copied(conn: &Connection, name: &str) -> Result<(i64, String, String)> {
    let sql = "select scope, lexeme, id from find_moving where name = ?1";
    Ok(conn.query_row(sql, [name], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?)
}

/// The old postings of a scope after a word and a row, in the order of the new table.
fn words_to_copy<'c>(conn: &'c Connection, index: &SearchIndex) -> Result<Statement<'c>> {
    let (name, table) = (index.sql_name(), index.table.name());
    Ok(conn.prepare(&format!(
        "select o.lexeme, o.id, r.n from scope_{name} o left join find_rows_{table} r on r.id = o.id
         where o.scope = (select value from find_scopes where n = ?1) and (o.lexeme, o.id) > (?2, ?3)
         order by o.lexeme, o.id limit ?4"
    ))?)
}

/// Copy the next words of an index from its old scoped table.
fn copy_words(conn: &Connection, index: &SearchIndex, repeats: &Repeats) -> Result<()> {
    let name = index.sql_name();
    let (mut scope, mut lexeme, mut id) = copied(conn, &name)?;
    let mut old = words_to_copy(conn, index)?;
    let mut add = conn.prepare(&format!(
        "insert into find_words_{name} (scope, lexeme, n, times) values (?1, ?2, ?3, ?4)
         on conflict (scope, lexeme, n) do nothing"
    ))?;
    let mut left = COPIED;
    while left > 0 {
        let mut repeated: &[(i64, u32)] = &[];
        let mut word = None;
        let mut rows = old.query((scope, &lexeme, &id, left))?;
        let mut last = None;
        while let Some(row) = rows.next()? {
            left -= 1;
            let next: String = row.get(0)?;
            if word.as_ref() != Some(&next) {
                let place = (scope, next.clone());
                if repeats.until.as_ref().is_some_and(|until| place >= *until) {
                    // The rest needs another round of `Repeats`.
                    last = Some((next, String::new()));
                    left = 0;
                    break;
                }
                repeated = repeats.times.get(&place).map_or(&[], Vec::as_slice);
                word = Some(next.clone());
            }
            if let Some(n) = row.get::<_, Option<i64>>(2)? {
                let times = repeated.binary_search_by_key(&n, |(n, _)| *n).map_or(1, |at| repeated[at].1);
                add.execute((scope, &next, n, times))?;
            }
            last = Some((next, row.get(1)?));
        }
        drop(rows);
        if let Some((to_lexeme, to_id)) = last {
            (lexeme, id) = (to_lexeme, to_id);
        }
        if left > 0 {
            let next: Option<i64> =
                conn.query_row("select min(n) from find_scopes where n > ?1", [scope], |r| r.get(0))?;
            let Some(next) = next else {
                return change_over(conn, &name);
            };
            (scope, lexeme, id) = (next, String::new(), String::new());
            if repeats.until.as_ref().is_some_and(|until| (scope, String::new()) >= *until) {
                break;
            }
        }
    }
    conn.execute(
        "update find_moving set scope = ?1, lexeme = ?2, id = ?3 where name = ?4",
        (scope, &lexeme, &id, &name),
    )?;
    Ok(())
}

/// Every word is in the new tables: searches use them from now on, and nothing keeps the old ones.
fn change_over(conn: &Connection, name: &str) -> Result<()> {
    for old in old_tables(name) {
        conn.execute_batch(&drop_triggers(&old))?;
    }
    conn.execute("delete from find_moving where name = ?1", [name])?;
    Ok(())
}

/// Give an empty database everything but these tables, as the version before this one made it.
pub(crate) fn begin_old(conn: &Connection) -> Result<()> {
    conn.execute_batch("create table migrations (name text primary key, at real not null) without rowid")?;
    crate::schema::migrations().try_for_each(|m| crate::apply_migration(conn, m, false))
}

impl Store {
    /// The triggers of the old tables that still answer for an index, by name, in this build's own words. A workspace
    /// needs them until its search words have moved.
    pub fn old_search_triggers(&self) -> Result<Vec<(String, String)>> {
        let old: Vec<String> = self.read(|r| {
            let mut old = Vec::new();
            for index in kept().iter().flat_map(|kept| &kept.indexes) {
                if !whole(r.conn(), index)? {
                    old.extend(old_tables(&index.sql_name()));
                }
            }
            Ok(old)
        })?;
        if old.is_empty() {
            return Ok(Vec::new());
        }
        let conn = crate::open_sqlite(Path::new(":memory:"), OpenFlags::default())?;
        super::register(&conn)?;
        crate::pages::register(&conn)?;
        begin_old(&conn)?;
        let named = |table: &String| ["insert", "update", "delete"].map(|on| format!("{table}_{on}"));
        let mut sql = conn.prepare("select sql from sqlite_schema where type = 'trigger' and name = ?1")?;
        old.iter().flat_map(named).map(|name| Ok((name.clone(), sql.query_row([&name], |r| r.get(0))?))).collect()
    }
}

/// The tables an index had before its words were counted (`scoped_search!`, `search_ranking!`, `search!`).
fn old_tables(name: &str) -> [String; 3] {
    [format!("scope_{name}"), format!("rank_{name}"), name.to_owned()]
}

fn drop_triggers(old: &str) -> String {
    format!(
        "drop trigger if exists {old}_insert; drop trigger if exists {old}_update; drop trigger if exists {old}_delete;"
    )
}

fn exists(conn: &Connection, table: &str) -> Result<bool> {
    Ok(conn
        .prepare_cached("select exists(select 1 from sqlite_schema where type = 'table' and name = ?1)")?
        .query_row([table], |r| r.get(0))?)
}

/// What one step of `clear` takes, in rows and in bytes of the long ones.
const CLEARED_ROWS: usize = if cfg!(test) { 500 } else { 2500 };
const CLEARED_BYTES: usize = 512 << 10;

fn key_of(old: &str) -> &'static [&'static str] {
    match old {
        _ if old.starts_with("scope_") => &["scope", "lexeme", "id"],
        _ if old.starts_with("rank_") => &["id"],
        _ => &["lexeme", "id"],
    }
}

/// The key of the last row that the next step clears, or None when the table is empty.
fn last_to_clear(conn: &Connection, table: &str) -> Result<Option<Vec<String>>> {
    let key = key_of(table);
    let columns = key.join(", ");
    let size = if key.len() == 1 { "octet_length(vector)" } else { "0" };
    let mut stmt =
        conn.prepare(&format!("select {size}, {columns} from {table} order by {columns} limit {CLEARED_ROWS}"))?;
    let mut rows = stmt.query([])?;
    let (mut last, mut bytes) = (None, 0);
    while let Some(row) = rows.next()? {
        last = Some((1..=key.len()).map(|i| row.get(i)).collect::<rusqlite::Result<_>>()?);
        bytes += row.get::<_, usize>(0)?;
        if bytes > CLEARED_BYTES {
            break;
        }
    }
    Ok(last)
}

/// Take the first rows of an old table, or the table itself once it is empty. These tables are most of an older
/// workspace, and SQLite overwrites what it frees, so dropping one whole would hold up every write for seconds.
fn clear(conn: &Connection, table: &str) -> Result<()> {
    let key = key_of(table);
    match last_to_clear(conn, table)? {
        Some(last) => {
            let (columns, marks) = (key.join(", "), vec!["?"; key.len()].join(", "));
            conn.execute(
                &format!("delete from {table} where ({columns}) <= ({marks})"),
                rusqlite::params_from_iter(last),
            )?;
        }
        None => conn.execute_batch(&format!("drop table {table}"))?,
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{temp_db, Doc};
    use krnl_core::text_search::engine_query;
    use krnl_core::Table;
    use serde_json::{json, Value};

    const KEY: [u8; 32] = [31u8; 32];

    /// The test schema's index: messages' bodies, filtered by workspace and channel.
    fn index() -> &'static SearchIndex {
        SearchIndex::get(Table::Messages, "search_test_words").unwrap()
    }

    fn row(v: Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    fn found(store: &Store, query: &SearchQuery) -> Vec<(String, f32)> {
        store.read(|r| Ok(r.hits(query)?.into_iter().map(|h| (h.id, h.rank)).collect())).unwrap()
    }

    /// The same search answered from the rows themselves, with Postgres's own match and rank.
    fn from_the_rows(store: &Store, text: &str, workspace: &str, channel: Option<&Value>) -> Vec<(String, f32)> {
        let asked = engine_query(text).unwrap();
        let mut best = store
            .read(|r| {
                let mut stmt = r.conn().prepare("select id, created, doc from messages")?;
                let mut rows = stmt.query([])?;
                let mut best = Vec::new();
                while let Some(row) = rows.next()? {
                    let doc: Value = serde_json::from_str(row.get_ref(2)?.as_str()?)?;
                    if doc["workspaceId"] != workspace || channel.is_some_and(|c| doc.get("channelId") != Some(c)) {
                        continue;
                    }
                    let vector = to_tsvector(doc["body"].as_str().unwrap_or_default());
                    if matches(&vector, &asked) {
                        best.push(Hit { rank: rank(&vector, &asked) + 0.0, id: row.get(0)?, created: row.get(1)? });
                    }
                }
                Ok(best)
            })
            .unwrap();
        best.sort();
        best.truncate(SEARCH_LIMIT);
        best.into_iter().map(|h| (h.id, h.rank)).collect()
    }

    /// Every row of a table and every posting of an index, with the ids and scopes that the numbers stand for.
    fn in_the_index(conn: &Connection, index: &SearchIndex) -> Vec<String> {
        let (name, table) = (index.sql_name(), index.table.name());
        let filters: String =
            index.other_filters().iter().map(|f| format!(" || '|' || ifnull(filter_{f}, '-')")).collect();
        let mut stmt = conn
            .prepare(&format!(
                "select r.id || '|' || s.value || '|' || r.created{filters} from find_rows_{table} r
                     join find_scopes s on s.n = r.scope
                 union all
                 select r.id || '|' || s.value || '|' || w.lexeme || '|' || w.times from find_words_{name} w
                     left join find_rows_{table} r on r.n = w.n and r.scope = w.scope
                     left join find_scopes s on s.n = w.scope"
            ))
            .unwrap();
        // A posting with no row or no scope is null here, and fails the read.
        let mut all: Vec<String> = stmt.query_map([], |r| r.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap();
        all.sort();
        all
    }

    /// The same, worked out from the rows themselves.
    fn in_the_rows(conn: &Connection, index: &SearchIndex) -> Vec<String> {
        let (table, scope) = (index.table.name(), index.scope_field());
        let filters: String =
            index.other_filters().iter().map(|f| format!(" || '|' || ifnull(doc -> '$.{f}', '-')")).collect();
        let mut stmt = conn
            .prepare(&format!(
                "select id || '|' || (doc ->> '$.{scope}') || '|', created || ''{filters}, doc -> '$.{}' from {table}
                 where json_type(doc, '$.{scope}') = 'text'",
                index.search_field
            ))
            .unwrap();
        let mut rows = stmt.query([]).unwrap();
        let mut all = Vec::new();
        while let Some(row) = rows.next().unwrap() {
            let whose: String = row.get(0).unwrap();
            all.push(whose.clone() + &row.get::<_, String>(1).unwrap());
            let text = indexed_text(row.get_ref(2).unwrap().as_str_or_null().unwrap()).unwrap();
            all.extend(to_tsvector(&text).counts().map(|(word, times)| format!("{whose}{word}|{times}")));
        }
        all.sort();
        all
    }

    struct Dice(u64);
    impl Dice {
        fn roll(&mut self, sides: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 % sides as u64) as usize
        }
    }

    const WORDS: [&str; 24] = [
        "launch",
        "launch",
        "launched",
        "launches",
        "date",
        "date",
        "dates",
        "launch_date",
        "date_launch",
        "la",
        "the",
        "the",
        "the",
        "plan's",
        "\"quoted\"",
        "back\\slash",
        "/usr/local/it's",
        "Été",
        "ŻÓŁW",
        "日本語",
        "🚀",
        "3.14",
        "https://example.test/a?b=\"c\"",
        "well-known",
    ];

    fn text(dice: &mut Dice) -> String {
        let words = 1 + dice.roll(14);
        (0..words).map(|_| WORDS[dice.roll(WORDS.len())]).collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn a_search_gives_what_the_rows_would_after_any_writes() {
        let (_dir, path) = temp_db("search-words");
        let store = Store::open_for_test(&path, &KEY).unwrap();
        let mut dice = Dice(0x9e37_79b9_7f4a_7c15);
        let channels = [json!("c1"), json!("c2"), Value::Null];
        let mut ids: Vec<String> = Vec::new();
        for round in 0..12 {
            store
                .write(|w| {
                    for _ in 0..60 {
                        let at = dice.roll(ids.len().max(1));
                        let change = match dice.roll(10) {
                            0 if !ids.is_empty() => {
                                w.delete(Table::Messages, &ids.swap_remove(at))?;
                                continue;
                            }
                            1 | 2 if !ids.is_empty() => json!({"body": text(&mut dice)}),
                            3 if !ids.is_empty() => json!({"workspaceId": (["w", "v"][dice.roll(2)])}),
                            4 if !ids.is_empty() => {
                                json!({"channelId": (channels[dice.roll(3)]), "body": text(&mut dice)})
                            }
                            _ => {
                                let (workspace, channel) = (["w", "w", "v"][dice.roll(3)], &channels[dice.roll(2)]);
                                let new =
                                    json!({"workspaceId": workspace, "channelId": channel, "body": text(&mut dice)});
                                ids.push(w.insert(Table::Messages, row(new))?);
                                continue;
                            }
                        };
                        w.patch(Table::Messages, &ids[at], row(change))?;
                    }
                    assert_eq!(in_the_index(w.conn(), index()), in_the_rows(w.conn(), index()), "round {round}");
                    Ok(())
                })
                .unwrap();
            for asked in [
                "launch",
                "la",
                "l",
                "the",
                "date launch",
                "la launch launched the",
                "launch_date",
                "date_launch the",
                "launch_date_the",
                "zzz",
                "the_the",
                "it",
                "it's",
                "usr/local",
                "back\\slash",
                "quoted",
                "été",
                "żó",
                "日",
                "3.14",
                "example test",
                "well-known",
                "launch_date launch",
            ] {
                let query = index().search("body", asked).eq("workspaceId", "w");
                assert_eq!(found(&store, &query), from_the_rows(&store, asked, "w", None), "{asked}");
                for channel in &channels {
                    let query = match channel {
                        Value::Null => query.clone().eq_null("channelId"),
                        c => query.clone().eq("channelId", c.clone()),
                    };
                    let want = from_the_rows(&store, asked, "w", Some(channel));
                    assert_eq!(found(&store, &query), want, "{asked} in {channel}");
                }
            }
        }
        assert!(ids.len() > 200);
    }

    #[test]
    fn the_best_rows_are_kept_when_more_match_than_a_search_gives() {
        let (_dir, path) = temp_db("search-words-limit");
        let store = Store::open_for_test(&path, &KEY).unwrap();
        store
            .write(|w| {
                for n in 0..SEARCH_LIMIT + 300 {
                    // A hundred rank higher and the rest tie, so age decides which of those are left out.
                    let body = if n % 13 == 0 { "status status" } else { "status" };
                    w.insert(Table::Messages, row(json!({"workspaceId": "w", "body": body})))?;
                }
                Ok(())
            })
            .unwrap();
        let hits = found(&store, &index().search("body", "stat").eq("workspaceId", "w"));
        assert_eq!(hits.len(), SEARCH_LIMIT);
        assert_eq!(hits, from_the_rows(&store, "stat", "w", None));
    }

    #[test]
    fn a_search_names_whose_rows_it_wants() {
        let (_dir, path) = temp_db("search-words-scope");
        let store = Store::open_for_test(&path, &KEY).unwrap();
        for query in [
            index().search("body", "plan"),
            index().search("body", "plan").eq("channelId", "c1"),
            index().search("body", "plan").eq("workspaceId", Value::Null),
        ] {
            let refused = store.read(|r| r.hits(&query)).err().unwrap().to_string();
            assert_eq!(refused, "a search of messages_search_test_words names its workspaceId");
        }
    }

    /// Ranking needs the postings of the words asked for and the row numbers, and none of the text.
    #[test]
    fn a_search_of_long_rows_reads_a_few_pages() {
        let (_dir, path) = temp_db("search-words-pages");
        let store = Store::open_for_test(&path, &KEY).unwrap();
        let long: String = (0..1500).map(|n| format!(" filler{n}")).collect();
        let body = format!("station stationery statue statute{long}");
        store
            .write(|w| {
                for _ in 0..40 {
                    w.insert(Table::Messages, row(json!({"workspaceId": "w", "body": body})))?;
                }
                Ok(())
            })
            .unwrap();
        store
            .read(|r| {
                // Room for little more than a search needs, and nothing in it yet.
                r.conn().execute_batch("pragma cache_size = 100; pragma shrink_memory")?;
                let query = index().search("body", "stat").eq("workspaceId", "w");
                let read = crate::search::tests::pages_read(r.conn(), || assert_eq!(r.hits(&query).unwrap().len(), 40));
                assert!((1..60).contains(&read), "{read} pages read");
                Ok(())
            })
            .unwrap();
    }

    /// Nothing about a search or a write goes through a whole table, however many rows there are.
    #[test]
    fn a_search_and_a_write_seek() {
        let (_dir, path) = temp_db("search-words-plans");
        let store = Store::open_for_test(&path, &KEY).unwrap();
        let scans = crate::test_support::full_scans(&store, |r| {
            for text in ["launch", "launch_date plan", "\u{10ffff}"] {
                r.hits(&index().search("body", text).eq("workspaceId", "w").eq("channelId", "c1"))?;
            }
            Ok(())
        })
        .unwrap();
        assert!(scans.iter().all(|s| s.contains("json_each")), "{scans:?}");
        store
            .read(|r| {
                for kept in kept() {
                    for name in kept.indexes.iter().map(|i| i.sql_name()) {
                        let plan: Vec<String> = r
                            .conn()
                            .prepare(&format!(
                                "explain query plan delete from find_words_{name} where {}
                                 and lexeme in (select key from json_each('{{}}'))",
                                kept.postings_of("'x'")
                            ))?
                            .query_map([], |row| row.get(3))?
                            .collect::<rusqlite::Result<_>>()?;
                        let seek = format!("SEARCH find_words_{name} USING PRIMARY KEY (scope=? AND lexeme=? AND n=?)");
                        assert!(plan.contains(&seek), "{plan:?}");
                    }
                    let triggers: Vec<String> = r
                        .conn()
                        .prepare("select sql from sqlite_schema where type = 'trigger' and name glob ?1")?
                        .query_map([format!("find_{}_*", kept.table)], |row| row.get(0))?
                        .collect::<rusqlite::Result<_>>()?;
                    assert_eq!(triggers.len(), 5, "{}", kept.table);
                    assert!(kept.indexes.iter().all(|i| i.scope_field() == kept.scope()), "{}", kept.table);
                    for index in &kept.indexes {
                        // Every trigger but the one for a change of age or of another filter.
                        let field = format!("doc -> '$.{}'", index.search_field);
                        assert_eq!(triggers.iter().filter(|sql| sql.contains(&field)).count(), 4, "{triggers:?}");
                    }
                }
                Ok(())
            })
            .unwrap();
    }

    fn messages(text: &str) -> SearchQuery {
        SearchIndex::get(Table::Messages, "search_body").unwrap().search("body", text).eq("workspaceId", "w")
    }

    /// Change some rows of the tables that `rows` has, and add some.
    fn write_some(store: &Store, dice: &mut Dice, rows: &mut [(Table, Vec<String>)], writes: usize) {
        store
            .write(|w| {
                for _ in 0..writes {
                    let which = dice.roll(rows.len());
                    let (table, ids) = &mut rows[which];
                    let at = dice.roll(ids.len().max(1));
                    let workspace = json!(["w", "w", "v", "u"][dice.roll(4)]);
                    let mut fields: Vec<_> =
                        crate::schema::search_indexes().filter(|i| i.table == *table).map(|i| i.search_field).collect();
                    let changed = fields.swap_remove(dice.roll(fields.len()));
                    let change = match dice.roll(6) {
                        0 if !ids.is_empty() => {
                            w.delete(*table, &ids.swap_remove(at))?;
                            continue;
                        }
                        1 if !ids.is_empty() => json!({"workspaceId": workspace}),
                        2 | 3 if !ids.is_empty() => json!({changed: text(dice)}),
                        _ => {
                            let mut new = row(json!({"workspaceId": workspace, changed: text(dice)}));
                            new.extend(fields.iter().map(|f| ((*f).to_owned(), json!(text(dice)))));
                            ids.push(w.insert(*table, new)?);
                            continue;
                        }
                    };
                    w.patch(*table, &ids[at], row(change))?;
                }
                Ok(())
            })
            .unwrap();
    }

    /// The tables of the old kind that are left for indexes that keep counts.
    fn old_left(store: &Store) -> usize {
        let old = |r: &crate::Read| {
            kept()
                .iter()
                .flat_map(|kept| &kept.indexes)
                .flat_map(|i| old_tables(&i.sql_name()))
                .try_fold(0, |n, old| Ok(n + usize::from(exists(r.conn(), &old)?)))
        };
        store.read(old).unwrap()
    }

    /// Every step of the move is a transaction, so opening the workspace again after any of them is what a crash comes to.
    #[test]
    fn a_workspace_in_use_is_moved_step_by_step_and_answers_right_all_the_while() {
        let (_dir, path) = temp_db("search-words-move");
        crate::test_support::before_counted_words(&path, &KEY);
        let mut store = Store::open_for_test(&path, &KEY).unwrap();
        let indexes: Vec<_> = kept().into_iter().flat_map(|kept| kept.indexes).collect();
        assert_eq!(old_left(&store), 3 * indexes.len());
        let mut dice = Dice(77);
        let mut rows = [(Table::Messages, Vec::new()), (Table::Docs, Vec::new())];
        write_some(&store, &mut dice, &mut rows, 300);

        let mut seen = BTreeMap::new();
        for step in 0.. {
            let next = store.next_search_move().unwrap();
            let done = store.read(|r| whole(r.conn(), messages("x").index)).unwrap();
            for asked in ["launch", "la the", "launch_date"] {
                let want = from_the_rows(&store, asked, "w", None);
                assert_eq!(found(&store, &messages(asked)), want, "{asked} before step {step}, {next:?}");
            }
            let Some(next) = next else { break };
            *seen.entry((done, format!("{next:?}").split('(').next().unwrap().to_owned())).or_insert(0) += 1;
            assert!(store.move_search_on().unwrap());
            if step % 40 == 39 {
                drop(store);
                store = Store::open_for_test(&path, &KEY).unwrap();
            }
            write_some(&store, &mut dice, &mut rows, 2);
        }
        assert!(!store.move_search_on().unwrap());
        // It was copied and cleared in pieces, with the old tables answering and then the new ones.
        assert_eq!(seen[&(false, "Begin".to_owned())], 1);
        for (done, kind) in [(false, "Rows"), (false, "Words"), (true, "Clear")] {
            assert!(seen[&(done, kind.to_owned())] > 5, "{seen:?}");
        }
        assert_eq!(old_left(&store), 0);
        store
            .write(|w| {
                for index in indexes {
                    assert_eq!(in_the_index(w.conn(), index), in_the_rows(w.conn(), index), "{}", index.sql_name());
                }
                Ok(())
            })
            .unwrap();
    }

    /// Until the first step there is nothing in the workspace that the version before this one does not know.
    #[test]
    fn opening_an_older_workspace_changes_nothing_until_it_is_moved() {
        let (_dir, path) = temp_db("search-words-older");
        crate::test_support::before_counted_words(&path, &KEY);
        let made = |store: &Store| -> Vec<String> {
            store
                .read(|r| {
                    let sql = "select name from sqlite_schema union all select name from migrations order by 1";
                    Ok(r.conn().prepare(sql)?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
                })
                .unwrap()
        };
        let store = Store::open_for_test(&path, &KEY).unwrap();
        let before = made(&store);
        assert!(!before.iter().any(|name| name.starts_with("find_") || name == MIGRATION.name));
        assert!(store.read(|r| crate::needs_upgrade(r.conn())).unwrap());
        drop(store);
        let store = Store::open_for_test(&path, &KEY).unwrap();
        assert_eq!(made(&store), before);
        store.move_search_on().unwrap();
        assert!(made(&store).iter().any(|name| name == MIGRATION.name));
        assert!(!store.read(|r| crate::needs_upgrade(r.conn())).unwrap());
    }

    #[test]
    fn a_full_disk_leaves_the_old_tables_in_use() {
        let (_dir, path) = temp_db("search-words-full");
        crate::test_support::before_counted_words(&path, &KEY);
        let store = Store::open_for_test(&path, &KEY).unwrap();
        write_some(&store, &mut Dice(5), &mut [(Table::Messages, Vec::new())], 400);
        let pages = |most: i64| {
            store
                .write(|w| Ok(w.conn().query_row(&format!("pragma max_page_count = {most}"), [], |_| Ok(()))?))
                .unwrap()
        };
        // SQLite takes the size it has now for a smaller limit.
        pages(1);
        let stopped = loop {
            if let Err(e) = store.move_search_on() {
                break e;
            }
        };
        assert!(format!("{stopped:#}").contains("full"), "{stopped:#}");
        let want = from_the_rows(&store, "launch", "w", None);
        assert_eq!(found(&store, &messages("launch")), want);
        pages(1 << 30);
        while store.move_search_on().unwrap() {}
        assert_eq!((found(&store, &messages("launch")), old_left(&store)), (want, 0));
    }
}
