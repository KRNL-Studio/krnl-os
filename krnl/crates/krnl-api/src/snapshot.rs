//! A whole workspace as one file, to move it between machines (laptop, VPS, KRNL Cloud) without losing a
//! row or a byte: krnl-serve `snapshot export` and `snapshot import`.
//!
//! # The `.krnl` bundle (format 2)
//!
//! ```text
//! b"KRNLSNAP" | version: u32 LE (2) | manifest length: u32 LE | manifest (JSON) | entry bytes, in order
//! ```
//!
//! The manifest names each entry (`workspace.db` only, in this version) with its exact length and SHA-256.
//! The database entry is SQLite's `VACUUM INTO` copy of the workspace, encrypted as the database is (with
//! its key, or a key of its own for the machine it goes to), and self-contained: every stored file's
//! bytes are in it, including bytes the offloader had moved to an object store, which the export fetches
//! back and checks against the hash noted when they were moved. Each file's size and SHA-256 are listed
//! inside the encrypted database (`_snapshotBlobs`), so the plaintext manifest names no file. The
//! snapshot carries no object store pointers (`blobObjects`, `blobDeletes`, `blobUploads` are left
//! out): the host it lands on owns its own bytes, and never reads, or deletes, another host's objects.
//! An export still being served is consistent as of one read transaction, so it needs no fence.
//!
//! An import reads the header, refuses an unknown version, a manifest out of bounds (entries, names,
//! lengths, a total that is not the file's length), and a file larger than its limit or than the free
//! space beside the target allows. It stages the database entry beside the target in a new private
//! file, checks its hash, opens it with its key, checks `integrity_check`, re-encrypts it for the
//! target if need be, opens it as a workspace (`Store`: the migrations run, and a database from a newer
//! build is refused), and checks every stored file's bytes against the list. Only then is the target
//! touched, and the database is never missing from its path, even across a crash: under its lock, its
//! WAL is folded in (a checkpoint that is busy or fails stops the import) and the file fsynced; a
//! rollback copy of it is made beside it (a hard link, or a copy, fsynced) while it stays in place, and
//! a sentinel (`{db}.importing`) naming that copy is written; then its emptied sidecar files are
//! removed and the checked database is renamed over it in one atomic step and opened as a workspace.
//! If the install fails, the rollback copy goes back over the database in another atomic rename.
//! The sentinel goes only once the import is whole, so a core that finds it on start refuses to open
//! the database (`check_interrupted`) and says how to recover. A file in the
//! first format (a bare encrypted database, no header) is still read, unless it points at objects; it
//! is copied from the file already opened, never more than the limit.
//!
//! Nor does it carry the browser sessions a hosted core keeps (`browserSessions`, remote_auth/session.rs):
//! they hold WorkOS refresh tokens, and belong to the host whose cookies name them. Nor a token core's
//! invites and device tokens (`remoteInvites`, `deviceTokens`, remote_auth/invites.rs): they let devices
//! in to that one server.
//!
//! The inventory of stored files is the workspace's own list of them (`_storage`), not only the bytes
//! found: an export fails when a stored file with bytes has none here and none in the object store (or
//! a legacy hosted row's bucket it is bound to), and an import checks each listed file's bytes are there
//! at its recorded size and hash. A legacy hosted row (`store: "r2"`) is carried with its bytes, never
//! as a pointer, and an import refuses one still pointing into a bucket.
//!
//! An export never writes over the database it reads, or any file beside it that SQLite or the fence
//! keeps (`-wal`, `-shm`, `-journal`, `.fence`), `--force` or not.
//!
//! A workspace that moves to a host where its owner signs in differently (a laptop's `local|...`
//! sign-in, a VPS's static token `token|...`, KRNL Cloud's `workos|...`) is given to that sign-in with
//! `--rebind-owner FROM:TO` (`rebind_owner`), so the owner keeps every workspace and membership.
//!
//! For a live move, fence the old core first (`POST /api/admin/fence`, hosted.rs; the fence survives a
//! restart), export, import on the new host and start it there.

pub mod local;

use std::fs;
use std::io::{Read as _, Seek, SeekFrom, Write as _};
use std::path::{Path, PathBuf};

use anyhow::{bail, ensure, Context, Result};
use krnl_core::sync_types::{Change, Field, Operation};
use krnl_core::Table;
use krnl_store::rusqlite::{params, Connection, OpenFlags, OptionalExtension, Statement};
use krnl_store::{open_sqlite, sign_in, DbLock, LockedFile, Store};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::storage::ATTACHMENT_CHUNK_BYTES;
use crate::storage_s3::S3Client;

/// The first bytes of a `.krnl` bundle.
pub const MAGIC: &[u8; 8] = b"KRNLSNAP";
/// The bundle format this build writes, and the newest it reads.
pub const FORMAT_VERSION: u32 = 2;
/// The name of the database entry.
const DB_ENTRY: &str = "workspace.db";
/// The most a manifest may hold, and the most entries it may name.
const MAX_MANIFEST: usize = 1024 * 1024;
const MAX_ENTRIES: usize = 16;
/// The largest snapshot an import takes unless told otherwise (`--max-import-bytes`).
pub const DEFAULT_MAX_IMPORT_BYTES: u64 = 64 * 1024 * 1024 * 1024;
/// How much a fetch from the object store asks for at once while an export brings bytes back.
const FETCH_BYTES: u64 = 8 * 1024 * 1024;
// Bound the maintenance connection's page cache. SQLCipher may write other temporary data in
// plaintext with temp_store = FILE, so keep temporary storage in memory.
pub(crate) const MAINTENANCE_PRAGMAS: &str = "pragma main.cache_size = -8192; pragma temp_store = memory;";

/// What an export or import made.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInfo {
    pub path: PathBuf,
    /// The bundle's length (an export) or the installed database's (an import).
    pub bytes: u64,
    /// That file's SHA-256.
    pub sha256: String,
    pub user_version: i64,
    pub tables: i64,
    /// The bundle format read or written: 1 for a bare database, 2 for a bundle.
    pub format: u32,
    /// Stored files carried, and their bytes in all.
    pub attachments: u64,
    pub attachment_bytes: u64,
    /// Bytes the export fetched back from an object store.
    pub fetched_bytes: u64,
    /// The rollback copy an import with `force` kept of the database it replaced.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaced: Option<PathBuf>,
    /// What `--rebind-owner` did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rebound: Option<Rebound>,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    format: String,
    version: u32,
    created_at: i64,
    entries: Vec<Entry>,
    attachments: u64,
    attachment_bytes: u64,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
struct Entry {
    name: String,
    bytes: u64,
    sha256: String,
}

/// How an export runs.
#[derive(Default, Clone, Copy)]
pub struct ExportOptions<'a> {
    /// Encrypt the snapshot with this key instead of the database's.
    pub snapshot_key: Option<&'a [u8; 32]>,
    /// The object store the workspace's offloaded bytes are in. Needed when it has offloaded any.
    pub blobs: Option<&'a S3Client>,
    /// Replace a file already at the destination.
    pub force: bool,
}

/// How an import runs.
#[derive(Clone)]
pub struct ImportOptions<'a> {
    /// The key the snapshot is encrypted with, if not the target's.
    pub snapshot_key: Option<&'a [u8; 32]>,
    /// Replace a database with data, keeping a rollback copy beside it.
    pub force: bool,
    /// The largest snapshot taken.
    pub max_bytes: u64,
    /// Give the owner's workspaces to another sign-in (`rebind_owner`).
    pub rebind: Option<Rebind>,
}

impl Default for ImportOptions<'_> {
    fn default() -> Self {
        ImportOptions { snapshot_key: None, force: false, max_bytes: DEFAULT_MAX_IMPORT_BYTES, rebind: None }
    }
}

// ----- Files -----

pub(crate) fn open_keyed(path: &Path, key: &[u8; 32], flags: OpenFlags) -> Result<Connection> {
    let conn = open_sqlite(path, flags)?;
    conn.execute_batch("pragma busy_timeout = 10000;")?;
    conn.execute_batch(&format!("pragma key = \"x'{}'\";", hex::encode(key)))?;
    conn.query_row("select count(*) from sqlite_master", [], |r| r.get::<_, i64>(0))
        .with_context(|| format!("the key does not open {}", path.display()))?;
    Ok(conn)
}

pub(crate) fn read_write() -> OpenFlags {
    OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX
}

pub(crate) fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

pub(crate) fn remove_if_there(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(e).with_context(|| format!("removing {}", path.display()))
        }
        _ => Ok(()),
    }
}

/// A file and the SQLite and lock files that go with it.
pub(crate) fn remove_with_sidecars(path: &Path) {
    remove_database_files(path);
    remove_if_there(&sibling(path, ".krnl-lock")).ok();
}

fn remove_database_files(path: &Path) {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        remove_if_there(&sibling(path, suffix)).ok();
    }
}

pub(crate) fn dir_of(path: &Path) -> PathBuf {
    path.parent().filter(|d| !d.as_os_str().is_empty()).map_or_else(|| PathBuf::from("."), Path::to_owned)
}

/// A new empty file beside `near`, with a random name nobody else holds (`O_EXCL`), readable only by
/// this user.
pub(crate) fn private_file(near: &Path, tag: &str) -> Result<PathBuf> {
    let dir = dir_of(near);
    let base = near.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "krnl".into());
    for _ in 0..16 {
        let mut nonce = [0u8; 8];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut nonce);
        let path = dir.join(format!(".{base}.{tag}-{}.tmp", hex::encode(nonce)));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        match options.open(&path) {
            Ok(_) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e).with_context(|| format!("making {}", path.display())),
        }
    }
    bail!("could not make a private file beside {}", near.display())
}

/// Flush a directory's entries, so a rename in it survives a crash.
pub(crate) fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(dir).and_then(|d| d.sync_all()).with_context(|| format!("syncing {}", dir.display()))?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// Whether `a` and `b` are the same file (same device and inode), where this platform can say.
fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        match (fs::metadata(a), fs::metadata(b)) {
            (Ok(a), Ok(b)) => a.dev() == b.dev() && a.ino() == b.ino(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        fs::canonicalize(a).ok().is_some_and(|a| fs::canonicalize(b).ok().as_deref() == Some(&a))
    }
}

/// The files SQLite and this core keep beside a database, and the database itself: its WAL, shared
/// memory and journal, its fence (hosted.rs), its process lock (krnl-store `DbLock`) and an import's
/// sentinel (`import_sentinel`).
const DB_FILES: &[&str] = &[
    "",
    "-wal",
    "-shm",
    "-journal",
    ".fence",
    ".krnl-lock",
    ".importing",
    ".krnl-copy-lock",
    ".krnl-backfill-lock",
    ".krnl-compacting",
    ".moved",
    ".incoming",
];

/// `path` with its directory resolved but its own name kept: where a file named after `path` itself
/// goes (older builds may have left a marker under the link's name).
fn resolved_dir(path: &Path) -> Result<PathBuf> {
    let name = path.file_name().with_context(|| format!("{} names no file", path.display()))?;
    let dir = fs::canonicalize(dir_of(path)).with_context(|| format!("resolving {}", dir_of(path).display()))?;
    Ok(dir.join(name))
}

/// Refuses an export to `out` when it is the database `db` or a file kept beside it (`DB_FILES`), named
/// after either the path given for the database or the file it leads to (a symbolic link's target): by
/// path (resolved, with the export's directory made) and, for one there already, by identity.
fn refuse_source(db: &Path, out: &Path) -> Result<()> {
    let db_real = fs::canonicalize(db).with_context(|| format!("resolving {}", db.display()))?;
    let db_given = resolved_dir(db)?;
    let out_given = resolved_dir(out)?;
    let out_real = fs::canonicalize(&out_given).unwrap_or_else(|_| out_given.clone());
    for base in [&db_real, &db_given] {
        let compaction = sibling(base, ".krnl-compacting");
        ensure!(
            !out_real.starts_with(&compaction) && !out_given.starts_with(&compaction),
            "{} belongs to the database's compaction directory: export to another file",
            out.display()
        );
        for suffix in DB_FILES {
            let kept = sibling(base, suffix);
            ensure!(
                out_real != kept && out_given != kept && !(out.exists() && same_file(out, &kept)),
                "{} is the database being exported, or a file kept beside it: export to another file",
                out.display()
            );
        }
    }
    Ok(())
}

pub use krnl_store::{check_interrupted, import_sentinel};

/// Resolve and lock the destination before startup, restore or import can change it.
pub fn lock_destination(db: &Path) -> Result<(PathBuf, DbLock)> {
    if let Some(dir) = db.parent().filter(|d| !d.as_os_str().is_empty()) {
        fs::create_dir_all(dir)?;
    }
    let lock = DbLock::take(db)?;
    lock.check_interrupted()?;
    Ok((lock.path().to_owned(), lock))
}

/// Write `bytes` to `path` durably: a private file beside it, fsynced, renamed into place, the directory
/// fsynced.
pub fn write_durably(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = private_file(path, "write")?;
    let written = (|| {
        let mut f = fs::OpenOptions::new().write(true).open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)?;
        sync_dir(&dir_of(path))
    })();
    if written.is_err() {
        remove_if_there(&tmp).ok();
    }
    written.with_context(|| format!("writing {}", path.display()))
}

fn fsync_file(path: &Path) -> Result<()> {
    fs::OpenOptions::new()
        .write(true)
        .open(path)
        .and_then(|f| f.sync_all())
        .with_context(|| format!("syncing {}", path.display()))
}

/// The free bytes of the file system `dir` is on, where this platform can say.
pub fn available_bytes(dir: &Path) -> Option<u64> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let s = nix::sys::statvfs::statvfs(dir).ok()?;
        #[allow(clippy::unnecessary_cast)]
        Some((s.blocks_available() as u64).saturating_mul(s.fragment_size() as u64))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = dir;
        None
    }
}

/// How full the file system `dir` is on is, in per cent, where this platform can say.
pub fn used_pct(dir: &Path) -> Option<f64> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let s = nix::sys::statvfs::statvfs(dir).ok()?;
        #[allow(clippy::unnecessary_cast)]
        let (used, free) = (s.blocks().saturating_sub(s.blocks_free()) as f64, s.blocks_available() as f64);
        (used + free > 0.0).then(|| used / (used + free) * 100.0)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = dir;
        None
    }
}

pub(crate) fn file_sha256(path: &Path) -> Result<(u64, String)> {
    let mut hash = Sha256::new();
    let mut file = fs::File::open(path).with_context(|| format!("reading {}", path.display()))?;
    let bytes = std::io::copy(&mut file, &mut hash)?;
    Ok((bytes, hex::encode(hash.finalize())))
}

/// Check that the database opens with its key, passes the full integrity check and is encrypted.
pub(crate) fn check_database(path: &Path, key: &[u8; 32]) -> Result<(i64, i64)> {
    let conn = open_keyed(path, key, read_write())?;
    conn.execute_batch(MAINTENANCE_PRAGMAS)?;
    let integrity: String = conn.query_row("pragma integrity_check", [], |r| r.get(0))?;
    ensure!(integrity == "ok", "{} fails integrity_check: {integrity}", path.display());
    let user_version = conn.query_row("pragma user_version", [], |r| r.get(0))?;
    let tables = conn.query_row("select count(*) from sqlite_master where type = 'table'", [], |r| r.get(0))?;
    drop(conn);
    check_encrypted(path)?;
    Ok((user_version, tables))
}

fn check_encrypted(path: &Path) -> Result<()> {
    let plain = open_sqlite(path, read_write())?;
    ensure!(
        plain.query_row("select count(*) from sqlite_master", [], |r| r.get::<_, i64>(0)).is_err(),
        "{} opens without a key: it is not encrypted",
        path.display()
    );
    Ok(())
}

/// Check a database and describe its contents and file digest.
pub(crate) fn check(path: &Path, key: &[u8; 32]) -> Result<SnapshotInfo> {
    let (user_version, tables) = check_database(path, key)?;
    let (bytes, sha256) = file_sha256(path)?;
    Ok(SnapshotInfo {
        path: path.to_owned(),
        bytes,
        sha256,
        user_version,
        tables,
        format: 1,
        attachments: 0,
        attachment_bytes: 0,
        fetched_bytes: 0,
        replaced: None,
        rebound: None,
    })
}

/// Re-encrypt the database at `path` from `from` to `to`.
pub(crate) fn rekey(path: &Path, from: &[u8; 32], to: &[u8; 32]) -> Result<()> {
    let conn = open_keyed(path, from, read_write())?;
    // A file in rollback-journal mode re-encrypts in place.
    conn.query_row("pragma journal_mode = delete", [], |r| r.get::<_, String>(0))?;
    conn.execute_batch(&format!("pragma rekey = \"x'{}'\";", hex::encode(to)))?;
    Ok(())
}

/// A consistent copy of the database at `db` into `into`, an empty file. The core may be serving `db`.
pub(crate) fn vacuum_into(db: &Path, key: &[u8; 32], into: &Path) -> Result<()> {
    let (resolved, _copy_lock) = lock_copy_source(db)?;
    let conn = open_keyed(&resolved, key, read_write())?;
    conn.execute_batch(MAINTENANCE_PRAGMAS)?;
    let target = into.to_str().context("the snapshot path is not UTF-8")?;
    conn.execute("vacuum into ?1", [target]).context("VACUUM INTO")?;
    Ok(())
}

/// Resolve and guard a live database for a local copy.
pub(crate) fn lock_copy_source(db: &Path) -> Result<(PathBuf, CopyLock)> {
    let resolved = krnl_keys::real_path(db)?;
    let guard = copy_lock(&resolved, false)?;
    check_interrupted(db)?;
    check_interrupted(&resolved)?;
    krnl_store::require_single_database_link(&resolved)?;
    Ok((resolved, guard))
}

pub(crate) struct CopyLock {
    _offline: LockedFile,
    _backfill: Option<LockedFile>,
}

/// A copy excludes offline maintenance immediately and can wait for a backfill transaction.
pub(crate) fn copy_lock(db: &Path, exclusive: bool) -> Result<CopyLock> {
    let path = sibling(db, ".krnl-copy-lock");
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.read(true).write(true).create(true).truncate(false).open(&path)?;
    let offline = try_lock(file, exclusive, &path)?
        .with_context(|| format!("a snapshot copy or offline maintenance is using {}", db.display()))?;
    let backfill = if exclusive {
        None
    } else {
        let file = backfill_lock_file(db)?;
        #[cfg(test)]
        COPY_WAITING_FOR_BACKFILL.with(|ready| {
            if let Some(ready) = ready.take() {
                ready.send(()).unwrap();
            }
        });
        file.lock_shared().with_context(|| format!("waiting for the backfill at {}", db.display()))?;
        Some(LockedFile::new(file))
    };
    Ok(CopyLock { _offline: offline, _backfill: backfill })
}

#[cfg(test)]
thread_local! {
    pub(crate) static COPY_WAITING_FOR_BACKFILL: std::cell::Cell<Option<std::sync::mpsc::Sender<()>>> =
        const { std::cell::Cell::new(None) };
}

fn backfill_lock_file(db: &Path) -> Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    Ok(options.open(sibling(db, ".krnl-backfill-lock"))?)
}

/// The live writer holds the workspace lock. Its chunks defer to copies at this second lock.
pub(crate) fn try_backfill_lock(db: &Path) -> Result<Option<LockedFile>> {
    try_lock(backfill_lock_file(db)?, true, &sibling(db, ".krnl-backfill-lock"))
}

fn try_lock(file: fs::File, exclusive: bool, path: &Path) -> Result<Option<LockedFile>> {
    let locked = if exclusive { file.try_lock() } else { file.try_lock_shared() };
    match locked {
        Ok(()) => Ok(Some(LockedFile::new(file))),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(err)) => Err(err).with_context(|| format!("locking {}", path.display())),
    }
}

pub(crate) fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    Ok(conn.query_row(
        "select exists(select 1 from sqlite_master where type = 'table' and name = ?1)",
        [name],
        |r| r.get(0),
    )?)
}

/// Fold a WAL left on `path` into it and leave it in rollback-journal mode, one file and nothing beside.
pub(crate) fn single_file(path: &Path, key: &[u8; 32]) -> Result<()> {
    let conn = open_keyed(path, key, read_write())?;
    checkpoint_checked(&conn)?;
    let mode: String = conn.query_row("pragma journal_mode = delete", [], |r| r.get(0))?;
    ensure!(mode.eq_ignore_ascii_case("delete"), "{} stayed in {mode} mode", path.display());
    drop(conn);
    ensure!(!sibling(path, "-wal").exists(), "{} still has a WAL beside it", path.display());
    remove_if_there(&sibling(path, "-shm"))?;
    Ok(())
}

/// `wal_checkpoint(TRUNCATE)`, failing on an SQL error, on a checkpoint that was blocked (`busy`), and on
/// one that left frames behind. A database not in WAL mode answers -1s, and passes.
pub(crate) fn checkpoint_checked(conn: &Connection) -> Result<(i64, i64)> {
    let (busy, log, done): (i64, i64, i64) = conn
        .query_row("pragma wal_checkpoint(TRUNCATE)", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .context("wal_checkpoint(TRUNCATE)")?;
    ensure!(busy == 0, "the database is in use: its WAL could not be folded in (busy)");
    ensure!(log == done, "the WAL checkpoint left {} of {log} frames", log - done);
    Ok((log, done))
}

// ----- Export -----

/// What `self_contained` found: every stored file's bytes, now inside the copy.
#[derive(Default)]
struct Carried {
    attachments: u64,
    attachment_bytes: u64,
    fetched_bytes: u64,
}

/// One stored file the workspace lists (`_storage`): the key its bytes are under, its size, the
/// SHA-256 its row records (when it reads as one), and, for a legacy hosted row (`store: "r2"`), the
/// bucket it names.
pub(crate) struct StoredFile {
    id: String,
    pub(crate) key: Option<String>,
    pub(crate) size: u64,
    pub(crate) sha256: Option<[u8; 32]>,
    pub(crate) legacy: bool,
    bucket: Option<String>,
}

/// A row's `sha256`, base64 (as uploads record it) or hex, when it is one.
fn recorded_sha256(text: Option<&str>) -> Option<[u8; 32]> {
    use base64::Engine as _;
    let text = text?.trim();
    let bytes = if text.len() == 64 {
        hex::decode(text).ok()?
    } else {
        base64::engine::general_purpose::STANDARD.decode(text).ok()?
    };
    bytes.try_into().ok()
}

/// Every stored file the database lists (the inventory an export carries and an import checks).
pub(crate) fn stored_files(conn: &Connection) -> Result<Vec<StoredFile>> {
    if !table_exists(conn, Table::Storage.name())? {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare(&format!(
        "select id, coalesce(doc ->> '$.key', doc ->> '$.path'), coalesce(cast(doc ->> '$.size' as integer), 0),
         doc ->> '$.sha256', coalesce(doc ->> '$.store', '') = 'r2', doc ->> '$.bucket'
         from {} order by id",
        Table::Storage.name()
    ))?;
    let rows = stmt.query_map([], |r| {
        let sha: Option<String> = r.get(3)?;
        Ok(StoredFile {
            id: r.get(0)?,
            key: r.get(1)?,
            size: r.get::<_, i64>(2)?.max(0) as u64,
            sha256: recorded_sha256(sha.as_deref()),
            legacy: r.get(4)?,
            bucket: r.get(5)?,
        })
    })?;
    Ok(rows.collect::<krnl_store::rusqlite::Result<_>>()?)
}

/// The size and SHA-256 of the bytes under each key of `fileChunks`, read in order.
pub(crate) fn chunk_digests(conn: &Connection) -> Result<std::collections::HashMap<String, (u64, [u8; 32])>> {
    let mut out = std::collections::HashMap::new();
    if !table_exists(conn, "fileChunks")? {
        return Ok(out);
    }
    let mut stmt = conn.prepare("select id, bytes from fileChunks order by id, n")?;
    let mut rows = stmt.query([])?;
    let mut current: Option<(String, u64, Sha256)> = None;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let part = row.get_ref(1)?.as_blob()?;
        if current.as_ref().is_none_or(|(c, _, _)| *c != id) {
            if let Some((done, size, hash)) = current.take() {
                out.insert(done, (size, hash.finalize().into()));
            }
            current = Some((id, 0, Sha256::new()));
        }
        let (_, size, hash) = current.as_mut().expect("set above");
        *size += part.len() as u64;
        hash.update(part);
    }
    if let Some((done, size, hash)) = current {
        out.insert(done, (size, hash.finalize().into()));
    }
    Ok(out)
}

/// Checks every stored file the database lists has its bytes in `digests` at its recorded size (and
/// hash, when its row records one). An empty file may have none. `remote` names the keys whose bytes are
/// in this core's own object store instead (a backup), already checked there.
fn check_inventory(
    files: &[StoredFile],
    digests: &std::collections::HashMap<String, (u64, [u8; 32])>,
    remote: &std::collections::HashMap<String, u64>,
) -> Result<()> {
    for file in files {
        ensure!(!file.legacy, "stored file {} still points into a hosted backend's bucket", file.id);
        if file.size == 0 {
            continue;
        }
        let key = file.key.as_deref().with_context(|| format!("stored file {} names no bytes", file.id))?;
        match (digests.get(key), remote.get(key)) {
            (Some((size, hash)), _) => {
                ensure!(
                    *size == file.size,
                    "stored file {} has {size} bytes, not the {} its row records",
                    file.id,
                    file.size
                );
                if let Some(want) = file.sha256 {
                    ensure!(*hash == want, "stored file {}'s bytes do not match the hash its row records", file.id);
                }
            }
            (None, Some(size)) => ensure!(
                *size == file.size,
                "stored file {}'s object holds {size} bytes, not the {} its row records",
                file.id,
                file.size
            ),
            (None, None) => bail!(
                "stored file {} ({} bytes) has its bytes neither here nor in the object store: nothing was written",
                file.id,
                file.size
            ),
        }
    }
    Ok(())
}

/// Fetch `size` bytes of `object` from `client` into `fileChunks` under `key` (replacing any), checking
/// them against `want` (hex SHA-256 or raw) when given. Returns how many bytes were fetched.
fn fetch_into(
    tx: &Connection,
    client: &S3Client,
    key: &str,
    object: &str,
    size: u64,
    want: Option<[u8; 32]>,
) -> Result<u64> {
    tx.execute("delete from fileChunks where id = ?1", [key])?;
    let mut insert = tx.prepare_cached("insert into fileChunks (id, n, bytes) values (?1, ?2, ?3)")?;
    let mut hash = Sha256::new();
    let mut n = 0i64;
    if size == 0 {
        insert.execute(params![key, 0, Vec::<u8>::new()])?;
    }
    let mut offset = 0u64;
    while offset < size {
        let end = (offset + FETCH_BYTES).min(size) - 1;
        let bytes = client.get_range_of(object, offset, end, Some(size))?;
        hash.update(&bytes);
        for part in bytes.chunks(ATTACHMENT_CHUNK_BYTES) {
            insert.execute(params![key, n, part])?;
            n += 1;
        }
        offset = end + 1;
    }
    let got: [u8; 32] = hash.finalize().into();
    if let Some(want) = want {
        ensure!(
            got == want,
            "a stored file's bytes in the object store do not match the hash taken when they were stored"
        );
    }
    Ok(size)
}

fn portable_bytes(conn: &Connection) -> Result<u64> {
    let pages: u64 = conn.query_row("pragma page_count", [], |row| row.get(0))?;
    let page_size = conn.query_row("pragma cipher_page_size", [], |row| row.get::<_, String>(0))?.parse::<u64>()?;
    let mut remote = stored_files(conn)?
        .into_iter()
        .filter(|file| file.legacy)
        .fold(0u64, |total, file| total.saturating_add(file.size));
    if table_exists(conn, "blobObjects")? {
        let bytes: u64 = conn.query_row("select coalesce(sum(size), 0) from blobObjects", [], |row| row.get(0))?;
        remote = remote.saturating_add(bytes);
    }
    // Budget for hydrated pages, a rollback journal, the bundle and the encrypted archive.
    Ok(pages.saturating_mul(page_size).saturating_add(remote).saturating_mul(4))
}

use std::sync::atomic::{AtomicU64, Ordering};
static EXPORT_SCRATCH_RESERVED: AtomicU64 = AtomicU64::new(0);
const EXPORT_SCRATCH_HEADROOM: u64 = 256 * 1024 * 1024;

pub(crate) struct ScratchReservation<'a> {
    reserved: &'a AtomicU64,
    bytes: u64,
}

impl ScratchReservation<'static> {
    pub(crate) fn new(dir: &Path, bytes: u64) -> Result<Self> {
        let mut reservation = Self { reserved: &EXPORT_SCRATCH_RESERVED, bytes: 0 };
        reservation.grow(bytes, || available_bytes(dir))?;
        Ok(reservation)
    }
}

impl ScratchReservation<'_> {
    fn grow(&mut self, bytes: u64, free: impl Fn() -> Option<u64>) -> Result<()> {
        let extra = bytes.saturating_sub(self.bytes);
        let need = bytes.saturating_add(EXPORT_SCRATCH_HEADROOM);
        self.reserved
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |active| {
                let total = active.checked_add(extra)?;
                (free()?.checked_sub(EXPORT_SCRATCH_HEADROOM)? >= total).then_some(total)
            })
            .map_err(|_| anyhow::anyhow!("workspace export needs {need} bytes of scratch space"))?;
        self.bytes += extra;
        Ok(())
    }
}

impl Drop for ScratchReservation<'_> {
    fn drop(&mut self) {
        self.reserved.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

/// Bring the bytes `blobObjects` points at, and those of every legacy hosted row (`store: "r2"`, from the
/// bucket it is bound to), back into the copy's `fileChunks`, each checked against the hash noted for it;
/// check every stored file the workspace lists has its bytes (`check_inventory`); list every key's size
/// and SHA-256 in `_snapshotBlobs`; and drop the object store tables, so the copy reaches into no bucket.
fn self_contained(
    path: &Path,
    key: &[u8; 32],
    blobs: Option<&S3Client>,
    reservation: Option<&mut ScratchReservation<'_>>,
) -> Result<Carried> {
    let mut conn = open_keyed(path, key, read_write())?;
    conn.execute_batch("pragma secure_delete = on")?;
    let mut carried = Carried::default();
    let tx = conn.transaction()?;
    let portable = reservation.is_some();
    if let Some(reservation) = reservation {
        let need = portable_bytes(&tx)?;
        if need > reservation.bytes {
            reservation.grow(need, || available_bytes(&dir_of(path)))?;
        }
    }
    if table_exists(&tx, "blobObjects")? {
        let remote: Vec<(String, String, String, i64, String)> = {
            let mut stmt = tx.prepare("select key, bucket, object, size, sha256 from blobObjects order by key")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?;
            rows.collect::<krnl_store::rusqlite::Result<_>>()?
        };
        if !remote.is_empty() {
            let client = blobs.context(
                "this workspace keeps files in an object store: configure KRNL_BLOB_BACKEND=s3 and KRNL_S3_* to export it",
            )?;
            for (file, bucket, object, size, sha256) in remote {
                ensure!(bucket == client.config.bucket, "a stored file is in bucket {bucket:?}, not this core's");
                let size = u64::try_from(size).context("a stored file's size is negative")?;
                let want: [u8; 32] = hex::decode(&sha256)
                    .ok()
                    .and_then(|b| b.try_into().ok())
                    .context("an offloaded file's recorded hash is not SHA-256")?;
                carried.fetched_bytes += fetch_into(&tx, client, &file, &object, size, Some(want))?;
            }
        }
    }
    let files = stored_files(&tx)?;
    let legacy: Vec<&StoredFile> = files.iter().filter(|f| f.legacy).collect();
    if !legacy.is_empty() {
        let client = blobs.context(
            "this workspace has files the hosted backend stored in a bucket: configure KRNL_BLOB_BACKEND=s3, KRNL_S3_* and KRNL_S3_LEGACY_BUCKET to export them",
        )?;
        for file in legacy {
            let key = file.key.as_deref().with_context(|| format!("stored file {} names no bytes", file.id))?;
            let object = client.legacy_object(file.bucket.as_deref(), key)?;
            carried.fetched_bytes += fetch_into(&tx, client, key, &object, file.size, file.sha256)?;
            // Carried with its bytes: the row is the store's own from now on, pointing into no bucket.
            tx.execute(
                &format!(
                    "update {} set doc = json_remove(json_set(doc, '$.store', 'postgres'), '$.bucket') where id = ?1",
                    Table::Storage.name()
                ),
                [&file.id],
            )?;
        }
    }
    let digests = chunk_digests(&tx)?;
    check_inventory(&stored_files(&tx)?, &digests, &std::collections::HashMap::new())
        .context("the snapshot would be missing a stored file")?;
    tx.execute_batch(
        "drop table if exists _snapshotBlobs;
         create table _snapshotBlobs (key text primary key, size integer not null, sha256 text not null);
         drop table if exists blobObjects; drop table if exists blobDeletes; drop table if exists blobUploads;
         drop table if exists desktopGrants; drop table if exists browserSessions; drop table if exists browserSessionKey;
         drop table if exists remoteInvites; drop table if exists deviceTokens;",
    )?;
    if portable {
        strip_host_bindings(&tx)?;
    }
    {
        let mut keys: Vec<(&String, &(u64, [u8; 32]))> = digests.iter().collect();
        keys.sort();
        let mut note = tx.prepare("insert into _snapshotBlobs (key, size, sha256) values (?1, ?2, ?3)")?;
        for (file, (size, hash)) in keys {
            note.execute(params![file, *size as i64, hex::encode(hash)])?;
            carried.attachments += 1;
            carried.attachment_bytes += size;
        }
    }
    tx.commit()?;
    drop(conn);
    single_file(path, key)?;
    Ok(carried)
}

fn strip_host_bindings(conn: &Connection) -> Result<()> {
    for table in [
        Table::DeviceSignIns,
        Table::McpClients,
        Table::McpGrants,
        Table::McpTokens,
        Table::McpCodes,
        Table::SiteConnections,
        Table::WhatsTrueLinks,
        Table::ApiKeys,
        Table::Pairings,
        Table::RoomCodes,
    ] {
        conn.execute(&format!("delete from {}", table.name()), [])?;
        strip_history(conn, table, &[])?;
        conn.execute("delete from sync_origins_v2 where tbl = ?1", [table.number()])?;
    }
    scrub_release_history(conn)?;
    strip_history(conn, Table::GithubLinks, &["credential", "tokenId", "token", "accessToken"])?;
    conn.execute_batch(
        "update githubLinks set doc = json_remove(doc, '$.credential', '$.tokenId', '$.token', '$.accessToken');
         delete from productCredentials;
         update productSealingKey set secret = randomblob(32);
         delete from databaseFormPublications;
         delete from fileUploadChunks;
         delete from fileUploads;
         delete from fileUploadNonces;
         delete from receipts;
         delete from meta where key like 'cloud_workspace_%' or key like 'hosted_%';
         -- This profile's own dev mode signing keys (functions::devmode::pass::LOCAL_KEYS).
         delete from meta where key = 'devmode_keys';",
    )?;
    crate::backup::clear_first_backup_receipts(conn)?;
    Ok(())
}

fn scrub_release_value(value: &mut serde_json::Value) -> bool {
    fn scrub_link(link: &mut serde_json::Value) -> bool {
        link.as_object_mut().is_some_and(|link| {
            let credential = link.remove("credential");
            let token_id = link.remove("tokenId");
            credential.is_some() || token_id.is_some()
        })
    }
    if let Some(links) = value.as_array_mut() {
        let mut changed = false;
        for link in links {
            changed |= scrub_link(link);
        }
        changed
    } else {
        scrub_link(value)
    }
}

fn scrub_release_change(change: &mut Change) -> bool {
    match change {
        Change::Set { field: Field::Column(field), value } if field == "whatChanged" => scrub_release_value(value),
        _ => false,
    }
}

fn scrub_release_history(conn: &Connection) -> Result<()> {
    use serde_json::Value;
    let table = Table::Projects.number();
    let mut projects =
        conn.prepare("select id, doc from projects where json_type(doc, '$.whatChanged') is not null")?;
    let mut rows = projects.query([])?;
    while let Some(row) = rows.next()? {
        let mut doc: Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
        if doc.get_mut("whatChanged").is_some_and(scrub_release_value) {
            conn.execute("update projects set doc = ?2 where id = ?1", (row.get::<_, String>(0)?, doc.to_string()))?;
        }
    }

    let mut legacy = conn.prepare(
        "select seq, value, op_id from legacy_sync_ops
                                   where tbl = ?1 and field = 'whatChanged' and value is not null",
    )?;
    let mut rows = legacy.query([table])?;
    while let Some(row) = rows.next()? {
        let mut value: Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
        if scrub_release_value(&mut value) {
            let seq: i64 = row.get(0)?;
            let old: Vec<u8> = row.get(2)?;
            conn.execute("update ops set value = ?2 where seq = ?1", (seq, value.to_string()))?;
            conn.execute(
                "update or ignore legacy_sync_exclusions set op_id = (select op_id from legacy_sync_ops where seq = ?1)
                 where op_id = ?2",
                params![seq, old],
            )?;
        }
    }
    // An exclusion may outlive a pruned row. Its old ID still contains the legacy value.
    conn.execute(
        "delete from legacy_sync_exclusions
         where json_extract(cast(op_id as text), '$[2]') = ?1
           and json_extract(cast(op_id as text), '$[4]') = 'whatChanged'
           and op_id not in (select op_id from legacy_sync_ops where tbl = ?1 and field = 'whatChanged')",
        [table],
    )?;

    let mut journal = conn.prepare(
        "select op_id from sync_journal_v2 where tbl = ?1
         and case when json_valid(cast(op_id as text))
           then json_extract(cast(op_id as text), '$[6].set.field.column') = 'whatChanged' else 0 end",
    )?;
    let identities = journal
        .query_map([table], |row| row.get::<_, Vec<u8>>(0))?
        .collect::<krnl_store::rusqlite::Result<Vec<_>>>()?;
    let retained = table_exists(conn, "sync_retained_ops_v2")?;
    let batches = table_exists(conn, "sync_batch_ops_v2")?;
    conn.execute_batch("pragma defer_foreign_keys = on")?;
    for old in identities {
        let (origin, row, mut operation) = Operation::from_id(&old)?;
        if scrub_release_change(&mut operation.change) {
            let identity = operation.id(&origin, &row);
            let new = identity.as_bytes();
            conn.execute("update or ignore sync_journal_v2 set op_id = ?2 where op_id = ?1", params![old, new])?;
            for (exists, journal) in [(retained, "sync_retained_ops_v2"), (batches, "sync_batch_ops_v2")] {
                if exists {
                    conn.execute(
                        &format!("update or ignore {journal} set op_id = ?2 where op_id = ?1"),
                        params![old, new],
                    )?;
                    conn.execute(&format!("delete from {journal} where op_id = ?1"), [&old])?;
                }
            }
            conn.execute("delete from sync_journal_v2 where op_id = ?1", [&old])?;
        }
    }

    if table_exists(conn, "sync_projection_fields_v2")? {
        let mut fields = conn.prepare(
            "select id, shared_value from sync_projection_fields_v2
                                       where tbl = ?1 and field = 'whatChanged' and shared_value is not null",
        )?;
        let mut rows = fields.query([table])?;
        while let Some(row) = rows.next()? {
            let mut value: Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
            if scrub_release_value(&mut value) {
                conn.execute(
                    "update sync_projection_fields_v2 set shared_value = ?3 where tbl = ?1 and id = ?2 and field = 'whatChanged'",
                    params![table, row.get::<_, String>(0)?, value.to_string()],
                )?;
            }
        }
    }
    if table_exists(conn, "sync_outbox_rows_v2")? {
        let has_plan = table_exists(conn, "sync_outbox_plan_v2")?;
        let mut outbox = conn.prepare("select seq, id, mutation from sync_outbox_rows_v2 where tbl = ?1")?;
        let mut rows = outbox.query([table])?;
        while let Some(row) = rows.next()? {
            let mut captured: krnl_store::CapturedV2Mutation = serde_json::from_str(row.get_ref(2)?.as_str()?)?;
            let mut changed = false;
            for doc in [captured.before.as_mut(), captured.after.as_mut()].into_iter().flatten() {
                changed |= doc.get_mut("whatChanged").is_some_and(scrub_release_value);
            }
            for operation in &mut captured.mutation.operations {
                changed |= scrub_release_change(&mut operation.change);
            }
            if changed {
                let seq: i64 = row.get(0)?;
                conn.execute(
                    "update sync_outbox_rows_v2 set mutation = ?4 where seq = ?1 and tbl = ?2 and id = ?3",
                    params![seq, table, row.get::<_, String>(1)?, serde_json::to_string(&captured)?],
                )?;
                if has_plan {
                    conn.execute("delete from sync_outbox_plan_v2 where seq = ?1", [seq])?;
                }
            }
        }
    }
    Ok(())
}

fn strip_history(conn: &Connection, table: Table, fields: &[&str]) -> Result<()> {
    let fields = serde_json::to_string(fields)?;
    conn.execute(
        "delete from ops where tbl = ?1
           and (?2 = '[]' or field in (select value from json_each(?2)))",
        params![table.number(), fields],
    )?;
    // Operation IDs encode the field change. Remove references before deleting those IDs.
    let ids = "select op_id from sync_journal_v2 where tbl = ?1 and (?2 = '[]' or
        case when json_valid(cast(op_id as text))
          then json_extract(cast(op_id as text), '$[6].set.field.column') in (select value from json_each(?2))
          else 0 end)";
    for journal in ["sync_retained_ops_v2", "sync_batch_ops_v2", "sync_journal_v2"] {
        if table_exists(conn, journal)? {
            conn.execute(&format!("delete from {journal} where op_id in ({ids})"), params![table.number(), fields])?;
        }
    }
    conn.execute(
        "delete from legacy_sync_exclusions where
           case when json_valid(cast(op_id as text)) then json_extract(cast(op_id as text), '$[2]') = ?1
              and (?2 = '[]' or json_extract(cast(op_id as text), '$[4]') in (select value from json_each(?2)))
           else 0 end",
        params![table.number(), fields],
    )?;
    if table_exists(conn, "sync_projection_fields_v2")? {
        conn.execute(
            "delete from sync_projection_fields_v2 where tbl = ?1
               and (?2 = '[]' or field in (select value from json_each(?2)))",
            params![table.number(), fields],
        )?;
    }
    if table_exists(conn, "sync_outbox_rows_v2")? {
        conn.execute(
            "delete from sync_outbox_rows_v2 where tbl = ?1
               and (?2 = '[]' or exists (select 1 from json_each(?2) where instr(mutation, value) > 0))",
            params![table.number(), fields],
        )?;
    }
    Ok(())
}

fn write_bundle(bundle: &Path, db: &Path, db_info: &SnapshotInfo, carried: &Carried) -> Result<()> {
    let manifest = Manifest {
        format: "krnl-snapshot".into(),
        version: FORMAT_VERSION,
        created_at: jiff::Timestamp::now().as_second(),
        entries: vec![Entry { name: DB_ENTRY.into(), bytes: db_info.bytes, sha256: db_info.sha256.clone() }],
        attachments: carried.attachments,
        attachment_bytes: carried.attachment_bytes,
    };
    let manifest = serde_json::to_vec(&manifest)?;
    let mut out = fs::OpenOptions::new().write(true).truncate(true).open(bundle)?;
    out.write_all(MAGIC)?;
    out.write_all(&FORMAT_VERSION.to_le_bytes())?;
    out.write_all(&u32::try_from(manifest.len())?.to_le_bytes())?;
    out.write_all(&manifest)?;
    let copied = std::io::copy(&mut fs::File::open(db)?, &mut out)?;
    ensure!(copied == db_info.bytes, "the database changed while it was written into the snapshot");
    out.sync_all()?;
    Ok(())
}

/// Name `staged` as `out`: never over a file already there, unless `force`.
fn publish(staged: &Path, out: &Path, force: bool) -> Result<()> {
    if force {
        fs::rename(staged, out).with_context(|| format!("naming {}", out.display()))?;
    } else {
        match fs::hard_link(staged, out) {
            Ok(()) => remove_if_there(staged)?,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                bail!("{} exists already: export to a new file, or pass --force", out.display())
            }
            Err(e) => return Err(e).with_context(|| format!("naming {}", out.display())),
        }
    }
    sync_dir(&dir_of(out))
}

/// Write a self-contained `.krnl` bundle of the database at `db` (opened with `key`) to `out` (the
/// module's documentation). The core may be serving the database meanwhile.
pub fn export(db: &Path, key: &[u8; 32], out: &Path, options: ExportOptions) -> Result<SnapshotInfo> {
    export_bundle(db, key, out, options, None)
}

pub(crate) fn portable_bundle(
    db: &Path,
    key: &[u8; 32],
    out: &Path,
    options: ExportOptions,
) -> Result<(SnapshotInfo, ScratchReservation<'static>)> {
    let mut conn = open_keyed(db, key, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = conn.transaction()?;
    let mut reservation = ScratchReservation::new(&dir_of(out), portable_bytes(&tx)?)?;
    tx.commit()?;
    drop(conn);
    let info = export_bundle(db, key, out, options, Some(&mut reservation))?;
    Ok((info, reservation))
}

fn export_bundle(
    db: &Path,
    key: &[u8; 32],
    out: &Path,
    options: ExportOptions,
    reservation: Option<&mut ScratchReservation<'_>>,
) -> Result<SnapshotInfo> {
    ensure!(db.is_file(), "there is no database at {}", db.display());
    if let Some(dir) = out.parent().filter(|d| !d.as_os_str().is_empty()) {
        fs::create_dir_all(dir)?;
    }
    // Never over the database being read, or a file beside it, whatever `force` says.
    refuse_source(db, out)?;
    ensure!(options.force || !out.exists(), "{} exists already: export to a new file, or pass --force", out.display());
    let staged_db = private_file(out, "db")?;
    let staged_bundle = private_file(out, "bundle")?;
    let made = (|| {
        vacuum_into(db, key, &staged_db)?;
        let carried = self_contained(&staged_db, key, options.blobs, reservation)?;
        let final_key = options.snapshot_key.unwrap_or(key);
        if final_key != key {
            rekey(&staged_db, key, final_key)?;
        }
        let db_info = check(&staged_db, final_key)?;
        write_bundle(&staged_bundle, &staged_db, &db_info, &carried)?;
        publish(&staged_bundle, out, options.force)?;
        // Read back as an import reads it.
        let (manifest, _) = read_header(out)?;
        let (bytes, sha256) = file_sha256(out)?;
        Ok(SnapshotInfo {
            path: out.to_owned(),
            bytes,
            sha256,
            format: FORMAT_VERSION,
            attachments: manifest.attachments,
            attachment_bytes: manifest.attachment_bytes,
            fetched_bytes: carried.fetched_bytes,
            ..db_info
        })
    })();
    remove_with_sidecars(&staged_db);
    remove_if_there(&staged_bundle).ok();
    made
}

// ----- Import -----

fn safe_entry_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// The manifest of the bundle at `path`, and where its first entry starts. Checks everything the header
/// says against the file.
fn read_header(path: &Path) -> Result<(Manifest, u64)> {
    let mut file = fs::File::open(path).with_context(|| format!("reading {}", path.display()))?;
    read_header_from(&mut file)
}

/// `read_header` of a bundle already open, read from its start.
fn read_header_from(file: &mut fs::File) -> Result<(Manifest, u64)> {
    file.seek(SeekFrom::Start(0))?;
    let len = file.metadata()?.len();
    let mut head = [0u8; 16];
    file.read_exact(&mut head).context("the snapshot is too short to have a header")?;
    ensure!(&head[..8] == MAGIC, "not a .krnl bundle");
    let version = u32::from_le_bytes(head[8..12].try_into()?);
    ensure!(
        version == FORMAT_VERSION,
        "this snapshot is format {version}; this build reads format {FORMAT_VERSION} (and bare databases)"
    );
    let manifest_len = u32::from_le_bytes(head[12..16].try_into()?) as usize;
    ensure!((2..=MAX_MANIFEST).contains(&manifest_len), "the snapshot's manifest length is out of bounds");
    let mut raw = vec![0u8; manifest_len];
    file.read_exact(&mut raw).context("the snapshot ends inside its manifest")?;
    let manifest: Manifest = serde_json::from_slice(&raw).context("the snapshot's manifest is not valid")?;
    ensure!(manifest.format == "krnl-snapshot" && manifest.version == version, "the snapshot's manifest disagrees");
    ensure!((1..=MAX_ENTRIES).contains(&manifest.entries.len()), "the snapshot names too many or no entries");
    let mut names = std::collections::HashSet::new();
    let mut total = 16 + manifest_len as u64;
    for entry in &manifest.entries {
        ensure!(safe_entry_name(&entry.name), "the snapshot names an entry {:?} this build does not take", entry.name);
        ensure!(names.insert(entry.name.clone()), "the snapshot names {:?} twice", entry.name);
        ensure!(
            entry.sha256.len() == 64 && entry.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
            "an entry's hash is not SHA-256"
        );
        total = total.checked_add(entry.bytes).context("the snapshot's entries overflow")?;
    }
    ensure!(
        manifest.entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>() == [DB_ENTRY],
        "this build takes a snapshot with exactly one entry, {DB_ENTRY}"
    );
    ensure!(
        total == len,
        "the snapshot is {len} bytes but its manifest accounts for {total}: it is cut short or padded"
    );
    Ok((manifest, 16 + manifest_len as u64))
}

/// Copy the database out of `input` into `staged`, checking its hash, from the one file opened here
/// (never opened again by its path), and never more than `max_bytes` of it: a file that grows past the
/// limit while it is read fails, rather than filling the disk. A bare database (format 1) is copied whole.
fn stage(input: &Path, staged: &Path, max_bytes: u64) -> Result<(u32, Option<Manifest>)> {
    let mut src = fs::File::open(input).with_context(|| format!("reading {}", input.display()))?;
    let size = src.metadata()?.len();
    ensure!(
        size <= max_bytes,
        "the snapshot is {size} bytes, more than the {max_bytes} an import takes (--max-import-bytes)"
    );
    let mut magic = [0u8; 8];
    let is_bundle = src.read_exact(&mut magic).is_ok() && &magic == MAGIC;
    src.seek(SeekFrom::Start(0))?;
    let mut out = fs::OpenOptions::new().write(true).truncate(true).open(staged)?;
    if !is_bundle {
        let copied = std::io::copy(&mut (&mut src).take(max_bytes.saturating_add(1)), &mut out)
            .with_context(|| format!("copying {}", input.display()))?;
        ensure!(
            copied <= max_bytes,
            "the snapshot grew past the {max_bytes} bytes an import takes while it was read (--max-import-bytes)"
        );
        out.sync_all()?;
        return Ok((1, None));
    }
    let (manifest, start) = read_header_from(&mut src)?;
    let entry = manifest.entries[0].clone();
    ensure!(entry.bytes <= max_bytes, "the snapshot's database is larger than an import takes (--max-import-bytes)");
    src.seek(SeekFrom::Start(start))?;
    let mut hash = Sha256::new();
    let mut taken = src.take(entry.bytes);
    let mut buf = vec![0u8; 1024 * 1024];
    let mut copied = 0u64;
    loop {
        let n = taken.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        out.write_all(&buf[..n])?;
        copied += n as u64;
    }
    ensure!(copied == entry.bytes, "the snapshot's database entry is cut short");
    ensure!(hex::encode(hash.finalize()) == entry.sha256, "the snapshot's database entry does not match its hash");
    out.sync_all()?;
    Ok((FORMAT_VERSION, Some(manifest)))
}

/// What `verify_carried` checked: how many keys' bytes and how many bytes, and each key's digest.
type Digests = std::collections::HashMap<String, (u64, [u8; 32])>;

/// Read the chunks at the same fixed stride as `storage::read_range`.
fn digest_file_chunks(chunks: &mut Statement<'_>, key: &str) -> Result<Option<(u64, [u8; 32])>> {
    let mut rows = chunks.query([key])?;
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut expected_n = 0i64;
    let mut last_width = None;
    while let Some(row) = rows.next()? {
        let n: i64 = row.get(0)?;
        ensure!(n == expected_n, "a stored file is missing a part");
        ensure!(
            last_width.is_none_or(|w| w == ATTACHMENT_CHUNK_BYTES),
            "a stored file has a part of another width than a download reads"
        );
        let part = row.get_ref(1)?.as_blob()?;
        ensure!(part.len() <= ATTACHMENT_CHUNK_BYTES, "a stored file has a part wider than a download reads");
        last_width = Some(part.len());
        size += part.len() as u64;
        hash.update(part);
        expected_n += 1;
    }
    Ok((expected_n > 0).then(|| (size, hash.finalize().into())))
}

/// Checks every stored file listed in `_snapshotBlobs` is whole in `fileChunks`. A
/// bundle must have the list. A bare database checks chunks for completed storage rows.
fn verify_carried(conn: &Connection, format: u32, files: &[StoredFile]) -> Result<(u64, u64, Digests)> {
    if !table_exists(conn, "_snapshotBlobs")? {
        ensure!(format == 1, "the snapshot's database has no list of its stored files");
        let mut digests = Digests::new();
        if table_exists(conn, "fileChunks")? {
            let mut chunks = conn.prepare("select n, bytes from fileChunks where id = ?1 order by n")?;
            for key in files.iter().filter_map(|file| file.key.as_deref()) {
                if digests.contains_key(key) {
                    continue;
                }
                if let Some(digest) = digest_file_chunks(&mut chunks, key)? {
                    digests.insert(key.to_owned(), digest);
                }
            }
        }
        return Ok((0, 0, digests));
    }
    let listed: Vec<(String, i64, String)> = {
        let mut stmt = conn.prepare("select key, size, sha256 from _snapshotBlobs order by key")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect::<krnl_store::rusqlite::Result<_>>()?
    };
    let unlisted: i64 = conn.query_row(
        "select count(distinct id) from fileChunks where id not in (select key from _snapshotBlobs)",
        [],
        |r| r.get(0),
    )?;
    ensure!(unlisted == 0, "the snapshot holds {unlisted} stored files it does not list");
    let mut chunks = conn.prepare("select n, bytes from fileChunks where id = ?1 order by n")?;
    let (mut count, mut total) = (0u64, 0u64);
    let mut digests = Digests::new();
    for (file, size, sha256) in listed {
        let (seen, got) =
            digest_file_chunks(&mut chunks, &file)?.context("a stored file in the snapshot has no parts")?;
        ensure!(
            i64::try_from(seen)? == size && hex::encode(got) == sha256,
            "a stored file in the snapshot does not match its listed size and hash"
        );
        digests.insert(file, (seen, got));
        count += 1;
        total += seen;
    }
    Ok((count, total, digests))
}

/// Who a restored database's object pointers may name: nobody (a snapshot), or one bucket and prefix (a
/// backup of this same host, backup.rs).
pub(crate) enum Pointers<'a> {
    None,
    Within(&'a S3Client),
}

/// Checks that every live pointer and pending deletion is scoped to this workspace.
fn check_pointers(conn: &Connection, allowed: &Pointers) -> Result<()> {
    if !table_exists(conn, "blobObjects")? {
        return Ok(());
    }
    let sql = if table_exists(conn, "blobDeletes")? {
        "select bucket, object from blobObjects union select bucket, object from blobDeletes"
    } else {
        "select bucket, object from blobObjects"
    };
    let objects: Vec<(String, String)> = {
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<krnl_store::rusqlite::Result<_>>()?
    };
    match allowed {
        Pointers::None => ensure!(
            objects.is_empty(),
            "this snapshot points at {} files in another host's object store; export it again with this build, which carries their bytes",
            objects.len()
        ),
        Pointers::Within(client) => {
            for (bucket, object) in &objects {
                ensure!(bucket == &client.config.bucket, "the backup names objects in another bucket");
                client.check_key(object)?;
            }
        }
    }
    Ok(())
}

pub(crate) type AttachmentChecks = std::collections::BTreeMap<String, u64>;

fn record_attachment(checks: &mut AttachmentChecks, object: String, size: u64) -> Result<()> {
    let expected = checks.entry(object).or_insert(size);
    ensure!(*expected == size, "two stored files record different sizes for the same object");
    Ok(())
}

/// The object store did not answer while a stored file was checked. That says nothing about the
/// backup being checked, so a restore stops on it rather than taking an older backup.
#[derive(Debug)]
pub(crate) struct StoreUnanswered(String);

impl std::fmt::Display for StoreUnanswered {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for StoreUnanswered {}

pub(crate) fn check_attachment(client: &S3Client, object: &str, size: u64) -> Result<()> {
    let found = client
        .head(object)
        .map_err(|e| e.context(StoreUnanswered(format!("the bucket did not answer for object {object:?}"))))?
        .with_context(|| format!("the backup names object {object:?} the bucket no longer holds"))?;
    ensure!(
        found == size,
        "the backup names object {object:?} the bucket holds at another size ({found}, expected {size})"
    );
    Ok(())
}

fn attachments(conn: &Connection, format: u32, pointers: &Pointers) -> Result<(u64, u64, AttachmentChecks)> {
    check_pointers(conn, pointers)?;
    let mut remote = std::collections::HashMap::new();
    let mut checks = AttachmentChecks::new();
    let mut files = stored_files(conn)?;
    match pointers {
        Pointers::None => {
            let legacy = files.iter().filter(|f| f.legacy).count();
            ensure!(
                legacy == 0,
                "this snapshot has {legacy} stored files that still point into a hosted backend's bucket; export it again with this build, which carries their bytes"
            );
        }
        // A backup of this host: a legacy row is restored only bound to this bucket, its object there.
        Pointers::Within(client) => {
            if table_exists(conn, "blobObjects")? {
                let mut stmt = conn.prepare("select key, object, size from blobObjects order by key")?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let size = u64::try_from(row.get::<_, i64>(2)?).context("an offloaded file's size is negative")?;
                    record_attachment(&mut checks, row.get(1)?, size)?;
                    remote.insert(row.get(0)?, size);
                }
            }
            for file in files.iter_mut().filter(|f| f.legacy) {
                let key = file.key.clone().with_context(|| format!("stored file {} names no bytes", file.id))?;
                let object = client.legacy_object(file.bucket.as_deref(), &key)?;
                record_attachment(&mut checks, object, file.size)?;
                remote.insert(key, file.size);
                file.legacy = false;
            }
        }
    }
    let (count, total, digests) = verify_carried(conn, format, &files)?;
    check_inventory(&files, &digests, &remote).context("the snapshot is missing a stored file's bytes")?;
    Ok((count, total, checks))
}

/// Check local attachments and capture remote references from the snapshot about to be copied.
pub(crate) fn backup_attachments(conn: &Connection, client: &S3Client) -> Result<AttachmentChecks> {
    let (_, _, checks) = attachments(conn, 1, &Pointers::Within(client))?;
    Ok(checks)
}

/// The triggers and views in a database, by type and name, with their text.
type StoredCode = std::collections::BTreeMap<(String, String), Option<String>>;

fn stored_code(conn: &Connection) -> Result<StoredCode> {
    let mut stmt = conn.prepare("select type, name, sql from sqlite_schema where type in ('trigger', 'view')")?;
    let rows = stmt.query_map([], |r| Ok(((r.get(0)?, r.get(1)?), r.get(2)?)))?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// The triggers and views a new workspace of this build has, read once from a scratch one beside `near`.
fn own_stored_code(near: &Path, key: &[u8; 32]) -> Result<&'static StoredCode> {
    static OWN: std::sync::OnceLock<StoredCode> = std::sync::OnceLock::new();
    if let Some(own) = OWN.get() {
        return Ok(own);
    }
    let scratch = private_file(near, "schema")?;
    let read = Store::open(&scratch, key).and_then(|store| store.write(|w| stored_code(w.conn())));
    for suffix in ["", "-wal", "-shm", "-journal", ".krnl-lock"] {
        remove_if_there(&sibling(&scratch, suffix))?;
    }
    // Never an empty list on a failure: that would drop every trigger the workspace needs.
    let read = read.context("could not read this build's own triggers")?;
    Ok(OWN.get_or_init(|| read))
}

/// Drop every trigger and view a snapshot carries that a workspace of this build would not have, once its
/// migrations have run, and put back this build's text for any it has under one of this build's names.
///
/// A snapshot is a whole database written by whoever made it. A trigger in it runs on every write the
/// core makes from then on: it could copy what members write later into a row its author can read, or
/// quietly change rows. Older builds' triggers that this build drops on first use go the same way. The
/// one trigger made on first use rather than by a migration is made again from this build's text.
fn drop_foreign_code(conn: &Connection, own: &StoredCode) -> Result<()> {
    for ((kind, name), sql) in stored_code(conn)? {
        let key = (kind.clone(), name.clone());
        if own.get(&key) == Some(&sql) {
            continue;
        }
        let kind = if kind == "view" { "view" } else { "trigger" };
        let quoted = name.replace('"', "\"\"");
        conn.execute_batch(&format!("drop {kind} if exists \"{quoted}\""))?;
        if let Some(Some(sql)) = own.get(&key) {
            conn.execute_batch(sql)?;
        }
    }
    let leases: bool = conn.query_row(
        "select exists (select 1 from sqlite_schema where type = 'table' and name = 'databaseComputedLeasesLocal')",
        [],
        |r| r.get(0),
    )?;
    if leases {
        conn.execute_batch(crate::functions::database_computed::LEASES_LOCAL_SCHEMA)?;
    }
    Ok(())
}

/// Make `staged` (encrypted with `key`) ready to install: its stored files checked, no foreign object
/// pointers, opened as a workspace (migrations run, a newer build's database refused), the owner rebound
/// if asked, and folded into one file.
fn prepare(
    staged: &Path,
    key: &[u8; 32],
    format: u32,
    pointers: &Pointers,
    rebind: Option<(&Rebind, bool)>,
    defer_backfill: bool,
) -> Result<(u64, u64, Option<Rebound>)> {
    let (count, bytes, checks) = {
        let conn = open_keyed(staged, key, read_write()).context("the staged database does not open with this key")?;
        conn.execute_batch(MAINTENANCE_PRAGMAS)?;
        let (count, bytes, checks) = attachments(&conn, format, pointers)?;
        conn.execute_batch("drop table if exists _snapshotBlobs")?;
        if matches!(pointers, Pointers::None) {
            conn.execute_batch(
                "drop table if exists blobObjects; drop table if exists blobDeletes; drop table if exists blobUploads;
                 drop table if exists desktopGrants; drop table if exists browserSessions; drop table if exists browserSessionKey;
                 drop table if exists remoteInvites; drop table if exists deviceTokens;",
            )?;
        }
        (count, bytes, checks)
    };
    if let Pointers::Within(client) = pointers {
        for (object, size) in checks {
            check_attachment(client, &object, size)?;
        }
    }
    let rebound = {
        let store = if defer_backfill {
            Store::open_for_serving(DbLock::take(staged)?, staged, key, true)
        } else {
            Store::open(staged, key)
        }
        .context("the snapshot does not open as a workspace")?;
        let mut own = own_stored_code(staged, key)?.clone();
        // An older workspace's search words move once it is served. Until then these keep them right.
        let old = store.old_search_triggers()?;
        own.extend(old.into_iter().map(|(name, sql)| (("trigger".to_owned(), name), Some(sql))));
        store.write(|w| drop_foreign_code(w.conn(), &own))?;
        if matches!(pointers, Pointers::None) {
            store.write(|w| crate::backup::clear_first_backup_receipts(w.conn()))?;
        }
        let rebound = rebind.map(|(r, portable)| rebind_owner_mode(&store, r, portable)).transpose()?;
        drop(store);
        rebound
    };
    remove_if_there(&sibling(staged, ".krnl-lock"))?;
    single_file(staged, key)?;
    check_database(staged, key)?;
    Ok((count, bytes, rebound))
}

/// Make a downloaded backup (backup.rs) ready to install: as `prepare`, its object pointers allowed only
/// inside `client`'s bucket and prefix. The full integrity check runs after all staged writes.
pub(crate) fn prepare_backup(staged: &Path, key: &[u8; 32], client: &S3Client, defer_backfill: bool) -> Result<()> {
    // An empty file opens without a key. Refuse it before Store can initialise it as a new workspace.
    check_encrypted(staged)?;
    prepare(staged, key, 1, &Pointers::Within(client), None, defer_backfill).map(|_| ())
}

/// A database `install` put in place, not yet opened as a workspace: `commit` once it opens, or
/// `roll_back` to put back what was there.
#[derive(Debug)]
#[must_use = "an install is whole only once committed (or rolled back)"]
pub(crate) struct Installed {
    db: PathBuf,
    /// The rollback copy of the database replaced, and the sentinel naming it.
    kept: Option<(PathBuf, PathBuf)>,
}

impl Installed {
    pub(crate) fn open(
        &self,
        lock: DbLock,
        key: &[u8; 32],
        defer_backfill: bool,
    ) -> std::result::Result<Store, (DbLock, anyhow::Error)> {
        if lock.path() != self.db {
            return Err((lock, anyhow::anyhow!("the installed database does not match its lock")));
        }
        Store::try_open_installed(lock, key, defer_backfill)
    }

    /// The install is whole: the sentinel goes. Returns the rollback copy kept, if one was.
    pub(crate) fn commit(self) -> Result<Option<PathBuf>> {
        if let Some((kept, sentinel)) = self.kept {
            remove_if_there(&sentinel)?;
            sync_dir(&dir_of(&self.db))?;
            tracing::info!("kept the replaced database as {}", kept.display());
            return Ok(Some(kept));
        }
        Ok(None)
    }

    /// Put back what was there: the rollback copy, atomically over the database (or nothing, when there
    /// was none). The sentinel stays when that fails, so the database is not opened as it is.
    pub(crate) fn roll_back(self) {
        match &self.kept {
            Some((kept, sentinel)) => match restore_copy(&self.db, kept) {
                // The database is the old one again (the copy is a second name for it): the sentinel
                // goes first, durably, and only then the copy, so a stop between the two never leaves a
                // sentinel naming a copy that is gone. A sentinel that cannot be removed keeps the copy.
                Ok(()) => match remove_if_there(sentinel).and_then(|()| sync_dir(&dir_of(&self.db))) {
                    Ok(()) => {
                        remove_if_there(kept).ok();
                        sync_dir(&dir_of(&self.db)).ok();
                    }
                    Err(e) => tracing::error!(
                        "{} is back, but {} could not be removed: {e:#}; {} is kept, as it names it",
                        self.db.display(),
                        sentinel.display(),
                        kept.display()
                    ),
                },
                Err(e) => tracing::error!(
                    "could not put {} back from {}: {e:#}; {} stays, so the database is not opened",
                    self.db.display(),
                    kept.display(),
                    sentinel.display()
                ),
            },
            // The lock file must stay at this path while the caller holds it.
            None => remove_database_files(&self.db),
        }
    }
}

/// Put a copy of `kept` over `db` in one rename, with `db`'s sidecar files (the replacement's) removed
/// first, so the database at `db` is never missing and never read with another file's WAL.
fn restore_copy(db: &Path, kept: &Path) -> Result<()> {
    // Cut short before the rename: the database is still the kept file (a rename between two names of
    // one file does nothing, and would leave the copy behind).
    if same_file(db, kept) {
        return Ok(());
    }
    let tmp = private_file(db, "rollback")?;
    let put = (|| {
        remove_if_there(&tmp)?;
        if fs::hard_link(kept, &tmp).is_err() {
            fs::copy(kept, &tmp).with_context(|| format!("copying {}", kept.display()))?;
        }
        fsync_file(&tmp)?;
        for suffix in ["-wal", "-shm", "-journal"] {
            remove_if_there(&sibling(db, suffix))?;
        }
        fs::rename(&tmp, db).with_context(|| format!("naming {}", db.display()))?;
        sync_dir(&dir_of(db))
    })();
    if put.is_err() {
        remove_if_there(&tmp).ok();
    }
    put
}

pub(crate) mod compaction;

pub(crate) fn check_compaction_space(dir: &Path, additional: u64, free: Option<u64>) -> Result<()> {
    if let Some(free) = free {
        let need = additional.saturating_add(64 * 1024 * 1024);
        ensure!(free >= need, "{} has {free} bytes free, compaction needs {need}", dir.display());
    }
    Ok(())
}

/// Put the validated database `staged` in place as `db`, whose lock the caller holds (the module's
/// documentation): `db` is never absent from its path. A database there already (`replace`) has its WAL
/// folded in, a checkpoint that cannot finish stopping the install, and a rollback copy made beside it
/// while it stays in place. The atomic rename moves the same checked file into place. Any failure
/// after the copy exists puts it back. The caller opens the result, then commits or rolls back.
pub(crate) fn install(db: &Path, staged: &Path, key: &[u8; 32], replace: bool) -> Result<Installed> {
    check_interrupted(db)?;
    if replace {
        krnl_store::require_single_database_link(db)?;
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        ensure!(!sibling(staged, suffix).try_exists()?, "{} still has a {suffix} file beside it", staged.display());
    }
    fsync_file(staged)?;
    let dir = dir_of(db);
    if !replace {
        for suffix in ["-wal", "-shm", "-journal"] {
            ensure!(!sibling(db, suffix).try_exists()?, "{} has a {suffix} file left beside it", db.display());
        }
        fs::rename(staged, db).with_context(|| format!("naming {}", db.display()))?;
        let installed = Installed { db: db.to_owned(), kept: None };
        if let Err(e) = sync_installed(&dir) {
            installed.roll_back();
            return Err(e.context("the import was rolled back: nothing is left in its place"));
        }
        return Ok(installed);
    }
    {
        let old = open_keyed(db, key, read_write())
            .context("the database to replace does not open with this key: nothing was changed")?;
        checkpoint_checked(&old).context("folding in the WAL of the database to replace: nothing was changed")?;
    }
    fsync_file(db)?;
    let stamp = jiff::Timestamp::now().as_second();
    let mut nonce = [0u8; 4];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut nonce);
    let kept = sibling(db, &format!(".replaced-{stamp}-{}", hex::encode(nonce)));
    ensure!(!kept.exists(), "{} exists already", kept.display());
    // The rollback copy, made while the database stays where it is: a second name for the same file (a
    // rename over the database leaves that file as it was), or a copy where links cannot be made.
    if fs::hard_link(db, &kept).is_err() {
        let copied = fs::copy(db, &kept).map(drop).map_err(anyhow::Error::from).and_then(|()| fsync_file(&kept));
        if let Err(e) = copied {
            remove_if_there(&kept).ok();
            return Err(e.context("making the rollback copy: nothing was changed"));
        }
    }
    fsync_file(&kept)?;
    sync_dir(&dir)?;
    let sentinel = import_sentinel(db);
    let note = json!({ "rollback": kept.display().to_string(), "at": jiff::Timestamp::now().to_string() });
    if let Err(e) = write_durably(&sentinel, note.to_string().as_bytes()) {
        remove_if_there(&kept).ok();
        return Err(e.context("noting the import: nothing was changed"));
    }
    let installed = Installed { db: db.to_owned(), kept: Some((kept, sentinel)) };
    if let Err(e) = name_replacement(db, staged) {
        installed.roll_back();
        return Err(e.context("the import was rolled back: the database there before is in place again"));
    }
    Ok(installed)
}

/// Publish a replacement after the original's WAL has been checkpointed and closed.
fn name_replacement(db: &Path, staged: &Path) -> Result<()> {
    #[cfg(test)]
    if tests::FAIL_INSTALL_RENAME.with(|f| f.replace(false)) {
        bail!("the rename into place failed (test)");
    }
    // The WAL was emptied by the checkpoint: its files go, and nothing else may be beside it.
    let wal = sibling(db, "-wal");
    if let Ok(meta) = fs::metadata(&wal) {
        ensure!(meta.len() == 0, "{} still has frames in its WAL", db.display());
        remove_if_there(&wal)?;
    }
    remove_if_there(&sibling(db, "-shm"))?;
    ensure!(!sibling(db, "-journal").exists(), "{} has a -journal file left beside it", db.display());
    // One atomic rename: the database is the old one or the new one, never missing.
    fs::rename(staged, db).with_context(|| format!("naming {}", db.display()))?;
    #[cfg(test)]
    compaction::cut("replacement-named");
    let dir = dir_of(db);
    sync_installed(&dir)?;
    if dir_of(staged) != dir {
        sync_dir(&dir_of(staged))?;
    }
    Ok(())
}

fn sync_installed(dir: &Path) -> Result<()> {
    #[cfg(test)]
    if tests::FAIL_INSTALL_SYNC.with(|f| f.replace(false)) {
        bail!("syncing the install failed (test)");
    }
    sync_dir(dir)
}

/// What `prepare_incoming` checked and made ready.
pub(crate) struct Prepared {
    pub(crate) format: u32,
    pub(crate) attachments: u64,
    pub(crate) attachment_bytes: u64,
    pub(crate) rebound: Option<Rebound>,
}

/// Read the snapshot `input` into `staged`, an empty private file, and make it ready to install as a
/// database encrypted with `key`: its hash, key, integrity and stored files checked, no foreign object
/// pointers, opened as a workspace, the owner rebound if asked, and folded into one file. Nothing else is
/// touched, so this can run beside a database that is being served (moves.rs).
pub(crate) fn prepare_incoming(
    input: &Path,
    staged: &Path,
    key: &[u8; 32],
    options: &ImportOptions,
) -> Result<Prepared> {
    let from = options.snapshot_key.unwrap_or(key);
    let decoded = crate::backup::open_portable_export(input, staged, from, options.max_bytes)?;
    let portable = decoded.is_some();
    let input = decoded.as_ref().map_or(input, |file| file.0.as_path());
    let (format, _) = stage(input, staged, options.max_bytes)?;
    drop(decoded);
    check(staged, from).context("the snapshot does not open with the key given for it")?;
    if from != key {
        rekey(staged, from, key)?;
        check(staged, key)?;
    }
    let (attachments, attachment_bytes, rebound) =
        prepare(staged, key, format, &Pointers::None, options.rebind.as_ref().map(|r| (r, portable)), false)?;
    Ok(Prepared { format, attachments, attachment_bytes, rebound })
}

/// Put the snapshot `input` in place as the database at `db`, encrypted with `key` (the module's
/// documentation). No core may have `db` open. A database with data there already is only replaced with
/// `force`, and kept beside it as a rollback copy.
pub fn import(input: &Path, destination: &Path, key: &[u8; 32], options: ImportOptions) -> Result<SnapshotInfo> {
    ensure!(input.is_file(), "there is no snapshot at {}", input.display());
    let size = input.metadata()?.len();
    ensure!(
        size <= options.max_bytes,
        "the snapshot is {size} bytes, more than the {} an import takes (--max-import-bytes)",
        options.max_bytes
    );
    let (db, lock) = lock_destination(destination)?;
    let db = db.as_path();
    let has_data = db.metadata().is_ok_and(|m| m.len() > 0);
    if has_data && !options.force {
        bail!("{} has data already: pass --force to replace it (it is kept beside it)", db.display());
    }
    // The staged copy, room for a re-encryption and a WAL on top of it, and a rollback copy of the
    // database replaced where it cannot be linked.
    if let Some(free) = available_bytes(&dir_of(db)) {
        let old = if has_data { db.metadata().map_or(0, |m| m.len()) } else { 0 };
        let need = size.saturating_mul(2).saturating_add(old).saturating_add(64 * 1024 * 1024);
        ensure!(free >= need, "{} has {free} bytes free; this import needs {need}", dir_of(db).display());
    }
    let staged = private_file(db, "importing")?;
    struct Placed {
        format: u32,
        attachments: u64,
        attachment_bytes: u64,
        rebound: Option<Rebound>,
        installed: Installed,
    }
    let placed = (|| -> Result<Placed> {
        let Prepared { format, attachments, attachment_bytes, rebound } =
            prepare_incoming(input, &staged, key, &options)?;
        let installed = install(db, &staged, key, has_data)?;
        Ok(Placed { format, attachments, attachment_bytes, rebound, installed })
    })();
    remove_with_sidecars(&staged);
    let Placed { format, attachments, attachment_bytes, rebound, installed } = placed?;
    // The core's own open, under the lock held all along: its migrations run, and it reads every table.
    let (lock, opened) = match installed.open(lock, key, false) {
        Ok(store) => {
            let lock = store.into_lock();
            (lock, check(db, key))
        }
        Err((lock, e)) => (lock, Err(e)),
    };
    let mut info = match opened {
        Ok(info) => info,
        Err(e) => {
            installed.roll_back();
            return Err(e.context("the imported database does not open as a workspace; the import was rolled back"));
        }
    };
    let replaced = installed.commit()?;
    drop(lock);
    info.path = destination.to_owned();
    info.format = format;
    info.attachments = attachments;
    info.attachment_bytes = attachment_bytes;
    info.replaced = replaced;
    info.rebound = rebound;
    Ok(info)
}

// ----- Owner rebind -----

/// `--rebind-owner FROM:TO`: the sign-in the owner had (`FROM`, or `auto` for the only one there is, or
/// the only one that owns a workspace) and the one they have on the new host (`TO`: `token|<id>`,
/// `workos|<user id>`, or `local` for this database's own desktop sign-in, `local|<device>`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rebind {
    pub from: Option<String>,
    pub to: String,
}

impl std::str::FromStr for Rebind {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Rebind> {
        let (from, to) = s.split_once(':').context("--rebind-owner takes FROM:TO (FROM may be auto)")?;
        let from = from.trim();
        let to = to.trim();
        let valid = |t: &str| {
            t == "local"
                || t.split_once('|').is_some_and(|(issuer, subject)| {
                    matches!(issuer, "local" | "token" | "workos")
                        && (1..=256).contains(&subject.len())
                        && subject.bytes().all(|b| b.is_ascii_graphic() && b != b'|')
                })
        };
        ensure!(valid(to), "--rebind-owner's TO must be local, token|ID, workos|ID or local|DEVICE, not {to:?}");
        let from = (from != "auto").then(|| from.to_owned());
        if let Some(f) = &from {
            ensure!(f != "local" && valid(f), "--rebind-owner's FROM must be auto or a sign-in, not {f:?}");
        }
        Ok(Rebind { from, to: to.to_owned() })
    }
}

/// What a rebind did.
#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Rebound {
    pub from: String,
    pub to: String,
    pub user_id: String,
    pub workspaces: u64,
}

/// Give the person `rebind.from` signs in as to `rebind.to` instead, in `store`: `to` is bound to them
/// (`deviceSignIns`, how a core finds who a sign-in is), their `tokenIdentifier` is set to it, and `from`
/// no longer signs anyone in here. Refused when `to` already signs in someone else, or another person's
/// row already carries it.
pub fn rebind_owner(store: &Store, rebind: &Rebind) -> Result<Rebound> {
    rebind_owner_mode(store, rebind, false)
}

fn rebind_owner_mode(store: &Store, rebind: &Rebind, portable: bool) -> Result<Rebound> {
    let to = if rebind.to == "local" { format!("local|{}", store.device()) } else { rebind.to.clone() };
    store.write(|w| {
        // Portable exports strip sign-in bindings. On explicit import rebind,
        // choose from the carried owner rows and create a local binding.
        let bindings: Vec<(Option<String>, String, String)> = {
            let sql = if portable {
                "select null, u.doc ->> '$.tokenIdentifier', u.id from users u
                 where json_type(u.doc, '$.tokenIdentifier') = 'text'
                   and exists (select 1 from members m
                     where m.doc ->> '$.userId' = u.id and m.doc ->> '$.role' = 'owner'
                       and coalesce(m.doc ->> '$.removed', 0) not in (1, 'true'))"
            } else {
                "select id, doc ->> '$.tokenIdentifier', doc ->> '$.userId' from deviceSignIns order by created"
            };
            let mut stmt = w.conn().prepare(sql)?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            rows.collect::<krnl_store::rusqlite::Result<_>>()?
        };
        let owns = |user: &str| -> Result<u64> {
            Ok(w.conn().query_row(
                &format!(
                    "select count(*) from {} where doc ->> '$.userId' = ?1 and doc ->> '$.role' = 'owner'
                     and coalesce(doc ->> '$.removed', 0) not in (1, 'true')",
                    Table::Members.name()
                ),
                [user],
                |r| r.get::<_, i64>(0),
            )? as u64)
        };
        let from = match &rebind.from {
            Some(from) => bindings
                .iter()
                .find(|(_, t, _)| t == from)
                .cloned()
                .with_context(|| format!("nobody signs in as {from} in this workspace"))?,
            None => {
                let mut owners = Vec::new();
                for b in &bindings {
                    if owns(&b.2)? > 0 {
                        owners.push(b.clone());
                    }
                }
                let candidates = if bindings.len() == 1 { bindings.clone() } else { owners };
                match candidates.as_slice() {
                    [one] => one.clone(),
                    [] => bail!("no sign-in owns a workspace here: name the one to move, --rebind-owner FROM:TO"),
                    many => bail!(
                        "more than one sign-in could be the owner ({}): name one, --rebind-owner FROM:TO",
                        many.iter().map(|b| b.1.as_str()).collect::<Vec<_>>().join(", ")
                    ),
                }
            }
        };
        let (row_id, from_token, user_id) = from;
        let workspaces = owns(&user_id)?;
        if row_id.is_some() && from_token == to {
            return Ok(Rebound { from: from_token, to, user_id, workspaces });
        }
        if let Some((_, _, other)) = bindings.iter().find(|(_, t, _)| *t == to) {
            ensure!(*other == user_id, "{to} already signs in another person here: nothing was changed");
        }
        let taken: Option<String> = w
            .conn()
            .query_row(
                &format!(
                    "select id from {} where doc ->> '$.tokenIdentifier' = ?1 and id != ?2 limit 1",
                    Table::Users.name()
                ),
                params![to, user_id],
                |r| r.get(0),
            )
            .optional()?;
        ensure!(taken.is_none(), "another person here already carries {to}: nothing was changed");
        ensure!(w.get(Table::Users, &user_id)?.is_some(), "the owner's account is missing from this workspace");
        if let Some(row_id) = row_id {
            w.delete(Table::DeviceSignIns, &row_id)?;
        }
        sign_in::bind(w, &to, &user_id, sign_in::Via::Import)?;
        w.patch(Table::Users, &user_id, crate::functions::fields(json!({ "tokenIdentifier": to })))?;
        Ok(Rebound { from: from_token, to, user_id, workspaces })
    })
}

// ----- Rebinding a person by email -----

/// Someone here with a given email.
struct Person {
    id: String,
    token: Option<String>,
    /// The WorkOS sign-in they already have, if any: on their row, or bound on this device.
    workos: Option<String>,
    /// They are in a workspace here.
    member: bool,
}

/// Everyone here whose email is `email` (any case), at most three.
fn people_with_email(r: &krnl_store::Read, email: &str) -> Result<Vec<Person>> {
    let email = email.trim();
    if email.is_empty() {
        return Ok(Vec::new());
    }
    let found: Vec<(String, Option<String>)> = {
        let mut stmt = r.conn().prepare(&format!(
            "select id, doc ->> '$.tokenIdentifier' from {} where lower(trim(doc ->> '$.email')) = lower(?1)
             order by id limit 3",
            Table::Users.name()
        ))?;
        let rows = stmt.query_map([email], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<krnl_store::rusqlite::Result<_>>()?
    };
    let mut people = Vec::new();
    for (id, token) in found {
        let bound: Option<String> = r
            .conn()
            .query_row(
                &format!(
                    "select doc ->> '$.tokenIdentifier' from {} where doc ->> '$.userId' = ?1
                     and doc ->> '$.tokenIdentifier' like 'workos|%' limit 1",
                    Table::DeviceSignIns.name()
                ),
                [&id],
                |r| r.get(0),
            )
            .optional()?;
        let workos = token.clone().filter(|t| t.starts_with("workos|")).or(bound);
        let member: bool = r.conn().query_row(
            &format!(
                "select exists(select 1 from {} where doc ->> '$.userId' = ?1
                 and coalesce(doc ->> '$.removed', 0) not in (1, 'true'))",
                Table::Members.name()
            ),
            [&id],
            |r| r.get(0),
        )?;
        people.push(Person { id, token, workos, member });
    }
    Ok(people)
}

/// The workspace move keeps user IDs, including when a verified WorkOS sign-in is rebound.
/// An email from an archive must agree with that person and cannot select a different account.
pub(crate) fn moved_user_matches(r: &krnl_store::Read, user_id: &str, email: &str) -> Result<bool> {
    Ok(matches!(people_with_email(r, email)?.as_slice(), [person] if person.id == user_id))
}

/// Make `to` the sign-in of `person`: bound to them here, and on their row.
fn give_sign_in(w: &krnl_store::Write, person: &Person, to: &str) -> Result<()> {
    sign_in::bind(w, to, &person.id, sign_in::Via::Import)?;
    if person.token.as_deref() != Some(to) {
        w.patch(Table::Users, &person.id, crate::functions::fields(json!({ "tokenIdentifier": to })))?;
    }
    Ok(())
}

/// A WorkOS sign-in no one here signs in as yet (`token`), whose email WorkOS says is verified: when
/// exactly one person here has that email, is in a workspace here, and has no WorkOS sign-in yet, the
/// sign-in becomes theirs, so someone moved from the legacy app keeps their account. Otherwise nothing
/// changes, and the sign-in goes on as it would (`users:ensure` makes a new account). Answers the person
/// it was given to.
pub fn bind_by_verified_email(store: &Store, token: &str, email: &str) -> Result<Option<String>> {
    if !token.starts_with("workos|") {
        return Ok(None);
    }
    store.write(|w| {
        if sign_in::bound_user(w, token)? != sign_in::Binding::Unbound {
            return Ok(None);
        }
        let people = people_with_email(w, email)?;
        let [person] = people.as_slice() else { return Ok(None) };
        if person.workos.is_some() || !person.member {
            return Ok(None);
        }
        give_sign_in(w, person, token)?;
        Ok(Some(person.id.clone()))
    })
}

/// `krnl-serve auth rebind --email E --to SIGN-IN`: the one person here with email `E` signs in as `to`
/// from now on (`workos|<user id>`, `token|<id>`, or `local`). Refused when no one or more than one person
/// has the email, when `to` already signs in someone else, or when the person already has another WorkOS
/// sign-in. Nothing is changed when it is refused.
pub fn rebind_email(store: &Store, email: &str, to: &str) -> Result<Rebound> {
    rebind_email_mode(store, email, to, false)
}

/// Give an active member another WorkOS sign-in while the core is stopped.
pub fn add_workos_sign_in(db: &Path, key: &[u8; 32], email: &str, to: &str) -> Result<Rebound> {
    rebind_email_mode(&open_auth_database(db, key)?, email, to, true)
}

fn rebind_email_mode(store: &Store, email: &str, to: &str, also: bool) -> Result<Rebound> {
    let to: Rebind = format!("auto:{to}")
        .parse()
        .map_err(|e: anyhow::Error| anyhow::anyhow!("{}", e.to_string().replace("--rebind-owner's TO", "--to")))?;
    ensure!(!also || to.to.starts_with("workos|"), "--also requires --to workos|ID");
    let to = if to.to == "local" { format!("local|{}", store.device()) } else { to.to };
    store.write(|w| {
        let people = people_with_email(w, email)?;
        let person = match people.as_slice() {
            [one] => one,
            [] => bail!("nobody here has the email {email:?}: nothing was changed"),
            _ => bail!("more than one person here has the email {email:?}: nothing was changed"),
        };
        if let sign_in::Binding::Bound { user_id, .. } = sign_in::bound_user(w, &to)? {
            ensure!(user_id == person.id, "{to} already signs in another person here: nothing was changed");
            ensure!(!also, "{email} already signs in with {to}: nothing was changed");
        }
        let taken: Option<String> = w
            .conn()
            .query_row(
                &format!(
                    "select id from {} where doc ->> '$.tokenIdentifier' = ?1 and id != ?2 limit 1",
                    Table::Users.name()
                ),
                params![to, person.id],
                |r| r.get(0),
            )
            .optional()?;
        ensure!(taken.is_none(), "another person here already carries {to}: nothing was changed");
        if also {
            let user = w.get(Table::Users, &person.id)?.context("the person's account is missing")?;
            ensure!(
                !crate::access::viewer_of(w, &user)?.memberships.is_empty(),
                "{email} is not an active member here: nothing was changed"
            );
            ensure!(person.token.as_deref() != Some(&to), "{email} already carries {to}: nothing was changed");
            sign_in::bind(w, &to, &person.id, sign_in::Via::Import)?;
        } else {
            if let Some(other) = person.workos.as_deref().filter(|t| *t != to && to.starts_with("workos|")) {
                bail!("{email} already signs in with {other}: nothing was changed");
            }
            give_sign_in(w, person, &to)?;
        }
        let workspaces: i64 = w.conn().query_row(
            &format!(
                "select count(*) from {} where doc ->> '$.userId' = ?1
                 and coalesce(doc ->> '$.removed', 0) not in (1, 'true')",
                Table::Members.name()
            ),
            [&person.id],
            |r| r.get(0),
        )?;
        Ok(Rebound {
            from: person.token.clone().unwrap_or_default(),
            to: to.clone(),
            user_id: person.id.clone(),
            workspaces: workspaces as u64,
        })
    })
}

pub(crate) fn open_auth_database(db: &Path, key: &[u8; 32]) -> Result<Store> {
    let lock = DbLock::take(db)?;
    lock.check_interrupted()?;
    ensure!(!krnl_keys::database_is_new(lock.path())?, "no workspace database at {}", db.display());
    // A normal local open would disable hosted journal compaction.
    Store::try_open_compacted(lock, key).map_err(|(_, error)| error)
}

/// Who signs in to the database at `db`, for `krnl-serve auth` (no core may have it open).
pub fn sign_ins(db: &Path, key: &[u8; 32]) -> Result<Value> {
    let store = open_auth_database(db, key)?;
    store.read(|r| {
        let mut stmt = r.conn().prepare(&format!(
            "select doc ->> '$.tokenIdentifier', doc ->> '$.userId', doc ->> '$.via' from {} order by created",
            Table::DeviceSignIns.name()
        ))?;
        let rows = stmt.query_map([], |r| {
            Ok(json!({ "tokenIdentifier": r.get::<_, String>(0)?, "userId": r.get::<_, String>(1)?, "via": r.get::<_, Option<String>>(2)? }))
        })?;
        Ok(Value::Array(rows.collect::<krnl_store::rusqlite::Result<_>>()?))
    })
}

pub mod bring_in;
#[cfg(test)]
pub(crate) mod tests;
