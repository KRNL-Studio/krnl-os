//! The core's port. It listens on the port this database used last time, so the window keeps its origin
//! and with it everything the UI saved in the browser storage (the theme, view choices, unsent drafts),
//! and MCP connections keep their address. Only when that port is taken does it move to a new one.
//!
//! A move is kept beside the database (`krnl.db.port-moved`), so the core can say where it was
//! (`/api/config`'s `movedFrom`) and the Connections page and Settings, Devices can tell the person to
//! reconnect their MCP clients (M10). It is said for as long as the core stays at the new address. krnld,
//! the runner, follows a move by itself (local_runner.rs).

use std::path::{Path, PathBuf};

use anyhow::Context;
use serde::{Deserialize, Serialize};

use crate::startup::{At, Failure, Step};

/// A move from one port to another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Moved {
    pub from: u16,
    pub to: u16,
}

/// What the core listens on, and where it was before, when its port moved.
pub struct Listening {
    pub listener: tokio::net::TcpListener,
    pub port: u16,
    pub moved: Option<Moved>,
}

fn beside(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// The move to keep, given the port used last time, the port bound now and the move kept before. A new
/// move replaces the old one. Being where the last move went keeps it, whatever the port file said. A core
/// anywhere else has no move to tell.
pub fn kept(last: Option<u16>, now: u16, before: Option<Moved>) -> Option<Moved> {
    match last {
        Some(from) if from != now => Some(Moved { from, to: now }),
        _ => before.filter(|m| m.to == now),
    }
}

/// Listen on the port the database at `db` used last time, or a new one when it is taken, and remember
/// both the port and any move.
pub async fn listen(db: &Path) -> Result<Listening, Failure> {
    let file = beside(db, ".port");
    let record = beside(db, ".port-moved");
    let last: Option<u16> = std::fs::read_to_string(&file).ok().and_then(|p| p.trim().parse().ok());
    let listener = match last {
        Some(p) => match krnl_api::bind(p).await {
            Ok(l) => l,
            Err(_) => krnl_api::bind(0).await?,
        },
        None => krnl_api::bind(0).await?,
    };
    let port = listener.local_addr().context("reading the port the core listens on")?.port();
    if last != Some(port) {
        std::fs::write(&file, port.to_string())
            .with_context(|| format!("saving the port in {}", file.display()))
            .at(Step::Files(file.clone()))?;
    }
    let before: Option<Moved> = std::fs::read(&record).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let moved = kept(last, port, before);
    if moved != before {
        // Only the notice depends on it, so a record that can't be kept is no reason not to start.
        let saved = match moved {
            Some(m) => std::fs::write(&record, serde_json::to_vec(&m).unwrap_or_default()),
            None => std::fs::remove_file(&record).or_else(|e| match e.kind() {
                std::io::ErrorKind::NotFound => Ok(()),
                _ => Err(e),
            }),
        };
        if let Err(error) = saved {
            tracing::warn!("could not keep the port's move in {}: {error}", record.display());
        }
    }
    if let Some(m) = moved.filter(|_| last.is_some_and(|last| last != port)) {
        tracing::info!("the port {} was taken, so the core moved to {}", m.from, m.to);
    }
    Ok(Listening { listener, port, moved })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::Scratch;

    #[test]
    fn a_move_is_kept_until_the_core_is_somewhere_else() {
        let m = |from, to| Some(Moved { from, to });
        // First launch, and staying put.
        assert_eq!(kept(None, 4000, None), None);
        assert_eq!(kept(Some(4000), 4000, None), None);
        // The port was taken.
        assert_eq!(kept(Some(4000), 4100, None), m(4000, 4100));
        // Staying at the new address keeps saying so; moving again replaces it.
        assert_eq!(kept(Some(4100), 4100, m(4000, 4100)), m(4000, 4100));
        assert_eq!(kept(Some(4100), 4200, m(4000, 4100)), m(4100, 4200));
        // A move that no longer describes where the core is goes.
        assert_eq!(kept(None, 4300, m(4000, 4100)), None);
        assert_eq!(kept(Some(4300), 4300, m(4000, 4100)), None);
    }

    #[tokio::test]
    async fn a_taken_port_moves_the_core_and_says_where_it_was() {
        let dir = Scratch::new("port-moved");
        let db = dir.path().join("krnl.db");
        let first = listen(&db).await.unwrap();
        assert!(first.moved.is_none());
        let old = first.port;

        // Keep both listeners bound so no other test can take either port.
        let second = listen(&db).await.unwrap();
        let new = second.listener.local_addr().unwrap().port();
        assert_ne!(new, old);
        assert_eq!(second.port, new);
        let moved = Moved { from: old, to: new };
        assert_eq!(second.moved, Some(moved));
        let saved: u16 = std::fs::read_to_string(beside(&db, ".port")).unwrap().trim().parse().unwrap();
        let record: Moved = serde_json::from_slice(&std::fs::read(beside(&db, ".port-moved")).unwrap()).unwrap();
        assert_eq!(saved, new);
        assert_eq!(record, moved);

        // The next launch at the same address still says where it was.
        assert_eq!(kept(Some(saved), new, Some(record)), Some(moved));
    }
}
