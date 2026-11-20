//! Functions run later: Convex's `ctx.scheduler`, run as today's engine runs it
//! (hub/server/engine/runtime.ts:1249-1380), on this device.
//!
//! A function schedules another with `run_after` or `run_at` inside its own write. The job is a row
//! in `_scheduled_functions`, so it exists only if that write commits. One loop per app (`start`)
//! runs each job once it is due, earliest first:
//!
//! - A mutation runs in a transaction of its own, which also marks the job done, so it runs once
//!   however the app stops. One that fails leaves nothing behind and is marked failed.
//! - An action is marked running, then runs outside any transaction, on its own thread, at most
//!   twenty at once. One that a stop cut short may have done part of its work, so, as in Convex, it
//!   is marked failed and never run again.
//!
//! Finished jobs are kept for a week, then purged. Jobs are this device's own (`Table::is_local`).
//! The loop also runs, at start and every five minutes, the jobs today's `/api/jobs` runs on that
//! cron (`functions::PERIODIC`). A periodic action takes no place under the twenty: the loop runs
//! the periodic jobs one after another on its own thread and waits for each, so at most one runs
//! beside the scheduled ones, and while it does no new scheduled job starts.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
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
/// The most actions running at once. Today's engine runs a pass's jobs together, twenty at most.
/// TS: runtime.ts:1377
const MAX_RUNNING_ACTIONS: usize = PASS;
/// The most of a failure's message a job keeps. TS: runtime.ts:1317
const ERROR_MAX: usize = 500;

/// The app's scheduler: what wakes its loop, and how many actions it has running.
#[derive(Default)]
pub struct Scheduler {
    wake: tokio::sync::Notify,
    started: AtomicBool,
    running: AtomicUsize,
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
///
/// It reaches only a job this device scheduled: jobs never sync (`Table::is_local`), so on another
/// device of the same workspace the id names nothing and this does nothing. So a job whose work
/// someone may call off from another device, as a deletion's, must not trust that `cancel` reached
/// it: when it runs, it checks the synced rows it acts on (that the deletion is still asked for)
/// before it changes anything.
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
            blocking(&app, run_periodic).await;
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
    let mut busy = false;
    let mut ran = 0;
    for id in &due {
        match run_job(app, id) {
            Ran::Done => ran += 1,
            Ran::Started(action) => {
                ran += 1;
                actions.push(action);
            }
            Ran::Busy => busy = true,
        }
    }
    // The actions that found every place taken wait for one to end. The due mutations behind them
    // need no place, so they run now, up to a pass in all, and if that fills the pass the loop comes
    // straight back for the rest.
    let mut more_due = false;
    if busy {
        let behind = due_mutations(app, now, PASS - ran)?;
        more_due = behind.len() == PASS - ran;
        for id in &behind {
            run_job(app, id);
        }
    }
    // An action that found every place taken is due already, and waits for one to end, which wakes
    // the loop. So, then, the loop's next time is only the next job due later.
    let next = app.store.read(|r| {
        Ok(r.conn().query_row(
            "select min(doc ->> '$.scheduledTime') from _scheduled_functions where doc ->> '$.state.kind' = 'pending'
               and (?1 = 0 or doc ->> '$.scheduledTime' > ?2)",
            krnl_store::rusqlite::params![busy, now],
            |r| r.get::<_, Option<f64>>(0),
        )?)
    })?;
    Ok(Pass { next: if more_due { Some(now) } else { next }, actions })
}

/// The earliest `n` pending mutation jobs due at `now`.
fn due_mutations(app: &App, now: f64, n: usize) -> anyhow::Result<Vec<String>> {
    let paths = serde_json::to_string(&functions::mutation_jobs().collect::<Vec<_>>())?;
    app.store.read(|r| {
        let mut stmt = r.conn().prepare_cached(
            "select id from _scheduled_functions where doc ->> '$.state.kind' = 'pending'
               and doc ->> '$.scheduledTime' <= ?1 and doc ->> '$.name' in (select value from json_each(?2))
               order by doc ->> '$.scheduledTime', created limit ?3",
        )?;
        let ids = stmt.query_map(krnl_store::rusqlite::params![now, paths, n as i64], |r| r.get(0))?;
        Ok(ids.collect::<krnl_store::rusqlite::Result<_>>()?)
    })
}

/// What became of a due job.
enum Ran {
    /// It ran, or it was no longer pending.
    Done,
    /// It is an action, now running on its own thread.
    Started(JoinHandle<()>),
    /// It is an action, and as many as may run already are. It is still pending.
    Busy,
}

/// Run one pending job. An action runs on its own thread, which is returned. TS: runtime.ts:1290 runJob
fn run_job(app: &Arc<App>, id: &str) -> Ran {
    let job = match app.store.read(|r| r.get(Table::ScheduledFunctions, id)) {
        Ok(Some(job)) if state_of(&job) == "pending" => job,
        Ok(_) => return Ran::Done,
        Err(e) => {
            tracing::error!("[jobs] reading job {id}: {e:#}");
            return Ran::Done;
        }
    };
    let name = str_of(&job, "name").to_owned();
    let args = job.get("args").and_then(|a| a.get(0)).cloned().unwrap_or(json!({}));
    match functions::job(&name) {
        Some(Job::Mutation(f)) => {
            run_mutation(app, id, &name, f, args);
            Ran::Done
        }
        Some(Job::Action(f)) => start_action(app, id, &name, f, args),
        None => {
            let e = AppError::Internal(anyhow!("Could not find function for '{name}'"));
            finish(app, id, &name, Err(e), "pending");
            Ran::Done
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

/// Mark the job running, then run the action on its own thread, if fewer than
/// `MAX_RUNNING_ACTIONS` are running.
fn start_action(app: &Arc<App>, id: &str, name: &str, f: functions::Action, args: Value) -> Ran {
    let running = &app.scheduler.running;
    if running.fetch_add(1, Ordering::SeqCst) >= MAX_RUNNING_ACTIONS {
        running.fetch_sub(1, Ordering::SeqCst);
        return Ran::Busy;
    }
    // Each way out from here gives the place back, and wakes the loop for the jobs that waited for it.
    let give_back = |app: &App| {
        app.scheduler.running.fetch_sub(1, Ordering::SeqCst);
        app.scheduler.wake.notify_one();
    };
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
        Ok(false) => {
            give_back(app);
            return Ran::Done;
        }
        Err(e) => {
            tracing::error!("[jobs] claiming {name}: {e:#}");
            give_back(app);
            return Ran::Done;
        }
    }
    let (thread_app, thread_id, thread_name) = (app.clone(), id.to_owned(), name.to_owned());
    let spawned = std::thread::Builder::new().name(format!("job {name}")).spawn(move || {
        // Its mutations announce themselves as each commits (`ActionCtx::write`). One that panics
        // fails, and gives its place back, like one that returns an error.
        let ran =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(&ActionCtx::new(&thread_app, None), args)));
        let result = ran.unwrap_or_else(|_| Err(AppError::Internal(anyhow!("the action panicked"))));
        finish(&thread_app, &thread_id, &thread_name, result.map(|_| ()), "inProgress");
        give_back(&thread_app);
    });
    match spawned {
        Ok(thread) => Ran::Started(thread),
        Err(e) => {
            // It never started, so nothing of it ran: it is failed, not left marked running.
            finish(app, id, name, Err(AppError::Internal(anyhow!("could not start: {e}"))), "inProgress");
            give_back(app);
            Ran::Done
        }
    }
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
/// `DbLock`), so at start every job still marked running was cut short. Only an action is ever
/// marked running here (a mutation and its success mark are one transaction), and an action may
/// have done part of its work, so each is marked failed and never run again, whatever its path
/// names now. Today's engine runs an interrupted mutation again, up to three times; none can be
/// interrupted here. The rows are found and changed under one write, so nothing changes them
/// between. TS: runtime.ts:1326 recoverJobs
fn recover(app: &App) -> anyhow::Result<usize> {
    let (count, writes) = app.store.write_tracked(|w| {
        let running: Vec<String> = {
            let mut stmt = w
                .conn()
                .prepare_cached("select id from _scheduled_functions where doc ->> '$.state.kind' = 'inProgress'")?;
            let ids = stmt.query_map([], |r| r.get(0))?;
            ids.collect::<krnl_store::rusqlite::Result<_>>()?
        };
        for id in &running {
            let Some(job) = w.get(Table::ScheduledFunctions, id)? else { continue };
            functions::recover_database_import(w, &job)?;
            tracing::warn!("[jobs] {} was interrupted; marked failed", str_of(&job, "name"));
            set_state(w, id, json!({ "kind": "failed", "error": "Interrupted: the job stopped before it finished." }))?;
        }
        Ok(running.len())
    })?;
    announce(app, &writes);
    Ok(count)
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

/// What today's /api/jobs runs besides the due jobs: the expired upload sessions, the purge, then
/// each periodic job, one failing never holding back the next. TS: hub/server/handler.ts:415
pub(crate) fn run_periodic(app: &Arc<App>) {
    // Upload housekeeping never holds back the scheduled functions. TS: hub/server/handler.ts:419
    if let Err(e) = app.store.write(crate::attachments::cleanup_expired_uploads) {
        tracing::error!("[jobs] upload cleanup failed: {e:#}");
    }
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
            Some(Job::Action(f)) => f(&ActionCtx::new(app, None), json!({})).map(|_| ()),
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

#[cfg(test)]
mod import_recovery_tests {
    use super::*;
    use crate::functions::world::World;

    fn call(w: &World, name: &str, args: Value) -> Value {
        w.ok(&w.owner, name, args)
    }
    fn step(w: &World, id: &str) {
        let Some(Job::Mutation(f)) = functions::job("databaseImports:process") else { panic!("registered process") };
        ActionCtx::new(&w.app, None).write(|tx| f(&w.app, tx, json!({"importId":id}))).unwrap();
    }
    fn reopen(w: World) -> World {
        let path = w.app.store.path().to_owned();
        let World { app, owner, ws, general, me } = w;
        drop(app);
        let app = Arc::new(App::new(krnl_store::Store::open(&path, &[6; 32]).unwrap(), owner.clone(), None));
        World { app, owner, ws, general, me }
    }
    fn snapshot(w: &World) -> (String, String, i64) {
        w.app
            .store
            .read(|r| {
                let rows: String = r.conn().query_row(
                    "select coalesce(group_concat(doc),'') from (select doc from databaseRows order by id)",
                    [],
                    |r| r.get(0),
                )?;
                let history: String = r.conn().query_row(
                    "select coalesce(group_concat(doc),'') from (select doc from databaseChanges order by id)",
                    [],
                    |r| r.get(0),
                )?;
                let ops = r.conn().query_row("select count(*) from ops", [], |r| r.get(0))?;
                Ok((rows, history, ops))
            })
            .unwrap()
    }
    #[test]
    fn import_repair_c_interrupted_committed_chunk_is_failed_atomically_after_reopen() {
        let w = World::new("import-recovery");
        let db = call(&w, "databases:create", json!({"workspaceId":w.ws,"name":"Recover"}));
        let id = call(
            &w,
            "databaseImports:start",
            json!({"databaseId":db,"batchId":"partial","total":2,"columns":["title"],"newProperties":[]}),
        );
        for (offset, title) in ["Committed", "Not yet written"].into_iter().enumerate() {
            call(&w, "databaseImports:addChunk", json!({"importId":id,"offset":offset,"records":[[title]]}));
        }
        call(&w, "databaseImports:run", json!({"importId":id}));
        step(&w, id.as_str().unwrap());
        step(&w, id.as_str().unwrap());
        step(&w, id.as_str().unwrap());
        let scheduled = w
            .app
            .store
            .read(|r| Ok(r.first(Table::ScheduledFunctions, &[("name", json!("databaseImports:work"))])?.unwrap()))
            .unwrap();
        w.patch(Table::ScheduledFunctions, str_of(&scheduled, "_id"), json!({"state":{"kind":"inProgress"}}));
        let before = snapshot(&w);
        let w = reopen(w);
        // The action's failure and the import's failure must commit together.
        w.app.store.write(|tx| Ok(tx.conn().execute_batch("create trigger recovery_refusal before update on databaseImports when new.doc ->> '$.status' = 'failed' begin select raise(abort, 'recovery refused'); end;")?)).unwrap();
        let refused = recover(&w.app);
        let observed = call(&w, "databaseImports:get", json!({"importId":id}));
        eprintln!("recovery with failure trigger: {refused:?}, partial import={observed}, persisted={before:?}");
        assert!(refused.is_err(), "recovery must reach the actual import failure write");
        let state = w.app.store.read(|r| r.get(Table::ScheduledFunctions, str_of(&scheduled, "_id"))).unwrap().unwrap();
        assert_eq!(state_of(&state), "inProgress");
        assert_eq!(snapshot(&w), before);
        w.app.store.write(|tx| Ok(tx.conn().execute_batch("drop trigger recovery_refusal")?)).unwrap();
        assert_eq!(recover(&w.app).unwrap(), 1);
        let settled =
            w.app.store.read(|r| r.get(Table::ScheduledFunctions, str_of(&scheduled, "_id"))).unwrap().unwrap();
        assert_eq!(state_of(&settled), "failed");
        assert_eq!(
            settled.get("state").and_then(|s| s.get("error")),
            Some(&json!("Interrupted: the job stopped before it finished."))
        );
        let job = call(&w, "databaseImports:get", json!({"importId":id}));
        assert_eq!(job["status"], "failed");
        assert_eq!((job["done"].clone(), job["added"].clone(), job["updated"].clone()), (json!(1), json!(1), json!(0)));
        assert_eq!(
            job["message"],
            "The import stopped before it finished. 1 rows were already added; Undo removes them."
        );
        assert!(job.get("finishedAt").is_some());
        assert_eq!(snapshot(&w), before);
        assert_eq!(recover(&w.app).unwrap(), 0);
        call(&w, "databaseImports:run", json!({"importId":id}));
        for action in run_due(&w.app, now_ms() + 1000.0).unwrap().actions {
            action.join().unwrap();
        }
        let w = reopen(w);
        assert_eq!(recover(&w.app).unwrap(), 0);
        assert_eq!(snapshot(&w), before);
        assert_eq!(w.app.store.read(|r| r.count(Table::DatabaseImportChunks, &[])).unwrap(), 0);
        let undo =
            call(&w, "databases:undo", json!({"databaseId":db,"batchId":job["batchId"],"undoId":"recovery-undo"}));
        assert_eq!(undo["restored"], 1);
    }

    #[test]
    fn import_repair_c_pending_work_runs_normally_and_removed_starter_can_be_settled() {
        let w = World::new("import-recovery-controls");
        let db = call(&w, "databases:create", json!({"workspaceId":w.ws,"name":"Controls"}));
        let begin = |batch: &str| {
            let id = call(
                &w,
                "databaseImports:start",
                json!({"databaseId":db,"batchId":batch,"total":1,"columns":["title"],"newProperties":[]}),
            );
            call(&w, "databaseImports:addChunk", json!({"importId":id,"offset":0,"records":[[batch]]}));
            call(&w, "databaseImports:run", json!({"importId":id}));
            id
        };
        let pending = begin("pending");
        assert_eq!(recover(&w.app).unwrap(), 0);
        assert_eq!(call(&w, "databaseImports:get", json!({"importId":pending}))["status"], "checking");
        for action in run_due(&w.app, now_ms() + 1000.0).unwrap().actions {
            action.join().unwrap();
        }
        assert_eq!(call(&w, "databaseImports:get", json!({"importId":pending}))["status"], "done");
        let removed = begin("removed");
        let scheduled = w
            .app
            .store
            .read(|r| {
                Ok(r.first(
                    Table::ScheduledFunctions,
                    &[("name", json!("databaseImports:work")), ("args", json!([{"importId":removed}]))],
                )?
                .unwrap())
            })
            .unwrap();
        w.patch(Table::ScheduledFunctions, str_of(&scheduled, "_id"), json!({"state":{"kind":"inProgress"}}));
        w.patch(Table::Members, &w.me, json!({"removed":true}));
        let before = snapshot(&w);
        assert_eq!(recover(&w.app).unwrap(), 1);
        let job = w.app.store.read(|r| r.get(Table::DatabaseImports, removed.as_str().unwrap())).unwrap().unwrap();
        assert_eq!(str_of(&job, "status"), "failed");
        assert_eq!(str_of(&job, "message"), "The import stopped before it finished.");
        assert_eq!(snapshot(&w), before);
    }

    #[test]
    fn import_repair_c_malformed_unrelated_and_unstarted_jobs_do_not_choose_an_import() {
        let w = World::new("import-recovery-malformed");
        let db = call(&w, "databases:create", json!({"workspaceId":w.ws,"name":"Malformed"}));
        let id = call(
            &w,
            "databaseImports:start",
            json!({"databaseId":db,"batchId":"upload","total":1,"columns":["title"],"newProperties":[]}),
        );
        let running = |path: &str, args: Value| {
            let scheduled = w.app.store.write(|tx| Ok(run_after(tx, 0.0, path, args)?)).unwrap();
            w.patch(Table::ScheduledFunctions, &scheduled, json!({"state":{"kind":"inProgress"}}));
            scheduled
        };
        running("databaseImports:work", json!({"importId":id}));
        assert_eq!(recover(&w.app).unwrap(), 1);
        assert_eq!(call(&w, "databaseImports:get", json!({"importId":id}))["status"], "uploading");
        w.patch(Table::DatabaseImports, id.as_str().unwrap(), json!({"status":"checking"}));
        let unchanged = call(&w, "databaseImports:get", json!({"importId":id}));
        running("schedulerTest:act", json!({"importId":id}));
        running("databaseImports:work", json!({"importId":db}));
        running("databaseImports:work", json!({"importId":id,"extra":true}));
        running("databaseImports:work", json!({"importId":krnl_core::new_id(Table::DatabaseImports)}));
        let component = running("databaseImports:work", json!({"importId":id}));
        w.patch(Table::ScheduledFunctions, &component, json!({"component":"foreign"}));
        let args = running("databaseImports:work", json!({"importId":id}));
        w.patch(Table::ScheduledFunctions, &args, json!({"args":[{"importId":id},{"importId":id}]}));
        assert_eq!(recover(&w.app).unwrap(), 6);
        assert_eq!(call(&w, "databaseImports:get", json!({"importId":id})), unchanged);
        // A malformed progress count is not authority to fabricate a partial-write message.
        w.patch(Table::DatabaseImports, id.as_str().unwrap(), json!({"status":"writing","added":"bad"}));
        let malformed = call(&w, "databaseImports:get", json!({"importId":id}));
        running("databaseImports:work", json!({"importId":id}));
        assert_eq!(recover(&w.app).unwrap(), 1);
        assert_eq!(call(&w, "databaseImports:get", json!({"importId":id})), malformed);
    }
}
