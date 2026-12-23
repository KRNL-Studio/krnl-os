//! The Agents page (hub/convex/agents.ts): a named agent made on a device agent and changed, an
//! agent archived and restored, a device asked to update its kit, and the archived lists.

use std::cell::Cell;
use std::collections::HashMap;

use krnl_core::access::{Viewer, Visible, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::sync_authority_store::{Action, AuthorityPin, AuthorityReceipt, Command, Refusal, Reservation};
use krnl_store::{Doc, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::args::{args, id_arg, optional};
use super::js::{js_number, js_slice, js_trim, truthy};
use super::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::access::{
    ask_page, assert_can, current_members, directory_of, is_admin, key_agents, member_of, require_member, unique,
    viewer_for, Feature, Level,
};
use crate::rpc::{Ctx, Reply};
use crate::scheduler::run_after;
use crate::App;

/// `agents:retireMore` is internal, so `/api/rpc` does not offer it, as today's backend does not.
pub const FUNCTIONS: Functions = &[
    ("agents:createAgent", Run::Mutation(create_agent)),
    ("agents:updateAgent", Run::Mutation(update_agent)),
    ("agents:requestKitUpdate", Run::Mutation(request_kit_update)),
    ("agents:archiveAgent", Run::Mutation(archive_agent)),
    ("agents:restoreAgent", Run::Mutation(restore_agent)),
    ("agents:archived", Run::Query(archived)),
    ("agents:archivedNames", Run::Query(archived_names)),
];

/// What the scheduler runs by path.
pub const JOBS: Jobs = &[("agents:retireMore", Job::Mutation(retire_more))];

/// How many queued runs one transaction cancels when an agent is archived. TS: agents.ts:48
const RETIRE_BATCH: usize = 200;

/// The longest name and instructions a named agent keeps. TS: agents.ts:80, 95
const NAME_MAX: usize = 60;
const INSTRUCTIONS_MAX: usize = 8000;

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

/// A field of a member's `agent`, as `m.agent?.field` reads it.
fn agent_field<'d>(m: &'d Doc, field: &str) -> Option<&'d Value> {
    m.get("agent").and_then(|a| a.get(field))
}

fn agent_text<'d>(m: &'d Doc, field: &str) -> &'d str {
    agent_field(m, field).and_then(Value::as_str).unwrap_or_default()
}

/// Direct calls run only on the authority that the sync host activated for this profile's
/// single shared workspace. H2 forwards remote commands and authenticates their signed callers.
pub(super) fn local_authority(r: &Read, workspace: &str) -> AppResult<Option<AuthorityPin>> {
    if !super::doc_content::shared_workspace(r, workspace)? {
        return Ok(None);
    }
    fn activated(r: &Read, device: [u8; 32]) -> anyhow::Result<Option<AuthorityPin>> {
        let installed: bool = r.conn().query_row(
            "select exists (select 1 from sqlite_schema where name = 'sync_authority_epochs_v2')",
            [],
            |row| row.get(0),
        )?;
        if !installed {
            return Ok(None);
        }
        let mut query = r.conn().prepare_cached(
            "select workspace, epoch from sync_authority_epochs_v2
             where device = ?1 and state in ('active', 'draining') limit 2",
        )?;
        let mut rows = query.query([device])?;
        let Some(row) = rows.next()? else { return Ok(None) };
        let pin = AuthorityPin { workspace: row.get(0)?, device, epoch: row.get(1)? };
        Ok(rows.next()?.is_none().then_some(pin))
    }
    let device = r.sync_capture_device_v2()?.ok_or_else(authority_unavailable)?;
    activated(r, device)?.map(Some).ok_or_else(authority_unavailable)
}

pub(super) fn authority_unavailable() -> AppError {
    fail("unavailable", "The shared workspace authority is unavailable")
}

pub(super) fn authority_digest(value: impl Serialize) -> AppResult<[u8; 32]> {
    let mut value = serde_json::to_value(value)?;
    value.sort_all_objects();
    Ok(Sha256::digest(serde_json::to_vec(&value)?).into())
}

pub(super) fn authority_id(value: impl Serialize) -> AppResult<[u8; 16]> {
    let digest = authority_digest(value)?;
    let mut id = [0; 16];
    id.copy_from_slice(&digest[..16]);
    Ok(id)
}

pub(super) fn parse_authority_id(id: &str) -> AppResult<[u8; 16]> {
    let mut result = [0; 16];
    if id.len() > 36 || hex::decode_to_slice(id.replace('-', ""), &mut result).is_err() {
        return Err(fail("bad_request", "Expected a 128-bit authority request ID"));
    }
    Ok(result)
}

pub(super) fn authority_command(
    w: &Write,
    pin: AuthorityPin,
    caller: ([u8; 16], [u8; 32]),
    resource: &[u8],
    action: Action,
    parameters: impl Serialize,
    effect: impl FnOnce(Option<Reservation>) -> AppResult<Value>,
) -> AppResult<AuthorityReceipt> {
    let (request, claimant) = caller;
    let intent = authority_digest(("krnl native authority effect v2", resource, action, parameters))?;
    w.execute_authority(pin, &Command { request, claimant, resource, intent, action }, |_, reservation| {
        Ok(effect(reservation)?)
    })
    .map_err(|error| match error.downcast_ref::<Refusal>() {
        Some(Refusal::Unavailable) => authority_unavailable(),
        Some(Refusal::StaleFence) => fail("conflict", "The authority fence is stale"),
        Some(Refusal::Busy) => fail("conflict", "The authority resource is held"),
        Some(Refusal::RequestConflict) => fail("conflict", "The authority request ID was already used"),
        None => crate::rpc::app_error(error),
    })
}

pub(super) fn run_resource(run: &Doc) -> String {
    format!("run:{}:{}", str_of(run, "agentId"), id(run))
}

/// An active ledger entry survives a missing or stale replicated run row.
fn has_authority_hold(r: &Read, pin: AuthorityPin, agent: &Doc) -> AppResult<bool> {
    let lower = format!("run:{}:", id(agent));
    let upper = format!("run:{};", id(agent));
    Ok(r.conn()
        .query_row(
            "select exists (select 1 from sync_authority_resources_v2
                            where workspace = ?1 and epoch = ?2 and phase != 'finished'
                              and resource >= ?3 and resource < ?4)",
            (pin.workspace, pin.epoch, lower.as_bytes(), upper.as_bytes()),
            |row| row.get(0),
        )
        .map_err(anyhow::Error::from)?)
}

/// R8's projection hook can also be called by H2 after an admitted run change.
pub(super) fn reconcile_run_mentions(ctx: &Ctx, w: &Write, run: &Doc) -> AppResult<()> {
    use super::agent_hooks::run_mentions;
    use super::runs::{summon, text, SummonArgs};

    let Some(pin) = local_authority(w, str_of(run, "workspaceId"))? else { return Ok(()) };
    let resource = run_resource(run);
    if w.authority_reservation(pin.workspace, resource.as_bytes())?.is_none() {
        return Ok(());
    }
    run_mentions::follow_up(w, run, |mention| {
        let Some(requester) = w
            .get(Table::Members, &mention.requester)?
            .filter(|member| member.get("workspaceId") == run.get("workspaceId") && !truthy(member.get("removed")))
        else {
            return Ok(None);
        };
        let args = SummonArgs {
            agent_id: str_of(run, "agentId").to_owned(),
            prompt: mention.prompt.clone(),
            project_id: text(run, "projectId").map(str::to_owned),
            issue_id: text(run, "issueId").map(str::to_owned),
            channel_id: text(run, "channelId").map(str::to_owned),
            thread_id: text(run, "threadId").map(str::to_owned),
            after_run_id: Some(id(run).to_owned()),
            ..SummonArgs::default()
        };
        match w.sync_atomic(|| Ok(summon(ctx, w, &requester, &args, None)?.map_err(|refusal| refusal.into_error())?)) {
            Ok(id) => Ok(Some(id)),
            Err(err) => match crate::rpc::app_error(err) {
                AppError::App { .. } => Ok(None),
                other => Err(other),
            },
        }
    })?;
    Ok(())
}

/// Rows of a walk as the store gives them, for the module's own decisions, never a reply.
fn rows(walk: Walk<impl Iterator<Item = Doc>>, n: usize, keep: impl Fn(&Doc) -> bool) -> Vec<Doc> {
    let decides = Viewer { user_id: String::new(), memberships: HashMap::new() };
    walk.visible_take(&decides, &|_: &Viewer, d: &Doc| keep(d), n).into_iter().map(Visible::into_inner).collect()
}

/// The device agent a named agent runs as: one that checked in with a key, is not itself a named
/// agent, and is not archived. TS: agents.ts:12 hostFor
fn host_for(r: &Read, workspace_id: &str, host_id: &str) -> AppResult<Doc> {
    let host = r.get(Table::Members, host_id)?;
    let Some(host) = host.filter(|h| {
        str_of(h, "workspaceId") == workspace_id
            && str_of(h, "kind") == "agent"
            && !truthy(h.get("removed"))
            && truthy(agent_field(h, "keyId"))
            && !truthy(agent_field(h, "hostId"))
    }) else {
        return Err(fail("bad_request", "Pick a connected device agent, like claude-code@macbook"));
    };
    if truthy(host.get("archivedAt")) {
        return Err(fail(
            "bad_request",
            format!(
                "{} is archived. Restore it on the Agents page, or pick another device agent.",
                str_of(&host, "name")
            ),
        ));
    }
    Ok(host)
}

/// TS: hub/convex/agents.ts holdsRun.
fn holds_run(r: &Read, agent: &Doc) -> AppResult<bool> {
    if let Some(pin) = local_authority(r, str_of(agent, "workspaceId"))? {
        if has_authority_hold(r, pin, agent)? {
            return Ok(true);
        }
    }
    let range = krnl_store::Index::get(Table::Runs, "by_agentId_and_outstandingHold")?
        .eq("agentId", id(agent))
        .eq("outstandingHold", true);
    // A broken hold row makes the store roll back the enclosing write.
    Ok(!rows(r.walk(&range, Order::Asc, None)?, 1, |_| true).is_empty())
}

/// Fails the call when a walk ended before its last row. The store ends a walk at a row it cannot
/// read and only logs it (KOB-276), so a walk that found nothing could otherwise say "free", "none"
/// or "all of them" without having read every row; failing rolls the whole call back instead.
fn read_all(r: &Read, table: Table, eq: &[(&str, Value)], scanned: u64) -> AppResult<()> {
    let matching = r.count(table, eq)?;
    if scanned != matching {
        return Err(AppError::Internal(anyhow::anyhow!(
            "read {scanned} of {matching} {}: the store stopped early, so this call changes nothing",
            table.name()
        )));
    }
    Ok(())
}

/// Up to three named agents that run as this device agent and are not archived: `keyAgents` with
/// `takeVisible(.., 3, ..)`, TS: agents.ts:170. key_agents' own walk (lib/access.ts:107, the
/// workspace's members on this key, not removed) is read here directly so it can be counted.
fn named_on(r: &Read, device: &Doc) -> AppResult<Vec<Doc>> {
    let workspace = [("workspaceId", json!(str_of(device, "workspaceId")))];
    let key = agent_field(device, "keyId").cloned();
    let scanned = Cell::new(0u64);
    let walk = r.scan(Table::Members, &workspace, Order::Asc, None)?.take_while(|_| {
        scanned.set(scanned.get() + 1);
        true
    });
    let named = rows(walk, 3, |m| {
        agent_field(m, "keyId") == key.as_ref()
            && m.get("removed") != Some(&Value::Bool(true))
            && agent_field(m, "hostId").and_then(Value::as_str) == Some(id(device))
            && !truthy(m.get("archivedAt"))
    });
    if named.len() < 3 {
        read_all(r, Table::Members, &workspace, scanned.get())?;
    }
    Ok(named)
}

/// Cancels a batch of an archived agent's queued runs, and schedules the next. Until every batch has
/// run, the poll offers none of them and a claim refuses them (T4's runner port), so none starts in
/// between. TS: agents.ts:52 retireQueued
fn retire_queued(w: &Write, agent_id: &str, archived_at: f64) -> AppResult<()> {
    let now = js_number(now_ms());
    let queued = [("agentId", json!(agent_id)), ("status", json!("queued"))];
    let batch = rows(w.scan(Table::Runs, &queued, Order::Asc, None)?, RETIRE_BATCH, |_| true);
    if batch.len() < RETIRE_BATCH {
        read_all(w, Table::Runs, &queued, batch.len() as u64)?;
    }
    for run in &batch {
        w.patch(Table::Runs, id(run), fields(json!({ "status": "cancelled", "endedAt": now })))?;
    }
    if batch.len() == RETIRE_BATCH {
        let next = json!({ "agentId": agent_id, "archivedAt": js_number(archived_at) });
        run_after(w, 0.0, "agents:retireMore", next)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetireArgs {
    agent_id: String,
    archived_at: f64,
}

/// The next batch of `retireQueued`, for as long as the agent stays archived from the same time.
/// TS: agents.ts:60 retireMore
fn retire_more(_: &App, w: &Write, a: Value) -> AppResult<Value> {
    let RetireArgs { agent_id, archived_at } = args(a)?;
    id_arg(&agent_id, Table::Members, "agentId")?;
    let agent = w.get(Table::Members, &agent_id)?;
    if agent.and_then(|m| m.get("archivedAt").and_then(Value::as_f64)) == Some(archived_at) {
        retire_queued(w, &agent_id, archived_at)?;
    }
    Ok(Value::Null)
}

/// `instructions?.trim().slice(0, 8000) || undefined`, and who wrote them. TS: agents.ts:95, 120
fn put_instructions(agent: &mut Map<String, Value>, instructions: &str, me: &Doc) {
    let text = js_slice(js_trim(instructions), INSTRUCTIONS_MAX);
    if text.is_empty() {
        agent.remove("instructions");
        agent.remove("instructionsBy");
    } else {
        agent.insert("instructions".into(), json!(text));
        agent.insert("instructionsBy".into(), json!(id(me)));
    }
}

/// Refusals of createAgent, worded as hub/convex/agents.ts words them.
const AGENT_NAME_DASH: &str = "An agent's name cannot start with \"-\"";
const ADD_TO_OTHERS_DEVICE: &str = "Only an owner or an admin can add an agent to a device someone else connected";

/// Who connected a device, while its key works. A revoked key is nobody's device. TS: agents.ts keyOwner
fn key_owner(r: &Read, key_id: &str) -> AppResult<Option<String>> {
    if key_id.is_empty() {
        return Ok(None);
    }
    let key = r.get(Table::ApiKeys, key_id)?.filter(|k| !truthy(k.get("revoked")));
    Ok(key.map(|k| str_of(&k, "createdBy").to_owned()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateArgs {
    workspace_id: String,
    name: String,
    #[serde(default, deserialize_with = "optional")]
    instructions: Option<String>,
    host_id: String,
}

/// A named agent with standing instructions, run on a device agent. TS: agents.ts:73 createAgent
fn create_agent(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let CreateArgs { workspace_id, name, instructions, host_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    id_arg(&host_id, Table::Members, "hostId")?;
    let me = require_member(ctx, w, &workspace_id)?;
    assert_can(ctx, w, &me, None, Feature::Agents, Level::Edit)?;
    if str_of(&me, "role") == "guest" {
        return Err(fail("forbidden", "Guests cannot add agents"));
    }
    let clean = js_slice(js_trim(&name), NAME_MAX);
    if clean.is_empty() || clean.contains(['<', '>', '@', '\n']) {
        return Err(fail("bad_request", "Give the agent a name without \"@\""));
    }
    // The name can reach a command line on the device it runs on, where a leading "-" would read as an option.
    if clean.starts_with('-') {
        return Err(fail("bad_request", AGENT_NAME_DASH));
    }
    // TS: `.withIndex('by_workspaceId_and_name', ...).first()`, the first made of that name.
    let taken = w.first(Table::Members, &[("workspaceId", json!(workspace_id)), ("name", json!(clean))])?;
    if let Some(taken) = taken.filter(|t| !truthy(t.get("removed"))) {
        if truthy(taken.get("archivedAt")) {
            return Err(fail(
                "conflict",
                format!(
                    "There is already an agent called {clean}, archived. Restore it on the Agents page, or pick another name."
                ),
            ));
        }
        return Err(fail("conflict", format!("There is already a member called {clean}")));
    }
    let host = host_for(w, &workspace_id, &host_id)?;
    // An agent runs on its device with that device's owner's sign-ins, so only they, or an owner or admin, put one there.
    if !is_admin(&me) && key_owner(w, agent_text(&host, "keyId"))?.as_deref() != Some(id(&me)) {
        return Err(fail("forbidden", ADD_TO_OTHERS_DEVICE));
    }
    let mut agent = Map::new();
    agent.insert("runtime".into(), json!("local"));
    if let Some(instructions) = &instructions {
        put_instructions(&mut agent, instructions, &me);
    }
    agent.insert("hostId".into(), json!(id(&host)));
    agent.insert("keyId".into(), json!(agent_text(&host, "keyId")));
    agent.insert("createdBy".into(), json!(id(&me)));
    let member = w.insert(
        Table::Members,
        fields(
            json!({ "workspaceId": workspace_id, "kind": "agent", "name": clean, "role": "member", "agent": agent }),
        ),
    )?;
    w.insert(
        Table::Grants,
        fields(json!({
            "workspaceId": workspace_id,
            "memberId": member,
            "perms": { "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" },
        })),
    )?;
    Ok(json!(member))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    member_id: String,
    #[serde(default, deserialize_with = "optional")]
    instructions: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    host_id: Option<String>,
    authority: Option<HostChange>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostChange {
    request_id: String,
    expected_host_id: String,
}

/// Who may change a named agent's instructions or device: an owner or admin, whoever made the
/// agent, or whoever connected the device it runs on now. Only an owner or admin may move it onto a
/// device someone else connected. TS: agents.ts assertMayChange
fn assert_may_change(r: &Read, me: &Doc, agent: &Doc, host: Option<&Doc>) -> AppResult<()> {
    if is_admin(me) {
        return Ok(());
    }
    let mine = |owner: Option<String>| owner.as_deref() == Some(id(me));
    if agent_text(agent, "createdBy") != id(me) && !mine(key_owner(r, agent_text(agent, "keyId"))?) {
        return Err(fail(
            "forbidden",
            format!("Only an owner, an admin or whoever made {} can change it", str_of(agent, "name")),
        ));
    }
    if let Some(host) = host {
        let key_id = agent_text(host, "keyId");
        if key_id != agent_text(agent, "keyId") && !mine(key_owner(r, key_id)?) {
            return Err(fail(
                "forbidden",
                "Only an owner or an admin can move an agent onto a device someone else connected",
            ));
        }
    }
    Ok(())
}

/// A named agent's instructions, or the device it runs on. TS: agents.ts:102 updateAgent
fn update_agent(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let UpdateArgs { member_id, instructions, host_id, authority } = args(a)?;
    id_arg(&member_id, Table::Members, "memberId")?;
    if let Some(h) = &host_id {
        id_arg(h, Table::Members, "hostId")?;
    }
    let agent = w.get(Table::Members, &member_id)?;
    let Some(agent) = agent.filter(|m| str_of(m, "kind") == "agent" && truthy(agent_field(m, "hostId"))) else {
        return Err(fail("not_found", "No such named agent"));
    };
    let workspace_id = str_of(&agent, "workspaceId");
    let me = require_member(ctx, w, workspace_id)?;
    assert_can(ctx, w, &me, None, Feature::Agents, Level::Edit)?;
    let host = match &host_id {
        Some(h) => Some(host_for(w, workspace_id, h)?),
        None => None,
    };
    assert_may_change(w, &me, &agent, host.as_ref())?;
    let apply = || {
        if let Some(host) = &host {
            // A run still held on the old device cannot follow the agent to another device.
            if agent_text(host, "keyId") != agent_text(&agent, "keyId") && holds_run(w, &agent)? {
                return Err(fail(
                    "conflict",
                    format!(
                        "{} is still running on its device. Let its run end before moving it.",
                        str_of(&agent, "name")
                    ),
                ));
            }
        }
        let mut next = agent.get("agent").and_then(Value::as_object).cloned().unwrap_or_default();
        if let Some(instructions) = &instructions {
            put_instructions(&mut next, instructions, &me);
        }
        if let Some(host) = &host {
            next.insert("hostId".into(), json!(id(host)));
            next.insert("keyId".into(), json!(agent_text(host, "keyId")));
        }
        w.patch(Table::Members, &member_id, fields(json!({ "agent": next })))?;
        Ok(Value::Null)
    };
    if host.is_none() {
        if authority.is_some() {
            return Err(fail("bad_request", "Authority arguments require a host change"));
        }
        return apply();
    }
    let Some(pin) = local_authority(w, workspace_id)? else {
        if authority.is_some() {
            return Err(fail("bad_request", "Authority arguments require a shared workspace"));
        }
        return apply();
    };
    let request = authority.ok_or_else(|| fail("bad_request", "A shared host move requires authority arguments"))?;
    id_arg(&request.expected_host_id, Table::Members, "expectedHostId")?;
    let resource = format!("run-host:{member_id}");
    let result = authority_command(
        w,
        pin,
        (parse_authority_id(&request.request_id)?, authority_digest(("run-host-member", id(&me)))?),
        resource.as_bytes(),
        Action::Control,
        (&request.expected_host_id, &host_id, &instructions),
        |_| {
            if agent_text(&agent, "hostId") != request.expected_host_id {
                return Err(fail("conflict", "The agent's host has changed"));
            }
            apply()
        },
    )?;
    Ok(result.reply.result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MemberArgs {
    member_id: String,
}

fn member_args(a: Value) -> AppResult<String> {
    let MemberArgs { member_id } = args(a)?;
    id_arg(&member_id, Table::Members, "memberId")?;
    Ok(member_id)
}

/// Ask a device to update its agent kit now (the Update button). TS: agents.ts:130 requestKitUpdate
fn request_kit_update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let member_id = member_args(a)?;
    let agent = w.get(Table::Members, &member_id)?;
    let Some(agent) =
        agent.filter(|m| str_of(m, "kind") == "agent" && !truthy(m.get("removed")) && truthy(agent_field(m, "keyId")))
    else {
        return Err(fail("not_found", "No such device agent"));
    };
    let workspace_id = str_of(&agent, "workspaceId");
    let me = require_member(ctx, w, workspace_id)?;
    let key_id = agent_text(&agent, "keyId");
    let key = w.get(Table::ApiKeys, key_id)?;
    let Some(key) = key.filter(|k| !truthy(k.get("revoked")) && str_of(k, "workspaceId") == workspace_id) else {
        return Err(fail("not_found", "That device is no longer connected"));
    };
    if !is_admin(&me) && str_of(&key, "createdBy") != id(&me) {
        return Err(fail("forbidden", "Only an owner, an admin or whoever connected this device can update it"));
    }
    let now = js_number(now_ms());
    w.patch(Table::ApiKeys, id(&key), fields(json!({ "updateRequestedAt": now })))?;
    // A copy on the device's status rows, which the Agents page reads, to show "Updating…".
    for m in rows(key_agents(w, id(&key), workspace_id)?, 200, |_| true) {
        if let Some(s) = unique(w, Table::AgentStatus, &[("memberId", json!(id(&m)))])? {
            w.patch(Table::AgentStatus, id(&s), fields(json!({ "updateRequestedAt": now })))?;
        }
    }
    Ok(Value::Null)
}

/// An agent an owner or admin may archive or restore, and who is asking. TS: agents.ts:154 adminOver
fn admin_over(ctx: &Ctx, w: &Write, member_id: &str, verb: &str) -> AppResult<(Doc, Doc)> {
    let agent = w.get(Table::Members, member_id)?;
    let Some(agent) = agent.filter(|m| str_of(m, "kind") == "agent" && !truthy(m.get("removed"))) else {
        return Err(fail("not_found", "No such agent"));
    };
    let me = require_member(ctx, w, str_of(&agent, "workspaceId"))?;
    if !is_admin(&me) {
        return Err(fail("forbidden", format!("Only an owner or an admin can {verb} an agent")));
    }
    Ok((agent, me))
}

/// Put an agent away (KOB-3). TS: agents.ts:164 archiveAgent
fn archive_agent(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let member_id = member_args(a)?;
    let (agent, me) = admin_over(ctx, w, &member_id, "archive")?;
    if truthy(agent.get("archivedAt")) {
        return Ok(Value::Null);
    }
    let name = str_of(&agent, "name");
    if truthy(agent_field(&agent, "keyId")) && !truthy(agent_field(&agent, "hostId")) {
        let named = named_on(w, &agent)?;
        if !named.is_empty() {
            let names = if named.len() == 3 {
                format!("{}, {} and others", str_of(&named[0], "name"), str_of(&named[1], "name"))
            } else {
                named.iter().map(|m| str_of(m, "name")).collect::<Vec<_>>().join(" and ")
            };
            let verb = if named.len() == 1 { "runs" } else { "run" };
            return Err(fail(
                "conflict",
                format!("{names} {verb} as {name}. Archive them, or move them to another device, first."),
            ));
        }
    }
    if holds_run(w, &agent)? {
        return Err(fail("conflict", format!("{name} is running. Stop its run, or let it end, before archiving it.")));
    }
    let now = now_ms();
    super::run_requests::end_for(w, "agentId", &member_id)?;
    w.patch(Table::Members, &member_id, fields(json!({ "archivedAt": js_number(now), "archivedBy": id(&me) })))?;
    retire_queued(w, &member_id, now)?;
    Ok(Value::Null)
}

/// Bring an archived agent back as it was. TS: agents.ts:188 restoreAgent
fn restore_agent(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let member_id = member_args(a)?;
    let (agent, _) = admin_over(ctx, w, &member_id, "restore")?;
    if !truthy(agent.get("archivedAt")) {
        return Ok(Value::Null);
    }
    let host = match agent_field(&agent, "hostId").and_then(Value::as_str).filter(|h| !h.is_empty()) {
        Some(h) => w.get(Table::Members, h)?,
        None => None,
    };
    if let Some(host) = host.filter(|h| truthy(h.get("archivedAt")) && !truthy(h.get("removed"))) {
        let (name, host) = (str_of(&agent, "name"), str_of(&host, "name"));
        return Err(fail("conflict", format!("{name} runs as {host}, which is archived. Restore {host} first.")));
    }
    w.patch(Table::Members, &member_id, fields(json!({ "archivedAt": null, "archivedBy": null })))?;
    Ok(Value::Null)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
}

fn workspace_args(a: Value) -> AppResult<String> {
    let WorkspaceArgs { workspace_id } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    Ok(workspace_id)
}

fn none() -> Reply {
    Ok(Visible::empty().map(|_: Value| json!([])))
}

/// `m.archivedBy`, or with `agent.` before it, `m.agent?.hostId`.
fn member_ref<'d>(m: &'d Doc, field: &str) -> Option<&'d str> {
    match field.strip_prefix("agent.") {
        Some(f) => agent_field(m, f).and_then(Value::as_str),
        None => m.get(field).and_then(Value::as_str),
    }
}

/// The archived agents, newest first, for the Agents page. TS: agents.ts:202 archived
fn archived(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some(me) = member_of(ctx, r, &workspace_id)?.filter(is_admin) else { return none() };
    let viewer = viewer_for(&me);
    let (mut rows, _) =
        ask_page(current_members(r, &workspace_id, "agent", true)?, &viewer, |m| Ok(truthy(m.get("archivedAt"))), 500)?;
    let at = |m: &Visible<Doc>| m.get().get("archivedAt").and_then(Value::as_f64).unwrap_or(0.0);
    rows.sort_by(|a, b| at(b).total_cmp(&at(a)));
    let mut out = Vec::new();
    for m in rows {
        let name_of = |field: &str| -> AppResult<Option<Value>> {
            let Some(other) = member_ref(m.get(), field).filter(|i| !i.is_empty()) else { return Ok(None) };
            Ok(r.get(Table::Members, other)?.map(|d| d["name"].clone()))
        };
        let by = name_of("archivedBy")?;
        let runs_as = name_of("agent.hostId")?;
        out.push(m.map(|m| {
            let mut o = json!({ "id": m["_id"], "name": m["name"], "archivedAt": m["archivedAt"] });
            if let Some(by) = by {
                o["by"] = by;
            }
            if let Some(host) = runs_as {
                o["runsAs"] = host;
            }
            o
        }));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// The names of archived agents, for naming who wrote something before it was archived, to those
/// who see them in the directory. TS: agents.ts:221 archivedNames
fn archived_names(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some(me) = member_of(ctx, r, &workspace_id)? else { return none() };
    let viewer = viewer_for(&me);
    let sees = directory_of(ctx, r, &me)?;
    let (rows, _) = ask_page(
        current_members(r, &workspace_id, "agent", true)?,
        &viewer,
        |m| Ok(truthy(m.get("archivedAt")) && sees.as_ref().map_or(Ok(true), |d| d.sees(ctx, r, m))?),
        500,
    )?;
    let out: Vec<Visible<Value>> =
        rows.into_iter().map(|m| m.map(|m| json!({ "id": m["_id"], "name": m["name"] }))).collect();
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

#[cfg(test)]
mod tests;
