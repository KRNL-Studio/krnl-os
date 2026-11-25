//! Files the app's windows save: "Open file" on an attachment (hub/src/lib/openFile.ts). The webview makes no
//! new windows, so the page asks it to download the core's own signed link instead. The window never leaves
//! the core for it: a download is not a navigation, and only a file this core serves is saved. The file goes
//! to the Downloads folder under a name of our own choosing, and the file manager shows it. Nothing is opened
//! or run.
//!
//! Redirects: the webview follows a download's redirects and gives no hook to refuse them, and it names the
//! download by the URL first asked for. So only the exact shape of a signed file link is let through
//! (`/api/storage/<one segment>?storageId=…&token=…`, and nothing else in the query, so no `__path` routing
//! override). The core routes that only to `storage::serve_file`, which answers with the bytes or an error and
//! never redirects.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::webview::DownloadEvent;
use tauri::Url;

const STORAGE: &str = "/api/storage/";

/// After this long, a download that never said it finished no longer holds its link.
const IN_FLIGHT: Duration = Duration::from_secs(15 * 60);

/// Whether `url` is a signed file link of this core: the core's own origin, no user info or fragment, one path
/// segment under `/api/storage/`, and a query of exactly one `storageId` and one `token`.
pub fn is_core_file(origin: &str, url: &Url) -> bool {
    let Ok(core) = Url::parse(origin) else { return false };
    let own = url.origin() == core.origin()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none();
    // The URL parser has already resolved dot segments and backslashes.
    let one_segment = url.path().strip_prefix(STORAGE).is_some_and(|rest| !rest.is_empty() && !rest.contains('/'));
    own && one_segment && signed_query(url)
}

fn signed_query(url: &Url) -> bool {
    let pairs: Vec<_> = url.query_pairs().collect();
    let one = |key: &str| pairs.iter().filter(|(k, v)| k == key && !v.is_empty()).count() == 1;
    pairs.len() == 2 && one("storageId") && one("token")
}

/// A file name that stays inside its folder on every system: no separators or characters Windows refuses, no
/// leading dot (a hidden file) or trailing dot or space, not `.` or `..`, and not a reserved device name.
pub fn safe_name(name: &str) -> String {
    let cleaned: String =
        name.chars()
            .map(|c| {
                if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                    '_'
                } else {
                    c
                }
            })
            .collect();
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let mut out: String = trimmed.chars().take(200).collect();
    if out.is_empty() {
        out = "download".into();
    }
    let stem = out.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0');
    if reserved {
        out.insert(0, '_');
    }
    out
}

/// Where a download is saved: in `downloads`, under the webview's suggested name made safe, never over a file
/// that is there or one a download in flight will write (` (2)`, ` (3)` and so on). None when there is no
/// Downloads folder to save into.
pub fn destination(downloads: Option<&Path>, suggested: &Path, in_flight: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    let folder = downloads.filter(|d| d.is_absolute() && d.is_dir())?;
    let name = safe_name(&suggested.file_name().map(|n| n.to_string_lossy()).unwrap_or_default());
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name.as_str(), ""),
    };
    (1..10_000).map(|n| folder.join(if n == 1 { name.clone() } else { format!("{stem} ({n}){ext}") })).find(|p| {
        // symlink_metadata: a dangling link counts as taken too.
        std::fs::symlink_metadata(p).is_err() && !in_flight(p)
    })
}

/// One window's downloads in flight, by link, with where each is saved. The webview names a download only by
/// its link, so a second download of a link still in flight is refused rather than mixed up with the first.
pub struct Downloads {
    origin: String,
    saving: Mutex<HashMap<String, (PathBuf, Instant)>>,
}

impl Downloads {
    pub fn new(origin: &str) -> Self {
        Downloads { origin: origin.to_owned(), saving: Mutex::new(HashMap::new()) }
    }

    /// The window's download hook, with the Downloads folder (None when the system has none). True lets a
    /// requested download start; anything but a core file, or one with nowhere safe to go, is refused.
    pub fn on_event(&self, downloads: Option<PathBuf>, event: DownloadEvent<'_>) -> bool {
        match event {
            DownloadEvent::Requested { url, destination: proposed } => {
                if !is_core_file(&self.origin, &url) {
                    tracing::info!("refused a download from outside the core");
                    return false;
                }
                let mut saving = self.saving.lock().unwrap_or_else(|e| e.into_inner());
                saving.retain(|_, (_, started)| started.elapsed() < IN_FLIGHT);
                if saving.contains_key(url.as_str()) {
                    tracing::info!("refused a second download of a file still downloading");
                    return false;
                }
                let in_flight = |p: &Path| saving.values().any(|(saved, _)| saved == p);
                let Some(target) = destination(downloads.as_deref(), proposed.as_path(), &in_flight) else {
                    tracing::warn!("refused a download: there is no Downloads folder to save it in");
                    return false;
                };
                *proposed = target.clone();
                saving.insert(url.to_string(), (target, Instant::now()));
                true
            }
            DownloadEvent::Finished { url, success, .. } => {
                // Our own record of where it went: on macOS the webview does not say.
                let saved = self.saving.lock().unwrap_or_else(|e| e.into_inner()).remove(url.as_str());
                match saved {
                    Some((file, _)) if success => reveal(&file),
                    Some(_) => tracing::warn!("a file download did not finish"),
                    None => {}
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
    const FILE: &str = "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s";

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    /// A fresh, empty folder for one test.
    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("krnl-downloads-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_the_cores_own_signed_file_links_are_core_files() {
        assert!(is_core_file(ORIGIN, &url(FILE)));
        assert!(is_core_file(ORIGIN, &url("http://127.0.0.1:4321/api/storage/a%2Fb?token=t.s&storageId=k1")));
        for other in [
            "http://127.0.0.1:4322/api/storage/abc?storageId=k1&token=t.s",
            "http://localhost:4321/api/storage/abc?storageId=k1&token=t.s",
            "https://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s",
            "https://example.test/api/storage/abc?storageId=k1&token=t.s",
            "http://user:pw@127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s",
            "http://127.0.0.1:4321/api/storage/?storageId=k1&token=t.s",
            "http://127.0.0.1:4321/api/storage/abc/def?storageId=k1&token=t.s",
            "http://127.0.0.1:4321/api/storage/abc/../../rpc?storageId=k1&token=t.s",
            r"http://127.0.0.1:4321/api/storage/abc\..\..\rpc?storageId=k1&token=t.s",
            "http://127.0.0.1:4321/api/rpc?storageId=k1&token=t.s",
            "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s#x",
            "blob:http://127.0.0.1:4321/0f6b",
            "file:///etc/passwd",
            "data:text/html,hi",
        ] {
            assert!(!is_core_file(ORIGIN, &url(other)), "{other} was taken for a core file");
        }
        assert!(!is_core_file("not a url", &url(FILE)));
    }

    #[test]
    fn a_routing_override_or_any_other_query_is_refused() {
        for other in [
            // The core routes on `__path` before the path (krnl-api lib.rs EffectivePath).
            "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&__path=health",
            "http://127.0.0.1:4321/api/storage/abc?__path=mcp/authorize&storageId=k1&token=t.s",
            "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&%5F_path=health",
            "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&x=1",
            "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&token=u.v",
            "http://127.0.0.1:4321/api/storage/abc?storageId=k1&storageId=k2&token=t.s",
            "http://127.0.0.1:4321/api/storage/abc?storageId=&token=t.s",
            "http://127.0.0.1:4321/api/storage/abc?storageId=k1",
            "http://127.0.0.1:4321/api/storage/abc",
        ] {
            assert!(!is_core_file(ORIGIN, &url(other)), "{other} was taken for a core file");
        }
    }

    #[test]
    fn a_hostile_file_name_is_made_safe() {
        for (given, safe) in [
            ("report.pdf", "report.pdf"),
            ("../../.ssh/authorized_keys", "_.._.ssh_authorized_keys"),
            (r"..\..\evil.exe", r"_.._evil.exe"),
            ("..", "download"),
            (".", "download"),
            ("", "download"),
            (" . ", "download"),
            (".bashrc", "bashrc"),
            ("notes.txt. ", "notes.txt"),
            ("a:b*c?d\"e<f>g|h", "a_b_c_d_e_f_g_h"),
            ("line\nbreak\u{0}.txt", "line_break_.txt"),
            ("CON", "_CON"),
            ("nul.txt", "_nul.txt"),
            ("com1.log", "_com1.log"),
            ("LPT9", "_LPT9"),
            ("COM0", "COM0"),
            ("console.txt", "console.txt"),
        ] {
            assert_eq!(safe_name(given), safe, "{given:?}");
        }
        assert_eq!(safe_name(&"x".repeat(500)).chars().count(), 200);
    }

    #[test]
    fn a_download_lands_in_downloads_under_a_new_name() {
        let dir = folder("names");
        let first = destination(Some(&dir), Path::new("/elsewhere/../../report.pdf"), &|_| false).unwrap();
        assert_eq!(first, dir.join("report.pdf"));
        std::fs::write(&first, b"kept").unwrap();
        let second = destination(Some(&dir), Path::new("report.pdf"), &|_| false).unwrap();
        assert_eq!(second, dir.join("report (2).pdf"));
        std::fs::write(&second, b"kept").unwrap();
        assert_eq!(destination(Some(&dir), Path::new("report.pdf"), &|_| false).unwrap(), dir.join("report (3).pdf"));
        assert_eq!(destination(Some(&dir), Path::new(".hidden"), &|_| false).unwrap(), dir.join("hidden"));
        assert_eq!(std::fs::read(&first).unwrap(), b"kept");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn with_no_downloads_folder_the_download_is_refused() {
        let missing = std::env::temp_dir().join(format!("krnl-downloads-missing-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&missing);
        assert!(destination(None, Path::new("a.pdf"), &|_| false).is_none());
        assert!(destination(Some(&missing), Path::new("a.pdf"), &|_| false).is_none());
        assert!(destination(Some(Path::new("relative")), Path::new("a.pdf"), &|_| false).is_none());
        let downloads = Downloads::new(ORIGIN);
        // The webview's own fallback is the working directory: it is replaced, not used.
        let mut proposed = std::env::current_dir().unwrap().join("a.pdf");
        let before = proposed.clone();
        assert!(!downloads.on_event(None, DownloadEvent::Requested { url: url(FILE), destination: &mut proposed }));
        assert!(
            !downloads.on_event(Some(missing), DownloadEvent::Requested { url: url(FILE), destination: &mut proposed })
        );
        assert_eq!(proposed, before);
        assert!(downloads.saving.lock().unwrap().is_empty());
    }

    #[test]
    fn a_download_from_outside_the_core_is_refused() {
        let dir = folder("outside");
        let downloads = Downloads::new(ORIGIN);
        let mut proposed = PathBuf::from("a.pdf");
        for other in [
            "https://example.test/api/storage/abc?storageId=k1&token=t.s",
            "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&__path=health",
        ] {
            let event = DownloadEvent::Requested { url: url(other), destination: &mut proposed };
            assert!(!downloads.on_event(Some(dir.clone()), event));
        }
        assert!(downloads.saving.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn two_downloads_of_one_link_do_not_mix() {
        let dir = folder("twice");
        let downloads = Downloads::new(ORIGIN);
        let (mut first, mut second) = (PathBuf::from("report.pdf"), PathBuf::from("report.pdf"));
        assert!(
            downloads.on_event(Some(dir.clone()), DownloadEvent::Requested { url: url(FILE), destination: &mut first })
        );
        assert_eq!(first, dir.join("report.pdf"));
        // The second click while the first is saving is refused, so the first keeps its own record.
        assert!(!downloads
            .on_event(Some(dir.clone()), DownloadEvent::Requested { url: url(FILE), destination: &mut second }));
        assert_eq!(second, PathBuf::from("report.pdf"));
        assert_eq!(downloads.saving.lock().unwrap().get(FILE).map(|(p, _)| p.clone()), Some(dir.join("report.pdf")));
        // The first ends (failed, so nothing is shown); the link is free again for a new download.
        assert!(downloads.on_event(None, DownloadEvent::Finished { url: url(FILE), path: None, success: false }));
        assert!(downloads.saving.lock().unwrap().is_empty());
        assert!(downloads
            .on_event(Some(dir.clone()), DownloadEvent::Requested { url: url(FILE), destination: &mut second }));
        assert_eq!(second, dir.join("report.pdf"));
        // A different link to the same file saves alongside.
        let other = "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=u.v";
        let mut third = PathBuf::from("report.pdf");
        assert!(downloads
            .on_event(Some(dir.clone()), DownloadEvent::Requested { url: url(other), destination: &mut third }));
        assert_eq!(third, dir.join("report (2).pdf"));
        assert_eq!(downloads.saving.lock().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
