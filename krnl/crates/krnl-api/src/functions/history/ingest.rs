//! Adding messages to sessions, from the CLI (`ingestWithKey`) and from an export uploaded in the
//! browser (`historyWeb:ingestMine`). TS: history.ts:23-143

use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Order, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::{
    bad_request, cut, index, number, owner, plain, project_of, scrub, session_by, sync_node, take_count, walk_own, Cut,
    V,
};
use crate::functions::args::optional;
use crate::functions::js::js_number;
use crate::functions::{fields, str_of};

/// `role`. TS: history.ts:25
const ROLE: V = V::Union(&[V::Literal("user"), V::Literal("assistant")]);

/// A session's messages. TS: history.ts:38
pub(crate) const MESSAGES: V =
    V::Array(&V::Object(&[("role", false, ROLE), ("at", false, V::Number), ("text", false, V::String)]));

/// `sessionIn`. TS: history.ts:27-39
pub(super) const SESSION_IN: V = V::Object(&[
    ("source", false, V::String),
    ("id", false, V::String),
    ("parent", true, V::String),
    ("automated", true, V::Boolean),
    ("title", true, V::String),
    ("project", true, V::String),
    ("cwd", true, V::String),
    ("branch", true, V::String),
    ("startedAt", false, V::Number),
    ("from", false, V::Number),
    ("messages", false, MESSAGES),
]);

/// Largest message, in UTF-8 bytes. TS: history.ts:23
const TEXT_MAX: usize = 1024 * 1024;
/// Most messages in one call. TS: history.ts:24
const BATCH_MAX: usize = 600;

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

impl Role {
    pub fn name(self) -> &'static str {
        match self {
            Role::User => "user",
            Role::Assistant => "assistant",
        }
    }
}

#[derive(Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct MessageIn {
    pub role: Role,
    pub at: f64,
    pub text: String,
}

/// A session as the CLI sends it (`sessionIn`). TS: history.ts:27
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionIn {
    pub source: String,
    pub id: String,
    #[serde(default, deserialize_with = "optional")]
    pub parent: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub automated: Option<bool>,
    #[serde(default, deserialize_with = "optional")]
    pub title: Option<String>,
    /// Exports have no folder; they name their source.
    #[serde(default, deserialize_with = "optional")]
    pub project: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub cwd: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub branch: Option<String>,
    pub started_at: f64,
    /// The seq of `messages[0]`.
    pub from: f64,
    pub messages: Vec<MessageIn>,
}

/// Add messages to sessions. Idempotent: a message the server already holds is skipped, and a batch
/// that starts beyond what the server holds is refused (the client learns the count and starts again
/// from there). TS: history.ts:64 ingest
pub fn ingest(w: &Write, user_id: &str, received: Vec<SessionIn>) -> AppResult<Value> {
    if received.iter().map(|s| s.messages.len()).sum::<usize>() > BATCH_MAX {
        return Err(bad_request(format!("At most {BATCH_MAX} messages per call")));
    }
    if received.iter().flat_map(|s| &s.messages).any(|m| m.text.len() > TEXT_MAX) {
        return Err(bad_request("A history message exceeds 1 MiB; split it before importing"));
    }
    // The importer and the browser take secrets out before sending, but this is what keeps one out of
    // the database. Everything below, the comparison with what is held included, sees the cleaned text.
    let sessions: Vec<SessionIn> = received
        .into_iter()
        .map(|mut s| {
            s.title = s.title.as_deref().map(scrub);
            for m in &mut s.messages {
                m.text = scrub(&m.text);
            }
            s
        })
        .collect();
    let viewer = owner(user_id);
    let mut out = Vec::with_capacity(sessions.len());
    for s in &sessions {
        // A cut through a two-unit character looks up its U+FFFD form, and fails the call when stored.
        let (source, source_id) = (cut(&s.source, 20), cut(&s.id, 80));
        let row = match session_by(w, &viewer, &source.lookup(), &source_id.lookup())? {
            Some(row) => row.into_inner(),
            None => {
                let id = w.insert(Table::HistorySessions, new_session(user_id, s, source, source_id)?)?;
                w.get(Table::HistorySessions, &id)?.ok_or_else(|| anyhow::anyhow!("historySessions {id} is gone"))?
            }
        };
        let session_id = str_of(&row, "_id").to_owned();
        let held_count = number(&row, "messageCount");
        if s.from > held_count {
            out.push(json!({ "id": s.id, "count": js_number(held_count) }));
            continue;
        }
        // The incoming messages the server already holds must be the same messages. A branch that was
        // regenerated or switched since the last import is left as it is and reported; it is never
        // appended onto a different earlier branch, and it does not stop the rest of the batch.
        let shared = held_count.min(s.from + s.messages.len() as f64) - s.from;
        if shared > 0.0 {
            let range = index(Table::HistoryMessages, "by_sessionId_and_seq")?
                .eq("sessionId", session_id.as_str())
                .gte("seq", js_number(s.from));
            let held = plain(walk_own(w, &viewer, &range, Order::Asc, take_count(shared)?)?);
            // What is held may have been saved before a rule existed, so it is compared as it would be
            // saved now. TS: history.ts:117
            let differs = held
                .iter()
                .zip(&s.messages)
                .any(|(m, sent)| str_of(m, "role") != sent.role.name() || scrub(str_of(m, "text")) != sent.text);
            if differs {
                out.push(json!({ "id": s.id, "count": js_number(held_count), "changed": true }));
                continue;
            }
        }
        // `slice` takes a fraction toward zero. TS: history.ts:122
        let start = ((held_count - s.from).trunc() as usize).min(s.messages.len());
        let fresh = &s.messages[start..];
        let mut ended_at = number(&row, "endedAt");
        for (i, m) in fresh.iter().enumerate() {
            w.insert(
                Table::HistoryMessages,
                fields(json!({ "userId": user_id, "sessionId": session_id, "seq": js_number(held_count + i as f64),
                               "role": m.role.name(), "at": js_number(m.at), "text": m.text,
                               "project": row["project"], "source": row["source"] })),
            )?;
            ended_at = ended_at.max(m.at);
        }
        let count = held_count + fresh.len() as f64;
        if !fresh.is_empty() {
            let started_at = number(&row, "startedAt").min(s.started_at);
            w.patch(
                Table::HistorySessions,
                &session_id,
                fields(json!({ "messageCount": js_number(count), "endedAt": js_number(ended_at),
                               "startedAt": js_number(started_at) })),
            )?;
        }
        if !fresh.is_empty() || s.from == 0.0 {
            sync_node(w, &session_id)?;
        }
        out.push(json!({ "id": s.id, "count": js_number(count) }));
    }
    Ok(Value::Array(out))
}

/// The row a session the server has not seen starts as. Each field today cuts to length is cut as it
/// cuts it, and one cut through a two-unit character cannot be stored. TS: history.ts:86
fn new_session(user_id: &str, s: &SessionIn, source: Cut, source_id: Cut) -> AppResult<Doc> {
    let project = match s.project.as_deref().map(|p| cut(p, 60)) {
        Some(p) if !p.is_empty() => p.stored("historySessions.project")?.to_owned(),
        _ => project_of(s.cwd.as_deref()),
    };
    let title = cut(s.title.as_deref().filter(|t| !t.is_empty()).unwrap_or("Untitled"), 160);
    let title = title.stored("historySessions.title")?;
    let mut row = fields(json!({
        "userId": user_id, "source": source.stored("historySessions.source")?,
        "sourceId": source_id.stored("historySessions.sourceId")?, "title": title, "project": project,
        "startedAt": js_number(s.started_at), "endedAt": js_number(s.started_at), "messageCount": 0, "searchText": title,
    }));
    if let Some(cwd) = &s.cwd {
        row.insert("cwd".into(), json!(cut(cwd, 300).stored("historySessions.cwd")?));
    }
    if let Some(branch) = &s.branch {
        row.insert("branch".into(), json!(cut(branch, 100).stored("historySessions.branch")?));
    }
    if s.automated == Some(true) {
        row.insert("automated".into(), json!(true));
        if let Some(parent) = &s.parent {
            row.insert("parent".into(), json!(cut(parent, 80).stored("historySessions.parent")?));
        }
    }
    Ok(row)
}
