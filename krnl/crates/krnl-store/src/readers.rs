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
//! cannot be seen from here, so a read never waits longer than `WAIT`: it then opens one more as well. Readers
//! opened past the count are closed when they come back.

use std::cell::Cell;
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::Result;
use rusqlite::Connection;

/// The fewest and the most readers a store keeps.
const FEWEST: usize = 4;
const MOST: usize = 16;
/// The longest a read waits for a reader before it opens one more of its own.
const WAIT: Duration = Duration::from_secs(1);

thread_local! {
    /// How many store connections this thread holds (a reader, or the writer).
    static HELD: Cell<usize> = const { Cell::new(0) };
}

/// How many readers suit this machine: one for each processor it offers, at least 4 and at most 16. A read is
/// work for a processor (decrypting pages, walking an index), so more readers than processors only wait for one.
/// `KRNL_STORE_READERS` sets it (1 to 64).
pub(crate) fn count() -> usize {
    let set = std::env::var("KRNL_STORE_READERS").ok().and_then(|v| v.trim().parse::<usize>().ok());
    match set {
        Some(n) if n > 0 => n.min(64),
        _ => std::thread::available_parallelism().map_or(FEWEST, |n| n.get()).clamp(FEWEST, MOST),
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
        Readers { count: count.max(1), state: Mutex::default(), back: Condvar::new() }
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
        let mut state = self.state();
        let mut waited_long = false;
        loop {
            if let Some(conn) = state.idle.pop() {
                return Ok(Lease::new(self, conn));
            }
            if state.open < self.count || nested || waited_long {
                state.open += 1;
                state.opened += 1;
                break;
            }
            let (next, wait) = self.back.wait_timeout(state, WAIT).unwrap_or_else(|e| e.into_inner());
            state = next;
            waited_long = wait.timed_out();
        }
        drop(state);
        match connect() {
            Ok(conn) => Ok(Lease::new(self, conn)),
            Err(e) => {
                self.state().open -= 1;
                self.back.notify_one();
                Err(e)
            }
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
        let readers = Arc::new(Readers::new(4));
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
        assert_eq!(readers.opened(), 4);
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
    fn a_reader_that_fails_to_open_frees_its_place() {
        let readers = Readers::new(1);
        assert!(readers.take(|| anyhow::bail!("no")).is_err());
        assert_eq!(readers.state().open, 0);
        readers.take(memory).unwrap().keep();
    }

    #[test]
    fn the_count_suits_the_machine_within_bounds() {
        let n = count();
        assert!((1..=64).contains(&n), "{n}");
    }
}
