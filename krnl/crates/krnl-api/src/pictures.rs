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

use std::sync::Mutex;

use axum::body::Bytes;
use krnl_pictures::Shown;

/// The copies held, in bytes. One for a card on a sharp screen is about 100 KB, and takes a few tens of milliseconds to make again.
const HELD_BYTES: usize = 4 * 1024 * 1024;
/// What an entry costs beside its bytes, so that a file with no smaller copy counts too.
const ENTRY_BYTES: usize = 256;
/// A file larger than this is sent whole: it is read into memory to make a copy.
const FILE_BYTES: u64 = 32 * 1024 * 1024;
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
    /// Two at a time: each takes memory while it is made, and a page of pictures asks for all of them at once.
    pub making: tokio::sync::Semaphore,
}

impl Default for Pictures {
    fn default() -> Self {
        Self { held: Mutex::default(), making: tokio::sync::Semaphore::new(2) }
    }
}

/// A copy of the picture for the size it is shown at, or none when it is best sent whole.
pub(crate) fn smaller(bytes: &[u8], shown: Shown) -> Option<Copy> {
    let made = krnl_pictures::smaller(bytes, shown)?;
    Some(Copy { bytes: made.bytes.into(), content_type: made.content_type })
}

/// The size a request asks for, when a file of this type and size can have a smaller copy.
pub(crate) fn wanted(w: Option<&str>, h: Option<&str>, content_type: &str, size: u64) -> Option<Shown> {
    let read = |n: Option<&str>| n?.parse().ok().filter(|n| SIZES.contains(n));
    let shown = Shown { width: read(w)?, height: read(h) };
    (matches!(content_type, "image/jpeg" | "image/png") && (1..=FILE_BYTES).contains(&size)).then_some(shown)
}

impl Pictures {
    /// What is held for a file at a size: a copy, or `Some(None)` when there is no smaller one.
    pub fn held(&self, key: &str, shown: Shown) -> Option<Option<Copy>> {
        let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
        let at = held.iter().rposition(|(k, s, _)| *s == shown && k == key)?;
        let entry = held.remove(at);
        let copy = entry.2.clone();
        held.push(entry);
        Some(copy)
    }

    pub fn hold(&self, key: String, shown: Shown, copy: Option<Copy>) {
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
