//! One terminal: a process in a PTY, every byte it printed (on disk, by offset), the screen it
//! shows now, and the viewers attached to it. A session outlives every viewer; only its process
//! ending, or `end`, stops it.
//!
//! The reader thread appends output to the log, feeds the screen and tells attachments, all
//! under the session's lock. An attach takes the same lock to subscribe and read the end offset
//! (and the screen), so what it is shown and what it hears next meet exactly.
//!
//! A session's output ends with its `Exited` event: once the process has exited and its last
//! output has drained, krnld stops keeping it. A person's terminal is then closed, so a process
//! left behind hears a hangup. A run's terminal (`Command::keep_open`) is read until nothing
//! holds it, and what is printed after `Exited` is dropped, as a pipe nobody reads would be.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use tokio::sync::broadcast;

use crate::output::{Limits, OutputLog};
use crate::protocol::{
    AttachFrom, Begin, Code, Exit, Kind, Mode, Named, ProtoError, RunRef, Seen, SessionView, Signal, State, Viewer,
};
use crate::screen::Screen;

/// How many events an attachment may fall behind before it is shown a fresh screen instead.
/// With reads of up to `READ_CHUNK`, this bounds what one session buffers to 4 MiB.
const EVENTS: usize = 64;
const READ_CHUNK: usize = 64 * 1024;
/// Keystrokes waiting for a terminal that is not reading them.
const INPUT_QUEUE: usize = 256;
/// How long an exited process's last output has to arrive before the session says it ended.
const DRAIN: Duration = Duration::from_secs(1);
/// How often a quiet terminal's reader checks whether its session has ended.
#[cfg(unix)]
const POLL_MS: i32 = 200;
/// The largest terminal a viewer may ask for. It bounds the emulator's memory (with its
/// scrollback, a few tens of MB) and keeps a plain-text screen within one frame.
pub const MAX_COLS: u16 = 500;
pub const MAX_ROWS: u16 = 200;

fn clamp_size(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(1, MAX_COLS), rows.clamp(1, MAX_ROWS))
}

/// What an attachment hears, in the order it happened.
#[derive(Debug, Clone)]
pub enum Event {
    Output { offset: u64, data: Arc<[u8]> },
    Resized { cols: u16, rows: u16, by: String },
    Viewers(Vec<Seen>),
    Exited(Exit),
}

/// What to run in a new session.
#[derive(Debug, Clone)]
pub struct Command {
    pub kind: Kind,
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub title: String,
    pub run: Option<RunRef>,
    pub key: Option<String>,
    pub cols: u16,
    pub rows: u16,
    /// Hears the output as it comes, beside the log (`Tap`).
    pub tap: Option<Tap>,
    /// Keeps the terminal open, read and its output dropped, after the process has exited, for as
    /// long as something it left holds the terminal: a run's dev server can then go on writing,
    /// as it could to the pipes today's runner gives it (KOB-410). Off for a person's terminal.
    pub keep_open: bool,
}

/// Output as the terminal prints it, for a caller that must keep some of it whatever happens to
/// the log on disk: the runner keeps a run's tail from it, so a full disk never loses a report.
/// It is called under the session's lock, so it must be quick and take none of the session's.
#[derive(Clone)]
pub struct Tap(pub Arc<TapFn>);

pub type TapFn = dyn Fn(&[u8]) + Send + Sync;

impl std::fmt::Debug for Tap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Tap")
    }
}

pub(crate) type EndHook = Arc<dyn Fn() + Send + Sync>;

const STARTING_MARKER: &str = "starting";

pub struct Session {
    pub id: String,
    dir: PathBuf,
    inner: Mutex<Inner>,
    events: broadcast::Sender<Event>,
    changes: broadcast::Sender<SessionView>,
    pty: Mutex<Option<Pty>>,
    /// Held while `session.json` is written, so saves never interleave and the last one written
    /// is the newest.
    saving: Mutex<()>,
    /// Whether a background save is waiting to start (`save_soon`), so a burst of resizes queues
    /// one save, not one each.
    save_queued: AtomicBool,
    /// Whether the session has ended and that is saved: until then it counts as running, so a
    /// krnld is not replaced between its process exiting and its exit being kept.
    settled: AtomicBool,
    tap: Option<Tap>,
    on_end: Option<EndHook>,
}

struct Pty {
    master: Box<dyn MasterPty + Send>,
    input: std_mpsc::SyncSender<Vec<u8>>,
    /// The process group the session's process leads (it starts a new session on the PTY). Set
    /// to None, under this lock, once the process has exited and before it is reaped, so no
    /// signal can reach a group id the system has handed to someone else.
    group: Option<i32>,
}

struct Inner {
    view: SessionView,
    log: OutputLog,
    /// None for a session read back from disk, until someone asks for its screen.
    screen: Option<Screen>,
    viewers: Vec<(u64, Seen)>,
}

/// A new attachment: what to show first, and the events after it.
pub struct Attachment {
    pub events: broadcast::Receiver<Event>,
    pub begin: Begin,
    pub snapshot: Option<Vec<u8>>,
    pub start: u64,
    pub end: u64,
    pub cols: u16,
    pub rows: u16,
    /// Set when the session had already ended, since its `Exited` event is not sent again.
    pub exited: Option<Exit>,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(all(test, unix))]
thread_local! {
    static FAIL_WAIT_THREAD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

impl Session {
    /// Starts `cmd` in a new session. A spawn that fails leaves nothing behind: no process and
    /// no folder.
    pub fn spawn(
        id: String,
        dir: PathBuf,
        cmd: Command,
        changes: broadcast::Sender<SessionView>,
    ) -> anyhow::Result<Arc<Session>> {
        Self::spawn_with_end(id, dir, cmd, changes, None, None)
    }

    pub(crate) fn spawn_with_end(
        id: String,
        dir: PathBuf,
        cmd: Command,
        changes: broadcast::Sender<SessionView>,
        on_end: Option<EndHook>,
        confirm: Option<&dyn Fn() -> anyhow::Result<()>>,
    ) -> anyhow::Result<Arc<Session>> {
        let started = Self::start(id, &dir, cmd, changes, on_end, confirm);
        if started.is_err() {
            let _ = fs::remove_dir_all(&dir);
        }
        started
    }

    fn start(
        id: String,
        dir: &Path,
        cmd: Command,
        changes: broadcast::Sender<SessionView>,
        on_end: Option<EndHook>,
        confirm: Option<&dyn Fn() -> anyhow::Result<()>>,
    ) -> anyhow::Result<Arc<Session>> {
        // The PTY library would start the command in the home folder instead.
        if !cmd.cwd.is_dir() {
            anyhow::bail!("{} is not a folder", cmd.cwd.display());
        }
        let (cols, rows) = clamp_size(cmd.cols, cmd.rows);
        let size = PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
        fs::create_dir_all(dir)?;
        let starting = dir.join(STARTING_MARKER);
        // Save the marker before writing anything the loader would accept.
        fs::OpenOptions::new().write(true).create_new(true).open(&starting)?.sync_all()?;
        fs::File::open(dir)?.sync_all()?;
        let log = OutputLog::create(&dir.join("out"), Limits::default())?;
        let pair = native_pty_system().openpty(size)?;
        let reader = terminal_reader(&*pair.master)?;
        let writer = pair.master.take_writer()?;
        let view = SessionView {
            id: id.clone(),
            title: cmd.title.clone(),
            kind: cmd.kind,
            run: cmd.run.clone(),
            key: cmd.key.clone(),
            cwd: cmd.cwd.to_string_lossy().into_owned(),
            pid: None,
            state: State::Running,
            exit: None,
            cols,
            rows,
            started_at: now_ms(),
            ended_at: None,
            end: 0,
            viewers: 0,
        };
        let (input, input_rx) = std_mpsc::sync_channel::<Vec<u8>>(INPUT_QUEUE);
        let session = Arc::new(Session {
            id: id.clone(),
            inner: Mutex::new(Inner { view, log, screen: Some(Screen::new(rows, cols)), viewers: Vec::new() }),
            dir: dir.to_path_buf(),
            events: broadcast::channel(EVENTS).0,
            changes,
            pty: Mutex::new(None),
            saving: Mutex::new(()),
            settled: AtomicBool::new(false),
            save_queued: AtomicBool::new(false),
            tap: cmd.tap.clone(),
            on_end,
        });
        // Nothing has started yet, so a session that cannot be saved is refused cleanly.
        session.persist()?;

        // Start all three threads before the process so a thread creation failure cannot lose a
        // command that already ran.
        let (drained, drained_rx) = std_mpsc::channel::<()>();
        let s = session.clone();
        let keep_open = cmd.keep_open;
        std::thread::Builder::new().name(format!("krnld-read-{id}")).spawn(move || {
            let mut reader = reader;
            let open = read_until_ended(&mut reader, &s);
            let _ = drained.send(());
            // What a leftover prints from here is dropped, and nothing of the session is held
            // while it goes on: only this thread and the terminal's descriptor.
            drop(s);
            if open && keep_open {
                drain(reader);
            }
        })?;
        // From here the reader holds the session, so a failure ends it before `spawn` removes its
        // folder: output read after that is dropped, never written into the folder being removed.
        std::thread::Builder::new()
            .name(format!("krnld-input-{id}"))
            .spawn(move || {
                let mut writer = writer;
                for data in input_rx {
                    if writer.write_all(&data).and_then(|_| writer.flush()).is_err() {
                        break;
                    }
                }
            })
            .map_err(|e| session.abandon(e.into()))?;

        let mut builder = CommandBuilder::new(&cmd.program);
        builder.args(&cmd.args);
        builder.cwd(&cmd.cwd);
        builder.env("TERM", "xterm-256color");
        builder.env("COLORTERM", "truecolor");
        builder.env("KRNL_SESSION", &id);
        for name in &cmd.env_remove {
            builder.env_remove(name);
        }
        for (k, v) in &cmd.env {
            builder.env(k, v);
        }
        let (started, child_ready) = std_mpsc::channel::<(Box<dyn portable_pty::Child + Send + Sync>, Option<u32>)>();
        let s = session.clone();
        let wait = move || {
            let Ok((mut child, pid)) = child_ready.recv() else { return };
            let signal_number = wait_without_reaping(pid);
            if let Some(pty) = lock(&s.pty).as_mut() {
                pty.group = None;
            }
            let status = child.wait();
            let _ = drained_rx.recv_timeout(DRAIN);
            let exit = match status {
                Ok(st) => match st.signal() {
                    Some(sig) => Exit { code: None, signal: Some(sig.to_string()), signal_number },
                    None => Exit { code: Some(st.exit_code()), signal: None, signal_number: None },
                },
                Err(_) => Exit { code: None, signal: None, signal_number },
            };
            s.on_exit(exit);
        };
        session.spawn_wait_thread(wait).map_err(|e| session.abandon(e.into()))?;

        let mut child = pair
            .slave
            .spawn_command(builder)
            .map_err(|e| session.abandon(anyhow::anyhow!("could not start {}: {e}", cmd.program)))?;
        drop(pair.slave);
        let pid = child.process_id();
        if let Some(confirm) = confirm {
            if let Err(e) = confirm() {
                #[cfg(unix)]
                if let Some(pid) = pid {
                    // SAFETY: the waiter has not received this child, so its group ID is pinned.
                    unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
                }
                let _ = child.kill();
                let _ = child.wait();
                return Err(session.abandon(e));
            }
        }
        *lock(&session.pty) = Some(Pty { master: pair.master, input, group: pid.map(|p| p as i32) });
        lock(&session.inner).view.pid = pid;
        if started.send((child, pid)).is_err() {
            session.stop_now();
            reap(pid);
            *lock(&session.pty) = None;
            return Err(session.abandon(anyhow::anyhow!("the wait thread did not take the started command")));
        }
        if let Err(e) = session.persist() {
            tracing::warn!(session = %id, "could not save the session: {e}");
        }
        // The child and its waiter are ready. Only now can a restart load this directory.
        if let Err(e) = fs::remove_file(starting).and_then(|()| fs::File::open(dir)?.sync_all()) {
            tracing::warn!(session = %id, "could not publish the session: {e}");
        }
        let _ = session.changes.send(session.view());
        Ok(session)
    }

    fn spawn_wait_thread(&self, wait: impl FnOnce() + Send + 'static) -> io::Result<()> {
        #[cfg(all(test, unix))]
        if FAIL_WAIT_THREAD.take() {
            let point = if lock(&self.inner).view.pid.is_some() { "after" } else { "before" };
            return Err(io::Error::other(format!("wait thread creation failed {point} command spawn")));
        }
        std::thread::Builder::new().name(format!("krnld-wait-{}", self.id)).spawn(wait)?;
        Ok(())
    }

    /// Ends a session whose spawn failed, and returns why. It is ended under the lock output is
    /// kept under, so once this returns nothing more is written into its folder.
    fn abandon(&self, e: anyhow::Error) -> anyhow::Error {
        lock(&self.inner).view.state = State::Ended;
        e
    }

    /// Kills the session's process group at once (a spawn that failed part-way).
    fn stop_now(&self) {
        #[cfg(unix)]
        if let Some(group) = lock(&self.pty).as_ref().and_then(|p| p.group) {
            // SAFETY: kill(2) with a negative pid signals that process group and touches no memory.
            unsafe { libc::kill(-group, libc::SIGKILL) };
        }
    }

    /// A session left on disk by an earlier krnld. One still marked running was cut off when
    /// that krnld stopped (its PTY closed with it), so it is ended with no known exit.
    pub fn load(dir: PathBuf, changes: broadcast::Sender<SessionView>) -> Option<Arc<Session>> {
        // An interrupted or failed spawn may leave both metadata and output on disk.
        if !matches!(fs::symlink_metadata(dir.join(STARTING_MARKER)), Err(e) if e.kind() == io::ErrorKind::NotFound) {
            return None;
        }
        let mut view: SessionView = serde_json::from_slice(&fs::read(dir.join("session.json")).ok()?).ok()?;
        let log = OutputLog::open(&dir.join("out"), Limits::default()).ok()?;
        view.end = log.end();
        // A terminal no bigger than a new one may be, whatever an earlier krnld allowed.
        (view.cols, view.rows) = clamp_size(view.cols, view.rows);
        view.viewers = 0;
        let cut_off = view.state == State::Running;
        if cut_off {
            view.state = State::Ended;
            view.exit = Some(Exit { code: None, signal: None, signal_number: None });
            view.ended_at = Some(now_ms());
        }
        let session = Arc::new(Session {
            id: view.id.clone(),
            dir,
            inner: Mutex::new(Inner { view, log, screen: None, viewers: Vec::new() }),
            events: broadcast::channel(EVENTS).0,
            changes,
            pty: Mutex::new(None),
            saving: Mutex::new(()),
            settled: AtomicBool::new(true),
            save_queued: AtomicBool::new(false),
            tap: None,
            on_end: None,
        });
        if cut_off {
            if let Err(e) = session.persist() {
                tracing::warn!(session = %session.id, "could not save the session: {e}");
            }
        }
        Some(session)
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn view(&self) -> SessionView {
        lock(&self.inner).view.clone()
    }

    /// Whether the session has ended and its end is saved (`settled`). An end that could not be
    /// saved when it came (a full disk, say) is tried again here.
    pub fn settled(&self) -> bool {
        if self.settled.load(Ordering::SeqCst) {
            return true;
        }
        if !self.ended() {
            return false;
        }
        match self.persist() {
            Ok(()) => {
                self.settled.store(true, Ordering::SeqCst);
                true
            }
            Err(e) => {
                tracing::warn!(session = %self.id, "could not save the session's end: {e}");
                false
            }
        }
    }

    /// Writes the session as it is now to `session.json`, atomically. Saves are serialised and
    /// each reads the view once it holds the lock, so a slow save never puts back an older state.
    fn persist(&self) -> io::Result<()> {
        let _saving = lock(&self.saving);
        let view = self.view();
        let tmp = self.dir.join("session.json.tmp");
        let bytes = serde_json::to_vec_pretty(&view).map_err(io::Error::other)?;
        // Synced before the rename, so a power cut cannot leave an empty session.json in place of
        // the old one (the session would then no longer load).
        let mut file = fs::File::create(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, self.dir.join("session.json"))
    }

    fn save(&self) {
        if let Err(e) = self.persist() {
            tracing::warn!(session = %self.id, "could not save the session: {e}");
        }
    }

    /// Saves on a blocking thread, with at most one save waiting: a save syncs to disk, and dragging
    /// a window sends a stream of resizes, which must not hold up the viewer's connection. A save
    /// reads the view once it holds the lock, so the waiting one records the newest size.
    fn save_soon(self: &Arc<Self>) {
        if self.save_queued.swap(true, Ordering::SeqCst) {
            return;
        }
        let session = self.clone();
        tokio::task::spawn_blocking(move || {
            session.save_queued.store(false, Ordering::SeqCst);
            session.save();
        });
    }

    /// Keeps and shows output. Returns false once the session has ended, since nothing is kept
    /// after `Exited`: a viewer that leaves when it hears `Exited` has missed nothing.
    fn on_output(&self, data: &[u8]) -> bool {
        let mut inner = lock(&self.inner);
        if inner.view.state == State::Ended {
            return false;
        }
        if let Some(tap) = &self.tap {
            (tap.0)(data);
        }
        let offset = inner.log.append(data);
        if let Some(screen) = inner.screen.as_mut() {
            screen.process(data);
        }
        inner.view.end = inner.log.end();
        let _ = self.events.send(Event::Output { offset, data: Arc::from(data) });
        true
    }

    fn ended(&self) -> bool {
        lock(&self.inner).view.state == State::Ended
    }

    fn on_exit(&self, exit: Exit) {
        {
            let mut inner = lock(&self.inner);
            inner.view.state = State::Ended;
            inner.view.exit = Some(exit.clone());
            inner.view.ended_at = Some(now_ms());
            let _ = self.events.send(Event::Exited(exit));
        }
        match self.persist() {
            Ok(()) => self.settled.store(true, Ordering::SeqCst),
            Err(e) => {
                tracing::warn!(session = %self.id, "could not save the session's end, so it counts as running until it is: {e}")
            }
        }
        *lock(&self.pty) = None;
        let _ = self.changes.send(self.view());
    }

    fn screen_of(inner: &mut Inner) -> &mut Screen {
        if inner.screen.is_none() {
            let mut screen = Screen::new(inner.view.rows, inner.view.cols);
            let mut at = inner.log.start();
            while at < inner.log.end() {
                match inner.log.read(at, READ_CHUNK) {
                    Ok(data) if !data.is_empty() => {
                        screen.process(&data);
                        at += data.len() as u64;
                    }
                    _ => match inner.log.next_kept(at) {
                        Some(next) => at = next,
                        None => break,
                    },
                }
            }
            inner.screen = Some(screen);
        }
        inner.screen.as_mut().unwrap()
    }

    pub fn attach(&self, key: u64, viewer: &Viewer, mode: Mode, from: AttachFrom) -> Attachment {
        let mut inner = lock(&self.inner);
        let events = self.events.subscribe();
        let (start, end) = (inner.log.start(), inner.log.end());
        let begin = match from {
            AttachFrom::Named(Named::Start) => Begin::Bytes(start),
            AttachFrom::Offset { offset } if (start..=end).contains(&offset) => Begin::Bytes(offset),
            _ => Begin::Screen(end),
        };
        let snapshot = matches!(begin, Begin::Screen(_)).then(|| Self::screen_of(&mut inner).snapshot());
        inner.viewers.push((key, Seen { name: viewer.name.clone(), device: viewer.device.clone(), mode }));
        let seen = inner.viewers.iter().map(|(_, s)| s.clone()).collect();
        let _ = self.events.send(Event::Viewers(seen));
        inner.view.viewers = inner.viewers.len();
        let attachment = Attachment {
            events,
            begin,
            snapshot,
            start,
            end,
            cols: inner.view.cols,
            rows: inner.view.rows,
            exited: inner.view.exit.clone().filter(|_| inner.view.state == State::Ended),
        };
        let view = inner.view.clone();
        drop(inner);
        let _ = self.changes.send(view);
        attachment
    }

    pub fn detach(&self, key: u64) {
        let mut inner = lock(&self.inner);
        inner.viewers.retain(|(k, _)| *k != key);
        let seen = inner.viewers.iter().map(|(_, s)| s.clone()).collect();
        let _ = self.events.send(Event::Viewers(seen));
        inner.view.viewers = inner.viewers.len();
        let view = inner.view.clone();
        drop(inner);
        let _ = self.changes.send(view);
    }

    /// Up to `max` bytes of output from `from`, or an error if they are no longer kept.
    pub fn read(&self, from: u64, max: usize) -> io::Result<Vec<u8>> {
        lock(&self.inner).log.read(from, max)
    }

    /// The screen now, the offset it stands for, and the session's exit if it has ended. All
    /// three are read together, and nothing is printed after an exit, so a screen taken from an
    /// ended session holds all of its output.
    pub fn snapshot(&self) -> (u64, Vec<u8>, Option<Exit>) {
        let mut inner = lock(&self.inner);
        let end = inner.log.end();
        let exit = inner.view.exit.clone().filter(|_| inner.view.state == State::Ended);
        (end, Self::screen_of(&mut inner).snapshot(), exit)
    }

    pub fn input(&self, data: Vec<u8>) -> Result<(), ProtoError> {
        let pty = lock(&self.pty);
        let pty = pty.as_ref().ok_or_else(|| ProtoError::new(Code::Gone, "The session has ended."))?;
        match pty.input.try_send(data) {
            Ok(()) => Ok(()),
            Err(std_mpsc::TrySendError::Full(_)) => Err(ProtoError::new(
                Code::Busy,
                "The terminal is not reading its input, so this input was not sent. Send it again later.",
            )),
            Err(std_mpsc::TrySendError::Disconnected(_)) => Err(ProtoError::new(Code::Gone, "The session has ended.")),
        }
    }

    /// Resizes the PTY and the screen together, holding the session's lock so no output is fed
    /// to the screen between the two and two resizes cannot cross.
    pub fn resize(self: &Arc<Self>, cols: u16, rows: u16, by: &str) -> Result<(), ProtoError> {
        let (cols, rows) = clamp_size(cols, rows);
        {
            let mut inner = lock(&self.inner);
            let pty = lock(&self.pty);
            let pty = pty.as_ref().ok_or_else(|| ProtoError::new(Code::Gone, "The session has ended."))?;
            pty.master
                .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                .map_err(|e| ProtoError::new(Code::BadRequest, format!("could not resize: {e}")))?;
            if let Some(screen) = inner.screen.as_mut() {
                screen.resize(rows, cols);
            }
            inner.view.cols = cols;
            inner.view.rows = rows;
            let _ = self.events.send(Event::Resized { cols, rows, by: by.to_string() });
        }
        self.save_soon();
        let _ = self.changes.send(self.view());
        Ok(())
    }

    pub fn signal(&self, signal: Signal) -> Result<(), ProtoError> {
        let pty = lock(&self.pty);
        let pty = pty.as_ref().ok_or_else(|| ProtoError::new(Code::Gone, "The session has ended."))?;
        #[cfg(unix)]
        {
            let sig = match signal {
                Signal::Interrupt => {
                    let fd = pty.master.as_raw_fd().ok_or_else(|| ProtoError::new(Code::Gone, "No terminal."))?;
                    // TIOCSIG has the system signal the terminal's foreground group itself, so that
                    // group cannot exit and have its id reused between being read and signalled.
                    // SAFETY: ioctl(2) on the master's open descriptor; TIOCSIG takes the signal
                    // by value and touches no memory.
                    if unsafe { libc::ioctl(fd, libc::TIOCSIG as _, libc::SIGINT) } != 0 {
                        let e = io::Error::last_os_error();
                        return Err(ProtoError::new(Code::Gone, format!("Could not interrupt the session: {e}.")));
                    }
                    return Ok(());
                }
                Signal::Terminate => libc::SIGTERM,
                Signal::Kill => libc::SIGKILL,
            };
            let group = pty.group.ok_or_else(|| ProtoError::new(Code::Gone, "The session has no process."))?;
            // SAFETY: kill(2) with a negative pid signals that process group and touches no memory.
            // The group is the session's own, pinned until the wait thread clears it under this lock.
            unsafe { libc::kill(-group, sig) };
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let _ = (pty, signal);
            Err(ProtoError::new(Code::Unsupported, "Signals are not supported on this platform yet."))
        }
    }

    /// Uses the terminal's session ID while its leader still pins it. The wait thread
    /// cannot reap that leader while this callback is using the ID.
    #[cfg(target_os = "linux")]
    pub(crate) fn with_process_group<T>(&self, f: impl FnOnce(i32) -> T) -> Option<T> {
        let pty = lock(&self.pty);
        pty.as_ref()?.group.map(f)
    }

    pub fn running(&self) -> bool {
        lock(&self.pty).is_some()
    }

    /// Whether the process has exited. It is true before the session has ended, which waits up
    /// to `DRAIN` for the last output (a process left behind can hold the terminal open).
    pub fn exited(&self) -> bool {
        lock(&self.pty).as_ref().is_none_or(|p| p.group.is_none())
    }

    /// Ends the session: hang up, then terminate after 5 s, then kill after 10 s, stopping as
    /// soon as the process has gone. Safe to call twice. Each signal is sent under the lock the
    /// wait thread clears the group under, so none can reach a reused group id.
    pub async fn end(self: &Arc<Self>) {
        if let Some(on_end) = &self.on_end {
            on_end();
            return;
        }
        #[cfg(unix)]
        for (wait, sig) in [(0, libc::SIGHUP), (5, libc::SIGTERM), (5, libc::SIGKILL)] {
            tokio::time::sleep(Duration::from_secs(wait)).await;
            let pty = lock(&self.pty);
            let Some(group) = pty.as_ref().and_then(|p| p.group) else { return };
            // SAFETY: as in `signal`.
            unsafe { libc::kill(-group, sig) };
        }
    }
}

/// A reader of the terminal's output with a descriptor of its own, so it can wait with poll.
#[cfg(unix)]
fn terminal_reader(master: &(dyn MasterPty + Send)) -> anyhow::Result<fs::File> {
    let fd = master.as_raw_fd().ok_or_else(|| anyhow::anyhow!("the terminal has no descriptor"))?;
    // SAFETY: `fd` is the master's descriptor, open for as long as `master` is borrowed here.
    let own = unsafe { std::os::fd::BorrowedFd::borrow_raw(fd) }.try_clone_to_owned()?;
    Ok(fs::File::from(own))
}

#[cfg(not(unix))]
fn terminal_reader(master: &(dyn MasterPty + Send)) -> anyhow::Result<Box<dyn Read + Send>> {
    Ok(master.try_clone_reader()?)
}

/// Feeds the terminal's output to the session until the terminal closes or the session ends,
/// and says whether the terminal is still open: something the process left holds it.
/// It never blocks for longer than `POLL_MS`, so a terminal a leftover process keeps open is
/// still let go of once the session has ended.
#[cfg(unix)]
fn read_until_ended(reader: &mut fs::File, s: &Session) -> bool {
    use std::os::fd::AsRawFd;
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        let mut fds = libc::pollfd { fd: reader.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: poll(2) reads and writes only `fds`, which we own.
        match unsafe { libc::poll(&mut fds, 1, POLL_MS) } {
            0 if s.ended() => return true,
            0 => continue,
            n if n < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted => continue,
            n if n < 0 => return false,
            _ => {}
        }
        match reader.read(&mut buf) {
            Ok(0) => return false,
            Ok(n) => {
                if !s.on_output(&buf[..n]) {
                    return true;
                }
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => return false,
        }
    }
}

#[cfg(not(unix))]
fn read_until_ended(reader: &mut Box<dyn Read + Send>, s: &Session) -> bool {
    let mut buf = vec![0u8; READ_CHUNK];
    while let Ok(n @ 1..) = reader.read(&mut buf) {
        if !s.on_output(&buf[..n]) {
            return true;
        }
    }
    false
}

/// Reads a terminal and drops what it prints until nothing holds it open (`Command::keep_open`),
/// so what holds it can go on writing, as into a pipe nobody reads.
fn drain(mut reader: impl Read) {
    let mut buf = vec![0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => return,
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => return,
        }
    }
}

/// Reaps process `pid` (a spawn that failed after killing it).
fn reap(pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        let mut status = 0;
        // SAFETY: waitpid(2) writes only into `status`, which we own.
        while unsafe { libc::waitpid(pid as libc::pid_t, &mut status, 0) } < 0
            && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted
        {}
    }
    #[cfg(not(unix))]
    let _ = pid;
}

/// Blocks until process `pid` has exited, without reaping it: until it is reaped its id, and so
/// its process group's id, cannot be given to another process. Returns the signal that killed it.
fn wait_without_reaping(pid: Option<u32>) -> Option<i32> {
    #[cfg(unix)]
    if let Some(pid) = pid {
        loop {
            // SAFETY: zero is a valid initial value for siginfo_t, and waitid writes into it.
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            // SAFETY: waitid writes only into the valid siginfo_t above.
            let done =
                unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOWAIT) };
            if done == 0 {
                return match info.si_code {
                    // SAFETY: waitid filled in the child status, which holds the signal in these cases.
                    libc::CLD_KILLED | libc::CLD_DUMPED => Some(unsafe { info.si_status() }),
                    _ => None,
                };
            }
            if io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                break;
            }
        }
    }
    #[cfg(not(unix))]
    let _ = pid;
    None
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::daemon::Daemon;

    #[test]
    fn a_failed_spawn_left_on_disk_is_invisible_to_reload() {
        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let temp = Temp(std::env::temp_dir().join(format!("krnld-test-unpublished-{}", uuid::Uuid::now_v7().simple())));
        fs::create_dir(&temp.0).unwrap();
        let cmd = Command {
            kind: Kind::Shell,
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "printf started".into()],
            cwd: temp.0.clone(),
            env: Vec::new(),
            env_remove: Vec::new(),
            title: "test".into(),
            run: None,
            key: None,
            cols: 80,
            rows: 24,
            tap: None,
            keep_open: false,
        };
        let changes = broadcast::channel(8).0;
        let dir = temp.0.join("s_incomplete");
        FAIL_WAIT_THREAD.set(true);
        // Bypass the cleanup in spawn to simulate a directory the file system could not remove.
        assert!(Session::start("s_incomplete".into(), &dir, cmd.clone(), changes.clone(), None, None).is_err());
        assert!(dir.join("session.json").is_file());
        assert!(Session::load(dir, changes.clone()).is_none());

        let dir = temp.0.join("s_published");
        let session = Session::spawn("s_published".into(), dir.clone(), cmd, changes.clone()).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !session.settled() {
            assert!(std::time::Instant::now() < deadline, "the successful session ended");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(Session::load(dir, changes).is_some());
    }

    /// A resize never waits for a save: a save syncs to disk, and a drag sends many resizes.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_resize_does_not_wait_for_the_save() {
        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let temp = Temp(std::env::temp_dir().join(format!("krnld-test-resize-{}", uuid::Uuid::now_v7().simple())));
        fs::create_dir(&temp.0).unwrap();
        let cmd = Command {
            kind: Kind::Shell,
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "sleep 30".into()],
            cwd: temp.0.clone(),
            env: Vec::new(),
            env_remove: Vec::new(),
            title: "test".into(),
            run: None,
            key: None,
            cols: 80,
            rows: 24,
            tap: None,
            keep_open: false,
        };
        let dir = temp.0.join("s_resized");
        let session = Session::spawn("s_resized".into(), dir.clone(), cmd, broadcast::channel(8).0).unwrap();
        {
            // A save in progress holds this lock: the resize must still come back.
            let _saving = lock(&session.saving);
            for cols in [100, 101, 102] {
                session.resize(cols, 30, "ada").unwrap();
            }
        }
        let saved_cols = || {
            let saved: serde_json::Value =
                serde_json::from_slice(&fs::read(dir.join("session.json")).unwrap()).unwrap();
            saved["cols"].clone()
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while saved_cols() != serde_json::json!(102) {
            assert!(std::time::Instant::now() < deadline, "the newest size was never saved");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        session.signal(Signal::Kill).unwrap();
    }

    #[test]
    fn a_session_folder_that_does_not_load_goes_once_it_is_old() {
        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let temp = Temp(std::env::temp_dir().join(format!("krnld-test-unloadable-{}", uuid::Uuid::now_v7().simple())));
        let sessions = temp.0.join("sessions");
        let old = std::time::SystemTime::now() - Duration::from_secs(8 * 24 * 60 * 60);
        for (name, at) in [("s_old", Some(old)), ("s_recent", None)] {
            let dir = sessions.join(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("session.json"), b"").unwrap();
            fs::write(dir.join("out"), b"output").unwrap();
            if let Some(at) = at {
                for path in [dir.join("session.json"), dir.join("out"), dir.clone()] {
                    fs::File::open(&path).unwrap().set_modified(at).unwrap();
                }
            }
        }
        let daemon = Daemon::open(&temp.0).unwrap();
        assert!(daemon.list().is_empty());
        assert!(!sessions.join("s_old").exists());
        assert!(sessions.join("s_recent").join("out").exists());
        // The machine id is written once and read back the same.
        let id = fs::read_to_string(temp.0.join("machine-id")).unwrap();
        drop(daemon);
        Daemon::open(&temp.0).unwrap();
        assert_eq!(fs::read_to_string(temp.0.join("machine-id")).unwrap(), id);
    }

    #[test]
    fn a_wait_thread_failure_leaves_the_command_unstarted_for_retry() {
        struct Temp(PathBuf);
        impl Drop for Temp {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let temp = Temp(std::env::temp_dir().join(format!("krnld-test-wait-{}", uuid::Uuid::now_v7().simple())));
        let daemon = Daemon::open(&temp.0).unwrap();
        let cmd = Command {
            kind: Kind::Shell,
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "printf started".into()],
            cwd: temp.0.clone(),
            env: Vec::new(),
            env_remove: Vec::new(),
            title: "test".into(),
            run: None,
            key: Some("retry".into()),
            cols: 80,
            rows: 24,
            tap: None,
            keep_open: false,
        };

        FAIL_WAIT_THREAD.set(true);
        let failure = daemon.spawn(cmd.clone()).err().expect("creation of the wait thread failed");
        assert_eq!(failure.message, "wait thread creation failed before command spawn");
        assert!(daemon.list().is_empty());
        assert_eq!(fs::read_dir(temp.0.join("sessions")).unwrap().count(), 0);

        let session = daemon.spawn(cmd.clone()).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while !session.settled() {
            assert!(std::time::Instant::now() < deadline, "the retried session ended");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(Arc::ptr_eq(&session, &daemon.spawn(cmd).unwrap()));
        assert_eq!(session.read(0, 64).unwrap(), b"started");
        assert_eq!(daemon.list().len(), 1);
    }
}
