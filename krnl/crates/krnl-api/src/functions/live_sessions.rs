//! Interactive Claude Code and Codex sessions on a device (KOB-13). The MCP server sends its CLI's own session id
//! with each call (`session` next to `agent`), and the first call from a new id adds the session under its device
//! agent: there is no separate sign-up. Every session on a device holds the same key, so this keeps honest sessions
//! apart; it is not a security boundary. A run has its own token and identity and records no session.

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::agent_api::{agent_for, HEARTBEAT_MS};
use super::agent_dispatch::Session;
use super::args::{args, id_arg};
use super::js::{js_number, js_number_text, js_slice, truthy};
use super::prosemirror::unique_row;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{access, in_workspace, member_of, take, viewer_for, Access, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("liveSessions:mine", Run::Query(mine))];

/// How long the Agents page lists a session after it was last seen. TS: liveSessions.ts:24 SESSION_DAYS
pub const SESSION_DAYS: f64 = 7.0;
const SHORTEST: usize = 4;

/// `/^[A-Za-z0-9-]{8,100}$/`. TS: liveSessions.ts:25 SESSION_ID
pub(super) fn valid_session_id(id: &str) -> bool {
    (8..=100).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

/// The folder's own name: a path says more about the device than the Agents page needs.
/// TS: liveSessions.ts:29 folderName
fn folder_name(cwd: Option<&str>) -> Option<String> {
    cwd?.split(['\\', '/']).rfind(|part| !part.is_empty()).map(|part| js_slice(part, 80).to_owned())
}

/// The shortest start of the id, from 4 characters, that no other session of this agent has.
/// TS: liveSessions.ts:32 handleFor
fn handle_for(r: &Read, agent_id: &str, id: &str) -> AppResult<String> {
    // JS also lowers non-ASCII letters, but the replace removes those either way, so ASCII lowering is enough.
    let chars: String =
        id.to_ascii_lowercase().chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).collect();
    for n in SHORTEST..=chars.len() {
        let handle = &chars[..n];
        let range =
            Index::get(Table::LiveSessions, "by_agentId_and_handle")?.eq("agentId", agent_id).eq("handle", handle);
        if take(r.walk(&range, Order::Asc, None)?, 1, |_| true).is_empty() {
            return Ok(handle.to_owned());
        }
    }
    Ok(chars)
}

// TS: hub/convex/liveSessions.ts:39 (sessionSeen), hub/convex/agentLive.ts:100 (sessionPush).
pub(crate) fn by_cli_session(r: &Read, agent_id: Value, cli_id: &str) -> AppResult<Option<Doc>> {
    let range = Index::get(Table::LiveSessions, "by_agentId_and_cliSessionId")?
        .eq("agentId", agent_id)
        .eq("cliSessionId", cli_id);
    unique_row(r, &range)
}

/// Note that a session of this agent called. A write at most every HEARTBEAT_MS, unless its folder changed.
/// TS: liveSessions.ts:46 sessionSeen
pub(crate) fn session_seen(w: &Write, me: &Doc, key: &Doc, session: &Session) -> AppResult<String> {
    if !valid_session_id(&session.id) {
        return Err(AppError::app("bad_request", "session.id must be the CLI’s own session id"));
    }
    let now = now_ms();
    let cwd = folder_name(session.cwd.as_deref());
    let row = by_cli_session(w, me["_id"].clone(), &session.id)?;
    if let Some(row) = row {
        let id = str_of(&row, "_id");
        let there = row.get("endedAt").is_none()
            && cwd.as_deref().is_none_or(|cwd| row.get("cwd").and_then(Value::as_str) == Some(cwd));
        let seen = row.get("lastSeenAt").and_then(Value::as_f64);
        if !there {
            let mut change = fields(json!({ "lastSeenAt": js_number(now), "endedAt": null }));
            if let Some(cwd) = cwd {
                change.insert("cwd".into(), json!(cwd));
            }
            w.patch(Table::LiveSessions, id, change)?;
        } else if seen.is_none_or(|seen| now - seen >= HEARTBEAT_MS) {
            w.note_seen(Table::LiveSessions, id, &["lastSeenAt"], &js_number(now))?;
        }
        return Ok(id.to_owned());
    }
    let mut fresh = Doc::new();
    fresh.insert("workspaceId".into(), me["workspaceId"].clone());
    fresh.insert("agentId".into(), me["_id"].clone());
    fresh.insert("keyId".into(), key["_id"].clone());
    if let Some(owner) = key.get("createdBy") {
        fresh.insert("ownerId".into(), owner.clone());
    }
    fresh.insert("cli".into(), json!(session.cli));
    fresh.insert("cliSessionId".into(), json!(session.id));
    fresh.insert("handle".into(), json!(handle_for(w, str_of(me, "_id"), &session.id)?));
    if let Some(cwd) = cwd {
        fresh.insert("cwd".into(), json!(cwd));
    }
    fresh.insert("startedAt".into(), js_number(now));
    fresh.insert("lastSeenAt".into(), js_number(now));
    Ok(w.insert(Table::LiveSessions, fresh)?)
}

/// Records the session after a query or action succeeds. Mutations note it in their own transaction.
/// TS: hub/convex/liveSessions.ts:67 (seen)
pub(crate) fn seen(
    ctx: &Ctx,
    w: &Write,
    token_hash: &str,
    agent: &str,
    session: &Session,
) -> AppResult<Option<String>> {
    let (caller, me) = agent_for(ctx, w, token_hash, agent, false)?;
    if caller.run.is_some() {
        return Ok(None);
    }
    session_seen(w, &me, &caller.key, session).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MineArgs {
    workspace_id: String,
}

/// The caller's own devices' sessions seen in the last week, newest first. Nobody else's are shown.
/// TS: liveSessions.ts:97 mine
fn mine(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let MineArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let Some(me) = member_of(ctx, r, &workspace_id)?.filter(|me| str_of(me, "kind") == "human") else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    let since = now_ms() - SESSION_DAYS * 24.0 * 60.0 * 60_000.0;
    let range = Index::get(Table::LiveSessions, "by_ownerId_and_lastSeenAt")?
        .eq("ownerId", me["_id"].clone())
        .gt("lastSeenAt", js_number(since));
    let viewer = viewer_for(&me);
    let rows = r.walk(&range, Order::Desc, None)?.visible_take(&viewer, &in_workspace, 100);
    let sees = access(ctx, r, &me);
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let session = row.get();
        let mut listed = fields(json!({
            "_id": session["_id"], "agentId": session["agentId"], "cli": session["cli"],
            "handle": session["handle"], "startedAt": session["startedAt"], "lastSeenAt": session["lastSeenAt"],
        }));
        if let Some(cwd) = session.get("cwd") {
            listed.insert("cwd".into(), cwd.clone());
        }
        // The issue it holds the claim on, when it does and the viewer can see it (KOB-15).
        if truthy(session.get("issueId")) {
            if let Some(issue) = claimed_by(r, str_of(session, "_id"), str_of(session, "issueId"), &sees)? {
                listed.insert("issue".into(), issue);
            }
        }
        out.push(row.map(|_| Value::Object(listed)));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// The issue a session last claimed, while the claim is still its own and live, and the viewer can see the issue.
/// TS: liveSessions.ts:119 claimedBy
fn claimed_by(r: &Read, session_id: &str, issue_id: &str, sees: &Access) -> AppResult<Option<Value>> {
    let Some(issue) = r.get(Table::Issues, issue_id)? else { return Ok(None) };
    let Some(claim) = issue.get("claim").filter(|claim| truthy(Some(claim))) else { return Ok(None) };
    if claim.get("sessionId").and_then(Value::as_str) != Some(session_id)
        || now_ms() >= crate::functions::claims::lapses_at(r, claim)?
    {
        return Ok(None);
    }
    if !sees.can(&Place::of(&issue), Feature::Issues, Level::View)? {
        return Ok(None);
    }
    let Some(project) = r.get(Table::Projects, str_of(&issue, "projectId"))? else { return Ok(None) };
    let key = format!(
        "{}-{}",
        str_of(&project, "key"),
        issue.get("number").and_then(Value::as_f64).map(js_number_text).unwrap_or_else(|| "undefined".into())
    );
    Ok(Some(json!({ "_id": issue["_id"], "projectId": project["_id"], "key": key, "title": issue["title"] })))
}

#[cfg(test)]
mod tests;
