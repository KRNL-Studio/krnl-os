//! Errors the app reports about itself (KOB-39). A port of hub/convex/clientErrors.ts. They come
//! from two places: the page's error boundaries, through `POST /api/client-error`, and an RPC call
//! that failed with a server error (`report`). Both land in `record`, so one error seen a hundred
//! times is one row with a count. What is kept is scrubbed first (`scrub`).
//!
//! The daily digest that tells owners about them (`digest`) is not here yet: it writes inbox items
//! through lib/notify.ts, which comes with chat's port. Its item, `digest_item`, is.

mod report;
mod scrub;

use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Index, Order, Write};
use serde_json::{json, Value};

use super::js::{js_len, js_number, js_slice};
use super::{fields, now_ms, str_of};
use crate::access::member_of;
use crate::rpc::Ctx;

pub(crate) use report::{handle, report_server_error, Reporting};
pub use scrub::{clean_message, clean_route, fingerprint_of};

/// The most rows the table keeps. Which goes when a new one comes is up to `record`.
/// TS: clientErrors.ts:16
pub const MAX_CLIENT_ERRORS: usize = 1000;
/// How many errors a digest names in its preview. Its title counts them all. TS: clientErrors.ts:21
pub const DIGEST_NAMED: usize = 3;
/// What an inbox item's preview keeps. TS: lib/notify.ts:21
const PREVIEW_MAX: i64 = 280;

/// One report: where it came from, what it says, and how many times it happened (more than one when
/// repeats of a server error were held back, `report`).
pub(crate) struct Report<'a> {
    pub source: &'static str,
    pub message: &'a str,
    pub route: &'a str,
    pub workspace_id: Option<&'a str>,
    pub commit: Option<&'a str>,
    pub count: u64,
}

/// The first `n` rows of a walk, as `.take(n)` reads them. These rows are the app's own bookkeeping,
/// read by no person, so no one's access decides which.
fn rows(walk: Walk<impl Iterator<Item = Doc>>, n: usize) -> Vec<Doc> {
    let nobody = Viewer { user_id: String::new(), memberships: HashMap::new() };
    walk.visible_take(&nobody, &|_: &Viewer, _: &Doc| true, n).into_iter().map(Visible::into_inner).collect()
}

fn index(name: &str) -> AppResult<&'static Index> {
    Ok(Index::get(Table::ClientErrors, name)?)
}

/// The workspace, when the reporter is a member of it. A report never names a workspace its sender
/// is not in. TS: clientErrors.ts:28
fn reporter_workspace<'a>(w: &Write, ctx: Option<&Ctx>, raw: Option<&'a str>) -> AppResult<Option<&'a str>> {
    let (Some(ctx), Some(id)) = (ctx, raw.filter(|id| krnl_core::id::is_id_of(id, Table::Workspaces))) else {
        return Ok(None);
    };
    Ok(member_of(ctx, w, id)?.map(|_| id))
}

/// Keep a report: a new row for an error not seen before, or one more count on the row of one that
/// was. `ctx` is the reporter, None for a server error or someone not signed in. TS: clientErrors.ts:33
pub(crate) fn record(w: &Write, ctx: Option<&Ctx>, report: &Report) -> AppResult<()> {
    let message = clean_message(report.message);
    let route = clean_route(report.route);
    let workspace_id = reporter_workspace(w, ctx, report.workspace_id)?;
    let fingerprint = fingerprint_of(report.source, workspace_id, &message, &route);
    let count = report.count.clamp(1, 100_000);
    let now = now_ms();
    let seen = rows(w.walk(&index("by_fingerprint")?.eq("fingerprint", fingerprint.clone()), Order::Asc, None)?, 1);
    if let Some(seen) = seen.first() {
        let total = seen.get("count").and_then(Value::as_f64).unwrap_or_default() + count as f64;
        let patch = json!({ "lastSeen": js_number(now), "count": js_number(total), "told": false });
        w.patch(Table::ClientErrors, str_of(seen, "_id"), fields(patch))?;
        return Ok(());
    }
    let mut row = fields(json!({
        "source": report.source,
        "fingerprint": fingerprint,
        "message": message,
        "route": route,
        "firstSeen": js_number(now),
        "lastSeen": js_number(now),
        "count": count,
        "told": false,
    }));
    if let Some(id) = workspace_id {
        row.insert("workspaceId".into(), json!(id));
    }
    if let Some(commit) = report.commit.filter(|c| !c.is_empty()) {
        row.insert("commit".into(), json!(js_slice(commit, 64)));
    }
    w.insert(Table::ClientErrors, row)?;
    // A new row can only push the table one over, so this is one read of the cap and one delete. The
    // row to go is the oldest one a digest has told owners all of, so new errors push out ones nobody
    // has heard of only when every row in the table is waiting for a digest: a thousand new kinds of
    // error in a day.
    let newest = rows(w.walk(&index("by_lastSeen")?.all(), Order::Desc, None)?, MAX_CLIENT_ERRORS + 1);
    if newest.len() > MAX_CLIENT_ERRORS {
        let told = rows(w.walk(&index("by_told_and_lastSeen")?.eq("told", true), Order::Asc, None)?, 1);
        let gone = told.first().unwrap_or(&newest[MAX_CLIENT_ERRORS]);
        w.delete(Table::ClientErrors, str_of(gone, "_id"))?;
    }
    Ok(())
}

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
pub fn digest_item(rows: &[Doc]) -> Value {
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

#[cfg(test)]
mod tests;
