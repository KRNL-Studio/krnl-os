//! "Run agents on this computer": the app pairs krnld, the runner, with its own core and keeps it
//! running (Agents and Settings > Devices, hub/src/agents/LocalRunner.tsx).
//!
//! - krnld ships inside the app, beside its executable (a Tauri sidecar: `tauri.krnld.conf.json`,
//!   which the release build adds). A build without it says so, and the UI offers the device kit.
//! - Starting asks the core for a pairing code (the UI does, through `keys:startPairing`) and runs
//!   `krnld pair <this core> -` with the code on its stdin, never in its command line, where other
//!   accounts could read it. So the key comes the way every device's key comes, through
//!   `/api/pair`, and is kept by krnld in a file only this account can read. Its folder is
//!   `krnld/` beside the database, so a launch on another database (a smoke test's) has its own.
//! - Then either the app runs `krnld serve --runner --home <this core>` as its own child, restarts
//!   it if it stops (not more than three times in a row within a minute each), and stops it when
//!   the app quits; or, when the person chooses to keep agents running, krnld becomes a login
//!   service (`krnld service install --runner --home <this core>`, launchd on macOS, systemd on
//!   Linux) run from a copy of the binary in that folder, so updating the app never replaces a
//!   running service's file.
//! - The core keeps its port from launch to launch, but moves when that port is taken. The app
//!   remembers the address it paired krnld with, and when the core has moved, it moves the
//!   pairing too (`krnld rehome`) and installs the service again, so no krnld goes on sending the
//!   key to whatever listens on the old port.
//! - krnld reaches this core only through the core's own Unix socket, never its TCP port, which any
//!   account may take while the app is closed (core_socket.rs). Pairing gives krnld the socket's path
//!   (`--core-socket`); a pairing an older app made, or one whose socket moved with the data, gets it
//!   on the next launch (`krnld pin-core`). The login service gets the new krnld on the first launch
//!   with no active runs.
//! - The pairing is with one workspace of this core, and the app remembers which, so another
//!   workspace's Agents page says where krnld runs agents rather than showing its state as its own.
//! - What the runner is doing comes from krnld itself (`krnld homes --json`, which reads the status
//!   each runner writes), so the Agents page says starting, idle, running or the error honestly.
//!
//! Every command is granted only to the main windows on the core's loopback origin, as the app's
//! other commands are.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, State};

pub(crate) mod remote;

pub const COMMANDS: &[&str] = &["local_runner_status", "local_runner_start", "local_runner_stop"];

/// The service's name, beside the person's own `krnld` service if they have one. A launch on another
/// profile (profile.rs) names its own, so it never replaces the person's (`service_for`).
const SERVICE: &str = "krnld-desktop";

/// The login service's name for the keychain profile `profile`.
fn service_for(profile: &str) -> String {
    if profile == crate::profile::DEFAULT {
        SERVICE.to_owned()
    } else {
        format!("{SERVICE}-{profile}")
    }
}
/// A child that stops this soon after starting counts as failing to start.
const SHORT_LIFE: Duration = Duration::from_secs(60);
/// After this many short lives in a row the app stops restarting it and shows the error.
const TRIES: u32 = 3;

/// What the person chose, kept beside krnld's own state.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    cloud: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    revoked: bool,
    pub keep_running: bool,
    /// The pairing changed while the service had an active run. Install again on an idle launch.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    service_pending: bool,
    /// The core's address when the app paired krnld with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// The workspace krnld was paired with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

/// What the Agents page shows.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// unavailable, not_installed, stopped, starting, idle, running or error.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// The workspace krnld runs agents for: its name, as pairing gave it, and its id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub keep_running: bool,
}

impl Status {
    fn new(state: &str) -> Status {
        Status { state: state.into(), ..Status::default() }
    }
}

/// The child the app runs, while it runs one.
#[derive(Default)]
struct Supervised {
    /// The child's pid while it runs.
    pid: Option<u32>,
    /// Set to stop: the supervisor then neither restarts it nor counts its exit as a failure.
    stopping: bool,
    /// Why it stopped for good, when it did.
    failed: Option<String>,
    /// A supervisor thread is looking after a child.
    running: bool,
    /// Asked to start while a stop was still finishing: the supervisor starts krnld again once
    /// the old child has gone, rather than leaving nothing running.
    again: bool,
}

pub struct LocalRunner {
    origin: String,
    /// krnld's folder: its state, and its socket when the path is short enough.
    dir: PathBuf,
    krnld: Option<PathBuf>,
    /// The login service's name (`service_for`).
    service: String,
    /// The core's socket, which krnld reaches it through (core_socket.rs). None off Unix, or when the
    /// app could not make it.
    core_socket: Option<PathBuf>,
    remote: bool,
    child: Arc<(Mutex<Supervised>, Condvar)>,
}

/// The krnld this app runs: beside the app's own executable, where the bundle puts its sidecar
/// (and where `cargo build` puts it in development). A debug build may name another with
/// KRNL_KRNLD, for tests.
fn find_krnld() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(given) = std::env::var_os("KRNL_KRNLD").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(given));
    }
    if !cfg!(unix) {
        return None;
    }
    let beside = std::env::current_exe().ok()?.parent()?.join("krnld");
    beside.is_file().then_some(beside)
}

/// The arguments that name krnld's folders: `--dir`, and `--socket` in a short folder of this
/// account's own when the socket's path would not fit in the 104 bytes a Unix socket has.
pub fn dir_args(dir: &Path) -> Vec<String> {
    let mut args = vec!["--dir".to_string(), dir.to_string_lossy().into_owned()];
    if dir.join("krnld.sock").as_os_str().len() > 100 {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        dir.hash(&mut h);
        let uid = krnl_paths::uid();
        let socket = std::env::temp_dir().join(format!("krnl-{uid}")).join(format!("{:016x}.sock", h.finish()));
        let socket = if socket.as_os_str().len() > 100 {
            PathBuf::from(format!("/tmp/krnl-{uid}/{:016x}.sock", h.finish()))
        } else {
            socket
        };
        args.push("--socket".into());
        args.push(socket.to_string_lossy().into_owned());
    }
    args
}

impl LocalRunner {
    pub fn new(origin: &str, db: &Path, profile: &str, core_socket: Option<&Path>) -> LocalRunner {
        LocalRunner {
            service: service_for(profile),
            core_socket: core_socket.map(Path::to_owned),
            ..LocalRunner::with_krnld(origin, db, find_krnld())
        }
    }

    fn with_krnld(origin: &str, db: &Path, krnld: Option<PathBuf>) -> LocalRunner {
        let dir = db.parent().unwrap_or(Path::new(".")).join("krnld");
        LocalRunner {
            origin: origin.to_owned(),
            dir,
            krnld,
            service: SERVICE.to_owned(),
            core_socket: None,
            remote: false,
            child: Arc::new((Mutex::new(Supervised::default()), Condvar::new())),
        }
    }

    fn choice_file(&self) -> PathBuf {
        self.dir.join("desktop.json")
    }

    fn choice(&self) -> Choice {
        std::fs::read(self.choice_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn save_choice(&self, c: &Choice) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir).map_err(|e| format!("Could not make {}: {e}", self.dir.display()))?;
        let text = serde_json::to_vec(c).unwrap_or_default();
        std::fs::write(self.choice_file(), text).map_err(|e| format!("Could not save the choice: {e}"))
    }

    /// `krnld <args> --dir <dir>`, its output, or what it said when it failed.
    fn krnld(&self, args: &[&str]) -> Result<String, String> {
        self.krnld_fed(args, None)
    }

    /// `krnld`, given `input` on stdin: a secret goes there, never into its command line, where other
    /// accounts on this computer can read it (`ps`, `/proc/<pid>/cmdline`).
    fn krnld_fed(&self, args: &[&str], input: Option<&str>) -> Result<String, String> {
        let krnld = self.krnld.as_ref().ok_or(NO_KRNLD)?;
        let mut child = Command::new(krnld)
            .args(args)
            .args(dir_args(&self.dir))
            .stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(if self.remote { Stdio::null() } else { Stdio::piped() })
            .spawn()
            .map_err(|e| format!("Could not run krnld: {e}"))?;
        if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
            use std::io::Write;
            // A line is far smaller than a pipe holds, so this never waits on krnld reading it. One that
            // stopped without reading says why below.
            let _ = stdin.write_all(format!("{input}\n").as_bytes());
        }
        let out = child.wait_with_output().map_err(|e| format!("Could not run krnld: {e}"))?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            let said = String::from_utf8_lossy(&out.stderr);
            let said = said.trim().trim_start_matches("krnld: ");
            Err(if said.is_empty() { format!("krnld stopped ({})", out.status) } else { said.to_owned() })
        }
    }

    fn origin(&self) -> &str {
        self.origin.trim_end_matches('/')
    }

    /// The home at `url` as krnld lists it, if krnld is paired with it.
    fn home_at(&self, url: &str) -> Option<Value> {
        let listed: Value = serde_json::from_str(&self.krnld(&["homes", "--json"]).ok()?).ok()?;
        listed.as_array()?.iter().find(|h| h["url"] == url).cloned()
    }

    /// This core's home as krnld lists it, if krnld is paired with it.
    fn home(&self) -> Option<Value> {
        self.home_at(self.origin())
    }

    fn has_active_run(&self, url: &str) -> bool {
        self.home_at(url).is_some_and(|home| home["health"]["state"] == "running")
    }

    /// The core moved to another port since krnld was paired with it: the pairing moves with it,
    /// and `resume` installs a login service again for the new address. Without this the card would
    /// say Not installed, and the service would go on sending the device key to the old port, to
    /// whatever listens there now. Says whether it moved.
    fn follow_port(&self, c: &mut Choice) -> Result<bool, String> {
        let Some(old) = c.origin.clone().filter(|o| o.trim_end_matches('/') != self.origin()) else {
            return Ok(false);
        };
        let old = old.trim_end_matches('/').to_owned();
        if self.home_at(&old).is_some() {
            if self.home().is_some() {
                // Paired again at the new port already: the old pairing only holds a stale key.
                self.krnld(&["unpair", &old])?;
            } else {
                self.krnld(&["rehome", &old, self.origin()])?;
            }
        }
        c.origin = Some(self.origin().to_owned());
        self.save_choice(c)?;
        Ok(true)
    }

    /// krnld is paired with this core, but not through its socket at the path the app has now: a
    /// pairing an older app made over TCP, or one whose socket moved with the data. It is given the
    /// socket, and from then on never reaches this core any other way. Says whether it changed.
    fn pin_core(&self) -> Result<bool, String> {
        let (Some(socket), Some(home)) = (&self.core_socket, self.home()) else {
            return Ok(false);
        };
        let socket = socket.to_string_lossy();
        if home["coreSocket"].as_str() == Some(socket.as_ref()) {
            return Ok(false);
        }
        self.krnld(&["pin-core", self.origin(), &socket])?;
        Ok(true)
    }

    fn service_running(&self) -> bool {
        self.krnld(&["service", "status", "--name", &self.service]).is_ok_and(|said| said.starts_with("running"))
    }

    pub fn status(&self) -> Status {
        if self.krnld.is_none() {
            return Status::new("unavailable");
        }
        let choice = self.choice();
        let Some(home) = self.home() else {
            return Status { keep_running: choice.keep_running, ..Status::new("not_installed") };
        };
        let device = home["device"].as_str().map(String::from);
        let (pid, failed, restarting) = {
            let s = self.child.0.lock().unwrap_or_else(|e| e.into_inner());
            // Between two starts of a child that stopped by itself: it is about to start again.
            (s.pid, s.failed.clone(), s.running && !s.stopping && s.pid.is_none() && s.failed.is_none())
        };
        let alive = pid.is_some() || restarting || (!self.remote && choice.keep_running && self.service_running());
        let health = &home["health"];
        let mut status = Status {
            device,
            // Remote pairings always have a workspace id. Keep server text out of the bridge.
            workspace: if self.remote { None } else { home["workspace"].as_str().map(String::from) },
            workspace_id: choice.workspace_id.clone(),
            keep_running: choice.keep_running,
            ..Status::default()
        };
        status.state = if self.remote && choice.revoked {
            "revoked".into()
        } else if !alive {
            match failed {
                Some(error) if choice.enabled => {
                    status.error = Some(error);
                    "error".into()
                }
                _ => "stopped".into(),
            }
        } else {
            // What the runner said, if the krnld that said it is the one running now.
            let current = !restarting && (pid.is_none() || health["pid"].as_u64() == pid.map(u64::from));
            match health["state"].as_str() {
                Some(s @ ("idle" | "starting")) if current => s.into(),
                Some("running") if current => {
                    status.runs = health["runs"].as_u64();
                    "running".into()
                }
                Some("error") if current && health["revoked"] == true => "revoked".into(),
                Some("error") if current && self.remote => {
                    status.error = Some("The runner cannot reach this home. It will try again.".into());
                    "error".into()
                }
                Some("error") if current => {
                    status.error = health["error"].as_str().map(String::from);
                    "error".into()
                }
                _ => "starting".into(),
            }
        };
        status
    }

    /// Pairs with this core if need be (with `code`, made by the UI in `workspace_id`), then runs
    /// krnld: as the app's own child, or as a login service when `keep_running`.
    pub fn start(&self, code: Option<&str>, keep_running: bool, workspace_id: Option<&str>) -> Result<Status, String> {
        let krnld = self.krnld.clone().ok_or(NO_KRNLD)?;
        // Without the core's socket krnld would reach the core over TCP: it is not started.
        let socket = self.core_socket.as_ref().ok_or(NO_SOCKET)?.to_string_lossy().into_owned();
        std::fs::create_dir_all(&self.dir).map_err(|e| format!("Could not make {}: {e}", self.dir.display()))?;
        let mut choice = self.choice();
        let paired = self.home();
        if let (Some(home), Some(was), Some(asked)) = (&paired, &choice.workspace_id, workspace_id) {
            if was != asked {
                let name = home["workspace"].as_str().unwrap_or("another workspace");
                return Err(format!("krnld here runs agents for {name}. Open {name} to start or stop it."));
            }
        }
        if paired.is_none() || (code.is_some() && self.status().state == "revoked") {
            let code = code.filter(|c| !c.trim().is_empty()).ok_or("Pairing needs a code from this KRNL OS.")?;
            self.krnld_fed(&["pair", self.origin(), "-", "--core-socket", &socket], Some(code.trim()))?;
            choice.workspace_id = workspace_id.map(String::from);
        } else {
            self.pin_core()?;
        }
        choice.origin = Some(self.origin().to_owned());
        self.stop_child();
        if keep_running {
            self.install_when_idle(&mut choice)?;
        } else {
            choice.service_pending = false;
            self.uninstall_service();
            self.spawn(krnld);
        }
        choice.enabled = true;
        choice.keep_running = keep_running;
        self.save_choice(&choice)?;
        Ok(self.status())
    }

    /// A forced install restarts the service on Linux and stops all its runs. The pairing can
    /// already have the new socket, so the next launch needs a separate record of work left.
    fn install_when_idle(&self, choice: &mut Choice) -> Result<(), String> {
        choice.service_pending = true;
        if !self.has_active_run(self.origin()) {
            self.install_service()?;
            choice.service_pending = false;
        }
        Ok(())
    }

    /// Installs the login service for this core, run from a copy of krnld of its own, which its
    /// self-updates may replace, never the file inside the app.
    fn install_service(&self) -> Result<(), String> {
        let krnld = self.krnld.clone().ok_or(NO_KRNLD)?;
        let bin = self.dir.join("bin");
        std::fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
        let copy = bin.join("krnld");
        // A new file renamed over the old one: the service may be running the old one, and on
        // macOS rewriting a running signed binary in place can get the process killed.
        let tmp = bin.join(format!(".krnld.{}.tmp", std::process::id()));
        crate::executable::copy(&krnld, &tmp).and_then(|_| std::fs::rename(&tmp, &copy)).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("Could not copy krnld to {}: {e}", copy.display())
        })?;
        let out = Command::new(&copy)
            .args(["service", "install", "--name", &self.service, "--runner", "--home", self.origin(), "--force"])
            .args(dir_args(&self.dir))
            .stdin(Stdio::null())
            .output()
            .map_err(|e| format!("Could not run krnld: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().trim_start_matches("krnld: ").to_owned());
        }
        Ok(())
    }

    /// Stops krnld, the app's child and the service alike. The pairing stays, so starting again
    /// needs no new code.
    pub fn stop(&self) -> Result<Status, String> {
        self.stop_child();
        self.uninstall_service();
        self.save_choice(&Choice { enabled: false, keep_running: false, service_pending: false, ..self.choice() })?;
        Ok(self.status())
    }

    fn uninstall_service(&self) {
        if self.krnld(&["service", "status", "--name", &self.service]).is_ok_and(|s| !s.starts_with("not installed")) {
            if let Err(e) = self.krnld(&["service", "uninstall", "--name", &self.service, "--force"]) {
                tracing::warn!("could not remove the {} service: {e}", self.service);
            }
        }
    }

    /// When the app starts: follows the core to a new port and gives krnld the core's socket, then
    /// runs krnld again if the person had it running with the app.
    pub fn resume(&self) {
        let mut c = self.choice();
        if self.krnld.is_some() {
            // Rehoming moves the status file. Leave it where the active service writes it until
            // the next launch. The saved origin still records that the move is due.
            let old = c.origin.as_deref().map(|o| o.trim_end_matches('/'));
            if c.enabled && c.keep_running && old.is_some_and(|url| url != self.origin() && self.has_active_run(url)) {
                return;
            }
            let moved = self.follow_port(&mut c).unwrap_or_else(|e| {
                tracing::warn!("could not move krnld's pairing to {}: {e}", self.origin());
                false
            });
            let pinned = self.pin_core().unwrap_or_else(|e| {
                tracing::warn!("could not give krnld this core's socket: {e}");
                false
            });
            // A service still runs the krnld and the address it was installed with, and that krnld may
            // not know the socket: installed again, once, it runs this app's, for the core as it is now.
            if (moved || pinned || c.service_pending) && c.enabled && c.keep_running {
                let pending = c.service_pending;
                if let Err(e) = self.install_when_idle(&mut c) {
                    tracing::warn!("could not install the {} service again: {e}", self.service);
                }
                if c.service_pending != pending {
                    if let Err(e) = self.save_choice(&c) {
                        tracing::warn!("could not save the pending service update: {e}");
                    }
                }
            }
        }
        if c.enabled && !c.keep_running {
            match (self.krnld.clone(), &self.core_socket) {
                (Some(krnld), Some(_)) => self.spawn(krnld),
                (Some(_), None) => {
                    tracing::warn!("krnld is not started: {NO_SOCKET}");
                    self.child.0.lock().unwrap_or_else(|e| e.into_inner()).failed = Some(NO_SOCKET.into());
                }
                (None, _) => {}
            }
        }
    }

    /// Runs `krnld serve --runner --home <core>` and looks after it on a thread of its own.
    fn spawn(&self, krnld: PathBuf) {
        {
            let mut s = self.child.0.lock().unwrap_or_else(|e| e.into_inner());
            if s.running {
                // The last one is still stopping (its runs sending their last reports): its
                // supervisor starts krnld again once it has gone.
                if s.stopping {
                    s.again = true;
                }
                return;
            }
            *s = Supervised { running: true, ..Supervised::default() };
        }
        let child = self.child.clone();
        let mut args = vec!["serve".to_string(), "--runner".into(), "--home".into(), self.origin.clone()];
        args.extend(dir_args(&self.dir));
        // It stops if the app is killed rather than quit, so none is left polling a core that is gone.
        args.push("--with-parent".into());
        // Remote responses can be reflected in stderr. Keep only the typed health state.
        let log = (!self.remote).then(|| self.dir.join("krnld.log"));
        std::thread::spawn(move || supervise(&krnld, &args, log.as_deref(), &child));
    }

    /// Stops the app's child, if it runs one, and waits a moment for it: TERM lets krnld stop its
    /// runs and send their last reports.
    pub fn stop_child(&self) {
        let (lock, wake) = &*self.child;
        let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
        s.stopping = true;
        s.again = false;
        if let Some(pid) = s.pid {
            terminate(pid);
        }
        wake.notify_all();
        let deadline = Instant::now() + Duration::from_secs(5);
        while s.running && Instant::now() < deadline {
            s = wake.wait_timeout(s, Duration::from_millis(100)).unwrap_or_else(|e| e.into_inner()).0;
        }
    }
}

const NO_SOCKET: &str =
    "KRNL OS could not open its socket for krnld, so krnld cannot reach it safely. Quit KRNL OS and open it again.";

const NO_KRNLD: &str =
    "This build of KRNL OS does not include krnld, so it cannot run agents here. Use Connect a device instead.";

#[cfg(unix)]
fn terminate(pid: u32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGTERM: i32 = 15;
    // SAFETY: kill(2) on the child this app started and has not reaped (its supervisor reaps it).
    unsafe { kill(pid as i32, SIGTERM) };
}

#[cfg(not(unix))]
fn terminate(_pid: u32) {}

/// The last line krnld wrote to its log, which says why it stopped.
fn last_words(log: &Path) -> Option<String> {
    let text = std::fs::read_to_string(log).ok()?;
    text.lines().rev().map(str::trim).find(|l| !l.is_empty()).map(|l| {
        let l = l.trim_start_matches("krnld: ");
        // A tracing line ends with its message.
        l.rsplit_once(": ").filter(|_| l.contains(" ERROR ") || l.contains(" WARN ")).map_or(l, |(_, m)| m).to_owned()
    })
}

/// Runs krnld until it is asked to stop, starting it again when it stops by itself, unless it keeps
/// stopping soon after it starts: then it says why and leaves it.
fn run_until_stopped(krnld: &Path, args: &[String], log: Option<&Path>, child: &Arc<(Mutex<Supervised>, Condvar)>) {
    let (lock, wake) = &**child;
    let mut short = 0;
    loop {
        let out = log.and_then(|p| std::fs::OpenOptions::new().create(true).append(true).open(p).ok());
        let mut cmd = Command::new(krnld);
        cmd.args(args).stdin(Stdio::null()).stdout(Stdio::null());
        match out {
            Some(f) => cmd.stderr(f),
            None => cmd.stderr(Stdio::null()),
        };
        let started = Instant::now();
        let spawned = {
            let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
            if s.stopping {
                break;
            }
            match cmd.spawn() {
                Ok(c) => {
                    s.pid = Some(c.id());
                    Ok(c)
                }
                Err(e) => Err(format!("Could not start krnld: {e}")),
            }
        };
        let why = match spawned {
            Ok(mut c) => {
                let status = c.wait();
                let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
                s.pid = None;
                if s.stopping {
                    break;
                }
                let said = log.and_then(last_words).unwrap_or_default();
                match status {
                    Ok(st) if said.is_empty() => format!("krnld stopped ({st})"),
                    Ok(_) => said,
                    Err(e) => format!("krnld stopped: {e}"),
                }
            }
            Err(e) => e,
        };
        tracing::warn!("krnld stopped: {why}");
        short = if started.elapsed() < SHORT_LIFE { short + 1 } else { 1 };
        let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
        if short >= TRIES {
            s.failed = Some(why);
            break;
        }
        // A moment before the next start, which a stop cuts short.
        s = wake.wait_timeout(s, Duration::from_secs(u64::from(short))).unwrap_or_else(|e| e.into_inner()).0;
        if s.stopping {
            break;
        }
    }
}

/// Runs krnld until it is asked to stop, or gives up on it, and again when it was asked to start
/// while the last one was stopping.
fn supervise(krnld: &Path, args: &[String], log: Option<&Path>, child: &Arc<(Mutex<Supervised>, Condvar)>) {
    let (lock, wake) = &**child;
    loop {
        run_until_stopped(krnld, args, log, child);
        let mut s = lock.lock().unwrap_or_else(|e| e.into_inner());
        s.pid = None;
        if s.again {
            *s = Supervised { running: true, ..Supervised::default() };
            continue;
        }
        s.running = false;
        wake.notify_all();
        return;
    }
}

#[tauri::command]
pub async fn local_runner_status(runner: State<'_, Arc<LocalRunner>>) -> Result<Status, String> {
    let runner = runner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || runner.status()).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn local_runner_start(
    runner: State<'_, Arc<LocalRunner>>,
    code: Option<String>,
    keep_running: bool,
    workspace_id: Option<String>,
) -> Result<Status, String> {
    let runner = runner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || runner.start(code.as_deref(), keep_running, workspace_id.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_runner_stop(runner: State<'_, Arc<LocalRunner>>) -> Result<Status, String> {
    let runner = runner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || runner.stop()).await.map_err(|e| e.to_string())?
}

fn capability(origin: &str) -> CapabilityBuilder {
    COMMANDS.iter().fold(
        CapabilityBuilder::new("local-runner").local(false).remote(format!("{origin}/*")).window("main-*"),
        |cap, command| cap.permission(format!("allow-{}", command.replace('_', "-"))),
    )
}

/// Keeps the runner's state, grants its commands to the main windows on this launch's loopback
/// origin, and runs krnld again if it ran with the app last time.
pub fn install(
    app: &AppHandle,
    origin: &str,
    db: &Path,
    profile: &str,
    core_socket: Option<&Path>,
) -> tauri::Result<()> {
    let runner = Arc::new(LocalRunner::new(origin, db, profile, core_socket));
    runner.resume();
    app.manage(runner);
    app.add_capability(capability(origin))
}

/// The app is quitting: its krnld stops with it. A service keeps running.
pub fn on_exit(app: &AppHandle) {
    if let Some(homes) = app.try_state::<crate::remote_homes::RemoteHomes>() {
        homes.stop_runners();
    }
    if let Some(runner) = app.try_state::<Arc<LocalRunner>>() {
        runner.stop_child();
    }
}

#[cfg(all(test, unix))]
mod tests;
