//! The claim and its process container, recorded before a command can start.

use std::fs;
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::boxes;
use super::cwd::scratch_name;
use super::{state_dir, write_private, Config, Hub, Report, Runner};

#[derive(Deserialize, Serialize)]
struct Record {
    id: String,
    nonce: String,
    scope: Option<String>,
    container: Option<String>,
    owner: i32,
    #[serde(rename = "ownerIdentity", skip_serializing_if = "Option::is_none")]
    owner_identity: Option<String>,
    url: String,
    device: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    cleanup: Option<Cleanup>,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Cleanup {
    pub report: Report,
}

fn launch_name(id: &str, nonce: &str) -> String {
    format!("{}.{}.json", scratch_name(id), scratch_name(nonce))
}

fn launch_dir(cfg: &Config, make: bool) -> Option<PathBuf> {
    let state = state_dir(cfg, make)?;
    let dir = state.join("launches");
    if make {
        match fs::DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return None,
        }
    }
    let st = fs::symlink_metadata(&dir).ok()?;
    // SAFETY: geteuid(2) takes no arguments and cannot fail.
    let me = unsafe { libc::geteuid() };
    if !st.is_dir() || st.uid() != me || st.mode() & 0o077 != 0 {
        return None;
    }
    if make {
        let parent = state.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        fs::File::open(parent).ok()?.sync_all().ok()?;
        fs::File::open(state).ok()?.sync_all().ok()?;
    }
    Some(dir)
}

fn forget(file: &Path) {
    if fs::remove_file(file).is_err_and(|e| e.kind() != io::ErrorKind::NotFound) {
        tracing::info!("could not remove a completed launch record");
    }
}

fn process_identity(pid: i32) -> Option<String> {
    if cfg!(target_os = "linux") {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let (_, tail) = stat.rsplit_once(") ")?;
        let ticks = tail.split_ascii_whitespace().nth(19)?;
        let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        return Some(format!("linux:{}:{ticks}", boot.trim()));
    }
    if cfg!(target_os = "macos") {
        let result =
            std::process::Command::new("/bin/ps").args(["-p", &pid.to_string(), "-o", "lstart="]).output().ok()?;
        let started = String::from_utf8(result.stdout).ok()?;
        return (result.status.success() && !started.trim().is_empty()).then(|| format!("darwin:{}", started.trim()));
    }
    None
}

async fn runner_still_owns(owner: i32, identity: Option<String>) -> bool {
    // SAFETY: signal zero only checks whether the recorded PID is still in use.
    if unsafe { libc::kill(owner, 0) } != 0 {
        return io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH);
    }
    let Some(identity) = identity else { return true };
    let actual = if cfg!(target_os = "macos") {
        let args = ["-p".into(), owner.to_string(), "-o".into(), "lstart=".into()];
        let ps = boxes::quietly("/bin/ps", &args, std::time::Duration::from_secs(1)).await;
        (ps.code == Some(0) && !ps.out.is_empty()).then(|| format!("darwin:{}", ps.out))
    } else {
        process_identity(owner)
    };
    actual.is_none_or(|actual| actual == identity)
}

impl Hub {
    // TS: atlas-runner.mjs rememberLaunch
    pub(super) fn remember_launch(
        &self,
        id: &str,
        nonce: &str,
        scope: Option<&str>,
        cleanup: Option<Cleanup>,
    ) -> io::Result<()> {
        let dir =
            launch_dir(&self.cfg, true).ok_or_else(|| io::Error::other("launch records need a private directory"))?;
        let file = dir.join(launch_name(id, nonce));
        let record = Record {
            id: id.to_owned(),
            nonce: nonce.to_owned(),
            scope: scope.map(str::to_owned),
            container: Some(if scope.is_some() { "scope" } else { "session" }.to_owned()),
            owner: std::process::id() as i32,
            owner_identity: process_identity(std::process::id() as i32),
            url: self.cfg.url.clone(),
            device: self.cfg.device.clone(),
            cleanup,
        };
        write_private(&file, &serde_json::to_vec(&record)?)?;
        fs::File::open(dir)?.sync_all()
    }

    pub(super) fn forget_launch(&self, id: &str, nonce: &str) {
        if let Some(dir) = launch_dir(&self.cfg, false) {
            forget(&dir.join(launch_name(id, nonce)));
        }
    }
}

impl Runner {
    // TS: atlas-runner.mjs recoverLaunches
    pub(super) async fn recover_launches(&self, mut entries: Option<fs::ReadDir>) -> Option<fs::ReadDir> {
        if entries.is_none() {
            entries = fs::read_dir(launch_dir(&self.hub.cfg, false)?).ok();
        }
        let mut entries = entries?;
        for _ in 0..8 {
            if self.stopping() {
                return None;
            }
            let Ok(entry) = entries.next()? else { continue };
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let Ok(bytes) = fs::read(entry.path()) else { continue };
            let Ok(record) = serde_json::from_slice::<Record>(&bytes) else { continue };
            let Record { id, nonce, scope, container, owner, owner_identity, url, device, cleanup } = record;
            if url != self.hub.cfg.url
                || device != self.hub.cfg.device
                || entry.file_name() != std::ffi::OsStr::new(&launch_name(&id, &nonce))
                || owner <= 0
                || scope.as_deref().is_some_and(|scope| scope != format!("atlas-run-{}.scope", scratch_name(&id)))
            {
                continue;
            }
            if runner_still_owns(owner, owner_identity).await {
                continue;
            }
            if let Some(Cleanup { mut report }) = cleanup.filter(|cleanup| {
                matches!(cleanup.report.status.as_str(), "done" | "failed" | "cancelled")
                    && cleanup.report.release.as_ref().is_some_and(|release| !release.is_empty())
            }) {
                if boxes::cleanup_gone(scope.as_deref(), container.as_deref()).await {
                    #[derive(Serialize)]
                    struct Recovered<'a> {
                        id: &'a str,
                        #[serde(flatten)]
                        report: Report,
                    }
                    report.nonce = Some(nonce.clone());
                    let args = Recovered { id: &id, report };
                    match self.hub.api("run_update", &args).await {
                        Ok(answer) if answer["status"].is_string() => forget(&entry.path()),
                        Err(e) if e.status == Some(404) => forget(&entry.path()),
                        _ => tracing::info!("a pending release could not be sent; the run stays held"),
                    }
                    continue;
                }
            }
            let live_scope = match scope.as_deref() {
                Some(scope) if cfg!(target_os = "linux") => boxes::scope_status(scope).await == "active",
                _ => false,
            };
            let reason = if live_scope {
                "runner restarted while its scope is still active"
            } else {
                "runner restarted; its processes could not be accounted for"
            };
            let args = json!({
                "id": id, "nonce": nonce, "recover": true, "tail": format!("[atlas-runner] {reason}. The run is held."),
            });
            match self.hub.api("run_update", &args).await {
                Ok(answer) if answer["held"] == false => forget(&entry.path()),
                Ok(_) => tracing::info!("run {id}: {reason}. The run is held."),
                Err(e) if e.status == Some(404) => forget(&entry.path()),
                Err(_) => tracing::info!("a launch record could not be reconciled; the run stays held"),
            }
        }
        Some(entries)
    }
}
