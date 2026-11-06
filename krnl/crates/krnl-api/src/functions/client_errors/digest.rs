//! The daily digest (KOB-39): each workspace's owners hear, in one inbox item a day, about the
//! errors the app hit there (clientErrors.ts:97-217).

use std::collections::HashMap;

use krnl_core::access::Viewer;
use krnl_core::id::is_id_of;
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Index, Order, Write};
use serde_json::{json, Value};

use super::{index, rows, MAX_CLIENT_ERRORS};
use crate::functions::agent_api::shapes::iso;
use crate::functions::js::{js_len, js_number, js_trim};
use crate::functions::notify::{notify, owners_of, Notice};
use crate::functions::{fields, now_ms, str_of};
use crate::App;

/// The digest goes out once a day, at the first job run after this hour in UTC (08:30 in India).
/// TS: clientErrors.ts:19
pub(crate) const DIGEST_HOUR_UTC: i64 = 3;
/// How many workspaces one run tells. When more have errors, the next runs that day tell the rest,
/// five minutes apart. TS: clientErrors.ts:23
pub(crate) const DIGEST_BATCH: usize = 25;
/// How long the record of each day's digest is kept. TS: clientErrors.ts:25
const DIGEST_KEPT_DAYS: f64 = 90.0;
/// How many errors a digest names in its preview. Its title counts them all. TS: clientErrors.ts:21
pub(crate) const DIGEST_NAMED: usize = 3;
/// What an inbox item's preview keeps. TS: lib/notify.ts:21
pub(crate) const PREVIEW_MAX: i64 = 280;

const SEPARATOR: &str = " · ";

/// A whole number as `toLocaleString('en-GB')` writes it: 12,345.
fn en_gb(n: i64) -> String {
    let digits = n.unsigned_abs().to_string();
    let mut out = String::new();
    for (i, d) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(d);
    }
    if n < 0 {
        format!("-{out}")
    } else {
        out
    }
}

fn often(n: i64) -> String {
    if n == 1 {
        "once".into()
    } else {
        format!("{} times", en_gb(n))
    }
}

/// As much of `text` as fits in `units` UTF-16 units, ending in an ellipsis when cut, never half of
/// an emoji. TS: clientErrors.ts:97
fn clip(text: &str, units: i64) -> String {
    if js_len(text) as i64 <= units {
        return text.to_owned();
    }
    let mut out = String::new();
    let mut len = 0i64;
    for c in text.chars() {
        if len + c.len_utf16() as i64 > units - 1 {
            break;
        }
        out.push(c);
        len += c.len_utf16() as i64;
    }
    out + "…"
}

/// A server function's path as the RPC router accepts it (server/handler.ts isPublic): module, a
/// colon, a name. `/^[A-Za-z0-9_/]+:[A-Za-z0-9_]+$/`. TS: clientErrors.ts:13
fn function_path(route: &str) -> bool {
    let Some((module, name)) = route.split_once(':') else { return false };
    !module.is_empty()
        && !name.is_empty()
        && module.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '/')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// One line of a digest.
struct Line {
    head: String,
    message: Option<String>,
    times: i64,
}

/// What a digest says about an error. One that named a workspace was reported by a member of it,
/// and its owners see the page or function and the message. One that named none may come from
/// anyone, signed in or not, and both its message and a page's address are theirs to write, so it
/// shows only what the app names itself: the function, for a server error, when its path is one the
/// router accepts. The message of an error that named no workspace is in the table, for whoever runs
/// KRNL OS. TS: clientErrors.ts:114
fn line_of(row: &Doc) -> (String, String, Option<String>) {
    let (route, message) = (str_of(row, "route"), str_of(row, "message"));
    if row.get("workspaceId").and_then(Value::as_str).is_some_and(|w| !w.is_empty()) {
        (format!("{route}\n{message}"), route.to_owned(), Some(message.to_owned()))
    } else if str_of(row, "source") == "server" && function_path(route) {
        (format!("server\n{route}"), route.to_owned(), None)
    } else if str_of(row, "source") == "server" {
        ("server".into(), "a server function".into(), None)
    } else {
        ("page".into(), "a page outside a workspace".into(), None)
    }
}

fn whole(row: &Doc, field: &str) -> i64 {
    row.get(field).and_then(Value::as_f64).unwrap_or_default() as i64
}

/// One workspace's inbox item: how many errors and how often, and the most frequent ones by name.
/// TS: clientErrors.ts:124
pub(crate) fn digest_item(rows: &[Doc]) -> Value {
    let mut lines: Vec<(String, Line)> = Vec::new();
    for row in rows {
        let (key, head, message) = line_of(row);
        let at = match lines.iter().position(|(k, _)| *k == key) {
            Some(at) => at,
            None => {
                lines.push((key, Line { head, message, times: 0 }));
                lines.len() - 1
            }
        };
        lines[at].1.times += whole(row, "count") - whole(row, "digested");
    }
    let mut sorted: Vec<Line> = lines.into_iter().map(|(_, l)| l).collect();
    sorted.sort_by(|a, b| b.times.cmp(&a.times));
    let times: i64 = sorted.iter().map(|l| l.times).sum();
    let title = if rows.len() == 1 {
        format!("The app hit an error {}", often(times))
    } else {
        format!("The app hit {} errors, {} in all", en_gb(rows.len() as i64), often(times))
    };
    // The preview keeps PREVIEW_MAX characters, shared between the errors it names, so a long message
    // cannot push out the others.
    let named = &sorted[..sorted.len().min(DIGEST_NAMED)];
    let rest = if sorted.len() > named.len() {
        format!("and {} more", en_gb((sorted.len() - named.len()) as i64))
    } else {
        String::new()
    };
    let sep = js_len(SEPARATOR) as i64;
    let for_rest = if rest.is_empty() { 0 } else { js_len(&rest) as i64 + sep };
    let room = PREVIEW_MAX - for_rest - sep * (named.len() as i64 - 1);
    let each = if named.is_empty() { 0 } else { room.div_euclid(named.len() as i64) };
    let mut parts: Vec<String> = named
        .iter()
        .map(|l| {
            let said = l.message.as_ref().map_or(String::new(), |m| format!(": {m}"));
            clip(&format!("{} ({}){said}", l.head, often(l.times)), each)
        })
        .collect();
    if !rest.is_empty() {
        parts.push(rest);
    }
    json!({ "title": title, "preview": parts.join(SEPARATOR) })
}

/// `unownedTo`: the workspace whose owners hear of errors that name none, when
/// ATLAS_ERRORS_WORKSPACE holds a workspace's id. TS: clientErrors.ts:151
fn unowned_to(raw: Option<&str>) -> Option<&str> {
    let raw = js_trim(raw?);
    (!raw.is_empty() && is_id_of(raw, Table::Workspaces)).then_some(raw)
}

/// The job: /api/jobs runs it every five minutes (`functions::PERIODIC`), after the due jobs.
/// TS: clientErrors.ts:168, hub/server/handler.ts:427
pub(crate) fn digest_job(_app: &App, w: &Write, _args: Value) -> AppResult<Value> {
    digest(w, now_ms(), std::env::var("ATLAS_ERRORS_WORKSPACE").ok().as_deref())
}

/// `digest` at `now`, with ATLAS_ERRORS_WORKSPACE's value. Tell each workspace's owners about the
/// errors the app hit since the last digest, in one inbox item: each error (one fingerprint) once,
/// with how often it happened since. Errors that name no workspace go to the owners of
/// ATLAS_ERRORS_WORKSPACE, when it is set, and are only in the table when it is not. A day without
/// new errors sends nothing.
///
/// From the first run after DIGEST_HOUR_UTC each day, each run tells up to DIGEST_BATCH workspaces
/// that have errors waiting and have not been told today, and the day's record keeps which have.
/// Once a run finds none left beyond its batch, the day is done and runs answer null until the next
/// day. A workspace is told at most once a day: errors it has after that wait for tomorrow's digest,
/// whole. TS: clientErrors.ts:168
pub(crate) fn digest(w: &Write, now: f64, errors_workspace: Option<&str>) -> AppResult<Value> {
    // `new Date(now).getUTCHours()` and `toISOString().slice(0, 10)`.
    let at = iso(now)?;
    let hour: i64 = at[11..13].parse().unwrap_or_default();
    if hour < DIGEST_HOUR_UTC {
        return Ok(Value::Null);
    }
    let day = &at[..10];
    let by_day = Index::get(Table::ErrorDigests, "by_day")?;
    let run = rows(w.walk(&by_day.eq("day", day), Order::Asc, None)?, 1).into_iter().next();
    if run.as_ref().is_some_and(|r| r.contains_key("finishedAt")) {
        return Ok(Value::Null);
    }
    // A Set: each workspace once, in the order it was told.
    let mut told_today: Vec<String> = Vec::new();
    for id in run.as_ref().and_then(|r| r.get("told")).and_then(Value::as_array).into_iter().flatten() {
        if let Some(id) = id.as_str().filter(|id| !told_today.iter().any(|t| t == id)) {
            told_today.push(id.to_owned());
        }
    }

    // The errors with something untold: marked so since the digest began, and unmarked from before
    // it. The table never holds more than MAX_CLIENT_ERRORS rows, so this reads at most all of it.
    let mut fresh = Vec::new();
    for told in [json!(false), Value::Null] {
        fresh.extend(rows(
            w.walk(&index("by_told_and_lastSeen")?.eq("told", told), Order::Asc, None)?,
            MAX_CLIENT_ERRORS,
        ));
    }
    let unowned = unowned_to(errors_workspace);
    // A Map: each workspace once, in the order its first error was read.
    let mut waiting: Vec<(String, Vec<Doc>)> = Vec::new();
    // With no one to tell, an error still counts as told, so setting ATLAS_ERRORS_WORKSPACE later
    // does not bring back months of old ones as if they were new.
    let mut told: Vec<Doc> = Vec::new();
    for row in fresh {
        let to = row.get("workspaceId").and_then(Value::as_str).map(str::to_owned).or(unowned.map(str::to_owned));
        match to {
            None => told.push(row),
            Some(to) if !told_today.contains(&to) => match waiting.iter_mut().find(|(ws, _)| *ws == to) {
                Some((_, rows)) => rows.push(row),
                None => waiting.push((to, vec![row])),
            },
            Some(_) => {}
        }
    }

    let nobody = Viewer { user_id: String::new(), memberships: HashMap::new() };
    let mut recipients = 0;
    for (workspace_id, rows) in waiting.iter().take(DIGEST_BATCH) {
        told.extend(rows.iter().cloned());
        if !told_today.contains(workspace_id) {
            told_today.push(workspace_id.clone());
        }
        if w.get(Table::Workspaces, workspace_id)?.is_none() {
            continue;
        }
        let item = digest_item(rows);
        for owner in owners_of(w, workspace_id)? {
            let n = Notice {
                workspace_id: workspace_id.clone(),
                kind: "errors",
                title: item.get("title").and_then(Value::as_str).unwrap_or_default().to_owned(),
                preview: item.get("preview").and_then(Value::as_str).map(str::to_owned),
                ..Notice::default()
            };
            notify(w, &nobody, str_of(&owner, "_id"), n)?;
            recipients += 1;
        }
    }
    for row in &told {
        let patch = json!({ "digested": row.get("count").cloned().unwrap_or(Value::Null), "told": true });
        w.patch(Table::ClientErrors, str_of(row, "_id"), fields(patch))?;
    }

    let finished = waiting.len() <= DIGEST_BATCH;
    let errors =
        run.as_ref().and_then(|r| r.get("errors")).and_then(Value::as_f64).unwrap_or_default() + told.len() as f64;
    let mut state = fields(json!({ "errors": js_number(errors), "told": told_today }));
    if finished {
        state.insert("finishedAt".into(), js_number(now));
    }
    match &run {
        Some(run) => {
            w.patch(Table::ErrorDigests, str_of(run, "_id"), state)?;
        }
        None => {
            let mut row = fields(json!({ "day": day, "startedAt": js_number(now) }));
            row.extend(state);
            w.insert(Table::ErrorDigests, row)?;
            let kept = iso(now - DIGEST_KEPT_DAYS * 24.0 * 60.0 * 60_000.0)?;
            let old = rows(w.walk(&by_day.all().lt("day", &kept[..10]), Order::Asc, None)?, 10);
            for row in old {
                w.delete(Table::ErrorDigests, str_of(&row, "_id"))?;
            }
        }
    }
    Ok(json!({ "errors": told.len(), "recipients": recipients, "finished": finished }))
}
