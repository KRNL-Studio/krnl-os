use std::collections::HashMap;
use std::io::Write as _;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};

use anyhow::{ensure, Result};
use rusqlite::backup::{Backup, StepResult};
use rusqlite::trace::{StmtRef, TraceEvent, TraceEventCodes};
use rusqlite::{Connection, StatementStatus};

use crate::{configure_connection, connect_with_sync, migrate, open_sqlite, DbLock, Read, Store, SyncMode};

pub use tempfile::TempDir;

/// Disable SQLite's allocation statistics in a unit test executable. The counters take a
/// process-wide mutex on allocation and free, even for tests using separate database files.
///
/// # Safety
///
/// Call during process startup, before SQLite is initialised and before any thread can use it.
pub unsafe fn disable_sqlite_memory_accounting() {
    use rusqlite::ffi::{sqlite3_config, SQLITE_CONFIG_MEMSTATUS, SQLITE_OK};

    // SAFETY: The caller guarantees exclusive access before SQLite starts. MEMSTATUS takes an int.
    let status = unsafe { sqlite3_config(SQLITE_CONFIG_MEMSTATUS, 0) };
    assert_eq!(status, SQLITE_OK, "configure SQLite allocation statistics before initialisation");
}

/// Let this process open as many files as the system lets it ask for. Each test has its own encrypted database
/// and connections, so a machine with many cores passes the 1,024 a Linux shell starts with, and the whole run
/// is lost. A Mac's shell allows enough.
pub fn allow_many_open_files() {
    #[cfg(target_os = "linux")]
    {
        let mut limit = open_file_limit();
        limit.rlim_cur = limit.rlim_max;
        // SAFETY: `limit` is a valid rlimit, and asking for no more than the hard limit is always allowed.
        assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) }, 0, "raise the open file limit");
    }
}

#[cfg(target_os = "linux")]
fn open_file_limit() -> libc::rlimit {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: getrlimit only writes to `limit`.
    assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) }, 0, "read the open file limit");
    limit
}

/// Make a workspace as the version before the counted search words left it, with its search words still to be moved.
pub fn before_counted_words(path: &Path, key: &[u8; 32]) {
    let conn = crate::connect(path, key).unwrap();
    conn.execute_batch("begin").unwrap();
    crate::search::words::begin_old(&conn).unwrap();
    conn.execute_batch(&format!("pragma user_version = {}; commit", crate::NAMED)).unwrap();
}

/// A child process stopped between its fork and its program, holding the copy of every descriptor that
/// this process had open at the fork. Any child started from another thread is in that state for a
/// moment, which a busy machine can stretch. Dropping it lets the child run `true` and waits for it.
#[cfg(unix)]
pub struct ForkedChild {
    go: Option<std::io::PipeWriter>,
    spawner: Option<std::thread::JoinHandle<std::io::Result<std::process::ExitStatus>>>,
}

#[cfg(unix)]
impl ForkedChild {
    pub fn start() -> ForkedChild {
        use std::io::{Read as _, Write as _};
        use std::os::fd::{AsRawFd as _, FromRawFd as _, OwnedFd};
        use std::os::unix::process::CommandExt as _;

        let (mut forked, forked_tx) = std::io::pipe().expect("make a pipe");
        let (go_rx, go) = std::io::pipe().expect("make a pipe");
        let go_fd = go.as_raw_fd();
        let mut command = std::process::Command::new("true");
        // SAFETY: the child only closes a descriptor, writes one byte and reads one: plain system calls
        // that are safe between a fork and an exec. `go_fd` is the child's own copy of `go`.
        unsafe {
            command.pre_exec(move || {
                // Its own copy of the write end goes, so the read ends if this process dies first.
                drop(OwnedFd::from_raw_fd(go_fd));
                (&forked_tx).write_all(&[1])?;
                (&go_rx).read_exact(&mut [0])
            });
        }
        // `status` returns only once the child has run its program, so it waits on its own thread.
        let spawner = std::thread::spawn(move || command.status());
        forked.read_exact(&mut [0]).expect("the child forks");
        ForkedChild { go: Some(go), spawner: Some(spawner) }
    }
}

#[cfg(unix)]
impl Drop for ForkedChild {
    fn drop(&mut self) {
        use std::io::Write as _;
        if let Some(go) = self.go.take() {
            (&go).write_all(&[1]).ok();
        }
        if let Some(spawner) = self.spawner.take() {
            let status = spawner.join().expect("the spawning thread");
            if !std::thread::panicking() {
                assert!(status.expect("run the child").success());
            }
        }
    }
}

thread_local! {
    pub(crate) static DECODED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// What `f` returns, and how many bytes of rows this thread read out of the store as documents while it ran.
pub fn decoded<T>(f: impl FnOnce() -> T) -> (T, usize) {
    let before = DECODED.with(std::cell::Cell::get);
    let out = f();
    (out, DECODED.with(std::cell::Cell::get) - before)
}

/// What `f` returns, and how many pages of the database file it looked at, in SQLite's memory or not. The read owns its
/// connection, so nothing else is counted.
pub fn pages_looked_at<T>(r: &Read, f: impl FnOnce() -> T) -> (T, i32) {
    use rusqlite::ffi::{sqlite3_db_status, SQLITE_DBSTATUS_CACHE_HIT, SQLITE_DBSTATUS_CACHE_MISS};
    let since_last = || {
        [SQLITE_DBSTATUS_CACHE_HIT, SQLITE_DBSTATUS_CACHE_MISS].into_iter().fold(0, |sum, what| {
            let (mut now, mut most) = (0, 0);
            // SAFETY: the connection is open while the read is, and both counts are ours to write.
            unsafe { sqlite3_db_status(r.conn().handle(), what, &mut now, &mut most, 1) };
            sum + now
        })
    };
    since_last();
    let out = f();
    (out, since_last())
}

/// The statements `f` ran that stepped through a whole table or a whole index, as SQLite itself counts them.
/// It counts steps from one row to the next, so a table needs two rows to show up here.
pub fn full_scans(store: &Store, f: impl FnOnce(&Read) -> Result<()>) -> Result<Vec<String>> {
    finished(store, |s| s.get_status(StatementStatus::FullscanStep) > 0, f)
}

/// Every statement `f` ran, in order, for a test that a read of many rows does not ask about each.
pub fn statements(store: &Store, f: impl FnOnce(&Read) -> Result<()>) -> Result<Vec<String>> {
    finished(store, |_| true, f)
}

/// Every statement `f` ran that had to be compiled for it: for the first time, or again because of a new value.
pub fn compiled(store: &Store, f: impl FnOnce(&Read) -> Result<()>) -> Result<Vec<String>> {
    finished(store, |s| s.get_status(StatementStatus::Run) <= 1 || s.get_status(StatementStatus::RePrepare) > 0, f)
}

fn finished(store: &Store, pick: fn(&StmtRef) -> bool, f: impl FnOnce(&Read) -> Result<()>) -> Result<Vec<String>> {
    let mut conn = connect_with_sync(&store.path, &store.key, store.sync_mode)?;
    conn.execute_batch("begin deferred")?;
    let found = Arc::new(Mutex::new(vec![]));
    let seen = found.clone();
    let finished = move |e: TraceEvent| {
        if let TraceEvent::Profile(s, _) = e {
            if pick(&s) {
                seen.lock().unwrap().push(s.sql().into_owned());
            }
        }
    };
    conn.trace_v2(TraceEventCodes::SQLITE_TRACE_PROFILE, Some(finished))?;
    f(&Read::new(&conn, store.record_legacy_ops))?;
    let found = std::mem::take(&mut *found.lock().unwrap());
    conn.execute_batch("rollback")?;
    Ok(found)
}

/// Create a test directory that is removed on drop. Set KRNL_KEEP_TEST_DIRS=1 to inspect it afterwards.
pub fn test_dir(prefix: &str) -> TempDir {
    test_dir_in(prefix, &std::env::temp_dir())
}

/// Create a test directory under a caller-selected root, for fixtures that need more space.
pub fn test_dir_in(prefix: &str, root: &Path) -> TempDir {
    std::fs::create_dir_all(root).expect("create test directory root");
    let keep = std::env::var_os("KRNL_KEEP_TEST_DIRS").is_some_and(|value| value == "1");
    make_test_dir(prefix, root, keep)
}

fn make_test_dir(prefix: &str, root: &Path, keep: bool) -> TempDir {
    tempfile::Builder::new().prefix(prefix).disable_cleanup(keep).tempdir_in(root).expect("create test directory")
}

impl Store {
    /// Open a disposable fixture using the supplied encryption key and without disk syncs.
    /// A new file starts with this build's migrated schema and its own device and sealing key.
    /// Use `Store::open` to exercise production migrations or durability.
    pub fn open_for_test(path: &Path, key: &[u8; 32]) -> Result<Self> {
        let lock = DbLock::take(path)?;
        lock.check_interrupted()?;
        let fresh = !path.try_exists()?;
        if fresh {
            let directory = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
            let mut file = tempfile::NamedTempFile::new_in(directory)?;
            file.write_all(&template(key)?)?;
            file.persist_noclobber(path)?;
        }
        let opened = Self::try_open_with(lock, key, SyncMode::Off, super::JournalMode::Full, false, |path| {
            let conn = connect_with_sync(path, key, SyncMode::Off)?;
            if fresh {
                conn.execute("insert into productSealingKey values (1, randomblob(32))", [])?;
            } else {
                migrate(&conn)?;
            }
            Ok(conn)
        });
        opened.map_err(|(_lock, error)| {
            if fresh {
                // SQLite closes the writer and its sidecars before the new file is removed.
                let _ = std::fs::remove_file(path);
            }
            error
        })
    }
}

#[derive(Default)]
struct Templates {
    /// This build's schema, migrated once for the process.
    schema: Option<Connection>,
    /// The same database as the bytes of a file, encrypted with each key a test has used.
    files: HashMap<[u8; 32], Arc<[u8]>>,
}

static TEMPLATES: LazyLock<Mutex<Templates>> = LazyLock::new(Mutex::default);

/// The file a new fixture with `key` starts as. Encrypting its pages takes far longer than writing them, so each
/// key's are encrypted once. The lock is held for that alone: the callers write their own files at the same time.
fn template(key: &[u8; 32]) -> Result<Arc<[u8]>> {
    let mut templates = TEMPLATES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(file) = templates.files.get(key) {
        return Ok(file.clone());
    }
    if templates.schema.is_none() {
        let conn = open_sqlite(Path::new(":memory:"), Default::default())?;
        // SQLCipher needs the same page size and codec reserve on both sides of a page copy.
        // This key only configures the in-memory source. The destination has the caller's key.
        configure_connection(&conn, &[0; 32], SyncMode::Off)?;
        migrate(&conn)?;
        conn.execute("delete from productSealingKey", [])?;
        templates.schema = Some(conn);
    }
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("template.db");
    let mut conn = connect_with_sync(&path, key, SyncMode::Off)?;
    let step = Backup::new(templates.schema.as_ref().unwrap(), &mut conn)?.step(-1)?;
    ensure!(matches!(step, StepResult::Done), "test database template copy did not finish");
    // Closing the only connection folds the log into the file.
    conn.close().map_err(|(_conn, error)| error)?;
    ensure!(!dir.path().join("template.db-wal").try_exists()?, "the test database template still has a log");
    let file: Arc<[u8]> = std::fs::read(&path)?.into();
    templates.files.insert(*key, file.clone());
    Ok(file)
}

#[cfg(test)]
mod tests {
    use krnl_core::Table;

    use super::*;

    ctor::declarative::ctor! {
        #[ctor(unsafe)]
        fn configure_sqlite_for_unit_tests() {
            // SAFETY: This runs in the unit test executable before the test harness.
            unsafe { disable_sqlite_memory_accounting() };
            allow_many_open_files();
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn unit_tests_may_open_as_many_files_as_the_system_allows() {
        let limit = open_file_limit();
        assert_eq!(limit.rlim_cur, limit.rlim_max);
    }

    #[test]
    fn unit_tests_disable_sqlite_allocation_statistics() {
        let conn = open_sqlite(Path::new(":memory:"), Default::default()).unwrap();
        conn.execute_batch("create table fixture (id integer primary key)").unwrap();
        // SAFETY: SQLite supports querying its allocation count concurrently.
        assert_eq!(unsafe { rusqlite::ffi::sqlite3_memory_used() }, 0);
    }

    #[test]
    fn test_directories_are_removed_during_unwind_and_can_be_kept() {
        let root = tempfile::tempdir().unwrap();
        let dir = make_test_dir("krnl-cleanup-", root.path(), false);
        let path = dir.path().to_owned();
        std::fs::write(path.join("fixture"), b"data").unwrap();
        let result = std::panic::catch_unwind(move || {
            let _dir = dir;
            panic!("test failure");
        });
        assert!(result.is_err());
        assert!(!path.exists());

        let kept = make_test_dir("krnl-kept-", root.path(), true);
        let path = kept.path().join("fixture");
        std::fs::write(&path, b"data").unwrap();
        drop(kept);
        assert_eq!(std::fs::read(path).unwrap(), b"data");
    }

    fn sealing_key(store: &Store) -> [u8; 32] {
        store.read(|r| Ok(r.conn().query_row("select secret from productSealingKey", [], |row| row.get(0))?)).unwrap()
    }

    #[test]
    fn test_stores_are_independent_and_use_the_supplied_key() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.db");
        let b = dir.path().join("b.db");
        let key = [7; 32];
        let other_key = [8; 32];
        let first = Store::open_for_test(&a, &key).unwrap();
        let second = Store::open_for_test(&b, &other_key).unwrap();
        let device = first.device().to_owned();
        assert_ne!(device, second.device());
        let first_sealing_key = sealing_key(&first);
        assert_ne!(first_sealing_key, sealing_key(&second));
        first.write(|w| Ok(w.conn().execute("insert into meta values ('test-only', 'first')", [])?)).unwrap();
        let find = |store: &Store| {
            store
                .read(|r| {
                    Ok(r.conn()
                        .query_row("select count(*) from meta where key = 'test-only'", [], |r| r.get::<_, u32>(0))?)
                })
                .unwrap()
        };
        assert_eq!(find(&second), 0);
        drop(first);
        assert!(Store::open_for_test(&a, &other_key).is_err());
        let reopened = Store::open_for_test(&a, &key).unwrap();
        assert_eq!(reopened.device(), device);
        assert_eq!(sealing_key(&reopened), first_sealing_key);
        assert_eq!(find(&reopened), 1);
        drop(second);
        assert!(Store::open(&b, &[0; 32]).is_err());
        let production = Store::open(&b, &other_key).unwrap();
        assert_eq!(find(&production), 0);
    }

    /// Fixtures with one key start as copies of the same file. What one writes must reach no other, made before or after.
    #[test]
    fn fixtures_with_one_key_start_alike_and_stay_apart() {
        let dir = tempfile::tempdir().unwrap();
        let key = [21; 32];
        let open = |name: &str| Store::open_for_test(&dir.path().join(name), &key).unwrap();
        let schema = |store: &Store| -> Vec<String> {
            let sql = "select type || ' ' || name || ' ' || coalesce(sql, '') from sqlite_schema order by 1";
            store
                .read(|r| Ok(r.conn().prepare(sql)?.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?))
                .unwrap()
        };
        let rows = |store: &Store| -> i64 {
            store.read(|r| Ok(r.conn().query_row("select count(*) from fixture", [], |row| row.get(0))?)).unwrap()
        };
        let tables = |store: &Store| schema(store).iter().filter(|line| line.contains(" fixture ")).count();

        let (first, second) = (open("first.db"), open("second.db"));
        let made = Store::open(&dir.path().join("made.db"), &key).unwrap();
        assert_eq!(schema(&first), schema(&made));
        assert_ne!(first.device(), second.device());
        assert_ne!(sealing_key(&first), sealing_key(&second));
        first
            .write(|w| Ok(w.conn().execute_batch("create table fixture (n); insert into fixture values (1)")?))
            .unwrap();
        assert_eq!(rows(&first), 1);
        assert_eq!((tables(&second), tables(&open("third.db"))), (0, 0));
        assert_eq!(schema(&second), schema(&made));
    }

    #[test]
    fn only_fixture_connections_disable_syncs() {
        let (_dir, path) = crate::temp_db("fixture-sync");
        let key = [7; 32];
        let sync = |store: &Store| {
            let pragma = |conn: &Connection| conn.pragma_query_value(None, "synchronous", |row| row.get::<_, i64>(0));
            (store.read(|r| Ok(pragma(r.conn())?)).unwrap(), pragma(&store.writer.lock().unwrap()).unwrap())
        };
        let store = Store::open_for_test(&path, &key).unwrap();
        assert_eq!(sync(&store), (0, 0));
        drop(store);
        let store = Store::open(&path, &key).unwrap();
        assert_eq!(sync(&store), (2, 2));
    }

    #[test]
    fn full_scans_tells_a_seek_from_a_scan() {
        let (_dir, path) = crate::temp_db("full-scans");
        let store = Store::open_for_test(&path, &[5; 32]).unwrap();
        store
            .write(|w| {
                for n in 0..3 {
                    let row = serde_json::json!({"channelId": "c", "authorId": "a", "body": n.to_string()});
                    w.insert(Table::Messages, row.as_object().unwrap().clone())?;
                }
                Ok(())
            })
            .unwrap();
        let scans = |sql: &str| {
            let read = |r: &Read| {
                assert!(r.conn().prepare(sql)?.query_map([], |_| Ok(()))?.count() > 0, "{sql}");
                Ok(())
            };
            full_scans(&store, read).unwrap()
        };
        let seek = "select id from messages where ix_authorId_t = 4 and ix_authorId_v = 'a'";
        assert_eq!(scans(seek), [""; 0]);
        for scan in ["select id from messages where doc like '%1%'", "select ix_authorId_v from messages"] {
            assert_eq!(scans(scan), [scan]);
        }
    }
}
