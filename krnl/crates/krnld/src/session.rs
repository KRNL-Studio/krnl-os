//! One terminal: a process in a PTY, every byte it printed (on disk, by offset), the screen it
//! shows now, and the viewers attached to it. A session outlives every viewer; only its process
//! ending, or `end`, stops it.
//!
//! The reader thread appends output to the log, feeds the screen and tells attachments, all
//! under the session's lock. An attach takes the same lock to subscribe and read the end offset
//! (and the screen), so what it is shown and what it hears next meet exactly.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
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
    pub title: String,
    pub run: Option<RunRef>,
    pub cols: u16,
    pub rows: u16,
}

pub struct Session {
    pub id: String,
    dir: PathBuf,
    inner: Mutex<Inner>,
    events: broadcast::Sender<Event>,
    changes: broadcast::Sender<SessionView>,
    pty: Mutex<Option<Pty>>,
}

struct Pty {
    master: Box<dyn MasterPty + Send>,
    input: std_mpsc::SyncSender<Vec<u8>>,
    /// The process group the session's process leads (it starts a new session on the PTY).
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

impl Session {
    pub fn spawn(
        id: String,
        dir: PathBuf,
        cmd: Command,
        changes: broadcast::Sender<SessionView>,
    ) -> anyhow::Result<Arc<Session>> {
        let size = PtySize { rows: cmd.rows.max(1), cols: cmd.cols.max(1), pixel_width: 0, pixel_height: 0 };
        let pair = native_pty_system().openpty(size)?;
        let mut builder = CommandBuilder::new(&cmd.program);
        builder.args(&cmd.args);
        builder.cwd(&cmd.cwd);
        builder.env("TERM", "xterm-256color");
        builder.env("COLORTERM", "truecolor");
        builder.env("KRNL_SESSION", &id);
        for (k, v) in &cmd.env {
            builder.env(k, v);
        }
        let mut child =
            pair.slave.spawn_command(builder).map_err(|e| anyhow::anyhow!("could not start {}: {e}", cmd.program))?;
        drop(pair.slave);
        let reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        let pid = child.process_id();

        fs::create_dir_all(&dir)?;
        let view = SessionView {
            id: id.clone(),
            title: cmd.title.clone(),
            kind: cmd.kind,
            run: cmd.run.clone(),
            cwd: cmd.cwd.to_string_lossy().into_owned(),
            pid,
            state: State::Running,
            exit: None,
            cols: size.cols,
            rows: size.rows,
            started_at: now_ms(),
            ended_at: None,
            end: 0,
            viewers: 0,
        };
        let (input, input_rx) = std_mpsc::sync_channel::<Vec<u8>>(INPUT_QUEUE);
        let session = Arc::new(Session {
            id,
            inner: Mutex::new(Inner {
                view,
                log: OutputLog::create(&dir.join("out"), Limits::default())?,
                screen: Some(Screen::new(size.rows, size.cols)),
                viewers: Vec::new(),
            }),
            dir,
            events: broadcast::channel(EVENTS).0,
            changes,
            pty: Mutex::new(Some(Pty { master: pair.master, input, group: pid.map(|p| p as i32) })),
        });
        session.persist(&lock(&session.inner).view);
        let _ = session.changes.send(session.view());

        let (drained, drained_rx) = std_mpsc::channel::<()>();
        let s = session.clone();
        std::thread::Builder::new().name(format!("krnld-read-{}", s.id)).spawn(move || {
            let mut reader = reader;
            let mut buf = vec![0u8; READ_CHUNK];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => s.on_output(&buf[..n]),
                }
            }
            let _ = drained.send(());
        })?;
        std::thread::Builder::new().name(format!("krnld-input-{}", session.id)).spawn(move || {
            let mut writer = writer;
            for data in input_rx {
                if writer.write_all(&data).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        })?;
        let s = session.clone();
        std::thread::Builder::new().name(format!("krnld-wait-{}", s.id)).spawn(move || {
            let status = child.wait();
            let _ = drained_rx.recv_timeout(DRAIN);
            let exit = match status {
                Ok(st) => match st.signal() {
                    Some(sig) => Exit { code: None, signal: Some(sig.to_string()) },
                    None => Exit { code: Some(st.exit_code()), signal: None },
                },
                Err(_) => Exit { code: None, signal: None },
            };
            s.on_exit(exit);
        })?;
        Ok(session)
    }

    /// A session left on disk by an earlier krnld. One still marked running was cut off when
    /// that krnld stopped (its PTY closed with it), so it is ended with no known exit.
    pub fn load(dir: PathBuf, changes: broadcast::Sender<SessionView>) -> Option<Arc<Session>> {
        let mut view: SessionView = serde_json::from_slice(&fs::read(dir.join("session.json")).ok()?).ok()?;
        let log = OutputLog::open(&dir.join("out"), Limits::default()).ok()?;
        view.end = log.end();
        view.viewers = 0;
        let cut_off = view.state == State::Running;
        if cut_off {
            view.state = State::Ended;
            view.exit = Some(Exit { code: None, signal: None });
            view.ended_at = Some(now_ms());
        }
        let session = Arc::new(Session {
            id: view.id.clone(),
            dir,
            inner: Mutex::new(Inner { view, log, screen: None, viewers: Vec::new() }),
            events: broadcast::channel(EVENTS).0,
            changes,
            pty: Mutex::new(None),
        });
        if cut_off {
            session.persist(&lock(&session.inner).view);
        }
        Some(session)
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn view(&self) -> SessionView {
        lock(&self.inner).view.clone()
    }

    fn persist(&self, view: &SessionView) {
        let tmp = self.dir.join("session.json.tmp");
        let written = serde_json::to_vec_pretty(view)
            .map_err(io::Error::other)
            .and_then(|bytes| fs::write(&tmp, bytes))
            .and_then(|_| fs::rename(&tmp, self.dir.join("session.json")));
        if let Err(e) = written {
            tracing::warn!(session = %self.id, "could not save the session: {e}");
        }
    }

    fn on_output(&self, data: &[u8]) {
        let mut inner = lock(&self.inner);
        let offset = inner.log.append(data);
        if let Some(screen) = inner.screen.as_mut() {
            screen.process(data);
        }
        inner.view.end = inner.log.end();
        let _ = self.events.send(Event::Output { offset, data: Arc::from(data) });
    }

    fn on_exit(&self, exit: Exit) {
        let view = {
            let mut inner = lock(&self.inner);
            inner.view.state = State::Ended;
            inner.view.exit = Some(exit.clone());
            inner.view.ended_at = Some(now_ms());
            let _ = self.events.send(Event::Exited(exit));
            inner.view.clone()
        };
        self.persist(&view);
        *lock(&self.pty) = None;
        let _ = self.changes.send(view);
    }

    fn screen_of(inner: &mut Inner) -> &mut Screen {
        if inner.screen.is_none() {
            let mut screen = Screen::new(inner.view.rows, inner.view.cols);
            let mut at = inner.log.start();
            while let Ok(data) = inner.log.read(at, READ_CHUNK) {
                if data.is_empty() {
                    break;
                }
                screen.process(&data);
                at += data.len() as u64;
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

    /// The screen now, and the offset it stands for.
    pub fn snapshot(&self) -> (u64, Vec<u8>) {
        let mut inner = lock(&self.inner);
        let end = inner.log.end();
        (end, Self::screen_of(&mut inner).snapshot())
    }

    pub fn input(&self, data: Vec<u8>) -> Result<(), ProtoError> {
        let pty = lock(&self.pty);
        let pty = pty.as_ref().ok_or_else(|| ProtoError::new(Code::Gone, "The session has ended."))?;
        match pty.input.try_send(data) {
            Ok(()) => Ok(()),
            Err(std_mpsc::TrySendError::Full(_)) => {
                tracing::warn!(session = %self.id, "dropped input: the terminal is not reading");
                Ok(())
            }
            Err(std_mpsc::TrySendError::Disconnected(_)) => Err(ProtoError::new(Code::Gone, "The session has ended.")),
        }
    }

    pub fn resize(&self, cols: u16, rows: u16, by: &str) -> Result<(), ProtoError> {
        let (cols, rows) = (cols.max(1), rows.max(1));
        {
            let pty = lock(&self.pty);
            let pty = pty.as_ref().ok_or_else(|| ProtoError::new(Code::Gone, "The session has ended."))?;
            pty.master
                .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                .map_err(|e| ProtoError::new(Code::BadRequest, format!("could not resize: {e}")))?;
        }
        let view = {
            let mut inner = lock(&self.inner);
            if let Some(screen) = inner.screen.as_mut() {
                screen.resize(rows, cols);
            }
            inner.view.cols = cols;
            inner.view.rows = rows;
            let _ = self.events.send(Event::Resized { cols, rows, by: by.to_string() });
            inner.view.clone()
        };
        self.persist(&view);
        let _ = self.changes.send(view);
        Ok(())
    }

    pub fn signal(&self, signal: Signal) -> Result<(), ProtoError> {
        let pty = lock(&self.pty);
        let pty = pty.as_ref().ok_or_else(|| ProtoError::new(Code::Gone, "The session has ended."))?;
        #[cfg(unix)]
        {
            let (group, sig) = match signal {
                Signal::Interrupt => (pty.master.process_group_leader().or(pty.group), libc::SIGINT),
                Signal::Terminate => (pty.group, libc::SIGTERM),
                Signal::Kill => (pty.group, libc::SIGKILL),
            };
            let group = group.ok_or_else(|| ProtoError::new(Code::Gone, "The session has no process."))?;
            // SAFETY: kill(2) with a negative pid signals that process group and touches no memory.
            unsafe { libc::kill(-group, sig) };
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let _ = (pty, signal);
            Err(ProtoError::new(Code::Unsupported, "Signals are not supported on this platform yet."))
        }
    }

    pub fn running(&self) -> bool {
        lock(&self.pty).is_some()
    }

    /// Ends the session: hang up, then terminate after 5 s, then kill after 10 s, stopping as
    /// soon as the process has gone. Safe to call twice.
    pub async fn end(self: &Arc<Self>) {
        #[cfg(unix)]
        {
            let group = match lock(&self.pty).as_ref() {
                Some(pty) => pty.group,
                None => return,
            };
            let Some(group) = group else { return };
            for (wait, sig) in [(0, libc::SIGHUP), (5, libc::SIGTERM), (5, libc::SIGKILL)] {
                tokio::time::sleep(Duration::from_secs(wait)).await;
                if !self.running() {
                    return;
                }
                // SAFETY: as in `signal`.
                unsafe { libc::kill(-group, sig) };
            }
        }
    }
}
