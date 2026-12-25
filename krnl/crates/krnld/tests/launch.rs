//! Claimed runs in temporary krnld sessions, against a stand-in hub.
#![cfg(unix)]

use std::ffi::OsString;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use krnld::daemon::Daemon;
use krnld::protocol::{Kind, Signal, State};
use krnld::runner::{scopes_work, Claim, Config, Hub, Launcher, Preset, PtyLauncher, Run, Runner, Started, Stop};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

include!("common/hub.rs");

const KEY: &str = "atlas_test_launch_0123456789abcdef";
const NONCE: &str = "test-claim-nonce";
const SESSION_ID: &str = "12345678-1234-1234-1234-123456789abc";
/// Held while a test has its own settings in this process's environment.
static ENV: Mutex<()> = Mutex::new(());

/// Run the rest of the test in a process of its own. These tests change the environment, which a process has one of, and
/// spend their time waiting for shells and grace periods. In one process they would wait one after another.
macro_rules! own_process {
    () => {
        if passed_in_own_process() {
            return;
        }
    };
}

/// Whether this test has now passed in a process of its own. False in that process, which has it still to run.
fn passed_in_own_process() -> bool {
    const OWN: &str = "KRNLD_TEST_OWN_PROCESS";
    // The harness names a test's thread after the test. With one test at a time it uses the main thread, and nothing
    // is gained by another process.
    let thread = std::thread::current();
    let Some(test) = thread.name().filter(|name| *name != "main" && std::env::var_os(OWN).is_none()) else {
        return false;
    };
    let run = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture", "--test-threads=1"])
        .env(OWN, "1")
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&run.stdout);
    // A name that matched no test would pass too.
    assert!(
        run.status.success() && said.contains("1 passed"),
        "{test} failed in its own process ({}):\n{said}\n{}",
        run.status,
        String::from_utf8_lossy(&run.stderr)
    );
    true
}

struct Settings {
    saved: Vec<(&'static str, Option<OsString>)>,
    _guard: MutexGuard<'static, ()>,
}

impl Settings {
    fn new(home: &std::path::Path, changes: &[(&str, &str)]) -> Self {
        let guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
        let keys = [
            "ATLAS_KEY",
            "ATLAS_RUN_TOKEN",
            "ATLAS_RUNNER_TAIL_MS",
            "ATLAS_RUNNER_BEAT_MS",
            "ATLAS_RUNNER_GRACE_MS",
            "CLAUDE_CONFIG_DIR",
            "CODEX_HOME",
        ];
        let saved = keys.into_iter().map(|key| (key, std::env::var_os(key))).collect();
        let settings = Self { saved, _guard: guard };
        for key in keys {
            std::env::remove_var(key);
        }
        std::env::set_var("ATLAS_KEY", "inherited-test-key");
        std::env::set_var("ATLAS_RUNNER_GRACE_MS", "25");
        std::env::set_var("CLAUDE_CONFIG_DIR", home.join(".claude"));
        std::env::set_var("CODEX_HOME", home.join(".codex"));
        for (key, value) in changes {
            std::env::set_var(key, value);
        }
        settings
    }
}

impl Drop for Settings {
    fn drop(&mut self) {
        for (key, value) in &self.saved {
            match value {
                Some(value) => std::env::set_var(key, value),
                None => std::env::remove_var(key),
            }
        }
    }
}

struct Options {
    scopes: bool,
    lose_launch: bool,
    cancel_pending_launch: bool,
    missing_interpreter: bool,
    timeout_minutes: f64,
    preset: Option<Preset>,
    env: Vec<(&'static str, &'static str)>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            scopes: false,
            lose_launch: false,
            cancel_pending_launch: false,
            missing_interpreter: false,
            timeout_minutes: 60.0,
            preset: None,
            env: Vec::new(),
        }
    }
}

struct Rig {
    daemon: Arc<Daemon>,
    launcher: Arc<PtyLauncher>,
    hub: Arc<Hub>,
    fake: FakeHub,
    code: PathBuf,
    home: PathBuf,
    root: PathBuf,
    _settings: Settings,
}

impl Rig {
    async fn new(
        script: &str,
        prompt_arg: bool,
        options: Options,
        answer: impl Fn(&Value, usize) -> Answer + Send + Sync + 'static,
    ) -> Self {
        let root = std::env::temp_dir().join(format!("krnld-test-launch-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir_all(&root).unwrap();
        // Its real path: on macOS the temporary folder is reached through a link.
        let root = std::fs::canonicalize(root).unwrap();
        let home = root.join("home");
        let code = root.join("kit/code");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&code).unwrap();
        let settings = Settings::new(&home, &options.env);
        let fake = FakeHub::start(move |body, n| {
            if body["args"]["launch"] == true {
                return if options.lose_launch {
                    Answer::Drop
                } else if options.cancel_pending_launch {
                    Answer::Reply(200, json!({ "result": { "launched": false, "cancelled": true } }))
                } else {
                    Answer::Reply(200, json!({ "result": { "launched": true } }))
                };
            }
            answer(body, n.saturating_sub(usize::from(body["action"] == "run_update")))
        })
        .await;
        let mut cmd = vec!["/bin/sh".into(), "-c".into(), script.into(), "krnld-test-agent".into()];
        if prompt_arg {
            cmd.push("{prompt}".into());
        }
        if options.missing_interpreter {
            let unstartable = code.join("unstartable");
            std::fs::write(&unstartable, "#!/nonexistent/krnl-test-interpreter\nexit 0\n").unwrap();
            std::fs::set_permissions(&unstartable, std::fs::Permissions::from_mode(0o700)).unwrap();
            cmd = vec![unstartable.to_string_lossy().into_owned()];
        }
        let cfg = Config {
            path: root.join("kit/agent.json"),
            url: fake.url.clone(),
            key: KEY.into(),
            device: "dev".into(),
            agents: vec![("agent".into(), cmd.clone())],
            chat: if options.preset.is_some() { [("agent".into(), cmd)].into() } else { Default::default() },
            presets: options.preset.map(|p| [("agent".into(), p)].into()).unwrap_or_default(),
            dirs: vec![("default".into(), code.to_string_lossy().into_owned())],
            max_concurrent: 1,
            timeout_minutes: options.timeout_minutes,
            auto_update: false,
            core_socket: None,
        };
        let daemon = Daemon::open(&root.join("daemon")).unwrap();
        let launcher = Arc::new(PtyLauncher::new(
            daemon.clone(),
            home.clone(),
            options.scopes,
            PathBuf::from(env!("CARGO_BIN_EXE_krnld")),
        ));
        let hub = Arc::new(Hub::new(cfg).unwrap());
        Self { daemon, launcher, hub, fake, code, home, root, _settings: settings }
    }

    fn run(&self, prompt: &str) -> Run {
        Run {
            id: format!("krnld-test-{}", uuid::Uuid::now_v7().simple()),
            agent: "agent@dev".into(),
            via: None,
            prompt: prompt.into(),
            cwd: None,
            project: None,
            issue: None,
            resume: None,
            answer: false,
        }
    }

    async fn start(&self, run: &Run, claim: Claim) -> Started {
        self.launcher.launch(self.hub.clone(), run.clone(), claim).await.unwrap()
    }

    fn reports(&self) -> Vec<Value> {
        self.fake.args("run_update").into_iter().filter(|a| a.get("status").is_some()).collect()
    }

    fn transcript(&self) {
        let dir = self.home.join(".claude/projects/project");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(format!("{SESSION_ID}.jsonl")), "{}").unwrap();
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        for view in self.daemon.list() {
            if view.state == State::Running {
                if let Some(session) = self.daemon.session(&view.id) {
                    let _ = session.signal(Signal::Kill);
                }
            }
        }
        let marker = self.code.join("left.pid");
        if let Ok(pid) = std::fs::read_to_string(&marker) {
            if let Ok(pid) = pid.trim().parse::<i32>() {
                if pid > 0 {
                    // SAFETY: this marker names a process started by this test's script.
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
        }
        for _ in 0..50 {
            if std::fs::remove_dir_all(&self.root).is_ok() || !self.root.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

fn answer(body: &Value, _: usize) -> Answer {
    Answer::Reply(200, json!({ "result": { "status": body["args"]["status"].as_str().unwrap_or("running") } }))
}

fn claim() -> Claim {
    Claim { won: true, level: Some("edit".into()), nonce: Some(NONCE.into()), ..Claim::default() }
}

async fn eventually(mut done: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(20), async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the expected state arrived");
}

/// Whether a line is in the file. A shell makes the file first, and writes to it a moment later.
fn written(file: &Path) -> bool {
    std::fs::read_to_string(file).is_ok_and(|text| text.ends_with('\n'))
}

async fn ended(started: Started) {
    tokio::time::timeout(Duration::from_secs(30), started.ended).await.expect("the run ended");
}

fn pid_alive(pid: i32) -> bool {
    // SAFETY: signal 0 checks only the test process recorded in left.pid.
    unsafe { libc::kill(pid, 0) == 0 }
}

#[tokio::test]
async fn successful_and_failed_exit_codes_keep_output_and_session_metadata() {
    own_process!();
    for (exit, status) in [(0, "done"), (3, "failed")] {
        let r =
            Rig::new(&format!("printf '\\033[31mhello\\033[0m'; exit {exit}"), true, Options::default(), answer).await;
        let run = r.run("prompt");
        ended(r.start(&run, claim()).await).await;
        assert_eq!(
            r.reports(),
            [json!({ "id": run.id, "nonce": NONCE, "status": status, "exit": exit, "tail": "hello" })]
        );
        let views = r.daemon.list();
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].kind, Kind::Shell);
        assert_eq!((views[0].cols, views[0].rows), (200, 50));
        assert_eq!(views[0].title, format!("agent@dev run {}", run.id));
        assert_eq!(views[0].run.as_ref().unwrap().id, run.id);
        assert_eq!(views[0].run.as_ref().unwrap().hub, r.fake.url);
        assert!(r.fake.calls.lock().unwrap().iter().all(|call| call.auth == format!("Bearer {KEY}")));
    }
}

#[tokio::test]
async fn a_run_killed_by_a_signal_reports_its_node_signal_name() {
    own_process!();
    for (signal, number) in [("TERM", libc::SIGTERM), ("KILL", libc::SIGKILL), ("USR1", libc::SIGUSR1)] {
        let script = format!("printf 'hello\\n'; kill -{signal} \"$$\"");
        let r = Rig::new(&script, true, Options::default(), answer).await;
        let run = r.run("prompt");
        ended(r.start(&run, claim()).await).await;
        assert_eq!(
            r.reports(),
            [
                json!({ "id": run.id, "nonce": NONCE, "status": "failed", "tail": format!("hello\n[atlas-runner] killed by SIG{signal}") })
            ]
        );
        assert_eq!(r.daemon.list()[0].exit.as_ref().unwrap().signal_number, Some(number));
    }
}

#[tokio::test]
async fn a_long_stdin_prompt_arrives_whole_in_a_private_file_that_is_removed() {
    own_process!();
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    // The run waits for the test to inspect the prompt file before it exits.
    let r =
        Rig::new("cat > received; mkfifo go; printf received; read -r reply < go", false, Options::default(), answer)
            .await;
    let prompt = "a long 😀 prompt with a line break\n".repeat(600);
    assert!(prompt.len() > 8192);
    let run = r.run(&prompt);
    let started = r.start(&run, claim()).await;
    // A pipe can outlive its reader. Open it without blocking so an early exit fails the test.
    let mut pipe = None;
    eventually(|| {
        assert_ne!(r.daemon.list()[0].state, State::Ended, "child exited before reading the release");
        match std::fs::OpenOptions::new().write(true).custom_flags(libc::O_NONBLOCK).open(r.code.join("go")) {
            Ok(writer) => {
                pipe = Some(writer);
                true
            }
            Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT | libc::ENXIO)) => false,
            Err(e) => panic!("opening the release pipe failed: {e}"),
        }
    })
    .await;
    let file = r.root.join(format!("kit/runs/{}.stdin", run.id));
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), prompt);
    assert_eq!(std::fs::read_to_string(r.code.join("received")).unwrap(), prompt);
    pipe.unwrap().write_all(b"done\n").unwrap();
    ended(started).await;
    assert!(!file.exists());
    assert_eq!(r.reports()[0]["tail"], "received");
}

#[tokio::test]
async fn a_prompt_file_left_by_a_krnld_that_stopped_does_not_stop_the_run_starting() {
    own_process!();
    let r = Rig::new("cat", false, Options::default(), answer).await;
    let run = r.run("the new prompt");
    let runs = r.root.join("kit/runs");
    std::fs::create_dir_all(&runs).unwrap();
    std::fs::write(runs.join(format!("{}.stdin", run.id)), "an old prompt").unwrap();
    ended(r.start(&run, claim()).await).await;
    assert_eq!(r.reports()[0]["tail"], "the new prompt");
}

#[tokio::test]
async fn an_argument_prompt_gets_dev_null_as_its_standard_input() {
    own_process!();
    let r = Rig::new("if read -r line; then exit 9; fi; printf '%s' \"$1\"", true, Options::default(), answer).await;
    let run = r.run("argument prompt");
    ended(r.start(&run, claim()).await).await;
    assert_eq!(r.reports()[0]["tail"], "argument prompt");
    assert_eq!(r.reports()[0]["exit"], 0);
    assert!(!r.root.join(format!("kit/runs/{}.stdin", run.id)).exists());
}

#[tokio::test]
async fn a_token_removes_an_inherited_device_key_and_a_legacy_claim_gets_the_config_key() {
    own_process!();
    for token in [Some("test-run-token"), None] {
        let r = Rig::new("printf '%s|%s|%s|%s|%s|%s' \"${ATLAS_KEY-unset}\" \"${ATLAS_RUN_TOKEN-unset}\" \"$ATLAS_AGENT\" \"$ATLAS_RUN_ID\" \"$ATLAS_RUN_LEVEL\" \"$ATLAS_URL\"", true, Options::default(), answer).await;
        let run = r.run("p");
        let mut c = claim();
        c.token = token.map(str::to_owned);
        ended(r.start(&run, c).await).await;
        // The child got them; the tail it printed them into does not carry them (KOB-401).
        let expected = format!(
            "{}|{}|agent@dev|{}|edit|{}",
            if token.is_some() { "unset" } else { "[redacted]" },
            if token.is_some() { "[redacted]" } else { "unset" },
            run.id,
            r.fake.url
        );
        assert_eq!(r.reports()[0]["tail"], expected);
    }
}

#[tokio::test]
async fn a_named_agent_with_no_claim_level_uses_the_device_preset_in_its_own_chat_folder() {
    own_process!();
    let r = Rig::new(
        "printf '%s|%s|%s' \"$ATLAS_AGENT\" \"$ATLAS_RUN_LEVEL\" \"$PWD\"",
        true,
        Options { preset: Some(Preset::Claude), ..Options::default() },
        answer,
    )
    .await;
    let mut run = r.run("p");
    run.agent = "scout".into();
    run.via = Some("agent@dev".into());
    ended(r.start(&run, Claim { level: None, ..claim() }).await).await;
    assert_eq!(r.reports()[0]["tail"], format!("scout|chat|{}", r.root.join(format!("kit/runs/{}", run.id)).display()));
    assert_eq!(r.daemon.list()[0].kind, Kind::Claude);
}

#[tokio::test]
async fn a_fresh_codex_session_is_found_and_kept_for_the_next_run() {
    own_process!();
    let script = r#"while [ ! -f allow-meta ]; do sleep 0.02; done
dir="$CODEX_HOME/sessions/$(date +%Y/%m/%d)"
mkdir -p "$dir"
file="$dir/rollout-$(date +%Y-%m-%dT%H-%M-%S)-SESSION.jsonl"
printf '{"payload":{"id":"SESSION","cwd":"%s"}}\n{"prompt":"%s"}\n' "$PWD" "$1" > "$file"
printf saved"#
        .replace("SESSION", SESSION_ID);
    let r = Rig::new(&script, true, Options { preset: Some(Preset::Codex), ..Options::default() }, answer).await;
    let run = r.run("codex-prompt");
    let started = r.start(&run, claim()).await;
    std::fs::write(r.code.join("allow-meta"), "").unwrap();
    ended(started).await;
    assert_eq!(r.reports()[0]["tail"], "saved");
    assert_eq!(r.reports()[0]["session"], json!({ "id": SESSION_ID, "cwd": std::fs::canonicalize(&r.code).unwrap() }));
    assert_eq!(r.daemon.list()[0].kind, Kind::Codex);
}

/// Says two things as Claude does, in the transcript, and prints the last. It stays until `$FILE` is there.
fn claude_says(stay: &str) -> String {
    r#"say() { printf '{"type":"assistant","message":{"id":"%s","content":[{"type":"text","text":"%s"}]}}\n' "$1" "$2" >> "$CLAUDE_CONFIG_DIR/projects/project/SESSION.jsonl"; }
say one 'Let me look.'; say two 'Hello, my key is KEY.'; printf 'Hello, my key is KEY.\n'; "#
        .replace("SESSION", SESSION_ID)
        .replace("KEY", KEY)
        + stay
}

const HELLO: &str = "Hello, my key is [redacted].";

fn chat_run(r: &Rig) -> Run {
    r.transcript();
    Run { resume: Some(json!({ "sessionId": SESSION_ID, "cwd": r.code })), answer: true, ..r.run("prompt") }
}

#[tokio::test]
async fn a_chat_runs_last_words_reach_the_hub_before_its_process_has_ended() {
    own_process!();
    let r = Rig::new(
        &claude_says("while [ ! -f heard ]; do sleep 0.02; done"),
        true,
        Options { preset: Some(Preset::Claude), ..Options::default() },
        answer,
    )
    .await;
    let run = chat_run(&r);
    let started = r.start(&run, claim()).await;
    let said = || r.fake.args("run_update").into_iter().filter(|a| a.get("answer").is_some()).collect::<Vec<_>>();
    eventually(|| !said().is_empty()).await;
    assert!(r.reports().is_empty(), "the process is still there");
    std::fs::write(r.code.join("heard"), "").unwrap();
    ended(started).await;
    // Once is enough: the last report does not say them again.
    assert_eq!(said(), [json!({ "id": run.id, "nonce": NONCE, "answer": HELLO })]);
    assert_eq!(r.reports()[0]["status"], "done");
}

#[tokio::test]
async fn last_words_that_did_not_reach_the_hub_go_with_the_last_report_unless_the_run_failed() {
    own_process!();
    for (exit, status, last) in [(0, "done", json!(HELLO)), (3, "failed", json!(HELLO))] {
        let r = Rig::new(
            &claude_says(&format!("exit {exit}")),
            true,
            Options { preset: Some(Preset::Claude), ..Options::default() },
            |body, n| {
                let only_words = body["args"].get("answer").is_some() && body["args"].get("status").is_none();
                if only_words {
                    Answer::Reply(500, json!({}))
                } else {
                    answer(body, n)
                }
            },
        )
        .await;
        ended(r.start(&chat_run(&r), claim()).await).await;
        assert_eq!((&r.reports()[0]["status"], &r.reports()[0]["answer"]), (&json!(status), &last));
    }
}

#[tokio::test]
async fn a_run_that_fails_before_its_turn_is_over_has_said_nothing_and_nor_has_one_the_hub_did_not_ask() {
    own_process!();
    let halfway = claude_says("").replace("printf 'Hello", "exit 3; printf 'Hello");
    for (script, asked, status) in [(halfway, true, "failed"), (claude_says(""), false, "done")] {
        let options = Options { preset: Some(Preset::Claude), ..Options::default() };
        let r = Rig::new(&script, true, options, answer).await;
        let run = Run { answer: asked, ..chat_run(&r) };
        ended(r.start(&run, claim()).await).await;
        assert_eq!(r.reports()[0]["status"], status);
        assert!(r.fake.args("run_update").iter().all(|a| a.get("answer").is_none()));
    }
}

#[tokio::test]
async fn cancellation_keeps_the_tail_and_the_first_stop_reason() {
    own_process!();
    let r = Rig::new("printf waiting; touch ready; exec sleep 60", true, Options::default(), answer).await;
    let run = r.run("p");
    let started = r.start(&run, claim()).await;
    eventually(|| r.code.join("ready").exists()).await;
    started.run.terminate(Stop::Cancelled);
    started.run.terminate(Stop::Timeout);
    ended(started).await;
    let reports = r.reports();
    assert_eq!(reports[0]["status"], "cancelled");
    assert_eq!(reports[0]["retain"], true);
    assert!(reports[0]["tail"].as_str().unwrap().starts_with("waiting\n[atlas-runner] cancelled\n"));
    assert!(reports[0].get("exit").is_none());
}

#[tokio::test]
async fn a_child_that_ignores_interrupt_and_terminate_is_killed_after_the_grace_period() {
    own_process!();
    let r =
        Rig::new("trap '' INT TERM; echo $$ > left.pid; touch ready; exec sleep 60", true, Options::default(), answer)
            .await;
    let run = r.run("p");
    let started = r.start(&run, claim()).await;
    eventually(|| r.code.join("ready").exists()).await;
    let marker = r.code.join("left.pid");
    let pid = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    assert!(pid_alive(pid));
    let terminal = r.daemon.session(&r.daemon.list()[0].id).unwrap();
    terminal.signal(Signal::Interrupt).unwrap();
    let at = std::time::Instant::now();
    started.run.terminate(Stop::Cancelled);
    ended(started).await;
    assert!(at.elapsed() >= Duration::from_millis(9500));
    assert_eq!(r.reports()[0]["status"], "cancelled");
    assert_eq!(r.reports()[0]["retain"], true);
    assert_eq!(r.daemon.list()[0].state, State::Ended);
    eventually(|| !pid_alive(pid)).await;
    std::fs::remove_file(marker).unwrap();
}

#[tokio::test]
async fn soak_keeps_the_ring_before_cleaning_the_final_tail() {
    own_process!();
    let r = Rig::new(
        "printf '\\033]title'; printf '%040000d' 0 | tr 0 x; printf '\\007end'",
        true,
        Options::default(),
        answer,
    )
    .await;
    let run = r.run("p");
    ended(r.start(&run, claim()).await).await;
    assert_eq!(r.reports()[0]["tail"], format!("…{}\x07end", "x".repeat(2996)));
}

#[tokio::test]
async fn the_ring_keeps_as_much_output_as_a_pipe_would_though_the_terminal_ends_lines_with_two() {
    own_process!();
    // 17,000 line ends are 34,000 characters in a terminal, beyond the ring's 32,768.
    let r = Rig::new("printf RESULT; head -c 17000 /dev/zero | tr '\\0' '\\n'", true, Options::default(), answer).await;
    let run = r.run("p");
    ended(r.start(&run, claim()).await).await;
    assert_eq!(r.reports()[0]["tail"], "RESULT");
}

#[tokio::test]
async fn a_timeout_reports_the_configured_minutes() {
    own_process!();
    for (minutes, text) in
        [(0.002, "0.002"), (1e-6, "0.000001"), (1e-7, "1e-7"), (1e21, "1e+21"), (f64::INFINITY, "Infinity")]
    {
        let r = Rig::new(
            "printf waiting; exec sleep 60",
            true,
            Options { timeout_minutes: minutes, ..Options::default() },
            answer,
        )
        .await;
        let run = r.run("p");
        ended(r.start(&run, claim()).await).await;
        let reports = r.reports();
        assert_eq!(reports[0]["status"], "failed");
        assert_eq!(reports[0]["retain"], true);
        assert!(reports[0]["tail"]
            .as_str()
            .unwrap()
            .contains(&format!("[atlas-runner] timed out after {text} minute(s)\n")));
    }
}

#[tokio::test]
async fn a_run_that_has_exited_does_not_time_out_while_a_leftover_holds_its_terminal() {
    own_process!();
    // 0.01 minutes is 600 ms, less than the second a session waits for its last output.
    let r = Rig::new(
        "trap '' HUP; sleep 5 & echo $! > left.pid; printf finished",
        true,
        Options { timeout_minutes: 0.01, ..Options::default() },
        answer,
    )
    .await;
    let run = r.run("p");
    ended(r.start(&run, claim()).await).await;
    let reports = r.reports();
    assert_eq!((&reports[0]["status"], &reports[0]["tail"]), (&json!("done"), &json!("finished")));
}

#[tokio::test]
async fn a_cancelled_heartbeat_stops_the_run_after_its_output_was_sent() {
    own_process!();
    let seen = Arc::new(AtomicBool::new(false));
    let tail_seen = seen.clone();
    let r = Rig::new(
        "printf waiting; exec sleep 60",
        true,
        Options { env: vec![("ATLAS_RUNNER_TAIL_MS", "20"), ("ATLAS_RUNNER_BEAT_MS", "40")], ..Options::default() },
        move |body, n| {
            let args = &body["args"];
            if args.get("status").is_none() {
                if args.get("tail").is_some() {
                    tail_seen.store(true, Ordering::SeqCst);
                } else if tail_seen.load(Ordering::SeqCst) {
                    return Answer::Reply(200, json!({ "result": { "status": "cancelled" } }));
                }
            }
            answer(body, n)
        },
    )
    .await;
    let run = r.run("p");
    ended(r.start(&run, claim()).await).await;
    assert!(seen.load(Ordering::SeqCst));
    assert_eq!(r.reports()[0]["status"], "cancelled");
    assert!(r
        .fake
        .args("run_update")
        .iter()
        .any(|a| a.get("tail").is_none() && a.get("status").is_none() && a.get("launch").is_none()));
}

// TS: hub/tests/atlas-runner.test.ts:330
#[tokio::test]
async fn a_held_run_cannot_signal_its_group_after_the_leader_was_reaped() {
    own_process!();
    let r = Rig::new(
        "trap '' HUP; sleep 60 </dev/null >/dev/null 2>&1 & echo $! > left.pid; printf child-done",
        true,
        Options::default(),
        answer,
    )
    .await;
    let run = r.run("p");
    let mut c = claim();
    c.release = Some("test-release".into());
    let started = r.start(&run, c).await;
    eventually(|| !r.reports().is_empty()).await;
    assert!(r.reports()[0].get("release").is_none());
    let pid: i32 = std::fs::read_to_string(r.code.join("left.pid")).unwrap().trim().parse().unwrap();
    ended(started).await;
    let reports = r.reports();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["status"], "done");
    assert!(reports[0].get("release").is_none());
    assert!(pid_alive(pid));
}

// KOB-396: the terminal observes the target's actual PID, lifetime and exit status.
#[tokio::test]
async fn an_unscoped_owner_target_survives_a_terminal_interrupt() {
    own_process!();
    let r = Rig::new(
        "trap 'echo interrupted > interrupt' INT; echo $$ > left.pid; \
         while [ ! -e go ]; do sleep .05; done; exit 23",
        true,
        Options::default(),
        answer,
    )
    .await;
    let run = r.run("p");
    let started = r.start(&run, claim()).await;
    let marker = r.code.join("left.pid");
    eventually(|| written(&marker)).await;
    let pid: i32 = std::fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    let terminal = r.daemon.session(&r.daemon.list()[0].id).unwrap();
    assert_eq!(terminal.view().pid, Some(pid as u32));
    terminal.signal(Signal::Interrupt).unwrap();
    eventually(|| r.code.join("interrupt").exists()).await;
    assert_eq!(terminal.view().state, State::Running);
    assert!(r.reports().is_empty());
    assert!(pid_alive(pid));

    std::fs::write(r.code.join("go"), "").unwrap();
    ended(started).await;
    assert_eq!(terminal.view().exit.unwrap().code, Some(23));
    assert_eq!(r.reports()[0]["status"], "failed");
    assert_eq!(r.reports()[0]["exit"], 23);
    assert!(!pid_alive(pid));
    std::fs::remove_file(marker).unwrap();
}

#[tokio::test]
async fn a_held_run_stays_held_while_a_job_in_another_process_group_of_its_terminal_runs() {
    own_process!();
    // `set -m` is job control, as in an interactive shell: the job gets a process group of its
    // own, outside the group the run's process leads, but still in the run's terminal session.
    let r = Rig::new(
        "set -m; sleep 60 </dev/null >/dev/null 2>&1 & echo $! > left.pid; \
         ps -o pgid= -p $! > job.group; ps -o pgid= -p $$ > run.group; printf child-done",
        true,
        Options::default(),
        answer,
    )
    .await;
    let run = r.run("p");
    let mut c = claim();
    c.release = Some("test-release".into());
    let started = r.start(&run, c).await;
    eventually(|| !r.reports().is_empty()).await;
    let read = |name: &str| std::fs::read_to_string(r.code.join(name)).unwrap().trim().parse::<i32>().unwrap();
    let pid = read("left.pid");
    assert_ne!(read("job.group"), read("run.group"), "the job has a process group of its own");
    assert!(r.reports()[0].get("release").is_none(), "not let go of while the job runs");
    ended(started).await;
    let reports = r.reports();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["status"], "done");
    assert!(reports[0].get("release").is_none());
    assert!(pid_alive(pid), "the job still needs to be accounted for before release");
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn manually_ending_an_unscoped_owner_run_stops_known_jobs_and_preserves_the_hold() {
    own_process!();
    let r = Rig::new(
        "set -m; sleep 60 </dev/null >/dev/null 2>&1 & echo $! > left.pid; \
         ps -o pgid= -p $! > job.group; ps -o pgid= -p $$ > run.group; exec sleep 60",
        true,
        Options::default(),
        answer,
    )
    .await;
    let run = r.run("p");
    let started = r.start(&run, claim()).await;
    // The shell makes `run.group` before `ps` writes to it: wait for the number, not for the file.
    eventually(|| std::fs::read_to_string(r.code.join("run.group")).is_ok_and(|s| !s.trim().is_empty())).await;
    let read = |name| std::fs::read_to_string(r.code.join(name)).unwrap().trim().parse::<i32>().unwrap();
    let pid = read("left.pid");
    assert_ne!(read("job.group"), read("run.group"));
    assert!(pid_alive(pid));
    let terminal = r.daemon.session(&r.daemon.list()[0].id).unwrap();
    terminal.end().await; // The daemon's End request calls this.
    ended(started).await;
    assert_eq!(r.reports()[0]["status"], "cancelled");
    assert!(!pid_alive(pid), "the job was stopped with the rest of its run");
    let report = &r.reports()[0];
    assert_eq!(report["status"], "cancelled");
    assert_eq!(report["retain"], true);
    assert!(report["tail"].as_str().unwrap().contains("could not verify that every process stopped"));
    std::fs::remove_file(r.code.join("left.pid")).unwrap();
}

#[tokio::test]
async fn the_exec_helper_ignores_a_relative_path_entry() {
    own_process!();
    struct SavedPath(Option<OsString>);
    impl Drop for SavedPath {
        fn drop(&mut self) {
            match self.0.take() {
                Some(p) => std::env::set_var("PATH", p),
                None => std::env::remove_var("PATH"),
            }
        }
    }
    let r = Rig::new("cat >/dev/null; printf ran", false, Options::default(), answer).await;
    // A repository's own bin/sh, in the folder the run works in.
    let bin = r.code.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("sh"), "#!/bin/sh\ntouch \"$PWD/hijacked\"\nexec /bin/sh \"$@\"\n").unwrap();
    std::fs::set_permissions(bin.join("sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let saved = SavedPath(std::env::var_os("PATH"));
    std::env::set_var("PATH", format!("bin:{}", saved.0.as_ref().unwrap().to_string_lossy()));
    let run = r.run("a prompt on stdin");
    ended(r.start(&run, claim()).await).await;
    drop(saved);
    assert_eq!(r.reports()[0]["tail"], "ran");
    assert!(!r.code.join("hijacked").exists(), "the run's own bin/sh was started");
}

#[tokio::test]
async fn the_tail_is_reported_when_the_disk_keeps_none_of_the_output() {
    own_process!();
    // SAFETY: geteuid has no preconditions. Root writes in any folder, so nothing would fail.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let r = Rig::new("while [ ! -f go ]; do sleep 0.02; done; printf hello", true, Options::default(), answer).await;
    let run = r.run("p");
    let started = r.start(&run, claim()).await;
    // Its output folder takes no new piece: the terminal's log on disk keeps nothing.
    let id = r.daemon.list()[0].id.clone();
    let out = r.root.join("daemon/sessions").join(&id).join("out");
    std::fs::set_permissions(&out, std::fs::Permissions::from_mode(0o500)).unwrap();
    std::fs::write(r.code.join("go"), "").unwrap();
    ended(started).await;
    std::fs::set_permissions(&out, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(r.daemon.session(&id).unwrap().read(0, 64).is_err(), "the disk kept none of it");
    assert_eq!(r.reports()[0]["tail"], "hello");
}

#[tokio::test]
async fn an_unheld_run_leaves_its_background_process_running_and_a_late_cancel_leaves_it() {
    own_process!();
    // It does not ignore hangups itself: the run's process exiting hangs up its terminal's
    // group, which the leftover is in, and the run must not pass that on (KOB-410).
    let r = Rig::new(
        "sleep 60 </dev/null >/dev/null 2>&1 & echo $! > left.pid; printf child-done",
        true,
        Options::default(),
        answer,
    )
    .await;
    let run = r.run("p");
    let started = r.start(&run, claim()).await;
    let control = started.run.clone();
    ended(started).await;
    let pid: i32 = std::fs::read_to_string(r.code.join("left.pid")).unwrap().trim().parse().unwrap();
    // A hangup would have reached it by now.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(pid_alive(pid));
    control.terminate(Stop::Cancelled);
    assert!(pid_alive(pid));
    assert_eq!(r.reports().len(), 1);
    // SAFETY: this is the still-running background sleep whose pid the test just read.
    unsafe { libc::kill(pid, libc::SIGKILL) };
    eventually(|| !pid_alive(pid)).await;
    std::fs::remove_file(r.code.join("left.pid")).unwrap();
}

// A leftover that prints, such as a dev server logging each request, can go on printing after
// the run has ended, as it can into the pipes of today's runner (KOB-410). Only Linux: macOS
// revokes a terminal once the process that leads it exits, so there it gets an error instead.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn an_unheld_runs_leftover_can_still_print_once_the_run_has_ended() {
    own_process!();
    let r = Rig::new(
        "(while /bin/echo tick; do sleep 0.1; done) </dev/null 2>/dev/null & echo $! > left.pid; printf child-done",
        true,
        Options::default(),
        answer,
    )
    .await;
    let run = r.run("p");
    ended(r.start(&run, claim()).await).await;
    let pid: i32 = std::fs::read_to_string(r.code.join("left.pid")).unwrap().trim().parse().unwrap();
    // Past the second a session waits for its last output, after which a closed terminal would
    // have failed its next write and ended the loop.
    tokio::time::sleep(Duration::from_millis(2000)).await;
    assert!(pid_alive(pid), "the leftover stopped once it could no longer print");
    assert_eq!(r.reports().len(), 1);
}

#[tokio::test]
async fn manually_ending_a_run_reports_it_as_cancelled() {
    own_process!();
    let r = Rig::new("touch ready; exec sleep 60", true, Options::default(), answer).await;
    let run = r.run("p");
    let started = r.start(&run, claim()).await;
    eventually(|| r.code.join("ready").exists()).await;
    let id = r.daemon.list().into_iter().find(|v| v.state == State::Running).unwrap().id;
    r.daemon.session(&id).unwrap().end().await;
    ended(started).await;
    let reports = r.reports();
    assert_eq!(reports[0]["status"], "cancelled");
    assert_eq!(reports[0]["retain"], true);
    assert!(reports[0]["tail"].as_str().unwrap().starts_with("[atlas-runner] cancelled\n"));
}

#[tokio::test]
async fn invalid_folders_are_refused_at_the_same_stage_with_the_typescript_words() {
    own_process!();
    for resume in [false, true] {
        let slot: Arc<Mutex<Option<Run>>> = Arc::default();
        let asked = slot.clone();
        let r = Rig::new("printf never", true, Options { preset: Some(Preset::Claude), ..Options::default() }, move |body, n| match body["action"].as_str().unwrap() {
            "runner_poll" => Answer::Reply(200, json!({ "result": { "runs": [serde_json::to_value(asked.lock().unwrap().as_ref().map(|r| json!({ "id": r.id, "agent": r.agent, "prompt": r.prompt, "cwd": r.cwd, "resume": r.resume })).unwrap()).unwrap()], "cancelled": [] } })),
            "run_claim" => Answer::Reply(200, json!({ "result": { "won": true, "level": "edit" } })),
            _ => answer(body, n),
        }).await;
        let file = r.code.join("file");
        std::fs::write(&file, "").unwrap();
        let mut run = r.run("p");
        if resume {
            r.transcript();
            run.resume = Some(json!({ "sessionId": SESSION_ID, "cwd": file }));
        } else {
            run.cwd = Some(file.to_string_lossy().into_owned());
        }
        *slot.lock().unwrap() = Some(run);
        let runner = Arc::new(Runner::new(r.hub.cfg.clone(), r.launcher.clone()).unwrap());
        runner.cycle().await.unwrap();
        eventually(|| !r.reports().is_empty()).await;
        let tail = if resume {
            format!("[atlas-runner] could not start /bin/sh: {} is not a folder", file.display())
        } else {
            format!("[atlas-runner] working directory {} cannot be used (not a directory)", file.display())
        };
        assert_eq!(r.reports()[0]["status"], "failed");
        assert_eq!(r.reports()[0]["tail"], tail);
        assert!(r.daemon.list().is_empty());
    }
}

// TS: hub/tests/atlas-runner.test.ts:216
#[tokio::test]
async fn an_authorized_run_cancelled_during_startup_spawns_no_command() {
    own_process!();
    let r = Rig::new("touch launched", true, Options::default(), answer).await;
    let run = r.run("prompt");
    let claim = Claim { cancel: Some(Arc::new(AtomicBool::new(true))), ..claim() };
    let result = r.launcher.launch(r.hub.clone(), run, claim).await;
    let Err(error) = result else { panic!("a cancelled command started") };
    assert_eq!(error.to_string(), "cancelled");
    assert!(r.daemon.list().is_empty());
    assert!(!r.code.join("launched").exists());
}

#[tokio::test]
async fn a_lost_launch_authorisation_starts_no_terminal_or_command() {
    own_process!();
    let r = Rig::new("touch started", true, Options { lose_launch: true, ..Options::default() }, answer).await;
    let run = r.run("p");
    let error = r.launcher.launch(r.hub.clone(), run.clone(), claim()).await.err().expect("the run is held");
    assert_eq!(error.to_string(), "launch authorisation was not confirmed");
    assert!(r.daemon.list().is_empty());
    assert!(!r.code.join("started").exists());
    assert_eq!(r.fake.args("run_update"), [json!({ "id": run.id, "nonce": NONCE, "launch": true })]);
}

// TS: hub/tests/atlas-runner.test.ts, KOB-508
#[tokio::test]
async fn a_settled_cancellation_drops_the_launch_record_without_spawning() {
    own_process!();
    let r =
        Rig::new("touch started", true, Options { cancel_pending_launch: true, ..Options::default() }, answer).await;
    let run = r.run("p");
    let err = r.launcher.launch(r.hub.clone(), run, claim()).await.err().expect("the command did not start");
    assert_eq!(err.to_string(), "cancelled before its runner started it");
    assert!(r.daemon.list().is_empty());
    assert!(!r.code.join("started").exists());
    let launches = r.root.join("kit/.agent.json.krnld/launches");
    assert_eq!(std::fs::read_dir(launches).unwrap().count(), 0);
    assert!(r.reports().is_empty());
}

#[tokio::test]
async fn a_lost_final_report_is_retried_without_starting_the_child_twice() {
    own_process!();
    let dropped = Arc::new(AtomicBool::new(false));
    let once = dropped.clone();
    let r = Rig::new("echo start >> starts; printf done", true, Options::default(), move |body, n| {
        if body["args"].get("status").is_some() && !once.swap(true, Ordering::SeqCst) {
            Answer::Drop
        } else {
            answer(body, n)
        }
    })
    .await;
    let run = r.run("p");
    ended(r.start(&run, claim()).await).await;
    assert_eq!(r.reports().len(), 2);
    assert_eq!(std::fs::read_to_string(r.code.join("starts")).unwrap(), "start\n");
    assert_eq!(r.daemon.list().len(), 1);
}

// TS: hub/tests/atlas-runner-sessions.test.ts:248,310
#[tokio::test]
async fn a_failed_resume_ends_after_one_command() {
    own_process!();
    for (acted, output) in [
        (None, "no conversation found"),
        (Some(false), "posted the plan to the thread"),
        (Some(true), "no conversation found"),
    ] {
        let r = Rig::new(
            &format!("echo start >> starts; printf '{output}'; exit 3"),
            true,
            Options { preset: Some(Preset::Claude), ..Options::default() },
            move |body, n| {
                if body["args"].get("status").is_none() {
                    let result = acted.map_or_else(
                        || json!({ "status": "running" }),
                        |acted| json!({ "status": "running", "acted": acted }),
                    );
                    Answer::Reply(200, json!({ "result": result }))
                } else {
                    answer(body, n)
                }
            },
        )
        .await;
        r.transcript();
        let mut run = r.run("p");
        run.resume = Some(json!({ "sessionId": SESSION_ID, "cwd": r.code }));
        ended(r.start(&run, claim()).await).await;
        assert_eq!(std::fs::read_to_string(r.code.join("starts")).unwrap(), "start\n");
        assert_eq!(r.daemon.list().len(), 1);
        assert_eq!(
            r.reports(),
            [json!({ "id": run.id, "nonce": NONCE, "status": "failed", "exit": 3, "tail": output,
                "session": { "id": SESSION_ID, "cwd": r.code } })]
        );
    }
}

#[tokio::test]
async fn a_stopped_launcher_starts_no_command() {
    own_process!();
    let r = Rig::new("touch ran", true, Options::default(), answer).await;
    r.launcher.stop();
    let run = r.run("p");
    let e = r.launcher.launch(r.hub.clone(), run, claim()).await.err().expect("refused");
    assert_eq!(e.to_string(), "runner stopped");
    assert!(r.daemon.list().is_empty(), "no terminal was started");
    assert!(!r.code.join("ran").exists());
}

#[tokio::test]
async fn a_supported_systemd_scope_contains_the_run_and_ends_empty() {
    own_process!();
    let available = {
        let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
        scopes_work()
    };
    if !available {
        eprintln!("systemd user scopes are unavailable; the scope case does not run");
        return;
    }
    let r = Rig::new(
        "printf scoped; touch ready; exec sleep 60",
        true,
        Options { scopes: true, ..Options::default() },
        answer,
    )
    .await;
    let run = r.run("p");
    let mut c = claim();
    c.release = Some("scope-release".into());
    let started = r.start(&run, c).await;
    eventually(|| r.code.join("ready").exists()).await;
    started.run.terminate(Stop::Cancelled);
    ended(started).await;
    let unit = format!("atlas-run-{}.scope", run.id);
    let output = std::process::Command::new("systemctl").args(["--user", "is-active", &unit]).output().unwrap();
    let status = String::from_utf8_lossy(&output.stdout);
    assert!(matches!(status.trim(), "inactive" | "failed"), "{status}");
    assert_eq!(r.reports().last().unwrap()["release"], "scope-release");
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn an_uncontained_terminal_with_a_separate_job_group_stays_held_on_macos() {
    own_process!();
    let r = Rig::new(
        "trap '' HUP; set -m; sleep 60 </dev/null >/dev/null 2>&1 & echo $! > left.pid; exec sleep 60",
        true,
        Options::default(),
        answer,
    )
    .await;
    let run = r.run("p");
    let started = r.start(&run, claim()).await;
    eventually(|| written(&r.code.join("left.pid"))).await;
    r.daemon.session(&r.daemon.list()[0].id).unwrap().end().await;
    ended(started).await;
    let report = &r.reports()[0];
    assert_eq!(report["status"], "cancelled");
    assert_eq!(report["retain"], true);
    assert!(report["tail"].as_str().unwrap().contains("could not verify that every process stopped"));
}

// TS: hub/tests/atlas-runner.test.ts, KOB-396.
#[tokio::test]
async fn an_executable_with_a_missing_interpreter_is_never_registered_as_started() {
    own_process!();
    let scopes_available = {
        let _guard = ENV.lock().unwrap_or_else(|e| e.into_inner());
        scopes_work()
    };
    for scopes in [false, true] {
        if scopes && !scopes_available {
            continue;
        }
        let rig =
            Rig::new("", false, Options { scopes, missing_interpreter: true, ..Options::default() }, answer).await;
        let run = rig.run("prompt");
        let err = rig.launcher.launch(rig.hub.clone(), run, claim()).await.err().expect("exec should fail");
        assert!(err.to_string().contains("could not start"), "{err}");
        assert!(rig.daemon.list().is_empty(), "a failed exec must not become a published terminal");
    }
}

const SHARED_RUN: &str = "shared-counted-run";

#[derive(Default)]
struct Reservation {
    nonce: Option<String>,
    redeemed: bool,
    finished: bool,
}

#[derive(Default)]
struct SharedAuthority(Mutex<Reservation>);

fn result(value: Value) -> Answer {
    Answer::Reply(200, json!({"result": value}))
}

impl SharedAuthority {
    fn handle(&self, body: &Value, grant: impl FnOnce() -> Answer) -> Answer {
        let a = &body["args"];
        let fence = json!({"epoch": 2, "generation": 4, "claimant": vec![42u8; 32]});
        let mut reservation = self.0.lock().unwrap();
        match body["action"].as_str().unwrap() {
            "runner_poll" => result(json!({
                // A stale poll remains visible after a crash and must still fail to claim.
                "runs": [{"id": SHARED_RUN, "agent": "agent@dev", "authorityEpoch": 2, "generation": 3}],
                "cancelled": [],
            })),
            "run_claim" => {
                assert_eq!(a["id"], SHARED_RUN);
                assert_eq!(a["authorityEpoch"], 2);
                assert_eq!(a["generation"], 3);
                let nonce = a["nonce"].as_str().unwrap();
                assert!(uuid::Uuid::parse_str(nonce).is_ok());
                if reservation.nonce.get_or_insert_with(|| nonce.into()) == nonce {
                    result(json!({"won": true, "fence": fence, "level": "edit"}))
                } else {
                    Answer::Reply(409, json!({"error": {"code": "conflict", "message": "claim fenced"}}))
                }
            }
            "run_update" => {
                assert_eq!(a["fence"], fence);
                assert_eq!(a["nonce"].as_str(), reservation.nonce.as_deref());
                assert!(uuid::Uuid::parse_str(a["requestId"].as_str().unwrap()).is_ok());
                match a["operation"].as_str() {
                    Some("redeem") if !reservation.redeemed => {
                        reservation.redeemed = true;
                        drop(reservation);
                        grant()
                    }
                    Some("redeem") => result(json!({"mayStart": false})),
                    Some("recover") => {
                        assert_ne!(a["stopped"], true);
                        assert!(a.get("release").is_none());
                        assert!(a["tail"].as_str().unwrap().contains("held"));
                        let phase = if reservation.finished { "finished" } else { "started" };
                        result(json!({"mayStart": false, "phase": phase, "held": !reservation.finished}))
                    }
                    None if a.get("status").is_some() => {
                        assert!(reservation.redeemed);
                        assert_eq!(a["stopped"], true);
                        reservation.finished = true;
                        result(json!({"mayStart": false, "status": a["status"]}))
                    }
                    None => result(json!({"mayStart": false, "status": "running"})),
                    _ => panic!("unexpected operation"),
                }
            }
            _ => panic!("unexpected runner call"),
        }
    }

    fn redeemed(&self) -> bool {
        self.0.lock().unwrap().redeemed
    }
}

fn shared_permit(foreign: bool) -> Answer {
    let mut grant =
        json!({"mayStart": true, "prompt": "prompt from the authority", "token": "a-run-token", "level": "edit"});
    if foreign {
        grant["release"] = json!("release-held-run");
    }
    result(grant)
}

fn once_runner(cfg: Config, launcher: Arc<PtyLauncher>) -> Arc<Runner> {
    let mut runner = Runner::new(cfg, launcher).unwrap();
    runner.timing.claim_retry = Duration::from_millis(10);
    runner.once = true;
    Arc::new(runner)
}

async fn run_once(runner: Arc<Runner>) {
    tokio::time::timeout(Duration::from_secs(25), runner.run_loop()).await.expect("runner completed").unwrap();
}

#[tokio::test]
async fn two_native_runners_race_a_shared_claim_and_start_one_counted_command() {
    own_process!();
    let authority = Arc::new(SharedAuthority::default());
    let fake = authority.clone();
    let dropped_claim = AtomicBool::new(false);
    let final_attempts = AtomicUsize::new(0);
    let r = Rig::new(
        "printf 'start\n' >> starts; printf '%s' \"$1\" > received; test -n \"$ATLAS_RUN_TOKEN\" && test -z \"$ATLAS_KEY\"",
        true,
        Options::default(),
        move |body, _| {
            let reply = fake.handle(body, || shared_permit(false));
            let a = &body["args"];
            if body["action"] == "run_claim"
                && matches!(reply, Answer::Reply(200, _))
                && !dropped_claim.swap(true, Ordering::SeqCst)
            {
                return Answer::Drop;
            }
            if a["stopped"] == true {
                match final_attempts.fetch_add(1, Ordering::SeqCst) {
                    0 => return Answer::Reply(400, json!({
                        "error": {"code": "unavailable", "message": "authority warming up"},
                    })),
                    1 => return Answer::Drop,
                    _ => {}
                }
            }
            reply
        },
    )
    .await;
    let first = once_runner(r.hub.cfg.clone(), r.launcher.clone());
    let mut cfg = r.hub.cfg.clone();
    cfg.path = cfg.path.with_file_name("second.json");
    let second_daemon = Daemon::open(&r.root.join("second-daemon")).unwrap();
    let second_launcher =
        Arc::new(PtyLauncher::new(second_daemon, r.home.clone(), false, PathBuf::from(env!("CARGO_BIN_EXE_krnld"))));
    let second = once_runner(cfg, second_launcher);
    tokio::join!(run_once(first), run_once(second));
    assert_eq!(std::fs::read_to_string(r.code.join("starts")).unwrap(), "start\n");
    assert_eq!(std::fs::read_to_string(r.code.join("received")).unwrap(), "prompt from the authority");
    assert_eq!(r.fake.args("run_claim").len(), 3);
    let updates = r.fake.args("run_update");
    assert_eq!(updates.len(), 4);
    assert_eq!(updates[0]["operation"], "redeem");
    assert_eq!(updates[1]["status"], "done");
    assert_eq!(updates[1]["stopped"], true);
    assert_eq!(updates[1], updates[2], "retry after authority unavailable");
    assert_eq!(updates[1], updates[3], "retry after a lost response");
}

#[tokio::test]
async fn a_shared_chat_run_asks_for_the_words_of_one_whose_last_words_are_its_answer() {
    own_process!();
    for answer in [true, false] {
        let authority = SharedAuthority::default();
        let r = Rig::new("", true, Options::default(), move |body, _| {
            let mut reply = authority.handle(body, || shared_permit(false));
            if let ("runner_poll", Answer::Reply(_, said)) = (body["action"].as_str().unwrap(), &mut reply) {
                said["result"]["runs"][0]["answer"] = json!(answer);
            }
            reply
        })
        .await;
        run_once(once_runner(r.hub.cfg.clone(), r.launcher.clone())).await;
        let redeemed = &r.fake.args("run_update")[0];
        assert_eq!(redeemed["operation"], "redeem");
        assert_eq!(redeemed["answer"] == true, answer, "{redeemed}");
    }
}

#[tokio::test]
async fn an_enrolled_runner_reports_a_replayed_redemption_as_held_without_starting() {
    own_process!();
    let authority = SharedAuthority::default();
    let r = Rig::new("echo start >> starts", true, Options::default(), move |body, _| {
        authority.handle(body, || result(json!({"mayStart": false})))
    })
    .await;
    run_once(once_runner(r.hub.cfg.clone(), r.launcher.clone())).await;
    assert!(!r.code.join("starts").exists());
    assert!(r.daemon.list().is_empty());
    let updates = r.fake.args("run_update");
    assert_eq!(updates.len(), 2);
    assert_eq!(updates[0]["operation"], "redeem");
    assert_eq!(updates[1]["operation"], "recover");
    assert_eq!(updates[1]["fence"], updates[0]["fence"]);
    assert_ne!(updates[1]["requestId"], updates[0]["requestId"]);
    assert!(r.reports().iter().all(|a| a["stopped"].is_null()));
}

#[tokio::test]
async fn a_verified_pre_spawn_failure_can_release_a_foreign_shared_hold() {
    own_process!();
    let authority = SharedAuthority::default();
    let r = Rig::new("", false, Options { missing_interpreter: true, ..Options::default() }, move |body, _| {
        authority.handle(body, || shared_permit(true))
    })
    .await;
    run_once(once_runner(r.hub.cfg.clone(), r.launcher.clone())).await;
    assert!(r.daemon.list().is_empty());
    let reports = r.reports();
    assert_eq!(reports.len(), 1);
    assert_eq!(reports[0]["status"], "failed");
    assert_eq!(reports[0]["stopped"], true);
    assert_eq!(reports[0]["release"], "release-held-run");
}

#[tokio::test]
async fn a_shared_run_with_a_live_terminal_job_keeps_its_hold_and_reports_why() {
    own_process!();
    let authority = SharedAuthority::default();
    let r = Rig::new(
        "trap '' HUP; set -m; echo start >> starts; sleep 60 </dev/null >/dev/null 2>&1 & echo $! > left.pid",
        true,
        Options::default(),
        move |body, _| authority.handle(body, || shared_permit(false)),
    )
    .await;
    run_once(once_runner(r.hub.cfg.clone(), r.launcher.clone())).await;
    assert_eq!(std::fs::read_to_string(r.code.join("starts")).unwrap(), "start\n");
    let pid = std::fs::read_to_string(r.code.join("left.pid")).unwrap().trim().parse().unwrap();
    assert!(pid_alive(pid));
    let updates = r.fake.args("run_update");
    assert_eq!(updates.len(), 2);
    assert_eq!(updates[1]["operation"], "recover");
    assert!(updates[1]["tail"].as_str().unwrap().contains("could not verify that every process stopped"));
    assert!(updates[1].get("stopped").is_none());
    assert!(updates[1].get("release").is_none());
    // SAFETY: this is the process recorded by the test command.
    assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
    eventually(|| !pid_alive(pid)).await;
    std::fs::remove_file(r.code.join("left.pid")).unwrap();
}

fn serve_shared(r: &Rig, name: &str) -> tokio::process::Child {
    let cfg = &r.hub.cfg;
    let json = json!({
        "url": cfg.url, "key": cfg.key, "device": cfg.device,
        "agents": {"agent": {"cmd": cfg.agents[0].1}},
        "dirs": {"default": r.code}, "autoUpdate": false,
    });
    std::fs::write(&cfg.path, json.to_string()).unwrap();
    std::fs::set_permissions(&cfg.path, std::fs::Permissions::from_mode(0o600)).unwrap();
    // Bind relative to the fixture so Darwin's socket limit is independent of the temp path.
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_krnld"));
    command
        .current_dir(&r.root)
        .arg("serve")
        .arg("--dir")
        .arg(r.root.join(name))
        .arg("--socket")
        .arg(format!("./{name}.sock"))
        .arg("--runner")
        .arg("--config")
        .arg(&cfg.path)
        .env("HOME", &r.home)
        .env("ATLAS_RUNNER_SCOPE", "0")
        .env("ATLAS_RUNNER_TAIL_MS", "60000")
        .env("ATLAS_RUNNER_BEAT_MS", "60000")
        .stdout(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

async fn crash_shared_runner(before_spawn: bool) {
    let authority = Arc::new(SharedAuthority::default());
    let fake = authority.clone();
    let first_pid = Arc::new(AtomicU32::new(0));
    let kill_on_redeem = first_pid.clone();
    let r = Rig::new(
        "echo start >> starts; echo \"$PPID\" > exec.pid; echo $$ > left.pid; exec /bin/sleep 60",
        true,
        Options::default(),
        move |body, _| {
            fake.handle(body, || {
                if before_spawn {
                    // The stand-in has committed redemption. Crash the runner before it can
                    // receive the permit. The test still owns the unreaped runner process.
                    let pid = kill_on_redeem.load(Ordering::SeqCst) as i32;
                    assert!(pid > 0);
                    // SAFETY: pid identifies the subprocess owned by this test.
                    assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
                    return Answer::Drop;
                }
                shared_permit(false)
            })
        },
    )
    .await;
    let mut first = serve_shared(&r, "a");
    first_pid.store(first.id().unwrap(), Ordering::SeqCst);
    eventually(|| authority.redeemed() && (before_spawn || written(&r.code.join("left.pid")))).await;
    let updates = r.fake.args("run_update");
    assert_eq!(updates.len(), 1, "no run report reached the authority before the crash");
    let redeem = &updates[0];
    let journal = r
        .root
        .join("kit/.agent.json.krnld/launches")
        .join(format!("{SHARED_RUN}.{}.json", redeem["nonce"].as_str().unwrap()));
    let record: Value = serde_json::from_slice(&std::fs::read(&journal).unwrap()).unwrap();
    assert_eq!(record["cleanup"]["report"]["fence"], redeem["fence"]);
    assert_eq!(record["cleanup"]["report"]["requestId"], redeem["requestId"]);

    if before_spawn {
        let status = tokio::time::timeout(Duration::from_secs(5), first.wait()).await.unwrap().unwrap();
        assert_eq!(status.signal(), Some(libc::SIGKILL));
    } else {
        first.kill().await.unwrap();
    }
    let mut recovered = serve_shared(&r, "b");
    eventually(|| r.fake.args("run_update").iter().any(|a| a["operation"] == "recover") && !journal.exists()).await;
    let updates = r.fake.args("run_update");
    assert_eq!(updates.len(), 2);
    assert_eq!(updates[1]["operation"], "recover");
    assert_eq!(updates[1]["nonce"], redeem["nonce"]);
    assert_eq!(updates[1]["fence"], redeem["fence"]);
    assert!(!authority.0.lock().unwrap().finished);
    if before_spawn {
        assert!(!r.code.join("starts").exists());
    } else {
        assert_eq!(std::fs::read_to_string(r.code.join("starts")).unwrap(), "start\n");
        let pid = std::fs::read_to_string(r.code.join("left.pid")).unwrap().trim().parse().unwrap();
        assert!(pid_alive(pid), "the restarted runner held a run that was still alive");
        // SAFETY: the marker names the only target started by this test.
        assert_eq!(unsafe { libc::kill(pid, libc::SIGKILL) }, 0);
        let wrapper = std::fs::read_to_string(r.code.join("exec.pid")).unwrap().trim().parse().unwrap();
        eventually(|| !pid_alive(pid) && !pid_alive(wrapper)).await;
        std::fs::remove_file(r.code.join("left.pid")).unwrap();
    }
    recovered.kill().await.unwrap();
}

#[tokio::test]
async fn a_runner_crash_after_redeem_and_before_spawn_recovers_without_starting() {
    own_process!();
    crash_shared_runner(true).await;
}

#[tokio::test]
async fn a_runner_crash_after_spawn_and_before_reporting_holds_the_only_started_command() {
    own_process!();
    crash_shared_runner(false).await;
}
