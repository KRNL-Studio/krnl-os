//! Functions run later: Convex's `ctx.scheduler`, run as today's engine runs it
//! (hub/server/engine/runtime.ts:1249-1380), on this device.
//!
//! A function schedules another with `run_after` or `run_at` inside its own write. The job is a row
//! in `_scheduled_functions`, so it exists only if that write commits. One loop per app (`start`)
//! runs each job once it is due, earliest first:
//!
//! - A mutation runs in a transaction of its own, which also marks the job done, so it runs once
//!   however the app stops. One that fails leaves nothing behind and is marked failed.
//! - An action is marked running, then runs outside any transaction, on its own thread. One that a
//!   stop cut short may have done part of its work, so, as in Convex, it is marked failed and never
//!   run again.
//!
//! Finished jobs are kept for a week, then purged. Jobs are this device's own (`Table::is_local`).
//! The loop also runs, at start and every five minutes, the jobs today's `/api/jobs` runs on that
//! cron (`functions::PERIODIC`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use anyhow::anyhow;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Scopes, Write};
use serde_json::{json, Value};

use crate::functions::js::{js_number, js_slice};
use crate::functions::{self, fields, now_ms, str_of, Job};
use crate::rpc::{app_error, ActionCtx};
use crate::App;

/// How often the periodic jobs run: today's cron calls /api/jobs every five minutes. TS: vercel.json crons
const PERIODIC_EVERY: Duration = Duration::from_secs(5 * 60);
/// The most due jobs one pass runs before the loop looks at its periodic jobs again. TS: runtime.ts:1372
const PASS: usize = 20;
/// How long a finished job is kept. TS: runtime.ts:1276 JOB_RETENTION_MS
pub const JOB_RETENTION_MS: f64 = 7.0 * 24.0 * 60.0 * 60_000.0;
/// The most finished jobs one purge removes. TS: runtime.ts:1359
const PURGE_BATCH: usize = 500;
/// A job cut short this many times is not tried again. TS: runtime.ts:1273
const MAX_INTERRUPTIONS: u64 = 3;
/// The most of a failure's message a job keeps. TS: runtime.ts:1317
const ERROR_MAX: usize = 500;

/// The app's scheduler: what wakes its loop.
#[derive(Default)]
pub struct Scheduler {
    wake: tokio::sync::Notify,
    started: AtomicBool,
}

impl Scheduler {
    /// A write has committed. If it scheduled a job, the loop looks again, as the job may be due
    /// sooner than any it was waiting for.
    pub(crate) fn wrote(&self, writes: &Scopes) {
        if writes.0.values().any(|tables| tables.contains(Table::ScheduledFunctions.name())) {
            self.wake.notify_one();
        }
    }
}

/// `ctx.scheduler.runAfter`: run the job `path` with `args` once `delay_ms` has passed. Returns the
/// job's id.
pub fn run_after(w: &Write, delay_ms: f64, path: &str, args: Value) -> AppResult<String> {
    run_at(w, now_ms() + delay_ms, path, args)
}

/// `ctx.scheduler.runAt`: run the job `path` with `args` at `at_ms` (milliseconds since 1970), or
/// at once if that has passed. Returns the job's id. TS: runtime.ts:1251
pub fn run_at(w: &Write, at_ms: f64, path: &str, args: Value) -> AppResult<String> {
    if functions::job(path).is_none() {
        return Err(AppError::Internal(anyhow!("{path} is not a function the scheduler can run")));
    }
    let job = json!({
        "name": path,
        "component": "",
        "args": [args],
        "scheduledTime": js_number(at_ms),
        "state": { "kind": "pending" },
    });
    Ok(w.insert(Table::ScheduledFunctions, fields(job))?)
}

/// `ctx.scheduler.cancel`: the job is marked canceled, whatever its state, as today's engine does. A
/// pending job then never runs. TS: runtime.ts:1497
pub fn cancel(w: &Write, id: &str) -> AppResult<()> {
    if w.get(Table::ScheduledFunctions, id)?.is_some() {
        set_state(w, id, json!({ "kind": "canceled" }))?;
    }
    Ok(())
}

/// A job's new state. A finished one also gets the time it finished. TS: runtime.ts:1279 setJob
fn set_state(w: &Write, id: &str, state: Value) -> anyhow::Result<()> {
    let finished = matches!(state["kind"].as_str(), Some("success" | "failed" | "canceled"));
    let mut patch = json!({ "state": state });
    if finished {
        patch["completedTime"] = js_number(now_ms());
    }
    w.patch(Table::ScheduledFunctions, id, fields(patch))?;
    Ok(())
}

fn failed(e: &AppError) -> Value {
    json!({ "kind": "failed", "error": js_slice(&e.to_string(), ERROR_MAX) })
}

fn state_of(job: &krnl_store::Doc) -> &str {
    job.get("state").and_then(|s| s.get("kind")).and_then(Value::as_str).unwrap_or_default()
}

/// Tell open windows what a job wrote, and the loop if it scheduled more.
pub(crate) fn announce(app: &App, writes: &Scopes) {
    if writes.is_empty() {
        return;
    }
    match app.store.read(|r| app.topics.deps(r, writes, None)) {
        Ok(topics) => app.hub.changed(&topics),
        Err(e) => tracing::error!("[jobs] announcing a job's writes: {e:#}"),
    }
    app.scheduler.wrote(writes);
}

/// Start the app's loop. Only the first call starts one.
pub fn start(app: &Arc<App>) {
    if app.scheduler.started.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(run(app.clone()));
}

async fn blocking<T: Send + 'static>(app: &Arc<App>, f: impl FnOnce(&Arc<App>) -> T + Send + 'static) -> Option<T> {
    let app = app.clone();
    match tokio::task::spawn_blocking(move || f(&app)).await {
        Ok(v) => Some(v),
        Err(e) => {
            tracing::error!("[jobs] the scheduler's work stopped: {e}");
            None
        }
    }
}

async fn run(app: Arc<App>) {
    if let Some(Err(e)) = blocking(&app, |app| recover(app)).await {
        tracing::error!("[jobs] recovering interrupted jobs failed: {e:#}");
    }
    let mut periodic = tokio::time::Instant::now();
    loop {
        if tokio::time::Instant::now() >= periodic {
            blocking(&app, |app| run_periodic(app)).await;
            periodic = tokio::time::Instant::now() + PERIODIC_EVERY;
        }
        let next = match blocking(&app, |app| run_due(app, now_ms())).await {
            Some(Ok(pass)) => pass.next,
            Some(Err(e)) => {
                tracing::error!("[jobs] running due jobs failed: {e:#}");
                Some(now_ms() + 1000.0)
            }
            None => Some(now_ms() + 1000.0),
        };
        let mut wait = periodic.saturating_duration_since(tokio::time::Instant::now());
        if let Some(at) = next {
            wait = wait.min(Duration::from_millis((at - now_ms()).max(0.0) as u64));
        }
        if wait.is_zero() {
            tokio::task::yield_now().await;
            continue;
        }
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = app.scheduler.wake.notified() => {}
        }
    }
}

/// One pass over the due jobs: what it started, and when the next pending job is due.
pub(crate) struct Pass {
    pub next: Option<f64>,
    /// The actions it started, each on its own thread.
    #[cfg_attr(not(test), allow(dead_code))]
    pub actions: Vec<JoinHandle<()>>,
}

/// Run up to `PASS` jobs that are due at `now`, earliest first. TS: runtime.ts:1371 runDueJobs
pub(crate) fn run_due(app: &Arc<App>, now: f64) -> anyhow::Result<Pass> {
    let due: Vec<String> = app.store.read(|r| {
        let mut stmt = r.conn().prepare_cached(
            "select id from _scheduled_functions where doc ->> '$.state.kind' = 'pending'
               and doc ->> '$.scheduledTime' <= ?1 order by doc ->> '$.scheduledTime', created limit ?2",
        )?;
        let ids = stmt.query_map(krnl_store::rusqlite::params![now, PASS as i64], |r| r.get(0))?;
        Ok(ids.collect::<krnl_store::rusqlite::Result<_>>()?)
    })?;
    let mut actions = Vec::new();
    for id in &due {
        actions.extend(run_job(app, id));
    }
    let next = app.store.read(|r| {
        Ok(r.conn().query_row(
            "select min(doc ->> '$.scheduledTime') from _scheduled_functions where doc ->> '$.state.kind' = 'pending'",
            [],
            |r| r.get::<_, Option<f64>>(0),
        )?)
    })?;
    Ok(Pass { next, actions })
}

/// Run one pending job. An action runs on its own thread, which is returned. TS: runtime.ts:1290 runJob
fn run_job(app: &Arc<App>, id: &str) -> Option<JoinHandle<()>> {
    let job = match app.store.read(|r| r.get(Table::ScheduledFunctions, id)) {
        Ok(Some(job)) if state_of(&job) == "pending" => job,
        Ok(_) => return None,
        Err(e) => {
            tracing::error!("[jobs] reading job {id}: {e:#}");
            return None;
        }
    };
    let name = str_of(&job, "name").to_owned();
    let args = job.get("args").and_then(|a| a.get(0)).cloned().unwrap_or(json!({}));
    match functions::job(&name) {
        Some(Job::Mutation(f)) => {
            run_mutation(app, id, &name, f, args);
            None
        }
        Some(Job::Action(f)) => start_action(app, id, &name, f, args),
        None => {
            let e = AppError::Internal(anyhow!("Could not find function for '{name}'"));
            finish(app, id, &name, Err(e), "pending");
            None
        }
    }
}

/// A mutation and the mark that it ran, in one transaction: a job is never run twice.
fn run_mutation(app: &App, id: &str, name: &str, f: functions::Internal, args: Value) {
    let ran = app.store.write_tracked(|w| {
        let Some(job) = w.get(Table::ScheduledFunctions, id)? else { return Ok(false) };
        if state_of(&job) != "pending" {
            return Ok(false);
        }
        f(app, w, args).map_err(anyhow::Error::from)?;
        set_state(w, id, json!({ "kind": "success" }))?;
        Ok(true)
    });
    match ran {
        Ok((_, writes)) => announce(app, &writes),
        Err(e) => finish(app, id, name, Err(app_error(e)), "pending"),
    }
}

/// Mark the job running, then run the action on its own thread.
fn start_action(app: &Arc<App>, id: &str, name: &str, f: functions::Action, args: Value) -> Option<JoinHandle<()>> {
    let claimed = app.store.write(|w| {
        let Some(job) = w.get(Table::ScheduledFunctions, id)? else { return Ok(false) };
        if state_of(&job) != "pending" {
            return Ok(false);
        }
        set_state(w, id, json!({ "kind": "inProgress" }))?;
        Ok(true)
    });
    match claimed {
        Ok(true) => {}
        Ok(false) => return None,
        Err(e) => {
            tracing::error!("[jobs] claiming {name}: {e:#}");
            return None;
        }
    }
    let (app, id, name) = (app.clone(), id.to_owned(), name.to_owned());
    Some(std::thread::spawn(move || {
        let ctx = ActionCtx::new(&app, None);
        let result = f(&ctx, args);
        announce(&app, &ctx.writes());
        finish(&app, &id, &name, result.map(|_| ()), "inProgress");
    }))
}

/// Mark a job done or failed, if it is still `was`. TS: runtime.ts:1314
fn finish(app: &App, id: &str, name: &str, result: AppResult<()>, was: &str) {
    let state = match &result {
        Ok(()) => json!({ "kind": "success" }),
        Err(e) => {
            tracing::error!("Scheduled function {name} failed: {e:#}");
            failed(e)
        }
    };
    let marked = app.store.write(|w| match w.get(Table::ScheduledFunctions, id)? {
        Some(job) if state_of(&job) == was => set_state(w, id, state),
        _ => Ok(()),
    });
    if let Err(e) = marked {
        tracing::error!("[jobs] marking {name} {}: {e:#}", if result.is_ok() { "done" } else { "failed" });
    }
}

/// Settle the jobs a stop cut short. Only this process runs this database's jobs (krnl-store's
/// `DbLock`), so at start every job still marked running was cut short. A mutation rolled back with
/// the app, so it runs again, up to three times; an action may have done part of its work, so it is
/// marked failed and not repeated. In this core only an action is ever marked running.
/// TS: runtime.ts:1326 recoverJobs
fn recover(app: &App) -> anyhow::Result<usize> {
    let running: Vec<String> = app.store.read(|r| {
        let mut stmt = r
            .conn()
            .prepare_cached("select id from _scheduled_functions where doc ->> '$.state.kind' = 'inProgress'")?;
        let ids = stmt.query_map([], |r| r.get(0))?;
        Ok(ids.collect::<krnl_store::rusqlite::Result<_>>()?)
    })?;
    app.store.write(|w| {
        for id in &running {
            let Some(job) = w.get(Table::ScheduledFunctions, id)? else { continue };
            let interrupted = job.get("interrupted").and_then(Value::as_u64).unwrap_or(0) + 1;
            let name = str_of(&job, "name");
            let retry = interrupted < MAX_INTERRUPTIONS && matches!(functions::job(name), Some(Job::Mutation(_)));
            tracing::warn!(
                "[jobs] {name} was interrupted ({interrupted}); {}",
                if retry { "running it again" } else { "marked failed" }
            );
            let state = if retry {
                json!({ "kind": "pending" })
            } else {
                json!({ "kind": "failed", "error": "Interrupted: the job stopped before it finished." })
            };
            set_state(w, id, state)?;
            w.patch(Table::ScheduledFunctions, id, fields(json!({ "interrupted": interrupted })))?;
        }
        Ok(())
    })?;
    Ok(running.len())
}

/// Remove finished jobs older than a week, a batch at a time. TS: runtime.ts:1358 purgeJobs
pub(crate) fn purge(app: &App, now: f64) -> anyhow::Result<usize> {
    app.store.write(|w| {
        let old: Vec<String> = {
            let mut stmt = w.conn().prepare_cached(
                "select id from _scheduled_functions where doc ->> '$.state.kind' in ('success', 'failed', 'canceled')
                   and coalesce(doc ->> '$.completedTime', doc ->> '$.scheduledTime') < ?1 limit ?2",
            )?;
            let ids = stmt
                .query_map(krnl_store::rusqlite::params![now - JOB_RETENTION_MS, PURGE_BATCH as i64], |r| r.get(0))?;
            ids.collect::<krnl_store::rusqlite::Result<_>>()?
        };
        for id in &old {
            w.delete(Table::ScheduledFunctions, id)?;
        }
        Ok(old.len())
    })
}

/// What today's /api/jobs runs besides the due jobs: the purge, then each periodic job, one failing
/// never holding back the next. TS: hub/server/handler.ts:415
fn run_periodic(app: &Arc<App>) {
    if let Err(e) = purge(app, now_ms()) {
        tracing::error!("[jobs] purging finished jobs failed: {e:#}");
    }
    for path in functions::PERIODIC {
        let ran = match functions::job(path) {
            Some(Job::Mutation(f)) => app
                .store
                .write_tracked(|w| f(app, w, json!({})).map_err(anyhow::Error::from))
                .map(|(_, writes)| announce(app, &writes))
                .map_err(app_error),
            Some(Job::Action(f)) => {
                let ctx = ActionCtx::new(app, None);
                let ran = f(&ctx, json!({})).map(|_| ());
                announce(app, &ctx.writes());
                ran
            }
            None => Err(AppError::Internal(anyhow!("Could not find function for '{path}'"))),
        };
        if let Err(e) = ran {
            tracing::error!("[jobs] {path} failed: {e:#}");
        }
    }
}

/// Jobs only the tests schedule.
#[cfg(test)]
pub(crate) const TEST_JOBS: functions::Jobs = tests::JOBS;
#[cfg(not(test))]
pub(crate) const TEST_JOBS: functions::Jobs = &[];

/// Functions only the tests call.
#[cfg(test)]
pub(crate) const TEST_FUNCTIONS: functions::Functions = tests::FUNCTIONS;
#[cfg(not(test))]
pub(crate) const TEST_FUNCTIONS: functions::Functions = &[];

#[cfg(test)]
mod tests;
