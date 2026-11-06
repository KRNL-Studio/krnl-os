//! The daily digest's inbox item (clientErrors.ts:97-150). The digest that sends it (`digest`)
//! writes through lib/notify.ts, which is not here yet, so until it is only the tests use this.
#![cfg_attr(not(test), allow(dead_code))]

use krnl_store::Doc;
use serde_json::{json, Value};

use crate::functions::js::js_len;
use crate::functions::str_of;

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
