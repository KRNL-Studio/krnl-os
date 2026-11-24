//! One way for the whole core to stop (krnl-serve on SIGINT or SIGTERM): `App::begin_shutdown` raises a
//! signal every long-lived part listens for (the HTTP listener stops taking connections, each realtime
//! socket closes, the scheduler and the offloader and the backup job finish what they are doing and
//! stop), and `App::finish_shutdown` waits for all of them, and for the scheduler's running actions, within
//! one deadline. Only then, with every writer stopped, does krnl-serve fold the WAL into the database.
//!
//! Background work that runs on a blocking thread (the offloader's passes) is not stopped by aborting the
//! task that awaits it: so it counts itself while it runs (`blocking_work`, waited for within the
//! deadline too), and every database write it makes takes a permit first (`write_permit`), which is
//! refused once the signal is raised. Writes that still run while the core drains (an RPC mutation a
//! request in flight makes, the scheduler's jobs and its actions' marks) take `try_write_permit`, which
//! is refused only once the gate is closed. Before the final checkpoint krnl-serve closes the gate
//! (`App::close_writes`): that waits for any permit still held and gives none after, then closes the
//! store itself (krnl-store `Store::close_writes`, which waits for the write in progress on any path
//! and refuses every later one), so no write can commit once the checkpoint has started.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, RwLock, RwLockReadGuard};
use std::time::Duration;

use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::App;

/// The shutdown signal, and what must end before the core may say it has stopped.
pub struct Shutdown {
    signal: watch::Sender<bool>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    sockets: AtomicUsize,
    /// Background work running on blocking threads (`blocking_work`).
    blocking: AtomicUsize,
    /// True once `close_writes` has run: no background write may start.
    writes_closed: RwLock<bool>,
}

impl Default for Shutdown {
    fn default() -> Self {
        Shutdown {
            signal: watch::channel(false).0,
            tasks: Mutex::default(),
            sockets: AtomicUsize::new(0),
            blocking: AtomicUsize::new(0),
            writes_closed: RwLock::new(false),
        }
    }
}

/// One piece of blocking background work, counted while it is held.
pub(crate) struct BlockingGuard<'a>(&'a Shutdown);

impl Drop for BlockingGuard<'_> {
    fn drop(&mut self) {
        self.0.blocking.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Leave to make one background database write: while it is held, `close_writes` waits.
pub(crate) struct WritePermit<'a>(#[allow(dead_code)] RwLockReadGuard<'a, bool>);

/// A live realtime socket, counted while it is held.
pub(crate) struct SocketGuard<'a>(&'a Shutdown);

impl Drop for SocketGuard<'_> {
    fn drop(&mut self) {
        self.0.sockets.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Shutdown {
    /// Raise the signal. Every later `signaled` resolves at once.
    pub fn begin(&self) {
        self.signal.send_replace(true);
    }

    pub fn is_set(&self) -> bool {
        *self.signal.borrow()
    }

    /// Resolves once the signal is raised.
    pub async fn signaled(&self) {
        let mut rx = self.signal.subscribe();
        let _ = rx.wait_for(|on| *on).await;
    }

    /// A background task the core must wait for on the way out.
    pub fn track(&self, task: JoinHandle<()>) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.retain(|t| !t.is_finished());
        tasks.push(task);
    }

    pub(crate) fn socket(&self) -> SocketGuard<'_> {
        self.sockets.fetch_add(1, Ordering::SeqCst);
        SocketGuard(self)
    }

    /// How many realtime sockets are open.
    pub fn sockets(&self) -> usize {
        self.sockets.load(Ordering::SeqCst)
    }

    /// Count a piece of background work on a blocking thread until the guard drops.
    pub(crate) fn blocking_work(&self) -> BlockingGuard<'_> {
        self.blocking.fetch_add(1, Ordering::SeqCst);
        BlockingGuard(self)
    }

    /// How many pieces of blocking background work are running.
    pub fn blocking(&self) -> usize {
        self.blocking.load(Ordering::SeqCst)
    }

    /// Leave for one background write, held while it commits: None once the core is stopping.
    pub(crate) fn write_permit(&self) -> Option<WritePermit<'_>> {
        if self.is_set() {
            return None;
        }
        let closed = self.writes_closed.read().unwrap_or_else(|e| e.into_inner());
        if *closed || self.is_set() {
            return None;
        }
        Some(WritePermit(closed))
    }

    /// Leave for one write that may still run while the core drains (an RPC mutation, a scheduled job):
    /// None only once `close_writes` has run. Held while the write commits.
    pub(crate) fn try_write_permit(&self) -> Option<WritePermit<'_>> {
        let closed = self.writes_closed.read().unwrap_or_else(|e| e.into_inner());
        if *closed {
            return None;
        }
        Some(WritePermit(closed))
    }

    /// Whether `close_writes` has run.
    pub fn writes_closed(&self) -> bool {
        *self.writes_closed.read().unwrap_or_else(|e| e.into_inner())
    }

    /// Give no more background writes leave, after waiting for those that hold it now. Blocks: call it
    /// from a blocking thread, right before the final checkpoint.
    pub fn close_writes(&self) {
        self.begin();
        *self.writes_closed.write().unwrap_or_else(|e| e.into_inner()) = true;
    }
}

/// What a shutdown left unfinished at its deadline. Empty when everything stopped in time.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Unfinished {
    pub tasks: usize,
    pub sockets: usize,
    pub actions: usize,
    /// Blocking background work (an offload pass) still running at the deadline: its writes are
    /// refused from now on (`write_permit`).
    pub blocking: usize,
}

impl Unfinished {
    pub fn is_empty(&self) -> bool {
        *self == Unfinished::default()
    }
}

impl App {
    /// Raise the shutdown signal (the module's documentation).
    pub fn begin_shutdown(&self) {
        self.shutdown.begin();
        self.scheduler.wake.notify_waiters();
        self.offload_wake.notify_waiters();
    }

    /// Take no more writes on any path, after those in progress (the module's documentation). Blocks:
    /// call it from a blocking thread, right before the final checkpoint.
    pub fn close_writes(&self) {
        self.begin_shutdown();
        self.shutdown.close_writes();
        self.store.close_writes();
    }

    /// Wait, until `deadline` at the latest, for the background tasks, the realtime sockets and the
    /// scheduler's actions to end. Tasks still running at the deadline are aborted, and said.
    pub async fn finish_shutdown(&self, deadline: tokio::time::Instant) -> Unfinished {
        self.begin_shutdown();
        let tasks: Vec<JoinHandle<()>> =
            std::mem::take(&mut *self.shutdown.tasks.lock().unwrap_or_else(|e| e.into_inner()));
        let mut left = Unfinished::default();
        for mut task in tasks {
            if tokio::time::timeout_at(deadline, &mut task).await.is_err() {
                task.abort();
                left.tasks += 1;
            }
        }
        while tokio::time::Instant::now() < deadline
            && (self.shutdown.sockets() > 0 || self.scheduler.running() > 0 || self.shutdown.blocking() > 0)
        {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        left.sockets = self.shutdown.sockets();
        left.actions = self.scheduler.running();
        left.blocking = self.shutdown.blocking();
        left
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_shutdown_waits_for_its_tasks_within_one_deadline() {
        let s = Shutdown::default();
        assert!(!s.is_set());
        let rx = std::sync::Arc::new(tokio::sync::Notify::new());
        let s = std::sync::Arc::new(s);
        let (s2, done) = (s.clone(), rx.clone());
        s.track(tokio::spawn(async move {
            s2.signaled().await;
            done.notify_one();
        }));
        s.begin();
        assert!(s.is_set());
        tokio::time::timeout(Duration::from_secs(5), rx.notified()).await.unwrap();
        // A signal raised before anyone listens is still heard.
        tokio::time::timeout(Duration::from_secs(1), s.signaled()).await.unwrap();
        let guard = s.socket();
        assert_eq!(s.sockets(), 1);
        drop(guard);
        assert_eq!(s.sockets(), 0);
    }

    #[test]
    fn no_background_write_starts_once_stopping_and_closing_waits_for_one_in_progress() {
        let s = std::sync::Arc::new(Shutdown::default());
        let work = s.blocking_work();
        assert_eq!(s.blocking(), 1);
        let permit = s.write_permit().expect("a running core gives leave to write");
        // Closing waits for the permit held now.
        let (s2, closed) = (s.clone(), std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)));
        let flag = closed.clone();
        let closer = std::thread::spawn(move || {
            s2.close_writes();
            flag.store(true, Ordering::SeqCst);
        });
        std::thread::sleep(Duration::from_millis(100));
        assert!(!closed.load(Ordering::SeqCst), "the gate closed while a write still held its permit");
        drop(permit);
        closer.join().unwrap();
        assert!(closed.load(Ordering::SeqCst));
        assert!(s.write_permit().is_none(), "a write was let in after the gate closed");
        drop(work);
        assert_eq!(s.blocking(), 0);
        // Stopping alone is enough to refuse new background writes; a write a request in flight makes
        // while the core drains is still let in, until the gate closes.
        let t = Shutdown::default();
        t.begin();
        assert!(t.write_permit().is_none());
        assert!(t.try_write_permit().is_some());
        t.close_writes();
        assert!(t.try_write_permit().is_none() && t.writes_closed());
    }

    #[test]
    fn closing_the_app_refuses_writes_on_every_path_before_the_checkpoint() {
        let w = crate::functions::world::World::new("shutdown-close-writes");
        w.app.store.write(|wr| Ok(wr.conn().execute("create table if not exists probe (n integer)", [])?)).unwrap();
        w.app.close_writes();
        assert!(w.app.shutdown.is_set() && w.app.shutdown.writes_closed() && w.app.store.writes_closed());
        // A write that takes no permit (any path at all) is refused by the store itself.
        let refused = w.app.store.write(|wr| Ok(wr.conn().execute("insert into probe values (1)", [])?));
        assert!(refused.unwrap_err().to_string().contains(krnl_store::WRITES_CLOSED));
        assert!(w.app.shutdown.try_write_permit().is_none());
    }
}
