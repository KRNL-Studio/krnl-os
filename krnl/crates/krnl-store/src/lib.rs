//! The device's database: one SQLite file, encrypted page by page with SQLCipher (AES-256), under
//! a 256-bit key the OS keychain holds (krnl-keys). Without the key the file is noise: no table
//! names, no text. The write-ahead log is encrypted the same way.
//!
//! Reads run in a snapshot on one of a few reader connections, so a long read never blocks a write
//! and always sees one consistent moment. Writes run one at a time on the single writer, which makes
//! every write transaction serializable without retries.
//!
//! Every read notes what it read and every write what it wrote (`track`), by the same rules as
//! today's backend, so the API can tell each open window exactly which of its queries to run again.
//! Every write is also kept as field-level changes in the change log (`ops`), which is what sync
//! sends between devices.
//!
//! Listings walk rows with equal fields in creation order (`Read::scan`), or along a Convex index in
//! its own order (`Read::walk`, `index`), or a search index's matches best first (`Read::search`,
//! `search`).

mod docs;
mod index;
mod numbers;
mod ops;
mod schema;
mod search;
pub mod sign_in;
pub mod track;

use std::cell::RefCell;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{bail, Context, Result};
use krnl_core::{Clock, Hlc, Table};
use rusqlite::{Connection, OptionalExtension};

pub use docs::{refuse_nul, strip_nul, Doc, Order, Page, Tracked};
pub use index::{Cursor, Index, IndexRange};
pub use ops::{Op, TOMBSTONE};
pub use rusqlite;
pub use schema::{kept_field, KEPT_FIELDS};
pub use search::{SearchIndex, SearchQuery, SEARCH_LIMIT};
pub use track::Scopes;

/// A read-only snapshot of the database.
pub struct Read<'c> {
    conn: &'c Connection,
    reads: RefCell<Scopes>,
    /// The first error a walk met (a row it could not load), which ended that walk. The read or
    /// write then fails with it, so nothing acts on a walk that stopped short (`Tracked`).
    broken: RefCell<Option<anyhow::Error>>,
}

impl<'c> Read<'c> {
    fn new(conn: &'c Connection) -> Read<'c> {
        Read { conn, reads: RefCell::default(), broken: RefCell::default() }
    }

    pub fn conn(&self) -> &Connection {
        self.conn
    }

    /// Keeps the first error a walk met; later ones are what followed from it.
    pub(crate) fn walk_failed(&self, e: anyhow::Error) {
        let mut broken = self.broken.borrow_mut();
        if broken.is_none() {
            *broken = Some(e);
        }
    }

    /// What this snapshot has read so far, by scope and table.
    pub fn reads(&self) -> Scopes {
        self.reads.borrow().clone()
    }
}

/// A write transaction. Reads inside it see its own writes.
pub struct Write<'c> {
    read: Read<'c>,
    store: &'c Store,
    writes: RefCell<Scopes>,
    /// What to put back outside the database if the transaction does not commit (`on_rollback`).
    undo: RefCell<Vec<Box<dyn FnOnce()>>>,
    committed: std::cell::Cell<bool>,
}

impl Drop for Write<'_> {
    /// A transaction that did not commit (its function failed or panicked, or the commit failed)
    /// takes back what it changed outside the database.
    fn drop(&mut self) {
        if !self.committed.get() {
            for undo in self.undo.take().into_iter().rev() {
                // One that panics neither stops the rest nor, while a failed write unwinds, aborts.
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(undo)).ok();
            }
        }
    }
}

impl<'c> std::ops::Deref for Write<'c> {
    type Target = Read<'c>;
    fn deref(&self) -> &Read<'c> {
        &self.read
    }
}

impl<'c> Write<'c> {
    /// Tells the readers of `doc` that it changed, without writing it: a value worked out when the row is read (a
    /// formula, a rollup) changes when what it reads changes. Shared store code: any module may call it.
    /// TS: hub/server/engine/runtime.ts:1664 announceDatabaseRows and :1672 announceRelationSources.
    pub fn announce(&self, table: Table, doc: &Doc) -> Result<()> {
        track::note_write(self, table, None, Some(doc))
    }

    /// What this transaction has written so far, by scope and table.
    pub fn writes(&self) -> Scopes {
        self.writes.borrow().clone()
    }

    /// Run `undo` if this transaction does not commit, for what a write keeps outside the database
    /// (a total held in memory, say), so a rolled-back write leaves no trace there either. Each runs
    /// once, the last one asked for first, while the writer lock is still held: so before any other
    /// write can see what it puts back, and so it must not write to this store itself.
    pub fn on_rollback(&self, undo: impl FnOnce() + 'static) {
        self.undo.borrow_mut().push(Box::new(undo));
    }

    fn tick(&self) -> Hlc {
        self.store.clock.lock().unwrap().now()
    }

    /// A creation time later than every one this device has given, in milliseconds.
    fn created(&self) -> f64 {
        let mut last = self.store.last_created.lock().unwrap();
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0;
        // Rounded to a microsecond so it survives a trip through JSON and JavaScript unchanged.
        let next = ((now.max(*last + 0.001)) * 1000.0).round() / 1000.0;
        *last = next;
        next
    }
}

/// What `DbLock::take`'s refusal says after the database's path when another process holds the lock.
/// The desktop app tells the person by these words, so they change only together with it.
pub const ALREADY_OPEN: &str = "is already open in another KRNL OS window or process";

/// How a refusal to open a database that a newer build has written begins (`migrate`). The desktop
/// app tells the person by these words, so they change only together with it.
pub const WRITTEN_BY_NEWER: &str = "this database was written by a newer KRNL OS";

/// One process's hold on a database file, through `<db>.krnl-lock` (not `<db>.lock`, which
/// SQLite's own dot-file locking can use). A second process that asks for the same file is
/// refused, so two launches never make two keys for one database, and never hand out the same
/// clock stamps from two clocks. Take it before the key: the key is made on first launch.
pub struct DbLock {
    // Held only for its lock, which the OS releases when the file closes.
    _file: std::fs::File,
}

impl DbLock {
    pub fn take(db: &Path) -> Result<DbLock> {
        let mut name = db.as_os_str().to_owned();
        name.push(".krnl-lock");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&name)
            .with_context(|| format!("opening {}", Path::new(&name).display()))?;
        match file.try_lock() {
            Ok(()) => Ok(DbLock { _file: file }),
            Err(std::fs::TryLockError::WouldBlock) => {
                bail!("{} {ALREADY_OPEN}", db.display())
            }
            Err(std::fs::TryLockError::Error(e)) => Err(e).with_context(|| format!("locking {}", db.display())),
        }
    }
}

pub struct Store {
    _lock: DbLock,
    path: PathBuf,
    key: [u8; 32],
    device: String,
    clock: Mutex<Clock>,
    last_created: Mutex<f64>,
    writer: Mutex<Connection>,
    readers: Mutex<Vec<Connection>>,
}

const MAX_IDLE_READERS: usize = 4;

impl Store {
    /// Open (or create) the database at `path` with `key`. Fails if the file exists and the key is
    /// wrong, or if another process has it open.
    pub fn open(path: &Path, key: &[u8; 32]) -> Result<Store> {
        Store::open_locked(DbLock::take(path)?, path, key)
    }

    /// Open the database whose lock the caller already holds.
    pub fn open_locked(lock: DbLock, path: &Path, key: &[u8; 32]) -> Result<Store> {
        let writer = connect(path, key)?;
        migrate(&writer)?;
        let device = device_id(&writer)?;
        let device_number = u64::from_str_radix(&device, 16)?;
        let mut clock = Clock::new(device_number);
        // Never hand out a clock reading below one already in the log (the wall clock may have gone back).
        let newest: Option<String> = writer.query_row("select max(hlc) from ops", [], |r| r.get(0))?;
        if let Some(h) = newest.as_deref().and_then(Hlc::decode) {
            clock.observe(h);
        }
        // The newest creation time in any table, so a row made after a restart sorts after every other.
        let union = Table::ALL
            .iter()
            .map(|t| format!("select max(created) c from {}", t.name()))
            .collect::<Vec<_>>()
            .join(" union all ");
        let last_created: f64 = writer
            .query_row(&format!("select max(c) from ({union})"), [], |r| r.get::<_, Option<f64>>(0))?
            .unwrap_or(0.0);
        Ok(Store {
            _lock: lock,
            path: path.to_owned(),
            key: *key,
            device,
            clock: Mutex::new(clock),
            last_created: Mutex::new(last_created),
            writer: Mutex::new(writer),
            readers: Mutex::new(Vec::new()),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// This device's id in the change log (64 random bits, hex).
    pub fn device(&self) -> &str {
        &self.device
    }

    /// Run `f` in a read-only snapshot.
    pub fn read<T>(&self, f: impl FnOnce(&Read) -> Result<T>) -> Result<T> {
        self.read_tracked(f).map(|(v, _)| v)
    }

    /// Run `f` in a read-only snapshot, and say what it read. A walk that met a row it could not load
    /// fails the read with that error, whatever `f` made of the rows before it: a partial answer is
    /// never given as the whole one. TS: a failed query throws.
    pub fn read_tracked<T>(&self, f: impl FnOnce(&Read) -> Result<T>) -> Result<(T, Scopes)> {
        let conn = match self.readers.lock().unwrap().pop() {
            Some(c) => c,
            None => connect(&self.path, &self.key)?,
        };
        conn.execute_batch("begin deferred")?;
        let read = Read::new(&conn);
        let out = f(&read);
        let reads = read.reads.into_inner();
        let out = match read.broken.into_inner() {
            Some(e) => Err(e),
            None => out,
        };
        // A read transaction has nothing to keep, so it always ends with a rollback.
        let ended = conn.execute_batch("rollback");
        if ended.is_ok() {
            let mut idle = self.readers.lock().unwrap();
            if idle.len() < MAX_IDLE_READERS {
                idle.push(conn);
            }
        }
        out.map(|v| (v, reads))
    }

    /// Run `f` in a write transaction, committed if it returns Ok and rolled back otherwise.
    pub fn write<T>(&self, f: impl FnOnce(&Write) -> Result<T>) -> Result<T> {
        self.write_tracked(f).map(|(v, _)| v)
    }

    /// Run `f` in a write transaction, and say what it wrote once it has committed. A walk inside it
    /// that met a row it could not load rolls the whole write back with that error, even when `f`
    /// returned Ok: what it changed was decided on a walk that stopped short (a removal that missed
    /// a key, say). TS: a failed query throws and the mutation rolls back.
    pub fn write_tracked<T>(&self, f: impl FnOnce(&Write) -> Result<T>) -> Result<(T, Scopes)> {
        let conn = self.writer.lock().unwrap_or_else(|e| e.into_inner());
        // A write that panicked or failed to commit can leave its transaction open: end it first.
        if !conn.is_autocommit() {
            conn.execute_batch("rollback").ok();
        }
        conn.execute_batch("begin immediate")?;
        let w = Write {
            read: Read::new(&conn),
            store: self,
            writes: RefCell::default(),
            undo: RefCell::default(),
            committed: std::cell::Cell::new(false),
        };
        let ran = f(&w);
        let ran = match w.read.broken.take() {
            Some(e) => Err(e),
            None => ran,
        };
        match ran {
            Ok(v) => {
                let writes = w.writes.take();
                // A commit that errs is taken as not made, and its undo runs: SQLite then rolls back
                // or leaves the transaction for the next write to roll back. Only a WAL hook could
                // fail after committing, and the store installs none.
                conn.execute_batch("commit")?;
                w.committed.set(true);
                Ok((v, writes))
            }
            Err(e) => {
                conn.execute_batch("rollback").ok();
                Err(e)
            }
        }
    }
}

fn connect(path: &Path, key: &[u8; 32]) -> Result<Connection> {
    let conn = Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
    // A raw key (x'..'): no passphrase derivation, the key from the keychain is already random.
    conn.execute_batch(&format!("pragma key = \"x'{}'\";", hex::encode(key)))?;
    // Any read fails here when the key is wrong ("file is not a database").
    conn.query_row("select count(*) from sqlite_master", [], |r| r.get::<_, i64>(0))
        .context("the database key does not open this file")?;
    // `synchronous = full` syncs the log on every commit: a write the UI was told succeeded survives
    // a power cut.
    conn.execute_batch(
        "pragma journal_mode = wal;
         pragma synchronous = full;
         pragma foreign_keys = on;
         pragma busy_timeout = 5000;
         pragma temp_store = memory;",
    )?;
    // The search indexes' triggers call it on every write (search.rs).
    search::register(&conn)?;
    Ok(conn)
}

/// `user_version` once migrations are recorded by name. A build from before that counted them in
/// `user_version` (1 to 3) and refuses a file above its count, so it never misreads this one.
const NAMED: i64 = 1000;

/// Runs every migration this database has not run yet, each with its record in one transaction.
fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "create table if not exists migrations (name text primary key, at real not null) without rowid",
    )?;
    let version: i64 = conn.query_row("pragma user_version", [], |r| r.get(0))?;
    match version {
        0 | NAMED => {}
        // Made before migrations had names: it ran the first `version` of the slice's.
        1..=3 => {
            conn.execute_batch("begin immediate")?;
            let counted = schema::counted().iter().take(version as usize);
            for m in counted {
                conn.execute("insert or ignore into migrations (name, at) values (?1, ?2)", (m.name, now_ms()))?;
            }
            conn.execute_batch(&format!("pragma user_version = {NAMED}; commit"))?;
        }
        _ => bail!("{WRITTEN_BY_NEWER} (schema {version})"),
    }
    let ran: HashSet<String> =
        conn.prepare("select name from migrations")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
    let known: HashSet<&str> = schema::migrations().map(|m| m.name).collect();
    if let Some(name) = ran.iter().find(|n| !known.contains(n.as_str())) {
        bail!("{WRITTEN_BY_NEWER} (it has run {name}, which this build does not know)");
    }
    for m in schema::migrations().filter(|m| !ran.contains(m.name)) {
        conn.execute_batch("begin immediate")?;
        let done = (|| -> Result<()> {
            conn.execute_batch(schema::deletions::sql(conn, m)?)?;
            sign_in::adopt(conn, m.name, !ran.is_empty())?;
            match m.name {
                schema::normalize_text::NAME => schema::normalize_text::run(conn)?,
                schema::normalize_text::SKIP_KEYS => ops::ignore_legacy_nul_keys(conn)?,
                _ => {}
            }
            conn.execute("insert into migrations (name, at) values (?1, ?2)", (m.name, now_ms()))?;
            Ok(())
        })();
        if let Err(e) = done {
            conn.execute_batch("rollback")?;
            return Err(e).with_context(|| format!("migration {}", m.name));
        }
        conn.execute_batch("commit")?;
    }
    if version != NAMED {
        conn.execute_batch(&format!("pragma user_version = {NAMED}"))?;
    }
    Ok(())
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// The device's id, made on first open.
fn device_id(conn: &Connection) -> Result<String> {
    let found: Option<String> =
        conn.query_row("select value from meta where key = 'device'", [], |r| r.get(0)).optional()?;
    if let Some(d) = found {
        return Ok(d);
    }
    let d = format!("{:016x}", rand::random::<u64>());
    conn.execute("insert into meta (key, value) values ('device', ?1)", [&d])?;
    Ok(d)
}

#[cfg(test)]
pub(crate) fn temp_db(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("krnl-store-test-{}-{}-{}", std::process::id(), name, rand::random::<u32>()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("krnl.db")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_is_unreadable_without_the_key() {
        let path = temp_db("encrypted");
        let key = [7u8; 32];
        let store = Store::open(&path, &key).unwrap();
        store.write(|w| Ok(w.conn().execute("create table secrets (body text)", [])?)).unwrap();
        store.write(|w| Ok(w.conn().execute("insert into secrets values ('the launch is on friday')", [])?)).unwrap();
        drop(store);
        let bytes = std::fs::read(&path).unwrap();
        let wal = std::fs::read(path.with_extension("db-wal")).unwrap_or_default();
        for file in [&bytes, &wal] {
            assert!(!file.windows(6).any(|w| w == b"friday"), "plaintext on disk");
            assert!(!file.windows(7).any(|w| w == b"secrets"), "table name on disk");
        }
        assert!(Store::open(&path, &[8u8; 32]).is_err(), "a wrong key opened it");
        let again = Store::open(&path, &key).unwrap();
        let body: String =
            again.read(|r| Ok(r.conn().query_row("select body from secrets", [], |row| row.get(0))?)).unwrap();
        assert_eq!(body, "the launch is on friday");
    }

    #[test]
    fn a_database_is_open_in_one_process_at_a_time() {
        let path = temp_db("lock");
        let key = [3u8; 32];
        let first = Store::open(&path, &key).unwrap();
        let second = Store::open(&path, &key).err().expect("a second open while the first holds it");
        assert!(second.to_string().contains("already open"), "{second}");
        // Taken before the key, as the apps do, it is refused the same way.
        assert!(DbLock::take(&path).is_err());
        drop(first);
        Store::open(&path, &key).unwrap();
    }

    #[test]
    fn upgrading_saved_revisions_does_not_build_the_retired_file_index() {
        for had_index in [false, true] {
            let path = temp_db("retired-revision-file-index");
            let key = [7u8; 32];
            let store = Store::open(&path, &key).unwrap();
            store
                .write(|w| {
                    w.conn().execute_batch(
                        "insert into docRevisions (id, created, doc) values (
                        'revision', 1, '{\"workspaceId\":\"workspace\",\"docId\":\"doc\",\"markdown\":\"Saved text\"}'
                     );
                     delete from migrations where name in (
                        'docs/003-revision-files', 'docs/004-retire-revision-file-text-index'
                     );",
                    )?;
                    if had_index {
                        w.conn().execute_batch(
                            "insert into migrations (name, at) values ('docs/003-revision-files', 1);
                         create table docRevisionFiles (revisionId text);
                         create trigger docRevisionFiles_insert after insert on docRevisions begin select 1; end;
                         create trigger docRevisionFiles_update after update on docRevisions begin select 1; end;",
                        )?;
                    }
                    Ok(())
                })
                .unwrap();
            drop(store);

            let conn = connect(&path, &key).unwrap();
            conn.create_scalar_function(
                "krnl_revision_file_ids",
                1,
                rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                |_| -> rusqlite::Result<String> {
                    panic!("historical revisions were scanned while opening the store");
                },
            )
            .unwrap();
            migrate(&conn).unwrap();
            let markdown: String =
                conn.query_row("select doc ->> '$.markdown' from docRevisions", [], |r| r.get(0)).unwrap();
            assert_eq!(markdown, "Saved text");
            let indexes: i64 = conn
                .query_row("select count(*) from sqlite_master where name like 'docRevisionFiles%'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(indexes, 0);
        }
    }

    /// The names of the migrations a database has run.
    /// Every migration's name, in the order `ran` lists them.
    fn every_migration() -> Vec<String> {
        let mut all: Vec<String> = schema::migrations().map(|m| m.name.to_owned()).collect();
        all.sort();
        all
    }

    fn ran(store: &Store) -> Vec<String> {
        store
            .read(|r| {
                let mut q = r.conn().prepare("select name from migrations order by name")?;
                let names = q.query_map([], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
                Ok(names)
            })
            .unwrap()
    }

    fn user_version(store: &Store) -> i64 {
        store.read(|r| Ok(r.conn().query_row("pragma user_version", [], |row| row.get(0))?)).unwrap()
    }

    /// A database the slice's runner made, which counted migrations in `user_version`, records what
    /// it ran by name and gains the rest over the rows it holds.
    #[test]
    fn a_database_from_before_names_gains_the_rest() {
        let path = temp_db("migrate");
        let key = [5u8; 32];
        {
            let conn = connect(&path, &key).unwrap();
            for (i, m) in schema::counted()[..2].iter().enumerate() {
                conn.execute_batch(&format!("begin; {}; pragma user_version = {}; commit;", m.sql, i + 1)).unwrap();
            }
            for (id, rank) in [("b", 2048), ("a", 1024)] {
                conn.execute("insert into issues (id, created, doc) values (?1, 1, json_object('projectId', 'p', 'status', 'todo', 'rank', ?2))", rusqlite::params![id, rank]).unwrap();
            }
        }
        let store = Store::open(&path, &key).unwrap();
        assert_eq!(ran(&store), every_migration());
        assert_eq!(user_version(&store), NAMED);
        let range = Index::get(krnl_core::Table::Issues, "by_projectId_and_status_and_rank")
            .unwrap()
            .eq("projectId", "p")
            .eq("status", "todo");
        let anyone = krnl_core::Viewer { user_id: "u".into(), memberships: Default::default() };
        let ids: Vec<String> = store
            .read(|r| {
                Ok(r.walk(&range, Order::Asc, None)?
                    .visible_page(&anyone, &|_: &krnl_core::Viewer, _: &Doc| true, 10)
                    .0
                    .into_iter()
                    .map(|d| d.get()["_id"].as_str().unwrap().to_owned())
                    .collect())
            })
            .unwrap();
        assert_eq!(ids, vec!["a", "b"]);
    }

    #[test]
    fn a_new_database_runs_every_migration_once() {
        let path = temp_db("fresh");
        let key = [6u8; 32];
        let store = Store::open(&path, &key).unwrap();
        assert_eq!(ran(&store), every_migration());
        assert_eq!(user_version(&store), NAMED);
        let first: Vec<f64> = store
            .read(|r| {
                Ok(r.conn()
                    .prepare("select at from migrations order by name")?
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .unwrap();
        drop(store);
        let again = Store::open(&path, &key).unwrap();
        let second: Vec<f64> = again
            .read(|r| {
                Ok(r.conn()
                    .prepare("select at from migrations order by name")?
                    .query_map([], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .unwrap();
        assert_eq!(first, second, "a migration ran twice");
    }

    #[test]
    fn a_database_from_a_newer_build_is_refused() {
        let key = [9u8; 32];
        let unknown = temp_db("newer-name");
        Store::open(&unknown, &key)
            .unwrap()
            .write(|w| {
                Ok(w.conn().execute("insert into migrations (name, at) values ('later/001-something', 0)", [])?)
            })
            .unwrap();
        let e = Store::open(&unknown, &key).err().expect("opened a database with a migration it does not know");
        assert!(e.to_string().contains("it has run later/001-something, which this build does not know"), "{e}");

        let counted = temp_db("newer-count");
        connect(&counted, &key).unwrap().execute_batch("pragma user_version = 4").unwrap();
        let e = Store::open(&counted, &key).err().expect("opened a database counted past the slice");
        assert!(e.to_string().contains("newer KRNL OS (schema 4)"), "{e}");
    }

    #[test]
    fn a_failed_write_leaves_nothing() {
        let store = Store::open(&temp_db("rollback"), &[1u8; 32]).unwrap();
        store.write(|w| Ok(w.conn().execute("create table t (x)", [])?)).unwrap();
        let r: Result<()> = store.write(|w| {
            w.conn().execute("insert into t values (1)", [])?;
            bail!("no")
        });
        assert!(r.is_err());
        let n: i64 = store.read(|r| Ok(r.conn().query_row("select count(*) from t", [], |row| row.get(0))?)).unwrap();
        assert_eq!(n, 0);
    }

    #[test]
    fn what_a_write_asks_to_undo_runs_only_when_it_does_not_commit_last_first() {
        let store = Store::open(&temp_db("on-rollback"), &[1u8; 32]).unwrap();
        let undone = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let note = |what: &'static str| {
            let undone = std::sync::Arc::clone(&undone);
            move || undone.lock().unwrap().push(what)
        };
        store
            .write(|w| {
                w.on_rollback(note("committed"));
                Ok(())
            })
            .unwrap();
        assert!(undone.lock().unwrap().is_empty());
        let failed: Result<()> = store.write(|w| {
            w.on_rollback(note("first"));
            w.on_rollback(note("second"));
            bail!("no")
        });
        assert!(failed.is_err());
        assert_eq!(*undone.lock().unwrap(), ["second", "first"]);
        // A panic inside the write undoes too, and the next write still runs.
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            store.write(|w| -> Result<()> {
                w.on_rollback(note("panicked"));
                panic!("in the write")
            })
        }));
        assert!(panicked.is_err());
        assert_eq!(undone.lock().unwrap().last(), Some(&"panicked"));
        // An undo that panics does not stop the ones asked for before it.
        let failed: Result<()> = store.write(|w| {
            w.on_rollback(note("before a panic"));
            w.on_rollback(|| panic!("in an undo"));
            bail!("no")
        });
        assert!(failed.is_err());
        assert_eq!(undone.lock().unwrap().last(), Some(&"before a panic"));
        store.write(|_| Ok(())).unwrap();
    }
}
