//! Keeps one child process running: the connectors sidecar. It is started with one line on stdin
//! (its settings and keys), is ready once it prints a line saying so on stdout, and is started again
//! with backoff when it stops by itself. A new spec restarts it at once; no spec stops it. Stdin
//! stays open for the child's whole life, so the child sees it close and stops if this app dies
//! without stopping it (a crash, a kill); `kill_on_drop` covers the rest.

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::watch;

/// What to run. Not `Debug`: the stdin line holds keys.
pub(crate) struct Spec {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    /// The only environment the child gets, so nothing like `NODE_OPTIONS` reaches it.
    pub env: Vec<(OsString, OsString)>,
    /// One line, without its newline, written to the child's stdin when it starts.
    pub stdin_line: String,
    /// Values never written to the log, whatever the child prints.
    pub scrub: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum State {
    Stopped,
    Starting,
    /// Ready: its admin listener is on this port.
    Running {
        admin: u16,
        since_ms: f64,
    },
    /// It stopped by itself; it is started again at `retry_at_ms`.
    Waiting {
        attempt: u32,
        retry_at_ms: f64,
        last_exit: String,
        last_error: Option<String>,
    },
}

#[derive(Clone, Copy)]
pub(crate) struct Backoff {
    pub first: Duration,
    pub max: Duration,
    /// A child that ran this long counts as healthy: the next stop starts the backoff over.
    pub healthy_after: Duration,
    /// How long a child is given to stop on its own once stdin closes, before it is killed.
    pub grace: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Backoff {
            first: Duration::from_secs(2),
            max: Duration::from_secs(5 * 60),
            healthy_after: Duration::from_secs(60),
            grace: Duration::from_secs(5),
        }
    }
}

impl Backoff {
    /// The wait before attempt `n` (1 is the first restart): doubling, at most `max`.
    pub(crate) fn delay(&self, n: u32) -> Duration {
        let factor = 1u32.checked_shl(n.saturating_sub(1).min(20)).unwrap_or(u32::MAX);
        self.first.checked_mul(factor).unwrap_or(self.max).min(self.max)
    }
}

pub(crate) fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

pub(crate) struct Supervisor {
    spec: watch::Sender<Option<Arc<Spec>>>,
    state: watch::Receiver<State>,
}

impl Supervisor {
    /// Starts the supervising task on `runtime`, with nothing to run yet.
    pub(crate) fn start(runtime: &tokio::runtime::Handle, backoff: Backoff) -> Self {
        let (spec, specs) = watch::channel(None);
        let (states, state) = watch::channel(State::Stopped);
        runtime.spawn(supervise(specs, states, backoff));
        Supervisor { spec, state }
    }

    /// Runs `spec` from now on, restarting the child at once; `None` stops it.
    pub(crate) fn set(&self, spec: Option<Spec>) {
        self.spec.send_replace(spec.map(Arc::new));
    }

    pub(crate) fn state(&self) -> State {
        self.state.borrow().clone()
    }

    #[cfg(test)]
    pub(crate) fn watch(&self) -> watch::Receiver<State> {
        self.state.clone()
    }

    /// Stops the child and waits until it has gone, at most `limit`.
    pub(crate) async fn stop(&self, limit: Duration) {
        self.set(None);
        let mut state = self.state.clone();
        let _ = tokio::time::timeout(limit, state.wait_for(|s| *s == State::Stopped)).await;
    }
}

fn scrubbed(line: &str, secrets: &[String]) -> String {
    let mut out: String = line.chars().take(2000).collect();
    for s in secrets.iter().filter(|s| s.len() >= 6) {
        out = out.replace(s.as_str(), "[redacted]");
    }
    out
}

fn spawn(spec: &Spec) -> std::io::Result<Child> {
    let mut command = Command::new(&spec.program);
    command
        .args(&spec.args)
        .env_clear()
        .envs(spec.env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        // No console window for the child.
        command.creation_flags(0x0800_0000);
    }
    command.spawn()
}

/// Gives the child `grace` to stop once its stdin is closed, then kills it.
async fn stop_child(child: &mut Child, stdin: Option<ChildStdin>, grace: Duration) {
    drop(stdin);
    if tokio::time::timeout(grace, child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
}

fn describe(status: std::io::Result<std::process::ExitStatus>) -> String {
    match status {
        Ok(s) => match s.code() {
            Some(code) => format!("stopped with exit code {code}"),
            None => "was stopped by a signal".to_owned(),
        },
        Err(e) => format!("could not be watched ({})", e.kind()),
    }
}

/// One run of the child: until it exits (`Some(reason)`) or the spec changes (`None`).
async fn run_once(
    spec: &Spec,
    specs: &mut watch::Receiver<Option<Arc<Spec>>>,
    states: &watch::Sender<State>,
    backoff: &Backoff,
    last_error: &Arc<Mutex<Option<String>>>,
) -> Option<(String, Duration)> {
    let started = Instant::now();
    let mut child = match spawn(spec) {
        Ok(child) => child,
        Err(e) => return Some((format!("could not start ({})", e.kind()), Duration::ZERO)),
    };
    let mut stdin = child.stdin.take();
    if let Some(input) = stdin.as_mut() {
        let line = format!("{}\n", spec.stdin_line);
        if input.write_all(line.as_bytes()).await.is_err() || input.flush().await.is_err() {
            tracing::warn!(target: "krnl::connectors", "the connectors sidecar did not take its settings");
        }
    }
    // Kept here, not put back in `child.stdin`: `Child::wait` closes that first, and the sidecar takes
    // its stdin closing as the word to stop, so it would stop as soon as it started.
    let stdout = child.stdout.take().map(|out| {
        let states = states.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let ready = serde_json::from_str::<serde_json::Value>(&line).ok().filter(|v| v["ready"] == true);
                if let Some(admin) = ready.and_then(|v| v["admin"].as_u64()).and_then(|p| u16::try_from(p).ok()) {
                    states.send_replace(State::Running { admin, since_ms: now_ms() });
                }
            }
        })
    });
    let stderr = child.stderr.take().map(|err| {
        let (scrub, last_error) = (spec.scrub.clone(), last_error.clone());
        tokio::spawn(async move {
            let mut lines = BufReader::new(err).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let line = scrubbed(&line, &scrub);
                // The sidecar's own refusals start so; its log lines are JSON, already scrubbed there.
                if let Some(reason) = line.strip_prefix("krnl-connectors: ") {
                    *last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(reason.to_owned());
                }
                tracing::info!(target: "krnl::connectors", "{line}");
            }
        })
    });
    let ended = tokio::select! {
        status = child.wait() => Some((describe(status), started.elapsed())),
        _ = specs.changed() => {
            stop_child(&mut child, stdin.take(), backoff.grace).await;
            None
        }
    };
    // A child that has gone can no longer say it is ready: a late line must not overwrite the state
    // set next (Waiting, or Starting for a new spec).
    if let Some(task) = stdout {
        task.abort();
        let _ = task.await;
    }
    // Its stderr ends with it, so its last line (often the reason it stopped) is read before the state
    // says why. A grandchild holding the pipe open must not hold the supervisor: it waits a moment at most.
    if let Some(mut task) = stderr {
        if tokio::time::timeout(Duration::from_secs(2), &mut task).await.is_err() {
            task.abort();
        }
    }
    ended
}

async fn supervise(mut specs: watch::Receiver<Option<Arc<Spec>>>, states: watch::Sender<State>, backoff: Backoff) {
    let mut failures: u32 = 0;
    loop {
        let spec = specs.borrow_and_update().clone();
        let Some(spec) = spec else {
            failures = 0;
            states.send_replace(State::Stopped);
            if specs.changed().await.is_err() {
                return;
            }
            continue;
        };
        states.send_replace(State::Starting);
        let last_error = Arc::new(Mutex::new(None));
        let Some((last_exit, ran)) = run_once(&spec, &mut specs, &states, &backoff, &last_error).await else {
            // A new spec: start it at once, with a clean slate.
            failures = 0;
            continue;
        };
        failures = if ran >= backoff.healthy_after { 1 } else { failures.saturating_add(1) };
        let delay = backoff.delay(failures);
        let last_error = last_error.lock().unwrap_or_else(|e| e.into_inner()).clone();
        tracing::warn!(target: "krnl::connectors", "the connectors sidecar {last_exit}; starting it again in {} s", delay.as_secs());
        states.send_replace(State::Waiting {
            attempt: failures,
            retry_at_ms: now_ms() + delay.as_millis() as f64,
            last_exit,
            last_error,
        });
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            changed = specs.changed() => {
                if changed.is_err() {
                    return;
                }
                failures = 0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quick() -> Backoff {
        Backoff {
            first: Duration::from_millis(20),
            max: Duration::from_millis(80),
            healthy_after: Duration::from_secs(60),
            grace: Duration::from_secs(2),
        }
    }

    #[test]
    fn backoff_doubles_up_to_its_ceiling() {
        let b = Backoff::default();
        let secs: Vec<u64> = (1..=10).map(|n| b.delay(n).as_secs()).collect();
        assert_eq!(secs, [2, 4, 8, 16, 32, 64, 128, 256, 300, 300]);
        assert_eq!(b.delay(u32::MAX), b.max);
    }

    #[test]
    fn scrubbing_hides_every_secret_and_caps_the_line() {
        let line = "token github_pat_dummy_0001 and again github_pat_dummy_0001, short abc";
        let out = scrubbed(line, &["github_pat_dummy_0001".into(), "abc".into()]);
        assert_eq!(out, "token [redacted] and again [redacted], short abc");
        assert_eq!(scrubbed(&"x".repeat(5000), &[]).len(), 2000);
    }

    /// A stand-in for the sidecar: a shell script that reads its line from stdin.
    #[cfg(unix)]
    fn script(body: &str) -> Spec {
        Spec {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), body.into()],
            env: vec![("PATH".into(), "/usr/bin:/bin".into())],
            stdin_line: "{\"secret\":\"settings_dummy_0001\"}".into(),
            scrub: vec!["settings_dummy_0001".into()],
        }
    }

    #[cfg(unix)]
    async fn wait_for(sup: &Supervisor, what: impl Fn(&State) -> bool) -> State {
        let mut state = sup.watch();
        let found = tokio::time::timeout(Duration::from_secs(20), state.wait_for(|s| what(s))).await;
        found
            .expect("the supervisor never reached the state")
            .map(|s| State::clone(&s))
            .expect("the supervisor stopped")
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_ready_child_runs_and_stops_when_asked() {
        let sup = Supervisor::start(&tokio::runtime::Handle::current(), quick());
        // It echoes the settings it read to a file, then says it is ready and waits for stdin to close.
        let dir = std::env::temp_dir().join(format!("krnl-supervisor-{}-ready", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let got = dir.join("got");
        let body = format!(
            "read line; printf '%s' \"$line\" > '{}'; echo '{{\"ready\":true,\"admin\":4321}}'; cat > /dev/null; echo done >> '{}'",
            got.display(),
            got.display()
        );
        sup.set(Some(script(&body)));
        let running = wait_for(&sup, |s| matches!(s, State::Running { .. })).await;
        assert!(matches!(running, State::Running { admin: 4321, .. }));
        assert_eq!(std::fs::read_to_string(&got).unwrap(), "{\"secret\":\"settings_dummy_0001\"}");
        sup.stop(Duration::from_secs(10)).await;
        assert_eq!(sup.state(), State::Stopped);
        // It stopped on its own when stdin closed, rather than being killed.
        assert!(std::fs::read_to_string(&got).unwrap().ends_with("done\n"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The sidecar takes its stdin closing as the word to stop, so a running child must still have
    /// it open. The child asks only once the test has seen it running, so the supervisor is waiting on
    /// it by then.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_running_child_keeps_its_stdin_open() {
        let sup = Supervisor::start(&tokio::runtime::Handle::current(), quick());
        let dir = std::env::temp_dir().join(format!("krnl-supervisor-{}-stdin", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let go = dir.join("go");
        let _ = std::fs::remove_file(&go);
        // `read -t 0` succeeds at once when stdin has ended, and fails while it is open and empty.
        let body = format!(
            "read line; echo '{{\"ready\":true,\"admin\":1}}'; while [ ! -e '{}' ]; do sleep 0.05; done; \
             if read -t 0; then echo '{{\"ready\":true,\"admin\":3}}'; else echo '{{\"ready\":true,\"admin\":2}}'; fi; \
             cat > /dev/null",
            go.display()
        );
        let mut spec = script(&body);
        spec.program = "/bin/bash".into();
        sup.set(Some(spec));
        wait_for(&sup, |s| matches!(s, State::Running { admin: 1, .. })).await;
        std::fs::write(&go, "").unwrap();
        let answer = wait_for(&sup, |s| matches!(s, State::Running { admin: 2 | 3, .. })).await;
        assert!(matches!(answer, State::Running { admin: 2, .. }), "stdin was closed while it ran: {answer:?}");
        sup.stop(Duration::from_secs(10)).await;
        assert_eq!(sup.state(), State::Stopped);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_child_that_stops_is_started_again_with_backoff() {
        let sup = Supervisor::start(&tokio::runtime::Handle::current(), quick());
        sup.set(Some(script("read line; echo 'krnl-connectors: The settings need a workspaceKey' >&2; exit 3")));
        let first = wait_for(&sup, |s| matches!(s, State::Waiting { attempt: 1, .. })).await;
        let State::Waiting { last_exit, last_error, .. } = first else { unreachable!() };
        assert_eq!(last_exit, "stopped with exit code 3");
        assert_eq!(last_error.as_deref(), Some("The settings need a workspaceKey"));
        // Restarted on its own, and each restart waits longer.
        let third = wait_for(&sup, |s| matches!(s, State::Waiting { attempt: 3, .. })).await;
        assert!(matches!(third, State::Waiting { attempt: 3, .. }));
        // A fixed spec starts at once and runs.
        sup.set(Some(script("read line; echo '{\"ready\":true,\"admin\":9}'; cat > /dev/null")));
        wait_for(&sup, |s| matches!(s, State::Running { admin: 9, .. })).await;
        sup.stop(Duration::from_secs(10)).await;
        assert_eq!(sup.state(), State::Stopped);
    }

    /// A child that says it is ready and then stops at once: every stop is reported with its reason.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_reason_a_child_stopped_is_never_lost() {
        let sup = Supervisor::start(&tokio::runtime::Handle::current(), quick());
        sup.set(Some(script(
            "read line; echo '{\"ready\":true,\"admin\":5}'; echo 'krnl-connectors: boom' >&2; exit 4",
        )));
        let mut state = sup.watch();
        let mut seen = 0;
        while seen < 5 {
            tokio::time::timeout(Duration::from_secs(20), state.changed()).await.expect("no change").expect("open");
            if let State::Waiting { last_error, .. } = state.borrow_and_update().clone() {
                assert_eq!(last_error.as_deref(), Some("boom"));
                seen += 1;
            }
        }
        sup.stop(Duration::from_secs(10)).await;
    }

    /// Once a child has gone, a "ready" line it printed just before is not read any more: the state
    /// stays Waiting until the restart.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_dead_child_is_never_reported_running() {
        let slow = Backoff { first: Duration::from_secs(60), max: Duration::from_secs(60), ..quick() };
        let sup = Supervisor::start(&tokio::runtime::Handle::current(), slow);
        sup.set(Some(script("read line; echo '{\"ready\":true,\"admin\":5}'; exit 4")));
        wait_for(&sup, |s| matches!(s, State::Waiting { .. })).await;
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }
        assert!(matches!(sup.state(), State::Waiting { attempt: 1, .. }), "{:?}", sup.state());
        sup.stop(Duration::from_secs(10)).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_child_that_ignores_stdin_closing_is_killed() {
        let backoff = Backoff { grace: Duration::from_millis(100), ..quick() };
        let sup = Supervisor::start(&tokio::runtime::Handle::current(), backoff);
        sup.set(Some(script(
            "read line; echo '{\"ready\":true,\"admin\":7}'; trap '' TERM; while :; do sleep 1; done",
        )));
        wait_for(&sup, |s| matches!(s, State::Running { .. })).await;
        sup.stop(Duration::from_secs(10)).await;
        assert_eq!(sup.state(), State::Stopped);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_that_is_not_there_waits_and_says_why() {
        let sup = Supervisor::start(&tokio::runtime::Handle::current(), quick());
        let mut spec = script("");
        spec.program = "/nonexistent/krnl-node".into();
        sup.set(Some(spec));
        let state = wait_for(&sup, |s| matches!(s, State::Waiting { .. })).await;
        let State::Waiting { last_exit, .. } = state else { unreachable!() };
        assert!(last_exit.starts_with("could not start"), "{last_exit}");
        sup.set(None);
        wait_for(&sup, |s| *s == State::Stopped).await;
    }
}
