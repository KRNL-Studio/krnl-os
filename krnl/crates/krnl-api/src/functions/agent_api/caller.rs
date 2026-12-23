//! Who is calling (agentApi.ts:173-391, and the key lookups of keys.ts): the key, the agent it
//! speaks as, and that agent's status.

use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde_json::{json, Value};

use crate::access::{
    assert_open, closing_at, deletion_day, device_for, key_agents, live_run, seal_to, unique, WORKSPACE_KEY_NO_DEVICE,
};
use crate::functions::doc_content::shared_workspace;
use crate::functions::js::{js_number, js_slice, js_trim, truthy};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::Ctx;

/// The key's last-used time and an agent's heartbeat are written at most this often: a write re-runs
/// every live query that read the row. TS: agentApi.ts:176
const KEY_TOUCH_MS: f64 = 10.0 * 60_000.0;
/// AgentsPage shows "online" for 3 minutes after the last one. TS: agentApi.ts:177
pub const HEARTBEAT_MS: f64 = 2.0 * 60_000.0;

pub const RUNNER_ACTIONS: [&str; 3] = ["runner_poll", "run_claim", "run_update"];

const NOT_VALID: &str = "That key is not valid";
const RUN_OVER: &str = "This run has ended; its token no longer works";
/// lib/runPolicy.ts:73
const CHAT_NO_FILES: &str =
    "This run is chat only, so it cannot upload files from its device. Ask the device's owner for edit access.";

fn archived(name: &str) -> String {
    format!("{name} is archived here. An owner or admin can restore it on the Agents page.")
}

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn text<'d>(d: &'d Doc, field: &str) -> Option<&'d str> {
    d.get(field).and_then(Value::as_str)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// `m.agent?.keyId`.
pub(crate) fn key_id_of(m: &Doc) -> Option<&Value> {
    m.get("agent").and_then(|a| a.get("keyId"))
}

/// Rows of a walk this code reads for its own decisions, never for a reply.
fn decide<I: Iterator<Item = Doc>>(walk: Walk<I>, n: usize) -> Vec<Doc> {
    let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
    walk.visible_page(&anyone, &|_: &Viewer, _: &Doc| true, n).0.into_iter().map(Visible::into_inner).collect()
}

/// shared/workspaceKeys.ts expiredKeyText.
fn expired_key_text(at: f64) -> String {
    format!(
        "This workspace API key expired on {}. An owner can make a new one in Settings, under Devices.",
        deletion_day(at)
    )
}

/// The key a bearer token's hash names, as `by_tokenHash` reads it with `.unique()`. Until keys.ts is
/// ported (T1), its lookups live here.
pub(crate) fn key_by_hash(r: &Read, token_hash: &str) -> AppResult<Option<Doc>> {
    unique(r, Table::ApiKeys, &[("tokenHash", json!(token_hash))])
}

/// The key behind a bearer token, if it is live. A key in a workspace waiting to be deleted is
/// refused, saying so (KOB-17). TS: hub/convex/keys.ts:248 keyFor
/// A copy until T1 ports keys.ts, then this moves to keys.rs and callers use that one.
pub fn key_for(r: &Read, token_hash: &str) -> AppResult<Option<Doc>> {
    let Some(k) = key_by_hash(r, token_hash)?.filter(|k| !truthy(k.get("revoked"))) else { return Ok(None) };
    if truthy(k.get("scope")) {
        if let Some(at) = k["scope"].get("expiresAt").and_then(Value::as_f64).filter(|at| *at <= now_ms()) {
            return Err(fail("unauthorized", expired_key_text(at)));
        }
    }
    assert_open(r, str_of(&k, "workspaceId"))?;
    Ok(Some(k))
}

/// Whether a bearer token is a read-only workspace API key (KOB-144). TS: hub/convex/keys.ts:258 readOnly
/// A copy until T1 ports keys.ts, then this moves to keys.rs and callers use that one.
pub fn read_only(r: &Read, token_hash: &str) -> AppResult<bool> {
    Ok(key_by_hash(r, token_hash)?.is_some_and(|k| crate::functions::permissions::read_only(&k)))
}

/// A live agent key, for the MCP server to name an agent by. TS: hub/convex/keys.ts:347 agentKey
/// A copy until T1 ports keys.ts, then this moves to keys.rs and callers use that one.
pub fn live_agent_key(r: &Read, token_hash: &str) -> AppResult<Option<Doc>> {
    let Some(key) = key_by_hash(r, token_hash)?.filter(|k| !truthy(k.get("revoked"))) else { return Ok(None) };
    // `!(await closingAt(...))`: a deletion time of 0 is none, as JavaScript reads it.
    if closing_at(r, str_of(&key, "workspaceId"))?.is_some_and(|at| at != 0.0 && !at.is_nan()) {
        return Ok(None);
    }
    Ok(Some(key))
}

/// Who is calling: the key (or a run's device key), the name it speaks as, its member once it has
/// one, and the run whose token it is.
pub struct Caller {
    pub key: Doc,
    pub clean: String,
    pub me: Option<Doc>,
    pub run: Option<Doc>,
}

/// A name as an agent gives it: trimmed and cut to 60. TS `name.trim().slice(0, 60)`
fn clean_name(name: &str) -> &str {
    js_slice(js_trim(name), 60)
}

/// The calling agent on a device key, read-only: None when the name has never called before. A run's
/// token is not a key here. `runner` lets an archived name through, for the device's runner only (see
/// agent_on_key). TS: agentApi.ts:181 existingAgent
pub fn existing_agent(r: &Read, token_hash: &str, name: &str, runner: bool) -> AppResult<(Doc, Option<Doc>)> {
    let key = key_for(r, token_hash)?.ok_or_else(|| fail("unauthorized", NOT_VALID))?;
    let (_, me) = agent_on_key(r, &key, name, runner)?;
    Ok((key, me))
}

/// The agent a device key names. An archived one is refused, except to the device's runner (`runner`).
/// TS: agentApi.ts:189
fn agent_on_key(r: &Read, key: &Doc, name: &str, runner: bool) -> AppResult<(String, Option<Doc>)> {
    let workspace = str_of(key, "workspaceId");
    // A workspace API key is one agent, made with it (KOB-144): whatever name a call gives, it speaks as that agent.
    if truthy(key.get("scope")) {
        let me = decide(key_agents(r, id(key), workspace)?, 1).pop().ok_or_else(|| fail("unauthorized", NOT_VALID))?;
        if truthy(me.get("archivedAt")) {
            return Err(fail("forbidden", archived(str_of(&me, "name"))));
        }
        return Ok((str_of(&me, "name").to_owned(), Some(me)));
    }
    let clean = clean_name(name);
    if clean.is_empty() || clean.contains(['<', '>', '\n']) {
        return Err(fail("bad_request", "Give your agent a name, like \"claude-code@macbook\""));
    }
    // TS walks by_workspaceId_and_name: the same rows, in the order they were made.
    let existing = r.first(Table::Members, &[("workspaceId", json!(workspace)), ("name", json!(clean))])?;
    if let Some(m) = &existing {
        if text(m, "kind") == Some("human") {
            return Err(fail("conflict", format!("\"{clean}\" is a person here; pick another agent name")));
        }
        // A made-up name merged into its device agent (KOB-13) speaks as that agent.
        if truthy(m.get("removed")) {
            if let Some(into) = text(m, "mergedInto").filter(|s| !s.is_empty()) {
                let into = r.get(Table::Members, into)?;
                if let Some(into) = into.filter(|i| !truthy(i.get("removed")) && key_id_of(i) == key.get("_id")) {
                    let name = str_of(&into, "name").to_owned();
                    return agent_on_key(r, key, &name, runner);
                }
            }
        }
        if truthy(m.get("removed")) {
            return Err(fail("forbidden", format!("{clean} was removed from this workspace")));
        }
        if key_id_of(m) != key.get("_id") {
            return Err(fail("forbidden", format!("{clean} belongs to another key")));
        }
        if truthy(m.get("archivedAt")) && !runner {
            return Err(fail("forbidden", archived(clean)));
        }
    }
    Ok((clean.to_owned(), existing))
}

/// Who is calling: an agent on a device key, by the name it gives, or a run, by its own token. A run's
/// token speaks only as that run's agent, on the device that claimed it, only while the run is going
/// and its runner is heard from, and is cut to that run's starters as well. TS: agentApi.ts:224
pub fn caller_for(ctx: &Ctx, r: &Read, token_hash: &str, name: &str, runner: bool) -> AppResult<Caller> {
    if let Some(key) = key_for(r, token_hash)? {
        let (clean, me) = agent_on_key(r, &key, name, runner)?;
        return Ok(Caller { key, clean, me, run: None });
    }
    let run =
        unique(r, Table::Runs, &[("tokenHash", json!(token_hash))])?.ok_or_else(|| fail("unauthorized", NOT_VALID))?;
    if !live_run(&run, now_ms()) {
        return Err(fail("unauthorized", RUN_OVER));
    }
    assert_open(r, str_of(&run, "workspaceId"))?;
    let me = r.get(Table::Members, str_of(&run, "agentId"))?;
    let device = match &me {
        Some(me) => device_for(ctx, r, me)?,
        None => None,
    };
    let (Some(me), Some(device)) = (me, device) else { return Err(fail("unauthorized", RUN_OVER)) };
    if device.key.get("_id") != run.get("deviceKeyId") {
        return Err(fail("unauthorized", RUN_OVER));
    }
    if truthy(me.get("archivedAt")) {
        return Err(fail("forbidden", archived(str_of(&me, "name"))));
    }
    let clean = clean_name(name);
    if !clean.is_empty() && clean != str_of(&me, "name") {
        return Err(fail("forbidden", format!("This run is {}; it cannot act as {clean}", str_of(&me, "name"))));
    }
    seal_to(ctx, &me, &run);
    Ok(Caller { key: device.key.clone(), clean: str_of(&me, "name").to_owned(), me: Some(me), run: Some(run) })
}

/// The verified member, read without a heartbeat write; a run's seal stays on it for this call.
/// TS: agentApi.ts:242 readAgentMember
pub fn read_agent_member(ctx: &Ctx, r: &Read, token_hash: &str, name: &str) -> AppResult<Doc> {
    caller_for(ctx, r, token_hash, name, false)?.me.ok_or_else(|| fail("unauthorized", "Check in before reading files"))
}

/// A run's token never drives the runner, and a chat run's never uploads what its device holds
/// (KOB-11). TS: agentApi.ts:257
pub fn refuse(c: &Caller, action: &str) -> AppResult<()> {
    let runner = RUNNER_ACTIONS.contains(&action);
    if c.run.is_some() && runner {
        return Err(fail("forbidden", "Only the device's runner can do that"));
    }
    if truthy(c.key.get("scope")) && runner {
        return Err(fail("forbidden", WORKSPACE_KEY_NO_DEVICE));
    }
    if c.run.as_ref().is_some_and(|r| text(r, "level") == Some("chat")) && action == "board_upload_url" {
        return Err(fail("forbidden", CHAT_NO_FILES));
    }
    Ok(())
}

/// The caller, made a member on its first call under a new name. TS: agentApi.ts:268
pub fn agent_for(ctx: &Ctx, w: &Write, token_hash: &str, name: &str, runner: bool) -> AppResult<(Caller, Doc)> {
    let caller = caller_for(ctx, w, token_hash, name, runner)?;
    let now = now_ms();
    if let Some(run) = &caller.run {
        // The run has changed something here: a resume that failed is started again fresh only when this is unset.
        if !truthy(run.get("actedAt")) {
            w.patch(Table::Runs, id(run), fields(json!({ "actedAt": js_number(now) })))?;
        }
        let me = caller.me.clone().ok_or_else(|| AppError::Internal(anyhow::anyhow!("a run with no agent")))?;
        return Ok((caller, me));
    }
    let key = &caller.key;
    let last = key.get("lastUsedAt").and_then(Value::as_f64).filter(|t| *t != 0.0);
    if last.is_none_or(|t| now - t > KEY_TOUCH_MS) {
        let touch = |w: &Write| w.note_seen(Table::ApiKeys, id(key), &["lastUsedAt"], &js_number(now));
        if shared_workspace(w, str_of(key, "workspaceId"))? {
            w.project_locally(touch)?;
        } else {
            touch(w)?;
        }
    }
    if let Some(me) = caller.me.clone() {
        return Ok((caller, me));
    }
    assert_may_name(w, key, &caller.clean)?;
    let mut agent = json!({ "runtime": "local", "keyId": key["_id"] });
    if let Some(by) = key.get("createdBy") {
        agent["createdBy"] = by.clone();
    }
    let workspace = key["workspaceId"].clone();
    let member = w.insert(
        Table::Members,
        fields(json!({ "workspaceId": workspace, "kind": "agent", "name": caller.clean, "role": "member", "agent": agent })),
    )?;
    let mut grant = fields(json!({ "workspaceId": workspace, "memberId": member }));
    if let Some(perms) = key.get("perms") {
        grant.insert("perms".into(), perms.clone());
    }
    w.insert(Table::Grants, grant)?;
    let me = w
        .get(Table::Members, &member)?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("member {member} is gone")))?;
    Ok((caller, me))
}

/// What a device's own agents are called: the tool, at the device. The device part of a name that is
/// one, as `DEVICE_AGENT.exec(name)?.[2]`. TS: agentApi.ts:292
fn device_of(name: &str) -> Option<&str> {
    let (tool, device) = name.split_once('@')?;
    const TOOLS: [&str; 8] = ["claude-code", "claude", "codex", "cursor", "gemini", "opencode", "agent", "feed"];
    let named = TOOLS.iter().any(|t| t.eq_ignore_ascii_case(tool));
    let fits =
        (1..=60).contains(&device.len()) && device.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    (named && fits).then_some(device)
}

/// A device's key does not make up names (KOB-13). TS: agentApi.ts:299
fn assert_may_name(r: &Read, key: &Doc, name: &str) -> AppResult<()> {
    let workspace = str_of(key, "workspaceId");
    if truthy(key.get("invited")) {
        if let Some(first) = decide(key_agents(r, id(key), workspace)?, 1).pop() {
            return Err(fail(
                "forbidden",
                format!("This key is {}. It cannot speak as a new name, {name}.", str_of(&first, "name")),
            ));
        }
        return Ok(());
    }
    // A paired device's key is that device (keys:redeemPairing writes `device` on its pairing).
    let pairing = decide(r.scan(Table::Pairings, &[("keyId", json!(id(key)))], Order::Asc, None)?, 1).pop();
    let paired: Option<String> = pairing.as_ref().and_then(|p| p.get("device")?.as_str().map(str::to_owned));
    let known: Vec<String> =
        decide(key_agents(r, id(key), workspace)?, 10).iter().map(|m| str_of(m, "name").to_owned()).collect();
    // `paired ?? ...`: an empty device stays empty rather than falling back, as in TS.
    let device = paired.clone().or_else(|| known.iter().find_map(|n| device_of(n).map(str::to_owned)));
    let device = device.filter(|d| !d.is_empty());
    if paired.as_deref().is_none_or(str::is_empty) && known.is_empty() {
        return Ok(());
    }
    if let Some(d) = &device {
        if device_of(name).is_some_and(|x| x.to_lowercase() == d.to_lowercase()) {
            return Ok(());
        }
    }
    let Some(device) = device else {
        return Err(fail(
            "forbidden",
            format!(
                "This key is {}. It cannot speak as a new name, {name}. Add a named agent on the Agents page.",
                known.join(", ")
            ),
        ));
    };
    let speaks = if known.is_empty() { String::new() } else { format!(" It speaks as {}.", known.join(", ")) };
    Err(fail(
        "forbidden",
        format!(
            "{name} is not an agent on this device, and a device's key does not make up names.{speaks} Use the name of the tool at the device, like claude-code@{device}: each Claude Code session is told apart by its session. Add a named agent on the Agents page."
        ),
    ))
}

/// What an agent says it is doing, for `set_status`. Each is left as it was when not given.
#[derive(Default)]
pub struct Status<'a> {
    pub doing: Option<&'a str>,
    pub device: Option<&'a str>,
    pub runner: Option<bool>,
    pub kit: Option<&'a str>,
    pub platform: Option<&'a str>,
    pub projects: Option<bool>,
}

/// Record that the agent was heard from, with what it says it is doing. `alone`: the call named no
/// session and came from no run, so it also keeps alive the claims made that way. TS: agentApi.ts:320
pub fn set_status(w: &Write, me: &Doc, patch: &Status, alone: bool) -> AppResult<()> {
    // An archived agent is not about: no heartbeat keeps it listed as one that can be summoned.
    if truthy(me.get("archivedAt")) {
        return Ok(());
    }
    // Pre-enrolment status rows have no shared origin. Every enrolled agent path
    // uses the same local projection, including the dispatcher's pre-call heartbeat.
    if shared_workspace(w, str_of(me, "workspaceId"))? {
        return w.project_locally(|w| Ok(write_status(w, me, patch, alone)?)).map_err(crate::rpc::app_error);
    }
    write_status(w, me, patch, alone)
}

fn write_status(w: &Write, me: &Doc, patch: &Status, alone: bool) -> AppResult<()> {
    let row = unique(w, Table::AgentStatus, &[("memberId", me["_id"].clone())])?;
    let now = now_ms();
    let doing = patch.doing.map(|d| js_slice(d, 200));
    let device = patch.device.map(|d| js_slice(d, 60));
    let Some(row) = row else {
        let mut fresh = fields(json!({
            "memberId": me["_id"],
            "workspaceId": me["workspaceId"],
            "doing": doing.unwrap_or("idle"),
            "runner": patch.runner.unwrap_or(false),
            "lastSeen": js_number(now),
        }));
        if let Some(d) = device {
            fresh.insert("device".into(), json!(d));
        }
        if alone {
            fresh.insert("aloneAt".into(), js_number(now));
        }
        for (k, v) in [("kit", patch.kit), ("platform", patch.platform)] {
            if let Some(v) = v {
                fresh.insert(k.into(), json!(v));
            }
        }
        if let Some(p) = patch.projects {
            fresh.insert("projects".into(), json!(p));
        }
        w.insert(Table::AgentStatus, fresh)?;
        return Ok(());
    };
    let same_text = |given: Option<&str>, field: &str| given.is_none_or(|g| text(&row, field) == Some(g));
    let same_flag = |given: Option<bool>, field: &str| given.is_none_or(|g| row.get(field) == Some(&json!(g)));
    let same = same_text(doing, "doing")
        && same_text(device, "device")
        && same_flag(patch.runner, "runner")
        && same_text(patch.kit, "kit")
        && same_text(patch.platform, "platform")
        && same_flag(patch.projects, "projects");
    let last_seen = row.get("lastSeen").and_then(Value::as_f64).unwrap_or(f64::NAN);
    let alone_at = row.get("aloneAt").and_then(Value::as_f64).unwrap_or(0.0);
    if same && now - last_seen < HEARTBEAT_MS && !(alone && now - alone_at >= HEARTBEAT_MS) {
        return Ok(());
    }
    if same {
        let fields: &[&str] = if alone { &["lastSeen", "aloneAt"] } else { &["lastSeen"] };
        return Ok(w.note_seen(Table::AgentStatus, id(&row), fields, &js_number(now))?);
    }
    let mut change = fields(json!({ "lastSeen": js_number(now) }));
    if alone {
        change.insert("aloneAt".into(), js_number(now));
    }
    for (k, v) in [("doing", doing), ("device", device), ("kit", patch.kit), ("platform", patch.platform)] {
        if let Some(v) = v {
            change.insert(k.into(), json!(v));
        }
    }
    for (k, v) in [("runner", patch.runner), ("projects", patch.projects)] {
        if let Some(v) = v {
            change.insert(k.into(), json!(v));
        }
    }
    w.patch(Table::AgentStatus, id(&row), change)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_agent_is_a_tool_at_a_device() {
        assert_eq!(device_of("claude-code@rog"), Some("rog"));
        assert_eq!(device_of("Codex@My-Mac_2"), Some("My-Mac_2"));
        assert_eq!(device_of("claude-code@"), None);
        assert_eq!(device_of("robot@rog"), None);
        assert_eq!(device_of("claude@rog.local"), None);
        assert_eq!(device_of("claude@a@b"), None);
        assert_eq!(device_of(&format!("feed@{}", "x".repeat(61))), None);
    }
}
