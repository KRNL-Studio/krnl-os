//! Moving this computer's home to a remote home, and back (krnl-api moves.rs has the steps). The page
//! starts a move with the remote home's `authRef` and address, as for its other requests, and reads how
//! it goes. The remote home's token comes from the keychain record and this core's from the launch, and
//! neither goes back to the page.
//!
//! One move runs at a time. It runs on the app's runtime, not the page's, so a window that reloads (as
//! this core does when a workspace comes back to it) reads the same move again.

use std::sync::{Arc, Mutex};

use krnl_api::moves::client::{self, Endpoint, Mover, Options, Progress, Standing};
use serde::Deserialize;
use url::Url;

use super::RemoteHomes;

/// What this computer is called in a move's words.
pub const THIS_COMPUTER: &str = if cfg!(target_os = "macos") { "this Mac" } else { "this computer" };

/// Which way a move goes.
#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    /// From this computer to the remote home.
    Away,
    /// From the remote home back to this computer.
    Back,
}

pub struct Moving {
    /// This computer's core, as the windows reach it.
    local: Url,
    token: String,
    current: Mutex<Option<Arc<Mover>>>,
}

impl Moving {
    pub fn new(origin: &str, token: &str) -> Result<Self, String> {
        let local = Url::parse(origin).map_err(|_| "The core's address is not valid.".to_owned())?;
        Ok(Moving { local, token: token.to_owned(), current: Mutex::new(None) })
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

    /// Start a move. It runs on after the answer; `status` follows it.
    pub fn start(&self, direction: Direction, remote: Endpoint) -> Result<Progress, String> {
        let mover = self.begin()?;
        let (source, target) = self.ends(direction, remote);
        let running = mover.clone();
        tauri::async_runtime::spawn(async move {
            let ended = running.run(&source, &target, Options::default()).await;
            tracing::info!("[move] {} to {} ended {:?} at {:?}", source.name, target.name, ended.standing, ended.step);
        });
        Ok(mover.progress())
    }

    /// Open the target of a move left unfinished.
    pub async fn finish(&self, direction: Direction, remote: Endpoint) -> Result<(), String> {
        let (_, target) = self.ends(direction, remote);
        client::finish(&target).await.map_err(|e| format!("{e:#}"))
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

    #[test]
    fn a_move_goes_the_way_asked_with_this_cores_token() {
        let moving = Moving::new("http://127.0.0.1:4100", "launch").unwrap();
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
        let moving = Moving::new("http://127.0.0.1:4100", "launch").unwrap();
        assert!(moving.status().is_none());
        assert!(!moving.cancel(), "nothing to cancel");
        let first = moving.begin().unwrap();
        assert_eq!(moving.begin().err().as_deref(), Some("A move is already running."));
        assert!(moving.cancel());
        assert_eq!(moving.status().unwrap().standing, Standing::Running);
        drop(first);
    }
}
