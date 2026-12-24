//! Functions run later: Convex's `ctx.scheduler`, run as today's engine runs it
//! (hub/server/engine/runtime.ts:1249-1380), on this device.
//!
//! A function schedules another with `run_after` or `run_at` inside its own write. The job is a row
//! in `_scheduled_functions`, so it exists only if that write commits. One loop per app (`start`)
//! runs each job once it is due, earliest first:
//!
//! - A mutation runs in a transaction of its own, which also marks the job done, so it runs once
//!   however the app stops. A rolled-back deletion due job retries on database contention.
//!   A workspace still awaiting its first purge also retries after the short retries run out.
//! - An action is marked running, then runs outside any transaction, on its own thread, at most
//!   twenty at once. One that a stop cut short may have done part of its work, so, as in Convex, it
//!   is marked failed and never run again.
//!
//! Finished jobs are kept for a week, then purged. Jobs are this device's own (`Table::is_local`).
//! The loop also runs, at start and every five minutes, the jobs today's `/api/jobs` runs on that
//! cron (`functions::PERIODIC`). A periodic action takes no place under the twenty: the loop runs
//! file housekeeping first, waits for the tick's pass of due jobs, then runs the remaining periodic
//! jobs one after another.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use anyhow::anyhow;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Scopes, Write};
use serde_json::{json, Value};

use crate::backup::changes::Sent;
use crate::functions::js::{js_number, js_slice};
use crate::functions::{self, fields, now_ms, str_of, Job};
use crate::rpc::{app_error, ActionCtx};
use crate::App;

/// How often the periodic jobs run: today's cron calls /api/jobs every five minutes. TS: vercel.json crons
const PERIODIC_EVERY: Duration = Duration::from_secs(5 * 60);
/// The most due jobs one pass runs before the loop looks at its periodic jobs again. TS: runtime.ts:1396
const PASS: usize = 20;
/// How long a finished job is kept. TS: runtime.ts:1287 JOB_RETENTION_MS
pub const JOB_RETENTION_MS: f64 = 7.0 * 24.0 * 60.0 * 60_000.0;
/// The most finished jobs one purge removes. TS: runtime.ts:1384
const PURGE_BATCH: usize = 500;
/// The most actions running at once. Today's engine runs a pass's jobs together, twenty at most.
/// TS: runtime.ts:1402
const MAX_RUNNING_ACTIONS: usize = PASS;
/// The most of a failure's message a job keeps. TS: runtime.ts:1329
const ERROR_MAX: usize = 500;
// TS: runtime.ts:1687 DELETION_RETRY_DELAYS
const DELETION_RETRY_DELAYS: [f64; 3] = [60_000.0, 120_000.0, 240_000.0];
const SETTLEMENT_DELAYS: [f64; 3] = [1_000.0, 2_000.0, 4_000.0];

struct MutationFailure {
    state: Value,
    retry_deletion: bool,
    next_try: Option<f64>,
    attempts: usize,
}

/// The app's scheduler: what wakes its loop, and how many actions it has running.
#[derive(Default)]
pub struct Scheduler {
    pub(crate) wake: tokio::sync::Notify,
    started: AtomicBool,
    running: AtomicUsize,
    unsettled: Mutex<HashMap<String, MutationFailure>>,
}

impl Scheduler {
    /// How many actions are running now (`App::finish_shutdown` waits for them).
    pub fn running(&self) -> usize {
        self.running.load(Ordering::SeqCst)
    }

    /// A write has committed. If it scheduled a job, the loop looks again, as the job may be due
    /// sooner than any it was waiting for.
    pub(crate) fn wrote(&self, writes: &Scopes) {
        if writes.scheduled() {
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
/// at once if that has passed. Returns the job's id. TS: runtime.ts:1262
pub fn run_at(w: &Write, at_ms: f64, path: &str, args: Value) -> AppResult<String> {
    if functions::job(path).is_none() {
        return Err(AppError::Internal(anyhow!("{path} is not a function the scheduler can run")));
    }
    // NaN or an infinity would be stored as null: never due, and never purged.
    if !at_ms.is_finite() {
        return Err(AppError::Internal(anyhow!("{path} cannot be run at {at_ms}")));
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
/// pending job then never runs. TS: runtime.ts:1522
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

/// A job's new state. A finished one also gets the time it finished. TS: runtime.ts:1290 setJob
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

fn is_write_contention(e: &AppError) -> bool {
    use krnl_store::rusqlite::{Error, ErrorCode};
    matches!(e, AppError::Internal(inner) if inner.chain().any(|cause| matches!(
        cause.downcast_ref::<Error>(),
        Some(Error::SqliteFailure(error, _)) if matches!(error.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )))
}

fn state_of(job: &krnl_store::Doc) -> &str {
    job.get("state").and_then(|s| s.get("kind")).and_then(Value::as_str).unwrap_or_default()
}

/// Tell open windows what a job wrote, and the loop if it scheduled more.
pub(crate) fn announce(app: &App, writes: &Scopes) {
    app.scheduler.wrote(writes);
    if writes.is_empty() {
        return;
    }
    match app.store.read(|r| app.topics.deps(r, writes, None)) {
        Ok(topics) => app.hub.changed(&topics),
        Err(e) => tracing::error!("[jobs] announcing a job's writes: {e:#}"),
    }
}

/// Start the app's loop, and its backup job when one is installed (`App::install_backups`). Only the
/// first call starts them. Both stop when the app shuts down.
pub fn start(app: &Arc<App>) {
    if app.scheduler.started.swap(true, Ordering::SeqCst) {
        return;
    }
    app.shutdown.track(tokio::spawn(run(app.clone())));
    start_backups(app);
    start_changes(app);
}

/// Each tick checks for database changes. When a copy is due, it uploads a verified encrypted backup
/// and keeps the newest `retain` verified copies.
/// A backup that fails is tried again on the next tick; the job never writes to the database.
fn start_backups(app: &Arc<App>) {
    let Some(config) = app.backups.get().cloned() else { return };
    let app2 = app.clone();
    let task = tokio::spawn(async move {
        let app = app2;
        let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + config.interval, config.interval);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = ticks.tick() => {}
                _ = app.shutdown.signaled() => break,
            }
            if app.shutdown.is_set() {
                break;
            }
            let (worker, config) = (app.clone(), config.clone());
            match tokio::task::spawn_blocking(move || {
                let _work = worker.shutdown.blocking_work();
                giving_way(|| scheduled_backups(&worker).tick(&worker, &config, std::time::Instant::now()))
            })
            .await
            {
                Ok(Ok(Some(made))) => tracing::info!("[backup] {made:?}"),
                Ok(Ok(None)) => tracing::debug!("[backup] the last copy is enough"),
                Ok(Err(e)) => tracing::error!("[backup] the backup failed; trying again next time: {e:#}"),
                Err(e) => tracing::error!("[backup] the backup stopped: {e}"),
            }
        }
        tracing::info!("[backup] the backup job stopped");
    });
    app.shutdown.track(task);
}

/// Run `work` on a thread of its own that gives way to what people wait for. A small machine has one processor, and a
/// whole backup keeps it busy for a minute or two. While nobody asks for anything it is as quick as before. The threads
/// it starts give way as well. Only Linux, which hosted cores run on, can say this of one thread.
fn giving_way<T: Send>(work: impl FnOnce() -> T + Send) -> T {
    std::thread::scope(|scope| {
        let thread = scope.spawn(|| {
            // Not further back than this: for a moment it holds the lock that writes take, and has to get on then.
            #[cfg(target_os = "linux")]
            // SAFETY: it says something about the calling thread alone. Were it refused, nothing would change.
            unsafe {
                nix::libc::setpriority(nix::libc::PRIO_PROCESS as _, 0, 10);
            }
            work()
        });
        thread.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

/// A start is busy enough without a whole backup. Nothing is lost by waiting: the disk has everything.
const SETTLE: std::time::Duration = std::time::Duration::from_secs(120);
/// The least time between two whole backups made because changes alone were not enough.
const WHOLE_AGAIN: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Between whole backups, send what changed (backup/changes.rs), so that a lost disk takes less than a minute of
/// work with it. The first one after a start needs a whole backup to go on top of, and asks for it.
fn start_changes(app: &Arc<App>) {
    let Some(config) = app.backups.get().cloned() else { return };
    let Some(every) = config.changes else { return };
    // The time to be late from, for whoever watches: nothing can have been sent before this start.
    app.changes_sent_at.store((app.now_ms() / 1000.0) as i64, Ordering::Relaxed);
    let app2 = app.clone();
    let task = tokio::spawn(async move {
        let app = app2;
        let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut whole_from = tokio::time::Instant::now() + SETTLE;
        loop {
            tokio::select! {
                _ = ticks.tick() => {}
                _ = app.shutdown.signaled() => break,
            }
            if app.shutdown.is_set() {
                break;
            }
            // A fenced core writes nothing, and whoever fenced it takes its own verified backup.
            if app.read_only() {
                continue;
            }
            let may_copy = tokio::time::Instant::now() >= whole_from;
            let (worker, config) = (app.clone(), config.clone());
            match tokio::task::spawn_blocking(move || {
                let _work = worker.shutdown.blocking_work();
                giving_way(|| send_changes(&worker, &config, may_copy))
            })
            .await
            {
                Ok(Ok(Sent::Whole(_))) if may_copy => whole_from = tokio::time::Instant::now() + WHOLE_AGAIN,
                Ok(Ok(Sent::Pages { number, pages, bytes })) => {
                    tracing::debug!("[backup] sent changes {number}: {pages} pages in {bytes} bytes");
                }
                Ok(Ok(_)) => {}
                Ok(Err(e)) => {
                    if may_copy {
                        whole_from = tokio::time::Instant::now() + WHOLE_AGAIN;
                    }
                    tracing::error!("[backup] the changes were not sent; trying again next time: {e:#}");
                }
                Err(e) => tracing::error!("[backup] sending changes stopped: {e}"),
            }
        }
    });
    app.shutdown.track(task);
}

/// One turn of `start_changes`. `may_copy` allows the whole backup that changes have to go on top of.
pub(crate) fn send_changes(app: &App, config: &crate::backup::BackupConfig, may_copy: bool) -> anyhow::Result<Sent> {
    let at = (app.now_ms() / 1000.0) as i64;
    let sent = app.changes().send(app, config)?;
    match sent {
        Sent::Whole(why) => {
            if may_copy {
                tracing::info!("[backup] a whole backup before any changes: {why}");
                if let Some(made) = scheduled_backups(app).tick(app, config, std::time::Instant::now())? {
                    tracing::info!("[backup] {made:?}");
                }
            }
        }
        Sent::Nothing | Sent::Pages { .. } => app.changes_sent_at.store(at, Ordering::Relaxed),
    }
    Ok(sent)
}

/// The state of the last copy. One left by a panic is started again.
pub(crate) fn scheduled_backups(app: &App) -> std::sync::MutexGuard<'_, crate::backup::ScheduledBackups> {
    app.scheduled_backups.lock().unwrap_or_else(|poisoned| {
        app.scheduled_backups.clear_poison();
        let mut state = poisoned.into_inner();
        *state = Default::default();
        state
    })
}

/// Run the loop's work on a blocking thread, counted while it runs (shutdown.rs `blocking_work`), so a
/// shutdown waits for it even when the task awaiting it is aborted.
async fn blocking<T: Send + 'static>(app: &Arc<App>, f: impl FnOnce(&Arc<App>) -> T + Send + 'static) -> Option<T> {
    let app = app.clone();
    match tokio::task::spawn_blocking(move || {
        let _work = app.shutdown.blocking_work();
        f(&app)
    })
    .await
    {
        Ok(v) => Some(v),
        Err(e) => {
            tracing::error!("[jobs] the scheduler's work stopped: {e}");
            None
        }
    }
}

async fn run(app: Arc<App>) {
    // Interrupted jobs are recovered once the workspace takes writes: a core that comes back fenced
    // (hosted.rs) recovers them only after the fence comes down.
    let mut recovered = false;
    let mut periodic = tokio::time::Instant::now();
    loop {
        if app.shutdown.is_set() {
            tracing::info!("[jobs] the scheduler stopped");
            return;
        }
        // A fenced workspace takes no writes (hosted.rs): its jobs wait until the fence comes down.
        if app.read_only() {
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                _ = app.scheduler.wake.notified() => {}
                _ = app.shutdown.signaled() => {}
            }
            continue;
        }
        if !recovered {
            // Tried again until the interrupted jobs can be read: left marked running, they are
            // never purged and still count as live import workers. One job that cannot be settled
            // is logged and left for the next start (`recover`), so it holds back no other job.
            match blocking(&app, |app| recover(app)).await {
                Some(Ok(_)) => recovered = true,
                failed => {
                    match failed {
                        Some(Err(e)) => tracing::error!("[jobs] recovering interrupted jobs failed: {e:#}"),
                        _ => tracing::error!("[jobs] recovering interrupted jobs panicked"),
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                        _ = app.shutdown.signaled() => {}
                    }
                }
            }
            continue;
        }
        if tokio::time::Instant::now() >= periodic {
            blocking(&app, run_periodic).await;
            periodic = tokio::time::Instant::now() + PERIODIC_EVERY;
            continue;
        }
        let next = match blocking(&app, |app| run_due(app, now_ms())).await {
            Some(Ok(pass)) => pass.next,
            Some(Err(e)) => {
                tracing::error!("[jobs] running due jobs failed: {e:#}");
                Some(now_ms() + 1000.0)
            }
            None => Some(now_ms() + 1000.0),
        };
        tokio::select! {
            _ = until_due(next, periodic, now_ms) => {}
            _ = app.scheduler.wake.notified() => {}
            _ = app.shutdown.signaled() => {}
        }
    }
}

/// How often a wait for a job looks at the wall clock.
const LOOK_AGAIN: Duration = Duration::from_secs(5);

/// Wait for the next job's time, or for the periodic jobs. A timer alone would be hours late on KRNL Cloud:
/// it stands still while the machine sleeps, and the wall clock may be put right only after it wakes.
async fn until_due(job: Option<f64>, periodic: tokio::time::Instant, now: impl Fn() -> f64) {
    tokio::task::yield_now().await;
    loop {
        let mut wait = periodic.saturating_duration_since(tokio::time::Instant::now());
        if let Some(at) = job {
            wait = wait.min(Duration::from_millis((at - now()).max(0.0) as u64)).min(LOOK_AGAIN);
        }
        if wait.is_zero() {
            return;
        }
        tokio::time::sleep(wait).await;
    }
}

/// One pass over the due jobs: what it started, and when the next pending job is due.
pub(crate) struct Pass {
    pub next: Option<f64>,
    /// The actions it started, each on its own thread.
    pub actions: Vec<JoinHandle<()>>,
}

/// Run up to `PASS` jobs that are due at `now`, earliest first. TS: runtime.ts:1396 runDueJobs
pub(crate) fn run_due(app: &Arc<App>, now: f64) -> anyhow::Result<Pass> {
    retry_settlements(app, now);
    let (unsettled, _) = unsettled_jobs(app)?;
    let due: Vec<String> = app.store.read(|r| {
        let mut stmt = r.conn().prepare_cached(
            "select id from _scheduled_functions where doc ->> '$.state.kind' = 'pending'
               and doc ->> '$.scheduledTime' <= ?1 and id not in (select value from json_each(?3))
               order by doc ->> '$.scheduledTime', created limit ?2",
        )?;
        let ids = stmt.query_map(krnl_store::rusqlite::params![now, PASS as i64, unsettled], |r| r.get(0))?;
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
        let behind = due_mutations(app, now, PASS - ran, &unsettled_jobs(app)?.0)?;
        more_due = behind.len() == PASS - ran;
        for id in &behind {
            run_job(app, id);
        }
    }
    // An action that found every place taken is due already, and waits for one to end, which wakes
    // the loop. So, then, the loop's next time is only the next job due later.
    let (unsettled, settlement_due) = unsettled_jobs(app)?;
    let next = app.store.read(|r| {
        Ok(r.conn().query_row(
            "select min(doc ->> '$.scheduledTime') from _scheduled_functions where doc ->> '$.state.kind' = 'pending'
               and (?1 = 0 or doc ->> '$.scheduledTime' > ?2) and id not in (select value from json_each(?3))",
            krnl_store::rusqlite::params![busy, now, unsettled],
            |r| r.get::<_, Option<f64>>(0),
        )?)
    })?;
    let next = next.into_iter().chain(settlement_due).min_by(f64::total_cmp);
    Ok(Pass { next: if more_due { Some(now) } else { next }, actions })
}

/// The earliest `n` pending mutation jobs due at `now`.
fn due_mutations(app: &App, now: f64, n: usize, unsettled: &str) -> anyhow::Result<Vec<String>> {
    let paths = serde_json::to_string(&functions::mutation_jobs().collect::<Vec<_>>())?;
    app.store.read(|r| {
        let mut stmt = r.conn().prepare_cached(
            "select id from _scheduled_functions where doc ->> '$.state.kind' = 'pending'
               and doc ->> '$.scheduledTime' <= ?1 and doc ->> '$.name' in (select value from json_each(?2))
               and id not in (select value from json_each(?4))
               order by doc ->> '$.scheduledTime', created limit ?3",
        )?;
        let ids = stmt.query_map(krnl_store::rusqlite::params![now, paths, n as i64, unsettled], |r| r.get(0))?;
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

/// Run one pending job. An action runs on its own thread, which is returned. TS: runtime.ts:1301 runJob
fn run_job(app: &Arc<App>, id: &str) -> Ran {
    if app.scheduler.unsettled.lock().unwrap_or_else(|e| e.into_inner()).contains_key(id) {
        return Ran::Done;
    }
    let job = match app.store.read(|r| r.get(Table::ScheduledFunctions, id)) {
        Ok(Some(job)) if state_of(&job) == "pending" => job,
        Ok(_) => return Ran::Done,
        Err(e) => {
            tracing::error!("[jobs] reading job {id}: {e:#}");
            return Ran::Done;
        }
    };
    let name = str_of(&job, "name").to_owned();
    let mut args = job.get("args").and_then(|a| a.get(0)).cloned().unwrap_or(json!({}));
    if matches!(name.as_str(), "databaseImports:work" | "deletions:step") {
        if let Some(args) = args.as_object_mut() {
            args.insert("scheduledId".into(), json!(id));
        }
    }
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

/// A write the scheduler makes, with leave from the shutdown (shutdown.rs `try_write_permit`), held
/// until it commits: refused once the core has closed its writes, so none commits after the final
/// checkpoint has begun. A job refused so stays as it was (pending, or running and so failed by the
/// next start's `recover`).
fn write<T>(app: &App, f: impl FnOnce() -> anyhow::Result<T>) -> anyhow::Result<T> {
    let Some(_permit) = app.shutdown.try_write_permit() else {
        return Err(anyhow!("the core is stopping: the scheduler writes nothing more"));
    };
    f()
}

/// `f`, with a panic turned into an error that says `what`. The store rolls back a write that
/// panicked (krnl-store `write_tracked`), so nothing of it is kept.
fn unpanicked<T>(what: &'static str, f: impl FnOnce() -> anyhow::Result<T>) -> anyhow::Result<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)).unwrap_or_else(|_| Err(anyhow!(what)))
}

/// A mutation and the mark that it ran, in one transaction: a job never commits twice. One that
/// panics is failed, as an action is: left pending, it would run again on every pass and hold back
/// each job due after it.
fn run_mutation(app: &App, id: &str, name: &str, f: functions::Internal, args: Value) {
    if app.shutdown.writes_closed() {
        return;
    }
    let ran = unpanicked("the mutation panicked", || {
        write(app, || {
            app.store.write_tracked(|w| {
                let Some(job) = w.get(Table::ScheduledFunctions, id)? else { return Ok(false) };
                if state_of(&job) != "pending" {
                    return Ok(false);
                }
                f(app, w, args).map_err(anyhow::Error::from)?;
                set_state(w, id, json!({ "kind": "success" }))?;
                Ok(true)
            })
        })
    });
    match ran {
        Ok((_, writes)) => announce(app, &writes),
        Err(e) => settle_mutation_failure(app, id, name, app_error(e)),
    }
}

// TS: runtime.ts retryDeletionJob. Retry the same due deletion after a rolled-back write hit contention.
fn settle_mutation_failure(app: &App, id: &str, name: &str, error: AppError) {
    tracing::error!("Scheduled function {name} failed: {error:#}");
    let state = MutationFailure {
        retry_deletion: matches!(name, "workspaceDeletion:due" | "accountDeletion:due") && is_write_contention(&error),
        state: failed(&error),
        next_try: Some(now_ms() + SETTLEMENT_DELAYS[0]),
        attempts: 0,
    };
    if let Err(error) = write_mutation_failure(app, id, &state) {
        tracing::error!("[jobs] settling failed job {id}: {error:#}");
        app.scheduler.unsettled.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_owned(), state);
    }
}

fn write_mutation_failure(app: &App, id: &str, failure: &MutationFailure) -> anyhow::Result<()> {
    let (_, writes) = write(app, || {
        app.store.write_tracked(|w| {
            let Some(job) = w.get(Table::ScheduledFunctions, id)? else { return Ok(()) };
            if state_of(&job) != "pending" {
                return Ok(());
            }
            let retries = job.get("deletionRetries").and_then(Value::as_u64).unwrap_or(0);
            let delay = if failure.retry_deletion { DELETION_RETRY_DELAYS.get(retries as usize) } else { None };
            if let Some(delay) = delay {
                w.patch(
                    Table::ScheduledFunctions,
                    id,
                    fields(json!({ "scheduledTime": now_ms() + delay, "deletionRetries": retries + 1 })),
                )?;
                return Ok(());
            }
            // The first purge rolled back its log too, so the deletion sweep cannot resume it.
            // Keep trying at the sweep interval while this is still the workspace's own request.
            if str_of(&job, "name") == "workspaceDeletion:due" {
                if let Some(ws) = job.get("args").and_then(|args| args[0]["workspaceId"].as_str()) {
                    let workspace = w.get(Table::Workspaces, ws)?;
                    if workspace.as_ref().and_then(|row| row.get("deletion")).and_then(|d| d["job"].as_str())
                        == Some(id)
                    {
                        w.patch(
                            Table::ScheduledFunctions,
                            id,
                            fields(json!({
                                "scheduledTime": now_ms() + PERIODIC_EVERY.as_millis() as f64
                            })),
                        )?;
                        return Ok(());
                    }
                }
            }
            set_state(w, id, failure.state.clone())
        })
    })?;
    announce(app, &writes);
    Ok(())
}

/// Retry only the settlement when SQLite could not record the outcome. After the budget is spent,
/// keep that job out of the current process's due scans. Its mutation rolled back, so a restart is safe.
fn retry_settlements(app: &App, now: f64) {
    app.scheduler.unsettled.lock().unwrap_or_else(|e| e.into_inner()).retain(|id, failure| {
        if !failure.next_try.is_some_and(|at| at <= now) {
            return true;
        }
        match write_mutation_failure(app, id, failure) {
            Ok(()) => false,
            Err(error) => {
                tracing::error!("[jobs] retrying settlement for job {id}: {error:#}");
                failure.attempts += 1;
                failure.next_try = SETTLEMENT_DELAYS.get(failure.attempts).map(|delay| now + delay);
                true
            }
        }
    });
}

fn unsettled_jobs(app: &App) -> anyhow::Result<(String, Option<f64>)> {
    let pending = app.scheduler.unsettled.lock().unwrap_or_else(|e| e.into_inner());
    let ids = serde_json::to_string(&pending.keys().collect::<Vec<_>>())?;
    let next = pending.values().filter_map(|f| f.next_try).min_by(f64::total_cmp);
    Ok((ids, next))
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
    let claimed = write(app, || {
        app.store.write(|w| {
            let Some(job) = w.get(Table::ScheduledFunctions, id)? else { return Ok(false) };
            if state_of(&job) != "pending" {
                return Ok(false);
            }
            set_state(w, id, json!({ "kind": "inProgress" }))?;
            Ok(true)
        })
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

/// Mark a job done or failed, if it is still `was`. TS: runtime.ts:1326
fn finish(app: &App, id: &str, name: &str, result: AppResult<()>, was: &str) {
    let state = match &result {
        Ok(()) => json!({ "kind": "success" }),
        Err(e) => {
            tracing::error!("Scheduled function {name} failed: {e:#}");
            failed(e)
        }
    };
    let marked = write(app, || {
        app.store.write(|w| match w.get(Table::ScheduledFunctions, id)? {
            Some(job) if state_of(&job) == was => set_state(w, id, state),
            _ => Ok(()),
        })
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
/// interrupted here. Each job is settled in a write of its own, so one whose import cannot be
/// stopped cleanly (its stop refused) is still marked failed and never holds back the others; a
/// job a write already settled is left as it is. TS: runtime.ts:1340 recoverJobs
fn recover(app: &App) -> anyhow::Result<usize> {
    let running: Vec<String> = write(app, || {
        app.store.write(|w| {
            let mut stmt = w
                .conn()
                .prepare_cached("select id from _scheduled_functions where doc ->> '$.state.kind' = 'inProgress'")?;
            let ids = stmt.query_map([], |r| r.get(0))?;
            Ok(ids.collect::<krnl_store::rusqlite::Result<_>>()?)
        })
    })?;
    let mut settled = 0;
    for id in &running {
        // A panic is an error here too: the store rolls the write back, and the next try goes on.
        let attempt = |stop| {
            unpanicked("recovering an interrupted job panicked", || {
                write(app, || app.store.write(|w| recover_one(app, w, id, stop)))
            })
        };
        let done = match attempt(true) {
            Ok(done) => done,
            Err(e) => {
                tracing::error!("[jobs] stopping the work of interrupted job {id} failed: {e:#}");
                // A job that cannot even be marked failed is left as it is, until the next start: it
                // must not hold back the scheduler, whose loop waits for recovery to succeed.
                attempt(false).unwrap_or_else(|e| {
                    tracing::error!("[jobs] interrupted job {id} could not be marked failed: {e:#}");
                    false
                })
            }
        };
        settled += usize::from(done);
    }
    Ok(settled)
}

/// Mark one interrupted job failed, and with `stop`, stop the import it was working on. False when
/// it is no longer marked running.
fn recover_one(app: &App, w: &Write, id: &str, stop: bool) -> anyhow::Result<bool> {
    let Some(job) = w.get(Table::ScheduledFunctions, id)? else { return Ok(false) };
    if state_of(&job) != "inProgress" {
        return Ok(false);
    }
    tracing::warn!("[jobs] {} was interrupted; marked failed", str_of(&job, "name"));
    set_state(w, id, json!({ "kind": "failed", "error": "Interrupted: the job stopped before it finished." }))?;
    let import_id = job.get("args").and_then(|args| args.pointer("/0/importId")).and_then(Value::as_str);
    if let (true, "databaseImports:work", Some(import_id)) = (stop, str_of(&job, "name"), import_id) {
        let Some(Job::Mutation(stop)) = functions::job("databaseImports:stop") else {
            return Err(anyhow!("databaseImports:stop is not registered"));
        };
        stop(
            app,
            w,
            json!({"importId": import_id, "scheduledId": id, "message": "The import stopped before it finished."}),
        )?;
    }
    Ok(true)
}

// TS: hub/server/engine/runtime.ts:1721 (hasLaterImportWorker)
pub(crate) fn has_later_import_worker(w: &Write, import_id: &str, predecessor: &str) -> anyhow::Result<bool> {
    Ok(w.conn()
        .prepare_cached(
            "select exists(select 1 from _scheduled_functions next join _scheduled_functions old on old.id = ?2
           where next.doc->>'$.name' = 'databaseImports:work' and next.doc->>'$.args[0].importId' = ?1
             and next.doc->>'$.state.kind' in ('pending','inProgress')
             and (next.created, next.id) > (old.created, old.id))",
        )?
        .query_row([import_id, predecessor], |r| r.get(0))?)
}

/// Remove finished jobs older than a week, a batch at a time. TS: runtime.ts:1384 purgeJobs
pub(crate) fn purge(app: &App, now: f64) -> anyhow::Result<usize> {
    write(app, || {
        app.store.write(|w| {
            let old: Vec<String> = {
                let mut stmt = w.conn().prepare_cached(
                "select id from _scheduled_functions where doc ->> '$.state.kind' in ('success', 'failed', 'canceled')
                   and coalesce(doc ->> '$.completedTime', doc ->> '$.scheduledTime') < ?1 limit ?2",
            )?;
                let ids = stmt
                    .query_map(krnl_store::rusqlite::params![now - JOB_RETENTION_MS, PURGE_BATCH as i64], |r| {
                        r.get(0)
                    })?;
                ids.collect::<krnl_store::rusqlite::Result<_>>()?
            };
            for id in &old {
                w.delete(Table::ScheduledFunctions, id)?;
            }
            Ok(old.len())
        })
    })
}

/// The periodic jobs, then the memory that they and everyone since the last time have freed.
pub(crate) fn run_periodic(app: &Arc<App>) {
    periodic_jobs(app);
    crate::give_back_memory();
}

/// What today's /api/jobs runs: file housekeeping, a due-job pass and purge, then
/// each periodic job, one failing never holding back the next. TS: hub/server/handler.ts:415
fn periodic_jobs(app: &Arc<App>) {
    // Upload housekeeping never holds back the scheduled functions. TS: hub/server/handler.ts:419
    if let Err(e) = write(app, || app.store.write(crate::attachments::cleanup_expired_uploads)) {
        tracing::error!("[jobs] upload cleanup failed: {e:#}");
    }
    // TS: hub/server/handler.ts:421. The file sweep is first in PERIODIC and runs before due jobs.
    let (before_due, after_due) = functions::PERIODIC.split_at(1);
    run_periodic_jobs(app, before_due);
    // TS: hub/server/handler.ts:422 and hub/server/engine/runtime.ts:1396-1404. The release sweep
    // must see the results of this pass, including any waiting rows settled by a forward action.
    let pass = match run_due(app, now_ms()) {
        Ok(pass) => pass,
        Err(e) => {
            tracing::error!("[jobs] running due jobs failed: {e:#}");
            return;
        }
    };
    for action in pass.actions {
        if action.join().is_err() {
            tracing::error!("[jobs] a scheduled action thread panicked");
        }
    }
    if let Err(e) = purge(app, now_ms()) {
        tracing::error!("[jobs] purging finished jobs failed: {e:#}");
    }
    run_periodic_jobs(app, &["deletions:sweep"]);
    run_periodic_jobs(app, after_due);
}

fn run_periodic_jobs(app: &Arc<App>, paths: &[&str]) {
    for path in paths {
        // A job that panics is reported like one that fails, and the next still runs.
        let ran = match functions::job(path) {
            Some(Job::Mutation(f)) => unpanicked("the job panicked", || {
                write(app, || app.store.write_tracked(|w| f(app, w, json!({})).map_err(anyhow::Error::from)))
            })
            .map(|(_, writes)| announce(app, &writes))
            .map_err(app_error),
            Some(Job::Action(f)) => unpanicked("the job panicked", || Ok(f(&ActionCtx::new(app, None), json!({}))?))
                .map(|_| ())
                .map_err(app_error),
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
