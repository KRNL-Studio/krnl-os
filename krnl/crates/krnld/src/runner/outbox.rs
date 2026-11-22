//! Final reports not answered yet (KOB-415). A run's last report, with a held run's release
//! secret when it lets go, is written to `reports/` in the runner's state folder (`state_dir`,
//! 0600) before it is sent,
//! and removed once the hub has answered it or said no to it (not to the device's key). A runner that stops first, because its
//! shutdown gives up after its deadline or because it is killed, sends what is left there when
//! it next starts. Without it the run would stay running until the hub's sweep, and a held
//! device would stay narrowed until its owner let go of it on the Agents page.
//!
//! TS: atlas-runner.mjs:1287 shutdown gives up after 2 * KILL_GRACE_MS + 5000 ms and exits, so a
//! hub that cannot be reached never keeps a stopping runner up; the reports it still held were
//! lost. krnld keeps that deadline and keeps the reports instead of waiting longer.
//!
//! Sending one twice is safe: run_update answers a run that has ended with its status, and a
//! release that matches still lets go of it (TS: hub/convex/agentApi.ts:2998).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::cwd::{our_name, scratch_name};
use super::{state_dir, write_private, ApiError, Config, Hub, Report, Runner};

/// What one file in `reports/` holds: the report, and the hub and device it was for. A config
/// changed since to another hub does not send it there.
#[derive(Serialize, Deserialize)]
struct Kept<R> {
    url: String,
    device: String,
    id: String,
    report: R,
}

/// `reports/` in the runner's state folder, made when `make` and missing.
fn outbox(cfg: &Config, make: bool) -> Option<PathBuf> {
    use std::os::unix::fs::DirBuilderExt;
    let dir = state_dir(cfg, make)?.join("reports");
    if make {
        if let Err(e) = fs::DirBuilder::new().mode(0o700).create(&dir) {
            if e.kind() != io::ErrorKind::AlreadyExists {
                tracing::info!("could not make {}: {e}", dir.display());
                return None;
            }
        }
    }
    fs::symlink_metadata(&dir).ok().filter(fs::Metadata::is_dir).map(|_| dir)
}

/// The hub turned the device's key down (TS: atlas-runner.mjs stops on a 401).
fn key_rejected(e: &ApiError) -> bool {
    e.status == Some(401)
}

/// Removes a kept report once it has gone, unless it has been replaced meanwhile (a later
/// report of the same run, with its release).
fn forget(path: &Path, sent: &[u8]) {
    if fs::read(path).is_ok_and(|now| now == sent) {
        if let Err(e) = fs::remove_file(path) {
            if e.kind() != io::ErrorKind::NotFound {
                tracing::info!("could not remove the sent report {}: {e}", path.display());
            }
        }
    }
}

impl Hub {
    /// Keeps a run's final report on disk until it has been answered, as the path and what was
    /// written. None when it could not be kept: it is still sent, as it was before there was
    /// anywhere to keep it.
    pub(super) fn keep_report(&self, run_id: &str, args: &Report) -> Option<(PathBuf, Vec<u8>)> {
        let keep = || -> anyhow::Result<Option<(PathBuf, Vec<u8>)>> {
            let Some(dir) = outbox(&self.cfg, true) else { return Ok(None) };
            let path = dir.join(format!("{}.json", scratch_name(run_id)));
            let kept = Kept {
                url: self.cfg.url.clone(),
                device: self.cfg.device.clone(),
                id: run_id.to_owned(),
                report: args,
            };
            let text = serde_json::to_vec(&kept)?;
            write_private(&path, &text)?;
            Ok(Some((path, text)))
        };
        keep().unwrap_or_else(|e| {
            tracing::info!("could not keep the report of run {run_id} until it is sent: {e:#}");
            None
        })
    }

    /// TS: launch's finalReport, sent with `report` and kept until it has been answered. A
    /// report the hub refused for its key stays kept: the key was rejected, not the report, and
    /// it goes once this config has a key the hub takes.
    pub(super) async fn send_final(&self, run_id: &str, args: &Report) -> Option<Value> {
        let kept = self.keep_report(run_id, args);
        let answer = self.send_report(run_id, args).await;
        if let Some((path, text)) = kept {
            if !answer.as_ref().is_err_and(key_rejected) {
                forget(&path, &text);
            }
        }
        answer.ok()
    }
}

impl Runner {
    /// One bounded pass for a successful poll. A temporary failure leaves the report for
    /// a later poll, and the update check and new polls can run while a report is in flight.
    pub(super) async fn resend_reports(&self, entries: Option<fs::ReadDir>) -> Option<fs::ReadDir> {
        let mut entries = entries.or_else(|| fs::read_dir(outbox(&self.hub.cfg, false)?).ok())?;
        for _ in 0..8 {
            if self.stopping() {
                return None;
            }
            let Ok(entry) = entries.next()? else { continue };
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let path = entry.path();
            let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
            if !name.strip_suffix(".json").is_some_and(|stem| our_name(stem) && !stem.ends_with(".stdin")) {
                continue;
            }
            let Ok(text) = fs::read(&path) else { continue };
            let kept = match serde_json::from_slice::<Kept<serde_json::Map<String, Value>>>(&text) {
                Ok(kept)
                    if kept.url == self.hub.cfg.url
                        && kept.device == self.hub.cfg.device
                        && name == format!("{}.json", scratch_name(&kept.id)) =>
                {
                    kept
                }
                Ok(_) => continue,
                Err(e) => {
                    tracing::info!("{} is not a report this runner can send ({e}); leaving it", path.display());
                    continue;
                }
            };
            // The backend ties this nonce to the claiming device and the current attempt.
            // An older report without it could address a different claim after key rotation.
            if kept.report.get("nonce").and_then(Value::as_str).is_none_or(str::is_empty) {
                tracing::info!("run {}'s unsent report has no claim nonce; leaving it", kept.id);
                continue;
            }
            {
                let state = self.lock();
                if state.active.contains_key(&kept.id) || state.starting.contains_key(&kept.id) {
                    continue;
                }
            }
            let mut args = kept.report;
            args.insert("id".into(), Value::String(kept.id.clone()));
            match self.hub.api("run_update", &args).await {
                Ok(_) => forget(&path, &text),
                Err(e) if key_rejected(&e) => return None,
                Err(e) if e.status.is_some_and(|status| status < 500 && status != 429) => {
                    tracing::info!("could not replay the last report of run {}: {e}", kept.id);
                    forget(&path, &text);
                }
                Err(_) => {}
            }
        }
        Some(entries)
    }
}
