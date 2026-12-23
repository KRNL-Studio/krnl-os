//! The process group or systemd scope that belongs to a run.

#[cfg(target_os = "linux")]
use std::collections::HashMap;
use std::io;
#[cfg(target_os = "linux")]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::io::AsyncReadExt;
use tokio::task::JoinHandle;

use super::cwd::scratch_name;
use super::plan::Plan;
use super::Run;
use crate::protocol::Signal;
use crate::session::Session;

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

/// How long `quietly` waits for a program it asked to stop (SIGTERM) before it kills it (SIGKILL).
const QUIET_KILL_AFTER: Duration = Duration::from_secs(2);
/// How long `quietly` keeps reading once its program has gone. A process the program left running can
/// hold the pipe open for as long as it lives; what the program itself wrote is already there.
const QUIET_DRAIN: Duration = Duration::from_millis(200);
/// The most output `quietly` keeps. The rest is read and dropped.
const QUIET_MOST_OUT: usize = 1 << 20;

// TS: atlas-runner.mjs quietly. Departs from it on purpose: TS waits for ever on a program that ignores
// SIGTERM, or one that leaves a process holding its output open, and keeps all the output it is given.
// A `systemctl` or `ps` stuck that way stopped the runner's cleanup with it.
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
    let mut out = Vec::new();
    let status = {
        let read = async {
            // On the heap: inside this future, every caller's future would carry the 64 KB again.
            let mut bytes = vec![0u8; 65_536];
            loop {
                match stdout.read(&mut bytes).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let room = QUIET_MOST_OUT.saturating_sub(out.len());
                        out.extend_from_slice(&bytes[..n.min(room)]);
                    }
                }
            }
        };
        let wait = async {
            tokio::select! {
                status = child.wait() => status,
                _ = tokio::time::sleep(timeout) => {
                    if let Some(pid) = child.id() {
                        // SAFETY: this child has not been reaped, so its pid cannot have been reused.
                        unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
                    }
                    match tokio::time::timeout(QUIET_KILL_AFTER, child.wait()).await {
                        Ok(status) => status,
                        Err(_) => {
                            let _ = child.start_kill();
                            child.wait().await
                        }
                    }
                }
            }
        };
        tokio::pin!(read, wait);
        let mut read_all = false;
        let status = loop {
            tokio::select! {
                () = &mut read, if !read_all => read_all = true,
                status = &mut wait => break status,
            }
        };
        if !read_all {
            let _ = tokio::time::timeout(QUIET_DRAIN, read).await;
        }
        status
    };
    let code = status.ok().and_then(|s| s.code());
    // Decoded once, whole: a character split between two reads is kept.
    let out = String::from_utf8_lossy(&out);
    let out = out.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}').to_owned();
    Quiet { code, out }
}

/// `name` in one of PATH's absolute folders. A relative folder is never used: the terminal's
/// spawn would look in it from the run's own folder, where a repository can put a program of
/// that name, and it would start with the run's token.
fn system_command(name: &str) -> Option<String> {
    system_command_in(&std::env::var_os("PATH")?, name)
}

fn system_command_in(path: &std::ffi::OsStr, name: &str) -> Option<String> {
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|file| std::fs::metadata(file).is_ok_and(|m| m.is_file()))
        .map(|file| file.to_string_lossy().into_owned())
}

/// systemd-run and systemctl by their full paths, or by name when PATH has neither (scopes then
/// do not work, and a run in one is refused).
fn systemd(name: &str) -> String {
    static FOUND: OnceLock<(Option<String>, Option<String>)> = OnceLock::new();
    let (run, ctl) = FOUND.get_or_init(|| (system_command("systemd-run"), system_command("systemctl")));
    let found = if name == "systemd-run" { run } else { ctl };
    found.clone().unwrap_or_else(|| format!("/usr/bin/{name}"))
}

/// Says that a scope's command is to be handed on as written. From systemd 254 `systemd-run --scope`
/// can put its arguments through systemd's own `$NAME` expansion, and newer ones do so unless told not
/// to: `$$` became `$`, and a `$NAME` in a prompt became the runner's own environment value.
const LITERAL_ARGS: &str = "--expand-environment=no";
/// Whether this systemd-run takes [`LITERAL_ARGS`]. One that does not is older than the expansion.
static TAKES_LITERAL_ARGS: OnceLock<bool> = OnceLock::new();

/// Whether `systemd-run --user --scope` runs a command here, with or without [`LITERAL_ARGS`].
fn scope_probe(literal: bool) -> bool {
    let mut args = vec!["--user", "--scope", "--quiet", "--collect"];
    if literal {
        args.push(LITERAL_ARGS);
    }
    args.extend(["--", "true"]);
    let child = std::process::Command::new(systemd("systemd-run"))
        .args(args)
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
}

// TS: atlas-runner.mjs scopesWork
pub fn scopes_work() -> bool {
    static SCOPES: OnceLock<bool> = OnceLock::new();
    *SCOPES.get_or_init(|| {
        let available = cfg!(target_os = "linux")
            && std::env::var("ATLAS_RUNNER_SCOPE").ok().as_deref() != Some("0")
            && system_command("systemd-run").is_some()
            && system_command("systemctl").is_some()
            && {
                let literal = scope_probe(true);
                let _ = TAKES_LITERAL_ARGS.set(literal);
                literal || scope_probe(false)
            };
        tracing::debug!(
            "{}",
            if available { "runs get their own systemd scope" } else { "runs get their own process group" }
        );
        available
    })
}

// TS: atlas-runner.mjs recoverLaunches
pub(super) async fn scope_status(unit: &str) -> String {
    let args = ["--user".into(), "is-active".into(), unit.into()];
    quietly(&systemd("systemctl"), &args, Duration::from_secs(10)).await.out
}

// TS: atlas-runner.mjs cleanupGone
pub(super) async fn cleanup_gone(scope: Option<&str>, container: Option<&str>) -> bool {
    let Some(unit) = scope.filter(|_| container.is_none_or(|kind| kind == "scope")) else {
        return false;
    };
    let state = scope_status(unit).await;
    if state != "active" {
        return state == "inactive";
    }
    let args = ["--user".into(), "stop".into(), unit.into()];
    quietly(&systemd("systemctl"), &args, Duration::from_secs(10)).await;
    scope_status(unit).await == "inactive"
}

pub(super) struct RunBox {
    pub file: String,
    pub args: Vec<String>,
    pub what: String,
    unit: Option<String>,
    pgid: i32,
    leader: Option<Arc<Session>>,
    #[cfg(target_os = "linux")]
    owned: Mutex<HashMap<i32, OwnedFd>>,
    /// Seen with nothing left in it. No process can join a session or a group that has none,
    /// so it stays empty, and its ids may be handed out again: nothing is signalled after this.
    gone: AtomicBool,
    signals: Mutex<Vec<JoinHandle<()>>>,
}

// TS: atlas-runner.mjs boxFor
pub(super) fn box_for(run: &Run, p: &Plan, scopes: bool) -> RunBox {
    if scopes {
        let unit = format!("atlas-run-{}.scope", scratch_name(&run.id));
        let mut args = vec!["--user".into(), "--scope".into(), "--quiet".into(), "--collect".into()];
        if TAKES_LITERAL_ARGS.get().copied().unwrap_or(false) {
            args.push(LITERAL_ARGS.into());
        }
        args.extend([format!("--unit={unit}"), "--".into(), p.file.clone()]);
        args.extend(p.args.clone());
        return RunBox {
            file: systemd("systemd-run"),
            args,
            what: unit.clone(),
            unit: Some(unit),
            pgid: 0,
            leader: None,
            #[cfg(target_os = "linux")]
            owned: Mutex::new(HashMap::new()),
            gone: AtomicBool::new(false),
            signals: Mutex::new(Vec::new()),
        };
    }
    RunBox {
        file: p.file.clone(),
        args: p.args.clone(),
        what: if cfg!(windows) { "its process" } else { "its process group" }.into(),
        unit: None,
        pgid: 0,
        leader: None,
        #[cfg(target_os = "linux")]
        owned: Mutex::new(HashMap::new()),
        gone: AtomicBool::new(false),
        signals: Mutex::new(Vec::new()),
    }
}

impl RunBox {
    pub(super) fn set_leader(&mut self, leader: Arc<Session>) {
        self.pgid = leader.view().pid.map_or(0, |pid| pid as i32);
        self.leader = Some(leader);
    }

    pub(super) fn scope(&self) -> Option<&str> {
        self.unit.as_deref()
    }

    // TS: atlas-runner.mjs boxFor.alive
    pub(super) async fn alive(&self) -> bool {
        if let Some(unit) = &self.unit {
            return scope_status(unit).await != "inactive";
        }
        if cfg!(windows) {
            return false;
        }
        if self.gone.load(Ordering::SeqCst) {
            return false;
        }
        if !group_gone(self.pgid).await {
            return true;
        }
        self.gone.store(true, Ordering::SeqCst);
        false
    }

    // TS: atlas-runner.mjs boxFor.signal
    pub(super) fn signal(&self, sig: Signal) -> bool {
        if let Some(unit) = &self.unit {
            let name = match sig {
                Signal::Interrupt => "SIGINT",
                Signal::Terminate => "SIGTERM",
                Signal::Kill => "SIGKILL",
            };
            let args = vec!["--user".into(), "kill".into(), format!("--signal={name}"), unit.clone()];
            let task = tokio::spawn(async move {
                let _ = quietly(&systemd("systemctl"), &args, Duration::from_secs(10)).await;
            });
            let mut signals = self.signals.lock().unwrap_or_else(|e| e.into_inner());
            signals.retain(|t| !t.is_finished());
            signals.push(task);
            return true;
        }
        // Session guards its group under the lock the wait thread clears before reaping the leader.
        !self.gone.load(Ordering::SeqCst) && self.leader.as_ref().is_some_and(|leader| self.signal_session(leader, sig))
    }

    #[cfg(not(target_os = "linux"))]
    fn signal_session(&self, leader: &Session, sig: Signal) -> bool {
        leader.signal(sig).is_ok()
    }

    #[cfg(target_os = "linux")]
    fn signal_session(&self, leader: &Session, sig: Signal) -> bool {
        let number = match sig {
            Signal::Interrupt => return leader.signal(sig).is_ok(),
            Signal::Terminate => libc::SIGTERM,
            Signal::Kill => libc::SIGKILL,
        };
        if leader
            .with_process_group(|sid| {
                let mut owned = self.owned.lock().unwrap_or_else(|e| e.into_inner());
                for pid in session_members(sid).unwrap_or_default() {
                    let Some((handle, group)) = session_process(pid, sid) else { continue };
                    if group != sid {
                        pidfd_signal(&handle, number);
                    }
                    owned.insert(pid, handle);
                }
                // SAFETY: the terminal's wait lock pins this ID until the signal has been sent.
                unsafe { libc::kill(-sid, number) };
            })
            .is_some()
        {
            return true;
        }
        // Once the leader is reaped, only the handles bound to processes during its
        // lifetime can be signalled. None can refer to a process that reused a PID.
        let owned = self.owned.lock().unwrap_or_else(|e| e.into_inner());
        let mut signalled = false;
        for handle in owned.values() {
            signalled |= pidfd_signal(handle, number);
        }
        signalled
    }

    pub(super) async fn finish(&self) {
        let tasks = std::mem::take(&mut *self.signals.lock().unwrap_or_else(|e| e.into_inner()));
        for task in tasks {
            task.abort();
            let _ = task.await;
        }
    }
}

// A run starts a terminal session of its own, which its process leads, so the session's id is that
// process's id, as is the group's. A pipe's child (TS) keeps everything it starts in its group, but
// in a terminal an interactive shell puts each job in a group of its own; those jobs are still in
// the session, so liveness checks account for the whole session.

#[cfg(target_os = "linux")]
fn session_process(pid: i32, sid: i32) -> Option<(OwnedFd, i32)> {
    // SAFETY: pidfd_open takes a process ID and flags. The descriptor it returns is ours.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return None;
    }
    // SAFETY: a successful pidfd_open returned a new descriptor.
    let handle = unsafe { OwnedFd::from_raw_fd(fd as i32) };
    // SAFETY: getsid and getpgid only query the given pid. Check membership after opening
    // the handle, which can never refer to a later process that reuses the pid.
    let group = unsafe {
        if libc::getsid(pid) == sid {
            libc::getpgid(pid)
        } else {
            -1
        }
    };
    (group > 0).then_some((handle, group))
}

#[cfg(target_os = "linux")]
fn pidfd_signal(handle: &OwnedFd, number: i32) -> bool {
    // SAFETY: the fd is a live descriptor from pidfd_open. A null siginfo is allowed.
    unsafe {
        libc::syscall(libc::SYS_pidfd_send_signal, handle.as_raw_fd(), number, std::ptr::null::<libc::siginfo_t>(), 0)
            == 0
    }
}

/// Two scans reduce the chance of missing a fork while looking through the process list.
async fn group_gone(group: i32) -> bool {
    if group <= 0 || !nothing_left(group) {
        return false;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
    nothing_left(group)
}

/// Whether group `group` and the session it leads are both empty, as far as one look can tell.
fn nothing_left(group: i32) -> bool {
    // SAFETY: signal 0 probes a process group without changing it.
    let led = unsafe { libc::kill(-group, 0) == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) };
    !led && session_members(group).is_some_and(|m| m.is_empty())
}

/// Every process in session `sid`, or None when that cannot be told: the processes could not
/// be listed, or one of them could not be asked.
fn session_members(sid: i32) -> Option<Vec<i32>> {
    let mut members = Vec::new();
    for pid in every_pid()? {
        // SAFETY: getsid(2) reads no memory of ours.
        match unsafe { libc::getsid(pid) } {
            -1 if io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) => {}
            -1 => return None,
            s if s == sid => members.push(pid),
            _ => {}
        }
    }
    Some(members)
}

#[cfg(target_os = "linux")]
fn every_pid() -> Option<Vec<i32>> {
    let mut pids = Vec::new();
    for entry in std::fs::read_dir("/proc").ok()? {
        if let Ok(pid) = entry.ok()?.file_name().to_string_lossy().parse() {
            pids.push(pid);
        }
    }
    Some(pids)
}

#[cfg(target_os = "macos")]
fn every_pid() -> Option<Vec<i32>> {
    // SAFETY: with no buffer, proc_listallpids(3) only counts.
    let mut room = usize::try_from(unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) }).ok()? + 64;
    for _ in 0..4 {
        let mut pids = vec![0i32; room];
        let size = i32::try_from(room * std::mem::size_of::<i32>()).ok()?;
        // SAFETY: the buffer holds `size` bytes, which is all proc_listallpids writes.
        let n = usize::try_from(unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), size) }).ok()?;
        // A full buffer may have had more to say.
        if n < room {
            pids.truncate(n);
            return Some(pids);
        }
        room *= 2;
    }
    None
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn every_pid() -> Option<Vec<i32>> {
    None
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
        if !processes.signal(signal) {
            tracing::info!("ownership of {} could not be verified", processes.what);
            break;
        }
        tracing::info!("stopping what is left in {} ({name})", processes.what);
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

    #[test]
    fn a_system_command_is_found_only_in_an_absolute_folder() {
        let dir = std::env::temp_dir().join(format!("krnld-test-system-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        let t = Temp(std::fs::canonicalize(dir).unwrap());
        std::fs::write(t.0.join("bin/systemd-run"), "").unwrap();
        // A relative folder would be looked in from the run's own folder.
        let relative = std::ffi::OsString::from("bin");
        assert_eq!(system_command_in(&relative, "systemd-run"), None);
        let both = std::env::join_paths(["bin".into(), t.0.join("bin")]).unwrap();
        assert_eq!(system_command_in(&both, "systemd-run"), Some(t.0.join("bin/systemd-run").display().to_string()));
    }

    /// What a quiet command reads into is on the heap. Inside the future it was 64 KB that the future
    /// of every caller carried again, and the end of a scoped run overflowed a 2 MB stack.
    #[test]
    fn a_quiet_commands_future_does_not_carry_its_read_buffer() {
        let quiet = quietly("/bin/true", &[], Duration::from_secs(1));
        let status = scope_status("atlas-run-none.scope");
        let cleanup = cleanup_gone(Some("atlas-run-none.scope"), None);
        let sizes = [std::mem::size_of_val(&quiet), std::mem::size_of_val(&status), std::mem::size_of_val(&cleanup)];
        assert!(sizes.iter().all(|size| *size < 8192), "{sizes:?}");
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

    #[tokio::test]
    async fn quietly_kills_a_program_that_ignores_sigterm_and_stops_reading_once_its_program_is_gone() {
        let sh = |script: &str| vec!["-c".to_owned(), script.to_owned()];
        // It ignores SIGTERM: killed after the grace, not waited on for ever.
        let result = tokio::time::timeout(
            Duration::from_secs(8),
            quietly("/bin/sh", &sh("trap '' TERM; exec sleep 30"), Duration::from_millis(20)),
        )
        .await
        .expect("a program that ignores SIGTERM is killed");
        assert_eq!(result.code, None);
        // It exits at once but leaves a process holding its output open: its answer comes back now.
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            quietly("/bin/sh", &sh("sleep 10 & printf 'done\\n'"), Duration::from_secs(20)),
        )
        .await
        .expect("a process left holding the output does not hold up the answer");
        assert_eq!((result.code, result.out.as_str()), (Some(0), "done"));
        // A great deal of output: the first MiB is kept.
        let result = quietly("/bin/sh", &sh("head -c 3000000 /dev/zero | tr '\\0' a"), Duration::from_secs(20)).await;
        assert_eq!((result.code, result.out.len()), (Some(0), QUIET_MOST_OUT));
    }
}
