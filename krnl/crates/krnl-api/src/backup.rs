//! Encrypted backups of a hosted core's database to its object store (krnl-serve `--backup-interval-secs`,
//! `--backup-retain`), run by the scheduler (`scheduler::start_backups`).
//!
//! Each backup is SQLite's `VACUUM INTO` copy of the database, made in a new private file beside it,
//! encrypted with the database's key, and checked (it opens with the key, passes `integrity_check`, and
//! does not open without one) before it leaves the machine. It goes up as
//! `{prefix}/backups/{UTC time to the millisecond}-{random}.krnl-db`; the upload is checked by its size in the bucket, and
//! only then is its marker, `{name}.ok` (its size and SHA-256), written: a backup with no marker is not a
//! backup, and is never restored or counted. Each step is tried a few times with a growing wait. After
//! each backup the newest `retain` marked backups are kept and every older one, and every unmarked one
//! older than them, is deleted.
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
//! space and the limit it may take before a byte is written (`max_bytes`), its hash, its integrity and
//! that every object its rows point at is in the bucket at the size recorded, and installs it in place of
//! a database as a snapshot import does (snapshot.rs `install`), its object pointers checked to lie in
//! this core's bucket and prefix. Without `--backup-key`, a backup that fails any check is passed over
//! for the next older one, so one damaged copy never blocks a restore.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use bytes::Bytes;
use krnl_store::rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::snapshot;
use crate::storage_s3::S3Client;
use crate::App;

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
    pub bytes: u64,
    pub sha256: String,
    pub user_version: i64,
    pub created_at: i64,
    /// Older backups this one's pruning deleted.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub pruned: usize,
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

/// When a backup object was made, from its name: `{prefix}/backups/{YYYYMMDDTHHMMSSmmm}Z-{nonce}.krnl-db`.
pub fn created_ms(client: &S3Client, object: &str) -> Result<i64> {
    let name = object.strip_prefix(&backups_prefix(client)).context("a backup outside the backups prefix")?;
    let stamp =
        name.split_once('Z').map(|(s, _)| s).filter(|s| s.len() == 18).context("a backup's name has no time")?;
    let (seconds, millis) = stamp.split_at(15);
    let at = jiff::civil::DateTime::strptime("%Y%m%dT%H%M%S", seconds)
        .with_context(|| format!("a backup's name has no time: {object}"))?
        .to_zoned(jiff::tz::TimeZone::UTC)?
        .timestamp();
    let millis: i64 = millis.parse().with_context(|| format!("a backup's name has no time: {object}"))?;
    Ok(at.as_millisecond() + millis)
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

fn upload_file(client: &S3Client, object: &str, path: &Path, size: u64) -> Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    if size <= client.config.multipart_threshold {
        let bytes = std::fs::read(path)?;
        ensure!(bytes.len() as u64 == size, "the backup changed while it was uploaded");
        return client.put(object, Bytes::from(bytes));
    }
    let mut file = std::fs::File::open(path)?;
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

/// One backup of `app`'s database to its object store, then the pruning. Blocks.
pub fn backup_once(app: &App, config: &BackupConfig) -> Result<BackupInfo> {
    let client = app.blobs.get().context("backups need an object store (KRNL_BLOB_BACKEND=s3)")?;
    let key = app.maintenance_key().context("backups need the database key (install_maintenance)")?;
    // Known to be running from before its time is taken: the offloader keeps every object given up
    // since (`BackupGc`).
    app.backup_gc.began(jiff::Timestamp::now().as_millisecond());
    let made = snapshot_time(app).and_then(|at| backup_at(app.store.path(), &key, client, config, at));
    app.backup_gc.ended();
    made
}

/// The time a backup is named for, read under the store's writer lock, before its `VACUUM INTO` begins.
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
    let staged = snapshot::private_file(db, "backup")?;
    let made = (|| {
        // The time in its name is taken before the copy: every row it holds was there by then, so an
        // object given up before this time may be in it and one given up after cannot be (storage.rs).
        #[cfg(test)]
        tests::BEFORE_VACUUM.with(|hook| {
            if let Some(hook) = hook.borrow_mut().take() {
                hook();
            }
        });
        snapshot::vacuum_into(db, key, &staged)?;
        let checked = snapshot::check(&staged, key)?;
        let mut nonce = [0u8; 4];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut nonce);
        // Milliseconds, so backups made close together still sort in the order they were made.
        let object = format!(
            "{}{}{:03}Z-{}.krnl-db",
            backups_prefix(client),
            now.strftime("%Y%m%dT%H%M%S"),
            now.subsec_millisecond(),
            hex::encode(nonce)
        );
        with_retry("uploading the backup", config.attempts, config.backoff, || {
            upload_file(client, &object, &staged, checked.bytes)
        })?;
        with_retry("checking the uploaded backup", config.attempts, config.backoff, || {
            let found = client.head(&object)?;
            ensure!(
                found == Some(checked.bytes),
                "the bucket holds {found:?} bytes of the backup, not {}",
                checked.bytes
            );
            Ok(())
        })?;
        let mut info = BackupInfo {
            object: object.clone(),
            bytes: checked.bytes,
            sha256: checked.sha256.clone(),
            user_version: checked.user_version,
            created_at: now.as_second(),
            pruned: 0,
        };
        let marker = serde_json::to_vec(&info)?;
        with_retry("marking the backup verified", config.attempts, config.backoff, || {
            client.put(&format!("{object}{MARKER}"), Bytes::from(marker.clone()))
        })?;
        info.pruned = prune(client, config.retain)?;
        Ok(info)
    })();
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut name = staged.as_os_str().to_owned();
        name.push(suffix);
        std::fs::remove_file(PathBuf::from(name)).ok();
    }
    made
}

/// The verified backups in the bucket, newest first.
pub fn verified(client: &S3Client) -> Result<Vec<String>> {
    let listed = client.list(&backups_prefix(client))?;
    let mut marked: Vec<String> = listed.iter().filter_map(|l| l.key.strip_suffix(MARKER)).map(str::to_owned).collect();
    let present: std::collections::HashSet<&str> = listed.iter().map(|l| l.key.as_str()).collect();
    marked.retain(|object| present.contains(object.as_str()));
    marked.sort();
    marked.reverse();
    Ok(marked)
}

/// Keep the newest `retain` verified backups; delete the older ones, and unmarked uploads older than the
/// oldest kept. Returns how many backups were deleted.
pub fn prune(client: &S3Client, retain: usize) -> Result<usize> {
    let listed = client.list(&backups_prefix(client))?;
    let kept = verified(client)?;
    let Some(oldest_kept) = kept.get(retain.saturating_sub(1)).or(kept.last()).cloned() else { return Ok(0) };
    let keep: std::collections::HashSet<&str> = kept.iter().take(retain).map(String::as_str).collect();
    let mut pruned = 0;
    for item in &listed {
        let object = item.key.strip_suffix(MARKER).unwrap_or(&item.key);
        if keep.contains(object) {
            continue;
        }
        let marked = kept.iter().any(|k| k == object);
        // An unmarked upload newer than the oldest kept may be one in progress elsewhere: left alone.
        if !marked && object > oldest_kept.as_str() {
            continue;
        }
        client.delete(&item.key)?;
        if marked && !item.key.ends_with(MARKER) {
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
    let marker_key = format!("{object}{MARKER}");
    let size = client.head(&marker_key)?.context("the backup's marker went away")?;
    ensure!((2..=64 * 1024).contains(&size), "the backup's marker is not a marker");
    let marker = client.get_range_of(&marker_key, 0, size - 1, Some(size))?;
    let info: BackupInfo = serde_json::from_slice(&marker).context("the backup's marker is not valid")?;
    ensure!(info.object == object, "the backup's marker names another backup");
    ensure!(
        info.sha256.len() == 64 && info.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
        "the backup's marker holds no SHA-256"
    );
    Ok(info)
}

/// Download the verified backup `object` to `into` (a new private file), checking, before a byte is
/// written, that its size is the one in the bucket and fits `max_bytes` and the free space beside `into`;
/// then, as it streams, that it never grows past its size; and at the end its hash.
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

/// What a restore needs free beside the database before it downloads a backup of `backup` bytes: the
/// download, room for its preparation (a WAL) and the install beside it, and `replaced`, the database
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
    let info = read_marker(client, object)?;
    ensure!(
        info.bytes <= max_bytes,
        "the backup is {} bytes, more than the {max_bytes} a restore takes (--max-import-bytes)",
        info.bytes
    );
    let stored = client.head(&info.object)?.context("the backup's database went away")?;
    ensure!(
        stored == info.bytes,
        "the bucket holds {stored} bytes of the backup, not the {} its marker says",
        info.bytes
    );
    let dir = into.parent().filter(|d| !d.as_os_str().is_empty()).map_or_else(|| PathBuf::from("."), Path::to_owned);
    if let Some(free) = free_bytes(&dir) {
        let need = restore_need(info.bytes, reserve);
        ensure!(free >= need, "{} has {free} bytes free; this restore needs {need}", dir.display());
    }
    let mut out = std::fs::OpenOptions::new().write(true).truncate(true).open(into)?;
    let mut hash = Sha256::new();
    let mut written = 0u64;
    let mut offset = 0u64;
    while offset < info.bytes {
        let end = (offset + 8 * 1024 * 1024).min(info.bytes) - 1;
        let part = client.get_range_of(&info.object, offset, end, Some(info.bytes))?;
        written = written.saturating_add(part.len() as u64);
        ensure!(written <= info.bytes && written <= max_bytes, "the backup grew while it was downloaded");
        hash.update(&part);
        out.write_all(&part)?;
        offset = end + 1;
    }
    out.sync_all()?;
    ensure!(written == info.bytes, "the downloaded backup is {written} bytes, not {}", info.bytes);
    ensure!(hex::encode(hash.finalize()) == info.sha256, "the downloaded backup does not match its hash");
    Ok(info)
}

/// Download the newest verified backup to `into`, checking its size and hash against its marker.
pub fn download_latest(client: &S3Client, into: &Path) -> Result<BackupInfo> {
    let newest = verified(client)?.into_iter().next().context("there is no verified backup in the bucket")?;
    download(client, &newest, into, snapshot::DEFAULT_MAX_IMPORT_BYTES)
}

fn remove_staged(staged: &Path) {
    for suffix in ["", "-wal", "-shm", "-journal", ".krnl-lock"] {
        let mut name = staged.as_os_str().to_owned();
        name.push(suffix);
        std::fs::remove_file(PathBuf::from(name)).ok();
    }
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
    restore_inner(client, lock, &db, key, options, false).map(|(info, _store)| info)
}

/// Restore for serving. The open store keeps the lock and backfills after the listener binds.
pub fn restore_locked(
    client: &S3Client,
    lock: krnl_store::DbLock,
    db: &Path,
    key: &[u8; 32],
    options: &RestoreOptions,
    hosted: bool,
) -> Result<(BackupInfo, krnl_store::Store)> {
    restore_inner(client, lock, db, key, options, hosted)
}

fn restore_inner(
    client: &S3Client,
    lock: krnl_store::DbLock,
    db: &Path,
    key: &[u8; 32],
    options: &RestoreOptions,
    defer_backfill: bool,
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
    let mut refused = Vec::new();
    for object in &candidates {
        let staged = snapshot::private_file(db, "restoring")?;
        let restored = (|| -> Result<BackupInfo> {
            let info = download_reserving(client, object, &staged, options.max_bytes, replaced)?;
            snapshot::check(&staged, key).context("the backup does not open with this database key")?;
            snapshot::prepare_backup(&staged, key, client, defer_backfill)?;
            Ok(info)
        })();
        // A backup that passed every check is the one: a failure installing it (rolled back by `install`)
        // stops the restore, rather than putting an older backup in its place.
        let outcome = match restored {
            Ok(info) => match snapshot::install(db, &staged, key, has_data) {
                Ok(installed) => Ok((info, installed)),
                Err(e) => {
                    remove_staged(&staged);
                    return Err(e);
                }
            },
            Err(e) => Err(e),
        };
        remove_staged(&staged);
        match outcome {
            Ok((info, installed)) => {
                let store = match installed.open(lock, key, defer_backfill) {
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

#[cfg(test)]
pub(crate) mod tests;
