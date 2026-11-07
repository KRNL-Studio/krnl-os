//! The process group or systemd scope that belongs to a run.

use std::io;
use std::process::Stdio;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;
use tokio::task::JoinHandle;

use super::config::resolve_command;
use super::cwd::scratch_name;
use super::plan::Plan;
use super::Run;
use crate::protocol::Signal;

// TS: atlas-runner.mjs KILL_GRACE_MS
pub(super) const KILL_GRACE: Duration = Duration::from_secs(10);

// TS: atlas-runner.mjs LEFT_GRACE_MS
pub(super) fn left_grace() -> Duration {
    super::ms(std::env::var("ATLAS_RUNNER_GRACE_MS").ok().as_deref(), 5000.0)
}

pub(super) struct Quiet {
    #[allow(dead_code, reason = "quietly returns the exit code as well as its output, as in TS")]
    pub code: Option<i32>,
    pub out: String,
}

// TS: atlas-runner.mjs quietly
pub(super) async fn quietly(file: &str, args: &[String], timeout: Duration) -> Quiet {
    let child = tokio::process::Command::new(file)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn();
    let Ok(mut child) = child else { return Quiet { code: None, out: String::new() } };
    let mut stdout = child.stdout.take().expect("stdout was piped");
    let read = async {
        let mut out = String::new();
        let mut bytes = [0; 65_536];
        loop {
            match stdout.read(&mut bytes).await {
                Ok(0) | Err(_) => break,
                Ok(n) => out.push_str(&String::from_utf8_lossy(&bytes[..n])),
            }
        }
        out
    };
    let wait = async {
        tokio::select! {
            status = child.wait() => status,
            _ = tokio::time::sleep(timeout) => {
                if let Some(pid) = child.id() {
                    // SAFETY: this child has not been reaped, so its pid cannot have been reused.
                    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
                }
                child.wait().await
            }
        }
    };
    let (out, status) = tokio::join!(read, wait);
    let code = status.ok().and_then(|s| s.code());
    let out = out.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}').to_owned();
    Quiet { code, out }
}

// TS: atlas-runner.mjs scopesWork
pub fn scopes_work() -> bool {
    static SCOPES: OnceLock<bool> = OnceLock::new();
    *SCOPES.get_or_init(|| {
        let available = cfg!(target_os = "linux")
            && std::env::var("ATLAS_RUNNER_SCOPE").ok().as_deref() != Some("0")
            && resolve_command("systemd-run").is_some()
            && resolve_command("systemctl").is_some()
            && {
                let child = std::process::Command::new("systemd-run")
                    .args(["--user", "--scope", "--quiet", "--collect", "--", "true"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
                match child {
                    Err(_) => false,
                    Ok(mut child) => {
                        let until = Instant::now() + Duration::from_secs(15);
                        loop {
                            match child.try_wait() {
                                Ok(Some(status)) => break status.code() == Some(0),
                                Err(_) => {
                                    let _ = child.kill();
                                    let _ = child.wait();
                                    break false;
                                }
                                Ok(None) if Instant::now() >= until => {
                                    // SAFETY: try_wait says this unreaped child is still running.
                                    unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
                                    break child.wait().is_ok_and(|s| s.code() == Some(0));
                                }
                                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                            }
                        }
                    }
                }
            };
        tracing::debug!(
            "{}",
            if available { "runs get their own systemd scope" } else { "runs get their own process group" }
        );
        available
    })
}

pub(super) struct RunBox {
    pub file: String,
    pub args: Vec<String>,
    pub what: String,
    unit: Option<String>,
    pgid: AtomicI32,
    signals: Mutex<Vec<JoinHandle<()>>>,
}

// TS: atlas-runner.mjs boxFor
pub(super) fn box_for(run: &Run, p: &Plan, suffix: &str, scopes: bool) -> RunBox {
    if scopes {
        let unit = format!("atlas-run-{}{suffix}.scope", scratch_name(&run.id));
        let mut args = vec![
            "--user".into(),
            "--scope".into(),
            "--quiet".into(),
            "--collect".into(),
            format!("--unit={unit}"),
            "--".into(),
            p.file.clone(),
        ];
        args.extend(p.args.clone());
        return RunBox {
            file: "systemd-run".into(),
            args,
            what: unit.clone(),
            unit: Some(unit),
            pgid: AtomicI32::new(0),
            signals: Mutex::new(Vec::new()),
        };
    }
    RunBox {
        file: p.file.clone(),
        args: p.args.clone(),
        what: if cfg!(windows) { "its process" } else { "its process group" }.into(),
        unit: None,
        pgid: AtomicI32::new(0),
        signals: Mutex::new(Vec::new()),
    }
}

impl RunBox {
    pub(super) fn set_pid(&self, pid: Option<u32>) {
        self.pgid.store(pid.map_or(0, |p| p as i32), Ordering::SeqCst);
    }

    // TS: atlas-runner.mjs boxFor.alive
    pub(super) async fn alive(&self) -> bool {
        if let Some(unit) = &self.unit {
            let result =
                quietly("systemctl", &["--user".into(), "is-active".into(), unit.clone()], Duration::from_secs(10))
                    .await;
            return !matches!(result.out.as_str(), "inactive" | "failed");
        }
        if cfg!(windows) {
            return false;
        }
        let group = self.pgid.load(Ordering::SeqCst);
        if group <= 0 {
            return true;
        }
        // SAFETY: signal 0 probes a process group without changing it.
        unsafe { libc::kill(-group, 0) == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) }
    }

    // TS: atlas-runner.mjs boxFor.signal
    pub(super) fn signal(&self, sig: Signal) {
        let (name, number) = match sig {
            Signal::Interrupt => ("SIGINT", libc::SIGINT),
            Signal::Terminate => ("SIGTERM", libc::SIGTERM),
            Signal::Kill => ("SIGKILL", libc::SIGKILL),
        };
        if let Some(unit) = &self.unit {
            let args = vec!["--user".into(), "kill".into(), format!("--signal={name}"), unit.clone()];
            let task = tokio::spawn(async move {
                let _ = quietly("systemctl", &args, Duration::from_secs(10)).await;
            });
            let mut signals = self.signals.lock().unwrap_or_else(|e| e.into_inner());
            signals.retain(|t| !t.is_finished());
            signals.push(task);
        } else if !cfg!(windows) {
            let group = self.pgid.load(Ordering::SeqCst);
            if group > 0 {
                // TS has this window too: a group id handed out again could be signalled. The session's own signal never has it.
                // SAFETY: a negative, non-zero pid addresses only that process group.
                unsafe { libc::kill(-group, number) };
            }
        }
    }

    pub(super) async fn finish(&self) {
        let tasks = std::mem::take(&mut *self.signals.lock().unwrap_or_else(|e| e.into_inner()));
        for task in tasks {
            task.abort();
            let _ = task.await;
        }
    }
}

// TS: atlas-runner.mjs reap
pub(super) async fn reap(processes: &RunBox, left_grace: Duration) -> bool {
    for (wait, signal) in
        [(left_grace, Some(Signal::Terminate)), (KILL_GRACE, Some(Signal::Kill)), (Duration::from_secs(5), None)]
    {
        let until = Instant::now() + wait;
        while Instant::now() < until {
            if !processes.alive().await {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let Some(signal) = signal else { break };
        let name = if signal == Signal::Terminate { "SIGTERM" } else { "SIGKILL" };
        tracing::info!("stopping what is left in {} ({name})", processes.what);
        processes.signal(signal);
    }
    !processes.alive().await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(std::path::PathBuf);

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn quietly_keeps_the_status_trims_output_times_out_and_catches_a_missing_program() {
        let dir = std::env::temp_dir().join(format!("krnld-test-quiet-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let t = Temp(dir);
        let args = |script: &str| {
            vec!["-c".into(), format!("cd \"$1\"; {script}"), "quiet".into(), t.0.to_string_lossy().into_owned()]
        };
        let result = quietly("/bin/sh", &args("printf ' \\tvalue \\n'; exit 3"), Duration::from_secs(2)).await;
        assert_eq!(result.code, Some(3));
        assert_eq!(result.out, "value");
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            quietly("/bin/sh", &args("exec sleep 30"), Duration::from_millis(20)),
        )
        .await
        .unwrap();
        assert_eq!(result.code, None);
        let result = quietly(&t.0.join("absent").to_string_lossy(), &[], Duration::from_secs(1)).await;
        assert_eq!(result.code, None);
        assert!(result.out.is_empty());
    }
}
