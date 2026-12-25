//! Smaller copies of stored pictures, made for the size a page shows them at.
//!
//! A browser holds a picture at its full size however small it is shown: a photo of 2,400 by 1,700 takes 16 MB in a
//! card the size of a stamp, and forty of them on a canvas took over a gigabyte. So the page asks for a stored file
//! with `w`, the width it shows it at in the screen's own pixels, and gets a copy about that wide. A page that shows
//! a picture whole inside a box says how tall the box is too, with `h`.
//!
//! A copy is made when it is asked for and held in memory only. A stored file never changes, so nothing here goes
//! stale, and there is nothing to store, back up, sync or delete. Whatever has no smaller copy (a GIF that moves, a
//! drawing, a picture that is small already, one this cannot read) is sent whole, as it was before.

use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use krnl_pictures::Shown;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// The copies held, in bytes. One for a card on a sharp screen is about 100 KB, and takes a few tens of milliseconds to make again.
const HELD_BYTES: usize = 4 * 1024 * 1024;
/// What an entry costs beside its bytes, so that a file with no smaller copy counts too.
const ENTRY_BYTES: usize = 256;
/// A file larger than this is sent whole: it is read into memory to make a copy.
const FILE_BYTES: u64 = 32 * 1024 * 1024;
const MIB: u64 = 1024 * 1024;
/// The most files fetched at once. A small file takes this share of the room, however small it is.
const FETCHED_AT_ONCE: usize = 4;
/// The widths and heights a page may ask for.
const SIZES: std::ops::RangeInclusive<u32> = 16..=4096;

/// A copy as it is sent, from here or to several pages at once.
#[derive(Clone)]
pub(crate) struct Copy {
    pub bytes: Bytes,
    pub content_type: &'static str,
}

/// The copies held, oldest use first, and how many are made at once.
pub(crate) struct Pictures {
    held: Mutex<Vec<(String, Shown, Option<Copy>)>>,
    /// A few at a time (`at_once`): each takes memory while it is made, and a page of pictures asks for all of them at once.
    making: Arc<Semaphore>,
    /// Room for the files copies are made from, in MiB: the largest file for each copy made at once. A file has its room
    /// from before it is fetched until its copy is made, so a slow fetch holds up only what does not fit beside it.
    fetching: Arc<Semaphore>,
    /// The least room a file takes, in MiB.
    least: usize,
}

/// A file read to make a copy from, and the room it takes. The bytes go first, then the room.
struct Original<B> {
    bytes: B,
    _room: OwnedSemaphorePermit,
}

impl Default for Pictures {
    fn default() -> Self {
        Self::on(std::thread::available_parallelism().map_or(1, |n| n.get()))
    }
}

/// How many copies are made at once. On one processor, as a workspace in KRNL Cloud has, two would take twice the memory
/// and be ready no sooner.
fn at_once(processors: usize) -> usize {
    processors.clamp(1, 2)
}

/// The size a request asks for, when a file of this type and size can have a smaller copy.
pub(crate) fn wanted(w: Option<&str>, h: Option<&str>, content_type: &str, size: u64) -> Option<Shown> {
    let read = |n: Option<&str>| n?.parse().ok().filter(|n| SIZES.contains(n));
    let shown = Shown { width: read(w)?, height: read(h) };
    (matches!(content_type, "image/jpeg" | "image/png") && (1..=FILE_BYTES).contains(&size)).then_some(shown)
}

impl Pictures {
    fn on(processors: usize) -> Self {
        let making = at_once(processors);
        let room = making * (FILE_BYTES / MIB) as usize;
        let places = |n| Arc::new(Semaphore::new(n));
        Self { held: Mutex::default(), making: places(making), fetching: places(room), least: room / FETCHED_AT_ONCE }
    }

    /// Room for a file of this size, once there is some. None for a file too large to have a copy.
    async fn room_for(&self, size: u64) -> Option<OwnedSemaphorePermit> {
        if size > FILE_BYTES {
            return None;
        }
        let takes = (size.div_ceil(MIB) as usize).max(self.least);
        Arc::clone(&self.fetching).acquire_many_owned(takes as u32).await.ok()
    }

    /// A copy of the picture `read` gives, for the size it is shown at, or none when it is best sent whole. `read` gives
    /// no more than `size` bytes.
    ///
    /// Room for the file always comes before the turn to make the copy, and whoever has a turn waits for nothing more.
    /// So a turn always ends, and the room with it.
    pub async fn copy<B: AsRef<[u8]> + Send + 'static>(
        self: &Arc<Self>,
        key: &str,
        shown: Shown,
        size: u64,
        read: impl FnOnce() -> Option<B> + Send + 'static,
    ) -> Option<Copy> {
        if let Some(held) = self.held(key, shown) {
            return held;
        }
        let room = self.room_for(size).await?;
        // Another page may have asked for the same one while this waited.
        if let Some(held) = self.held(key, shown) {
            return held;
        }
        // Work that has begun goes on when its page gives the request up, as each step of a zoom does. So the room and
        // the turn are the work's and not the request's, and the work looks whether anybody still waits.
        let asked = Arc::new(());
        let waits = Arc::downgrade(&asked);
        let fetch = move || {
            if waits.strong_count() == 0 {
                return None;
            }
            Some(Original { bytes: read()?, _room: room })
        };
        let original = tokio::task::spawn_blocking(fetch).await.ok()??;
        let turn = Arc::clone(&self.making).acquire_owned().await.ok()?;
        if let Some(held) = self.held(key, shown) {
            return held;
        }
        let (pictures, key, waits) = (Arc::clone(self), key.to_owned(), Arc::downgrade(&asked));
        let make = move || {
            // Dropped last, after the file.
            let _turn = turn;
            let original = original;
            if waits.strong_count() == 0 {
                return None;
            }
            // A picture the decoder cannot take, even one it stops at, only means there is no copy.
            let smaller = || krnl_pictures::smaller(original.bytes.as_ref(), shown);
            let smaller = std::panic::catch_unwind(std::panic::AssertUnwindSafe(smaller)).ok().flatten();
            let copy = smaller.map(|s| Copy { bytes: s.bytes.into(), content_type: s.content_type });
            pictures.hold(key, shown, copy.clone());
            copy
        };
        tokio::task::spawn_blocking(make).await.ok()?
    }

    /// What is held for a file at a size: a copy, or `Some(None)` when there is no smaller one.
    fn held(&self, key: &str, shown: Shown) -> Option<Option<Copy>> {
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        let at = held.iter().rposition(|(k, s, _)| *s == shown && k == key)?;
        let entry = held.remove(at);
        let copy = entry.2.clone();
        held.push(entry);
        Some(copy)
    }

    fn hold(&self, key: String, shown: Shown, copy: Option<Copy>) {
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        held.retain(|(k, s, _)| *s != shown || *k != key);
        held.push((key, shown, copy));
        let cost = |copy: &Option<Copy>| ENTRY_BYTES + copy.as_ref().map_or(0, |c| c.bytes.len());
        let mut total: usize = held.iter().map(|(_, _, c)| cost(c)).sum();
        let mut gone = 0;
        while total > HELD_BYTES {
            total -= cost(&held[gone].2);
            gone += 1;
        }
        held.drain(..gone);
    }
}

#[cfg(test)]
mod tests;
