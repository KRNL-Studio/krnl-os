//! runLimits.ts: whether a run would start for each agent, each device's policy as its owner sets
//! it, and the owner's changes to it. The policy itself is lib/runPolicy.ts (`run_policy`).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::{args, id_arg, optional, required};
use super::js::{js_number, truthy};
use super::run_policy::{
    agent_runs_on, any_row, device_access, entry_for, ids_in, index, level_for, rows_of, settings_of, Access, RunLevel,
    AGENT_RUNS_DEFAULT, AGENT_RUNS_MAX,
};
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    ask_page, assert_can, can_release_device, current_members, device_for, device_release_runs, directory_of,
    foreign_run, heard_at, key_agents, release_key_of, require_member, seen_member, unique, Feature, Level, RUNS_READ,
    STALE_RUN_MS,
};
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[
    ("runLimits:availability", Run::Query(availability)),
    ("runLimits:devices", Run::Query(devices)),
    ("runLimits:releaseHolds", Run::Query(release_holds)),
    ("runLimits:update", Run::Mutation(update)),
];

fn no_rows() -> Visible<Value> {
    Visible::<Vec<Value>>::empty().map(Value::Array)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceArgs {
    workspace_id: String,
    // When a limit lifts, so the UI runs the query again then. The answer does not read it.
    #[serde(default, rename = "refreshAt", deserialize_with = "optional")]
    _refresh_at: Option<f64>,
}

fn workspace_args(a: Value) -> AppResult<String> {
    let WorkspaceArgs { workspace_id, .. } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    Ok(workspace_id)
}

/// The device in an agent's name, after the @ (claude-code@rog runs on rog).
pub(super) fn device_in(name: &str) -> Option<&str> {
    let at = name.find('@')?;
    (at > 0 && at + 1 < name.len()).then(|| &name[at + 1..])
}

/// Device policy, and whether a run would start: a mention or an assignment starts one only where a
/// runner is (lib/agentHooks.ts). Project agents:edit is still checked when a run starts.
/// TS: hub/convex/runLimits.ts:18
pub fn availability(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(no_rows()) };
    let me = me.get();
    // A guest is given only the agents let into their projects (lib/directory.ts), so the answer names no others.
    let sees = directory_of(ctx, r, me)?;
    let seen = |a: &Doc| sees.as_ref().map_or(Ok(true), |d| d.sees(ctx, r, a));
    let (agents, _) = ask_page(current_members(r, &workspace_id, "agent", false)?, &viewer, seen, 500)?;
    let mut cache: HashMap<String, Access> = HashMap::new();
    let mut out = Vec::with_capacity(agents.len());
    for agent in agents {
        let a = agent.get();
        // How far a run this person starts reaches there, so an AI they said yes to asks again when it reaches further.
        let mut level = None;
        let access = match device_for(ctx, r, a)? {
            Some(device) => {
                level = Some(level_for(&device.key, str_of(me, "_id"), str_of(a, "_id")));
                let key_id = str_of(&device.key, "_id").to_owned();
                let access = match cache.get(&key_id) {
                    Some(known) => known.clone(),
                    None => device_access(r, &device.key, &device.owner, me)?,
                };
                cache.insert(key_id, access.clone());
                access
            }
            None => Access {
                allowed: false,
                can_request: false,
                reason: Some(format!(
                    "{} has no connected device with an active human owner. Ask its owner to reconnect it on the Agents page.",
                    str_of(a, "name")
                )),
                used: 0,
                usage_capped: false,
                limit: None,
                remaining: None,
                resets_at: None,
            },
        };
        let runs_on = a.get("agent").and_then(|g| g.get("hostId")).and_then(Value::as_str);
        let status = unique(r, Table::AgentStatus, &[("memberId", json!(runs_on.unwrap_or(str_of(a, "_id"))))])?;
        let runner = truthy(status.as_ref().and_then(|s| s.get("runner")));
        // TS: hub/convex/runLimits.ts:40. A named agent runs on its host's device. That is how it is set
        // up, which a guest is not told (KOB-65), even one who still holds workspace-wide access:
        // members.list hides the host from them too.
        let host = match runs_on.filter(|h| !h.is_empty()) {
            Some(_) if str_of(me, "role") == "guest" => None,
            Some(h) => r.get(Table::Members, h)?,
            None => Some(a.clone()),
        };
        let device = host.as_ref().and_then(|h| device_in(str_of(h, "name"))).map(str::to_owned);
        let access = access.to_value();
        out.push(agent.map(|a| {
            let mut o = json!({ "agentId": a["_id"], "access": access, "runner": runner });
            if let Some(level) = level {
                o["level"] = json!(if level == RunLevel::Edit { "edit" } else { "chat" });
            }
            if let Some(d) = device {
                o["device"] = json!(d);
            }
            o
        }));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/// TS: hub/convex/runLimits.ts holdDetails.
fn hold_details(r: &Read, key: &Doc, run: &Doc, now: f64) -> AppResult<Value> {
    let quiet = heard_at(run) < now - STALE_RUN_MS;
    let foreign = foreign_run(run, key);
    let agent = r.get(Table::Members, str_of(run, "agentId"))?;
    let by_id = run.get("starterId").filter(|v| !v.is_null()).or_else(|| run.get("requestedBy"));
    let by = match by_id.and_then(Value::as_str) {
        Some(id) => r.get(Table::Members, id)?,
        None => None,
    };
    let name =
        |m: Option<Doc>, otherwise: &str| m.and_then(|m| m.get("name").cloned()).unwrap_or_else(|| json!(otherwise));
    let mut held = json!({
        "runId": run["_id"], "agent": name(agent, "agent"), "startedBy": name(by, "someone"),
        "status": run.get("status"), "heardAt": js_number(heard_at(run)), "foreign": foreign, "quiet": quiet,
    });
    if let Some(at) = run.get("startedAt") {
        held["startedAt"] = at.clone();
    }
    Ok(held)
}

/// The runs the owner can release, including their own. TS: hub/convex/runLimits.ts heldOn.
fn held_on(r: &Read, key: &Doc) -> AppResult<Value> {
    let rows = device_release_runs(r, str_of(key, "_id"), RUNS_READ)?;
    let now = now_ms();
    let runs = rows.iter().map(|run| hold_details(r, key, run, now)).collect::<AppResult<Vec<_>>>()?;
    Ok(json!({ "unreadable": rows.len() == RUNS_READ, "runs": runs }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseHoldsArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    cursor: Option<String>,
}

/// TS: hub/convex/runLimits.ts releaseHolds.
fn release_holds(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    const READ_LIMIT: usize = 500;
    let ReleaseHoldsArgs { workspace_id, cursor } = args(a)?;
    id_arg(&workspace_id, Table::Workspaces, "workspaceId")?;
    let empty = || Ok(Visible::<Value>::empty().map(|_| json!({ "runs": [], "cursor": null })));
    let Some((_, me)) = seen_member(ctx, r, &workspace_id)? else { return empty() };
    if str_of(me.get(), "kind") != "human" {
        return empty();
    }
    let member_id = str_of(me.get(), "_id");
    let cursor = cursor
        .as_deref()
        .map(|value| {
            let decoded: Option<(String, f64, String)> =
                (value.len() <= 1024).then(|| serde_json::from_str(value).ok()).flatten();
            decoded
                .filter(|(member, time, _)| member == member_id && time.is_finite())
                .ok_or_else(|| AppError::app("bad_request", "Invalid held run cursor"))
        })
        .transpose()?;
    let mut range = index(Table::Runs, "by_workspaceId_and_outstandingHold")?
        .eq("workspaceId", workspace_id.as_str())
        .eq("outstandingHold", true);
    if let Some((_, time, _)) = &cursor {
        range = range.gte("_creationTime", *time);
    }
    let time_of = |run: &Doc| run["_creationTime"].as_f64().unwrap_or_default();
    let unseen = |run: &Doc| {
        cursor.as_ref().is_none_or(|(_, time, id)| time_of(run) != *time || str_of(run, "_id") > id.as_str())
    };
    let rows = rows_of(r.walk(&range, Order::Asc, None)?.filter(unseen), READ_LIMIT + 1);
    let now = now_ms();
    let mut keys: HashMap<String, Option<Doc>> = HashMap::new();
    let mut runs = Vec::new();
    let mut last = None;
    let mut last_visible = None;
    let mut more = rows.len() > READ_LIMIT;
    for run in rows.iter().take(READ_LIMIT) {
        last = Some(run);
        let Some(key_id) = release_key_of(run) else { continue };
        if !keys.contains_key(key_id) {
            let key = match r.get(Table::ApiKeys, key_id)? {
                Some(key) if can_release_device(r, me.get(), &key)? => Some(key),
                _ => None,
            };
            keys.insert(key_id.to_owned(), key);
        }
        let Some(key) = &keys[key_id] else { continue };
        if runs.len() == RUNS_READ {
            more = true;
            break;
        }
        let mut details = hold_details(r, key, run, now)?;
        details["keyId"] = key["_id"].clone();
        details["device"] = key["label"].clone();
        details["disconnected"] = key["revoked"].clone();
        runs.push(details);
        last_visible = Some(run);
    }
    let resume = if runs.len() == RUNS_READ { last_visible } else { last };
    let cursor =
        if more { resume.map(|run| json!([member_id, time_of(run), str_of(run, "_id")]).to_string()) } else { None };
    Ok(me.map(|_| json!({ "runs": runs, "cursor": cursor })))
}

/// A device's settings as its owner edits them: every allowed person with a level, those allowed
/// before levels at edit. TS: hub/convex/runLimits.ts:77
fn owner_settings(key: &Doc) -> Value {
    let mut s = settings_of(key)
        .cloned()
        .unwrap_or_else(|| fields(json!({ "allowed": [], "dailyLimit": 20, "overrides": [] })));
    if s.get("agentDailyLimit").is_none_or(Value::is_null) {
        s.insert("agentDailyLimit".into(), js_number(AGENT_RUNS_DEFAULT));
    }
    let levels: Vec<Value> = ids_in(Some(&s), "allowed")
        .into_iter()
        .map(|id| {
            let kept = entry_for(s.get("levels"), "memberId", id).cloned();
            kept.unwrap_or_else(|| json!({ "memberId": id, "level": "edit" }))
        })
        .collect();
    s.insert("levels".into(), Value::Array(levels));
    Value::Object(s)
}

/// The agents on a device that are not archived: whose level each allowed person has (KOB-11).
fn agents_on(r: &Read, key: &Doc, workspace_id: &str) -> AppResult<Value> {
    let walk = key_agents(r, str_of(key, "_id"), workspace_id)?.filter(|a| !a.contains_key("archivedAt"));
    let agents = rows_of(walk, 200).iter().map(|a| json!({ "agentId": a["_id"], "name": a["name"] })).collect();
    Ok(Value::Array(agents))
}

/// The workspace's devices, with each one's policy as it applies to the caller and, for the owner,
/// to everyone they allowed. TS: hub/convex/runLimits.ts:84
pub fn devices(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let workspace_id = workspace_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &workspace_id)? else { return Ok(no_rows()) };
    let me = me.get();
    // A guest is shown only the devices that run an agent let into their projects (lib/directory.ts).
    let sees = directory_of(ctx, r, me)?;
    let hosts_seen = |key: &Doc| -> AppResult<bool> {
        let Some(d) = &sees else { return Ok(true) };
        any_row(key_agents(r, str_of(key, "_id"), &workspace_id)?, |agent| d.sees(ctx, r, agent))
    };
    let owners: RefCell<HashMap<String, Doc>> = RefCell::default();
    let range = index(Table::ApiKeys, "by_workspaceId_and_revoked")?
        .eq("workspaceId", workspace_id.as_str())
        .eq("revoked", false);
    let keep = |key: &Doc| -> AppResult<bool> {
        let Some(owner) = r.get(Table::Members, str_of(key, "createdBy"))? else { return Ok(false) };
        if truthy(owner.get("removed"))
            || str_of(&owner, "kind") != "human"
            || str_of(&owner, "workspaceId") != workspace_id
            || !hosts_seen(key)?
        {
            return Ok(false);
        }
        owners.borrow_mut().insert(str_of(key, "_id").to_owned(), owner);
        Ok(true)
    };
    let (keys, _) = ask_page(r.walk(&range, Order::Asc, None)?, &viewer, keep, 200)?;
    let owners = owners.into_inner();
    let mut out = Vec::with_capacity(keys.len());
    for key in keys {
        let k = key.get();
        let owner = owners.get(str_of(k, "_id")).expect("every key kept has its owner");
        let own = str_of(owner, "_id") == str_of(me, "_id");
        let mut usage = Vec::new();
        if own {
            let mut ids = vec![str_of(owner, "_id")];
            for id in ids_in(settings_of(k), "allowed") {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
            for id in ids {
                let person = r
                    .get(Table::Members, id)?
                    .filter(|p| !truthy(p.get("removed")) && str_of(p, "workspaceId") == workspace_id);
                let Some(person) = person else { continue };
                usage.push(json!({ "memberId": id, "access": device_access(r, k, owner, &person)?.to_value() }));
            }
        }
        // Never expose the key, its hash, or other people's quotas to a non-owner.
        let settings = own.then(|| owner_settings(k));
        let access = device_access(r, k, owner, me)?.to_value();
        let held = if own { Some(held_on(r, k)?) } else { None };
        let agent_runs = if own { Some(agent_runs_on(r, k)?.to_value()) } else { None };
        let agents = if own { Some(agents_on(r, k, &workspace_id)?) } else { None };
        let (owner_id, owner_name) = (owner["_id"].clone(), owner["name"].clone());
        out.push(key.map(|k| {
            let mut o = json!({
                "keyId": k["_id"], "label": k["label"], "ownerId": owner_id, "ownerName": owner_name,
                "access": access, "usage": usage,
            });
            for (field, v) in [("settings", settings), ("held", held), ("agentRuns", agent_runs), ("agents", agents)] {
                if let Some(v) = v {
                    o[field] = v;
                }
            }
            o
        }));
    }
    Ok(Visible::from_rows(out).flatten().map(Value::Array))
}

/* ------------------------------------------------------------------ update */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentLevel {
    agent_id: String,
    #[serde(rename = "level")]
    _level: RunLevel,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersonLevel {
    member_id: String,
    #[serde(rename = "level")]
    _level: RunLevel,
    #[serde(default, deserialize_with = "optional")]
    agents: Option<Vec<AgentLevel>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Override {
    member_id: String,
    #[serde(deserialize_with = "required")]
    limit: Option<f64>,
}

/// schema.ts `runSettings`, as its validator takes it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Settings {
    allowed: Vec<String>,
    #[serde(default, deserialize_with = "optional")]
    levels: Option<Vec<PersonLevel>>,
    daily_limit: f64,
    overrides: Vec<Override>,
    #[serde(default, deserialize_with = "optional")]
    agent_daily_limit: Option<f64>,
    #[serde(default, deserialize_with = "optional")]
    push: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateArgs {
    key_id: String,
    settings: Value,
}

/// The arguments as the validators take them: the settings checked, and as they were sent, which is
/// what is stored (`...settings`).
fn update_args(a: Value) -> AppResult<(String, serde_json::Map<String, Value>, Settings)> {
    let UpdateArgs { key_id, settings } = args(a)?;
    id_arg(&key_id, Table::ApiKeys, "keyId")?;
    let s: Settings = args(settings.clone())?;
    let member = |id: &str| id_arg(id, Table::Members, "settings");
    for id in s.allowed.iter().chain(s.push.iter().flatten()) {
        member(id)?;
    }
    for o in &s.overrides {
        member(&o.member_id)?;
    }
    for l in s.levels.iter().flatten() {
        member(&l.member_id)?;
        for a in l.agents.iter().flatten() {
            member(&a.agent_id)?;
        }
    }
    let Value::Object(sent) = settings else { return Err(AppError::BadArgs("settings must be an object".into())) };
    Ok((key_id, sent, s))
}

fn bad_request(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// `Number.isSafeInteger(n) && n >= 0`.
fn valid_limit(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&n)
}

/// `[...new Set(ids)].filter((id) => id !== me)`.
fn people_but(ids: &[String], me: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in ids {
        if id != me && !out.contains(id) {
            out.push(id.clone());
        }
    }
    out
}

/// Whether each id names a current person of the workspace.
fn current_people(w: &Write, ids: &[String], workspace_id: &str) -> AppResult<()> {
    for id in ids {
        let person = w.get(Table::Members, id)?;
        let current = person.is_some_and(|p| {
            !truthy(p.get("removed")) && str_of(&p, "kind") == "human" && str_of(&p, "workspaceId") == workspace_id
        });
        if !current {
            return Err(bad_request("Pick current people from this workspace"));
        }
    }
    Ok(())
}

/// Whether some value comes twice (`new Set(xs).size !== xs.length`).
fn repeats<'a>(xs: impl IntoIterator<Item = &'a str>) -> bool {
    let mut seen = HashSet::new();
    xs.into_iter().any(|x| !seen.insert(x))
}

/// The device's owner sets who may start runs on it, how many, and how far each person's runs reach.
/// TS: hub/convex/runLimits.ts:145
pub fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let (key_id, mut sent, settings) = update_args(a)?;
    let key = w.get(Table::ApiKeys, &key_id)?.filter(|k| !truthy(k.get("revoked")));
    let Some(key) = key else { return Err(AppError::app("not_found", "That device is no longer connected")) };
    let workspace_id = str_of(&key, "workspaceId");
    let me = require_member(ctx, w, workspace_id)?;
    let me_id = str_of(&me, "_id");
    if str_of(&me, "kind") != "human" || str_of(&key, "createdBy") != me_id {
        return Err(AppError::app("forbidden", "Only the person who owns this device can change who starts runs"));
    }
    assert_can(ctx, w, &me, None, Feature::Agents, Level::Edit)?;
    if !valid_limit(settings.daily_limit) || settings.overrides.iter().any(|o| o.limit.is_some_and(|l| !valid_limit(l)))
    {
        return Err(bad_request("Use a non-negative whole-number daily limit, or unlimited for a person"));
    }
    let stored = settings_of(&key);
    let kept_limit = stored.and_then(|s| s.get("agentDailyLimit")).filter(|v| !v.is_null());
    let agent_limit = settings.agent_daily_limit.map(js_number).or_else(|| kept_limit.cloned());
    if let Some(l) = &agent_limit {
        if !l.as_f64().is_some_and(|l| valid_limit(l) && l <= AGENT_RUNS_MAX) {
            return Err(bad_request(format!("Give agents a whole-number daily limit from 0 to {AGENT_RUNS_MAX}")));
        }
    }
    if settings.allowed.len() > 500
        || settings.overrides.len() > 500
        || settings.push.as_ref().map_or(0, Vec::len) > 500
    {
        return Err(bad_request("Too many people"));
    }
    let allowed = people_but(&settings.allowed, me_id);
    current_people(w, &allowed, workspace_id)?;
    if repeats(settings.overrides.iter().map(|o| o.member_id.as_str()))
        || settings.overrides.iter().any(|o| !allowed.contains(&o.member_id))
    {
        return Err(bad_request("Set one override per allowed person"));
    }
    // Who may message the owner's running sessions. A client that does not send it (an older tab)
    // leaves it as it was.
    let push: Option<Vec<String>> = match &settings.push {
        None => stored
            .and_then(|s| s.get("push"))
            .and_then(Value::as_array)
            .map(|p| p.iter().filter_map(Value::as_str).map(str::to_owned).collect()),
        Some(p) => Some(people_but(p, me_id)),
    };
    current_people(w, push.as_deref().unwrap_or_default(), workspace_id)?;
    // TS: hub/convex/runLimits.ts:175. Each allowed person's level (KOB-11). Someone given none keeps
    // what they had: edit if they were allowed before levels existed, chat if they are newly allowed. A
    // client that sends no levels (an older tab) changes nobody's.
    let levels_sent = settings.levels.as_deref().unwrap_or_default();
    if levels_sent.len() > 500
        || repeats(levels_sent.iter().map(|l| l.member_id.as_str()))
        || levels_sent.iter().any(|l| !allowed.contains(&l.member_id))
    {
        return Err(bad_request("Set one level per allowed person"));
    }
    let on_device: HashSet<String> =
        rows_of(key_agents(w, &key_id, workspace_id)?, 200).iter().map(|a| str_of(a, "_id").to_owned()).collect();
    for l in levels_sent {
        let ids: Vec<&str> = l.agents.iter().flatten().map(|a| a.agent_id.as_str()).collect();
        if repeats(ids.iter().copied()) || ids.iter().any(|id| !on_device.contains(*id)) {
            return Err(bad_request("Set levels only for agents on this device"));
        }
    }
    let was_allowed = ids_in(stored, "allowed");
    let levels: Vec<Value> = allowed
        .iter()
        .map(|id| {
            entry_for(sent.get("levels"), "memberId", id)
                .or_else(|| entry_for(stored.and_then(|s| s.get("levels")), "memberId", id))
                .cloned()
                .unwrap_or_else(|| {
                    let level = if was_allowed.contains(&id.as_str()) { "edit" } else { "chat" };
                    json!({ "memberId": id, "level": level })
                })
        })
        .collect();
    // A client that does not send the agents' limit (an older tab) leaves it as it was.
    sent.insert("allowed".into(), json!(allowed));
    sent.insert("levels".into(), Value::Array(levels));
    if let Some(l) = agent_limit {
        sent.insert("agentDailyLimit".into(), l);
    }
    if let Some(p) = push {
        sent.insert("push".into(), json!(p));
    }
    w.patch(Table::ApiKeys, &key_id, fields(json!({ "runSettings": sent })))?;
    Ok(Value::Null)
}

/// hub/convex/runLimits.test.ts, on rows put in the store directly. Its `world()` signs Rohan and
/// Marlene in, and connects Rohan's device rog, whose runner polls as codex@rog. A run here is the
/// row `runs:start` writes, and time passes by moving every run's creation time back: today's tests
/// move `Date.now` forward instead.
#[cfg(test)]
mod tests {
    use krnl_core::access::Viewer;
    use krnl_core::new_id;
    use krnl_store::sign_in::{self, Via};
    use krnl_store::test_support::{test_dir, TempDir};
    use krnl_store::Store;

    use super::super::run_policy::{notify_refusal, DAY};
    use super::super::{Mutation, Query};
    use super::*;
    use crate::access::Perms;
    use crate::{App, Identity};

    struct World {
        app: App,
        rohan: Identity,
        marlene: Identity,
        ws: String,
        owner: String,
        person: String,
        key: String,
        agent: String,
        _dir: TempDir,
    }

    impl World {
        fn new(name: &str) -> World {
            let dir = test_dir(&format!("krnl-run-limits-{name}-"));
            let store = Store::open_for_test(&dir.path().join("krnl.db"), &[12u8; 32]).unwrap();
            let rohan = Identity { token_identifier: "local|rohan".into(), name: "Rohan".into(), email: String::new() };
            let marlene =
                Identity { token_identifier: "test|marlene".into(), name: "Marlene".into(), email: String::new() };
            let app = App::new(store, rohan.clone(), None);
            let put = |table: Table, v: Value| {
                app.store
                    .write(|w| {
                        let token = v.get("tokenIdentifier").and_then(Value::as_str).map(str::to_owned);
                        let id = w.insert(table, fields(v))?;
                        if let (Table::Users, Some(token)) = (table, token) {
                            sign_in::bind(w, &token, &id, Via::Ensure)?;
                        }
                        Ok(id)
                    })
                    .unwrap()
            };
            let rohan_user = put(Table::Users, json!({ "tokenIdentifier": rohan.token_identifier, "name": "Rohan" }));
            let marlene_user =
                put(Table::Users, json!({ "tokenIdentifier": marlene.token_identifier, "name": "Marlene" }));
            let ws = put(Table::Workspaces, json!({ "name": "Atlas", "color": "#000", "createdBy": rohan_user }));
            let owner = put(
                Table::Members,
                json!({ "workspaceId": ws, "kind": "human", "userId": rohan_user, "name": "Rohan", "role": "owner" }),
            );
            // Marlene came in with a room code for the whole workspace, editing everything.
            let person = put(
                Table::Members,
                json!({ "workspaceId": ws, "kind": "human", "userId": marlene_user, "name": "Marlene", "role": "member" }),
            );
            put(Table::Grants, json!({ "workspaceId": ws, "memberId": person, "perms": Perms::ALL_EDIT }));
            let key = put(
                Table::ApiKeys,
                json!({ "workspaceId": ws, "label": "rog", "tokenHash": "h", "hint": "0000", "perms": Perms::ALL_EDIT,
                        "createdBy": owner, "revoked": false }),
            );
            let agent = put(
                Table::Members,
                json!({ "workspaceId": ws, "kind": "agent", "name": "codex@rog", "role": "member",
                        "agent": { "runtime": "local", "createdBy": owner, "keyId": key } }),
            );
            put(Table::Grants, json!({ "workspaceId": ws, "memberId": agent, "perms": Perms::ALL_EDIT }));
            put(
                Table::AgentStatus,
                json!({ "memberId": agent, "workspaceId": ws, "doing": "idle", "device": "rog", "runner": true,
                        "lastSeen": now_ms() }),
            );
            World { _dir: dir, app, rohan, marlene, ws, owner, person, key, agent }
        }

        fn put(&self, table: Table, v: Value) -> String {
            self.app
                .store
                .write(|w| {
                    let token = v.get("tokenIdentifier").and_then(Value::as_str).map(str::to_owned);
                    let id = w.insert(table, fields(v))?;
                    if let (Table::Users, Some(token)) = (table, token) {
                        sign_in::bind(w, &token, &id, Via::Ensure)?;
                    }
                    Ok(id)
                })
                .unwrap()
        }

        fn patch(&self, table: Table, id: &str, v: Value) {
            self.app.store.write(|w| w.patch(table, id, fields(v)).map(|_| ())).unwrap();
        }

        fn row(&self, table: Table, id: &str) -> Doc {
            self.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
        }

        fn query(&self, who: &Identity, f: Query, a: Value) -> Value {
            let ctx = Ctx::new(&self.app, who);
            self.app.store.read(|r| Ok(f(&ctx, r, a))).unwrap().unwrap().into_inner()
        }

        fn mutate(&self, who: &Identity, f: Mutation, a: Value) -> AppResult<Value> {
            let ctx = Ctx::new(&self.app, who);
            self.app
                .store
                .write(|w| f(&ctx, w, a).map_err(anyhow::Error::from))
                .map_err(|e| e.downcast::<AppError>().unwrap_or_else(AppError::Internal))
        }

        fn update(&self, who: &Identity, settings: Value) -> AppResult<Value> {
            self.mutate(who, update, json!({ "keyId": self.key, "settings": settings }))
        }

        /// `allow(dailyLimit, limit)`: Marlene may start runs on rog, with their own limit if one is given.
        fn allow(&self, daily_limit: f64, limit: Option<Value>) {
            let overrides = match limit {
                Some(l) => json!([{ "memberId": self.person, "limit": l }]),
                None => json!([]),
            };
            let settings =
                json!({ "allowed": [self.person], "dailyLimit": js_number(daily_limit), "overrides": overrides });
            assert_eq!(self.update(&self.rohan, settings).unwrap(), Value::Null);
        }

        fn devices(&self, who: &Identity) -> Value {
            self.query(who, devices, json!({ "workspaceId": self.ws }))
        }

        fn availability(&self, who: &Identity) -> Value {
            self.query(who, availability, json!({ "workspaceId": self.ws, "refreshAt": 0 }))
        }

        /// What Marlene is shown of rog (`policy()`).
        fn policy(&self) -> Value {
            self.devices(&self.marlene)[0]["access"].clone()
        }

        /// A named agent, Scout, run by codex@rog.
        fn named(&self) -> String {
            self.put(
                Table::Members,
                json!({ "workspaceId": self.ws, "kind": "agent", "name": "Scout", "role": "member",
                        "agent": { "runtime": "local", "hostId": self.agent, "keyId": self.key, "createdBy": self.owner } }),
            )
        }

        /// The row `runs:start` writes for a run `by` starts of `agent` on rog.
        fn start(&self, by: &str, agent: &str) -> String {
            self.put(Table::Runs, self.run_row(by, agent, "queued"))
        }

        fn run_row(&self, by: &str, agent: &str, status: &str) -> Value {
            json!({ "workspaceId": self.ws, "agentId": agent, "requestedBy": by, "starterId": by, "deviceKeyId": self.key,
                    "prompt": "Go", "status": status, "expiresAt": now_ms() + DAY })
        }

        /// Time passes: every run was made `ms` earlier than it was.
        fn pass(&self, ms: f64) {
            self.app.store.write(|w| Ok(w.conn().execute("update runs set created = created - ?1", [ms])?)).unwrap();
        }

        /// A run made at `at`.
        fn made_at(&self, run: &str, at: f64) {
            let set = "update runs set created = ?1 where id = ?2";
            self.app.store.write(|w| Ok(w.conn().execute(set, krnl_store::rusqlite::params![at, run])?)).unwrap();
        }

        fn created(&self, run: &str) -> f64 {
            self.row(Table::Runs, run)["_creationTime"].as_f64().unwrap()
        }

        fn rows(&self, table: Table, field: &str, value: &str) -> Vec<Doc> {
            self.app
                .store
                .read(|r| Ok(rows_of(r.scan(table, &[(field, json!(value))], Order::Asc, None)?, 1000)))
                .unwrap()
        }
    }

    fn app_error(e: AppError) -> (String, String) {
        match e {
            AppError::App { code, message } => (code.to_owned(), message),
            other => panic!("not an app error: {other:?}"),
        }
    }

    fn reason(access: &Value) -> &str {
        access["reason"].as_str().unwrap_or_default()
    }

    #[test]
    fn the_device_owner_is_always_allowed_uncapped_with_usage_shared_across_its_agents() {
        let x = World::new("owner");
        x.update(&x.rohan, json!({ "allowed": [], "dailyLimit": 0, "overrides": [] })).unwrap();
        let named = x.named();
        for i in 0..25 {
            x.start(&x.owner, if i % 2 == 1 { &named } else { &x.agent });
        }
        let access = &x.devices(&x.rohan)[0]["access"];
        assert_eq!(
            (&access["allowed"], &access["used"], &access["limit"], &access["remaining"]),
            (&json!(true), &json!(25), &Value::Null, &Value::Null)
        );
    }

    /// The refusal `runs:start` and a mention give (the runs port and lib/agentHooks.ts) is the one
    /// the policy writes, which is checked here.
    #[test]
    fn default_settings_refuse_a_person() {
        let x = World::new("default");
        let refusal = "Requests on rog wait for Rohan to send them.";
        let mine = x.policy();
        assert_eq!((&mine["allowed"], reason(&mine)), (&json!(false), refusal));
        assert_eq!((&mine["remaining"], &mine["limit"]), (&json!(0), &json!(20)));
        let agents = x.availability(&x.marlene);
        assert_eq!(agents.as_array().unwrap().len(), 1);
        assert_eq!(agents[0]["agentId"], json!(x.agent));
        assert_eq!(
            (&agents[0]["access"], &agents[0]["runner"], &agents[0]["device"]),
            (&mine, &json!(true), &json!("rog"))
        );
    }

    #[test]
    fn an_allowed_person_gets_20_per_device_in_a_rolling_window_including_cancelled_runs() {
        let x = World::new("window");
        x.allow(20.0, None);
        let named = x.named();
        let first = x.put(Table::Runs, x.run_row(&x.person, &x.agent, "cancelled"));
        for i in 1..20 {
            x.start(&x.person, if i % 2 == 1 { &named } else { &x.agent });
        }
        let p = x.policy();
        assert_eq!((&p["used"], &p["remaining"], &p["allowed"]), (&json!(20), &json!(0), &json!(false)));
        assert_eq!(p["resetsAt"].as_f64(), Some(x.created(&first) + DAY));
        let said = reason(&p);
        assert!(
            said.starts_with("You have used your 20 runs on rog in the last 24 hours; the next run becomes available ")
        );
        assert!(said.ends_with(" UTC. Ask Rohan to change your limit on the Agents page."), "{said}");
        // A day less a minute on, still refused; a day and a minute on, free again.
        // A one-second margin flaked when 19 inserts took over a second on a busy 2-vCPU CI guest.
        x.pass(DAY - 60_000.0);
        assert!(reason(&x.policy()).contains("20 runs"));
        x.pass(120_000.0);
        assert_eq!((&x.policy()["allowed"], &x.policy()["used"]), (&json!(true), &json!(0)));
        x.start(&x.person, &x.agent);
        assert_eq!(x.policy()["used"], json!(1));
    }

    #[test]
    fn per_person_limits_unlimited_zero_and_a_changed_default_apply_immediately() {
        let x = World::new("limits");
        x.allow(20.0, Some(json!(2)));
        x.start(&x.person, &x.agent);
        x.start(&x.person, &x.agent);
        assert!(reason(&x.policy()).contains("2 runs on rog"));
        assert_eq!(x.policy()["allowed"], json!(false));
        x.allow(0.0, Some(Value::Null));
        for _ in 0..23 {
            x.start(&x.person, &x.agent);
        }
        let p = x.policy();
        assert_eq!((&p["used"], &p["allowed"], &p["limit"]), (&json!(25), &json!(true), &Value::Null));
        x.allow(20.0, Some(json!(0)));
        let p = x.policy();
        assert_eq!(reason(&p), "Rohan has set your run limit on rog to 0. Ask Rohan to change it on the Agents page.");
        assert!(!p.as_object().unwrap().contains_key("resetsAt"));
        x.allow(30.0, None);
        assert_eq!(x.policy()["remaining"], json!(5));
        x.allow(2000.0, None);
        assert_eq!(x.policy()["remaining"], json!(1975));
    }

    #[test]
    fn a_reduced_limit_waits_for_enough_of_the_newest_runs_to_age_out() {
        let x = World::new("reduced");
        x.allow(20.0, None);
        let now = now_ms();
        let runs = [x.start(&x.person, &x.agent), x.start(&x.person, &x.agent), x.start(&x.person, &x.agent)];
        for (run, at) in runs.iter().zip([now - 120_000.0, now - 60_000.0, now]) {
            x.made_at(run, at);
        }
        x.allow(20.0, Some(json!(2)));
        assert_eq!(x.policy()["resetsAt"].as_f64(), Some(now - 60_000.0 + DAY));
        // A day after the first run, the two after it still count.
        x.pass(DAY - 120_000.0);
        assert!(reason(&x.policy()).contains("2 runs"));
        // A day after the second, only the last does.
        x.pass(60_000.0);
        assert_eq!(x.policy()["allowed"], json!(true));
    }

    #[test]
    fn only_the_device_owner_can_edit_policy_even_against_workspace_admins_and_owners() {
        let x = World::new("owner-only");
        let refused =
            ("forbidden".to_owned(), "Only the person who owns this device can change who starts runs".to_owned());
        for role in ["member", "admin", "owner"] {
            x.patch(Table::Members, &x.person, json!({ "role": role }));
            let settings = json!({ "allowed": [x.person], "dailyLimit": 100, "overrides": [] });
            assert_eq!(app_error(x.update(&x.marlene, settings).unwrap_err()), refused, "{role}");
        }
        x.allow(20.0, None);
        x.patch(Table::ApiKeys, &x.key, json!({ "createdBy": x.person }));
        let settings = json!({ "allowed": [], "dailyLimit": 20, "overrides": [] });
        assert_eq!(app_error(x.update(&x.rohan, settings).unwrap_err()), refused);
    }

    /// `runs:start` and a mention both refuse through `notifyRefusal` (the runs port), which is called
    /// here as they call it.
    #[test]
    fn owner_refusal_inbox_notifications_are_deduplicated_for_24_hours() {
        let x = World::new("refusals");
        // A person without standing access gets a request. A zero limit still gives a refusal.
        x.allow(0.0, None);
        let anyone = Viewer { user_id: String::new(), memberships: HashMap::new() };
        let refuse = || {
            let (key, owner, person) =
                (x.row(Table::ApiKeys, &x.key), x.row(Table::Members, &x.owner), x.row(Table::Members, &x.person));
            let access = x.app.store.read(|r| Ok(device_access(r, &key, &owner, &person)?)).unwrap();
            let why = access.reason.unwrap();
            x.app.store.write(|w| Ok(notify_refusal(w, &anyone, &key, &owner, &person, &why)?)).unwrap();
        };
        let notices = || {
            let inbox = x.rows(Table::Notifications, "recipientId", &x.owner);
            inbox
                .into_iter()
                .filter(|n| str_of(n, "title") == "Marlene could not start a run on rog")
                .collect::<Vec<_>>()
        };
        refuse();
        refuse();
        let told = notices();
        assert_eq!(told.len(), 1);
        assert_eq!((&told[0]["kind"], &told[0]["actorId"]), (&json!("run"), &json!(x.person)));
        assert!(str_of(&told[0], "preview").contains("set your run limit on rog to 0"));
        let receipt = || x.rows(Table::RunRefusals, "deviceKeyId", &x.key);
        let id = str_of(&receipt()[0], "_id").to_owned();
        // A day less a second since the owner was told.
        x.patch(Table::RunRefusals, &id, json!({ "notifiedAt": now_ms() - DAY + 1000.0 }));
        refuse();
        assert_eq!(notices().len(), 1);
        // A day since.
        let before = now_ms();
        x.patch(Table::RunRefusals, &id, json!({ "notifiedAt": before - DAY }));
        refuse();
        assert_eq!(notices().len(), 2);
        let receipts = receipt();
        assert_eq!(receipts.len(), 1);
        assert_eq!(receipts[0]["starterId"], json!(x.person));
        assert!(receipts[0]["notifiedAt"].as_f64().unwrap() >= before);
    }

    #[test]
    fn unlimited_usage_has_a_bounded_display_while_larger_finite_quotas_count_accurately() {
        let x = World::new("display");
        x.allow(20.0, Some(Value::Null));
        x.app
            .store
            .write(|w| {
                for _ in 0..1002 {
                    w.insert(Table::Runs, fields(x.run_row(&x.person, &x.agent, "done")))?;
                }
                Ok(())
            })
            .unwrap();
        let p = x.policy();
        assert_eq!(
            (&p["used"], &p["usageCapped"], &p["remaining"], &p["allowed"]),
            (&json!(1000), &json!(true), &Value::Null, &json!(true))
        );
        x.allow(2000.0, None);
        assert_eq!((&x.policy()["remaining"], &x.policy()["allowed"]), (&json!(998), &json!(true)));
        x.allow(1001.0, None);
        let p = x.policy();
        assert!(reason(&p).contains("1001 runs"));
        assert_eq!((&p["remaining"], &p["allowed"]), (&json!(0), &json!(false)));
    }

    /// The first half of today's case, a person refused for want of agents:edit, is `runs:start`'s
    /// own check (the runs port).
    #[test]
    fn policy_updates_validate_people_and_limits() {
        let x = World::new("validate");
        x.allow(20.0, None);
        let limits = "Use a non-negative whole-number daily limit, or unlimited for a person";
        for (settings, said) in [
            (
                json!({ "allowed": [x.agent], "dailyLimit": 20, "overrides": [] }),
                "Pick current people from this workspace",
            ),
            (json!({ "allowed": [x.person], "dailyLimit": -1, "overrides": [] }), limits),
            (json!({ "allowed": [x.person], "dailyLimit": 1.5, "overrides": [] }), limits),
            (json!({ "allowed": [x.person], "dailyLimit": 9_007_199_254_740_992.0, "overrides": [] }), limits),
            (
                json!({ "allowed": [], "dailyLimit": 20, "overrides": [{ "memberId": x.person, "limit": null }] }),
                "Set one override per allowed person",
            ),
        ] {
            let e = x.update(&x.rohan, settings.clone()).unwrap_err();
            assert_eq!(app_error(e), ("bad_request".to_owned(), said.to_owned()), "{settings}");
        }
    }

    /// Today's case also has `runs:start` and `summon` refuse such an agent (the runs port); here, the
    /// answer the Agents page reads before either.
    #[test]
    fn device_less_agents_have_no_device_to_start_on() {
        let x = World::new("orphan");
        let orphan = x.put(
            Table::Members,
            json!({ "workspaceId": x.ws, "kind": "agent", "name": "Orphan", "role": "member",
                    "agent": { "runtime": "local", "createdBy": x.owner } }),
        );
        x.put(Table::Grants, json!({ "workspaceId": x.ws, "memberId": orphan, "perms": Perms::ALL_EDIT }));
        let agents = x.availability(&x.rohan);
        let found = agents.as_array().unwrap().iter().find(|a| a["agentId"] == json!(orphan)).unwrap();
        assert_eq!(
            found,
            &json!({ "agentId": orphan, "runner": false, "access": {
                "allowed": false, "used": 0, "usageCapped": false, "limit": null, "remaining": null,
                "reason": "Orphan has no connected device with an active human owner. Ask its owner to reconnect it on the Agents page." } })
        );
    }

    #[test]
    fn non_owners_see_only_their_own_device_quota_and_revoked_devices_are_unavailable() {
        let x = World::new("non-owner");
        x.allow(20.0, None);
        let devices = x.devices(&x.marlene);
        let rog = devices[0].as_object().unwrap();
        assert_eq!(
            (&rog["usage"], &rog["access"]["allowed"], &rog["access"]["remaining"]),
            (&json!([]), &json!(true), &json!(20))
        );
        for hidden in ["settings", "tokenHash", "hint", "held", "agentRuns", "agents"] {
            assert!(!rog.contains_key(hidden), "{hidden}");
        }
        x.patch(Table::ApiKeys, &x.key, json!({ "revoked": true }));
        assert_eq!(x.availability(&x.marlene)[0]["access"]["allowed"], json!(false));
        assert_eq!(x.devices(&x.marlene), json!([]));
    }

    #[test]
    fn devices_lists_a_device_connected_after_200_revoked_keys() {
        let x = World::new("revoked");
        for i in 1..=200 {
            x.put(
                Table::ApiKeys,
                json!({ "workspaceId": x.ws, "label": format!("Old {i}"), "tokenHash": format!("old-{i}"), "hint": "0000",
                        "perms": Perms::ALL_EDIT, "createdBy": x.owner, "revoked": true }),
            );
        }
        x.put(
            Table::ApiKeys,
            json!({ "workspaceId": x.ws, "label": "New laptop", "tokenHash": "new", "hint": "0000",
                    "perms": Perms::ALL_EDIT, "createdBy": x.owner, "revoked": false }),
        );
        let labels: Vec<Value> = x.devices(&x.rohan).as_array().unwrap().iter().map(|d| d["label"].clone()).collect();
        assert_eq!(labels, vec![json!("rog"), json!("New laptop")]);
    }

    // TS: hub/convex/runLimits.test.ts, indexed device holds and hold pages (KOB-403).
    #[test]
    fn hold_pages_skip_cancelled_history_and_release_only_confirmed_runs() {
        let x = World::new("held-run-pages");
        let base = x.run_row(&x.owner, &x.agent, "cancelled");
        let (hold, legacy) = x
            .app
            .store
            .write(|w| {
                for _ in 0..1100 {
                    let mut released = base.clone();
                    released["releasedAt"] = json!(2);
                    w.insert(Table::Runs, fields(released))?;
                }
                for _ in 0..50 {
                    w.insert(Table::Runs, fields(x.run_row(&x.owner, &x.agent, "running")))?;
                }
                let hold = w.insert(Table::Runs, fields(base.clone()))?;
                let mut marked = fields(base);
                marked.remove("deviceKeyId");
                marked.insert("heldOn".into(), json!(x.key));
                let legacy = w.insert(Table::Runs, marked)?;
                Ok((hold, legacy))
            })
            .unwrap();
        let page = |cursor| {
            let mut args = json!({ "workspaceId": x.ws });
            if let Some(cursor) = cursor {
                args["cursor"] = cursor;
            }
            x.query(&x.rohan, release_holds, args)
        };
        let first = page(None);
        assert_eq!(first["runs"].as_array().unwrap().len(), 50);
        assert!(first["cursor"].is_string());
        let next = page(Some(first["cursor"].clone()));
        let ids: Vec<_> = next["runs"].as_array().unwrap().iter().map(|run| run["runId"].clone()).collect();
        assert_eq!(ids, [json!(hold), json!(legacy)]);
        assert!(next["cursor"].is_null());
        let released = x
            .mutate(
                &x.rohan,
                crate::functions::runs::release_device,
                json!({ "keyId": x.key, "runIds": [hold, hold, legacy] }),
            )
            .unwrap();
        assert_eq!(released, json!(2));
        assert_eq!(page(None)["runs"].as_array().unwrap().len(), 50);
    }

    // TS: hub/convex/runLimits.test.ts, disconnected holds past the device cap (KOB-434).
    #[test]
    fn a_disconnected_hold_is_listed_after_the_device_settings_cap() {
        let x = World::new("disconnected-hold-cap");
        let (key, hold) = x
            .app
            .store
            .write(|w| {
                let key = |token: &str, revoked: bool| {
                    fields(json!({
                        "workspaceId": x.ws, "label": token, "hint": "0000", "perms": Perms::ALL_EDIT,
                        "createdBy": x.owner, "tokenHash": token, "revoked": revoked,
                    }))
                };
                for i in 0..201 {
                    w.insert(Table::ApiKeys, key(&format!("active-{i}"), false))?;
                    w.insert(Table::ApiKeys, key(&format!("history-{i}"), true))?;
                }
                let stopped = w.insert(Table::ApiKeys, key("stopped", true))?;
                let mut row = x.run_row(&x.owner, &x.agent, "cancelled");
                row["deviceKeyId"] = json!(stopped);
                let hold = w.insert(Table::Runs, fields(row))?;
                Ok((stopped, hold))
            })
            .unwrap();
        let devices = x.devices(&x.rohan);
        assert_eq!(devices.as_array().unwrap().len(), 200);
        assert!(!devices.as_array().unwrap().iter().any(|device| device["keyId"] == key));
        let all = x.query(&x.rohan, release_holds, json!({ "workspaceId": x.ws }));
        assert_eq!(all["runs"].as_array().unwrap().len(), 1);
        let run = &all["runs"][0];
        assert_eq!((&run["runId"], &run["keyId"], &run["disconnected"]), (&json!(hold), &json!(key), &json!(true)));
    }

    // TS: hub/convex/runLimits.test.ts, signed-in orphaned release (KOB-434).
    #[test]
    fn only_an_owner_or_admin_can_release_an_orphaned_hold() {
        let x = World::new("orphaned-hold");
        let join = |name: &str, role: &str| {
            let who = Identity { token_identifier: format!("test|{name}"), name: name.into(), email: String::new() };
            let user_id = x.put(Table::Users, json!({ "tokenIdentifier": who.token_identifier, "name": name }));
            x.put(
                Table::Members,
                json!({
                    "workspaceId": x.ws, "kind": "human", "userId": user_id, "name": name, "role": role,
                }),
            );
            who
        };
        let admin = join("Admin", "admin");
        let regular = join("Regular", "member");
        x.patch(Table::ApiKeys, &x.key, json!({ "createdBy": x.person }));
        let first = x.put(Table::Runs, x.run_row(&x.owner, &x.agent, "running"));
        let second = x.put(Table::Runs, x.run_row(&x.owner, &x.agent, "running"));
        let holds = |who| x.query(who, release_holds, json!({ "workspaceId": x.ws }))["runs"].clone();
        let release = |who| x.mutate(who, crate::functions::runs::release, json!({ "runId": first }));
        assert_eq!(holds(&x.marlene).as_array().unwrap().len(), 2);
        assert_eq!(holds(&admin), json!([]));
        assert_eq!(app_error(release(&admin).unwrap_err()).0, "forbidden");
        x.mutate(&x.rohan, crate::functions::members::remove, json!({ "memberId": x.person })).unwrap();
        assert!(holds(&admin).as_array().unwrap().iter().all(|run| run["disconnected"] == true));
        assert_eq!(holds(&admin).as_array().unwrap().len(), 2);
        assert_eq!(holds(&x.rohan).as_array().unwrap().len(), 2);
        assert_eq!(holds(&regular), json!([]));
        assert_eq!(holds(&x.marlene), json!([]));
        assert_eq!(app_error(release(&regular).unwrap_err()).0, "forbidden");
        assert_eq!(release(&admin).unwrap(), Value::Null);
        assert_eq!(
            x.mutate(&x.rohan, crate::functions::runs::release_device, json!({ "keyId": x.key, "runIds": [second] }))
                .unwrap(),
            json!(1)
        );
        assert_eq!(holds(&admin), json!([]));
    }

    /// Beyond today's cases: what only the owner is shown, a run someone else started held on the
    /// device, and the runs its agents started.
    #[test]
    fn the_owner_sees_the_settings_everyones_usage_held_runs_and_agents() {
        let x = World::new("owner-view");
        x.allow(20.0, None);
        let named = x.named();
        x.patch(Table::Members, &named, json!({ "archivedAt": 1 }));
        x.put(
            Table::Runs,
            json!({ "workspaceId": x.ws, "agentId": x.agent, "requestedBy": x.person, "starterId": x.person,
                    "accountableStarterIds": [x.person], "deviceKeyId": x.key, "status": "running", "heldOn": x.key,
                    "foreignHold": true, "releaseHash": "r", "prompt": "Go", "expiresAt": now_ms() + DAY }),
        );
        x.put(
            Table::Runs,
            json!({ "workspaceId": x.ws, "agentId": x.agent, "requestedBy": x.agent, "requesterKeyId": x.key,
                    "status": "done", "prompt": "Go", "expiresAt": now_ms() + DAY }),
        );
        let rog = x.devices(&x.rohan)[0].clone();
        assert_eq!(
            rog["settings"],
            json!({ "allowed": [x.person], "dailyLimit": 20, "overrides": [], "agentDailyLimit": 30,
                    "levels": [{ "memberId": x.person, "level": "chat" }] })
        );
        let usage: Vec<(Value, Value)> = rog["usage"]
            .as_array()
            .unwrap()
            .iter()
            .map(|u| (u["memberId"].clone(), u["access"]["used"].clone()))
            .collect();
        assert_eq!(usage, vec![(json!(x.owner), json!(0)), (json!(x.person), json!(1))]);
        let held = &rog["held"];
        assert_eq!(held["unreadable"], json!(false));
        let run = &held["runs"][0];
        assert_eq!(
            (&run["agent"], &run["startedBy"], &run["status"], &run["foreign"], &run["quiet"]),
            (&json!("codex@rog"), &json!("Marlene"), &json!("running"), &json!(true), &json!(false))
        );
        assert_eq!(rog["agentRuns"], json!({ "used": 1, "limit": 30 }));
        assert_eq!(rog["agents"], json!([{ "agentId": x.agent, "name": "codex@rog" }]));
    }

    /// Beyond today's cases: what an older tab leaves out is kept, and everyone allowed gets a level.
    #[test]
    fn an_update_keeps_what_it_is_not_sent_and_gives_everyone_allowed_a_level() {
        let x = World::new("keeps");
        let sam =
            x.put(Table::Members, json!({ "workspaceId": x.ws, "kind": "human", "name": "Sam", "role": "member" }));
        x.allow(20.0, None);
        let stored = || x.row(Table::ApiKeys, &x.key)["runSettings"].clone();
        assert_eq!(stored()["levels"], json!([{ "memberId": x.person, "level": "chat" }]), "newly allowed: chat");
        let settings = json!({
            "allowed": [x.person, sam, x.owner, sam], "dailyLimit": 5, "overrides": [], "agentDailyLimit": 40,
            "push": [sam, x.owner],
            "levels": [{ "memberId": sam, "level": "edit", "agents": [{ "agentId": x.agent, "level": "chat" }] }],
        });
        x.update(&x.rohan, settings).unwrap();
        let s = stored();
        assert_eq!(s["allowed"], json!([x.person, sam]), "the owner is left out, and each person is named once");
        assert_eq!(
            s["levels"],
            json!([{ "memberId": x.person, "level": "chat" },
                   { "memberId": sam, "level": "edit", "agents": [{ "agentId": x.agent, "level": "chat" }] }])
        );
        assert_eq!((&s["agentDailyLimit"], &s["push"], &s["dailyLimit"]), (&json!(40), &json!([sam]), &json!(5)));
        // An older tab sends neither the agents' limit, nor push, nor levels.
        x.update(&x.rohan, json!({ "allowed": [x.person, sam], "dailyLimit": 5, "overrides": [] })).unwrap();
        let s = stored();
        assert_eq!((&s["agentDailyLimit"], &s["push"]), (&json!(40), &json!([sam])));
        assert_eq!(
            s["levels"][1],
            json!({ "memberId": sam, "level": "edit", "agents": [{ "agentId": x.agent, "level": "chat" }] })
        );
        let too_many = json!({ "allowed": [], "dailyLimit": 5, "overrides": [], "agentDailyLimit": 1001 });
        assert_eq!(
            app_error(x.update(&x.rohan, too_many).unwrap_err()).1,
            "Give agents a whole-number daily limit from 0 to 1000"
        );
        let elsewhere = json!({ "allowed": [sam], "dailyLimit": 5, "overrides": [],
                                "levels": [{ "memberId": sam, "level": "edit", "agents": [{ "agentId": x.person, "level": "chat" }] }] });
        assert_eq!(
            app_error(x.update(&x.rohan, elsewhere).unwrap_err()).1,
            "Set levels only for agents on this device"
        );
        let gone =
            json!({ "keyId": new_id(Table::ApiKeys), "settings": { "allowed": [], "dailyLimit": 5, "overrides": [] } });
        assert_eq!(app_error(x.mutate(&x.rohan, update, gone).unwrap_err()).0, "not_found");
        let bad = json!({ "keyId": x.key, "settings": { "allowed": [], "dailyLimit": "5", "overrides": [] } });
        assert!(matches!(x.mutate(&x.rohan, update, bad).unwrap_err(), AppError::BadArgs(_)));
    }

    #[test]
    fn a_guest_is_told_only_of_agents_let_into_their_projects_and_not_their_hosts() {
        let x = World::new("guest");
        let project =
            x.put(Table::Projects, json!({ "workspaceId": x.ws, "name": "Launch", "key": "LAU", "status": "active" }));
        x.patch(Table::Members, &x.person, json!({ "role": "guest" }));
        let grants = x.rows(Table::Grants, "memberId", &x.person);
        x.app.store.write(|w| w.delete(Table::Grants, str_of(&grants[0], "_id"))).unwrap();
        x.put(
            Table::Grants,
            json!({ "workspaceId": x.ws, "memberId": x.person, "projectId": project, "perms": Perms::ALL_EDIT }),
        );
        assert_eq!(x.availability(&x.marlene), json!([]), "no agent is let into Launch");
        assert_eq!(x.devices(&x.marlene), json!([]));
        let named = x.named();
        x.put(
            Table::Grants,
            json!({ "workspaceId": x.ws, "memberId": named, "projectId": project, "perms": Perms::ALL_EDIT }),
        );
        let agents = x.availability(&x.marlene);
        assert_eq!(agents.as_array().unwrap().len(), 1);
        assert_eq!(agents[0]["agentId"], json!(named));
        assert!(!agents[0].as_object().unwrap().contains_key("device"), "its host is not named to a guest");
        assert_eq!(agents[0]["runner"], json!(true), "its host's runner is there");
        assert_eq!(x.devices(&x.marlene).as_array().unwrap().len(), 1, "the device that runs it is shown");
    }
}
