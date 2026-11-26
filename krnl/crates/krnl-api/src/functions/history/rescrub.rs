//! Taking the secrets out of what was stored before the rules. Messages and titles saved before KOB-31
//! met only the older rules of the importer, if any. This walks what is stored and takes the secrets out
//! with the same `scrub`, a page at a time. Run from scripts/rescrub-history.ts, which is not ported.
//! TS: history.ts:376-500
//!
//! It is the one walk in History over every person's rows: it answers with counts and a cursor, never
//! with text, so it reads through `every`, a policy that lets each row through.

use krnl_core::access::Viewer;
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, IndexRange, Order, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{bad_request, index, label_text, opt_str, plain, scrub, sync_node};
use crate::functions::args::{args, optional, required};
use crate::functions::js::js_len;
use crate::functions::str_of;
use crate::App;

/// Most rows one call reads, and most characters of text: a page stops at whichever comes first.
pub(crate) const RESCRUB_ROWS: usize = 200;
pub(crate) const RESCRUB_CHARS: usize = 4_000_000;
/// Rows fetched at a time, so that a page of the largest messages is never held whole.
const RESCRUB_READ: usize = 10;

const LABEL_FIELDS: [&str; 6] = ["title", "summary", "topic", "heading", "kind", "outcome"];

/// Every row: the job reads all of them and shows none.
fn every(_: &Viewer, _: &Doc) -> bool {
    true
}

/// The first `n` rows of `range`, in index order.
fn first(w: &Write, range: &IndexRange, n: usize) -> AppResult<Vec<Doc>> {
    let nobody = super::owner("");
    Ok(plain(w.walk(range, Order::Asc, None)?.visible_take(&nobody, &every, n)))
}

/// A session and what hangs off it, cleaned, and only the rows in which something changed: the session
/// itself, its decisions, and (through `sync_node`) its row on the map. TS: history.ts:390 scrubSession
fn scrub_session(w: &Write, s: &Doc, dry_run: bool) -> AppResult<bool> {
    let id = str_of(s, "_id");
    let mut changed = false;
    for item in first(w, &index(Table::HistoryItems, "by_sessionId")?.eq("sessionId", id), 100)? {
        let text = scrub(str_of(&item, "text"));
        let topic = opt_str(&item, "topic").map(scrub);
        if text == str_of(&item, "text") && topic.as_deref() == opt_str(&item, "topic") {
            continue;
        }
        changed = true;
        if !dry_run {
            let mut patch = Doc::new();
            patch.insert("text".into(), json!(text));
            if let Some(topic) = topic {
                patch.insert("topic".into(), json!(topic));
            }
            w.patch(Table::HistoryItems, str_of(&item, "_id"), patch)?;
        }
    }
    let mut patch = Doc::new();
    for field in LABEL_FIELDS {
        if let Some(was) = opt_str(s, field) {
            let clean = scrub(was);
            if clean != was {
                patch.insert(field.into(), json!(clean));
            }
        }
    }
    // The text search reads `searchText`, which is made from the fields above, so it follows them.
    let search = if patch.is_empty() {
        opt_str(s, "searchText").map(str::to_owned)
    } else {
        let mut merged = s.clone();
        merged.extend(patch.clone());
        Some(label_text(&merged))
    };
    let clean_search = search.as_deref().map(scrub);
    if clean_search.as_deref() != opt_str(s, "searchText") {
        patch.insert("searchText".into(), json!(clean_search));
    }
    if patch.is_empty() {
        return Ok(changed);
    }
    if !dry_run {
        w.patch(Table::HistorySessions, id, patch)?;
        sync_node(w, id)?;
    }
    Ok(true)
}

/// The keys a cursor holds, which this job handed out as JSON in an array. TS: history.ts:424 keysOf
fn keys_of(cursor: &str, count: usize) -> AppResult<Vec<Value>> {
    match serde_json::from_str::<Value>(cursor) {
        Ok(Value::Array(keys)) if keys.len() == count => Ok(keys),
        _ => Err(bad_request("That is not a cursor this job gave out")),
    }
}

/// The next `n` rows of a table after a cursor, in the order of an index whose keys are exact: strings
/// and a whole number. The cursor holds the keys of the last row seen; the rows after it are the rest
/// of its last key, then the rest of the key before that, as a pager would. TS: history.ts:434
fn sessions_after(w: &Write, after: Option<&str>, n: usize) -> AppResult<Vec<Doc>> {
    let ix = index(Table::HistorySessions, "by_userId_and_source_and_sourceId")?;
    let Some(after) = after else { return first(w, &ix.all(), n) };
    let keys = keys_of(after, 3)?;
    let (user_id, source, source_id) = (&keys[0], &keys[1], &keys[2]);
    let mut out =
        first(w, &ix.eq("userId", user_id.clone()).eq("source", source.clone()).gt("sourceId", source_id.clone()), n)?;
    if out.len() < n {
        let more = first(w, &ix.eq("userId", user_id.clone()).gt("source", source.clone()), n - out.len())?;
        out.extend(more);
    }
    if out.len() < n {
        out.extend(first(w, &ix.all().gt("userId", user_id.clone()), n - out.len())?);
    }
    Ok(out)
}

fn session_cursor(s: &Doc) -> String {
    json!([s["userId"], s["source"], s["sourceId"]]).to_string()
}

/// TS: history.ts:445 messagesAfter
fn messages_after(w: &Write, after: Option<&str>, n: usize) -> AppResult<Vec<Doc>> {
    let ix = index(Table::HistoryMessages, "by_sessionId_and_seq")?;
    let Some(after) = after else { return first(w, &ix.all(), n) };
    let keys = keys_of(after, 2)?;
    let (session_id, seq) = (&keys[0], &keys[1]);
    let mut out = first(w, &ix.eq("sessionId", session_id.clone()).gt("seq", seq.clone()), n)?;
    if out.len() < n {
        out.extend(first(w, &ix.all().gt("sessionId", session_id.clone()), n - out.len())?);
    }
    Ok(out)
}

fn message_cursor(m: &Doc) -> String {
    json!([m["sessionId"], m["seq"]]).to_string()
}

/// One page of the walk. `read` fetches the next rows after a cursor, `weigh` says how much text a row
/// holds and `scrub_row` cleans one, answering whether it had to. A page ends at its row limit or its
/// text limit, and always holds at least one row, so a walk always moves on. TS: history.ts:457
fn rescrub_page(
    (cursor, limit): (Option<String>, f64),
    char_budget: usize,
    read: impl Fn(Option<&str>, usize) -> AppResult<Vec<Doc>>,
    cursor_of: fn(&Doc) -> String,
    weigh: impl Fn(&Doc) -> usize,
    scrub_row: impl Fn(&Doc) -> AppResult<bool>,
) -> AppResult<Value> {
    let rows = limit.floor().max(1.0).min(RESCRUB_ROWS as f64) as usize;
    let (mut scanned, mut changed, mut chars) = (0, 0, 0);
    let mut last = cursor;
    loop {
        let want = RESCRUB_READ.min(rows - scanned);
        let batch = read(last.as_deref(), want)?;
        for row in &batch {
            scanned += 1;
            last = Some(cursor_of(row));
            chars += weigh(row);
            if scrub_row(row)? {
                changed += 1;
            }
            if scanned >= rows || chars >= char_budget {
                return Ok(json!({ "scanned": scanned, "changed": changed, "nextCursor": last }));
            }
        }
        if batch.len() < want {
            return Ok(json!({ "scanned": scanned, "changed": changed, "nextCursor": null }));
        }
    }
}

#[derive(Deserialize)]
enum Stored {
    #[serde(rename = "historyMessages")]
    Messages,
    #[serde(rename = "historySessions")]
    Sessions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RescrubArgs {
    table: Stored,
    #[serde(deserialize_with = "required")]
    cursor: Option<String>,
    limit: f64,
    #[serde(default, deserialize_with = "optional")]
    dry_run: Option<bool>,
}

/// Takes the secrets out of one page of stored history: every message, and every session's title and
/// labels with its decisions. Resumable (the cursor is where the last page ended), idempotent (what is
/// clean is not written, so it keeps its row as it was) and bounded (a page is at most RESCRUB_ROWS rows
/// and RESCRUB_CHARS characters). It answers with counts and a cursor, never text. With `dryRun` it
/// counts and writes nothing. A session counts as changed when the session, its map row or any of its
/// decisions was. TS: history.ts:488 rescrub
pub(super) fn rescrub(_app: &App, w: &Write, a: Value) -> AppResult<Value> {
    rescrub_with_budget(w, a, RESCRUB_CHARS)
}

pub(super) fn rescrub_with_budget(w: &Write, a: Value, char_budget: usize) -> AppResult<Value> {
    let RescrubArgs { table, cursor, limit, dry_run } = args(a)?;
    let page = (cursor, limit);
    let dry = dry_run.unwrap_or(false);
    match table {
        Stored::Sessions => rescrub_page(
            page,
            char_budget,
            |after, n| sessions_after(w, after, n),
            session_cursor,
            |s| {
                LABEL_FIELDS
                    .iter()
                    .fold(opt_str(s, "searchText").map_or(0, js_len), |n, f| n + opt_str(s, f).map_or(0, js_len))
            },
            |s| scrub_session(w, s, dry),
        ),
        Stored::Messages => rescrub_page(
            page,
            char_budget,
            |after, n| messages_after(w, after, n),
            message_cursor,
            |m| js_len(str_of(m, "text")),
            |m| {
                let text = scrub(str_of(m, "text"));
                if text == str_of(m, "text") {
                    return Ok(false);
                }
                if !dry {
                    let mut patch = Doc::new();
                    patch.insert("text".into(), json!(text));
                    w.patch(Table::HistoryMessages, str_of(m, "_id"), patch)?;
                }
                Ok(true)
            },
        ),
    }
}
