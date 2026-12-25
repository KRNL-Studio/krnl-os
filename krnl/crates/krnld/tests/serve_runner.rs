//! `krnld serve --runner --config FILE` against a KRNL OS core of the test's own: a new database,
//! a workspace, a device key and the device's agent, all made here and served on 127.0.0.1. The
//! runner claims a run started in that workspace, runs a stand-in agent in a krnld terminal, and
//! reports how it ended; a TERM stops it cleanly. Nothing reaches os.krnl.studio, and the
//! machine's own `~/.atlas` is never read: HOME is the test's folder.
//!
//! Without `--runner`, `krnld serve` claims nothing, even with a config in `~/.atlas/agent.json`,
//! where the atlas-runner already on a device reads it (two runners would claim the same runs).
//!
//! `real_agent_in_a_terminal` (ignored) does the same with a real Claude Code or Codex CLI, named
//! by KRNLD_REAL_AGENT (claude or codex), signed in as the person running it. It is the check a
//! person runs once by hand; CI has neither CLI signed in.
#![cfg(unix)]

use std::ffi::OsStr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use krnl_api::{App, Identity};
use krnl_store::Store;
use serde_json::{json, Value};

/// A core of the test's own, on a port of 127.0.0.1, with one workspace and a device key in it.
struct Core {
    url: String,
    token: String,
    ws: String,
    key: String,
    key_id: String,
    client: reqwest::Client,
    task: tokio::task::JoinHandle<()>,
}

impl Core {
    async fn start(root: &Path, device: &str) -> Core {
        std::fs::create_dir_all(root.join("core")).unwrap();
        let store = Store::open_for_test(&root.join("core/krnl.db"), &[7u8; 32]).unwrap();
        let me = Identity { token_identifier: "local|tester".into(), name: "Tester".into(), email: String::new() };
        let app = Arc::new(App::new(store, me, None));
        let token = app.token.clone();
        let (port, task) = krnl_api::serve(app, 0).await.unwrap();
        // reqwest's rustls, as krnld builds it, needs a provider named: ring, as krnld's own.
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(30)).build().unwrap();
        let mut core = Core {
            url: format!("http://127.0.0.1:{port}"),
            token,
            ws: String::new(),
            key: String::new(),
            key_id: String::new(),
            client,
            task,
        };
        core.call("mutation", "users:ensure", json!({})).await;
        core.ws =
            core.call("mutation", "workspaces:create", json!({ "name": "Runner test" })).await.as_str().unwrap().into();
        let made = core.call("mutation", "keys:create", json!({ "workspaceId": core.ws, "label": device })).await;
        core.key = made["key"].as_str().unwrap().into();
        core.key_id = made["id"].as_str().unwrap().into();
        core
    }

    /// One UI call, as the workspace's owner, over /api/rpc. Its value, or a panic with its error.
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

    /// The device's agent once its runner has polled: runLimits:availability lists it.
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

    async fn run(&self, id: &str) -> Value {
        let runs = self.call("query", "runs:list", json!({ "workspaceId": self.ws })).await;
        let found = runs.as_array().into_iter().flatten().find(|r| r["run"]["_id"] == id);
        let mut run = found.map_or(Value::Null, |r| r["run"].clone());
        if run["tailCut"] == true {
            run["tail"] = self.call("query", "runs:output", json!({ "runId": id })).await["tail"].take();
        }
        run
    }

    /// Waits until run `id` has ended, and returns it.
    async fn ended(&self, id: &str, within: Duration) -> Value {
        let at = Instant::now();
        loop {
            let run = self.run(id).await;
            if ["done", "failed", "cancelled"].contains(&run["status"].as_str().unwrap_or("")) {
                return run;
            }
            assert!(at.elapsed() < within, "the run never ended: {run}");
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A folder of the test's own in the temporary folder, removed when the test ends. Its name is
/// short: krnld's socket is in it, and a socket's path has room for 104 bytes on macOS, whose
/// temporary folder takes half of them.
struct Temp(PathBuf);

impl Temp {
    fn new() -> Temp {
        let id = uuid::Uuid::now_v7().simple().to_string();
        let dir = std::env::temp_dir().join(format!("krnld-sr-{}", &id[20..]));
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

fn write_private(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

/// A krnld serving from `root`, stopped with TERM (then KILL) when dropped.
struct Krnld {
    child: tokio::process::Child,
    dir: PathBuf,
}

impl Krnld {
    fn start(root: &Path, home: &Path, args: &[&str]) -> Krnld {
        Krnld::start_with(root, home, args, &[])
    }

    fn start_with(root: &Path, home: &Path, args: &[&str], env: &[(&str, &OsStr)]) -> Krnld {
        let dir = root.join("krnld");
        let mut cmd = tokio::process::Command::new(env!("CARGO_BIN_EXE_krnld"));
        cmd.arg("serve").arg("--dir").arg(&dir).args(args);
        for name in ["ATLAS_CONFIG", "ATLAS_KEY", "ATLAS_URL", "ATLAS_RUN_TOKEN", "ATLAS_RUN_ID"] {
            cmd.env_remove(name);
        }
        cmd.env("HOME", home)
            // Polls every 1.5 s: quick, and within the agent API's 60 reads a minute.
            .env("ATLAS_RUNNER_IDLE_MS", "1500")
            .env("ATLAS_RUNNER_POLL_MS", "1500")
            .env("KRNLD_LOG", "krnld=info")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        for (k, v) in env {
            cmd.env(k, v);
        }
        Krnld { child: cmd.spawn().unwrap(), dir }
    }

    /// TERM, as a service manager stops it, and how it exited.
    async fn stop(&mut self) -> std::process::ExitStatus {
        let pid = self.child.id().unwrap() as i32;
        // SAFETY: kill(2) on the krnld this test started, which it has not reaped yet.
        unsafe { libc::kill(pid, libc::SIGTERM) };
        tokio::time::timeout(Duration::from_secs(40), self.child.wait()).await.expect("krnld stopped").unwrap()
    }

    /// `krnld ls` against it, one line per session, once it answers.
    async fn sessions(&self) -> String {
        let at = Instant::now();
        loop {
            let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_krnld"))
                .arg("ls")
                .arg("--dir")
                .arg(&self.dir)
                .output()
                .await
                .unwrap();
            if out.status.success() {
                return String::from_utf8(out.stdout).unwrap();
            }
            assert!(at.elapsed() < Duration::from_secs(10), "{}", String::from_utf8_lossy(&out.stderr));
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

/// The device's config, with `agents` as given, beside a runs folder of its own.
fn config(kit: &Path, core: &Core, device: &str, agents: Value) -> PathBuf {
    let path = kit.join("agent.json");
    let cfg = json!({ "url": core.url, "key": core.key, "device": device, "agents": agents, "maxConcurrent": 1, "timeoutMinutes": 5 });
    write_private(&path, &cfg.to_string());
    path
}

#[tokio::test(flavor = "multi_thread")]
async fn serve_with_the_runner_runs_a_started_run_in_a_terminal_and_reports_it() {
    let t = Temp::new();
    let home = t.0.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let core = Core::start(&t.0, "lab").await;
    // A stand-in agent CLI: it reads its prompt as an argument, prints it and what it was given
    // to reach KRNL OS with, and exits 0.
    let agent = "printf 'agent got: %s\\n' \"$1\"; printf 'run %s as %s\\n' \"$ATLAS_RUN_ID\" \"$ATLAS_AGENT\"; \
                 if [ -n \"$ATLAS_RUN_TOKEN\" ] && [ -z \"$ATLAS_KEY\" ]; then echo 'run token, no device key'; fi; \
                 [ -t 1 ] && echo 'in a terminal'";
    let cfg = config(
        &t.0.join("kit"),
        &core,
        "lab",
        json!({ "fake": { "cmd": ["/bin/sh", "-c", agent, "fake", "{prompt}"] } }),
    );
    let mut krnld = Krnld::start(&t.0, &home, &["--runner", "--config", cfg.to_str().unwrap()]);
    let agent_id = core.agent_of("lab").await;
    let run_id = core.call("action", "runs:start", json!({ "agentId": agent_id, "prompt": "say hello" })).await;
    let run_id = run_id.as_str().unwrap_or_else(|| run_id["runId"].as_str().unwrap()).to_owned();
    let run = core.ended(&run_id, Duration::from_secs(60)).await;
    assert_eq!(run["status"], "done", "{run}");
    assert_eq!(run["exit"], 0, "{run}");
    let tail = run["tail"].as_str().unwrap();
    // The prompt as the core wraps it for an agent, with the person's words inside.
    assert!(tail.contains("agent got: You are fake@lab, an agent in KRNL OS (Runner test)."), "{tail}");
    assert!(tail.contains("\nsay hello\n"), "{tail}");
    assert!(!tail.contains('\r'), "lines end as the agent ended them: {tail:?}");
    assert!(tail.contains(&format!("run {run_id} as fake@lab")), "{tail}");
    assert!(tail.contains("run token, no device key"), "{tail}");
    assert!(tail.contains("in a terminal"), "{tail}");
    // It ran in a krnld terminal, which a person could have watched.
    let sessions = krnld.sessions().await;
    assert!(sessions.contains(&format!("fake@lab run {run_id}")), "{sessions}");
    let status = krnld.stop().await;
    assert!(status.success(), "krnld exited {status}");
    // Its report went: nothing is left to send when it next starts.
    let reports = t.0.join("kit/.agent.json.krnld/reports");
    assert!(std::fs::read_dir(reports).map_or(true, |mut d| d.next().is_none()));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_key_the_hub_rejects_stops_the_runs_and_keeps_their_reports_but_not_the_terminals() {
    let t = Temp::new();
    let home = t.0.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let core = Core::start(&t.0, "lab").await;
    let started = t.0.join("started");
    let agent = format!("touch {}; exec sleep 120", started.display());
    let cfg = config(&t.0.join("kit"), &core, "lab", json!({ "fake": { "cmd": ["/bin/sh", "-c", agent] } }));
    let args = ["--runner", "--config", cfg.to_str().unwrap()];
    let mut krnld = Krnld::start_with(&t.0, &home, &args, &[("ATLAS_RUNNER_SCOPE", OsStr::new("0"))]);
    let agent_id = core.agent_of("lab").await;
    let run_id = core.call("action", "runs:start", json!({ "agentId": agent_id, "prompt": "wait" })).await;
    let run_id = run_id.as_str().unwrap_or_else(|| run_id["runId"].as_str().unwrap()).to_owned();
    let at = Instant::now();
    while !started.exists() {
        assert!(at.elapsed() < Duration::from_secs(60), "the run never started");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // The owner turns the device's key down while its run is going.
    core.call("mutation", "keys:revoke", json!({ "keyId": core.key_id })).await;
    // The runner's next poll is refused: it stops the run, whose terminal ends, ...
    let at = Instant::now();
    loop {
        let sessions = krnld.sessions().await;
        // The terminal is not kept, so on a fast machine it can be gone before the first look.
        let Some(line) = sessions.lines().find(|l| l.contains(&run_id)) else { break };
        if !line.contains("running") {
            break;
        }
        assert!(at.elapsed() < Duration::from_secs(30), "the run kept going: {line}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    // ... and keeps the report the hub refused, to send once the config has a key it takes.
    let kept = t.0.join("kit/.agent.json.krnld/reports").join(format!("{run_id}.json"));
    let at = Instant::now();
    while !kept.exists() {
        assert!(at.elapsed() < Duration::from_secs(30), "the last report was not kept");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let kept: Value = serde_json::from_slice(&std::fs::read(&kept).unwrap()).unwrap();
    assert_eq!(kept["report"]["status"], "failed", "{kept}");
    assert_eq!(kept["report"]["retain"], true, "{kept}");
    assert!(kept["report"].get("release").is_none(), "{kept}");
    assert_eq!(
        kept["report"]["tail"],
        "[atlas-runner] runner stopped\n[atlas-runner] could not verify that every process stopped. The run is held.",
        "{kept}"
    );
    // krnld itself goes on serving terminals.
    assert!(krnld.child.try_wait().unwrap().is_none(), "krnld exited");
    krnld.sessions().await;
    let status = krnld.stop().await;
    assert!(status.success(), "krnld exited {status}");
}

#[tokio::test(flavor = "multi_thread")]
async fn serve_without_the_runner_claims_nothing_even_with_a_config_in_dot_atlas() {
    let t = Temp::new();
    let home = t.0.join("home");
    let core = Core::start(&t.0, "lab").await;
    // The config atlas-runner reads on a device, with an agent that would leave a mark.
    let mark = t.0.join("ran");
    let script = format!("touch {}", mark.display());
    config(&home.join(".atlas"), &core, "lab", json!({ "fake": { "cmd": ["/bin/sh", "-c", script] } }));
    let mut krnld = Krnld::start(&t.0, &home, &[]);
    // A krnld serving terminals: it answers, and has started none.
    assert_eq!(krnld.sessions().await, "");
    tokio::time::sleep(Duration::from_secs(2)).await;
    let agents = core.call("query", "runLimits:availability", json!({ "workspaceId": core.ws, "refreshAt": 0 })).await;
    assert!(!agents.as_array().into_iter().flatten().any(|a| a["device"] == "lab"), "something polled: {agents}");
    assert!(!mark.exists());
    krnld.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_runner_needs_a_config_or_a_paired_home() {
    let t = Temp::new();
    for (args, said) in [
        (&["--runner"][..], "no KRNL OS is paired here yet"),
        (&["--config", "/x/agent.json"][..], "--config is the runner's config; give --runner too"),
        (&["--home", "http://127.0.0.1:1"][..], "--home names a home to run agents for; give --runner too"),
    ] {
        let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_krnld"))
            .arg("serve")
            .arg("--dir")
            .arg(t.0.join("krnld"))
            .args(args)
            .env("HOME", &t.0)
            .output();
        let out = tokio::time::timeout(Duration::from_secs(10), out).await.unwrap().unwrap();
        assert_eq!(out.status.code(), Some(1), "{args:?}");
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(err.contains(said), "{args:?}: {err}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn with_parent_krnld_stops_once_the_program_that_started_it_has_gone() {
    let t = Temp::new();
    let dir = t.0.join("krnld");
    let go = t.0.join("go");
    // A shell starts krnld and waits; it exits once told to, as an app killed outright would.
    let script = format!(
        "{} serve --dir {} --with-parent >/dev/null 2>&1 </dev/null & echo $!; while [ ! -e {} ]; do sleep 0.1; done",
        env!("CARGO_BIN_EXE_krnld"),
        dir.display(),
        go.display()
    );
    let mut shell = std::process::Command::new("/bin/sh")
        .args(["-c", &script])
        .env("HOME", &t.0)
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    std::io::BufRead::read_line(&mut std::io::BufReader::new(shell.stdout.take().unwrap()), &mut line).unwrap();
    let pid: i32 = line.trim().parse().unwrap();
    // Gone, or a zombie that whoever adopted it has not reaped yet.
    let running = |pid: i32| {
        let state = std::process::Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().unwrap();
        let state = String::from_utf8_lossy(&state.stdout).trim().to_owned();
        !state.is_empty() && !state.starts_with('Z')
    };
    // While its parent lives, krnld serves: it answers on its socket, and keeps running.
    let at = Instant::now();
    loop {
        let ls = std::process::Command::new(env!("CARGO_BIN_EXE_krnld"))
            .args(["ls", "--dir"])
            .arg(&dir)
            .env("HOME", &t.0)
            .output()
            .unwrap();
        if ls.status.success() {
            break;
        }
        assert!(running(pid), "krnld stopped while its parent was running");
        assert!(at.elapsed() < Duration::from_secs(20), "krnld never answered");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(running(pid), "krnld stopped while its parent was running");

    std::fs::write(&go, "").unwrap();
    shell.wait().unwrap();
    let at = Instant::now();
    while running(pid) {
        assert!(at.elapsed() < Duration::from_secs(20), "krnld outlived the program that started it");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "runs a real Claude Code or Codex CLI, signed in as the person running it"]
async fn real_agent_in_a_terminal() {
    let which = std::env::var("KRNLD_REAL_AGENT").expect("KRNLD_REAL_AGENT=claude or codex");
    let t = Temp::new();
    let core = Core::start(&t.0, "lab").await;
    let name = if which == "claude" { "claude-code" } else { "codex" };
    let cfg = config(&t.0.join("kit"), &core, "lab", json!({ name: { "preset": which } }));
    // The person's own HOME, where the CLI is signed in; ATLAS_CONFIG keeps the kit's MCP server
    // on this test's config, never ~/.atlas/agent.json.
    let home = PathBuf::from(std::env::var("HOME").unwrap());
    let args = ["--runner", "--config", cfg.to_str().unwrap()];
    let mut krnld = Krnld::start_with(&t.0, &home, &args, &[("ATLAS_CONFIG", cfg.as_os_str())]);
    let agent_id = core.agent_of("lab").await;
    let prompt = "Reply with exactly the words: krnld runner check ok. Do not use any tools.";
    let run_id = core.call("action", "runs:start", json!({ "agentId": agent_id, "prompt": prompt })).await;
    let run_id = run_id.as_str().unwrap_or_else(|| run_id["runId"].as_str().unwrap()).to_owned();
    let run = core.ended(&run_id, Duration::from_secs(300)).await;
    println!("final report: {}", serde_json::to_string_pretty(&run).unwrap());
    println!("sessions:\n{}", krnld.sessions().await);
    let status = krnld.stop().await;
    assert_eq!(run["status"], "done", "{run}");
    assert!(run["tail"].as_str().unwrap().contains("krnld runner check ok"), "{run}");
    assert!(status.success());
}
