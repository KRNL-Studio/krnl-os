//! The bounded depth-first export walk. TS: hub/convex/lib/exportWalk.ts.
use super::export_map::{self, Hop};
use super::{js::js_number, str_of};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::rusqlite::{params_from_iter, types::Value as Sql, OptionalExtension};
use krnl_store::{kept_field, Doc, Index, Order, Read};
use serde_json::{json, Value};

pub(crate) const READ_BUDGET: usize = 1500;
pub(crate) const PAGE_ROWS: usize = 200;
pub(crate) const PAGE_BYTES: usize = 800_000;
pub(crate) type Pos = (Value, f64, String);
pub(crate) type Positions = Vec<Pos>;

pub(crate) fn chars(v: &impl serde::Serialize) -> AppResult<usize> {
    Ok(json_text(&serde_json::to_value(v)?).encode_utf16().count())
}
fn invalid() -> AppError {
    AppError::app("bad_request", "That export cursor is not valid here")
}
// TS: hub/convex/lib/exportWalk.ts:176 encodeCursor, 180 decodeCursor.
fn json_text(v: &Value) -> String {
    match v {
        Value::Number(n) => n.as_f64().map(super::database_shared::number_text).unwrap_or_else(|| n.to_string()),
        Value::Array(a) => format!("[{}]", a.iter().map(json_text).collect::<Vec<_>>().join(",")),
        Value::Object(o) => format!(
            "{{{}}}",
            o.iter().map(|(k, v)| format!("{}:{}", json!(k), json_text(v))).collect::<Vec<_>>().join(",")
        ),
        _ => v.to_string(),
    }
}
pub(crate) fn encode(scope: &str, pos: &Positions) -> String {
    format!("{{\"v\":1,\"scope\":{},\"pos\":{}}}", json!(scope), json_text(&json!(pos)))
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
pub(crate) fn pos_of(hop: &Hop, row: &Doc) -> AppResult<Pos> {
    let t = row
        .get("_creationTime")
        .and_then(Value::as_f64)
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("Export row has no creation time")))?;
    Ok((
        hop.extra.map(|f| row.get(f).cloned().unwrap_or(Value::Null)).unwrap_or_else(|| js_number(t)),
        t,
        str_of(row, "_id").to_owned(),
    ))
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
fn sort_expr(field: &str) -> (String, String) {
    let v = kept_field(field);
    let t = format!("case when json_valid(doc) then case json_type(doc, '$.{field}') when 'null' then 1 when 'integer' then 2 when 'real' then 2 when 'true' then 3 when 'false' then 3 when 'text' then 4 when 'array' then 5 when 'object' then 6 else 0 end else 0 end");
    (t, format!("coalesce({v}, 0)"))
}
fn sort_value(v: &Value) -> (Sql, Sql) {
    (
        Sql::Integer(match v {
            Value::Null => 0,
            Value::Number(_) => 2,
            Value::Bool(_) => 3,
            Value::String(_) => 4,
            _ => 6,
        }),
        if v.is_null() { Sql::Integer(0) } else { sql_value(v) },
    )
}
// A kept row is read by its indexed parent field, under the workspace the importer put it in.
// Its original creation time and id, never rowid, are the export position. No move-in is done here.
fn next_kept(r: &Read, hop: &Hop, parent: &Doc, from: Option<&Pos>, inclusive: bool) -> AppResult<Option<Doc>> {
    let workspace = if hop.eq.iter().any(|&(field, source)| field == "workspaceId" && source == "_id") {
        str_of(parent, "_id")
    } else {
        str_of(parent, "workspaceId")
    };
    if workspace.is_empty() {
        return Ok(None);
    }
    let mut sql = "select id, created, doc from importedRows where tbl = ? and workspaceId = ?".to_owned();
    let mut values = vec![Sql::Text(hop.table.to_owned()), Sql::Text(workspace.to_owned())];
    for &(field, source) in &hop.eq {
        let v = parent.get(source).unwrap_or(&Value::Null);
        sql.push_str(&format!(" and {} = ?", kept_field(field)));
        values.push(sql_value(v));
    }
    let sort = if let Some(extra) = hop.extra {
        let (t, v) = sort_expr(extra);
        format!("{t}, {v}, created, id")
    } else {
        "created, id".to_owned()
    };
    if let Some((f, t, id)) = from {
        let mut key = vec![];
        if hop.extra.is_some() {
            let (kind, value) = sort_value(f);
            key.extend([kind, value]);
        }
        key.extend([Sql::Real(*t), Sql::Text(id.clone())]);
        let marks = vec!["?"; key.len()].join(",");
        sql.push_str(&format!(" and ({sort}) {} ({marks})", if inclusive { ">=" } else { ">" }));
        values.extend(key);
    }
    // Prefer a live copy, which may have moved from the kept copy's old home.
    if export_map::native(hop.table).is_some() {
        sql.push_str(&format!(" and not exists(select 1 from {} live where live.id = importedRows.id)", hop.table));
    }
    sql.push_str(&format!(" order by {sort} limit 1"));
    let found = r
        .conn()
        .query_row(&sql, params_from_iter(values), |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?, row.get::<_, String>(2)?))
        })
        .optional()
        .map_err(anyhow::Error::from)?;
    found
        .map(|(id, t, body)| {
            let mut doc: Doc = serde_json::from_str(&body)?;
            doc.insert("_id".into(), json!(id));
            doc.insert("_creationTime".into(), js_number(t));
            Ok(doc)
        })
        .transpose()
}
fn next_live(r: &Read, hop: &Hop, parent: &Doc, from: Option<&Pos>, inclusive: bool) -> AppResult<Option<Doc>> {
    let Some(table) = export_map::native(hop.table) else { return Ok(None) };
    let index = Index::get(table, hop.index)?;
    let mut range = index.all();
    let mut at = Doc::new();
    for &(field, source) in &hop.eq {
        let v = parent.get(source).cloned().unwrap_or(Value::Null);
        range = range.eq(field, v.clone());
        if !v.is_null() {
            at.insert(field.to_owned(), v);
        }
    }
    let cursor = from.map(|(f, t, id)| {
        if let Some(field) = hop.extra {
            if !f.is_null() {
                at.insert(field.into(), f.clone());
            }
        }
        at.insert("_id".into(), json!(id));
        at.insert("_creationTime".into(), js_number(*t));
        index.cursor(&at)
    });
    if inclusive {
        if let Some(p) = from {
            if let Some(row) = r.get(table, &p.2)? {
                if compare(&pos_of(hop, &row)?, p).is_eq() && hop.eq.iter().all(|&(f, s)| row.get(f) == parent.get(s)) {
                    return Ok(Some(row));
                }
            }
        }
    }
    let viewer = super::history::owner("");
    Ok(r.walk(&range, Order::Asc, cursor.as_ref())?
        .visible_take(&viewer, &|_: &_, _: &Doc| true, 1)
        .pop()
        .map(krnl_core::access::Visible::into_inner))
}
fn compare(a: &Pos, b: &Pos) -> std::cmp::Ordering {
    let (ka, va) = sort_value(&a.0);
    let (kb, vb) = sort_value(&b.0);
    let number = |s: &Sql| match s {
        Sql::Integer(n) => *n as f64,
        Sql::Real(n) => *n,
        _ => 0.0,
    };
    number(&ka)
        .total_cmp(&number(&kb))
        .then_with(|| match (&va, &vb) {
            (Sql::Text(a), Sql::Text(b)) => a.cmp(b),
            _ => number(&va).partial_cmp(&number(&vb)).unwrap_or(std::cmp::Ordering::Equal),
        })
        .then_with(|| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
        .then_with(|| a.2.cmp(&b.2))
}
fn scan(r: &Read, hop: &Hop, parent: &Doc, from: Option<&Pos>, inclusive: bool) -> AppResult<Option<Doc>> {
    let a = next_live(r, hop, parent, from, inclusive)?;
    let b = next_kept(r, hop, parent, from, inclusive)?;
    Ok(match (a, b) {
        (Some(a), Some(b)) => {
            if compare(&pos_of(hop, &a)?, &pos_of(hop, &b)?).is_le() {
                Some(a)
            } else {
                Some(b)
            }
        }
        (a, b) => a.or(b),
    })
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
                        self.stack.push(Frame { parent: below, path: step.pos, resume, from, first: true });
                    }
                }
            }
        }
        while let Some(frame) = self.stack.last_mut() {
            let depth = frame.path.len();
            let leaf = depth + 1 == self.hops.len();
            let row = scan(r, &self.hops[depth], &frame.parent, frame.from.as_ref(), frame.first && !leaf)?;
            let Some(row) = row else {
                self.stack.pop();
                continue;
            };
            let resumed = frame.first && frame.from.as_ref().is_some_and(|p| p.2 == str_of(&row, "_id"));
            frame.first = false;
            let pos = pos_of(&self.hops[depth], &row)?;
            frame.from = Some(pos.clone());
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
// TS: hub/convex/lib/exportWalk.ts:220 pageOf. The extra visible row is checked but does not enter the page.
pub(crate) fn page_of(
    r: &Read,
    hops: Vec<Hop>,
    root: Doc,
    resume: Option<Positions>,
    mut enter: impl FnMut(usize, &Doc) -> AppResult<bool>,
    mut take: impl FnMut(&Step) -> AppResult<Option<(Doc, usize)>>,
) -> AppResult<Page> {
    let from = resume.as_ref().and_then(|p| p.first()).cloned();
    let mut walk =
        Walk { hops, stack: vec![Frame { parent: root, path: vec![], resume, from, first: true }], pending: None };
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
