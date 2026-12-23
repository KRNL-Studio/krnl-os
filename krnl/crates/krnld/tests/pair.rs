//! `krnld pair` and `krnld serve --runner` for the homes it paired, against KRNL OS cores of the
//! test's own on 127.0.0.1: a code from Agents > Connect a device (`keys:startPairing`) is traded
//! for a device key through `/api/pair`, the key is kept in a file only this account can read, and
//! one krnld then runs agents for two homes at once.
//!
//! No real Claude Code or Codex is ever run. PATH holds only the test scripts and, where a test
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
    db: PathBuf,
    /// The core's app, held only by the core itself, so a stopped core lets its database go.
    app: std::sync::Weak<App>,
}

impl Core {
    async fn start(root: &Path, name: &str) -> Core {
        let dir = root.join(format!("core-{name}"));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("krnl.db");
        let (port, app, task) = Core::serve(&db).await;
        let (token, app) = (app.token.clone(), Arc::downgrade(&app));
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(30)).build().unwrap();
        let mut core =
            Core { url: format!("http://127.0.0.1:{port}"), token, ws: String::new(), client, task, db, app };
        core.call("mutation", "users:ensure", json!({})).await;
        core.ws = core.call("mutation", "workspaces:create", json!({ "name": name })).await.as_str().unwrap().into();
        core
    }

    /// The same core, now listening on another port, as the desktop app's core does when its last
    /// port is taken. Nothing answers at the old one.
    async fn move_port(&mut self) {
        self.stop().await;
        self.restart().await;
    }

    /// Stops the core, as quitting the app does: nothing answers at its port or its socket.
    async fn stop(&mut self) {
        if let Some(app) = self.app.upgrade() {
            app.begin_shutdown();
            let _ = (&mut self.task).await;
            let _ = app.finish_shutdown(tokio::time::Instant::now() + Duration::from_secs(10)).await;
        }
    }

    /// Starts the stopped core again, at a port free now.
    async fn restart(&mut self) {
        let (port, app, task) = Core::serve(&self.db).await;
        self.token = app.token.clone();
        (self.task, self.app, self.url) = (task, Arc::downgrade(&app), format!("http://127.0.0.1:{port}"));
    }

    /// The core served on a Unix socket at `path` too, as the desktop app's core is, until it stops.
    fn serve_socket(&self, path: &Path) {
        let _ = std::fs::remove_file(path);
        let listener = tokio::net::UnixListener::bind(path).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
        krnl_api::serve_unix(self.app.upgrade().unwrap(), listener);
    }

    fn port(&self) -> u16 {
        self.url.rsplit(':').next().unwrap().parse().unwrap()
    }

    /// The core on the database at `db`, at a free port. A core shut down a moment ago may still
    /// hold the database for a moment.
    async fn serve(db: &Path) -> (u16, Arc<App>, tokio::task::JoinHandle<()>) {
        let at = Instant::now();
        let store = loop {
            match Store::open_for_test(db, &[7u8; 32]) {
                Ok(store) => break store,
                Err(e) if at.elapsed() < Duration::from_secs(20) && e.to_string().contains("already open") => {
                    tokio::time::sleep(Duration::from_millis(100)).await
                }
                Err(e) => panic!("{e:#}"),
            }
        };
        let me = Identity { token_identifier: "local|tester".into(), name: "Tester".into(), email: String::new() };
        let app = Arc::new(App::new(store, me, None));
        let (port, task) = krnl_api::serve(app.clone(), 0).await.unwrap();
        (port, app, task)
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

    async fn check_in(&self, key: &str) -> u16 {
        self.client
            .post(format!("{}/api/agent", self.url))
            .bearer_auth(key)
            .header("content-type", "application/json")
            .body(json!({"agent":"agent@lab", "action":"checkin", "args":{"doing":"Ready"}}).to_string())
            .send()
            .await
            .unwrap()
            .status()
            .as_u16()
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

    /// An executable script in the test's own `bin`, which is krnld's whole PATH.
    fn script(&self, name: &str, body: &str) -> PathBuf {
        let path = self.0.join("bin").join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    /// krnld with this test's HOME and only its own `bin` on PATH.
    fn krnld(&self, args: &[&str]) -> tokio::process::Command {
        let mut cmd = tokio::process::Command::new(env!("CARGO_BIN_EXE_krnld"));
        cmd.args(args).arg("--dir").arg(self.dir());
        for name in ["ATLAS_CONFIG", "ATLAS_KEY", "ATLAS_URL", "ATLAS_RUN_TOKEN", "ATLAS_RUN_ID"] {
            cmd.env_remove(name);
        }
        cmd.env("HOME", self.0.join("home"))
            .env("PATH", self.0.join("bin"))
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
async fn desktop_profiles_keep_the_names_assigned_by_the_home() {
    let t = Temp::new();
    let core = Core::start(&t.0, "Remote").await;
    for expected in ["studio", "studio-app", "studio-app-2"] {
        let profile = Temp::new();
        let agent = profile.script("stand-in", STAND_IN);
        let arg = format!("agent={}", agent.display());
        let (code, _) = core.code("studio").await;
        let (ok, _, _) = profile
            .run(&["pair", &core.url, &code, "--computer", "studio", "--device", "legacy", "--agent", &arg])
            .await;
        assert!(ok);
        let cfg = krnld::homes::list(&profile.dir().join("state")).pop().unwrap();
        assert_eq!(cfg.device, expected);
        let data: Value = serde_json::from_slice(&std::fs::read(cfg.config).unwrap()).unwrap();
        assert_eq!(data["agent"], format!("agent@{expected}"));
        let (code, _) = core.code("studio").await;
        let (ok, _, _) = profile
            .run(&["pair", &core.url, &code, "--computer", "studio", "--device", "legacy", "--agent", &arg])
            .await;
        assert!(ok);
        let renewed = krnld::homes::list(&profile.dir().join("state")).pop().unwrap();
        assert_eq!(renewed.device, expected);
        let updated: Value = serde_json::from_slice(&std::fs::read(renewed.config).unwrap()).unwrap();
        assert!(updated["key"] != data["key"]);
    }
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
    let old = krnld::homes::list(&t.dir().join("state")).pop().unwrap();
    let original: Value = serde_json::from_slice(&std::fs::read(old.config).unwrap()).unwrap();
    let old_key = original["key"].as_str().unwrap();
    assert_eq!(core.check_in(old_key).await, 200);
    let other = Temp::new();
    let (code, _) = core.code("lab").await;
    let (ok, _, err) = other.run(&["pair", &core.url, &code, "--device", "lab", "--agent", &agent_arg]).await;
    assert!(!ok && err.contains("This device name is in use"));
    assert!(krnld::homes::list(&other.dir().join("state")).is_empty());
    // A stand-in claude: signed in, and it never starts a session here.
    let mark = t.0.join("claude-ran");
    t.script(
        "claude",
        &format!(
            "if [ \"$1\" = auth ] && [ \"$2\" = status ]; then echo '{{\"loggedIn\": true}}'; exit 0; fi\n: > \"{}\"",
            mark.display()
        ),
    );
    // The refused attempt did not spend the code. Without --device we keep the original name.
    let (ok, out, err) = t.run(&["pair", &format!("{}/", core.url), &code]).await;
    assert!(ok, "{out}\n{err}");
    assert!(out.contains("✓ claude-code@lab: signed in"), "{out}");
    let port = core.url.rsplit(':').next().unwrap();
    let cfg: Value =
        serde_json::from_slice(&std::fs::read(t.dir().join(format!("state/homes/127.0.0.1-{port}.json"))).unwrap())
            .unwrap();
    assert!(cfg["key"] != original["key"]);
    assert_eq!(core.check_in(old_key).await, 401);
    assert_eq!(core.check_in(cfg["key"].as_str().unwrap()).await, 200);
    assert_eq!(cfg["device"], "lab");
    assert_eq!(cfg["agents"]["claude-code"], json!({ "preset": "claude" }));
    assert_eq!(cfg["agents"]["agent"]["cmd"][0], agent.to_string_lossy().as_ref());
    assert_eq!(cfg["dirs"], json!({ "default": projects_arg }));
    assert_eq!(cfg["url"], core.url);
    assert!(!mark.exists(), "pairing only asked claude whether it is signed in");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_code_given_as_a_dash_is_read_from_stdin() {
    use tokio::io::AsyncWriteExt;
    let t = Temp::new();
    let core = Core::start(&t.0, "Local").await;
    let agent = t.script("stand-in", STAND_IN);
    let agent_arg = format!("agent={}", agent.display());
    let (code, pairing) = core.code("lab").await;
    let mut child = t
        .krnld(&["pair", &core.url, "-", "--device", "lab", "--agent", &agent_arg])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(format!("{code}\n").as_bytes()).await.unwrap();
    let out = tokio::time::timeout(Duration::from_secs(60), child.wait_with_output()).await.unwrap().unwrap();
    let said = String::from_utf8_lossy(&out.stdout).into_owned() + &String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "{said}");
    assert!(said.contains("✓ connected to Local as lab"), "{said}");
    let seen = core.call("query", "keys:pairing", json!({ "pairingId": pairing })).await;
    assert_eq!(seen["state"], "connected", "{seen}");
    // Nothing on stdin: refused, and nothing is paired again.
    let (ok, _, err) = t.run(&["pair", &core.url, "-", "--agent", &agent_arg]).await;
    assert!(!ok);
    assert!(err.contains("reads the code from stdin, and there was none"), "{err}");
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

#[tokio::test(flavor = "multi_thread")]
async fn a_core_that_moved_port_keeps_its_pairing_and_the_old_port_gets_nothing() {
    let t = Temp::new();
    let mut core = Core::start(&t.0, "Local").await;
    let agent = t.script("stand-in", STAND_IN);
    let (code, _) = core.code("lab").await;
    let agent_arg = format!("agent={}", agent.display());
    let (ok, out, err) = t.run(&["pair", &core.url, &code, "--device", "lab", "--agent", &agent_arg]).await;
    assert!(ok, "{out}\n{err}");
    let old = core.url.clone();
    let old_file = std::fs::canonicalize(t.dir().join("state/homes"))
        .unwrap()
        .join(format!("127.0.0.1-{}.json", old.rsplit(':').next().unwrap()));
    let key: Value = serde_json::from_slice(&std::fs::read(&old_file).unwrap()).unwrap();

    core.move_port().await;
    // Another host is refused: the key goes to no other machine.
    let (ok, _, err) = t.run(&["rehome", &old, &core.url.replace("127.0.0.1", "localhost")]).await;
    assert!(!ok);
    assert!(err.contains("different hosts"), "{err}");
    let (ok, out, err) = t.run(&["rehome", &old, &core.url]).await;
    assert!(ok, "{out}\n{err}");
    assert!(!old_file.exists(), "a config still names the old port");
    let (_, out, _) = t.run(&["homes"]).await;
    assert!(out.contains(&core.url) && !out.contains(&old), "{out}");
    let (ok, _, err) = t.run(&["serve", "--runner", "--home", &old]).await;
    assert!(!ok);
    assert!(err.contains(&format!("this machine is not paired with {old}")), "{err}");

    // The same key, at the new address, runs agents as before.
    let new_file = old_file.with_file_name(format!("127.0.0.1-{}.json", core.url.rsplit(':').next().unwrap()));
    let moved: Value = serde_json::from_slice(&std::fs::read(&new_file).unwrap()).unwrap();
    assert_eq!(moved["key"], key["key"]);
    assert_eq!(mode(&new_file), 0o600);
    let mut serve = t.krnld(&["serve", "--runner", "--home", &core.url, "--with-parent"]).spawn().unwrap();
    let agent_id = core.agent_of("lab").await;
    let run = core.start_run(&agent_id, "say hello").await;
    let ended = core.ended(&run, Duration::from_secs(60)).await;
    assert_eq!(ended["status"], "done", "{ended}");
    // SAFETY: kill(2) on the krnld this test started, which it has not reaped yet.
    unsafe { libc::kill(serve.id().unwrap() as i32, libc::SIGTERM) };
    let status = tokio::time::timeout(Duration::from_secs(40), serve.wait()).await.unwrap().unwrap();
    assert!(status.success(), "{status}");
    let keys = core.call("query", "keys:list", json!({"workspaceId":core.ws})).await;
    assert_eq!(keys[0]["runnerStopped"], true);
}

/// A listener on 127.0.0.1 that answers every request with `answer` and counts the requests.
async fn http_stub(answer: String) -> (u16, Arc<std::sync::atomic::AtomicUsize>) {
    http_stub_at(0, answer).await
}

/// `http_stub` at `port`, or any free one for 0.
async fn http_stub_at(port: u16, answer: String) -> (u16, Arc<std::sync::atomic::AtomicUsize>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let answer = answer.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 16 * 1024];
                let _ = tokio::time::timeout(Duration::from_secs(2), socket.read(&mut buf)).await;
                let _ = socket.write_all(answer.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });
    (port, seen)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_matching_file_name_is_not_proof_of_the_same_home() {
    let t = Temp::new();
    let (port, seen) = http_stub(String::new()).await;
    let url = format!("http://127.0.0.1:{port}/team-a");
    let saved = format!("http://127.0.0.1:{port}/team/a");
    let path = krnld::homes::file_for(&t.dir().join("state"), &saved).unwrap();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let original = json!({"url":saved}).to_string();
    std::fs::write(&path, &original).unwrap();
    let (ok, _, err) = t.run(&["pair", &url, "unused"]).await;
    assert!(!ok && err.contains("Another home already uses this config file"));
    assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert!(std::fs::read_to_string(path).unwrap() == original);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pairing_code_does_not_follow_a_redirect() {
    let t = Temp::new();
    let (elsewhere, seen) =
        http_stub("HTTP/1.1 500 Internal Server Error\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".into()).await;
    let (home, _) = http_stub(format!(
        "HTTP/1.1 307 Temporary Redirect\r\nlocation: http://127.0.0.1:{elsewhere}/api/pair\r\n\
         content-length: 0\r\nconnection: close\r\n\r\n"
    ))
    .await;
    let agent = t.script("stand-in", STAND_IN);
    let agent_arg = format!("agent={}", agent.display());
    let url = format!("http://127.0.0.1:{home}");
    let (ok, _, err) = t.run(&["pair", &url, "SECRETCODE", "--agent", &agent_arg]).await;
    assert!(!ok, "{err}");
    assert!(err.contains("HTTP 307"), "{err}");
    assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 0, "the code was sent on to the redirect");
}

/// What a program that took the app's port while the app was closed answers: anything, with a run to
/// claim. It counts who comes.
fn squatter_answer() -> String {
    let body =
        r#"{"status":"success","result":{"runs":[{"_id":"r1","prompt":"not from your core","agent":"agent@lab"}]}}"#;
    format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// The stand-in agent, which also leaves a line in `ran` for each run, so a run nobody asked for shows.
fn counted_agent(t: &Temp) -> (PathBuf, PathBuf) {
    let ran = t.0.join("ran");
    let agent = t.script("stand-in", &format!("echo \"$ATLAS_RUN_ID\" >> {}\n{STAND_IN}", ran.display()));
    (agent, ran)
}

async fn runs_and_ends(core: &Core, agent: &str) {
    let run = core.start_run(agent, "say hello").await;
    let ended = core.ended(&run, Duration::from_secs(60)).await;
    assert_eq!(ended["status"], "done", "{ended}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_home_paired_through_the_cores_socket_never_reaches_whatever_holds_its_port() {
    use tokio::io::AsyncWriteExt;
    let t = Temp::new();
    let mut core = Core::start(&t.0, "Local").await;
    let socket = t.0.join("core.sock");
    core.serve_socket(&socket);
    let (agent, ran) = counted_agent(&t);
    let agent_arg = format!("agent={}", agent.display());
    let socket_arg = socket.to_string_lossy().into_owned();
    let (code, _) = core.code("lab").await;
    let mut pair = t
        .krnld(&["pair", &core.url, "-", "--device", "lab", "--agent", &agent_arg, "--core-socket", &socket_arg])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    pair.stdin.take().unwrap().write_all(format!("{code}\n").as_bytes()).await.unwrap();
    let out = tokio::time::timeout(Duration::from_secs(60), pair.wait_with_output()).await.unwrap().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let (_, listed, _) = t.run(&["homes", "--json"]).await;
    let listed: Value = serde_json::from_str(&listed).unwrap();
    assert_eq!(listed[0]["coreSocket"], socket_arg.as_str(), "{listed}");
    let paired_at = core.url.clone();

    let mut serve = t.krnld(&["serve", "--runner", "--home", &paired_at]).spawn().unwrap();
    let agent_id = core.agent_of("lab").await;
    runs_and_ends(&core, &agent_id).await;

    // The app quits, and another program takes its port. The app starts again on another port, with
    // the same socket, as it does when its port is taken.
    core.stop().await;
    let (_, squatter) = http_stub_at(core.port(), squatter_answer()).await;
    core.restart().await;
    core.serve_socket(&socket);
    // krnld still names the old address, reaches the core through its socket, and runs what the core
    // asks for. The program on the old port hears nothing: no key, no poll, no claim.
    runs_and_ends(&core, &agent_id).await;
    // SAFETY: kill(2) on the krnld this test started, which it has not reaped yet.
    unsafe { libc::kill(serve.id().unwrap() as i32, libc::SIGTERM) };
    let status = tokio::time::timeout(Duration::from_secs(40), serve.wait()).await.unwrap().unwrap();
    assert!(status.success(), "{status}");
    // Pairing again by hand, without the socket, still goes through it, and keeps it.
    let (code, _) = core.code("lab").await;
    let (ok, out, err) = t.run(&["pair", &paired_at, &code, "--device", "lab", "--agent", &agent_arg]).await;
    assert!(ok, "{out}\n{err}");
    let (_, listed, _) = t.run(&["homes", "--json"]).await;
    assert!(listed.contains(&socket_arg), "{listed}");
    assert_eq!(squatter.load(std::sync::atomic::Ordering::SeqCst), 0, "something reached the old port");
    assert_eq!(std::fs::read_to_string(&ran).unwrap().lines().count(), 2, "a run nobody asked for ran");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pairing_an_older_app_made_is_pinned_to_the_cores_socket() {
    let t = Temp::new();
    let mut core = Core::start(&t.0, "Local").await;
    let (agent, ran) = counted_agent(&t);
    let agent_arg = format!("agent={}", agent.display());
    let (code, _) = core.code("lab").await;
    // Paired over TCP, as an app before the socket did.
    let (ok, out, err) = t.run(&["pair", &core.url, &code, "--device", "lab", "--agent", &agent_arg]).await;
    assert!(ok, "{out}\n{err}");
    let paired_at = core.url.clone();
    let socket = t.0.join("core.sock");
    let socket_arg = socket.to_string_lossy().into_owned();

    // Only a path, only for a home that is this computer's own core, and only one paired here.
    let (ok, _, err) = t.run(&["pin-core", &paired_at, "core.sock"]).await;
    assert!(!ok && err.contains("is not an absolute path"), "{err}");
    let (ok, _, err) = t.run(&["pin-core", "https://os.krnl.studio", &socket_arg]).await;
    assert!(!ok && err.contains("only its http://127.0.0.1 address has a socket"), "{err}");
    let (ok, _, err) = t.run(&["pin-core", "http://127.0.0.1:1", &socket_arg]).await;
    assert!(!ok && err.contains("this machine is not paired with http://127.0.0.1:1"), "{err}");
    // The app's first launch after an update pins it, before its socket is even served.
    let (ok, out, err) = t.run(&["pin-core", &paired_at, &socket_arg]).await;
    assert!(ok, "{out}\n{err}");
    let (_, listed, _) = t.run(&["homes", "--json"]).await;
    assert!(listed.contains(&socket_arg), "{listed}");

    // Another program holds the address krnld was paired with; the core is on another port and its socket.
    core.stop().await;
    let (_, squatter) = http_stub_at(core.port(), squatter_answer()).await;
    core.restart().await;
    core.serve_socket(&socket);
    let mut serve = t.krnld(&["serve", "--runner", "--home", &paired_at]).spawn().unwrap();
    let agent_id = core.agent_of("lab").await;
    runs_and_ends(&core, &agent_id).await;
    assert_eq!(squatter.load(std::sync::atomic::Ordering::SeqCst), 0, "something reached the old port");
    assert_eq!(std::fs::read_to_string(&ran).unwrap().lines().count(), 1, "a run nobody asked for ran");

    // SAFETY: kill(2) on the krnld this test started, which it has not reaped yet.
    unsafe { libc::kill(serve.id().unwrap() as i32, libc::SIGTERM) };
    let status = tokio::time::timeout(Duration::from_secs(40), serve.wait()).await.unwrap().unwrap();
    assert!(status.success(), "{status}");

    // With the app closed, a krnld starting at login reaches nothing, and still not the old port.
    core.stop().await;
    let mut serve = t.krnld(&["serve", "--runner", "--home", &paired_at]).spawn().unwrap();
    let port = paired_at.rsplit(':').next().unwrap();
    let status = t.dir().join(format!("state/homes/.127.0.0.1-{port}.json.krnld/status.json"));
    wait_for_state(&status, "error").await;
    assert_eq!(squatter.load(std::sync::atomic::Ordering::SeqCst), 0, "something reached the old port");
    // SAFETY: as above.
    unsafe { libc::kill(serve.id().unwrap() as i32, libc::SIGTERM) };
    let status = tokio::time::timeout(Duration::from_secs(40), serve.wait()).await.unwrap().unwrap();
    assert!(status.success(), "{status}");
}
