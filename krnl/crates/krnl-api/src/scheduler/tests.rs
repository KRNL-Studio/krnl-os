//! The scheduler's rules, from today's engine (hub/server/engine/runtime.ts:1249-1380), with jobs of
//! the tests' own. Each test's jobs leave a `users` row named by the test's key when they run, so a
//! test can count runs in the store itself.

use krnl_store::test_support::{test_dir, TempDir};
use std::sync::{Arc, Mutex};

use krnl_core::{AppError, AppResult, Clock, Table};
use krnl_store::sign_in::{self, Via};
use krnl_store::{Doc, Op, Store, Write};
use serde_json::{json, Value};

use super::{
    cancel, purge, recover, run_after, run_at, run_due, run_periodic, run_periodic_jobs, start, until_due,
    JOB_RETENTION_MS,
};
use crate::functions::{fields, now_ms, str_of, Functions, Job, Jobs, Run};
use crate::rpc::{ActionCtx, Ctx, Identity};
use crate::App;

/// The keys the tests' actions ran with, once per run.
static ACTED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn key(args: &Value) -> String {
    args["key"].as_str().unwrap_or_default().to_owned()
}

fn leave_a_row(w: &Write, key: &str) -> AppResult<()> {
    let token = format!("job|{key}");
    let user = w.insert(Table::Users, fields(json!({ "name": key, "tokenIdentifier": token })))?;
    sign_in::bind(w, &token, &user, Via::Ensure)?;
    Ok(())
}

fn count(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    leave_a_row(w, &key(&args))?;
    Ok(Value::Null)
}

fn fail(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    leave_a_row(w, &key(&args))?;
    Err(AppError::app("conflict", "x".repeat(600)))
}

static FAILURES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn counted_failure(_: &App, _: &Write, _: Value) -> AppResult<Value> {
    FAILURES.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Err(AppError::app("conflict", "the mutation rolled back"))
}

fn act(ctx: &ActionCtx, args: Value) -> AppResult<Value> {
    ACTED.lock().unwrap().push(key(&args));
    ctx.write(|w| leave_a_row(w, &key(&args)))?;
    Ok(Value::Null)
}

/// Whether the actions of `waiting` may end.
static RELEASED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// An action that runs until the test lets it end.
fn wait(ctx: &ActionCtx, args: Value) -> AppResult<Value> {
    while !RELEASED.load(std::sync::atomic::Ordering::SeqCst) {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    ctx.write(|w| leave_a_row(w, &key(&args)))?;
    Ok(Value::Null)
}

/// Whether the actions of `hold` may end: `wait`'s, for one test of its own.
static LET_GO: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn hold(ctx: &ActionCtx, args: Value) -> AppResult<Value> {
    while !LET_GO.load(std::sync::atomic::Ordering::SeqCst) {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    ctx.write(|w| leave_a_row(w, &key(&args)))?;
    Ok(Value::Null)
}

fn panic(_: &ActionCtx, _: Value) -> AppResult<Value> {
    panic!("an action that panics");
}

/// A mutation that writes, then panics.
fn panic_mutation(_: &App, w: &Write, args: Value) -> AppResult<Value> {
    leave_a_row(w, &key(&args))?;
    panic!("a mutation that panics");
}

pub(super) const JOBS: Jobs = &[
    ("schedulerTest:act", Job::Action(act)),
    ("schedulerTest:count", Job::Mutation(count)),
    ("schedulerTest:countedFailure", Job::Mutation(counted_failure)),
    ("schedulerTest:fail", Job::Mutation(fail)),
    ("schedulerTest:hold", Job::Action(hold)),
    ("schedulerTest:panic", Job::Action(panic)),
    ("schedulerTest:panicMutation", Job::Mutation(panic_mutation)),
    ("schedulerTest:wait", Job::Action(wait)),
];

fn later(_: &Ctx, w: &Write, args: Value) -> AppResult<Value> {
    let delay = args["delay"].as_f64().unwrap_or(0.0);
    Ok(json!(run_after(w, delay, "schedulerTest:count", json!({ "key": key(&args) }))?))
}

fn later_then_fail(_: &Ctx, w: &Write, args: Value) -> AppResult<Value> {
    run_after(w, 0.0, "schedulerTest:count", json!({ "key": key(&args) }))?;
    Err(AppError::app("conflict", "changed my mind"))
}

/// An action that writes as its caller and answers with who that was.
fn echo(ctx: &ActionCtx, args: Value) -> AppResult<Value> {
    ctx.mutation(|ctx, w| {
        leave_a_row(w, &key(&args))?;
        Ok(json!(ctx.identity.token_identifier))
    })
}

pub(super) const FUNCTIONS: Functions = &[
    ("schedulerTest:echo", Run::Action(echo)),
    ("schedulerTest:later", Run::Mutation(later)),
    ("schedulerTest:laterThenFail", Run::Mutation(later_then_fail)),
];

fn app(name: &str) -> (TempDir, Arc<App>) {
    let dir = test_dir(&format!("krnl-jobs-{name}-"));
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[7u8; 32]).unwrap();
    let me = Identity { token_identifier: "local|me".into(), name: "Me".into(), email: "me@example.com".into() };
    (dir, Arc::new(App::new(store, me, None)))
}

fn schedule(app: &App, at: f64, path: &str, key: &str) -> String {
    app.store.write(|w| Ok(run_at(w, at, path, json!({ "key": key }))?)).unwrap()
}

fn job(app: &App, id: &str) -> Doc {
    app.store.read(|r| r.get(Table::ScheduledFunctions, id)).unwrap().expect("the job is there")
}

fn kind(job: &Doc) -> &str {
    job["state"]["kind"].as_str().unwrap()
}

fn runs(app: &App, key: &str) -> u64 {
    app.store.read(|r| r.count(Table::Users, &[("name", json!(key))])).unwrap()
}

fn jobs(app: &App) -> i64 {
    app.store.read(|r| Ok(r.conn().query_row("select count(*) from _scheduled_functions", [], |r| r.get(0))?)).unwrap()
}

fn due(app: &Arc<App>, at: f64) {
    for action in run_due(app, at).unwrap().actions {
        action.join().unwrap();
    }
}

fn set(app: &App, id: &str, patch: Value) {
    app.store.write(|w| w.patch(Table::ScheduledFunctions, id, fields(patch))).unwrap();
}

#[test]
fn an_unsettled_mutation_only_retries_writing_the_outcome() {
    let (_app_dir, app) = app("unsettled");
    let at = now_ms();
    let id = schedule(&app, at - 1000.0, "schedulerTest:countedFailure", "unsettled");
    app.store
        .write(|w| {
            w.conn().execute_batch(
                "create trigger reject_settlement before update on _scheduled_functions
            begin select raise(abort, 'cannot settle'); end;",
            )?;
            Ok(())
        })
        .unwrap();
    due(&app, at);
    assert_eq!(kind(&job(&app, &id)), "pending");
    due(&app, at + 2_000.0);
    assert_eq!(FAILURES.load(std::sync::atomic::Ordering::SeqCst), 1);
    app.store.write(|w| Ok(w.conn().execute_batch("drop trigger reject_settlement")?)).unwrap();
    due(&app, at + 5_000.0);
    assert_eq!(kind(&job(&app, &id)), "failed");
    assert_eq!(FAILURES.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[test]
fn a_job_runs_once_when_it_is_due_and_not_before() {
    let (_app_dir, app) = app("once");
    let id = schedule(&app, now_ms() + 60_000.0, "schedulerTest:count", "once");
    let stored = job(&app, &id);
    assert_eq!(str_of(&stored, "name"), "schedulerTest:count");
    assert_eq!(stored["args"], json!([{ "key": "once" }]));
    assert_eq!(kind(&stored), "pending");

    let pass = run_due(&app, now_ms()).unwrap();
    assert_eq!(runs(&app, "once"), 0);
    assert_eq!(pass.next, stored["scheduledTime"].as_f64());

    due(&app, now_ms() + 61_000.0);
    assert_eq!(runs(&app, "once"), 1);
    let done = job(&app, &id);
    assert_eq!(kind(&done), "success");
    assert!(done["completedTime"].as_f64().is_some());

    due(&app, now_ms() + 120_000.0);
    assert_eq!(runs(&app, "once"), 1);
    assert_eq!(run_due(&app, now_ms()).unwrap().next, None);
}

#[test]
fn jobs_run_earliest_first_and_a_pass_runs_at_most_twenty() {
    let (_app_dir, app) = app("order");
    let now = now_ms();
    let late = schedule(&app, now - 1_000.0, "schedulerTest:count", "late");
    let early = schedule(&app, now - 5_000.0, "schedulerTest:count", "early");
    for i in 0..19 {
        schedule(&app, now - 2_000.0, "schedulerTest:count", &format!("middle-{i}"));
    }
    let pass = run_due(&app, now).unwrap();
    assert_eq!(kind(&job(&app, &early)), "success");
    assert_eq!(kind(&job(&app, &late)), "pending", "the twenty-first job waits for the next pass");
    assert_eq!(pass.next, Some(now - 1_000.0));
    due(&app, now);
    assert_eq!(kind(&job(&app, &late)), "success");
}

#[test]
fn a_job_scheduled_by_a_write_that_fails_is_never_stored() {
    let (_app_dir, app) = app("rolled-back");
    let body =
        json!({ "calls": [{ "kind": "mutation", "path": "schedulerTest:laterThenFail", "args": { "key": "never" } }] });
    let answer = tokio::runtime::Runtime::new().unwrap().block_on(crate::rpc::handle_as(
        app.clone(),
        app.identity.clone(),
        body,
    ));
    assert_eq!(answer["results"][0]["errorData"]["message"], "changed my mind", "{answer}");
    assert_eq!(jobs(&app), 0);
    due(&app, now_ms() + 1_000.0);
    assert_eq!(runs(&app, "never"), 0);
}

#[test]
fn a_failing_job_is_marked_failed_with_its_message_and_leaves_nothing_behind() {
    let (_app_dir, app) = app("fails");
    let id = schedule(&app, now_ms(), "schedulerTest:fail", "fails");
    due(&app, now_ms() + 1.0);
    let failed = job(&app, &id);
    assert_eq!(kind(&failed), "failed");
    assert_eq!(failed["state"]["error"], json!("x".repeat(500)));
    assert!(failed["completedTime"].as_f64().is_some());
    assert_eq!(runs(&app, "fails"), 0, "its writes rolled back");
}

#[test]
fn a_canceled_job_never_runs() {
    let (_app_dir, app) = app("cancel");
    let id = schedule(&app, now_ms(), "schedulerTest:count", "canceled");
    app.store.write(|w| Ok(cancel(w, &id)?)).unwrap();
    // An id that names no job, or another table's row, changes nothing.
    app.store.write(|w| Ok(cancel(w, "not a job")?)).unwrap();
    due(&app, now_ms() + 1_000.0);
    assert_eq!(runs(&app, "canceled"), 0);
    let canceled = job(&app, &id);
    assert_eq!(kind(&canceled), "canceled");
    assert!(canceled["completedTime"].as_f64().is_some());
}

#[test]
fn an_action_runs_outside_a_transaction_and_one_a_stop_cut_short_is_failed_not_run_again() {
    let (_app_dir, app) = app("actions");
    let id = schedule(&app, now_ms(), "schedulerTest:act", "acted");
    due(&app, now_ms() + 1.0);
    assert_eq!(kind(&job(&app, &id)), "success");
    assert_eq!(runs(&app, "acted"), 1);
    assert_eq!(ACTED.lock().unwrap().iter().filter(|k| *k == "acted").count(), 1);

    // The app stopped while this one ran: it is still marked running when the app starts again.
    let cut = schedule(&app, now_ms(), "schedulerTest:act", "cut short");
    set(&app, &cut, json!({ "state": { "kind": "inProgress" } }));
    assert_eq!(recover(&app).unwrap(), 1);
    let settled = job(&app, &cut);
    assert_eq!(
        settled["state"],
        json!({ "kind": "failed", "error": "Interrupted: the job stopped before it finished." })
    );
    due(&app, now_ms() + 1_000.0);
    assert!(!ACTED.lock().unwrap().iter().any(|k| k == "cut short"));
}

#[test]
fn an_action_that_panics_is_failed_and_gives_its_place_back() {
    let (_app_dir, app) = app("panics");
    let id = schedule(&app, now_ms(), "schedulerTest:panic", "panics");
    due(&app, now_ms() + 1.0);
    assert_eq!(job(&app, &id)["state"], json!({ "kind": "failed", "error": "the action panicked" }));
    assert_eq!(app.scheduler.running.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[test]
fn a_mutation_that_panics_is_failed_and_the_jobs_due_after_it_still_run() {
    let (_app_dir, app) = app("mutation-panics");
    let now = now_ms();
    let id = schedule(&app, now - 2_000.0, "schedulerTest:panicMutation", "mutation-panics");
    let next = schedule(&app, now - 1_000.0, "schedulerTest:count", "after-the-panic");
    due(&app, now);
    let failed = job(&app, &id);
    assert_eq!(failed["state"], json!({ "kind": "failed", "error": "the mutation panicked" }));
    assert!(failed["completedTime"].as_f64().is_some());
    assert_eq!(runs(&app, "mutation-panics"), 0, "its writes rolled back");
    assert_eq!(kind(&job(&app, &next)), "success");
    assert_eq!(runs(&app, "after-the-panic"), 1);
    // It is not run again.
    due(&app, now + 1_000.0);
    assert_eq!(runs(&app, "mutation-panics"), 0);
}

#[test]
fn a_periodic_job_that_panics_never_holds_back_the_next() {
    let (_app_dir, app) = app("periodic-panics");
    run_periodic_jobs(&app, &["schedulerTest:panicMutation", "schedulerTest:panic", "schedulerTest:count"]);
    // The jobs get no key here, so each run leaves a row named "".
    assert_eq!(runs(&app, ""), 1, "only the last job's write is kept");
    app.store.write(|_| Ok(())).unwrap();
}

#[test]
fn a_job_left_running_is_failed_whatever_its_path_names_now() {
    // Marked running by a build in which this path was an action; now it names a mutation.
    let (_app_dir, app) = app("renamed");
    let id = schedule(&app, now_ms(), "schedulerTest:count", "renamed");
    set(&app, &id, json!({ "state": { "kind": "inProgress" } }));
    assert_eq!(recover(&app).unwrap(), 1);
    assert_eq!(kind(&job(&app, &id)), "failed");
    due(&app, now_ms() + 1_000.0);
    assert_eq!(runs(&app, "renamed"), 0);
}

#[test]
fn at_most_twenty_actions_run_at_once_and_the_rest_wait_their_turn() {
    let (_app_dir, app) = app("busy");
    let now = now_ms();
    let ids: Vec<String> =
        (0..21).map(|i| schedule(&app, now - 100.0 + i as f64, "schedulerTest:wait", &format!("busy-{i}"))).collect();
    // A pass reads twenty: it starts them all, and the twenty-first is due at once.
    let pass = run_due(&app, now).unwrap();
    assert_eq!(pass.actions.len(), 20);
    assert_eq!(pass.next, Some(now - 80.0));
    // The next pass finds no place for it: it stays pending, and the loop waits for an action to
    // end, not for a time.
    let waiting = run_due(&app, now).unwrap();
    assert!(waiting.actions.is_empty());
    assert_eq!(waiting.next, None);
    assert_eq!(kind(&job(&app, &ids[20])), "pending");

    RELEASED.store(true, std::sync::atomic::Ordering::SeqCst);
    for action in pass.actions {
        action.join().unwrap();
    }
    due(&app, now);
    assert!(ids.iter().all(|id| kind(&job(&app, id)) == "success"));
}

/// KOB-249: twenty actions run, twenty more are due before a mutation, and the mutation runs anyway.
#[test]
fn a_due_mutation_runs_while_every_action_place_is_taken() {
    let (_app_dir, app) = app("behind");
    let now = now_ms();
    let held: Vec<String> =
        (0..20).map(|i| schedule(&app, now - 300.0 + i as f64, "schedulerTest:hold", &format!("held-{i}"))).collect();
    let first = run_due(&app, now).unwrap();
    assert_eq!(first.actions.len(), 20);
    let waiting: Vec<String> =
        (0..20).map(|i| schedule(&app, now - 200.0 + i as f64, "schedulerTest:hold", &format!("queued-{i}"))).collect();
    let mutation = schedule(&app, now - 100.0, "schedulerTest:count", "behind");
    // The pass reads the twenty waiting actions first and finds no place for them, and the
    // mutation behind them still runs.
    let pass = run_due(&app, now).unwrap();
    assert!(pass.actions.is_empty());
    assert_eq!(kind(&job(&app, &mutation)), "success");
    assert_eq!(runs(&app, "behind"), 1);
    assert!(waiting.iter().all(|id| kind(&job(&app, id)) == "pending"));
    assert_eq!(pass.next, None);

    LET_GO.store(true, std::sync::atomic::Ordering::SeqCst);
    for action in first.actions {
        action.join().unwrap();
    }
    due(&app, now);
    assert!(held.iter().chain(&waiting).all(|id| kind(&job(&app, id)) == "success"));
}

/// More due mutations behind the waiting actions than a pass runs: the loop comes straight back.
#[test]
fn a_pass_full_of_mutations_behind_waiting_actions_asks_for_another_at_once() {
    let (_app_dir, app) = app("behind-many");
    let now = now_ms();
    app.scheduler.running.store(20, std::sync::atomic::Ordering::SeqCst);
    let waiting = schedule(&app, now - 500.0, "schedulerTest:act", "waits");
    let mutations: Vec<String> =
        (0..25).map(|i| schedule(&app, now - 400.0 + i as f64, "schedulerTest:count", &format!("m-{i}"))).collect();
    // The first twenty are the waiting action and nineteen mutations. The pass runs one more
    // mutation behind them, twenty in all, and asks to come back at once for the rest.
    let pass = run_due(&app, now).unwrap();
    assert_eq!(kind(&job(&app, &waiting)), "pending");
    assert_eq!(mutations.iter().filter(|id| kind(&job(&app, id)) == "success").count(), 20);
    assert_eq!(pass.next, Some(now));
    let again = run_due(&app, now).unwrap();
    assert!(mutations.iter().all(|id| kind(&job(&app, id)) == "success"));
    assert_eq!(again.next, None);
    app.scheduler.running.store(0, std::sync::atomic::Ordering::SeqCst);
}

#[test]
fn finished_jobs_are_purged_after_a_week_and_the_rest_are_kept() {
    let (_app_dir, app) = app("purge");
    let now = now_ms();
    let week = JOB_RETENTION_MS;
    let old_done = schedule(&app, now - week - 60_000.0, "schedulerTest:count", "a");
    set(&app, &old_done, json!({ "state": { "kind": "success" }, "completedTime": now - week - 1.0 }));
    let recent = schedule(&app, now - week - 60_000.0, "schedulerTest:count", "b");
    set(&app, &recent, json!({ "state": { "kind": "success" }, "completedTime": now - 60_000.0 }));
    // Finished with no time it finished: its due time counts.
    let old_failed = schedule(&app, now - week - 60_000.0, "schedulerTest:count", "c");
    set(&app, &old_failed, json!({ "state": { "kind": "failed", "error": "x" } }));
    let waiting = schedule(&app, now - week - 60_000.0, "schedulerTest:count", "d");
    assert_eq!(purge(&app, now).unwrap(), 2);
    let left = |id: &str| app.store.read(|r| r.get(Table::ScheduledFunctions, id)).unwrap().is_some();
    assert!(!left(&old_done) && !left(&old_failed));
    assert!(left(&recent) && left(&waiting));
}

#[test]
fn jobs_stay_on_this_device() {
    let (_app_dir, app) = app("local");
    let id = schedule(&app, now_ms(), "schedulerTest:count", "local");
    due(&app, now_ms() + 1.0);
    let (ops, _) = app.store.ops_since(0, 10_000).unwrap();
    assert!(ops.iter().any(|op| op.table == Table::Users.number()), "the job's own write is logged");
    assert!(!ops.iter().any(|op| op.table == Table::ScheduledFunctions.number()), "{ops:?}");

    // Another device's job is never taken in.
    let mut clock = Clock::new(99);
    let theirs = krnl_core::new_id(Table::ScheduledFunctions);
    let ops: Vec<Op> = ["name", "scheduledTime"]
        .into_iter()
        .map(|field| Op {
            hlc: clock.now().encode(),
            table: Table::ScheduledFunctions.number(),
            id: theirs.clone(),
            field: field.into(),
            value: Some(if field == "name" { json!("schedulerTest:count") } else { json!(0) }),
        })
        .collect();
    assert_eq!(app.store.write(|w| w.apply(&ops)).unwrap(), 0);
    assert!(app.store.read(|r| r.get(Table::ScheduledFunctions, &theirs)).unwrap().is_none());
    assert!(app.store.read(|r| r.get(Table::ScheduledFunctions, &id)).unwrap().is_some());
}

#[test]
fn only_a_job_can_be_scheduled_and_one_whose_function_is_gone_fails() {
    let (_app_dir, app) = app("unknown");
    let refused = app.store.write(|w| Ok(run_at(w, now_ms(), "nowhere:job", json!({}))?));
    assert!(refused.unwrap_err().to_string().contains("nowhere:job"));
    assert!(
        app.store.write(|w| Ok(run_at(w, now_ms(), "schedulerTest:echo", json!({}))?)).is_err(),
        "a public function is not a job"
    );

    // Scheduled by a build that had it.
    let gone = app
        .store
        .write(|w| {
            w.insert(
                Table::ScheduledFunctions,
                fields(json!({ "name": "gone:job", "component": "", "args": [{}], "scheduledTime": 0, "state": { "kind": "pending" } })),
            )
        })
        .unwrap();
    due(&app, now_ms());
    assert_eq!(
        job(&app, &gone)["state"],
        json!({ "kind": "failed", "error": "Could not find function for 'gone:job'" })
    );
}

// TS: hub/convex/workspaceDeletion.test.ts:210
#[test]
fn a_rolled_back_deletion_due_job_retries_up_to_three_times() {
    fn busy(_: &App, w: &Write, _: Value) -> AppResult<Value> {
        leave_a_row(w, "rolled-back-deletion")?;
        Err(AppError::Internal(
            krnl_store::rusqlite::Error::SqliteFailure(
                krnl_store::rusqlite::ffi::Error::new(krnl_store::rusqlite::ffi::SQLITE_BUSY),
                None,
            )
            .into(),
        ))
    }

    let (_app_dir, app) = app("deletion-retry");
    let path = "workspaceDeletion:due";
    let id = app.store.write(|w| Ok(run_at(w, now_ms(), path, json!({}))?)).unwrap();
    for (retry, delay) in [60_000.0, 120_000.0, 240_000.0].into_iter().enumerate() {
        let before = now_ms();
        super::run_mutation(&app, &id, path, busy, json!({}));
        let stored = job(&app, &id);
        assert_eq!(kind(&stored), "pending");
        assert_eq!(stored["deletionRetries"], retry + 1);
        let next = stored["scheduledTime"].as_f64().unwrap();
        assert!(next >= before + delay && next <= now_ms() + delay);
        due(&app, next - 1.0);
        assert_eq!(job(&app, &id), stored);
        assert_eq!(runs(&app, "rolled-back-deletion"), 0);
    }
    super::run_mutation(&app, &id, path, busy, json!({}));
    assert_eq!(kind(&job(&app, &id)), "failed");
    assert_eq!(runs(&app, "rolled-back-deletion"), 0);
}

#[test]
fn an_action_called_over_rpc_runs_as_its_caller_and_says_what_it_wrote() {
    let (_app_dir, app) = app("rpc-action");
    let rt = tokio::runtime::Runtime::new().unwrap();
    let call = |kind: &str| {
        let body = json!({ "calls": [{ "kind": kind, "path": "schedulerTest:echo", "args": { "key": "echo" } }] });
        rt.block_on(crate::rpc::handle_as(app.clone(), app.identity.clone(), body))
    };
    let answer = call("action");
    let result = &answer["results"][0];
    assert_eq!(result["status"], "success", "{answer}");
    assert_eq!(result["value"], "local|me");
    assert!(!result["writes"].as_array().unwrap().is_empty());
    assert_eq!(runs(&app, "echo"), 1);
    assert_eq!(
        call("mutation")["results"][0]["errorMessage"],
        "Could not find public function for 'schedulerTest:echo'"
    );

    // Run by the scheduler, an action has no caller to run a mutation as.
    let ctx = ActionCtx::new(&app, None);
    assert!(matches!(echo(&ctx, json!({ "key": "nobody" })), Err(AppError::Unauthenticated)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_loop_runs_a_job_a_call_schedules_as_soon_as_it_is_due() {
    let (_app_dir, app) = app("loop");
    start(&app);
    start(&app);
    let body = json!({ "calls": [{ "kind": "mutation", "path": "schedulerTest:later", "args": { "key": "loop", "delay": 300 } }] });
    let answer = crate::rpc::handle_as(app.clone(), app.identity.clone(), body).await;
    let id = answer["results"][0]["value"].as_str().unwrap().to_owned();
    let asked = std::time::Instant::now();
    loop {
        let a = app.clone();
        if tokio::task::spawn_blocking(move || runs(&a, "loop")).await.unwrap() == 1 {
            break;
        }
        assert!(asked.elapsed() < std::time::Duration::from_secs(20), "the job never ran");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let a = app.clone();
    let done = tokio::task::spawn_blocking(move || job(&a, &id)).await.unwrap();
    assert_eq!(kind(&done), "success");
    let (due_at, ran_at) = (done["scheduledTime"].as_f64().unwrap(), done["completedTime"].as_f64().unwrap());
    assert!(ran_at >= due_at, "it ran {} ms before it was due", due_at - ran_at);
}

// TS: hub/server/handler.ts:419 and files.test.ts:310-311: the jobs tick deletes an expired upload
// session, and its chunks go with it; one still open stays.
#[test]
fn the_periodic_tick_deletes_expired_upload_sessions() {
    let (_app_dir, app) = app("uploads");
    app.store
        .write(|w| {
            for (id, expires) in [("expired", 1_i64), ("open", 9_999_999_999_999)] {
                w.conn().execute(
                    "insert into fileUploads(id,key_hash,owner_hash,doc_id,member_id,workspace_id,name,content_type,size,sha256,expires_at) \
                     values(?1,'k','o','d','m','w','n','text/plain',1,'s',?2)",
                    krnl_store::rusqlite::params![id, expires],
                )?;
                w.conn().execute("insert into fileUploadChunks values(?1,0,x'00','s')", [id])?;
            }
            Ok(())
        })
        .unwrap();
    run_periodic(&app);
    let left = |sql: &str| {
        app.store
            .read(|r| {
                let mut stmt = r.conn().prepare(sql)?;
                let ids = stmt.query_map([], |row| row.get::<_, String>(0))?;
                Ok(ids.collect::<krnl_store::rusqlite::Result<Vec<_>>>()?)
            })
            .unwrap()
    };
    assert_eq!(left("select id from fileUploads"), ["open"]);
    assert_eq!(left("select upload_id from fileUploadChunks"), ["open"]);
}

// TS: hub/server/engine/readwrite.test.ts:303
#[test]
fn recovery_ends_an_interrupted_import_and_retains_its_batch() {
    use crate::functions::world::World;

    for writing in [false, true] {
        let world = World::new("interrupted-import");
        let database = world.ok(
            &world.owner,
            "databases:create",
            json!({
                "workspaceId": world.ws, "name":"Interrupted import",
                "properties":[{"id":"title","name":"Name","type":"title"}],
            }),
        );
        let batch_id = "interrupted-import";
        let import = world.ok(
            &world.owner,
            "databaseImports:start",
            json!({
                "databaseId":database, "batchId":batch_id, "total":2, "columns":["title"], "newProperties":[],
            }),
        );
        let import_id = import.as_str().unwrap();
        for (offset, title) in ["First row", "Second row"].into_iter().enumerate() {
            world.ok(
                &world.owner,
                "databaseImports:addChunk",
                json!({
                    "importId":import, "offset":offset, "records":[[title]],
                }),
            );
        }
        let app = &world.app;
        app.store
            .write(|w| {
                w.patch(Table::DatabaseImports, import_id, fields(json!({"status":"checking"})))?;
                Ok(())
            })
            .unwrap();
        let Some(Job::Mutation(process)) = crate::functions::job("databaseImports:process") else {
            panic!("missing process")
        };
        if writing {
            for _ in 0..3 {
                app.store.write(|w| Ok(process(app, w, json!({"importId":import}))?)).unwrap();
            }
        }
        let action =
            app.store.write(|w| Ok(run_after(w, 0.0, "databaseImports:work", json!({"importId":import}))?)).unwrap();
        set(app, &action, json!({"state":{"kind":"inProgress"}}));
        assert_eq!(recover(app).unwrap(), 1);
        assert_eq!(kind(&job(app, &action)), "failed");

        let import = world.ok(&world.owner, "databaseImports:latest", json!({"databaseId":database}));
        assert_eq!(import["status"], "failed");
        assert_eq!(import["batchId"], batch_id);
        assert_eq!(import["added"], i32::from(writing));
        assert_eq!(
            import["message"],
            if writing {
                "The import stopped before it finished. 1 rows were already added; Undo removes them."
            } else {
                "The import stopped before it finished."
            }
        );
        let remaining =
            app.store.read(|r| r.first(Table::DatabaseImportChunks, &[("importId", json!(import_id))])).unwrap();
        assert!(remaining.is_none());
        if writing {
            let undone = world.ok(
                &world.owner,
                "databases:undo",
                json!({
                    "databaseId":database,"batchId":batch_id,"undoId":"undo-interrupted",
                }),
            );
            assert_eq!(undone["restored"], 1);
            assert_eq!(undone["conflicts"], 0);
        }
    }
}

// TS: hub/server/engine/readwrite.test.ts (recovery after a committed handoff)
#[test]
fn interrupted_import_predecessor_cannot_process_or_stop_the_successors_import() {
    use crate::functions::world::World;

    let world = World::new("import-handoff");
    let database = world.ok(
        &world.owner,
        "databases:create",
        json!({
            "workspaceId": world.ws, "name":"Import handoff",
            "properties":[{"id":"title","name":"Name","type":"title"}],
        }),
    );
    let import = world.ok(
        &world.owner,
        "databaseImports:start",
        json!({
            "databaseId":database,"batchId":"handoff","total":2,"columns":["title"],"newProperties":[],
        }),
    );
    let import_id = import.as_str().unwrap();
    for (offset, title) in ["First row", "Second row"].into_iter().enumerate() {
        world.ok(
            &world.owner,
            "databaseImports:addChunk",
            json!({"importId":import,"offset":offset,"records":[[title]]}),
        );
    }
    world.ok(&world.owner, "databaseImports:run", json!({"importId":import}));
    let app = &world.app;
    let current = || {
        app.store
            .read(|r| Ok(str_of(&r.get(Table::DatabaseImports, import_id)?.unwrap(), "workerId").to_owned()))
            .unwrap()
    };
    let predecessor = current();
    set(app, &predecessor, json!({"state":{"kind":"inProgress"}}));
    let Some(Job::Mutation(process)) = crate::functions::job("databaseImports:process") else {
        panic!("missing process")
    };
    let step = |handoff| {
        app.store
            .write(|w| {
                Ok(process(
                    app,
                    w,
                    json!({
                        "importId":import,"scheduledId":predecessor,"handoff":handoff,
                    }),
                )?)
            })
            .unwrap()
    };
    for _ in 0..3 {
        assert_eq!(step(false)["finished"], false);
    }
    assert_eq!(step(true)["finished"], true);
    assert_ne!(current(), predecessor);
    assert_eq!(recover(app).unwrap(), 1);
    assert_eq!(kind(&job(app, &predecessor)), "failed");
    let read = || world.ok(&world.owner, "databaseImports:get", json!({"importId":import}));
    assert_eq!(read()["status"], "writing");
    assert_eq!(read()["added"], 1);
    assert_eq!(step(false)["finished"], true);
    assert_eq!(read()["added"], 1);
    for action in run_due(app, now_ms()).unwrap().actions {
        action.join().unwrap();
    }
    assert_eq!(read()["status"], "done");
    assert_eq!(read()["added"], 2);
}

#[test]
fn no_job_runs_or_is_marked_once_the_writes_are_closed() {
    let (_app_dir, app) = app("closed-writes");
    let at = now_ms();
    let id = schedule(&app, at - 1000.0, "schedulerTest:count", "closed-writes");
    let action = schedule(&app, at - 1000.0, "schedulerTest:act", "closed-writes-act");
    let old = schedule(&app, at - 1000.0, "schedulerTest:count", "closed-writes-old");
    set(&app, &old, json!({ "state": { "kind": "success" }, "completedTime": 0 }));
    // The scheduler's own gate (shutdown.rs `try_write_permit`) refuses, before the store would.
    app.shutdown.close_writes();
    due(&app, at);
    assert_eq!(kind(&job(&app, &id)), "pending", "a mutation ran after the writes closed");
    assert_eq!(kind(&job(&app, &action)), "pending", "an action was claimed after the writes closed");
    assert_eq!(runs(&app, "closed-writes") + runs(&app, "closed-writes-act"), 0);
    assert!(purge(&app, at).is_err());
    assert!(recover(&app).is_err());
    assert_eq!(jobs(&app), 3);
}

#[tokio::test]
async fn the_loops_blocking_work_is_counted_until_it_ends() {
    let (_app_dir, app) = app("blocking-work");
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let worker = app.clone();
    let task = tokio::spawn(async move { super::blocking(&worker, move |_| rx.recv().ok()).await });
    let started = std::time::Instant::now();
    while app.shutdown.blocking() == 0 {
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "the work was never counted");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    // Aborting the task that awaits it does not stop it, so a shutdown still waits for it.
    task.abort();
    assert_eq!(app.shutdown.blocking(), 1);
    tx.send(()).unwrap();
    while app.shutdown.blocking() > 0 {
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "the work was never let go");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
}

/// The number says how far back a thread stands. 0 is where people's requests are answered.
#[cfg(target_os = "linux")]
#[test]
fn a_backup_and_the_threads_it_starts_give_way_and_nothing_else_does() {
    use super::giving_way;
    // SAFETY: it asks for one number of the calling thread.
    let place = || unsafe { nix::libc::getpriority(nix::libc::PRIO_PROCESS as _, 0) };
    let before = place();
    let (own, started) = giving_way(|| (place(), std::thread::spawn(place).join().unwrap()));
    assert_eq!((own, started), (10.max(before), 10.max(before)));
    assert_eq!(place(), before);
    assert_eq!(std::thread::spawn(place).join().unwrap(), before);
    // What the work says comes back as it was, and so does a panic.
    assert_eq!(giving_way(|| Err::<(), _>("the store is away")), Err("the store is away"));
    assert!(std::panic::catch_unwind(|| giving_way(|| panic!("the test's own"))).is_err());
}

#[test]
fn an_interrupted_job_whose_import_cannot_stop_is_failed_and_the_others_still_recover() {
    let (_app_dir, app) = app("recover-each");
    let broken = app
        .store
        .write(|w| Ok(run_after(w, 0.0, "databaseImports:work", json!({ "importId": "not an id" }))?))
        .unwrap();
    let cut = schedule(&app, now_ms(), "schedulerTest:act", "cut short too");
    for id in [&broken, &cut] {
        set(&app, id, json!({ "state": { "kind": "inProgress" } }));
    }
    assert_eq!(recover(&app).unwrap(), 2);
    assert_eq!(kind(&job(&app, &broken)), "failed");
    assert_eq!(kind(&job(&app, &cut)), "failed");
    // Nothing is left marked running, so a second recovery has nothing to do.
    assert_eq!(recover(&app).unwrap(), 0);
}

#[test]
fn a_job_is_never_scheduled_for_a_time_that_is_not_a_number() {
    let (_app_dir, app) = app("nan-time");
    for at in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        assert!(app.store.write(|w| Ok(run_at(w, at, "schedulerTest:count", json!({ "key": "never" }))?)).is_err());
    }
    assert_eq!(jobs(&app), 0);
}

#[test]
fn an_interrupted_job_that_cannot_be_marked_failed_holds_back_no_other() {
    let (_app_dir, app) = app("recover-unreadable");
    let unreadable = schedule(&app, now_ms(), "schedulerTest:act", "unreadable");
    let cut = schedule(&app, now_ms(), "schedulerTest:act", "cut short");
    set(&app, &cut, json!({ "state": { "kind": "inProgress" } }));
    // SQLite reads this row as JSON (JSON5 allows the trailing comma), so recovery finds it running,
    // but the store cannot read it, so no write can mark it failed.
    app.store
        .write(|w| {
            w.conn().execute(
                "update _scheduled_functions set doc = '{\"state\":{\"kind\":\"inProgress\"},}' where id = ?1",
                [&unreadable],
            )?;
            Ok(())
        })
        .unwrap();
    // Recovery succeeds, so the scheduler goes on to run due jobs, and the others are settled.
    assert_eq!(recover(&app).unwrap(), 1);
    assert_eq!(kind(&job(&app, &cut)), "failed");
}

/// A machine that sleeps stops the timers' clock. The wall clock jumps when it wakes, or a little later.
#[tokio::test(start_paused = true)]
async fn a_wait_for_a_job_ends_soon_after_the_wall_clock_jumps() {
    use std::sync::atomic::{AtomicU64, Ordering};
    let started = tokio::time::Instant::now();
    let wall = AtomicU64::new(0);
    let hour = 3_600_000;
    let now = || wall.load(Ordering::SeqCst) as f64;
    let waiting = until_due(Some(hour as f64), started + std::time::Duration::from_secs(24 * 3600), now);
    let woken = async {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        wall.store(hour, Ordering::SeqCst);
        tokio::time::Instant::now()
    };
    let ((), woken) = tokio::join!(waiting, woken);
    assert!(woken.elapsed() <= super::LOOK_AGAIN, "{:?}", woken.elapsed());

    // With no job there is only the periodic work to wait for.
    until_due(None, woken + std::time::Duration::from_secs(300), now).await;
    assert_eq!(woken.elapsed().as_secs(), 300);
}

/// How many of `pages`, addresses of whole pages, the system holds in memory for this process.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
fn held(pages: &[usize]) -> usize {
    extern "C" {
        fn mincore(addr: *mut std::ffi::c_void, length: usize, vec: *mut u8) -> std::ffi::c_int;
    }
    pages
        .iter()
        .filter(|page| {
            let mut state = 0u8;
            // SAFETY: mincore only looks the page up, and writes one byte for one page.
            let answer = unsafe { mincore(**page as *mut _, PAGE, &mut state) };
            answer == 0 && state & 1 == 1
        })
        .count()
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
const PAGE: usize = 4096;

/// A large answer is many small blocks. Once they are freed, one block still in use above them is enough for
/// glibc to keep every page. It runs in a process of its own, as other tests' jobs give memory back too.
#[cfg(all(target_os = "linux", target_env = "gnu"))]
#[test]
fn the_periodic_jobs_give_back_the_memory_a_busy_spell_left_free() {
    const ALONE: &str = "KRNL_TEST_GIVE_BACK_ALONE";
    if std::env::var_os(ALONE).is_none() {
        let run = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "--nocapture"])
            .arg("scheduler::tests::the_periodic_jobs_give_back_the_memory_a_busy_spell_left_free")
            .env(ALONE, "1")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&run.stdout);
        assert!(run.status.success(), "{said}{}", String::from_utf8_lossy(&run.stderr));
        assert!(said.contains("1 passed"), "{said}");
        return;
    }
    let (_dir, app) = app("give-back");
    let blocks: Vec<Vec<u8>> = (0..16 * 1024).map(|_| vec![1u8; 1000]).collect();
    let still_in_use = vec![1u8; 1000];
    let mut pages: Vec<usize> = blocks.iter().map(|b| b.as_ptr() as usize / PAGE * PAGE).collect();
    pages.dedup();
    drop(blocks);
    let kept = held(&pages);
    assert!(kept > pages.len() * 9 / 10, "glibc kept {kept} of {} pages: this test proves nothing", pages.len());
    run_periodic(&app);
    let left = held(&pages);
    // The jobs keep some for the database's page cache.
    assert!(left < pages.len() / 4, "{left} of {} free pages were not given back", pages.len());
    drop(still_in_use);
}
