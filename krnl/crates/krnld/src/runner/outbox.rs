//! Final reports not answered yet (KOB-415). A run's last report, with a held run's release
//! secret when it lets go, is written to `reports/` beside the config (0600) before it is sent,
//! and removed once the hub has answered it or said no. A runner that stops first, because its
//! shutdown gives up after its deadline or because it is killed, sends what is left there when
//! it next starts. Without it the run would stay running until the hub's sweep, and a held
//! device would stay narrowed until its owner let go of it on the Agents page.
//!
//! TS: atlas-runner.mjs:1287 shutdown gives up after 2 * KILL_GRACE_MS + 5000 ms and exits, so a
//! hub that cannot be reached never keeps a stopping runner up; the reports it still held were
//! lost. krnld keeps that deadline and keeps the reports instead of waiting longer.
//!
//! Sending one twice is safe: run_update answers a run that has ended with its status, and a
//! release that matches still lets go of it (TS: hub/convex/agentApi.ts:2997).

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::cwd::scratch_name;
use super::{Config, Hub, Report, Runner};

/// What one file in `reports/` holds.
#[derive(Serialize, Deserialize)]
struct Kept<R> {
    id: String,
    report: R,
}

fn outbox(cfg: &Config) -> PathBuf {
    let kit = cfg.path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    kit.join("reports")
}

fn write_private(path: &Path, text: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    f.write_all(text)?;
    f.sync_all()?;
    drop(f);
    fs::rename(&tmp, path)
}

fn forget(path: &Path) {
    if let Err(e) = fs::remove_file(path) {
        if e.kind() != io::ErrorKind::NotFound {
            tracing::info!("could not remove the sent report {}: {e}", path.display());
        }
    }
}

impl Hub {
    /// Keeps a run's final report on disk until it has been answered. None when it could not be
    /// kept: it is still sent, as it was before there was anywhere to keep it.
    pub(super) fn keep_report(&self, run_id: &str, args: &Report) -> Option<PathBuf> {
        let keep = || -> anyhow::Result<PathBuf> {
            let dir = outbox(&self.cfg);
            fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
            let path = dir.join(format!("{}.json", scratch_name(run_id)));
            write_private(&path, &serde_json::to_vec(&Kept { id: run_id.to_owned(), report: args })?)?;
            Ok(path)
        };
        keep().map_err(|e| tracing::info!("could not keep the report of run {run_id} until it is sent: {e:#}")).ok()
    }

    /// TS: launch's finalReport, sent with `report` and kept until it has been answered.
    pub(super) async fn send_final(&self, run_id: &str, args: &Report) -> Option<Value> {
        let kept = self.keep_report(run_id, args);
        let answer = self.report(run_id, args).await;
        if let Some(path) = kept {
            forget(&path);
        }
        answer
    }
}

impl Runner {
    /// Sends the final reports a runner that stopped left unanswered, each until the hub answers
    /// it or says no. They count as work the loop's `once` and shutdown wait for.
    pub(super) fn resend_reports(self: &Arc<Self>) {
        let dir = outbox(&self.hub.cfg);
        let Ok(entries) = fs::read_dir(&dir) else { return };
        let mut paths: Vec<PathBuf> = entries
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "json"))
            .collect();
        paths.sort();
        for path in paths {
            let kept = fs::read(&path)
                .map_err(anyhow::Error::from)
                .and_then(|text| serde_json::from_slice::<Kept<Value>>(&text).map_err(anyhow::Error::from));
            let kept = match kept {
                Ok(kept) => kept,
                Err(e) => {
                    tracing::info!("{} is not a report this runner can send ({e:#}); removing it", path.display());
                    forget(&path);
                    continue;
                }
            };
            tracing::info!("sending run {}'s last report, left unsent when the runner last stopped", kept.id);
            self.lock().launched += 1;
            let me = self.clone();
            tokio::spawn(async move {
                me.hub.report(&kept.id, &kept.report).await;
                forget(&path);
                me.lock().launched -= 1;
            });
        }
    }
}
