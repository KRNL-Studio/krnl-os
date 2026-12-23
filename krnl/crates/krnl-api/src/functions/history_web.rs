//! What the History pages need from the browser: all of the map's decisions and open work in one read,
//! and an import you do yourself by uploading an account export (claude.ai, ChatGPT). The CLI's own path
//! is in history.rs; both end in the same idempotent `ingest`. A port of hub/convex/historyWeb.ts.

use krnl_core::access::Visible;
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::Value;

use super::args::{args, no_args, optional};
use super::history::{cut, index, ingest, map_item, owner, validate, walk_own, MessageIn, SessionIn, MESSAGES, V};
use super::{str_of, Functions, Run};
use crate::access::require_personal_data;
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("historyWeb:mapItemsAll", Run::Query(map_items_all)),
    ("historyWeb:importedCounts", Run::Query(imported_counts)),
    ("historyWeb:ingestMine", Run::Mutation(ingest_mine)),
];

const MAP_SESSIONS: usize = 4000;
const MAP_ITEMS: usize = 4000;
const SESSIONS_PER_READ: usize = 50;
const ITEMS_PER_SESSION: usize = 200;

/// Decisions and open work of the sessions the map draws, for the map (text cut short; the full text
/// is in the session). Items are read for the same newest sessions the map shows, newest first, so the
/// two windows agree. TS: historyWeb.ts:21 mapItemsAll
fn map_items_all(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    no_args(a)?;
    let user = require_personal_data(ctx, r)?;
    let viewer = owner(str_of(&user, "_id"));
    let nodes = index(Table::HistoryNodes, "by_userId_and_endedAt")?.eq("userId", viewer.user_id.as_str());
    let sessions = walk_own(r, &viewer, &nodes, Order::Desc, MAP_SESSIONS)?;
    let by_session = index(Table::HistoryItems, "by_sessionId")?;
    let mut out: Vec<Visible<Doc>> = Vec::new();
    for read in sessions.chunks(SESSIONS_PER_READ) {
        if out.len() >= MAP_ITEMS {
            break;
        }
        // A batch is read whole before any of it is kept, as `Promise.all` reads it.
        let mut batch = Vec::new();
        for s in read {
            let range = by_session.eq("sessionId", str_of(s.get(), "sessionId"));
            batch.push(walk_own(r, &viewer, &range, Order::Asc, ITEMS_PER_SESSION)?);
        }
        for items in batch {
            let room = MAP_ITEMS - out.len();
            out.extend(items.into_iter().take(room));
        }
    }
    Ok(Visible::from_rows(out).flatten().map(|items| Value::Array(items.iter().map(map_item).collect())))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CountsArgs {
    source: String,
}

/// How many messages the server already holds of each conversation imported from an export.
/// TS: historyWeb.ts:40 importedCounts
fn imported_counts(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let CountsArgs { source } = args(a)?;
    let user = require_personal_data(ctx, r)?;
    let viewer = owner(str_of(&user, "_id"));
    let range = index(Table::HistorySessions, "by_userId_and_source_and_sourceId")?
        .eq("userId", viewer.user_id.as_str())
        .eq("source", cut(&source, 20).lookup().as_ref());
    let rows = walk_own(r, &viewer, &range, Order::Asc, 8000)?;
    Ok(Visible::from_rows(rows).flatten().map(|rows| {
        let counts = rows.iter().map(|s| {
            let mut out = Doc::new();
            for (to, from) in [("id", "sourceId"), ("count", "messageCount")] {
                if let Some(v) = s.get(from) {
                    out.insert(to.into(), v.clone());
                }
            }
            Value::Object(out)
        });
        Value::Array(counts.collect())
    }))
}

/// A conversation from an account export, as the browser sends it: no folder, branch or parent.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WebSession {
    source: String,
    id: String,
    #[serde(default, deserialize_with = "optional")]
    title: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    project: Option<String>,
    started_at: f64,
    from: f64,
    messages: Vec<MessageIn>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IngestArgs {
    sessions: Vec<WebSession>,
}

/// TS: historyWeb.ts:56-68
const INGEST_MINE: V = V::Object(&[(
    "sessions",
    false,
    V::Array(&V::Object(&[
        ("source", false, V::String),
        ("id", false, V::String),
        ("title", true, V::String),
        ("project", true, V::String),
        ("startedAt", false, V::Number),
        ("from", false, V::Number),
        ("messages", false, MESSAGES),
    ])),
)]);

/// The same as the CLI's upload, as the signed-in user. Idempotent: what the server holds is skipped.
/// TS: historyWeb.ts:54 ingestMine
fn ingest_mine(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    validate(&INGEST_MINE, &a, "")?;
    let IngestArgs { sessions } = args(a)?;
    let user = require_personal_data(ctx, w)?;
    let sessions = sessions
        .into_iter()
        .map(|s| SessionIn {
            source: s.source,
            id: s.id,
            parent: None,
            automated: None,
            title: s.title,
            project: s.project,
            cwd: None,
            branch: None,
            started_at: s.started_at,
            from: s.from,
            messages: s.messages,
        })
        .collect();
    ingest(w, str_of(&user, "_id"), sessions)
}
