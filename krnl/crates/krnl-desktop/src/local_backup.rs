//! One queue for scheduled and manual copies, shared by every desktop window.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{ensure, Context, Result};
use krnl_api::snapshot::local;
use krnl_keys::KeySource;
use krnl_store::DbLock;
use tauri::{ipc::CapabilityBuilder, AppHandle, Manager, State};

mod checks;
use checks::Checks;

const BUDGET: u64 = 2 * 1024 * 1024 * 1024;
const MARGIN: u64 = 64 * 1024 * 1024;
const DAY: u64 = 86_400_000;
const KEEP: usize = 7;

#[cfg(not(windows))]
use krnl_api::snapshot::available_bytes;

#[cfg(windows)]
fn available_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let path: Vec<_> = dir.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: the path is terminated and both buffers live through the call.
    let ok = unsafe { GetDiskFreeSpaceExW(path.as_ptr(), &mut free, null_mut(), null_mut()) };
    (ok != 0).then_some(free)
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

fn directory(db: &Path) -> PathBuf {
    if db.file_name().is_some_and(|n| n == "krnl.db") {
        db.with_file_name("backups")
    } else {
        db.with_added_extension("backups")
    }
}

fn stamp(name: &str) -> Option<u64> {
    let digits = name.strip_prefix("home-")?.strip_suffix(".db")?;
    if digits.len() != 13 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

pub fn restore(given: &Path, keys: &KeySource, name: &str) -> Result<PathBuf> {
    ensure!(stamp(name).is_some(), "give the file name from the backups folder");
    let lock = DbLock::take(given)?;
    let db = lock.path();
    let dir = directory(db);
    let source = dir.join(name);
    ensure!(dir.symlink_metadata()?.is_dir() && source.symlink_metadata()?.is_file(), "expected a local backup");
    let key = krnl_keys::database_key_for(keys, db)?;
    local::restore(lock, &key, &source)
}

#[derive(Default, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    latest: Option<u64>,
    verified: Option<u64>,
    count: usize,
    bytes: u64,
    failure: Option<Failure>,
}

impl Status {
    // Even a copy that fails its check takes up space.
    fn include(&mut self, at: u64, bytes: u64) {
        self.latest.get_or_insert(at);
        self.count += 1;
        self.bytes = self.bytes.saturating_add(bytes);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Failure {
    Space,
    Other,
}

impl Failure {
    fn from_error(error: &anyhow::Error) -> Self {
        use krnl_store::rusqlite::{Error, ErrorCode};
        if error.chain().any(|e| {
            e.downcast_ref::<io::Error>()
                .is_some_and(|e| matches!(e.kind(), io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded))
                || e.downcast_ref::<Error>().and_then(Error::sqlite_error_code) == Some(ErrorCode::DiskFull)
        }) {
            Self::Space
        } else {
            Self::Other
        }
    }
}

pub struct Backups {
    db: PathBuf,
    key: [u8; 32],
    status: Status,
    budget: u64,
    margin: u64,
    available: fn(&Path) -> Option<u64>,
}

impl Backups {
    fn new(db: &Path, key: [u8; 32]) -> Self {
        Self {
            db: db.to_owned(),
            key,
            status: Status::default(),
            budget: BUDGET,
            margin: MARGIN,
            available: available_bytes,
        }
    }

    fn files(&self) -> Result<Vec<(u64, PathBuf)>> {
        let dir = directory(&self.db);
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        if let Err(e) = builder.create(&dir) {
            if e.kind() != io::ErrorKind::AlreadyExists || !dir.symlink_metadata()?.is_dir() {
                return Err(e).context("cannot create backups folder");
            }
        }
        #[cfg(unix)]
        fs::set_permissions(&dir, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
        let mut files = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if let Some(at) = entry.file_name().to_str().and_then(stamp) {
                if entry.file_type()?.is_file() {
                    files.push((at, entry.path()));
                }
            }
        }
        files.sort_unstable_by(|a, b| b.cmp(a));
        Ok(files)
    }

    fn refresh(&mut self) -> Result<()> {
        let files = self.files()?;
        let mut checks = Checks::load(&directory(&self.db), &self.key);
        let mut status = Status { failure: self.status.failure, ..Status::default() };
        for (at, path) in files {
            let meta = path.symlink_metadata()?;
            if !meta.is_file() {
                continue;
            }
            if status.verified.is_none() && checks.verified(at, &path, &meta) {
                status.verified = Some(at);
            }
            status.include(at, meta.len());
        }
        checks.save();
        self.status = status;
        Ok(())
    }

    fn take(&mut self, at: u64) -> Result<()> {
        let files = self.files()?;
        let dir = directory(&self.db);
        // An early warning only. Where the system cannot say how much is free, the copy finds out.
        if let Some(free) = (self.available)(&dir) {
            let need = local::database_bytes(&self.db, &self.key)?.saturating_add(self.margin);
            if free < need {
                return Err(io::Error::from(io::ErrorKind::StorageFull))
                    .context("not enough disk space for a local backup");
            }
        }
        let target = dir.join(format!("home-{at:013}.db"));
        local::take(&self.db, &self.key, &target)?;
        let meta = target.symlink_metadata()?;
        ensure!(meta.is_file(), "expected a local backup");
        let mut checks = Checks::load(&dir, &self.key);
        checks.remember(at, &meta);
        // Always keep the new copy even if the clock went backwards.
        let mut status = Status { verified: Some(at), ..Status::default() };
        status.include(at, meta.len());
        let mut kept = 1;
        let mut used = meta.len();
        for (time, path) in files {
            let meta = path.symlink_metadata()?;
            if !meta.is_file() {
                continue;
            }
            if checks.verified(time, &path, &meta) {
                used = used.saturating_add(meta.len());
                // Once a copy breaks the budget, drop it and any older verified copies.
                if kept >= KEEP || (kept >= 2 && used > self.budget) {
                    fs::remove_file(path)?;
                    checks.forget(time);
                    continue;
                }
                kept += 1;
            }
            status.include(time, meta.len());
        }
        checks.save();
        self.status = status;
        Ok(())
    }

    fn run(&mut self, request: Request, at: u64) -> Result<Status> {
        self.handle(request, at).inspect_err(|e| self.status.failure = Some(Failure::from_error(e)))
    }

    fn handle(&mut self, request: Request, at: u64) -> Result<Status> {
        match request {
            Request::Status => self.refresh()?,
            Request::Tick => {
                if self.status.verified.is_none() {
                    self.refresh()?;
                }
                if self.status.verified.is_none_or(|last| last > at || at - last >= DAY) {
                    self.take(at)?;
                }
            }
            Request::Now => self.take(at)?,
        }
        Ok(self.status)
    }
}

pub fn before_upgrade(db: &Path, key: [u8; 32]) -> Result<()> {
    Backups::new(db, key).take(now()).map_err(upgrade_error)
}

fn upgrade_error(error: anyhow::Error) -> anyhow::Error {
    let message = match Failure::from_error(&error) {
        Failure::Space => {
            "Not enough disk space to back up this home before upgrading it. Free up space and reopen KRNL OS."
        }
        Failure::Other => "Could not back up this home before upgrading it. Check free space and folder permissions.",
    };
    error.context(message)
}

enum Request {
    Status,
    Tick,
    Now,
}

type Queue = Arc<Mutex<Backups>>;

async fn run(queue: Queue, request: Request) -> Result<Status> {
    tokio::task::spawn_blocking(move || {
        let mut backups = queue.lock().map_err(|_| anyhow::anyhow!("backup worker stopped"))?;
        backups.run(request, now())
    })
    .await
    .context("backup worker stopped")?
}

#[tauri::command]
pub async fn local_backup(queue: State<'_, Queue>, take: bool) -> Result<Status, Failure> {
    run(queue.inner().clone(), if take { Request::Now } else { Request::Status }).await.map_err(|e| {
        tracing::warn!("local backup: {e:#}");
        Failure::from_error(&e)
    })
}

fn capability(origin: &str) -> CapabilityBuilder {
    CapabilityBuilder::new("local-backup")
        .local(false)
        .remote(format!("{origin}/*"))
        .window("main-*")
        .permission("allow-local-backup")
}

pub fn install(app: &AppHandle, runtime: &tokio::runtime::Handle, origin: &str, db: &Path, key: [u8; 32]) {
    let queue = Arc::new(Mutex::new(Backups::new(db, key)));
    app.manage(queue.clone());
    if let Err(e) = app.add_capability(capability(origin)) {
        tracing::warn!("could not enable backup controls: {e}");
    }
    runtime.spawn(async move {
        loop {
            let tried = run(queue.clone(), Request::Tick).await;
            if let Err(e) = &tried {
                tracing::warn!("daily backup: {e:#}");
            }
            tokio::time::sleep(pause(tried.is_err())).await;
        }
    });
}

/// Give the user an hour to free space after a failure. "Back up now" still runs at once.
fn pause(failed: bool) -> Duration {
    Duration::from_secs(if failed { 3600 } else { 300 })
}

#[cfg(test)]
mod tests;
