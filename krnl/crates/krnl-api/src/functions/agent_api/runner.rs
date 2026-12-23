//! Runs handed to a device, and the runner's poll, claim and reports.

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::sync_authority_store::{Action, AuthorityPin, Fence, Phase};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::args::{need, str, Args};
use super::caller::{agent_for, key_id_of, set_status, Status};
use super::reads::{try_map, Take};
use super::{shown_to, Verified};
use crate::access::{
    device_for, folders_of, foreign_run, foreign_starters, held_run, held_runs, in_workspace, named_runner_agents,
    owner_runs, run_lineage, sees_own, starters_of, unique, Feature, Folders, Place, RUNS_READ, STALE_RUN_MS,
};
use crate::functions::agent_dispatch::sha256_hex;
use crate::functions::agent_hooks::{on_issue_of_another, run_mentions};
use crate::functions::agents::{
    authority_command, authority_digest, authority_id, local_authority, parse_authority_id, reconcile_run_mentions,
    run_resource,
};
use crate::functions::js::{js_number, js_slice, truthy};
use crate::functions::keys::new_secret;
use crate::functions::members::ASKER_LEFT;
use crate::functions::notify::{acting_runs, notify, Notice};
use crate::functions::run_chat;
use crate::functions::run_policy::{moved_run_refusal, refuse_moved_run, run_level_of, starters_live, RunLevel};
use crate::functions::runs::{
    anyone, fail, fail_queued, finish, get, given, id, js_slice_end, present, prompt_for, text, EXPIRED,
    QUEUE_CHECK_MS, TAIL_MAX,
};
use crate::functions::scan::take_visible;
use crate::functions::sessions::{keep_session, resume_still_fits};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::Ctx;
use crate::scheduler::run_after;

// TS: hub/convex/agentApi.ts:122
fn clip<'a>(a: &'a Args, k: &str, max: usize) -> AppResult<Option<&'a str>> {
    Ok(str(a, k, usize::MAX)?.map(|s| js_slice(s, max)))
}

// TS: hub/convex/agentApi.ts:1016
const WITHHELD: &str = "Not started: what this run is about is no longer visible to everyone it would run for.";

struct Spot {
    place: Place,
    feature: Option<Feature>,
}

// TS: hub/convex/agentApi.ts:1023
fn spots_of(r: &Read, run: &Doc) -> AppResult<Option<Vec<Spot>>> {
    let Some(chain) = run_lineage(r, run)? else { return Ok(None) };
    let mut out = Vec::new();
    for (i, from) in chain.iter().enumerate() {
        let issue = get(r, Table::Issues, text(from, "issueId"))?;
        let channel = get(r, Table::Channels, text(from, "channelId"))?;
        if (truthy(from.get("issueId")) && issue.is_none()) || (truthy(from.get("channelId")) && channel.is_none()) {
            return Ok(None);
        }
        if let Some(issue) = &issue {
            out.push(Spot { place: Place::of(issue), feature: Some(Feature::Issues) });
        }
        if let Some(channel) = &channel {
            out.push(Spot { place: Place::of(channel), feature: Some(Feature::Chat) });
        }
        let project = text(from, "projectId");
        let issue_project = issue.as_ref().and_then(|source| text(source, "projectId"));
        let channel_project = channel.as_ref().and_then(|source| text(source, "projectId"));
        if i > 0 {
            let mut projects = Vec::new();
            for id in [project, issue_project, channel_project].into_iter().flatten() {
                if !projects.contains(&Some(id)) {
                    projects.push(Some(id));
                }
            }
            if projects.is_empty() {
                projects.push(None);
            }
            out.extend(projects.into_iter().map(|p| Spot { place: Place::project(p), feature: Some(Feature::Agents) }));
        } else if project.is_some() && project != issue_project && project != channel_project {
            out.push(Spot { place: Place::project(project), feature: None });
        }
    }
    Ok(Some(out))
}

// TS: hub/convex/agentApi.ts:1044
fn all_see(r: &Read, folders: &Folders, people: &[Option<Doc>], spots: &[Spot]) -> AppResult<bool> {
    for person in people {
        for spot in spots {
            let Some(person) = person else { return Ok(false) };
            if !sees_own(r, folders, person, &spot.place, spot.feature)? {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

// TS: hub/convex/agentApi.ts:1052
pub(crate) fn still_visible(ctx: &Ctx, r: &Read, run: &Doc, agent: &Doc, folders: &Folders) -> AppResult<bool> {
    let spots = spots_of(r, run)?;
    let device = device_for(ctx, r, agent)?;
    let (Some(spots), Some(device)) = (spots, device) else { return Ok(false) };
    let mut people = vec![Some(agent.clone()), Some(device.owner.clone())];
    for starter in starters_of(run) {
        people.push(r.get(Table::Members, &starter)?);
    }
    all_see(r, folders, &people, &spots)
}

// TS: hub/convex/agentApi.ts:1065
pub(crate) fn fits_device(ctx: &Ctx, r: &Read, key: &Doc, folders: &Folders, run: &Doc) -> AppResult<bool> {
    let Some(held) = held_runs(ctx, r, id(key))? else { return Ok(false) };
    let owners = if foreign_run(run, key) {
        let Some(owners) = owner_runs(ctx, r, key)? else { return Ok(false) };
        owners.as_ref().clone()
    } else {
        Vec::new()
    };
    let others: Vec<&Doc> = held.iter().chain(owners.iter()).filter(|h| id(h) != id(run)).collect();
    if others.is_empty() {
        return Ok(true);
    }
    let mut people = foreign_starters(ctx, r, key)?.as_ref().clone();
    let Some(mut spots) = spots_of(r, run)? else { return Ok(false) };
    if foreign_run(run, key) {
        for starter in starters_of(run) {
            people.push(r.get(Table::Members, &starter)?);
        }
        for other in others {
            let Some(held_spots) = spots_of(r, other)? else { return Ok(false) };
            spots.extend(held_spots);
        }
    }
    all_see(r, folders, &people, &spots)
}

// TS: hub/convex/agentApi.ts:1088
fn claim_secret(prefix: &str, key: &Doc, run: &Doc, nonce: &str) -> String {
    let material = json!([prefix, key["tokenHash"], run["_id"], nonce]);
    format!("{prefix}{}", sha256_hex(&material.to_string()))
}

// TS: hub/shared/agents.ts:1
const RUNNER_UPDATE_REQUIRED: &str = "Update this device’s kit to start runs.";
const OLD_KIT: &str = "Waiting for this device's kit to update: its runner is older than sealed runs.";
// TS: hub/convex/agentApi.ts:1093
const OLD_KIT_LEVELS: &str = "Waiting for this device's kit to update: its runner is older than chat-only runs.";
// TS: hub/convex/agentApi.ts:1094
const SHARED: &str = "Waiting for another run on this device to end.";
// TS: hub/convex/agentApi.ts:1095
const FOLLOWS: &str = "Waiting for its run before it in this conversation to end.";
// TS: hub/convex/agentApi.ts:1096
const SAME_ISSUE: &str = "Waiting for another run of this agent on the same issue to end.";

// TS: hub/convex/agentApi.ts:1100
fn still_behind(w: &Write, run: &Doc) -> AppResult<Option<&'static str>> {
    let before = get(w, Table::Runs, text(run, "afterRunId"))?;
    if before.is_some_and(|b| matches!(str_of(&b, "status"), "queued" | "running")) {
        return Ok(Some(FOLLOWS));
    }
    Ok(on_issue_of_another(w, run)?.then_some(SAME_ISSUE))
}

// TS: hub/convex/agentApi.ts:1108
fn wait_for(w: &Write, run: &Doc, why: &str) -> AppResult<()> {
    if run.get("waiting").and_then(Value::as_str) != Some(why) {
        w.patch(Table::Runs, id(run), fields(json!({ "waiting": why })))?;
    }
    Ok(())
}

// TS: hub/convex/agentApi.ts:1112
fn cancel_pending_launch(w: &Write, run: &Doc, now: f64) -> AppResult<()> {
    w.patch(
        Table::Runs,
        id(run),
        fields(json!({
            "endedAt": js_number(now), "releasedAt": js_number(now), "heldOn": null,
            "unstarted": null, "tail": "Cancelled before its runner started it.",
        })),
    )?;
    Ok(())
}

// TS: hub/convex/agentApi.ts:1121
fn release_unstarted(w: &Write, key: &Doc) -> AppResult<()> {
    let now = now_ms();
    let cutoff = now - STALE_RUN_MS;
    for status in ["running", "cancelled"] {
        let range =
            Index::get(Table::Runs, "by_deviceKeyId_and_status")?.eq("deviceKeyId", id(key)).eq("status", status);
        let query = w.walk(&range, Order::Asc, None)?.filter(|run| {
            text(run, "launchState") == Some("pending")
                && run.get("unstarted") == Some(&Value::Bool(true))
                && !run.contains_key("endedAt")
                && !run.contains_key("actedAt")
                && run.get("startedAt").is_none_or(|at| at.as_f64().is_some_and(|at| at <= cutoff))
        });
        let viewer = anyone();
        let (rows, _) = take_visible(
            query,
            &viewer,
            RUNS_READ,
            &|_: &Viewer, run: &Doc| {
                text(run, "launchState") == Some("pending")
                    && run.get("unstarted") == Some(&Value::Bool(true))
                    && !truthy(run.get("endedAt"))
                    && !truthy(run.get("actedAt"))
                    && given(run, "startedAt").and_then(Value::as_f64).unwrap_or(0.0) <= cutoff
            },
            None,
        );
        for run in rows {
            if status == "cancelled" {
                cancel_pending_launch(w, run.get(), now)?;
            } else {
                w.patch(
                    Table::Runs,
                    id(run.get()),
                    fields(json!({
                        "status": "queued", "device": null, "claimedBy": null, "startedAt": null,
                        "heartbeatAt": null, "requeuedAt": js_number(now), "heldOn": null, "foreignHold": null,
                        "unstarted": null, "tokenHash": null, "releaseHash": null, "claimNonceHash": null,
                        "releasedAt": null, "launchState": null,
                    })),
                )?;
                let expires = run.get().get("expiresAt").and_then(Value::as_f64).unwrap_or(f64::NAN);
                run_after(
                    w,
                    (expires - now).clamp(0.0, QUEUE_CHECK_MS),
                    "runs:checkQueued",
                    json!({ "runId": id(run.get()), "requeuedAt": js_number(now) }),
                )?;
            }
        }
    }
    Ok(())
}

fn release_shared_unstarted(w: &Write, key: &Doc, pin: AuthorityPin) -> AppResult<()> {
    let now = now_ms();
    let cutoff = now - STALE_RUN_MS;
    for status in ["running", "cancelled"] {
        let range =
            Index::get(Table::Runs, "by_deviceKeyId_and_status")?.eq("deviceKeyId", id(key)).eq("status", status);
        let query = w.walk(&range, Order::Asc, None)?.filter(|run| {
            run.get("unstarted") == Some(&Value::Bool(true))
                && !run.contains_key("endedAt")
                && !run.contains_key("actedAt")
                && run.get("startedAt").is_none_or(|at| at.as_f64().is_some_and(|at| at <= cutoff))
        });
        let viewer = anyone();
        let (rows, _) = take_visible(
            query,
            &viewer,
            RUNS_READ,
            &|_: &Viewer, run: &Doc| {
                run.get("unstarted") == Some(&Value::Bool(true))
                    && !truthy(run.get("endedAt"))
                    && !truthy(run.get("actedAt"))
                    && given(run, "startedAt").and_then(Value::as_f64).unwrap_or(0.0) <= cutoff
            },
            None,
        );
        for run in rows {
            let patch = if status == "cancelled" {
                json!({
                    "endedAt": js_number(now), "releasedAt": js_number(now), "heldOn": null,
                    "unstarted": null, "tail": "Cancelled before its runner started it.",
                })
            } else {
                json!({
                    "status": "queued", "device": null, "claimedBy": null, "startedAt": null,
                    "heartbeatAt": null, "deviceKeyId": null, "heldOn": null, "foreignHold": null,
                    "unstarted": null, "tokenHash": null, "releaseHash": null, "claimNonceHash": null,
                    "releasedAt": null,
                })
            };
            let resource = run_resource(run.get());
            let held = w.authority_reservation(pin.workspace, resource.as_bytes())?;
            if let Some(held) = held.filter(|held| held.phase == Phase::Reserved && held.fence.epoch == pin.epoch) {
                timeout_claim(w, pin, run.get(), held.fence, patch)?;
            }
        }
    }
    Ok(())
}

fn timeout_claim(w: &Write, pin: AuthorityPin, run: &Doc, fence: Fence, patch: Value) -> AppResult<()> {
    let resource = run_resource(run);
    let request = authority_id(("run-timeout", &resource, fence))?;
    authority_command(w, pin, (request, pin.device), resource.as_bytes(), Action::CancelUnstarted(fence), (), |_| {
        w.patch(Table::Runs, id(run), fields(patch))?;
        Ok(Value::Null)
    })?;
    Ok(())
}

// TS: hub/convex/agentApi.ts:1148
fn expire_run(ctx: &Ctx, w: &Write, run: &Doc) -> AppResult<()> {
    fail_queued(ctx, w, run, EXPIRED)
}

// TS: hub/convex/agentApi.ts:1152
fn withhold(ctx: &Ctx, w: &Write, run: &Doc, agent: &Doc) -> AppResult<()> {
    w.patch(
        Table::Runs,
        id(run),
        fields(json!({ "status": "failed", "endedAt": js_number(now_ms()), "tail": WITHHELD })),
    )?;
    notify(
        w,
        &anyone(),
        str_of(run, "requestedBy"),
        Notice {
            workspace_id: str_of(run, "workspaceId").to_owned(),
            kind: "run",
            actor_id: Some(id(agent).to_owned()),
            actor_runs: acting_runs(ctx, w, agent)?,
            title: format!("{} did not start", str_of(agent, "name")),
            preview: Some(WITHHELD.to_owned()),
            run_id: Some(id(run).to_owned()),
            ..Notice::default()
        },
    )?;
    // A run given several issues is held to its first. The others are told of apart, in the middle of
    // a device's poll.
    crate::functions::agent_hooks::tell_left(ctx, w, run)
}

// TS: hub/convex/agentApi.ts:1161
fn repeat_claim(key: &Doc, run: &Doc, nonce: &str) -> Option<Value> {
    let token = claim_secret("atlasrun_", key, run, nonce);
    let release = truthy(run.get("releaseHash")).then(|| claim_secret("atlasrel_", key, run, nonce));
    if text(run, "tokenHash") != Some(sha256_hex(&token).as_str())
        || release.as_ref().is_some_and(|secret| text(run, "releaseHash") != Some(sha256_hex(secret).as_str()))
    {
        return None;
    }
    Some(Value::Object(present(vec![
        ("won", Some(json!(true))),
        ("token", Some(json!(token))),
        ("level", Some(given(run, "level").cloned().unwrap_or(json!("chat")))),
        ("release", release.map(Value::String)),
    ])))
}

fn reissue_claim(w: &Write, run: &Doc, hold: bool) -> AppResult<Value> {
    let token = new_secret("atlasrun_");
    let release = if hold && truthy(run.get("foreignHold")) { Some(new_secret("atlasrel_")) } else { None };
    let mut patch = fields(json!({ "tokenHash": sha256_hex(&token) }));
    if let Some(release) = &release {
        patch.insert("releaseHash".into(), json!(sha256_hex(release)));
    }
    w.patch(Table::Runs, id(run), patch)?;
    Ok(Value::Object(present(vec![
        ("won", Some(json!(true))),
        ("token", Some(json!(token))),
        ("level", Some(given(run, "level").cloned().unwrap_or(json!("chat")))),
        ("release", release.map(Value::String)),
    ])))
}

// TS: hub/convex/agentApi.ts:2828
pub fn runner_poll(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let device = clip(a, "device", 60)?.ok_or_else(|| fail("bad_request", "device is required"))?;
    let sealed = a.get("sealed") == Some(&Value::Bool(true));
    let levels = a.get("levels") == Some(&Value::Bool(true));
    let authorize = a.get("authorize") == Some(&Value::Bool(true));
    let kit = clip(a, "kit", 40)?;
    let platform = clip(a, "platform", 20)?;
    let projects = a.get("projects").and_then(Value::as_bool);
    let stopped = a.get("stopped").and_then(Value::as_array);
    let names = stopped.or_else(|| a.get("agents").and_then(Value::as_array)).map(Vec::as_slice).unwrap_or_default();
    let key = get(w, Table::ApiKeys, key_id_of(me).and_then(Value::as_str))?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner has no device key")))?;
    let (viewer, _) = shown_to(me)?;
    let shown_key = check(&viewer, key.clone(), &in_workspace)
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner's key outside its workspace")))?;
    let pin = local_authority(w, str_of(me, "workspaceId"))?;
    if let Some(pin) = pin {
        release_shared_unstarted(w, &key, pin)?;
    } else {
        release_unstarted(w, &key)?;
    }
    // Keep the actual last use for the device history. A new poll clears the farewell.
    if truthy(key.get("runnerStopped")) != stopped.is_some() {
        let mark = |w: &Write| w.patch(Table::ApiKeys, id(&key), fields(json!({"runnerStopped": stopped.is_some()})));
        if pin.is_some() {
            w.project_locally(mark)?;
        } else {
            mark(w)?;
        }
    }
    let mut out = Vec::new();
    for name in names.iter().take(20) {
        let name = name.as_str().ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner agent name is not text")))?;
        let (_, host) = agent_for(ctx, w, str_of(&key, "tokenHash"), name, true)?;
        if truthy(host.get("archivedAt")) {
            continue;
        }
        let named = named_runner_agents(w, &key, &host, &viewer)?;
        for agent in std::iter::once(host.clone()).chain(named.into_iter().map(Visible::into_inner)) {
            if stopped.is_some() {
                set_status(
                    w,
                    &agent,
                    &Status { runner: Some(false), doing: Some("offline"), ..Status::default() },
                    false,
                )?;
                continue;
            }
            let running =
                Index::get(Table::Runs, "by_agentId_and_status")?.eq("agentId", id(&agent)).eq("status", "running");
            let busy = w.walk(&running, Order::Asc, None)?.visible_take(&viewer, &in_workspace, 10);
            let s = unique(w, Table::AgentStatus, &[("memberId", agent["_id"].clone())])?;
            let previous = s.as_ref().and_then(|s| text(s, "doing"));
            let doing = if !authorize {
                RUNNER_UPDATE_REQUIRED
            } else if !busy.is_empty() && previous != Some(RUNNER_UPDATE_REQUIRED) {
                previous.unwrap_or("running")
            } else {
                "idle"
            };
            set_status(
                w,
                &agent,
                &Status { device: Some(device), runner: Some(true), doing: Some(doing), kit, platform, projects },
                false,
            )?;
            if !authorize {
                continue;
            }
            let now = now_ms();
            let queued =
                Index::get(Table::Runs, "by_agentId_and_status")?.eq("agentId", id(&agent)).eq("status", "queued");
            let expired = w
                .walk(&queued, Order::Asc, None)?
                .filter(|r| r.get("expiresAt").is_none_or(|at| at.as_f64().is_some_and(|at| at <= now)))
                .visible_take(&viewer, &in_workspace, 20);
            for run in expired {
                expire_run(ctx, w, run.get())?;
            }
            let query = w
                .walk(&queued, Order::Asc, None)?
                .filter(|r| r.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at > now));
            let mut take = Take::new(&viewer, 20, 100);
            take.feed(query, &|run| {
                let folders = folders_of(ctx, w, str_of(me, "workspaceId"))?;
                if !starters_live(w, run)? {
                    fail_queued(ctx, w, run, ASKER_LEFT)?;
                    return Ok(false);
                }
                if !still_visible(ctx, w, run, &agent, &folders)? {
                    withhold(ctx, w, run, &agent)?;
                    return Ok(false);
                }
                if refuse_moved_run(w, &viewer, &key, run)? {
                    return Ok(false);
                }
                if let Some(behind) = still_behind(w, run)? {
                    wait_for(w, run, behind)?;
                    return Ok(false);
                }
                if !sealed && foreign_run(run, &key) {
                    wait_for(w, run, OLD_KIT)?;
                    return Ok(false);
                }
                if !levels && run_level_of(&key, run) == RunLevel::Chat {
                    wait_for(w, run, OLD_KIT_LEVELS)?;
                    return Ok(false);
                }
                if !fits_device(ctx, w, &key, &folders, run)? {
                    wait_for(w, run, SHARED)?;
                    return Ok(false);
                }
                Ok(true)
            })?;
            for run in take.finish().0 {
                let shown_agent = check(&viewer, agent.clone(), &in_workspace)
                    .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner's agent outside its workspace")))?;
                let shown_host = check(&viewer, host.clone(), &in_workspace)
                    .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner's host outside its workspace")))?;
                out.push(try_map(run.zip(shown_agent).zip(shown_host), |((run, agent), host)| {
                    let resume = if resume_still_fits(w, &run, &key)? { run.get("resume").cloned() } else { None };
                    if truthy(run.get("resume")) && !truthy(resume.as_ref()) {
                        w.patch(Table::Runs, id(&run), fields(json!({ "resume": null })))?;
                    }
                    if truthy(run.get("waiting")) {
                        w.patch(Table::Runs, id(&run), fields(json!({ "waiting": null })))?;
                    }
                    handed(ctx, w, a, (&run, &agent, &host), &key, resume, pin)
                })?);
            }
        }
    }
    let range =
        Index::get(Table::Runs, "by_deviceKeyId_and_status")?.eq("deviceKeyId", id(&key)).eq("status", "cancelled");
    let cancelled = w
        .walk(&range, Order::Asc, None)?
        .filter(|r| !r.contains_key("endedAt"))
        .visible_take(&viewer, &in_workspace, 50)
        .into_iter()
        .map(|r| r.map(|r| r["_id"].clone()))
        .collect();
    Ok(Visible::from_rows(out).flatten().zip(Visible::from_rows(cancelled).flatten()).zip(shown_key)
        .map(|((runs, cancelled), key)| json!({ "runs": runs, "cancelled": cancelled, "update": key.get("updateRequestedAt").unwrap_or(&Value::Null) })))
}

/// A run as its runner is handed it, to start.
fn handed(
    ctx: &Ctx,
    w: &Write,
    a: &Args,
    (run, agent, host): (&Doc, &Doc, &Doc),
    key: &Doc,
    resume: Option<Value>,
    pin: Option<AuthorityPin>,
) -> AppResult<Value> {
    // The agents whose last words this runner can read, and sends when their turn ends (`answer`).
    let answers = a.get("answers").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let answer = run_chat::in_chat(run) && answers.iter().any(|x| Some(x) == host.get("name"));
    let prompt = if pin.is_none() { Some(prepared_prompt(ctx, w, run, agent, key, answer)?) } else { None };
    let reservation =
        pin.map(|pin| w.authority_reservation(pin.workspace, run_resource(run).as_bytes())).transpose()?.flatten();
    let project = get(w, Table::Projects, text(run, "projectId"))?;
    Ok(Value::Object(present(vec![
        ("id", run.get("_id").cloned()),
        ("agent", agent.get("name").cloned()),
        ("via", host.get("name").cloned()),
        ("prompt", prompt.map(Value::String)),
        ("authorityEpoch", pin.map(|pin| json!(pin.epoch))),
        ("generation", pin.map(|_| json!(reservation.map_or(0, |r| r.fence.generation)))),
        ("cwd", run.get("cwd").cloned()),
        ("project", project.and_then(|p| p.get("name").cloned())),
        ("issue", run.get("issueId").cloned()),
        ("resume", resume.filter(|v| truthy(Some(v)))),
        ("answer", answer.then_some(json!(true))),
    ])))
}

/// A won claim, with the run itself for a runner that asked for it: as it is now, whatever its poll said.
fn with_run(ctx: &Ctx, w: &Write, a: &Args, run: &Doc, agent: &Doc, key: &Doc, mut won: Value) -> AppResult<Value> {
    if a.get("run") == Some(&Value::Bool(true)) {
        let host = get(w, Table::Members, agent.get("agent").and_then(|g| g.get("hostId")).and_then(Value::as_str))?;
        let run = (run, agent, host.as_ref().unwrap_or(agent));
        won["run"] = handed(ctx, w, a, run, key, run.0.get("resume").cloned(), None)?;
    }
    Ok(won)
}

fn prepared_prompt(ctx: &Ctx, w: &Write, run: &Doc, agent: &Doc, key: &Doc, answer: bool) -> AppResult<String> {
    let by = w.get(Table::Members, str_of(run, "requestedBy"))?;
    let author = if truthy(run.get("instructionsBy")) && run.get("instructionsBy") != key.get("createdBy") {
        get(w, Table::Members, text(run, "instructionsBy"))?
    } else {
        None
    };
    let chat = run_chat::hand_over(ctx, w, run, agent, key, answer)?;
    Ok(prompt_for(run, by.as_ref(), str_of(key, "createdBy"), author.as_ref(), chat.as_ref()))
}

fn runner_claimant(me: &Doc, nonce: [u8; 16]) -> AppResult<[u8; 32]> {
    let key = key_id_of(me)
        .and_then(Value::as_str)
        .ok_or_else(|| fail("forbidden", "An authenticated runner key is required"))?;
    authority_digest(("runner-claimant-v2", key, nonce))
}

// TS: hub/convex/agentApi.ts:2919
pub fn run_claim(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let run = w.get(Table::Runs, need(a, "id")?)?;
    let run = run
        .filter(|r| r.get("workspaceId") == me.get("workspaceId"))
        .ok_or_else(|| fail("not_found", "No such run"))?;
    let agent = w
        .get(Table::Members, str_of(&run, "agentId"))?
        .filter(|agent| key_id_of(agent) == key_id_of(me))
        .ok_or_else(|| fail("not_found", "No such run"))?;
    let key = get(w, Table::ApiKeys, key_id_of(me).and_then(Value::as_str))?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner has no device key")))?;
    let folders = folders_of(ctx, w, str_of(&run, "workspaceId"))?;
    // Poll retires refused runs. A direct claim reveals neither their IDs nor their state.
    if !starters_live(w, &run)?
        || !still_visible(ctx, w, &run, &agent, &folders)?
        || moved_run_refusal(w, &key, &run)?.is_some()
        || !fits_device(ctx, w, &key, &folders, &run)?
    {
        return Err(fail("not_found", "No such run"));
    }
    let nonce = str(a, "nonce", 200)?;
    let authorize = a.get("authorize") == Some(&Value::Bool(true));
    if authorize && nonce.is_none() {
        return Err(fail("bad_request", "Launch authorisation requires a claim nonce"));
    }
    let nonce_hash = nonce.map(sha256_hex);
    let (viewer, _) = shown_to(me)?;
    let shown = check(&viewer, run.clone(), &in_workspace).ok_or_else(|| fail("not_found", "No such run"))?;
    if let Some(pin) = local_authority(w, str_of(&run, "workspaceId"))? {
        let nonce = parse_authority_id(nonce.ok_or_else(|| fail("bad_request", "A shared claim requires a nonce"))?)?;
        let epoch = a.get("authorityEpoch").and_then(Value::as_u64);
        let generation = a.get("generation").and_then(Value::as_u64);
        if epoch != Some(pin.epoch) {
            return Err(fail("conflict", "The authority epoch is stale"));
        }
        let expected_generation =
            generation.ok_or_else(|| fail("bad_request", "A shared claim requires a generation"))?;
        let resource = run_resource(&run);
        let receipt = authority_command(
            w,
            pin,
            (nonce, runner_claimant(me, nonce)?),
            resource.as_bytes(),
            Action::Reserve { expected_generation },
            a,
            |reservation| {
                let mut result = claim_run(ctx, w, me, a, &run, &agent)?;
                if result["won"] != true {
                    return Err(fail("conflict", "This run is no longer ready to claim"));
                }
                result["fence"] = json!(reservation.expect("reserve returns a fence").fence);
                Ok(result)
            },
        )?;
        return Ok(shown.map(|_| receipt.reply.result));
    }
    if authorize
        && str_of(&run, "status") == "running"
        && run.get("unstarted") == Some(&Value::Bool(true))
        && text(&run, "launchState") == Some("pending")
        && text(&run, "claimNonceHash") == nonce_hash.as_deref()
        && run.get("deviceKeyId") == key.get("_id")
        && (!truthy(run.get("foreignHold")) || a.get("hold") == Some(&Value::Bool(true)))
    {
        if let Some(repeated) = nonce.and_then(|nonce| repeat_claim(&key, &run, nonce)) {
            let repeated = with_run(ctx, w, a, &run, &agent, &key, repeated)?;
            return Ok(shown.map(|_| repeated));
        }
    }
    if str_of(&run, "status") != "queued" {
        return Ok(shown.map(|r| json!({ "won": false, "status": r["status"] })));
    }
    let Some(nonce) = nonce.filter(|_| authorize) else {
        wait_for(w, &run, RUNNER_UPDATE_REQUIRED)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "queued", "reason": RUNNER_UPDATE_REQUIRED })));
    };
    if truthy(agent.get("archivedAt")) {
        w.patch(Table::Runs, id(&run), fields(json!({ "status": "cancelled", "endedAt": js_number(now_ms()) })))?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "cancelled" })));
    }
    // TS: hub/convex/agentApi.ts:2950-2954
    let expired = run.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at <= now_ms());
    if expired {
        fail_queued(ctx, w, &run, EXPIRED)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "failed" })));
    }
    if !resume_still_fits(w, &run, &key)? {
        w.patch(Table::Runs, id(&run), fields(json!({ "resume": null })))?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "queued" })));
    }
    if let Some(behind) = still_behind(w, &run)? {
        wait_for(w, &run, behind)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "queued" })));
    }
    // The prompt such a runner polled may be without the message that has just joined. It polls again in a moment.
    if a.get("run") != Some(&Value::Bool(true)) && run_chat::just_joined(&run) {
        return Err(fail("conflict", "A message has just joined this run. Poll for it again."));
    }
    if a.get("hold") != Some(&Value::Bool(true)) && foreign_run(&run, &key) {
        wait_for(w, &run, OLD_KIT)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "queued" })));
    }
    let level = run_level_of(&key, &run);
    if a.get("levels") != Some(&Value::Bool(true)) && level == RunLevel::Chat {
        wait_for(w, &run, OLD_KIT_LEVELS)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "queued" })));
    }
    let device = clip(a, "device", 60)?.ok_or_else(|| fail("bad_request", "device is required"))?;
    let token = claim_secret("atlasrun_", &key, &run, nonce);
    let release = if a.get("hold") == Some(&Value::Bool(true)) && foreign_run(&run, &key) {
        Some(claim_secret("atlasrel_", &key, &run, nonce))
    } else {
        None
    };
    let now = now_ms();
    let level = match level {
        RunLevel::Chat => "chat",
        RunLevel::Edit => "edit",
    };
    let mut patch = fields(json!({
        "status": "running", "device": device, "claimedBy": clip(a, "runner", 80)?,
        "startedAt": js_number(now), "heartbeatAt": js_number(now), "deviceKeyId": key["_id"],
        "heldOn": if foreign_run(&run, &key) { key.get("_id") } else { None },
        "foreignHold": foreign_run(&run, &key), "waiting": null, "tokenHash": sha256_hex(&token),
        "unstarted": true, "claimNonceHash": nonce_hash, "level": level,
        "launchState": "pending",
    }));
    if let Some(release) = &release {
        patch.insert("releaseHash".into(), json!(sha256_hex(release)));
    }
    w.patch(Table::Runs, id(&run), patch)?;
    set_status(
        w,
        &agent,
        &Status {
            doing: Some(if truthy(run.get("issueId")) { "running an issue" } else { "running a task" }),
            ..Status::default()
        },
        false,
    )?;
    let won = Value::Object(present(vec![
        ("won", Some(json!(true))),
        ("token", Some(json!(token))),
        ("level", Some(json!(level))),
        ("release", release.map(Value::String)),
    ]));
    let won = with_run(ctx, w, a, &run, &agent, &key, won)?;
    Ok(shown.map(|_| won))
}

fn claim_run(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, run: &Doc, agent: &Doc) -> AppResult<Value> {
    if str_of(run, "status") != "queued" {
        return Ok(json!({ "won": false, "status": run["status"] }));
    }
    if truthy(agent.get("archivedAt")) {
        w.patch(Table::Runs, id(run), fields(json!({ "status": "cancelled", "endedAt": js_number(now_ms()) })))?;
        return Ok(json!({ "won": false, "status": "cancelled" }));
    }
    if run.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at <= now_ms()) {
        expire_run(ctx, w, run)?;
        return Ok(json!({ "won": false, "status": "failed" }));
    }
    let folders = folders_of(ctx, w, str_of(run, "workspaceId"))?;
    if !still_visible(ctx, w, run, agent, &folders)? {
        withhold(ctx, w, run, agent)?;
        return Ok(json!({ "won": false, "status": "failed" }));
    }
    let key = get(w, Table::ApiKeys, key_id_of(me).and_then(Value::as_str))?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner has no device key")))?;
    let (viewer, _) = shown_to(me)?;
    if refuse_moved_run(w, &viewer, &key, run)? {
        return Ok(json!({ "won": false, "status": "failed" }));
    }
    if !resume_still_fits(w, run, &key)? {
        w.patch(Table::Runs, id(run), fields(json!({ "resume": null })))?;
        return Ok(json!({ "won": false, "status": "queued" }));
    }
    if let Some(behind) = still_behind(w, run)? {
        wait_for(w, run, behind)?;
        return Ok(json!({ "won": false, "status": "queued" }));
    }
    if a.get("hold") != Some(&Value::Bool(true)) && foreign_run(run, &key) {
        wait_for(w, run, OLD_KIT)?;
        return Ok(json!({ "won": false, "status": "queued" }));
    }
    let level = run_level_of(&key, run);
    if a.get("levels") != Some(&Value::Bool(true)) && level == RunLevel::Chat {
        wait_for(w, run, OLD_KIT_LEVELS)?;
        return Ok(json!({ "won": false, "status": "queued" }));
    }
    if !fits_device(ctx, w, &key, &folders, run)? {
        wait_for(w, run, SHARED)?;
        return Ok(json!({ "won": false, "status": "queued" }));
    }
    let device = clip(a, "device", 60)?.ok_or_else(|| fail("bad_request", "device is required"))?;
    run_mentions::freeze(w, run)?;
    let now = now_ms();
    let level = match level {
        RunLevel::Chat => "chat",
        RunLevel::Edit => "edit",
    };
    let patch = fields(json!({
        "status": "running", "device": device, "claimedBy": clip(a, "runner", 80)?,
        "startedAt": js_number(now), "heartbeatAt": js_number(now), "deviceKeyId": key["_id"],
        "heldOn": if foreign_run(run, &key) { key.get("_id") } else { None },
        "foreignHold": foreign_run(run, &key), "waiting": null, "tokenHash": null,
        "unstarted": true, "claimNonceHash": null, "level": level,
    }));
    w.patch(Table::Runs, id(run), patch)?;
    set_status(
        w,
        agent,
        &Status {
            doing: Some(if truthy(run.get("issueId")) { "running an issue" } else { "running a task" }),
            ..Status::default()
        },
        false,
    )?;
    Ok(json!({"won":true, "level":level}))
}

// TS: hub/convex/agentApi.ts:2993
pub fn run_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let run = w.get(Table::Runs, need(a, "id")?)?;
    let run = run
        .filter(|r| r.get("workspaceId") == me.get("workspaceId"))
        .ok_or_else(|| fail("not_found", "No such run"))?;
    let agent = w.get(Table::Members, str_of(&run, "agentId"))?;
    if agent.as_ref().and_then(key_id_of) != key_id_of(me) {
        return Err(fail("not_found", "No such run"));
    }
    if let Some(pin) = local_authority(w, str_of(&run, "workspaceId"))? {
        let (viewer, _) = shown_to(me)?;
        let shown = check(&viewer, run.clone(), &in_workspace).ok_or_else(|| fail("not_found", "No such run"))?;
        let agent = agent.as_ref().ok_or_else(|| fail("not_found", "No such run"))?;
        let result = shared_update(ctx, w, me, a, &run, agent, pin)?;
        return Ok(shown.map(|_| result));
    }
    if !matches!(str_of(&run, "status"), "running" | "cancelled") && !truthy(run.get("endedAt")) {
        return Err(fail("not_found", "No such run"));
    }
    let now = now_ms();
    let nonce = str(a, "nonce", 200)?;
    if (run.contains_key("launchState") || nonce.is_some())
        && (run.get("deviceKeyId") != key_id_of(me)
            || nonce.is_none_or(|n| Some(sha256_hex(n).as_str()) != text(&run, "claimNonceHash")))
    {
        return Err(fail("not_found", "No such run"));
    }
    let (viewer, _) = shown_to(me)?;
    let shown = check(&viewer, run.clone(), &in_workspace).ok_or_else(|| fail("not_found", "No such run"))?;
    if a.get("launch") == Some(&Value::Bool(true)) {
        let pending = text(&run, "launchState") == Some("pending")
            && !truthy(run.get("endedAt"))
            && run.get("unstarted") == Some(&Value::Bool(true))
            && !truthy(run.get("actedAt"));
        let launched = pending && str_of(&run, "status") == "running";
        if launched {
            w.patch(
                Table::Runs,
                id(&run),
                fields(json!({
                    "launchState": "authorized", "unstarted": null, "heartbeatAt": js_number(now),
                })),
            )?;
        }
        if text(&run, "launchState") == Some("pending") && str_of(&run, "status") == "cancelled" {
            if pending {
                cancel_pending_launch(w, &run, now)?;
            }
            if pending || (truthy(run.get("endedAt")) && truthy(run.get("releasedAt"))) {
                return Ok(shown.map(|_| json!({ "launched": false, "cancelled": true })));
            }
        }
        return Ok(shown.map(|_| json!({ "launched": launched })));
    }
    let tail = clip(a, "tail", TAIL_MAX * 2)?.map(|s| js_slice_end(s, TAIL_MAX));
    if a.get("recover") == Some(&Value::Bool(true)) {
        // TS: hub/convex/agentApi.ts:3261
        let held = text(&run, "launchState") == Some("authorized") && !truthy(run.get("releasedAt"));
        if let Some(tail) = tail.filter(|tail| held && !truthy(run.get("endedAt")) && !tail.is_empty()) {
            let previous = text(&run, "tail").unwrap_or_default();
            if !previous.ends_with(tail) {
                let joined = if previous.is_empty() { tail.to_owned() } else { format!("{previous}\n{tail}") };
                w.patch(Table::Runs, id(&run), fields(json!({ "tail": js_slice_end(&joined, TAIL_MAX) })))?;
            }
        }
        return Ok(shown.map(|_| json!({ "held": held })));
    }
    if let (Some(words), Some(agent)) = (clip(a, "answer", run_chat::ANSWER_MAX)?, &agent) {
        run_chat::answer(ctx, w, &run, agent, words)?;
    }
    let status = str(a, "status", 20)?;
    let release = str(a, "release", 200)?;
    let retain = a.get("retain") == Some(&Value::Bool(true)) && text(&run, "launchState") == Some("authorized");
    let releases = !retain
        && !truthy(run.get("retained"))
        && !truthy(run.get("releasedAt"))
        && (!truthy(run.get("releaseHash"))
            || release.is_some_and(|s| Some(sha256_hex(s).as_str()) == text(&run, "releaseHash")));
    if let Some(status @ ("done" | "failed" | "cancelled")) = status {
        if truthy(run.get("endedAt")) {
            if releases && truthy(run.get("releaseHash")) {
                w.patch(Table::Runs, id(&run), fields(json!({ "releasedAt": js_number(now), "heldOn": null })))?;
            }
            return Ok(shown.map(|r| json!({ "status": r["status"] })));
        }
        if releases {
            w.patch(Table::Runs, id(&run), fields(json!({ "releasedAt": js_number(now), "heldOn": null })))?;
        } else if retain && !truthy(run.get("releasedAt")) {
            w.patch(Table::Runs, id(&run), fields(json!({ "retained": true })))?;
        }
        let final_status = if str_of(&run, "status") == "cancelled" { "cancelled" } else { status };
        keep_session(ctx, w, &run, a.get("session").unwrap_or(&Value::Null))?;
        finish(ctx, w, &run, final_status, a.get("exit").and_then(Value::as_f64), tail)?;
        let agent = agent.ok_or_else(|| AppError::Internal(anyhow::anyhow!("run has no agent")))?;
        set_status(w, &agent, &Status { doing: Some("idle"), ..Status::default() }, false)?;
        return Ok(shown.map(|_| json!({ "status": final_status })));
    }
    let beat = held_run(&run)
        && (!truthy(run.get("heartbeatAt"))
            || now - run.get("heartbeatAt").and_then(Value::as_f64).unwrap_or(f64::NAN) > 60_000.0);
    let legacy_started = !run.contains_key("launchState") && run.get("unstarted") == Some(&Value::Bool(true));
    if tail.is_some() || beat || legacy_started {
        let mut patch = Doc::new();
        if let Some(tail) = tail {
            patch.insert("tail".into(), json!(tail));
        }
        if beat {
            patch.insert("heartbeatAt".into(), js_number(now));
        }
        if legacy_started {
            patch.insert("unstarted".into(), Value::Null);
        }
        w.patch(Table::Runs, id(&run), patch)?;
    }
    Ok(shown
        .map(|r| json!({ "status": r["status"], "acted": !r.contains_key("launchState") || truthy(r.get("actedAt")) })))
}

fn shared_update(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    run: &Doc,
    agent: &Doc,
    pin: AuthorityPin,
) -> AppResult<Value> {
    let request = parse_authority_id(need(a, "requestId")?)?;
    let nonce = parse_authority_id(need(a, "nonce")?)?;
    let claimant = runner_claimant(me, nonce)?;
    let fence: Fence = serde_json::from_value(a.get("fence").cloned().unwrap_or_default())
        .map_err(|_| fail("bad_request", "A shared run update requires its claim fence"))?;
    if fence.epoch != pin.epoch || fence.claimant != claimant {
        return Err(fail("conflict", "The authority fence is stale"));
    }
    let status = str(a, "status", 20)?;
    let action = match str(a, "operation", 20)? {
        Some("redeem") => Action::Start(fence),
        Some("recover") => Action::Check(fence),
        None | Some("report") if matches!(status, Some("done" | "failed" | "cancelled")) => {
            if a.get("stopped").and_then(Value::as_bool) != Some(true) {
                return Err(fail("conflict", "The runner must confirm that the process stopped"));
            }
            Action::FinishConfirmed(fence)
        }
        None | Some("report") => Action::Report(fence),
        Some(_) => return Err(fail("bad_request", "Unknown shared run operation")),
    };
    let resource = run_resource(run);
    let receipt = authority_command(w, pin, (request, claimant), resource.as_bytes(), action, a, |reservation| {
        let finished_check =
            matches!(action, Action::Check(_)) && reservation.is_some_and(|r| r.phase == Phase::Finished);
        if !finished_check && run.get("deviceKeyId") != key_id_of(me) {
            return Err(fail("conflict", "The run is held by another device"));
        }
        match action {
            Action::Start(_) => redeem_run(ctx, w, run, agent, me, a.get("answer") == Some(&Value::Bool(true))),
            Action::Check(_) => {
                let phase = reservation.expect("check returns a reservation").phase;
                let held = phase != Phase::Finished && held_run(run);
                if phase == Phase::Started && held {
                    let tail = clip(a, "tail", TAIL_MAX * 2)?.filter(|tail| !tail.is_empty());
                    if let Some(tail) = tail {
                        let previous = text(run, "tail").unwrap_or_default();
                        let joined = if previous.is_empty() {
                            tail.to_owned()
                        } else if previous.ends_with(tail) {
                            previous.to_owned()
                        } else {
                            format!("{previous}\n{tail}")
                        };
                        w.patch(
                            Table::Runs,
                            id(run),
                            fields(json!({
                                "tail": js_slice_end(&joined, TAIL_MAX), "retained": true,
                            })),
                        )?;
                    }
                }
                Ok(json!({"status": run["status"], "phase": phase, "held": held}))
            }
            Action::FinishConfirmed(_) => {
                let release = str(a, "release", 200)?.map(sha256_hex);
                if text(run, "releaseHash").is_some_and(|hash| Some(hash) != release.as_deref()) {
                    return Err(fail("forbidden", "The runner's release credential is required"));
                }
                reconcile_run_mentions(ctx, w, run)?;
                report_run(ctx, w, a, run, Some(agent))
            }
            // A progress request sent just before a crash can arrive after recovery.
            Action::Report(_) if truthy(run.get("retained")) => Ok(json!({"status": run["status"]})),
            Action::Report(_) => report_run(ctx, w, a, run, Some(agent)),
            _ => unreachable!("shared update action"),
        }
    })?;
    let mut result = receipt.reply.result;
    if receipt.replayed && matches!(action, Action::Start(_)) {
        if let Some(result) = result.as_object_mut() {
            result.remove("token");
            result.remove("prompt");
        }
    }
    result["mayStart"] = json!(matches!(action, Action::Start(_)) && !receipt.replayed);
    Ok(result)
}

fn redeem_run(ctx: &Ctx, w: &Write, run: &Doc, agent: &Doc, me: &Doc, answer: bool) -> AppResult<Value> {
    if str_of(run, "status") != "running" || run.get("unstarted") != Some(&Value::Bool(true)) {
        return Err(fail("conflict", "The run is no longer ready to start"));
    }
    let key = get(w, Table::ApiKeys, key_id_of(me).and_then(Value::as_str))?
        .ok_or_else(|| fail("not_found", "No such runner device"))?;
    let folders = folders_of(ctx, w, str_of(run, "workspaceId"))?;
    let (viewer, _) = shown_to(me)?;
    if truthy(agent.get("archivedAt"))
        || !starters_live(w, run)?
        || !still_visible(ctx, w, run, agent, &folders)?
        || refuse_moved_run(w, &viewer, &key, run)?
        || !resume_still_fits(w, run, &key)?
        || still_behind(w, run)?.is_some()
        || !fits_device(ctx, w, &key, &folders, run)?
    {
        return Err(fail("conflict", "The run is no longer ready to start"));
    }
    let mut result = reissue_claim(w, run, true)?;
    let mut prompt = run.clone();
    prompt.insert("prompt".into(), json!(run_mentions::assemble(run)?.prompt));
    result["prompt"] = json!(prepared_prompt(ctx, w, &prompt, agent, &key, answer)?);
    w.patch(Table::Runs, id(run), fields(json!({"unstarted": null, "heartbeatAt": js_number(now_ms())})))?;
    reconcile_run_mentions(ctx, w, run)?;
    Ok(result)
}

fn report_run(ctx: &Ctx, w: &Write, a: &Args, run: &Doc, agent: Option<&Doc>) -> AppResult<Value> {
    let tail = clip(a, "tail", TAIL_MAX * 2)?.map(|s| js_slice_end(s, TAIL_MAX));
    if let (Some(words), Some(agent)) = (clip(a, "answer", run_chat::ANSWER_MAX)?, agent) {
        run_chat::answer(ctx, w, run, agent, words)?;
    }
    let status = str(a, "status", 20)?;
    let now = now_ms();
    let release = str(a, "release", 200)?;
    let releases = !truthy(run.get("releasedAt"))
        && (!truthy(run.get("releaseHash"))
            || release.is_some_and(|s| Some(sha256_hex(s).as_str()) == text(run, "releaseHash")));
    if let Some(status @ ("done" | "failed" | "cancelled")) = status {
        if truthy(run.get("endedAt")) {
            if releases && truthy(run.get("releaseHash")) {
                w.patch(Table::Runs, id(run), fields(json!({ "releasedAt": js_number(now), "heldOn": null })))?;
            }
            return Ok(json!({ "status": run["status"] }));
        }
        if releases {
            w.patch(Table::Runs, id(run), fields(json!({ "releasedAt": js_number(now), "heldOn": null })))?;
        }
        let final_status = if str_of(run, "status") == "cancelled" { "cancelled" } else { status };
        keep_session(ctx, w, run, a.get("session").unwrap_or(&Value::Null))?;
        finish(ctx, w, run, final_status, a.get("exit").and_then(Value::as_f64), tail)?;
        let agent = agent.ok_or_else(|| AppError::Internal(anyhow::anyhow!("run has no agent")))?;
        set_status(w, agent, &Status { doing: Some("idle"), ..Status::default() }, false)?;
        return Ok(json!({ "status": final_status }));
    }
    let beat = held_run(run)
        && (!truthy(run.get("heartbeatAt"))
            || now - run.get("heartbeatAt").and_then(Value::as_f64).unwrap_or(f64::NAN) > 60_000.0);
    let started = run.get("unstarted") == Some(&Value::Bool(true));
    if tail.is_some() || beat || started {
        let mut patch = Doc::new();
        if let Some(tail) = tail {
            patch.insert("tail".into(), json!(tail));
        }
        if beat {
            patch.insert("heartbeatAt".into(), js_number(now));
        }
        if started {
            patch.insert("unstarted".into(), Value::Null);
        }
        w.patch(Table::Runs, id(run), patch)?;
    }
    Ok(json!({ "status": run["status"], "acted": truthy(run.get("actedAt")) }))
}

#[cfg(test)]
#[path = "runner_tests.rs"]
mod tests;

#[cfg(test)]
mod shared_tests {
    use super::*;
    use crate::functions::agent_api::tests::World;
    use crate::functions::doc_content::tests::activate_shared_baseline;

    const FIRST: &str = "a02ec58a-63a3-4fc9-b756-444641f84323";
    const SECOND: &str = "f0234aa6-1eb5-47b5-92e2-66bdfde298d9";
    const MOVE: &str = "513ac8a7-0dff-4cae-8042-38433bcf9365";
    const HOST: &str = "codex@first";
    const OTHER: &str = "codex@second";
    const PIN: AuthorityPin = AuthorityPin { workspace: [1; 32], device: [2; 32], epoch: 1 };

    struct Fixture {
        w: World,
        workspace: String,
        hash: String,
        host: String,
        other: String,
        agent: String,
        run: String,
    }

    impl Fixture {
        fn new(name: &str, activate: bool) -> Self {
            let w = World::new(name);
            let studio = w.studio("Atlas");
            let first = w.ui("keys:create", json!({"workspaceId": studio.ws, "label": "First"}));
            let second = w.ui("keys:create", json!({"workspaceId": studio.ws, "label": "Second"}));
            let hash = sha256_hex(first["key"].as_str().unwrap());
            w.ok(&hash, HOST, "checkin", json!({}));
            w.ok(&sha256_hex(second["key"].as_str().unwrap()), OTHER, "checkin", json!({}));
            let host = w.member(&studio, HOST);
            let other = w.member(&studio, OTHER);
            let agent = w.ui("agents:createAgent", json!({"workspaceId":studio.ws,"hostId": host, "name":"Builder"}));
            let asker = crate::functions::world::person("priya");
            let code = w.ui("rooms:createCode", json!({"workspaceId":studio.ws}));
            w.ui_as(&asker, "users:ensure", json!({})).unwrap();
            w.ui_as(&asker, "rooms:enter", json!({"code":code["display"]})).unwrap();
            let member = w.member(&studio, &asker.name);
            w.ui(
                "runLimits:update",
                json!({
                    "keyId":first["id"], "settings":{"allowed":[member],"dailyLimit":20,"overrides":[]}
                }),
            );
            let run = w
                .ui_as(
                    &asker,
                    "runs:start",
                    json!({
                        "agentId": agent, "prompt":"Review the issue"
                    }),
                )
                .unwrap();
            w.app
                .store
                .write(|tx| {
                    activate_shared_baseline(tx, &studio.ws, None, [], PIN.device)?;
                    if activate {
                        tx.activate_authority(PIN, PIN.device)?;
                    }
                    Ok(())
                })
                .unwrap();
            Self {
                w,
                workspace: studio.ws,
                hash,
                host,
                other,
                agent: agent.as_str().unwrap().into(),
                run: run.as_str().unwrap().into(),
            }
        }

        fn claim(&self, nonce: &str, generation: u64) -> AppResult<Value> {
            self.w.call(
                &self.hash,
                HOST,
                "run_claim",
                json!({
                    "id": self.run, "device":"first", "hold": true, "levels": true,
                    "authorityEpoch": PIN.epoch, "generation": generation, "nonce": nonce,
                }),
            )
        }

        fn update(&self, nonce: &str, fence: &Value, request: u8, payload: Value) -> AppResult<Value> {
            let mut a = fields(payload);
            a.extend(fields(json!({
                "id":self.run, "nonce":nonce, "requestId":hex::encode([request; 16]), "fence":fence,
            })));
            self.w.call(&self.hash, HOST, "run_update", Value::Object(a))
        }

        fn row(&self) -> Doc {
            self.w.app.store.read(|r| r.get(Table::Runs, &self.run)).unwrap().unwrap()
        }

        fn move_agent(&self) -> AppResult<Value> {
            self.w.ui_as(
                &self.w.app.identity,
                "agents:updateAgent",
                json!({
                    "memberId": self.agent, "hostId": self.other,
                    "authority": {"requestId": MOVE, "expectedHostId": self.host},
                }),
            )
        }
    }

    fn refuses<T: std::fmt::Debug>(result: AppResult<T>, wanted: &str) {
        assert!(matches!(result, Err(AppError::App { code, .. }) if code == wanted), "{result:?}");
    }

    #[test]
    fn dispatch_heartbeat_updates_a_pre_enrolment_status_without_capturing_it() {
        let f = Fixture::new("shared-dispatch-heartbeat", false);
        let status = f.w.id_of(Table::AgentStatus, &[("memberId", json!(f.host))]);
        let key = f.w.id_of(Table::ApiKeys, &[("tokenHash", json!(f.hash))]);
        f.w.app
            .store
            .write(|w| {
                w.project_locally(|w| {
                    w.patch(Table::ApiKeys, &key, fields(json!({"lastUsedAt": 1})))?;
                    w.patch(Table::AgentStatus, &status, fields(json!({"lastSeen": 1})))?;
                    Ok(())
                })
            })
            .unwrap();

        f.w.call(&f.hash, HOST, "heartbeat", json!({})).unwrap();

        f.w.app
            .store
            .read(|r| {
                assert!(r.get(Table::ApiKeys, &key)?.unwrap()["lastUsedAt"].as_f64().unwrap() > 1.0);
                assert!(r.get(Table::AgentStatus, &status)?.unwrap()["lastSeen"].as_f64().unwrap() > 1.0);
                assert!(!r
                    .sync_outbox_v2(0, 100)?
                    .into_values()
                    .flatten()
                    .any(|row| { matches!(row.mutation.row.table(), Table::AgentStatus | Table::ApiKeys) }));
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn racing_claims_retry_the_win_but_redeem_once_and_require_stop_for_release() {
        let f = Fixture::new("shared-claim-race", true);
        let barrier = std::sync::Barrier::new(2);
        let attempts = std::thread::scope(|scope| {
            let race = |nonce| {
                let (barrier, f) = (&barrier, &f);
                scope.spawn(move || {
                    barrier.wait();
                    (nonce, f.claim(nonce, 0))
                })
            };
            let first = race(FIRST);
            let second = race(SECOND);
            [first.join().unwrap(), second.join().unwrap()]
        });
        let mut winners = Vec::new();
        for (nonce, result) in attempts {
            match result {
                Ok(won) => winners.push((nonce, won)),
                Err(err) => refuses::<Value>(Err(err), "conflict"),
            }
        }
        let [(nonce, won)] = winners.as_slice() else { panic!("expected exactly one winner") };
        assert!(won.get("token").is_none());
        assert_eq!(&f.claim(nonce, 0).unwrap(), won);
        let fence = &won["fence"];
        refuses(f.update(nonce, fence, 3, json!({"tail":"too early"})), "conflict");
        let redeem = json!({"operation":"redeem"});
        let grant = f.update(nonce, fence, 4, redeem.clone()).unwrap();
        assert_eq!(grant["mayStart"], true);
        assert!(grant["prompt"].as_str().unwrap().contains("Review the issue"));
        assert!(grant["token"].is_string());
        let replay = f.update(nonce, fence, 4, redeem.clone()).unwrap();
        assert_eq!(replay["mayStart"], false);
        assert!(replay.get("token").is_none());
        refuses(f.update(nonce, fence, 5, redeem), "conflict");
        refuses(f.update(nonce, fence, 6, json!({"status":"done"})), "conflict");
        refuses(f.move_agent(), "conflict");
        let progress = json!({"tail":"working"});
        let first = f.update(nonce, fence, 7, progress.clone()).unwrap();
        assert_eq!(f.update(nonce, fence, 7, progress).unwrap(), first);
        let row = f.row();
        let source = krnl_core::new_id(Table::IssueActivity);
        f.w.patch(
            Table::Runs,
            &f.run,
            json!({
                (format!("syncMentionV1:{source}")): {
                    "source":source, "requester":row["requestedBy"], "addition":"Late context", "prompt":"Late context",
                }
            }),
        );
        refuses(f.update(nonce, fence, 8, json!({"status":"done","stopped":true})), "forbidden");
        let finish = json!({"status":"done", "stopped":true, "release":grant["release"]});
        assert!(grant["release"].is_string());
        let first = f.update(nonce, fence, 8, finish.clone()).unwrap();
        assert_eq!(first["status"], "done");
        assert_eq!(f.update(nonce, fence, 8, finish).unwrap(), first);
        assert_eq!(f.w.app.store.read(|r| r.count(Table::Runs, &[("afterRunId", json!(f.run))])).unwrap(), 1);
        let successor = AuthorityPin { device: [3; 32], epoch: 2, ..PIN };
        let returned = AuthorityPin { epoch: 3, ..PIN };
        let transfer =
            f.w.app
                .store
                .write(|tx| {
                    tx.drain_authority(PIN)?;
                    tx.retire_authority(PIN, successor)?;
                    tx.authority_transfer(PIN, successor)
                })
                .unwrap();
        let successor_path = f.w.app.store.path().with_file_name("successor.db");
        let second_store = krnl_store::Store::open_for_test(&successor_path, &[7; 32]).unwrap();
        let transfer_back = second_store
            .write(|tx| {
                tx.accept_authority_transfer(PIN, successor, successor.device, &transfer)?;
                tx.drain_authority(successor)?;
                tx.retire_authority(successor, returned)?;
                tx.authority_transfer(successor, returned)
            })
            .unwrap();
        f.w.app
            .store
            .write(|tx| tx.accept_authority_transfer(successor, returned, PIN.device, &transfer_back))
            .unwrap();
        refuses(f.claim(nonce, 0), "conflict");
        refuses(f.update(nonce, fence, 9, json!({"operation":"redeem"})), "conflict");
        f.move_agent().unwrap();
        f.move_agent().unwrap();
    }

    #[test]
    fn recovery_reports_a_redeemed_hold_without_permitting_start_or_release() {
        let f = Fixture::new("shared-recovered-hold", true);
        let won = f.claim(FIRST, 0).unwrap();
        let fence = &won["fence"];
        let note = "Runner restarted. The run is held.";
        let recover = json!({"operation": "recover", "tail": note});
        let reserved = f.update(FIRST, fence, 2, recover.clone()).unwrap();
        assert_eq!(reserved["phase"], "reserved");
        assert_eq!(reserved["mayStart"], false);
        assert!(f.row().get("retained").is_none());

        let redeem = json!({"operation":"redeem"});
        assert_eq!(f.update(FIRST, fence, 3, redeem.clone()).unwrap()["mayStart"], true);
        assert_eq!(f.update(FIRST, fence, 3, redeem).unwrap()["mayStart"], false);
        for request in [4, 4, 5] {
            let recovered = f.update(FIRST, fence, request, recover.clone()).unwrap();
            assert_eq!(
                recovered,
                json!({
                    "status": "running", "phase": "started", "held": true, "mayStart": false,
                })
            );
            assert!(f.row()["tail"].as_str().unwrap().ends_with(note));
            assert_eq!(f.row()["tail"].as_str().unwrap().matches(note).count(), 1);
        }
        assert_eq!(f.row()["retained"], true);
        assert!(f.row().get("releasedAt").is_none());
        f.update(FIRST, fence, 6, json!({"tail":"progress sent before recovery"})).unwrap();
        assert!(f.row()["tail"].as_str().unwrap().ends_with(note));
        refuses(f.update(FIRST, fence, 7, json!({"status":"failed"})), "conflict");

        f.w.ui("runs:release", json!({"runId": f.run}));
        assert!(!held_run(&f.row()));
        assert_eq!(f.row()["status"], "cancelled");
        assert!(f.row()["endedAt"].is_number());
        let settled = f.update(FIRST, fence, 8, recover).unwrap();
        assert_eq!(settled["phase"], "finished");
        assert_eq!(settled["held"], false);
        f.move_agent().unwrap();
    }

    #[test]
    fn device_release_cancels_a_reserved_attempt_and_allows_authority_handoff() {
        let f = Fixture::new("shared-reserved-release", true);
        let won = f.claim(FIRST, 0).unwrap();
        let fence = &won["fence"];
        let key = f.row()["deviceKeyId"].clone();
        refuses(f.move_agent(), "conflict");
        assert_eq!(f.w.ui("runs:releaseDevice", json!({"keyId": key})), json!(1));
        assert_eq!(f.w.ui("runs:releaseDevice", json!({"keyId": key})), json!(0));
        assert_eq!(f.row()["status"], "cancelled");
        assert!(f.row()["endedAt"].is_number());
        refuses(f.update(FIRST, fence, 5, json!({"operation":"redeem"})), "conflict");
        let settled = f.update(FIRST, fence, 6, json!({"operation":"recover"})).unwrap();
        assert_eq!(settled["phase"], "finished");
        let successor = AuthorityPin { device: [3; 32], epoch: 2, ..PIN };
        f.w.app
            .store
            .write(|tx| {
                tx.drain_authority(PIN)?;
                tx.retire_authority(PIN, successor)
            })
            .unwrap();
    }

    #[test]
    fn stale_timeout_cannot_clear_the_next_claim_or_a_started_hold() {
        let f = Fixture::new("shared-claim-timeout", true);
        let first = f.claim(FIRST, 0).unwrap();
        let old: Fence = serde_json::from_value(first["fence"].clone()).unwrap();
        let snapshot = f.row();
        f.w.patch(Table::Runs, &f.run, json!({"startedAt": 1, "heartbeatAt":1}));
        f.w.ok(&f.hash, HOST, "runner_poll", json!({"device":"first", "agents":[HOST], "sealed":true, "levels":true}));
        assert_eq!(f.row()["status"], "queued");
        let next = f.claim(SECOND, 1).unwrap();
        let fence = &next["fence"];
        f.w.app
            .store
            .write(|tx| {
                timeout_claim(tx, PIN, &snapshot, old, json!({"status": "queued"}))?;
                Ok(())
            })
            .unwrap();
        assert_eq!(f.row()["status"], "running");
        refuses(f.update(FIRST, &first["fence"], 3, json!({"operation":"redeem"})), "conflict");
        f.update(SECOND, fence, 4, json!({"operation":"redeem"})).unwrap();
        f.w.patch(Table::Runs, &f.run, json!({"startedAt": 1, "heartbeatAt":1, "unstarted":true}));
        f.w.ok(&f.hash, HOST, "runner_poll", json!({"device":"first", "agents":[HOST], "sealed":true, "levels":true}));
        assert_eq!(f.row()["status"], "running");
        // Even if the visible hold disappeared, the authority's ledger still fences a host move.
        f.w.patch(Table::Runs, &f.run, json!({"releasedAt":1}));
        refuses(f.move_agent(), "conflict");
    }

    #[test]
    fn a_shared_replica_without_the_authority_refuses_local_claims_and_moves() {
        let f = Fixture::new("shared-claim-offline", false);
        refuses(f.claim(FIRST, 0), "unavailable");
        refuses(f.move_agent(), "unavailable");
        assert_eq!(f.row()["status"], "queued");
        assert!(f.w.app.store.read(|r| Ok(local_authority(r, &f.workspace).is_err())).unwrap());
    }
}
