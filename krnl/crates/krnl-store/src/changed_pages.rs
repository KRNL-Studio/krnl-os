//! Which pages of the database file changed, and when, for a backup that copies only those (krnl-api
//! `backup/changes.rs`).
//!
//! SQLite calls the WAL hook on the writer right after each commit, before any other write can start. The
//! commit's pages are then the newest frames of the log, and a frame's header names its page in the clear
//! (SQLCipher encrypts only the page). So the hook reads those headers and notes the pages. The log cannot
//! have started again in between, and nothing depends on when it is checkpointed.
//!
//! Only the writer is watched. A commit from another connection is seen in `data_version`, and a log that
//! does not read as expected is noted too: either way the watch says it is `broken`, once, and the caller
//! takes a whole copy again. A write fence folds the log in from its own connection, which changes
//! `data_version` as well, so it does that inside `Watch::folding`.
//!
//! The watch also knows which commits did nothing but note when someone was last seen (`Write::note_seen`). Every
//! other commit counts as a change, whoever makes it.
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void};
use std::sync::{Mutex, MutexGuard};

use anyhow::{ensure, Result};
use rusqlite::{ffi, Connection};

const LOG_HEADER: usize = 32;
const FRAME_HEADER: usize = 24;
const MAGIC: u32 = 0x377f_0682;

/// A moment between two commits.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Mark(u64);

/// Not every page changed since the marks before is known, for this reason.
#[derive(Debug)]
pub struct PagesUnknown(String);

impl std::fmt::Display for PagesUnknown {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the changed pages are not all known: {}", self.0)
    }
}

impl std::error::Error for PagesUnknown {}

#[derive(Default)]
struct State {
    /// Commits seen so far.
    commits: u64,
    /// The commit that last changed each page.
    pages: HashMap<u32, u64>,
    /// The last commit that did more than note when someone was last seen.
    changed: u64,
    /// The commit being made now does no more than that.
    only_seen: bool,
    /// What `versions` said when it was last asked.
    versions: [i64; 2],
    /// The log these frames were read from: its two salts change each time it starts again.
    salts: [u8; 8],
    frames: u32,
    data_version: i64,
    broken: Option<String>,
}

/// Boxed by the store, so its address stays while the hook holds it.
pub(crate) struct Watch {
    state: Mutex<State>,
    checkpoint_at: c_int,
}

fn data_version(writer: &Connection) -> Result<i64> {
    Ok(writer.query_row("pragma main.data_version", [], |row| row.get(0))?)
}

/// Tables made or changed, and the database's own version, are the two things that `total_changes` does not count.
fn versions(writer: &Connection) -> Result<[i64; 2]> {
    let ask = |sql| writer.query_row(sql, [], |row| row.get(0));
    Ok([ask("pragma main.schema_version")?, ask("pragma main.user_version")?])
}

impl Watch {
    /// Watch `writer` from now on. The hook takes the place of SQLite's automatic checkpoint, which is a WAL
    /// hook itself, so it makes that checkpoint too.
    pub(crate) fn start(writer: &Connection) -> Result<Box<Self>> {
        let checkpoint_at = writer.query_row("pragma wal_autocheckpoint", [], |row| row.get(0))?;
        let state = State { data_version: data_version(writer)?, versions: versions(writer)?, ..State::default() };
        let watch = Box::new(Self { state: Mutex::new(state), checkpoint_at });
        // The frames already in the log belong to the time before.
        {
            let mut state = watch.lock();
            if let Some((salts, frames)) = log_now(writer)? {
                state.salts = salts;
                state.frames = frames;
            }
        }
        // The store drops the writer before the box, and SQLite calls the hook only from that connection.
        unsafe {
            ffi::sqlite3_wal_hook(
                writer.handle(),
                Some(committed),
                std::ptr::from_ref::<Self>(&watch).cast_mut().cast(),
            );
        }
        Ok(watch)
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The moment now. The caller holds the writer, so nothing is being committed. An error says why the pages
    /// changed since earlier marks are not all known; marks from here on are good again.
    pub(crate) fn mark(&self, writer: &Connection) -> Result<Mark> {
        let version = data_version(writer)?;
        let mut state = self.lock();
        if std::mem::replace(&mut state.data_version, version) != version {
            state.broken.get_or_insert_with(|| "another connection wrote to the database".into());
        }
        if let Some(why) = state.broken.take() {
            return Err(PagesUnknown(why).into());
        }
        Ok(Mark(state.commits))
    }

    /// Run `fold`, in which the connection `other` folds the log into the database file and then takes the write
    /// lock. The log starts again, and to the writer that looks like a write from elsewhere. `other` can tell the two
    /// apart: its own `data_version` changes only when somebody else commits. The caller holds the writer.
    pub(crate) fn folding<T>(
        &self,
        writer: &Connection,
        other: &Connection,
        fold: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let before = data_version(other)?;
        let known = data_version(writer)? == self.lock().data_version;
        let done = fold()?;
        // Nobody can commit now, so what the writer sees here stays true.
        if known && !other.is_autocommit() && data_version(other)? == before {
            self.lock().data_version = data_version(writer)?;
        }
        Ok(done)
    }

    /// The transaction about to commit changed no row but those `Write::note_seen` did.
    pub(crate) fn only_seen(&self, writer: &Connection) -> Result<()> {
        let versions = versions(writer)?;
        let mut state = self.lock();
        state.only_seen = std::mem::replace(&mut state.versions, versions) == versions;
        Ok(())
    }

    /// The transaction ended, whether or not it wrote a page.
    pub(crate) fn ended(&self) {
        self.lock().only_seen = false;
    }

    /// Whether nothing was written after `mark` but when someone was last seen. The caller holds the writer. What
    /// makes `mark` fail makes this false, and stays for `mark` to tell.
    pub(crate) fn only_seen_since(&self, writer: &Connection, mark: Mark) -> Result<bool> {
        let version = data_version(writer)?;
        let state = self.lock();
        Ok(state.broken.is_none() && state.data_version == version && state.changed <= mark.0)
    }

    /// The pages changed after `mark`, in order.
    pub(crate) fn since(&self, mark: Mark) -> Vec<u32> {
        let mut pages: Vec<u32> =
            self.lock().pages.iter().filter(|(_, commit)| **commit > mark.0).map(|(page, _)| *page).collect();
        pages.sort_unstable();
        pages
    }

    /// Nobody will ask for changes from before `mark`.
    pub(crate) fn forget(&self, mark: Mark) {
        let mut state = self.lock();
        state.pages.retain(|_, commit| *commit > mark.0);
        if state.pages.capacity() > 4 * state.pages.len().max(1024) {
            state.pages.shrink_to_fit();
        }
    }

    fn note(&self, db: *mut ffi::sqlite3, frames: u32) {
        let mut state = self.lock();
        state.commits += 1;
        if !std::mem::take(&mut state.only_seen) {
            state.changed = state.commits;
        }
        if let Err(error) = state.read_frames(db, frames) {
            state.broken.get_or_insert_with(|| format!("{error:#}"));
        }
    }
}

impl State {
    fn read_frames(&mut self, db: *mut ffi::sqlite3, frames: u32) -> Result<()> {
        let log = Log::of(db)?;
        let (salts, page_size) = log.header()?;
        if salts != self.salts {
            self.salts = salts;
            self.frames = 0;
        }
        ensure!(frames >= self.frames, "the log is shorter than it was");
        for index in self.frames..frames {
            let at = LOG_HEADER as i64 + i64::from(index) * (FRAME_HEADER as i64 + i64::from(page_size));
            let header: [u8; FRAME_HEADER] = log.read(at)?;
            ensure!(header[8..16] == salts, "a frame belongs to an older log");
            let page = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
            ensure!(page != 0, "a frame names no page");
            self.pages.insert(page, self.commits);
        }
        self.frames = frames;
        Ok(())
    }
}

/// SQLite's own handle on the write-ahead log.
struct Log(*mut ffi::sqlite3_file);

impl Log {
    fn of(db: *mut ffi::sqlite3) -> Result<Self> {
        let mut file: *mut ffi::sqlite3_file = std::ptr::null_mut();
        // SQLite writes the file's address into `file` before it returns. In WAL mode the file is the log.
        let code = unsafe {
            ffi::sqlite3_file_control(
                db,
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_JOURNAL_POINTER,
                std::ptr::from_mut(&mut file).cast(),
            )
        };
        ensure!(code == ffi::SQLITE_OK && !file.is_null(), "SQLite gave no log file ({code})");
        Ok(Self(file))
    }

    fn read<const N: usize>(&self, at: i64) -> Result<[u8; N]> {
        let mut bytes = [0u8; N];
        // The file stays open while its connection is, and the hook runs on that connection's own thread.
        let code = unsafe {
            let methods = (*self.0).pMethods;
            ensure!(!methods.is_null(), "the log is not open");
            let read = (*methods).xRead.ok_or_else(|| anyhow::anyhow!("the log cannot be read"))?;
            read(self.0, bytes.as_mut_ptr().cast::<c_void>(), c_int::try_from(N)?, at)
        };
        ensure!(code == ffi::SQLITE_OK, "reading the log failed ({code})");
        Ok(bytes)
    }

    fn header(&self) -> Result<([u8; 8], u32)> {
        let header: [u8; LOG_HEADER] = self.read(0)?;
        let number = |at: usize| u32::from_be_bytes([header[at], header[at + 1], header[at + 2], header[at + 3]]);
        ensure!(number(0) & !1 == MAGIC, "the log has another header");
        let page_size = number(8);
        ensure!((512..=65536).contains(&page_size) && page_size.is_power_of_two(), "the log has a bad page size");
        Ok((header[16..24].try_into()?, page_size))
    }
}

/// The log's salts and how many frames it holds, or None when it is empty.
fn log_now(writer: &Connection) -> Result<Option<([u8; 8], u32)>> {
    // A passive checkpoint of nothing in particular is the documented way to ask for the log's length.
    let frames: i64 = writer.query_row("pragma wal_checkpoint(passive)", [], |row| row.get(1))?;
    // SAFETY of the handle: the caller owns the connection and nothing else uses it meanwhile.
    let db = unsafe { writer.handle() };
    if frames <= 0 {
        return Ok(None);
    }
    let (salts, _) = Log::of(db)?.header()?;
    Ok(Some((salts, u32::try_from(frames)?)))
}

unsafe extern "C" fn committed(watch: *mut c_void, db: *mut ffi::sqlite3, name: *const c_char, frames: c_int) -> c_int {
    // `Watch::start` gave SQLite this pointer, and the store keeps the box until the connection has closed.
    let watch = unsafe { &*watch.cast::<Watch>() };
    // A panic must not cross into SQLite. The commit has already happened, so nothing here may fail it.
    let noted = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        watch.note(db, u32::try_from(frames).unwrap_or(0));
    }));
    if noted.is_err() {
        watch.lock().broken.get_or_insert_with(|| "noting a commit stopped".into());
    }
    if watch.checkpoint_at > 0 && frames >= watch.checkpoint_at {
        // As SQLite's own hook does: passive, and a checkpoint that cannot finish is left for the next commit.
        unsafe {
            ffi::sqlite3_wal_checkpoint_v2(
                db,
                name,
                ffi::SQLITE_CHECKPOINT_PASSIVE,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
        }
    }
    ffi::SQLITE_OK
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};
    use std::path::Path;

    use krnl_core::Table;

    use super::*;
    use crate::test_support::test_dir;
    use crate::Store;

    const KEY: [u8; 32] = [7; 32];

    /// Every page as a reader sees it. SQLCipher's reserve at the end of a page is not SQLite's data.
    fn pages(db: &Path) -> BTreeMap<u32, Vec<u8>> {
        let conn = crate::open_encrypted_connection(db, &KEY).unwrap();
        let mut all = conn.prepare("select pgno, data from sqlite_dbpage").unwrap();
        let rows = all.query_map([], |row| Ok((row.get::<_, u32>(0)?, row.get::<_, Vec<u8>>(1)?))).unwrap();
        rows.map(|row| row.unwrap()).map(|(n, page)| (n, page[..page.len() - 80].to_vec())).collect()
    }

    fn differing(old: &BTreeMap<u32, Vec<u8>>, new: &BTreeMap<u32, Vec<u8>>) -> BTreeSet<u32> {
        new.iter().filter(|(n, page)| old.get(n) != Some(page)).map(|(n, _)| *n).collect()
    }

    fn write(store: &Store, sql: &str) {
        store.write(|w| Ok(w.conn().execute_batch(sql)?)).unwrap();
    }

    fn store(dir: &Path) -> Store {
        let store = Store::open_for_test(&dir.join("krnl.db"), &KEY).unwrap();
        write(&store, "create table t (id integer primary key, body blob);");
        store.watch_pages().unwrap();
        store
    }

    /// The point of the watch: no page that differs is ever left out, over writes of every size, a log that starts
    /// again many times, and readers that hold it open.
    #[test]
    fn every_page_that_differs_is_named() {
        let dir = test_dir("krnl-changed-pages-");
        let store = store(dir.path());
        let (mut mark, ()) = store.between_writes(|| Ok(())).unwrap();
        let mut before = pages(store.path());
        let (mut restarts, mut salts) = (0, store.page_watch().unwrap().lock().salts);
        for round in 0u32..40 {
            // A reader left open for a while keeps the log from starting again under it.
            let reader = (round % 7 == 3).then(|| {
                let conn = crate::open_encrypted_connection(store.path(), &KEY).unwrap();
                conn.execute_batch("begin; select count(*) from t;").unwrap();
                conn
            });
            for step in 0..=round % 5 {
                let rows = 1 + (round * 37 + step * 11) % 250;
                write(
                    &store,
                    &format!(
                        "insert into t (body) with recursive n(i) as (select 1 union all select i + 1 from n where i < {rows})
                             select randomblob(40 + i * 13 % 3000) from n;
                         update t set body = randomblob(200) where id % 97 = {};
                         delete from t where id % 31 = {};",
                        round % 97,
                        step + round % 26,
                    ),
                );
            }
            drop(reader);
            let (now, after) = store.between_writes(|| Ok(pages(store.path()))).unwrap();
            let named: BTreeSet<u32> = store.pages_changed_since(mark).unwrap().into_iter().collect();
            let missed: Vec<u32> = differing(&before, &after).difference(&named).copied().collect();
            assert!(missed.is_empty(), "round {round}: {missed:?} changed and were not named");
            store.forget_pages(now).unwrap();
            assert_eq!(store.pages_changed_since(now).unwrap(), Vec::<u32>::new());
            let log = store.page_watch().unwrap().lock().salts;
            restarts += usize::from(std::mem::replace(&mut salts, log) != log);
            (mark, before) = (now, after);
        }
        assert!(restarts > 5, "the log started again only {restarts} times, so this proved little");
    }

    /// A reader that stays open, as a backup's does, makes the log grow. It gives the room back afterwards.
    #[test]
    fn a_log_that_grew_under_a_reader_gets_short_again_and_its_pages_are_named() {
        let dir = test_dir("krnl-changed-pages-long-log-");
        let store = store(dir.path());
        let (mark, ()) = store.between_writes(|| Ok(())).unwrap();
        let before = pages(store.path());
        let mut log = store.path().as_os_str().to_owned();
        log.push("-wal");
        let length = || std::fs::metadata(&log).unwrap().len();
        let reader = crate::open_encrypted_connection(store.path(), &KEY).unwrap();
        reader.execute_batch("begin; select count(*) from t;").unwrap();
        for _ in 0..6 {
            write(&store, "insert into t (body) values (randomblob(4000000));");
        }
        assert!(length() > 20_000_000, "the log did not grow, so this proves little");
        drop(reader);
        // The first finishes the checkpoint, and the second starts the log again.
        write(&store, "insert into t (body) values (randomblob(100));");
        write(&store, "insert into t (body) values (randomblob(100));");
        assert!(length() <= 16 * 1024 * 1024, "the log kept its {} bytes", length());
        let named: BTreeSet<u32> = store.pages_changed_since(mark).unwrap().into_iter().collect();
        let after = pages(store.path());
        assert!(differing(&before, &after).is_subset(&named));
    }

    /// As a write fence does it, from a connection of its own.
    fn fence(store: &Store, before_the_lock: impl FnOnce()) -> Connection {
        let other = crate::open_encrypted_connection(store.path(), &KEY).unwrap();
        store
            .folding_log(&other, || {
                other.query_row("pragma wal_checkpoint(truncate)", [], |_| Ok(()))?;
                before_the_lock();
                Ok(other.execute_batch("begin immediate")?)
            })
            .unwrap();
        other
    }

    #[test]
    fn the_log_folded_in_for_a_fence_is_no_write_from_elsewhere() {
        let dir = test_dir("krnl-changed-pages-fence-");
        let store = store(dir.path());
        let (mark, ()) = store.between_writes(|| Ok(())).unwrap();
        let before = pages(store.path());
        write(&store, "insert into t (body) values (randomblob(9000));");
        let held = fence(&store, || ());
        let (fenced, after) = store.between_writes(|| Ok(pages(store.path()))).unwrap();
        let named = |mark| store.pages_changed_since(mark).unwrap().into_iter().collect::<BTreeSet<u32>>();
        assert!(!differing(&before, &after).is_empty());
        assert!(differing(&before, &after).is_subset(&named(mark)));
        // The next writes, in a log that started again, are named too.
        drop(held);
        write(&store, "insert into t (body) values (randomblob(9000));");
        let (_, later) = store.between_writes(|| Ok(pages(store.path()))).unwrap();
        assert!(!differing(&after, &later).is_empty());
        assert!(differing(&after, &later).is_subset(&named(fenced)));
    }

    #[test]
    fn a_write_from_elsewhere_around_a_fence_is_still_noticed() {
        let dir = test_dir("krnl-changed-pages-fence-elsewhere-");
        let store = store(dir.path());
        let elsewhere = || {
            let conn = crate::open_encrypted_connection(store.path(), &KEY).unwrap();
            conn.execute_batch("insert into t (body) values (randomblob(9000));").unwrap();
        };
        let noticed = || store.between_writes(|| Ok(())).unwrap_err().is::<PagesUnknown>();
        elsewhere();
        let held = fence(&store, || ());
        assert!(noticed(), "one from before the fence");
        drop(held);
        store.between_writes(|| Ok(())).unwrap();
        let held = fence(&store, elsewhere);
        assert!(noticed(), "one between the log and the lock");
        drop(held);
    }

    #[test]
    fn marks_keep_apart_what_each_caller_has_seen() {
        let dir = test_dir("krnl-changed-pages-marks-");
        let store = store(dir.path());
        let (first, ()) = store.between_writes(|| Ok(())).unwrap();
        write(&store, "insert into t (body) values (randomblob(9000));");
        let (second, ()) = store.between_writes(|| Ok(())).unwrap();
        assert!(!store.pages_changed_since(first).unwrap().is_empty());
        assert!(store.pages_changed_since(second).unwrap().is_empty());
        // Forgetting up to the first keeps what came after it.
        store.forget_pages(first).unwrap();
        assert!(!store.pages_changed_since(first).unwrap().is_empty());
    }

    /// The point of `only_seen_since`: whatever else a transaction did, by whatever way, it is a change.
    #[test]
    fn only_a_moment_someone_was_seen_is_no_change() {
        let dir = test_dir("krnl-changed-pages-seen-");
        let mut store = store(dir.path());
        store.stop_recording_legacy_ops().unwrap();
        let row = serde_json::json!({ "doing": "idle", "lastSeen": 0 }).as_object().unwrap().clone();
        let id = store.write(|w| w.insert(Table::AgentStatus, row)).unwrap();
        write(&store, "insert into t (id, body) values (1, 'one'), (2, 'two');");
        let at = std::cell::Cell::new(0);
        let seen = |w: &crate::Write| {
            at.set(at.get() + 1);
            w.note_seen(Table::AgentStatus, &id, &["lastSeen"], &at.get().into())
        };
        let now = || store.between_writes(|| Ok(())).unwrap().0;
        let start = now();
        for _ in 0..3 {
            store.write(seen).unwrap();
        }
        assert!(store.only_seen_since(start).unwrap());
        assert!(!store.pages_changed_since(start).unwrap().is_empty(), "its pages are still sent");

        for sql in [
            "insert into t (body) values ('three');",
            "update t set body = 'uno' where id = 1;",
            "delete from t where id = 2;",
            "create table more (id integer);",
            "drop table more;",
            "pragma user_version = 12345;",
        ] {
            let before = now();
            store.write(|w| w.conn().execute_batch(sql).map_err(Into::into).and_then(|()| seen(w))).unwrap();
            assert!(!store.only_seen_since(before).unwrap(), "{sql}");
            assert!(!store.only_seen_since(start).unwrap(), "{sql}");
            let after = now();
            store.write(seen).unwrap();
            assert!(store.only_seen_since(after).unwrap(), "only what came before {sql} counts");
        }
        // The raw connection, after the moment and on its own, and even for the moment itself.
        for (with_seen, moment) in [(true, 98), (false, 99)] {
            let raw = format!("update agentStatus set doc = json_set(doc, '$.lastSeen', {moment});");
            let before = now();
            store
                .write(|w| {
                    if with_seen {
                        seen(w)?;
                    }
                    Ok(w.conn().execute_batch(&raw)?)
                })
                .unwrap();
            assert!(!store.only_seen_since(before).unwrap(), "raw, with_seen: {with_seen}");
        }
        let before = now();
        store
            .write(|w| w.patch(Table::AgentStatus, &id, [("doing".into(), "x".into())].into_iter().collect()))
            .unwrap();
        assert!(!store.only_seen_since(before).unwrap(), "an ordinary write to the same row");

        write(
            &store,
            "create trigger also after update on agentStatus begin insert into t (body) values ('more'); end;",
        );
        store.write(seen).unwrap();
        let before = now();
        store.write(seen).unwrap();
        assert!(!store.only_seen_since(before).unwrap(), "a trigger wrote too");
    }

    #[test]
    fn a_write_by_another_connection_is_more_than_someone_seen() {
        let dir = test_dir("krnl-changed-pages-seen-other-");
        let store = store(dir.path());
        let (mark, ()) = store.between_writes(|| Ok(())).unwrap();
        assert!(store.only_seen_since(mark).unwrap());
        let other = crate::open_encrypted_connection(store.path(), &KEY).unwrap();
        other.execute_batch("insert into t (body) values ('from elsewhere');").unwrap();
        assert!(!store.only_seen_since(mark).unwrap());
        assert!(store.between_writes(|| Ok(())).is_err(), "asking first must not hide it from the changes");
    }

    #[test]
    fn a_write_rolled_back_names_nothing() {
        let dir = test_dir("krnl-changed-pages-rollback-");
        let store = store(dir.path());
        let (mark, ()) = store.between_writes(|| Ok(())).unwrap();
        let refused: Result<()> = store.write(|w| {
            w.conn().execute_batch("insert into t (body) values (randomblob(900000));")?;
            anyhow::bail!("changed its mind")
        });
        refused.unwrap_err();
        assert!(store.pages_changed_since(mark).unwrap().is_empty());
    }

    #[test]
    fn a_write_by_another_connection_is_told_once() {
        let dir = test_dir("krnl-changed-pages-other-");
        let store = store(dir.path());
        store.between_writes(|| Ok(())).unwrap();
        let other = crate::open_encrypted_connection(store.path(), &KEY).unwrap();
        other.execute_batch("insert into t (body) values ('from elsewhere');").unwrap();
        let error = store.between_writes(|| Ok(())).unwrap_err();
        assert!(error.is::<PagesUnknown>() && error.to_string().contains("another connection"), "{error:#}");
        store.between_writes(|| Ok(())).unwrap();
    }

    /// The hook takes the place of SQLite's own, so the log must still be folded into the database and stay small.
    #[test]
    fn the_log_is_still_checkpointed_as_it_grows() {
        let dir = test_dir("krnl-changed-pages-checkpoint-");
        let store = store(dir.path());
        for _ in 0..40 {
            write(&store, "insert into t (body) values (randomblob(1000000));");
        }
        let log = dir.path().join("krnl.db-wal").metadata().unwrap().len();
        assert!(log < 12_000_000, "the log grew to {log} bytes");
    }

    #[test]
    fn a_store_that_is_not_watched_says_so() {
        let dir = test_dir("krnl-changed-pages-off-");
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &KEY).unwrap();
        assert!(store.between_writes(|| Ok(())).is_err());
    }
}
