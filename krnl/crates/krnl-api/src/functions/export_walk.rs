//! The bounded depth-first export walk. TS: hub/convex/lib/exportWalk.ts.
use std::collections::VecDeque;

use super::export_map::{self, Hop};
use super::{database_shared::stringify, js::js_number, str_of};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::{params_from_iter, types::Value as Sql};
use krnl_store::{kept_field, Cursor, Doc, Index, Order, Read};
use serde_json::{json, Value};

pub(crate) const READ_BUDGET: usize = 1500;
pub(crate) const PAGE_ROWS: usize = 200;
pub(crate) const PAGE_BYTES: usize = 800_000;
/// Rows a scan reads at a time from the index and from the kept rows: the store's own batch.
const BATCH: usize = 64;
pub(crate) type Pos = (Value, f64, String);
pub(crate) type Positions = Vec<Pos>;

pub(crate) fn chars(v: &impl serde::Serialize) -> AppResult<usize> {
    Ok(stringify(&serde_json::to_value(v)?, false).encode_utf16().count())
}
fn invalid() -> AppError {
    AppError::app("bad_request", "That export cursor is not valid here")
}
// TS: hub/convex/lib/exportWalk.ts:168 encodeCursor, 172 decodeCursor.
pub(crate) fn encode(scope: &str, pos: &Positions) -> String {
    format!("{{\"v\":1,\"scope\":{},\"pos\":{}}}", json!(scope), stringify(&json!(pos), false))
}

pub(crate) fn decode(cursor: Option<&str>, scope: &str) -> AppResult<Option<Positions>> {
    let Some(cursor) = cursor.filter(|s| !s.is_empty()) else { return Ok(None) };
    if cursor.encode_utf16().count() > 8000 {
        return Err(invalid());
    }
    let parsed: Value = serde_json::from_str(cursor).map_err(|_| invalid())?;
    if parsed.is_null() {
        return Err(AppError::Internal(anyhow::anyhow!("Cannot read properties of null (reading v)")));
    }
    if parsed.get("v").and_then(Value::as_f64) != Some(1.0)
        || parsed.get("scope").and_then(Value::as_str) != Some(scope)
    {
        return Err(invalid());
    }
    let a =
        parsed.get("pos").and_then(Value::as_array).filter(|a| !a.is_empty() && a.len() <= 8).ok_or_else(invalid)?;
    a.iter()
        .map(|p| {
            let p = p.as_array().filter(|p| p.len() == 3).ok_or_else(invalid)?;
            if !(p[0].is_null() || p[0].is_string() || p[0].is_number() || p[0].is_boolean()) {
                return Err(invalid());
            }
            let t = p[1].as_f64().filter(|t| t.is_finite()).ok_or_else(invalid)?;
            let id = p[2].as_str().filter(|s| s.encode_utf16().count() < 100).ok_or_else(invalid)?;
            Ok((p[0].clone(), t, id.to_owned()))
        })
        .collect::<AppResult<_>>()
        .map(Some)
}
fn created(row: &Doc) -> f64 {
    row.get("_creationTime").and_then(Value::as_f64).unwrap_or_default()
}
// TS: hub/convex/lib/exportWalk.ts:107 posOf.
fn pos_of(hop: &Hop, row: &Doc) -> Pos {
    let t = created(row);
    (
        hop.extra.map(|f| row.get(f).cloned().unwrap_or(Value::Null)).unwrap_or_else(|| js_number(t)),
        t,
        str_of(row, "_id").to_owned(),
    )
}
/// TS `same`: `(a ?? null) === (b ?? null)`. A position's value is null, a string, a number or a boolean.
fn same(a: Option<&Value>, b: &Value) -> bool {
    match (a.unwrap_or(&Value::Null), b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (a, b) => a == b,
    }
}
/// The rows a scan from `from` leaves out (TS exportWalk.ts:122-125): among the rows whose field holds the
/// position's value, those at or before it, or only before it when `inclusive`.
fn skipped(hop: &Hop, row: &Doc, (f, t, id): &Pos, inclusive: bool) -> bool {
    if !same(row.get(hop.extra.unwrap_or("_creationTime")), f) {
        return false;
    }
    let (created, row_id) = (created(row), str_of(row, "_id"));
    created < *t || (created == *t && if inclusive { row_id < id.as_str() } else { row_id <= id.as_str() })
}
/// A value's place in the store's order, kind then value, as krnl-store keys a bound: null is an absent field.
fn key_of(v: &Value) -> [Sql; 2] {
    match v {
        Value::Null => [Sql::Integer(0), Sql::Integer(0)],
        Value::Number(n) => [Sql::Integer(2), Sql::Real(n.as_f64().unwrap_or_default())],
        Value::Bool(b) => [Sql::Integer(3), Sql::Integer(i64::from(*b))],
        Value::String(s) => [Sql::Integer(4), Sql::Text(s.clone())],
        Value::Array(_) => [Sql::Integer(5), Sql::Text(v.to_string())],
        Value::Object(_) => [Sql::Integer(6), Sql::Text(v.to_string())],
    }
}
fn sql_value(v: &Value) -> Sql {
    match v {
        Value::Null => Sql::Null,
        Value::String(s) => Sql::Text(s.clone()),
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => Sql::Real(n.as_f64().unwrap_or_default()),
        _ => Sql::Text(v.to_string()),
    }
}
/// The kind and the value of a kept row's field, as the store's key columns order them.
fn sort_expr(field: &str) -> [String; 2] {
    let v = kept_field(field);
    let t = format!("case when json_valid(doc) then case json_type(doc, '$.{field}') when 'null' then 1 when 'integer' then 2 when 'real' then 2 when 'true' then 3 when 'false' then 3 when 'text' then 4 when 'array' then 5 when 'object' then 6 else 0 end else 0 end");
    [t, format!("coalesce({v}, 0)")]
}
/// The next rows the importer kept under `parent` after `after`, with the sort keys to resume from. They
/// are read by the indexed parent field, under the workspace the importer put them in, in the hop's index
/// order; their original creation time and id, never rowid, are the export position. A row with a live
/// copy is read live, as the copy may have moved from the kept row's old home. No move-in is done here.
fn kept_batch(
    r: &Read,
    hop: &Hop,
    parent: &Doc,
    from: Option<&Pos>,
    after: Option<&[Sql]>,
) -> AppResult<Vec<(Doc, Vec<Sql>)>> {
    let workspace = if hop.eq.iter().any(|&(field, source)| field == "workspaceId" && source == "_id") {
        str_of(parent, "_id")
    } else {
        str_of(parent, "workspaceId")
    };
    if workspace.is_empty() {
        return Ok(Vec::new());
    }
    let mut columns: Vec<String> = hop.extra.map(sort_expr).into_iter().flatten().collect();
    columns.extend(["created".to_owned(), "id".to_owned()]);
    let (keys, sort) = (columns.len(), columns.join(", "));
    let mut sql = format!("select id, created, doc, {sort} from importedRows where tbl = ? and workspaceId = ?");
    let mut values = vec![Sql::Text(hop.table.to_owned()), Sql::Text(workspace.to_owned())];
    for &(field, source) in &hop.eq {
        sql.push_str(&format!(" and {} = ?", kept_field(field)));
        values.push(sql_value(parent.get(source).unwrap_or(&Value::Null)));
    }
    // TS `range.gte(hop.extra ?? '_creationTime', from[0] ?? undefined)`; a creation time is a number.
    if let Some((f, ..)) = from {
        match hop.extra {
            Some(extra) => sql.push_str(&format!(" and ({}) >= (?, ?)", sort_expr(extra).join(", "))),
            None => sql.push_str(" and (2, created) >= (?, ?)"),
        }
        values.extend(key_of(f));
    }
    if let Some(keys) = after {
        sql.push_str(&format!(" and ({sort}) > ({})", vec!["?"; keys.len()].join(", ")));
        values.extend(keys.iter().cloned());
    }
    if export_map::native(hop.table).is_some() {
        sql.push_str(&format!(" and not exists(select 1 from {} live where live.id = importedRows.id)", hop.table));
    }
    sql.push_str(&format!(" order by {sort} limit {BATCH}"));
    let mut stmt = r.conn().prepare_cached(&sql).map_err(anyhow::Error::from)?;
    let rows = stmt
        .query_map(params_from_iter(values), |row| {
            let at = (0..keys).map(|i| row.get::<_, Sql>(3 + i)).collect::<krnl_store::rusqlite::Result<Vec<_>>>()?;
            Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?, row.get::<_, String>(2)?, at))
        })
        .map_err(anyhow::Error::from)?
        .collect::<krnl_store::rusqlite::Result<Vec<_>>>()
        .map_err(anyhow::Error::from)?;
    rows.into_iter()
        .map(|(id, t, body, at)| {
            let mut doc: Doc = serde_json::from_str(&body)?;
            doc.insert("_id".into(), json!(id));
            doc.insert("_creationTime".into(), js_number(t));
            Ok((doc, at))
        })
        .collect()
}
/// The rows under one parent, in index order from `from` (TS exportWalk.ts:114 scan): the live rows along
/// the hop's index and the rows the importer kept of its table, each read a batch at a time and merged by
/// their place in the index.
struct Scan {
    index: Option<&'static Index>,
    live: VecDeque<Doc>,
    live_after: Option<Cursor>,
    live_done: bool,
    kept: VecDeque<Doc>,
    kept_after: Option<Vec<Sql>>,
    kept_done: bool,
}
impl Scan {
    fn new(hop: &Hop, from: Option<&Pos>) -> AppResult<Scan> {
        let index = export_map::native(hop.table).map(|table| Index::get(table, hop.index)).transpose()?;
        let mut scan = Scan {
            index,
            live: VecDeque::new(),
            live_after: None,
            live_done: index.is_none(),
            kept: VecDeque::new(),
            kept_after: None,
            kept_done: false,
        };
        // An index ends in the creation time, which a range here cannot name: a scan with no free field starts
        // from just before the first row created at `from[0]`, from the first row when it is null, and finds
        // nothing when no creation time reaches it.
        if let (Some(index), None, Some((f, ..))) = (index, hop.extra, from) {
            match f {
                Value::Null => {}
                Value::Number(_) => {
                    let at = Doc::from_iter([("_creationTime".to_owned(), f.clone()), ("_id".to_owned(), json!(""))]);
                    scan.live_after = Some(index.cursor(&at));
                }
                _ => scan.live_done = true,
            }
        }
        Ok(scan)
    }
    fn next(
        &mut self,
        r: &Read,
        hop: &Hop,
        parent: &Doc,
        from: Option<&Pos>,
        inclusive: bool,
    ) -> AppResult<Option<Doc>> {
        loop {
            if let (true, false, Some(index)) = (self.live.is_empty(), self.live_done, self.index) {
                let mut range = index.all();
                for &(field, source) in &hop.eq {
                    range = range.eq(field, parent.get(source).cloned().unwrap_or(Value::Null));
                }
                if let (Some(extra), Some((f, ..))) = (hop.extra, from) {
                    range = range.gte(extra, f.clone());
                }
                let rows = crate::access::take(r.walk(&range, Order::Asc, self.live_after.as_ref())?, BATCH, |_| true);
                self.live_done = rows.len() < BATCH;
                if let Some(last) = rows.last() {
                    self.live_after = Some(index.cursor(last));
                }
                self.live.extend(rows);
            }
            if self.kept.is_empty() && !self.kept_done {
                let rows = kept_batch(r, hop, parent, from, self.kept_after.as_deref())?;
                self.kept_done = rows.len() < BATCH;
                if let Some((_, at)) = rows.last() {
                    self.kept_after = Some(at.clone());
                }
                self.kept.extend(rows.into_iter().map(|(doc, _)| doc));
            }
            let kept_first = match (self.live.front(), self.kept.front(), self.index) {
                (Some(live), Some(kept), Some(index)) => index.is_past(live, &index.cursor(kept), Order::Asc),
                (live, _, _) => live.is_none(),
            };
            let Some(row) = (if kept_first { self.kept.pop_front() } else { self.live.pop_front() }) else {
                return Ok(None);
            };
            if !from.is_some_and(|p| skipped(hop, &row, p, inclusive)) {
                return Ok(Some(row));
            }
        }
    }
}
#[derive(Clone)]
pub(crate) struct Step {
    pub depth: usize,
    pub row: Doc,
    pub pos: Positions,
    pub leaf: bool,
}
struct Frame {
    parent: Doc,
    path: Positions,
    resume: Option<Positions>,
    from: Option<Pos>,
    first: bool,
    scan: Scan,
}
struct Walk {
    hops: Vec<Hop>,
    stack: Vec<Frame>,
    pending: Option<(Step, bool)>,
}
impl Walk {
    fn next(&mut self, r: &Read, enter: &mut impl FnMut(usize, &Doc) -> AppResult<bool>) -> AppResult<Option<Step>> {
        if let Some((step, resumed)) = self.pending.take() {
            if !step.leaf {
                let hop = &self.hops[step.depth];
                let below = if hop.membership {
                    r.get(Table::Workspaces, str_of(&step.row, "workspaceId"))?
                } else {
                    Some(step.row.clone())
                };
                if let Some(below) = below {
                    if enter(step.depth, &step.row)? {
                        let resume = if resumed { self.stack.last().and_then(|f| f.resume.clone()) } else { None };
                        let from = resume.as_ref().and_then(|p| p.get(step.depth + 1)).cloned();
                        let scan = Scan::new(&self.hops[step.depth + 1], from.as_ref())?;
                        self.stack.push(Frame { parent: below, path: step.pos, resume, from, first: true, scan });
                    }
                }
            }
        }
        while let Some(frame) = self.stack.last_mut() {
            let depth = frame.path.len();
            let leaf = depth + 1 == self.hops.len();
            // Parents are read from their position on, leaves after it.
            let row = frame.scan.next(r, &self.hops[depth], &frame.parent, frame.from.as_ref(), !leaf)?;
            let Some(row) = row else {
                self.stack.pop();
                continue;
            };
            let resumed = frame.first && frame.from.as_ref().is_some_and(|p| p.2 == str_of(&row, "_id"));
            frame.first = false;
            let pos = pos_of(&self.hops[depth], &row);
            let mut path = frame.path.clone();
            path.push(pos);
            let step = Step { depth, row, pos: path, leaf };
            self.pending = Some((step.clone(), resumed));
            return Ok(Some(step));
        }
        Ok(None)
    }
}
pub(crate) struct Page {
    pub rows: Vec<(Step, Doc)>,
    pub cursor: Option<Positions>,
}
// TS: hub/convex/lib/exportWalk.ts:214 pageOf. The extra visible row is checked but does not enter the page.
pub(crate) fn page_of(
    r: &Read,
    hops: Vec<Hop>,
    root: Doc,
    resume: Option<Positions>,
    mut enter: impl FnMut(usize, &Doc) -> AppResult<bool>,
    mut take: impl FnMut(&Step) -> AppResult<Option<(Doc, usize)>>,
) -> AppResult<Page> {
    let from = resume.as_ref().and_then(|p| p.first()).cloned();
    let scan = Scan::new(&hops[0], from.as_ref())?;
    let mut walk = Walk {
        hops,
        stack: vec![Frame { parent: root, path: vec![], resume, from, first: true, scan }],
        pending: None,
    };
    let mut rows = Vec::new();
    let mut chars = 0;
    let mut last = None;
    let mut read = 0;
    while let Some(step) = walk.next(r, &mut enter)? {
        let before = last;
        last = Some(step.pos.clone());
        read += 1;
        if read > READ_BUDGET {
            return Ok(Page {
                cursor: if rows.len() == PAGE_ROWS {
                    rows.last().map(|(s, _): &(Step, Doc)| s.pos.clone())
                } else {
                    before
                },
                rows,
            });
        }
        if !step.leaf {
            continue;
        }
        let Some((value, n)) = take(&step)? else { continue };
        if !rows.is_empty() && chars + n > PAGE_BYTES {
            return Ok(Page { rows, cursor: before });
        }
        chars += n;
        if rows.len() == PAGE_ROWS {
            return Ok(Page { cursor: rows.last().map(|(s, _): &(Step, Doc)| s.pos.clone()), rows });
        }
        rows.push((step, value));
    }
    Ok(Page { rows, cursor: None })
}
