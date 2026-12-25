//! Rows as JSON documents in the shape the UI already knows (`_id`, `_creationTime`, then fields),
//! read by id or walked along an index, and written through the change log.

use std::collections::BTreeMap;

use anyhow::{bail, ensure, Context, Result};
use krnl_core::access::Walk;
use krnl_core::sync_types::{
    Change, Field, ImportOrigin, Operation, Placement, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind,
    FORMAT,
};
use krnl_core::{new_id, table_number_of, Table};
use rusqlite::types::Value as Sql;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::index::IndexScan;
use crate::ops::{key_field, merged_per_key, TOMBSTONE};
use crate::{track, Read, Write};

pub type Doc = Map<String, Value>;

pub(crate) const OUTBOX_PLAN_MIGRATION: crate::schema::Migration = crate::schema::Migration {
    name: "sync/005-outbox-plan-v2",
    sql: "create table sync_outbox_plan_v2 (
              seq integer primary key references sync_outbox_v2, plan blob not null
          ) without rowid;",
};

/// Encrypted local outbox data. The sender resolves placement and filters each field through
/// signed policy before building a wire envelope. These snapshots must stay on the device.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CapturedV2Mutation {
    format: u16,
    pub mutation: RowMutation,
    pub before: Option<Doc>,
    pub after: Option<Doc>,
}

impl CapturedV2Mutation {
    fn decode(text: &str) -> Result<Self> {
        let record: Self = serde_json::from_str(text)?;
        ensure!(record.format == FORMAT, "unsupported sync outbox format {}", record.format);
        Ok(record)
    }
}

/// Edges are rebuilt from relation cells. Keep the core table's archive classification
/// so older exports can still be read and their kept rows can be promoted.
pub(crate) fn local_write_table(table: Table) -> bool {
    table.is_local() || table == Table::DatabaseRelationEdges
}

/// Translate a materialized document into the sync field vocabulary. A database row's cell
/// object is structural, including when empty. Its individual cells carry values or clears.
pub(crate) fn sync_fields(table: Table, doc: &Doc) -> Result<BTreeMap<Field, &Value>> {
    let mut fields = BTreeMap::new();
    for (key, value) in doc {
        if merged_per_key(table, key) {
            let cells = value.as_object().context("sync database row values must be an object")?;
            fields.extend(cells.iter().map(|(key, value)| (Field::Cell(key.clone()), value)));
        } else if !key.starts_with('_') || key == "_creationTime" {
            fields.insert(Field::Column(key.clone()), value);
        }
    }
    if table == Table::DatabaseRows {
        static PRESENT: Value = Value::Bool(true);
        static ABSENT: Value = Value::Bool(false);
        fields.insert(Field::ValuesPresent, if doc.contains_key("values") { &PRESENT } else { &ABSENT });
    }
    Ok(fields)
}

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

/// A top-level field as an SQLite JSON path, quoted so any key is one key.
fn json_path(field: &str) -> String {
    format!("$.\"{}\"", field.replace('"', "\\\""))
}

/// A JSON document with only the named fields. IDs and creation times are separate columns.
pub(crate) fn projection(table: Table, fields: &[&str]) -> String {
    // Only the row's id is wanted, so its body need not be read.
    if fields.is_empty() {
        return "'{}'".into();
    }
    // SQLite reads a whole row to find one field of it. The copy of a page without its words has the rest.
    if in_head(table, fields) {
        return format!("(select {} from page_heads where page_heads.id = docs.id)", named("head", "$[0]", fields));
    }
    named("doc", "$", fields)
}

/// One row by its id, as `projection` gives it. Where the copy of a page has the fields, the page is not even looked
/// up: SQLite compares ids by reading every long row on the way to the one it wants, words and all.
pub(crate) fn projected_row(table: Table, fields: &[&str]) -> String {
    if !fields.is_empty() && in_head(table, fields) {
        return format!("select {} from page_heads where id = ?1", named("head", "$[0]", fields));
    }
    format!("select {} from {} where id = ?1", projection(table, fields), table.name())
}

/// Whether `page_heads` has these fields.
fn in_head(table: Table, fields: &[&str]) -> bool {
    table == Table::Docs && !fields.iter().any(|field| crate::pages::WORDS.contains(field))
}

/// The named fields of the JSON object at `at` in a column.
fn named(column: &str, at: &str, fields: &[&str]) -> String {
    let keys = fields.iter().map(|key| format!("'{}'", key.replace('\'', "''"))).collect::<Vec<_>>().join(", ");
    format!(
        "(select json_group_object(key, {column} -> fullkey) from json_each({column}, '{at}') where key in ({keys}))"
    )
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
    #[cfg(any(test, feature = "testkit"))]
    crate::test_support::DECODED.with(|n| n.set(n.get() + body.len()));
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

/// A row's body as it is stored: `body_of` without the copy.
struct Body<'a>(&'a Doc);

impl serde::Serialize for Body<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.collect_map(self.0.iter().filter(|(key, _)| !key.starts_with('_')))
    }
}

/// Drops U+0000 from every string in a value, at any depth, as today's backend stores a row:
/// Postgres cannot hold it (hub/server/engine/runtime.ts:98, storedJson). Keys are left as they
/// are. Returns whether a string changed.
pub fn strip_nul(v: &mut Value) -> bool {
    match v {
        Value::String(s) if s.contains('\0') => {
            s.retain(|c| c != '\0');
            true
        }
        Value::Array(items) => items.iter_mut().fold(false, |changed, item| strip_nul(item) | changed),
        Value::Object(fields) => fields.values_mut().fold(false, |changed, value| strip_nul(value) | changed),
        _ => false,
    }
}

/// Checks what Postgres JSONB can represent. Writes can clean string values, but object
/// keys and values used in raw queries or read from a hosted export must be representable as is.
// TS: hub/server/engine/runtime.ts:98 and hub/server/engine/sql.ts:174.
pub fn refuse_nul(value: &Value, strings: bool) -> Result<()> {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Value::String(text) if strings && text.contains('\0') => bail!("U+0000 in a JSON value"),
            Value::Array(items) => pending.extend(items),
            Value::Object(fields) => {
                for (key, value) in fields {
                    check_key(key)?;
                    pending.push(value);
                }
            }
            _ => {}
        }
    }
    Ok(())
}

pub(crate) fn check_key(key: &str) -> Result<()> {
    anyhow::ensure!(!key.contains('\0'), "U+0000 in a JSON object key");
    Ok(())
}

fn clean_fields(body: &mut Doc) -> Result<()> {
    for (key, value) in body {
        check_key(key)?;
        refuse_nul(value, false)?;
        strip_nul(value);
    }
    Ok(())
}

// Like an index walk, a scan compares raw JSONB values; storage cleanup never applies to a lookup.
fn query_eq(eq: &[(&str, Value)]) -> Result<Vec<(String, Value)>> {
    eq.iter()
        .map(|(field, value)| {
            refuse_nul(value, true)?;
            Ok(((*field).to_owned(), value.clone()))
        })
        .collect()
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

/// Generated-column indexes whose leading fields all have equality filters.
fn matching_keys(table: Table, eq: &[(String, Value)]) -> impl Iterator<Item = &'static crate::Index> + '_ {
    crate::schema::indexes().filter(move |i| {
        !eq.is_empty()
            && i.table() == table
            && i.fields()
                .get(..eq.len())
                .is_some_and(|prefix| prefix.iter().all(|f| eq.iter().any(|(k, _)| k.as_str() == *f)))
    })
}

/// An equality on any of these fields can seek an expression index in creation order.
/// Additional filters can be checked as rows stream out of the index.
fn ordered_expression(table: Table, eq: &[(String, Value)]) -> bool {
    eq.iter().any(|(field, value)| {
        !value.is_array()
            && !value.is_object()
            && matches!(
                (table, field.as_str()),
                (Table::AgentStatus, "memberId" | "workspaceId")
                    | (Table::Issues | Table::IssueViews, "projectId")
                    | (Table::IssueActivity, "issueId")
                    | (Table::Members, "workspaceId" | "userId")
                    | (Table::Messages, "parentId")
                    | (Table::Projects | Table::Channels | Table::Folders, "workspaceId")
                    | (Table::Notifications, "recipientId")
            )
    })
}

// TS: hub/server/engine/sql.ts:174 compares exact JSON kinds, including absent fields.
// Equality includes the JSON kind, whether a seek uses generated keys or an expression index.
fn conditions(keyed: bool, eq: &[(String, Value)], sql: &mut String, params: &mut Vec<Sql>) {
    for (f, v) in eq {
        if v.is_array() || v.is_object() {
            // JSONB compares nested numbers by value. An index stores the original JSON text.
            let (kind, value) = crate::index::arg_key(v);
            if keyed {
                let [t, _] = crate::index::columns(f);
                *sql += &format!(" and {t} = {kind}");
            }
            let json = field(f).replacen("->>", "->", 1);
            params.push(value);
            *sql += &format!(" and krnl_jsonb_eq({json}, ?{})", params.len());
            continue;
        }
        if keyed {
            let [t, c] = crate::index::columns(f);
            let (kind, value) = crate::index::arg_key(v);
            params.push(value);
            *sql += &format!(" and {t} = {kind} and {c} = ?{}", params.len());
        } else {
            let kind = format!("json_type(doc, '$.{f}')");
            let types = match v {
                Value::Null => {
                    *sql += &format!(" and {} is null and {kind} is null", field(f));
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
    /// Seek expression indexes that can stream in creation order, or use the generated keys
    /// when they give the best available prefix.
    fn query(&self) -> (String, Vec<Sql>) {
        let mut sql = format!("select id, created, doc from {} where 1", self.table.name());
        let mut params: Vec<Sql> = Vec::new();
        let mut indexes = matching_keys(self.table, &self.eq);
        let keyed = if ordered_expression(self.table, &self.eq) {
            // Any unfixed key before (created, id) would require sorting the matches.
            self.eq.iter().all(|(_, v)| !v.is_array() && !v.is_object())
                && indexes.any(|i| i.fields().len() == self.eq.len())
        } else {
            indexes.next().is_some()
        };
        conditions(keyed, &self.eq, &mut sql, &mut params);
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
    /// Remove local computed state before a database image can enter the outbox or a seed.
    pub(crate) fn portable_sync_image(&self, table: Table, doc: &Doc) -> Result<Doc> {
        let mut portable = doc.clone();
        match table {
            Table::Databases => {
                for field in ["storedComputed", "computedRelations", "computedLeases", "timeRefreshAt"] {
                    portable.remove(field);
                }
            }
            Table::DatabaseRows => {
                portable.remove("computedErrors");
                if let (Some(database), Some(cells)) = (
                    doc.get("databaseId").and_then(Value::as_str),
                    portable.get_mut("values").and_then(Value::as_object_mut),
                ) {
                    let database = self.get_untracked(Table::Databases, database)?;
                    if let Some(properties) =
                        database.as_ref().and_then(|d| d.get("properties")).and_then(Value::as_array)
                    {
                        let inputs: std::collections::BTreeSet<_> = properties
                            .iter()
                            .filter(|p| !matches!(p.get("type").and_then(Value::as_str), Some("formula" | "rollup")))
                            .filter_map(|p| p.get("id").and_then(Value::as_str))
                            .collect();
                        // A removed property can still have a cache cell until the projector runs.
                        cells.retain(|id, _| inputs.contains(id.as_str()));
                    }
                }
            }
            _ => {}
        }
        Ok(portable)
    }

    pub fn sync_capture_device_v2(&self) -> Result<Option<[u8; 32]>> {
        let encoded: Option<String> = self
            .conn
            .prepare_cached("select value from meta where key = 'sync_capture_v2'")?
            .query_row([], |r| r.get(0))
            .optional()?;
        encoded
            .map(|text| {
                let mut device = [0; 32];
                hex::decode_to_slice(text, &mut device)?;
                Ok(device)
            })
            .transpose()
    }

    /// Page by committed transaction so a cursor can never split a multi-row write.
    pub fn sync_outbox_v2(&self, after: i64, limit: u32) -> Result<BTreeMap<i64, Vec<CapturedV2Mutation>>> {
        self.require_complete_journal()?;
        if self.sync_capture_device_v2()?.is_none() {
            return Ok(BTreeMap::new());
        }
        let mut stmt = self.conn.prepare_cached(
            "select seq, mutation from sync_outbox_rows_v2 where seq in
               (select seq from sync_outbox_v2 where seq > ?1 order by seq limit ?2)
             order by seq, tbl, id",
        )?;
        let mut query = stmt.query((after, limit))?;
        let mut out = BTreeMap::<_, Vec<_>>::new();
        while let Some(row) = query.next()? {
            out.entry(row.get(0)?).or_default().push(CapturedV2Mutation::decode(&row.get::<_, String>(1)?)?);
        }
        Ok(out)
    }

    pub fn sync_outbox_transaction_v2(&self, id: TransactionId) -> Result<Option<(i64, Vec<CapturedV2Mutation>)>> {
        self.require_complete_journal()?;
        if self.sync_capture_device_v2()?.is_none() {
            return Ok(None);
        }
        let seq: Option<i64> = self
            .conn
            .prepare_cached("select seq from sync_outbox_v2 where transaction_id = ?1")?
            .query_row([id.0], |r| r.get(0))
            .optional()?;
        let Some(seq) = seq else { return Ok(None) };
        let rows = self.sync_outbox_v2(seq - 1, 1)?.remove(&seq).unwrap_or_default();
        Ok(Some((seq, rows)))
    }

    /// For an outbox transaction captured before routing plans existed, a dependency's
    /// next captured before image can recover a later local update or deletion.
    pub fn next_sync_before_v2(&self, after: i64, row: &TypedRowId) -> Result<Option<Option<Doc>>> {
        self.require_complete_journal()?;
        let record: Option<String> = self
            .conn
            .prepare_cached(
                "select mutation from sync_outbox_rows_v2 where seq > ?1 and tbl = ?2 and id = ?3 order by seq limit 1",
            )?
            .query_row((after, row.table().number(), row.id()), |r| r.get(0))
            .optional()?;
        record.as_deref().map(|text| Ok(CapturedV2Mutation::decode(text)?.before)).transpose()
    }

    pub fn sync_outbox_plan_v2(&self, seq: i64) -> Result<Option<Vec<u8>>> {
        self.require_complete_journal()?;
        if !self.has_v2_migration(&OUTBOX_PLAN_MIGRATION)? {
            return Ok(None);
        }
        Ok(self
            .conn
            .prepare_cached("select plan from sync_outbox_plan_v2 where seq = ?1")?
            .query_row([seq], |r| r.get(0))
            .optional()?)
    }

    /// One row by id, if it is in `table`.
    pub fn get(&self, table: Table, id: &str) -> Result<Option<Doc>> {
        let doc = self.get_untracked(table, id)?;
        if let Some(doc) = &doc {
            track::note_doc_read(self, table, doc)?;
        }
        Ok(doc)
    }

    /// One row by id without one of its fields, and that field's size in bytes (0 when it is absent): for a
    /// large field a caller decides about before it wants it (a widget's markup), which SQLite leaves where
    /// it is, so it is never read out, parsed or held here.
    pub fn get_without(&self, table: Table, id: &str, field: &str) -> Result<Option<(Doc, usize)>> {
        if !krnl_core::id::is_id_of(id, table) {
            return Ok(None);
        }
        let path = json_path(field);
        let row = self
            .conn
            .prepare_cached(&format!(
                "select created, json_remove(doc, ?2), coalesce(length(cast(json_extract(doc, ?2) as blob)), 0) \
                 from {} where id = ?1",
                table.name()
            ))?
            .query_row(rusqlite::params![id, path], |r| {
                Ok((r.get::<_, f64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
            })
            .optional()?;
        let Some((created, body, bytes)) = row else { return Ok(None) };
        let doc = row_to_doc(id.to_owned(), created, &body)?;
        track::note_doc_read(self, table, &doc)?;
        Ok(Some((doc, bytes.max(0) as usize)))
    }

    /// One field of a row by id, read on its own: the rest of the row stays where it is.
    pub fn get_field(&self, table: Table, id: &str, field: &str) -> Result<Option<Value>> {
        if !krnl_core::id::is_id_of(id, table) {
            return Ok(None);
        }
        let text: Option<Option<String>> = self
            .conn
            .prepare_cached(&format!("select doc -> ?2 from {} where id = ?1", table.name()))?
            .query_row(rusqlite::params![id, json_path(field)], |r| r.get(0))
            .optional()?;
        text.flatten().map(|t| Ok(serde_json::from_str(&t)?)).transpose()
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

    // TS: hub/server/engine/runtime.ts:322 readDatabaseForAccess
    pub fn database_for_access(&self, workspace_id: &str, id: &str) -> Result<Option<Doc>> {
        self.reads.borrow_mut().add(format!("ws:{workspace_id}"), "databaseAccess");
        self.get_untracked(Table::Databases, id)
    }

    /// Rows by id within one parent, in creation order. The read is pinned to that parent,
    /// as it would be when walking all its rows.
    pub fn get_by_ids(&self, table: Table, ids: &[Value], parent: (&str, &str)) -> Result<Vec<Doc>> {
        self.by_ids(table, ids, parent, "doc")
    }

    /// Like `get_by_ids`, but leave large fields such as page content in the store.
    pub fn get_by_ids_projected(
        &self,
        table: Table,
        ids: &[Value],
        parent: (&str, &str),
        fields: &[&str],
    ) -> Result<Vec<Doc>> {
        self.by_ids(table, ids, parent, &projection(table, fields))
    }

    fn by_ids(&self, table: Table, ids: &[Value], parent: (&str, &str), body: &str) -> Result<Vec<Doc>> {
        let (key, value) = parent;
        let pinned = track::note_range_read(self, table, &[(key.to_owned(), Value::from(value))])?;
        let mut stmt = self.conn.prepare_cached(&format!(
            "select id, created, {body} from {}
             where id in (select value from json_each(?1) where type = 'text') and {} = ?2
             order by created, id",
            table.name(),
            field(key),
        ))?;
        let mut rows = stmt.query((serde_json::to_string(ids)?, value))?;
        let mut docs = Vec::new();
        while let Some(row) = rows.next()? {
            let doc = row_to_doc(row.get(0)?, row.get(1)?, &row.get::<_, String>(2)?)?;
            if !pinned {
                track::note_doc_read(self, table, &doc)?;
            }
            docs.push(doc);
        }
        Ok(docs)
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
        conditions(matching_keys(table, &eq).next().is_some(), &eq, &mut sql, &mut params);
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
    /// Ranked ids, and what reads one of them. Read a document only when the walk reaches it (search.rs).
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
            Rows::Search(s, sql) => s.next().map(|hit| self.read.search_row(hit, sql)),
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
    /// Enable capture after the caller has pinned the workspace and installed its baseline.
    /// The identity is the enrolled device public ID, independent of the legacy HLC namespace.
    pub fn enable_sync_capture_v2(&self, device: [u8; 32]) -> Result<()> {
        self.ensure_baseline_writable_v2()?;
        self.enable_sync_capture_after_baseline_v2(device)
    }

    pub(crate) fn enable_sync_capture_after_baseline_v2(&self, device: [u8; 32]) -> Result<()> {
        self.require_sync_writer()?;
        if let Some(previous) = self.sync_capture_device_v2()? {
            ensure!(previous == device, "sync capture is already bound to a different device");
        } else {
            self.sync_atomic(|| {
                self.install_v2_migration(&crate::SYNC_CAPTURE_MIGRATION)?;
                self.conn
                    .execute("insert into meta (key, value) values ('sync_capture_v2', ?1)", [hex::encode(device)])?;
                Ok(())
            })?;
        }
        Ok(())
    }

    pub fn save_sync_outbox_plan_v2(&self, seq: i64, plan: &[u8]) -> Result<()> {
        self.install_v2_migration(&OUTBOX_PLAN_MIGRATION)?;
        self.conn.prepare_cached("insert into sync_outbox_plan_v2 values (?1, ?2)")?.execute((seq, plan))?;
        Ok(())
    }

    fn capture_sync_change(
        &self,
        table: Table,
        id: &str,
        before: Option<&Doc>,
        after: Option<&Doc>,
        import: Option<ImportOrigin>,
    ) -> Result<()> {
        if local_write_table(table) || self.local_projection.get() {
            return Ok(());
        }
        let Some(device) = self.sync_capture_device_v2()? else { return Ok(()) };
        let before = before.map(|doc| self.portable_sync_image(table, doc)).transpose()?;
        let after = after.map(|doc| self.portable_sync_image(table, doc)).transpose()?;
        let mut changes = Vec::new();
        if let Some(after) = &after {
            let old = before.as_ref().map(|doc| sync_fields(table, doc)).transpose()?.unwrap_or_default();
            let new = sync_fields(table, after)?;
            for (field, value) in &new {
                if let Some(previous) = old.get(field) {
                    if serde_json::to_string(previous)? == serde_json::to_string(value)? {
                        continue;
                    }
                }
                changes.push(Change::Set { field: field.clone(), value: (*value).clone() });
            }
            changes.extend(old.into_keys().filter(|key| !new.contains_key(key)).map(|field| Change::Clear { field }));
        } else {
            changes.push(Change::Delete);
        }
        if changes.is_empty() {
            return Ok(());
        }
        let row = TypedRowId::new(table, id.to_owned())?;
        let transaction = *self.sync_transaction.get_or_init(|| TransactionId(rand::random()));
        let origin = self.capture_origin(&row, device, transaction, before.is_none(), import)?;
        let kind = if before.is_none() && matches!(origin, RowOrigin::Imported(_)) {
            WriteKind::Baseline
        } else {
            WriteKind::User
        };
        let operations = changes
            .into_iter()
            .map(|change| Operation {
                hlc: if kind == WriteKind::Baseline { Operation::BASELINE_CLOCK } else { self.tick() },
                kind,
                change,
            })
            .collect();
        let mutation =
            RowMutation { transaction, row, origin, placement: Placement { before: None, after: None }, operations };
        ensure!(
            matches!(self.record_v2_mutation(&mutation, false)?, crate::ops::V2Record::Recorded { waiting: false, .. }),
            "local sync write needs a verified creation"
        );
        self.retain_sync_contribution_v2(&mutation, "local")?;
        self.replace_sync_parent_links_v2(&mutation.row, after.as_ref())?;
        let seq: i64 = self
            .conn
            .prepare_cached(
                "insert into sync_outbox_v2 (transaction_id) values (?1)
             on conflict (transaction_id) do update set transaction_id = excluded.transaction_id returning seq",
            )?
            .query_row([transaction.0], |r| r.get(0))?;
        let stored: Option<String> = self
            .conn
            .prepare_cached("select mutation from sync_outbox_rows_v2 where seq = ?1 and tbl = ?2 and id = ?3")?
            .query_row((seq, table.number(), id), |r| r.get(0))
            .optional()?;
        let captured = if let Some(stored) = stored {
            let mut captured = CapturedV2Mutation::decode(&stored)?;
            ensure!(captured.mutation.origin == mutation.origin, "sync write changed its row origin");
            captured.mutation.operations.extend(mutation.operations);
            captured.after = after;
            captured
        } else {
            CapturedV2Mutation { format: FORMAT, mutation, before, after }
        };
        self.conn
            .prepare_cached(
                "insert into sync_outbox_rows_v2 values (?1, ?2, ?3, ?4)
             on conflict (seq, tbl, id) do update set mutation = excluded.mutation",
            )?
            .execute((seq, table.number(), id, serde_json::to_string(&captured)?))?;
        Ok(())
    }

    fn sync_promotion_blocked(&self, row: &TypedRowId) -> Result<bool> {
        let eligible = self.eligible_operations_v2(row)?;
        if !matches!(crate::ops::v2_creation(&eligible), crate::ops::V2Creation::Missing) {
            return Ok(true);
        }
        let mut known = self.conn.prepare_cached(
            "select exists(select 1 from sync_origins_v2 where tbl = ?1 and id = ?2 and origin = ?3)",
        )?;
        for entry in eligible.iter().filter(|entry| entry.operation.change == Change::Delete) {
            if known.query_row((row.table().number(), row.id(), serde_json::to_string(&entry.origin)?), |r| {
                r.get::<_, bool>(0)
            })? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn capture_origin(
        &self,
        row: &TypedRowId,
        device: [u8; 32],
        transaction: TransactionId,
        creating: bool,
        import: Option<ImportOrigin>,
    ) -> Result<RowOrigin> {
        if creating {
            ensure!(!self.sync_promotion_blocked(row)?, "sync row already has an eligible creation origin");
            let origin = import.map_or(RowOrigin::Created { device, transaction }, RowOrigin::Imported);
            self.conn.prepare_cached("insert or ignore into sync_origins_v2 values (?1, ?2, ?3)")?.execute((
                row.table().number(),
                row.id(),
                serde_json::to_string(&origin)?,
            ))?;
            Ok(origin)
        } else {
            let history = self.eligible_operations_v2(row)?;
            let crate::ops::V2Creation::Established { origin, .. } = crate::ops::v2_creation(&history) else {
                bail!("sync row needs one verified creation origin");
            };
            Ok(origin.clone())
        }
    }

    fn sync_row_write<T>(&self, table: Table, f: impl FnOnce() -> Result<T>) -> Result<T> {
        if !local_write_table(table) {
            self.ensure_baseline_writable_v2()?;
        }
        if !local_write_table(table) && !self.local_projection.get() && self.sync_capture_device_v2()?.is_some() {
            self.sync_atomic(f)
        } else {
            f()
        }
    }

    fn note_row_change(
        &self,
        table: Table,
        id: &str,
        before: Option<&Doc>,
        after: Option<&Doc>,
        import: Option<ImportOrigin>,
    ) -> Result<()> {
        track::note_write(self, table, before, after)?;
        self.capture_sync_change(table, id, before, after, import)
    }

    /// Restore shared field values hidden by device-local projections.
    pub(crate) fn shared_before_v2(&self, table: Table, id: &str, doc: &Doc) -> Result<Doc> {
        let mut shared = doc.clone();
        if self.has_v2_migration(&crate::SYNC_PROJECTION_MIGRATION)? {
            let mut query = self.conn.prepare_cached(
                "select field, shared_value from sync_projection_fields_v2 where tbl = ?1 and id = ?2",
            )?;
            let mut rows = query.query((table.number(), id))?;
            while let Some(row) = rows.next()? {
                let field: String = row.get(0)?;
                if let Some(value) = row.get::<_, Option<String>>(1)? {
                    shared.insert(field, serde_json::from_str(&value)?);
                } else {
                    shared.remove(&field);
                }
            }
        }
        Ok(shared)
    }

    pub(crate) fn clear_projection_fields_v2(&self, table: Table, id: &str) -> Result<()> {
        if self.has_v2_migration(&crate::SYNC_PROJECTION_MIGRATION)? {
            self.conn
                .prepare_cached("delete from sync_projection_fields_v2 where tbl = ?1 and id = ?2")?
                .execute((table.number(), id))?;
        }
        Ok(())
    }

    fn remember_projection_fields_v2(&self, table: Table, id: &str, before: &Doc, after: &Doc) -> Result<()> {
        if local_write_table(table) || !self.has_v2_migration(&crate::SYNC_CAPTURE_MIGRATION)? {
            return Ok(());
        }
        self.install_v2_migration(&crate::SYNC_PROJECTION_MIGRATION)?;
        let mut remember =
            self.conn.prepare_cached("insert or ignore into sync_projection_fields_v2 values (?1, ?2, ?3, ?4)")?;
        for key in before.keys().chain(after.keys().filter(|key| !before.contains_key(*key))) {
            let old = before.get(key).map(serde_json::to_string).transpose()?;
            if old != after.get(key).map(serde_json::to_string).transpose()? {
                remember.execute((table.number(), id, key, old))?;
            }
        }
        Ok(())
    }

    /// A new row in `table` with these fields. Returns its id.
    pub fn insert(&self, table: Table, fields: Doc) -> Result<String> {
        let id = new_id(table);
        self.insert_new(table, &id, None, fields)?;
        Ok(id)
    }

    /// A new row whose id the caller made with `new_id` beforehand, so rows that point at each other
    /// can be written in one go, and with the creation time it had elsewhere (no later than now). An
    /// import of a workspace export writes its rows so (krnl-api's workspace_import.rs). Unlike
    /// `insert_moved`, the row is new: it moves in from nowhere, and sync sends it on as any new row.
    /// Refused when the id is not one of the table's, or a row with it is or was here.
    pub fn insert_fresh(&self, table: Table, id: &str, created: f64, fields: Doc) -> Result<()> {
        if table_number_of(id) != Some(table.number()) {
            bail!("{id} is not an id of {}", table.name());
        }
        ensure!(created.is_finite() && created >= 0.0, "invalid creation time");
        if self.moved_in_already(id)? || self.read_untracked(table, id)?.is_some() {
            bail!("{} {id} is here already", table.name());
        }
        self.insert_new(table, id, Some(created), fields)
    }

    fn insert_new(&self, table: Table, id: &str, created: Option<f64>, fields: Doc) -> Result<()> {
        self.sync_row_write(table, || {
            fields.keys().try_for_each(|k| own_field(table, k))?;
            let now = self.created();
            let created = created.map_or(now, |c| c.min(now));
            let mut doc = fields;
            doc.retain(|key, _| !key.starts_with('_'));
            clean_fields(&mut doc)?;
            self.conn
                .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, ?3)", table.name()))?
                .execute(rusqlite::params![id, created, serde_json::to_string(&doc)?])?;
            self.log_new_row(table, id, created, &doc)?;
            doc.insert("_creationTime".into(), created_value(created));
            doc.insert("_id".into(), id.into());
            self.note_row_change(table, id, None, Some(&doc), None)?;
            Ok(())
        })
    }

    /// A row that moves into its table from elsewhere on this device, with the id and creation time it
    /// had there: a row krnl-import kept aside in `importedRows` before the core had its table. It is
    /// written and logged as `insert` writes a new row, so sync sends it on like any other. Refused when
    /// the id is not one of the table's, or the row, or any change to it, is here already: a row another
    /// device moved in (and perhaps deleted since) arrives by sync, never twice. Everything is checked
    /// before anything is written.
    pub fn insert_moved(&self, table: Table, id: &str, created: f64, fields: Doc) -> Result<()> {
        if !local_write_table(table) && !self.local_projection.get() && self.sync_capture_device_v2()?.is_some() {
            bail!("a shared kept row needs its verified import origin");
        }
        self.insert_moved_as(table, id, created, fields, None)
    }

    /// Promote a kept row whose provenance was verified by the importer. Captured promotion
    /// contributions use the same fixed baseline operation IDs on every device.
    pub fn insert_moved_with_origin(
        &self,
        table: Table,
        id: &str,
        created: f64,
        fields: Doc,
        origin: ImportOrigin,
    ) -> Result<()> {
        ensure!(created.is_finite() && created >= 0.0, "invalid sync creation time");
        self.insert_moved_as(table, id, created, fields, Some(origin))
    }

    fn insert_moved_as(
        &self,
        table: Table,
        id: &str,
        created: f64,
        fields: Doc,
        origin: Option<ImportOrigin>,
    ) -> Result<()> {
        self.sync_row_write(table, || {
            if table_number_of(id) != Some(table.number()) {
                bail!("{id} is not an id of {}", table.name());
            }
            fields.keys().try_for_each(|k| own_field(table, k))?;
            if self.moved_in_already(id)? || self.read_untracked(table, id)?.is_some() {
                bail!("{} {id} is here already", table.name());
            }
            let mut body = body_of(&fields);
            clean_fields(&mut body)?;
            let text = Value::Object(body.clone()).to_string();
            self.conn
                .prepare_cached(&format!("insert into {} (id, created, doc) values (?1, ?2, ?3)", table.name()))?
                .execute(rusqlite::params![id, created, text])?;
            self.log_new_row(table, id, created, &body)?;
            let doc = row_to_doc(id.to_owned(), created, &text)?;
            self.note_row_change(table, id, None, Some(&doc), origin)?;
            Ok(())
        })
    }

    fn log_new_row(&self, table: Table, id: &str, created: f64, body: &Doc) -> Result<()> {
        if !self.local_projection.get() {
            if !self.records_legacy_ops() {
                if !local_write_table(table) {
                    self.mark_legacy_history_incomplete()?;
                    if table == Table::Workspaces {
                        self.remember_workspace(id)?;
                    }
                    if let Some(workspace) = body.get("workspaceId").and_then(Value::as_str) {
                        self.remember_workspace(workspace)?;
                    }
                }
                return Ok(());
            }
            self.log(&self.tick(), table, id, "_creationTime", Some(&created_value(created)))?;
            for (key, value) in body {
                self.log_change(table, id, key, None, Some(value))?;
            }
        }
        Ok(())
    }

    /// Whether the change log has any change to the row `id`: it is here, or was and was deleted.
    pub fn moved_in_already(&self, id: &str) -> Result<bool> {
        if self.sync_capture_device_v2()?.is_some() {
            if let Some(table) = table_number_of(id).and_then(Table::from_number) {
                let row = TypedRowId::new(table, id.to_owned())?;
                if self.sync_has_origin_v2(&row)? {
                    return self.sync_promotion_blocked(&row);
                }
            }
        }
        if self.may_have_unlogged_rows()? {
            if let Some(table) = table_number_of(id).and_then(Table::from_number).filter(|t| !local_write_table(*t)) {
                if self.read_untracked(table, id)?.is_some() {
                    return Ok(true);
                }
            }
        }
        Ok(self
            .conn
            .prepare_cached(
                "select 1 from legacy_row_history where id = ?1 and merged_change
                 union all select 1 from merge_ops where id = ?1 limit 1",
            )?
            .query_row([id], |_| Ok(()))
            .optional()?
            .is_some())
    }

    /// Change fields of a row: a value sets the field, null removes it. Returns the row after.
    pub fn patch(&self, table: Table, id: &str, fields: Doc) -> Result<Doc> {
        self.write_fields(table, id, fields, false)
    }

    /// Replaces the whole body, keeping explicit nulls and removing omitted fields.
    // TS: hub/server/engine/runtime.ts:607 (replaceDocuments).
    pub fn replace(&self, table: Table, id: &str, fields: Doc) -> Result<Doc> {
        self.write_fields(table, id, fields, true)
    }

    fn write_fields(&self, table: Table, id: &str, fields: Doc, replace: bool) -> Result<Doc> {
        self.sync_row_write(table, || {
            let Some(before) = self.read_untracked(table, id)? else { bail!("{} {id} is gone", table.name()) };
            let capturing =
                !local_write_table(table) && !self.local_projection.get() && self.sync_capture_device_v2()?.is_some();
            // The row as other devices have it, only where this device's own projections differ from it.
            let projected = !local_write_table(table)
                && !self.local_projection.get()
                && self.has_v2_migration(&crate::SYNC_PROJECTION_MIGRATION)?;
            let shared_before = if projected { Some(self.shared_before_v2(table, id, &before)?) } else { None };
            // Fields can hold a whole page, so only the ones that stay are copied from the row.
            let mut after: Doc = before
                .iter()
                .filter(|(key, _)| match replace {
                    true => matches!(key.as_str(), "_id" | "_creationTime"),
                    false => !fields.contains_key(*key),
                })
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            let changed: Vec<String> = fields.keys().cloned().collect();
            for (k, mut v) in fields {
                if k.starts_with('_') {
                    bail!("{k} cannot be changed");
                }
                own_field(table, &k)?;
                check_key(&k)?;
                let value = if v.is_null() && !replace {
                    None
                } else {
                    refuse_nul(&v, false)?;
                    strip_nul(&mut v);
                    Some(v)
                };
                let value = match before.get(&k) {
                    // An equal number may be written another way. The row keeps its own.
                    Some(old) if !capturing && same_json(Some(old), value.as_ref()) => Some(old.clone()),
                    _ => value,
                };
                if let Some(value) = value {
                    after.insert(k, value);
                }
            }
            let shared_after = shared_before.as_ref().map(|shared| {
                let mut shared = if replace { after.clone() } else { shared.clone() };
                for key in &changed {
                    if let Some(value) = after.get(key) {
                        shared.insert(key.clone(), value.clone());
                    } else {
                        shared.remove(key);
                    }
                }
                shared
            });
            let shared_before = shared_before.as_ref().unwrap_or(&before);
            let shared_after = shared_after.as_ref().unwrap_or(&after);
            if after == before
                && shared_after == shared_before
                && (!capturing || serde_json::to_string(&after)? == serde_json::to_string(&before)?)
            {
                return Ok(after);
            }
            let mut update =
                self.conn.prepare_cached(&format!("update {} set doc = ?2 where id = ?1", table.name()))?;
            update.execute(rusqlite::params![id, serde_json::to_string(&Body(&after))?])?;
            if self.local_projection.get() {
                self.remember_projection_fields_v2(table, id, &before, &after)?;
            } else {
                if !self.records_legacy_ops() && !local_write_table(table) && shared_before != shared_after {
                    self.mark_legacy_history_incomplete()?;
                }
                for k in &changed {
                    if !same_json(shared_before.get(k), shared_after.get(k)) {
                        self.log_change(table, id, k, shared_before.get(k), shared_after.get(k))?;
                    }
                }
                if replace {
                    for (key, value) in
                        shared_before.iter().filter(|(k, _)| !k.starts_with('_') && !changed.contains(*k))
                    {
                        self.log_change(table, id, key, Some(value), None)?;
                    }
                    self.clear_projection_fields_v2(table, id)?;
                } else if self.has_v2_migration(&crate::SYNC_PROJECTION_MIGRATION)? {
                    let mut clear = self.conn.prepare_cached(
                        "delete from sync_projection_fields_v2 where tbl = ?1 and id = ?2 and field = ?3",
                    )?;
                    for key in &changed {
                        clear.execute((table.number(), id, key))?;
                    }
                }
            }
            track::note_write(self, table, Some(&before), Some(&after))?;
            self.capture_sync_change(table, id, Some(shared_before), Some(shared_after), None)?;
            self.forget_obsolete_template_proofs(table, &before, Some(&after))?;
            Ok(after)
        })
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
        if !self.records_legacy_ops() {
            if field == "workspaceId" && !local_write_table(table) {
                if let Some(workspace) = after.and_then(Value::as_str) {
                    self.remember_workspace(workspace)?;
                }
            }
            return Ok(());
        }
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
        self.sync_row_write(table, || {
            let Some(before) = self.remove_row(table, id)? else { return Ok(None) };
            if !self.local_projection.get() {
                if self.records_legacy_ops() {
                    self.log(&self.tick(), table, id, TOMBSTONE, Some(&Value::Bool(true)))?;
                } else {
                    self.remember_deleted_row(table, id)?;
                    self.forget_obsolete_template_proofs(table, &before, None)?;
                }
            }
            // remove_row already tracks the before image.
            let shared_before = self.shared_before_v2(table, id, &before)?;
            self.clear_projection_fields_v2(table, id)?;
            self.capture_sync_change(table, id, Some(&shared_before), None, None)?;
            Ok(Some(before))
        })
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
    fn ordinary_edge_writes_track_invalidation_without_entering_either_log() {
        let (_store_dir, store_path) = temp_db("sync-local-edge");
        let store = Store::open_for_test(&store_path, &[2; 32]).unwrap();
        let table = Table::DatabaseRelationEdges;
        let edge = store
            .write(|w| {
                w.insert(
                    table,
                    obj(json!({
                        "workspaceId":"workspace", "sourceId":"source", "propertyId":"relation", "targetId":"target"
                    })),
                )
            })
            .unwrap();
        let row = TypedRowId::new(table, edge.clone()).unwrap();
        store.write(|w| w.enable_sync_capture_v2([3; 32])).unwrap();
        let (_, writes) = store
            .write_tracked(|w| {
                assert!(!w.sync_has_origin_v2(&row)?);
                w.patch(table, &edge, obj(json!({"targetId":"other"})))?;
                let replacement = obj(json!({
                    "workspaceId":"workspace", "sourceId":"source", "propertyId":"relation", "targetId":"last"
                }));
                w.replace(table, &edge, replacement.clone())?;
                assert_eq!(w.delete(table, &edge)?.unwrap()["targetId"], "last");
                let moved = new_id(table);
                w.insert_moved(table, &moved, 1.0, replacement)?;
                assert!(w.get(table, &moved)?.is_some());
                assert!(w.get(table, &edge)?.is_none());
                assert!(w.accepted_operations_v2(&row)?.is_empty());
                assert!(w.sync_outbox_v2(0, 10)?.is_empty());
                Ok(())
            })
            .unwrap();
        assert!(writes.0["ws:workspace"].contains(table.name()));
        assert!(store.ops_since(0, 100).unwrap().0.iter().all(|op| op.table != table.number()));
    }

    #[test]
    fn database_capture_excludes_computed_sets_clears_and_images() {
        let (_store_dir, store_path) = temp_db("sync-computed-capture");
        let store = Store::open_for_test(&store_path, &[2; 32]).unwrap();
        let (database, row) = store
            .write(|w| {
                w.enable_sync_capture_v2([3; 32])?;
                let database = w.insert(
                    Table::Databases,
                    obj(json!({
                        "properties":[
                            {"id":"a","type":"text"}, {"id":"b","type":"text"},
                            {"id":"formula","type":"formula"}, {"id":"rollup","type":"rollup"}
                        ],
                        "storedComputed":["formula"], "computedRelations":["relation"],
                        "computedLeases":[{"id":"lease"}], "timeRefreshAt":100
                    })),
                )?;
                let row = w.insert(
                    Table::DatabaseRows,
                    obj(json!({
                        "databaseId":database, "values":{"a":"original","b":null,"formula":10,"rollup":20},
                        "computedErrors":{"formula":"old error"}
                    })),
                )?;
                Ok((database, row))
            })
            .unwrap();
        store
            .write(|w| {
                w.patch(
                    Table::DatabaseRows,
                    &row,
                    obj(json!({
                        "values":{"a":null,"formula":11,"rollup":21},
                        "computedErrors":{"rollup":"changed error"}
                    })),
                )?;
                w.patch(
                    Table::Databases,
                    &database,
                    obj(json!({
                        "properties":[{"id":"a","type":"text"},{"id":"b","type":"text"}],
                        "storedComputed":null, "computedRelations":null, "computedLeases":null, "timeRefreshAt":null
                    })),
                )?;
                Ok(())
            })
            .unwrap();
        store
            .write(|w| {
                w.replace(
                    Table::DatabaseRows,
                    &row,
                    obj(json!({
                        "databaseId":database, "values":{"a":null,"formula":12}
                    })),
                )?;
                assert_eq!(w.get(Table::DatabaseRows, &row)?.unwrap()["values"]["formula"], 12);
                Ok(())
            })
            .unwrap();
        store
            .read(|r| {
                let transactions = r.sync_outbox_v2(0, 10)?;
                assert_eq!(transactions.len(), 2, "cache-only replace emitted an update");
                let captured = transactions.values().flatten().collect::<Vec<_>>();
                for capture in &captured {
                    for image in capture.before.iter().chain(&capture.after) {
                        for field in
                            ["storedComputed", "computedRelations", "computedLeases", "timeRefreshAt", "computedErrors"]
                        {
                            assert!(!image.contains_key(field));
                        }
                        assert!(image.get("values").and_then(Value::as_object).is_none_or(|values| {
                            !values.contains_key("formula") && !values.contains_key("rollup")
                        }));
                    }
                }
                let edit = captured
                    .iter()
                    .find(|capture| capture.mutation.row.id() == row && capture.before.is_some())
                    .unwrap();
                assert_eq!(
                    edit.mutation.operations.iter().map(|op| op.change.clone()).collect::<Vec<_>>(),
                    vec![
                        Change::Set { field: Field::Cell("a".into()), value: Value::Null },
                        Change::Clear { field: Field::Cell("b".into()) },
                    ]
                );
                assert!(edit.after.as_ref().unwrap()["values"].as_object().unwrap().contains_key("a"));
                assert!(!edit.after.as_ref().unwrap()["values"].as_object().unwrap().contains_key("b"));
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn sync_capture_rolls_back_rows_origins_and_outbox_and_stays_off_by_default() {
        let (_store_dir, store_path) = temp_db("sync-capture-rollback");
        let store = Store::open_with_legacy_ops(&store_path, &[2; 32]).unwrap();
        let legacy = store.write(|w| w.insert(Table::Issues, obj(json!({"title":"standalone"})))).unwrap();
        let legacy_history = store.ops_since(0, 100).unwrap();
        assert!(store.read(|r| r.sync_outbox_v2(0, 10)).unwrap().is_empty());
        store.write(|w| w.enable_sync_capture_v2([3; 32])).unwrap();
        store
            .write(|w| {
                assert!(w.patch(Table::Issues, &legacy, obj(json!({"title":"unseeded"}))).is_err());
                Ok(())
            })
            .unwrap();
        let err: Result<()> = store.write(|w| {
            let id = w.insert(Table::Issues, obj(json!({"title":"aborted"})))?;
            w.patch(Table::Issues, &id, obj(json!({"title":"also aborted"})))?;
            bail!("rollback")
        });
        assert!(err.is_err_and(|err: anyhow::Error| err.to_string() == "rollback"));
        assert_eq!(store.ops_since(0, 100).unwrap(), legacy_history);
        store
            .read(|r| {
                for table in ["sync_origins_v2", "sync_journal_v2", "sync_outbox_v2"] {
                    let count: u32 = r.conn().query_row(&format!("select count(*) from {table}"), [], |r| r.get(0))?;
                    assert_eq!(count, 0, "{table}");
                }
                assert_eq!(r.count(Table::Issues, &[])?, 1);
                assert_eq!(r.get(Table::Issues, &legacy)?.unwrap()["title"], "standalone");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn sync_capture_groups_concurrent_writes_and_retains_their_origins_after_restart() {
        let (_path_dir, path) = temp_db("sync-capture-restart");
        let key = [2; 32];
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        store.write(|w| w.enable_sync_capture_v2([5; 32])).unwrap();
        std::thread::scope(|scope| {
            for label in ["first", "second"] {
                let store = &store;
                scope.spawn(move || {
                    store
                        .write(|w| {
                            let row = w.insert(Table::DatabaseRows, obj(json!({"values":{"one":null,"two":2}})))?;
                            w.patch(Table::DatabaseRows, &row, obj(json!({"values":{"one":null,"three":3}})))?;
                            w.insert(Table::Issues, obj(json!({"title":label})))?;
                            Ok(())
                        })
                        .unwrap()
                });
            }
        });
        drop(store);
        let store = Store::open(&path, &key).unwrap();
        let mut transactions = std::collections::BTreeSet::new();
        let mut after = 0;
        let mut edit = None;
        for _ in 0..2 {
            let page = store.read(|r| r.sync_outbox_v2(after, 1)).unwrap();
            let [(seq, rows)] = page.into_iter().collect::<Vec<_>>().try_into().ok().unwrap();
            assert_eq!(rows.len(), 2);
            after = seq;
            let transaction = rows[0].mutation.transaction;
            assert!(transactions.insert(transaction));
            for row in &rows {
                assert_eq!(row.mutation.transaction, transaction);
                assert_eq!(row.mutation.origin, RowOrigin::Created { device: [5; 32], transaction });
                assert!(row.before.is_none());
            }
            let row = &rows.iter().find(|r| r.mutation.row.table() == Table::DatabaseRows).unwrap();
            let changes: Vec<_> = row.mutation.operations.iter().map(|op| op.change.clone()).collect();
            assert!(changes.contains(&Change::Set { field: Field::Cell("one".into()), value: Value::Null }));
            assert!(changes.contains(&Change::Clear { field: Field::Cell("two".into()) }));
            assert_eq!(row.after.as_ref().unwrap()["values"], json!({"one":null,"three":3}));
            edit = Some((row.mutation.row.clone(), row.mutation.origin.clone()));
        }
        let (row, origin) = edit.unwrap();
        store.write(|w| w.delete(row.table(), row.id())).unwrap();
        let page = store.read(|r| r.sync_outbox_v2(after, 1)).unwrap();
        let capture = &page.values().next().unwrap()[0];
        assert_eq!(capture.mutation.origin, origin);
        assert_eq!(capture.mutation.operations[0].change, Change::Delete);
        assert!(capture.before.is_some() && capture.after.is_none());
    }

    #[test]
    fn sync_capture_kept_promotion_has_stable_ids_and_projection_writes_are_silent() {
        let id = new_id(Table::DatabaseRows);
        let import = ImportOrigin { archive_sha256: [7; 32], importer_plan: 3 };
        let mut keys = Vec::new();
        for device in [[3; 32], [4; 32]] {
            let (_store_dir, store_path) = temp_db("sync-capture-promote");
            let store = Store::open_for_test(&store_path, &[2; 32]).unwrap();
            assert!(store.write(|w| w.enable_sync_capture_v2(device)).is_ok());
            let row = TypedRowId::new(Table::DatabaseRows, id.clone()).unwrap();
            let body = || obj(json!({"values":{"cell":null}}));
            assert!(store.write(|w| w.insert_moved(row.table(), row.id(), 20.0, body())).is_err());
            store.write(|w| w.insert_moved_with_origin(row.table(), row.id(), 20.0, body(), import.clone())).unwrap();
            let legacy = store.ops_since(0, 20).unwrap();
            let (_, writes) = store
                .write_tracked(|w| {
                    w.project_locally(|p| {
                        p.patch(row.table(), row.id(), obj(json!({"calculated":5})))?;
                        Ok(())
                    })
                })
                .unwrap();
            assert!(!writes.is_empty());
            assert_eq!(store.ops_since(0, 20).unwrap(), legacy);
            let outbox = store.read(|r| r.sync_outbox_v2(0, 10)).unwrap();
            assert_eq!(outbox.len(), 1);
            let capture = &outbox.values().next().unwrap()[0];
            assert_eq!(capture.mutation.origin, RowOrigin::Imported(import.clone()));
            assert!(capture.mutation.operations.iter().all(|o| o.kind == WriteKind::Baseline));
            keys.push(
                capture.mutation.operations.iter().map(|op| op.id(&capture.mutation.origin, &row)).collect::<Vec<_>>(),
            );
        }
        assert_eq!(keys[0], keys[1]);
    }

    #[test]
    fn sync_capture_batch_receipt_is_atomic_idempotent_and_restartable() {
        use krnl_core::sync_types::{BatchProvenance, Feature, Place, Scope};
        let (_path_dir, path) = temp_db("sync-capture-receipt");
        let key = [2; 32];
        let (_source_dir, source_path) = temp_db("sync-capture-sender");
        let source = Store::open_with_legacy_ops(&source_path, &key).unwrap();
        source
            .write(|w| {
                w.enable_sync_capture_v2([5; 32])?;
                w.insert(Table::Issues, obj(json!({"title":"accepted"})))?;
                Ok(())
            })
            .unwrap();
        let mut outbox = source.read(|r| r.sync_outbox_v2(0, 1)).unwrap();
        let mut mutation = outbox.first_entry().unwrap().get_mut().pop().unwrap().mutation;
        for operation in &mut mutation.operations {
            operation.hlc.millis += 60_000;
        }
        let incoming_clock = mutation.operations.iter().map(|op| op.hlc).max().unwrap();
        let batch = BatchProvenance {
            scope: Scope {
                workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
                place: Place::Workspace,
                feature: Feature::Issues,
                epoch: 1,
            },
            author: [5; 32],
            sequence: 1,
            batch_hash: [9; 32],
        };
        let target = Store::open_with_legacy_ops(&path, &key).unwrap();
        let mut invalid = mutation.clone();
        invalid.row = TypedRowId::new(Table::Issues, new_id(Table::Issues)).unwrap();
        invalid.operations[0].change = Change::Set { field: Field::Column("_reserved".into()), value: Value::Null };
        let (_, writes) = target
            .write_tracked(|w| {
                assert!(w.apply_batch_v2(&batch, &[mutation.clone(), invalid]).is_err());
                assert!(w.apply_receipt_v2(&batch.batch_hash)?.is_none());
                assert!(w.accepted_operations_v2(&mutation.row)?.is_empty());
                assert!(w.pending_sync_dirty_v2(10)?.is_empty());
                Ok(())
            })
            .unwrap();
        assert!(writes.is_empty());
        let receipt = target.write(|w| w.apply_batch_v2(&batch, std::slice::from_ref(&mutation))).unwrap();
        assert_eq!(receipt.dirty_rows.as_slice(), std::slice::from_ref(&mutation.row));
        drop(target);
        let target = Store::open_with_legacy_ops(&path, &key).unwrap();
        let (retry, writes) =
            target.write_tracked(|w| w.apply_batch_v2(&batch, std::slice::from_ref(&mutation))).unwrap();
        assert_eq!(retry, receipt);
        assert!(writes.is_empty());
        target
            .write(|w| {
                let [(generation, row)] = w.pending_sync_dirty_v2(10)?.try_into().ok().unwrap();
                assert_eq!(row, mutation.row);
                w.mark_sync_dirty([&row])?;
                assert!(!w.acknowledge_sync_dirty_v2(generation)?);
                assert_eq!(w.pending_sync_dirty_v2(10)?.len(), 1);
                w.project_locally(|p| p.patch(Table::Issues, mutation.row.id(), obj(json!({"projection":5}))))?;
                let reseal = BatchProvenance { batch_hash: [8; 32], sequence: 2, ..batch };
                assert!(w.apply_batch_v2(&reseal, std::slice::from_ref(&mutation))?.dirty_rows.is_empty());
                assert_eq!(w.get(Table::Issues, mutation.row.id())?.unwrap()["projection"], 5);
                let contributions: usize =
                    w.conn.query_row("select count(*) from sync_batch_ops_v2", [], |r| r.get(0))?;
                assert_eq!(contributions, mutation.operations.len() * 2);
                assert!(w.sync_outbox_v2(0, 1)?.is_empty());
                Ok(())
            })
            .unwrap();
        target
            .write(|w| {
                w.enable_sync_capture_v2([6; 32])?;
                w.patch(mutation.row.table(), mutation.row.id(), obj(json!({"title": "edited here"})))?;
                let outbox = w.sync_outbox_v2(0, 1)?;
                assert!(outbox.first_key_value().unwrap().1[0].mutation.operations[0].hlc > incoming_clock);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn sync_capture_receipts_retain_edits_that_arrived_before_creation() {
        use krnl_core::sync_types::{BatchProvenance, Feature, Place, Scope};
        use krnl_core::Hlc;

        let (_store_dir, store_path) = temp_db("sync-capture-deferred");
        let store = Store::open_for_test(&store_path, &[2; 32]).unwrap();
        let workspace = TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap();
        let batch = BatchProvenance {
            scope: Scope { workspace, place: Place::Workspace, feature: Feature::Issues, epoch: 1 },
            author: [5; 32],
            sequence: 2,
            batch_hash: [8; 32],
        };
        let create_batch = BatchProvenance { sequence: 1, batch_hash: [7; 32], ..batch.clone() };
        let row = TypedRowId::new(Table::Issues, new_id(Table::Issues)).unwrap();
        let transaction = TransactionId([5; 16]);
        let origin = RowOrigin::Created { device: batch.author, transaction };
        let mutation = |name: &str, value: Value, counter| RowMutation {
            transaction,
            row: row.clone(),
            origin: origin.clone(),
            placement: Placement { before: None, after: Some(batch.scope.clone()) },
            operations: vec![Operation {
                hlc: Hlc { millis: 10, counter, device: 5 },
                kind: WriteKind::User,
                change: Change::Set { field: Field::Column(name.into()), value },
            }],
        };
        let patch = mutation("title", json!("arrived first"), 1);
        let create = mutation("_creationTime", json!(1), 0);
        let receipt = store.write(|w| w.apply_batch_v2(&batch, &[patch])).unwrap();
        assert!(receipt.dirty_rows.is_empty());
        assert!(store.read(|r| r.get(Table::Issues, row.id())).unwrap().is_none());
        assert_eq!(store.read(|r| r.eligible_operations_v2(&row)).unwrap().len(), 1);
        let receipt = store.write(|w| w.apply_batch_v2(&create_batch, &[create])).unwrap();
        assert_eq!(receipt.dirty_rows.as_slice(), std::slice::from_ref(&row));
        assert_eq!(store.read(|r| r.get(Table::Issues, row.id())).unwrap().unwrap()["title"], "arrived first");
    }

    #[test]
    fn sync_capture_caught_tracking_error_rolls_back_the_mutation() {
        let (_store_dir, store_path) = temp_db("sync-capture-tracking");
        let store = Store::open_with_legacy_ops(&store_path, &[2; 32]).unwrap();
        let issue = store.write(|w| w.insert(Table::Issues, obj(json!({"workspaceId": 42})))).unwrap();
        let legacy = store.ops_since(0, 100).unwrap();
        let (_, writes) = store
            .write_tracked(|w| {
                w.enable_sync_capture_v2([3; 32])?;
                assert!(w.insert(Table::IssueActivity, obj(json!({"issueId": issue}))).is_err());
                assert_eq!(w.count(Table::IssueActivity, &[])?, 0);
                assert!(w.sync_outbox_v2(0, 10)?.is_empty());
                Ok(())
            })
            .unwrap();
        assert!(writes.is_empty());
        assert_eq!(store.ops_since(0, 100).unwrap(), legacy);
    }

    #[test]
    fn sync_capture_raw_seed_survives_batch_edit_and_absent_parent_transitions_are_dirty() {
        use krnl_core::sync_types::{BatchProvenance, Feature, Place, Scope};
        use krnl_core::Hlc;

        let (_store_dir, store_path) = temp_db("sync-capture-seed-edit");
        let store = Store::open_for_test(&store_path, &[2; 32]).unwrap();
        let row = TypedRowId::new(Table::Issues, new_id(Table::Issues)).unwrap();
        let mut batch = BatchProvenance {
            scope: Scope {
                workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
                place: Place::Workspace,
                feature: Feature::Issues,
                epoch: 1,
            },
            author: [5; 32],
            sequence: 1,
            batch_hash: [1; 32],
        };
        let transaction = TransactionId([5; 16]);
        let mutation = |row: TypedRowId, origin: RowOrigin, operation: Operation| RowMutation {
            transaction,
            row,
            origin,
            placement: Placement { before: None, after: None },
            operations: vec![operation],
        };
        let set = |key: &str, value| Change::Set { field: Field::Column(key.into()), value };
        let origin = RowOrigin::LegacyBaseline { manifest: [4; 32] };
        let seed = mutation(
            row.clone(),
            origin.clone(),
            Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: set("_creationTime", json!(1)),
            },
        );
        let user =
            |millis, change| Operation { hlc: Hlc { millis, counter: 0, device: 5 }, kind: WriteKind::User, change };
        let edit = mutation(row.clone(), origin, user(2, set("title", json!("edited"))));
        store
            .write(|w| {
                w.seed_v2(&seed)?;
                w.apply_batch_v2(&batch, &[edit])?;
                assert_eq!(w.get(row.table(), row.id())?.unwrap()["title"], "edited");
                Ok(())
            })
            .unwrap();

        let parent = TypedRowId::new(Table::Issues, new_id(Table::Issues)).unwrap();
        let origin = RowOrigin::Created { device: batch.author, transaction };
        let delete = mutation(parent.clone(), origin.clone(), user(4, Change::Delete));
        let create = mutation(parent.clone(), origin, user(3, set("_creationTime", json!(3))));
        batch.sequence = 2;
        batch.batch_hash = [2; 32];
        store
            .write(|w| {
                assert!(w.apply_batch_v2(&batch, &[delete])?.dirty_rows.is_empty());
                assert!(w.get(parent.table(), parent.id())?.is_none());
                Ok(())
            })
            .unwrap();
        batch.sequence = 3;
        batch.batch_hash = [3; 32];
        store
            .write(|w| {
                assert_eq!(w.apply_batch_v2(&batch, &[create])?.dirty_rows, vec![parent.clone()]);
                assert!(w.get(parent.table(), parent.id())?.is_none());
                assert!(w.pending_sync_dirty_v2(10)?.iter().any(|(_, row)| row == &parent));
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn sync_capture_replace_does_not_log_projected_fields() {
        let (_store_dir, store_path) = temp_db("sync-capture-projection-replace");
        let store = Store::open_for_test(&store_path, &[2; 32]).unwrap();
        let id = store
            .write(|w| {
                w.enable_sync_capture_v2([3; 32])?;
                w.insert(Table::Issues, obj(json!({"title":"shared", "description":"original"})))
            })
            .unwrap();
        let before = store.ops_since(0, 100).unwrap();
        store
            .write(|w| {
                w.project_locally(|p| {
                    p.patch(
                        Table::Issues,
                        &id,
                        obj(json!({
                            "projection": 5, "description": "local"
                        })),
                    )
                })
            })
            .unwrap();
        store
            .write(|w| {
                w.replace(
                    Table::Issues,
                    &id,
                    obj(json!({
                        "title": "edited", "description": "original"
                    })),
                )
            })
            .unwrap();
        let after = store.ops_since(0, 100).unwrap();
        assert_eq!(after.0[before.0.len()..].iter().map(|op| op.field.as_str()).collect::<Vec<_>>(), ["title"]);
        let outbox = store.read(|r| r.sync_outbox_v2(0, 10)).unwrap();
        let edit = &outbox.last_key_value().unwrap().1[0];
        assert_eq!(edit.before.as_ref().unwrap()["description"], "original");
        assert!(!edit.before.as_ref().unwrap().contains_key("projection"));
        assert_eq!(edit.mutation.operations.len(), 1);
    }

    #[test]
    fn insert_get_patch_and_walk() {
        let (_store_dir, store_path) = temp_db("docs");
        let store = Store::open_for_test(&store_path, &[2u8; 32]).unwrap();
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
        let (_path_dir, path) = temp_db("restart");
        let id = {
            let store = Store::open(&path, &[3u8; 32]).unwrap();
            store.write(|w| w.insert(Table::Users, obj(json!({"name": "Rohan", "email": "r@example.com"})))).unwrap()
        };
        let store = Store::open(&path, &[3u8; 32]).unwrap();
        let found = store.read(|r| r.first(Table::Users, &[("email", json!("r@example.com"))])).unwrap().unwrap();
        assert_eq!(found["_id"], id.as_str());
    }

    #[test]
    fn a_legacy_float_does_not_clock_a_field_or_cell_again() {
        let (_store_dir, store_path) = temp_db("number-equality");
        let store = Store::open_for_test(&store_path, &[3u8; 32]).unwrap();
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
    fn channel_with_a_damaged_row(name: &str) -> (crate::test_support::TempDir, Store) {
        let (dir, store_path) = temp_db(name);
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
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
        (dir, store)
    }

    fn edited(store: &Store) -> u64 {
        store.read(|r| r.count(Table::Messages, &[("body", json!("edited"))])).unwrap()
    }

    /// A write that walks past a row it cannot load fails, and nothing it changed is kept, before
    /// the walk or after it, although the write itself returned Ok. Before KOB-411 the walk ended
    /// there quietly and the write committed the first batch's edits.
    #[test]
    fn a_write_that_walks_past_a_damaged_row_fails_and_changes_nothing() {
        let (_dir, store) = channel_with_a_damaged_row("damaged-write");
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
        let (_dir, store) = channel_with_a_damaged_row("damaged-read");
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
        let (_store_dir, store_path) = temp_db("damaged-note");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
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
        let (_store_dir, store_path) = temp_db("docs-scan-plan");
        let store = Store::open_for_test(&store_path, &[8u8; 32]).unwrap();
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

    #[test]
    fn creation_ordered_expression_index_list_covers_the_schema() {
        let (_store_dir, store_path) = temp_db("ordered-expression-coverage");
        let store = Store::open_for_test(&store_path, &[8u8; 32]).unwrap();
        store
            .read(|r| {
                // PRAGMA reports a null column name for an expression. Index key order
                // distinguishes these indexes from ones that need another equality filter.
                let mut indexes = r.conn().prepare(
                    "select tbl_name, name, sql from sqlite_schema as s where type = 'index'
                     and (select group_concat(coalesce(name, '<expr>'), ',')
                            from (select name from pragma_index_info(s.name) order by seqno)) = '<expr>,created,id'",
                )?;
                let mut indexes = indexes.query([])?;
                let mut checked = 0;
                while let Some(row) = indexes.next()? {
                    let table: String = row.get(0)?;
                    let index: String = row.get(1)?;
                    let sql: String = row.get(2)?;
                    let (_, path) =
                        sql.split_once("'$.").unwrap_or_else(|| panic!("unrecognized expression in {index}"));
                    let (field, _) = path.split_once('\'').unwrap();
                    let table = Table::ALL.iter().copied().find(|t| t.name() == table).unwrap();
                    assert!(ordered_expression(table, &[(field.into(), json!("key"))]), "missing {index} ({field})");
                    checked += 1;
                }
                assert!(checked > 0, "no ordered expression indexes found");
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn scans_seek_expression_indexes_in_creation_order() {
        let (_store_dir, store_path) = temp_db("ordered-expression-scans");
        let store = Store::open_for_test(&store_path, &[8u8; 32]).unwrap();
        for (table, field, index) in [
            (Table::Issues, "projectId", "issues_by_project"),
            (Table::Members, "workspaceId", "members_by_workspace"),
            (Table::Members, "userId", "members_by_user"),
            (Table::Projects, "workspaceId", "projects_by_workspace"),
            (Table::Channels, "workspaceId", "channels_by_workspace"),
            (Table::Folders, "workspaceId", "folders_by_workspace"),
            (Table::IssueViews, "projectId", "issueViews_by_project"),
            (Table::Notifications, "recipientId", "notifications_by_recipient"),
        ] {
            let plan = scan_plan(&store, table, &[(field, json!("key"))]);
            assert!(plan.starts_with(&format!("SEARCH {} USING INDEX {index} (", table.name())), "{plan}");
            assert!(plan.contains("(created,id)>(?,?)"), "{plan}");
            assert!(!plan.contains("TEMP B-TREE"), "{plan}");
        }
        let plan = scan_plan(&store, Table::Messages, &[("channelId", json!("channel")), ("parentId", Value::Null)]);
        assert!(plan.starts_with("SEARCH messages USING INDEX messages_by_channel ("), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
        // All of a channel, its threads too.
        let plan = scan_plan(&store, Table::Messages, &[("channelId", json!("channel"))]);
        assert!(plan.starts_with("SEARCH messages USING INDEX messages_by_channelId ("), "{plan}");
        assert!(plan.contains("(created,id)>(?,?)"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    }

    #[test]
    fn an_issue_scan_by_project_and_status_streams_in_creation_order() {
        let (_store_dir, store_path) = temp_db("ordered-issue-status-scan");
        let store = Store::open_for_test(&store_path, &[8u8; 32]).unwrap();
        let plan = scan_plan(&store, Table::Issues, &[("projectId", json!("project")), ("status", json!("todo"))]);
        assert!(plan.starts_with("SEARCH issues USING INDEX issues_by_project ("), "{plan}");
        assert!(plan.contains("(created,id)>(?,?)"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
    }

    // TS: hub/server/engine/sql.ts:174 and runtime.ts:781 distinguish JSON kinds and absent from explicit null.
    #[test]
    fn scans_first_and_count_use_typed_equality_across_batches_and_cursors() {
        let (_store_dir, store_path) = temp_db("docs-scan-typed");
        let store = Store::open_for_test(&store_path, &[9u8; 32]).unwrap();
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
            for (probe, stored) in [(json!([1.0]), json!([1])), (json!({"a":1.0}), json!({"a":1}))] {
                let eq = [(field, probe)];
                store
                    .read(|r| {
                        assert_eq!(r.count(Table::BoardMedia, &eq)?, (BATCH + 2) as u64);
                        assert_eq!(r.first(Table::BoardMedia, &eq)?.unwrap()[field], stored);
                        Ok(())
                    })
                    .unwrap();
            }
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

    /// Today's backend drops U+0000 from every string as it stores a row (runtime.ts:98,
    /// storedJson): at the top, nested and inside lists, whatever wrote it. Keys containing NUL are refused.
    // TS: hub/server/engine/nulCharacter.test.ts:10
    #[test]
    fn text_is_stored_without_u0000_by_insert_patch_and_a_moved_row() {
        let (_store_dir, store_path) = temp_db("docs-nul");
        let store = Store::open_for_test(&store_path, &[5u8; 32]).unwrap();
        let with = json!({"body": "a\u{0}b", "meta": {"note": "\u{0}x\u{0}", "n": 1}, "tags": ["p\u{0}q", 2, null]});
        let without = json!({"body": "ab", "meta": {"note": "x", "n": 1}, "tags": ["pq", 2, null]});
        let id = store.write(|w| w.insert(Table::Messages, obj(with.clone()))).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&stored(&store, Table::Messages, &id)).unwrap(), without);
        let got = store.read(|r| r.get(Table::Messages, &id)).unwrap().unwrap();
        assert_eq!(got.get("body"), Some(&json!("ab")));
        // Sync sends what is stored.
        assert_eq!(logged(&store, &id, "body"), [Some("\"ab\"".to_owned())]);
        assert_eq!(logged(&store, &id, "tags"), [Some("[\"pq\",2,null]".to_owned())]);

        // A patch strips the new values and leaves other fields alone.
        store
            .write(|w| w.patch(Table::Messages, &id, obj(json!({"body": "c\u{0}", "meta": {"deep": ["\u{0}"]}}))))
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&stored(&store, Table::Messages, &id)).unwrap(),
            json!({"body": "c", "meta": {"deep": [""]}, "tags": ["pq", 2, null]})
        );
        // A patch that only writes what stripping makes of the row as it is changes nothing.
        let before = logged(&store, &id, "body").len();
        store.write(|w| w.patch(Table::Messages, &id, obj(json!({"body": "c\u{0}\u{0}"})))).unwrap();
        assert_eq!(logged(&store, &id, "body").len(), before);

        // A row moved in from importedRows, with its own id.
        let moved = new_id(Table::Messages);
        store.write(|w| w.insert_moved(Table::Messages, &moved, 5.0, obj(with.clone()))).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&stored(&store, Table::Messages, &moved)).unwrap(), without);
    }

    #[test]
    fn replace_keeps_explicit_null_and_skips_equivalent_cleaned_numbers() {
        let (_store_dir, store_path) = temp_db("replace-cleaned");
        let store = Store::open_for_test(&store_path, &[5u8; 32]).unwrap();
        let table = Table::DatabaseRows;
        let id = store.write(|w| w.insert(table, obj(json!({"values":{"cell":[1, "ab"]},"title":"old"})))).unwrap();
        let before = store.ops_since(0, 100).unwrap();
        let fields = obj(json!({"values":{"cell":[1.0, "a\u{0}b"]},"archivedAt":null}));
        store.write(|w| w.replace(table, &id, fields.clone())).unwrap();
        let after = store.ops_since(0, 100).unwrap();
        let changes: Vec<_> = after.0[before.0.len()..].iter().map(|op| (op.field.as_str(), &op.value)).collect();
        assert_eq!(changes, [("archivedAt", &Some(Value::Null)), ("title", &None)]);
        let stored = stored(&store, table, &id);
        assert_eq!(stored, r#"{"archivedAt":null,"values":{"cell":[1,"ab"]}}"#);
        store.write(|w| w.replace(table, &id, fields)).unwrap();
        assert_eq!(store.ops_since(0, 100).unwrap(), after);
    }

    /// A row with no U+0000 is stored byte for byte as before, and nothing in it is rewritten.
    #[test]
    fn text_without_u0000_is_stored_as_it_came() {
        let (_store_dir, store_path) = temp_db("docs-no-nul");
        let store = Store::open_for_test(&store_path, &[6u8; 32]).unwrap();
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
        let (_store_dir, store_path) = temp_db("docs-nul-sync");
        let store = Store::open_for_test(&store_path, &[7u8; 32]).unwrap();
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

    // TS: hub/server/engine/sql.ts:174 compare casts raw query values to JSONB.
    #[test]
    fn scans_first_and_count_refuse_raw_nul_query_values() {
        let (_store_dir, store_path) = temp_db("scan-nul-query");
        let store = Store::open_for_test(&store_path, &[27u8; 32]).unwrap();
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
    fn nul_keys_refuse_local_mutations_and_are_dropped_from_received_values() {
        let (_store_dir, store_path) = temp_db("docs-key-refusal");
        let store = Store::open_for_test(&store_path, &[13u8; 32]).unwrap();
        let id = store.write(|w| w.insert(Table::Messages, obj(json!({"body":"before"})))).unwrap();
        let before = stored(&store, Table::Messages, &id);
        let log = store.ops_since(0, 10000).unwrap();
        for invalid in [json!({"k\u{0}ey":"x"}), json!({"meta":[{"deep":{"k\u{0}ey":"x"}}]})] {
            for kind in 0..3 {
                let moved = new_id(Table::Messages);
                assert!(store
                    .write(|w| {
                        w.patch(Table::Messages, &id, obj(json!({"body":"staged"})))?;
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
        let mut expected_log = log.0;
        for (counter, (table, field, value, expected)) in [
            (Table::Messages, "bad\u{0}field", json!("x"), None),
            (Table::Messages, "meta", json!([{"bad\u{0}key": "x", "good": "y"}]), Some(json!([{"good": "y"}]))),
            (Table::DatabaseRows, "values", json!({"bad\u{0}cell": "x", "good": "y"}), Some(json!({"good": "y"}))),
            (Table::DatabaseRows, "values.bad\u{0}cell", json!("x"), None),
            (
                Table::DatabaseRows,
                "values.cell",
                json!({"bad\u{0}key": "x", "good": "y"}),
                Some(json!({"cell": {"good": "y"}})),
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let op = crate::Op {
                hlc: krnl_core::Hlc { millis: 2, counter: counter as u32, device: 23 }.encode(),
                table: table.number(),
                id: new_id(table),
                field: field.into(),
                value: Some(value),
            };
            assert_eq!(store.write(|w| w.apply(std::slice::from_ref(&op))).unwrap(), usize::from(expected.is_some()));
            assert_eq!(stored(&store, Table::Messages, &id), before);
            let row = store.read(|r| r.get(table, &op.id)).unwrap();
            if let Some(expected) = expected {
                let field = field.split_once('.').map_or(field, |(field, _)| field);
                assert_eq!(row.unwrap()[field], expected);
                expected_log.push(op);
            } else {
                assert!(row.is_none());
            }
            assert_eq!(store.ops_since(0, 10000).unwrap().0, expected_log);
        }
    }
}
