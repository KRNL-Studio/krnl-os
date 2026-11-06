//! History: a person's own Claude Code and Codex transcripts, imported by the local CLI
//! (public/agent/atlas-history.mjs). A port of hub/convex/history.ts.
//!
//! Everything here is private to one user. The UI reaches it as the signed-in user; the CLI reaches it
//! with a device key, which stands for the person who made the key, through `history_owner` and
//! nowhere else. No workspace role, grant, room code or invited key ever opens another person's
//! history. Every walk here is of one person's rows, shown through `own`, which lets a row through
//! only to the user it names; the one exception is the job that cleans every row and answers with
//! counts (`rescrub`).
//!
//! - `ingest.rs`: adding messages, idempotent and resumable (`ingest`).
//! - `keyed.rs`: the CLI's calls under a device key (`ingestWithKey`, `labelOp`, `historyOwner`).
//! - `labels.rs`: summaries, labels, topics and the decisions and open work found in sessions.
//! - `rescrub.rs`: taking secrets out of what was stored before the rules (`rescrub`).
//! - `reading.rs`: search, the list, the map, the filters and a session's messages.
//! - `redact.rs`: `removeSecrets`, from hub/public/agent/atlas-redact.mjs.

mod ingest;
mod keyed;
mod labels;
mod reading;
mod redact;
mod rescrub;

use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, no_args};
use super::js::{js_slice, truthy};
use super::{str_of, Functions, Job, Jobs, Run};
use crate::access::require_user;
use crate::rpc::Ctx;
use crate::App;

pub(super) use ingest::{ingest, MessageIn, SessionIn};
pub(super) use reading::map_item;

pub const FUNCTIONS: Functions = &[
    ("history:search", Run::Query(reading::search)),
    ("history:list", Run::Query(reading::list)),
    ("history:map", Run::Query(reading::map)),
    ("history:mapItems", Run::Query(reading::map_items)),
    ("history:watcher", Run::Query(reading::watcher)),
    ("history:facets", Run::Query(reading::facets)),
    ("history:projects", Run::Query(reading::projects)),
    ("history:messages", Run::Query(reading::messages)),
    ("history:clear", Run::Mutation(clear)),
];

/// The internal mutations: run by the scheduler (`clearBatch`), by `/api/history` (`ingestWithKey`,
/// `labelOp`) and by scripts/rescrub-history.ts (`rescrub`).
pub(crate) const JOBS: Jobs = &[
    ("history:ingestWithKey", Job::Mutation(keyed::ingest_with_key)),
    ("history:labelOp", Job::Mutation(keyed::label_op)),
    ("history:rescrub", Job::Mutation(rescrub::rescrub)),
    ("history:clearBatch", Job::Mutation(clear_batch)),
];

fn bad_request(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// The one way text is cleaned on the server: messages and titles as they arrive (`ingest`), labels as
/// they are written, and everything already stored (`rescrub`). Cut a label to length after this, never
/// before: a cut through the middle of a key leaves a piece too short for any rule to find.
/// TS: history.ts:45
fn scrub(text: &str) -> String {
    redact::remove_secrets(text).0
}

/// `cwd?.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'General'`. TS: history.ts:47
fn project_of(cwd: Option<&str>) -> String {
    let last = cwd.map(|c| c.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or_default());
    last.filter(|l| !l.is_empty()).unwrap_or("General").to_owned()
}

/// `s.heading ?? s.title`: a heading, even an empty one, wins. TS: history.ts:49
fn name_of(s: &Doc) -> &str {
    match s.get("heading") {
        Some(Value::String(h)) => h,
        _ => str_of(s, "title"),
    }
}

/// `[heading, title, summary, topic, kind, outcome].filter(Boolean).join(' · ')`: what the label
/// search reads. TS: history.ts:197
fn label_text(s: &Doc) -> String {
    let parts = ["heading", "title", "summary", "topic", "kind", "outcome"];
    let present: Vec<&str> =
        parts.iter().filter_map(|f| s.get(*f).and_then(Value::as_str)).filter(|t| !t.is_empty()).collect();
    present.join(" · ")
}

/// A number field, as arithmetic in JavaScript reads one: NaN when it is missing.
fn number(d: &Doc, field: &str) -> f64 {
    d.get(field).and_then(Value::as_f64).unwrap_or(f64::NAN)
}

fn opt_num(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

fn opt_str<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str)
}

/// The field as stored, if it is there: `{ topic: s.topic }` leaves an undefined one out.
fn copy(from: &Doc, to: &mut Doc, field: &str) {
    if let Some(v) = from.get(field) {
        to.insert(field.to_owned(), v.clone());
    }
}

/// The viewer a person's history is shown to: them, in no workspace, as no workspace comes into it.
pub(super) fn owner(user_id: &str) -> Viewer {
    Viewer { user_id: user_id.to_owned(), memberships: HashMap::new() }
}

/// A row of history is shown only to the user it names.
fn own(v: &Viewer, d: &Doc) -> bool {
    !v.user_id.is_empty() && str_of(d, "userId") == v.user_id
}

/// `.take(n)` of one person's walk.
fn take(walk: Walk<impl Iterator<Item = Doc>>, viewer: &Viewer, n: usize) -> Vec<Visible<Doc>> {
    walk.visible_take(viewer, &own, n)
}

/// The rows of `take`, for work that answers with no row of them.
fn plain(rows: Vec<Visible<Doc>>) -> Vec<Doc> {
    rows.into_iter().map(Visible::into_inner).collect()
}

pub(super) fn index(table: Table, name: &str) -> AppResult<&'static Index> {
    Ok(Index::get(table, name)?)
}

/// One person's rows in `range`, in `order`, the first `n`.
pub(super) fn walk_own(
    r: &Read,
    viewer: &Viewer,
    range: &IndexRange,
    order: Order,
    n: usize,
) -> AppResult<Vec<Visible<Doc>>> {
    Ok(take(r.walk(range, order, None)?, viewer, n))
}

/// `.unique()`: a second row is an error, not a choice between them.
fn unique_of(table: Table, mut rows: Vec<Visible<Doc>>) -> AppResult<Option<Visible<Doc>>> {
    if rows.len() > 1 {
        let ids: Vec<&str> = rows.iter().map(|d| str_of(d.get(), "_id")).collect();
        return Err(AppError::Internal(anyhow::anyhow!(
            "unique() query returned more than one result from table {}: [{}, ...]",
            table.name(),
            ids.join(", ")
        )));
    }
    Ok(rows.pop())
}

/// `.take(n)` with a number worked out at run time: Convex refuses one that is not a whole number at
/// least 0, as a TypeError (so "Server Error").
fn take_count(n: f64) -> AppResult<usize> {
    if n.fract() != 0.0 || n < 0.0 || !n.is_finite() {
        return Err(AppError::Internal(anyhow::anyhow!("Arg 1 `n` to `take` must be a non-negative integer")));
    }
    Ok(n as usize)
}

/// Where `array.slice(0, end)` ends, for an array of `len`.
fn slice_end(len: usize, end: f64) -> usize {
    let end = if end.is_nan() { 0.0 } else { end.trunc() };
    if end < 0.0 {
        (len as f64 + end).max(0.0) as usize
    } else {
        end.min(len as f64) as usize
    }
}

/// One of a person's sessions by where it came from. TS: history.ts:194 sessionBy
fn session_by(r: &Read, viewer: &Viewer, source: &str, source_id: &str) -> AppResult<Option<Visible<Doc>>> {
    let range = index(Table::HistorySessions, "by_userId_and_source_and_sourceId")?
        .eq("userId", viewer.user_id.as_str())
        .eq("source", source)
        .eq("sourceId", source_id);
    unique_of(Table::HistorySessions, walk_own(r, viewer, &range, Order::Asc, 2)?)
}

/// A session's decisions and open work, the first `n`.
fn items_of(r: &Read, viewer: &Viewer, session_id: &str, n: usize) -> AppResult<Vec<Visible<Doc>>> {
    let range = index(Table::HistoryItems, "by_sessionId")?.eq("sessionId", session_id);
    walk_own(r, viewer, &range, Order::Asc, n)
}

/// `ctx.db.replace`: the row becomes `row`, so a field it leaves out goes.
fn replace(w: &Write, table: Table, old: &Doc, row: Doc) -> AppResult<()> {
    let mut patch = row;
    for k in old.keys() {
        if !k.starts_with('_') && !patch.contains_key(k) {
            patch.insert(k.clone(), Value::Null);
        }
    }
    w.patch(table, str_of(old, "_id"), patch)?;
    Ok(())
}

/// Keep the slim map row in step with its session. TS: history.ts:52 syncNode
fn sync_node(w: &Write, id: &str) -> AppResult<()> {
    let Some(s) = w.get(Table::HistorySessions, id)? else { return Ok(()) };
    if truthy(s.get("automated")) {
        return Ok(());
    }
    let viewer = owner(str_of(&s, "userId"));
    let mut row = Doc::new();
    copy(&s, &mut row, "userId");
    row.insert("sessionId".into(), json!(id));
    row.insert("title".into(), json!(js_slice(name_of(&s), 80)));
    for f in ["project", "source", "topic", "kind", "outcome", "flagged", "endedAt"] {
        copy(&s, &mut row, f);
    }
    if let Some(n) = s.get("messageCount") {
        row.insert("messages".into(), n.clone());
    }
    let range = index(Table::HistoryNodes, "by_sessionId")?.eq("sessionId", id);
    match unique_of(Table::HistoryNodes, walk_own(w, &viewer, &range, Order::Asc, 2)?)? {
        Some(old) => replace(w, Table::HistoryNodes, old.get(), row)?,
        None => {
            w.insert(Table::HistoryNodes, row)?;
        }
    }
    Ok(())
}

// ------------------------------------------------------------ delete my history

/// Everything of mine goes, a batch at a time, by the scheduler. TS: history.ts:744
pub fn clear(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    no_args(a)?;
    let user = require_user(ctx, w)?;
    crate::scheduler::run_after(w, 0.0, "history:clearBatch", json!({ "userId": user["_id"] }))?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClearArgs {
    user_id: String,
}

/// Eight sessions with all that hangs off them, then again until none is left. A session with more
/// than a thousand messages loses a thousand a batch and goes once the last are gone.
/// TS: history.ts:753 clearBatch
fn clear_batch(_app: &App, w: &Write, a: Value) -> AppResult<Value> {
    let ClearArgs { user_id } = args(a)?;
    id_arg(&user_id, Table::Users, "userId")?;
    let viewer = owner(&user_id);
    let range = index(Table::HistorySessions, "by_userId_and_endedAt")?.eq("userId", user_id.as_str());
    let sessions = plain(walk_own(w, &viewer, &range, Order::Asc, 8)?);
    for s in &sessions {
        let id = str_of(s, "_id");
        let messages = index(Table::HistoryMessages, "by_sessionId_and_seq")?.eq("sessionId", id);
        let rows = plain(walk_own(w, &viewer, &messages, Order::Asc, 1000)?);
        for m in &rows {
            w.delete(Table::HistoryMessages, str_of(m, "_id"))?;
        }
        if rows.len() < 1000 {
            for i in plain(items_of(w, &viewer, id, 100)?) {
                w.delete(Table::HistoryItems, str_of(&i, "_id"))?;
            }
            let nodes = index(Table::HistoryNodes, "by_sessionId")?.eq("sessionId", id);
            for n in plain(walk_own(w, &viewer, &nodes, Order::Asc, 5)?) {
                w.delete(Table::HistoryNodes, str_of(&n, "_id"))?;
            }
            w.delete(Table::HistorySessions, id)?;
        }
    }
    if !sessions.is_empty() {
        crate::scheduler::run_after(w, 0.0, "history:clearBatch", json!({ "userId": user_id }))?;
    }
    Ok(Value::Null)
}

// ------------------------------------------------------------ export my data

/// The History tables a person's own export carries (convex/exports.ts). TS: history.ts:776
#[allow(dead_code)] // Read by exports.ts's port, which is not in yet.
pub(crate) const HISTORY_EXPORT: [Table; 3] = [Table::HistorySessions, Table::HistoryMessages, Table::HistoryItems];

/// One page of the signed-in person's own History, for their export. It walks down from their user row
/// by lib/purge.ts's cascade map with lib/exportWalk.ts, neither of which is ported yet.
/// TS: history.ts:785 exportHistoryPage
#[allow(dead_code)] // Called by exports.ts's port, which is not in yet.
pub(crate) fn export_history_page(_r: &Read, _user: &Doc, _table: Table, _cursor: Option<&str>) -> AppResult<Value> {
    krnl_core::unported!("history:exportHistoryPage");
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod rescrub_tests;
