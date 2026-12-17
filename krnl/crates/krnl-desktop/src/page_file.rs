//! A file the page makes itself, saved into Downloads: a board as PNG or PDF, a workspace export, a document
//! export, a draft rescued from the editor (hub/src/lib/saveDownload.ts). The page hands over the bytes and a
//! suggested name, and the app answers with the name it saved under or the reason it did not, so the page only
//! says "Saved" when the file is there.
//!
//! The webview's own downloads are not used. On Linux every window shares one webview context, and a download
//! started from a window other than the first failed once the first had closed, while the page said
//! "Downloaded". A command answers the window that called it, whichever it is.
//!
//! - The bytes come in parts (`begin`, `write`, `finish`), so a large export never has to cross in one
//!   message. Each part is base64, as the other commands' bytes are (remote_homes.rs), because on Linux the
//!   webview's IPC carries only text.
//! - They go to a staging file of our own in Downloads, and are published as attachments are (save_file.rs):
//!   the same safe name, the same ` (n)` for a name taken, never replacing a file.
//! - The page never names a folder: only the file's name, made safe, inside the Downloads folder.
//! - A save belongs to the window that began it. It goes, staging file and all, when that window's page goes,
//!   even one being written to at that moment, or begun by the page that went (see `Page`).
//! - Nothing opens by itself once a file is saved. The page's "Show file" asks for the file manager by the id
//!   of a save it just finished (`save_page_file_show`), never by a path.
//! - The first save of a launch looks for staging files a crash left (save_file.rs `LeftBehind`).

use std::collections::HashMap;
use std::collections::VecDeque;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::save_file::{
    downloads, publish, reveal, safe_name, write_error, LeftBehind, Staging, NOT_WRITTEN, NO_DOWNLOADS,
};

/// The largest file the page may save: 4 GiB.
pub const MAX_BYTES: u64 = 4 << 30;
/// The largest part one `write` carries, decoded: the page sends 4 MiB.
pub const MAX_PART: usize = 8 << 20;
/// Saves open at once, across the app's windows.
pub const MAX_OPEN: usize = 8;

/// Saves finished that "Show file" can still name, in each window.
const MOST_SHOWN: usize = 16;

pub const TOO_BIG: &str = "KRNL OS saves files of up to 4 GB.";
pub const INTERRUPTED: &str = "Saving the file was interrupted. Try again.";
pub const TOO_MANY: &str = "Too many files are being saved at once. Try again when one has finished.";
pub const NOT_THERE: &str = "KRNL OS cannot find this file now. Look for it in your Downloads folder.";

/// A window's page, as it was when a call from it arrived. A window keeps its label when its page reloads, so
/// each page a window shows has a number of its own, and a save from a page that went is dropped, not kept.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Page {
    window: String,
    shown: u64,
}

/// One save under way.
struct Saving {
    /// The window that began it: only that window may add to it, finish it or cancel it.
    window: String,
    /// The page that began it, which must still be there when the save goes back after a part.
    shown: u64,
    folder: PathBuf,
    name: String,
    size: u64,
    written: u64,
    file: std::fs::File,
    /// Removed when the save goes, finished or not.
    staging: Staging,
    /// Its place among the saves open, given back when it goes, finished or not, out of the list or in it.
    _slot: Slot,
}

/// One of the `MAX_OPEN` places for a save, held from `begin` until the save goes.
struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(open: &Arc<AtomicUsize>) -> Option<Slot> {
        open.fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| (n < MAX_OPEN).then_some(n + 1))
            .ok()
            .map(|_| Slot(open.clone()))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// A save that finished, which the page that made it may ask to see in the file manager.
struct Finished {
    id: u64,
    window: String,
    shown: u64,
    path: PathBuf,
}

#[derive(Default)]
struct Open {
    saves: HashMap<u64, Saving>,
    /// How many pages each window has shown before the one it shows now.
    gone: HashMap<String, u64>,
    /// The last saves finished, newest last.
    finished: VecDeque<Finished>,
}

impl Open {
    fn shown(&self, window: &str) -> u64 {
        self.gone.get(window).copied().unwrap_or(0)
    }

    /// Keep a save, unless the page that began it has gone meanwhile: then it goes, staging file and all.
    fn keep(&mut self, id: u64, saving: Saving) -> Result<(), String> {
        if saving.shown != self.shown(&saving.window) {
            return Err(INTERRUPTED.to_owned());
        }
        self.saves.insert(id, saving);
        Ok(())
    }
}

/// The saves under way.
#[derive(Default)]
pub struct PageFiles {
    open: Mutex<Open>,
    next: AtomicU64,
    /// Saves begun and not yet gone, whether in `open` or out of it while a part is written.
    slots: Arc<AtomicUsize>,
    /// The sweep for staging files left behind, shared with the attachments' saves.
    left: Arc<LeftBehind>,
}

impl PageFiles {
    pub fn new(left: Arc<LeftBehind>) -> Self {
        PageFiles { left, ..PageFiles::default() }
    }

    fn open(&self) -> std::sync::MutexGuard<'_, Open> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The page `window` shows now. Read when a call arrives, before any work, so a page that goes while
    /// the call runs is seen to have gone.
    pub fn page(&self, window: &str) -> Page {
        Page { window: window.to_owned(), shown: self.open().shown(window) }
    }

    /// Take a save out to work on it, so no other call reaches it meanwhile. Only the window that began it.
    fn take(&self, window: &str, id: u64) -> Result<Saving, String> {
        let mut open = self.open();
        match open.saves.remove(&id) {
            Some(saving) if saving.window == window => Ok(saving),
            Some(other) => {
                open.saves.insert(id, other);
                Err(INTERRUPTED.to_owned())
            }
            None => Err(INTERRUPTED.to_owned()),
        }
    }

    /// Start saving a file of `size` bytes, to be called `name`, in `downloads`. Answers the save's id.
    pub fn begin(&self, page: Page, downloads: Option<PathBuf>, name: &str, size: u64) -> Result<u64, String> {
        if size > MAX_BYTES {
            return Err(TOO_BIG.to_owned());
        }
        let folder = downloads.filter(|d| d.is_absolute() && d.is_dir()).ok_or(NO_DOWNLOADS)?;
        // Every save begun counts until it goes, including one out of the list while a part is written.
        let slot = Slot::take(&self.slots).ok_or(TOO_MANY)?;
        self.left.sweep(&folder, std::time::SystemTime::now());
        let (staging, file) = Staging::create(&folder).map_err(|e| write_error(&e))?;
        let Page { window, shown } = page;
        let name = safe_name(name);
        let saving = Saving { window, shown, folder, name, size, written: 0, file, staging, _slot: slot };
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.open().keep(id, saving)?;
        Ok(id)
    }

    /// Add the next part. Anything wrong ends the save, and its staging file goes.
    pub fn write(&self, window: &str, id: u64, part: &[u8]) -> Result<(), String> {
        let mut saving = self.take(window, id)?;
        if part.len() > MAX_PART {
            return Err(INTERRUPTED.to_owned());
        }
        let after = saving.written.saturating_add(part.len() as u64);
        if after > saving.size {
            tracing::warn!("the page sent more of a file than it said it would");
            return Err(INTERRUPTED.to_owned());
        }
        saving.file.write_all(part).map_err(|e| write_error(&e))?;
        saving.written = after;
        self.open().keep(id, saving)
    }

    /// Finish the save: every byte said in `begin` is written, then the file is published under its safe name,
    /// or its next free ` (n)`. Answers where it went.
    pub fn finish(&self, window: &str, id: u64) -> Result<PathBuf, String> {
        // The slot is held to the end, so a save being written to disk still counts toward MAX_OPEN.
        let Saving { window, shown, folder, name, size, written, mut file, staging, _slot: _held } =
            self.take(window, id)?;
        if written != size {
            tracing::warn!(written, size, "the page finished a file it had not sent all of");
            return Err(INTERRUPTED.to_owned());
        }
        file.flush().and_then(|()| file.sync_all()).map_err(|e| write_error(&e))?;
        let on_disk = file.metadata().map_err(|e| write_error(&e))?.len();
        if on_disk != size {
            tracing::warn!(on_disk, size, "a saved file is shorter than what the page sent");
            return Err(NOT_WRITTEN.to_owned());
        }
        drop(file);
        #[cfg(test)]
        tests::while_publishing();
        let published = publish(&staging.0, &folder, &name).map_err(|error| {
            tracing::warn!(%error, "could not publish a saved file");
            write_error(&error).to_owned()
        });
        drop(staging);
        let path = published?;
        let mut open = self.open();
        let theirs: Vec<usize> =
            open.finished.iter().enumerate().filter(|(_, f)| f.window == window).map(|(at, _)| at).collect();
        if theirs.len() >= MOST_SHOWN {
            open.finished.remove(theirs[0]);
        }
        open.finished.push_back(Finished { id, window, shown, path: path.clone() });
        Ok(path)
    }

    /// Where the save `id` went, for "Show file": only a save the page asking finished, and only while the file
    /// is still there.
    pub fn finished(&self, page: &Page, id: u64) -> Result<PathBuf, String> {
        let path = {
            let open = self.open();
            let mine = |f: &&Finished| f.id == id && f.window == page.window && f.shown == page.shown;
            open.finished.iter().find(mine).map(|f| f.path.clone())
        };
        // Never through a link put in its place.
        path.filter(|p| p.symlink_metadata().is_ok_and(|m| m.is_file())).ok_or_else(|| NOT_THERE.to_owned())
    }

    /// Stop a save: its staging file goes.
    pub fn cancel(&self, window: &str, id: u64) {
        let _ = self.take(window, id);
    }

    /// A window's page went: its saves go with it, and so does any save it began or was writing to that is
    /// out of the list at this moment, when it comes back.
    pub fn close_window(&self, window: &str) {
        let gone: Vec<Saving> = {
            let mut open = self.open();
            *open.gone.entry(window.to_owned()).or_default() += 1;
            open.finished.retain(|f| f.window != window);
            let ids: Vec<u64> = open.saves.iter().filter(|(_, s)| s.window == window).map(|(id, _)| *id).collect();
            ids.into_iter().filter_map(|id| open.saves.remove(&id)).collect()
        };
        drop(gone);
    }
}

/// One part, as the page sends it.
fn decode(part: &str) -> Result<Vec<u8>, String> {
    // A part over the limit is refused before it is decoded.
    if part.len() > MAX_PART.div_ceil(3) * 4 {
        return Err(INTERRUPTED.to_owned());
    }
    base64::engine::general_purpose::STANDARD.decode(part).map_err(|_| INTERRUPTED.to_owned())
}

type Files<'a> = State<'a, Arc<PageFiles>>;

/// Start saving a file the page made. Answers the id its parts are sent under.
#[tauri::command]
pub async fn save_page_file_begin(
    window: WebviewWindow,
    files: Files<'_>,
    name: String,
    size: u64,
) -> Result<u64, String> {
    let (files, folder) = (files.inner().clone(), downloads(window.app_handle()));
    let page = files.page(window.label());
    tauri::async_runtime::spawn_blocking(move || files.begin(page, folder, &name, size))
        .await
        .map_err(|_| NOT_WRITTEN.to_owned())?
}

/// The next part of a file being saved, in base64.
#[tauri::command]
pub async fn save_page_file_write(
    window: WebviewWindow,
    files: Files<'_>,
    id: u64,
    part: String,
) -> Result<(), String> {
    let files = files.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || match decode(&part) {
        Ok(bytes) => files.write(&label, id, &bytes),
        Err(error) => {
            files.cancel(&label, id);
            Err(error)
        }
    })
    .await
    .map_err(|_| NOT_WRITTEN.to_owned())?
}

/// Finish saving a file. Answers the name it was saved under. Nothing opens: the page offers "Show file".
#[tauri::command]
pub async fn save_page_file_finish(window: WebviewWindow, files: Files<'_>, id: u64) -> Result<String, String> {
    let files = files.inner().clone();
    let label = window.label().to_owned();
    let saved = tauri::async_runtime::spawn_blocking(move || files.finish(&label, id))
        .await
        .map_err(|_| NOT_WRITTEN.to_owned())??;
    tracing::info!("saved a file the page made in the Downloads folder");
    Ok(file_name(&saved))
}

/// Show a file this page just saved in the file manager: the save is named by its id, never by a path.
#[tauri::command]
pub async fn save_page_file_show(window: WebviewWindow, files: Files<'_>, id: u64) -> Result<(), String> {
    let files = files.inner().clone();
    let page = files.page(window.label());
    let path = tauri::async_runtime::spawn_blocking(move || files.finished(&page, id))
        .await
        .map_err(|_| NOT_THERE.to_owned())??;
    reveal(&path);
    Ok(())
}

/// Stop saving a file, and leave nothing behind.
#[tauri::command]
pub async fn save_page_file_cancel(window: WebviewWindow, files: Files<'_>, id: u64) -> Result<(), String> {
    let files = files.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || files.cancel(&label, id)).await.map_err(|_| NOT_WRITTEN.to_owned())
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The commands, as the capability and build.rs name them.
pub const COMMANDS: [&str; 5] = [
    "save_page_file_begin",
    "save_page_file_write",
    "save_page_file_finish",
    "save_page_file_cancel",
    "save_page_file_show",
];

fn capability(origin: &str) -> CapabilityBuilder {
    COMMANDS.iter().fold(
        CapabilityBuilder::new("save-page-file").local(false).remote(format!("{origin}/*")).window("main-*"),
        |cap, command| cap.permission(format!("allow-{}", command.replace('_', "-"))),
    )
}

/// Keep the saves, and grant the commands to the main windows on this launch's loopback origin only. Nothing here
/// reads the Downloads folder: the first save does (`LeftBehind`).
pub fn install(app: &AppHandle, origin: &str, left: Arc<LeftBehind>) -> tauri::Result<()> {
    app.manage(Arc::new(PageFiles::new(left)));
    app.add_capability(capability(origin))
}

/// A window's page went: the saves it began go.
pub fn page_gone<R: tauri::Runtime>(app: &AppHandle<R>, window: &str) {
    if let Some(files) = app.try_state::<Arc<PageFiles>>() {
        files.close_window(window);
    }
}

#[cfg(test)]
mod tests;
