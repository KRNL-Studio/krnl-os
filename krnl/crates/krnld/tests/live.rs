//! The runner's live subscription against a KRNL OS core of the test's own on 127.0.0.1: a run
//! queued in KRNL OS wakes the runner over the websocket, though it would not poll for an hour, and
//! after the core stops and starts again (a new process, new secrets, the same database and port)
//! the runner connects again, renews its pass, resubscribes, and is woken for the next run.
//! Polling stays the fallback: tests/runner.rs runs the loop against a stand-in hub that has no
//! live updates.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use krnl_api::{App, Identity};
use krnl_store::Store;
use krnld::runner::{load_config, Active, Claim, Hub, Launch, Launcher, Run, Runner, Started, Stop};
use serde_json::{json, Value};

/// A core of its own in a runtime of its own, so stopping it closes every connection it has, as a
/// desktop app that quits does.
struct Core {
    port: u16,
    token: String,
    stop: Option<std::sync::mpsc::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Core {
    /// Serves the database at `db` on `port` (0 picks one).
    fn start(db: &Path, port: u16) -> Core {
        let db = db.to_owned();
        let (said, heard) = std::sync::mpsc::channel();
        let (stop, stopped) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
            let store = Store::open(&db, &[7u8; 32]).unwrap();
            let me = Identity { token_identifier: "local|tester".into(), name: "Tester".into(), email: String::new() };
            let app = Arc::new(App::new(store, me, None));
            let token = app.token.clone();
            let (port, _task) = rt.block_on(krnl_api::serve(app, port)).unwrap();
            said.send((port, token)).unwrap();
            let _ = stopped.recv();
            rt.shutdown_timeout(Duration::from_secs(5));
        });
        let (port, token) = heard.recv().unwrap();
        Core { port, token, stop: Some(stop), thread: Some(thread) }
    }

    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Stops it: every connection to it is closed.
    async fn stop(&mut self) {
        drop(self.stop.take());
        let thread = self.thread.take().unwrap();
        tokio::task::spawn_blocking(move || thread.join().unwrap()).await.unwrap();
    }

    /// One UI call, as the workspace's owner, over /api/rpc. Its value, or a panic with its error.
    async fn call(&self, kind: &str, path: &str, args: Value) -> Value {
        let body = json!({ "calls": [{ "kind": kind, "path": path, "args": args }] });
        let res = client()
            .post(format!("{}/api/rpc", self.url()))
            .bearer_auth(&self.token)
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .unwrap();
        assert!(res.status().is_success(), "{path}: HTTP {}", res.status());
        let out: Value = serde_json::from_slice(&res.bytes().await.unwrap()).unwrap();
        let result = &out["results"][0];
        assert_eq!(result["status"], "success", "{path}: {result}");
        result["value"].clone()
    }

    /// The device's agent once its runner has polled: runLimits:availability lists it.
    async fn agent_of(&self, ws: &str, device: &str) -> String {
        let at = Instant::now();
        loop {
            let agents =
                self.call("query", "runLimits:availability", json!({ "workspaceId": ws, "refreshAt": 0 })).await;
            let found = agents.as_array().into_iter().flatten().find(|a| a["device"] == device && a["runner"] == true);
            if let Some(a) = found {
                return a["agentId"].as_str().unwrap().into();
            }
            assert!(at.elapsed() < Duration::from_secs(30), "the runner never polled: {agents}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// runs:start for `agent`: the run's id.
    async fn start_run(&self, agent: &str, prompt: &str) -> String {
        let id = self.call("action", "runs:start", json!({ "agentId": agent, "prompt": prompt })).await;
        id.as_str().unwrap_or_else(|| id["runId"].as_str().unwrap()).to_owned()
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        drop(self.stop.take());
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn client() -> reqwest::Client {
    // reqwest's rustls, as krnld builds it, needs a provider named: ring, as krnld's own.
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(30)).build().unwrap()
}

/// A folder of the test's own, removed when the test ends.
struct Temp(PathBuf);

impl Temp {
    fn new() -> Temp {
        let id = uuid::Uuid::now_v7().simple().to_string();
        let dir = std::env::temp_dir().join(format!("krnld-live-{}", &id[20..]));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        Temp(std::fs::canonicalize(dir).unwrap())
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A launcher whose runs keep going until the test ends, noting each run started.
#[derive(Default)]
struct Keeps {
    started: Mutex<Vec<String>>,
}

struct Going;

impl Active for Going {
    fn terminate(&self, _why: Stop) {}
}

impl Launcher for Keeps {
    fn launch(&self, _hub: Arc<Hub>, run: Run, _claim: Claim) -> Launch {
        self.started.lock().unwrap().push(run.id);
        Box::pin(async move { Ok(Started { run: Arc::new(Going), ended: Box::pin(std::future::pending()) }) })
    }
}

impl Keeps {
    async fn started(&self, id: &str, within: Duration) -> Duration {
        let at = Instant::now();
        while !self.started.lock().unwrap().iter().any(|r| r == id) {
            assert!(at.elapsed() < within, "run {id} was not started within {within:?}");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        at.elapsed()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_queued_run_wakes_the_runner_over_the_websocket_and_again_after_the_core_restarts() {
    let t = Temp::new();
    let db = t.0.join("krnl.db");
    let mut core = Core::start(&db, 0);
    core.call("mutation", "users:ensure", json!({})).await;
    let ws = core.call("mutation", "workspaces:create", json!({ "name": "Live test" })).await;
    let ws = ws.as_str().unwrap().to_owned();
    let made = core.call("mutation", "keys:create", json!({ "workspaceId": ws, "label": "lab" })).await;
    let cfg = t.0.join("kit/agent.json");
    std::fs::create_dir_all(cfg.parent().unwrap()).unwrap();
    let text = json!({
        "url": core.url(), "key": made["key"], "device": "lab", "maxConcurrent": 4,
        "agents": { "fake": { "cmd": ["/bin/true"] } },
    });
    std::fs::write(&cfg, text.to_string()).unwrap();
    std::fs::set_permissions(&cfg, std::fs::Permissions::from_mode(0o600)).unwrap();

    let launcher = Arc::new(Keeps::default());
    let mut runner = Runner::new(load_config(&cfg).unwrap(), launcher.clone()).unwrap();
    // It would not poll for an hour: only the subscription can wake it.
    runner.timing.idle_poll = Duration::from_secs(3600);
    runner.timing.poll = Duration::from_secs(3600);
    let runner = Arc::new(runner);
    let looping = tokio::spawn({
        let r = runner.clone();
        async move { r.run_loop().await }
    });
    let agent = core.agent_of(&ws, "lab").await;
    // The loop goes live once its first cycle has reached the hub; give it a moment to subscribe.
    tokio::time::sleep(Duration::from_secs(1)).await;
    let first = core.start_run(&agent, "first").await;
    let took = launcher.started(&first, Duration::from_secs(20)).await;
    println!("first run started {took:?} after it was queued");

    // The core quits and comes back on the same port: the socket drops, and the runner connects
    // again with a new pass (the new core's secret is new), and its watch is asked again.
    let port = core.port;
    core.stop().await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let core = Core::start(&db, port);
    let second = core.start_run(&agent, "second").await;
    let took = launcher.started(&second, Duration::from_secs(30)).await;
    println!("second run started {took:?} after it was queued, across a restart");

    runner.stop();
    tokio::time::timeout(Duration::from_secs(10), looping).await.expect("the loop ended").unwrap().unwrap();
}

/// A hub that never lets the live connection open, and that answers one poll with `failing` once two tries to connect
/// have been refused. What it is asked from that poll until the first try to connect after the next one.
async fn asked_while_failing(failing: u16) -> Vec<&'static str> {
    use axum::http::StatusCode;
    use axum::routing::{any, get, post};
    let asked: Arc<Mutex<Vec<&'static str>>> = Arc::default();
    let note = |what| {
        let asked = asked.clone();
        move || {
            asked.lock().unwrap().push(what);
            std::future::ready(StatusCode::SERVICE_UNAVAILABLE)
        }
    };
    let polled = asked.clone();
    let poll = move || {
        let mut asked = polled.lock().unwrap();
        let fails = !asked.contains(&"failed poll") && asked.iter().filter(|a| **a == "socket").count() == 2;
        asked.push(if fails { "failed poll" } else { "poll" });
        let status = if fails { StatusCode::from_u16(failing).unwrap() } else { StatusCode::OK };
        std::future::ready((status, axum::Json(json!({ "result": { "runs": [], "cancelled": [] } }))))
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let config = json!({ "realtime": { "url": url, "key": "local" } });
    let pass = json!({ "pass": { "token": "t", "expiresAt": 9e15 } });
    let hub = axum::Router::new()
        .route("/api/config", get(move || std::future::ready(axum::Json(config))))
        .route("/api/realtime-token", post(move || std::future::ready(axum::Json(pass))))
        .route("/api/rpc", post(note("query")))
        .route("/realtime/v1/websocket", any(note("socket")))
        .route("/api/agent", post(poll));
    tokio::spawn(async move { axum::serve(listener, hub).await.unwrap() });

    let t = Temp::new();
    let cfg = t.0.join("agent.json");
    let text = json!({ "url": url, "key": "atlas_test_0123456789abcdef", "device": "lab", "agents": { "fake": { "cmd": ["/bin/true"] } } });
    std::fs::write(&cfg, text.to_string()).unwrap();
    std::fs::set_permissions(&cfg, std::fs::Permissions::from_mode(0o600)).unwrap();
    let mut runner = Runner::new(load_config(&cfg).unwrap(), Arc::new(Keeps::default())).unwrap();
    runner.timing.idle_poll = Duration::from_millis(50);
    let looping = tokio::spawn(async move { Arc::new(runner).run_loop().await });
    let at = Instant::now();
    let asked = loop {
        let asked = asked.lock().unwrap().clone();
        let after = |from: usize, what| asked[from..].iter().position(|a| *a == what).map(|i| from + i);
        if let Some(failed) = after(0, "failed poll") {
            if let Some(socket) = after(failed, "poll").and_then(|answered| after(answered, "socket")) {
                break asked[failed..=socket].to_vec();
            }
        }
        assert!(at.elapsed() < Duration::from_secs(30), "not connected to again: {asked:?}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    looping.abort();
    asked
}

/// The next poll is 5 s after the one that failed. The socket and the query would each be tried again within 2 s.
#[tokio::test(flavor = "multi_thread")]
async fn a_hub_that_fails_is_only_polled_and_is_connected_to_once_it_answers() {
    let (asleep, gone) = tokio::join!(asked_while_failing(503), asked_while_failing(404));
    for asked in [asleep, gone] {
        assert_eq!(asked[..2], ["failed poll", "poll"], "{asked:?}");
    }
}
