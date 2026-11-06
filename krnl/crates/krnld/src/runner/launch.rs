//! Starting a claimed run and reporting how it ended. `launch` itself (TS: atlas-runner.mjs
//! launch) is not ported yet: the loop is given a `Launcher`, and the default one refuses every
//! run, which is reported as TS reports a run it cannot start.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use super::{Claim, Hub, Run};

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
}

/// The launcher until `launch` is ported: every run is refused.
pub struct Unported;

impl Launcher for Unported {
    fn launch(&self, _hub: Arc<Hub>, _run: Run, _claim: Claim) -> Launch {
        fn launch() -> anyhow::Result<Started> {
            unported!("atlas-runner.mjs launch");
        }
        Box::pin(std::future::ready(launch()))
    }
}

/// What a run_update says about a run that has ended.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Report {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<i32>,
    pub tail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release: Option<String>,
}

impl Hub {
    /// TS: atlas-runner.mjs report. A lost report is a run stuck "running" forever, so it is
    /// sent until the hub answers or says no.
    pub async fn report(&self, run_id: &str, args: &Report) -> Option<Value> {
        #[derive(Serialize)]
        struct Update<'a> {
            id: &'a str,
            #[serde(flatten)]
            args: &'a Report,
        }
        let mut delay = Duration::from_secs(2);
        loop {
            match self.api("run_update", &Update { id: run_id, args }).await {
                Ok(answer) => return Some(answer),
                Err(e) if e.refused() => {
                    tracing::info!("could not report run {run_id}: {e}");
                    return None;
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
    /// the release secret, unless `let_go` is false.
    pub async fn final_report(&self, run: &Run, claim: &Claim, mut args: Report, let_go: bool) -> Option<Value> {
        let held = claim.release.as_deref().is_some_and(|r| !r.is_empty());
        if let_go && held {
            args.release.clone_from(&claim.release);
        }
        self.report(&run.id, &args).await
    }

    /// TS: what launch reports when it cannot start a run (`run X refused`).
    pub(super) async fn refused(&self, run: &Run, claim: &Claim, e: &anyhow::Error) {
        tracing::info!("run {} refused: {e:#}", run.id);
        let args = Report { status: "failed".into(), tail: format!("[atlas-runner] {e:#}"), ..Report::default() };
        self.final_report(run, claim, args, true).await;
    }
}
