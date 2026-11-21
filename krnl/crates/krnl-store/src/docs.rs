//! Rows as JSON documents in the shape the UI already knows (`_id`, `_creationTime`, then fields),
//! read by id or walked along an index, and written through the change log.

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

/// A JSON document with only the named fields. IDs and creation times are separate columns.
pub(crate) fn projection(fields: &[&str]) -> String {
    let keys = fields.iter().map(|key| format!("'{}'", key.replace('\'', "''"))).collect::<Vec<_>>().join(", ");
    format!("(select json_group_object(key, doc -> fullkey) from json_each(doc) where key in ({keys}))")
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

/// A whole float and an integer can represent the same JSON number. Compare with the exact integer,
/// as rounding it to a float could also make two different large numbers compare equal.
fn same_integer(float: &serde_json::Number, integer: &serde_json::Number) -> bool {
    let Some(float) = float.as_f64() else { return false };
    float.fract() == 0.0
        && integer.as_i64().map(i128::from).or_else(|| integer.as_u64().map(i128::from)) == Some(float as i128)
}

fn same_json(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(Value::Number(a)), Some(Value::Number(b))) if a.is_f64() != b.is_f64() => {
            if a.is_f64() {
                same_integer(a, b)
            } else {
                same_integer(b, a)
            }
        }
        (Some(Value::Object(a)), Some(Value::Object(b))) => {
            a.len() == b.len() && a.iter().all(|(k, v)| same_json(Some(v), b.get(k)))
        }
        (Some(Value::Array(a)), Some(Value::Array(b))) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_json(Some(a), Some(b)))
        }
        _ => a == b,
    }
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

impl<'r, 'c> Scan<'r, 'c> {
    fn fill(&mut self) -> Result<()> {
        let mut sql = format!("select id, created, doc from {} where 1", self.table.name());
        let mut params: Vec<Sql> = Vec::new();
        for (f, v) in &self.eq {
            if v.is_null() {
                sql += &format!(" and {} is null", field(f));
            } else {
                params.push(to_sql(v));
                sql += &format!(" and {} = ?{}", field(f), params.len());
            }
        }
        let (cmp, dir) = if self.order == Order::Asc { (">", "asc") } else { ("<", "desc") };
        if let Some(p) = &self.after {
            params.push(Sql::Real(p.created));
            params.push(Sql::Text(p.id.clone()));
            sql += &format!(" and (created, id) {cmp} (?{}, ?{})", params.len() - 1, params.len());
        }
        sql += &format!(" order by created {dir}, id {dir} limit {BATCH}");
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
        let doc = self.get_untracked(table, id)?;
        if let Some(doc) = &doc {
            track::note_doc_read(self, table, doc)?;
        }
        Ok(doc)
    }

    /// A lookup for an access check. The caller adds an ID-free dependency when needed.
    pub fn get_untracked(&self, table: Table, id: &str) -> Result<Option<Doc>> {
        if !krnl_core::id::is_id_of(id, table) {
            return Ok(None);
        }
        let row = self
            .conn
            .prepare_cached(&format!("select created, doc from {} where id = ?1", table.name()))?
            .query_row([id], |r| Ok((r.get::<_, f64>(0)?, r.get::<_, String>(1)?)))
            .optional()?;
        let Some((created, body)) = row else { return Ok(None) };
        Ok(Some(row_to_doc(id.to_owned(), created, &body)?))
    }

    // TS: hub/server/engine/runtime.ts:323 readDatabaseForAccess
    pub fn database_for_access(&self, workspace_id: &str, id: &str) -> Result<Option<Doc>> {
        self.reads.borrow_mut().add(format!("ws:{workspace_id}"), "databaseAccess");
        self.get_untracked(Table::Databases, id)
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
        let eq: Vec<(String, Value)> = eq.iter().map(|(f, v)| ((*f).to_owned(), v.clone())).collect();
        let pinned = track::note_range_read(self, table, &eq)?;
        let scan = Scan { read: self, table, eq, order, after, batch: Vec::new().into_iter(), done: false };
        Ok(Walk::new(Tracked::new(self, table, pinned, Rows::Scan(scan))))
    }

    /// The first row matching `eq`, for lookups by a unique field. Not a listing: the caller checks access.
    pub fn first(&self, table: Table, eq: &[(&str, Value)]) -> Result<Option<Doc>> {
        let eq: Vec<(String, Value)> = eq.iter().map(|(f, v)| ((*f).to_owned(), v.clone())).collect();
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
        let eq: Vec<(String, Value)> = eq.iter().map(|(f, v)| ((*f).to_owned(), v.clone())).collect();
        track::note_range_read(self, table, &eq)?;
        let mut sql = format!("select count(*) from {} where 1", table.name());
        let mut params = Vec::new();
        for (f, v) in &eq {
            if v.is_null() {
                sql += &format!(" and {} is null", field(f));
            } else {
                params.push(to_sql(v));
                sql += &format!(" and {} = ?{}", field(f), params.len());
            }
        }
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
    /// Ranked ids. Read a document only when the walk reaches it (search.rs).
    Search(std::vec::IntoIter<crate::search::Hit>, String),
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
            Rows::Search(s, body) => s.next().map(|hit| self.read.search_row(self.table, hit, body)),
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

impl<'c> Write<'c> {
    /// A new row in `table` with these fields. Returns its id.
    pub fn insert(&self, table: Table, fields: Doc) -> Result<String> {
        fields.keys().try_for_each(|k| own_field(table, k))?;
        let id = new_id(table);
        let created = self.created();
        let body = body_of(&fields);
        self.conn
            .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, ?3)", table.name()))?
            .execute(rusqlite::params![id, created, Value::Object(body.clone()).to_string()])?;
        let hlc = self.tick();
        self.log(&hlc, table, &id, "_creationTime", Some(&created_value(created)))?;
        for (k, v) in &body {
            self.log_change(table, &id, k, None, Some(v))?;
        }
        let doc = row_to_doc(id.clone(), created, &Value::Object(body).to_string())?;
        track::note_write(self, table, None, Some(&doc))?;
        Ok(id)
    }

    /// A row that moves into its table from elsewhere on this device, with the id and creation time it
    /// had there: a row krnl-import kept aside in `importedRows` before the core had its table. It is
    /// written and logged as `insert` writes a new row, so sync sends it on like any other. Refused when
    /// the id is not one of the table's, or the row, or any change to it, is here already: a row another
    /// device moved in (and perhaps deleted since) arrives by sync, never twice. Everything is checked
    /// before anything is written.
    pub fn insert_moved(&self, table: Table, id: &str, created: f64, fields: Doc) -> Result<()> {
        if table_number_of(id) != Some(table.number()) {
            bail!("{id} is not an id of {}", table.name());
        }
        fields.keys().try_for_each(|k| own_field(table, k))?;
        if self.moved_in_already(id)? || self.read_untracked(table, id)?.is_some() {
            bail!("{} {id} is here already", table.name());
        }
        let body = body_of(&fields);
        self.conn
            .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, ?3)", table.name()))?
            .execute(rusqlite::params![id, created, Value::Object(body.clone()).to_string()])?;
        let hlc = self.tick();
        self.log(&hlc, table, id, "_creationTime", Some(&created_value(created)))?;
        for (k, v) in &body {
            self.log_change(table, id, k, None, Some(v))?;
        }
        let doc = row_to_doc(id.to_owned(), created, &Value::Object(body).to_string())?;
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
        let Some(before) = self.read_untracked(table, id)? else { bail!("{} {id} is gone", table.name()) };
        let mut after = before.clone();
        let mut changed = Vec::new();
        for (k, v) in &fields {
            if k.starts_with('_') {
                bail!("{k} cannot be changed");
            }
            own_field(table, k)?;
            if same_json(before.get(k), (!v.is_null()).then_some(v)) {
                continue;
            }
            changed.push(k);
            if v.is_null() {
                after.remove(k);
            } else {
                after.insert(k.clone(), v.clone());
            }
        }
        if changed.is_empty() {
            return Ok(before);
        }
        self.conn
            .prepare_cached(&format!("update {} set doc = ?2 where id = ?1", table.name()))?
            .execute(rusqlite::params![id, Value::Object(body_of(&after)).to_string()])?;
        for k in changed {
            self.log_change(table, id, k, before.get(k), after.get(k))?;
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
                if !same_json(old.get(k), Some(v)) {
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
    use krnl_core::access::Viewer;
    use serde_json::json;

    fn obj(v: Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    fn me() -> Viewer {
        Viewer { user_id: "u".into(), memberships: Default::default() }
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

    #[test]
    fn a_legacy_float_does_not_clock_a_field_or_cell_again() {
        let store = Store::open(&temp_db("number-equality"), &[3u8; 32]).unwrap();
        let id = store
            .write(|w| w.insert(Table::DatabaseRows, obj(json!({"values": {"old": [1.0, -0.0], "edit": 2}}))))
            .unwrap();
        let (_, start) = store.ops_since(0, 100).unwrap();
        let patch = |values| store.write(|w| w.patch(Table::DatabaseRows, &id, obj(json!({"values":values})))).unwrap();
        let same = patch(json!({"old": [1, 0], "edit": 2.0}));
        assert!(same["values"]["old"][0].is_f64());
        assert!(store.ops_since(start, 100).unwrap().0.is_empty());

        patch(json!({"old": [1, 0], "edit": "2"}));
        let (ops, next) = store.ops_since(start, 100).unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].field, "values.edit");
        assert_eq!(ops[0].value, Some(json!("2")));

        patch(json!({"old": [0, 1], "edit": "2"}));
        let (ops, _) = store.ops_since(next, 100).unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].field, "values.old");
        assert!(!same_json(Some(&json!(9_007_199_254_740_993u64)), Some(&json!(9_007_199_254_740_992.0))));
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
}
