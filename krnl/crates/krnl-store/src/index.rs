//! Walks along the Convex indexes in hub/convex/schema.ts, in Convex's order: rows whose leading
//! fields equal the range's, ordered by the index's other fields, then creation time, then id. A
//! walk resumes by key (`Cursor`). An old cursor whose anchor was deleted may repeat rows.
//!
//! Values order as Convex orders them: absent, null, numbers, booleans, strings, then arrays and
//! objects (by their JSON text, an approximation; no index here holds one). Strings compare by their
//! UTF-8 bytes (SQLite's binary collation and the hosted engine's explicit C collation). This differs from Convex's
//! UTF-16 order only between characters above U+FFFF and those from U+E000 to U+FFFF.

use std::cmp::Ordering;

use anyhow::{anyhow, bail, Result};
use krnl_core::access::Walk;
use krnl_core::Table;
use rusqlite::types::Value as Sql;
use rusqlite::OptionalExtension;
use serde_json::Value;

use crate::docs::{row_to_doc, Rows, Tracked, BATCH};
use crate::{track, Doc, Order, Read};

/// An index as hub/convex/schema.ts declares it. Its keys are the `ix_<field>_t` and `ix_<field>_v`
/// columns of its table (schema/mod.rs, `key!`). Each module declares its own in its schema file.
#[derive(Debug, PartialEq, Eq)]
pub struct Index {
    table: Table,
    name: &'static str,
    fields: &'static [&'static str],
}

impl Index {
    /// An index as a module's schema declares it (`schema::Schema::indexes`).
    pub(crate) const fn new(table: Table, name: &'static str, fields: &'static [&'static str]) -> Index {
        Index { table, name, fields }
    }

    /// The index `name` on `table`, named as in hub/convex/schema.ts.
    pub fn get(table: Table, name: &str) -> Result<&'static Index> {
        crate::schema::indexes()
            .find(|i| i.table == table && i.name == name)
            .ok_or_else(|| anyhow!("Index \"{name}\" is not declared on table \"{}\"", table.name()))
    }

    pub fn table(&self) -> Table {
        self.table
    }

    pub fn name(&self) -> &'static str {
        self.name
    }

    pub fn fields(&self) -> &'static [&'static str] {
        self.fields
    }

    /// Every row of the index.
    pub fn all(&'static self) -> IndexRange {
        IndexRange { index: self, eq: Vec::new(), lower: None, upper: None, mistake: None }
    }

    /// Rows whose first field equals `value`; null means the field is absent.
    pub fn eq(&'static self, field: &str, value: impl Into<Value>) -> IndexRange {
        self.all().eq(field, value)
    }

    /// The cursor at `doc` in this index: a walk from it starts just after `doc`.
    pub fn cursor(&self, doc: &Doc) -> Cursor {
        let mut keys: Vec<Option<Value>> = self
            .fields
            .iter()
            .map(|path| {
                if *path == "outstandingHold" {
                    return Some(Value::Bool(held_run(doc)));
                }
                let mut segments = path.split('.');
                let first = doc.get(segments.next()?)?;
                segments.try_fold(first, |value, segment| value.as_object()?.get(segment)).cloned()
            })
            .collect();
        keys.push(doc.get("_creationTime").cloned());
        keys.push(doc.get("_id").cloned());
        Cursor { keys, from_wire: false }
    }

    /// TS: hub/server/engine/runtime.ts:902 queryPage. Only fields used in the end bound are decoded.
    pub fn decode_end(&self, s: &str) -> Option<Cursor> {
        let mut cursor = Cursor::decode_keys(s, self.fields.len() + 2)?;
        cursor.keys.resize(self.fields.len() + 2, None);
        Some(cursor)
    }

    /// Whether a walk in `order` comes to `doc` only after `end`: the stop for `Walk::visible_until`
    /// when a page runs up to an end cursor.
    pub fn is_past(&self, doc: &Doc, end: &Cursor, order: Order) -> bool {
        let o = cmp_keys(&self.cursor(doc).keys, &end.keys);
        match order {
            Order::Asc => o == Ordering::Greater,
            Order::Desc => o == Ordering::Less,
        }
    }

    #[cfg(test)]
    pub(crate) fn sql_name(&self) -> String {
        format!("{}_{}", self.table.name(), self.name)
    }
}

/// TS: hub/shared/runHolds.ts. Keep the generated SQL key in schema/runs.rs in step.
pub fn held_run(run: &Doc) -> bool {
    let truthy = |field| match run.get(field) {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(_) => true,
    };
    run.get("status").and_then(Value::as_str) != Some("queued")
        && !truthy("releasedAt")
        && (truthy("releaseHash") || truthy("retained") || !truthy("endedAt"))
}

/// The two key columns of a field (schema/mod.rs, `key!`): its kind of value, then the value.
pub(crate) fn columns(field: &str) -> [String; 2] {
    let field = field.replace('.', "_");
    [format!("ix_{field}_t"), format!("ix_{field}_v")]
}

/// The order of rows within equal index fields, which Convex lets a range bound once every field
/// of the index is equal.
const CREATED: &str = "_creationTime";

/// Part of an index, as Convex's `withIndex` range: equal values for its first fields in order,
/// then at most one lower and one upper bound on the next field, or on `_creationTime` after the
/// last (a number). A mistake (a field out of order, two lower bounds) is reported by `Read::walk`,
/// as Convex reports it when the query runs.
#[derive(Clone, Debug)]
pub struct IndexRange {
    index: &'static Index,
    eq: Vec<Value>,
    lower: Option<(Value, bool)>,
    upper: Option<(Value, bool)>,
    mistake: Option<String>,
}

impl IndexRange {
    pub fn index(&self) -> &'static Index {
        self.index
    }

    /// The next field equals `value`; null means the field is absent.
    pub fn eq(mut self, field: &str, value: impl Into<Value>) -> IndexRange {
        if self.lower.is_some() || self.upper.is_some() {
            self.fail(format!("eq on {field} after a bound"));
        } else if self.expect(field) {
            self.eq.push(value.into());
        }
        self
    }

    pub fn gt(self, field: &str, value: impl Into<Value>) -> IndexRange {
        self.bound(field, value.into(), true, false)
    }

    pub fn gte(self, field: &str, value: impl Into<Value>) -> IndexRange {
        self.bound(field, value.into(), true, true)
    }

    pub fn lt(self, field: &str, value: impl Into<Value>) -> IndexRange {
        self.bound(field, value.into(), false, false)
    }

    pub fn lte(self, field: &str, value: impl Into<Value>) -> IndexRange {
        self.bound(field, value.into(), false, true)
    }

    fn bound(mut self, field: &str, value: Value, lower: bool, inclusive: bool) -> IndexRange {
        let created = self.eq.len() == self.index.fields.len() && field == CREATED;
        if !created && !self.expect(field) {
            return self;
        }
        if created && !value.is_number() {
            self.fail(format!("{CREATED} bounded by {value}, not a number"));
            return self;
        }
        let taken = if lower { self.lower.is_some() } else { self.upper.is_some() };
        if taken {
            self.fail(format!("a second {} bound on {field}", if lower { "lower" } else { "upper" }));
        } else if lower {
            self.lower = Some((value, inclusive));
        } else {
            self.upper = Some((value, inclusive));
        }
        self
    }

    /// Whether `field` is the one this range may name next.
    fn expect(&mut self, field: &str) -> bool {
        match self.index.fields.get(self.eq.len()) {
            Some(next) if *next == field => true,
            next => {
                self.fail(format!("{field} given where the index has {}", next.unwrap_or(&"no more fields")));
                false
            }
        }
    }

    fn fail(&mut self, mistake: String) {
        self.mistake.get_or_insert(mistake);
    }
}

/// Where a walk of an index stopped: the row's index fields (None where it has none), then its
/// creation time and id. Encoded as today's backend encodes its cursors (runtime.ts, encodeCursor).
#[derive(Clone, Debug)]
pub struct Cursor {
    keys: Vec<Option<Value>>,
    from_wire: bool,
}

impl PartialEq for Cursor {
    fn eq(&self, other: &Self) -> bool {
        self.keys == other.keys
    }
}

impl Cursor {
    pub fn encode(&self) -> String {
        let keys = self.keys.iter().map(|k| k.as_ref().map(|v| Value::String(js_json(v))).unwrap_or(Value::Null));
        Value::Array(keys.collect()).to_string()
    }

    pub fn decode(s: &str) -> Option<Cursor> {
        Self::decode_keys(s, usize::MAX)
    }

    /// Decode a full-precision cursor from a job, including when it has deleted the boundary row.
    pub fn decode_exact(s: &str) -> Option<Cursor> {
        let mut cursor = Self::decode(s)?;
        cursor.from_wire = false;
        Some(cursor)
    }

    fn decode_keys(s: &str, limit: usize) -> Option<Cursor> {
        let Value::Array(items) = serde_json::from_str(s).ok()? else { return None };
        let keys = items
            .into_iter()
            .take(limit)
            .map(|k| match k {
                Value::Null => Some(None),
                Value::String(text) => serde_json::from_str(&text).ok().map(Some),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()?;
        Some(Cursor { keys, from_wire: true })
    }

    /// TS: hub/server/engine/runtime.ts:946-963. Old cursors rounded this key to 15 digits.
    fn correct_time(&mut self, scan: &IndexScan, index: &Index, earlier: bool) -> Result<()> {
        if !self.from_wire || self.keys.len() != index.fields.len() + 2 {
            return Ok(());
        }
        let place = index.fields.len();
        let saved = self.keys[place].as_ref().and_then(Value::as_f64);
        let id = self.keys[place + 1].as_ref().and_then(Value::as_str);
        let (Some(saved), Some(id)) = (saved, id) else { return Ok(()) };
        let created = scan.anchor_time(id)?;
        let time = created.unwrap_or_else(|| {
            let step = 10f64.powf(saved.abs().log10().floor() - 14.0);
            saved + if earlier { -step } else { step }
        });
        self.keys[place] = Some(Value::from(time));
        self.from_wire = false;
        Ok(())
    }

    /// TS: hub/server/engine/sql.ts:207 compare. Index fields are sent as JSONB, creation time
    /// as float8 and id as text. Only JSONB comparisons read nested keys and values.
    pub fn refuse_nul(&self, index: &Index) -> Result<()> {
        let fields = index.fields.len();
        for raw in self.keys.iter().skip(fields).take(2).flatten() {
            anyhow::ensure!(!raw.as_str().is_some_and(|s| s.contains('\0')), "U+0000 in a cursor column");
        }
        let mut pending: Vec<_> = self.keys.iter().take(fields).flatten().collect();
        while let Some(value) = pending.pop() {
            match value {
                Value::String(text) if text.contains('\0') => bail!("U+0000 in a JSON value"),
                Value::Array(items) => pending.extend(items),
                Value::Object(fields) => {
                    for (key, value) in fields {
                        anyhow::ensure!(!key.contains('\0'), "U+0000 in a JSON object key");
                        pending.push(value);
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Where this cursor is relative to the range's fixed prefix, and the remaining key columns.
    fn resume(&self, index: &Index, eq: &[Value]) -> Result<(Ordering, Vec<Sql>)> {
        let n = index.fields.len();
        let created = self.keys.get(n).and_then(Option::as_ref).and_then(Value::as_f64);
        let id = self.keys.get(n + 1).and_then(Option::as_ref).and_then(Value::as_str);
        let (Some(created), Some(id), true) = (created, id, self.keys.len() == n + 2) else {
            bail!("the cursor is not one of {}.{}", index.table.name(), index.name)
        };
        self.refuse_nul(index)?;
        let prefix: Vec<_> = eq.iter().map(|v| (!v.is_null()).then(|| v.clone())).collect();
        let order = cmp_keys(&self.keys[..eq.len()], &prefix);
        let mut out = Vec::with_capacity(2 * (n - eq.len()) + 2);
        for k in &self.keys[eq.len()..n] {
            let (t, v) = sort_key(k.as_ref());
            out.push(Sql::Integer(t));
            out.push(v);
        }
        out.push(Sql::Real(created));
        out.push(Sql::Text(id.to_owned()));
        Ok((order, out))
    }
}

/// A value as JSON.stringify writes it, which prints a whole number without a fraction.
fn js_json(v: &Value) -> String {
    match v.as_f64() {
        Some(f) if v.is_f64() && f.fract() == 0.0 && f.abs() < 1e21 => format!("{f:.0}"),
        _ => v.to_string(),
    }
}

/// A value's place in Convex's order, as the key columns hold it: the kind, then the value.
fn sort_key(v: Option<&Value>) -> (i64, Sql) {
    match v {
        None => (0, Sql::Integer(0)),
        Some(Value::Null) => (1, Sql::Integer(0)),
        Some(Value::Number(n)) => {
            (2, n.as_i64().map(Sql::Integer).unwrap_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0))))
        }
        Some(Value::Bool(b)) => (3, Sql::Integer(*b as i64)),
        Some(Value::String(s)) => (4, Sql::Text(s.clone())),
        Some(a @ Value::Array(_)) => (5, Sql::Text(a.to_string())),
        Some(o @ Value::Object(_)) => (6, Sql::Text(o.to_string())),
    }
}

/// The key of a value a caller gives, where null means the field is absent.
pub(crate) fn arg_key(v: &Value) -> (i64, Sql) {
    sort_key(Some(v).filter(|v| !v.is_null()))
}

fn cmp_keys(a: &[Option<Value>], b: &[Option<Value>]) -> Ordering {
    let number = |s: &Sql| match s {
        Sql::Integer(i) => *i as f64,
        Sql::Real(f) => *f,
        _ => 0.0,
    };
    for (x, y) in a.iter().zip(b) {
        let ((tx, vx), (ty, vy)) = (sort_key(x.as_ref()), sort_key(y.as_ref()));
        let o = tx.cmp(&ty).then_with(|| match (&vx, &vy) {
            (Sql::Text(p), Sql::Text(q)) => p.cmp(q),
            _ => number(&vx).partial_cmp(&number(&vy)).unwrap_or(Ordering::Equal),
        });
        if o != Ordering::Equal {
            return o;
        }
    }
    Ordering::Equal
}

/// Whether the (created, id) key `a` is further along a walk in `order` than `b`, as SQLite orders
/// them: numbers by value, then text by its bytes, then blobs.
fn further(a: &[Sql], b: &[Sql], order: Order) -> bool {
    let number = |s: &Sql| match s {
        Sql::Integer(i) => *i as f64,
        Sql::Real(f) => *f,
        _ => 0.0,
    };
    let id = |s: &Sql| match s {
        Sql::Text(t) => (0, t.clone()),
        _ => (1, String::new()),
    };
    let o =
        number(&a[0]).partial_cmp(&number(&b[0])).unwrap_or(Ordering::Equal).then_with(|| id(&a[1]).cmp(&id(&b[1])));
    o == if order == Order::Asc { Ordering::Greater } else { Ordering::Less }
}

/// Rows of an index range, fetched a batch at a time, each batch resuming after the last row by
/// its key columns.
pub(crate) struct IndexScan<'r, 'c> {
    read: &'r Read<'c>,
    table: Table,
    index: &'static str,
    /// Conditions with their parameters: the equal fields, then the bounds.
    eq: Vec<(String, Vec<Sql>)>,
    bounds: Vec<(String, Vec<Sql>)>,
    // A creation-time bound used in the starting key also constrains the cursor anchor.
    start_bound: Option<(String, Vec<Sql>)>,
    /// The key columns after the equal fields, then created and id: what the walk orders by.
    sort: Vec<String>,
    order: Order,
    body: String,
    after: Option<Vec<Sql>>,
    /// The most rows the next read of the store asks for.
    limit: usize,
    batch: std::vec::IntoIter<Doc>,
    done: bool,
}

/// How a walk reads its rows from the store.
enum Reads {
    /// At most this many first, then a batch at a time for as long as the caller goes on.
    First(usize),
    /// At most this many, and no more after them.
    Only(usize),
}

impl IndexScan<'_, '_> {
    /// A cursor cannot use creation times from rows the range itself cannot reach.
    fn anchor_time(&self, id: &str) -> Result<Option<f64>> {
        let mut sql = format!("select created from {} where id = ?", self.table.name());
        let mut params = vec![Sql::Text(id.to_owned())];
        for (clause, values) in self.eq.iter().chain(&self.bounds).chain(&self.start_bound) {
            sql += &format!(" and {clause}");
            params.extend(values.iter().cloned());
        }
        Ok(self
            .read
            .conn()
            .prepare_cached(&sql)?
            .query_row(rusqlite::params_from_iter(params), |row| row.get(0))
            .optional()?)
    }

    /// The query for the next batch. The cursor comes before the bounds, so SQLite seeks to it
    /// rather than to a bound it is already past.
    fn query(&self, limit: usize) -> (String, Vec<Sql>) {
        let (cmp, dir) = if self.order == Order::Asc { (">", "asc") } else { ("<", "desc") };
        let marks = |n: usize| vec!["?"; n].join(", ");
        let after = self
            .after
            .as_ref()
            .map(|keys| (format!("({}) {cmp} ({})", self.sort.join(", "), marks(keys.len())), keys.clone()));
        let terms: Vec<&(String, Vec<Sql>)> = self.eq.iter().chain(after.as_ref()).chain(&self.bounds).collect();
        // Named, as SQLite may take a shorter index on the same fields once every field is equal.
        let mut sql = format!(
            "select id, created, {}, {} from {t} indexed by {t}_{} where 1",
            self.body,
            self.sort.join(", "),
            self.index,
            t = self.table.name()
        );
        for (term, _) in &terms {
            sql += " and ";
            sql += term;
        }
        let by: Vec<String> = self.sort.iter().map(|c| format!("{c} {dir}")).collect();
        sql += &format!(" order by {} limit {limit}", by.join(", "));
        (sql, terms.into_iter().flat_map(|(_, p)| p.iter().cloned()).collect())
    }

    fn fill(&mut self, limit: usize) -> Result<()> {
        let (sql, params) = self.query(limit);
        let n = self.sort.len();
        let mut stmt = self.read.conn().prepare_cached(&sql)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params), |r| {
                let keys = (0..n).map(|i| r.get::<_, Sql>(3 + i)).collect::<rusqlite::Result<Vec<_>>>()?;
                Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?, keys))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        self.done = rows.len() < limit;
        if let Some((_, _, _, keys)) = rows.last() {
            self.after = Some(keys.clone());
        }
        let docs = rows.into_iter().map(|(id, c, body, _)| row_to_doc(id, c, &body)).collect::<Result<Vec<_>>>()?;
        self.batch = docs.into_iter();
        Ok(())
    }
}

impl Iterator for IndexScan<'_, '_> {
    type Item = Result<Doc>;

    fn next(&mut self) -> Option<Result<Doc>> {
        if let Some(d) = self.batch.next() {
            return Some(Ok(d));
        }
        if self.done {
            return None;
        }
        let limit = std::mem::replace(&mut self.limit, BATCH);
        if let Err(e) = self.fill(limit) {
            self.done = true;
            return Some(Err(e));
        }
        self.batch.next().map(Ok)
    }
}

impl<'c> Read<'c> {
    /// Correct an end cursor once, before using it with `Index::is_past`.
    pub fn resolve_index_end(
        &self,
        range: &IndexRange,
        order: Order,
        mut end: Option<Cursor>,
    ) -> Result<Option<Cursor>> {
        if let Some(cursor) = &mut end {
            let index = range.index();
            let eq = index.fields.iter().zip(&range.eq).map(|(f, v)| ((*f).to_owned(), v.clone())).collect::<Vec<_>>();
            let scan = self.index_scan(range, &eq, order, None)?;
            cursor.correct_time(&scan, index, order == Order::Desc)?;
        }
        Ok(end)
    }

    /// Rows in `range`, in the index's order (or its reverse), from just after `after`. Like
    /// `scan`, it is a `Walk` and notes a range read pinned on its equal fields.
    pub fn walk<'r>(
        &'r self,
        range: &IndexRange,
        order: Order,
        after: Option<&Cursor>,
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        self.walk_body(range, order, after, "doc".into(), Reads::First(BATCH))
    }

    /// `walk` for a caller that expects to take `rows` of long rows: no more than that are read at first. The walk does
    /// not end there. If a check drops some of them, it goes on by the batch.
    pub fn walk_expecting<'r>(
        &'r self,
        range: &IndexRange,
        order: Order,
        after: Option<&Cursor>,
        rows: usize,
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        self.walk_body(range, order, after, "doc".into(), Reads::First(rows))
    }

    /// Walk a scoped range without transferring fields the caller does not read.
    pub fn walk_projected<'r>(
        &'r self,
        range: &IndexRange,
        order: Order,
        fields: &[&str],
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        self.walk_body(range, order, None, crate::docs::projection(range.index.table, fields), Reads::First(BATCH))
    }

    /// One batch of a projected walk. The caller can reduce the next batch by the number of
    /// accepted rows and resume after the last candidate. Include the index fields in `fields`
    /// when making that cursor from a projected row.
    pub fn walk_projected_batch<'r>(
        &'r self,
        range: &IndexRange,
        order: Order,
        fields: &[&str],
        after: Option<&Cursor>,
        remaining: usize,
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        self.walk_body(range, order, after, crate::docs::projection(range.index.table, fields), Reads::Only(remaining))
    }

    fn walk_body<'r>(
        &'r self,
        range: &IndexRange,
        order: Order,
        after: Option<&Cursor>,
        body: String,
        reads: Reads,
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        let index = range.index;
        if let Some(m) = &range.mistake {
            bail!("{}.{}: {m}", index.table.name(), index.name);
        }
        for value in range.eq.iter().chain(range.lower.iter().map(|(v, _)| v)).chain(range.upper.iter().map(|(v, _)| v))
        {
            crate::docs::refuse_nul(value, true)?;
        }
        let eq: Vec<(String, Value)> =
            index.fields.iter().zip(&range.eq).map(|(f, v)| ((*f).to_owned(), v.clone())).collect();
        let pinned = track::note_range_read(self, index.table, &eq)?;
        let mut scan = self.index_scan(range, &eq, order, after)?;
        scan.body = body;
        match reads {
            Reads::First(rows) => scan.limit = rows.clamp(1, BATCH),
            Reads::Only(remaining) => {
                if !scan.done && remaining > 0 {
                    scan.fill(remaining.min(BATCH))?;
                }
                scan.done = true;
            }
        }
        Ok(Walk::new(Tracked::new(self, index.table, pinned, Rows::Index(scan))))
    }

    fn index_scan<'r>(
        &'r self,
        range: &IndexRange,
        eq: &[(String, Value)],
        order: Order,
        after: Option<&Cursor>,
    ) -> Result<IndexScan<'r, 'c>> {
        let index = range.index;
        let rest = &index.fields[eq.len()..];
        let mut sort: Vec<String> = rest.iter().flat_map(|f| columns(f)).collect();
        sort.push("created".into());
        sort.push("id".into());
        let eq_terms = eq
            .iter()
            .map(|(f, v)| {
                let [t, c] = columns(f);
                let (kind, value) = arg_key(v);
                (format!("{t} = ? and {c} = ?"), vec![Sql::Integer(kind), value])
            })
            .collect();
        let mut bounds = Vec::new();
        let mut start = None;
        let mut start_bound = None;
        for (bound, lower, inclusive_op, op) in [(&range.lower, true, ">=", ">"), (&range.upper, false, "<=", "<")] {
            let Some((value, inclusive)) = bound else { continue };
            let op = if *inclusive { inclusive_op } else { op };
            let Some(f) = rest.first() else {
                // A bound on _creationTime, checked to be a number in `bound`.
                let at = value.as_f64().unwrap_or(0.0);
                if lower == (order == Order::Asc) {
                    // Where the walk starts, as a key to walk past like a cursor's: SQLite seeks to
                    // only one of the two, so the walk starts past the one further on. An id sorts
                    // above '' and below any blob: past (at, '') takes rows at `at` in, past (at, x'')
                    // leaves them out.
                    let id = if *inclusive == lower { Sql::Text(String::new()) } else { Sql::Blob(Vec::new()) };
                    start = Some(vec![Sql::Real(at), id]);
                    start_bound = Some((format!("created {op} ?"), vec![Sql::Real(at)]));
                } else {
                    bounds.push((format!("created {op} ?"), vec![Sql::Real(at)]));
                }
                continue;
            };
            let [t, c] = columns(f);
            let (kind, v) = arg_key(value);
            // For a strict lower bound SQLite can seek to the first equal key and then step
            // through every tie. Seek beyond them all. Every creation time sorts below a blob.
            let term = if rest.len() == 1 && order == Order::Asc && op == ">" {
                format!("({t}, {c}, created) > (?, ?, x'')")
            } else {
                format!("({t}, {c}) {op} (?, ?)")
            };
            bounds.push((term, vec![Sql::Integer(kind), v]));
        }
        let mut scan = IndexScan {
            read: self,
            table: index.table,
            index: index.name,
            eq: eq_terms,
            bounds,
            start_bound,
            sort,
            order,
            body: "doc".into(),
            after: None,
            limit: BATCH,
            batch: Vec::new().into_iter(),
            done: false,
        };
        let after = after
            .map(|cursor| {
                if cursor.from_wire {
                    let mut cursor = cursor.clone();
                    cursor.correct_time(&scan, index, order == Order::Asc)?;
                    cursor.resume(index, &range.eq)
                } else {
                    cursor.resume(index, &range.eq)
                }
            })
            .transpose()?;
        match after {
            Some((Ordering::Equal, keys)) => scan.after = Some(keys),
            Some((prefix, _)) => {
                scan.done = prefix == if order == Order::Asc { Ordering::Greater } else { Ordering::Less };
            }
            None => {}
        }
        if let Some(start) = start {
            scan.after = Some(match scan.after {
                Some(cursor) if further(&cursor, &start, order) => cursor,
                _ => start,
            });
        }
        Ok(scan)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::SCHEMAS;
    use crate::{temp_db, Store};
    use krnl_core::access::{Viewer, Visible};
    use serde_json::json;

    fn obj(v: Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    fn anyone() -> Viewer {
        Viewer { user_id: "u".into(), memberships: Default::default() }
    }

    fn all(_: &Viewer, _: &Doc) -> bool {
        true
    }

    /// Every row of a walk, as `field` of each.
    fn walk_all(store: &Store, range: &IndexRange, order: Order, field: &str) -> Vec<Value> {
        store
            .read(|r| {
                let (rows, _) = r.walk(range, order, None)?.visible_page(&anyone(), &all, usize::MAX);
                Ok(rows.into_iter().map(|d| d.get().get(field).cloned().unwrap_or(Value::Null)).collect())
            })
            .unwrap()
    }

    #[test]
    fn every_declared_index_is_built_and_walked_by_it() {
        let (_store_dir, store_path) = temp_db("index-plan");
        let store = Store::open_for_test(&store_path, &[10u8; 32]).unwrap();
        for (schema, index) in SCHEMAS.iter().flat_map(|s| s.indexes.iter().map(move |i| (s, i))) {
            assert!(
                schema.migrations.iter().any(|m| m.sql.contains(&format!("create index {} on", index.sql_name()))),
                "{} has no migration in {}'s schema",
                index.sql_name(),
                schema.owner()
            );
            let mut want: Vec<String> = index.fields.iter().flat_map(|f| columns(f)).collect();
            want.extend(["created".into(), "id".into()]);
            let (plans, built) = store
                .read(|r| {
                    let built: Vec<String> = r
                        .conn()
                        .prepare(&format!(
                            "select name from pragma_index_xinfo('{}') where key = 1 order by seqno",
                            index.sql_name()
                        ))?
                        .query_map([], |row| row.get(0))?
                        .collect::<rusqlite::Result<_>>()?;
                    let mut plans = Vec::new();
                    for order in [Order::Asc, Order::Desc] {
                        for eq in 0..=index.fields.len() {
                            // The virtual hold field has a boolean key derived from the fixture.
                            let equal = |field: &str| if field == "outstandingHold" { json!(true) } else { json!("x") };
                            let mut range = index.all();
                            for f in &index.fields[..eq] {
                                range = range.eq(f, equal(f));
                            }
                            match index.fields.get(eq) {
                                Some(&"outstandingHold") => {
                                    range = range.gte("outstandingHold", false).lte("outstandingHold", true)
                                }
                                Some(f) => range = range.gt(f, 1).lte(f, 9),
                                None => range = range.gt("_creationTime", 1).lte("_creationTime", 9),
                            }
                            let pairs: Vec<(String, Value)> =
                                index.fields[..eq].iter().map(|f| ((*f).to_owned(), equal(f))).collect();
                            let mut doc = json!({"_creationTime": 1, "_id": "i"});
                            for (i, field) in index.fields.iter().enumerate() {
                                let mut field_value = &mut doc;
                                for segment in field.split('.') {
                                    field_value = &mut field_value[segment];
                                }
                                *field_value = if i < eq { equal(field) } else { json!(3) };
                            }
                            let cursor = index.cursor(doc.as_object().unwrap());
                            let (sql, params) = r.index_scan(&range, &pairs, order, Some(&cursor))?.query(BATCH);
                            let plan: Vec<String> = r
                                .conn()
                                .prepare(&format!("explain query plan {sql}"))?
                                .query_map(rusqlite::params_from_iter(params), |row| row.get(3))?
                                .collect::<rusqlite::Result<_>>()?;
                            plans.push(plan.join("; "));
                        }
                    }
                    Ok((plans, built))
                })
                .unwrap();
            assert_eq!(built, want, "{}", index.sql_name());
            for plan in plans {
                assert!(
                    plan.starts_with(&format!("SEARCH {} USING INDEX {} (", index.table.name(), index.sql_name())),
                    "{plan}"
                );
                // The seek starts at the cursor, not at the start of the range.
                assert!(plan.contains("created,id)"), "{plan}");
                assert!(!plan.contains("TEMP B-TREE"), "{plan}");
            }
        }
    }

    #[test]
    fn an_archive_seek_steps_over_the_whole_sibling_group() {
        let (_dir, path) = temp_db("archive-parent-seek");
        let store = Store::open_for_test(&path, &[19u8; 32]).unwrap();
        store
            .write(|w| {
                let page = obj(json!({"workspaceId":"w", "projectId":"p", "archived":true, "parentId":"a"}));
                for _ in 0..500 {
                    w.insert(Table::Docs, page.clone())?;
                }
                let mut next = page;
                next.insert("parentId".into(), json!("b"));
                let id = w.insert(Table::Docs, next)?;
                let index = Index::get(Table::Docs, "by_workspaceId_and_projectId_and_archived_and_parentId")?;
                let eq = [
                    ("workspaceId".into(), json!("w")),
                    ("projectId".into(), json!("p")),
                    ("archived".into(), json!(true)),
                ];
                let range = index.eq("workspaceId", "w").eq("projectId", "p").eq("archived", true).gt("parentId", "a");
                let (sql, params) = w.index_scan(&range, &eq, Order::Asc, None)?.query(BATCH);
                let mut stmt = w.conn().prepare(&sql)?;
                let ids = stmt
                    .query_map(rusqlite::params_from_iter(params), |r| r.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                assert_eq!(ids, [id]);
                let steps = stmt.get_status(rusqlite::StatementStatus::VmStep);
                assert!(steps < 500, "the seek took {steps} SQLite steps for 500 siblings");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_retained_scope_cursor_resumes_at_the_next_matching_claim() {
        let (_store_dir, store_path) = temp_db("retained-cursor");
        let store = Store::open_for_test(&store_path, &[10u8; 32]).unwrap();
        let (first, second) = store
            .write(|w| {
                let fields =
                    |project: &str| obj(json!({ "workspaceId": "w", "retainedPlace": { "projectId": project } }));
                let first = krnl_core::new_id(Table::DocMedia);
                let second = krnl_core::new_id(Table::DocMedia);
                w.insert_moved(Table::DocMedia, &first, 1.0, fields("p"))?;
                w.insert_moved(Table::DocMedia, &second, 3.0, fields("p"))?;
                w.insert(Table::DocMedia, fields("different project"))?;
                Ok((first, second))
            })
            .unwrap();
        store
            .read(|r| {
                let index = Index::get(Table::DocMedia, "by_retained_project")?;
                let range = index.eq("workspaceId", "w").eq("retainedPlace.projectId", "p");
                let anchor = r.get(Table::DocMedia, &first)?.unwrap();
                let rows = r.walk(&range, Order::Asc, Some(&index.cursor(&anchor)))?.visible_take(
                    &anyone(),
                    &|_: &Viewer, _: &Doc| true,
                    2,
                );
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].get()["_id"], second);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn a_walk_reads_what_it_is_told_to_expect_and_then_goes_on() {
        let (_store_dir, store_path) = temp_db("walk-expecting");
        let store = Store::open_for_test(&store_path, &[12u8; 32]).unwrap();
        let row = obj(json!({ "docId": "d", "markdown": "x" }));
        store.write(|w| (0..100).try_for_each(|_| w.insert(Table::DocRevisions, row.clone()).map(|_| ()))).unwrap();
        let range = Index::get(Table::DocRevisions, "by_docId_and_revision").unwrap().eq("docId", "d");
        let take = |expected: usize, n: usize| {
            crate::test_support::decoded(|| {
                store
                    .read(|r| {
                        let rows =
                            r.walk_expecting(&range, Order::Desc, None, expected)?.visible_take(&anyone(), &all, n);
                        Ok(rows.into_iter().map(|d| d.get()["_id"].clone()).collect::<Vec<_>>())
                    })
                    .unwrap()
            })
        };
        let whole = walk_all(&store, &range, Order::Desc, "_id");
        let one = take(1, 1).1;
        for (expected, first) in [(0, 1), (1, 1), (13, 13), (64, 64), (100, 64), (usize::MAX, 64)] {
            assert_eq!(take(expected, 1).1, first * one, "expecting {expected}");
            assert_eq!(take(expected, usize::MAX).0, whole, "expecting {expected}");
        }
        // One row past the first read brings in a whole batch.
        assert_eq!(take(13, 14).1, (13 + 64) * one);
    }

    /// Convex's order within a column: absent, null, numbers, booleans, strings, then creation order.
    #[test]
    fn walks_in_convex_order() {
        let (_store_dir, store_path) = temp_db("index-order");
        let store = Store::open_for_test(&store_path, &[11u8; 32]).unwrap();
        let ranks = [
            json!(2048),
            json!("b"),
            json!(true),
            json!(-5),
            json!(1024.5),
            json!(null),
            json!(false),
            json!("a"),
            json!(1024.5),
            json!(3),
        ];
        store
            .write(|w| {
                w.insert(Table::Issues, obj(json!({"projectId": "p", "status": "todo", "title": "no rank"})))?;
                for (i, rank) in ranks.iter().enumerate() {
                    w.insert(
                        Table::Issues,
                        obj(json!({"projectId": "p", "status": "todo", "rank": rank, "title": format!("t{i}")})),
                    )?;
                }
                w.insert(
                    Table::Issues,
                    obj(json!({"projectId": "p", "status": "done", "rank": 1, "title": "other column"})),
                )?;
                w.insert(
                    Table::Issues,
                    obj(json!({"projectId": "q", "status": "todo", "rank": 1, "title": "other project"})),
                )
            })
            .unwrap();
        let index = Index::get(Table::Issues, "by_projectId_and_status_and_rank").unwrap();
        let column = index.eq("projectId", "p").eq("status", "todo");
        let asc = walk_all(&store, &column, Order::Asc, "title");
        assert_eq!(
            asc,
            json!(["no rank", "t5", "t3", "t9", "t4", "t8", "t0", "t6", "t2", "t7", "t1"]).as_array().unwrap().clone()
        );
        let mut desc = walk_all(&store, &column, Order::Desc, "title");
        desc.reverse();
        assert_eq!(desc, asc);

        // A whole index, and a range of its first field only, order by the fields after it.
        let statuses = walk_all(
            &store,
            &index.eq("projectId", "p").gte("status", "done").lt("status", "todo"),
            Order::Asc,
            "title",
        );
        assert_eq!(statuses, vec![json!("other column")]);
        assert_eq!(walk_all(&store, &index.all(), Order::Asc, "projectId").last(), Some(&json!("q")));
    }

    /// Bounds as Convex reads them: absent sorts below everything, so lt takes it in and gt leaves it out.
    #[test]
    fn bounds_as_convex() {
        let (_store_dir, store_path) = temp_db("index-bounds");
        let store = Store::open_for_test(&store_path, &[12u8; 32]).unwrap();
        store
            .write(|w| {
                w.insert(Table::Issues, obj(json!({"projectId": "p", "status": "todo", "title": "none"})))?;
                for rank in [1024, 2048, 3072] {
                    w.insert(
                        Table::Issues,
                        obj(json!({"projectId": "p", "status": "todo", "rank": rank, "title": rank})),
                    )?;
                }
                Ok(())
            })
            .unwrap();
        let col = Index::get(Table::Issues, "by_projectId_and_status_and_rank")
            .unwrap()
            .eq("projectId", "p")
            .eq("status", "todo");
        let titles = |range: IndexRange, order| walk_all(&store, &range, order, "title");
        assert_eq!(titles(col.clone().gt("rank", 1024), Order::Asc), vec![json!(2048), json!(3072)]);
        assert_eq!(titles(col.clone().gte("rank", 1024).lt("rank", 3072), Order::Asc), vec![json!(1024), json!(2048)]);
        assert_eq!(titles(col.clone().lt("rank", 2048), Order::Desc), vec![json!(1024), json!("none")]);
        assert_eq!(titles(col.clone().lte("rank", 2048).gt("rank", 1024), Order::Desc), vec![json!(2048)]);
        assert_eq!(titles(col.clone().gt("rank", Value::Null), Order::Asc).len(), 3);
    }

    /// A bound on _creationTime once every field is equal, as Convex's
    /// `.withIndex(i, q => q.eq(...).gt('_creationTime', t))`: strict and inclusive, ties on the same
    /// millisecond in id order, in both orders, and resumed from a cursor as any walk is.
    #[test]
    fn a_walk_starts_after_a_creation_time() {
        let (_store_dir, store_path) = temp_db("index-created");
        let store = Store::open_for_test(&store_path, &[19u8; 32]).unwrap();
        let mut rows: Vec<(String, f64, &str)> = Vec::new();
        store
            .write(|w| {
                for (board, hid, created) in [
                    ("b", "a", 10.0),
                    ("b", "t1", 20.0),
                    ("b", "t2", 20.0),
                    ("b", "t3", 20.0),
                    ("b", "z", 30.0),
                    ("c", "other", 25.0),
                ] {
                    let id = w.insert(Table::BoardOps, obj(json!({"boardId": board, "hid": hid})))?;
                    w.conn()
                        .execute("update boardOps set created = ?1 where id = ?2", rusqlite::params![created, id])?;
                    if board == "b" {
                        rows.push((id, created, hid));
                    }
                }
                Ok(())
            })
            .unwrap();
        // Ties are walked by id: work out that order rather than assume it.
        rows.sort_by(|a, b| a.1.total_cmp(&b.1).then(a.0.cmp(&b.0)));
        let ties: Vec<Value> = rows.iter().filter(|r| r.1 == 20.0).map(|r| json!(r.2)).collect();
        let board = Index::get(Table::BoardOps, "by_boardId").unwrap().eq("boardId", "b");
        let hids = |range: IndexRange, order| walk_all(&store, &range, order, "hid");
        let reversed = |mut v: Vec<Value>| {
            v.reverse();
            v
        };

        assert_eq!(hids(board.clone().gt("_creationTime", 20), Order::Asc), [json!("z")]);
        assert_eq!(hids(board.clone().gt("_creationTime", 20.0), Order::Desc), [json!("z")]);
        assert_eq!(
            hids(board.clone().gt("_creationTime", 19.5), Order::Asc),
            [ties.clone(), vec![json!("z")]].concat()
        );
        let from = [ties.clone(), vec![json!("z")]].concat();
        assert_eq!(hids(board.clone().gte("_creationTime", 20), Order::Asc), from);
        assert_eq!(hids(board.clone().gte("_creationTime", 20), Order::Desc), reversed(from));
        assert_eq!(hids(board.clone().gt("_creationTime", 10).lt("_creationTime", 30), Order::Asc), ties);
        assert_eq!(
            hids(board.clone().lte("_creationTime", 20), Order::Desc),
            [reversed(ties.clone()), vec![json!("a")]].concat()
        );
        // Empty ranges: past the newest, and a bound that meets itself.
        assert!(hids(board.clone().gt("_creationTime", 30), Order::Asc).is_empty());
        assert!(hids(board.clone().gt("_creationTime", 20).lt("_creationTime", 20), Order::Desc).is_empty());
        assert!(hids(board.clone().lt("_creationTime", 10), Order::Asc).is_empty());

        // A page resumes after its cursor inside the bound, in a tie as anywhere.
        let range = board.clone().gt("_creationTime", 10);
        let index = range.index();
        for order in [Order::Asc, Order::Desc] {
            let (first, rest) = store
                .read(|r| {
                    let (first, _) = r.walk(&range, order, None)?.visible_page(&anyone(), &all, 2);
                    let cursor = index.cursor(first[1].get());
                    let (rest, more) = r.walk(&range, order, Some(&cursor))?.visible_page(&anyone(), &all, 10);
                    assert!(!more);
                    let hid = |d: &Visible<Doc>| d.get()["hid"].clone();
                    Ok((first.iter().map(hid).collect::<Vec<_>>(), rest.iter().map(hid).collect::<Vec<_>>()))
                })
                .unwrap();
            let all_of = hids(range.clone(), order);
            assert_eq!([first, rest].concat(), all_of);
        }

        // A cursor outside the bound: the walk starts at whichever of the two is further on.
        let at = |hid: &str| {
            let (id, created, hid) = rows.iter().find(|r| r.2 == hid).unwrap();
            index.cursor(&obj(json!({"_id": id, "_creationTime": created, "boardId": "b", "hid": hid})))
        };
        let from = |range: &IndexRange, order, cursor: &Cursor| -> Vec<Value> {
            store
                .read(|r| {
                    let (rows, _) = r.walk(range, order, Some(cursor))?.visible_page(&anyone(), &all, 100);
                    Ok(rows.iter().map(|d| d.get()["hid"].clone()).collect())
                })
                .unwrap()
        };
        assert_eq!(from(&board.clone().gt("_creationTime", 20), Order::Asc, &at("a")), [json!("z")]);
        assert_eq!(
            from(&board.clone().gte("_creationTime", 20), Order::Asc, &at("a")),
            [ties.clone(), vec![json!("z")]].concat()
        );
        assert_eq!(
            from(&board.clone().lte("_creationTime", 20), Order::Desc, &at("z")),
            [reversed(ties.clone()), vec![json!("a")]].concat()
        );
        assert_eq!(from(&board.clone().gte("_creationTime", 20), Order::Asc, &at(ties[0].as_str().unwrap())).len(), 3);

        // Every field of a longer index equal first.
        store
            .write(|w| {
                for (rank, created) in [(1, 5.0), (1, 6.0), (2, 7.0)] {
                    let id = w.insert(
                        Table::Issues,
                        obj(json!({"projectId": "p", "status": "todo", "rank": rank, "title": created})),
                    )?;
                    w.conn().execute("update issues set created = ?1 where id = ?2", rusqlite::params![created, id])?;
                }
                Ok(())
            })
            .unwrap();
        let col = Index::get(Table::Issues, "by_projectId_and_status_and_rank")
            .unwrap()
            .eq("projectId", "p")
            .eq("status", "todo")
            .eq("rank", 1);
        assert_eq!(walk_all(&store, &col.clone().gt("_creationTime", 5), Order::Asc, "title"), [json!(6.0)]);
        assert_eq!(walk_all(&store, &col.gte("_creationTime", 5), Order::Desc, "title"), [json!(6.0), json!(5.0)]);
    }

    /// Convex bounds _creationTime only once every field of the index is equal, and by a number.
    #[test]
    fn a_creation_time_bound_needs_every_field_equal() {
        let (_store_dir, store_path) = temp_db("index-created-mistakes");
        let store = Store::open_for_test(&store_path, &[20u8; 32]).unwrap();
        let index = Index::get(Table::Issues, "by_projectId_and_status_and_rank").unwrap();
        let board = Index::get(Table::BoardOps, "by_boardId").unwrap();
        for range in [
            board.all().gt("_creationTime", 1),
            index.eq("projectId", "p").eq("status", "todo").gt("_creationTime", 1),
            board.eq("boardId", "b").gt("_creationTime", "1"),
            board.eq("boardId", "b").gt("_creationTime", 1).gte("_creationTime", 2),
            board.eq("boardId", "b").gt("_creationTime", 1).eq("hid", "h"),
        ] {
            assert!(store.read(|r| r.walk(&range, Order::Asc, None).map(|_| ())).is_err(), "{range:?}");
        }
    }

    /// A workspace's channels: those in no project first, then by project, each in creation order.
    #[test]
    fn absent_fields_sort_first_and_match_null() {
        let (_store_dir, store_path) = temp_db("index-absent");
        let store = Store::open_for_test(&store_path, &[13u8; 32]).unwrap();
        store
            .write(|w| {
                for (name, project) in
                    [("b1", Some("pb")), ("general", None), ("a1", Some("pa")), ("b2", Some("pb")), ("random", None)]
                {
                    let mut doc = obj(json!({"workspaceId": "w", "name": name}));
                    if let Some(p) = project {
                        doc.insert("projectId".into(), json!(p));
                    }
                    w.insert(Table::Channels, doc)?;
                }
                Ok(())
            })
            .unwrap();
        let index = Index::get(Table::Channels, "by_workspaceId_and_projectId").unwrap();
        assert_eq!(
            walk_all(&store, &index.eq("workspaceId", "w"), Order::Asc, "name"),
            vec![json!("general"), json!("random"), json!("a1"), json!("b1"), json!("b2")]
        );
        let none: Option<&str> = None;
        assert_eq!(
            walk_all(&store, &index.eq("workspaceId", "w").eq("projectId", none), Order::Asc, "name"),
            vec![json!("general"), json!("random")]
        );
        assert_eq!(
            walk_all(&store, &index.eq("workspaceId", "w").eq("projectId", "pb"), Order::Desc, "name"),
            vec![json!("b2"), json!("b1")]
        );
    }

    /// A page resumes from its cursor's values. Whatever arrives, goes or moves between pages, a row
    /// that stayed ahead of the cursor is given once, and one that moved ahead of it in its new place.
    #[test]
    fn pages_resume_by_key_while_rows_change() {
        let (_store_dir, store_path) = temp_db("index-pages");
        let store = Store::open_for_test(&store_path, &[14u8; 32]).unwrap();
        let ids: Vec<String> = store
            .write(|w| {
                (1..=10)
                    .map(|rank| {
                        w.insert(
                            Table::Issues,
                            obj(json!({"projectId": "p", "status": "todo", "rank": rank, "title": rank})),
                        )
                    })
                    .collect()
            })
            .unwrap();
        let index = Index::get(Table::Issues, "by_projectId_and_status_and_rank").unwrap();
        let col = index.eq("projectId", "p").eq("status", "todo");
        let page = |after: Option<&Cursor>, n: usize| {
            store
                .read(|r| {
                    let (rows, more) = r.walk(&col, Order::Asc, after)?.visible_page(&anyone(), &all, n);
                    let rows: Vec<Doc> = rows.into_iter().map(Visible::into_inner).collect();
                    Ok((rows, more))
                })
                .unwrap()
        };
        let (first, more) = page(None, 3);
        assert!(more);
        assert_eq!(first.iter().map(|d| d["title"].clone()).collect::<Vec<_>>(), vec![json!(1), json!(2), json!(3)]);
        let cursor = Cursor::decode(&index.cursor(&first[2]).encode()).unwrap();

        // Between pages: the row at the cursor goes, one arrives just after it and one before it, a
        // row from the next page moves behind the cursor and one from behind moves ahead.
        store
            .write(|w| {
                w.delete(Table::Issues, &ids[2])?;
                w.insert(Table::Issues, obj(json!({"projectId": "p", "status": "todo", "rank": 3.5, "title": 3.5})))?;
                w.insert(Table::Issues, obj(json!({"projectId": "p", "status": "todo", "rank": 0.5, "title": 0.5})))?;
                w.patch(Table::Issues, &ids[8], obj(json!({"rank": 2.5})))?;
                w.patch(Table::Issues, &ids[0], obj(json!({"rank": 7.5})))
            })
            .unwrap();
        let (rest, more) = page(Some(&cursor), 100);
        assert!(!more);
        assert_eq!(
            rest.iter().map(|d| d["title"].clone()).collect::<Vec<_>>(),
            vec![json!(3.5), json!(4), json!(5), json!(6), json!(7), json!(1), json!(8), json!(10)]
        );
    }

    /// Hundreds of rows with the same rank page in creation order across the store's batches.
    #[test]
    fn ties_page_in_creation_order_across_batches() {
        let (_store_dir, store_path) = temp_db("index-ties");
        let store = Store::open_for_test(&store_path, &[15u8; 32]).unwrap();
        let ids: Vec<String> = store
            .write(|w| {
                (0..300)
                    .map(|i| {
                        w.insert(
                            Table::Issues,
                            obj(json!({"projectId": "p", "status": "todo", "rank": 1024, "title": i})),
                        )
                    })
                    .collect()
            })
            .unwrap();
        let index = Index::get(Table::Issues, "by_projectId_and_status_and_rank").unwrap();
        let col = index.eq("projectId", "p").eq("status", "todo");
        for order in [Order::Asc, Order::Desc] {
            let mut seen: Vec<String> = Vec::new();
            let mut after: Option<Cursor> = None;
            loop {
                let (rows, more) = store
                    .read(|r| {
                        let (rows, more) = r.walk(&col, order, after.as_ref())?.visible_page(
                            &anyone(),
                            &|_: &Viewer, d: &Doc| d["title"].as_i64().unwrap() % 7 != 0,
                            40,
                        );
                        Ok((rows.into_iter().map(Visible::into_inner).collect::<Vec<_>>(), more))
                    })
                    .unwrap();
                seen.extend(rows.iter().map(|d| d["_id"].as_str().unwrap().to_owned()));
                after = rows.last().map(|d| index.cursor(d));
                if !more {
                    break;
                }
            }
            let mut want: Vec<String> =
                ids.iter().enumerate().filter(|(i, _)| i % 7 != 0).map(|(_, id)| id.clone()).collect();
            if order == Order::Desc {
                want.reverse();
            }
            assert_eq!(seen, want);
        }
    }

    /// A page bounded by an end cursor stops after it, however many rows follow.
    #[test]
    fn a_page_runs_up_to_its_end_cursor() {
        let (_store_dir, store_path) = temp_db("index-end");
        let store = Store::open_for_test(&store_path, &[16u8; 32]).unwrap();
        store
            .write(|w| {
                for (i, rev) in [3, 1, 2, 5, 4].into_iter().enumerate() {
                    w.insert(
                        Table::IssueDescriptions,
                        obj(json!({"issueId": "i", "revision": rev, "description": format!("d{i}"), "authorId": "m"})),
                    )?;
                }
                Ok(())
            })
            .unwrap();
        let index = Index::get(Table::IssueDescriptions, "by_issueId_and_revision").unwrap();
        let range = index.eq("issueId", "i");
        let revisions = store
            .read(|r| {
                let (rows, _) = r.walk(&range, Order::Desc, None)?.visible_page(&anyone(), &all, 2);
                let end = index.cursor(rows[1].get());
                let (rows, more) = r
                    .walk(&range, Order::Desc, None)?
                    .visible_until(&anyone(), &all, usize::MAX, |d| index.is_past(d, &end, Order::Desc));
                assert!(more);
                Ok(rows.iter().map(|d| d.get()["revision"].clone()).collect::<Vec<_>>())
            })
            .unwrap();
        assert_eq!(revisions, vec![json!(5), json!(4)]);
    }

    // TS: hub/server/engine/floatDigits.test.ts:173-226.
    #[test]
    fn legacy_cursor_bounds_use_the_anchor_or_widen_when_it_is_gone() {
        let (_store_dir, store_path) = temp_db("index-legacy-cursor");
        let store = Store::open_for_test(&store_path, &[16u8; 32]).unwrap();
        let base = 1_793_892_337_704.0;
        let entries = [(-0.1, "old"), (0.001, "a"), (0.003, "b"), (0.007, "c"), (0.009, "d"), (0.1, "new")];
        let ids: Vec<String> = store
            .write(|w| {
                entries
                    .into_iter()
                    .map(|(offset, name)| {
                        let id = krnl_core::new_id(Table::Channels);
                        let doc = obj(json!({"workspaceId": "w", "projectId": "p", "name": name}));
                        w.insert_moved(Table::Channels, &id, base + offset, doc)?;
                        Ok(id)
                    })
                    .collect()
            })
            .unwrap();
        let index = Index::get(Table::Channels, "by_workspaceId_and_projectId").unwrap();
        let range = index.eq("workspaceId", "w").eq("projectId", "p");
        let legacy = |i: usize, saved: f64| {
            Cursor::decode(&json!(["\"w\"", "\"p\"", saved.to_string(), json!(ids[i]).to_string()]).to_string())
                .unwrap()
        };
        let early = legacy(2, base);
        let late = legacy(3, base + 0.01);
        let page = |order, after: Option<&Cursor>, end: Option<Cursor>| {
            store
                .read(|r| {
                    let end = r.resolve_index_end(&range, order, end)?;
                    let rows = r
                        .walk(&range, order, after)?
                        .take_while(|row| end.as_ref().is_none_or(|end| !index.is_past(row, end, order)))
                        .visible_take(&anyone(), &all, usize::MAX);
                    Ok(rows.into_iter().map(|row| row.get()["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>())
                })
                .unwrap()
        };
        assert_eq!(page(Order::Asc, Some(&late), None), ["d", "new"]);
        assert_eq!(page(Order::Desc, Some(&early), None), ["a", "old"]);
        assert_eq!(page(Order::Asc, None, Some(early.clone())), ["old", "a", "b"]);
        assert_eq!(page(Order::Desc, None, Some(late.clone())), ["new", "d", "c"]);

        let outside = krnl_core::new_id(Table::Channels);
        store
            .write(|w| {
                w.insert_moved(
                    Table::Channels,
                    &outside,
                    base + 100.0,
                    obj(json!({"workspaceId":"w","projectId":"another-project","name":"outside"})),
                )
            })
            .unwrap();
        let anchor = |id: &str| {
            Cursor::decode(&json!(["\"w\"", "\"p\"", base.to_string(), json!(id).to_string()]).to_string()).unwrap()
        };
        let foreign = anchor(&outside);
        let missing = anchor(&krnl_core::new_id(Table::Channels));
        for order in [Order::Asc, Order::Desc] {
            assert_eq!(page(order, Some(&foreign), None), page(order, Some(&missing), None));
            assert_eq!(page(order, None, Some(foreign.clone())), page(order, None, Some(missing.clone())));
        }

        // With a creation-time seek, the starting bound still fences the cursor's anchor.
        for (order, range, outside_id) in [
            (Order::Asc, range.clone().gt(CREATED, base), &ids[0]),
            (Order::Desc, range.clone().lt(CREATED, base + 0.1), &ids[5]),
        ] {
            store
                .read(|r| {
                    let eq = [("workspaceId".to_owned(), json!("w")), ("projectId".to_owned(), json!("p"))];
                    let scan = r.index_scan(&range, &eq, order, None)?;
                    assert_eq!(scan.anchor_time(outside_id)?, None);
                    assert_eq!(scan.anchor_time(&ids[2])?, Some(base + 0.003));
                    Ok(())
                })
                .unwrap();
        }

        store
            .write(|w| {
                w.delete(Table::Channels, &ids[2])?;
                w.delete(Table::Channels, &ids[3])?;
                Ok(())
            })
            .unwrap();
        assert_eq!(page(Order::Asc, Some(&late), None), ["a", "d", "new"]);
        assert_eq!(page(Order::Desc, Some(&early), None), ["d", "a", "old"]);
        assert_eq!(page(Order::Asc, None, Some(early)), ["old", "a", "d"]);
        assert_eq!(page(Order::Desc, None, Some(late)), ["new", "d", "a"]);
    }

    #[test]
    fn resuming_with_another_prefix_uses_the_whole_index_key() {
        let (_store_dir, store_path) = temp_db("index-prefix");
        let store = Store::open_for_test(&store_path, &[16u8; 32]).unwrap();
        store
            .write(|w| {
                for rev in [1, 3] {
                    w.insert(
                        Table::IssueDescriptions,
                        obj(json!({"issueId":"b","revision":rev,"description":"text","authorId":"m"})),
                    )?;
                }
                Ok(())
            })
            .unwrap();
        let index = Index::get(Table::IssueDescriptions, "by_issueId_and_revision").unwrap();
        let range = index.eq("issueId", "b");
        let cursor = |issue| index.cursor(&obj(json!({"issueId":issue,"revision":2,"_creationTime":0,"_id":"id"})));
        let revisions = |order, issue| {
            store
                .read(|r| {
                    Ok(r.walk(&range, order, Some(&cursor(issue)))?
                        .visible_take(&anyone(), &all, 10)
                        .into_iter()
                        .map(|d| d.get()["revision"].clone())
                        .collect::<Vec<_>>())
                })
                .unwrap()
        };
        assert_eq!(revisions(Order::Asc, "a"), [json!(1), json!(3)]);
        assert!(revisions(Order::Asc, "c").is_empty());
        assert_eq!(revisions(Order::Desc, "c"), [json!(3), json!(1)]);
        assert!(revisions(Order::Desc, "a").is_empty());
        assert_eq!(revisions(Order::Asc, "b"), [json!(3)]);
    }

    // TS: hub/server/engine/floatDigits.test.ts string index scans and both cursor bounds
    #[test]
    fn string_index_scans_and_cursor_bounds_use_utf8_byte_order() {
        let (_store_dir, store_path) = temp_db("index-string-order");
        let store = Store::open_for_test(&store_path, &[16u8; 32]).unwrap();
        let index = Index::get(Table::HistorySessions, "by_userId_and_project_and_endedAt").unwrap();
        let owner = index.eq("userId", "test-user");
        store
            .write(|w| {
                for project in ["a", "Z"] {
                    w.insert(Table::HistorySessions, obj(json!({"userId":"test-user","project":project,"endedAt":1})))?;
                }
                Ok(())
            })
            .unwrap();
        store
            .read(|r| {
                let first = r.walk(&owner, Order::Asc, None)?.visible_take(&anyone(), &all, 1);
                let first = first[0].get();
                assert_eq!(first["project"], "Z");
                let boundary = index.cursor(first);
                let project = owner.clone().eq("project", "a");
                for (order, after, before) in [(Order::Asc, 1, 0), (Order::Desc, 0, 1)] {
                    assert_eq!(
                        r.walk(&project, order, Some(&boundary))?.visible_take(&anyone(), &all, 10).len(),
                        after
                    );
                    let rows = r
                        .walk(&project, order, None)?
                        .visible_until(&anyone(), &all, 10, |doc| index.is_past(doc, &boundary, order))
                        .0;
                    assert_eq!(rows.len(), before);
                }
                Ok(())
            })
            .unwrap();
    }

    /// The cursor is written as today's backend writes it, so the UI holds the same text.
    #[test]
    fn cursors_read_as_todays_backend_writes_them() {
        let index = Index::get(Table::Channels, "by_workspaceId_and_projectId").unwrap();
        let doc =
            obj(json!({"_creationTime": 1793892337704.001, "_id": "c1", "workspaceId": "w\"1", "name": "general"}));
        let text = index.cursor(&doc).encode();
        assert_eq!(text, r#"["\"w\\\"1\"",null,"1793892337704.001","\"c1\""]"#);
        assert_eq!(Cursor::decode(&text), Some(index.cursor(&doc)));
        let whole = obj(json!({"_creationTime": 1793892337704i64, "_id": "c2", "workspaceId": "w", "projectId": "p"}));
        assert_eq!(index.cursor(&whole).encode(), r#"["\"w\"","\"p\"","1793892337704","\"c2\""]"#);
        assert_eq!(js_json(&json!(1024.0)), "1024");
        assert_eq!(Cursor::decode("not a cursor"), None);
    }

    /// A walk notes its read as scan does: pinned on an id it is equal to, otherwise row by row.
    #[test]
    fn walks_note_reads_as_scans_do() {
        let (_store_dir, store_path) = temp_db("index-track");
        let store = Store::open_for_test(&store_path, &[17u8; 32]).unwrap();
        let (ws, project) = store
            .write(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                let p = w.insert(Table::Projects, obj(json!({"workspaceId": ws, "name": "P"})))?;
                w.insert(Table::Issues, obj(json!({"workspaceId": ws, "projectId": p, "status": "todo", "rank": 1})))?;
                Ok((ws, p))
            })
            .unwrap();
        let index = Index::get(Table::Issues, "by_projectId_and_status_and_rank").unwrap();
        let pinned = store
            .read_tracked(|r| {
                Ok(r.walk(&index.eq("projectId", project.as_str()), Order::Asc, None)?
                    .visible_page(&anyone(), &all, 10)
                    .0
                    .len())
            })
            .unwrap();
        assert_eq!(pinned.0, 1);
        assert_eq!(pinned.1 .0.keys().collect::<Vec<_>>(), vec![&format!("id:{project}")]);
        let unpinned = store
            .read_tracked(|r| Ok(r.walk(&index.all(), Order::Asc, None)?.visible_page(&anyone(), &all, 10).0.len()))
            .unwrap();
        assert_eq!(unpinned.1 .0.keys().collect::<Vec<_>>(), vec![&format!("ws:{ws}")]);
    }

    #[test]
    fn mistakes_in_a_range_are_reported() {
        let (_store_dir, store_path) = temp_db("index-mistakes");
        let store = Store::open_for_test(&store_path, &[18u8; 32]).unwrap();
        let index = Index::get(Table::Issues, "by_projectId_and_status_and_rank").unwrap();
        for range in [
            index.eq("status", "todo"),
            index.eq("projectId", "p").gt("status", "a").eq("status", "b"),
            index.eq("projectId", "p").gt("status", "a").gte("status", "b"),
        ] {
            let err = store.read(|r| r.walk(&range, Order::Asc, None).map(|_| ())).unwrap_err();
            assert!(err.to_string().starts_with("issues.by_projectId_and_status_and_rank: "), "{err}");
        }
        assert_eq!(
            Index::get(Table::Issues, "by_title").unwrap_err().to_string(),
            "Index \"by_title\" is not declared on table \"issues\""
        );
        let other = Cursor::decode(r#"["\"w\"",null,"1","\"c\""]"#).unwrap();
        assert!(store.read(|r| r.walk(&index.all(), Order::Asc, Some(&other)).map(|_| ())).is_err());
    }
    #[test]
    fn signed_zero_creation_bounds_and_cursors_compare_numbers_before_ids() {
        let (_store_dir, store_path) = temp_db("index-zero");
        let store = Store::open_for_test(&store_path, &[25u8; 32]).unwrap();
        store
            .write(|w| {
                for (id, created) in [("before", -1.0), ("a", 0.0), ("b", 0.0), ("after", 1.0)] {
                    w.conn().execute(
                        "insert into boardOps (id,created,doc) values (?1,?2,?3)",
                        rusqlite::params![id, created, json!({"boardId":"board"}).to_string()],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        let index = Index::get(Table::BoardOps, "by_boardId").unwrap();
        for zero in [-0.0, 0.0] {
            for bound in 0..4 {
                let base = index.eq("boardId", "board");
                let range = match bound {
                    0 => base.gt(CREATED, zero),
                    1 => base.gte(CREATED, zero),
                    2 => base.lt(CREATED, zero),
                    _ => base.lte(CREATED, zero),
                };
                for order in [Order::Asc, Order::Desc] {
                    for cursor_zero in [-0.0, 0.0] {
                        for cursor in [
                            None,
                            Some(index.cursor(&obj(json!({"boardId":"board","_creationTime":cursor_zero,"_id":"a"})))),
                        ] {
                            let mut want: Vec<&str> = [("before", -1.0), ("a", 0.0), ("b", 0.0), ("after", 1.0)]
                                .into_iter()
                                .filter(|(id, t)| {
                                    let within = match bound {
                                        0 => *t > 0.0,
                                        1 => *t >= 0.0,
                                        2 => *t < 0.0,
                                        _ => *t <= 0.0,
                                    };
                                    within
                                        && (cursor.is_none()
                                            || match order {
                                                Order::Asc => *t > 0.0 || (*t == 0.0 && *id > "a"),
                                                Order::Desc => *t < 0.0 || (*t == 0.0 && *id < "a"),
                                            })
                                })
                                .map(|(id, _)| id)
                                .collect();
                            if order == Order::Desc {
                                want.reverse();
                            }
                            let got: Vec<String> = store
                                .read(|r| {
                                    Ok(r.walk(&range, order, cursor.as_ref())?
                                        .visible_take(&anyone(), &all, 100)
                                        .iter()
                                        .map(|d| d.get().get("_id").unwrap().as_str().unwrap().to_owned())
                                        .collect())
                                })
                                .unwrap();
                            assert_eq!(got, want, "{zero} {bound} {order:?} {cursor:?}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn decoded_cursor_values_refuse_nul_even_in_the_equal_prefix() {
        let (_store_dir, store_path) = temp_db("cursor-nul");
        let store = Store::open_for_test(&store_path, &[32u8; 32]).unwrap();
        let index = Index::get(Table::BoardOps, "by_boardId_and_hid").unwrap();
        let valid = index.cursor(&obj(json!({"boardId":"b","hid":"a","_creationTime":0,"_id":"id"})));
        let log = store.ops_since(0, 10000).unwrap();
        for (key, value) in
            [(0, json!("b\u{0}")), (1, json!("a\u{0}")), (1, json!({"bad\u{0}key":"a"})), (3, json!("id\u{0}"))]
        {
            let mut cursor = valid.clone();
            cursor.keys[key] = Some(value);
            let cursor = Cursor::decode(&cursor.encode()).unwrap();
            for range in [index.all(), index.eq("boardId", "b"), index.eq("boardId", "b").eq("hid", "a")] {
                for order in [Order::Asc, Order::Desc] {
                    let error = store.read(|r| r.walk(&range, order, Some(&cursor)).map(|_| ())).unwrap_err();
                    assert!(error.to_string().contains("U+0000"), "{error:#}");
                }
            }
        }
        let mut literal = valid;
        literal.keys[1] = Some(json!(r"a\u0000"));
        assert!(store.read(|r| r.walk(&index.all(), Order::Asc, Some(&literal)).map(|_| ())).is_ok());
        assert_eq!(store.ops_since(0, 10000).unwrap(), log);
    }

    #[test]
    fn raw_query_values_are_refused_instead_of_storage_normalised() {
        let (_store_dir, store_path) = temp_db("index-nul-query");
        let store = Store::open_for_test(&store_path, &[26u8; 32]).unwrap();
        let index = Index::get(Table::BoardOps, "by_boardId_and_hid").unwrap();
        for range in [
            index.eq("boardId", "b").eq("hid", "h\u{0}id"),
            index.eq("boardId", "b").gt("hid", "h\u{0}id"),
            index.eq("boardId", "b").lt("hid", json!({"bad\u{0}key":"x"})),
        ] {
            assert!(store.read(|r| r.walk(&range, Order::Asc, None).map(|_| ())).is_err());
        }
    }
}
