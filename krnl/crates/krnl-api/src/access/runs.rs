//! The parties behind an agent (lib/access.ts:118-287), its device (lib/runPolicy.ts `deviceFor`)
//! and who decides for it (deleteForever.ts `deciderFor`).
//!
//! An agent reaches only what every party behind it can reach as well: the owner of the device it
//! runs on; while a run someone other than that owner started is held on the device, whoever
//! started it; and in a call made with a run's own token, whoever started that run. All of it is
//! read from the database, never taken from the call, so an agent cannot shed it. Anything that
//! cannot be resolved (no device, no owner, a starter who is gone, more runs than can be read) is a
//! party that reaches nothing (None).

use std::sync::Arc;

use krnl_core::{AppResult, Table};
pub use krnl_store::held_run;
use krnl_store::{Doc, Index, IndexRange, Order, Read};
use serde_json::Value;

use super::WORKSPACE_KEY_DECIDES;
use super::{
    agent_text, forbidden, id, kind, once, removed, take, template, text, truthy, workspace, workspace_key_of,
};
use crate::rpc::Ctx;

pub const STALE_RUN_MS: f64 = 30.0 * 60_000.0;
pub const RUNS_READ: usize = 50;

/// History is its device owner's own, never workspace content: closed to a device's key while a run
/// someone else started is held there (and to every run's token).
pub const HISTORY_CLOSED: &str =
    "History is closed while a run someone else started is going on this device. Try again when it ends.";

/// Whoever started a run: who asked and, when an agent asked, the person behind it. TS: lib/access.ts:141
pub fn starters_of(run: &Doc) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut add = |s: &str| {
        if !out.iter().any(|x| x == s) {
            out.push(s.to_owned());
        }
    };
    for f in ["requestedBy", "starterId", "requesterOwnerId"] {
        if let Some(s) = text(run, f) {
            add(s);
        }
    }
    for s in run.get("accountableStarterIds").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str)
    {
        add(s);
    }
    out
}

/// Whether someone other than the device's owner started a run. TS: lib/access.ts:146
pub fn foreign_run(run: &Doc, key: &Doc) -> bool {
    let owner = text(key, "createdBy");
    match run.get("accountableStarterIds").and_then(Value::as_array) {
        Some(ids) => ids.iter().any(|i| i.as_str() != owner),
        None => {
            let first = ["requesterOwnerId", "starterId", "requestedBy"].iter().find_map(|f| text(run, f));
            first != owner
        }
    }
}

/// The key that still holds a run, including older records. TS: hub/convex/lib/access.ts releaseKeyOf.
pub fn release_key_of(run: &Doc) -> Option<&str> {
    text(run, "deviceKeyId").or_else(|| text(run, "heldOn"))
}

/// TS: hub/convex/lib/access.ts canReleaseDevice.
pub fn can_release_device(r: &Read, me: &Doc, key: &Doc) -> AppResult<bool> {
    if kind(me) != "human" || workspace(me) != workspace(key) {
        return Ok(false);
    }
    if text(key, "createdBy") == Some(id(me)) {
        return Ok(true);
    }
    if !super::is_admin(me) {
        return Ok(false);
    }
    let owner = match text(key, "createdBy") {
        Some(owner) => r.get(Table::Members, owner)?,
        None => None,
    };
    Ok(owner.is_none_or(|owner| kind(&owner) != "human" || workspace(&owner) != workspace(key) || removed(&owner)))
}

/// Every hold the signed-in owner can release. TS: hub/convex/lib/access.ts deviceReleaseRuns.
pub fn device_release_runs(r: &Read, key_id: &str, limit: usize) -> AppResult<Vec<Doc>> {
    let claimed = Index::get(Table::Runs, "by_deviceKeyId_and_outstandingHold")?
        .eq("deviceKeyId", key_id)
        .eq("outstandingHold", true);
    let mut rows = take(r.walk(&claimed, Order::Asc, None)?, limit, |_| true);
    if rows.len() < limit {
        let legacy = Index::get(Table::Runs, "by_heldOn_and_outstandingHold_and_deviceKeyId")?
            .eq("heldOn", key_id)
            .eq("outstandingHold", true)
            .eq("deviceKeyId", Value::Null);
        rows.extend(take(r.walk(&legacy, Order::Asc, None)?, limit - rows.len(), |_| true));
    }
    Ok(rows)
}

/// When the runner was last heard from about a run.
pub fn heard_at(run: &Doc) -> f64 {
    ["heartbeatAt", "startedAt", "_creationTime"]
        .iter()
        .find_map(|f| run.get(*f).and_then(Value::as_f64))
        .unwrap_or(0.0)
}

/// A run whose token still works: running, held, and its runner heard from in the last 30 minutes.
pub fn live_run(run: &Doc, now: f64) -> bool {
    text(run, "status") == Some("running") && held_run(run) && heard_at(run) > now - STALE_RUN_MS
}

fn walk_runs(r: &Read, range: IndexRange, keep: impl Fn(&Doc) -> bool) -> AppResult<Vec<Doc>> {
    Ok(take(r.walk(&range, Order::Asc, None)?, RUNS_READ, keep))
}

fn not_foreign_hold(run: &Doc) -> bool {
    run.get("foreignHold") != Some(&Value::Bool(true))
}

/// The foreign runs held on a device key, or None when there are more than can be read. New claims
/// record their foreign classification in an index of their own; the compatibility reads split
/// around the old quota starter, and rows from before starterId use who asked. TS: lib/access.ts:168
pub fn held_runs(ctx: &Ctx, r: &Read, key_id: &str) -> AppResult<Option<Arc<Vec<Doc>>>> {
    once(&ctx.memo.held, key_id.to_owned(), || {
        let Some(key) = r.get(Table::ApiKeys, key_id)? else { return Ok(None) };
        let owner = text(&key, "createdBy").unwrap_or_default();
        let fresh = walk_runs(
            r,
            Index::get(Table::Runs, "by_heldOn_and_foreignHold")?.eq("heldOn", key_id).eq("foreignHold", true),
            |_| true,
        )?;
        if fresh.len() == RUNS_READ {
            return Ok(None);
        }
        let held_on =
            || Ok::<_, anyhow::Error>(Index::get(Table::Runs, "by_heldOn_and_starterId")?.eq("heldOn", key_id));
        let running = || {
            Ok::<_, anyhow::Error>(
                Index::get(Table::Runs, "by_deviceKeyId_and_status_and_starterId")?
                    .eq("deviceKeyId", key_id)
                    .eq("status", "running"),
            )
        };
        let not_owners = |d: &Doc| text(d, "requestedBy") != Some(owner) && not_foreign_hold(d);
        // Absent sorts before member ids, so these ranges leave out the old owner's own runs.
        let rows = [
            fresh,
            walk_runs(r, held_on()?.eq("starterId", Value::Null), not_owners)?,
            walk_runs(r, held_on()?.gt("starterId", Value::Null).lt("starterId", owner), not_foreign_hold)?,
            walk_runs(r, held_on()?.gt("starterId", owner), not_foreign_hold)?,
            walk_runs(r, running()?.eq("starterId", Value::Null), not_owners)?,
            walk_runs(r, running()?.gt("starterId", Value::Null).lt("starterId", owner), not_foreign_hold)?,
            walk_runs(r, running()?.gt("starterId", owner), not_foreign_hold)?,
        ];
        if rows.iter().any(|r| r.len() == RUNS_READ) {
            return Ok(None);
        }
        let mut out: Vec<Doc> = Vec::new();
        for run in rows.into_iter().flatten() {
            if held_run(&run) && foreign_run(&run, &key) && !out.iter().any(|o| id(o) == id(&run)) {
                out.push(run);
            }
        }
        Ok((out.len() < RUNS_READ).then(|| Arc::new(out)))
    })
}

/// Owner runs still going on the device, for checking what a foreign process could read. They never
/// count towards the hold cap or narrow access. TS: lib/access.ts:197
pub fn owner_runs(ctx: &Ctx, r: &Read, key: &Doc) -> AppResult<Option<Arc<Vec<Doc>>>> {
    once(&ctx.memo.owner_runs, id(key).to_owned(), || {
        let owner = text(key, "createdBy").unwrap_or_default();
        let running = || {
            Ok::<_, anyhow::Error>(
                Index::get(Table::Runs, "by_deviceKeyId_and_status_and_starterId")?
                    .eq("deviceKeyId", id(key))
                    .eq("status", "running"),
            )
        };
        let mut current = walk_runs(r, running()?.eq("starterId", owner), not_foreign_hold)?;
        let legacy = walk_runs(r, running()?.eq("starterId", Value::Null), |d| {
            text(d, "requestedBy") == Some(owner) && not_foreign_hold(d)
        })?;
        if current.len() + legacy.len() >= RUNS_READ {
            return Ok(None);
        }
        current.extend(legacy);
        Ok(Some(Arc::new(current)))
    })
}

/// Whoever started the runs held on a device that its owner did not start (None: one that cannot be
/// read, which reaches nothing). Empty while only the owner's own runs are going. TS: lib/access.ts:207
pub fn foreign_starters(ctx: &Ctx, r: &Read, key: &Doc) -> AppResult<Arc<Vec<Option<Doc>>>> {
    once(&ctx.memo.foreign, id(key).to_owned(), || {
        let Some(runs) = held_runs(ctx, r, id(key))? else { return Ok(Arc::new(vec![None])) };
        let mut ids: Vec<String> = Vec::new();
        for s in runs.iter().filter(|run| foreign_run(run, key)).flat_map(starters_of) {
            if !ids.contains(&s) && Some(s.as_str()) != text(key, "createdBy") {
                ids.push(s);
            }
        }
        let mut out = Vec::with_capacity(ids.len());
        for s in ids {
            let m = r.get(Table::Members, &s)?;
            out.push(m.filter(|m| workspace(m) == workspace(key) && !removed(m)));
        }
        Ok(Arc::new(out))
    })
}

/// In this call, this member is calling with a run's own token: it is cut to that run's starters as
/// well, however often the member is read again. TS: lib/access.ts:232
pub fn seal_to(ctx: &Ctx, m: &Doc, run: &Doc) {
    ctx.memo.sealed.borrow_mut().insert(id(m).to_owned(), run.clone());
}

/// Do something for a run's agent just as if it had called with the run's own token, and no longer than that.
pub fn sealed_as<T>(ctx: &Ctx, m: &Doc, run: &Doc, act: impl FnOnce() -> T) -> T {
    let before = ctx.memo.sealed.borrow_mut().insert(id(m).to_owned(), run.clone());
    let done = act();
    let mut sealed = ctx.memo.sealed.borrow_mut();
    match before {
        Some(run) => sealed.insert(id(m).to_owned(), run),
        None => sealed.remove(id(m)),
    };
    done
}

/// The run whose token this member is calling with in this call, if any.
pub fn sealed_run(ctx: &Ctx, m: &Doc) -> Option<Doc> {
    ctx.memo.sealed.borrow().get(id(m)).cloned()
}

/// The parties behind an agent: its device's owner and the starters of the runs narrowing it.
#[derive(Debug)]
pub struct Parties {
    owner: Option<Doc>,
    starters: Vec<Option<Doc>>,
    workspace_key: bool,
}

/// TS: lib/access.ts:243
fn parties_for(ctx: &Ctx, r: &Read, m: &Doc) -> AppResult<Arc<Parties>> {
    let run = sealed_run(ctx, m);
    let key = format!(
        "parties:{}:{}:{}:{}:{}",
        id(m),
        template(m.get("removed")),
        template(m.get("agent").and_then(|a| a.get("keyId"))),
        template(m.get("agent").and_then(|a| a.get("hostId"))),
        run.as_ref().map(id).unwrap_or_default()
    );
    once(&ctx.memo.parties, key, || {
        let Some(device) = device_for(ctx, r, m)? else {
            let workspace_key = workspace_key_of(r, m)?.is_some();
            return Ok(Arc::new(Parties { owner: None, starters: Vec::new(), workspace_key }));
        };
        let mut starters: Vec<(String, Option<Doc>)> = Vec::new();
        for s in foreign_starters(ctx, r, &device.key)?.iter() {
            let k = s.as_ref().map_or("unknown", id).to_owned();
            match starters.iter_mut().find(|(x, _)| *x == k) {
                Some(e) => e.1 = s.clone(),
                None => starters.push((k, s.clone())),
            }
        }
        for s in run.as_ref().map(starters_of).unwrap_or_default() {
            if s == id(&device.owner) || starters.iter().any(|(x, _)| *x == s) {
                continue;
            }
            let found = r.get(Table::Members, &s)?.filter(|x| workspace(x) == workspace(m) && !removed(x));
            starters.push((s, found));
        }
        starters.retain(|(x, _)| x != id(m));
        Ok(Arc::new(Parties {
            owner: Some(device.owner.clone()),
            starters: starters.into_iter().map(|(_, s)| s).collect(),
            workspace_key: false,
        }))
    })
}

/// Everyone besides the member whose access theirs is cut to: for an agent, its device owner and the
/// starters of the runs narrowing it (None: one that reaches nothing). None for a person, and none
/// for a workspace API key's agent, which answers to nobody (KOB-144). TS: lib/access.ts:262
pub fn parties_of(ctx: &Ctx, r: &Read, m: &Doc) -> AppResult<Vec<Option<Doc>>> {
    if kind(m) != "agent" {
        return Ok(Vec::new());
    }
    let p = parties_for(ctx, r, m)?;
    if p.workspace_key {
        return Ok(Vec::new());
    }
    Ok(std::iter::once(p.owner.clone()).chain(p.starters.iter().cloned()).collect())
}

/// Whoever started the runs narrowing an agent, for telling the agent why it reaches less.
pub fn run_starters(ctx: &Ctx, r: &Read, m: &Doc) -> AppResult<Vec<Option<Doc>>> {
    if kind(m) != "agent" {
        return Ok(Vec::new());
    }
    Ok(parties_for(ctx, r, m)?.starters.clone())
}

/// Who a run is started for: always the requesting device's owner, with every person narrowing the
/// request beside them.
#[derive(Clone, Debug)]
pub struct Starter {
    pub owner: Doc,
    pub people: Vec<Doc>,
}

/// TS: lib/access.ts:276
pub fn starter_for(ctx: &Ctx, r: &Read, by: &Doc) -> AppResult<Option<Starter>> {
    if kind(by) == "human" {
        return Ok((!removed(by)).then(|| Starter { owner: by.clone(), people: vec![by.clone()] }));
    }
    let p = parties_for(ctx, r, by)?;
    let Some(owner) = &p.owner else { return Ok(None) };
    let mut people = vec![owner.clone()];
    for s in &p.starters {
        let person = match s {
            None => None,
            Some(s) if kind(s) == "human" => Some(s.clone()),
            Some(s) => device_for(ctx, r, s)?.map(|d| d.owner.clone()),
        };
        let Some(person) = person.filter(|p| !removed(p)) else { return Ok(None) };
        if !people.iter().any(|x| id(x) == id(&person)) {
            people.push(person);
        }
    }
    Ok(Some(Starter { owner: owner.clone(), people }))
}

/// The device an agent runs on: its key, and the person who owns it.
#[derive(Clone, Debug)]
pub struct Device {
    pub key: Doc,
    pub owner: Doc,
}

/// Named agents run on their host's key. A name, createdBy or reported device string cannot
/// establish ownership. Disconnected and malformed agents fail closed. TS: lib/runPolicy.ts:31
pub fn device_for(ctx: &Ctx, r: &Read, agent: &Doc) -> AppResult<Option<Arc<Device>>> {
    let key = format!(
        "device:{}:{}:{}:{}",
        id(agent),
        template(agent.get("removed")),
        template(agent.get("agent").and_then(|a| a.get("keyId"))),
        template(agent.get("agent").and_then(|a| a.get("hostId")))
    );
    once(&ctx.memo.devices, key, || Ok(find_device(r, agent)?.map(Arc::new)))
}

fn find_device(r: &Read, agent: &Doc) -> AppResult<Option<Device>> {
    if kind(agent) != "agent" || removed(agent) {
        return Ok(None);
    }
    let host = match agent_text(agent, "hostId") {
        Some(h) => r.get(Table::Members, h)?,
        None => Some(agent.clone()),
    };
    let Some(host) = host else { return Ok(None) };
    if kind(&host) != "agent"
        || removed(&host)
        || workspace(&host) != workspace(agent)
        || agent_text(&host, "hostId").is_some()
    {
        return Ok(None);
    }
    let key = match agent_text(&host, "keyId") {
        Some(k) => r.get(Table::ApiKeys, k)?,
        None => None,
    };
    let Some(key) = key else { return Ok(None) };
    // A workspace API key is no device (KOB-144): nothing runs on it, and the owner who made it is not its device's owner.
    if truthy(&key, "revoked")
        || truthy(&key, "scope")
        || workspace(&key) != workspace(agent)
        || (agent_text(agent, "hostId").is_some() && agent_text(agent, "keyId") != Some(id(&key)))
    {
        return Ok(None);
    }
    let owner = match text(&key, "createdBy") {
        Some(o) => r.get(Table::Members, o)?,
        None => None,
    };
    let Some(owner) = owner else { return Ok(None) };
    if kind(&owner) != "human" || removed(&owner) || workspace(&owner) != workspace(agent) {
        return Ok(None);
    }
    Ok(Some(Device { key, owner }))
}

pub const IN_A_RUN: &str = "A run cannot delete anything for good. Archive it instead, or ask a person to delete it.";
const SOMEONE_ELSES_RUN: &str =
    "A run someone else started is going on this device, so nothing can be deleted for good from it until that run ends.";
/// The same rule for an owner's or admin's other decisions an agent makes as its device's owner (KOB-9).
pub const DECIDE_IN_A_RUN: &str =
    "This is an owner’s or admin’s decision, which a run cannot make. Ask a person, or do it outside a run.";
const DECIDE_SOMEONE_ELSES_RUN: &str =
    "A run someone else started is going on this device, so it cannot make an owner’s or admin’s decision until that run ends.";

/// What `decider_for` is asked for: deleting for good, or another owner's or admin's decision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Delete,
    Decide,
}

/// Whose say a decision takes: a person's own; for an agent, its device owner's. An agent in a run
/// never decides, and neither does one whose device holds a run someone else started, nor one on a
/// workspace API key. TS: deleteForever.ts:103
pub fn decider_for(ctx: &Ctx, r: &Read, me: &Doc, why: Decision) -> AppResult<Doc> {
    if kind(me) == "human" {
        return Ok(me.clone());
    }
    if workspace_key_of(r, me)?.is_some() {
        return Err(forbidden(WORKSPACE_KEY_DECIDES));
    }
    let (in_run, theirs) = match why {
        Decision::Delete => (IN_A_RUN, SOMEONE_ELSES_RUN),
        Decision::Decide => (DECIDE_IN_A_RUN, DECIDE_SOMEONE_ELSES_RUN),
    };
    if sealed_run(ctx, me).is_some() {
        return Err(forbidden(in_run));
    }
    let mut parties = parties_of(ctx, r, me)?.into_iter();
    let Some(Some(owner)) = parties.next() else { return Err(forbidden(in_run)) };
    if parties.next().is_some() {
        return Err(forbidden(theirs));
    }
    Ok(owner)
}
