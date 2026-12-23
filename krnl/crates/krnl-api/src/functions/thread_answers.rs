//! Who a plain reply in a thread goes to: the AI that spoke there last, with no tag. The same rule says it before
//! the reply is sent (`messages:answers`, which the reply box shows) and carries it out after (`hand_over`), so
//! nothing happens that the box did not say.
//!
//! A plain reply has the rules a tag has, and one more: where a tag would ask the device's owner, a plain reply
//! does nothing.

use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_hooks::{on_agent_addressed, Addressed};
use super::args::{args, id_arg};
use super::chat::{hears, is_deleted, whole_channel, Readable};
use super::js::truthy;
use super::run_limits::device_in;
use super::run_policy::{device_access, level_for, RunLevel};
use super::scan::take_visible;
use super::session_route::{may_push_from, Recorded};
use super::sessions::RESUME_QUIET_MS;
use super::{now_ms, str_of, Functions, Run};
use crate::access::{device_for, directory_of, folders_of, in_workspace, perms_for, unique, viewer_for, Level};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("messages:answers", Run::Query(answers))];

/// How far back in a thread an AI is looked for.
const LOOK_BACK: usize = 500;

/// What a plain reply to an AI does.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum State {
    /// It starts a run, joins the one waiting, or waits for the one going.
    Ready,
    /// The session that spoke last is open on its device and hears it there.
    Open,
    /// Nothing here can start it. It reads the reply when it next checks in.
    Inbox,
    /// A tag would ask the device's owner, so a plain reply does nothing.
    Owner,
    /// The person has used up their runs on the device.
    Limit(String),
    Archived,
    /// The AI cannot see the channel.
    Unseen,
    /// The person may not use AIs here.
    Denied,
}

impl State {
    fn name(&self) -> &'static str {
        match self {
            State::Ready => "ready",
            State::Open => "open",
            State::Inbox => "inbox",
            State::Owner => "owner",
            State::Limit(_) => "limit",
            State::Archived => "archived",
            State::Unseen => "unseen",
            State::Denied => "denied",
        }
    }
}

/// The newest message in a thread, its root included, that an AI wrote: `agent`, or any. What the app wrote in an
/// AI's name (it could not start) is not the AI speaking.
fn last_said(r: &Read, viewer: &Viewer, root: &Doc, agent: Option<&str>) -> AppResult<Option<Doc>> {
    let kinds: RefCell<HashMap<String, bool>> = RefCell::default();
    let failed = RefCell::new(None);
    let is_agent = |id: &str| {
        if let Some(known) = kinds.borrow().get(id) {
            return *known;
        }
        let found = r.get(Table::Members, id).unwrap_or_else(|e| {
            failed.borrow_mut().get_or_insert(e);
            None
        });
        let is = found.is_some_and(|m| str_of(&m, "kind") == "agent" && !truthy(m.get("removed")));
        kinds.borrow_mut().insert(id.to_owned(), is);
        is
    };
    let said = |m: &Doc| {
        let author = str_of(m, "authorId");
        str_of(m, "kind") != "system" && !is_deleted(m) && agent.is_none_or(|agent| author == agent) && is_agent(author)
    };
    let keep = |v: &Viewer, m: &Doc| in_workspace(v, m) && m.get("channelId") == root.get("channelId") && said(m);
    let replies = r.scan(Table::Messages, &[("parentId", root["_id"].clone())], Order::Desc, None)?;
    let (rows, _) = take_visible(replies, viewer, 1, &keep, Some(LOOK_BACK));
    let found = rows.into_iter().next().map(Visible::into_inner).or_else(|| said(root).then(|| root.clone()));
    match failed.into_inner() {
        Some(e) => Err(e.into()),
        None => Ok(found),
    }
}

/// What a plain reply by `by`, a person, to `agent` does, where `said` is the last thing it said in the thread.
fn state_of(ctx: &Ctx, r: &Read, by: &Doc, channel: &Doc, agent: &Doc, said: &Doc) -> AppResult<State> {
    let agent_id = str_of(agent, "_id");
    if truthy(agent.get("archivedAt")) {
        return Ok(State::Archived);
    }
    let project = channel.get("projectId").and_then(Value::as_str);
    if perms_for(ctx, r, by, project)?.agents < Level::Edit {
        return Ok(State::Denied);
    }
    let folders = folders_of(ctx, r, str_of(agent, "workspaceId"))?;
    if !hears(ctx, r, &folders, agent, channel)? {
        return Ok(State::Unseen);
    }
    let device = device_for(ctx, r, agent)?;
    if let Some(device) = &device {
        if let Some(session) = said.get("sessionId").and_then(Value::as_str) {
            let open = r.get(Table::LiveSessions, session)?.is_some_and(|s| {
                let last_seen = s.get("lastSeenAt").and_then(Value::as_f64).unwrap_or(f64::NAN);
                s.get("agentId") == Some(&json!(agent_id))
                    && !s.contains_key("endedAt")
                    && now_ms() - last_seen < RESUME_QUIET_MS
            });
            if open && may_push_from(r, &device.key, Some(str_of(by, "_id")), &Recorded::default(), None)? {
                return Ok(State::Open);
            }
        }
        // Whatever the device is doing: a teammate's plain reply never sets off, or wakes, somebody else's AI.
        let access = device_access(r, &device.key, &device.owner, by)?;
        if access.can_request {
            return Ok(State::Owner);
        }
        if status_of(r, agent)?.is_some_and(|s| truthy(s.get("runner"))) {
            return Ok(if access.allowed { State::Ready } else { State::Limit(access.reason.unwrap_or_default()) });
        }
    }
    Ok(State::Inbox)
}

/// The status of the device an agent runs on: its own, or its host's for a named agent.
fn status_of(r: &Read, agent: &Doc) -> AppResult<Option<Doc>> {
    unique(r, Table::AgentStatus, &[("memberId", json!(host_of(agent).unwrap_or(str_of(agent, "_id"))))])
}

fn host_of(agent: &Doc) -> Option<&str> {
    agent.get("agent").and_then(|a| a.get("hostId")).and_then(Value::as_str).filter(|h| !h.is_empty())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AnswersArgs {
    root_id: String,
}

/// Who a plain reply in a thread goes to, and what it does. Null when no AI has spoken there.
fn answers(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let AnswersArgs { root_id } = args(a)?;
    id_arg(&root_id, Table::Messages, "rootId")?;
    let nobody = || Ok(Visible::<Value>::empty());
    let Some(root) = r.one(Table::Messages, &root_id)? else { return nobody() };
    let Some(Readable { channel, viewer, me, .. }) = whole_channel(ctx, r, str_of(&root, "channelId"))? else {
        return nobody();
    };
    let Some(root) = check(&viewer, root, &in_workspace) else { return nobody() };
    if str_of(&me, "kind") != "human" {
        return nobody();
    }
    let Some(said) = last_said(r, &viewer, root.get(), None)? else { return nobody() };
    let Some(agent) = r.get(Table::Members, str_of(&said, "authorId"))? else { return nobody() };
    let directory = directory_of(ctx, r, &me)?;
    let seen = |m: &Doc| directory.as_ref().map_or(Ok(true), |d| d.sees(ctx, r, m));
    if !seen(&agent)? {
        return nobody();
    }
    let state = state_of(ctx, r, &me, channel.get(), &agent, &said)?;
    let mut out = json!({ "agentId": agent["_id"], "name": agent["name"], "state": state.name() });
    if let State::Limit(reason) = &state {
        out["reason"] = json!(reason);
    }
    // A named agent runs on its host's device, which a guest is not told (runLimits:availability).
    let host = match host_of(&agent) {
        Some(_) if str_of(&me, "role") == "guest" => None,
        Some(host) => r.get(Table::Members, host)?,
        None => Some(agent.clone()),
    };
    if let Some(device) = host.as_ref().and_then(|h| device_in(str_of(h, "name"))) {
        out["device"] = json!(device);
    }
    if let Some(device) = device_for(ctx, r, &agent)? {
        if state == State::Owner && seen(&device.owner)? {
            out["owner"] = device.owner["name"].clone();
        }
        if state == State::Ready {
            let level = level_for(&device.key, str_of(&me, "_id"), str_of(&agent, "_id"));
            out["level"] = json!(if level == RunLevel::Edit { "edit" } else { "chat" });
            if let Some(at) = status_of(r, &agent)?.and_then(|s| s.get("lastSeen").cloned()) {
                out["lastSeen"] = at;
            }
        }
    }
    Ok(channel.map(|_| out))
}

/// Hand a person's plain reply to the AI the box named, `to`, when it has spoken in the thread and the reply would
/// reach it. Anything else leaves the reply as it is: words for people. Says whether a run has it.
pub(super) fn hand_over(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    channel: &Doc,
    root: &Doc,
    message: &Doc,
    to: &str,
) -> AppResult<bool> {
    if str_of(me, "kind") != "human" || w.acting().is_some() || message.contains_key("mcpClient") {
        return Ok(false);
    }
    let found = w.get(Table::Members, to)?.filter(|m| m.get("workspaceId") == me.get("workspaceId"));
    let Some(agent) = found else { return Ok(false) };
    if directory_of(ctx, w, me)?.map_or(Ok(false), |d| d.sees(ctx, w, &agent).map(|sees| !sees))? {
        return Ok(false);
    }
    let Some(said) = last_said(w, &viewer_for(me), root, Some(to))? else { return Ok(false) };
    match state_of(ctx, w, me, channel, &agent, &said)? {
        // Its open session hears it from the reply's own notice (session_route.rs).
        State::Ready | State::Inbox => on_agent_addressed(
            ctx,
            w,
            Addressed {
                agent: Some(&agent),
                by: Some(me),
                message_id: Some(str_of(message, "_id")),
                channel: Some(channel),
                root_id: Some(str_of(root, "_id")),
                ..Addressed::default()
            },
        ),
        _ => Ok(false),
    }
}
