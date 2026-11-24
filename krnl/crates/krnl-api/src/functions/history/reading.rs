//! Reading one's own history: search, the list, the map and its filters, and a session's messages a
//! window at a time. TS: history.ts:505-740
//!
//! Search uses the store's full-text indexes for messages, session labels and items, with the filters
//! and limits today's code applies. Each row is shown only to the user it names, as in the other reads.

use std::collections::HashMap;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Cursor, Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{
    copy, index, items_of, name_of, number, opt_str, own, owner, plain, session_by, take, take_count, validate,
    walk_own, V,
};
use crate::access::require_account_user;
use crate::functions::args::{args, id_arg, no_args, optional};
use crate::functions::js::{js_len, js_number, js_number_text, js_slice, js_trim};
use crate::functions::paging::{paginated, PageOpts};
use crate::functions::str_of;
use crate::rpc::{Ctx, Reply};

/// What a search narrows to besides its words. TS: history.ts:517
#[derive(Default, Debug)]
pub(crate) struct Facets {
    pub project: Option<String>,
    pub kind: Option<String>,
    pub outcome: Option<String>,
    pub topic: Option<String>,
}

/// `!f.kind || s.kind === f.kind`, and so on for outcome and topic. TS: history.ts:518
fn facet_ok(s: &Doc, f: &Facets) -> bool {
    let fits = |want: &Option<String>, field: &str| match want.as_deref() {
        None | Some("") => true,
        Some(want) => opt_str(s, field) == Some(want),
    };
    fits(&f.kind, "kind") && fits(&f.outcome, "outcome") && fits(&f.topic, "topic")
}

/// JavaScript's `\s`: the whitespace `trim` takes off.
fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// The text around the first word of the query it holds, in one line. Positions are UTF-16 units, as
/// in JavaScript, and found in the text in lower case, which can be longer than the text.
/// TS: history.ts:507 snippet
fn snippet(text: &str, q: &str) -> String {
    const WIDTH: usize = 260;
    let units: Vec<u16> = text.encode_utf16().collect();
    let lower: Vec<u16> = text.to_lowercase().encode_utf16().collect();
    let q = q.to_lowercase();
    let mut at = units.len();
    for term in q.split(js_space).filter(|t| js_len(t) > 1) {
        let term: Vec<u16> = term.encode_utf16().collect();
        if let Some(i) = lower.windows(term.len()).position(|w| w == term.as_slice()) {
            at = at.min(i);
        }
    }
    let from = at.saturating_sub(60);
    let end = (from + WIDTH).min(units.len());
    let mut line = String::new();
    let mut gap = false;
    for c in String::from_utf16_lossy(&units[from..end]).chars() {
        if js_space(c) {
            if !gap {
                line.push(' ');
            }
            gap = true;
        } else {
            line.push(c);
            gap = false;
        }
    }
    let before = if from > 0 { "… " } else { "" };
    let after = if from + WIDTH < units.len() { " …" } else { "" };
    format!("{before}{line}{after}")
}

/// `a.q.trim().slice(0, 200)`, or None when it is too short to search for.
fn search_words(q: &str) -> Option<&str> {
    let q = js_slice(js_trim(q), 200);
    (js_len(q) >= 2).then_some(q)
}

/// The `search_text` index on messages: `q` in `text`, for this user, in a project and from a source.
// TS: hub/convex/history.ts:523
fn search_messages(
    r: &Read,
    q: &str,
    user_id: &str,
    project: Option<&str>,
    source: Option<&str>,
    n: usize,
) -> AppResult<Vec<Doc>> {
    let mut query =
        krnl_store::SearchIndex::get(Table::HistoryMessages, "search_text")?.search("text", q).eq("userId", user_id);
    if let Some(project) = project.filter(|p| !p.is_empty()) {
        query = query.eq("project", project);
    }
    if let Some(source) = source.filter(|s| !s.is_empty()) {
        query = query.eq("source", source);
    }
    Ok(plain(take(r.search(&query)?, &owner(user_id), n)))
}

/// The `search_labels` index on sessions: `q` in `searchText`, for this user, with the facets.
// TS: hub/convex/history.ts:549
fn search_sessions(r: &Read, q: &str, user_id: &str, facets: &Facets, n: usize) -> AppResult<Vec<Doc>> {
    let mut query = krnl_store::SearchIndex::get(Table::HistorySessions, "search_labels")?
        .search("searchText", q)
        .eq("userId", user_id);
    if let Some(project) = facets.project.as_deref().filter(|p| !p.is_empty()) {
        query = query.eq("project", project);
    }
    if let Some(kind) = facets.kind.as_deref().filter(|k| !k.is_empty()) {
        query = query.eq("kind", kind);
    }
    if let Some(outcome) = facets.outcome.as_deref().filter(|o| !o.is_empty()) {
        query = query.eq("outcome", outcome);
    }
    if let Some(topic) = facets.topic.as_deref().filter(|t| !t.is_empty()) {
        query = query.eq("topic", topic);
    }
    Ok(plain(take(r.search(&query)?, &owner(user_id), n)))
}

/// The `search_items` index on decisions and open work: `q` in `text`, for this user, in a project.
// TS: hub/convex/history.ts:560
fn search_items(r: &Read, q: &str, user_id: &str, project: Option<&str>, n: usize) -> AppResult<Vec<Doc>> {
    let mut query =
        krnl_store::SearchIndex::get(Table::HistoryItems, "search_items")?.search("text", q).eq("userId", user_id);
    if let Some(project) = project.filter(|p| !p.is_empty()) {
        query = query.eq("project", project);
    }
    Ok(plain(take(r.search(&query)?, &owner(user_id), n)))
}

/// Messages of the viewer's that hold the words, with the session each is in.
/// TS: history.ts:520 searchHistory
pub(crate) fn search_history(
    r: &Read,
    viewer: &Viewer,
    q: &str,
    source: Option<&str>,
    facets: &Facets,
    limit: Option<f64>,
) -> AppResult<Hits> {
    let Some(q) = search_words(q) else { return Ok(Vec::new()) };
    let n = take_count(limit.unwrap_or(30.0).clamp(1.0, 60.0))?;
    let project = facets.project.as_deref().filter(|p| !p.is_empty());
    let rows = search_messages(r, q, &viewer.user_id, project, source.filter(|s| !s.is_empty()), n)?;
    let mut sessions: HashMap<String, Option<Doc>> = HashMap::new();
    let mut out = Vec::new();
    for m in rows {
        let Some(m) = check(viewer, m, &own) else { continue };
        let session_id = str_of(m.get(), "sessionId").to_owned();
        if !sessions.contains_key(&session_id) {
            let s = r.get(Table::HistorySessions, &session_id)?;
            sessions.insert(session_id.clone(), s);
        }
        let Some(s) = sessions[&session_id].clone().and_then(|s| check(viewer, s, &own)) else { continue };
        if !facet_ok(s.get(), facets) {
            continue;
        }
        out.push(m.zip(s).map(|(m, s)| {
            let mut hit = Doc::new();
            copy(&s, &mut hit, "automated");
            for (k, v) in [
                ("sessionId", m["sessionId"].clone()),
                ("seq", m["seq"].clone()),
                ("role", m["role"].clone()),
                ("at", m["at"].clone()),
                ("text", json!(snippet(str_of(&m, "text"), q))),
                ("title", json!(name_of(&s))),
                ("project", m["project"].clone()),
                ("source", m["source"].clone()),
            ] {
                hit.insert(k.into(), v);
            }
            Value::Object(hit)
        }));
    }
    Ok(out)
}

/// What a search found, each row shown to the person searching.
type Hits = Vec<Visible<Value>>;

/// Sessions found by their summary or labels, and decisions or open work found by their words.
/// TS: history.ts:546 searchLabels
pub(crate) fn search_labels(r: &Read, viewer: &Viewer, q: &str, facets: &Facets) -> AppResult<(Hits, Hits)> {
    let Some(q) = search_words(q) else { return Ok((Vec::new(), Vec::new())) };
    let found = search_sessions(r, q, &viewer.user_id, facets, 8)?;
    let project = facets.project.as_deref().filter(|p| !p.is_empty());
    let rows = search_items(r, q, &viewer.user_id, project, 12)?;
    let mut items = Vec::new();
    for i in rows {
        let Some(i) = check(viewer, i, &own) else { continue };
        let Some(s) = r.get(Table::HistorySessions, str_of(i.get(), "sessionId"))?.and_then(|s| check(viewer, s, &own))
        else {
            continue;
        };
        if !facet_ok(s.get(), facets) {
            continue;
        }
        items.push(i.zip(s).map(|(i, s)| {
            let mut hit = Doc::new();
            hit.insert("id".into(), i["_id"].clone());
            for f in ["sessionId", "seq", "type", "text", "state", "flagged", "project", "topic", "at"] {
                copy(&i, &mut hit, f);
            }
            hit.insert("title".into(), json!(name_of(&s)));
            Value::Object(hit)
        }));
    }
    let sessions = found
        .into_iter()
        .filter_map(|s| check(viewer, s, &own))
        .map(|s| {
            s.map(|s| {
                let mut hit = Doc::new();
                hit.insert("sessionId".into(), s["_id"].clone());
                hit.insert("title".into(), json!(name_of(&s)));
                for f in ["project", "source", "summary", "kind", "outcome", "topic", "flagged", "endedAt"] {
                    copy(&s, &mut hit, f);
                }
                Value::Object(hit)
            })
        })
        .collect();
    Ok((sessions, items))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchArgs {
    q: String,
    #[serde(default, deserialize_with = "optional")]
    source: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    project: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    kind: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    outcome: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    topic: Option<String>,
}

/// TS: history.ts:660 search
pub fn search(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let SearchArgs { q, source, project, kind, outcome, topic } = args(a)?;
    let user = require_account_user(ctx, r)?;
    let viewer = owner(str_of(&user, "_id"));
    let facets = Facets { project, kind, outcome, topic };
    let messages = search_history(r, &viewer, &q, source.as_deref(), &facets, None)?;
    let (sessions, items) = search_labels(r, &viewer, &q, &facets)?;
    let rows = |v: Hits| Visible::from_rows(v).flatten();
    Ok(rows(messages)
        .zip(rows(sessions))
        .zip(rows(items))
        .map(|((messages, sessions), items)| json!({ "messages": messages, "sessions": sessions, "items": items })))
}

/// Where a cursor points: None, "" and "_end_cursor" point nowhere, as in the engine.
fn place(cursor: Option<&str>, end: Option<&Index>) -> AppResult<Option<Cursor>> {
    match cursor {
        None | Some("" | "_end_cursor") => Ok(None),
        Some(c) => match end {
            Some(ix) => ix.decode_end(c),
            None => Cursor::decode(c),
        }
        .map(Some)
        .ok_or_else(|| AppError::BadArgs(format!("cannot read the cursor {c:?}"))),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    pagination_opts: PageOpts,
    #[serde(default, deserialize_with = "optional")]
    automated: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    project: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    kind: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    outcome: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    topic: Option<String>,
}

const STRING_OR_NULL: V = V::Union(&[V::String, V::Null]);

/// `paginationOpts` (convex/server paginationOptsValidator), `automated` and `facetArgs`. TS: history.ts:656,670
const LIST: V = V::Object(&[
    (
        "paginationOpts",
        false,
        V::Object(&[
            ("numItems", false, V::Number),
            ("cursor", false, STRING_OR_NULL),
            ("endCursor", true, STRING_OR_NULL),
            ("id", true, V::Number),
            ("maximumRowsRead", true, V::Number),
            ("maximumBytesRead", true, V::Number),
        ]),
    ),
    ("automated", true, V::Boolean),
    ("project", true, V::String),
    ("kind", true, V::String),
    ("outcome", true, V::String),
    ("topic", true, V::String),
]);

/// My sessions, latest first, a page at a time, without helper threads unless asked for. The page is read
/// as today's engine reads a page (hub/server/engine/runtime.ts:902 queryPage), with no cap on its size: in
/// batches, each its own `limit`, of four rows for each row the page still needs and one more (the query
/// has a filter), until the page is full or a batch comes back short. Up to an end cursor, batches of 500
/// and no size at all. TS: history.ts:669 list
pub fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    validate(&LIST, &a, "")?;
    let ListArgs { pagination_opts: opts, automated, project, kind, outcome, topic } = args(a)?;
    let user = require_account_user(ctx, r)?;
    let viewer = owner(str_of(&user, "_id"));
    let range = match project.as_deref().filter(|p| !p.is_empty()) {
        Some(p) => index(Table::HistorySessions, "by_userId_and_project_and_endedAt")?
            .eq("userId", viewer.user_id.as_str())
            .eq("project", p),
        None => index(Table::HistorySessions, "by_userId_and_endedAt")?.eq("userId", viewer.user_id.as_str()),
    };
    let wanted = |want: &Option<String>, s: &Doc, field: &str| match want.as_deref() {
        None | Some("") => true,
        Some(want) => opt_str(s, field) == Some(want),
    };
    let keep = |s: &Doc| {
        (automated == Some(true) || s.get("automated") != Some(&Value::Bool(true)))
            && wanted(&kind, s, "kind")
            && wanted(&outcome, s, "outcome")
            && wanted(&topic, s, "topic")
    };
    // Convex's `paginate` checks this before it asks the engine, with a plain error: "Server Error".
    if opts.num_items < 0.0 {
        return Err(AppError::Internal(anyhow::anyhow!(
            "`options.numItems` must be a positive number. Received `{}`.",
            js_number_text(opts.num_items)
        )));
    }
    if opts.cursor.as_deref() == Some("_end_cursor") {
        return Ok(Visible::empty().map(|_: Value| paginated(Vec::new(), true, "_end_cursor".into())));
    }
    let ix = range.index();
    let mut last = place(opts.cursor.as_deref(), None)?;
    let end = place(opts.end_cursor.as_deref(), Some(ix))?;
    if let Some(end) = &end {
        end.refuse_nul(ix)?;
    }
    let end = r.resolve_index_end(&range, Order::Desc, end)?;
    let (mut page, mut cursor, mut done) = (Vec::new(), String::from("_end_cursor"), false);
    loop {
        let batch = match end {
            Some(_) => 500.0,
            None => (opts.num_items - page.len() as f64).max(1.0) * 4.0 + 1.0,
        };
        let walk = r.walk(&range, Order::Desc, last.as_ref())?;
        let docs = match &end {
            Some(end) => {
                walk.take_while(|d| !ix.is_past(d, end, Order::Desc)).visible_take(&viewer, &own, limit(batch)?)
            }
            None => walk.visible_take(&viewer, &own, limit(batch)?),
        };
        let read = docs.len();
        // The size is checked after every row read, kept or not: a page of 0 stops at the first row.
        let mut stopped = None;
        for (i, d) in docs.into_iter().enumerate() {
            last = Some(ix.cursor(d.get()));
            if keep(d.get()) {
                page.push(d);
            }
            if end.is_none() && page.len() as f64 >= opts.num_items {
                stopped = Some(i);
                break;
            }
        }
        if let Some(i) = stopped {
            // More may follow: a row after the last one read, or a batch that came back full. The rows
            // after it are not read, so the next page may be empty.
            if i + 1 < read || read as f64 == batch {
                cursor = last.as_ref().map(Cursor::encode).unwrap_or_default();
            } else {
                done = true;
            }
            break;
        }
        if (read as f64) < batch {
            if end.is_some() {
                cursor = opts.end_cursor.clone().unwrap_or_default();
            }
            done = end.is_none();
            break;
        }
    }
    if cursor == "_end_cursor" {
        done = true;
    }
    Ok(Visible::from_rows(page)
        .flatten()
        .map(|page| paginated(page.into_iter().map(Value::Object).collect(), done, cursor)))
}

/// The `limit` of one batch's SQL, `limit ${batch}`: Postgres rounds a fraction to the nearest whole row
/// (half away from zero), and fails a number too large for a bigint.
fn limit(batch: f64) -> AppResult<usize> {
    let rows = batch.round();
    if rows >= i64::MAX as f64 {
        return Err(AppError::Internal(anyhow::anyhow!("bigint out of range")));
    }
    Ok(rows as usize)
}

/// A person's map rows, newest first, the first 4000. TS: history.ts:211
fn nodes(r: &Read, viewer: &Viewer) -> AppResult<Vec<Visible<Doc>>> {
    let range = index(Table::HistoryNodes, "by_userId_and_endedAt")?.eq("userId", viewer.user_id.as_str());
    Ok(take(r.walk(&range, Order::Desc, None)?, viewer, 4000))
}

/// The caller and their map rows.
fn my_nodes(ctx: &Ctx, r: &Read) -> AppResult<Visible<Vec<Doc>>> {
    let user = require_account_user(ctx, r)?;
    Ok(Visible::from_rows(nodes(r, &owner(str_of(&user, "_id")))?).flatten())
}

/// What the map draws: sessions with their labels. TS: history.ts:681 map
pub fn map(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    Ok(my_nodes(ctx, r)?.map(|rows| {
        let rows = rows.iter().map(|n| {
            let mut out = Doc::new();
            out.insert("id".into(), n["sessionId"].clone());
            for f in ["title", "project", "source", "topic", "kind", "outcome", "flagged", "endedAt", "messages"] {
                copy(n, &mut out, f);
            }
            Value::Object(out)
        });
        Value::Array(rows.collect())
    }))
}

/// A decision or an open item as the map shows it, its text cut short.
pub(crate) fn map_item(i: &Doc) -> Value {
    let mut out = Doc::new();
    out.insert("id".into(), i["_id"].clone());
    out.insert("session".into(), i["sessionId"].clone());
    copy(i, &mut out, "type");
    copy(i, &mut out, "seq");
    out.insert("text".into(), json!(js_slice(str_of(i, "text"), 140)));
    copy(i, &mut out, "state");
    copy(i, &mut out, "flagged");
    Value::Object(out)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MapItemsArgs {
    project: String,
}

/// Decisions and open work of one project. TS: history.ts:691 mapItems
pub fn map_items(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let MapItemsArgs { project } = args(a)?;
    let user = require_account_user(ctx, r)?;
    let viewer = owner(str_of(&user, "_id"));
    let range = index(Table::HistoryItems, "by_userId_and_project_and_at")?
        .eq("userId", viewer.user_id.as_str())
        .eq("project", project.as_str());
    let items = walk_own(r, &viewer, &range, Order::Desc, 1500)?;
    Ok(Visible::from_rows(items).flatten().map(|items| Value::Array(items.iter().map(map_item).collect())))
}

/// Whether your history watcher has ever said it is on, and who labels your sessions.
/// TS: history.ts:702 watcher
pub fn watcher(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let user = require_account_user(ctx, r)?;
    let viewer = owner(str_of(&user, "_id"));
    let mine = |v: &Viewer, u: &Doc| str_of(u, "_id") == v.user_id;
    match check(&viewer, user, &mine) {
        Some(user) => Ok(user.map(|u| u.get("historyWatch").cloned().unwrap_or(Value::Null))),
        None => Ok(Visible::empty()),
    }
}

/// The values of a field, most used first, the first 40. A Map: ties keep the order they were met in.
/// TS: history.ts:715 top
fn top<'d>(rows: impl Iterator<Item = &'d Doc>, field: &str) -> Vec<String> {
    let mut n: Vec<(String, f64)> = Vec::new();
    for v in rows.filter_map(|s| opt_str(s, field)).filter(|v| !v.is_empty()) {
        match n.iter_mut().find(|(k, _)| k == v) {
            Some((_, c)) => *c += 1.0,
            None => n.push((v.to_owned(), 1.0)),
        }
    }
    n.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    n.into_iter().take(40).map(|(k, _)| k).collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FacetsArgs {
    #[serde(default, deserialize_with = "optional")]
    project: Option<String>,
}

/// What you can filter by: kinds, outcomes and (within a project) topics. TS: history.ts:709 facets
pub fn facets(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let FacetsArgs { project } = args(a)?;
    let project = project.filter(|p| !p.is_empty());
    Ok(my_nodes(ctx, r)?.map(|rows| {
        let in_project = rows.iter().filter(|s| project.as_deref().is_none_or(|p| str_of(s, "project") == p));
        json!({ "kinds": top(rows.iter(), "kind"), "outcomes": top(rows.iter(), "outcome"),
                "topics": top(in_project, "topic") })
    }))
}

/// Projects to filter by, busiest first. TS: history.ts:725 projects
pub fn projects(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    Ok(my_nodes(ctx, r)?.map(|rows| {
        let mut n: Vec<(String, f64)> = Vec::new();
        for s in &rows {
            let p = str_of(s, "project");
            match n.iter_mut().find(|(k, _)| k == p) {
                Some((_, c)) => *c += 1.0,
                None => n.push((p.to_owned(), 1.0)),
            }
        }
        n.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        Value::Array(
            n.into_iter().take(60).map(|(name, s)| json!({ "name": name, "sessions": js_number(s) })).collect(),
        )
    }))
}

/// Text bytes a window may hold in each direction. A single message is always included, so a window
/// never comes back empty while messages remain. TS: history.ts:580
const WINDOW_BYTES: usize = 1024 * 1024;
const WINDOW_READ: usize = 8;

/// Messages of a session in seq order, forward from `from` (up to `to`) or backward from `to` (down
/// to `from`), stopping once the byte budget is spent. TS: history.ts:585 windowRows
fn window_rows(
    r: &Read,
    viewer: &Viewer,
    session_id: &str,
    (from, to): (f64, f64),
    backward: bool,
) -> AppResult<Vec<Visible<Doc>>> {
    let messages = index(Table::HistoryMessages, "by_sessionId_and_seq")?;
    let mut rows: Vec<Visible<Doc>> = Vec::new();
    let mut bytes = 0;
    let mut edge = if backward { to } else { from };
    let mut full = false;
    while !full && (if backward { edge > from } else { edge < to }) {
        let (lo, hi) = if backward { (from, edge) } else { (edge, to) };
        let range = messages.eq("sessionId", session_id).gte("seq", js_number(lo)).lt("seq", js_number(hi));
        let order = if backward { Order::Desc } else { Order::Asc };
        let batch = walk_own(r, viewer, &range, order, WINDOW_READ)?;
        if batch.is_empty() {
            break;
        }
        for m in batch {
            let size = str_of(m.get(), "text").len();
            if !rows.is_empty() && bytes + size > WINDOW_BYTES {
                full = true;
                break;
            }
            let seq = number(m.get(), "seq");
            edge = if backward { seq } else { seq + 1.0 };
            rows.push(m);
            bytes += size;
        }
    }
    Ok(rows)
}

/// A run of messages from one session, if it is the user's. `next` and `prev` are the seqs where the
/// following and the preceding window start, so a client pages by what came back.
/// TS: history.ts:615 sessionWindow
pub(crate) fn session_window(
    r: &Read,
    viewer: &Viewer,
    session_id: &str,
    from: f64,
    limit: f64,
) -> AppResult<Visible<Value>> {
    let Some(s) = r.get(Table::HistorySessions, session_id)?.and_then(|s| check(viewer, s, &own)) else {
        return Ok(Visible::empty());
    };
    let start = from.max(0.0);
    let size = limit.clamp(1.0, 200.0);
    let forward = window_rows(r, viewer, session_id, (start, start + size), false)?;
    let earlier = if start > 0.0 {
        window_rows(r, viewer, session_id, ((start - size).max(0.0), start), true)?
    } else {
        Vec::new()
    };
    let items = items_of(r, viewer, session_id, 20)?;
    let (source, source_id) = (str_of(s.get(), "source").to_owned(), str_of(s.get(), "sourceId").to_owned());
    let parent = match opt_str(s.get(), "parent").filter(|p| !p.is_empty()) {
        Some(p) => session_by(r, viewer, &source, p)?.map_or_else(Visible::empty, |p| p.map(Some)),
        None => Visible::empty(),
    };
    let children = index(Table::HistorySessions, "by_userId_and_parent")?
        .eq("userId", viewer.user_id.as_str())
        .eq("parent", source_id.as_str());
    let children = take(r.walk(&children, Order::Asc, None)?.filter(|c| str_of(c, "source") == source), viewer, 30);
    let rows = |v: Vec<Visible<Doc>>| Visible::from_rows(v).flatten();
    Ok(s.zip(parent).zip(rows(children)).zip(rows(forward)).zip(rows(earlier)).zip(rows(items)).map(
        |(((((s, parent), children), forward), earlier), items)| {
            let next = forward.last().map_or(json!(js_number(start)), |m| js_number(number(m, "seq") + 1.0));
            let prev = earlier.last().map_or(json!(js_number(start)), |m| m["seq"].clone());
            let parent = parent.map_or(Value::Null, |p| json!({ "id": p["_id"], "title": name_of(&p) }));
            let children: Vec<Value> = children
                .iter()
                .map(|c| json!({ "id": c["_id"], "title": name_of(c), "messages": c["messageCount"] }))
                .collect();
            let messages: Vec<Value> = forward
                .iter()
                .map(|m| json!({ "seq": m["seq"], "role": m["role"], "at": m["at"], "text": m["text"] }))
                .collect();
            let items: Vec<Value> = items
                .iter()
                .map(|i| {
                    let mut out = Doc::new();
                    for f in ["type", "seq", "text", "state", "flagged"] {
                        copy(i, &mut out, f);
                    }
                    Value::Object(out)
                })
                .collect();
            json!({ "session": s, "parent": parent, "children": children, "from": js_number(start), "next": next,
                    "prev": prev, "messages": messages, "items": items })
        },
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MessagesArgs {
    session_id: String,
    from: f64,
    #[serde(default, deserialize_with = "optional")]
    limit: Option<f64>,
}

/// TS: history.ts:737 messages
pub fn messages(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let MessagesArgs { session_id, from, limit } = args(a)?;
    id_arg(&session_id, Table::HistorySessions, "sessionId")?;
    let user = require_account_user(ctx, r)?;
    session_window(r, &owner(str_of(&user, "_id")), &session_id, from, limit.unwrap_or(60.0))
}

#[cfg(test)]
mod snippet_tests {
    use super::*;

    #[test]
    fn a_snippet_opens_near_the_first_word_found_and_says_when_it_was_cut() {
        assert_eq!(snippet("The rounding happens first.", "rounding"), "The rounding happens first.");
        let long = format!("{}needle{}", "a ".repeat(100), " b".repeat(200));
        let s = snippet(&long, "x needle");
        assert!(s.starts_with("… ") && s.ends_with(" …"), "{s}");
        assert!(s.contains("needle"));
        // Runs of whitespace become one space; a word of one letter is not looked for.
        assert_eq!(snippet("a\n\n\tb", "a"), "a b");
    }
}
