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
//! this core's bucket and prefix. Without `--backup-key`, a backup that fails any check is passed over
//! for the next older one, so one damaged copy never blocks a restore.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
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
}

impl BackupConfig {
    pub fn new(interval: Duration, retain: usize) -> Result<BackupConfig> {
        ensure!(interval >= Duration::from_secs(60), "--backup-interval-secs must be at least 60");
        ensure!((1..=10_000).contains(&retain), "--backup-retain must be 1 to 10000");
        Ok(BackupConfig { interval, retain, attempts: 4, backoff: Duration::from_secs(2) })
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
const MAX_BACKUP_AGE: Duration = Duration::from_secs(24 * 60 * 60);

/// State for one scheduler run. SQLite versions are local to the connection, so the first tick
/// after a restart takes a fresh backup.
#[derive(Default)]
pub(crate) struct ScheduledBackups {
    reader: Option<Connection>,
    last_verified: Option<(i64, Instant)>,
}

impl ScheduledBackups {
    pub(crate) fn tick(&mut self, app: &App, config: &BackupConfig, now: Instant) -> Result<Option<BackupInfo>> {
        let reader = if let Some(reader) = &self.reader {
            reader
        } else {
            let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
            let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            self.reader.insert(snapshot::open_keyed(app.store.path(), &key, flags)?)
        };
        // SQLite observes commits from every other connection, including writes to the WAL. The
        // statement ends its read transaction before the copy, so it cannot hold up checkpoints.
        let version = reader.query_row("pragma main.data_version", [], |row| row.get(0))?;
        if self.last_verified.is_some_and(|(last, at)| last == version && now.duration_since(at) < MAX_BACKUP_AGE) {
            return Ok(None);
        }
        // The copy starts after this sample. A write during the backup can trigger another copy,
        // but even a write that the copy missed will be seen on the next tick.
        let made = backup_once(app, config)?;
        self.last_verified = Some((version, now));
        Ok(Some(made))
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
            write_verified_copy(app.store.path(), &key, client, config, now, object)?
        }
    };
    record_first_backup(app, FIRST_VERIFIED, &done.object, &scope, Some(&done))?;
    Ok(FirstBackup { reference: done.object, created_at: done.created_at })
}

/// The caller holds the fence transition lock. A lost reply can outlive the
/// worker lease. Check the same bytes again until this fence ends or we restart.
pub(crate) fn imported_first_backup(app: &App) -> Result<FirstBackup> {
    let mut saved = app.fence.import_backup.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(copy) = saved.as_ref() {
        let client = app.blobs.get().context("missing object store")?;
        let key = app.maintenance_key().context("missing database key")?;
        if let Some(info) = revalidate_first_backup(app, client, &key, &copy.object, Some(copy))? {
            return Ok(FirstBackup { reference: info.object, created_at: info.created_at });
        }
    }
    let copy = final_verified(app)?;
    let receipt = FirstBackup { reference: copy.object.clone(), created_at: copy.created_at };
    *saved = Some(copy);
    Ok(receipt)
}

/// Take a fresh, verified copy while the caller holds the workspace fence.
pub(crate) fn final_verified(app: &App) -> Result<BackupInfo> {
    ensure!(app.read_only(), "the core must be fenced before the final backup");
    let client = app.blobs.get().context("backups need an object store (KRNL_BLOB_BACKEND=s3)")?;
    let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
    let config = app.backups.get().context("the final backup needs hosted backups enabled")?;
    let _serial = app.backup_gc.run.lock().unwrap_or_else(|e| e.into_inner());
    app.backup_gc.began(jiff::Timestamp::now().as_millisecond());
    let _running = RunningBackup(&app.backup_gc);
    // The fence already holds the SQLite writer lock. Taking another write transaction would block.
    let now = jiff::Timestamp::now();
    write_verified_copy(app.store.path(), &key, client, config, now, new_object(client, now)?)
}

fn write_verified_copy(
    db: &Path,
    key: &[u8; 32],
    client: &S3Client,
    config: &BackupConfig,
    now: jiff::Timestamp,
    object: String,
) -> Result<BackupInfo> {
    let info = write_backup(db, key, client, config, now, object, true)?;
    with_retry("reading the verified backup marker", config.attempts, config.backoff, || {
        ensure!(read_marker(client, &info.object)? == info, "the verified backup marker differs");
        Ok(())
    })?;
    Ok(info)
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
fn snapshot_time(app: &App) -> Result<jiff::Timestamp> {
    let Some(_permit) = app.shutdown.try_write_permit() else { bail!("the core is stopping: no backup now") };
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
    let mut info = write_backup(db, key, client, config, now, object, false)?;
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
) -> Result<BackupInfo> {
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
    for (object, size) in attachments {
        with_retry("checking a backup attachment", config.attempts, config.backoff, || {
            snapshot::check_attachment(client, &object, size)
        })?;
    }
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
    };
    let marker = serde_json::to_vec(&info)?;
    with_retry("marking the backup verified", config.attempts, config.backoff, || {
        client.put(&format!("{}{MARKER}", info.object), Bytes::from(marker.clone()))
    })?;
    Ok(info)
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
    let sizes: std::collections::HashMap<_, _> = listed.iter().map(|item| (item.key.as_str(), item.size)).collect();
    let mut checked = 0;
    let mut cutoff = None;
    for object in marked.iter().filter(|object| object.ends_with(V2_SUFFIX)) {
        // A damaged marker is not a recovery point, and it must not stop every later prune (the
        // backup that just finished would then fail each time). An error that says nothing about
        // the marker (the store did not answer) still stops pruning, as nothing is known yet.
        let info = match read_marker(client, object) {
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
    /// None.
    pub backup: Option<String>,
    /// The largest backup taken (`--max-import-bytes`).
    pub max_bytes: u64,
}

impl Default for RestoreOptions {
    fn default() -> Self {
        RestoreOptions { force: false, backup: None, max_bytes: snapshot::DEFAULT_MAX_IMPORT_BYTES }
    }
}

/// The marker of the verified backup `object`.
fn read_marker(client: &S3Client, object: &str) -> Result<BackupInfo> {
    find_marker(client, object)?.context("the backup's marker went away")
}

/// An observed mismatch, distinct from an error that prevented verification.
#[derive(Debug)]
struct BackupMismatch(String);

impl std::fmt::Display for BackupMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for BackupMismatch {}

fn find_marker(client: &S3Client, object: &str) -> Result<Option<BackupInfo>> {
    let marker_key = format!("{object}{MARKER}");
    let Some(size) = client.head(&marker_key)? else { return Ok(None) };
    ensure!((2..=64 * 1024).contains(&size), BackupMismatch("the backup's marker is not a marker".into()));
    let marker = client.get_range_of(&marker_key, 0, size - 1, Some(size))?;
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
    Ok(Some(info))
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
        return Some(free);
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

/// Download the newest verified backup object, checking its size and hash against its marker.
pub fn download_latest(client: &S3Client, into: &Path) -> Result<BackupInfo> {
    let newest = verified(client)?.into_iter().next().context("there is no verified backup in the bucket")?;
    download(client, &newest, into, snapshot::DEFAULT_MAX_IMPORT_BYTES)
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
    stage_download(info, spool, db, key, client)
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

/// Authenticate a downloaded backup and stage it as a database beside `db`.
fn stage_download(
    info: BackupInfo,
    spool: PrivateFile,
    db: &Path,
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
        return Ok((info, spool));
    }
    let bytes = info.database_bytes.context("the backup marker has no database size")?;
    let bucket = &client.config.bucket;
    format::read(&mut input, key, bucket, object, bytes, |_| Ok(()))?;
    let staged = PrivateFile::new(db, "restoring")?;
    pages::stage(&staged.0, key, |consume| format::read(&mut input, key, bucket, object, bytes, consume))?;
    Ok((info, staged))
}

#[cfg(test)]
pub(crate) fn download_database_for_test(client: &S3Client, object: &str, db: &Path, key: &[u8; 32]) -> Result<()> {
    let (_, staged) = fetch_database(client, object, db, key, u64::MAX, 0)?;
    std::fs::rename(&staged.0, db)?;
    Ok(())
}

/// `restore` with the newest backup that passes every check.
pub fn restore_latest(client: &S3Client, db: &Path, key: &[u8; 32], force: bool) -> Result<BackupInfo> {
    restore(client, db, key, &RestoreOptions { force, ..RestoreOptions::default() })
}

/// Put a verified backup in place of the database at `db` (no core may have it open), encrypted with
/// `key`: the one `options.backup` names, or the newest that passes every check (the module's
/// documentation). A database with data there is replaced only with `force`, and kept beside it.
pub fn restore(client: &S3Client, db: &Path, key: &[u8; 32], options: &RestoreOptions) -> Result<BackupInfo> {
    let (db, lock) = snapshot::lock_destination(db)?;
    restore_inner(client, lock, &db, key, options, false, None).map(|(info, _store)| info)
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
    restore_inner(client, lock, db, key, options, hosted, cloud_id)
}

fn restore_inner(
    client: &S3Client,
    lock: krnl_store::DbLock,
    db: &Path,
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
    let candidates: Vec<String> = match &options.backup {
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
    for object in &candidates {
        let downloaded =
            read_marker(client, object).and_then(|info| download_beside(client, info, db, options.max_bytes, replaced));
        let restored = match downloaded {
            Ok((info, spool)) => (|| {
                let (info, staged) = stage_download(info, spool, db, key, client)?;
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
            Err(e) => {
                tracing::warn!("[backup] {object} cannot be restored: {e:#}");
                refused.push(format!("{object}: {e:#}"));
            }
        }
    }
    bail!("no backup could be restored:\n{}", refused.join("\n"))
}

/// One verified object without pruning. Used for a frozen source and for staging
/// a Cloud restore. Only a running core owns retention.
pub fn migration_backup(db: &Path, key: &[u8; 32], client: &S3Client) -> Result<BackupInfo> {
    let mut config = BackupConfig::new(Duration::from_secs(3600), 24)?;
    config.attempts = 1;
    let now = jiff::Timestamp::now();
    write_verified_copy(db, key, client, &config, now, new_object(client, now)?)
}

#[cfg(test)]
pub(crate) mod tests;
