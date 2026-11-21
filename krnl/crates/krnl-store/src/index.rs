//! Walks along the Convex indexes in hub/convex/schema.ts, in Convex's order: rows whose leading
//! fields equal the range's, ordered by the index's other fields, then creation time, then id. A
//! walk resumes by key (`Cursor`). An old cursor whose anchor was deleted may repeat rows.
//!
//! Values order as Convex orders them: absent, null, numbers, booleans, strings, then arrays and
//! objects (by their JSON text, an approximation; no index here holds one). Strings compare by their
//! UTF-8 bytes (SQLite's binary collation), which is code point order: it differs from Convex's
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
        let mut keys: Vec<Option<Value>> = self.fields.iter().map(|f| doc.get(*f).cloned()).collect();
        keys.push(doc.get("_creationTime").cloned());
        keys.push(doc.get("_id").cloned());
        Cursor { keys, from_wire: false }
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

/// The two key columns of a field (schema/mod.rs, `key!`): its kind of value, then the value.
fn columns(field: &str) -> [String; 2] {
    [format!("ix_{field}_t"), format!("ix_{field}_v")]
}

/// Part of an index, as Convex's `withIndex` range: equal values for its first fields in order,
/// then at most one lower and one upper bound on the next field. A mistake (a field out of order,
/// two lower bounds) is reported by `Read::walk`, as Convex reports it when the query runs.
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
        if !self.expect(field) {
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
        let Value::Array(items) = serde_json::from_str(s).ok()? else { return None };
        let keys = items
            .into_iter()
            .map(|k| match k {
                Value::Null => Some(None),
                Value::String(text) => serde_json::from_str(&text).ok().map(Some),
                _ => None,
            })
            .collect::<Option<Vec<_>>>()?;
        Some(Cursor { keys, from_wire: true })
    }

    /// TS: hub/server/engine/runtime.ts:884-900. Old cursors rounded this key to 15 digits.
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

    /// The key columns' values to resume after, leaving out the first `eq` fields the range fixes.
    fn resume(&self, index: &Index, eq: usize) -> Result<Vec<Sql>> {
        let n = index.fields.len();
        let created = self.keys.get(n).and_then(Option::as_ref).and_then(Value::as_f64);
        let id = self.keys.get(n + 1).and_then(Option::as_ref).and_then(Value::as_str);
        let (Some(created), Some(id), true) = (created, id, self.keys.len() == n + 2) else {
            bail!("the cursor is not one of {}.{}", index.table.name(), index.name)
        };
        let mut out = Vec::with_capacity(2 * (n - eq) + 2);
        for k in &self.keys[eq..n] {
            let (t, v) = sort_key(k.as_ref());
            out.push(Sql::Integer(t));
            out.push(v);
        }
        out.push(Sql::Real(created));
        out.push(Sql::Text(id.to_owned()));
        Ok(out)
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
fn arg_key(v: &Value) -> (i64, Sql) {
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

/// Rows of an index range, fetched a batch at a time, each batch resuming after the last row by
/// its key columns.
pub(crate) struct IndexScan<'r, 'c> {
    read: &'r Read<'c>,
    table: Table,
    /// Conditions with their parameters: the equal fields, then the bounds.
    eq: Vec<(String, Vec<Sql>)>,
    bounds: Vec<(String, Vec<Sql>)>,
    /// The key columns after the equal fields, then created and id: what the walk orders by.
    sort: Vec<String>,
    order: Order,
    body: String,
    after: Option<Vec<Sql>>,
    batch: std::vec::IntoIter<Doc>,
    done: bool,
}

impl IndexScan<'_, '_> {
    /// A cursor cannot use creation times from rows the range itself cannot reach.
    fn anchor_time(&self, id: &str) -> Result<Option<f64>> {
        let mut sql = format!("select created from {} where id = ?", self.table.name());
        let mut params = vec![Sql::Text(id.to_owned())];
        for (clause, values) in self.eq.iter().chain(&self.bounds) {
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
    fn query(&self) -> (String, Vec<Sql>) {
        let (cmp, dir) = if self.order == Order::Asc { (">", "asc") } else { ("<", "desc") };
        let marks = |n: usize| vec!["?"; n].join(", ");
        let after = self
            .after
            .as_ref()
            .map(|keys| (format!("({}) {cmp} ({})", self.sort.join(", "), marks(keys.len())), keys.clone()));
        let terms: Vec<&(String, Vec<Sql>)> = self.eq.iter().chain(after.as_ref()).chain(&self.bounds).collect();
        let mut sql =
            format!("select id, created, {}, {} from {} where 1", self.body, self.sort.join(", "), self.table.name());
        for (term, _) in &terms {
            sql += " and ";
            sql += term;
        }
        let by: Vec<String> = self.sort.iter().map(|c| format!("{c} {dir}")).collect();
        sql += &format!(" order by {} limit {BATCH}", by.join(", "));
        (sql, terms.into_iter().flat_map(|(_, p)| p.iter().cloned()).collect())
    }

    fn fill(&mut self) -> Result<()> {
        let (sql, params) = self.query();
        let n = self.sort.len();
        let mut stmt = self.read.conn().prepare_cached(&sql)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params), |r| {
                let keys = (0..n).map(|i| r.get::<_, Sql>(3 + i)).collect::<rusqlite::Result<Vec<_>>>()?;
                Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?, keys))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        self.done = rows.len() < BATCH;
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
        if let Err(e) = self.fill() {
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
        self.walk_body(range, order, after, "doc".into())
    }

    /// Walk a scoped range without transferring fields the caller does not read.
    pub fn walk_projected<'r>(
        &'r self,
        range: &IndexRange,
        order: Order,
        fields: &[&str],
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        self.walk_body(range, order, None, crate::docs::projection(fields))
    }

    fn walk_body<'r>(
        &'r self,
        range: &IndexRange,
        order: Order,
        after: Option<&Cursor>,
        body: String,
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        let index = range.index;
        if let Some(m) = &range.mistake {
            bail!("{}.{}: {m}", index.table.name(), index.name);
        }
        let eq: Vec<(String, Value)> =
            index.fields.iter().zip(&range.eq).map(|(f, v)| ((*f).to_owned(), v.clone())).collect();
        let pinned = track::note_range_read(self, index.table, &eq)?;
        let mut scan = self.index_scan(range, &eq, order, after)?;
        scan.body = body;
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
        if let Some(f) = rest.first() {
            let [t, c] = columns(f);
            for (bound, inclusive_op, op) in [(&range.lower, ">=", ">"), (&range.upper, "<=", "<")] {
                let Some((value, inclusive)) = bound else { continue };
                let op = if *inclusive { inclusive_op } else { op };
                let (kind, v) = arg_key(value);
                bounds.push((format!("({t}, {c}) {op} (?, ?)"), vec![Sql::Integer(kind), v]));
            }
        }
        let mut scan = IndexScan {
            read: self,
            table: index.table,
            eq: eq_terms,
            bounds,
            sort,
            order,
            body: "doc".into(),
            after: None,
            batch: Vec::new().into_iter(),
            done: false,
        };
        scan.after = after
            .map(|cursor| {
                if cursor.from_wire {
                    let mut cursor = cursor.clone();
                    cursor.correct_time(&scan, index, order == Order::Asc)?;
                    cursor.resume(index, eq.len())
                } else {
                    cursor.resume(index, eq.len())
                }
            })
            .transpose()?;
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
        let store = Store::open(&temp_db("index-plan"), &[10u8; 32]).unwrap();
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
                            let mut range = index.all();
                            for f in &index.fields[..eq] {
                                range = range.eq(f, "x");
                            }
                            if let Some(f) = index.fields.get(eq) {
                                range = range.gt(f, 1).lte(f, 9);
                            }
                            let pairs: Vec<(String, Value)> =
                                index.fields[..eq].iter().map(|f| ((*f).to_owned(), json!("x"))).collect();
                            let mut doc = obj(json!({"_creationTime": 1, "_id": "i"}));
                            for f in index.fields {
                                doc.insert((*f).to_owned(), json!(3));
                            }
                            let (sql, params) = r.index_scan(&range, &pairs, order, Some(&index.cursor(&doc)))?.query();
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

    /// Convex's order within a column: absent, null, numbers, booleans, strings, then creation order.
    #[test]
    fn walks_in_convex_order() {
        let store = Store::open(&temp_db("index-order"), &[11u8; 32]).unwrap();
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
        let store = Store::open(&temp_db("index-bounds"), &[12u8; 32]).unwrap();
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

    /// A workspace's channels: those in no project first, then by project, each in creation order.
    #[test]
    fn absent_fields_sort_first_and_match_null() {
        let store = Store::open(&temp_db("index-absent"), &[13u8; 32]).unwrap();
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
        let store = Store::open(&temp_db("index-pages"), &[14u8; 32]).unwrap();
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
        let store = Store::open(&temp_db("index-ties"), &[15u8; 32]).unwrap();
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
        let store = Store::open(&temp_db("index-end"), &[16u8; 32]).unwrap();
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
        let store = Store::open(&temp_db("index-legacy-cursor"), &[16u8; 32]).unwrap();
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
        let store = Store::open(&temp_db("index-track"), &[17u8; 32]).unwrap();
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
        let store = Store::open(&temp_db("index-mistakes"), &[18u8; 32]).unwrap();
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
}
