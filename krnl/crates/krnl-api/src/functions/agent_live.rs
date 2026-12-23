//! Live feeds for agents (hub/convex/agentLive.ts). A device holds one subscription (the runner, or
//! atlas-feed.mjs) instead of every session polling: a query re-runs only when something it read
//! changes, so an idle workspace costs nothing.
//!
//! These are public queries that take the device key itself; it is hashed here and checked exactly
//! as the agent API checks it. Nothing in them writes. `sessionPush` lists new inbox items routed
//! to one session, from senders allowed to push. `runnerWatch` lists the ids of the work waiting for a
//! device's runner, which then calls runner_poll.

use std::cell::{Cell, RefCell};

use krnl_core::access::{check, Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::{existing_agent, feed_messages, fits_device, still_visible, Feed, Take};
use super::agent_dispatch::sha256_hex;
use super::agents::local_authority;
use super::args::{args, optional};
use super::js::{js_number, js_slice, truthy};
use super::live_sessions::by_cli_session;
use super::run_policy::{moved_run_refusal, starters_live};
use super::session_route::may_push;
use super::{now_ms, str_of};
use super::{Functions, Run};
use crate::access::{
    access, folders_of, in_workspace, key_agents, named_runner_agents, viewer_for, WORKSPACE_KEY_NO_DEVICE,
};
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
    #[serde(default, deserialize_with = "optional")]
    agents: Option<Vec<String>>,
}

/// Work waiting for this device: queued runs for its agents, its runs someone cancelled, and when
/// someone last pressed Update for it (agents.requestKitUpdate). Only ids come back. The runner claims
/// a `direct` one at once, and calls runner_poll to fetch and claim the others. TS: agentLive.ts:37 runnerWatch
fn runner_watch(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let RunnerWatchArgs { token, agent, agents, .. } = args(a)?;
    // The runner subscribes under its device's first agent, which may be archived: the device's others carry on.
    let (key, me) = live_agent(r, &token, &agent, true)?;
    runner_work(ctx, r, &key, &me, agents.as_deref())
}

/// What runnerWatch returns. TS: agentLive.ts:52 runnerWork
pub(crate) fn runner_work(ctx: &Ctx, r: &Read, key: &Doc, me: &Doc, names: Option<&[String]>) -> Reply {
    let viewer = viewer_for(me);
    let agents = if let Some(names) = names {
        watched_agents(r, key, &viewer, names)?
    } else {
        key_agents(r, str_of(key, "_id"), str_of(me, "workspaceId"))?
            .filter(|m| !truthy(m.get("archivedAt")))
            .visible_take(&viewer, &in_workspace, 200)
            .into_iter()
            .map(Visible::into_inner)
            .collect()
    };
    // Like runner_poll, skip expired runs and runs that fail its visibility or moved-device checks.
    // Runs skipped by these checks do not use up the 20. TS: hub/convex/agentLive.ts:55-64
    let now = now_ms();
    let fenced = local_authority(r, str_of(me, "workspaceId"))?.is_some();
    let mut queued = Vec::new();
    for agent in agents {
        let range = Index::get(Table::Runs, "by_agentId_and_status")?
            .eq("agentId", agent["_id"].clone())
            .eq("status", "queued");
        let walk = r
            .walk(&range, Order::Asc, None)?
            .filter(|run| run.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at > now));
        let mut take = Take::new(&viewer, 20, 100);
        take.feed(walk, &|run| {
            let folders = folders_of(ctx, r, str_of(me, "workspaceId"))?;
            Ok(starters_live(r, run)?
                && still_visible(ctx, r, run, &agent, &folders)?
                && moved_run_refusal(r, key, run)?.is_none()
                && fits_device(ctx, r, key, &folders, run)?)
        })?;
        for run in take.finish().0 {
            queued.push(run.map(|run| {
                let mut out = json!({ "id": run["_id"], "expiresAt": run["expiresAt"] });
                // One that waits for another, or needs a fence, goes through runner_poll.
                if !fenced && !truthy(run.get("waiting")) {
                    out["direct"] = json!(true);
                }
                out
            }));
        }
    }
    // This key's cancelled runs that have not ended, filtered before the limit (see runner_poll).
    let range = Index::get(Table::Runs, "by_deviceKeyId_and_status")?
        .eq("deviceKeyId", key["_id"].clone())
        .eq("status", "cancelled");
    let cancelled = r
        .walk(&range, Order::Asc, None)?
        .filter(|run| !run.contains_key("endedAt"))
        .visible_take(&viewer, &in_workspace, 50)
        .into_iter()
        .map(|run| run.map(|run| run["_id"].clone()))
        .collect();
    // An Update press is on the key, which liveAgent has read already: no extra read, and nothing
    // that changes on every heartbeat, so an idle device's subscription stays quiet.
    let shown_key = check(&viewer, key.clone(), &in_workspace)
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner's key outside its workspace")))?;
    Ok(Visible::from_rows(queued).flatten().zip(Visible::from_rows(cancelled).flatten()).zip(shown_key).map(
        |((queued, cancelled), key)| {
            let update = key.get("updateRequestedAt").cloned().unwrap_or(Value::Null);
            json!({ "queued": queued, "cancelled": cancelled, "update": update })
        },
    ))
}

// TS: agentLive.ts:130 watchedAgents
fn watched_agents(r: &Read, key: &Doc, viewer: &Viewer, names: &[String]) -> AppResult<Vec<Doc>> {
    let mut agents = Vec::new();
    for name in names.iter().take(20) {
        let (_, host) = existing_agent(r, str_of(key, "tokenHash"), name, true)?;
        if let Some(host) = host.filter(|host| !truthy(host.get("archivedAt"))) {
            let named = named_runner_agents(r, key, &host, viewer)?;
            agents.push(host);
            agents.extend(named.into_iter().map(Visible::into_inner));
        }
    }
    Ok(agents)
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
    let session = by_cli_session(r, me["_id"].clone(), &session)?;
    let Some(session) = session else { return Ok(Visible::empty().map(|_: Value| json!([]))) };
    let ac = access(ctx, r, &me);
    let range = Index::get(Table::Notifications, "by_recipientId_and_sessionId_and_doneAt")?
        .eq("recipientId", me["_id"].clone())
        .eq("sessionId", session["_id"].clone())
        .eq("doneAt", Value::Null)
        .gt("_creationTime", js_number(since));
    let walk = r.walk(&range, Order::Asc, None)?;
    let rows = take_visible(walk, &viewer_for(&me), 20, 500, |n| Ok(ac.sees_notice(n)? && may_push(ctx, r, &key, n)?))?;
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
