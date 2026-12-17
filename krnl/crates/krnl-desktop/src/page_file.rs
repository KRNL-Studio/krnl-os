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
//! - A save belongs to the window that began it. It goes, staging file and all, when that window's page goes.

use std::collections::HashMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::save_file::{downloads, publish, reveal, safe_name, write_error, Staging, NOT_WRITTEN, NO_DOWNLOADS};

/// The largest file the page may save: 4 GiB.
pub const MAX_BYTES: u64 = 4 << 30;
/// The largest part one `write` carries, decoded: the page sends 4 MiB.
pub const MAX_PART: usize = 8 << 20;
/// Saves open at once, across the app's windows.
pub const MAX_OPEN: usize = 8;

pub const TOO_BIG: &str = "This file is too big to save. The most KRNL OS saves at once is 4 GB.";
pub const INTERRUPTED: &str = "Saving the file was interrupted. Try again.";
pub const TOO_MANY: &str = "Too many files are being saved at once. Try again when one has finished.";

/// One save under way.
struct Saving {
    /// The window that began it: only that window may add to it, finish it or cancel it.
    window: String,
    folder: PathBuf,
    name: String,
    size: u64,
    written: u64,
    file: std::fs::File,
    /// Removed when the save goes, finished or not.
    staging: Staging,
}

/// The saves under way.
#[derive(Default)]
pub struct PageFiles {
    open: Mutex<HashMap<u64, Saving>>,
    next: AtomicU64,
}

impl PageFiles {
    fn open(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Saving>> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Take a save out to work on it, so no other call reaches it meanwhile. Only the window that began it.
    fn take(&self, window: &str, id: u64) -> Result<Saving, String> {
        let mut open = self.open();
        match open.remove(&id) {
            Some(saving) if saving.window == window => Ok(saving),
            Some(other) => {
                open.insert(id, other);
                Err(INTERRUPTED.to_owned())
            }
            None => Err(INTERRUPTED.to_owned()),
        }
    }

    /// Start saving a file of `size` bytes, to be called `name`, in `downloads`. Answers the save's id.
    pub fn begin(&self, window: &str, downloads: Option<PathBuf>, name: &str, size: u64) -> Result<u64, String> {
        if size > MAX_BYTES {
            return Err(TOO_BIG.to_owned());
        }
        let folder = downloads.filter(|d| d.is_absolute() && d.is_dir()).ok_or(NO_DOWNLOADS)?;
        if self.open().len() >= MAX_OPEN {
            return Err(TOO_MANY.to_owned());
        }
        let (staging, file) = Staging::create(&folder).map_err(|e| write_error(&e))?;
        let saving =
            Saving { window: window.to_owned(), folder, name: safe_name(name), size, written: 0, file, staging };
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let mut open = self.open();
        // Checked again: another window may have begun one meanwhile. The staging file goes with `saving`.
        if open.len() >= MAX_OPEN {
            return Err(TOO_MANY.to_owned());
        }
        open.insert(id, saving);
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
        self.open().insert(id, saving);
        Ok(())
    }

    /// Finish the save: every byte said in `begin` is written, then the file is published under its safe name,
    /// or its next free ` (n)`. Answers where it went.
    pub fn finish(&self, window: &str, id: u64) -> Result<PathBuf, String> {
        let Saving { folder, name, size, written, mut file, staging, .. } = self.take(window, id)?;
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
        let published = publish(&staging.0, &folder, &name).map_err(|error| {
            tracing::warn!(%error, "could not publish a saved file");
            write_error(&error).to_owned()
        });
        drop(staging);
        published
    }

    /// Stop a save: its staging file goes.
    pub fn cancel(&self, window: &str, id: u64) {
        let _ = self.take(window, id);
    }

    /// A window's page went: its saves go with it.
    pub fn close_window(&self, window: &str) {
        let gone: Vec<Saving> = {
            let mut open = self.open();
            let ids: Vec<u64> = open.iter().filter(|(_, s)| s.window == window).map(|(id, _)| *id).collect();
            ids.into_iter().filter_map(|id| open.remove(&id)).collect()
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
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || files.begin(&label, folder, &name, size))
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

/// Finish saving a file, and show it in the file manager. Answers the name it was saved under.
#[tauri::command]
pub async fn save_page_file_finish(window: WebviewWindow, files: Files<'_>, id: u64) -> Result<String, String> {
    let files = files.inner().clone();
    let label = window.label().to_owned();
    let saved = tauri::async_runtime::spawn_blocking(move || files.finish(&label, id))
        .await
        .map_err(|_| NOT_WRITTEN.to_owned())??;
    tracing::info!("saved a file the page made in the Downloads folder");
    reveal(&saved);
    Ok(file_name(&saved))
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
pub const COMMANDS: [&str; 4] =
    ["save_page_file_begin", "save_page_file_write", "save_page_file_finish", "save_page_file_cancel"];

fn capability(origin: &str) -> CapabilityBuilder {
    COMMANDS.iter().fold(
        CapabilityBuilder::new("save-page-file").local(false).remote(format!("{origin}/*")).window("main-*"),
        |cap, command| cap.permission(format!("allow-{}", command.replace('_', "-"))),
    )
}

/// Keep the saves, and grant the commands to the main windows on this launch's loopback origin only.
pub fn install(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    app.manage(Arc::new(PageFiles::default()));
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
