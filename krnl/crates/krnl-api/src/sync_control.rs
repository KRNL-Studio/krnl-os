//! Local profile lifecycle. The public forms ingress never uses this router.
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::{routing::post, Router};
use iroh::{EndpointAddr, EndpointId};
use krnl_identity::{DeviceRoot, State as SignedState};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::Store;
use krnl_sync::net::{Net, Relays};
use krnl_sync::profile::welcome_v2::Onboarding;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::{watch, Mutex, RwLock};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::{
    sync_host::{AttachmentStatus, SyncHost},
    App, Identity,
};

pub(crate) mod backup_controls;
mod backup_review;
mod backup_tasks;
mod enrollment;
mod import_repair;
mod peer_sweep;
mod removal;

use peer_sweep::PeerSweep;

const SETTINGS: &str = "sync-shell/settings/2";
const IDLE: Duration = Duration::from_millis(500);
const CATCH_UP: Duration = Duration::from_millis(25);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const STOP_STATUS_GRACE: Duration = Duration::from_secs(1);
const BUDGET: usize = 8;

/// A database has one sync directory, even when there are several databases in its parent.
pub fn profile_dir(database: &Path) -> PathBuf {
    let mut name = database.as_os_str().to_owned();
    name.push(".sync");
    name.into()
}

pub fn device_root(source: &krnl_keys::KeySource, dir: &Path, may_create: bool) -> Result<DeviceRoot> {
    Ok(DeviceRoot::from_bytes(krnl_keys::device_root(source, dir, may_create)?))
}

/// Both the shell and a service manager can request a clean shutdown.
pub async fn shutdown_signal() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

pub fn rollout_enabled() -> bool {
    std::env::var_os("KRNL_SYNC_ROLLOUT").is_some_and(|value| value == "1")
}

#[derive(Default, Clone, Serialize, Deserialize)]
struct Settings {
    opted_in: bool,
    paused: bool,
    left: bool,
    #[serde(default)]
    backup_restoring: bool,
    #[serde(default)]
    backup_restored: bool,
    #[serde(default)]
    workspace: Option<krnl_identity::WorkspaceId>,
    #[serde(default)]
    peers: BTreeMap<EndpointId, EndpointAddr>,
}

fn read_meta<T: serde::de::DeserializeOwned>(store: &Store, key: &str) -> Result<Option<T>> {
    let value: Option<String> = store
        .read(|r| Ok(r.conn().query_row("select value from meta where key = ?1", [key], |r| r.get(0)).optional()?))?;
    value.map(|value| serde_json::from_str(&value).map_err(Into::into)).transpose()
}

fn write_meta(store: &Store, key: &str, value: &impl Serialize) -> Result<()> {
    let value = serde_json::to_string(value)?;
    store.write(|w| {
        w.conn().execute("insert or replace into meta (key, value) values (?1, ?2)", (key, value))?;
        Ok(())
    })
}

/// Read opt-in before asking the keychain for a root. For an existing sync DB the root must
/// already exist. The caller holds the app database lock during the callback.
pub fn has_opted_in(store: &Store) -> Result<bool> {
    Ok(read_meta::<Settings>(store, SETTINGS)?.is_some_and(|settings| settings.opted_in))
}

pub fn build_app(
    store: Store,
    identity: Identity,
    ui: Option<PathBuf>,
    root: impl FnOnce(&Path, bool) -> Result<DeviceRoot>,
) -> Result<App> {
    let settings: Settings = read_meta(&store, SETTINGS)?.unwrap_or_default();
    if !settings.opted_in || settings.left {
        return Ok(App::new(store, identity, ui));
    }
    let dir = profile_dir(store.path());
    std::fs::create_dir_all(&dir)?;
    let may_create = !dir.join("sync.db").try_exists()?;
    ensure!(settings.workspace.is_none() || !may_create, "enrolled profile is missing its sync database");
    let root = root(&dir, may_create)?;
    App::with_sync(store, identity, ui, &dir, root)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncState {
    Off,
    Starting,
    CatchingUp,
    UpToDate,
    OfflineRetrying,
    Removed,
    UpgradeRequired,
}

#[derive(Default)]
struct RoundProgress {
    more: bool,
    changed: bool,
}

impl RoundProgress {
    fn state(&self, previous: SyncState, active: bool) -> SyncState {
        // An empty continuation is part of polling. Keep the result of the last complete
        // sweep visible until this sweep actually starts delivering or sealing changes.
        if !active || (self.more && (self.changed || previous != SyncState::UpToDate)) {
            SyncState::CatchingUp
        } else {
            SyncState::UpToDate
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: SyncState,
    pub opted_in: bool,
    rollout_enabled: bool,
    paused: bool,
    restart_required: bool,
    recovery_words_pending: bool,
    pub address: Option<EndpointAddr>,
    pub workspace_id: Option<String>,
    person_id: Option<String>,
    user_id: Option<String>,
    pub attachments: AttachmentStatus,
    #[serde(skip)]
    terminal_attachment_cleanup: bool,
    /// Activation gates local writes and attachment to the public ingress.
    #[serde(skip)]
    pub active: bool,
}

impl Status {
    fn refresh_attachments(&mut self, snapshot: Option<AttachmentStatus>) {
        if let Some(snapshot) = snapshot {
            self.attachments = snapshot;
        }
        if self.state == SyncState::UpToDate && self.attachments.pending_files > 0 {
            self.state = SyncState::CatchingUp;
        }
    }
}

struct Session {
    settings: Settings,
    net: Net,
    run: Option<Run>,
    exchange: enrollment::Exchange,
}

struct Run {
    stop: watch::Sender<bool>,
    task: JoinHandle<()>,
}

#[derive(Default)]
struct PeerRetries(BTreeMap<EndpointId, (EndpointAddr, Instant)>);

impl PeerRetries {
    fn ready(&self, address: &EndpointAddr, now: Instant) -> bool {
        self.0.get(&address.id).is_none_or(|(failed, retry_at)| failed != address || now >= *retry_at)
    }

    fn defer(&mut self, address: EndpointAddr, now: Instant) {
        self.0.insert(address.id, (address, now + MAX_BACKOFF));
    }
}

struct PullRound {
    progress: RoundProgress,
    peer_offline: bool,
}

enum ProfileRefresh {
    Terminal(SyncState),
    Enrolled { phase: Onboarding, signed: Box<SignedState> },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SealProgress {
    Pending,
    Idle,
    Retry,
}

type Withdrawal = Box<dyn Fn() + Send + Sync>;

/// The launch owns this handle and awaits shutdown before releasing the profile.
pub struct Control {
    pub app: Arc<App>,
    host: Option<Arc<SyncHost>>,
    backup: backup_tasks::BackupTasks,
    status: watch::Sender<Status>,
    session: Mutex<Session>,
    work: Mutex<()>,
    requests: RwLock<()>,
    loopback: bool,
    withdrawal: std::sync::Mutex<Option<Withdrawal>>,
}

impl Control {
    /// Finish disk recovery before serving the application. Only opted-in enrolled profiles start
    /// a sync endpoint. Paused and terminal profiles remain inspectable through local controls.
    pub async fn open(app: Arc<App>, net: Net, configured: bool, rollout: bool) -> Result<Arc<Self>> {
        let settings: Settings = read_meta(&app.store, SETTINGS)?.unwrap_or_default();
        let loopback = matches!(net.relays, Relays::Loopback);
        let rollout_enabled = rollout && configured;
        let host = if settings.opted_in && !settings.left {
            Some(SyncHost::prepare_with_hosted_backup(&app, rollout_enabled && !loopback)?)
        } else {
            None
        };
        let (status, _) = watch::channel(Status {
            state: if settings.left { SyncState::Removed } else { SyncState::Off },
            opted_in: settings.opted_in,
            rollout_enabled,
            paused: settings.paused,
            restart_required: false,
            recovery_words_pending: false,
            address: None,
            workspace_id: None,
            person_id: None,
            user_id: None,
            attachments: AttachmentStatus::default(),
            terminal_attachment_cleanup: false,
            active: !settings.left && !settings.backup_restoring && settings.workspace.is_none(),
        });
        let control = Arc::new(Self {
            app,
            host,
            backup: Default::default(),
            status,
            work: Mutex::new(()),
            requests: RwLock::new(()),
            loopback,
            withdrawal: Default::default(),
            session: Mutex::new(Session { settings, net, run: None, exchange: Default::default() }),
        });
        {
            let mut session = control.session.lock().await;
            control.resume_backup_shell(&mut session.settings)?;
            if control.host.is_some() && !session.settings.backup_restoring {
                let job = control.clone();
                let mut settings = session.settings.clone();
                session.settings = tokio::task::spawn_blocking(move || {
                    job.resume(&mut settings)?;
                    job.refresh_pending_words()?;
                    Ok::<_, anyhow::Error>(settings)
                })
                .await??;
                control.start(&mut session).await?;
            }
        }
        Ok(control)
    }

    pub fn status(&self) -> Status {
        self.status.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<Status> {
        self.status.subscribe()
    }

    fn host(&self) -> Result<&Arc<SyncHost>> {
        self.host.as_ref().context("sync opt-in needs a restart")
    }

    fn signed(&self, settings: &Settings) -> Result<Option<SignedState>> {
        let Some(workspace) = settings.workspace else { return Ok(None) };
        Ok(Some(self.host()?.profile().state_in(workspace)?))
    }

    fn terminal(&self, settings: &Settings) -> Result<Option<SyncState>> {
        if settings.left {
            return Ok(Some(SyncState::Removed));
        }
        let Some(state) = self.signed(settings)? else { return Ok(None) };
        let device = self.host()?.profile().device.id();
        if !state.up_to_date()
            || state.controls.bootstrap.as_ref().is_some_and(|pin| pin.protocol_floor > krnl_core::sync_types::FORMAT)
        {
            Ok(Some(SyncState::UpgradeRequired))
        } else if state.waiting.is_empty()
            && state.devices.contains_key(&device)
            && state.live_device(&device).is_none()
        {
            Ok(Some(SyncState::Removed))
        } else {
            Ok(None)
        }
    }

    fn load_profile(&self, settings: &Settings, startup: bool) -> Result<ProfileRefresh> {
        if let Some(terminal) = self.terminal(settings)? {
            return Ok(ProfileRefresh::Terminal(terminal));
        }
        let profile = self.host()?.enrollment();
        let phase = if startup { profile.recover()? } else { profile.poll_onboarding()? };
        let signed = self.signed(settings)?.context("signed workspace is missing")?;
        Ok(ProfileRefresh::Enrolled { phase, signed: Box::new(signed) })
    }

    // Only the running task can publish a refresh. A blocking read that finishes
    // after cancellation must never restore active status or advertise a peer.
    fn publish_profile(&self, refresh: ProfileRefresh) -> Result<Option<(Onboarding, Box<SignedState>)>> {
        let (phase, signed) = match refresh {
            ProfileRefresh::Terminal(state) => {
                self.stopped(state, false);
                return Ok(None);
            }
            ProfileRefresh::Enrolled { phase, signed } => (phase, signed),
        };
        let device = self.host()?.profile().device.id();
        let principal = signed.shared_principal(&device);
        self.status.send_modify(|s| {
            s.workspace_id = signed.controls.bootstrap.as_ref().map(|pin| pin.workspace_row.clone());
            s.person_id = principal.map(|(person, _)| person.0.hex());
            s.user_id = principal.map(|(_, user)| user.to_owned());
            s.active = phase == Onboarding::Active;
            s.terminal_attachment_cleanup = false;
        });
        Ok(Some((phase, signed)))
    }

    /// Register the member ingress withdrawal that must finish before shutdown or removal.
    pub fn on_withdraw(&self, callback: impl Fn() + Send + Sync + 'static) {
        *self.withdrawal.lock().unwrap() = Some(Box::new(callback));
    }

    fn withdraw(&self) {
        if let Some(callback) = self.withdrawal.lock().unwrap().as_ref() {
            callback();
        }
    }

    fn stopped(&self, state: SyncState, active: bool) {
        let terminal = matches!(state, SyncState::Removed | SyncState::UpgradeRequired);
        let mut reap = false;
        self.status.send_modify(|s| {
            s.state = state;
            s.address = None;
            s.active = active;
            if terminal {
                s.attachments = AttachmentStatus::default();
                reap = !s.terminal_attachment_cleanup;
                s.terminal_attachment_cleanup = true;
            }
        });
        self.withdraw();
        if let Some(host) = self.host.as_ref().filter(|_| reap).cloned() {
            tokio::task::spawn_blocking(move || {
                if let Err(error) = host.reap_revoked_attachment_staging() {
                    tracing::warn!(%error, "could not reap attachment staging for terminal sync profile");
                }
            });
        }
    }

    async fn start(self: &Arc<Self>, session: &mut Session) -> Result<()> {
        if session.run.as_ref().is_some_and(|run| !run.task.is_finished()) {
            return Ok(());
        }
        if let Some(run) = session.run.take() {
            run.task.await?;
        }
        if session.settings.workspace.is_none() {
            self.stopped(SyncState::Off, true);
            return Ok(());
        }
        let job = self.clone();
        let settings = session.settings.clone();
        let refresh = tokio::task::spawn_blocking(move || job.load_profile(&settings, true)).await??;
        let Some((phase, _)) = self.publish_profile(refresh)? else {
            return Ok(());
        };
        let attachments = read_attachment_status(self.host()?).await;
        self.status.send_modify(|s| s.refresh_attachments(attachments));
        if session.settings.paused || !self.status().rollout_enabled {
            self.stopped(SyncState::Off, phase == Onboarding::Active);
            return Ok(());
        }
        if !matches!(phase, Onboarding::Active | Onboarding::CatchingUp) {
            self.stopped(SyncState::CatchingUp, false);
            return Ok(());
        }
        self.status.send_modify(|s| {
            s.state = SyncState::Starting;
            // An already installed profile can commit locally while the endpoint opens.
            s.active = phase == Onboarding::Active;
        });
        let (stop, stopped) = watch::channel(false);
        let job = self.clone();
        let settings = session.settings.clone();
        let net = session.net.clone();
        let stop_on_exit = stop.clone();
        session.run =
            Some(Run { stop, task: tokio::spawn(async move { job.run(settings, net, stop_on_exit, stopped).await }) });
        // Sync controls still wait for the first bind attempt before returning their status.
        let mut status = self.subscribe();
        let _ = status.wait_for(|status| status.state != SyncState::Starting).await;
        Ok(())
    }

    async fn stop(&self, session: &mut Session) -> Result<()> {
        if let Some(run) = session.run.take() {
            run.stop.send_replace(true);
            let status = self.status();
            let state = match status.state {
                SyncState::Removed | SyncState::UpgradeRequired => status.state,
                _ => SyncState::Off,
            };
            self.stopped(state, status.active);
            run.task.await?;
        }
        if session.settings.paused && self.status().state == SyncState::Off {
            if let Some(host) = self.host.as_ref() {
                if let Ok(attachments) = tokio::time::timeout(STOP_STATUS_GRACE, read_attachment_status(host)).await {
                    self.status.send_modify(|s| s.refresh_attachments(attachments));
                }
            }
        }
        Ok(())
    }

    pub async fn shutdown(&self) -> Result<()> {
        self.stop_backup().await?;
        let mut session = self.session.lock().await;
        if session.settings.opted_in {
            self.status.send_modify(|s| s.active = false);
        }
        self.stop(&mut session).await
    }

    async fn run(
        self: Arc<Self>,
        mut settings: Settings,
        net: Net,
        stop_on_exit: watch::Sender<bool>,
        mut stopped: watch::Receiver<bool>,
    ) {
        let Ok(host) = self.host() else { return };
        let (seal_progress, sealed) = watch::channel(SealProgress::Pending);
        let sealer = tokio::spawn(self.clone().run_sealer(host.clone(), stopped.clone(), seal_progress));
        let mut failures = 0;
        let mut listening = false;
        let mut retries = PeerRetries::default();
        let mut sweep = PeerSweep::default();
        while !*stopped.borrow() {
            if !listening {
                let result = tokio::select! {
                    biased;
                    _ = stopped.changed() => break,
                    result = host.start_local_admission(net.clone()) => result,
                };
                match result {
                    Ok(address) => {
                        listening = true;
                        self.status.send_modify(|s| {
                            s.address = Some(address);
                            s.state = SyncState::CatchingUp;
                        });
                    }
                    Err(error) => {
                        tracing::warn!(%error, "could not start the sync endpoint");
                        self.status.send_modify(|s| s.state = SyncState::OfflineRetrying);
                        failures += 1;
                        if wait(&mut stopped, retry_delay(failures, rand::random())).await {
                            break;
                        }
                        continue;
                    }
                }
            }
            let began = Instant::now();
            let (result, attachments) = tokio::select! {
                biased;
                _ = stopped.changed() => break,
                result = async {
                    let result = self.round(&mut settings, &mut sweep, &mut retries).await;
                    let attachments = if matches!(&result, Ok(None)) { None } else { read_attachment_status(host).await };
                    (result, attachments)
                } => result,
            };
            match result {
                Ok(None) => break,
                Ok(Some(round)) => {
                    failures = 0;
                    let sealed = *sealed.borrow();
                    self.status.send_modify(|s| {
                        // A terminal transition or stop can withdraw the endpoint while
                        // this poll is taking its blocking attachment snapshot.
                        if s.address.is_none() {
                            return;
                        }
                        let next = round.progress.state(s.state, s.active);
                        s.state = if s.active && sealed == SealProgress::Retry {
                            SyncState::OfflineRetrying
                        } else if s.active && sealed == SealProgress::Pending {
                            SyncState::CatchingUp
                        } else if next == SyncState::UpToDate && round.peer_offline {
                            SyncState::OfflineRetrying
                        } else {
                            next
                        };
                        s.refresh_attachments(attachments);
                        tracing::debug!(
                            elapsed = ?began.elapsed(),
                            state = ?s.state,
                            active = s.active,
                            peer_changed = round.progress.changed,
                            peer_pending = round.progress.more,
                            seal_pending = sealed == SealProgress::Pending,
                            peer_offline = round.peer_offline,
                            "sync sweep progress"
                        );
                    });
                    if wait(&mut stopped, if round.progress.more { CATCH_UP } else { IDLE }).await {
                        break;
                    }
                }
                Err(error) => {
                    tracing::debug!(%error, "sync round will retry");
                    // Retry healthy peers as well, even if another peer stays offline.
                    sweep = PeerSweep::default();
                    let job = self.clone();
                    let snapshot = settings.clone();
                    let terminal = tokio::select! {
                        biased;
                        _ = stopped.changed() => break,
                        result = tokio::task::spawn_blocking(move || job.terminal(&snapshot)) => result,
                    };
                    if matches!(terminal, Ok(Ok(Some(_)))) {
                        break;
                    }
                    self.status.send_modify(|s| {
                        if s.address.is_some() {
                            s.state = SyncState::OfflineRetrying;
                            s.refresh_attachments(attachments);
                        }
                    });
                    failures = failures.saturating_add(1);
                    if wait(&mut stopped, retry_delay(failures, rand::random())).await {
                        break;
                    }
                }
            }
        }
        stop_on_exit.send_replace(true);
        if let Err(error) = sealer.await {
            tracing::warn!(%error, "sync sealer stopped unexpectedly");
        }
        let (state, active) = match self.status().state {
            terminal @ (SyncState::Removed | SyncState::UpgradeRequired) => (terminal, false),
            _ => {
                let job = self.clone();
                let check = tokio::task::spawn_blocking(move || job.terminal(&settings));
                match tokio::time::timeout(STOP_STATUS_GRACE, check).await {
                    Ok(Ok(Ok(Some(terminal)))) => (terminal, false),
                    Ok(Ok(Ok(None))) => (SyncState::Off, self.status().active),
                    _ => {
                        tracing::debug!("signed membership could not be rechecked before stopping sync");
                        (SyncState::Off, false)
                    }
                }
            }
        };
        self.stopped(state, active);
        if let Err(error) = host.stop().await {
            tracing::warn!(%error, "could not close the sync endpoint cleanly");
        }
    }

    // Seal independently of network reads and yield after each captured transaction.
    async fn run_sealer(
        self: Arc<Self>,
        host: Arc<SyncHost>,
        mut stopped: watch::Receiver<bool>,
        progress: watch::Sender<SealProgress>,
    ) {
        let mut failures = 0u32;
        while !*stopped.borrow() {
            let status = self.status();
            let delay = if status.active && status.address.is_some() {
                let result = tokio::select! {
                    biased;
                    _ = stopped.changed() => break,
                    result = seal_round(&host) => result,
                };
                match result {
                    Ok(sealed) => {
                        failures = 0;
                        let (state, delay) =
                            if sealed.more { (SealProgress::Pending, CATCH_UP) } else { (SealProgress::Idle, IDLE) };
                        progress.send_replace(state);
                        delay
                    }
                    Err(error) => {
                        tracing::debug!(%error, "sync sealing will retry");
                        progress.send_replace(SealProgress::Retry);
                        failures = failures.saturating_add(1);
                        backoff(failures)
                    }
                }
            } else {
                IDLE
            };
            if wait(&mut stopped, delay).await {
                break;
            }
        }
    }

    async fn round(
        self: &Arc<Self>,
        settings: &mut Settings,
        sweep: &mut PeerSweep,
        retries: &mut PeerRetries,
    ) -> Result<Option<PullRound>> {
        let _work = self.work.lock().await;
        let job = self.clone();
        let snapshot = settings.clone();
        let (refresh, stored) = tokio::task::spawn_blocking(move || {
            let refresh = job.load_profile(&snapshot, false)?;
            let stored = match &refresh {
                ProfileRefresh::Terminal(_) => None,
                ProfileRefresh::Enrolled { .. } => read_meta::<Settings>(&job.app.store, SETTINGS)?,
            };
            Ok::<_, anyhow::Error>((refresh, stored))
        })
        .await??;
        let Some((phase, state)) = self.publish_profile(refresh)? else { return Ok(None) };
        // Addresses are hints only. The paged transport verifies the remote signed device.
        if let Some(current) = stored {
            settings.peers = current.peers;
        }
        let host = self.host()?;
        let peers = state
            .devices
            .iter()
            .filter(|(id, _)| **id != host.profile().device.id() && state.live_device(id).is_some())
            .map(|(_, device)| EndpointId::from_bytes(&device.card.endpoint))
            .collect::<std::result::Result<Vec<_>, _>>()?;
        if phase == Onboarding::Active {
            crate::scheduler::start(&self.app);
        }
        let mut round = RoundProgress { more: phase != Onboarding::Active, changed: false };
        let mut error = None;
        let mut reachable = Vec::with_capacity(peers.len());
        let multiple_peers = peers.len() > 1;
        retries.0.retain(|peer, _| peers.contains(peer));
        for &peer in &peers {
            let addr = match settings.peers.get(&peer) {
                Some(known) => known.clone(),
                None if self.loopback => {
                    error = Some(anyhow::anyhow!("missing direct endpoint for signed peer"));
                    continue;
                }
                None => EndpointAddr::new(peer),
            };
            // One stopped peer may use the whole round deadline. Let the other peers
            // continue paging while its last known address cools down.
            if multiple_peers && !retries.ready(&addr, Instant::now()) {
                error.get_or_insert_with(|| anyhow::anyhow!("signed peer is waiting to retry"));
                continue;
            }
            if sweep.visited(peer) {
                reachable.push(peer);
                continue;
            }
            let result = host.pull_with_imported_files(addr.clone()).await;
            match result {
                Ok(progress) => {
                    retries.0.remove(&peer);
                    reachable.push(peer);
                    round.changed |= progress.committed > 0;
                    sweep.observe(peer, progress);
                }
                Err(failed) => {
                    if multiple_peers {
                        retries.defer(addr, Instant::now());
                    }
                    error = Some(failed);
                }
            }
            let job = self.clone();
            let snapshot = settings.clone();
            if let Some(terminal) = tokio::task::spawn_blocking(move || job.terminal(&snapshot)).await?? {
                self.stopped(terminal, false);
                return Ok(None);
            }
        }
        // A paused or unreachable peer cannot keep the healthy peers' next sweep from starting.
        round.more |= sweep.pending(&reachable);
        let peer_offline = error.is_some();
        if let Some(error) = error.filter(|_| reachable.is_empty()) {
            return Err(error);
        }
        Ok(Some(PullRound { progress: round, peer_offline }))
    }

    pub fn serve_on(self: &Arc<Self>, listener: TcpListener) -> Result<(u16, JoinHandle<()>)> {
        let port = listener.local_addr()?.port();
        self.app.port.set(port).ok();
        if self.status().active {
            crate::scheduler::start(&self.app);
        }
        let app_routes = crate::router(self.app.clone()).layer(middleware::from_fn_with_state(self.clone(), guard));
        let controls = Router::new()
            .route("/api/sync", post(control_request))
            .route("/api/backup", post(backup_controls::request))
            .layer(DefaultBodyLimit::max(4 * 1024 * 1024))
            .with_state(self.clone())
            .layer(middleware::from_fn_with_state(self.app.clone(), crate::local_only))
            .layer(middleware::from_fn(crate::request_id));
        let routes = controls.fallback_service(app_routes).into_make_service_with_connect_info::<SocketAddr>();
        let task = tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, routes).await {
                tracing::error!(%error, "server stopped");
            }
        });
        Ok((port, task))
    }
}

async fn read_attachment_status(host: &Arc<SyncHost>) -> Option<AttachmentStatus> {
    let host = host.clone();
    match tokio::task::spawn_blocking(move || host.attachment_status()).await {
        Ok(Ok(snapshot)) => Some(snapshot),
        Ok(Err(error)) => {
            tracing::debug!(%error, "could not read attachment progress");
            None
        }
        Err(error) => {
            tracing::warn!(%error, "attachment progress worker stopped unexpectedly");
            None
        }
    }
}

async fn seal_round(host: &Arc<SyncHost>) -> Result<RoundProgress> {
    for sealed in 0..BUDGET {
        let host = host.clone();
        if tokio::task::spawn_blocking(move || host.seal_next()).await??.is_none() {
            return Ok(RoundProgress { more: false, changed: sealed != 0 });
        }
        tokio::task::yield_now().await;
    }
    Ok(RoundProgress { more: true, changed: true })
}

fn backoff(failures: u32) -> Duration {
    IDLE.saturating_mul(1 << failures.saturating_sub(1).min(6)).min(MAX_BACKOFF)
}

// Both sides can try to acquire the same peer lease at once. Vary the bounded retry delay
// so two profiles in that state do not repeatedly dial on the same schedule.
fn retry_delay(failures: u32, entropy: u64) -> Duration {
    let base = backoff(failures);
    let first = base.min(MAX_BACKOFF / 2);
    let last = base.saturating_mul(2).min(MAX_BACKOFF);
    let range_ms = (last - first).as_millis() as u64;
    first + Duration::from_millis(entropy % (range_ms + 1))
}

async fn wait(stopped: &mut watch::Receiver<bool>, duration: Duration) -> bool {
    if *stopped.borrow() {
        return true;
    }
    tokio::select! {
        _ = stopped.changed() => true,
        _ = tokio::time::sleep(duration) => false,
    }
}

async fn guard(State(control): State<Arc<Control>>, request: Request, next: Next) -> Response {
    let _gate = control.requests.read().await;
    let path = request.uri().path();
    let status = control.status();
    if status.active
        || (matches!(*request.method(), Method::GET | Method::HEAD)
            && ((path == "/"
                || (!path.starts_with("/api") && !path.starts_with("/.") && !path.starts_with("/realtime")))
                || matches!(path, "/api/config" | "/api/health")))
    {
        return next.run(request).await;
    }
    let mut body = json!({"error": "sync_profile_unavailable"});
    if crate::authorized(&control.app, request.headers()) {
        body["state"] = json!(status.state);
    }
    crate::json_answer(StatusCode::SERVICE_UNAVAILABLE, body)
}

async fn control_request(
    State(control): State<Arc<Control>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if !peer.ip().is_loopback() || headers.contains_key(crate::PERSON) || !crate::authorized(&control.app, &headers) {
        return crate::json_answer(StatusCode::UNAUTHORIZED, json!({"error": "unauthorized"}));
    }
    let Ok(action) = serde_json::from_slice::<enrollment::Action>(&body) else {
        return removal::request(control, &body).await;
    };
    if let enrollment::Action::RepairImport { workspace_id, archive_path } = action {
        let repair = tokio::spawn(async move { control.repair_import(workspace_id, archive_path).await });
        return repair
            .await
            .unwrap_or_else(|_| crate::json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({"error":"unavailable"})));
    }
    // Let an admitted operation finish even if its window closes before the reply.
    let request = control.clone();
    let result = tokio::spawn(async move { request.execute(action).await }).await;
    match result {
        Ok(Ok(mut result)) => {
            result["status"] = json!(control.status());
            crate::json_answer(StatusCode::OK, result)
        }
        Ok(Err((status, code))) => {
            let body = match enrollment::rejection_message(code) {
                Some(message) => json!({"error": code, "message": message}),
                None => json!({"error": code}),
            };
            crate::json_answer(status, body)
        }
        Err(_) => crate::json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({"error": "unavailable"})),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::fields;
    use krnl_core::Table;
    use krnl_identity::{Body, Domain, SignedEntry};
    use krnl_store::sign_in;

    fn profile() -> (PathBuf, Store, Identity) {
        let path = std::env::temp_dir().join(format!("krnl-lifecycle-{:016x}", rand::random::<u64>()));
        std::fs::create_dir_all(&path).unwrap();
        let db = path.join("krnl.db");
        let store = Store::open(&db, &[11; 32]).unwrap();
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Owner".into(),
            email: String::new(),
        };
        (db, store, identity)
    }

    async fn enrolled() -> Arc<Control> {
        enrolled_with(|_, _| Ok(())).await.0
    }

    async fn enrolled_with<T>(fixture: impl FnOnce(&krnl_store::Write, &str) -> Result<T>) -> (Arc<Control>, T) {
        let (_, store, identity) = profile();
        write_meta(&store, SETTINGS, &Settings { opted_in: true, ..Settings::default() }).unwrap();
        let (workspace, made) = store
            .write(|w| {
                let user = w.insert(Table::Users, fields(json!({"name":"Owner"})))?;
                sign_in::bind(w, &identity.token_identifier, &user, sign_in::Via::Ensure)?;
                let workspace = w.insert(Table::Workspaces, fields(json!({"name":"Workspace","createdBy":user})))?;
                w.insert(
                    Table::Members,
                    fields(json!({"workspaceId":workspace,"userId":user,"name":"Owner","role":"owner","kind":"human"})),
                )?;
                let made = fixture(w, &workspace)?;
                Ok((workspace, made))
            })
            .unwrap();
        let app = build_app(store, identity, None, |_, _| Ok(DeviceRoot::from_bytes([12; 32]))).unwrap();
        let control = Control::open(Arc::new(app), Net::loopback(), true, true).await.unwrap();
        control
            .execute(enrollment::Action::Create { workspace_id: workspace, device_name: "Owner's device".into() })
            .await
            .unwrap();
        await_state(&control, SyncState::UpToDate).await;
        (control, made)
    }

    async fn await_state(control: &Control, wanted: SyncState) {
        tokio::time::timeout(Duration::from_secs(15), async {
            let mut subscription = control.subscribe();
            subscription.wait_for(|status| status.state == wanted).await.unwrap();
        })
        .await
        .expect("sync did not reach the expected state");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_attachment_status_waits_for_publication_and_preserves_offline_state() {
        let control = enrolled().await;
        let mut status = control.status();
        let empty = json!({"pendingFiles":0,"pendingBytes":0,"blockedReason":null});
        assert_eq!(json!(&status)["attachments"], empty);

        // Every byte is staged, but verification and publication still need disk space.
        let pending = AttachmentStatus { pending_files: 1, pending_bytes: 0, blocked_reason: Some("disk_full") };
        status.refresh_attachments(Some(pending));
        assert_eq!(status.state, SyncState::CatchingUp);
        let disk_full = json!({"pendingFiles":1,"pendingBytes":0,"blockedReason":"disk_full"});
        assert_eq!(json!(&status)["attachments"], disk_full);
        for state in [SyncState::Off, SyncState::OfflineRetrying, SyncState::Removed, SyncState::UpgradeRequired] {
            status.state = state;
            status.refresh_attachments(None);
            assert_eq!(status.state, state);
            assert_eq!(json!(&status)["attachments"], disk_full);
        }

        status.state = SyncState::UpToDate;
        status.refresh_attachments(Some(AttachmentStatus::default()));
        assert_eq!(status.state, SyncState::UpToDate);
        assert_eq!(json!(&status)["attachments"], empty);
        control.shutdown().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_refuses_second_workspace_without_writing_enrollment_state() {
        let control = enrolled().await;
        let persisted = || {
            control
                .app
                .store
                .read(|r| {
                    let mut query =
                        r.conn().prepare("select key, value from meta where key like 'sync-shell/%' order by key")?;
                    let metadata: Vec<(String, String)> = query
                        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                        .collect::<std::result::Result<_, _>>()?;
                    Ok((metadata, r.baseline_progress_v2()?))
                })
                .unwrap()
        };
        let before = persisted();
        let refused = control
            .execute(enrollment::Action::Create {
                workspace_id: krnl_core::new_id(Table::Workspaces),
                device_name: "Another workspace".into(),
            })
            .await;
        assert_eq!(refused.unwrap_err(), (StatusCode::CONFLICT, "workspace_already_enrolled"));
        assert!(persisted() == before, "the second create changed the saved enrollment");
        assert_eq!(control.status().state, SyncState::UpToDate);
        control.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn sync_does_not_open_a_device_root_or_endpoint_before_opt_in() {
        let (db, store, identity) = profile();
        let app = build_app(store, identity, None, |_, _| panic!("off profile asked for a key")).unwrap();
        let control = Control::open(Arc::new(app), Net::default(), true, false).await.unwrap();
        control.install_backup("rollout-off-test").unwrap();
        assert!(control.backup.entry.get().is_none());
        assert_eq!(control.status().state, SyncState::Off);
        let mut headers = HeaderMap::new();
        headers.insert(axum::http::header::AUTHORIZATION, format!("Bearer {}", control.app.token).parse().unwrap());
        let reply = control_request(
            State(control.clone()),
            ConnectInfo("127.0.0.1:41001".parse().unwrap()),
            headers,
            axum::body::Bytes::from_static(br#"{"action":"opt_in"}"#),
        )
        .await;
        assert_eq!(reply.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(reply.into_body(), 4096).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body, json!({"error":"rollout_disabled"}));
        assert!(control.status().address.is_none());
        assert!(control.host.is_none());
        assert!(!profile_dir(&db).exists());
        control.shutdown().await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_terminal_profiles_stop_and_withdraw_before_shutdown() {
        for terminal in [SyncState::Removed, SyncState::UpgradeRequired] {
            let control = enrolled().await;
            let host = control.host().unwrap();
            let profile = host.profile();
            let settings = control.session.lock().await.settings.clone();
            let state = control.signed(&settings).unwrap().unwrap();
            let device = profile.device.id();
            let body =
                if terminal == SyncState::Removed { Body::RemoveDevice { device, cuts: vec![] } } else { Body::Merge };
            let mut entry = SignedEntry::sign(
                Some(state.workspace),
                state.heads,
                krnl_sync::profile::now_ms(),
                &body,
                &profile.device,
            );
            if terminal == SyncState::UpgradeRequired {
                // The wire format is the first postcard integer. This fixture signs a future entry
                // with our enrolled key while keeping the rest of the envelope valid.
                entry.bytes[0] = 127;
                entry.sig = profile.device.sign(Domain::LogEntry, &entry.bytes);
            }
            let withdrawn = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let flag = withdrawn.clone();
            control.on_withdraw(move || flag.store(true, std::sync::atomic::Ordering::Release));
            host.enrollment().retain_controls(&[entry]).unwrap();
            await_state(&control, terminal).await;
            control.shutdown().await.unwrap();
            assert!(withdrawn.load(std::sync::atomic::Ordering::Acquire));
            let status = control.status();
            assert_eq!(status.state, terminal);
            assert!(status.address.is_none());
            assert!(!status.active);
            assert_eq!(status.attachments, AttachmentStatus::default());
            assert!(status.terminal_attachment_cleanup);
            let port = control.app.port.get();
            assert!(port.is_none());
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_pause_and_shutdown_cancel_round_preparation() {
        for pause in [true, false] {
            let control = enrolled().await;
            let host = control.host().unwrap().clone();
            let (entered, preparing) = tokio::sync::oneshot::channel();
            let (release, blocked) = tokio::sync::oneshot::channel::<()>();
            let hold = tokio::task::spawn_blocking(move || {
                host.enrollment().with_active_policy(|_| {
                    entered.send(()).unwrap();
                    let _ = blocked.blocking_recv();
                    Ok(())
                })
            });
            preparing.await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                // The poll took its work gate and is now waiting for the profile.
                while control.work.try_lock().is_ok() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();

            let stopping = control.clone();
            let mut action = tokio::spawn(async move {
                if pause {
                    stopping
                        .execute(enrollment::Action::Pause { paused: true })
                        .await
                        .map(|_| ())
                        .map_err(|error| anyhow::anyhow!("{error:?}"))
                } else {
                    stopping.shutdown().await
                }
            });
            let result = tokio::time::timeout(Duration::from_secs(5), &mut action).await;
            drop(release);
            hold.await.unwrap().unwrap();
            match result {
                Ok(result) => result.unwrap().unwrap(),
                Err(_) => {
                    action.await.unwrap().unwrap();
                    panic!("pause or shutdown waited for a cancelled sync poll to finish preparing");
                }
            }
            assert!(control.session.lock().await.run.is_none());
            assert!(control.status().address.is_none());
            assert_eq!(control.status().state, SyncState::Off);
            assert_eq!(control.status().paused, pause);
            assert_eq!(control.status().active, pause);
            control.shutdown().await.unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_shutdown_joins_the_loop_and_closes_the_endpoint() {
        let control = enrolled().await;
        assert!(control.status().address.is_some());
        control.shutdown().await.unwrap();
        assert!(control.session.lock().await.run.is_none());
        assert!(control.status().address.is_none());
        assert_eq!(control.status().state, SyncState::Off);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_local_issue_and_upload_start_complete_while_the_endpoint_is_resuming() {
        use axum::body::{to_bytes, Body};
        use tower::ServiceExt;

        let (control, project) = enrolled_with(|w, workspace| {
            w.insert(
                Table::Projects,
                fields(json!({
                    "workspaceId":workspace,"name":"Local writes","key":"LOC","status":"active","nextIssueNumber":1
                })),
            )
        })
        .await;
        let workspace = control.status().workspace_id.unwrap();
        let router = crate::router(control.app.clone()).layer(middleware::from_fn_with_state(control.clone(), guard));
        let request = |uri, body: serde_json::Value| {
            router.clone().oneshot(
                Request::post(uri)
                    .header("host", "127.0.0.1:0")
                    .header("authorization", format!("Bearer {}", control.app.token))
                    .header("content-type", "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
        };
        let rpc = |path, args| request("/api/rpc", json!({"calls":[{"kind":"mutation","path":path,"args":args}]}));
        let rpc_value = |answer: Response| async {
            assert_eq!(answer.status(), StatusCode::OK);
            let body = to_bytes(answer.into_body(), 64000).await.unwrap();
            let reply: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(reply["results"][0]["status"], "success", "{reply}");
            reply["results"][0]["value"].clone()
        };
        let doc =
            rpc_value(rpc("docs:create", json!({"workspaceId":workspace,"title":"Local uploads"})).await.unwrap())
                .await;

        control.execute(enrollment::Action::Pause { paused: true }).await.unwrap();
        let endpoint = control.host().unwrap().hold_endpoint().await;
        let resuming = control.clone();
        let resumed = tokio::spawn(async move { resuming.execute(enrollment::Action::Pause { paused: false }).await });
        await_state(&control, SyncState::Starting).await;

        let writes = tokio::time::timeout(Duration::from_secs(3), async {
            let issue = rpc(
                "issues:create",
                json!({"projectId":project,"title":"While resuming","status":"todo","priority":2}),
            )
            .await
            .unwrap();
            let upload = request(
                "/api/attachments/start",
                json!({
                    "docId":doc,"name":"local.txt","contentType":"text/plain","size":1,"sha256":"0".repeat(64)
                }),
            )
            .await
            .unwrap();
            (issue, upload.status())
        })
        .await;
        drop(endpoint);
        resumed.await.unwrap().unwrap();
        control.shutdown().await.unwrap();

        let (issue, upload) = writes.expect("local requests must finish while endpoint startup is held open");
        let issue = rpc_value(issue).await;
        let issue_id = issue["id"].as_str().unwrap();
        assert_eq!(upload, StatusCode::OK);
        let outbox = control.app.store.read(|r| r.sync_outbox_v2(0, 128)).unwrap();
        assert!(outbox.values().flatten().any(|change| change.mutation.row.id() == issue_id));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sync_seals_local_backlog_while_the_pull_schedule_is_blocked() {
        let control = enrolled().await;
        let workspace = control.status().workspace_id.unwrap();
        let store = &control.app.store;
        let host = control.host().unwrap();
        let sync = krnl_sync::store::SyncDb::open(
            &profile_dir(store.path()).join("sync.db"),
            &host.profile().device.sync_database_key(),
        )
        .unwrap();
        let receipts = || {
            store
                .read(|read| {
                    Ok(read
                        .conn()
                        .query_row("select count(*) from sync_receipts_v2", [], |row| row.get::<_, usize>(0))?)
                })
                .unwrap()
        };

        // Hold the same gate an in-flight peer round holds across its network awaits.
        let gate = control.work.lock().await;
        let initial = receipts();
        let start = sync.v2_outbound_cursor().unwrap();
        let edits = 2 * BUDGET + 1;
        for revision in 0..edits {
            store
                .write(|write| {
                    write.patch(
                        Table::Workspaces,
                        &workspace,
                        fields(json!({"name": format!("Revision {revision}")})),
                    )?;
                    Ok(())
                })
                .unwrap();
        }
        let captured = store.read(|read| read.sync_outbox_v2(start.try_into()?, 128)).unwrap();
        let revisions = captured
            .iter()
            .filter(|(_, rows)| {
                rows.iter().any(|row| {
                    row.mutation.row.id() == workspace
                        && row
                            .after
                            .as_ref()
                            .and_then(|doc| doc.get("name"))
                            .and_then(serde_json::Value::as_str)
                            .is_some_and(|name| name.starts_with("Revision "))
                })
            })
            .map(|(&position, _)| u64::try_from(position).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(revisions.len(), edits);
        let end = *revisions.last().unwrap();
        let waiting_since = Instant::now();
        let drained = tokio::time::timeout(Duration::from_secs(60), async {
            while sync.v2_outbound_cursor().unwrap() < end {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        let drain_after_capture = waiting_since.elapsed();
        let cursor = sync.v2_outbound_cursor().unwrap();
        let signed = receipts() - initial;
        drop(gate);
        control.shutdown().await.unwrap();
        if drained.is_err() {
            let next = host.seal_next();
            panic!(
                "sealing moved from {start} to {cursor} of {end} with {signed} receipts while pulls were blocked; next: {next:?}"
            );
        }
        assert!(receipts() > initial, "the sealed backlog must include signed data");
        eprintln!("sealed {edits} queued edits through {cursor}; post-capture drain {drain_after_capture:?}");
    }

    #[test]
    fn sync_empty_poll_pages_keep_an_active_profile_up_to_date() {
        let empty_continuation = RoundProgress { more: true, changed: false };
        let changed_continuation = RoundProgress { more: true, changed: true };
        assert_eq!(empty_continuation.state(SyncState::UpToDate, true), SyncState::UpToDate);
        assert_eq!(empty_continuation.state(SyncState::OfflineRetrying, true), SyncState::CatchingUp);
        assert_eq!(changed_continuation.state(SyncState::UpToDate, true), SyncState::CatchingUp);
        assert_eq!(RoundProgress::default().state(SyncState::CatchingUp, true), SyncState::UpToDate);
        assert_eq!(RoundProgress::default().state(SyncState::CatchingUp, false), SyncState::CatchingUp);
    }

    #[test]
    fn sync_retry_jitter_separates_peers_even_at_the_retry_cap() {
        assert_eq!(retry_delay(1, 0), Duration::from_millis(500));
        assert_eq!(retry_delay(1, 500), Duration::from_secs(1));
        assert_eq!(retry_delay(2, 0), Duration::from_secs(1));
        assert_eq!(retry_delay(2, 1_000), Duration::from_secs(2));
        assert_eq!(retry_delay(u32::MAX, 0), Duration::from_secs(15));
        assert_eq!(retry_delay(u32::MAX, 15_000), MAX_BACKOFF);
    }

    #[test]
    fn sync_retry_delay_has_a_floor_and_a_ceiling() {
        assert_eq!(backoff(1), Duration::from_millis(500));
        assert_eq!(backoff(2), Duration::from_secs(1));
        assert_eq!(backoff(3), Duration::from_secs(2));
        assert_eq!(backoff(1_000), Duration::from_secs(30));
    }

    #[test]
    fn sync_retry_defers_only_the_failed_address_while_the_relay_can_pull() {
        let endpoint = |seed| iroh::SecretKey::from_bytes(&[seed; 32]).public();
        let a = EndpointAddr::new(endpoint(1)).with_ip_addr("127.0.0.1:1".parse().unwrap());
        let fresh_a = EndpointAddr::new(a.id).with_ip_addr("127.0.0.1:2".parse().unwrap());
        let b = EndpointAddr::new(endpoint(2));
        let now = Instant::now();
        let mut retries = PeerRetries::default();
        retries.defer(a.clone(), now);
        for elapsed in [Duration::ZERO, IDLE, MAX_BACKOFF - IDLE] {
            assert!(!retries.ready(&a, now + elapsed));
            assert!(retries.ready(&b, now + elapsed));
            assert!(retries.ready(&fresh_a, now + elapsed));
        }
        assert!(retries.ready(&a, now + MAX_BACKOFF));
    }
}
