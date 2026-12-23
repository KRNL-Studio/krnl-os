//! Starting a claimed run in a krnld terminal session and reporting how it ended.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::task::JoinHandle;

use super::api::{AuthorityUpdate, Fence, Operation};
use super::boxes::{self, RunBox, KILL_GRACE};
use super::cwd::{inside, made, now_ms, own_scratch, scratch, scratch_name, touch_scratch};
use super::js::js_slice_end;
use super::last_words::{cleaned, LastWords};
use super::launches::Cleanup;
use super::plan::{plan, tail_of, Plan};
use super::resume::{self, SessionEnv};
use super::tools::Level;
use super::{ApiError, Claim, Config, Hub, Preset, Run};
use crate::daemon::Daemon;
use crate::protocol::{Kind, RunRef, Signal, State};
use crate::session::Session;
use crate::{Command, Tap};

/// Why a run is stopped (TS: `entry.killed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    Cancelled,
    Timeout,
    Stopped,
}

/// A run that is going: its entry in the runner's `active` runs.
pub trait Active: Send + Sync {
    /// TS: atlas-runner.mjs terminate. Stops everything the run started, not just the child.
    fn terminate(&self, why: Stop);

    /// The folder the run works in. The scratch sweep leaves it while the run goes, as it does
    /// the run's own folder (KOB-414): a resumed run works in an earlier run's.
    fn cwd(&self) -> Option<PathBuf> {
        None
    }
}

/// A run that has started.
pub struct Started {
    pub run: Arc<dyn Active>,
    /// Ready once the run has ended and its last report has gone: it then leaves `active`.
    pub ended: Pin<Box<dyn Future<Output = ()> + Send>>,
}

pub type Launch = Pin<Box<dyn Future<Output = anyhow::Result<Started>> + Send>>;

/// How the loop starts a claimed run (TS: atlas-runner.mjs launch). An error is the run refused
/// before anything started: the loop reports it as failed, with the error as its tail.
pub trait Launcher: Send + Sync {
    fn launch(&self, hub: Arc<Hub>, run: Run, claim: Claim) -> Launch;

    /// Keeps krnld from being replaced while a run is claimed, started and reported, until it is
    /// dropped (`Daemon::work`). None while krnld is being replaced: no run is claimed then (TS:
    /// cycle claims nothing while a kit is going in).
    fn work(&self) -> Option<Box<dyn Send>> {
        Some(Box::new(()))
    }

    /// TS: shutdown's `stopping`, as the launcher sees it before starting a run.
    fn stop(&self) {}
}

/// A launcher that starts nothing: every run it is handed is refused, and reported as failed with
/// the reason. For tests of the loop and its claims; `krnld serve` always starts runs with
/// `PtyLauncher`.
pub struct NoLaunch;

/// What `NoLaunch` says of a run it refuses.
pub const NO_LAUNCH: &str = "this krnld starts no runs";

impl Launcher for NoLaunch {
    fn launch(&self, _hub: Arc<Hub>, _run: Run, _claim: Claim) -> Launch {
        Box::pin(std::future::ready(Err(anyhow::anyhow!(NO_LAUNCH))))
    }
}

/// What a run_update says about a run that has ended.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Report {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<i32>,
    pub tail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<Value>,
    /// The agent's last words, when the hub posts them and has not had them yet.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retain: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nonce: Option<String>,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub authority: Option<AuthorityUpdate>,
}

#[derive(Debug, thiserror::Error)]
#[error("launch authorisation was not confirmed")]
struct LaunchHeld;

#[derive(Debug, thiserror::Error)]
#[error("target startup could not be confirmed. The run is held.")]
struct LaunchUnconfirmed;

#[derive(Debug, thiserror::Error)]
#[error("cancelled")]
struct LaunchCancelled;

#[derive(Debug, thiserror::Error)]
#[error("cancelled before its runner started it")]
struct LaunchSettled;

#[derive(Debug, thiserror::Error)]
#[error(transparent)]
struct SharedLaunchRefused(anyhow::Error);

impl Hub {
    /// TS: atlas-runner.mjs report. A lost report is a run stuck "running" forever, so it is
    /// sent until the hub answers or says no.
    pub async fn report<A: Serialize>(&self, run_id: &str, args: &A) -> Option<Value> {
        self.send_report(run_id, args).await.ok()
    }

    /// `report`, with the hub's no when it said one.
    pub(super) async fn send_report<A: Serialize>(&self, run_id: &str, args: &A) -> Result<Value, ApiError> {
        #[derive(Serialize)]
        struct Update<'a, A> {
            id: &'a str,
            #[serde(flatten)]
            args: &'a A,
        }
        let mut delay = Duration::from_secs(2);
        loop {
            match self.api("run_update", &Update { id: run_id, args }).await {
                Ok(answer) => return Ok(answer),
                Err(e) if e.refused() => {
                    tracing::info!("could not report run {run_id}: {e}");
                    return Err(e);
                }
                Err(e) => {
                    tracing::debug!("report failed ({e}); retrying in {}s", delay.as_secs());
                    tokio::time::sleep(delay).await;
                    delay = (delay * 2).min(Duration::from_secs(60));
                }
            }
        }
    }

    /// TS: launch's finalReport. The last report of a held run (someone else's) lets go of it with
    /// the release secret, unless `let_go` is false. It is kept on disk until it has been
    /// answered, and a runner that stops before then sends it when it next starts (outbox.rs).
    pub async fn final_report(&self, run: &Run, claim: &Claim, mut args: Report, let_go: bool) -> Option<Value> {
        args.nonce.clone_from(&claim.nonce);
        let held = claim.release.as_deref().is_some_and(|r| !r.is_empty());
        if let_go && held {
            args.release.clone_from(&claim.release);
        }
        let answer = self.send_final(&run.id, &args).await;
        if let Some(nonce) = claim.nonce.as_deref().filter(|_| let_go && answer.is_some()) {
            self.forget_launch(&run.id, nonce);
        }
        answer
    }

    async fn confirm_stopped(&self, run: &Run, claim: &Claim, fence: Fence, mut report: Report) {
        report.nonce.clone_from(&claim.nonce);
        report.release.clone_from(&claim.release);
        report.authority = Some(AuthorityUpdate::new(fence, None, true));
        if self.send_final(&run.id, &report).await.is_some() {
            self.forget_launch(&run.id, claim.nonce.as_deref().expect("a fenced claim has a nonce"));
        }
    }

    async fn report_held(&self, id: &str, nonce: &str, fence: Fence, tail: String) {
        tracing::info!("run {id}: reporting unconfirmed launch or termination to the authority");
        let report = Report {
            tail,
            nonce: Some(nonce.to_owned()),
            authority: Some(AuthorityUpdate::new(fence, Some(Operation::Recover), false)),
            ..Report::default()
        };
        if let Some(answer) = self.send_final(id, &report).await {
            self.settle_recovery(id, nonce, &answer);
        }
    }

    /// TS: what launch reports when it cannot start a run (`run X refused`).
    pub(super) async fn refused(&self, run: &Run, claim: &Claim, e: &anyhow::Error) {
        if e.is::<SharedLaunchRefused>() {
            tracing::info!("shared run {} refused: {e:#}", run.id);
            return;
        }
        if e.is::<LaunchHeld>() {
            tracing::info!("run {} held: {e}", run.id);
            return;
        }
        if e.is::<LaunchSettled>() {
            tracing::info!("run {}: {e}", run.id);
            return;
        }
        tracing::info!("run {} refused: {e:#}", run.id);
        let status = if e.is::<LaunchCancelled>() { "cancelled" } else { "failed" };
        let uncertain = e.is::<LaunchUnconfirmed>();
        let args = Report {
            status: status.into(),
            tail: format!("[atlas-runner] {e:#}"),
            retain: uncertain.then_some(true),
            ..Report::default()
        };
        self.final_report(run, claim, args, !uncertain).await;
    }
}

// TS: atlas-runner.mjs RING_BYTES
const RING_BYTES: usize = 32768;
const CHECK_EVERY: Duration = Duration::from_millis(200);
/// How often a chat run's session file is looked at for its last words.
const LISTEN_EVERY: Duration = Duration::from_millis(100);
const ANSWER_GRACE: Duration = Duration::from_secs(5);

struct LaunchTiming {
    tail: Duration,
    beat: Duration,
    left_grace: Duration,
}

impl LaunchTiming {
    fn from_env() -> Self {
        let env = |key: &str, default| super::ms(std::env::var(key).ok().as_deref(), default);
        Self {
            // TS: atlas-runner.mjs TAIL_MS and RUN_BEAT_MS
            tail: env("ATLAS_RUNNER_TAIL_MS", 15_000.0),
            beat: env("ATLAS_RUNNER_BEAT_MS", 4.0 * 60_000.0),
            left_grace: boxes::left_grace(),
        }
    }
}

/// Runs claimed work in this daemon's terminal sessions. Its home is explicit so a caller can
/// supply a home of its own; CLI home overrides and timing are read once at construction.
#[derive(Clone)]
pub struct PtyLauncher {
    inner: Arc<LaunchState>,
}

struct LaunchState {
    daemon: Arc<Daemon>,
    home: PathBuf,
    env: SessionEnv,
    scopes: bool,
    executable: PathBuf,
    timing: LaunchTiming,
    active: Mutex<HashMap<String, Arc<Entry>>>,
    stopping: AtomicBool,
}

impl PtyLauncher {
    pub fn new(daemon: Arc<Daemon>, home: PathBuf, scopes: bool, executable: PathBuf) -> Self {
        Self {
            inner: Arc::new(LaunchState {
                daemon,
                home,
                env: SessionEnv::from_env(),
                scopes,
                executable,
                timing: LaunchTiming::from_env(),
                active: Mutex::new(HashMap::new()),
                stopping: AtomicBool::new(false),
            }),
        }
    }

    /// TS: shutdown's stopping flag. The caller also stops the runner's poll loop.
    pub fn stop(&self) {
        // A start and its registration use the same lock, so a shutdown that
        // stops the runs going sees that one, or it does not start.
        let _active = lock(&self.inner.active);
        self.inner.stopping.store(true, Ordering::SeqCst);
    }
}

impl Launcher for PtyLauncher {
    // TS: atlas-runner.mjs launch
    fn launch(&self, hub: Arc<Hub>, run: Run, claim: Claim) -> Launch {
        launch(self.inner.clone(), hub, run, claim)
    }

    fn work(&self) -> Option<Box<dyn Send>> {
        self.inner.daemon.work().ok().map(|w| Box::new(w) as Box<dyn Send>)
    }

    fn stop(&self) {
        PtyLauncher::stop(self);
    }
}

struct Entry {
    run: Run,
    cwd: PathBuf,
    child: Arc<Session>,
    processes: RunBox,
    held: bool,
    session: Mutex<resume::Session>,
    started: f64,
    nonce: String,
    fence: Option<Fence>,
    owner: Weak<LaunchState>,
    /// TS: entry.ring, the last output, kept in memory from the terminal as it prints (`Tap`),
    /// not read back from the session's log, so a full disk cannot keep it out of the report.
    ring: Arc<Mutex<String>>,
    /// TS: entry.secrets, what a tail never carries: the run's token and the device key (KOB-401).
    secrets: Vec<String>,
    /// Its last words, for a chat run the hub posts them for, and whether the hub has had them.
    said: Mutex<Option<LastWords>>,
    heard: AtomicBool,
    state: Mutex<EntryState>,
}

/// An End can arrive after the daemon publishes its terminal but before the runner has
/// registered it. Remember the request through that interval.
#[derive(Default)]
struct ManualEnd {
    requested: AtomicBool,
    entry: OnceLock<Weak<Entry>>,
}

impl ManualEnd {
    fn request(&self) {
        self.requested.store(true, Ordering::SeqCst);
        if let Some(entry) = self.entry.get().and_then(Weak::upgrade) {
            terminate(&entry, Stop::Cancelled);
        }
    }

    fn attach(&self, entry: &Arc<Entry>) {
        let _ = self.entry.set(Arc::downgrade(entry));
        if self.requested.load(Ordering::SeqCst) {
            terminate(entry, Stop::Cancelled);
        }
    }
}

struct EntryState {
    last_tail: String,
    last_sent: f64,
    killed: Option<Stop>,
    done: bool,
    finished: bool,
    kill_timer: Option<JoinHandle<()>>,
    requests: Vec<JoinHandle<()>>,
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|e| e.into_inner())
}

impl Active for Entry {
    fn terminate(&self, why: Stop) {
        let owner = self.owner.upgrade();
        let current = owner.as_ref().and_then(|owner| lock(&owner.active).get(&self.run.id).cloned());
        if let Some(entry) = current {
            terminate(&entry, why);
        }
    }

    fn cwd(&self) -> Option<PathBuf> {
        Some(self.cwd.clone())
    }
}

// TS: atlas-runner.mjs terminate
fn terminate(entry: &Arc<Entry>, why: Stop) {
    let mut state = lock(&entry.state);
    if state.finished || state.killed.is_some() || (state.done && !entry.held) {
        return;
    }
    state.killed = Some(why);
    kill(entry, Signal::Terminate, state.done);
    let entry = entry.clone();
    state.kill_timer = Some(tokio::spawn(async move {
        tokio::time::sleep(KILL_GRACE).await;
        let state = lock(&entry.state);
        if !state.finished {
            kill(&entry, Signal::Kill, state.done);
        }
    }));
}

// TS: atlas-runner.mjs terminate.kill
fn kill(entry: &Entry, signal: Signal, done: bool) {
    entry.processes.signal(signal);
    if !done && entry.processes.scope().is_some() {
        let _ = entry.child.signal(signal);
    }
}

struct StdinFile(Option<PathBuf>);

impl Drop for StdinFile {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}

async fn prompt_file(cfg: &Config, run: &Run, p: &Plan) -> anyhow::Result<StdinFile> {
    if let Some(text) = &p.stdin {
        let root = own_scratch(cfg).await?;
        let name = format!("{}.stdin", scratch_name(&run.id));
        let path = root.join(&name);
        // One left by a krnld that stopped mid-run would make every later start of this run fail.
        // It is this run's own prompt file: its name is the run's, which no one else gives a file.
        match tokio::fs::remove_file(&path).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
        let mut file = tokio::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).await?;
        let guard = StdinFile(Some(path));
        if let Ok(st) = file.metadata().await {
            made(cfg, &name, &st);
        }
        file.write_all(text.as_bytes()).await?;
        file.flush().await?;
        Ok(guard)
    } else {
        Ok(StdinFile(None))
    }
}

fn launch(owner: Arc<LaunchState>, hub: Arc<Hub>, mut run: Run, mut claim: Claim) -> Launch {
    Box::pin(async move {
        let Some(fence) = claim.nonce.as_deref().and_then(|nonce| hub.take_fence(nonce)) else {
            return start(owner, hub, run, claim, None).await;
        };

        let nonce = claim.nonce.as_deref().expect("a fenced claim has a nonce");
        let attempt = AuthorityUpdate::new(fence, Some(Operation::Redeem), false);
        hub.remember_redemption(&run.id, nonce, attempt.clone())
            .map_err(|e| SharedLaunchRefused(anyhow::anyhow!("could not keep its shared launch record: {e}")))?;
        #[derive(Serialize)]
        struct Redeem<'a> {
            id: &'a str,
            nonce: &'a str,
            #[serde(skip_serializing_if = "std::ops::Not::not")]
            answer: bool,
            #[serde(flatten)]
            attempt: AuthorityUpdate,
        }
        let permit = hub.api("run_update", &Redeem { id: &run.id, nonce, answer: run.answer, attempt }).await;
        let grant = permit.ok().filter(|permit| permit["mayStart"] == true).and_then(|permit| {
            let prompt = permit["prompt"].as_str()?.to_owned();
            let granted: Claim = serde_json::from_value(permit).ok()?;
            granted.token.as_ref().filter(|token| !token.is_empty())?;
            Some((prompt, granted))
        });
        let Some((prompt, granted)) = grant else {
            hub.report_held(
                &run.id,
                nonce,
                fence,
                "[atlas-runner] A fresh launch permit could not be confirmed. The run is held.".into(),
            )
            .await;
            return Err(SharedLaunchRefused(LaunchHeld.into()).into());
        };
        run.prompt = prompt;
        claim.level = granted.level;
        claim.token = granted.token;
        claim.release = granted.release;

        match start(owner, hub.clone(), run.clone(), claim.clone(), Some(fence)).await {
            Ok(started) => Ok(started),
            Err(e) => {
                let tail = format!("[atlas-runner] {e:#}");
                if e.is::<LaunchUnconfirmed>() {
                    hub.report_held(&run.id, nonce, fence, tail).await;
                } else {
                    let status = if e.is::<LaunchCancelled>() { "cancelled" } else { "failed" }.into();
                    hub.confirm_stopped(&run, &claim, fence, Report { tail, status, ..Report::default() }).await;
                }
                Err(SharedLaunchRefused(e).into())
            }
        }
    })
}

// TS: atlas-runner.mjs launch
fn start(owner: Arc<LaunchState>, hub: Arc<Hub>, run: Run, claim: Claim, fence: Option<Fence>) -> Launch {
    Box::pin(async move {
        let held = claim.release.as_ref().is_some_and(|s| !s.is_empty());
        let agent = hub.mine(run.runs_as()).unwrap_or("undefined");
        let level = if claim.level.as_deref() == Some("edit") { Level::Edit } else { Level::Chat };
        let prepared = resume::session_for(&hub.cfg, &owner.home, &owner.env, agent, &run, level).await?;
        let p = plan(&hub.cfg, &prepared.cmd, &run.prompt, &run.agent)?;
        let mut env = vec![
            ("ATLAS_AGENT".into(), run.agent.clone()),
            ("ATLAS_URL".into(), hub.cfg.url.clone()),
            ("ATLAS_RUN_ID".into(), run.id.clone()),
            ("ATLAS_RUN_LEVEL".into(), if level == Level::Edit { "edit" } else { "chat" }.into()),
        ];
        let (secret, env_remove) = run_secret(&hub.cfg.key, hub.cfg.core_socket.is_some(), claim.token.as_deref());
        env.extend(secret);
        let stdin =
            prompt_file(&hub.cfg, &run, &p).await.map_err(|e| anyhow::anyhow!("could not start {}: {e}", p.file))?;
        let ready = super::exec::Confirmation::new()?;
        let mut args = vec![
            "--runner-exec".into(),
            ready.path().to_string_lossy().into_owned(),
            stdin.0.as_ref().map_or_else(|| "/dev/null".to_owned(), |path| path.to_string_lossy().into_owned()),
            p.file.clone(),
        ];
        args.extend(p.args.iter().cloned());
        let wrapped = Plan { file: owner.executable.to_string_lossy().into_owned(), args, stdin: None };
        let mut processes = boxes::box_for(&run, &wrapped, owner.scopes);
        let kind = match prepared.session.preset {
            Some(Preset::Claude) => Kind::Claude,
            Some(Preset::Codex) => Kind::Codex,
            None => Kind::Shell,
        };
        let ring = prepared
            .session
            .note
            .as_ref()
            .filter(|s| !s.is_empty())
            .map_or_else(String::new, |s| format!("[atlas-runner] {s}\n"));
        let ring = Arc::new(Mutex::new(ring));
        let soak = ring.clone();
        // TS: atlas-runner.mjs launch.soak. Config has no verbose flag, so there is no separate
        // stderr echo of the terminal's output.
        let tap = Tap(Arc::new(move |bytes: &[u8]| {
            let mut ring = lock(&soak);
            push_output(&mut ring, &String::from_utf8_lossy(bytes));
            *ring = js_slice_end(&ring, RING_BYTES);
        }));
        let command = Command {
            kind,
            program: processes.file.clone(),
            args: processes.args.clone(),
            cwd: prepared.cwd.clone(),
            env,
            env_remove,
            title: format!("{} run {}", run.agent, run.id),
            run: Some(RunRef { id: run.id.clone(), hub: hub.cfg.url.clone() }),
            key: None,
            cols: 200,
            rows: 50,
            tap: Some(tap),
            keep_open: true,
        };
        // TS: atlas-runner.mjs launch. Only a one-time authorisation lets this claim spawn.
        let nonce = claim.nonce.as_deref().ok_or(LaunchHeld)?;
        if fence.is_none() {
            if hub.saved_fence(&run.id, nonce).is_some() {
                return Err(LaunchHeld.into());
            }
            hub.remember_launch(&run.id, nonce, processes.scope(), None)
                .map_err(|_| anyhow::anyhow!("could not keep its launch record"))?;
            let permit =
                hub.api("run_update", &serde_json::json!({ "id": run.id, "nonce": nonce, "launch": true })).await;
            if permit.as_ref().is_ok_and(|answer| answer["cancelled"] == true) {
                hub.forget_launch(&run.id, nonce);
                return Err(LaunchSettled.into());
            }
            if !permit.is_ok_and(|answer| answer["launched"] == true) {
                return Err(LaunchHeld.into());
            }
        }
        let said = prepared.session.preset.filter(|_| run.answer).map(|preset| {
            LastWords::new(&owner.home, &owner.env, preset, prepared.session.id.as_deref(), &prepared.cwd)
        });
        // Spawn and registration stay in one poll, so dropping launch cannot leave an unregistered child.
        let mut active = lock(&owner.active);
        if claim.cancelled() {
            return Err(LaunchCancelled.into());
        }
        // Once shutdown begins, refuse any run that has yet to start.
        if owner.stopping.load(Ordering::SeqCst) {
            anyhow::bail!("runner stopped");
        }
        let manual_end = Arc::new(ManualEnd::default());
        let on_end = manual_end.clone();
        let child = match owner.daemon.spawn_with_end(
            command,
            Some(Arc::new(move || on_end.request())),
            Some(&|| ready.confirm()),
        ) {
            Ok(child) => child,
            Err(_) if ready.uncertain() => return Err(LaunchUnconfirmed.into()),
            Err(e) => anyhow::bail!("could not start {}: {}", p.file, e.message),
        };
        drop(ready);
        processes.set_leader(child.clone());
        let started = now_ms();
        let entry = Arc::new(Entry {
            run: run.clone(),
            cwd: prepared.cwd.clone(),
            child,
            processes,
            held,
            session: Mutex::new(prepared.session),
            started,
            nonce: nonce.to_owned(),
            fence,
            owner: Arc::downgrade(&owner),
            ring,
            secrets: claim.token.iter().cloned().chain([hub.cfg.key.clone()]).collect(),
            said: Mutex::new(said),
            heard: AtomicBool::new(false),
            state: Mutex::new(EntryState {
                last_tail: String::new(),
                last_sent: now_ms(),
                killed: None,
                done: false,
                finished: false,
                kill_timer: None,
                requests: Vec::new(),
            }),
        });
        active.insert(run.id.clone(), entry.clone());
        drop(active);
        manual_end.attach(&entry);
        tracing::info!(
            "▸ {} started {}run {} in {}",
            run.agent,
            if level == Level::Chat { "chat-only " } else { "" },
            run.id,
            prepared.cwd.display()
        );
        let (finished, ended) = tokio::sync::oneshot::channel();
        let control = entry.clone();
        tokio::spawn(async move {
            end(owner, hub, entry, claim, prepared.cwd, stdin).await;
            let _ = finished.send(());
        });
        Ok(Started {
            run: control,
            ended: Box::pin(async move {
                let _ = ended.await;
            }),
        })
    })
}

/// Adds a terminal's output to a run's ring. A terminal ends each line its program prints with
/// "\r\n" where TS's pipes carry the program's own "\n", so that is put back before the ring is
/// cut to its size: the ring holds as much of the output as TS's does, and the tail reads as
/// today's does. A "\r" that ends one read and the "\n" that starts the next are one line end.
fn push_output(ring: &mut String, text: &str) {
    if ring.ends_with('\r') && text.starts_with('\n') {
        ring.pop();
    }
    ring.push_str(&text.replace("\r\n", "\n"));
}

// TS: atlas-runner.mjs launch.tailTimer
async fn tails(owner: Arc<LaunchState>, hub: Arc<Hub>, entry: Arc<Entry>) {
    let period = owner.timing.tail.min(owner.timing.beat);
    let mut interval = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        let mut state = lock(&entry.state);
        if state.done {
            return;
        }
        let tail = tail_of(&lock(&entry.ring), &entry.secrets);
        let fresh = !tail.is_empty() && tail != state.last_tail;
        if !fresh && now_ms() - state.last_sent < owner.timing.beat.as_secs_f64() * 1000.0 {
            continue;
        }
        if fresh {
            state.last_tail.clone_from(&tail);
        }
        state.last_sent = now_ms();
        let (hub, entry) = (hub.clone(), entry.clone());
        let task = tokio::spawn(async move {
            #[derive(Serialize)]
            struct Progress<'a> {
                id: &'a str,
                nonce: &'a str,
                #[serde(skip_serializing_if = "Option::is_none")]
                tail: Option<String>,
                #[serde(flatten, skip_serializing_if = "Option::is_none")]
                authority: Option<AuthorityUpdate>,
            }
            let args = Progress {
                id: &entry.run.id,
                nonce: &entry.nonce,
                tail: fresh.then_some(tail),
                authority: entry.fence.map(|fence| AuthorityUpdate::new(fence, None, false)),
            };
            match hub.api("run_update", &args).await {
                Ok(reply) if reply.get("status").and_then(Value::as_str) == Some("cancelled") => {
                    terminate(&entry, Stop::Cancelled)
                }
                Ok(_) => {}
                Err(e) => tracing::debug!("{}: {e}", if fresh { "tail" } else { "heartbeat" }),
            }
        });
        state.requests.retain(|r| !r.is_finished());
        state.requests.push(task);
    }
}

/// Sends a chat run's last words as soon as its turn is over: whoever asked reads them while the process closes.
/// What could not be sent goes with the last report.
async fn listen(owner: Arc<LaunchState>, hub: Arc<Hub>, entry: Arc<Entry>) {
    let words = loop {
        tokio::time::sleep(LISTEN_EVERY).await;
        let done = lock(&entry.state).done;
        let output = lock(&entry.ring).clone();
        let mut said = lock(&entry.said);
        let Some(said) = said.as_mut() else { return };
        if let Some(words) = said.look(&owner.home, &owner.env, entry.started - 1000.0, &output) {
            break cleaned(&words, &entry.secrets);
        }
        if done {
            return;
        }
    };
    if lock(&entry.state).killed.is_some() {
        return;
    }
    #[derive(Serialize)]
    struct Answer<'a> {
        id: &'a str,
        nonce: &'a str,
        answer: String,
        #[serde(flatten, skip_serializing_if = "Option::is_none")]
        authority: Option<AuthorityUpdate>,
    }
    let args = Answer {
        id: &entry.run.id,
        nonce: &entry.nonce,
        answer: words,
        authority: entry.fence.map(|fence| AuthorityUpdate::new(fence, None, false)),
    };
    match hub.api("run_update", &args).await {
        Ok(_) => entry.heard.store(true, Ordering::SeqCst),
        Err(e) => tracing::debug!("answer: {e}"),
    }
}

/// The last words to put in the last report: none the hub has had, and none of a run that was stopped or failed
/// before its turn was over.
fn left_unsaid(owner: &LaunchState, entry: &Entry, ended_well: bool) -> Option<String> {
    if entry.heard.load(Ordering::SeqCst) {
        return None;
    }
    let output = lock(&entry.ring).clone();
    let mut said = lock(&entry.said);
    let (said, since) = (said.as_mut()?, entry.started - 1000.0);
    let words = if ended_well {
        said.at_exit(&owner.home, &owner.env, since, &output)
    } else {
        said.look(&owner.home, &owner.env, since, &output)
    };
    words.map(|words| cleaned(&words, &entry.secrets))
}

fn timeout_delay(minutes: f64) -> Duration {
    let n = minutes * 60_000.0;
    let n = if (1.0..=2_147_483_647.0).contains(&n) { n } else { 1.0 };
    Duration::from_secs_f64(n / 1000.0)
}

// TS: atlas-runner.mjs launch.end, cfg.timeoutMinutes interpolation
fn minutes_text(minutes: f64) -> String {
    if minutes == 0.0 {
        return "0".into();
    }
    if minutes.is_infinite() {
        return if minutes.is_sign_negative() { "-Infinity" } else { "Infinity" }.into();
    }
    if minutes.is_finite() && !(1e-6..1e21).contains(&minutes.abs()) {
        let text = format!("{minutes:e}");
        let (mantissa, exponent) = text.split_once('e').expect("exponential format has an exponent");
        let sign = if exponent.starts_with(['-', '+']) { "" } else { "+" };
        format!("{mantissa}e{sign}{exponent}")
    } else {
        minutes.to_string()
    }
}

// Names Node uses for child-process exits (src/api/utils.cc, signo_string).
fn node_signal_name(signal: i32) -> Option<&'static str> {
    Some(match signal {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGTRAP => "SIGTRAP",
        libc::SIGABRT => "SIGABRT",
        libc::SIGBUS => "SIGBUS",
        libc::SIGFPE => "SIGFPE",
        libc::SIGKILL => "SIGKILL",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGUSR2 => "SIGUSR2",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        libc::SIGCHLD => "SIGCHLD",
        libc::SIGCONT => "SIGCONT",
        libc::SIGSTOP => "SIGSTOP",
        libc::SIGTSTP => "SIGTSTP",
        libc::SIGTTIN => "SIGTTIN",
        libc::SIGTTOU => "SIGTTOU",
        libc::SIGURG => "SIGURG",
        libc::SIGXCPU => "SIGXCPU",
        libc::SIGXFSZ => "SIGXFSZ",
        libc::SIGVTALRM => "SIGVTALRM",
        libc::SIGPROF => "SIGPROF",
        libc::SIGWINCH => "SIGWINCH",
        libc::SIGIO => "SIGIO",
        libc::SIGSYS => "SIGSYS",
        #[cfg(target_os = "linux")]
        libc::SIGPWR => "SIGPWR",
        #[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
        libc::SIGSTKFLT => "SIGSTKFLT",
        #[cfg(target_os = "macos")]
        libc::SIGINFO => "SIGINFO",
        _ => return None,
    })
}

// TS: atlas-runner.mjs launch.end
async fn end(owner: Arc<LaunchState>, hub: Arc<Hub>, entry: Arc<Entry>, claim: Claim, cwd: PathBuf, stdin: StdinFile) {
    let tail_timer = tokio::spawn(tails(owner.clone(), hub.clone(), entry.clone()));
    let listening = tokio::spawn(listen(owner.clone(), hub.clone(), entry.clone()));
    let timed = entry.clone();
    let delay = timeout_delay(hub.cfg.timeout_minutes);
    let timeout = tokio::spawn(async move {
        tokio::time::sleep(delay).await;
        // The exit is looked for every CHECK_EVERY; one that came since is not a timeout.
        if !timed.child.exited() {
            terminate(&timed, Stop::Timeout);
        }
    });
    // A session has no child.on('error') equivalent after a successful spawn. TS: the child's
    // 'exit', which comes before its output has drained: a process left behind holding the
    // terminal cannot turn a run that has finished into a timeout.
    while !entry.child.exited() && entry.child.view().state != State::Ended {
        tokio::time::sleep(CHECK_EVERY).await;
    }
    lock(&entry.state).done = true;
    tail_timer.abort();
    timeout.abort();
    let _ = tail_timer.await;
    let _ = timeout.await;
    // TS: `await Promise.race([closed, sleep(1000)])`. The session ends once its last output has
    // come, or after its own drain of a second; the tap has kept every byte by then.
    let exit = loop {
        let view = entry.child.view();
        if view.state == State::Ended {
            break view.exit;
        }
        tokio::time::sleep(CHECK_EVERY).await;
    };
    drop(stdin);
    let code = exit.as_ref().and_then(|e| e.code).map(|c| c as i32);
    let signal = exit
        .as_ref()
        .and_then(|e| e.signal_number.and_then(node_signal_name).or(e.signal.as_deref()))
        .unwrap_or("null");
    // TS: atlas-runner.mjs launch.end. A resumed command's exit ends the run.
    let (preset, mut id, resumed) = {
        let session = lock(&entry.session);
        (session.preset, session.id.clone(), session.resumed)
    };
    if preset == Some(Preset::Codex) && id.is_none() {
        let taken: HashSet<_> = lock(&owner.active)
            .values()
            .filter(|e| !Arc::ptr_eq(e, &entry))
            .filter_map(|e| lock(&e.session).id.clone())
            .collect();
        id = resume::codex_session_of(
            &owner.home,
            &owner.env,
            &cwd.to_string_lossy(),
            entry.started - 1000.0,
            &entry.run.prompt,
            &taken,
        );
        lock(&entry.session).id.clone_from(&id);
    }
    let kept = id
        .as_ref()
        .filter(|id| !id.is_empty())
        .filter(|id| resumed || preset.is_some_and(|preset| resume::has_session(&owner.home, &owner.env, preset, id)))
        .map(|id| serde_json::json!({ "id": id, "cwd": cwd.to_string_lossy() }));
    if inside(scratch(&hub.cfg), &cwd) {
        touch_scratch(&hub.cfg, cwd).await;
    }
    let tail = tail_of(&lock(&entry.ring), &entry.secrets);
    let killed = lock(&entry.state).killed;
    let note = |text: &str| {
        if tail.is_empty() {
            format!("[atlas-runner] {text}")
        } else {
            format!("{tail}\n[atlas-runner] {text}")
        }
    };
    let (status, exit, out) = match killed {
        Some(Stop::Stopped) => ("failed", None, note("runner stopped")),
        Some(Stop::Timeout) => {
            ("failed", None, note(&format!("timed out after {} minute(s)", minutes_text(hub.cfg.timeout_minutes))))
        }
        Some(Stop::Cancelled) => ("cancelled", None, note("cancelled")),
        None => match code {
            Some(code) => (if code == 0 { "done" } else { "failed" }, Some(code), tail.clone()),
            None => ("failed", None, note(&format!("killed by {signal}"))),
        },
    };
    tracing::info!(
        "■ {} run {}: {status}{} after {}s",
        entry.run.agent,
        entry.run.id,
        exit.map_or_else(String::new, |c| format!(" (exit {c})")),
        ((now_ms() - entry.started) / 1000.0).round()
    );
    // Words on their way are waited for. Sent again they would do no harm: the hub posts one answer.
    let stop = listening.abort_handle();
    if tokio::time::timeout(ANSWER_GRACE, listening).await.is_err() {
        stop.abort();
    }
    let answer = if killed.is_none() { left_unsaid(&owner, &entry, status == "done") } else { None };
    let report = Report { status: status.into(), exit, tail: out, session: kept, answer, ..Report::default() };
    let retain = || {
        let message = "could not verify that every process stopped. The run is held.";
        tracing::info!("run {}: {message}", entry.run.id);
        Report {
            retain: Some(true),
            tail: format!("{outcome}\n[atlas-runner] {message}", outcome = report.tail),
            ..report.clone()
        }
    };
    if let Some(fence) = entry.fence {
        let needs_cleanup = entry.processes.alive().await;
        let scoped = entry.processes.scope().is_some();
        // An exit code and an empty session suffice for an owner run with no cleanup to do.
        // A foreign or interrupted run requires verified scope cleanup.
        let clean_session = !entry.held && killed.is_none() && code.is_some() && !needs_cleanup;
        if clean_session || (scoped && (!needs_cleanup || boxes::reap(&entry.processes, owner.timing.left_grace).await))
        {
            hub.confirm_stopped(&entry.run, &claim, fence, report).await;
        } else {
            tokio::join!(
                hub.report_held(&entry.run.id, &entry.nonce, fence, retain().tail),
                boxes::reap(&entry.processes, owner.timing.left_grace)
            );
        }
    } else if entry.processes.scope().is_none() && (entry.held || killed.is_some()) {
        tokio::join!(
            hub.final_report(&entry.run, &claim, retain(), false),
            boxes::reap(&entry.processes, owner.timing.left_grace)
        );
    } else if !entry.processes.alive().await {
        hub.final_report(&entry.run, &claim, report, true).await;
    } else if !entry.held && killed.is_none() {
        tracing::info!("run {} left processes going in {}; they keep running", entry.run.id, entry.processes.what);
        hub.final_report(&entry.run, &claim, report, true).await;
    } else if !entry.held {
        if boxes::reap(&entry.processes, owner.timing.left_grace).await {
            hub.final_report(&entry.run, &claim, report, true).await;
        } else {
            hub.final_report(&entry.run, &claim, retain(), false).await;
        }
    } else {
        tracing::info!(
            "run {} left processes going in {}; letting go of it once they end",
            entry.run.id,
            entry.processes.what
        );
        // TS: atlas-runner.mjs launch.end. Save the release before starting cleanup.
        let cleanup = Cleanup { report: Report { release: claim.release.clone(), ..report.clone() } };
        if hub.remember_launch(&entry.run.id, &entry.nonce, entry.processes.scope(), Some(cleanup)).is_err() {
            let message = "could not keep its pending release; the run stays held";
            tracing::info!("run {}: {message}", entry.run.id);
            hub.final_report(&entry.run, &claim, Report { tail: note(message), ..report }, false).await;
            finish(&owner, &entry).await;
            return;
        }
        let (_, gone) = tokio::join!(biased; hub.final_report(&entry.run, &claim, report.clone(), false), boxes::reap(&entry.processes, owner.timing.left_grace));
        if gone {
            hub.final_report(&entry.run, &claim, report, true).await;
        } else {
            tracing::info!("run {}: could not stop everything in {}, so it is not let go of; its device stays narrowed until its owner releases it on the Agents page", entry.run.id, entry.processes.what);
        }
    }
    finish(&owner, &entry).await;
}

async fn finish(owner: &LaunchState, entry: &Arc<Entry>) {
    let (kill_timer, requests) = {
        let mut state = lock(&entry.state);
        state.finished = true;
        (state.kill_timer.take(), std::mem::take(&mut state.requests))
    };
    if let Some(timer) = kill_timer {
        timer.abort();
        let _ = timer.await;
    }
    {
        let mut active = lock(&owner.active);
        if active.get(&entry.run.id).is_some_and(|e| Arc::ptr_eq(e, entry)) {
            active.remove(&entry.run.id);
        }
    }
    for request in requests {
        request.abort();
        let _ = request.await;
    }
    entry.processes.finish().await;
}

/// What a run speaks to its home with: its own token, with any device key its environment inherited
/// taken out; or, from a home that gives runs no token, the device key. Never the device key for the
/// app's own core, which krnld reaches through its socket: the run's own tools would send it over TCP.
fn run_secret(key: &str, through_socket: bool, token: Option<&str>) -> (Option<(String, String)>, Vec<String>) {
    match token.filter(|t| !t.is_empty()) {
        Some(token) => (Some(("ATLAS_RUN_TOKEN".into(), token.into())), vec!["ATLAS_KEY".into()]),
        None if through_socket => (None, vec!["ATLAS_KEY".into()]),
        None => (Some(("ATLAS_KEY".into(), key.into())), Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::{end, push_output, run_secret, Arc, Claim, Entry, Hub, LaunchState, PathBuf, StdinFile};

    #[test]
    fn the_end_of_run_future_stays_below_sixteen_kibibytes() {
        // Measure the future type without constructing a run or starting its timers.
        type End<F> = fn(Arc<LaunchState>, Arc<Hub>, Arc<Entry>, Claim, PathBuf, StdinFile) -> F;
        fn future_size<F>(_: End<F>) -> usize {
            std::mem::size_of::<F>()
        }
        let size = future_size(end);
        assert!(size < 16 * 1024, "end-of-run future is {size} bytes");
        println!("end-of-run future is {size} bytes");
    }

    #[test]
    fn a_terminals_line_ends_are_put_back_before_the_ring_is_cut_even_across_reads() {
        let mut ring = String::new();
        for read in ["RESULT\r\nnext\r", "\nlast\r\n", "\rprogress\r"] {
            push_output(&mut ring, read);
        }
        assert_eq!(ring, "RESULT\nnext\nlast\n\rprogress\r");
    }

    #[test]
    fn a_run_on_the_apps_own_core_never_gets_the_device_key() {
        let token = |t: &str| Some(("ATLAS_RUN_TOKEN".to_string(), t.to_string()));
        for socket in [false, true] {
            assert_eq!(run_secret("key", socket, Some("tok")), (token("tok"), vec!["ATLAS_KEY".to_string()]));
        }
        assert_eq!(run_secret("key", false, None), (Some(("ATLAS_KEY".into(), "key".into())), vec![]));
        assert_eq!(run_secret("key", false, Some("")), (Some(("ATLAS_KEY".into(), "key".into())), vec![]));
        assert_eq!(run_secret("key", true, None), (None, vec!["ATLAS_KEY".to_string()]));
    }
}
