//! The runner's loop (TS: atlas-runner.mjs cycle and loop): ask the hub for runs, end the ones
//! cancelled, claim and start new ones up to maxConcurrent.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::config::{expand_home, project_dirs, resolve};
use super::{ApiError, Claim, Run, Runner, Started, State, Stop};

const BACKOFF_FIRST: Duration = Duration::from_secs(5);
const BACKOFF_MAX: Duration = Duration::from_secs(60);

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

/// TS: atlas-live.mjs live, the subscription that says when a run is queued or cancelled. Without
/// it the loop polls, as the TS runner does when it has no live connection.
fn live() -> anyhow::Result<()> {
    unported!("atlas-runner.mjs live");
}

/// TS: atlas-runner.mjs updateRequested, someone pressing Update in KRNL OS (KOB-246). krnld
/// updates itself from KRNL's releases on its own schedule.
fn update_requested(_at: f64) -> anyhow::Result<()> {
    unported!("atlas-runner.mjs updateRequested");
}

impl Runner {
    /// TS: atlas-runner.mjs cycle
    pub async fn cycle(self: &Arc<Self>) -> anyhow::Result<()> {
        #[derive(Serialize)]
        struct Args<'a> {
            device: &'a str,
            agents: Vec<&'a str>,
            platform: &'a str,
            sealed: bool,
            levels: bool,
            projects: bool,
        }
        // sealed: this runner holds its runs (an older hub ignores it), so it may be handed other people's.
        // levels: it keeps a chat run to the KRNL OS tools, so it may be handed one.
        // projects: whether edit runs have a projects folder here.
        let projects = project_dirs(&self.hub.cfg).iter().any(|(_, d)| Path::new(&resolve(&expand_home(d))).exists());
        let args = Args {
            device: &self.hub.cfg.device,
            agents: self.hub.agents(),
            platform: platform(),
            sealed: true,
            levels: true,
            projects,
        };
        let r: Poll = serde_json::from_value(self.hub.api("runner_poll", &args).await?)?;
        if let Some(at) = r.update {
            if let Err(e) = update_requested(at) {
                tracing::debug!("{e:#}");
            }
        }
        for id in &r.cancelled {
            let e = self.lock().active.get(id).cloned();
            if let Some(e) = e {
                e.terminate(Stop::Cancelled);
            }
        }
        let mut runs = r.runs.into_iter();
        let mut next = self.next_to_claim(&mut self.lock(), &mut runs);
        while let Some(run) = next {
            let claim = self.claim_run(&run.id).await;
            let mut st = self.lock();
            match claim {
                Ok(claim) if claim.won => self.launch(run, claim),
                Ok(_) => st.starting -= 1,
                Err(e) => {
                    st.starting -= 1;
                    return Err(e);
                }
            }
            // Still holding the lock that the launch needs to say it has started, as the TS
            // runner looks at the next run before a launch it just began can get that far.
            next = self.next_to_claim(&mut st, &mut runs);
        }
        Ok(())
    }

    /// The next run to claim, counted as starting; none once the runner has as many going as it may.
    fn next_to_claim(&self, st: &mut State, runs: &mut impl Iterator<Item = Run>) -> Option<Run> {
        for run in runs {
            if self.stopping()
                || st.active.len() + st.starting >= usize::try_from(self.hub.cfg.max_concurrent).unwrap_or(usize::MAX)
            {
                return None;
            }
            if st.active.contains_key(&run.id) || self.hub.mine(run.runs_as()).is_none() {
                continue;
            }
            st.starting += 1;
            return Some(run);
        }
        None
    }

    /// TS: `void launch(run, () => starting--, claim)`. The run is in `active` from when the
    /// launcher has started it until it has ended.
    fn launch(self: &Arc<Self>, run: Run, claim: Claim) {
        let me = self.clone();
        tokio::spawn(async move {
            match me.launcher.launch(me.hub.clone(), run.clone(), claim.clone()).await {
                Ok(Started { run: entry, ended }) => {
                    {
                        let mut st = me.lock();
                        st.active.insert(run.id.clone(), entry.clone());
                        st.starting -= 1;
                    }
                    ended.await;
                    let mut st = me.lock();
                    if st.active.get(&run.id).is_some_and(|e| Arc::ptr_eq(e, &entry)) {
                        st.active.remove(&run.id);
                    }
                }
                Err(e) => {
                    me.lock().starting -= 1;
                    me.hub.refused(&run, &claim, &e).await;
                }
            }
        });
    }

    /// TS: atlas-runner.mjs loop. Returns once the runner is stopped (or, with `once`, after one
    /// cycle and the runs it started), and with an error when the hub rejects the key.
    pub async fn run_loop(self: &Arc<Self>) -> anyhow::Result<()> {
        let mut backoff = Duration::ZERO;
        loop {
            if self.stopping() {
                return Ok(());
            }
            match self.cycle().await {
                Ok(()) => backoff = Duration::ZERO,
                Err(e) => {
                    if e.downcast_ref::<ApiError>().and_then(|e| e.status) == Some(401) {
                        anyhow::bail!("the key was rejected; make a new one in Settings → Agents");
                    }
                    backoff = (if backoff.is_zero() { BACKOFF_FIRST } else { backoff * 2 }).min(BACKOFF_MAX);
                    tracing::info!("hub unreachable ({e:#}); retrying in {}s", backoff.as_secs());
                }
            }
            if self.once {
                while self.active() > 0 {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                return Ok(());
            }
            // After the first successful cycle (which makes sure this device's agent exists), go live.
            if backoff.is_zero() {
                if let Err(e) = live() {
                    tracing::debug!("{e:#}; polling instead");
                }
            }
            let wait = if !backoff.is_zero() {
                backoff
            } else if self.active() > 0 {
                self.timing.poll
            } else {
                self.timing.idle_poll
            };
            tokio::time::sleep(wait).await;
        }
    }
}
