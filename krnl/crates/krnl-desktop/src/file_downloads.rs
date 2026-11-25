//! Files the app's windows save: "Open file" on an attachment (hub/src/lib/openFile.ts). The webview makes no
//! new windows, so the page asks it to download the core's own signed link instead. The window never leaves
//! the core for it: a download is not a navigation, and only a file this core serves is saved. The file goes
//! to the Downloads folder and the file manager shows it. Nothing is opened or run.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::webview::DownloadEvent;
use tauri::Url;

const STORAGE: &str = "/api/storage/";

/// Whether `url` is a file this core serves: the core's own origin, no user info, and a path under
/// `/api/storage/`. The URL parser has already resolved dot segments and backslashes, so a path that
/// climbs out of the storage route no longer starts with it.
pub fn is_core_file(origin: &str, url: &Url) -> bool {
    let Ok(core) = Url::parse(origin) else { return false };
    url.origin() == core.origin()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path().len() > STORAGE.len()
        && url.path().starts_with(STORAGE)
}

/// One window's downloads: where each one is being saved, so it can be shown once it is done. On macOS the
/// webview does not say where a finished download went.
pub struct Downloads {
    origin: String,
    saving: Mutex<HashMap<String, PathBuf>>,
}

impl Downloads {
    pub fn new(origin: &str) -> Self {
        Downloads { origin: origin.to_owned(), saving: Mutex::new(HashMap::new()) }
    }

    /// The window's download hook. True lets a requested download start; anything but a core file is refused.
    pub fn on_event(&self, event: DownloadEvent<'_>) -> bool {
        match event {
            DownloadEvent::Requested { url, destination } => {
                if !is_core_file(&self.origin, &url) {
                    tracing::info!("refused a download from outside the core");
                    return false;
                }
                self.saving.lock().unwrap_or_else(|e| e.into_inner()).insert(url.to_string(), destination.clone());
                true
            }
            DownloadEvent::Finished { url, path, success } => {
                let saved = self.saving.lock().unwrap_or_else(|e| e.into_inner()).remove(url.as_str());
                match path.or(saved) {
                    Some(file) if success => reveal(&file),
                    _ if !success => tracing::warn!("a file download did not finish"),
                    _ => {}
                }
                true
            }
            _ => true,
        }
    }
}

/// Show a saved file in the file manager, selected. Only shows it: the file is never opened.
fn reveal(file: &Path) {
    let file = file.to_owned();
    std::thread::spawn(move || {
        #[cfg(target_os = "macos")]
        let command = std::process::Command::new("/usr/bin/open").arg("-R").arg(&file).status();
        #[cfg(target_os = "linux")]
        let command = match file.parent() {
            Some(folder) => std::process::Command::new("xdg-open").arg(folder).status(),
            None => Err(std::io::ErrorKind::NotFound.into()),
        };
        #[cfg(target_os = "windows")]
        let command = std::process::Command::new("explorer.exe").arg("/select,").arg(&file).status();
        #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
        let command: std::io::Result<std::process::ExitStatus> = Err(std::io::ErrorKind::Unsupported.into());
        if let Err(error) = command {
            tracing::warn!(%error, "could not show the saved file");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIGIN: &str = "http://127.0.0.1:4321";

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn only_the_cores_own_file_links_are_core_files() {
        assert!(is_core_file(ORIGIN, &url("http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s")));
        for other in [
            "http://127.0.0.1:4322/api/storage/abc",
            "http://localhost:4321/api/storage/abc",
            "https://127.0.0.1:4321/api/storage/abc",
            "https://example.test/api/storage/abc",
            "http://user:pw@127.0.0.1:4321/api/storage/abc",
            "http://127.0.0.1:4321/api/storage/",
            "http://127.0.0.1:4321/api/storage/../rpc",
            "http://127.0.0.1:4321/api/storage/abc/../../rpc",
            r"http://127.0.0.1:4321/api/storage/abc\..\..\rpc",
            "http://127.0.0.1:4321/api/rpc",
            "http://127.0.0.1:4321/",
            "blob:http://127.0.0.1:4321/0f6b",
            "file:///etc/passwd",
            "data:text/html,hi",
        ] {
            assert!(!is_core_file(ORIGIN, &url(other)), "{other} was taken for a core file");
        }
        assert!(!is_core_file("not a url", &url("http://127.0.0.1:4321/api/storage/abc")));
    }

    #[test]
    fn a_download_from_outside_the_core_is_refused() {
        let downloads = Downloads::new(ORIGIN);
        let mut destination = PathBuf::from("/tmp/x");
        for other in ["https://example.test/api/storage/abc", "http://127.0.0.1:4321/api/rpc"] {
            assert!(!downloads.on_event(DownloadEvent::Requested { url: url(other), destination: &mut destination }));
        }
        assert!(downloads.saving.lock().unwrap().is_empty());
        let file = url("http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s");
        assert!(downloads.on_event(DownloadEvent::Requested { url: file.clone(), destination: &mut destination }));
        assert_eq!(downloads.saving.lock().unwrap().get(file.as_str()), Some(&PathBuf::from("/tmp/x")));
        // A download that failed is forgotten and nothing is shown.
        assert!(downloads.on_event(DownloadEvent::Finished { url: file, path: None, success: false }));
        assert!(downloads.saving.lock().unwrap().is_empty());
    }
}
