//! The daemon: every session on this machine, and the connections viewers make to it. A
//! connection is any byte stream (the local socket, an SSH channel through `krnld pipe`, or a
//! test's in-memory pipe), so all of them are served by `serve_connection`.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{broadcast, mpsc, Notify};
use tokio::task::JoinHandle;

use crate::agents::{self, Scanner};
use crate::protocol::{
    event, read_frame, refusal, reply, write_frame, Agent, Begin, Code, Exit, Frame, Kind, Machine, Mode, ProtoError,
    ReadError, Request, SessionView, Spawn, State, Viewer, VERSION,
};
use crate::session::{now_ms, Attachment, Command, EndHook, Event, Session};

/// Ended sessions, with their output, are kept this long.
const KEEP_ENDED_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Frames waiting to be written to one connection. A connection that cannot keep up stops its
/// attachments reading, and they are shown a fresh screen when they catch up. Keep this small:
/// krnld can collapse a backlog into one screen, and nothing downstream can.
const OUTBOX: usize = 64;
/// The longest viewer name or device name krnld keeps.
const VIEWER_NAME_MAX: usize = 100;
/// How often a viewer watching the agent list has the machine's processes read again.
const AGENTS_EVERY: Duration = Duration::from_secs(3);
/// How much output an attachment reads from disk at a time while catching up.
const CATCH_UP: usize = 256 * 1024;
/// The longest title krnld keeps, and the longest spawn key and folder it accepts. They bound a
/// session's view, so the reply to a spawn always fits in one frame.
const TITLE_MAX: usize = 200;
const KEY_MAX: usize = 200;
const CWD_MAX: usize = 4096;

pub struct Daemon {
    pub machine: Machine,
    /// The state folder's lock, held for as long as this daemon lives.
    _lock: StateLock,
    sessions_dir: PathBuf,
    sessions: Mutex<BTreeMap<String, Arc<Session>>>,
    /// Held while a session starts, so two spawns with one key cannot both start.
    spawning: Mutex<()>,
    /// How many connections have asked this krnld to retire (`Request::Retire`). While any has,
    /// it starts no sessions.
    retiring: AtomicU64,
    /// Whether this krnld is putting a release of itself in place (`hold_idle`). While it is, no
    /// one else may hold it: it is about to exit, and a hold taken now would outlive it and be
    /// mistaken for a hold on the krnld that starts next.
    updating: AtomicBool,
    changes: broadcast::Sender<SessionView>,
    next_key: AtomicU64,
    /// Work going on that is more than its session (`Work`). While any is, this krnld is not
    /// replaced, as while a session runs.
    work: AtomicUsize,
    /// Told when a `Work` ends, so `hold_when_idle` looks again.
    work_ended: Notify,
}

/// One piece of work this krnld must not be replaced in the middle of, beside its sessions: a
/// run the runner is claiming, starting or still reporting the end of (TS: atlas-runner.mjs
/// kitWhenIdle waits for `active`, `starting` and `reporting`). Dropping it ends it.
pub struct Work(Arc<Daemon>);

impl Drop for Work {
    fn drop(&mut self) {
        self.0.work.fetch_sub(1, Ordering::SeqCst);
        self.0.work_ended.notify_waiters();
    }
}

/// A krnld starting no sessions, until this is dropped (`Daemon::hold_idle`).
pub struct Held(Arc<Daemon>);

impl Drop for Held {
    fn drop(&mut self) {
        let _spawning = self.0.spawning.lock().unwrap_or_else(|e| e.into_inner());
        self.0.updating.store(false, Ordering::SeqCst);
        self.0.retiring.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Daemon {
    /// The daemon for a state folder: its machine id, and the sessions earlier runs left. It
    /// takes the folder's lock before reading anything, so a second krnld started on the same
    /// state is refused before it can mark the first one's live sessions as ended.
    pub fn open(state: &Path) -> anyhow::Result<Arc<Daemon>> {
        crate::paths::private_dir(state)?;
        let lock = lock_state(state)?;
        let sessions_dir = state.join("sessions");
        fs::create_dir_all(&sessions_dir)?;
        let id_file = state.join("machine-id");
        let id = match fs::read_to_string(&id_file) {
            Ok(id) if !id.trim().is_empty() => id.trim().to_string(),
            _ => {
                let id = format!("m_{}", uuid::Uuid::now_v7().simple());
                // Synced before it takes the name, so a power cut cannot leave an empty file and a
                // new machine id on the next start.
                let tmp = state.join("machine-id.tmp");
                let mut file = fs::File::create(&tmp)?;
                std::io::Write::write_all(&mut file, id.as_bytes())?;
                file.sync_all()?;
                drop(file);
                fs::rename(&tmp, &id_file)?;
                // And the rename itself, so the id is not lost with the folder's entry.
                fs::File::open(state)?.sync_all()?;
                id
            }
        };
        let machine =
            Machine { id, name: hostname(), os: std::env::consts::OS.into(), arch: std::env::consts::ARCH.into() };
        let (changes, _) = broadcast::channel(256);
        let daemon = Arc::new(Daemon {
            machine,
            _lock: lock,
            sessions_dir,
            sessions: Mutex::new(BTreeMap::new()),
            spawning: Mutex::new(()),
            retiring: AtomicU64::new(0),
            updating: AtomicBool::new(false),
            changes,
            next_key: AtomicU64::new(1),
            work: AtomicUsize::new(0),
            work_ended: Notify::new(),
        });
        let cutoff = now_ms() - KEEP_ENDED_MS;
        for entry in fs::read_dir(&daemon.sessions_dir)? {
            let dir = entry?.path();
            if let Some(s) = Session::load(dir.clone(), daemon.changes.clone()) {
                daemon.sessions().insert(s.id.clone(), s);
            } else if fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir())
                && last_touched_ms(&dir).is_some_and(|t| t < cutoff)
            {
                // A folder that does not load (a spawn cut short, a session file lost in a crash)
                // is never listed, so `sweep` never sees it. It goes once it is as old as an ended
                // session is kept, output and all.
                if let Err(e) = fs::remove_dir_all(&dir) {
                    tracing::warn!(dir = %dir.display(), "could not remove a session folder that does not load: {e}");
                }
            }
        }
        daemon.sweep();
        Ok(daemon)
    }

    fn sessions(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Arc<Session>>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn session(&self, id: &str) -> Option<Arc<Session>> {
        self.sessions().get(id).cloned()
    }

    /// Every agent on the machine. It reads every process, so call it off the async threads.
    pub fn agents(&self, scanner: &mut Scanner) -> Vec<Agent> {
        agents::agents(&scanner.scan(), |id| self.session(id).map(|s| s.view()))
    }

    /// `agents`, on a blocking thread, handing the scanner back for the next read.
    async fn agents_off_thread(self: &Arc<Self>, mut scanner: Scanner) -> Result<(Scanner, Vec<Agent>), ProtoError> {
        let daemon = self.clone();
        tokio::task::spawn_blocking(move || {
            let list = daemon.agents(&mut scanner);
            (scanner, list)
        })
        .await
        .map_err(|_| ProtoError::new(Code::Unsupported, "Could not read this machine's processes."))
    }

    pub fn list(&self) -> Vec<SessionView> {
        let mut views: Vec<SessionView> = self.sessions().values().map(|s| s.view()).collect();
        views.sort_by_key(|v| v.started_at);
        views
    }

    /// Starts a session. When `cmd` has a key a kept session already has, it starts nothing and
    /// returns that session, so a viewer that lost the reply can safely ask again.
    pub fn spawn(&self, cmd: Command) -> Result<Arc<Session>, ProtoError> {
        self.spawn_with_end(cmd, None, None)
    }

    pub(crate) fn spawn_with_end(
        &self,
        cmd: Command,
        on_end: Option<EndHook>,
        confirm: Option<&dyn Fn() -> anyhow::Result<()>>,
    ) -> Result<Arc<Session>, ProtoError> {
        let _spawning = self.spawning.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(key) = &cmd.key {
            if let Some(s) = self.sessions().values().find(|s| s.view().key.as_ref() == Some(key)) {
                return Ok(s.clone());
            }
        }
        if self.retiring.load(Ordering::SeqCst) > 0 {
            return Err(ProtoError::new(Code::Busy, "This krnld is being replaced; try again in a moment."));
        }
        let id = format!("s_{}", uuid::Uuid::now_v7().simple());
        let session = Session::spawn_with_end(
            id.clone(),
            self.sessions_dir.join(&id),
            cmd,
            self.changes.clone(),
            on_end,
            confirm,
        )
        .map_err(|e| ProtoError::new(Code::BadRequest, e.to_string()))?;
        self.sessions().insert(id, session.clone());
        Ok(session)
    }

    /// Starts a piece of `Work`, unless this krnld is being replaced (as a session would be
    /// refused). It holds the spawn lock, so it cannot slip in after `hold_idle` has counted.
    pub fn work(self: &Arc<Self>) -> Result<Work, ProtoError> {
        let _spawning = self.spawning.lock().unwrap_or_else(|e| e.into_inner());
        if self.retiring.load(Ordering::SeqCst) > 0 {
            return Err(ProtoError::new(Code::Busy, "This krnld is being replaced; try again in a moment."));
        }
        self.work.fetch_add(1, Ordering::SeqCst);
        Ok(Work(self.clone()))
    }

    /// Stops sessions starting, counting one more connection that asked (`first`), unless
    /// sessions are running and `force` is not given. Returns how many are running. It holds the
    /// spawn lock, so no session starts between the count and the stop.
    fn retire(&self, first: bool, force: bool) -> Result<usize, ProtoError> {
        let _spawning = self.spawning.lock().unwrap_or_else(|e| e.into_inner());
        if self.updating.load(Ordering::SeqCst) {
            return Err(ProtoError::new(
                Code::Busy,
                "This krnld is putting a new release of itself in place; try again in a moment.",
            ));
        }
        let running = self.running();
        if running > 0 && !force {
            return Err(Self::would_end(running));
        }
        if first {
            self.retiring.fetch_add(1, Ordering::SeqCst);
        }
        Ok(running)
    }

    /// Stops sessions starting for good, for a krnld about to exit.
    pub fn stop_sessions_starting(&self) {
        let _spawning = self.spawning.lock().unwrap_or_else(|e| e.into_inner());
        self.retiring.fetch_add(1, Ordering::SeqCst);
    }

    /// Stops sessions starting for as long as the returned hold lives, for this krnld to put a
    /// release of itself in place: only when no session is running, and no one else holds it (a
    /// `krnld update` or `service install` replacing it already).
    pub fn hold_idle(self: &Arc<Self>) -> Result<Held, ProtoError> {
        let _spawning = self.spawning.lock().unwrap_or_else(|e| e.into_inner());
        if self.retiring.load(Ordering::SeqCst) > 0 {
            return Err(ProtoError::new(Code::Busy, "This krnld is being replaced; try again in a moment."));
        }
        let running = self.running();
        if running > 0 {
            return Err(Self::would_end(running));
        }
        self.updating.store(true, Ordering::SeqCst);
        self.retiring.fetch_add(1, Ordering::SeqCst);
        Ok(Held(self.clone()))
    }

    /// How many sessions are running, counting one that has ended until its end is saved, and
    /// how many pieces of `Work` are going.
    fn running(&self) -> usize {
        self.sessions().values().filter(|s| !s.settled()).count() + self.work.load(Ordering::SeqCst)
    }

    fn would_end(running: usize) -> ProtoError {
        let s = if running == 1 { "" } else { "s" };
        ProtoError::new(Code::Busy, format!("This krnld is running {running} session{s}, which would end."))
    }

    /// `hold_idle`, once no session is running and no `Work` is going: it asks again whenever a
    /// session changes or a piece of work ends, and each minute in any case.
    pub async fn hold_when_idle(self: &Arc<Self>) -> Held {
        let mut changes = self.changes.subscribe();
        loop {
            let work_ended = self.work_ended.notified();
            if let Ok(held) = self.hold_idle() {
                return held;
            }
            let _ = tokio::time::timeout(std::time::Duration::from_secs(60), async {
                tokio::select! {
                    _ = changes.recv() => {}
                    () = work_ended => {}
                }
            })
            .await;
        }
    }

    /// Drops ended sessions older than `KEEP_ENDED_MS`, and their output.
    pub fn sweep(&self) {
        let cutoff = now_ms() - KEEP_ENDED_MS;
        let old: Vec<Arc<Session>> = self
            .sessions()
            .values()
            .filter(|s| {
                let v = s.view();
                v.state == State::Ended && v.ended_at.is_some_and(|t| t < cutoff)
            })
            .cloned()
            .collect();
        for s in old {
            self.sessions().remove(&s.id);
            if let Err(e) = fs::remove_dir_all(s.dir()) {
                tracing::warn!(session = %s.id, "could not remove an old session: {e}");
            }
        }
    }

    fn key(&self) -> u64 {
        self.next_key.fetch_add(1, Ordering::Relaxed)
    }
}

/// When a session folder or anything directly in it last changed, in milliseconds since 1970.
fn last_touched_ms(dir: &Path) -> Option<i64> {
    let ms =
        |m: fs::Metadata| m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_millis() as i64);
    let mut newest = ms(fs::symlink_metadata(dir).ok()?)?;
    for entry in fs::read_dir(dir).ok()? {
        newest = newest.max(ms(entry.ok()?.metadata().ok()?)?);
    }
    Some(newest)
}

fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: gethostname(2) writes at most `buf.len()` bytes into `buf`.
        if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            return String::from_utf8_lossy(&buf[..end]).into_owned();
        }
    }
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "unknown".into())
}

/// The command a viewer's `spawn` asks for.
fn command_for(s: Spawn) -> Result<Command, ProtoError> {
    if s.key.as_ref().is_some_and(|k| k.len() > KEY_MAX) {
        return Err(ProtoError::new(Code::BadRequest, format!("A spawn key is at most {KEY_MAX} bytes.")));
    }
    if s.cwd.as_ref().is_some_and(|c| c.len() > CWD_MAX) {
        return Err(ProtoError::new(Code::BadRequest, format!("A folder is at most {CWD_MAX} bytes.")));
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
    let (program, args) = match s.kind {
        Kind::Claude => ("claude".to_string(), s.args),
        Kind::Codex => ("codex".to_string(), s.args),
        Kind::Shell => {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
            let args = if s.args.is_empty() { vec!["-l".into()] } else { s.args };
            (shell, args)
        }
    };
    let title = s.title.unwrap_or_else(|| program.rsplit('/').next().unwrap_or(&program).to_string());
    Ok(Command {
        kind: s.kind,
        title: title.chars().take(TITLE_MAX).collect(),
        program,
        args,
        cwd: s.cwd.map(PathBuf::from).unwrap_or(home),
        env: Vec::new(),
        env_remove: Vec::new(),
        run: None,
        key: s.key,
        tap: None,
        keep_open: false,
        cols: s.cols,
        rows: s.rows,
    })
}

struct Stream {
    session: Arc<Session>,
    mode: Mode,
    key: u64,
    task: JoinHandle<()>,
}

struct Conn {
    daemon: Arc<Daemon>,
    out: mpsc::Sender<Frame>,
    viewer: Viewer,
    streams: HashMap<u32, Stream>,
    next_stream: u32,
    /// At most one watch of each kind: asking again replaces it.
    watches: HashMap<&'static str, JoinHandle<()>>,
    /// Whether this viewer asked krnld to retire, which lasts until it hangs up.
    retiring: bool,
}

/// Serves one viewer until it hangs up. Its first message must be `hello`.
pub async fn serve_connection<S>(daemon: Arc<Daemon>, io: S)
where
    S: AsyncRead + AsyncWrite + Send + 'static,
{
    let (mut r, mut w) = tokio::io::split(io);
    let (out, mut outbox) = mpsc::channel::<Frame>(OUTBOX);
    let writer = tokio::spawn(async move {
        while let Some(frame) = outbox.recv().await {
            if write_frame(&mut w, &frame).await.is_err() {
                break;
            }
        }
    });

    let viewer = match read_frame(&mut r).await {
        Ok(Some(Frame::Json(v))) => {
            let id = v.get("id").and_then(Value::as_u64);
            match serde_json::from_value::<Request>(v) {
                Ok(Request::Hello { v, viewer, .. }) if v == VERSION => {
                    let fields = json!({ "v": VERSION, "krnld": env!("CARGO_PKG_VERSION"), "machine": daemon.machine });
                    let _ = out.send(reply(id.unwrap_or(0), fields)).await;
                    // Other viewers are told these names in every event, so they stay short.
                    let short = |s: String| s.chars().take(VIEWER_NAME_MAX).collect::<String>();
                    Some(Viewer { name: short(viewer.name), device: short(viewer.device) })
                }
                Ok(Request::Hello { v, .. }) => {
                    let e =
                        ProtoError::new(Code::Unsupported, format!("This krnld speaks version {VERSION}, not {v}."));
                    let _ = out.send(refusal(id, &e)).await;
                    None
                }
                _ => {
                    let _ = out.send(refusal(id, &ProtoError::new(Code::BadRequest, "Say hello first."))).await;
                    None
                }
            }
        }
        _ => None,
    };

    if let Some(viewer) = viewer {
        let mut conn = Conn {
            daemon,
            out,
            viewer,
            streams: HashMap::new(),
            next_stream: 1,
            watches: HashMap::new(),
            retiring: false,
        };
        loop {
            match read_frame(&mut r).await {
                Ok(Some(frame)) => conn.handle(frame).await,
                Ok(None) => break,
                Err(ReadError::Garbled(e)) => {
                    let e = ProtoError::new(Code::BadRequest, format!("Could not read that frame: {e}."));
                    conn.send(refusal(None, &e)).await;
                }
                Err(ReadError::Io(e)) => {
                    tracing::debug!("connection ended: {e}");
                    break;
                }
            }
        }
        conn.close();
    } else {
        drop(out);
    }
    let _ = writer.await;
}

impl Conn {
    async fn send(&self, frame: Frame) {
        let _ = self.out.send(frame).await;
    }

    async fn handle(&mut self, frame: Frame) {
        match frame {
            Frame::Json(v) => {
                let id = v.get("id").and_then(Value::as_u64);
                let answer = match serde_json::from_value::<Request>(v) {
                    Ok(request) => self.request(id, request).await,
                    Err(e) => Err(ProtoError::new(Code::BadRequest, e.to_string())),
                };
                match (answer, id) {
                    (Ok(Some(fields)), Some(id)) => self.send(reply(id, fields)).await,
                    (Ok(_), _) => {}
                    (Err(e), id) => self.send(refusal(id, &e)).await,
                }
            }
            Frame::Input { stream, data } => {
                let refused = match self.control(stream) {
                    Ok(s) => s.input(data).err(),
                    Err(e) => Some(e),
                };
                if let Some(e) = refused {
                    self.send(event("error", json!({ "stream": stream, "error": e }))).await;
                }
            }
            Frame::Output { .. } | Frame::Screen { .. } => {
                let e = ProtoError::new(Code::BadRequest, "Viewers send input frames only.");
                self.send(refusal(None, &e)).await;
            }
        }
    }

    fn stream(&self, stream: u32) -> Result<&Stream, ProtoError> {
        self.streams.get(&stream).ok_or_else(|| ProtoError::new(Code::NotFound, format!("No stream {stream}.")))
    }

    fn control(&self, stream: u32) -> Result<Arc<Session>, ProtoError> {
        let s = self.stream(stream)?;
        if s.mode != Mode::Control {
            return Err(ProtoError::new(Code::Forbidden, "This stream only watches. Attach in control mode."));
        }
        Ok(s.session.clone())
    }

    fn session(&self, id: &str) -> Result<Arc<Session>, ProtoError> {
        self.daemon.session(id).ok_or_else(|| ProtoError::new(Code::NotFound, format!("No session {id}.")))
    }

    /// Answers a request. `Ok(None)` means the reply was already sent (an attach sends its reply
    /// before its first frame).
    async fn request(&mut self, id: Option<u64>, request: Request) -> Result<Option<Value>, ProtoError> {
        match request {
            Request::Hello { .. } => Err(ProtoError::new(Code::BadRequest, "hello was already said.")),
            Request::Sessions { watch } => {
                if watch {
                    let mut changes = self.daemon.changes.subscribe();
                    let out = self.out.clone();
                    let daemon = self.daemon.clone();
                    let watch = tokio::spawn(async move {
                        loop {
                            let views = match changes.recv().await {
                                Ok(view) => vec![view],
                                Err(broadcast::error::RecvError::Lagged(_)) => daemon.list(),
                                Err(broadcast::error::RecvError::Closed) => break,
                            };
                            for view in views {
                                if out.send(event("session", json!({ "session": view }))).await.is_err() {
                                    return;
                                }
                            }
                        }
                    });
                    if let Some(old) = self.watches.insert("sessions", watch) {
                        old.abort();
                    }
                }
                Ok(Some(json!({ "sessions": self.daemon.list() })))
            }
            Request::Agents { watch } => {
                let (mut scanner, list) = self.daemon.agents_off_thread(Scanner::default()).await?;
                if watch {
                    let out = self.out.clone();
                    let daemon = self.daemon.clone();
                    let mut last = list.clone();
                    let watch = tokio::spawn(async move {
                        loop {
                            tokio::time::sleep(AGENTS_EVERY).await;
                            let Ok((next, now)) = daemon.agents_off_thread(scanner).await else { return };
                            scanner = next;
                            if now != last {
                                if out.send(event("agents", json!({ "agents": now }))).await.is_err() {
                                    return;
                                }
                                last = now;
                            }
                        }
                    });
                    if let Some(old) = self.watches.insert("agents", watch) {
                        old.abort();
                    }
                }
                Ok(Some(json!({ "agents": list })))
            }
            Request::Spawn(spawn) => {
                let session = self.daemon.spawn(command_for(spawn)?)?;
                Ok(Some(json!({ "session": session.view() })))
            }
            Request::Attach { session, mode, from } => {
                let session = self.session(&session)?;
                let key = self.daemon.key();
                let attachment = session.attach(key, &self.viewer, mode, from);
                let stream = self.next_stream;
                self.next_stream += 1;
                let fields = json!({
                    "stream": stream,
                    "cols": attachment.cols,
                    "rows": attachment.rows,
                    "start": attachment.start,
                    "end": attachment.end,
                    "begin": attachment.begin,
                });
                if let Some(id) = id {
                    self.send(reply(id, fields)).await;
                }
                let task = tokio::spawn(forward(stream, session.clone(), attachment, self.out.clone()));
                self.streams.insert(stream, Stream { session, mode, key, task });
                Ok(None)
            }
            Request::Resize { stream, cols, rows } => {
                self.control(stream)?.resize(cols, rows, &self.viewer.name)?;
                Ok(Some(json!({})))
            }
            Request::Signal { stream, signal } => {
                self.control(stream)?.signal(signal)?;
                Ok(Some(json!({})))
            }
            Request::Detach { stream } => {
                let s =
                    self.streams.remove(&stream).ok_or_else(|| ProtoError::new(Code::NotFound, "No such stream."))?;
                s.task.abort();
                s.session.detach(s.key);
                Ok(Some(json!({})))
            }
            Request::End { session } => {
                let session = self.session(&session)?;
                tokio::spawn(async move { session.end().await });
                Ok(Some(json!({})))
            }
            Request::Retire { force } => {
                let running = self.daemon.retire(!self.retiring, force)?;
                self.retiring = true;
                Ok(Some(json!({ "running": running })))
            }
        }
    }

    fn close(&mut self) {
        if std::mem::take(&mut self.retiring) {
            self.daemon.retiring.fetch_sub(1, Ordering::SeqCst);
        }
        for (_, s) in self.streams.drain() {
            s.task.abort();
            s.session.detach(s.key);
        }
        for (_, w) in self.watches.drain() {
            w.abort();
        }
    }
}

/// Sends one attachment its frames: the screen or the kept bytes it asked for, then everything
/// after, in order. A gap in what it hears (it fell behind, or the bytes were dropped) is
/// covered with a fresh screen.
async fn forward(stream: u32, session: Arc<Session>, mut a: Attachment, out: mpsc::Sender<Frame>) {
    let mut sent = match a.begin {
        Begin::Screen(at) => {
            let data = a.snapshot.take().unwrap_or_default();
            if out.send(Frame::Screen { stream, offset: at, data }).await.is_err() {
                return;
            }
            at
        }
        Begin::Bytes(from) => from,
    };
    while sent < a.end {
        match session.read(sent, CATCH_UP.min((a.end - sent) as usize)) {
            Ok(data) if !data.is_empty() => {
                let n = data.len() as u64;
                if out.send(Frame::Output { stream, offset: sent, data }).await.is_err() {
                    return;
                }
                sent += n;
            }
            _ => {
                let (at, data, _) = session.snapshot();
                if out.send(Frame::Screen { stream, offset: at, data }).await.is_err() {
                    return;
                }
                sent = at;
            }
        }
    }
    let exited = |exit: Exit| event("exited", json!({ "stream": stream, "code": exit.code, "signal": exit.signal }));
    let mut told_exit = false;
    if let Some(exit) = a.exited.take() {
        told_exit = true;
        if out.send(exited(exit)).await.is_err() {
            return;
        }
    }
    loop {
        let frame = match a.events.recv().await {
            Ok(Event::Output { offset, data }) => {
                let end = offset + data.len() as u64;
                if end <= sent {
                    continue;
                }
                if offset > sent {
                    let (at, data, _) = session.snapshot();
                    sent = at;
                    Frame::Screen { stream, offset: at, data }
                } else {
                    let skip = (sent - offset) as usize;
                    let frame = Frame::Output { stream, offset: sent, data: data[skip..].to_vec() };
                    sent = end;
                    frame
                }
            }
            Ok(Event::Resized { cols, rows, by }) => {
                event("resized", json!({ "stream": stream, "cols": cols, "rows": rows, "by": by }))
            }
            Ok(Event::Viewers(viewers)) => event("viewers", json!({ "stream": stream, "viewers": viewers })),
            Ok(Event::Exited(exit)) => {
                if told_exit {
                    continue;
                }
                told_exit = true;
                exited(exit)
            }
            Err(broadcast::error::RecvError::Lagged(_)) => {
                // The events missed may include the exit. The screen and the exit are read
                // together, and a screen of an ended session holds all of its output, so the
                // exit comes straight after it, and its own event is skipped when it arrives.
                let (at, data, exit) = session.snapshot();
                sent = at;
                if out.send(Frame::Screen { stream, offset: at, data }).await.is_err() {
                    return;
                }
                match exit {
                    Some(exit) if !told_exit => {
                        told_exit = true;
                        exited(exit)
                    }
                    _ => continue,
                }
            }
            Err(broadcast::error::RecvError::Closed) => return,
        };
        if out.send(frame).await.is_err() {
            return;
        }
    }
}

struct StateLock {
    _file: fs::File,
}

#[cfg(unix)]
impl Drop for StateLock {
    fn drop(&mut self) {
        // A child between fork and exec still holds a copy of this descriptor.
        // Unlock the shared open file before closing our copy so a restart can take it.
        self._file.unlock().ok();
    }
}

/// Takes `state/lock`. The system also releases it if the daemon dies.
fn lock_state(state: &Path) -> anyhow::Result<StateLock> {
    let file = fs::OpenOptions::new().create(true).truncate(false).write(true).open(state.join("lock"))?;
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // SAFETY: flock(2) on a descriptor we own; it touches no memory.
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            anyhow::bail!("another krnld is using {}", state.display());
        }
    }
    Ok(StateLock { _file: file })
}

/// Listens on the local socket. Refuses to start if another krnld already answers there, and
/// refuses any peer that is not this user.
#[cfg(unix)]
pub async fn listen(daemon: Arc<Daemon>, socket: &Path) -> anyhow::Result<()> {
    let listener = bind(socket)?;
    tracing::info!(socket = %socket.display(), machine = %daemon.machine.id, "krnld is listening");
    serve_listener(daemon, listener).await
}

/// Binds the local socket, in a folder made this user's alone, with the socket itself only theirs.
/// A path too long for a socket is refused with what to do about it, before anything is made.
#[cfg(unix)]
fn bind(socket: &Path) -> anyhow::Result<tokio::net::UnixListener> {
    use std::os::unix::fs::PermissionsExt;

    let (len, room) = (socket.as_os_str().len(), crate::paths::SOCKET_ROOM);
    if len > room {
        anyhow::bail!(
            "krnld's socket would be {}, which is {len} bytes, and a socket's path can be at most {room} bytes \
             here; use a shorter --dir or --socket",
            socket.display()
        );
    }
    let dir = socket.parent().ok_or_else(|| anyhow::anyhow!("no folder for {}", socket.display()))?;
    crate::paths::private_dir(dir)?;
    if socket.exists() {
        if std::os::unix::net::UnixStream::connect(socket).is_ok() {
            anyhow::bail!("krnld is already running at {}", socket.display());
        }
        fs::remove_file(socket)?;
    }
    let listener = tokio::net::UnixListener::bind(socket)?;
    fs::set_permissions(socket, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// Serves every connection to `listener` that this user makes, until accepting fails for good.
#[cfg(unix)]
async fn serve_listener(daemon: Arc<Daemon>, listener: tokio::net::UnixListener) -> anyhow::Result<()> {
    let sweeper = daemon.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3600)).await;
            sweeper.sweep();
        }
    });
    let me = crate::paths::uid();
    loop {
        let stream = match listener.accept().await {
            Ok((stream, _)) => stream,
            // Out of file descriptors, or a caller that gave up before it was accepted: that one
            // connection fails, and krnld (with every session it runs) goes on. A short wait lets
            // descriptors free up instead of trying again at once in a tight loop.
            Err(e) if accept_can_wait(&e) => {
                tracing::warn!("could not accept a connection, trying again shortly: {e}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
            Err(e) => return Err(e.into()),
        };
        match stream.peer_cred() {
            Ok(cred) if cred.uid() == me => {
                tokio::spawn(serve_connection(daemon.clone(), stream));
            }
            Ok(cred) => tracing::warn!(uid = cred.uid(), "refused a connection from another user"),
            Err(e) => tracing::warn!("refused a connection whose owner could not be read: {e}"),
        }
    }
}

/// Whether a failed accept is about the one connection or a passing shortage, not the socket:
/// krnld then keeps listening rather than stopping and taking its sessions with it.
#[cfg(unix)]
fn accept_can_wait(e: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    matches!(e.kind(), ErrorKind::ConnectionAborted | ErrorKind::ConnectionReset | ErrorKind::Interrupted)
        || e.raw_os_error()
            .is_some_and(|n| [libc::EMFILE, libc::ENFILE, libc::ENOBUFS, libc::ENOMEM, libc::EPROTO].contains(&n))
}

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use super::*;
    use crate::client::Client;
    use crate::paths::{Dirs, SOCKET_ROOM};

    /// Short, so a socket in it fits within macOS's limit under macOS's long temp folder.
    fn temp(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("krnld-d{name}-{}-{:x}", std::process::id(), rand::random::<u64>()))
    }

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    /// A folder under the temp folder whose path is 120 bytes long, or a little longer when the
    /// temp folder's own path leaves no room. Nothing is made.
    fn long_dir() -> PathBuf {
        let base = temp("long");
        let pad = 120usize.saturating_sub(base.as_os_str().len() + 1).max(1);
        base.join("d".repeat(pad))
    }

    #[test]
    fn a_closed_daemon_releases_its_state_while_a_child_holds_the_descriptor() {
        let dir = krnl_store::test_support::test_dir("krnld-state-");
        let daemon = Daemon::open(dir.path()).unwrap();
        let child = krnl_store::test_support::ForkedChild::start();
        assert!(Daemon::open(dir.path()).is_err(), "the live daemon still owns its state");
        let id = daemon.machine.id.clone();
        drop(daemon);
        let reopened = Daemon::open(dir.path());
        drop(child);
        assert_eq!(reopened.unwrap().machine.id, id);
    }

    #[tokio::test]
    async fn a_krnld_in_a_folder_too_long_for_its_socket_is_reached_from_the_folder_alone() {
        let root = long_dir();
        assert!(root.join("krnld.sock").as_os_str().len() > SOCKET_ROOM, "the folder is too long for a socket");
        let dirs = Dirs::under(&root);
        let daemon = Daemon::open(&dirs.state).unwrap();
        let listener = bind(&dirs.socket).expect("the socket krnld works out fits");
        let served = tokio::spawn(serve_listener(daemon.clone(), listener));

        // A client given the same folder, as `krnld ls --dir` is, finds the same krnld.
        let viewer = Viewer { name: "ada".into(), device: "test".into() };
        let c = Client::connect(&Dirs::under(&root).socket, viewer, "krnld-tests").await.unwrap();
        assert_eq!(c.machine.id, daemon.machine.id);
        assert_eq!(mode(dirs.socket.parent().unwrap()), 0o700, "in a folder of this user's alone");
        assert_eq!(mode(&dirs.socket), 0o600, "and only theirs to connect to");

        drop(c);
        served.abort();
        let _ = fs::remove_file(&dirs.socket);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn a_socket_path_too_long_to_bind_is_refused_with_the_limit() {
        let socket = long_dir().join("krnld.sock");
        let err = bind(&socket).unwrap_err().to_string();
        assert!(err.contains(&format!("at most {SOCKET_ROOM} bytes")), "{err}");
        assert!(err.contains(&socket.display().to_string()) && err.contains("--dir"), "{err}");
        assert!(!socket.parent().unwrap().exists(), "nothing was made");
    }

    #[test]
    fn a_socket_folder_that_is_a_link_is_refused() {
        let (target, link) = (temp("target"), temp("link"));
        fs::create_dir_all(&target).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let err = bind(&link.join("krnld.sock")).unwrap_err();
        assert!(err.to_string().contains("is a link"), "{err}");
        assert!(!target.join("krnld.sock").exists(), "nothing was bound where the link leads");
        fs::remove_file(&link).unwrap();
        fs::remove_dir_all(&target).unwrap();
    }
}
