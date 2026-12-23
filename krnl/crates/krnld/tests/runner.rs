//! The runner's config, claims and loop against a stand-in for KRNL OS's agent API, served over
//! HTTP on this machine: a world-readable config is refused, a claim whose answer is lost is asked
//! again with the same nonce and a refused one is not, a cycle claims no more runs than it may run
//! and only its own agents', and a rejected key stops the loop. `once` and shutdown wait for the
//! runs still starting and for every last report, and no run is claimed while krnld is replaced. A
//! last report the hub never answered is kept on disk and sent when the runner next starts.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use krnld::runner::{
    load_config, Active, ApiError, Claim, Health, Hub, Launch, Launcher, NoLaunch, Report, Run, Runner, Started, Stop,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const KEY: &str = "atlas_test_0123456789abcdef";

include!("common/hub.rs");

/// A device's kit folder of the test's own, with agent.json in it, removed when the test ends.
struct Device {
    dir: PathBuf,
    config: PathBuf,
}

impl Device {
    fn new(url: &str, max_concurrent: u32) -> Device {
        let dir = std::env::temp_dir().join(format!("krnld-test-runner-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let config = dir.join("agent.json");
        // Written out, not with json!, whose objects sort their keys: the first agent is the one the runner speaks as.
        let c = format!(
            r#"{{"url": "{url}", "key": "{KEY}", "device": "dev", "maxConcurrent": {max_concurrent},
                "agents": {{"my-tool": {{"cmd": ["my-tool", "{{prompt}}"]}}, "helper": {{"cmd": ["helper"]}}}}}}"#
        );
        std::fs::write(&config, c).unwrap();
        std::fs::set_permissions(&config, std::fs::Permissions::from_mode(0o600)).unwrap();
        Device { dir, config }
    }

    fn claims(&self) -> PathBuf {
        let name = self.config.file_name().unwrap().to_string_lossy();
        self.dir.join(format!(".{name}.krnld")).join("claims.json")
    }

    fn runner(&self, launcher: Arc<dyn Launcher>) -> Arc<Runner> {
        self.runner_once(launcher, false)
    }

    fn runner_once(&self, launcher: Arc<dyn Launcher>, once: bool) -> Arc<Runner> {
        let mut r = Runner::new(load_config(&self.config).unwrap(), launcher).unwrap();
        r.timing.claim_retry = Duration::from_millis(10);
        r.once = once;
        Arc::new(r)
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// A launcher whose runs keep going until the test ends, noting each run started and stopped.
#[derive(Default)]
struct Keeps {
    /// Ask the hub before starting one, as the real launcher does.
    permits: bool,
    started: Mutex<Vec<String>>,
    prompts: Mutex<Vec<String>>,
    stopped: Arc<Mutex<Vec<(String, Stop)>>>,
}

struct Going {
    id: String,
    stopped: Arc<Mutex<Vec<(String, Stop)>>>,
}

impl Active for Going {
    fn terminate(&self, why: Stop) {
        self.stopped.lock().unwrap().push((self.id.clone(), why));
    }
}

impl Launcher for Keeps {
    fn launch(&self, hub: Arc<Hub>, run: Run, _claim: Claim) -> Launch {
        self.started.lock().unwrap().push(run.id.clone());
        self.prompts.lock().unwrap().push(run.prompt);
        let going = Going { id: run.id, stopped: self.stopped.clone() };
        let permits = self.permits;
        Box::pin(async move {
            if permits {
                // It saves a record to disk first. Whatever else the runner asks meanwhile gets ahead of it.
                tokio::time::sleep(Duration::from_millis(50)).await;
                hub.api("run_update", &json!({ "id": going.id, "launch": true })).await?;
            }
            Ok(Started { run: Arc::new(going), ended: Box::pin(std::future::pending()) })
        })
    }
}

/// A launcher that holds a successful launch until the test releases it.
/// It counts the work that prevents krnld from being replaced.
struct Slow {
    refuse: bool,
    open: bool,
    works: Arc<AtomicUsize>,
    ended: Arc<Mutex<Vec<String>>>,
    launching: tokio::sync::Notify,
    resume: Arc<tokio::sync::Notify>,
    running: Arc<tokio::sync::Notify>,
    finish: Arc<tokio::sync::Notify>,
}

impl Slow {
    fn new(refuse: bool, open: bool) -> Slow {
        Slow {
            refuse,
            open,
            works: Arc::default(),
            ended: Arc::default(),
            launching: Default::default(),
            resume: Arc::default(),
            running: Arc::default(),
            finish: Arc::default(),
        }
    }
}

struct Work(Arc<AtomicUsize>);

impl Drop for Work {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Launcher for Slow {
    fn launch(&self, _hub: Arc<Hub>, run: Run, _claim: Claim) -> Launch {
        self.launching.notify_one();
        let (refuse, ended, resume) = (self.refuse, self.ended.clone(), self.resume.clone());
        let (running, finish) = (self.running.clone(), self.finish.clone());
        Box::pin(async move {
            if refuse {
                anyhow::bail!("no room");
            }
            resume.notified().await;
            let going = Going { id: run.id.clone(), stopped: Arc::default() };
            let ended = Box::pin(async move {
                running.notify_one();
                finish.notified().await;
                ended.lock().unwrap().push(run.id);
            });
            Ok(Started { run: Arc::new(going), ended })
        })
    }

    fn work(&self) -> Option<Box<dyn Send>> {
        if !self.open {
            return None;
        }
        self.works.fetch_add(1, Ordering::SeqCst);
        Some(Box::new(Work(self.works.clone())))
    }
}

/// A launcher whose runs go on until they are stopped.
#[derive(Default)]
struct Stoppable {
    stopped: Arc<Mutex<Vec<(String, Stop)>>>,
    start: Option<Arc<tokio::sync::Notify>>,
}

struct Stopping {
    id: String,
    stopped: Arc<Mutex<Vec<(String, Stop)>>>,
    end: Arc<tokio::sync::Notify>,
}

impl Active for Stopping {
    fn terminate(&self, why: Stop) {
        self.stopped.lock().unwrap().push((self.id.clone(), why));
        self.end.notify_one();
    }
}

impl Launcher for Stoppable {
    fn launch(&self, _hub: Arc<Hub>, run: Run, _claim: Claim) -> Launch {
        let end = Arc::new(tokio::sync::Notify::new());
        let going = Stopping { id: run.id, stopped: self.stopped.clone(), end: end.clone() };
        let start = self.start.clone();
        Box::pin(async move {
            if let Some(start) = start {
                start.notified().await;
            }
            Ok(Started { run: Arc::new(going), ended: Box::pin(async move { end.notified().await }) })
        })
    }
}

/// A hub with one run for this device, whose first report is lost.
async fn one_run_and_a_lost_report() -> FakeHub {
    FakeHub::start(|body, n| match body["action"].as_str().unwrap() {
        "runner_poll" => Answer::Reply(
            200,
            json!({ "result": { "runs": [{ "id": "r1", "agent": "my-tool@dev", "prompt": "p" }], "cancelled": [] } }),
        ),
        "run_claim" => won(),
        "run_update" if n == 0 => Answer::Drop,
        "run_update" => Answer::Reply(200, json!({ "result": { "status": "failed" } })),
        other => panic!("unexpected {other}"),
    })
    .await
}

/// Waits up to 10 s for `done`.
async fn eventually(what: &str, done: impl Fn() -> bool) {
    for _ in 0..1000 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never: {what}");
}

fn won() -> Answer {
    Answer::Reply(200, json!({ "result": { "won": true, "token": "atlasrun_t", "level": "edit" } }))
}

#[test]
fn a_config_other_accounts_can_read_is_refused() {
    let device = Device::new("https://os.example", 1);
    std::fs::set_permissions(&device.config, std::fs::Permissions::from_mode(0o644)).unwrap();
    let e = load_config(&device.config).unwrap_err().to_string();
    let shown = device.config.display();
    assert_eq!(e, format!("{shown} can be read by other accounts. Run: chmod 600 {shown}"));
    std::fs::set_permissions(&device.config, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(load_config(&device.config).unwrap().device, "dev");
}

#[tokio::test]
async fn a_claim_never_removes_a_config_named_claims_json() {
    let hub = FakeHub::start(|_, _| won()).await;
    let mut device = Device::new(&hub.url, 1);
    let renamed = device.dir.join("claims.json");
    std::fs::rename(&device.config, &renamed).unwrap();
    device.config = renamed;
    let original = std::fs::read(&device.config).unwrap();

    let runner = device.runner(Arc::new(NoLaunch));
    assert!(device.config.exists(), "startup must leave the config in place");
    assert!(runner.claim_run("r1").await.unwrap().won);
    assert_eq!(std::fs::read(&device.config).unwrap(), original);
}

#[tokio::test]
async fn a_claim_whose_answer_is_lost_is_asked_again_with_the_same_nonce() {
    let seen: Arc<Mutex<Option<(Value, u32)>>> = Arc::default();
    let (hold, slot) = (Arc::new(Mutex::new(PathBuf::new())), seen.clone());
    let path = hold.clone();
    let hub = FakeHub::start(move |_, n| {
        if n > 0 {
            return won();
        }
        // While the first try is out, claims.json holds it, this account's alone.
        let claims = path.lock().unwrap().clone();
        let text = std::fs::read_to_string(&claims).unwrap();
        let mode = std::fs::metadata(&claims).unwrap().permissions().mode() & 0o777;
        *slot.lock().unwrap() = Some((serde_json::from_str(&text).unwrap(), mode));
        Answer::Drop
    })
    .await;
    let device = Device::new(&hub.url, 1);
    *hold.lock().unwrap() = device.claims();
    let legacy = device.dir.join("claims.json");
    let leftover = r#"{"id":"old","nonce":"x","at":1}"#;
    // The runner leaves a legacy claim to the hub's sweep when it has no new journal.
    std::fs::write(&legacy, leftover).unwrap();
    device.runner(Arc::new(NoLaunch));
    assert!(!legacy.exists());
    // With both journals present, startup handles only this config's own journal.
    std::fs::write(device.claims(), leftover).unwrap();
    std::fs::write(&legacy, leftover).unwrap();
    let runner = device.runner(Arc::new(NoLaunch));
    assert!(!device.claims().exists());
    assert!(legacy.exists());

    let claim = runner.claim_run("r1").await.unwrap();
    assert!(claim.won);
    assert_eq!(claim.token.as_deref(), Some("atlasrun_t"));
    let asked = hub.args("run_claim");
    assert_eq!(asked.len(), 2);
    assert_eq!(asked[0], asked[1]);
    let nonce = asked[0]["nonce"].as_str().unwrap();
    assert_eq!(uuid::Uuid::parse_str(nonce).unwrap().get_version_num(), 4);
    assert_eq!(asked[0]["id"], "r1");
    assert_eq!(asked[0]["device"], "dev");
    assert_eq!(asked[0]["authorize"], true);
    assert_eq!(claim.nonce.as_deref(), Some(nonce));
    assert_eq!((&asked[0]["hold"], &asked[0]["levels"]), (&json!(true), &json!(true)));
    let (file, mode) = seen.lock().unwrap().clone().unwrap();
    assert_eq!((&file["id"], &file["nonce"], mode), (&json!("r1"), &json!(nonce), 0o600));
    assert!(file["at"].as_u64().is_some());
    assert!(!device.claims().exists());
    assert_eq!(std::fs::read_dir(device.claims().parent().unwrap()).unwrap().count(), 0);
}

// TS: hub/tests/atlas-runner.test.ts:231
#[tokio::test]
async fn a_launch_record_left_by_a_reused_runner_pid_is_reported() {
    let hub = FakeHub::start(|body, _| match body["action"].as_str().unwrap() {
        "run_update" => Answer::Reply(200, json!({ "result": { "held": true } })),
        "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [], "cancelled": [], "update": null } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let runner = device.runner_once(Arc::new(NoLaunch), true);
    let folder = device.claims().parent().unwrap().join("launches");
    std::fs::create_dir(&folder).unwrap();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    let file = folder.join("r1.nonce.json");
    let record = json!({
        "id": "r1", "nonce": "nonce", "scope": null, "owner": std::process::id(), "ownerIdentity": "previous process",
        "url": hub.url, "device": "dev",
    });
    std::fs::write(&file, record.to_string()).unwrap();
    runner.run_loop().await.unwrap();
    assert_eq!(
        hub.args("run_update"),
        [json!({
            "id": "r1", "nonce": "nonce", "recover": true,
            "tail": "[atlas-runner] runner restarted; its processes could not be accounted for. The run is held.",
        })]
    );
    assert_eq!(hub.args("runner_poll").len(), 1);
    assert!(file.exists(), "the attempted run is still held");
}

// TS: atlas-runner.test.ts, KOB-416
#[tokio::test]
async fn a_temporary_recovery_failure_is_retried_without_stopping_polls() {
    use std::sync::atomic::AtomicUsize;
    let attempts = Arc::new(AtomicUsize::new(0));
    let count = attempts.clone();
    let hub = FakeHub::start(move |body, _| match body["action"].as_str().unwrap() {
        "run_update" if count.fetch_add(1, Ordering::SeqCst) == 0 => {
            Answer::Reply(503, json!({ "error": { "message": "Try again" } }))
        }
        "run_update" => Answer::Reply(200, json!({ "result": { "held": true } })),
        "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [], "cancelled": [], "update": null } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let mut runner = device.runner_once(Arc::new(NoLaunch), false);
    Arc::get_mut(&mut runner).unwrap().timing.idle_poll = Duration::from_millis(50);
    let folder = device.claims().parent().unwrap().join("launches");
    std::fs::create_dir(&folder).unwrap();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    let record =
        json!({ "id": "r1", "nonce": "nonce", "scope": null, "owner": i32::MAX, "url": hub.url, "device": "dev" });
    std::fs::write(folder.join("r1.nonce.json"), record.to_string()).unwrap();
    let task = tokio::spawn({
        let runner = runner.clone();
        async move { runner.run_loop().await }
    });
    // Recovery and polling run independently. Either can reach the hub first.
    eventually("recovery retries and polling continues", || {
        attempts.load(Ordering::SeqCst) >= 2 && hub.args("runner_poll").len() >= 2
    })
    .await;
    runner.stop();
    task.await.unwrap().unwrap();
    assert!(hub.args("runner_poll").len() >= 2);
}

// TS: atlas-runner.test.ts, launch recovery retries while polling fails (KOB-416).
#[tokio::test]
async fn launch_recovery_retries_during_poll_backoff() {
    use std::sync::atomic::AtomicUsize;
    let attempts = Arc::new(AtomicUsize::new(0));
    let count = attempts.clone();
    let hub = FakeHub::start(move |body, _| match body["action"].as_str().unwrap() {
        "run_update" if count.fetch_add(1, Ordering::SeqCst) == 0 => {
            Answer::Reply(503, json!({ "error": { "message": "Try recovery again" } }))
        }
        "run_update" => Answer::Reply(200, json!({ "result": { "held": true } })),
        "runner_poll" => Answer::Reply(503, json!({ "error": { "message": "Polling unavailable" } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let mut runner = device.runner_once(Arc::new(NoLaunch), false);
    Arc::get_mut(&mut runner).unwrap().timing.idle_poll = Duration::from_millis(50);
    let folder = device.claims().parent().unwrap().join("launches");
    std::fs::create_dir(&folder).unwrap();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    let record =
        json!({ "id": "r1", "nonce": "nonce", "scope": null, "owner": i32::MAX, "url": hub.url, "device": "dev" });
    std::fs::write(folder.join("r1.nonce.json"), record.to_string()).unwrap();
    let task = tokio::spawn({
        let runner = runner.clone();
        async move { runner.run_loop().await }
    });
    eventually("recovery retries before polling leaves backoff", || attempts.load(Ordering::SeqCst) >= 2).await;
    runner.stop();
    task.await.unwrap().unwrap();
    assert_eq!(hub.args("runner_poll").len(), 1);
}

// TS: atlas-runner.test.ts, bounded launch recovery (KOB-416).
#[tokio::test]
async fn a_one_shot_runner_recovers_only_one_batch_of_saved_launch_records() {
    let hub = FakeHub::start(|body, _| match body["action"].as_str().unwrap() {
        "run_update" => Answer::Reply(200, json!({ "result": { "held": true } })),
        "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [], "cancelled": [] } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let runner = device.runner_once(Arc::new(NoLaunch), true);
    let folder = device.claims().parent().unwrap().join("launches");
    std::fs::create_dir(&folder).unwrap();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    for i in 0..12 {
        let id = format!("old-{i}");
        let record =
            json!({ "id": id, "nonce": "nonce", "scope": null, "owner": i32::MAX, "url": hub.url, "device": "dev" });
        std::fs::write(folder.join(format!("{id}.nonce.json")), record.to_string()).unwrap();
    }
    runner.run_loop().await.unwrap();
    assert_eq!(hub.args("runner_poll").len(), 1);
    assert_eq!(hub.args("run_update").len(), 8);
}

// TS: hub/tests/atlas-runner.test.ts:257
#[tokio::test]
async fn recovery_keeps_a_saved_pty_hold_when_only_the_leading_group_is_gone() {
    let hub = FakeHub::start(|body, _| match body["action"].as_str().unwrap() {
        "run_update" => Answer::Reply(200, json!({ "result": { "held": true } })),
        "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [], "cancelled": [], "update": null } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let runner = device.runner_once(Arc::new(NoLaunch), true);
    let folder = device.claims().parent().unwrap().join("launches");
    std::fs::create_dir(&folder).unwrap();
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).unwrap();
    let file = folder.join("r1.nonce.json");
    let record = json!({
        "id": "r1", "nonce": "nonce", "scope": null, "container": "session", "owner": i32::MAX,
        "url": hub.url, "device": "dev",
        "cleanup": {
            "group": i32::MAX,
            "report": { "status": "done", "exit": 0, "tail": "work", "release": "held-release" },
        },
    });
    std::fs::write(&file, record.to_string()).unwrap();
    runner.run_loop().await.unwrap();
    assert_eq!(
        hub.args("run_update"),
        [json!({
            "id": "r1", "nonce": "nonce", "recover": true,
            "tail": "[atlas-runner] runner restarted; its processes could not be accounted for. The run is held.",
        })]
    );
    assert!(file.exists(), "the scope could not be verified");
}

#[tokio::test]
async fn a_refused_claim_is_not_asked_again() {
    let hub = FakeHub::start(|_, _| {
        Answer::Reply(403, json!({ "error": { "code": "forbidden", "message": "This run is not yours" } }))
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let runner = device.runner(Arc::new(NoLaunch));
    let e = runner.claim_run("r1").await.unwrap_err();
    let e = e.downcast_ref::<ApiError>().unwrap();
    assert_eq!((e.status, e.message.as_str()), (Some(403), "This run is not yours"));
    assert_eq!(hub.args("run_claim").len(), 1);
    assert!(!device.claims().exists());
}

#[tokio::test]
async fn a_cycle_claims_only_its_own_agents_runs_and_no_more_than_it_may_run() {
    let hub = FakeHub::start(|body, n| match body["action"].as_str().unwrap() {
        "runner_poll" => {
            let runs = json!([
                { "id": "r1", "agent": "stranger@dev", "prompt": "p" },
                { "id": "r2", "agent": "my-tool@dev", "prompt": "p" },
                { "id": "r3", "agent": "my-tool@laptop", "prompt": "p" },
                { "id": "r4", "agent": "scout", "via": "helper@dev", "prompt": "p" },
                { "id": "r5", "agent": "my-tool@dev", "prompt": "p" },
            ]);
            // Ids that would name `runs/` itself or share another run's folder come first and
            // are never claimed.
            let mut runs = runs.as_array().unwrap().clone();
            for id in ["", "r.2", "../r2", "r/2", &"r".repeat(129)] {
                runs.insert(0, json!({ "id": id, "agent": "my-tool@dev", "prompt": "p" }));
            }
            let cancelled = if n == 0 { json!([]) } else { json!(["r2"]) };
            Answer::Reply(200, json!({ "result": { "runs": runs, "cancelled": cancelled, "update": null } }))
        }
        "run_claim" => won(),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 2);
    let keeps = Arc::new(Keeps::default());
    let runner = device.runner(keeps.clone());

    runner.cycle().await.unwrap();
    let claimed: Vec<Value> = hub.args("run_claim").iter().map(|a| a["id"].clone()).collect();
    assert_eq!(claimed, [json!("r2"), json!("r4")]);
    eventually("both runs are going", || runner.active() == 2).await;
    assert_eq!(*keeps.started.lock().unwrap(), ["r2", "r4"]);

    let poll = &hub.args("runner_poll")[0];
    let platform = if cfg!(target_os = "macos") { "darwin" } else { std::env::consts::OS };
    let expected = json!({
        "device": "dev", "agents": ["my-tool@dev", "helper@dev"], "platform": platform,
        "sealed": true, "levels": true, "authorize": true, "projects": false, "answers": [],
    });
    assert_eq!(*poll, expected);
    let call = hub.calls.lock().unwrap()[0].clone();
    assert_eq!(call.body["agent"], "my-tool@dev");
    assert_eq!(call.auth, format!("Bearer {KEY}"));

    // Full: the next cycle ends the run that was cancelled and claims nothing.
    runner.cycle().await.unwrap();
    assert_eq!(hub.args("run_claim").len(), 2);
    assert_eq!(*keeps.stopped.lock().unwrap(), [("r2".to_string(), Stop::Cancelled)]);
}

#[tokio::test]
async fn a_run_starts_as_its_claim_says_it_is_and_as_its_poll_did_when_the_claim_does_not_say() {
    let hub = FakeHub::start(|body, _| {
        let run = |id: &str, prompt: &str| json!({ "id": id, "agent": "my-tool@dev", "prompt": prompt });
        let result = match (body["action"].as_str().unwrap(), body["args"]["id"].as_str()) {
            ("runner_poll", _) => {
                json!({ "runs": [run("r1", "polled"), run("r2", "polled"), run("r3", "polled")], "cancelled": [] })
            }
            // A message joined r1 since the poll. r2 is from an older hub, and r3's answer is about something else.
            (_, Some("r1")) => json!({ "won": true, "token": "t", "run": run("r1", "polled, and one more") }),
            (_, Some("r2")) => json!({ "won": true, "token": "t" }),
            _ => json!({ "won": true, "token": "t", "run": run("r9", "not r3") }),
        };
        Answer::Reply(200, json!({ "result": result }))
    })
    .await;
    let keeps = Arc::new(Keeps::default());
    let device = Device::new(&hub.url, 3);
    let runner = device.runner(keeps.clone());
    runner.cycle().await.unwrap();
    eventually("the runs are going", || runner.active() == 3).await;
    assert_eq!(*keeps.prompts.lock().unwrap(), ["polled, and one more", "polled", "polled"]);
    assert!(hub.args("run_claim").iter().all(|a| a["run"] == true && a["answers"] == json!([])));
}

#[tokio::test]
async fn a_run_the_subscription_names_is_claimed_before_the_poll_which_takes_what_it_could_not() {
    let hub = FakeHub::start(|body, _| {
        let run = |id: &str| json!({ "id": id, "agent": "my-tool@dev", "prompt": id });
        let result = match (body["action"].as_str().unwrap(), body["args"]["id"].as_str()) {
            ("runner_poll", _) => json!({ "runs": [run("waits"), run("polled")], "cancelled": [] }),
            (_, Some("gone")) => {
                return Answer::Reply(404, json!({ "error": { "code": "not_found", "message": "No" } }))
            }
            (_, Some("waits")) => json!({ "won": false, "status": "queued" }),
            (_, Some(id)) => json!({ "won": true, "token": "t", "run": run(id) }),
            _ => json!({}),
        };
        Answer::Reply(200, json!({ "result": result }))
    })
    .await;
    let keeps = Arc::new(Keeps { permits: true, ..Keeps::default() });
    let device = Device::new(&hub.url, 4);
    let runner = device.runner(keeps.clone());
    let named = |id: &str, expires: f64, direct: bool| json!({ "id": id, "expiresAt": expires, "direct": direct });
    let mut queued = vec![named("gone", 9e15, true), named("waits", 9e15, true), named("named", 9e15, true)];
    queued.extend([named("late", 1.0, true), named("polled", 9e15, false)]);
    runner.watched(json!({ "queued": queued, "cancelled": [] }));
    runner.cycle().await.unwrap();
    eventually("both runs are going", || runner.active() == 2).await;
    let calls: Vec<Value> = {
        let calls = hub.calls.lock().unwrap();
        calls.iter().map(|c| c.body["args"].get("id").unwrap_or(&c.body["action"]).clone()).collect()
    };
    // Its permit to start goes before the poll too, on the connection that is open.
    assert_eq!(calls, ["gone", "waits", "named", "named", "runner_poll", "waits", "polled", "polled"]);
    assert_eq!(*keeps.started.lock().unwrap(), ["named", "polled"]);

    // It names them again until it hears that they are going: they are not claimed twice.
    runner.watched(json!({ "queued": [named("named", 9e15, true)], "cancelled": [] }));
    runner.cycle().await.unwrap();
    assert_eq!(hub.args("run_claim").iter().filter(|a| a["id"] == "named").count(), 1);
}

#[tokio::test]
async fn a_run_that_cannot_start_is_reported_failed_and_let_go_of() {
    let hub = FakeHub::start(|body, _| match body["action"].as_str().unwrap() {
        "runner_poll" => Answer::Reply(
            200,
            json!({ "result": { "runs": [{ "id": "r9", "agent": "my-tool@dev", "prompt": "p" }], "cancelled": [] } }),
        ),
        "run_claim" => Answer::Reply(
            200,
            json!({ "result": { "won": true, "token": "atlasrun_t", "level": "chat", "release": "atlasrel_s" } }),
        ),
        "run_update" => Answer::Reply(200, json!({ "result": { "status": "failed" } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let runner = device.runner(Arc::new(NoLaunch));
    runner.cycle().await.unwrap();
    eventually("the run is reported", || !hub.args("run_update").is_empty()).await;
    let expected = json!({
        "id": "r9", "nonce": hub.args("run_claim")[0]["nonce"], "status": "failed",
        "tail": "[atlas-runner] this krnld starts no runs", "release": "atlasrel_s",
    });
    assert_eq!(hub.args("run_update"), [expected]);
    assert_eq!(runner.active(), 0);
}

#[tokio::test]
async fn a_rejected_key_stops_the_loop() {
    let hub =
        FakeHub::start(|_, _| Answer::Reply(401, json!({ "error": { "code": "unauthorized", "message": "Bad key" } })))
            .await;
    let device = Device::new(&hub.url, 1);
    let runner = device.runner(Arc::new(NoLaunch));
    let ended = tokio::time::timeout(Duration::from_secs(10), runner.run_loop()).await.expect("the loop went on");
    assert_eq!(ended.unwrap_err().to_string(), "the key was rejected; make a new one in Settings → Agents");
    assert_eq!(hub.args("runner_poll").len(), 1);
}

#[tokio::test]
async fn health_says_starting_then_idle_or_the_error_honestly() {
    let hub = FakeHub::start(|body, _| match body["action"].as_str().unwrap() {
        "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [], "cancelled": [], "update": null } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let runner = device.runner_once(Arc::new(NoLaunch), true);
    assert_eq!(runner.health(), Health::Starting);
    tokio::time::timeout(Duration::from_secs(10), runner.run_loop()).await.unwrap().unwrap();
    assert_eq!(runner.health(), Health::Idle);
    runner.stop();
    assert_eq!(runner.health(), Health::Stopped);

    let refused =
        FakeHub::start(|_, _| Answer::Reply(401, json!({ "error": { "code": "unauthorized", "message": "Bad key" } })))
            .await;
    let device = Device::new(&refused.url, 1);
    let runner = device.runner(Arc::new(NoLaunch));
    tokio::time::timeout(Duration::from_secs(10), runner.run_loop()).await.unwrap().unwrap_err();
    assert_eq!(
        runner.health(),
        Health::Error { error: "the key was rejected; make a new one in Settings → Agents".into() }
    );
    krnld::runner::write_health(&runner.status_path(), &runner.health());
    let said: Value = serde_json::from_slice(&std::fs::read(runner.status_path()).unwrap()).unwrap();
    assert_eq!(said["revoked"], true);
    assert_eq!(said["state"], "error", "{said}");

    let down = FakeHub::start(|_, _| Answer::Reply(503, json!({ "error": { "message": "down" } }))).await;
    let device = Device::new(&down.url, 1);
    let runner = device.runner_once(Arc::new(NoLaunch), true);
    tokio::time::timeout(Duration::from_secs(10), runner.run_loop()).await.unwrap().unwrap();
    let Health::Error { error } = runner.health() else { panic!("{:?}", runner.health()) };
    assert!(error.starts_with(&format!("{} does not answer", down.url)), "{error}");
}

#[tokio::test]
async fn once_waits_for_a_run_it_is_still_starting() {
    let hub = one_run_and_a_lost_report().await;
    let device = Device::new(&hub.url, 1);
    let slow = Arc::new(Slow::new(false, true));
    let runner = device.runner_once(slow.clone(), true);
    let looping = tokio::spawn({
        let runner = runner.clone();
        async move { runner.run_loop().await }
    });
    tokio::time::timeout(Duration::from_secs(10), async {
        // The claim holds krnld open even before the launch completes.
        slow.launching.notified().await;
        assert_eq!(hub.args("run_claim").len(), 1);
        assert_eq!((runner.active(), slow.works.load(Ordering::SeqCst)), (0, 1));
        assert!(!looping.is_finished());
        slow.resume.notify_one();
        // The loop must still own the work while it waits for the run to end.
        slow.running.notified().await;
        assert_eq!((runner.active(), runner.busy(), slow.works.load(Ordering::SeqCst)), (1, 1, 1));
        assert!(!looping.is_finished());
        slow.finish.notify_one();
        looping.await.unwrap().unwrap();
    })
    .await
    .unwrap();
    assert_eq!(*slow.ended.lock().unwrap(), ["r1"]);
    assert_eq!((runner.busy(), slow.works.load(Ordering::SeqCst)), (0, 0));
}

#[tokio::test]
async fn once_and_the_hold_on_krnld_last_until_a_refused_runs_report_has_gone() {
    let hub = one_run_and_a_lost_report().await;
    let device = Device::new(&hub.url, 1);
    let slow = Arc::new(Slow::new(true, true));
    let runner = device.runner_once(slow.clone(), true);
    tokio::time::timeout(Duration::from_secs(20), runner.run_loop()).await.unwrap().unwrap();
    // The first report was lost and sent again (after 2 s) before the loop ended.
    let reports = hub.args("run_update");
    assert_eq!(reports.len(), 2);
    assert_eq!(
        reports[1],
        json!({
            "id": "r1", "nonce": hub.args("run_claim")[0]["nonce"], "status": "failed", "tail": "[atlas-runner] no room",
        })
    );
    assert_eq!((runner.busy(), slow.works.load(Ordering::SeqCst)), (0, 0));
}

// TS: atlas-runner.mjs cycle's `updateRequested(r.update)` and claim loop's `pendingKit?.pressed`
// (KOB-246): an Update press the hub reports goes to krnld's own updates, once, and while a
// release someone pressed Update for waits to go in, no new run is claimed.
#[tokio::test]
async fn an_update_press_goes_to_krnlds_updates_once_and_new_runs_wait_while_it_holds_them() {
    let hub = FakeHub::start(|body, _| match body["action"].as_str().unwrap() {
        "runner_poll" => Answer::Reply(
            200,
            json!({ "result": { "runs": [{ "id": "r1", "agent": "my-tool@dev", "prompt": "p" }], "cancelled": [], "update": 1762500000000.0 } }),
        ),
        "run_claim" => won(),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let updates = Arc::new(krnld::update::Updates::new(&device.dir, true));
    let runner = device.runner(Arc::new(Keeps::default()));
    runner.set_updates(updates.clone());
    updates.hold_runs(true);
    runner.cycle().await.unwrap();
    assert!(hub.args("run_claim").is_empty(), "new runs wait for the update");
    // The press is kept pending for the updater. The same press again is not new.
    assert!(!updates.requested(1762500000000.0));
    assert_eq!(std::fs::read_to_string(device.dir.join("update-request")).unwrap(), "-1762500000000");
    updates.hold_runs(false);
    runner.cycle().await.unwrap();
    assert_eq!(hub.args("run_claim").len(), 1);
}

#[tokio::test]
async fn no_run_is_claimed_while_krnld_is_being_replaced() {
    let hub = one_run_and_a_lost_report().await;
    let device = Device::new(&hub.url, 1);
    let runner = device.runner(Arc::new(Slow::new(false, false)));
    runner.cycle().await.unwrap();
    assert!(hub.args("run_claim").is_empty());
    assert_eq!(runner.busy(), 0);
}

#[tokio::test]
async fn a_cancellation_during_launch_reaches_the_entry_as_soon_as_it_is_registered() {
    let hub = FakeHub::start(|body, n| match body["action"].as_str().unwrap() {
        "runner_poll" if n == 0 => Answer::Reply(
            200,
            json!({ "result": { "runs": [{ "id": "r1", "agent": "my-tool@dev", "prompt": "p" }], "cancelled": [] } }),
        ),
        "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [], "cancelled": ["r1"] } })),
        "run_claim" => won(),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let start = Arc::new(tokio::sync::Notify::new());
    let launcher = Arc::new(Stoppable { start: Some(start.clone()), ..Stoppable::default() });
    let runner = device.runner(launcher.clone());
    runner.cycle().await.unwrap();
    assert_eq!(runner.active(), 0);
    runner.cycle().await.unwrap();
    start.notify_one();

    eventually("the cancellation stops the newly registered run", || runner.busy() == 0).await;
    assert_eq!(*launcher.stopped.lock().unwrap(), [("r1".to_string(), Stop::Cancelled)]);
    assert_eq!(hub.args("run_claim").len(), 1);
}

#[tokio::test]
async fn shutdown_stops_every_run_and_waits_for_them_to_end() {
    let hub = one_run_and_a_lost_report().await;
    let device = Device::new(&hub.url, 1);
    let launcher = Arc::new(Stoppable::default());
    let runner = device.runner(launcher.clone());
    runner.cycle().await.unwrap();
    eventually("the run is going", || runner.active() == 1).await;
    tokio::time::timeout(Duration::from_secs(5), runner.shutdown()).await.expect("shutdown waited for the run");
    assert_eq!(*launcher.stopped.lock().unwrap(), [("r1".to_string(), Stop::Stopped)]);
    assert_eq!(runner.busy(), 0);
    // Stopped: the loop ends, and claims nothing more.
    tokio::time::timeout(Duration::from_secs(5), runner.run_loop()).await.unwrap().unwrap();
    assert_eq!(hub.args("run_claim").len(), 1);
}

// KOB-415: the hub is down while the runner shuts down, which gives up and exits before the
// report of a held run, with its release secret, has been answered. The next runner sends it.
#[tokio::test]
async fn a_last_report_the_hub_never_answered_is_sent_when_the_runner_next_starts() {
    let up = Arc::new(AtomicBool::new(false));
    let on = up.clone();
    let hub = FakeHub::start(move |body, _| {
        if !on.load(Ordering::SeqCst) {
            return Answer::Drop;
        }
        match body["action"].as_str().unwrap() {
            "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [], "cancelled": [] } })),
            "run_update" => Answer::Reply(200, json!({ "result": { "status": "failed" } })),
            other => panic!("unexpected {other}"),
        }
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let first = Hub::new(load_config(&device.config).unwrap()).unwrap();
    let run: Run = serde_json::from_value(json!({ "id": "r/1", "agent": "my-tool@dev", "prompt": "p" })).unwrap();
    let claim = Claim {
        won: true,
        release: Some("release-secret".into()),
        nonce: Some("original-attempt".into()),
        ..Claim::default()
    };
    let report = Report { status: "failed".into(), tail: "[atlas-runner] runner stopped".into(), ..Report::default() };
    let sending = tokio::time::timeout(Duration::from_millis(500), first.final_report(&run, &claim, report, true));
    assert!(sending.await.is_err(), "the hub is down, so the report is still being sent");
    drop(first);
    let reports = device.dir.join(".agent.json.krnld/reports");
    let kept = reports.join("r_1.json");
    assert_eq!(std::fs::metadata(&kept).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::metadata(&reports).unwrap().permissions().mode() & 0o777, 0o700);
    assert_eq!(hub.args("run_update").len(), 1);
    // Beside it: a file that is not a report, one whose report is not an update, and one kept
    // for another hub, before the config was changed to this one. None is sent or removed.
    std::fs::write(reports.join("notes.json"), "not a report").unwrap();
    let bad = json!({ "url": hub.url, "device": "dev", "id": "r3", "report": "bad" });
    std::fs::write(reports.join("r3.json"), bad.to_string()).unwrap();
    let other = json!({ "url": "https://elsewhere.example", "device": "dev", "id": "r2", "report": { "status": "done", "tail": "" } });
    std::fs::write(reports.join("r2.json"), other.to_string()).unwrap();
    // A report from an older runner, kept before a device key was rotated, cannot name its attempt.
    let legacy = json!({ "url": hub.url, "device": "dev", "id": "r4", "report": { "status": "done", "tail": "" } });
    std::fs::write(reports.join("r4.json"), legacy.to_string()).unwrap();

    up.store(true, Ordering::SeqCst);
    let runner = device.runner_once(Arc::new(NoLaunch), true);
    tokio::time::timeout(Duration::from_secs(10), runner.run_loop()).await.unwrap().unwrap();
    let sent = hub.args("run_update");
    assert_eq!(sent.len(), 2);
    assert_eq!(
        sent[1],
        json!({ "id": "r/1", "status": "failed", "tail": "[atlas-runner] runner stopped",
            "release": "release-secret", "nonce": "original-attempt" })
    );
    assert_eq!(hub.args("runner_poll").len(), 1);
    assert!(!kept.exists(), "a report the hub has answered is not kept");
    for left in ["notes.json", "r2.json", "r3.json", "r4.json"] {
        assert!(reports.join(left).exists(), "{left}");
    }
    // Nothing is sent twice by a runner after that.
    let again = device.runner_once(Arc::new(NoLaunch), true);
    again.run_loop().await.unwrap();
    assert_eq!(hub.args("run_update").len(), 2);
}

// TS: hub/tests/atlas-runner.test.ts, durable Update with an unsent report (KOB-480).
#[tokio::test]
async fn a_failed_saved_report_does_not_block_polling_or_update_presses() {
    let hub = FakeHub::start(|body, n| match body["action"].as_str().unwrap() {
        "run_update" => Answer::Reply(503, json!({ "error": { "message": "Reports are down" } })),
        "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [], "cancelled": [], "update": n + 2 } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let mut runner = device.runner_once(Arc::new(NoLaunch), false);
    Arc::get_mut(&mut runner).unwrap().timing.idle_poll = Duration::from_millis(75);
    let reports = device.claims().parent().unwrap().join("reports");
    std::fs::create_dir(&reports).unwrap();
    let kept = reports.join("old.json");
    let record = json!({ "url": hub.url, "device": "dev", "id": "old",
        "report": { "nonce": "original", "status": "failed", "tail": "old report" } });
    std::fs::write(&kept, record.to_string()).unwrap();
    let request = device.dir.join("update-request");
    std::fs::write(&request, "-1").unwrap();
    runner.set_updates(Arc::new(krnld::update::Updates::new(&device.dir, false)));
    let task = tokio::spawn({
        let runner = runner.clone();
        async move { runner.run_loop().await }
    });
    eventually("a later poll and report retry happen", || {
        hub.args("run_update").len() >= 2
            && std::fs::read_to_string(&request).is_ok_and(|text| text.parse::<i32>().is_ok_and(|at| at <= -3))
    })
    .await;
    runner.stop();
    task.await.unwrap().unwrap();
    assert!(kept.exists());
}

// TS: hub/tests/atlas-runner.test.ts, saved report replay retries while polling fails (KOB-480).
#[tokio::test]
async fn saved_report_replay_retries_during_poll_backoff() {
    use std::sync::atomic::AtomicUsize;
    let attempts = AtomicUsize::new(0);
    let hub = FakeHub::start(move |body, _| match body["action"].as_str().unwrap() {
        "run_update" if attempts.fetch_add(1, Ordering::SeqCst) == 0 => Answer::Drop,
        "run_update" => Answer::Reply(200, json!({ "result": { "status": "failed" } })),
        "runner_poll" => Answer::Reply(503, json!({ "error": { "message": "Polling unavailable" } })),
        other => panic!("unexpected {other}"),
    })
    .await;
    let device = Device::new(&hub.url, 1);
    let mut runner = device.runner_once(Arc::new(NoLaunch), false);
    Arc::get_mut(&mut runner).unwrap().timing.idle_poll = Duration::from_millis(50);
    let reports = device.claims().parent().unwrap().join("reports");
    std::fs::create_dir(&reports).unwrap();
    let kept = reports.join("old.json");
    let report = json!({ "nonce": "original", "status": "failed", "tail": "old report", "retain": true });
    let record = json!({ "url": hub.url, "device": "dev", "id": "old", "report": report });
    std::fs::write(&kept, record.to_string()).unwrap();
    let task = tokio::spawn({
        let runner = runner.clone();
        async move { runner.run_loop().await }
    });
    eventually("the saved report is accepted during poll backoff", || !kept.exists()).await;
    runner.stop();
    task.await.unwrap().unwrap();
    let mut expected = report;
    expected["id"] = json!("old");
    assert_eq!(hub.args("run_update"), [expected.clone(), expected]);
    assert_eq!(hub.args("runner_poll").len(), 1);
}
