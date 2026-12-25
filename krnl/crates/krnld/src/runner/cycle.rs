//! The runner's loop (TS: atlas-runner.mjs cycle and loop): ask the hub for runs, end the ones
//! cancelled, claim and start new ones up to maxConcurrent.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;

use super::config::{expand_home, project_dirs, resolve};
use super::cwd::safe_run_id;
use super::{sweep_scratch, ApiError, Claim, Run, Runner, Started, State, Stop};

pub(super) const REJECTED: &str = "the key was rejected; make a new one in Settings → Agents";

const BACKOFF_FIRST: Duration = Duration::from_secs(5);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// For a workspace that was removed, or whose plan ended (404). It is still asked: the plan may be paid again.
const BACKOFF_GONE: Duration = Duration::from_secs(15 * 60);
/// TS: `setInterval(sweepScratch, 3_600_000)`.
const SWEEP_EVERY: Duration = Duration::from_secs(3600);

/// What keeps krnld from being replaced while one run is claimed, started and reported.
type Work = Box<dyn Send>;

/// What runner_poll answers.
#[derive(Deserialize)]
struct Poll {
    runs: Vec<Run>,
    cancelled: Vec<String>,
    /// When someone last pressed Update in KRNL OS for this device.
    #[serde(default)]
    update: Option<f64>,
}

/// TS: `process.platform`.
fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    }
}

/// TS: HEARTBEAT_MS. With a live connection the loop only polls this often, so KRNL OS keeps
/// showing this device's agents as ready (it shows them for 3 minutes).
const HEARTBEAT: Duration = Duration::from_secs(150);

/// How long a poll waits for the runs claimed just before it to be off.
const OFF_WITHIN: Duration = Duration::from_secs(2);

/// What agentLive:runnerWatch answers: the work waiting for this device.
#[derive(Deserialize)]
struct Watched {
    #[serde(default)]
    queued: Vec<Queued>,
    #[serde(default)]
    cancelled: Vec<String>,
    #[serde(default)]
    update: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Queued {
    id: String,
    #[serde(default)]
    expires_at: Option<f64>,
    /// It may be claimed without a poll: the claim says what it is.
    #[serde(default)]
    direct: bool,
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0
}

/// How long to wait after a cycle that failed, `last` being the wait before it (zero after one that worked).
/// Every try counts towards a limit all hosted workspaces share (docs/cloud-deploy.md, "The front door").
fn next_backoff(last: Duration, gone: bool) -> Duration {
    let next = if last.is_zero() { BACKOFF_FIRST } else { last * 2 };
    next.min(if gone { BACKOFF_GONE } else { BACKOFF_MAX })
}

/// What a cycle's end has to say that the one before it did not.
#[derive(Debug, PartialEq)]
enum News {
    Nothing,
    Failing,
    Back,
}

/// Notes in `failing` what is wrong now, if anything.
fn news(failing: &mut Option<String>, now: Option<String>) -> News {
    let before = std::mem::replace(failing, now);
    match failing {
        _ if *failing == before => News::Nothing,
        Some(_) => News::Failing,
        None => News::Back,
    }
}

impl Runner {
    /// TS: atlas-runner.mjs cycle
    pub async fn cycle(self: &Arc<Self>) -> anyhow::Result<()> {
        self.claim_named().await;
        #[derive(Serialize)]
        struct Args<'a> {
            device: &'a str,
            agents: Vec<&'a str>,
            platform: &'a str,
            sealed: bool,
            levels: bool,
            authorize: bool,
            projects: bool,
            answers: Vec<&'a str>,
        }
        // sealed: this runner holds its runs (an older hub ignores it), so it may be handed other people's.
        // levels: it keeps a chat run to the KRNL OS tools, so it may be handed one.
        // projects: whether edit runs have a projects folder here.
        // answers: the agents whose last words it can read and send, as their turn ends.
        let projects = project_dirs(&self.hub.cfg).iter().any(|(_, d)| Path::new(&resolve(&expand_home(d))).exists());
        let args = Args {
            device: &self.hub.cfg.device,
            agents: self.hub.agents(),
            platform: platform(),
            sealed: true,
            levels: true,
            authorize: true,
            projects,
            answers: self.hub.agents_with_a_preset(),
        };
        let r: Poll = serde_json::from_value(self.hub.api("runner_poll", &args).await?)?;
        // TS: updateRequested(r.update), someone pressing Update in KRNL OS (KOB-246).
        if let (Some(at), Some(updates)) = (r.update, self.updates.get()) {
            updates.requested(at);
        }
        self.cancel_runs(&r.cancelled);
        let mut runs = r.runs.into_iter().filter(|run| self.hub.mine(run.runs_as()).is_some());
        let mut next = self.next_to_claim(&mut self.lock(), &mut runs);
        while let Some((run, work)) = next {
            let claim = self.claim_run(&run.id).await;
            let mut st = self.lock();
            match claim {
                Ok(mut claim) if claim.won => {
                    let run = claim.run.take().filter(|now| self.is_run(now, &run.id)).unwrap_or(run);
                    self.launch(&mut st, run, claim, work);
                }
                Ok(_) => {
                    st.starting.remove(&run.id);
                }
                Err(e) => {
                    st.starting.remove(&run.id);
                    return Err(e);
                }
            }
            // Still holding the lock that the launch needs to say it has started, as the TS
            // runner looks at the next run before a launch it just began can get that far.
            next = self.next_to_claim(&mut st, &mut runs);
        }
        Ok(())
    }

    /// Claims the runs the live subscription named, which starts them a round trip sooner. The poll after it takes
    /// what this could not: nothing here is an error.
    async fn claim_named(self: &Arc<Self>) {
        let named = std::mem::take(&mut *self.named.lock().unwrap_or_else(|e| e.into_inner()));
        let mut runs = named.into_iter().map(|id| Run { id, ..Run::default() });
        let mut off = Vec::new();
        loop {
            let next = self.next_to_claim(&mut self.lock(), &mut runs);
            let Some((run, work)) = next else { break };
            let claim = self.claim_run(&run.id).await;
            let mut st = self.lock();
            match claim {
                Ok(mut claim) if claim.won => match claim.run.take().filter(|now| self.is_run(now, &run.id)) {
                    Some(run) => off.push(self.launch(&mut st, run, claim, work)),
                    // Not started, so the hub gives it out again.
                    None => drop(st.starting.remove(&run.id)),
                },
                Ok(_) => drop(st.starting.remove(&run.id)),
                Err(e) => {
                    st.starting.remove(&run.id);
                    tracing::debug!("run {} not claimed: {e:#}", run.id);
                }
            }
        }
        // The connection that is open is for their permits to start. The poll can wait: on a connection of its own a
        // permit would come some round trips later.
        let all = async {
            for run in off {
                let _ = run.await;
            }
        };
        let _ = tokio::time::timeout(OFF_WITHIN, all).await;
    }

    fn is_run(&self, run: &Run, id: &str) -> bool {
        run.id == id && self.hub.mine(run.runs_as()).is_some()
    }

    fn cancel_runs(&self, ids: &[String]) {
        let active = {
            let st = self.lock();
            for id in ids {
                if let Some(cancel) = st.starting.get(id) {
                    cancel.store(true, Ordering::SeqCst);
                }
            }
            ids.iter().filter_map(|id| st.active.get(id).cloned()).collect::<Vec<_>>()
        };
        for entry in active {
            entry.terminate(Stop::Cancelled);
        }
    }

    /// The next run to claim, counted as starting, with the work that keeps krnld from being
    /// replaced until it has been reported; none once the runner has as many going as it may,
    /// or while krnld is being replaced.
    fn next_to_claim(&self, st: &mut State, runs: &mut impl Iterator<Item = Run>) -> Option<(Run, Work)> {
        for run in runs {
            if self.stopping()
                || self.update_holds_runs()
                || st.active.len() + st.starting.len()
                    >= usize::try_from(self.hub.cfg.max_concurrent).unwrap_or(usize::MAX)
            {
                return None;
            }
            // A run's id names its folder and files under `runs/`; one that would name `runs/`
            // itself or share a folder with another run is never claimed.
            if !safe_run_id(&run.id) || st.active.contains_key(&run.id) || st.starting.contains_key(&run.id) {
                continue;
            }
            let work = self.launcher.work()?;
            st.starting.insert(run.id.clone(), Arc::new(AtomicBool::new(false)));
            return Some((run, work));
        }
        None
    }

    /// TS: `void launch(run, started, claim, pending)`. The run is in `active` from when the
    /// launcher has started it until it has ended, and counts as `launched` until its last
    /// report has gone, a refusal's included. What it returns ends once the run has started, or will not.
    fn launch(self: &Arc<Self>, st: &mut State, run: Run, mut claim: Claim, work: Work) -> oneshot::Receiver<()> {
        claim.cancel = st.starting.get(&run.id).cloned();
        st.launched += 1;
        let me = self.clone();
        let (off, is_off) = oneshot::channel();
        tokio::spawn(async move {
            let launched = me.launcher.launch(me.hub.clone(), run.clone(), claim.clone()).await;
            let _ = off.send(());
            match launched {
                Ok(Started { run: entry, ended }) => {
                    {
                        let mut st = me.lock();
                        st.active.insert(run.id.clone(), entry.clone());
                        st.starting.remove(&run.id);
                    }
                    // A run started while the runner was shutting down is stopped too (TS: the
                    // process exits, and the run with it).
                    if claim.cancelled() {
                        entry.terminate(Stop::Cancelled);
                    } else if me.stopping() {
                        entry.terminate(Stop::Stopped);
                    }
                    ended.await;
                    let mut st = me.lock();
                    if st.active.get(&run.id).is_some_and(|e| Arc::ptr_eq(e, &entry)) {
                        st.active.remove(&run.id);
                    }
                }
                Err(e) => {
                    me.lock().starting.remove(&run.id);
                    me.hub.refused(&run, &claim, &e).await;
                }
            }
            me.lock().launched -= 1;
            drop(work);
        });
        is_off
    }

    /// TS: atlas-runner.mjs sweepScratch, keeping the folders of the runs going. `starting`:
    /// the first sweep, before anything has been claimed.
    fn sweep(&self, starting: bool) {
        let going: Vec<_> = self.lock().active.iter().map(|(id, e)| (id.clone(), e.clone())).collect();
        let going: Vec<_> = going.into_iter().map(|(id, e)| (id, e.cwd())).collect();
        sweep_scratch(&self.hub.cfg, going.iter().map(|(id, cwd)| (id.as_str(), cwd.as_deref())), starting);
    }

    /// TS: atlas-runner.mjs loop. Returns once the runner is stopped (or, with `once`, after one
    /// cycle and the runs it started), and with an error when the hub rejects the key.
    pub async fn run_loop(self: &Arc<Self>) -> anyhow::Result<()> {
        let mut backoff = Duration::ZERO;
        // What the log last said is wrong. It is said once, not after every try.
        let mut failing = None;
        self.sweep(true);
        let mut maintenance = tokio::task::JoinSet::new();
        let me = self.clone();
        maintenance.spawn(async move {
            let mut entries = None;
            loop {
                entries = me.recover_launches(entries).await;
                if me.once || me.stopping() {
                    return;
                }
                tokio::time::sleep(me.timing.idle_poll).await;
            }
        });
        let me = self.clone();
        maintenance.spawn(async move {
            let mut entries = None;
            loop {
                entries = me.resend_reports(entries).await;
                if me.once || me.stopping() {
                    return;
                }
                tokio::time::sleep(me.timing.idle_poll).await;
            }
        });
        let mut swept = tokio::time::Instant::now();
        // TS: link, the live connection, once there is one. Asked for again after each cycle that
        // reached the hub while there is none.
        let mut link: Option<super::Live> = None;
        loop {
            if self.stopping() {
                return Ok(());
            }
            if !self.once && swept.elapsed() >= SWEEP_EVERY {
                self.sweep(false);
                swept = tokio::time::Instant::now();
            }
            match self.cycle().await {
                Ok(()) => {
                    backoff = Duration::ZERO;
                    self.cycle_went(Ok(()));
                    if news(&mut failing, None) == News::Back {
                        tracing::info!("the hub answers again");
                        // Until its live connection is open again, a new run waits for a poll.
                        if let Some(live) = &link {
                            live.reconnect();
                        }
                    }
                }
                Err(e) => {
                    let status = e.downcast_ref::<ApiError>().and_then(|e| e.status);
                    if status == Some(401) {
                        let rejected = REJECTED;
                        self.cycle_went(Err(rejected.into()));
                        anyhow::bail!(rejected);
                    }
                    self.cycle_went(Err(format!("{} does not answer ({e:#})", self.hub.cfg.url)));
                    backoff = next_backoff(backoff, status == Some(404));
                    // After every failure, as a socket that was still open may have closed since.
                    if let Some(live) = &link {
                        live.rest();
                    }
                    if news(&mut failing, Some(format!("{e:#}"))) == News::Failing {
                        tracing::info!("hub unreachable ({e:#}); trying again until it answers");
                    }
                    tracing::debug!("hub unreachable ({e:#}); retrying in {}s", backoff.as_secs());
                }
            }
            if self.once {
                while maintenance.join_next().await.is_some() {}
                // TS: `while (active.size)`, and node then stays up until the runs it was still
                // starting have ended and every report has gone.
                while self.busy() > 0 {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                return Ok(());
            }
            // After the first successful cycle (which makes sure this device's agent exists), go live.
            if link.is_none() && backoff.is_zero() {
                link = super::Live::start(&self.hub).await;
                if let Some(live) = &link {
                    self.watch(live);
                    tracing::info!("live: waiting for runs over a subscription (no polling)");
                }
            }
            let wait = if !backoff.is_zero() {
                backoff
            } else {
                let going = {
                    let st = self.lock();
                    !st.active.is_empty() || !st.starting.is_empty()
                };
                let poll = if going { self.timing.poll } else { self.timing.idle_poll };
                match &link {
                    Some(live) if live.is_open() => HEARTBEAT,
                    // Live, but its socket is not open now: poll, though never less often than it
                    // would while open.
                    Some(_) => poll.min(HEARTBEAT),
                    None => poll,
                }
            };
            // A wake ends the wait, but not an error's backoff: a watch that keeps failing while the
            // hub does would otherwise poll it as often as the watch fails. stop() still ends it.
            let until = tokio::time::Instant::now() + wait;
            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(until) => break,
                    _ = self.wake.notified() => {}
                }
                if backoff.is_zero() || self.stopping() {
                    break;
                }
            }
        }
    }

    /// TS: loop's `link.watch('agentLive:runnerWatch', ...)`. Wakes the loop for a run queued that
    /// is not going here yet, or one going here that someone cancelled, and hands an Update press to
    /// krnld's updates.
    fn watch(self: &Arc<Self>, live: &super::Live) {
        let me = Arc::downgrade(self);
        let args = serde_json::json!({
            "token": self.hub.cfg.key, "agent": self.hub.speaker, "device": self.hub.cfg.device,
            "agents": self.hub.agents(),
        });
        let on_update = move |value: serde_json::Value| {
            if let Some(me) = me.upgrade() {
                me.watched(value);
            }
        };
        // A watch that fails also wakes the loop, which the TS runner's does not: its poll then says
        // whether KRNL OS still takes the key, so a revoked key stops the runs at once rather than at
        // the next heartbeat.
        let me = Arc::downgrade(self);
        let on_error = move |e: &str| {
            tracing::info!("live connection: {e}");
            if let Some(me) = me.upgrade() {
                me.wake.notify_one();
            }
        };
        live.watch("agentLive:runnerWatch", args, on_update, on_error);
    }

    /// What the live subscription says, each time it changes: `agentLive:runnerWatch`'s answer.
    pub fn watched(&self, value: serde_json::Value) {
        let Ok(r) = serde_json::from_value::<Watched>(value) else { return };
        self.cancel_runs(&r.cancelled);
        let now = now_ms();
        let new: Vec<Queued> = {
            let st = self.lock();
            let new = |q: &Queued| {
                q.expires_at.is_some_and(|at| at > now)
                    && !st.active.contains_key(&q.id)
                    && !st.starting.contains_key(&q.id)
            };
            r.queued.into_iter().filter(new).collect()
        };
        if !new.is_empty() {
            *self.named.lock().unwrap_or_else(|e| e.into_inner()) =
                new.into_iter().filter(|q| q.direct).map(|q| q.id).collect();
            self.wake.notify_one();
        }
        // TS: updateRequested(r.update)
        if let (Some(at), Some(updates)) = (r.update, self.updates.get()) {
            updates.requested(at);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hub_that_fails_is_asked_every_minute_and_a_workspace_that_is_gone_every_15() {
        let waits = |tries: &[bool]| {
            let mut last = Duration::ZERO;
            let next = |&gone: &bool| {
                last = next_backoff(last, gone);
                last.as_secs()
            };
            tries.iter().map(next).collect::<Vec<_>>()
        };
        assert_eq!(waits(&[false; 6]), [5, 10, 20, 40, 60, 60]);
        assert_eq!(waits(&[true; 10]), [5, 10, 20, 40, 80, 160, 320, 640, 900, 900]);
        assert_eq!(waits(&[true, true, true, true, true, true, false, false]), [5, 10, 20, 40, 80, 160, 60, 60]);
    }

    #[test]
    fn the_log_says_once_what_is_wrong_and_once_that_it_is_over() {
        let mut failing = None;
        let mut say = |now: Option<&str>| news(&mut failing, now.map(String::from));
        assert_eq!(say(None), News::Nothing, "it worked from the start");
        assert_eq!(say(Some("asleep")), News::Failing);
        for _ in 1..10 {
            assert_eq!(say(Some("asleep")), News::Nothing);
        }
        assert_eq!(say(Some("no route")), News::Failing, "something else is wrong now");
        assert_eq!(say(None), News::Back);
        assert_eq!(say(None), News::Nothing);
        assert_eq!(say(Some("asleep")), News::Failing);
    }
}
