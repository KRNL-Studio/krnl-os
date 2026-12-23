//! The agent API's history actions (agentApi.ts:2096-2127): `history_search` and `history_session`.
//! History belongs to the person whose key this is, never to the workspace: the only way from the
//! agent to its owner is `history_owner`, which refuses runs, invited keys and workspace keys.

use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde_json::{json, Map, Value};

use super::args::{js_to_number, need, str, Args};
use super::shapes::iso;
use crate::access::sealed_run;
use crate::functions::history::{history_owner, owner, search_history, search_labels, session_window, Facets};
use crate::functions::js::js_number;
use crate::rpc::Ctx;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// TS `need(a, k, max)`: text the call must give, within `max`.
fn need_within<'a>(a: &'a Args, k: &str, max: usize) -> AppResult<&'a str> {
    str(a, k, max)?.ok_or_else(|| bad(format!("{k} is required")))
}

/// `Number(x) || otherwise`.
fn number_or(n: f64, otherwise: f64) -> f64 {
    if n == 0.0 || n.is_nan() {
        otherwise
    } else {
        n
    }
}

/// History is the device owner's, never the workspace's: the only way to its owner is
/// `history_owner`. TS: agentApi.ts:264 historyOwnerOf
fn history_owner_of(ctx: &Ctx, r: &Read, me: &Doc) -> AppResult<String> {
    let key_id = me.get("agent").and_then(|a| a.get("keyId")).and_then(Value::as_str).unwrap_or_default();
    // TS reads the key with `!`: an agent without one is a broken row, not a refusal.
    let key = r
        .get(Table::ApiKeys, key_id)?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("TypeError: an agent's key {key_id:?} is missing")))?;
    history_owner(ctx, r, &key, sealed_run(ctx, me).as_ref())
}

/// An object of the fields given, leaving out those that are not there, as JSON leaves out
/// `undefined`. The store holds no null, so a null here is a field the row did not have.
fn fields(pairs: &[(&str, Option<&Value>)]) -> Value {
    let mut out = Map::new();
    for (k, v) in pairs {
        if let Some(v) = v.filter(|v| !v.is_null()) {
            out.insert((*k).to_owned(), v.clone());
        }
    }
    Value::Object(out)
}

/// `new Date(x).toISOString()` of a field.
fn iso_of(row: &Value, field: &str) -> AppResult<Value> {
    Ok(json!(iso(row.get(field).and_then(Value::as_f64).unwrap_or(f64::NAN))?))
}

fn rows(v: Vec<Visible<Value>>) -> Visible<Vec<Value>> {
    Visible::from_rows(v).flatten()
}

/// TS: agentApi.ts:2097 history_search
pub fn history_search(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let user = history_owner_of(ctx, r, me)?;
    let viewer = owner(&user);
    let q = need_within(a, "query", 200)?.to_owned();
    let project = str(a, "project", 120)?.map(str::to_owned);
    let source = str(a, "source", 20)?.map(str::to_owned);
    let facets = Facets {
        project: project.clone(),
        kind: str(a, "kind", 40)?.map(str::to_owned),
        outcome: str(a, "outcome", 40)?.map(str::to_owned),
        topic: str(a, "topic", 60)?.map(str::to_owned),
    };
    let limit = number_or(js_to_number(a.get("limit")), 10.0).min(25.0);
    let hits = search_history(r, &viewer, &q, source.as_deref(), &facets, Some(limit))?;
    // searchLabels is given the words and the project only.
    let (sessions, items) = search_labels(r, &viewer, &q, &Facets { project, ..Facets::default() })?;
    let mut failed = None;
    let mut iso_or_fail = |row: &Value, field: &str| match iso_of(row, field) {
        Ok(v) => Some(v),
        Err(e) => {
            failed.get_or_insert(e);
            None
        }
    };
    let out = rows(hits).zip(rows(sessions)).zip(rows(items)).map(|((hits, sessions), items)| {
        let passages: Vec<Value> = hits
            .iter()
            .map(|h| {
                let at = iso_or_fail(h, "at");
                fields(&[
                    ("session", h.get("sessionId")),
                    ("seq", h.get("seq")),
                    ("title", h.get("title")),
                    ("project", h.get("project")),
                    ("source", h.get("source")),
                    ("role", h.get("role")),
                    ("at", at.as_ref()),
                    ("text", h.get("text")),
                ])
            })
            .collect();
        let sessions: Vec<Value> = sessions
            .iter()
            .map(|x| {
                let at = iso_or_fail(x, "endedAt");
                fields(&[
                    ("session", x.get("sessionId")),
                    ("title", x.get("title")),
                    ("project", x.get("project")),
                    ("summary", x.get("summary")),
                    ("kind", x.get("kind")),
                    ("outcome", x.get("outcome")),
                    ("topic", x.get("topic")),
                    ("at", at.as_ref()),
                ])
            })
            .collect();
        let work: Vec<Value> = items
            .iter()
            .map(|i| {
                fields(&[
                    ("session", i.get("sessionId")),
                    ("seq", i.get("seq")),
                    ("type", i.get("type")),
                    ("text", i.get("text")),
                    ("state", i.get("state")),
                    ("title", i.get("title")),
                    ("project", i.get("project")),
                ])
            })
            .collect();
        json!({ "passages": passages, "sessions": sessions, "decisionsAndOpenWork": work })
    });
    match failed {
        Some(e) => Err(e),
        None => Ok(out),
    }
}

/// The most bytes of message text one `history_session` answer carries. TS: agentApi.ts:2116
const THREAD_BYTES: usize = 2 * 1024 * 1024;

/// TS: agentApi.ts:2109 history_session
pub fn history_session(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let user = history_owner_of(ctx, r, me)?;
    let viewer = owner(&user);
    let session_id = need(a, "id")?;
    let window = if is_id_of(session_id, Table::HistorySessions) {
        let from = number_or(js_to_number(a.get("from")), 0.0);
        let limit = number_or(js_to_number(a.get("limit")), 30.0).min(60.0);
        session_window(r, &viewer, session_id, from, limit)?
    } else {
        Visible::empty()
    };
    if window.get().is_null() {
        return Err(AppError::app("not_found", "No such history session"));
    }
    let mut failed = None;
    let out = window.map(|w| {
        let session = &w["session"];
        let messages = w["messages"].as_array().cloned().unwrap_or_default();
        let mut bytes = 0;
        let mut thread = Vec::new();
        for m in &messages {
            let size = m.get("text").and_then(Value::as_str).map_or(0, str::len);
            if !thread.is_empty() && bytes + size > THREAD_BYTES {
                break;
            }
            let at = match iso_of(m, "at") {
                Ok(at) => at,
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            };
            thread.push(fields(&[
                ("seq", m.get("seq")),
                ("role", m.get("role")),
                ("at", Some(&at)),
                ("text", m.get("text")),
            ]));
            bytes += size;
        }
        let from = w["from"].as_f64().unwrap_or(0.0);
        let next_from = match thread.last() {
            Some(last) => last["seq"].as_f64().unwrap_or(f64::NAN) + 1.0,
            None => from,
        };
        let count = session.get("messageCount").and_then(Value::as_f64).unwrap_or(f64::NAN);
        let mut out = fields(&[
            ("title", session.get("title")),
            ("project", session.get("project")),
            ("source", session.get("source")),
            ("summary", session.get("summary")),
            ("decisionsAndOpenWork", w.get("items")),
            ("messages", session.get("messageCount")),
            ("from", w.get("from")),
        ]);
        out["thread"] = json!(thread);
        out["nextFrom"] = js_number(next_from);
        // A window can come back short because of its byte budget; it is the end only when nothing follows it.
        out["isDone"] = json!(messages.is_empty() || next_from >= count);
        out
    });
    match failed {
        Some(e) => Err(e),
        None => Ok(out),
    }
}
