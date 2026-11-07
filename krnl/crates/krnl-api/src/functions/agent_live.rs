//! Live feeds for agents (hub/convex/agentLive.ts). A device holds one subscription (the runner, or
//! atlas-feed.mjs) instead of every session polling: a query re-runs only when something it read
//! changes, so an idle workspace costs nothing.
//!
//! These are public queries that take the device key itself; it is hashed here and checked exactly
//! as the agent API checks it. Nothing in them writes. `runnerWatch` checks its key and is unported
//! until KOB-359.

use krnl_core::{unported, AppError, AppResult};
use krnl_store::{Doc, Read};
use serde::Deserialize;
use serde_json::Value;

use super::agent_api::{existing_agent, feed_messages, Feed};
use super::agent_dispatch::sha256_hex;
use super::args::{args, optional};
use super::js::truthy;
use super::{Functions, Run};
use crate::access::WORKSPACE_KEY_NO_DEVICE;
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
    #[allow(dead_code)]
    session: String,
    #[allow(dead_code)]
    since: f64,
}

/// New inbox items for one running session that may be pushed into it (KOB-15). It reads the
/// session from `liveSessions` by `by_agentId_and_cliSessionId` and asks lib/sessionRoute.ts
/// `mayPush`, which come with KOB-237 and T4's session_route.rs; until then it answers unported
/// once the key is checked. TS: agentLive.ts:85 sessionPush
fn session_push(_: &Ctx, r: &Read, a: Value) -> Reply {
    let SessionPushArgs { token, agent, .. } = args(a)?;
    live_agent(r, &token, &agent, false)?;
    unported!("agentLive:sessionPush (the core has no liveSessions index by session yet, KOB-237)");
}

#[cfg(test)]
mod tests;
