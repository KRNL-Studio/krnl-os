//! The mover: one move of a home's workspaces from a source core to a target core, both reached over
//! HTTP with an admin's bearer token (the module's documentation, moves.rs, has the steps). The desktop
//! app runs it with this machine's core on one side and a remote home on the other (krnl-desktop
//! remote_homes/moving.rs); the tests run it between two krnl-serve processes.
//!
//! The bytes go straight from the source's answer into the target's request, never through memory
//! whole nor onto this machine's disk. Progress can be read at any time (`Mover::progress`), and the
//! move can be cancelled until the source is marked as moved (`Mover::cancel`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{anyhow, bail, Context as _, Result};
use bytes::Bytes;
use http_body_util::{BodyExt as _, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use serde::Serialize;
use serde_json::{json, Value};

use super::{Summary, EXPORT, IMPORT, KEY_HEADER, MARK, SHA_HEADER, STATE, SUMMARY};
use crate::hosted::ADMIN_FENCE;
use crate::storage_s3::exchange_body;

/// One core in a move: its address, an admin's bearer token for it, and what the person calls it.
#[derive(Clone)]
pub struct Endpoint {
    pub url: url::Url,
    pub bearer: String,
    pub name: String,
}

impl std::fmt::Debug for Endpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never the token.
        f.debug_struct("Endpoint").field("url", &self.url.as_str()).field("name", &self.name).finish()
    }
}

/// The steps of a move, in order.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum Step {
    Check,
    FenceSource,
    FenceTarget,
    Transfer,
    Install,
    Verify,
    Mark,
    Open,
    Done,
}

/// How a move stands.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Standing {
    Running,
    /// The workspace is open in the target.
    Done,
    /// The source is marked as moved but the target is still read-only: `finish` opens it.
    Unfinished,
    /// It stopped before the point of no return, and the source takes writes again.
    Failed,
    Cancelled,
}

/// What the page is shown while a move runs.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub standing: Standing,
    pub step: Step,
    /// Bytes of the copy sent so far, and in all.
    pub sent: u64,
    pub total: u64,
    pub cancellable: bool,
    /// After a move that stopped: whether the source takes changes again. When it does not, something
    /// could not be put back, and the move can be resumed (`recover`).
    pub source_resumed: bool,
    /// What is happening, in a sentence.
    pub message: String,
    pub error: Option<String>,
    pub source: String,
    pub target: String,
    pub target_url: String,
}

/// Knobs for tests: fail on purpose at a step, and how long to wait for the target to come back.
#[derive(Clone, Debug)]
pub struct Options {
    /// Fail as if the network had at this step: at `Transfer` halfway through the bytes, at `Verify` as
    /// if the copies differed, at any other step before it runs. Tests only.
    #[doc(hidden)]
    pub fail_at: Option<Step>,
    /// Wait at the start of this step until the move is cancelled. Tests only.
    #[doc(hidden)]
    pub pause_at: Option<Step>,
    /// Cancel the move once every byte of the copy is sent, while the target is still checking it.
    /// Tests only.
    #[doc(hidden)]
    pub cancel_when_sent: bool,
    /// Lose the target's answer to the copy after it took it, as a dropped connection would. Tests only.
    #[doc(hidden)]
    pub lose_answer: bool,
    /// The longest the target may take to put the copy in place and come back.
    pub install_wait: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            fail_at: None,
            pause_at: None,
            cancel_when_sent: false,
            lose_answer: false,
            install_wait: Duration::from_secs(300),
        }
    }
}

/// One move. Made once, run once.
pub struct Mover {
    progress: Mutex<Progress>,
    cancel: AtomicBool,
    cancel_wake: tokio::sync::Notify,
}

/// How long a small request may take.
const CALL_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the copy may go without a byte, either way, and how long the target may take to check it.
const IDLE: Duration = Duration::from_secs(60);
const STAGE_WAIT: Duration = Duration::from_secs(30 * 60);
const POLL: Duration = Duration::from_millis(250);
/// The most of an answer read as JSON.
const MAX_JSON: usize = 1024 * 1024;

fn message(step: Step, source: &str, target: &str) -> String {
    match step {
        Step::Check => format!("Checking {source} and {target}."),
        Step::FenceSource => format!("Pausing changes in {source}, so nothing is written while it moves."),
        Step::FenceTarget => format!("Getting {target} ready."),
        Step::Transfer => format!("Sending a copy to {target}."),
        Step::Install => format!("{target} is checking the copy and putting it in place."),
        Step::Verify => "Comparing the two copies, table by table and file by file.".into(),
        Step::Mark => format!("Marking the copy in {source} as moved. It stays there, read-only."),
        Step::Open => format!("Opening the workspace in {target}."),
        Step::Done => format!("The workspace now lives in {target}."),
    }
}

/// Why a move stopped, in words for the person.
#[derive(Debug)]
struct Stop {
    said: String,
    cancelled: bool,
}

impl Stop {
    fn new(said: impl Into<String>) -> Self {
        Stop { said: said.into(), cancelled: false }
    }
}

impl From<anyhow::Error> for Stop {
    fn from(e: anyhow::Error) -> Self {
        Stop::new(format!("{e:#}"))
    }
}

impl Default for Mover {
    fn default() -> Self {
        Self::new()
    }
}

impl Mover {
    pub fn new() -> Self {
        Mover {
            progress: Mutex::new(Progress {
                standing: Standing::Running,
                step: Step::Check,
                sent: 0,
                total: 0,
                cancellable: true,
                source_resumed: false,
                message: String::new(),
                error: None,
                source: String::new(),
                target: String::new(),
                target_url: String::new(),
            }),
            cancel: AtomicBool::new(false),
            cancel_wake: tokio::sync::Notify::new(),
        }
    }

    pub fn progress(&self) -> Progress {
        self.progress.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Stop the move and put the source back, if it has not reached the point of no return. Answers
    /// whether it will stop.
    pub fn cancel(&self) -> bool {
        let p = self.progress.lock().unwrap_or_else(|e| e.into_inner());
        if p.standing != Standing::Running || !p.cancellable {
            return false;
        }
        self.cancel.store(true, Ordering::SeqCst);
        self.cancel_wake.notify_waiters();
        true
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn update(&self, f: impl FnOnce(&mut Progress)) {
        f(&mut self.progress.lock().unwrap_or_else(|e| e.into_inner()));
    }

    async fn enter(&self, step: Step, options: &Options) -> Result<(), Stop> {
        if self.cancelled() && step < Step::Mark {
            return Err(Stop { said: "The move was cancelled.".into(), cancelled: true });
        }
        self.update(|p| {
            p.step = step;
            p.cancellable = step < Step::Mark;
            p.message = message(step, &p.source, &p.target);
        });
        if options.pause_at == Some(step) {
            loop {
                let woken = self.cancel_wake.notified();
                if self.cancelled() {
                    return Err(Stop { said: "The move was cancelled.".into(), cancelled: true });
                }
                woken.await;
            }
        }
        if options.fail_at == Some(step) && !matches!(step, Step::Transfer | Step::Verify) {
            return Err(Stop::new(format!("A failure was injected at {step:?}.")));
        }
        Ok(())
    }

    /// Move `source`'s workspaces to `target`. The answer says how it ended, as `progress` does.
    pub async fn run(&self, source: &Endpoint, target: &Endpoint, options: Options) -> Progress {
        self.update(|p| {
            p.source = source.name.clone();
            p.target = target.name.clone();
            p.target_url = target.url.origin().ascii_serialization();
        });
        let mut done = Done::default();
        let ended = self.steps(source, target, &options, &mut done).await;
        match ended {
            Ok(()) => self.update(|p| {
                p.standing = Standing::Done;
                p.step = Step::Done;
                p.cancellable = false;
                p.message = message(Step::Done, &p.source, &p.target);
            }),
            Err(stop) if done.marked => {
                // Past the point of no return: both copies are read-only, nothing is lost, and the move
                // is finished by opening the target.
                tracing::warn!("[move] the source is marked as moved, but the target did not open: {}", stop.said);
                self.update(|p| {
                    p.standing = Standing::Unfinished;
                    p.cancellable = false;
                    p.error = Some(stop.said.clone());
                    p.message = format!(
                        "The workspace is copied to {} and checked, but it is still read-only there. Finish the move to open it.",
                        p.target
                    );
                });
            }
            Err(stop) => {
                tracing::warn!("[move] stopped: {}; putting the source back", stop.said);
                let undone = put_back(source, target, &done, options.install_wait).await;
                self.update(|p| {
                    p.standing = if stop.cancelled { Standing::Cancelled } else { Standing::Failed };
                    p.cancellable = false;
                    p.source_resumed = undone.source == SourceAfter::Resumed;
                    p.error = Some(if undone.problems.is_empty() {
                        stop.said.clone()
                    } else {
                        format!("{} Then putting things back failed too: {}", stop.said, undone.problems.join(" "))
                    });
                    p.message = undone.message(&p.source, &p.target);
                });
            }
        }
        self.progress()
    }

    async fn steps(
        &self,
        source: &Endpoint,
        target: &Endpoint,
        options: &Options,
        done: &mut Done,
    ) -> Result<(), Stop> {
        self.enter(Step::Check, options).await?;
        if source.url.origin() == target.url.origin() {
            return Err(Stop::new("The workspace is already there."));
        }
        let from = admin_state(source, "this workspace's home").await?;
        let to = admin_state(target, &target.name).await?;
        if from["movedTo"].is_object() {
            return Err(Stop::new(format!("{} holds a copy that has already moved.", source.name)));
        }
        if from["pending"].as_bool() == Some(true) {
            return Err(Stop::new(format!("{} is still putting another copy in place.", source.name)));
        }
        if from["workspaces"].as_array().is_none_or(Vec::is_empty) {
            return Err(Stop::new(format!("{} has no workspace to move.", source.name)));
        }
        if from["canExport"].as_bool() != Some(true) {
            return Err(Stop::new(format!("{} cannot take a copy of itself. Update KRNL OS there.", source.name)));
        }
        if to["canReceive"].as_bool() != Some(true) {
            return Err(Stop::new(
                to["refusal"].as_str().unwrap_or("That home cannot take a workspace now.").to_owned(),
            ));
        }
        if to["signIn"].as_str().is_none() {
            return Err(Stop::new(format!(
                "Your sign-in on {} cannot own a workspace. Connect it with your own invite, not the admin token.",
                target.name
            )));
        }
        done.target_was_fenced = to["readOnly"].as_bool() == Some(true);
        // A source paused before the move (by its admin, or by a move that was interrupted) stays paused
        // if this one stops.
        done.source_was_fenced = from["readOnly"].as_bool() == Some(true);
        let max = to["maxImportBytes"].as_u64();

        self.enter(Step::FenceSource, options).await?;
        if !done.source_was_fenced {
            done.source_fenced = true;
            fence(source, true)
                .await
                .map_err(|e| Stop::new(format!("{} could not pause changes: {e:#}", source.name)))?;
        }

        self.enter(Step::FenceTarget, options).await?;
        if !done.target_was_fenced {
            done.target_fenced = true;
            fence(target, true).await.map_err(|e| Stop::new(format!("{} could not get ready: {e:#}", target.name)))?;
        }

        self.enter(Step::Transfer, options).await?;
        done.sent = true;
        self.transfer(source, target, max, options).await?;

        self.enter(Step::Install, options).await?;
        self.wait_installed(target, options).await?;

        self.enter(Step::Verify, options).await?;
        let (a, b) = tokio::join!(summary(source), summary(target));
        let (a, b) = (a?, b?);
        if a != b || options.fail_at == Some(Step::Verify) {
            tracing::warn!("[move] the copies differ: {a:?} against {b:?}");
            return Err(Stop::new(format!(
                "The copy in {} does not match the original, so the move was stopped.",
                target.name
            )));
        }

        self.enter(Step::Mark, options).await?;
        let marked = mark(source, target).await;
        if let Err(e) = marked {
            // The answer may be what was lost: ask again before deciding.
            let state = admin_state(source, &source.name).await.ok();
            if !state.is_some_and(|s| s["movedTo"].is_object()) {
                return Err(Stop::new(format!("{} could not be marked as moved: {e:#}", source.name)));
            }
        }
        done.marked = true;

        self.enter(Step::Open, options).await?;
        open_target(target).await
    }

    /// Stream a fresh snapshot from `source` into `target`.
    async fn transfer(
        &self,
        source: &Endpoint,
        target: &Endpoint,
        max: Option<u64>,
        options: &Options,
    ) -> Result<(), Stop> {
        let mut key = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut key);
        let key = hex::encode(key);
        let body = json!({ "snapshotKey": key }).to_string();
        let answer = tokio::time::timeout(
            STAGE_WAIT,
            send(
                source,
                "POST",
                EXPORT,
                vec![("content-type".into(), "application/json".into())],
                Full::new(Bytes::from(body)),
            ),
        )
        .await
        .map_err(|_| Stop::new(format!("{} took too long to make a copy.", source.name)))??;
        if answer.status() != 200 {
            let (status, said) = read_json(answer, CALL_TIMEOUT).await.unwrap_or((0, Value::Null));
            return Err(Stop::new(format!("{} could not make a copy ({status}): {}", source.name, words(&said))));
        }
        let header = |name: &str| answer.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned);
        let total: u64 = header("content-length")
            .and_then(|v| v.parse().ok())
            .ok_or_else(|| Stop::new(format!("{} did not say how large the copy is.", source.name)))?;
        let sha =
            header(SHA_HEADER).ok_or_else(|| Stop::new(format!("{} did not name the copy's hash.", source.name)))?;
        // Said before a byte goes: a target that refuses a copy too large for it may close the connection
        // before its answer can be read.
        if let Some(max) = max.filter(|max| total > *max) {
            return Err(Stop::new(format!(
                "This workspace's copy is {}, and {} takes at most {} in a move.",
                in_words(total),
                target.name,
                in_words(max)
            )));
        }
        self.update(|p| {
            p.total = total;
            p.sent = 0;
        });
        let fail_half = (options.fail_at == Some(Step::Transfer)).then_some(total / 2);
        let (tx, rx) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, std::io::Error>>(4);
        let pump = async {
            let pumped = self.pump(answer.into_body(), tx, fail_half).await;
            if options.cancel_when_sent && pumped.is_ok() {
                self.cancel();
            }
            pumped
        };
        let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|item| (item, rx)) });
        let headers = vec![
            ("content-type".into(), "application/octet-stream".into()),
            ("content-length".into(), total.to_string()),
            (KEY_HEADER.into(), key),
            (SHA_HEADER.into(), sha),
        ];
        let upload = async {
            let answer = send(target, "PUT", IMPORT, headers, StreamBody::new(stream)).await?;
            read_json(answer, STAGE_WAIT).await
        };
        let (pumped, mut uploaded) = tokio::join!(pump, upload);
        if options.lose_answer && matches!(uploaded, Ok((200, _))) {
            uploaded = Err(anyhow!("the connection dropped (injected)"));
        }
        // A copy the target took is taken, cancelled or not. The next step stops a cancelled move, and
        // putting things back then knows a copy may be in place there.
        if matches!(uploaded, Ok((200, _))) {
            return Ok(());
        }
        if self.cancelled() {
            return Err(Stop { said: "The move was cancelled.".into(), cancelled: true });
        }
        // The target's own refusal says more than the broken stream it leaves behind.
        if let Ok((status, said)) = &uploaded {
            return Err(Stop::new(format!("{} refused the copy ({status}): {}", target.name, words(said))));
        }
        pumped?;
        uploaded?;
        Ok(())
    }

    /// Pass the source's bytes on, counting them, until they end, the move is cancelled, or (a test) half
    /// of them have gone.
    async fn pump(
        &self,
        mut body: Incoming,
        tx: tokio::sync::mpsc::Sender<Result<Frame<Bytes>, std::io::Error>>,
        fail_at: Option<u64>,
    ) -> Result<(), Stop> {
        let mut sent = 0u64;
        loop {
            let frame = tokio::select! {
                frame = tokio::time::timeout(IDLE, body.frame()) => frame,
                () = self.cancel_wake.notified() => {
                    tx.send(Err(std::io::Error::other("cancelled"))).await.ok();
                    return Ok(());
                }
            };
            let frame = match frame {
                Err(_) => {
                    tx.send(Err(std::io::Error::other("the source stopped sending"))).await.ok();
                    return Err(Stop::new("The copy stopped arriving."));
                }
                Ok(None) => return Ok(()),
                Ok(Some(Err(e))) => {
                    tx.send(Err(std::io::Error::other("the source failed"))).await.ok();
                    return Err(Stop::new(format!("The copy stopped arriving: {e}")));
                }
                Ok(Some(Ok(frame))) => frame,
            };
            let Ok(mut data) = frame.into_data() else { continue };
            if self.cancelled() {
                tx.send(Err(std::io::Error::other("cancelled"))).await.ok();
                return Ok(());
            }
            if let Some(half) = fail_at.filter(|half| sent + data.len() as u64 > *half) {
                // The first half goes, then the connection breaks.
                let first = data.split_to((half - sent) as usize);
                tx.send(Ok(Frame::data(first))).await.ok();
                tx.send(Err(std::io::Error::other("injected"))).await.ok();
                return Err(Stop::new("A failure was injected halfway through the copy."));
            }
            sent += data.len() as u64;
            if tx.send(Ok(Frame::data(data))).await.is_err() {
                return Err(Stop::new("The target stopped taking the copy."));
            }
            self.update(|p| p.sent = sent);
        }
    }

    /// Wait for the target to have put the copy in place and come back.
    async fn wait_installed(&self, target: &Endpoint, options: &Options) -> Result<(), Stop> {
        let deadline = tokio::time::Instant::now() + options.install_wait;
        loop {
            if self.cancelled() {
                return Err(Stop { said: "The move was cancelled.".into(), cancelled: true });
            }
            if let Ok(state) = admin_state(target, &target.name).await {
                if state["pending"].as_bool() == Some(false) {
                    return Ok(());
                }
            }
            if tokio::time::Instant::now() >= deadline {
                return Err(Stop::new(format!("{} did not come back with the copy in time.", target.name)));
            }
            tokio::select! {
                () = tokio::time::sleep(POLL) => {}
                () = self.cancel_wake.notified() => {}
            }
        }
    }
}

/// What a move has done so far, to undo it.
#[derive(Default)]
struct Done {
    source_was_fenced: bool,
    source_fenced: bool,
    target_was_fenced: bool,
    target_fenced: bool,
    /// The copy started on its way: from here on one may land in the target, whatever the mover heard.
    sent: bool,
    marked: bool,
}

/// How the source stands after a move was put back.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SourceAfter {
    /// It takes changes again.
    Resumed,
    /// It was paused before the move began, and stays so.
    AsBefore,
    /// It is still paused: the target could not be checked, or the fence would not come down.
    Paused,
}

/// What putting things back did.
struct Undone {
    source: SourceAfter,
    problems: Vec<String>,
}

impl Undone {
    fn message(&self, source: &str, target: &str) -> String {
        match self.source {
            SourceAfter::Resumed if self.problems.is_empty() => {
                format!("Nothing moved. {source} takes changes again, as before.")
            }
            SourceAfter::Resumed => {
                format!("Nothing moved. {source} takes changes again, but {target} is still paused.")
            }
            SourceAfter::AsBefore => format!("Nothing moved. {source} stays paused, as it was before the move."),
            SourceAfter::Paused => format!(
                "Nothing moved, but {source} is still paused until {target} is checked. Resume from Settings to finish putting things back."
            ),
        }
    }
}

/// What a move's target holds once nothing more can land in it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Held {
    /// No workspace.
    Nothing,
    /// A copy marked as moved away: read-only for good, never taken for the live one.
    Marked,
    /// Workspaces of its own that take changes: nothing a move left there.
    Own,
}

/// Wait until nothing more can land in a move's `target` (no copy being checked, none waiting), then mark
/// a copy that landed as the source's, so it stays read-only. A copy only ever lands fenced
/// (`install_pending`), and a move only sends to a home with no workspace or a marked one, so a fenced
/// home holding unmarked workspaces holds the copy.
async fn settle_target(source: &Endpoint, target: &Endpoint, wait: Duration) -> Result<Held> {
    let started = tokio::time::Instant::now();
    let hard = started + wait.max(STAGE_WAIT);
    let mut deadline = started + wait;
    let mut last = anyhow!("{} did not answer", target.name);
    loop {
        match admin_state(target, &target.name).await {
            // Still checking a copy that may yet land: waited for, as long as it is checking.
            Ok(state) if state["busy"].as_bool() == Some(true) => {
                deadline = (tokio::time::Instant::now() + wait).min(hard);
                last = anyhow!("{} was still checking a copy", target.name);
            }
            Ok(state) if state["pending"].as_bool() == Some(true) => {
                // A copy waiting to be put in place is dropped, unless the target is putting it in place now.
                let _ = call(target, "DELETE", IMPORT, None).await;
                last = anyhow!("{} still had a copy waiting", target.name);
            }
            Ok(state) => {
                let holds = state["workspaces"].as_array().is_some_and(|w| !w.is_empty());
                if !holds {
                    return Ok(Held::Nothing);
                }
                if state["movedTo"].is_object() {
                    return Ok(Held::Marked);
                }
                if state["readOnly"].as_bool() != Some(true) {
                    return Ok(Held::Own);
                }
                match mark(target, source).await {
                    Ok(()) => return Ok(Held::Marked),
                    Err(e) => last = e,
                }
            }
            Err(e) => last = e,
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(last);
        }
        tokio::time::sleep(POLL).await;
    }
}

/// Put things back after a move that stopped before the point of no return. The source takes changes
/// again only once the target is known to hold no copy that could: never two writers.
async fn put_back(source: &Endpoint, target: &Endpoint, done: &Done, wait: Duration) -> Undone {
    let mut problems = Vec::new();
    let held = if done.sent {
        match settle_target(source, target, wait).await {
            Ok(held) => Some(held),
            Err(e) => {
                problems.push(format!("{} could not be checked: {e:#}", target.name));
                None
            }
        }
    } else {
        Some(Held::Nothing)
    };
    if done.target_fenced && held == Some(Held::Nothing) {
        if let Err(e) = fence(target, false).await {
            problems.push(format!("{} is still paused: {e:#}", target.name));
        }
    }
    let source_after = if !done.source_fenced {
        if done.source_was_fenced {
            SourceAfter::AsBefore
        } else {
            SourceAfter::Resumed
        }
    } else if held.is_none() {
        SourceAfter::Paused
    } else {
        match fence(source, false).await {
            Ok(()) => SourceAfter::Resumed,
            Err(e) => {
                problems.push(format!("{} is still paused: {e:#}", source.name));
                SourceAfter::Paused
            }
        }
    };
    Undone { source: source_after, problems }
}

/// How a move that was interrupted (the app quit, or putting things back could not finish) was sorted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Recovered {
    /// The source was marked as moved: the target is opened, and the move is done.
    Finished,
    /// The source takes changes again, and the target holds nothing that could.
    PutBack,
}

/// Sort out a move from `source` to `target` that stopped without finishing or being put back: finish it
/// if the source is marked as moved, else settle the target and let the source take changes again.
/// Nothing is unpaused while either home cannot be checked.
pub async fn recover(source: &Endpoint, target: &Endpoint, wait: Duration) -> Result<Recovered> {
    let from = admin_state(source, &source.name).await?;
    if from["movedTo"].is_object() {
        finish(target).await?;
        return Ok(Recovered::Finished);
    }
    if from["pending"].as_bool() == Some(true) {
        bail!("{} is still putting another copy in place. Try again in a moment.", source.name);
    }
    let held = settle_target(source, target, wait)
        .await
        .map_err(|e| anyhow!("{} could not be checked, so {} stays paused: {e:#}", target.name, source.name))?;
    if held == Held::Nothing {
        let to = admin_state(target, &target.name).await?;
        if to["readOnly"].as_bool() == Some(true) {
            fence(target, false).await?;
        }
    }
    if from["readOnly"].as_bool() == Some(true) {
        fence(source, false).await?;
    }
    Ok(Recovered::PutBack)
}

/// Let `source` take changes again without checking the move's target: for a target that is gone for
/// good. The person is told what that risks before they ask for it.
pub async fn resume_anyway(source: &Endpoint) -> Result<()> {
    fence(source, false).await
}

fn in_words(bytes: u64) -> String {
    const MB: u64 = 1024 * 1024;
    const GB: u64 = 1024 * MB;
    if bytes >= GB {
        format!("{:.1} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else {
        format!("{} KB", bytes.div_ceil(1024).max(1))
    }
}

/// Open the target of a move whose source is marked as moved: the last step, again.
pub async fn finish(target: &Endpoint) -> Result<()> {
    open_target(target).await.map_err(|stop| anyhow!(stop.said))
}

async fn open_target(target: &Endpoint) -> Result<(), Stop> {
    fence(target, false).await.map_err(|e| Stop::new(format!("{} could not take changes: {e:#}", target.name)))
}

// ----- Requests -----

async fn send<B>(
    to: &Endpoint,
    method: &str,
    path: &str,
    mut headers: Vec<(String, String)>,
    body: B,
) -> Result<hyper::Response<Incoming>>
where
    B: hyper::body::Body<Data = Bytes> + Send + 'static,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let url = to.url.join(path).context("not a path on the home")?;
    headers.push(("authorization".into(), format!("Bearer {}", to.bearer)));
    headers.push(("accept".into(), "application/json".into()));
    exchange_body(&url, method, &headers, body).await.with_context(|| format!("could not reach {}", to.name))
}

/// Read an answer's JSON, waiting up to `wait` for it in all.
async fn read_json(answer: hyper::Response<Incoming>, wait: Duration) -> Result<(u16, Value)> {
    let status = answer.status().as_u16();
    let mut body = answer.into_body();
    let mut bytes = Vec::new();
    tokio::time::timeout(wait, async {
        while let Some(frame) = body.frame().await {
            if let Ok(data) = frame?.into_data() {
                anyhow::ensure!(bytes.len() + data.len() <= MAX_JSON, "the answer was too large");
                bytes.extend_from_slice(&data);
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| anyhow!("no answer in time"))??;
    Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
}

async fn call(to: &Endpoint, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value)> {
    tokio::time::timeout(CALL_TIMEOUT, async {
        let (headers, body) = match body {
            Some(body) => (vec![("content-type".into(), "application/json".into())], Bytes::from(body.to_string())),
            None => (Vec::new(), Bytes::new()),
        };
        let answer = send(to, method, path, headers, Full::new(body)).await?;
        read_json(answer, CALL_TIMEOUT).await
    })
    .await
    .map_err(|_| anyhow!("{} did not answer in time", to.name))?
}

fn words(said: &Value) -> String {
    said["errorMessage"]
        .as_str()
        .or(said["error"].as_str())
        .map(|m| m.chars().take(400).collect())
        .unwrap_or_else(|| "no reason given".into())
}

async fn admin_state(to: &Endpoint, name: &str) -> Result<Value> {
    let (status, said) = call(to, "GET", STATE, None).await?;
    match status {
        200 => Ok(said),
        401 | 403 => bail!("You are not an admin of {name}, so you cannot move its workspaces."),
        404 | 405 => bail!("{name} cannot move workspaces. Update KRNL OS there first."),
        other => bail!("{name} answered {other}: {}", words(&said)),
    }
}

async fn fence(to: &Endpoint, on: bool) -> Result<()> {
    let (status, said) = call(to, "POST", ADMIN_FENCE, Some(json!({ "readOnly": on }))).await?;
    if status != 200 || said["readOnly"].as_bool() != Some(on) {
        bail!("{} answered {status}: {}", to.name, words(&said));
    }
    Ok(())
}

async fn summary(to: &Endpoint) -> Result<Summary, Stop> {
    let (status, said) = call(to, "GET", SUMMARY, None).await?;
    if status != 200 {
        return Err(Stop::new(format!("{} could not count its rows ({status}): {}", to.name, words(&said))));
    }
    serde_json::from_value(said["summary"].clone())
        .map_err(|_| Stop::new(format!("{} did not answer with its rows.", to.name)))
}

async fn mark(copy: &Endpoint, moved_to: &Endpoint) -> Result<()> {
    let body = json!({ "movedTo": { "url": moved_to.url.origin().ascii_serialization(), "name": moved_to.name } });
    let (status, said) = call(copy, "POST", MARK, Some(body)).await?;
    if status != 200 {
        bail!("{} answered {status}: {}", copy.name, words(&said));
    }
    Ok(())
}
