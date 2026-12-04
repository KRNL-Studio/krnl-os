//! `krnld pair` and `krnld serve --runner` for the homes it paired, against KRNL OS cores of the
//! test's own on 127.0.0.1: a code from Agents > Connect a device (`keys:startPairing`) is traded
//! for a device key through `/api/pair`, the key is kept in a file only this account can read, and
//! one krnld then runs agents for two homes at once.
//!
//! No real Claude Code or Codex is ever run. PATH holds only the system's tools and, where a test
//! wants one, a stand-in `claude` that answers `auth status` and prints its prompt when run as an
//! agent. HOME is the test's own folder, so nothing in the machine's `~/.atlas`, `~/.claude.json`
//! or `~/.codex` is read.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use krnl_api::{App, Identity};
use krnl_store::Store;
use serde_json::{json, Value};

/// A core of the test's own, with one workspace its owner can make pairing codes in.
struct Core {
    url: String,
    token: String,
    ws: String,
    client: reqwest::Client,
    task: tokio::task::JoinHandle<()>,
}

impl Core {
    async fn start(root: &Path, name: &str) -> Core {
        let dir = root.join(format!("core-{name}"));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open_for_test(&dir.join("krnl.db"), &[7u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|tester".into(), name: "Tester".into(), email: String::new() };
        let app = Arc::new(App::new(store, me, None));
        let token = app.token.clone();
        let (port, task) = krnl_api::serve(app, 0).await.unwrap();
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(30)).build().unwrap();
        let mut core = Core { url: format!("http://127.0.0.1:{port}"), token, ws: String::new(), client, task };
        core.call("mutation", "users:ensure", json!({})).await;
        core.ws = core.call("mutation", "workspaces:create", json!({ "name": name })).await.as_str().unwrap().into();
        core
    }

    async fn call(&self, kind: &str, path: &str, args: Value) -> Value {
        let body = json!({ "calls": [{ "kind": kind, "path": path, "args": args }] });
        let res = self
            .client
            .post(format!("{}/api/rpc", self.url))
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

    /// A pairing code, as Agents > Connect a device makes one, and its pairing's id.
    async fn code(&self, label: &str) -> (String, String) {
        let r = self.call("mutation", "keys:startPairing", json!({ "workspaceId": self.ws, "label": label })).await;
        (r["code"].as_str().unwrap().into(), r["pairingId"].as_str().unwrap().into())
    }

    async fn agent_of(&self, device: &str) -> String {
        let at = Instant::now();
        loop {
            let agents =
                self.call("query", "runLimits:availability", json!({ "workspaceId": self.ws, "refreshAt": 0 })).await;
            let found = agents.as_array().into_iter().flatten().find(|a| a["device"] == device && a["runner"] == true);
            if let Some(a) = found {
                return a["agentId"].as_str().unwrap().into();
            }
            assert!(at.elapsed() < Duration::from_secs(30), "the runner never polled: {agents}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    async fn ended(&self, id: &str, within: Duration) -> Value {
        let at = Instant::now();
        loop {
            let runs = self.call("query", "runs:list", json!({ "workspaceId": self.ws })).await;
            let run = runs
                .as_array()
                .into_iter()
                .flatten()
                .find(|r| r["run"]["_id"] == id)
                .map_or(Value::Null, |r| r["run"].clone());
            if ["done", "failed", "cancelled"].contains(&run["status"].as_str().unwrap_or("")) {
                return run;
            }
            assert!(at.elapsed() < within, "the run never ended: {run}");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    async fn start_run(&self, agent: &str, prompt: &str) -> String {
        let id = self.call("action", "runs:start", json!({ "agentId": agent, "prompt": prompt })).await;
        id.as_str().unwrap_or_else(|| id["runId"].as_str().unwrap()).to_owned()
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A short folder of the test's own (krnld's socket is in it), removed when the test ends.
struct Temp(PathBuf);

impl Temp {
    fn new() -> Temp {
        let id = uuid::Uuid::now_v7().simple().to_string();
        let dir = std::env::temp_dir().join(format!("krnld-pr-{}", &id[20..]));
        std::fs::create_dir_all(dir.join("home")).unwrap();
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        Temp(std::fs::canonicalize(dir).unwrap())
    }

    fn dir(&self) -> PathBuf {
        self.0.join("krnld")
    }

    /// An executable script in the test's own `bin`, which is first on krnld's PATH.
    fn script(&self, name: &str, body: &str) -> PathBuf {
        let path = self.0.join("bin").join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    /// krnld with this test's HOME and a PATH of its `bin` and the system's tools only.
    fn krnld(&self, args: &[&str]) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(env!("CARGO_BIN_EXE_krnld"));
        cmd.args(args).arg("--dir").arg(self.dir());
        for name in ["ATLAS_CONFIG", "ATLAS_KEY", "ATLAS_URL", "ATLAS_RUN_TOKEN", "ATLAS_RUN_ID"] {
            cmd.env_remove(name);
        }
        cmd.env("HOME", self.0.join("home"))
            .env("PATH", format!("{}:/usr/bin:/bin", self.0.join("bin").display()))
            .env("ATLAS_RUNNER_IDLE_MS", "1500")
            .env("ATLAS_RUNNER_POLL_MS", "1500")
            .env("KRNLD_LOG", "krnld=info")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        cmd
    }

    async fn run(&self, args: &[&str]) -> (bool, String, String) {
        let out = tokio::time::timeout(Duration::from_secs(60), self.krnld(args).output()).await.unwrap().unwrap();
        let said = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
        (out.status.success(), said(&out.stdout), said(&out.stderr))
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A harmless stand-in for an agent CLI: prints the run it was given and exits 0.
const STAND_IN: &str = "printf 'stand-in got a prompt for run %s as %s\\n' \"$ATLAS_RUN_ID\" \"$ATLAS_AGENT\"";

fn mode(path: &Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

async fn wait_for_state(status: &Path, want: &str) -> Value {
    let at = Instant::now();
    loop {
        let said: Value =
            std::fs::read(status).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
        if said["state"] == want {
            return said;
        }
        assert!(at.elapsed() < Duration::from_secs(30), "{} never said {want}: {said}", status.display());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn one_krnld_pairs_with_two_homes_and_runs_agents_for_both() {
    let t = Temp::new();
    let (local, hosted) = (Core::start(&t.0, "Local").await, Core::start(&t.0, "Second").await);
    let agent = t.script("stand-in", STAND_IN);
    let agent_arg = format!("agent={}", agent.display());
    for core in [&local, &hosted] {
        let (code, pairing) = core.code("lab").await;
        let (ok, out, err) = t.run(&["pair", &core.url, &code, "--device", "lab", "--agent", &agent_arg]).await;
        assert!(ok, "{out}\n{err}");
        let ws = if core.url == local.url { "Local" } else { "Second" };
        assert!(out.contains(&format!("✓ connected to {ws} as lab")), "{out}");
        assert!(out.contains("· claude-code@lab: not installed"), "{out}");
        assert!(out.contains("✓ agent@lab: runs "), "{out}");
        // The setup page sees the device arrive.
        let seen = core.call("query", "keys:pairing", json!({ "pairingId": pairing })).await;
        assert_eq!(seen["state"], "connected", "{seen}");
    }
    // One config per home, keys this account's alone.
    let homes = t.dir().join("state/homes");
    assert_eq!(mode(&homes), 0o700);
    let mut files: Vec<String> = std::fs::read_dir(&homes)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    files.sort();
    let port = |c: &Core| c.url.rsplit(':').next().unwrap().to_owned();
    let mut expected = vec![format!("127.0.0.1-{}.json", port(&local)), format!("127.0.0.1-{}.json", port(&hosted))];
    expected.sort();
    assert_eq!(files, expected);
    for f in &files {
        let path = homes.join(f);
        assert_eq!(mode(&path), 0o600, "{f}");
        let cfg: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(cfg["key"].as_str().unwrap().len() >= 20, "{cfg}");
        assert_eq!(cfg["agents"]["agent"]["cmd"], json!([agent.to_string_lossy(), "{prompt}"]), "{cfg}");
    }
    let (ok, out, _) = t.run(&["homes"]).await;
    assert!(ok);
    assert!(out.contains(&format!("{} (Local) as lab: not running", local.url)), "{out}");
    assert!(out.contains(&format!("{} (Second) as lab: not running", hosted.url)), "{out}");

    // One krnld runs agents for both homes.
    let mut serve = t.krnld(&["serve", "--runner"]).spawn().unwrap();
    for core in [&local, &hosted] {
        let agent = core.agent_of("lab").await;
        let run = core.start_run(&agent, "say hello").await;
        let ended = core.ended(&run, Duration::from_secs(60)).await;
        assert_eq!(ended["status"], "done", "{ended}");
        let tail = ended["tail"].as_str().unwrap();
        assert!(tail.contains(&format!("stand-in got a prompt for run {run} as agent@lab")), "{tail}");
    }
    for f in &files {
        let status = homes.join(format!(".{f}.krnld/status.json"));
        let said = wait_for_state(&status, "idle").await;
        assert_eq!(said["pid"], serve.id().unwrap(), "{said}");
    }
    let (_, out, _) = t.run(&["homes", "--json"]).await;
    let listed: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 2, "{listed}");
    assert!(listed.as_array().unwrap().iter().all(|h| h["health"]["state"] == "idle"), "{listed}");
    assert!(!out.contains("\"key\""), "the listing shows no key: {out}");

    // TERM: the runners stop and say so.
    // SAFETY: kill(2) on the krnld this test started, which it has not reaped yet.
    unsafe { libc::kill(serve.id().unwrap() as i32, libc::SIGTERM) };
    let status = tokio::time::timeout(Duration::from_secs(40), serve.wait()).await.unwrap().unwrap();
    assert!(status.success(), "{status}");
    for f in &files {
        wait_for_state(&homes.join(format!(".{f}.krnld/status.json")), "stopped").await;
    }

    // Forgetting one home leaves the other.
    let (ok, out, _) = t.run(&["unpair", &hosted.url]).await;
    assert!(ok, "{out}");
    let (_, out, _) = t.run(&["homes"]).await;
    assert!(out.contains(&local.url) && !out.contains(&hosted.url), "{out}");
}

#[tokio::test(flavor = "multi_thread")]
async fn pairing_again_keeps_the_folders_and_finds_a_signed_in_claude() {
    let t = Temp::new();
    let core = Core::start(&t.0, "Local").await;
    let projects = t.0.join("code");
    std::fs::create_dir_all(&projects).unwrap();
    let agent = t.script("stand-in", STAND_IN);
    let (code, _) = core.code("lab").await;
    let agent_arg = format!("agent={}", agent.display());
    let projects_arg = projects.to_string_lossy().into_owned();
    let (ok, out, err) =
        t.run(&["pair", &core.url, &code, "--device", "lab", "--agent", &agent_arg, "--projects", &projects_arg]).await;
    assert!(ok, "{out}\n{err}");
    // A stand-in claude: signed in, and it never starts a session here.
    let mark = t.0.join("claude-ran");
    t.script(
        "claude",
        &format!(
            "if [ \"$1\" = auth ] && [ \"$2\" = status ]; then echo '{{\"loggedIn\": true}}'; exit 0; fi\ntouch {}",
            mark.display()
        ),
    );
    let (code, _) = core.code("lab").await;
    let (ok, out, err) = t.run(&["pair", &format!("{}/", core.url), &code, "--device", "lab"]).await;
    assert!(ok, "{out}\n{err}");
    assert!(out.contains("✓ claude-code@lab: signed in"), "{out}");
    let port = core.url.rsplit(':').next().unwrap();
    let cfg: Value =
        serde_json::from_slice(&std::fs::read(t.dir().join(format!("state/homes/127.0.0.1-{port}.json"))).unwrap())
            .unwrap();
    assert_eq!(cfg["agents"]["claude-code"], json!({ "preset": "claude" }), "{cfg}");
    assert_eq!(cfg["agents"]["agent"]["cmd"][0], agent.to_string_lossy().as_ref(), "{cfg}");
    assert_eq!(cfg["dirs"], json!({ "default": projects_arg }), "{cfg}");
    assert_eq!(cfg["url"], core.url, "{cfg}");
    assert!(!mark.exists(), "pairing only asked claude whether it is signed in");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pairing_that_cannot_work_says_why_and_keeps_nothing() {
    let t = Temp::new();
    let core = Core::start(&t.0, "Local").await;
    // Nothing to run agents with.
    let (code, _) = core.code("lab").await;
    let (ok, _, err) = t.run(&["pair", &core.url, &code]).await;
    assert!(!ok);
    assert!(err.contains("neither Claude Code nor Codex is installed here"), "{err}");
    // A code the home does not know.
    let agent = t.script("stand-in", STAND_IN);
    let agent_arg = format!("agent={}", agent.display());
    let (ok, _, err) = t.run(&["pair", &core.url, "NOTACODE", "--agent", &agent_arg]).await;
    assert!(!ok);
    assert!(err.contains("did not pair this machine: That code is used or expired"), "{err}");
    // A paired device's agents are named after their tools.
    let (ok, _, err) = t.run(&["pair", &core.url, &code, "--agent", &format!("fake={}", agent.display())]).await;
    assert!(!ok);
    assert!(err.contains("a device's agent is named after its tool: one of claude-code, claude, codex"), "{err}");
    // A key never crosses the network in the clear.
    let (ok, _, err) = t.run(&["pair", "http://192.0.2.1:8080", "CODE", "--agent", &agent_arg]).await;
    assert!(!ok);
    assert!(err.contains("plain http"), "{err}");
    assert!(!t.dir().join("state/homes").exists() || krnld::homes::list(&t.dir().join("state")).is_empty());
    // And with nothing paired, the runner has nothing to run for.
    let (ok, _, err) = t.run(&["serve", "--runner"]).await;
    assert!(!ok);
    assert!(err.contains("no KRNL OS is paired here yet"), "{err}");
    let (ok, _, err) = t.run(&["serve", "--runner", "--home", &core.url]).await;
    assert!(!ok);
    assert!(err.contains(&format!("this machine is not paired with {}", core.url)), "{err}");
}
