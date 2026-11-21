//! Runs handed to a device, and the runner's poll, claim and reports.

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Value};

use super::args::{need, str, Args};
use super::caller::{agent_for, key_id_of, set_status, Status};
use super::reads::{try_map, Take};
use super::{shown_to, Verified};
use crate::access::{
    device_for, folders_of, foreign_run, foreign_starters, heard_at, held_run, held_runs, in_workspace, key_agents,
    owner_runs, sees_own, starters_of, unique, Feature, Folders, Place, RUNS_READ, STALE_OWNER_RUN_MS, STALE_RUN_MS,
};
use crate::functions::agent_dispatch::sha256_hex;
use crate::functions::agent_hooks::on_issue_of_another;
use crate::functions::js::{js_number, js_slice, truthy};
use crate::functions::keys::new_secret;
use crate::functions::notify::{notify, Notice};
use crate::functions::run_policy::{refuse_moved_run, run_level_of, RunLevel};
use crate::functions::runs::{
    anyone, fail, fail_queued, finish, get, given, id, js_slice_end, present, prompt_for, text, EXPIRED, TAIL_MAX,
};
use crate::functions::scan::take_visible;
use crate::functions::sessions::{keep_session, resume_still_fits};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::Ctx;

// TS: hub/convex/agentApi.ts:122
fn clip<'a>(a: &'a Args, k: &str, max: usize) -> AppResult<Option<&'a str>> {
    Ok(str(a, k, usize::MAX)?.map(|s| js_slice(s, max)))
}

// TS: hub/convex/agentApi.ts:1013
const WITHHELD: &str = "Not started: what this run is about is no longer visible to everyone it would run for.";

struct Spot {
    place: Place,
    feature: Option<Feature>,
}

// TS: hub/convex/agentApi.ts:1020
fn spots_of(r: &Read, run: &Doc) -> AppResult<Option<Vec<Spot>>> {
    let issue = get(r, Table::Issues, text(run, "issueId"))?;
    let channel = get(r, Table::Channels, text(run, "channelId"))?;
    if (truthy(run.get("issueId")) && issue.is_none()) || (truthy(run.get("channelId")) && channel.is_none()) {
        return Ok(None);
    }
    let mut out = Vec::new();
    if let Some(issue) = issue {
        out.push(Spot { place: Place::of(&issue), feature: Some(Feature::Issues) });
    }
    if let Some(channel) = channel {
        out.push(Spot { place: Place::of(&channel), feature: Some(Feature::Chat) });
    }
    if let Some(project) = text(run, "projectId") {
        if !out.iter().any(|s| s.place.project_id.as_deref() == Some(project)) {
            out.push(Spot { place: Place::project(Some(project)), feature: None });
        }
    }
    Ok(Some(out))
}

// TS: hub/convex/agentApi.ts:1032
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

// TS: hub/convex/agentApi.ts:1040
fn still_visible(ctx: &Ctx, r: &Read, run: &Doc, agent: &Doc, folders: &Folders) -> AppResult<bool> {
    let spots = spots_of(r, run)?;
    let device = device_for(ctx, r, agent)?;
    let (Some(spots), Some(device)) = (spots, device) else { return Ok(false) };
    let mut people = vec![Some(agent.clone()), Some(device.owner.clone())];
    for starter in starters_of(run) {
        people.push(r.get(Table::Members, &starter)?);
    }
    all_see(r, folders, &people, &spots)
}

// TS: hub/convex/agentApi.ts:1053
fn fits_device(ctx: &Ctx, r: &Read, key: &Doc, folders: &Folders, run: &Doc) -> AppResult<bool> {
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
    let mut spots = spots_of(r, run)?.unwrap_or_default();
    if foreign_run(run, key) {
        for starter in starters_of(run) {
            people.push(r.get(Table::Members, &starter)?);
        }
        for other in others {
            spots.extend(spots_of(r, other)?.unwrap_or_default());
        }
    }
    all_see(r, folders, &people, &spots)
}

// TS: hub/convex/agentApi.ts:1071
fn sweep_owner_runs(w: &Write, key: &Doc) -> AppResult<()> {
    let now = now_ms();
    for status in ["running", "cancelled"] {
        for starter in [key.get("createdBy"), None] {
            let cutoff = now - STALE_OWNER_RUN_MS;
            let range = Index::get(Table::Runs, "by_deviceKeyId_and_status_and_starterId_and_heartbeatAt")?
                .eq("deviceKeyId", id(key))
                .eq("status", status)
                .eq("starterId", starter.cloned().unwrap_or(Value::Null))
                .lte("heartbeatAt", js_number(cutoff));
            let query = w.walk(&range, Order::Asc, None)?.filter(|run| {
                !run.contains_key("endedAt")
                    && run.get("foreignHold") != Some(&Value::Bool(true))
                    && (truthy(starter) || run.get("requestedBy") == key.get("createdBy"))
                    && (run.contains_key("heartbeatAt")
                        || match run.get("startedAt") {
                            Some(at) => at.as_f64().is_some_and(|at| at <= cutoff),
                            None => run.get("_creationTime").and_then(Value::as_f64).is_some_and(|at| at <= cutoff),
                        })
            });
            let viewer = anyone();
            let (rows, _) = take_visible(
                query,
                &viewer,
                RUNS_READ,
                &|_: &Viewer, run: &Doc| {
                    !truthy(run.get("endedAt")) && !foreign_run(run, key) && heard_at(run) <= cutoff
                },
                None,
            );
            for run in rows {
                let run = run.into_inner();
                w.patch(
                    Table::Runs,
                    id(&run),
                    fields(json!({
                        "status": "failed", "endedAt": js_number(now), "releasedAt": js_number(now),
                        "heldOn": null,
                        "tail": given(&run, "tail").cloned().unwrap_or(json!("Runner not heard from for six hours.")),
                    })),
                )?;
            }
        }
    }
    Ok(())
}

// TS: hub/convex/agentApi.ts:1094
const OLD_KIT: &str = "Waiting for this device's kit to update: its runner is older than sealed runs.";
// TS: hub/convex/agentApi.ts:1095
const OLD_KIT_LEVELS: &str = "Waiting for this device's kit to update: its runner is older than chat-only runs.";
// TS: hub/convex/agentApi.ts:1096
const SHARED: &str = "Waiting for another run on this device to end.";
// TS: hub/convex/agentApi.ts:1097
const FOLLOWS: &str = "Waiting for its run before it in this conversation to end.";
// TS: hub/convex/agentApi.ts:1098
const SAME_ISSUE: &str = "Waiting for another run of this agent on the same issue to end.";

// TS: hub/convex/agentApi.ts:1102
fn still_behind(w: &Write, run: &Doc) -> AppResult<Option<&'static str>> {
    let before = get(w, Table::Runs, text(run, "afterRunId"))?;
    if before.is_some_and(|b| matches!(str_of(&b, "status"), "queued" | "running")) {
        return Ok(Some(FOLLOWS));
    }
    Ok(on_issue_of_another(w, run)?.then_some(SAME_ISSUE))
}

// TS: hub/convex/agentApi.ts:1110
fn wait_for(w: &Write, run: &Doc, why: &str) -> AppResult<()> {
    if run.get("waiting").and_then(Value::as_str) != Some(why) {
        w.patch(Table::Runs, id(run), fields(json!({ "waiting": why })))?;
    }
    Ok(())
}

// TS: hub/convex/agentApi.ts:1119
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
                    "releasedAt": null, "launchState": null,
                })
            };
            w.patch(Table::Runs, id(run.get()), fields(patch))?;
        }
    }
    Ok(())
}

// TS: hub/convex/agentApi.ts:1145
fn expire_run(ctx: &Ctx, w: &Write, run: &Doc) -> AppResult<()> {
    fail_queued(ctx, w, run, EXPIRED)
}

// TS: hub/convex/agentApi.ts:1149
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

// TS: hub/convex/agentApi.ts:1159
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

// TS: hub/convex/agentApi.ts:2821
pub fn runner_poll(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let device = clip(a, "device", 60)?.ok_or_else(|| fail("bad_request", "device is required"))?;
    let sealed = a.get("sealed") == Some(&Value::Bool(true));
    let levels = a.get("levels") == Some(&Value::Bool(true));
    let kit = clip(a, "kit", 40)?;
    let platform = clip(a, "platform", 20)?;
    let projects = a.get("projects").and_then(Value::as_bool);
    let names = a.get("agents").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let key = get(w, Table::ApiKeys, key_id_of(me).and_then(Value::as_str))?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner has no device key")))?;
    let (viewer, _) = shown_to(me)?;
    let shown_key = check(&viewer, key.clone(), &in_workspace)
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner's key outside its workspace")))?;
    sweep_owner_runs(w, &key)?;
    release_unstarted(w, &key)?;
    let mut out = Vec::new();
    for name in names.iter().take(20) {
        let name = name.as_str().ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner agent name is not text")))?;
        let (_, host) = agent_for(ctx, w, str_of(&key, "tokenHash"), name, true)?;
        if truthy(host.get("archivedAt")) {
            continue;
        }
        let named = key_agents(w, id(&key), str_of(me, "workspaceId"))?
            .filter(|m| {
                m.get("agent").and_then(|a| a.get("hostId")) == host.get("_id") && !m.contains_key("archivedAt")
            })
            .visible_take(&viewer, &in_workspace, 200);
        for agent in std::iter::once(host.clone()).chain(named.into_iter().map(Visible::into_inner)) {
            let running =
                Index::get(Table::Runs, "by_agentId_and_status")?.eq("agentId", id(&agent)).eq("status", "running");
            let busy = w.walk(&running, Order::Asc, None)?.visible_take(&viewer, &in_workspace, 10);
            let s = unique(w, Table::AgentStatus, &[("memberId", agent["_id"].clone())])?;
            let doing = if busy.is_empty() {
                "idle"
            } else {
                s.as_ref().and_then(|s| s.get("doing")).and_then(Value::as_str).unwrap_or("running")
            };
            set_status(
                w,
                &agent,
                &Status { device: Some(device), runner: Some(true), doing: Some(doing), kit, platform, projects },
                false,
            )?;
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
                    let by = w.get(Table::Members, str_of(&run, "requestedBy"))?;
                    let author =
                        if truthy(run.get("instructionsBy")) && run.get("instructionsBy") != key.get("createdBy") {
                            get(w, Table::Members, text(&run, "instructionsBy"))?
                        } else {
                            None
                        };
                    let prompt = prompt_for(&run, by.as_ref(), str_of(&key, "createdBy"), author.as_ref());
                    let project = get(w, Table::Projects, text(&run, "projectId"))?;
                    Ok(Value::Object(present(vec![
                        ("id", run.get("_id").cloned()),
                        ("agent", agent.get("name").cloned()),
                        ("via", host.get("name").cloned()),
                        ("prompt", Some(json!(prompt))),
                        ("cwd", run.get("cwd").cloned()),
                        ("project", project.and_then(|p| p.get("name").cloned())),
                        ("issue", run.get("issueId").cloned()),
                        ("resume", resume.filter(|v| truthy(Some(v)))),
                    ])))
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

// TS: hub/convex/agentApi.ts:2906
pub fn run_claim(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let run = w.get(Table::Runs, need(a, "id")?)?;
    let run = run
        .filter(|r| r.get("workspaceId") == me.get("workspaceId"))
        .ok_or_else(|| fail("not_found", "No such run"))?;
    let agent = w.get(Table::Members, str_of(&run, "agentId"))?;
    if agent.as_ref().and_then(key_id_of) != key_id_of(me) {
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
    // A lost answer can be reissued only until launch authorisation or a legacy runner's report.
    if str_of(&run, "status") == "running"
        && run.get("unstarted") == Some(&Value::Bool(true))
        && (text(&run, "launchState") == Some("pending")) == authorize
        && nonce_hash.is_some()
        && run.get("claimNonceHash").and_then(Value::as_str) == nonce_hash.as_deref()
        && run.get("deviceKeyId") == key_id_of(me)
        && (!truthy(run.get("foreignHold")) || a.get("hold") == Some(&Value::Bool(true)))
    {
        return try_map(shown, |run| reissue_claim(w, &run, a.get("hold") == Some(&Value::Bool(true))));
    }
    if str_of(&run, "status") != "queued" {
        return Ok(shown.map(|r| json!({ "won": false, "status": r["status"] })));
    }
    let agent = agent.ok_or_else(|| AppError::Internal(anyhow::anyhow!("run has no agent")))?;
    if truthy(agent.get("archivedAt")) {
        w.patch(Table::Runs, id(&run), fields(json!({ "status": "cancelled", "endedAt": js_number(now_ms()) })))?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "cancelled" })));
    }
    if run.get("expiresAt").and_then(Value::as_f64).is_some_and(|at| at <= now_ms()) {
        expire_run(ctx, w, &run)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "failed" })));
    }
    let folders = folders_of(ctx, w, str_of(&run, "workspaceId"))?;
    if !still_visible(ctx, w, &run, &agent, &folders)? {
        withhold(ctx, w, &run, &agent)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "failed" })));
    }
    let key = get(w, Table::ApiKeys, key_id_of(me).and_then(Value::as_str))?
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("runner has no device key")))?;
    if refuse_moved_run(w, &viewer, &key, &run)? {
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
    if a.get("hold") != Some(&Value::Bool(true)) && foreign_run(&run, &key) {
        wait_for(w, &run, OLD_KIT)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "queued" })));
    }
    let level = run_level_of(&key, &run);
    if a.get("levels") != Some(&Value::Bool(true)) && level == RunLevel::Chat {
        wait_for(w, &run, OLD_KIT_LEVELS)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "queued" })));
    }
    if !fits_device(ctx, w, &key, &folders, &run)? {
        wait_for(w, &run, SHARED)?;
        return Ok(shown.map(|_| json!({ "won": false, "status": "queued" })));
    }
    let device = clip(a, "device", 60)?.ok_or_else(|| fail("bad_request", "device is required"))?;
    let token = new_secret("atlasrun_");
    let release = if a.get("hold") == Some(&Value::Bool(true)) && foreign_run(&run, &key) {
        Some(new_secret("atlasrel_"))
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
        "launchState": authorize.then_some("pending"),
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
    Ok(shown.map(|_| {
        Value::Object(present(vec![
            ("won", Some(json!(true))),
            ("token", Some(json!(token))),
            ("level", Some(json!(level))),
            ("release", release.map(Value::String)),
        ]))
    }))
}

// TS: hub/convex/agentApi.ts:2982
pub fn run_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let run = w.get(Table::Runs, need(a, "id")?)?;
    let run = run
        .filter(|r| r.get("workspaceId") == me.get("workspaceId"))
        .ok_or_else(|| fail("not_found", "No such run"))?;
    let agent = w.get(Table::Members, str_of(&run, "agentId"))?;
    if agent.as_ref().and_then(key_id_of) != key_id_of(me)
        || (!matches!(str_of(&run, "status"), "running" | "cancelled") && !truthy(run.get("endedAt")))
    {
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
        let launched = text(&run, "launchState") == Some("pending")
            && str_of(&run, "status") == "running"
            && !truthy(run.get("endedAt"))
            && run.get("unstarted") == Some(&Value::Bool(true));
        if launched {
            w.patch(
                Table::Runs,
                id(&run),
                fields(json!({
                    "launchState": "authorized", "unstarted": null, "heartbeatAt": js_number(now),
                })),
            )?;
        }
        return Ok(shown.map(|_| json!({ "launched": launched })));
    }
    let tail = clip(a, "tail", TAIL_MAX * 2)?.map(|s| js_slice_end(s, TAIL_MAX));
    if a.get("recover") == Some(&Value::Bool(true)) {
        // TS: hub/convex/agentApi.ts:3239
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
    let status = str(a, "status", 20)?;
    let release = str(a, "release", 200)?;
    let releases = !truthy(run.get("releasedAt"))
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
    Ok(shown.map(|r| json!({ "status": r["status"], "acted": truthy(r.get("actedAt")) })))
}

#[cfg(test)]
#[path = "runner_tests.rs"]
mod tests;
