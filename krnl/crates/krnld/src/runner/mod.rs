//! The device runner, ported from `hub/public/agent/atlas-runner.mjs` (KOB-184): it asks KRNL OS
//! for runs addressed to this device's agents, claims them, and starts each in a krnld terminal
//! session (`PtyLauncher`), so a person can watch it, and reports how it ended. This is its
//! config, its calls to the hub, its claims, its loop and `launch`, and the live subscription it
//! waits on (`live`), with polling as the fallback. Kit updates are krnld's own self-update, which
//! waits for the runs (`Daemon::work`); an Update press the hub reports is handed to it (`set_updates`).
//!
//! Nothing starts the runner on its own: a config in `~/.atlas/agent.json` is not enough. It
//! would claim runs beside the atlas-runner already on the device, so it is started explicitly,
//! with `--config FILE` or for the homes `krnld pair` paired (`crate::homes`).
//!
//! Every part of atlas-runner.mjs the runner needs is ported. `NoLaunch` is a launcher that starts
//! nothing, for tests of the loop and its claims.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Deserialize;

mod api;
mod boxes;
mod claims;
mod config;
mod cwd;
mod cycle;
mod exec;
mod js;
mod last_words;
mod launch;
mod launches;
mod live;
pub mod mcp;
mod outbox;
mod plan;
mod resume;
mod tools;

pub use api::{ApiError, Hub};
pub use boxes::scopes_work;
pub(crate) use config::resolve_command;
pub use config::{config_path, load_config, Config, Preset};
pub use exec::exec_target;
pub use launch::{Active, Launch, Launcher, NoLaunch, PtyLauncher, Report, Started, Stop};
pub use live::Live;

use cwd::sweep_scratch;

/// A run the hub hands this device (runner_poll). `via` is the device's own agent that a named
/// agent (Scout) runs as.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Run {
    pub id: String,
    #[serde(default)]
    pub agent: String,
    #[serde(default)]
    pub via: Option<String>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub issue: Option<String>,
    #[serde(default)]
    pub resume: Option<serde_json::Value>,
    /// Asked for in chat, and the hub posts its last words as its answer (`last_words`).
    #[serde(default)]
    pub answer: bool,
}

impl Run {
    /// TS: `run.via || run.agent`, the device's agent that runs it.
    pub fn runs_as(&self) -> &str {
        self.via.as_deref().filter(|v| !v.is_empty()).unwrap_or(&self.agent)
    }
}

/// What run_claim answers. A win carries the run's own token and how far it reaches, and for
/// someone else's run (a held run) the release secret.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Claim {
    #[serde(default)]
    pub won: bool,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub release: Option<String>,
    #[serde(default)]
    pub level: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    /// The run as it is now, from a hub that says so: a message may have joined it since the poll.
    #[serde(default)]
    pub run: Option<Run>,
    #[serde(skip)]
    pub nonce: Option<String>,
    #[serde(skip)]
    pub cancel: Option<Arc<AtomicBool>>,
}

impl Claim {
    fn cancelled(&self) -> bool {
        self.cancel.as_ref().is_some_and(|cancel| cancel.load(Ordering::SeqCst))
    }
}

/// TS: POLL_MS, IDLE_POLL_MS and CLAIM_RETRY_MS, with their environment overrides.
#[derive(Debug, Clone, Copy)]
pub struct Timing {
    /// While a run is going: how often to look for a cancel.
    pub poll: Duration,
    /// Idle: a poll every 30 s.
    pub idle_poll: Duration,
    /// A claim not answered is asked again after this, times the tries so far.
    pub claim_retry: Duration,
}

impl Timing {
    pub fn from_env() -> Timing {
        let env = |name: &str, default: f64| ms(std::env::var(name).ok().as_deref(), default);
        Timing {
            poll: env("ATLAS_RUNNER_POLL_MS", 5000.0),
            idle_poll: env("ATLAS_RUNNER_IDLE_MS", 30_000.0),
            claim_retry: env("ATLAS_RUNNER_RETRY_MS", 1000.0),
        }
    }
}

/// TS: `Number(process.env.X) || default`, as setTimeout takes it: a delay below 1 ms or above
/// its maximum is 1 ms.
fn ms(value: Option<&str>, default: f64) -> Duration {
    let n = value.map_or(f64::NAN, js::string_number);
    let n = if n == 0.0 || n.is_nan() { default } else { n };
    let n = if (1.0..=2_147_483_647.0).contains(&n) { n } else { 1.0 };
    Duration::from_secs_f64(n / 1000.0)
}

#[derive(Default)]
struct State {
    /// TS: active, runId -> entry.
    active: HashMap<String, Arc<dyn Active>>,
    /// TS: starting, runs being claimed or started that are not in `active` yet.
    starting: HashMap<String, Arc<AtomicBool>>,
    /// Runs claimed and handed to the launcher whose last report has not gone yet: those in
    /// `active`, and those refused or ended whose report is still being sent (TS: `reporting`).
    launched: usize,
}

impl State {
    /// TS: `active.size + starting + reporting`, the work `once` and shutdown wait for.
    fn busy(&self) -> usize {
        self.starting.len() + self.launched
    }
}

/// One device's runner: its hub, the runs it has going, and how it starts them.
pub struct Runner {
    pub hub: Arc<Hub>,
    pub timing: Timing,
    /// TS: --once, one cycle, then wait for what it started.
    pub once: bool,
    launcher: Arc<dyn Launcher>,
    /// TS: RUNNER_ID
    runner_id: String,
    /// TS: CLAIMS_PATH, in this config's state folder.
    claims_path: PathBuf,
    state: Mutex<State>,
    stopping: AtomicBool,
    /// When a shutdown stops waiting, once one has begun.
    shutdown_by: std::sync::OnceLock<tokio::time::Instant>,
    /// A service's krnld's own updates, which Update presses go to (KOB-246). None for a krnld
    /// that does not update itself (TS: `KIT_ON` false), which leaves presses alone.
    updates: std::sync::OnceLock<Arc<crate::update::Updates>>,
    /// TS: loop's `wake`, which the live subscription calls when there is work, and a stop calls so
    /// the loop ends at once. A wake while a cycle is going is kept for the next wait, where the TS
    /// runner's is lost until the next heartbeat.
    wake: tokio::sync::Notify,
    /// The runs the live subscription last named that may be claimed without a poll.
    named: Mutex<Vec<String>>,
    /// How the last cycle went, for `health`: None before the first ends, then Ok or the error.
    last_cycle: Mutex<Option<Result<(), String>>>,
}

/// What a runner is doing, as `krnld homes` and the desktop app show it (`Runner::health`).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase", tag = "state")]
pub enum Health {
    /// No cycle has ended yet: it has not reached its home.
    Starting,
    /// It reached its home last time and has no run going.
    Idle,
    /// Runs going.
    Running { runs: usize },
    /// The last cycle failed (the home did not answer), or the runner stopped on an error.
    Error { error: String },
    /// It stopped as asked.
    Stopped,
}

impl Runner {
    /// A runner for `cfg` that starts its runs with `launcher`. A claim left by a runner that
    /// stopped before its answer came is forgotten here, as the TS runner does when it starts.
    pub fn new(cfg: Config, launcher: Arc<dyn Launcher>) -> anyhow::Result<Runner> {
        let claims_dir = state_dir(&cfg, true)
            .ok_or_else(|| anyhow::anyhow!("cannot use the claims folder {}", state_path(&cfg).display()))?;
        let claims_path = claims_dir.join("claims.json");
        let runner = Runner {
            hub: Arc::new(Hub::new(cfg)?),
            timing: Timing::from_env(),
            once: false,
            launcher,
            runner_id: random_uuid(),
            claims_path,
            state: Mutex::default(),
            stopping: AtomicBool::new(false),
            shutdown_by: std::sync::OnceLock::new(),
            updates: std::sync::OnceLock::new(),
            wake: tokio::sync::Notify::new(),
            named: Mutex::default(),
            last_cycle: Mutex::new(None),
        };
        runner.forget_leftover_claim()?;
        Ok(runner)
    }

    /// Hands Update presses to `updates`, and lets them hold new runs back. Only the first call
    /// counts.
    pub fn set_updates(&self, updates: Arc<crate::update::Updates>) {
        let _ = self.updates.set(updates);
    }

    /// Whether new runs wait for an update someone pressed Update for. TS: `pendingKit?.pressed`
    fn update_holds_runs(&self) -> bool {
        self.updates.get().is_some_and(|u| u.holds_runs())
    }

    /// TS: shutdown's `stopping = true`. The loop ends at its next turn and claims nothing more.
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.launcher.stop();
        self.wake.notify_one();
    }

    /// TS: atlas-runner.mjs shutdown. Claims nothing more, stops every run going, and waits for
    /// their last reports, for at most twice the kill grace and 5 s more. A report still unsent
    /// then is on disk, and goes when the runner next starts (outbox.rs, KOB-415). A second call
    /// waits for the same runs, until the same deadline.
    pub async fn shutdown(&self) {
        let deadline = *self.shutdown_by.get_or_init(|| {
            self.stop();
            let runs: Vec<_> = self.lock().active.values().cloned().collect();
            tracing::info!("stopping {} run(s)", runs.len());
            for run in runs {
                run.terminate(Stop::Stopped);
            }
            tokio::time::Instant::now() + 2 * boxes::KILL_GRACE + Duration::from_secs(5)
        });
        while self.lock().busy() > 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    fn stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// How many runs are going.
    pub fn active(&self) -> usize {
        self.lock().active.len()
    }

    /// How many runs are being claimed, started, run or reported.
    pub fn busy(&self) -> usize {
        self.lock().busy()
    }

    /// Notes how a cycle went, for `health`.
    fn cycle_went(&self, went: Result<(), String>) {
        *self.last_cycle.lock().unwrap_or_else(|e| e.into_inner()) = Some(went);
    }

    /// What the runner is doing now. A run going counts as running even while its home does not
    /// answer, since it is still going here.
    pub fn health(&self) -> Health {
        let runs = self.active();
        if self.stopping() {
            return Health::Stopped;
        }
        if runs > 0 {
            return Health::Running { runs };
        }
        match &*self.last_cycle.lock().unwrap_or_else(|e| e.into_inner()) {
            None => Health::Starting,
            Some(Ok(())) => Health::Idle,
            Some(Err(error)) => Health::Error { error: error.clone() },
        }
    }

    /// Where `krnld serve` keeps what `health` says for this runner, in its state folder, for the
    /// desktop app and `krnld homes` to read.
    pub fn status_path(&self) -> PathBuf {
        status_path(&self.hub.cfg.path)
    }
}

/// The status file of the runner for the config at `config` (`Runner::status_path`).
pub fn status_path(config: &Path) -> PathBuf {
    state_path_of(config).join("status.json")
}

/// Where the runner keeps its own state for one config: `.<config's name>.krnld/` beside it, so
/// two configs in one folder (one for each of two hubs) keep theirs apart, and no file can be
/// both the config and the runner's state. It holds claims, scratch records, reports and launches.
fn state_path(cfg: &Config) -> PathBuf {
    state_path_of(&cfg.path)
}

pub(crate) fn state_path_of(config: &Path) -> PathBuf {
    let kit = config.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let name = config.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    kit.join(format!(".{name}.krnld"))
}

/// The state folder, made when `make` and missing. None unless it is a folder of this
/// account's own that no other account can read or write: what is in it is trusted (a report
/// in it is sent with the device key, a name listed in it may be removed).
fn state_dir(cfg: &Config, make: bool) -> Option<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    let dir = state_path(cfg);
    if make {
        if let Err(e) = std::fs::DirBuilder::new().mode(0o700).create(&dir) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                tracing::info!("could not make {}: {e}", dir.display());
                return None;
            }
        }
    }
    let st = std::fs::symlink_metadata(&dir).ok()?;
    // SAFETY: geteuid(2) takes no arguments and cannot fail.
    let me = unsafe { libc::geteuid() };
    if !st.is_dir() || st.uid() != me || st.permissions().mode() & 0o077 != 0 {
        tracing::info!(
            "{} is not a private folder of this account's, so the runner keeps nothing there",
            dir.display()
        );
        return None;
    }
    Some(dir)
}

/// Writes a file only this account can read, whole or not at all: through a new file of a name
/// no one else can have made first (so not through a link someone put there), then renamed.
pub(crate) fn write_private(path: &Path, text: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.{}.tmp", random_uuid()));
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
    let written = f.write_all(text).and_then(|_| f.sync_all()).and_then(|_| std::fs::rename(&tmp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// Writes what a runner is doing, with this krnld's pid and the time, in its `status.json`, for
/// the desktop app and `krnld homes`. Best effort: a runner runs the same without it. The file
/// sits beside a config that may be in a shared folder, so it goes through `write_private`,
/// never through a link someone put there.
pub fn write_health(path: &Path, health: &Health) {
    let mut said = serde_json::to_value(health).unwrap_or_default();
    if matches!(health, Health::Error { error } if error == cycle::REJECTED) {
        said["revoked"] = serde_json::json!(true);
    }
    said["pid"] = serde_json::json!(std::process::id());
    said["at"] = serde_json::json!(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0));
    let _ = write_private(path, said.to_string().as_bytes());
}

/// TS: randomUUID, a version 4 UUID.
fn random_uuid() -> String {
    uuid::Builder::from_random_bytes(rand::random()).into_uuid().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_delay_from_the_environment_is_read_as_node_reads_it() {
        let ms = |v: Option<&str>| ms(v, 1000.0).as_micros();
        assert_eq!(ms(None), 1_000_000);
        assert_eq!(ms(Some("")), 1_000_000);
        assert_eq!(ms(Some("0")), 1_000_000);
        assert_eq!(ms(Some("soon")), 1_000_000);
        assert_eq!(ms(Some(" 250 ")), 250_000);
        assert_eq!(ms(Some("1e3")), 1_000_000);
        assert_eq!(ms(Some("0x10")), 16_000);
        assert_eq!(ms(Some("-5")), 1000);
        assert_eq!(ms(Some("Infinity")), 1000);
    }

    #[test]
    fn health_never_writes_through_a_link_beside_the_config() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("krnld-health-{}", random_uuid()));
        std::fs::create_dir(&dir).unwrap();
        let victim = dir.join("victim");
        std::fs::write(&victim, "keep").unwrap();
        let status = dir.join("status.json");
        // Someone who can write the config's folder links the old temporary name to a file.
        std::os::unix::fs::symlink(&victim, status.with_extension("json.tmp")).unwrap();
        write_health(&status, &Health::Starting);
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep");
        let said: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&status).unwrap()).unwrap();
        assert_eq!(said["pid"], std::process::id());
        assert_eq!(std::fs::metadata(&status).unwrap().permissions().mode() & 0o777, 0o600);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_runner_id_and_a_nonce_are_random_version_4_uuids() {
        let (a, b) = (random_uuid(), random_uuid());
        assert_ne!(a, b);
        let u = uuid::Uuid::parse_str(&a).unwrap();
        assert_eq!(u.get_version_num(), 4);
        assert_eq!(a, u.hyphenated().to_string());
    }
}
