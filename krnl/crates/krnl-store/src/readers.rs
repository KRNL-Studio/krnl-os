//! A store keeps a small pool of SQLCipher connections with warm page caches.
//! Nested reads never queue behind a connection this thread holds. A read on
//! another thread can also depend on its caller, so it waits at most WAIT for
//! a place before opening a temporary connection.

use std::cell::Cell;
use std::sync::{Condvar, Mutex, MutexGuard};
use std::time::Duration;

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
/// A program that serves few people asks for no more than `most`. `KRNL_STORE_READERS` sets it (1 to 64).
pub(crate) fn count(most: Option<usize>) -> usize {
    count_from(
        std::env::var("KRNL_STORE_READERS").ok().as_deref(),
        std::thread::available_parallelism().ok().map(|n| n.get()),
        most,
    )
}

fn count_from(set: Option<&str>, cpus: Option<usize>, most: Option<usize>) -> usize {
    match set.and_then(|v| v.trim().parse::<usize>().ok()) {
        Some(n) if n > 0 => n.min(64),
        _ => cpus.unwrap_or(FEWEST).clamp(FEWEST, MOST).min(most.unwrap_or(MOST)),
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
    #[cfg(test)]
    opened: u64,
    #[cfg(test)]
    waits: usize,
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

    #[cfg(test)]
    pub(crate) fn waits(&self) -> usize {
        self.state().waits
    }

    pub(crate) fn take(&self, connect: impl FnOnce() -> Result<Connection>) -> Result<Lease<'_>> {
        let mut state = self.state();
        let busy = |s: &mut State| s.idle.is_empty() && s.open >= self.count;
        if HELD.with(Cell::get) == 0 && busy(&mut state) {
            #[cfg(test)]
            {
                state.waits += 1;
            }
            // The same deadline covers every wake, including when another caller got there first.
            state = self.back.wait_timeout_while(state, self.wait, busy).unwrap_or_else(|e| e.into_inner()).0;
        }
        if let Some(conn) = state.idle.pop() {
            return Ok(Lease::new(self, conn));
        }
        state.open += 1;
        #[cfg(test)]
        {
            state.opened += 1;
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
        let start = Arc::new(Barrier::new(6));
        let threads: Vec<_> = (0..6)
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

    /// A read whose reader is held by a thread its caller waits for opens one of its own after the wait, rather
    /// than wait for ever.
    #[test]
    fn a_read_that_waits_too_long_opens_a_reader_of_its_own() {
        assert_eq!(WAIT, Duration::from_millis(250));
        let readers = Readers::new(1);
        let mut held = readers.take(memory).unwrap();
        std::thread::scope(|s| {
            s.spawn(|| readers.take(memory).unwrap().keep()).join().unwrap();
        });
        assert_eq!(readers.waits(), 1);
        assert_eq!(readers.opened(), 2);
        held.keep();
    }

    #[test]
    fn the_count_is_one_reader_a_processor_within_bounds_or_what_is_set() {
        assert_eq!(count_from(None, Some(2), None), 4);
        assert_eq!(count_from(None, Some(8), None), 8);
        assert_eq!(count_from(None, Some(64), None), 16);
        assert_eq!(count_from(None, None, None), 4);
        assert_eq!(count_from(Some(" 8 "), Some(2), None), 8);
        assert_eq!(count_from(Some("1"), Some(8), None), 1);
        assert_eq!(count_from(Some("1000"), Some(8), None), 64);
        for ignored in ["0", "-1", "abc", ""] {
            assert_eq!(count_from(Some(ignored), Some(8), None), 8, "{ignored:?}");
        }
        // No more than the program asks for, unless the count is set.
        assert_eq!(count_from(None, Some(10), Some(4)), 4);
        assert_eq!(count_from(None, Some(2), Some(3)), 3);
        assert_eq!(count_from(None, Some(8), Some(12)), 8);
        assert_eq!(count_from(Some("8"), Some(10), Some(4)), 8);
    }
}
