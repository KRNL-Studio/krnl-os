//! Encrypted backups of a hosted core's database to its object store (krnl-serve `--backup-interval-secs`,
//! `--backup-retain`), run by the scheduler (`scheduler::start_backups`).
//!
//! Each backup streams a verified SQLite read transaction through zstd and AES-256-GCM into a
//! private file. Only the compressed, encrypted object goes to
//! `{prefix}/backups/{UTC time to the millisecond}-{random}.krnl-db.zenc`. The upload is read back
//! through the restore download path to check its size and SHA-256 before writing `{name}.ok`: a backup with no marker is not a
//! backup, and is never restored or counted. Each step is tried a few times with a growing wait. After
//! each backup, only markers written after checking the pinned database's attachments count towards
//! `retain`. Once there are that many, older backups and uploads can be deleted. Earlier markers
//! remain readable for restore.
//!
//! A backup names the objects its rows point at (the offloader's `blobObjects`), in the same bucket, so
//! the offloader keeps an object nobody names for `delete_grace` before deleting it (storage.rs), and
//! krnl-serve refuses a grace shorter than `interval × retain`: every kept backup can be restored whole.
//!
//! The grace alone does not decide: while backups run, the offloader deletes an object only once every
//! verified backup kept was made after the object was given up (each backup is named for the moment its
//! copy began, so a backup named later cannot name it), and no backup that began before is still being
//! made (`BackupGc`). A listing it cannot make, or one older than `STATUS_TTL`, keeps every object.
//!
//! `restore` downloads a marked backup (`--backup-key`, or the newest), checks its size against the
//! space and the limit it may take before a byte is written (`max_bytes`), and verifies its hash.
//! It authenticates the v2 envelope before staging a database or uses a v1 SQLCipher file directly.
//! It checks integrity and that every object its rows point at is in the bucket at the size recorded, then installs it in place of
//! a database as a snapshot import does (snapshot.rs `install`), its object pointers checked to lie in
//! this core's bucket and prefix. Between two backups, what changed is sent every half minute (changes.rs),
//! and a restore of the newest backup puts it on top. An update's final backup is a whole copy made beforehand and the
//! changes after it, named by the last of them, and `--backup-key` takes that name too. Without `--backup-key`, a backup that fails any check is passed over
//! for the next older one, so one damaged copy never blocks a restore.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use http_body_util::BodyExt;
use krnl_store::rusqlite::{Connection, OpenFlags, OptionalExtension};
use ring::hmac;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::hosted::provisioning;
use crate::snapshot;
use crate::storage_s3::{self, S3Client};
use crate::App;

pub(crate) mod changes;
mod format;
mod pages;

pub(crate) fn check_dbpage() -> Result<()> {
    pages::require_dbpage(&krnl_store::open_sqlite(Path::new(":memory:"), OpenFlags::default())?)
}

/// The backup job's settings.
#[derive(Clone, Debug)]
pub struct BackupConfig {
    pub interval: Duration,
    /// How many verified backups are kept.
    pub retain: usize,
    /// Tries of each step before the backup is given up until the next tick, and the first wait between
    /// them (doubled each time).
    pub attempts: u32,
    pub backoff: Duration,
    /// How often what changed since the newest backup is sent (changes.rs). None: only whole backups are made.
    pub changes: Option<Duration>,
}

impl BackupConfig {
    pub fn new(interval: Duration, retain: usize) -> Result<BackupConfig> {
        ensure!(interval >= Duration::from_secs(60), "--backup-interval-secs must be at least 60");
        ensure!((1..=10_000).contains(&retain), "--backup-retain must be 1 to 10000");
        Ok(BackupConfig { interval, retain, attempts: 4, backoff: Duration::from_secs(2), changes: None })
    }

    /// How far back the oldest kept backup may reach.
    pub fn window(&self) -> Duration {
        self.interval.saturating_mul(self.retain as u32 + 1)
    }
}

/// One backup, as its marker records it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    pub object: String,
    #[serde(default = "legacy_format")]
    pub format: u32,
    /// Encoded object bytes and SHA-256 of those bytes.
    pub bytes: u64,
    pub sha256: String,
    /// Uncompressed SQLite image size. A legacy object is already a database.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_bytes: Option<u64>,
    pub user_version: i64,
    pub created_at: i64,
    /// The set of recovery checks the writer passed before publishing this marker.
    #[serde(default)]
    recovery_checks: u32,
    /// Older backups this one's pruning deleted.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub pruned: usize,
    /// What a restore put on top of this backup. A marker never says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changes: Option<changes::Applied>,
}

fn legacy_format() -> u32 {
    1
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

/// Where a client's backups go: `{prefix}/backups/`.
pub fn backups_prefix(client: &S3Client) -> String {
    if client.config.prefix.is_empty() {
        "backups/".into()
    } else {
        format!("{}/backups/", client.config.prefix)
    }
}

const MARKER: &str = ".ok";
const V1_SUFFIX: &str = ".krnl-db";
const V2_SUFFIX: &str = ".krnl-db.zenc";
// Earlier markers did not certify the download layout of completed local attachments.
const RECOVERY_CHECKS: u32 = 1;
const TRANSFER_BYTES: u64 = 8 * 1024 * 1024;

pub(crate) struct PrivateFile(pub(crate) PathBuf);

impl PrivateFile {
    fn new(near: &Path, tag: &str) -> Result<Self> {
        Ok(Self(snapshot::private_file(near, tag)?))
    }
}

impl Drop for PrivateFile {
    fn drop(&mut self) {
        snapshot::remove_with_sidecars(&self.0);
    }
}
/// No whole copy gets older than this before the next, whatever was or was not written.
const MAX_BACKUP_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// What the hourly job and KRNL Cloud's sleep (hosted/provisioning/sleep.rs) know of the last copy. SQLite
/// versions are local to the connection, so the first tick after a restart takes a fresh backup.
#[derive(Default)]
pub(crate) struct ScheduledBackups {
    reader: Option<Connection>,
    last_verified: Option<(i64, Instant)>,
    newest: Option<BackupInfo>,
}

impl ScheduledBackups {
    /// The hourly look. What was written since the last whole copy is sent every half minute, so that alone is no reason
    /// for another, up to some hours of it. Nor is it ever that a connected device says every few minutes that it is
    /// still there, though each time is saved. Nothing else may use this rule. Who stops, moves or replaces the machine
    /// asks for `current` or `final_once`.
    pub(crate) fn tick(&mut self, app: &App, config: &BackupConfig, now: Instant) -> Result<Option<BackupInfo>> {
        if app.changes().update_is_due(now) {
            return Ok(None);
        }
        self.copy_unless(app, config, now, |app, age| app.changes().whole_is_enough(app, age))
    }

    /// Make a copy unless nothing at all was written since the last, or what was written needs none.
    fn copy_unless(
        &mut self,
        app: &App,
        config: &BackupConfig,
        now: Instant,
        enough: impl FnOnce(&App, Duration) -> Result<bool>,
    ) -> Result<Option<BackupInfo>> {
        let reader = if let Some(reader) = &self.reader {
            reader
        } else {
            let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
            let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            self.reader.insert(snapshot::open_keyed(app.store.path(), &key, flags)?)
        };
        let at = (app.now_ms() / 1000.0) as i64;
        // SQLite observes commits from every other connection, including writes to the WAL. The
        // statement ends its read transaction before the copy, so it cannot hold up checkpoints.
        let version = reader.query_row("pragma main.data_version", [], |row| row.get(0))?;
        // Would the copy still be young enough at the next look?
        if let Some((last, made)) = self.last_verified {
            let age = now.duration_since(made);
            if age + config.interval <= MAX_BACKUP_AGE && (last == version || enough(app, age)?) {
                app.backed_up_at.store(at, Ordering::Relaxed);
                return Ok(None);
            }
        }
        // The copy starts after this sample. A write during the backup can trigger another copy,
        // but even a write that the copy missed will be seen on the next tick.
        let made = if config.changes.is_some() { whole_for_changes(app, config)? } else { backup_once(app, config)? };
        self.last_verified = Some((version, now));
        app.backed_up_at.store(at, Ordering::Relaxed);
        self.newest = Some(made.clone());
        Ok(Some(made))
    }

    /// A verified copy that holds everything written so far. It takes another only if something changed.
    pub(crate) fn current(&mut self, app: &App, config: &BackupConfig, now: Instant) -> Result<BackupInfo> {
        self.copy_unless(app, config, now, |_, _| Ok(false))?;
        self.newest.clone().context("no verified backup")
    }
}

/// How long a listing of the backups stands for the offloader's deletes (`BackupGc::oldest`).
pub const STATUS_TTL: Duration = Duration::from_secs(60);

#[derive(Default)]
struct BackupGcState {
    /// When the backup being made now began (ms), if one is.
    running: Option<i64>,
    /// Incremented whenever a backup begins or ends, so a listing taken across a boundary is never cached.
    generation: u64,
    /// The last listing: when it was made, its generation, and the creation time (ms) of the oldest
    /// verified backup in it (None: there was none).
    oldest: Option<(Instant, u64, Option<i64>)>,
}

/// What the offloader knows of the backups before it deletes an object (the module's documentation).
#[derive(Default)]
pub(crate) struct BackupGc {
    state: Mutex<BackupGcState>,
    // Each running backup protects the files it names. Only one may own that protection at a time.
    run: Mutex<()>,
}

impl BackupGc {
    /// No backup is running, and none starts while this is held. None: one is running.
    pub(crate) fn idle(&self) -> Option<MutexGuard<'_, ()>> {
        match self.run.try_lock() {
            Ok(guard) => Some(guard),
            Err(TryLockError::Poisoned(e)) => Some(e.into_inner()),
            Err(TryLockError::WouldBlock) => None,
        }
    }

    fn began(&self, at_ms: i64) {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        s.running = Some(at_ms);
        s.generation = s.generation.wrapping_add(1);
        s.oldest = None;
    }

    /// Forget the last listing, so the next delete lists the backups again (tests).
    #[cfg(test)]
    pub(crate) fn forget_listing(&self) {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        s.oldest = None;
    }

    /// A backup ended, made or not: atomically invalidate any cached listing before clearing `running`
    /// so no concurrent delete can observe `running == None` with a stale listing.
    fn ended(&self) {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        s.oldest = None;
        s.generation = s.generation.wrapping_add(1);
        s.running = None;
    }

    /// Whether an object deleted at `deleted_at` (ms) may be removed now: false while a backup that
    /// started at or before `deleted_at` is running, false if a backup started/ended concurrently with
    /// `list`, false if `list` fails, and true only when every verified backup in the listing is newer
    /// than `deleted_at` (or there are none).
    pub(crate) fn allow_delete(&self, deleted_at: i64, list: impl FnOnce() -> Result<Option<i64>>) -> bool {
        let generation = {
            let s = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if s.running.is_some_and(|since| since <= deleted_at) {
                return false;
            }
            if let Some((at, gen, oldest)) = s.oldest {
                if at.elapsed() < STATUS_TTL && gen == s.generation {
                    return oldest.is_none_or(|o| o > deleted_at);
                }
            }
            s.generation
        };
        let listed = list();
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.running.is_some_and(|since| since <= deleted_at) || s.generation != generation {
            return false;
        }
        match listed {
            Ok(oldest) => {
                s.oldest = Some((Instant::now(), generation, oldest));
                oldest.is_none_or(|o| o > deleted_at)
            }
            Err(e) => {
                s.oldest = None;
                tracing::warn!("[backup] the backups could not be listed, so no object is deleted yet: {e:#}");
                false
            }
        }
    }
}

struct RunningBackup<'a>(&'a BackupGc);

impl Drop for RunningBackup<'_> {
    fn drop(&mut self) {
        self.0.ended();
    }
}

/// When a v1 or v2 backup object was made, from the timestamp in its name.
pub fn created_ms(client: &S3Client, object: &str) -> Result<i64> {
    backup_object_time(&backups_prefix(client), object)
        .with_context(|| format!("{object:?} is not a backup name in this workspace"))
}

/// Only generated backup names directly inside this workspace's backup directory qualify.
fn backup_object_time(directory: &str, object: &str) -> Option<i64> {
    let name = object.strip_prefix(directory)?;
    let (stamp, rest) = name.split_once("Z-")?;
    let (nonce, width) = match rest.strip_suffix(V2_SUFFIX) {
        Some(nonce) => (nonce, 16),
        None => (rest.strip_suffix(V1_SUFFIX)?, 8),
    };
    if stamp.len() != 18 || !stamp.is_ascii() || nonce.len() != width || !nonce.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let (seconds, millis) = stamp.split_at(15);
    if !millis.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let at = jiff::civil::DateTime::strptime("%Y%m%dT%H%M%S", seconds)
        .ok()?
        .to_zoned(jiff::tz::TimeZone::UTC)
        .ok()?
        .timestamp();
    Some(at.as_millisecond() + millis.parse::<i64>().ok()?)
}

/// The creation time (ms) of the oldest verified backup in the bucket, or None when there is none.
pub fn oldest_verified_ms(client: &S3Client) -> Result<Option<i64>> {
    let mut oldest = None;
    for object in verified(client)? {
        let at = created_ms(client, &object)?;
        oldest = Some(oldest.map_or(at, |o: i64| o.min(at)));
    }
    Ok(oldest)
}

/// `work`, tried `attempts` times with a wait that starts at `backoff` and doubles.
pub(crate) fn with_retry<T>(
    what: &str,
    attempts: u32,
    backoff: Duration,
    mut work: impl FnMut() -> Result<T>,
) -> Result<T> {
    let mut wait = backoff;
    for attempt in 1..=attempts.max(1) {
        match work() {
            Ok(v) => return Ok(v),
            Err(e) if attempt < attempts => {
                tracing::warn!("[backup] {what} failed (attempt {attempt} of {attempts}): {e:#}");
                std::thread::sleep(wait);
                wait = wait.saturating_mul(2).min(Duration::from_secs(60));
            }
            Err(e) => return Err(e.context(format!("{what} failed {attempts} times"))),
        }
    }
    unreachable!("at least one attempt is made")
}

/// How many stored files the bucket is asked about at once. Each one is a wait for an answer and hardly any work, so this
/// does not follow the number of processors.
const CHECKED_AT_ONCE: usize = 8;

/// `check` every stored file, a few at a time. Ok only once it said so for each of them. After an error no other file is
/// begun.
fn check_each(files: &snapshot::AttachmentChecks, check: impl Fn(&str, u64) -> Result<()> + Sync) -> Result<()> {
    let left = Mutex::new(files.iter());
    let failed = AtomicBool::new(false);
    let work = || {
        let mut checked = 0;
        while !failed.load(Ordering::Relaxed) {
            let next = left.lock().unwrap_or_else(|e| e.into_inner()).next();
            let Some((object, size)) = next else { break };
            check(object, *size).inspect_err(|_| failed.store(true, Ordering::Relaxed))?;
            checked += 1;
        }
        Ok(checked)
    };
    // Every thread is joined before any answer is looked at: a panic nobody took would go on from the scope.
    let done: Vec<Result<usize>> = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..files.len().min(CHECKED_AT_ONCE)).map(|_| scope.spawn(work)).collect();
        let joined = threads.into_iter().map(|thread| thread.join());
        joined.map(|done| done.unwrap_or_else(|_| bail!("the check of a stored file panicked"))).collect()
    });
    let checked = done.into_iter().sum::<Result<usize>>()?;
    ensure!(checked == files.len(), "only {checked} of {} stored files were checked", files.len());
    Ok(())
}

fn upload_file(client: &S3Client, object: &str, path: &Path, size: u64, sha256: &str) -> Result<()> {
    if size <= client.config.multipart_threshold.max(client.config.part_bytes) {
        return client.put_file(object, path, size, sha256);
    }
    let mut file = File::open(path)?;
    client.put_multipart(
        object,
        size,
        |_| Ok(()),
        |offset, length| {
            let mut part = vec![0u8; usize::try_from(length)?];
            file.seek(SeekFrom::Start(offset))?;
            file.read_exact(&mut part)?;
            Ok(part)
        },
    )
}

pub const EXPORT_SCRATCH_ENV: &str = "KRNL_EXPORT_SCRATCH_DIR";

// A transfer archive uses the backup frame codec with a fixed binding so it can
// be opened offline. Its key is unique to this export and also opens the inner bundle.
const PORTABLE_BINDING: &str = "krnl-cloud-portable-export-v1";

#[derive(serde::Deserialize, serde::Serialize)]
pub struct PortableReceipt {
    pub sha256: String,
    pub bytes: u64,
}

pub fn portable_object(client: &S3Client, export: uuid::Uuid, attempt: uuid::Uuid) -> String {
    format!("{}/exports/{export}/{attempt}.krnl", client.config.prefix)
}

fn publish_portable(
    db: &Path,
    db_key: &[u8; 32],
    client: &S3Client,
    object: &str,
    unlock_key: &[u8; 32],
    scratch: &Path,
) -> Result<PortableReceipt> {
    let near = scratch.join("krnl-export");
    let _reservation;
    let bundle = PrivateFile::new(&near, "portable-bundle")?;
    // Keep the private placeholder and atomically replace it with the checked bundle.
    (_, _reservation) = snapshot::portable_bundle(
        db,
        db_key,
        &bundle.0,
        snapshot::ExportOptions { snapshot_key: Some(unlock_key), blobs: Some(client), force: true },
    )?;
    let archive = PrivateFile::new(&near, "portable-archive")?;
    let mut output = std::fs::OpenOptions::new().write(true).open(&archive.0)?;
    let mut input = File::open(&bundle.0)?;
    let mut remaining = input.metadata()?.len();
    let mut writer = format::Writer::new(&mut output, unlock_key, PORTABLE_BINDING, "", remaining)?;
    let mut buf = vec![0; format::CHUNK];
    while remaining > 0 {
        let len = remaining.min(buf.len() as u64) as usize;
        input.read_exact(&mut buf[..len])?;
        writer.chunk(&buf[..len])?;
        remaining -= len as u64;
    }
    let (bytes, sha256) = writer.finish()?;
    drop(output);
    // Release scratch space before multipart transfer.
    drop(bundle);
    upload_file(client, object, &archive.0, bytes, &sha256)?;
    ensure!(client.head(object)? == Some(bytes), "uploaded export size differs");
    Ok(PortableReceipt { sha256, bytes })
}

pub(crate) fn live_portable_export(
    app: &App,
    export: uuid::Uuid,
    attempt: uuid::Uuid,
    unlock_key: &[u8; 32],
) -> Result<PortableReceipt> {
    let client = app.blobs.get().context("exports need an object store")?;
    let key = app.maintenance_key().context("exports need the database key")?;
    let _serial = app.backup_gc.run.lock().unwrap_or_else(|e| e.into_inner());
    app.backup_gc.began(jiff::Timestamp::now().as_millisecond());
    let _running = RunningBackup(&app.backup_gc);
    let db = app.store.path();
    let hosted = app.provisioned_workspace.is_some();
    #[cfg(any(test, feature = "export-testkit"))]
    let hosted = hosted && !app.shared_export_scratch_for_test;
    let configured = std::env::var_os(EXPORT_SCRATCH_ENV).map(PathBuf::from);
    let scratch = export_scratch(db, configured, hosted)?;
    publish_portable(db, &key, client, &portable_object(client, export, attempt), unlock_key, &scratch)
}

fn export_scratch(db: &Path, configured: Option<PathBuf>, hosted: bool) -> Result<PathBuf> {
    let scratch = configured.unwrap_or_else(std::env::temp_dir);
    #[cfg(unix)]
    if hosted {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            std::fs::metadata(db)?.dev() != std::fs::metadata(&scratch)?.dev(),
            "workspace export scratch must be on a separate filesystem"
        );
    }
    #[cfg(not(unix))]
    let _ = (db, hosted);
    Ok(scratch)
}

pub fn retained_portable_export(
    client: &S3Client,
    backup: &str,
    db_key: &[u8; 32],
    object: &str,
    unlock_key: &[u8; 32],
) -> Result<PortableReceipt> {
    let scratch = std::env::temp_dir();
    let near = scratch.join("krnl-retained-export");
    let info = read_marker(client, backup)?;
    let fetch_bytes = info.bytes.saturating_add(info.database_bytes.unwrap_or(0));
    let reservation = snapshot::ScratchReservation::new(&scratch, fetch_bytes)?;
    let (_, staged) = fetch_marked_database(client, info, &near, db_key, snapshot::DEFAULT_MAX_IMPORT_BYTES, 0)?;
    // The staged database now counts against the filesystem's available bytes.
    drop(reservation);
    let result = publish_portable(&staged.0, db_key, client, object, unlock_key, &scratch);
    for suffix in [".krnl-copy-lock", ".krnl-backfill-lock"] {
        snapshot::remove_if_there(&snapshot::sibling(&staged.0, suffix)).ok();
    }
    result
}

pub(crate) fn open_portable_export(
    input: &Path,
    near: &Path,
    key: &[u8; 32],
    max_bytes: u64,
) -> Result<Option<PrivateFile>> {
    let mut input = File::open(input)?;
    let mut header = [0; format::HEADER];
    if input.read_exact(&mut header).is_err() || &header[..8] != format::MAGIC {
        return Ok(None);
    }
    let size = u64::from_be_bytes(header[40..].try_into()?);
    ensure!(size <= max_bytes, "the decoded export exceeds the snapshot import limit");
    let file = PrivateFile::new(near, "portable-read")?;
    let mut out = std::fs::OpenOptions::new().write(true).open(&file.0)?;
    format::read(&mut input, key, PORTABLE_BINDING, "", size, |chunk| {
        out.write_all(chunk)?;
        Ok(())
    })?;
    Ok(Some(file))
}

/// One backup of `app`'s database to its object store, then the pruning. Blocks.
pub fn backup_once(app: &App, config: &BackupConfig) -> Result<BackupInfo> {
    let client = app.blobs.get().context("backups need an object store (KRNL_BLOB_BACKEND=s3)")?;
    let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
    let _serial = app.backup_gc.run.lock().unwrap_or_else(|e| e.into_inner());
    // Known to be running from before its time is taken: the offloader keeps every object given up
    // since (`BackupGc`).
    app.backup_gc.began(jiff::Timestamp::now().as_millisecond());
    let _running = RunningBackup(&app.backup_gc);
    backup_at(app.store.path(), &key, client, config, snapshot_time(app)?)
}

/// The same, with what changes from now on sent on top of it (changes.rs).
fn whole_for_changes(app: &App, config: &BackupConfig) -> Result<BackupInfo> {
    app.changes().whole_begins(app)?;
    let made = backup_once(app, config);
    app.changes().whole_ends(app, made.as_ref().ok())?;
    let made = made?;
    match app.blobs.get().map(|client| changes::prune(client)) {
        Some(Err(e)) => tracing::warn!("[backup] the changes of older backups were not deleted: {e:#}"),
        Some(Ok(gone)) if gone > 0 => tracing::debug!("[backup] deleted {gone} objects of older changes"),
        _ => {}
    }
    Ok(made)
}

/// The backup that a receipt names, and when it was made.
pub(crate) struct FirstBackup {
    pub reference: String,
    pub created_at: i64,
}

const FIRST_PENDING: &str = "cloud_first_backup_pending";
const FIRST_VERIFIED: &str = "cloud_first_backup_verified";

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
struct ReceiptScope {
    key_fingerprint: String,
    bucket: String,
    prefix: String,
}

#[derive(Deserialize, Serialize)]
struct Receipt {
    scope: ReceiptScope,
    reference: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    verification: Option<BackupInfo>,
}

fn first_backup_meta(app: &App, name: &str, scope: &ReceiptScope) -> Result<Option<Receipt>> {
    let value: Option<String> = app.store.read(|r| {
        Ok(r.conn().query_row("SELECT value FROM meta WHERE key = ?1", [name], |row| row.get(0)).optional()?)
    })?;
    // Receipts from before scoping also need a new verified backup.
    Ok(value.and_then(|value| serde_json::from_str::<Receipt>(&value).ok()).filter(|receipt| &receipt.scope == scope))
}

/// Read the marker and the same object bytes checked after upload. Older receipts and pending
/// backups have no local checksum, so also authenticate the downloaded copy with the database key.
fn revalidate_first_backup(
    app: &App,
    client: &S3Client,
    key: &[u8; 32],
    object: &str,
    verification: Option<&BackupInfo>,
) -> Result<Option<BackupInfo>> {
    let created_at = jiff::Timestamp::from_millisecond(created_ms(client, object)?)?.as_second();
    let check = || -> Result<Option<BackupInfo>> {
        let Some(info) = find_marker(client, object)? else { return Ok(None) };
        if info.format != 2
            || info.recovery_checks != RECOVERY_CHECKS
            || info.created_at != created_at
            || verification.is_some_and(|saved| saved != &info)
        {
            return Ok(None);
        }
        check_object_size(client, object, info.bytes)?;
        if verification.is_some() {
            read_object(client, object, info.bytes, &info.sha256, &mut std::io::sink())?;
        } else {
            let spool = PrivateFile::new(app.store.path(), "backup-check")?;
            let mut file = std::fs::OpenOptions::new().read(true).write(true).open(&spool.0)?;
            read_object(client, object, info.bytes, &info.sha256, &mut file)?;
            let size = info.database_bytes.context("the first backup marker has no database size")?;
            if let Err(err) = format::read(&mut file, key, &client.config.bucket, object, size, |_| Ok(())) {
                // The full download matched the marker. A truncated or unauthenticated archive is
                // stale, while an I/O failure reading the private copy leaves its validity unknown.
                if err
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|err| err.kind() != std::io::ErrorKind::UnexpectedEof)
                {
                    return Err(err);
                }
                return Ok(None);
            }
        }
        Ok(Some(info))
    };
    match check() {
        Err(err) if seen_damaged(&err) => Ok(None),
        other => other,
    }
}

/// Whether `err` says the backup itself is damaged or gone, as opposed to an error that stopped
/// checking it (the store not answering, no room here, a limit) and so says nothing about it.
fn seen_damaged(err: &anyhow::Error) -> bool {
    err.is::<BackupMismatch>()
        || matches!(err.downcast_ref::<krnl_core::AppError>(), Some(krnl_core::AppError::App { code: "not_found", .. }))
}

/// The first verified backup and its durable receipt. The lock lives on the blocking thread,
/// so a disconnected caller cannot leave a second request running against the same workspace.
pub(crate) fn first_verified(app: &App, before_snapshot: impl FnOnce() -> Result<()>) -> Result<FirstBackup> {
    let client = app.blobs.get().context("backups need an object store (KRNL_BLOB_BACKEND=s3)")?;
    let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
    let scope = ReceiptScope {
        key_fingerprint: hex::encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, &key), b"krnl-first-backup-v1")),
        bucket: client.config.bucket.clone(),
        prefix: client.config.prefix.clone(),
    };
    let _serial = app.backup_gc.run.lock().unwrap_or_else(|e| e.into_inner());
    before_snapshot()?;
    if let Some(receipt) = first_backup_meta(app, FIRST_VERIFIED, &scope)? {
        if let Some(info) =
            revalidate_first_backup(app, client, &key, &receipt.reference, receipt.verification.as_ref())?
        {
            return Ok(FirstBackup { reference: info.object, created_at: info.created_at });
        }
    }

    ensure!(!app.read_only(), "the core is fenced");
    let config = app.backups.get().context("the first backup needs hosted backups enabled")?;
    app.backup_gc.began(jiff::Timestamp::now().as_millisecond());
    let _running = RunningBackup(&app.backup_gc);
    let recovered = if let Some(receipt) = first_backup_meta(app, FIRST_PENDING, &scope)? {
        // The previous core may have published the marker before it recorded the receipt.
        revalidate_first_backup(app, client, &key, &receipt.reference, receipt.verification.as_ref())?
    } else {
        None
    };
    let done = match recovered {
        Some(done) => done,
        None => {
            let now = snapshot_time(app)?;
            let object = new_object(client, now)?;
            record_first_backup(app, FIRST_PENDING, &object, &scope, None)?;
            write_verified_copy(app.store.path(), &key, client, config, now, object, true)?.0
        }
    };
    record_first_backup(app, FIRST_VERIFIED, &done.object, &scope, Some(&done))?;
    Ok(FirstBackup { reference: done.object, created_at: done.created_at })
}

/// The caller holds the fence transition lock. A lost reply can outlive the
/// worker lease. Check the same bytes again until this fence ends or we restart.
pub(crate) fn imported_first_backup(app: &App, verification: Option<i64>) -> Result<FirstBackup> {
    let mut saved = app.fence.import_backup.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, copy)) = saved.as_ref().filter(|(key, _)| *key == verification) {
        let client = app.blobs.get().context("missing object store")?;
        let key = app.maintenance_key().context("missing database key")?;
        if let Some(info) = revalidate_first_backup(app, client, &key, &copy.object, Some(copy))? {
            return Ok(FirstBackup { reference: info.object, created_at: info.created_at });
        }
    }
    let copy = final_verified(app)?;
    let receipt = FirstBackup { reference: copy.object.clone(), created_at: copy.created_at };
    *saved = Some((verification, copy));
    Ok(receipt)
}

/// The final backup of a fenced workspace, made once for each fence. The caller holds the transition lock.
/// The copy of a large database takes longer than KRNL Cloud waits for one answer, and nothing can be written
/// while the fence has the write lock, so the next request collects the copy that this one made. Every byte
/// was read back when it was made. Asked for again, it only has to be there still. An upgrade or a restore
/// takes no receipt older than 15 minutes, so an older copy is made again.
pub(crate) fn final_once(app: &App, now: jiff::Timestamp) -> Result<BackupInfo> {
    const COLLECT_SECS: i64 = 14 * 60;
    let mut saved = app.fence.final_backup.lock().unwrap_or_else(|e| e.into_inner());
    let recent = |copy: &&BackupInfo| now.as_second() - copy.created_at < COLLECT_SECS;
    if let Some(copy) = saved.as_ref().filter(recent).filter(|_| app.fence.locked()) {
        let client = app.blobs.get().context("missing object store")?;
        let there = || -> Result<bool> {
            check_object_size(client, &copy.object, copy.bytes)?;
            Ok(find_marker(client, &copy.object)?.as_ref() == Some(copy))
        };
        match there() {
            Ok(true) => return Ok(copy.clone()),
            Err(error) if !seen_damaged(&error) => return Err(error),
            _ => {}
        }
    }
    *saved = None;
    let copy = final_verified(app)?;
    *saved = Some(copy.clone());
    Ok(copy)
}

/// Before the core is updated: the whole copy that its final backup goes on top of, checked as a final one is, and
/// what was written while it was made. People can go on writing. The caller holds `scheduler::scheduled_backups`, so
/// that no other whole copy moves the chain meanwhile. None: this core sends no changes, or it is fenced already.
pub(crate) fn prepare_final(app: &App, now: Instant) -> Result<Option<BackupInfo>> {
    let Some(config) = app.backups.get().filter(|config| config.changes.is_some() && !app.read_only()) else {
        return Ok(None);
    };
    app.changes().whole_begins(app)?;
    let made = checked_copy(app);
    app.changes().whole_ends(app, made.as_ref().ok().map(|(whole, _)| whole))?;
    let (whole, files) = made?;
    app.changes().prepared(whole.clone(), files, now);
    // Sent now rather than behind the fence. What fails here is sent there.
    if let Err(error) = app.changes().send(app, config) {
        tracing::warn!("[backup] the changes since the copy for an update were not sent yet: {error:#}");
    }
    Ok(Some(whole))
}

/// The final backup before the core is updated: what `prepare_final` made and the last changes, or a whole copy
/// (`final_once`) if those cannot stand for the database. The caller holds the transition lock.
pub(crate) fn final_after_prepared(app: &App, now: jiff::Timestamp) -> Result<FirstBackup> {
    ensure!(app.read_only(), "the core must be fenced before the final backup");
    let config = app.backups.get().context("the final backup needs hosted backups enabled")?;
    match app.changes().finish(app, config) {
        Ok(Some(done)) => return Ok(FirstBackup { reference: done.reference, created_at: done.created_at }),
        Ok(None) => tracing::info!("[backup] the final backup is a whole copy: none was prepared, or not all is known"),
        Err(error) => tracing::warn!("[backup] the final backup is a whole copy, as the changes failed: {error:#}"),
    }
    let whole = final_once(app, now)?;
    Ok(FirstBackup { reference: whole.object, created_at: whole.created_at })
}

/// Take a fresh, verified copy while the caller holds the workspace fence.
pub(crate) fn final_verified(app: &App) -> Result<BackupInfo> {
    ensure!(app.read_only(), "the core must be fenced before the final backup");
    Ok(checked_copy(app)?.0)
}

/// A whole copy that a receipt can rest on, and the stored files it was checked with.
fn checked_copy(app: &App) -> Result<(BackupInfo, snapshot::AttachmentChecks)> {
    let client = app.blobs.get().context("backups need an object store (KRNL_BLOB_BACKEND=s3)")?;
    let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
    let config = app.backups.get().context("the final backup needs hosted backups enabled")?;
    let _serial = app.backup_gc.run.lock().unwrap_or_else(|e| e.into_inner());
    app.backup_gc.began(jiff::Timestamp::now().as_millisecond());
    let _running = RunningBackup(&app.backup_gc);
    // An adopted machine may have failed its opening check. A size check
    // alone cannot certify a final backup for the owner's retained export.
    app.store.read(|r| {
        let conn = r.conn();
        if conn.query_row("SELECT EXISTS(SELECT 1 FROM meta WHERE key = ?1)", [provisioning::SEED], |row| row.get(0))? {
            verify_import_files(conn, client, true)?;
        }
        Ok(())
    })?;
    // A fence already holds the SQLite writer lock. Taking another write transaction would block.
    let now = if app.read_only() { jiff::Timestamp::now() } else { snapshot_time(app)? };
    write_verified_copy(app.store.path(), &key, client, config, now, new_object(client, now)?, true)
}

fn write_verified_copy(
    db: &Path,
    key: &[u8; 32],
    client: &S3Client,
    config: &BackupConfig,
    now: jiff::Timestamp,
    object: String,
    check_key: bool,
) -> Result<(BackupInfo, snapshot::AttachmentChecks)> {
    let (info, files) = write_backup(db, key, client, config, now, object, check_key)?;
    with_retry("reading the verified backup marker", config.attempts, config.backoff, || {
        ensure!(read_marker(client, &info.object)? == info, "the verified backup marker differs");
        Ok(())
    })?;
    Ok((info, files))
}

fn record_first_backup(
    app: &App,
    name: &str,
    object: &str,
    scope: &ReceiptScope,
    verification: Option<&BackupInfo>,
) -> Result<()> {
    let receipt = serde_json::to_string(&Receipt {
        scope: scope.clone(),
        reference: object.to_owned(),
        verification: verification.cloned(),
    })?;
    let _permit = app.shutdown.write_permit().context("the core is stopping")?;
    ensure!(!app.read_only(), "the core is fenced");
    app.store.write(|w| {
        w.conn().execute("INSERT OR REPLACE INTO meta VALUES (?1, ?2)", (name, receipt))?;
        if name == FIRST_VERIFIED {
            w.conn().execute("DELETE FROM meta WHERE key = ?1", [FIRST_PENDING])?;
        }
        Ok(())
    })
}

/// A portable snapshot leaves its hosted backup receipts behind.
pub(crate) fn clear_first_backup_receipts(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM meta WHERE key IN (?1, ?2)", [FIRST_PENDING, FIRST_VERIFIED])?;
    Ok(())
}

/// The time a backup is named for, read under the store's writer lock, before its read transaction begins.
/// A write that removed a file's last row (storage.rs `delete_if_unshared`) reads its own time inside its
/// transaction, so it either committed before this (its delete is in the copy) or reads a time no
/// earlier than this one: a delete the copy misses is never taken for one older than the backup.
/// Behind a fence the lock is the fence's own, and asking for it again would only time out.
fn snapshot_time(app: &App) -> Result<jiff::Timestamp> {
    let Some(_permit) = app.shutdown.try_write_permit() else { bail!("the core is stopping: no backup now") };
    if let Some(now) = app.fence.time_between_writes() {
        return Ok(now);
    }
    app.store.write(|_| Ok(jiff::Timestamp::now()))
}

/// One backup of the database at `db` (opened with `key`) to `client`'s bucket, then the pruning.
pub fn backup_to(db: &Path, key: &[u8; 32], client: &S3Client, config: &BackupConfig) -> Result<BackupInfo> {
    backup_at(db, key, client, config, jiff::Timestamp::now())
}

/// `backup_to`, named for `now`, a time taken before the copy begins (`snapshot_time`).
pub(crate) fn backup_at(
    db: &Path,
    key: &[u8; 32],
    client: &S3Client,
    config: &BackupConfig,
    now: jiff::Timestamp,
) -> Result<BackupInfo> {
    let object = new_object(client, now)?;
    let (mut info, _) = write_backup(db, key, client, config, now, object, false)?;
    // The backup is written and marked: a prune that fails does not undo that. Failing here made the
    // scheduler take it for a failed backup, so a bucket that refuses deletes got a full copy every tick.
    info.pruned = match prune(client, config.retain) {
        Ok(pruned) => pruned,
        Err(e) => {
            tracing::warn!("[backup] {} is verified, but older backups were not pruned: {e:#}", info.object);
            0
        }
    };
    Ok(info)
}

fn new_object(client: &S3Client, now: jiff::Timestamp) -> Result<String> {
    let mut nonce = [0u8; 8];
    rand::RngCore::try_fill_bytes(&mut rand::rngs::OsRng, &mut nonce)
        .map_err(|e| anyhow::anyhow!("generating backup name: {e}"))?;
    Ok(format!(
        "{}{}{:03}Z-{}{V2_SUFFIX}",
        backups_prefix(client),
        now.strftime("%Y%m%dT%H%M%S"),
        now.subsec_millisecond(),
        hex::encode(nonce)
    ))
}

fn write_backup(
    db: &Path,
    key: &[u8; 32],
    client: &S3Client,
    config: &BackupConfig,
    now: jiff::Timestamp,
    object: String,
    check_key: bool,
) -> Result<(BackupInfo, snapshot::AttachmentChecks)> {
    // The offloader takes the timestamp before this read transaction begins.
    #[cfg(test)]
    tests::BEFORE_COPY.with(|hook| {
        if let Some(hook) = hook.borrow_mut().take() {
            hook();
        }
    });
    let (db, copy_guard) = snapshot::lock_copy_source(db)?;
    let db = db.as_path();
    let spool = PrivateFile::new(db, "backup")?;
    let mut file = std::fs::OpenOptions::new().write(true).open(&spool.0)?;
    let source = pages::Source::open(db, key)?;
    let attachments = source.attachments(client)?;
    let database_bytes = source.bytes;
    let user_version = source.user_version;
    let mut writer = format::Writer::new(&mut file, key, &client.config.bucket, &object, database_bytes)?;
    source.stream(|chunk| writer.chunk(chunk))?;
    let (bytes, sha256) = writer.finish()?;
    drop(file);
    drop(copy_guard);
    if check_key {
        // The hash check after upload proves the bucket has this same authenticated copy.
        format::read(&mut File::open(&spool.0)?, key, &client.config.bucket, &object, database_bytes, |_| Ok(()))?;
    }
    // Streaming consumed the pinned reader. The running backup still protects the captured objects
    // from the offloader while the bucket is checked.
    check_each(&attachments, |object, size| {
        with_retry("checking a backup attachment", config.attempts, config.backoff, || {
            snapshot::check_attachment(client, object, size)
        })
    })?;
    with_retry("uploading the backup", config.attempts, config.backoff, || {
        upload_file(client, &object, &spool.0, bytes, &sha256)
    })?;
    with_retry("checking the uploaded backup", config.attempts, config.backoff, || {
        check_object_size(client, &object, bytes)?;
        read_object(client, &object, bytes, &sha256, &mut std::io::sink())
    })?;
    let info = BackupInfo {
        object,
        format: 2,
        bytes,
        sha256,
        database_bytes: Some(database_bytes),
        user_version,
        created_at: now.as_second(),
        recovery_checks: RECOVERY_CHECKS,
        pruned: 0,
        changes: None,
    };
    let marker = serde_json::to_vec(&info)?;
    with_retry("marking the backup verified", config.attempts, config.backoff, || {
        client.put(&format!("{}{MARKER}", info.object), Bytes::from(marker.clone()))
    })?;
    crate::give_back_memory();
    Ok((info, attachments))
}

/// The verified backups in the bucket, newest first.
pub fn verified(client: &S3Client) -> Result<Vec<String>> {
    let directory = backups_prefix(client);
    Ok(marked(&directory, &client.list(&directory)?))
}

fn marked(directory: &str, listed: &[crate::storage_s3::Listed]) -> Vec<String> {
    let mut marked: Vec<String> = listed
        .iter()
        .filter_map(|l| l.key.strip_suffix(MARKER))
        .filter(|key| backup_object_time(directory, key).is_some())
        .map(str::to_owned)
        .collect();
    let present: std::collections::HashSet<&str> = listed.iter().map(|l| l.key.as_str()).collect();
    marked.retain(|object| present.contains(object.as_str()));
    marked.sort();
    marked.reverse();
    marked
}

/// Keep at least `retain` checked recovery points before deleting older backups or uploads.
/// Returns how many marked backups were deleted.
pub fn prune(client: &S3Client, retain: usize) -> Result<usize> {
    ensure!(retain > 0, "keep at least one verified backup");
    let directory = backups_prefix(client);
    let listed = client.list(&directory)?;
    let marked = marked(&directory, &listed);
    // With fewer than that, there is nothing to delete.
    if marked.iter().filter(|object| object.ends_with(V2_SUFFIX)).count() < retain {
        return Ok(0);
    }
    let sizes: std::collections::HashMap<_, _> = listed.iter().map(|item| (item.key.as_str(), item.size)).collect();
    let mut checked = 0;
    let mut cutoff = None;
    for object in marked.iter().filter(|object| object.ends_with(V2_SUFFIX)) {
        // A damaged marker is not a recovery point, and it must not stop every later prune (the
        // backup that just finished would then fail each time). An error that says nothing about
        // the marker (the store did not answer) still stops pruning, as nothing is known yet.
        let size = sizes.get(format!("{object}{MARKER}").as_str()).context("the listing lost a marker")?;
        let info = match read_marker_of(client, object, *size) {
            Ok(info) => info,
            Err(e) if e.is::<BackupMismatch>() => {
                tracing::warn!("[backup] {object} is not counted as a recovery point: {e:#}");
                continue;
            }
            Err(e) => return Err(e),
        };
        if info.format == 2
            && info.recovery_checks == RECOVERY_CHECKS
            && sizes.get(object.as_str()) == Some(&info.bytes)
        {
            checked += 1;
            if checked == retain {
                cutoff = Some(object.as_str());
                break;
            }
        }
    }
    let Some(cutoff) = cutoff else { return Ok(0) };
    let mut pruned = 0;
    for item in &listed {
        let object = item.key.strip_suffix(MARKER).unwrap_or(&item.key);
        if object >= cutoff || backup_object_time(&directory, object).is_none() {
            continue;
        }
        client.delete(&item.key)?;
        if !item.key.ends_with(MARKER) && marked.binary_search_by(|key| object.cmp(key)).is_ok() {
            pruned += 1;
        }
    }
    Ok(pruned)
}

/// How a restore runs.
#[derive(Clone, Debug)]
pub struct RestoreOptions {
    /// Replace a database with data, keeping it beside it.
    pub force: bool,
    /// The backup to restore (its object key, `--backup-key`); the newest that passes every check when
    /// None. The key of some changes stands for the whole copy under them and every change up to them.
    pub backup: Option<String>,
    /// Put what changed after the backup on top of it (changes.rs). Without it the database comes back as it was
    /// when that backup was made.
    pub changes: bool,
    /// The largest backup taken (`--max-import-bytes`).
    pub max_bytes: u64,
}

impl Default for RestoreOptions {
    fn default() -> Self {
        RestoreOptions { force: false, backup: None, changes: false, max_bytes: snapshot::DEFAULT_MAX_IMPORT_BYTES }
    }
}

/// Read a verified backup's receipt and check the stored size without downloading the database. For the last changes
/// before an update that is the receipt beside them, and the whole copy under them is checked as well.
pub fn verified_info(client: &S3Client, chosen: Option<&str>) -> Result<BackupInfo> {
    let under = chosen.and_then(|object| changes::whole_under(client, object));
    let whole = under.as_deref().or(chosen);
    let object = verified(client)?
        .into_iter()
        .find(|name| whole.is_none_or(|key| key == name))
        .context("no matching verified backup in this workspace")?;
    let mut info = read_marker(client, &object)?;
    ensure!(info.bytes > 0 && info.created_at > 0, "invalid backup receipt");
    check_object_size(client, &object, info.bytes)?;
    if let (Some(_), Some(changes)) = (under, chosen) {
        let receipt = changes::receipt(client, changes)?;
        info.changes = Some(changes::Applied { count: receipt.number, until_ms: receipt.created_at * 1000 });
        info.created_at = receipt.created_at;
        info.object = receipt.object;
    }
    Ok(info)
}

/// The marker of the verified backup `object`.
fn read_marker(client: &S3Client, object: &str) -> Result<BackupInfo> {
    find_marker(client, object)?.context("the backup's marker went away")
}

/// An observed mismatch, distinct from an error that prevented verification.
#[derive(Debug)]
pub(crate) struct BackupMismatch(String);

impl std::fmt::Display for BackupMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for BackupMismatch {}

fn find_marker(client: &S3Client, object: &str) -> Result<Option<BackupInfo>> {
    let marker_key = format!("{object}{MARKER}");
    client.head(&marker_key)?.map(|size| read_marker_of(client, object, size)).transpose()
}

/// Read a marker that the store says is `size` bytes long.
fn read_marker_of(client: &S3Client, object: &str, size: u64) -> Result<BackupInfo> {
    ensure!((2..=64 * 1024).contains(&size), BackupMismatch("the backup's marker is not a marker".into()));
    let marker = client.get_range_of(&format!("{object}{MARKER}"), 0, size - 1, Some(size))?;
    let info: BackupInfo =
        serde_json::from_slice(&marker).context(BackupMismatch("the backup's marker is not valid".into()))?;
    ensure!(info.object == object, BackupMismatch("the backup's marker names another backup".into()));
    ensure!(
        matches!((info.format, info.database_bytes), (1, None) | (2, Some(1..))),
        BackupMismatch("the backup's marker has an invalid format or database size".into())
    );
    ensure!(
        info.sha256.len() == 64 && info.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
        BackupMismatch("the backup's marker holds no SHA-256".into())
    );
    Ok(info)
}

/// Download the encoded backup object to a private file. Check its size and hash against the marker.
/// Use `restore` to authenticate a v2 object or open either format as a workspace.
pub fn download(client: &S3Client, object: &str, into: &Path, max_bytes: u64) -> Result<BackupInfo> {
    download_reserving(client, object, into, max_bytes, 0)
}

/// The free bytes beside `dir` (snapshot.rs `available_bytes`), or a test's own figure.
fn free_bytes(dir: &Path) -> Option<u64> {
    #[cfg(test)]
    if let Some(free) = tests::FREE_BYTES.with(|f| f.get()) {
        return Some(tests::OCCUPIED.with_borrow(|paths| {
            paths.iter().fold(free, |n, path| n.saturating_sub(path.metadata().map_or(0, |m| m.len())))
        }));
    }
    snapshot::available_bytes(dir)
}

/// Space for staging, preparation (a WAL) and install of a database of `backup` bytes, and
/// `replaced`, the database
/// (and its WAL) a forced restore keeps beside it, which takes its own room again when the rollback
/// copy cannot be a second name for it (snapshot.rs `install` copies it then).
pub(crate) fn restore_need(backup: u64, replaced: u64) -> u64 {
    backup.saturating_mul(2).saturating_add(64 * 1024 * 1024).saturating_add(replaced)
}

/// `restore_need` for a compacted copy of an open database, once `files` bytes have moved to the bucket.
pub(crate) fn compact_restore_need(conn: &Connection, files: u64) -> Result<u64> {
    Ok(restore_need(pages::used_bytes(conn)?.saturating_sub(files), 0))
}

/// `download`, with `reserve` more bytes kept free beside `into` (`restore_need`).
fn download_reserving(
    client: &S3Client,
    object: &str,
    into: &Path,
    max_bytes: u64,
    reserve: u64,
) -> Result<BackupInfo> {
    download_marked(client, read_marker(client, object)?, into, max_bytes, reserve)
}

fn download_marked(
    client: &S3Client,
    info: BackupInfo,
    into: &Path,
    max_bytes: u64,
    reserve: u64,
) -> Result<BackupInfo> {
    let database_bytes = info.database_bytes.unwrap_or(info.bytes);
    let largest = info.bytes.max(database_bytes);
    ensure!(
        largest <= max_bytes,
        "the backup needs {largest} bytes, more than the {max_bytes} a restore takes (--max-import-bytes)"
    );
    check_object_size(client, &info.object, info.bytes)?;
    let dir = into.parent().filter(|d| !d.as_os_str().is_empty()).map_or_else(|| PathBuf::from("."), Path::to_owned);
    if let Some(free) = free_bytes(&dir) {
        let spool = if info.format == 2 { info.bytes } else { 0 };
        let need = restore_need(database_bytes, reserve).saturating_add(spool);
        ensure!(free >= need, "{} has {free} bytes free; this restore needs {need}", dir.display());
    }
    let mut out = std::fs::OpenOptions::new().write(true).truncate(true).open(into)?;
    read_object(client, &info.object, info.bytes, &info.sha256, &mut out)?;
    out.sync_all()?;
    Ok(info)
}

fn check_object_size(client: &S3Client, object: &str, bytes: u64) -> Result<()> {
    let Some(stored) = client.head(object)? else { bail!(BackupMismatch("the backup's database went away".into())) };
    ensure!(
        stored == bytes,
        BackupMismatch(format!("the bucket holds {stored} bytes of the backup, not the {bytes} expected"))
    );
    Ok(())
}

/// Stream the exact bytes the restore path sees, without keeping a second copy on disk for the writer.
fn read_object(client: &S3Client, object: &str, bytes: u64, sha256: &str, out: &mut (impl Write + Send)) -> Result<()> {
    let mut hash = Sha256::new();
    let mut written = 0u64;
    let mut offset = 0u64;
    while offset < bytes {
        let end = offset.saturating_add(TRANSFER_BYTES).min(bytes) - 1;
        let timeout = storage_s3::backup_range_timeout(offset, bytes);
        let received = storage_s3::blocking_with_timeout(timeout, || async {
            let (mut body, expected) = client.stream_backup_range(object, offset, end, bytes).await?;
            while let Some(frame) = body.frame().await {
                if let Ok(part) = frame?.into_data() {
                    written = written.saturating_add(part.len() as u64);
                    ensure!(written <= bytes, BackupMismatch("the backup grew while it was downloaded".into()));
                    hash.update(&part);
                    out.write_all(&part)?;
                }
            }
            Ok(expected)
        })?;
        offset += received;
    }
    ensure!(written == bytes, BackupMismatch(format!("the downloaded backup is {written} bytes, not {bytes}")));
    ensure!(
        hex::encode(hash.finalize()) == sha256,
        BackupMismatch("the downloaded backup does not match its hash".into())
    );
    Ok(())
}

/// A database receipt does not attest to the current contents of the bucket.
/// Read each distinct attachment again while the original write fence is held.
pub(crate) fn verify_import_files(conn: &Connection, client: &S3Client, allow_local: bool) -> Result<()> {
    let mut checked = std::collections::HashSet::new();
    let mut pointer = conn.prepare("SELECT bucket, object, size, sha256 FROM blobObjects WHERE key = ?1")?;
    for file in snapshot::stored_files(conn)? {
        let key = file.key.context("missing imported file key")?;
        let remote: Option<(String, String, u64, String)> =
            pointer.query_row([&key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional()?;
        let Some((bucket, object, size, hash)) = remote else {
            // After first opening a customer upload may still be local.
            // The pinned backup reader verifies the chunks before upload.
            ensure!(allow_local && !file.legacy, "missing imported file pointer");
            continue;
        };
        ensure!(!file.legacy && bucket == client.config.bucket && size == file.size, "invalid file pointer");
        ensure!(file.sha256.is_none_or(|expected| hex::encode(expected) == hash), "file digest differs");
        if checked.insert(key) {
            client.check_key(&object)?;
            verify_attachment(client, &object, size, &hash)?;
        }
    }
    Ok(())
}

pub(crate) fn verify_attachment(client: &S3Client, object: &str, size: u64, hash: &str) -> Result<()> {
    check_object_size(client, object, size)?;
    read_object(client, object, size, hash, &mut std::io::sink())
}

/// Verify and stage a backup. A legacy download is already an encrypted SQLite database.
#[cfg(test)]
fn fetch_database(
    client: &S3Client,
    object: &str,
    db: &Path,
    key: &[u8; 32],
    max_bytes: u64,
    replaced: u64,
) -> Result<(BackupInfo, PrivateFile)> {
    fetch_marked_database(client, read_marker(client, object)?, db, key, max_bytes, replaced)
}

fn fetch_marked_database(
    client: &S3Client,
    info: BackupInfo,
    db: &Path,
    key: &[u8; 32],
    max_bytes: u64,
    replaced: u64,
) -> Result<(BackupInfo, PrivateFile)> {
    let (info, spool) = download_beside(client, info, db, max_bytes, replaced)?;
    stage_download(info, spool, db, key, key, client)
}

/// Download a backup's object into a private file beside `db`, checked against its marker.
fn download_beside(
    client: &S3Client,
    info: BackupInfo,
    db: &Path,
    max_bytes: u64,
    replaced: u64,
) -> Result<(BackupInfo, PrivateFile)> {
    let spool = PrivateFile::new(db, "backup-read")?;
    let info = download_marked(client, info, &spool.0, max_bytes, replaced)?;
    Ok((info, spool))
}

/// Authenticate a downloaded backup with `made_with`, its key, and stage it beside `db` as a database
/// encrypted with `key`.
fn stage_download(
    info: BackupInfo,
    spool: PrivateFile,
    db: &Path,
    made_with: &[u8; 32],
    key: &[u8; 32],
    client: &S3Client,
) -> Result<(BackupInfo, PrivateFile)> {
    let object = &info.object;
    let mut input = File::open(&spool.0)?;
    let mut magic = [0; format::MAGIC.len()];
    if info.bytes >= magic.len() as u64 {
        input.read_exact(&mut magic)?;
    }
    let v2 = &magic == format::MAGIC;
    ensure!(v2 == (info.format == 2) && v2 == object.ends_with(V2_SUFFIX), "the backup header and format disagree");
    if !v2 {
        if made_with != key {
            snapshot::rekey(&spool.0, made_with, key)?;
        }
        return Ok((info, spool));
    }
    let bytes = info.database_bytes.context("the backup marker has no database size")?;
    let bucket = &client.config.bucket;
    // Every frame is authenticated, in its place, before its pages are written. A backup that fails later,
    // at its footer say, takes this private file with it.
    let staged = PrivateFile::new(db, "restoring")?;
    pages::stage(&staged.0, key, |consume| format::read(&mut input, made_with, bucket, object, bytes, consume))?;
    Ok((info, staged))
}

#[cfg(test)]
pub(crate) fn download_database_for_test(client: &S3Client, object: &str, db: &Path, key: &[u8; 32]) -> Result<()> {
    let (_, staged) = fetch_database(client, object, db, key, u64::MAX, 0)?;
    std::fs::rename(&staged.0, db)?;
    Ok(())
}

/// `restore` with the newest backup that passes every check, and what changed after it.
pub fn restore_latest(client: &S3Client, db: &Path, key: &[u8; 32], force: bool) -> Result<BackupInfo> {
    restore(client, db, key, &RestoreOptions { force, changes: true, ..RestoreOptions::default() })
}

/// Put a verified backup in place of the database at `db` (no core may have it open), encrypted with
/// `key`: the one `options.backup` names, or the newest that passes every check (the module's
/// documentation). A database with data there is replaced only with `force`, and kept beside it.
pub fn restore(client: &S3Client, db: &Path, key: &[u8; 32], options: &RestoreOptions) -> Result<BackupInfo> {
    let (db, lock) = snapshot::lock_destination(db)?;
    restore_inner(client, lock, &db, key, key, options, false, None).map(|(info, _store)| info)
}

/// Restore for serving. The open store keeps the lock and backfills after the listener binds.
pub fn restore_locked(
    client: &S3Client,
    lock: krnl_store::DbLock,
    db: &Path,
    key: &[u8; 32],
    options: &RestoreOptions,
    hosted: bool,
    cloud_id: Option<Uuid>,
) -> Result<(BackupInfo, krnl_store::Store)> {
    restore_inner(client, lock, db, key, key, options, hosted, cloud_id)
}

/// `restore_locked` for a hosted backup another workspace made with its own key. The copy is encrypted
/// with `key` as it is written. Changing the key afterwards would write every page twice more.
pub(crate) fn restore_from_another(
    client: &S3Client,
    lock: krnl_store::DbLock,
    db: &Path,
    made_with: &[u8; 32],
    key: &[u8; 32],
    options: &RestoreOptions,
) -> Result<(BackupInfo, krnl_store::Store)> {
    restore_inner(client, lock, db, made_with, key, options, true, None)
}

/// A private namespace for a single locked destination. The marker gives
/// every spool a random owner prefix, retained across interrupted attempts.
struct RestoreScratch {
    marker: PathBuf,
}

impl RestoreScratch {
    fn take(lock: &krnl_store::DbLock) -> Result<Self> {
        let db = lock.path();
        let id = hex::encode(Sha256::digest(db.as_os_str().as_encoded_bytes()));
        let dir = snapshot::dir_of(db).join(format!(".krnl-restore-{id}"));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        match builder.create(&dir) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let meta = dir.symlink_metadata()?;
                ensure!(meta.is_dir(), "invalid restore directory");
                #[cfg(unix)]
                ensure!(
                    std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o077 == 0,
                    "restore directory is not private"
                );
            }
            Err(e) => return Err(e.into()),
        }
        let entries = std::fs::read_dir(&dir)?.collect::<std::io::Result<Vec<_>>>()?;
        if entries.is_empty() {
            let marker = snapshot::private_file(&dir.join("data"), "owner")?;
            snapshot::sync_dir(&dir)?;
            return Ok(Self { marker });
        }
        let owner = entries
            .iter()
            .find(|entry| entry.file_name().to_str().is_some_and(|name| Self::owned_name(name, ".data.owner-")))
            .context("restore directory has no ownership marker")?;
        ensure!(owner.file_type()?.is_file() && owner.metadata()?.len() == 0, "invalid restore marker");
        let marker = owner.path();
        let base = owner.file_name();
        let base = base.to_str().context("invalid restore marker name")?;
        let prefixes = [format!(".{base}.backup-read-"), format!(".{base}.restoring-")];
        let mut files = std::collections::BTreeSet::new();
        for entry in entries {
            if entry.path() == marker {
                continue;
            }
            let name = entry.file_name();
            let name = name.to_str().context("unexpected file in restore directory")?;
            let stem = ["-wal", "-shm", "-journal", ".krnl-lock"]
                .iter()
                .find_map(|suffix| name.strip_suffix(suffix))
                .unwrap_or(name);
            // A first restore can also die while comparing the staged
            // triggers with a new schema built beside that exact spool.
            let schema = stem
                .strip_prefix('.')
                .and_then(|s| s.rsplit_once(".schema-"))
                .is_some_and(|(parent, suffix)| Self::owned_name(parent, &prefixes[1]) && Self::owned_name(suffix, ""));
            ensure!(
                entry.file_type()?.is_file()
                    && (schema || prefixes.iter().any(|prefix| Self::owned_name(stem, prefix))),
                "unexpected file in restore directory"
            );
            krnl_store::require_single_database_link(&entry.path())?;
            files.insert(dir.join(stem));
        }
        // Refuse before unlinking anything if a candidate is in use.
        let guards = files.iter().map(|path| krnl_store::DbLock::take(path)).collect::<Result<Vec<_>>>()?;
        for path in &files {
            for suffix in ["", "-wal", "-shm", "-journal"] {
                snapshot::remove_if_there(&snapshot::sibling(path, suffix))?;
            }
        }
        for path in files {
            snapshot::remove_if_there(&snapshot::sibling(&path, ".krnl-lock"))?;
        }
        drop(guards);
        Ok(Self { marker })
    }

    fn owned_name(name: &str, prefix: &str) -> bool {
        name.strip_prefix(prefix).and_then(|n| n.strip_suffix(".tmp")).is_some_and(|nonce| {
            nonce.len() == 16 && nonce.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
    }
}

impl Drop for RestoreScratch {
    fn drop(&mut self) {
        let dir = snapshot::dir_of(&self.marker);
        if std::fs::read_dir(&dir).is_ok_and(|mut entries| entries.all(|e| e.is_ok_and(|e| e.path() == self.marker))) {
            let _ = std::fs::remove_file(&self.marker);
            let _ = std::fs::remove_dir(dir);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn restore_inner(
    client: &S3Client,
    lock: krnl_store::DbLock,
    db: &Path,
    made_with: &[u8; 32],
    key: &[u8; 32],
    options: &RestoreOptions,
    hosted: bool,
    cloud_id: Option<Uuid>,
) -> Result<(BackupInfo, krnl_store::Store)> {
    let resolved = lock.path().to_owned();
    ensure!(krnl_keys::real_path(db)? == resolved, "the database path does not match its lock");
    lock.check_interrupted()?;
    let db = resolved.as_path();
    let has_data = !krnl_keys::database_is_new(db)?;
    if has_data && !options.force {
        bail!("{} has data already: pass --force to replace it (it is kept beside it)", db.display());
    }
    let scratch = RestoreScratch::take(&lock)?;
    // A forced restore keeps the database it replaces (and its WAL, folded in first) beside it.
    let replaced = if has_data {
        let size = |p: &Path| p.metadata().map_or(0, |m| m.len());
        let mut wal = db.as_os_str().to_owned();
        wal.push("-wal");
        size(db).saturating_add(size(Path::new(&wal)))
    } else {
        0
    };
    let marked = verified(client)?;
    // A state named by the last changes in it comes back with exactly those, or not at all.
    let named = options.backup.as_deref().and_then(|object| Some((changes::whole_under(client, object)?, object)));
    let last = named.as_ref().map(|(_, last)| *last);
    let candidates: Vec<String> = match named.as_ref().map(|(whole, _)| whole).or(options.backup.as_ref()) {
        Some(chosen) => {
            ensure!(
                marked.iter().any(|m| m == chosen),
                "{chosen:?} is not a verified backup in this core's bucket and prefix (krnl-serve backup list)"
            );
            vec![chosen.clone()]
        }
        None => marked,
    };
    ensure!(!candidates.is_empty(), "there is no verified backup in the bucket");
    // A missing local capability says nothing about which backup is healthy.
    if candidates.iter().any(|object| object.ends_with(V2_SUFFIX)) {
        check_dbpage()?;
    }
    let mut refused = Vec::new();
    // Each backup is tried with what changed after it, and then by itself should that not pass.
    let mut tries: std::collections::VecDeque<_> =
        candidates.iter().map(|object| (object, options.changes || last.is_some())).collect();
    while let Some((object, with_changes)) = tries.pop_front() {
        let downloaded = read_marker(client, object).and_then(|info| {
            let since = if with_changes {
                changes::fetch(client, &info, &scratch.marker, made_with, last)?
            } else {
                Vec::new()
            };
            let (info, spool) = download_beside(client, info, &scratch.marker, options.max_bytes, replaced)?;
            Ok((info, spool, since))
        });
        let has_changes = matches!(&downloaded, Ok((.., since)) if !since.is_empty());
        let restored = match downloaded {
            Ok((info, spool, since)) => (|| {
                let (mut info, staged) = stage_download(info, spool, &scratch.marker, made_with, key, client)?;
                info.changes = changes::apply(&staged.0, key, made_with, &client.config.bucket, &since)?;
                drop(since);
                snapshot::prepare_backup(&staged.0, key, client, hosted)?;
                Ok::<_, anyhow::Error>((info, staged))
            })(),
            // Seen to be damaged or gone: an older backup is tried.
            Err(e) if seen_damaged(&e) => Err(e),
            // The store did not answer, or there is no room or the backup is over the limit. That says
            // nothing about this backup, and an older one would quietly bring back older data (and
            // later prunes would delete the newer ones), so the restore stops and can be run again.
            Err(e) => {
                return Err(e.context(format!(
                    "{object} could not be fetched, so no older backup was tried and nothing was restored"
                )))
            }
        };
        // The same holds for a stored file's check that the store did not answer.
        let restored = match restored {
            Err(e) if e.is::<snapshot::StoreUnanswered>() => {
                let why = format!("{object}'s stored files could not be checked");
                return Err(e.context(format!("{why}, so no older backup was tried and nothing was restored")));
            }
            other => other,
        };
        // Identity drift and installation errors stop the restore.
        let outcome = match restored {
            Ok((info, staged)) => {
                if hosted {
                    let conn = snapshot::open_keyed(&staged.0, key, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                    provisioning::check_workspace(&conn, cloud_id)?;
                    provisioning::guard_import(&conn, db)?;
                }
                Ok((info, snapshot::install(db, &staged.0, key, has_data)?))
            }
            Err(e) => Err(e),
        };
        match outcome {
            Ok((info, installed)) => {
                let store = match installed.open(lock, key, hosted) {
                    Ok(store) => store,
                    Err((lock, e)) => {
                        installed.roll_back();
                        drop(lock);
                        return Err(e.context(
                            "the restored database does not open as a workspace; the restore was rolled back",
                        ));
                    }
                };
                installed.commit()?;
                if !refused.is_empty() {
                    tracing::warn!(
                        "[backup] restored {}, passing over newer backups that failed their checks",
                        info.object
                    );
                }
                return Ok((info, store));
            }
            Err(e) if has_changes && last.is_none() => {
                tracing::warn!("[backup] {object} cannot be restored with what changed after it: {e:#}");
                tries.push_front((object, false));
            }
            Err(e) => {
                tracing::warn!("[backup] {object} cannot be restored: {e:#}");
                refused.push(format!("{object}: {e:#}"));
            }
        }
    }
    bail!("no backup could be restored:\n{}", refused.join("\n"))
}

/// One verified object without pruning. Used for a frozen source and for staging
/// a Cloud restore. Only a running core owns retention. Both are restored in full before anything relies
/// on them, so the copy is not also decoded here.
pub fn migration_backup(db: &Path, key: &[u8; 32], client: &S3Client) -> Result<BackupInfo> {
    let mut config = BackupConfig::new(Duration::from_secs(3600), 24)?;
    config.attempts = 1;
    let now = jiff::Timestamp::now();
    Ok(write_verified_copy(db, key, client, &config, now, new_object(client, now)?, false)?.0)
}

#[cfg(test)]
pub(crate) mod tests;
