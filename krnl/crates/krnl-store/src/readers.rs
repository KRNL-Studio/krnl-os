//! The store's read connections, kept open and shared.
//!
//! Opening a SQLCipher connection costs about 10 ms, and a new one starts with a cold page cache, so every page
//! it reads is decrypted again. The store used to keep 4 idle readers and open a new connection for each read past
//! those, closing it again after: under load (a page's first batch, or many windows at once) most reads paid for an
//! open. Now the store opens up to `count()` readers, keeps them all, and a read that finds every one busy waits
//! for the next to come back rather than open another.
//!
//! A read that waits could wait on itself: a read made inside another read or a write on the same thread (`HELD`)
//! never waits, and opens one more connection if none is idle. A read on another thread that its caller waits for
//! cannot be seen from here, and a read may hold its reader a long while (a large export), so a read never waits
//! longer than `WAIT` in all: it then opens one more as well. Readers opened past the count are closed when they
//! come back. Nothing slow that is not the database (a fetch from the object store) is done inside a read.

use std::cell::Cell;
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::Result;
use rusqlite::Connection;

/// The fewest and the most readers a store keeps.
const FEWEST: usize = 4;
const MOST: usize = 16;
/// The longest a read waits for a reader before it opens one more of its own: many times a read of a page's
/// queries (a few milliseconds), and short beside a person waiting.
const WAIT: Duration = Duration::from_millis(250);

thread_local! {
    /// How many store connections this thread holds (a reader, or the writer).
    static HELD: Cell<usize> = const { Cell::new(0) };
}

/// How many readers suit this machine: one for each processor it offers, at least 4 and at most 16. A read is
/// work for a processor (decrypting pages, walking an index), so more readers than processors only wait for one.
/// `KRNL_STORE_READERS` sets it (1 to 64).
pub(crate) fn count() -> usize {
    count_from(
        std::env::var("KRNL_STORE_READERS").ok().as_deref(),
        std::thread::available_parallelism().ok().map(|n| n.get()),
    )
}

fn count_from(set: Option<&str>, cpus: Option<usize>) -> usize {
    match set.and_then(|v| v.trim().parse::<usize>().ok()) {
        Some(n) if n > 0 => n.min(64),
        _ => cpus.unwrap_or(FEWEST).clamp(FEWEST, MOST),
    }
}

/// Marks this thread as holding a store connection while it lives, so a read it makes meanwhile never waits. It
/// counts for the thread that made it, so it never moves to another.
pub(crate) struct Holding(std::marker::PhantomData<*const ()>);

impl Holding {
    pub(crate) fn new() -> Self {
        HELD.with(|h| h.set(h.get() + 1));
        Holding(std::marker::PhantomData)
    }
}

impl Drop for Holding {
    fn drop(&mut self) {
        HELD.with(|h| h.set(h.get().saturating_sub(1)));
    }
}

pub(crate) struct Readers {
    count: usize,
    wait: Duration,
    state: Mutex<State>,
    back: Condvar,
}

#[derive(Default)]
struct State {
    idle: Vec<Connection>,
    /// Readers open, idle or lent out.
    open: usize,
    /// Readers ever opened, for tests.
    opened: u64,
}

impl Readers {
    pub(crate) fn new(count: usize) -> Self {
        Self::waiting(count, WAIT)
    }

    /// With a wait of its own, for tests.
    pub(crate) fn waiting(count: usize, wait: Duration) -> Self {
        Readers { count: count.max(1), wait, state: Mutex::default(), back: Condvar::new() }
    }

    /// How many readers this store keeps.
    pub(crate) fn count(&self) -> usize {
        self.count
    }

    /// How many readers were ever opened.
    #[cfg(test)]
    pub(crate) fn opened(&self) -> u64 {
        self.state().opened
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A reader: an idle one, or a new one (`connect`) while fewer than `count` are open, or else the first one
    /// given back.
    pub(crate) fn take(&self, connect: impl FnOnce() -> Result<Connection>) -> Result<Lease<'_>> {
        let nested = HELD.with(Cell::get) > 0;
        // One deadline for the whole wait: a reader taken by another thread first does not start it again.
        let deadline = Instant::now() + self.wait;
        let mut state = self.state();
        loop {
            if let Some(conn) = state.idle.pop() {
                return Ok(Lease::new(self, conn));
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if state.open < self.count || nested || left.is_zero() {
                state.open += 1;
                state.opened += 1;
                break;
            }
            state = self.back.wait_timeout(state, left).unwrap_or_else(|e| e.into_inner()).0;
        }
        drop(state);
        // The place is given back if the connection does not open, whether it fails or panics.
        let mut place = Place(Some(self));
        let conn = connect()?;
        place.0 = None;
        Ok(Lease::new(self, conn))
    }
}

/// A place taken for a connection still opening: freed when dropped, unless the connection opened.
struct Place<'a>(Option<&'a Readers>);

impl Drop for Place<'_> {
    fn drop(&mut self) {
        if let Some(readers) = self.0 {
            readers.state().open -= 1;
            readers.back.notify_one();
        }
    }
}

/// A reader lent to one read. It goes back to the store when dropped, if `keep` was called (its transaction ended
/// cleanly) and the store keeps that many; otherwise it is closed.
pub(crate) struct Lease<'a> {
    readers: &'a Readers,
    conn: Option<Connection>,
    keep: bool,
    _held: Holding,
}

impl<'a> Lease<'a> {
    fn new(readers: &'a Readers, conn: Connection) -> Self {
        Lease { readers, conn: Some(conn), keep: false, _held: Holding::new() }
    }

    pub(crate) fn conn(&self) -> &Connection {
        self.conn.as_ref().expect("a lease holds its reader until dropped")
    }

    pub(crate) fn keep(&mut self) {
        self.keep = true;
    }
}

impl Drop for Lease<'_> {
    fn drop(&mut self) {
        let Some(conn) = self.conn.take() else { return };
        let closed = {
            let mut state = self.readers.state();
            if self.keep && state.open <= self.readers.count {
                state.idle.push(conn);
                None
            } else {
                state.open -= 1;
                Some(conn)
            }
        };
        self.readers.back.notify_one();
        // Closed outside the lock: closing a connection can take a moment.
        drop(closed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::{Arc, Barrier};

    fn memory() -> Result<Connection> {
        Ok(Connection::open_in_memory()?)
    }

    /// Long enough that no test waits it out on a busy machine.
    const PATIENT: Duration = Duration::from_secs(3600);

    #[test]
    fn readers_are_kept_and_lent_again_rather_than_opened_for_each_read() {
        let readers = Readers::new(4);
        for _ in 0..100 {
            let mut lease = readers.take(memory).unwrap();
            lease.keep();
        }
        assert_eq!(readers.opened(), 1);
    }

    /// Many reads at once never open more readers than the store keeps: the rest wait for one to come back.
    #[test]
    fn many_reads_at_once_share_the_readers_the_store_keeps() {
        let readers = Arc::new(Readers::waiting(4, PATIENT));
        let busy = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let start = Arc::new(Barrier::new(32));
        let threads: Vec<_> = (0..32)
            .map(|_| {
                let (readers, busy, peak, start) = (readers.clone(), busy.clone(), peak.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    for _ in 0..20 {
                        let mut lease = readers.take(memory).unwrap();
                        peak.fetch_max(busy.fetch_add(1, SeqCst) + 1, SeqCst);
                        lease.conn().query_row("select 1", [], |r| r.get::<_, i64>(0)).unwrap();
                        busy.fetch_sub(1, SeqCst);
                        lease.keep();
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        // However the threads met, never more open, or reading at once, than the store keeps.
        assert!((1..=4).contains(&readers.opened()), "{}", readers.opened());
        assert!(peak.load(SeqCst) <= 4);
    }

    /// A read inside another read on the same thread does not wait for a reader it holds itself.
    #[test]
    fn a_read_inside_a_read_never_waits_on_itself() {
        let readers = Readers::new(1);
        let mut outer = readers.take(memory).unwrap();
        let mut inner = readers.take(memory).unwrap();
        inner.keep();
        drop(inner);
        outer.keep();
        drop(outer);
        // The one past the count was closed when it came back: one is kept.
        assert_eq!(readers.state().idle.len(), 1);
        assert_eq!(readers.state().open, 1);
    }

    /// A reader whose transaction did not end cleanly, or a read that panicked, is closed, and its place is free.
    #[test]
    fn a_reader_not_kept_is_closed_and_its_place_freed() {
        let readers = Readers::new(1);
        drop(readers.take(memory).unwrap());
        assert_eq!(readers.state().open, 0);
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _lease = readers.take(memory).unwrap();
            panic!("a read panicked");
        }));
        assert!(panicked.is_err());
        assert_eq!(readers.state().open, 0);
        assert_eq!(HELD.with(Cell::get), 0);
        // And the next read gets one at once.
        readers.take(memory).unwrap().keep();
        assert_eq!(readers.opened(), 3);
    }

    #[test]
    fn a_reader_that_fails_or_panics_as_it_opens_frees_its_place() {
        let readers = Readers::new(1);
        assert!(readers.take(|| anyhow::bail!("no")).is_err());
        assert_eq!(readers.state().open, 0);
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = readers.take(|| panic!("the connection panicked as it opened"));
        }));
        assert!(panicked.is_err());
        assert_eq!(readers.state().open, 0);
        readers.take(memory).unwrap().keep();
    }

    /// A read inside a write (or another read) on the same thread takes a reader at once, even when every one is
    /// lent to another thread: waiting would wait on itself.
    #[test]
    fn a_read_made_while_this_thread_holds_a_connection_never_waits() {
        let readers = Arc::new(Readers::waiting(1, PATIENT));
        let (lent, done) = (Arc::new(Barrier::new(2)), Arc::new(Barrier::new(2)));
        let other = {
            let (readers, lent, done) = (readers.clone(), lent.clone(), done.clone());
            std::thread::spawn(move || {
                let mut lease = readers.take(memory).unwrap();
                lent.wait();
                done.wait();
                lease.keep();
            })
        };
        lent.wait();
        let _writing = Holding::new();
        readers.take(memory).unwrap().keep();
        assert_eq!(readers.opened(), 2);
        done.wait();
        other.join().unwrap();
        // The one past the count was closed when it came back.
        assert_eq!(readers.state().open, 1);
    }

    /// A read whose reader is held by a thread its caller waits for opens one of its own after the wait, rather
    /// than wait for ever.
    #[test]
    fn a_read_that_waits_too_long_opens_a_reader_of_its_own() {
        let readers = Readers::waiting(1, Duration::from_millis(1));
        let mut held = readers.take(memory).unwrap();
        std::thread::scope(|s| {
            s.spawn(|| readers.take(memory).unwrap().keep()).join().unwrap();
        });
        assert_eq!(readers.opened(), 2);
        held.keep();
    }

    #[test]
    fn the_count_is_one_reader_a_processor_within_bounds_or_what_is_set() {
        assert_eq!(count_from(None, Some(2)), 4);
        assert_eq!(count_from(None, Some(8)), 8);
        assert_eq!(count_from(None, Some(64)), 16);
        assert_eq!(count_from(None, None), 4);
        assert_eq!(count_from(Some(" 8 "), Some(2)), 8);
        assert_eq!(count_from(Some("1"), Some(8)), 1);
        assert_eq!(count_from(Some("1000"), Some(8)), 64);
        for ignored in ["0", "-1", "abc", ""] {
            assert_eq!(count_from(Some(ignored), Some(8)), 8, "{ignored:?}");
        }
    }
}
