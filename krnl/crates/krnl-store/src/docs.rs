//! Rows as JSON documents in the shape the UI already knows (`_id`, `_creationTime`, then fields),
//! read by id or walked along an index, and written through the change log.

use std::collections::HashSet;

use anyhow::{bail, Result};
use krnl_core::access::Walk;
use krnl_core::{new_id, table_number_of, Table};
use rusqlite::types::Value as Sql;
use rusqlite::OptionalExtension;
use serde_json::{Map, Value};

use crate::index::IndexScan;
use crate::ops::{key_field, merged_per_key, TOMBSTONE};
use crate::{track, Read, Write};

pub type Doc = Map<String, Value>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Order {
    Asc,
    Desc,
}

/// Where a listing stopped: the creation time and id of the last row it gave.
#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    pub created: f64,
    pub id: String,
}

impl Page {
    /// The cursor the UI holds: opaque to it, as Convex's were.
    pub fn encode(&self) -> String {
        format!("{}:{}", self.created, self.id)
    }

    pub fn decode(s: &str) -> Option<Page> {
        let (c, id) = s.split_once(':')?;
        Some(Page { created: c.parse().ok()?, id: id.to_owned() })
    }
}

/// The SQL expression for a field of the row. Indexes use the same text (schema.rs).
pub(crate) fn field(name: &str) -> String {
    debug_assert!(name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
    format!("doc ->> '$.{name}'")
}

fn to_sql(v: &Value) -> Sql {
    match v {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(*b as i64),
        Value::Number(n) => n.as_i64().map(Sql::Integer).unwrap_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => Sql::Text(s.clone()),
        other => Sql::Text(other.to_string()),
    }
}

pub(crate) fn row_to_doc(id: String, created: f64, body: &str) -> Result<Doc> {
    let fields: Doc = serde_json::from_str(body)?;
    let mut doc = Map::with_capacity(fields.len() + 2);
    doc.insert("_creationTime".into(), created_value(created));
    doc.insert("_id".into(), Value::String(id));
    doc.extend(fields);
    Ok(doc)
}

/// A creation time as JSON: a whole number when it is one, as JavaScript would print it.
fn created_value(created: f64) -> Value {
    if created.fract() == 0.0 {
        Value::from(created as i64)
    } else {
        Value::from(created)
    }
}

/// Refuses a field whose name the change log would read as one key of a field merged per key
/// (`values.title` on a database row), so the two can never be confused.
fn own_field(table: Table, field: &str) -> Result<()> {
    if field.split_once('.').is_some_and(|(whole, _)| merged_per_key(table, whole)) {
        bail!("{field} cannot be a field of {}: it names a key of a field merged per key", table.name());
    }
    Ok(())
}

/// The fields of a row, without `_id` and `_creationTime`.
fn body_of(doc: &Doc) -> Doc {
    doc.iter().filter(|(k, _)| !k.starts_with('_')).map(|(k, v)| (k.clone(), v.clone())).collect()
}

/// JSONB refuses NUL in keys, and in raw query values. Use a stack so validation does not
/// add recursive calls for caller-controlled nesting.
pub(crate) fn check_json(value: &Value, strings: bool) -> Result<()> {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Value::String(s) if strings && s.contains('\0') => bail!("U+0000 in a JSON value"),
            Value::Array(items) => pending.extend(items),
            Value::Object(fields) => {
                if fields.keys().any(|k| k.contains('\0')) {
                    bail!("U+0000 in a JSON object key");
                }
                pending.extend(fields.values());
            }
            _ => {}
        }
    }
    Ok(())
}

/// Checks persisted JSON before it is borrowed into a new write or scheduled job.
/// Old core-only NUL data must not become a different value through new-write cleanup.
/// This pure check leaves ordinary new application strings' storage rules unchanged.
pub fn validate_borrowed_json(value: &Value) -> Result<()> {
    check_json(value, true)
}

pub(crate) fn check_keys(body: &Doc) -> Result<()> {
    for (key, value) in body {
        if key.contains('\0') {
            bail!("U+0000 in a JSON object key");
        }
        check_json(value, false)?;
    }
    Ok(())
}

/// Drops U+0000 from string values as runtime.ts:100 storedJson does. Keys are validated
/// separately and are never renamed.
pub(crate) fn strip_nul(value: &mut Value) {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Value::String(s) => s.retain(|c| c != '\0'),
            Value::Array(items) => pending.extend(items),
            Value::Object(fields) => pending.extend(fields.values_mut()),
            _ => {}
        }
    }
}

fn stored_json(body: &mut Doc) -> Result<String> {
    check_keys(body)?;
    body.values_mut().for_each(strip_nul);
    Ok(Value::Object(body.clone()).to_string())
}

/// Old core-only rows could hold data JSONB refuses. Carry identical data at the same
/// location without cleaning or revalidating it; clean new strings and refuse new bad keys.
/// Pair arrays by position, not by value, so moving a legacy subtree is not grandfathered.
fn patch_json(value: &mut Value, before: Option<&Value>, legacy: &HashSet<&str>) -> Result<()> {
    let mut pending = vec![(value, before)];
    while let Some((value, before)) = pending.pop() {
        if let Some(old) = before.filter(|old| same_json(old, value)) {
            // Preserve the stored number representation too.
            *value = old.clone();
            continue;
        }
        match value {
            Value::String(s) => {
                if s.contains('\0') && legacy.contains(s.as_str()) {
                    bail!("U+0000 in a displaced legacy string");
                }
                s.retain(|c| c != '\0');
            }
            Value::Array(items) => {
                let old = before.and_then(Value::as_array);
                pending.extend(items.iter_mut().enumerate().map(|(i, v)| (v, old.and_then(|a| a.get(i)))));
            }
            Value::Object(fields) => {
                let old = before.and_then(Value::as_object);
                for (key, value) in fields {
                    let prior = old.and_then(|o| o.get(key));
                    if key.contains('\0') && !prior.is_some_and(|old| same_json(old, value)) {
                        bail!("U+0000 in a JSON object key");
                    }
                    pending.push((value, prior));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn legacy_strings(doc: &Doc) -> HashSet<&str> {
    let mut found = HashSet::new();
    let mut pending: Vec<_> = doc.values().collect();
    while let Some(value) = pending.pop() {
        match value {
            Value::String(s) if s.contains('\0') => {
                found.insert(s.as_str());
            }
            Value::Array(a) => pending.extend(a),
            Value::Object(o) => pending.extend(o.values()),
            _ => {}
        }
    }
    found
}

/// Numeric equality without rounding distinct stored integers through f64.
fn same_number(a: &serde_json::Number, b: &serde_json::Number) -> bool {
    match (a.is_f64(), b.is_f64()) {
        (true, true) => a.as_f64() == b.as_f64(),
        (false, false) => match (a.as_i64(), b.as_i64()) {
            (Some(a), Some(b)) => a == b,
            _ => a.as_u64() == b.as_u64(),
        },
        _ => {
            let (integer, float) = if a.is_f64() { (b, a) } else { (a, b) };
            let f = float.as_f64().unwrap();
            if f.fract() != 0.0 {
                return false;
            }
            match integer.as_i64() {
                Some(i) => ((i64::MIN as f64)..-(i64::MIN as f64)).contains(&f) && f as i64 == i,
                None => (0.0..18446744073709551616.0).contains(&f) && Some(f as u64) == integer.as_u64(),
            }
        }
    }
}

fn same_optional(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => same_json(a, b),
        (None, None) => true,
        _ => false,
    }
}

fn same_json(a: &Value, b: &Value) -> bool {
    let mut pending = vec![(a, b)];
    while let Some((a, b)) = pending.pop() {
        match (a, b) {
            (Value::Array(a), Value::Array(b)) if a.len() == b.len() => pending.extend(a.iter().zip(b)),
            (Value::Object(a), Value::Object(b)) if a.len() == b.len() => {
                for (key, value) in a {
                    let Some(other) = b.get(key) else { return false };
                    pending.push((value, other));
                }
            }
            (Value::Null, Value::Null) => {}
            (Value::Bool(a), Value::Bool(b)) if a == b => {}
            (Value::Number(a), Value::Number(b)) if same_number(a, b) => {}
            (Value::String(a), Value::String(b)) if a == b => {}
            _ => return false,
        }
    }
    true
}

// Like an index walk, a scan compares raw JSONB values; storage cleanup never applies to a lookup.
fn query_eq(eq: &[(&str, Value)]) -> Result<Vec<(String, Value)>> {
    eq.iter()
        .map(|(field, value)| {
            check_json(value, true)?;
            Ok(((*field).to_owned(), value.clone()))
        })
        .collect()
}

/// Rows along an index, fetched a batch at a time, in creation order.
pub struct Scan<'r, 'c> {
    read: &'r Read<'c>,
    table: Table,
    eq: Vec<(String, Value)>,
    order: Order,
    after: Option<Page>,
    batch: std::vec::IntoIter<Doc>,
    done: bool,
}

pub(crate) const BATCH: usize = 64;

/// Whether an index of `table` starts with exactly the fields of `eq`, in any order. Then a scan
/// seeks it by its key columns (index.rs). One with no other fields is also in the scan's order
/// (`created`, `id` after them), so its rows need no sort.
fn keyed(table: Table, eq: &[(String, Value)]) -> bool {
    !eq.is_empty()
        && crate::schema::indexes().any(|i| {
            i.table() == table
                && i.fields().len() >= eq.len()
                && eq.iter().all(|(f, _)| i.fields()[..eq.len()].contains(&f.as_str()))
        })
}

/// Exact JSON kinds, including the absent sentinel. Indexed predicates use the generated
/// kind/value columns so SQLite can still seek the same index.
fn conditions(table: Table, eq: &[(String, Value)], sql: &mut String, params: &mut Vec<Sql>) {
    let keyed = keyed(table, eq);
    for (f, v) in eq {
        if keyed {
            let [t, c] = crate::index::columns(f);
            let (kind, value) = crate::index::arg_key(v);
            params.push(value);
            *sql += &format!(" and {t} = {kind} and {c} = ?{}", params.len());
        } else {
            let kind = format!("json_type(doc, '$.{f}')");
            let types = match v {
                Value::Null => {
                    *sql += &format!(" and {kind} is null");
                    continue;
                }
                Value::Bool(_) => "'true', 'false'",
                Value::Number(_) => "'integer', 'real'",
                Value::String(_) => "'text'",
                Value::Array(_) => "'array'",
                Value::Object(_) => "'object'",
            };
            params.push(to_sql(v));
            *sql += &format!(" and {kind} in ({types}) and {} = ?{}", field(f), params.len());
        }
    }
}

impl<'r, 'c> Scan<'r, 'c> {
    /// The next batch uses exact JSON kinds. Where an index covers the equal fields, its
    /// generated kind/value columns let SQLite seek it.
    fn query(&self) -> (String, Vec<Sql>) {
        let mut sql = format!("select id, created, doc from {} where 1", self.table.name());
        let mut params: Vec<Sql> = Vec::new();
        conditions(self.table, &self.eq, &mut sql, &mut params);
        let (cmp, dir) = if self.order == Order::Asc { (">", "asc") } else { ("<", "desc") };
        if let Some(p) = &self.after {
            params.push(Sql::Real(p.created));
            params.push(Sql::Text(p.id.clone()));
            sql += &format!(" and (created, id) {cmp} (?{}, ?{})", params.len() - 1, params.len());
        }
        sql += &format!(" order by created {dir}, id {dir} limit {BATCH}");
        (sql, params)
    }

    fn fill(&mut self) -> Result<()> {
        let (sql, params) = self.query();
        let mut stmt = self.read.conn.prepare_cached(&sql)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params), |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?, r.get::<_, String>(2)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        self.done = rows.len() < BATCH;
        if let Some((id, created, _)) = rows.last() {
            self.after = Some(Page { created: *created, id: id.clone() });
        }
        let docs = rows.into_iter().map(|(id, c, body)| row_to_doc(id, c, &body)).collect::<Result<Vec<_>>>()?;
        self.batch = docs.into_iter();
        Ok(())
    }
}

impl Iterator for Scan<'_, '_> {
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
    /// One row by id, if it is in `table`.
    pub fn get(&self, table: Table, id: &str) -> Result<Option<Doc>> {
        if !krnl_core::id::is_id_of(id, table) {
            return Ok(None);
        }
        let row = self
            .conn
            .prepare_cached(&format!("select created, doc from {} where id = ?1", table.name()))?
            .query_row([id], |r| Ok((r.get::<_, f64>(0)?, r.get::<_, String>(1)?)))
            .optional()?;
        let Some((created, body)) = row else { return Ok(None) };
        let doc = row_to_doc(id.to_owned(), created, &body)?;
        track::note_doc_read(self, table, &doc)?;
        Ok(Some(doc))
    }

    /// Rows whose fields equal `eq` (a null means the field is absent), walked in creation order
    /// from `after`. It is a `Walk`: the only way to a page of it is through an access check.
    pub fn scan<'r>(
        &'r self,
        table: Table,
        eq: &[(&str, Value)],
        order: Order,
        after: Option<Page>,
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        let eq = query_eq(eq)?;
        let pinned = track::note_range_read(self, table, &eq)?;
        let scan = Scan { read: self, table, eq, order, after, batch: Vec::new().into_iter(), done: false };
        Ok(Walk::new(Tracked::new(self, table, pinned, Rows::Scan(scan))))
    }

    /// The first row matching `eq`, for lookups by a unique field. Not a listing: the caller checks access.
    pub fn first(&self, table: Table, eq: &[(&str, Value)]) -> Result<Option<Doc>> {
        let eq = query_eq(eq)?;
        let pinned = track::note_range_read(self, table, &eq)?;
        let mut scan =
            Scan { read: self, table, eq, order: Order::Asc, after: None, batch: Vec::new().into_iter(), done: false };
        let found = scan.next().transpose()?;
        if !pinned {
            match &found {
                Some(d) => track::note_doc_read(self, table, d)?,
                None => self.reads.borrow_mut().add("global", table.name()),
            }
        }
        Ok(found)
    }

    /// How many rows match `eq`, without reading them.
    pub fn count(&self, table: Table, eq: &[(&str, Value)]) -> Result<u64> {
        let eq = query_eq(eq)?;
        track::note_range_read(self, table, &eq)?;
        let mut sql = format!("select count(*) from {} where 1", table.name());
        let mut params = Vec::new();
        conditions(table, &eq, &mut sql, &mut params);
        Ok(self.conn.prepare_cached(&sql)?.query_row(rusqlite::params_from_iter(params), |r| r.get::<_, i64>(0))?
            as u64)
    }
}

/// A walk (`Read::scan`, `Read::walk`, `Read::search`) that notes each row it gives as read when the
/// walk was not pinned to one id.
pub struct Tracked<'r, 'c> {
    rows: Rows<'r, 'c>,
    read: &'r Read<'c>,
    table: Table,
    pinned: bool,
    stopped: bool,
}

pub(crate) enum Rows<'r, 'c> {
    Scan(Scan<'r, 'c>),
    Index(IndexScan<'r, 'c>),
    /// A search's rows, all found before the first is given (search.rs).
    Search(std::vec::IntoIter<Doc>),
}

impl<'r, 'c> Tracked<'r, 'c> {
    pub(crate) fn new(read: &'r Read<'c>, table: Table, pinned: bool, rows: Rows<'r, 'c>) -> Self {
        Tracked { rows, read, table, pinned, stopped: false }
    }

    /// Ends the walk on an error, kept on the read it belongs to, which then fails with it: the
    /// caller sees the walk end, and its read or write does not stand (`Store::read_tracked`,
    /// `Store::write_tracked`).
    fn stop(&mut self, e: anyhow::Error) -> Option<Doc> {
        let e = e.context(format!("reading {}", self.table.name()));
        tracing::error!("{e:#}");
        self.read.walk_failed(e);
        self.stopped = true;
        None
    }
}

impl Iterator for Tracked<'_, '_> {
    type Item = Doc;

    /// A row that fails to load ends the walk and fails the read or write the walk is in, as a
    /// thrown error does in TS: a row the store cannot read is a bug to fix, never a reason to act
    /// on part of a listing.
    fn next(&mut self) -> Option<Doc> {
        if self.stopped {
            return None;
        }
        let next = match &mut self.rows {
            Rows::Scan(s) => s.next(),
            Rows::Index(s) => s.next(),
            Rows::Search(s) => s.next().map(Ok),
        };
        match next? {
            Ok(d) => {
                if !self.pinned {
                    if let Err(e) = track::note_doc_read(self.read, self.table, &d) {
                        return self.stop(e);
                    }
                }
                Some(d)
            }
            Err(e) => self.stop(e),
        }
    }
}

/// Checks an automatic legacy transfer without IO. A caller may quarantine a known refusal;
/// storage failures from insert_moved must still abort the transaction.
pub fn validate_moved(table: Table, id: &str, fields: &Doc) -> Result<()> {
    if table_number_of(id) != Some(table.number()) {
        bail!("{id} is not an id of {}", table.name());
    }
    check_keys(fields)?;
    for value in fields.values() {
        check_json(value, true)?;
    }
    fields.keys().try_for_each(|k| own_field(table, k))
}

impl<'c> Write<'c> {
    /// A new row in `table` with these fields. Returns its id.
    pub fn insert(&self, table: Table, fields: Doc) -> Result<String> {
        check_keys(&fields)?;
        fields.keys().try_for_each(|k| own_field(table, k))?;
        if table == Table::DatabaseChanges {
            // An undo snapshot is existing data, not new pasted text. Cleaning an
            // old inert reference here would make a later undo restore a live one.
            if let Some(before) = fields.get("before") {
                check_json(before, true)?;
            }
        }
        let id = new_id(table);
        let created = self.created();
        let mut body = body_of(&fields);
        let text = stored_json(&mut body)?;
        self.conn
            .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, ?3)", table.name()))?
            .execute(rusqlite::params![id, created, text])?;
        let hlc = self.tick();
        self.log(&hlc, table, &id, "_creationTime", Some(&created_value(created)))?;
        for (k, v) in &body {
            self.log_change(table, &id, k, None, Some(v))?;
        }
        let doc = row_to_doc(id.clone(), created, &text)?;
        track::note_write(self, table, None, Some(&doc))?;
        Ok(id)
    }

    /// A row that moves into its table from elsewhere on this device, with the id and creation time it
    /// had there: a row krnl-import kept aside in `importedRows` before the core had its table. It is
    /// written and logged as `insert` writes a new row, so sync sends it on like any other. Refused when
    /// the id is not one of the table's, or the row, or any change to it, is here already: a row another
    /// device moved in (and perhaps deleted since) arrives by sync, never twice. Everything is checked
    /// before anything is written. Automatic legacy transfer refuses NUL values too, rather than
    /// cleaning them into valid references. New application inserts still use storedJson cleanup.
    pub fn insert_moved(&self, table: Table, id: &str, created: f64, fields: Doc) -> Result<()> {
        validate_moved(table, id, &fields)?;
        if self.moved_in_already(id)? || self.read_untracked(table, id)?.is_some() {
            bail!("{} {id} is here already", table.name());
        }
        let mut body = body_of(&fields);
        let text = stored_json(&mut body)?;
        self.conn
            .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, ?3)", table.name()))?
            .execute(rusqlite::params![id, created, text])?;
        let hlc = self.tick();
        self.log(&hlc, table, id, "_creationTime", Some(&created_value(created)))?;
        for (k, v) in &body {
            self.log_change(table, id, k, None, Some(v))?;
        }
        let doc = row_to_doc(id.to_owned(), created, &text)?;
        track::note_write(self, table, None, Some(&doc))?;
        Ok(())
    }

    /// Whether the change log has any change to the row `id`: it is here, or was and was deleted.
    pub fn moved_in_already(&self, id: &str) -> Result<bool> {
        Ok(self
            .conn
            .prepare_cached("select 1 from ops where id = ?1 limit 1")?
            .query_row([id], |_| Ok(()))
            .optional()?
            .is_some())
    }

    /// Change fields of a row: a value sets the field, null removes it. Returns the row after.
    pub fn patch(&self, table: Table, id: &str, fields: Doc) -> Result<Doc> {
        self.write_fields(table, id, fields, false)
    }

    /// Replaces ordinary fields whole. Supplied null is a value; an absent field is removed.
    /// Metadata and old extra underscore fields are retained as in runtime system-free writes.
    pub fn replace(&self, table: Table, id: &str, fields: Doc) -> Result<Doc> {
        self.write_fields(table, id, fields, true)
    }

    fn write_fields(&self, table: Table, id: &str, fields: Doc, replace: bool) -> Result<Doc> {
        let Some(before) = self.read_untracked(table, id)? else { bail!("{} {id} is gone", table.name()) };
        let mut after = before.clone();
        let legacy = legacy_strings(&before);
        let mut changes: Vec<_> =
            fields.iter().map(|(k, v)| (k, if !replace && v.is_null() { None } else { Some(v) })).collect();
        if replace {
            changes
                .extend(before.keys().filter(|k| !k.starts_with('_') && !fields.contains_key(*k)).map(|k| (k, None)));
        }
        for &(k, next) in &changes {
            // A changed/deleted top-level bad key would need a new invalid log field name.
            if k.contains('\0') {
                if next.is_some() && same_optional(before.get(k), next) {
                    continue;
                }
                bail!("U+0000 in a JSON object key");
            }
            if k.starts_with('_') {
                bail!("{k} cannot be changed");
            }
            own_field(table, k)?;
            if let Some(v) = next {
                let mut value = v.clone();
                patch_json(&mut value, before.get(k), &legacy)?;
                // Per-key edits must never introduce an invalid operation field name either.
                if let (true, Value::Object(new)) = (merged_per_key(table, k), &value) {
                    let old = before.get(k).and_then(Value::as_object);
                    if old.is_some_and(|o| {
                        o.iter()
                            .any(|(key, v)| key.contains('\0') && !new.get(key).is_some_and(|next| same_json(v, next)))
                    }) {
                        bail!("U+0000 in a JSON object key");
                    }
                }
                after.insert(k.clone(), value);
            } else {
                after.remove(k);
            }
        }
        if after.len() == before.len() && after.iter().all(|(k, v)| same_optional(before.get(k), Some(v))) {
            return Ok(before);
        }
        // Preserve even old extra fields starting with '_'; only these two are row metadata.
        let mut body = after.clone();
        body.remove("_id");
        body.remove("_creationTime");
        self.conn
            .prepare_cached(&format!("update {} set doc = ?2 where id = ?1", table.name()))?
            .execute(rusqlite::params![id, Value::Object(body).to_string()])?;
        for (k, _) in changes {
            if !same_optional(before.get(k), after.get(k)) {
                self.log_change(table, id, k, before.get(k), after.get(k))?;
            }
        }
        track::note_write(self, table, Some(&before), Some(&after))?;
        Ok(after)
    }

    /// Log `field` changing from `before` to `after` (None: not there). A field merged per key
    /// (`ops::merged_per_key`) is logged one key at a time, only the keys that changed, so a write
    /// that carries the other keys unchanged changes nothing of theirs on another device. Its whole
    /// value is logged only where it starts being an object (as an empty one, which clears no key,
    /// then each key) or stops being one (which clears every key before it).
    fn log_change(
        &self,
        table: Table,
        id: &str,
        field: &str,
        before: Option<&Value>,
        after: Option<&Value>,
    ) -> Result<()> {
        if let (true, Some(Value::Object(new))) = (merged_per_key(table, field), after) {
            let empty = Map::new();
            let old = match before {
                Some(Value::Object(old)) => old,
                _ => {
                    let hlc = self.tick();
                    self.log(&hlc, table, id, field, Some(&Value::Object(Map::new())))?;
                    &empty
                }
            };
            for (k, v) in new {
                if !same_optional(old.get(k), Some(v)) {
                    let hlc = self.tick();
                    self.log(&hlc, table, id, &key_field(field, k), Some(v))?;
                }
            }
            for k in old.keys().filter(|k| !new.contains_key(*k)) {
                let hlc = self.tick();
                self.log(&hlc, table, id, &key_field(field, k), None)?;
            }
            return Ok(());
        }
        let hlc = self.tick();
        self.log(&hlc, table, id, field, after)
    }

    /// Remove a row. Returns it as it was, or None when there was no such row. The change log keeps a
    /// tombstone, which wins over every change to the row from any device, earlier or later.
    pub fn delete(&self, table: Table, id: &str) -> Result<Option<Doc>> {
        let Some(before) = self.remove_row(table, id)? else { return Ok(None) };
        let hlc = self.tick();
        self.log(&hlc, table, id, TOMBSTONE, Some(&Value::Bool(true)))?;
        Ok(Some(before))
    }

    /// Takes a row out of its table and notes the write as a patch of it would be.
    pub(crate) fn remove_row(&self, table: Table, id: &str) -> Result<Option<Doc>> {
        let Some(before) = self.read_untracked(table, id)? else { return Ok(None) };
        self.conn.prepare_cached(&format!("delete from {} where id = ?1", table.name()))?.execute([id])?;
        track::note_write(self, table, Some(&before), None)?;
        Ok(Some(before))
    }

    /// A row as it is now, without noting it as read (a write's own lookups wake no one).
    pub(crate) fn read_untracked(&self, table: Table, id: &str) -> Result<Option<Doc>> {
        let row = self
            .conn
            .prepare_cached(&format!("select created, doc from {} where id = ?1", table.name()))?
            .query_row([id], |r| Ok((r.get::<_, f64>(0)?, r.get::<_, String>(1)?)))
            .optional()?;
        row.map(|(c, b)| row_to_doc(id.to_owned(), c, &b)).transpose()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{temp_db, Store};
    use krnl_core::access::{Viewer, Visible};
    use serde_json::json;

    fn obj(v: Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    fn me() -> Viewer {
        Viewer { user_id: "u".into(), memberships: Default::default() }
    }

    #[test]
    fn borrowed_json_refuses_nul_without_cleaning_its_input() {
        for value in [json!("old\0text"), json!({"nested":[{"id":"row\0"}]}), json!({"bad\0key":null})] {
            let before = value.to_string();
            assert!(validate_borrowed_json(&value).unwrap_err().to_string().contains("U+0000"));
            assert_eq!(value.to_string(), before);
        }
        for value in [json!("literal\\u0000"), json!({"ordinary":[1,1.0,null,true,"text"]})] {
            validate_borrowed_json(&value).unwrap();
        }
    }

    #[test]
    fn insert_get_patch_and_walk() {
        let store = Store::open(&temp_db("docs"), &[2u8; 32]).unwrap();
        let ws = store.write(|w| w.insert(Table::Workspaces, obj(json!({"name": "Studio"})))).unwrap();
        let ids: Vec<String> = store
            .write(|w| {
                (0..150)
                    .map(|i| {
                        w.insert(
                            Table::Messages,
                            obj(json!({"workspaceId": ws, "channelId": "c", "body": format!("m{i}")})),
                        )
                    })
                    .collect()
            })
            .unwrap();
        store.write(|w| w.patch(Table::Messages, &ids[3], obj(json!({"body": "edited", "kind": null})))).unwrap();
        let got = store.read(|r| r.get(Table::Messages, &ids[3])).unwrap().unwrap();
        assert_eq!(got["body"], "edited");
        assert_eq!(got["_id"], ids[3].as_str());

        // Newest first, every row once, across batches; refused rows never use up the page.
        let (page, more) = store
            .read(|r| {
                let walk = r.scan(
                    Table::Messages,
                    &[("channelId", json!("c")), ("parentId", Value::Null)],
                    Order::Desc,
                    None,
                )?;
                Ok(walk.visible_page(&me(), &|_: &Viewer, d: &Doc| d["body"] != "m149", 100))
            })
            .unwrap();
        assert_eq!(page.len(), 100);
        assert!(more);
        assert_eq!(page[0].get()["body"], "m148");
        let n = store.read(|r| r.count(Table::Messages, &[("channelId", json!("c"))])).unwrap();
        assert_eq!(n, 150);
    }

    #[test]
    fn data_survives_a_restart() {
        let path = temp_db("restart");
        let id = {
            let store = Store::open(&path, &[3u8; 32]).unwrap();
            store.write(|w| w.insert(Table::Users, obj(json!({"name": "Rohit", "email": "r@example.com"})))).unwrap()
        };
        let store = Store::open(&path, &[3u8; 32]).unwrap();
        let found = store.read(|r| r.first(Table::Users, &[("email", json!("r@example.com"))])).unwrap().unwrap();
        assert_eq!(found["_id"], id.as_str());
    }

    /// A row whose stored fields SQLite reads (JSON5, with a trailing comma) but the store cannot
    /// load, placed just after every row already in `table`: a walk's filter matches it, and loading
    /// it fails. Written straight through SQL, as damage would be.
    fn damage(store: &Store, table: Table, body: &str) {
        store
            .write(|w| {
                let sql = format!(
                    "insert into {t} (id, created, doc) select ?1, coalesce(max(created), 0) + 0.0001, ?2 from {t}",
                    t = table.name()
                );
                Ok(w.conn().execute(&sql, rusqlite::params![new_id(table), body])?)
            })
            .unwrap();
    }

    /// 100 messages in channel c, a damaged one, then 20 more.
    fn channel_with_a_damaged_row(name: &str) -> Store {
        let store = Store::open(&temp_db(name), &[4u8; 32]).unwrap();
        let add = |from: usize, to: usize| {
            store
                .write(|w| {
                    for i in from..to {
                        w.insert(Table::Messages, obj(json!({"channelId": "c", "body": format!("m{i}")})))?;
                    }
                    Ok(())
                })
                .unwrap()
        };
        add(0, 100);
        damage(&store, Table::Messages, r#"{"channelId": "c", "body": "damaged",}"#);
        add(100, 120);
        store
    }

    fn edited(store: &Store) -> u64 {
        store.read(|r| r.count(Table::Messages, &[("body", json!("edited"))])).unwrap()
    }

    /// A write that walks past a row it cannot load fails, and nothing it changed is kept, before
    /// the walk or after it, although the write itself returned Ok. Before KOB-411 the walk ended
    /// there quietly and the write committed the first batch's edits.
    #[test]
    fn a_write_that_walks_past_a_damaged_row_fails_and_changes_nothing() {
        let store = channel_with_a_damaged_row("damaged-write");
        let undone = std::rc::Rc::new(std::cell::Cell::new(false));
        let seen = std::cell::Cell::new(0);
        let failed = store
            .write(|w| {
                let flag = undone.clone();
                w.on_rollback(move || flag.set(true));
                // A change before the walk, and one for each row it gives.
                w.insert(Table::Messages, obj(json!({"channelId": "d", "body": "edited"})))?;
                let walk = w.scan(Table::Messages, &[("channelId", json!("c"))], Order::Asc, None)?;
                for d in walk.visible_take(&me(), &|_: &Viewer, _: &Doc| true, 1000) {
                    seen.set(seen.get() + 1);
                    w.patch(Table::Messages, d.get()["_id"].as_str().unwrap(), obj(json!({"body": "edited"})))?;
                }
                Ok(())
            })
            .expect_err("a write over a damaged row committed");
        assert!(format!("{failed:#}").contains("reading messages"), "{failed:#}");
        assert_eq!(seen.get(), BATCH, "the walk ends at the batch that holds the damaged row");
        assert_eq!(edited(&store), 0, "a failed write kept its edits");
        assert!(undone.get(), "a failed write did not undo what it kept outside the database");
        // The store carries on: a write that does not walk there commits.
        store.write(|w| w.insert(Table::Messages, obj(json!({"channelId": "e", "body": "edited"})))).unwrap();
        assert_eq!(edited(&store), 1);
    }

    /// A query that walks past a row it cannot load answers with the error, not with the rows
    /// before it, along an index as along equal fields.
    #[test]
    fn a_read_that_walks_past_a_damaged_row_is_an_error_not_a_partial_answer() {
        let store = channel_with_a_damaged_row("damaged-read");
        let failed = store
            .read(|r| {
                let walk = r.scan(Table::Messages, &[("channelId", json!("c"))], Order::Asc, None)?;
                Ok(walk.visible_take(&me(), &|_: &Viewer, _: &Doc| true, 1000).len())
            })
            .expect_err("a read over a damaged row answered");
        assert!(format!("{failed:#}").contains("reading messages"), "{failed:#}");

        store
            .write(|w| {
                for status in ["queued", "queued", "running"] {
                    w.insert(Table::Runs, obj(json!({"deviceKeyId": "k", "status": status})))?;
                }
                Ok(())
            })
            .unwrap();
        damage(&store, Table::Runs, r#"{"deviceKeyId": "k", "status": "queued",}"#);
        let queued = crate::Index::get(Table::Runs, "by_deviceKeyId_and_status")
            .unwrap()
            .eq("deviceKeyId", "k")
            .eq("status", "queued");
        let read = store.read_tracked(|r| {
            Ok(r.walk(&queued, Order::Asc, None)?.visible_take(&me(), &|_: &Viewer, _: &Doc| true, 10).len())
        });
        assert!(format!("{:#}", read.expect_err("an index walk over a damaged row answered")).contains("reading runs"));
        // A read that does not walk there still answers.
        let running = crate::Index::get(Table::Runs, "by_deviceKeyId_and_status")
            .unwrap()
            .eq("deviceKeyId", "k")
            .eq("status", "running");
        let n = store
            .read(|r| {
                Ok(r.walk(&running, Order::Asc, None)?.visible_take(&me(), &|_: &Viewer, _: &Doc| true, 10).len())
            })
            .unwrap();
        assert_eq!(n, 1);
    }

    /// A walk that cannot note a row it gives as read (here the row it belongs to names its
    /// workspace with a number) fails the read too: a query whose reads are not all noted would not
    /// be run again when they change. Before KOB-411 the error was dropped.
    #[test]
    fn a_row_a_walk_cannot_note_as_read_fails_the_read() {
        let store = Store::open(&temp_db("damaged-note"), &[4u8; 32]).unwrap();
        let issue =
            store.write(|w| w.insert(Table::Issues, obj(json!({"workspaceId": "w", "title": "Launch"})))).unwrap();
        store.write(|w| w.insert(Table::IssueActivity, obj(json!({"issueId": issue, "kind": "comment"})))).unwrap();
        store
            .write(|w| {
                Ok(w.conn().execute(r#"update issues set doc = '{"workspaceId": 42, "title": "Launch"}'"#, [])?)
            })
            .unwrap();
        let read = store.read(|r| {
            let walk = r.scan(Table::IssueActivity, &[("kind", json!("comment"))], Order::Asc, None)?;
            Ok(walk.visible_take(&me(), &|_: &Viewer, _: &Doc| true, 10).len())
        });
        assert!(format!("{:#}", read.expect_err("a read with a read it could not note answered"))
            .contains("reading issueActivity"));
    }

    /// The row as it is stored, as text.
    fn stored(store: &Store, table: Table, id: &str) -> String {
        let sql = format!("select doc from {} where id = ?1", table.name());
        store.read(|r| Ok(r.conn().query_row(&sql, [id], |row| row.get::<_, String>(0))?)).unwrap()
    }

    /// The values the change log holds for one field of a row, oldest first.
    fn logged(store: &Store, id: &str, field: &str) -> Vec<Option<String>> {
        store
            .read(|r| {
                let mut stmt = r.conn().prepare("select value from ops where id = ?1 and field = ?2 order by seq")?;
                let rows = stmt.query_map([id, field], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
                Ok(rows)
            })
            .unwrap()
    }

    #[test]
    fn undo_snapshots_refuse_legacy_nul_without_cleaning_existing_references() {
        let store = Store::open(&temp_db("history-nul"), &[5u8; 32]).unwrap();
        let row = new_id(Table::DatabaseRows);
        let history = store.ops_since(0, 10000).unwrap();
        let failed = store
            .write(|w| {
                w.insert(Table::Messages, obj(json!({"body":"staged first"})))?;
                w.insert(
                    Table::DatabaseChanges,
                    obj(json!({"before":[format!("{row}\u{0}")],"after":[],"propertyId":"relation"})),
                )
            })
            .unwrap_err();
        assert!(failed.to_string().contains("U+0000"));
        assert_eq!(store.ops_since(0, 10000).unwrap(), history);
        assert_eq!(store.read(|r| r.count(Table::Messages, &[])).unwrap(), 0);
        assert_eq!(store.read(|r| r.count(Table::DatabaseChanges, &[])).unwrap(), 0);
        // Fresh application text still follows storedJson, including new history values.
        let id = store
            .write(|w| {
                w.insert(Table::DatabaseChanges, obj(json!({"before":"literal\\u0000","after":"new\u{0} text"})))
            })
            .unwrap();
        let change = store.read(|r| r.get(Table::DatabaseChanges, &id)).unwrap().unwrap();
        assert_eq!(change.get("before"), Some(&json!("literal\\u0000")));
        assert_eq!(change.get("after"), Some(&json!("new text")));
    }

    /// Today's backend drops U+0000 from every string as it stores a row (runtime.ts:100,
    /// storedJson): at the top, nested and inside lists for new writes. New NUL keys are refused.
    /// Automatic transfer of old rows is quarantined rather than cleaned.
    #[test]
    fn text_cleanup_is_for_new_writes_and_moved_legacy_rows_refuse_nul() {
        let store = Store::open(&temp_db("docs-nul"), &[5u8; 32]).unwrap();
        let with = json!({"body": "a\u{0}b", "meta": {"note": "\u{0}x\u{0}", "n": 1}, "tags": ["p\u{0}q", 2, null]});
        let without = json!({"body": "ab", "meta": {"note": "x", "n": 1}, "tags": ["pq", 2, null]});
        let id = store.write(|w| w.insert(Table::Messages, obj(with.clone()))).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&stored(&store, Table::Messages, &id)).unwrap(), without);
        let got = store.read(|r| r.get(Table::Messages, &id)).unwrap().unwrap();
        assert_eq!(got.get("body"), Some(&json!("ab")));
        // Sync sends what is stored.
        assert_eq!(logged(&store, &id, "body"), [Some("\"ab\"".to_owned())]);
        assert_eq!(logged(&store, &id, "tags"), [Some("[\"pq\",2,null]".to_owned())]);

        // A patch cleans newly changed strings, preserving untouched old core-only data.
        let mut old: Value = serde_json::from_str(&stored(&store, Table::Messages, &id)).unwrap();
        old["old"] = json!("o\u{0}k");
        store
            .write(|w| Ok(w.conn().execute("update messages set doc = ?2 where id = ?1", [&id, &old.to_string()])?))
            .unwrap();
        assert!(stored(&store, Table::Messages, &id).contains("o\\u0000k"));
        store
            .write(|w| w.patch(Table::Messages, &id, obj(json!({"body": "c\u{0}", "meta": {"deep": ["\u{0}"]}}))))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&stored(&store, Table::Messages, &id)).unwrap(),
            json!({"body": "c", "meta": {"deep": [""]}, "tags": ["pq", 2, null], "old": "o\u{0}k"})
        );
        assert!(logged(&store, &id, "old").is_empty());
        // A patch that only writes what stripping makes of the row as it is changes nothing.
        let before = logged(&store, &id, "body").len();
        store.write(|w| w.patch(Table::Messages, &id, obj(json!({"body": "c\u{0}\u{0}"})))).unwrap();
        assert_eq!(logged(&store, &id, "body").len(), before);

        // A row moved in from importedRows, with its own id.
        let moved = new_id(Table::Messages);
        let history = store.ops_since(0, 10000).unwrap();
        assert!(store.write(|w| w.insert_moved(Table::Messages, &moved, 5.0, obj(with))).is_err());
        assert!(store.read(|r| r.get(Table::Messages, &moved)).unwrap().is_none());
        assert_eq!(store.ops_since(0, 10000).unwrap(), history);
        store.write(|w| w.insert_moved(Table::Messages, &moved, 5.0, obj(without.clone()))).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&stored(&store, Table::Messages, &moved)).unwrap(), without);
    }

    /// A row with no U+0000 is stored byte for byte as before, and nothing in it is rewritten.
    #[test]
    fn text_without_u0000_is_stored_as_it_came() {
        let store = Store::open(&temp_db("docs-no-nul"), &[6u8; 32]).unwrap();
        let fields = json!({"body": "a \\u0000 b \\\\u0000 é \u{1}", "meta": {"z": [1.5, "\n"], "a": true}, "literal\\u0000key": "ok"});
        let id = store.write(|w| w.insert(Table::Messages, obj(fields.clone()))).unwrap();
        assert_eq!(stored(&store, Table::Messages, &id), fields.to_string());
        store.write(|w| w.patch(Table::Messages, &id, obj(json!({"extra": "\\u0000"})))).unwrap();
        let mut want = fields.clone();
        want["extra"] = json!("\\u0000");
        assert_eq!(stored(&store, Table::Messages, &id), want.to_string());
    }

    /// A change from another device is stored without U+0000 too; the change log keeps it as it came,
    /// so it is passed on as it was sent.
    #[test]
    fn a_synced_change_is_stored_without_u0000() {
        let store = Store::open(&temp_db("docs-nul-sync"), &[7u8; 32]).unwrap();
        let id = new_id(Table::Messages);
        let ops = [
            crate::Op {
                hlc: krnl_core::Hlc { millis: 1, counter: 0, device: 9 }.encode(),
                table: Table::Messages.number(),
                id: id.clone(),
                field: "body".into(),
                value: Some(json!({"text": "a\u{0}b", "list": ["\u{0}"]})),
            },
            crate::Op {
                hlc: krnl_core::Hlc { millis: 2, counter: 0, device: 9 }.encode(),
                table: Table::DatabaseRows.number(),
                id: new_id(Table::DatabaseRows),
                field: "values".into(),
                value: Some(json!({"p1": "x\u{0}"})),
            },
        ];
        store.write(|w| w.apply(&ops)).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&stored(&store, Table::Messages, &id)).unwrap(),
            json!({"body": {"text": "ab", "list": [""]}})
        );
        assert_eq!(stored(&store, Table::DatabaseRows, &ops[1].id), r#"{"values":{"p1":"x"}}"#);
        assert_eq!(logged(&store, &id, "body"), [Some(json!({"text": "a\u{0}b", "list": ["\u{0}"]}).to_string())]);
        // A cell changed to what the row holds once stripped changes nothing.
        let again = crate::Op {
            hlc: krnl_core::Hlc { millis: 3, counter: 0, device: 9 }.encode(),
            field: "values.p1".into(),
            value: Some(json!("x\u{0}")),
            ..ops[1].clone()
        };
        assert_eq!(store.write(|w| w.apply(&[again])).unwrap(), 0);
    }

    /// The plan SQLite makes for a scan of `table` by `eq`, from a cursor.
    fn scan_plan(store: &Store, table: Table, eq: &[(&str, Value)]) -> String {
        store
            .read(|r| {
                let eq = eq.iter().map(|(f, v)| ((*f).to_owned(), v.clone())).collect();
                let after = Some(Page { created: 1.0, id: "x".into() });
                let scan =
                    Scan { read: r, table, eq, order: Order::Asc, after, batch: Vec::new().into_iter(), done: false };
                let (sql, params) = scan.query();
                let plan: Vec<String> = r
                    .conn()
                    .prepare(&format!("explain query plan {sql}"))?
                    .query_map(rusqlite::params_from_iter(params), |row| row.get(3))?
                    .collect::<rusqlite::Result<_>>()?;
                Ok(plan.join("; "))
            })
            .unwrap()
    }

    /// A scan by equal fields seeks the index that starts with them, as today's backend reads the
    /// same rows through an index: without it a lookup that finds nothing reads the whole table.
    #[test]
    fn a_scan_seeks_the_index_that_starts_with_its_fields() {
        let store = Store::open(&temp_db("docs-scan-plan"), &[8u8; 32]).unwrap();
        for eq in [
            vec![("boardId", json!("b")), ("name", json!("a.png"))],
            vec![("name", json!("a.png")), ("boardId", json!("b"))],
        ] {
            let plan = scan_plan(&store, Table::BoardMedia, &eq);
            assert!(plan.starts_with("SEARCH boardMedia USING INDEX boardMedia_by_boardId_and_name ("), "{plan}");
            assert!(plan.contains("(created,id)>(?,?)"), "{plan}");
            assert!(!plan.contains("TEMP B-TREE"), "{plan}");
        }
        let plan = scan_plan(&store, Table::BoardMedia, &[("storageId", json!("s"))]);
        assert!(plan.starts_with("SEARCH boardMedia USING INDEX boardMedia_by_storageId ("), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
        // Booleans use one exact kind and retain the index seek.
        let plan = scan_plan(&store, Table::BoardMedia, &[("storageId", json!(true))]);
        assert!(plan.starts_with("SEARCH boardMedia USING INDEX boardMedia_by_storageId ("), "{plan}");
        // A field no index starts with is filtered as before.
        let plan = scan_plan(&store, Table::BoardMedia, &[("name", json!("a.png"))]);
        assert!(plan.starts_with("SCAN boardMedia"), "{plan}");
    }

    // TS: runtime.ts compare/openStream distinguish JSON kinds and absent from explicit null.
    #[test]
    fn scans_first_and_count_use_typed_equality_across_batches_and_cursors() {
        let store = Store::open(&temp_db("docs-scan-typed"), &[9u8; 32]).unwrap();
        let values = [
            json!(1),
            json!(1.0),
            json!(true),
            json!(0),
            json!(false),
            json!([1]),
            json!("[1]"),
            json!({"a":1}),
            json!("{\"a\":1}"),
            json!(null),
        ];
        store
            .write(|w| {
                for _ in 0..BATCH + 2 {
                    for value in &values {
                        w.insert(Table::BoardMedia, obj(json!({"storageId":value,"probe":value})))?;
                    }
                    w.insert(Table::BoardMedia, Doc::new())?;
                }
                Ok(())
            })
            .unwrap();
        let all: Vec<Doc> = store
            .read(|r| {
                Ok(r.scan(Table::BoardMedia, &[], Order::Asc, None)?
                    .visible_take(&me(), &|_: &Viewer, _: &Doc| true, 10000)
                    .into_iter()
                    .map(Visible::into_inner)
                    .collect())
            })
            .unwrap();
        for field in ["storageId", "probe"] {
            // indexed and unindexed
            for value in values.iter().chain([json!("missing")].iter()) {
                let mut want: Vec<Doc> = all
                    .iter()
                    .filter(|doc| {
                        if value.is_null() {
                            return !doc.contains_key(field);
                        }
                        match (doc.get(field), value) {
                            (Some(Value::Number(a)), Value::Number(b)) => a.as_f64() == b.as_f64(),
                            (Some(a), b) => a == b,
                            _ => false,
                        }
                    })
                    .cloned()
                    .collect();
                let eq = [(field, value.clone())];
                store
                    .read(|r| {
                        assert_eq!(r.first(Table::BoardMedia, &eq)?, want.first().cloned());
                        assert_eq!(r.count(Table::BoardMedia, &eq)?, want.len() as u64);
                        Ok(())
                    })
                    .unwrap();
                for order in [Order::Asc, Order::Desc] {
                    if order == Order::Desc {
                        want.reverse();
                    }
                    let got: Vec<Doc> = store
                        .read(|r| {
                            Ok(r.scan(Table::BoardMedia, &eq, order, None)?
                                .visible_take(&me(), &|_: &Viewer, _: &Doc| true, 10000)
                                .into_iter()
                                .map(Visible::into_inner)
                                .collect())
                        })
                        .unwrap();
                    assert_eq!(got, want, "{field} {value} {order:?}");
                    if let Some(at) = want.get(BATCH) {
                        let after = Page {
                            created: at.get("_creationTime").unwrap().as_f64().unwrap(),
                            id: at.get("_id").unwrap().as_str().unwrap().to_owned(),
                        };
                        let rest: Vec<Doc> = store
                            .read(|r| {
                                Ok(r.scan(Table::BoardMedia, &eq, order, Some(after))?
                                    .visible_take(&me(), &|_: &Viewer, _: &Doc| true, 10000)
                                    .into_iter()
                                    .map(Visible::into_inner)
                                    .collect())
                            })
                            .unwrap();
                        assert_eq!(rest, want[BATCH + 1..]);
                    }
                }
            }
        }
    }

    // TS: hub/server/engine/sql.ts:172 compare casts raw query values to JSONB.
    #[test]
    fn scans_first_and_count_refuse_raw_nul_query_values() {
        let store = Store::open(&temp_db("scan-nul-query"), &[27u8; 32]).unwrap();
        store.write(|w| w.insert(Table::BoardMedia, obj(json!({"storageId":"ab","probe":"ab"})))).unwrap();
        let log = store.ops_since(0, 10000).unwrap();
        for field in ["storageId", "probe"] {
            for value in [json!("a\u{0}b"), json!(["a\u{0}b"]), json!({"bad\u{0}key":"x"})] {
                let eq = [(field, value)];
                store
                    .read(|r| {
                        assert!(r.scan(Table::BoardMedia, &eq, Order::Asc, None).is_err());
                        assert!(r.first(Table::BoardMedia, &eq).is_err());
                        assert!(r.count(Table::BoardMedia, &eq).is_err());
                        Ok(())
                    })
                    .unwrap();
            }
            assert_eq!(store.read(|r| r.count(Table::BoardMedia, &[(field, json!("ab"))])).unwrap(), 1);
            assert_eq!(store.read(|r| r.count(Table::BoardMedia, &[(field, json!(r"a\u0000b"))])).unwrap(), 0);
        }
        assert_eq!(store.ops_since(0, 10000).unwrap(), log);
    }

    #[test]
    fn nul_keys_refuse_mutations_and_received_changes_atomically() {
        let store = Store::open(&temp_db("docs-key-refusal"), &[13u8; 32]).unwrap();
        let id = store.write(|w| w.insert(Table::Messages, obj(json!({"body":"before"})))).unwrap();
        let before = stored(&store, Table::Messages, &id);
        let log = store.ops_since(0, 10000).unwrap();
        for invalid in [json!({"k\u{0}ey":"x"}), json!({"meta":[{"deep":{"k\u{0}ey":"x"}}]})] {
            for kind in 0..3 {
                let moved = new_id(Table::Messages);
                assert!(store
                    .write(|w| {
                        w.patch(Table::Messages, &id, obj(json!({"body":"staged"})))?;
                        assert_eq!(w.get(Table::Messages, &id)?.unwrap()["body"], "staged");
                        match kind {
                            0 => w.insert(Table::Messages, obj(invalid.clone())).map(|_| ()),
                            1 => w.insert_moved(Table::Messages, &moved, 1.0, obj(invalid.clone())),
                            _ => w.patch(Table::Messages, &id, obj(invalid.clone())).map(|_| ()),
                        }
                    })
                    .unwrap_err()
                    .to_string()
                    .contains("U+0000"));
                assert_eq!(stored(&store, Table::Messages, &id), before);
                assert!(store.read(|r| r.get(Table::Messages, &moved)).unwrap().is_none());
                assert_eq!(store.ops_since(0, 10000).unwrap(), log);
                assert_eq!(store.read(|r| r.count(Table::Messages, &[])).unwrap(), 1);
            }
        }
        for (table, field, value) in [
            (Table::Messages, "bad\u{0}field", json!("x")),
            (Table::Messages, "meta", json!([{"bad\u{0}key": "x"}])),
            (Table::DatabaseRows, "values", json!({"bad\u{0}cell": "x"})),
            (Table::DatabaseRows, "values.bad\u{0}cell", json!("x")),
        ] {
            let op = crate::Op {
                hlc: krnl_core::Hlc { millis: 2, counter: 0, device: 23 }.encode(),
                table: table.number(),
                id: new_id(table),
                field: field.into(),
                value: Some(value),
            };
            assert!(store
                .write(|w| {
                    w.patch(Table::Messages, &id, obj(json!({"body":"staged"})))?;
                    w.apply(std::slice::from_ref(&op))
                })
                .is_err());
            assert_eq!(stored(&store, Table::Messages, &id), before);
            assert!(store.read(|r| r.get(table, &op.id)).unwrap().is_none());
            assert_eq!(store.ops_since(0, 10000).unwrap(), log);
        }
    }

    #[test]
    fn legacy_keys_are_preserved_only_unchanged_at_the_same_location_and_can_be_repaired_under_a_valid_parent() {
        let path = temp_db("legacy-keys");
        let store = Store::open(&path, &[30u8; 32]).unwrap();
        let id = new_id(Table::Messages);
        let legacy = json!({"bad\u{0}top":{"text":"raw\u{0}"}, "_bad\u{0}extra":"kept\u{0}",
            "meta":{"list":[{"bad\u{0}key":{"text":"old\u{0}"}}],"sibling":1}});
        store
            .write(|w| {
                w.conn().execute(
                    "insert into messages (id, created, doc) values (?1, 1, ?2)",
                    [&id, &legacy.to_string()],
                )?;
                for (i, (field, value)) in legacy.as_object().unwrap().iter().enumerate() {
                    w.conn().execute(
                        "insert into ops (hlc, tbl, id, field, value) values (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            krnl_core::Hlc { millis: 1, counter: i as u32, device: 98 }.encode(),
                            Table::Messages.number(),
                            id,
                            field,
                            value.to_string()
                        ],
                    )?;
                }
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = Store::open(&path, &[30u8; 32]).unwrap();
        let history = store.ops_since(0, 10000).unwrap();
        // An unchanged top-level legacy key can be carried, but never changed or removed by patch.
        let mut carried = legacy.clone();
        carried.as_object_mut().unwrap().remove("_bad\u{0}extra");
        store.write(|w| w.patch(Table::Messages, &id, obj(carried))).unwrap();
        assert_eq!(store.ops_since(0, 10000).unwrap(), history);
        let mut meta = legacy["meta"].clone();
        meta["sibling"] = json!(2);
        meta["new"] = json!(["n\u{0}ew", "\\u0000"]);
        store.write(|w| w.patch(Table::Messages, &id, obj(json!({"meta":meta,"body":"edited\u{0}"})))).unwrap();
        meta["new"] = json!(["new", "\\u0000"]);
        let mut want = legacy.clone();
        want["meta"] = meta.clone();
        want["body"] = json!("edited");
        assert_eq!(stored(&store, Table::Messages, &id), want.to_string());
        let log = store.ops_since(0, 10000).unwrap();
        assert_eq!(&log.0[..history.0.len()], history.0.as_slice());
        assert!(log.0[history.0.len()..].iter().all(|op| !op.field.contains('\0')));
        let mut changed = meta.clone();
        changed["list"][0]["bad\u{0}key"]["text"] = json!("changed");
        let mut relocated = meta.clone();
        relocated["elsewhere"] = meta["list"].clone();
        let mut shifted = meta.clone();
        shifted["list"] = json!([null, meta["list"][0]]);
        for patch in [
            json!({"bad\u{0}top":null}),
            json!({"bad\u{0}top":{"text":"changed"}}),
            json!({"new\u{0}top":1}),
            json!({"meta":changed}),
            json!({"meta":relocated}),
            json!({"meta":shifted}),
            json!({"copy":meta}),
        ] {
            assert!(store
                .write(|w| {
                    w.patch(Table::Messages, &id, obj(json!({"body":"staged"})))?;
                    w.patch(Table::Messages, &id, obj(patch))
                })
                .unwrap_err()
                .to_string()
                .contains("U+0000"));
            assert_eq!(stored(&store, Table::Messages, &id), want.to_string());
            assert_eq!(store.ops_since(0, 10000).unwrap(), log);
        }
        // Replacing or deleting a valid parent explicitly repairs its malformed descendants.
        store.write(|w| w.patch(Table::Messages, &id, obj(json!({"meta":{"repaired":true}})))).unwrap();
        store.write(|w| w.patch(Table::Messages, &id, obj(json!({"meta":null})))).unwrap();
        let got: Value = serde_json::from_str(&stored(&store, Table::Messages, &id)).unwrap();
        assert!(got.get("meta").is_none());
        assert_eq!(got["bad\u{0}top"], legacy["bad\u{0}top"]);
    }

    #[test]
    fn legacy_per_key_names_never_gain_new_invalid_log_field_names() {
        let store = Store::open(&temp_db("legacy-cell-key"), &[31u8; 32]).unwrap();
        let id = new_id(Table::DatabaseRows);
        let values = json!({"bad\u{0}cell":{"raw":"old\u{0}"},"good":1});
        store
            .write(|w| {
                Ok(w.conn().execute(
                    "insert into databaseRows (id, created, doc) values (?1, 1, ?2)",
                    [&id, &json!({"values":values}).to_string()],
                )?)
            })
            .unwrap();
        let mut next = values.clone();
        next["good"] = json!(2);
        store.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values":next})))).unwrap();
        assert_eq!(
            store.ops_since(0, 10000).unwrap().0.iter().map(|o| o.field.as_str()).collect::<Vec<_>>(),
            ["values.good"]
        );
        let before = stored(&store, Table::DatabaseRows, &id);
        let log = store.ops_since(0, 10000).unwrap();
        assert!(store.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values":{"good":3}})))).is_err());
        assert_eq!(stored(&store, Table::DatabaseRows, &id), before);
        assert_eq!(store.ops_since(0, 10000).unwrap(), log);
        // A whole-field deletion has a valid log name and clears all cells without naming them.
        store.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values":null})))).unwrap();
        assert_eq!(store.ops_since(0, 10000).unwrap().0.last().unwrap().field, "values");
    }

    #[test]
    fn legacy_field_preservation_does_not_overwrite_an_offline_edit_with_a_new_clock() {
        let a = Store::open(&temp_db("legacy-a"), &[14u8; 32]).unwrap();
        let b = Store::open(&temp_db("legacy-b"), &[15u8; 32]).unwrap();
        let id = new_id(Table::Messages);
        let old = crate::Op {
            hlc: krnl_core::Hlc { millis: 1, counter: 0, device: 99 }.encode(),
            table: Table::Messages.number(),
            id: id.clone(),
            field: "body".into(),
            value: Some(json!("o\u{0}ld")),
        };
        for store in [&a, &b] {
            store.write(|w| w.apply(std::slice::from_ref(&old))).unwrap();
        }
        // A's materialised copy predates string cleanup. Its raw operation log stays unchanged.
        a.write(|w| {
            Ok(w.conn().execute(
                "update messages set doc = ?2 where id = ?1",
                [&id, &json!({"body":"o\u{0}ld"}).to_string()],
            )?)
        })
        .unwrap();
        let history = a.ops_since(0, 10000).unwrap().0;
        // B edited offline before A patches a different field.
        b.write(|w| w.patch(Table::Messages, &id, obj(json!({"body":"offline edit"})))).unwrap();
        a.write(|w| w.patch(Table::Messages, &id, obj(json!({"extra":"local edit"})))).unwrap();
        assert_eq!(stored(&a, Table::Messages, &id), json!({"body":"o\u{0}ld","extra":"local edit"}).to_string());
        assert_eq!(&a.ops_since(0, 10000).unwrap().0[..history.len()], history.as_slice());
        assert_eq!(logged(&a, &id, "body"), [Some(json!("o\u{0}ld").to_string())]);
        let a_ops = a.ops_since(0, 10000).unwrap().0;
        let b_ops = b.ops_since(0, 10000).unwrap().0;
        a.write(|w| w.apply(&b_ops)).unwrap();
        b.write(|w| w.apply(&a_ops)).unwrap();
        assert_eq!(stored(&a, Table::Messages, &id), stored(&b, Table::Messages, &id));
        assert_eq!(a.read(|r| r.get(Table::Messages, &id)).unwrap().unwrap().get("body"), Some(&json!("offline edit")));
        assert!(a.ops_since(0, 10000).unwrap().0.contains(&old));
    }

    #[test]
    fn legacy_cell_preservation_does_not_clock_unchanged_cells_carried_in_a_patch() {
        let a = Store::open(&temp_db("legacy-cells-a"), &[28u8; 32]).unwrap();
        let b = Store::open(&temp_db("legacy-cells-b"), &[29u8; 32]).unwrap();
        let id = new_id(Table::DatabaseRows);
        let old = crate::Op {
            hlc: krnl_core::Hlc { millis: 1, counter: 0, device: 99 }.encode(),
            table: Table::DatabaseRows.number(),
            id: id.clone(),
            field: "values.legacy".into(),
            value: Some(json!("o\u{0}ld")),
        };
        for store in [&a, &b] {
            store.write(|w| w.apply(std::slice::from_ref(&old))).unwrap();
        }
        a.write(|w| {
            Ok(w.conn().execute(
                "update databaseRows set doc = ?2 where id = ?1",
                [&id, &json!({"values":{"legacy":"o\u{0}ld"}}).to_string()],
            )?)
        })
        .unwrap();
        b.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values":{"legacy":"offline edit"}})))).unwrap();
        // Relation and cell callers carry the whole object, including unchanged legacy cells.
        a.write(|w| {
            let mut values = w.get(Table::DatabaseRows, &id)?.unwrap().get("values").unwrap().clone();
            values["relation"] = json!(["linked"]);
            w.patch(Table::DatabaseRows, &id, obj(json!({"values":values})))
        })
        .unwrap();
        assert_eq!(
            stored(&a, Table::DatabaseRows, &id),
            json!({"values":{"legacy":"o\u{0}ld","relation":["linked"]}}).to_string()
        );
        assert_eq!(logged(&a, &id, "values.legacy"), [Some(json!("o\u{0}ld").to_string())]);
        assert_eq!(logged(&a, &id, "values.relation"), [Some(json!(["linked"]).to_string())]);
        let a_ops = a.ops_since(0, 10000).unwrap().0;
        let b_ops = b.ops_since(0, 10000).unwrap().0;
        a.write(|w| w.apply(&b_ops)).unwrap();
        b.write(|w| w.apply(&a_ops)).unwrap();
        assert_eq!(stored(&a, Table::DatabaseRows, &id), stored(&b, Table::DatabaseRows, &id));
        assert_eq!(
            a.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap().get("values"),
            Some(&json!({"legacy":"offline edit","relation":["linked"]}))
        );
        assert!(a.ops_since(0, 10000).unwrap().0.contains(&old));
    }

    #[test]
    fn legacy_boundary_moved_strings_refuse_after_staged_work() {
        let store = Store::open(&temp_db("boundary-moved-strings"), &[32u8; 32]).unwrap();
        let id = new_id(Table::DatabaseRows);
        let old = json!({"values":{"refs":["target\u{0}","safe"],"title":"old"}});
        store
            .write(|w| {
                Ok(w.conn()
                    .execute("insert into databaseRows(id,created,doc) values(?1,1,?2)", [&id, &old.to_string()])?)
            })
            .unwrap();
        let log = store.ops_since(0, 10000).unwrap();
        for next in [
            json!({"values":{"refs":["safe","target\u{0}"],"title":"old"}}),
            json!({"values":{"refs":["target\u{0}","safe"],"copy":"target\u{0}","title":"old"}}),
        ] {
            let e = store
                .write(|w| {
                    w.patch(Table::DatabaseRows, &id, obj(json!({"searchText":"staged"})))?;
                    assert_eq!(w.get(Table::DatabaseRows, &id)?.unwrap()["searchText"], "staged");
                    w.patch(Table::DatabaseRows, &id, obj(next.clone()))
                })
                .expect_err("displaced old strings must not become valid references");
            assert!(e.to_string().contains("U+0000"));
            assert_eq!(stored(&store, Table::DatabaseRows, &id), old.to_string());
            assert_eq!(store.ops_since(0, 10000).unwrap(), log);
        }
    }

    #[test]
    fn legacy_boundary_numeric_cells_have_no_new_clocks_and_keep_offline_edits() {
        for (old, next) in [(json!(1), json!(1.0)), (json!(1.0), json!(1)), (json!(0), json!(-0.0))] {
            let a = Store::open(&temp_db("numeric-cells-a"), &[33u8; 32]).unwrap();
            let b = Store::open(&temp_db("numeric-cells-b"), &[34u8; 32]).unwrap();
            let id = a.write(|w| w.insert(Table::DatabaseRows, obj(json!({"values":{"carry":old,"edit":0}})))).unwrap();
            b.write(|w| w.apply(&a.ops_since(0, 10000)?.0)).unwrap();
            let history = a.ops_since(0, 10000).unwrap().0;
            b.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values":{"carry":99,"edit":0}})))).unwrap();
            a.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values":{"carry":next,"edit":1}})))).unwrap();
            let log = a.ops_since(0, 10000).unwrap().0;
            assert!(
                log[history.len()..].iter().all(|o| o.field != "values.carry"),
                "equivalent cell got a fresh clock"
            );
            a.write(|w| w.apply(&b.ops_since(0, 10000)?.0)).unwrap();
            b.write(|w| w.apply(&log)).unwrap();
            for s in [&a, &b] {
                assert_eq!(s.read(|r| r.get(Table::DatabaseRows, &id)).unwrap().unwrap()["values"]["carry"], 99);
            }
        }
        for (a, b) in [
            (json!(true), json!(1)),
            (json!(9007199254740992_u64), json!(9007199254740993_u64)),
            (json!(1), json!(1.5)),
            (json!(u64::MAX), json!(18446744073709551616.0)),
        ] {
            assert!(!same_json(&a, &b), "{a} must differ from {b}");
        }
    }
}
