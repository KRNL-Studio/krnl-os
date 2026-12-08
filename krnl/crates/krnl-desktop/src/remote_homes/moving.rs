//! Moving this computer's home to a remote home, and back (krnl-api moves.rs has the steps). The page
//! starts a move with the remote home's `authRef` and address, as for its other requests, and reads how
//! it goes. The remote home's token comes from the keychain record and this core's from the launch, and
//! neither goes back to the page.
//!
//! One move runs at a time. It runs on the app's runtime, not the page's, so a window that reloads (as
//! this core does when a workspace comes back to it) reads the same move again.
//!
//! A move is noted in a journal beside the database while it runs (`{db}.move.json`: which way, and which
//! remote home, never a token). The note goes once the move is done or put back. One left behind means
//! the move was interrupted (the app quit, or putting things back could not reach a home), and the page
//! offers to sort it out (`resume`, krnl-api client::recover).

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use krnl_api::moves::client::{self, Endpoint, Mover, Options, Progress, Recovered, Standing};
use serde::{Deserialize, Serialize};
use url::Url;

use super::RemoteHomes;

/// What this computer is called in a move's words.
pub const THIS_COMPUTER: &str = if cfg!(target_os = "macos") { "this Mac" } else { "this computer" };

/// How long sorting out an interrupted move waits for a home putting a copy in place.
const RESUME_WAIT: Duration = Duration::from_secs(60);

/// Which way a move goes.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    /// From this computer to the remote home.
    Away,
    /// From the remote home back to this computer.
    Back,
}

/// The note a running move leaves beside the database: enough to find the remote home again.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Journal {
    pub direction: Direction,
    pub auth_ref: String,
    pub endpoint: String,
    pub name: String,
}

/// A move that did not end: what the page is told about it.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Interrupted {
    pub direction: Direction,
    pub source: String,
    pub target: String,
    pub endpoint: String,
}

pub struct Moving {
    /// This computer's core, as the windows reach it.
    local: Url,
    token: String,
    journal: PathBuf,
    current: Mutex<Option<Arc<Mover>>>,
    /// Held while an interrupted move is sorted out.
    resuming: tokio::sync::Mutex<()>,
}

/// Where a move on the database at `db` is noted.
pub fn journal_path(db: &Path) -> PathBuf {
    let mut name = db.file_name().unwrap_or_default().to_os_string();
    name.push(".move.json");
    db.with_file_name(name)
}

impl Moving {
    pub fn new(origin: &str, token: &str, db: &Path) -> Result<Self, String> {
        let local = Url::parse(origin).map_err(|_| "The core's address is not valid.".to_owned())?;
        Ok(Moving {
            local,
            token: token.to_owned(),
            journal: journal_path(db),
            current: Mutex::new(None),
            resuming: tokio::sync::Mutex::new(()),
        })
    }

    fn local(&self) -> Endpoint {
        Endpoint { url: self.local.clone(), bearer: self.token.clone(), name: THIS_COMPUTER.into() }
    }

    /// The move that runs now or ran last.
    pub fn status(&self) -> Option<Progress> {
        self.current.lock().unwrap().as_ref().map(|m| m.progress())
    }

    pub fn cancel(&self) -> bool {
        self.current.lock().unwrap().as_ref().is_some_and(|m| m.cancel())
    }

    fn running(&self) -> bool {
        self.current.lock().unwrap().as_ref().is_some_and(|m| m.progress().standing == Standing::Running)
    }

    /// Take the slot for a new move, unless one is running.
    fn begin(&self) -> Result<Arc<Mover>, String> {
        let mut current = self.current.lock().unwrap();
        if current.as_ref().is_some_and(|m| m.progress().standing == Standing::Running) {
            return Err("A move is already running.".into());
        }
        let mover = Arc::new(Mover::new());
        *current = Some(mover.clone());
        Ok(mover)
    }

    /// The two ends of a move, in the order it goes.
    fn ends(&self, direction: Direction, remote: Endpoint) -> (Endpoint, Endpoint) {
        match direction {
            Direction::Away => (self.local(), remote),
            Direction::Back => (remote, self.local()),
        }
    }

    fn read_journal(&self) -> Option<Journal> {
        let raw = std::fs::read(&self.journal).ok()?;
        serde_json::from_slice(&raw).ok()
    }

    fn write_journal(&self, journal: &Journal) -> Result<(), String> {
        let text = serde_json::to_vec(journal).expect("a journal serialises");
        let fresh = self.journal.with_extension("json.new");
        std::fs::write(&fresh, text)
            .and_then(|()| std::fs::File::open(&fresh)?.sync_all())
            .and_then(|()| std::fs::rename(&fresh, &self.journal))
            .map_err(|e| format!("Could not note the move beside the database: {e}"))
    }

    fn clear_journal(&self) {
        if let Err(e) = std::fs::remove_file(&self.journal) {
            if e.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!("[move] could not clear the move's note: {e}");
            }
        }
    }

    /// Whether a move that ended this way leaves nothing to sort out.
    fn settled(ended: &Progress) -> bool {
        match ended.standing {
            Standing::Done => true,
            Standing::Failed | Standing::Cancelled => ended.source_resumed,
            Standing::Running | Standing::Unfinished => false,
        }
    }

    /// Start a move. It runs on after the answer; `status` follows it.
    pub fn start(self: &Arc<Self>, journal: Journal, remote: Endpoint) -> Result<Progress, String> {
        if self.read_journal().is_some() {
            return Err("An earlier move did not finish. Sort it out first.".into());
        }
        let mover = self.begin()?;
        if let Err(e) = self.write_journal(&journal) {
            *self.current.lock().unwrap() = None;
            return Err(e);
        }
        let (source, target) = self.ends(journal.direction, remote);
        let (running, moving) = (mover.clone(), self.clone());
        tauri::async_runtime::spawn(async move {
            let ended = running.run(&source, &target, Options::default()).await;
            tracing::info!("[move] {} to {} ended {:?} at {:?}", source.name, target.name, ended.standing, ended.step);
            if Self::settled(&ended) {
                moving.clear_journal();
            }
        });
        Ok(mover.progress())
    }

    /// Open the target of a move left unfinished.
    pub async fn finish(&self, direction: Direction, remote: Endpoint) -> Result<(), String> {
        let (_, target) = self.ends(direction, remote);
        client::finish(&target).await.map_err(|e| format!("{e:#}"))?;
        self.clear_journal();
        Ok(())
    }

    /// A move that did not end, if one is noted and none runs now.
    pub fn interrupted(&self) -> Option<Interrupted> {
        if self.running() {
            return None;
        }
        let journal = self.read_journal()?;
        let remote = journal.name.clone();
        let (source, target) = match journal.direction {
            Direction::Away => (THIS_COMPUTER.to_owned(), remote),
            Direction::Back => (remote, THIS_COMPUTER.to_owned()),
        };
        Some(Interrupted { direction: journal.direction, source, target, endpoint: journal.endpoint })
    }

    /// Sort out the move noted in the journal: finish it, or put both homes back. With `anyway`, only let
    /// the source take changes again, for a remote home that is gone for good.
    pub async fn resume(&self, homes: &RemoteHomes, anyway: bool) -> Result<Recovered, String> {
        let _held = self.resuming.try_lock().map_err(|_| "Already sorting it out.".to_owned())?;
        if self.running() {
            return Err("A move is running.".into());
        }
        let journal = self.read_journal().ok_or_else(|| "There is no move to sort out.".to_owned())?;
        let remote = remote(homes, &journal.auth_ref, &journal.endpoint, &journal.name).await?;
        let (source, target) = self.ends(journal.direction, remote);
        let recovered = if anyway {
            client::resume_anyway(&source).await.map(|()| Recovered::PutBack)
        } else {
            client::recover(&source, &target, RESUME_WAIT).await
        };
        let recovered = recovered.map_err(|e| format!("{e:#}"))?;
        tracing::info!("[move] the move from {} to {} is sorted out: {recovered:?}", source.name, target.name);
        self.clear_journal();
        Ok(recovered)
    }
}

/// The remote home's end of a move: its saved address and token, for the address the page holds.
pub async fn remote(homes: &RemoteHomes, auth_ref: &str, endpoint: &str, name: &str) -> Result<Endpoint, String> {
    let (url, bearer) = homes.record(auth_ref, endpoint).await?;
    let name: String = name.trim().chars().filter(|c| !c.is_control()).take(80).collect();
    let name = if name.is_empty() { url.host_str().unwrap_or("the server").to_owned() } else { name };
    Ok(Endpoint { url, bearer, name })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn remote_end() -> Endpoint {
        Endpoint { url: Url::parse("https://vps.example").unwrap(), bearer: "remote".into(), name: "VPS".into() }
    }

    fn moving_in(dir: &Path) -> Arc<Moving> {
        Arc::new(Moving::new("http://127.0.0.1:4100", "launch", &dir.join("krnl.db")).unwrap())
    }

    /// A fresh directory, removed when dropped.
    struct Dir(PathBuf);

    impl Dir {
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    fn tempdir() -> Dir {
        static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("krnl-desktop-moving-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Dir(dir)
    }

    #[test]
    fn a_move_goes_the_way_asked_with_this_cores_token() {
        let dir = tempdir();
        let moving = moving_in(dir.path());
        let (source, target) = moving.ends(Direction::Away, remote_end());
        assert_eq!((source.url.as_str(), source.bearer.as_str()), ("http://127.0.0.1:4100/", "launch"));
        assert_eq!(target.name, "VPS");
        let (source, target) = moving.ends(Direction::Back, remote_end());
        assert_eq!(source.name, "VPS");
        assert_eq!(target.name, THIS_COMPUTER);
        assert!(serde_json::from_str::<Direction>("\"sideways\"").is_err());
        assert_eq!(serde_json::from_str::<Direction>("\"back\"").unwrap(), Direction::Back);
    }

    #[test]
    fn only_one_move_runs_at_a_time() {
        let dir = tempdir();
        let moving = moving_in(dir.path());
        assert!(moving.status().is_none());
        assert!(!moving.cancel(), "nothing to cancel");
        let first = moving.begin().unwrap();
        assert_eq!(moving.begin().err().as_deref(), Some("A move is already running."));
        assert!(moving.cancel());
        assert_eq!(moving.status().unwrap().standing, Standing::Running);
        drop(first);
    }

    #[test]
    fn a_move_that_did_not_end_is_noted_until_it_is_sorted_out() {
        let dir = tempdir();
        let moving = moving_in(dir.path());
        assert!(moving.interrupted().is_none());
        let journal = Journal {
            direction: Direction::Away,
            auth_ref: "home-1".into(),
            endpoint: "https://vps.example".into(),
            name: "VPS".into(),
        };
        moving.write_journal(&journal).unwrap();
        let path = journal_path(&dir.path().join("krnl.db"));
        assert_eq!(path, dir.path().join("krnl.db.move.json"));
        // It names no token: not this core's.
        assert!(!std::fs::read_to_string(&path).unwrap().contains("launch"));
        // A new app (the old one quit mid-move) finds it, and no new move starts over it.
        let after = moving_in(dir.path());
        assert_eq!(after.read_journal(), Some(journal));
        let noted = after.interrupted().unwrap();
        assert_eq!((noted.source.as_str(), noted.target.as_str()), (THIS_COMPUTER, "VPS"));
        assert!(after.start(after.read_journal().unwrap(), remote_end()).unwrap_err().contains("did not finish"));
        // Not while a move runs.
        let running = after.begin().unwrap();
        assert!(after.interrupted().is_none());
        drop(running);
        *after.current.lock().unwrap() = None;
        after.clear_journal();
        assert!(after.interrupted().is_none());
    }

    #[test]
    fn only_a_move_that_left_nothing_paused_clears_its_note() {
        let ended = |standing, source_resumed| {
            let mut p = Mover::new().progress();
            p.standing = standing;
            p.source_resumed = source_resumed;
            Moving::settled(&p)
        };
        assert!(ended(Standing::Done, false));
        assert!(ended(Standing::Failed, true));
        assert!(ended(Standing::Cancelled, true));
        assert!(!ended(Standing::Failed, false), "the source is still paused");
        assert!(!ended(Standing::Cancelled, false));
        assert!(!ended(Standing::Unfinished, false), "the target is not open yet");
    }
}
