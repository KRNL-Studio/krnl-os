//! Live feeds for agents (hub/convex/agentLive.ts). A device holds one subscription (the runner, or
//! atlas-feed.mjs) instead of every session polling: a query re-runs only when something it read
//! changes, so an idle workspace costs nothing.
//!
//! These are public queries that take the device key itself; it is hashed here and checked exactly
//! as the agent API checks it. Nothing in them writes. `sessionPush` lists new inbox items routed
//! to one session, from senders allowed to push. `runnerWatch` checks its key and is unported until KOB-359.

use std::cell::{Cell, RefCell};

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{unported, AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::{existing_agent, feed_messages, Feed};
use super::agent_dispatch::sha256_hex;
use super::args::{args, optional};
use super::js::{js_slice, truthy};
use super::session_route::may_push;
use super::{Functions, Run};
use crate::access::{access, in_workspace, unique, viewer_for, WORKSPACE_KEY_NO_DEVICE};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("agentLive:feed", Run::Query(feed)),
    ("agentLive:runnerWatch", Run::Query(runner_watch)),
    ("agentLive:sessionPush", Run::Query(session_push)),
];

/// The key and the member a live query's token and agent name are. The member must have called
/// before. TS: agentLive.ts:16 liveAgent
pub(crate) fn live_agent(r: &Read, token: &str, agent: &str, runner: bool) -> AppResult<(Doc, Doc)> {
    let (key, me) = existing_agent(r, &sha256_hex(token), agent, runner)?;
    if runner && truthy(key.get("scope")) {
        return Err(AppError::app("forbidden", WORKSPACE_KEY_NO_DEVICE));
    }
    let me =
        me.ok_or_else(|| AppError::app("not_found", format!("Call checkin once as \"{agent}\" before subscribing")))?;
    Ok((key, me))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RunnerWatchArgs {
    token: String,
    agent: String,
    #[allow(dead_code, reason = "runnerWork ignores it today too (`_device`)")]
    device: String,
}

/// Work waiting for this device. The key is checked as today, so a bad or workspace key is refused
/// the same way; the work itself (runnerWork) is unported until KOB-359. TS: agentLive.ts:37 runnerWatch
fn runner_watch(_: &Ctx, r: &Read, a: Value) -> Reply {
    let RunnerWatchArgs { token, agent, .. } = args(a)?;
    live_agent(r, &token, &agent, true)?;
    unported!("agentLive:runnerWatch (KOB-359)");
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FeedArgs {
    token: String,
    agent: String,
    #[serde(default, deserialize_with = "optional")]
    project: Option<String>,
    since: f64,
    #[serde(default, deserialize_with = "optional")]
    max_text: Option<f64>,
}

/// Messages newer than `since` (ms) in a project's channels, or everywhere the agent can see. The
/// client moves `since` forward as messages arrive, so each run reads only what is new.
/// TS: agentLive.ts:25 feed
fn feed(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let FeedArgs { token, agent, project, since, max_text } = args(a)?;
    let (_, me) = live_agent(r, &token, &agent, false)?;
    // `Math.min(Math.max(a.maxText ?? 2000, 200), 20000)`
    let max_text = max_text.unwrap_or(2000.0).clamp(200.0, 20000.0);
    feed_messages(ctx, r, &me, &Feed { project: project.as_deref(), since, limit: 50.0, max_text })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionPushArgs {
    token: String,
    agent: String,
    session: String,
    since: f64,
}

/// The PREVIEW of a pushed item: a pointer, not the whole message. The session reads the rest through the tools.
/// TS: agentLive.ts:80 PUSH_PREVIEW
const PUSH_PREVIEW: usize = 200;

/// New inbox items for one running session that may be pushed into it (KOB-15): routed to that session
/// (lib/sessionRoute.ts), not done, newer than `since`, and from someone allowed to push. The MCP server in the
/// session follows this and posts each batch into its session. Only ids and short previews come back.
/// TS: agentLive.ts:85 sessionPush
fn session_push(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let SessionPushArgs { token, agent, session, since } = args(a)?;
    let (key, me) = live_agent(r, &token, &agent, false)?;
    let session = unique(r, Table::LiveSessions, &[("agentId", me["_id"].clone()), ("cliSessionId", json!(session))])?;
    let Some(session) = session else { return Ok(Visible::empty().map(|_: Value| json!([]))) };
    let ac = access(ctx, r, &me);
    let range = Index::get(Table::Notifications, "by_recipientId_and_doneAt")?
        .eq("recipientId", me["_id"].clone())
        .eq("doneAt", Value::Null);
    // The store cannot bound `_creationTime` in a range. In ascending order this skips exactly what
    // `.gt('_creationTime', since)` leaves out, before the budget counts any rows.
    let walk = r
        .walk(&range, Order::Asc, None)?
        .filter(|n| n.get("_creationTime").and_then(Value::as_f64).is_some_and(|at| at > since));
    let rows = take_visible(walk, &viewer_for(&me), 20, 500, |n| {
        Ok(n.get("sessionId") == session.get("_id")
            && ac.sees_notice(n)?
            && may_push(r, &key, n.get("actorId").and_then(Value::as_str))?)
    })?;
    let out = rows
        .into_iter()
        .map(|row| {
            row.map(|n| {
                let mut item = super::fields(json!({
                    "id": n["_id"], "at": n["_creationTime"], "kind": n["kind"], "title": n["title"],
                }));
                if let Some(preview) = n.get("preview").filter(|p| truthy(Some(p))) {
                    item.insert("preview".into(), json!(js_slice(preview.as_str().unwrap_or_default(), PUSH_PREVIEW)));
                }
                for field in ["messageId", "issueId"] {
                    if let Some(value) = n.get(field).filter(|v| truthy(Some(v))) {
                        item.insert(field.into(), value.clone());
                    }
                }
                Value::Object(item)
            })
        })
        .collect();
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// The same as inbox.rs's private `take_visible`: up to `limit` accepted rows within `budget`,
/// failing the call when a check fails. TS: lib/scan.ts:12 takeVisible
fn take_visible(
    walk: Walk<impl Iterator<Item = Doc>>,
    viewer: &Viewer,
    limit: usize,
    budget: usize,
    keep: impl Fn(&Doc) -> AppResult<bool>,
) -> AppResult<Vec<Visible<Doc>>> {
    let read = Cell::new(0usize);
    let failed: RefCell<Option<AppError>> = RefCell::new(None);
    // The walk ends once `budget` rows are read, or at the first check that fails, as a thrown error
    // ends `takeVisible`. A full page still checks the rows after it until one passes, as today's does.
    let walk = walk.take_while(|_| {
        let n = read.get();
        read.set(n + 1);
        failed.borrow().is_none() && n < budget
    });
    let (rows, _) = walk.visible_page(
        viewer,
        &|v: &Viewer, d: &Doc| {
            in_workspace(v, d)
                && keep(d).unwrap_or_else(|e| {
                    *failed.borrow_mut() = Some(e);
                    false
                })
        },
        limit,
    );
    match failed.into_inner() {
        Some(e) => Err(e),
        None => Ok(rows),
    }
}

#[cfg(test)]
mod tests;
