//! Rows as JSON documents in the shape the UI already knows (`_id`, `_creationTime`, then fields),
//! read by id or walked along an index, and written through the change log.

use anyhow::{bail, Result};
use krnl_core::access::Walk;
use krnl_core::{new_id, Table};
use rusqlite::types::Value as Sql;
use rusqlite::OptionalExtension;
use serde_json::{Map, Value};

use crate::index::IndexScan;
use crate::ops::TOMBSTONE;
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

/// The fields of a row, without `_id` and `_creationTime`.
fn body_of(doc: &Doc) -> Doc {
    doc.iter().filter(|(k, _)| !k.starts_with('_')).map(|(k, v)| (k.clone(), v.clone())).collect()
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
}

pub(crate) enum Rows<'r, 'c> {
    Scan(Scan<'r, 'c>),
    Index(IndexScan<'r, 'c>),
    /// A search's rows, all found before the first is given (search.rs).
    Search(std::vec::IntoIter<Doc>),
}

impl<'r, 'c> Tracked<'r, 'c> {
    pub(crate) fn new(read: &'r Read<'c>, table: Table, pinned: bool, rows: Rows<'r, 'c>) -> Self {
        Tracked { rows, read, table, pinned }
    }
}

impl Iterator for Tracked<'_, '_> {
    type Item = Doc;

    /// A row that fails to load ends the walk; the error is logged, as a row the store cannot read
    /// is a bug to fix rather than something to show.
    fn next(&mut self) -> Option<Doc> {
        let next = match &mut self.rows {
            Rows::Scan(s) => s.next(),
            Rows::Index(s) => s.next(),
            Rows::Search(s) => s.next().map(Ok),
        };
        match next? {
            Ok(d) => {
                if !self.pinned {
                    track::note_doc_read(self.read, self.table, &d).ok();
                }
                Some(d)
            }
            Err(e) => {
                tracing::error!("reading {}: {e:#}", self.table.name());
                None
            }
        }
    }
}

impl<'c> Write<'c> {
    /// A new row in `table` with these fields. Returns its id.
    pub fn insert(&self, table: Table, fields: Doc) -> Result<String> {
        let id = new_id(table);
        let created = self.created();
        let body = body_of(&fields);
        self.conn
            .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, ?3)", table.name()))?
            .execute(rusqlite::params![id, created, Value::Object(body.clone()).to_string()])?;
        let hlc = self.tick();
        self.log(&hlc, table, &id, "_creationTime", Some(&created_value(created)))?;
        for (k, v) in &body {
            let hlc = self.tick();
            self.log(&hlc, table, &id, k, Some(v))?;
        }
        let doc = row_to_doc(id.clone(), created, &Value::Object(body).to_string())?;
        track::note_write(self, table, None, Some(&doc))?;
        Ok(id)
    }

    /// Change fields of a row: a value sets the field, null removes it. Returns the row after.
    pub fn patch(&self, table: Table, id: &str, fields: Doc) -> Result<Doc> {
        let Some(before) = self.read_untracked(table, id)? else { bail!("{} {id} is gone", table.name()) };
        let mut after = before.clone();
        for (k, v) in &fields {
            if k.starts_with('_') {
                bail!("{k} cannot be changed");
            }
            if v.is_null() {
                after.remove(k);
            } else {
                after.insert(k.clone(), v.clone());
            }
        }
        if after == before {
            return Ok(after);
        }
        self.conn
            .prepare_cached(&format!("update {} set doc = ?2 where id = ?1", table.name()))?
            .execute(rusqlite::params![id, Value::Object(body_of(&after)).to_string()])?;
        for (k, v) in &fields {
            if before.get(k) != after.get(k) {
                let hlc = self.tick();
                self.log(&hlc, table, id, k, (!v.is_null()).then_some(v))?;
            }
        }
        track::note_write(self, table, Some(&before), Some(&after))?;
        Ok(after)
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
}
