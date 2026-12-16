//! Files the page makes itself and saves with `<a download>`: a board as PNG or PDF, a workspace export, a
//! document export, a draft rescued from the editor. The webview only saves a download when the app answers
//! where to put it, and without an answer it dropped every one while the page said "Downloaded". Attachments
//! kept on the core take another way (save_file.rs).
//!
//! - Only a `blob:` link made by the core's own origin is saved, so only a file the app's own code put
//!   together. Any other download, from a link or a redirect, is refused.
//! - It goes into the Downloads folder under a safe name the folder does not hold yet, never replacing a file.

use std::path::{Path, PathBuf};

use tauri::Url;

use crate::save_file::{safe_name, with_suffix};

/// The most ` (n)` copies tried before a download is refused.
const MAX_COPIES: u32 = 9999;

/// The Downloads folder: the system's own setting, or on Linux `~/Downloads` when the desktop session never
/// wrote `user-dirs.dirs` (a bare window manager). None when there is no such folder.
pub fn folder(system: Option<PathBuf>, home: Option<PathBuf>) -> Option<PathBuf> {
    let usable = |d: &PathBuf| d.is_absolute() && d.is_dir();
    system.filter(usable).or_else(|| {
        if cfg!(target_os = "linux") {
            home.map(|h| h.join("Downloads")).filter(usable)
        } else {
            None
        }
    })
}

/// Whether `url` is a `blob:` link the core's own pages made.
pub fn is_core_blob(core: &str, url: &str) -> bool {
    let (Ok(core), Ok(url)) = (Url::parse(core), Url::parse(url)) else { return false };
    // The URL crate gives a blob link the origin of the page that made it.
    url.scheme() == "blob" && core.origin().is_tuple() && url.origin() == core.origin()
}

/// Where to save a download the webview suggests at `suggested`, or None to refuse it: only a core blob, into
/// `downloads`, under the suggested file name made safe and the first ` (n)` the folder does not hold.
pub fn destination(core: &str, url: &str, suggested: &Path, downloads: Option<&Path>) -> Option<PathBuf> {
    if !is_core_blob(core, url) {
        return None;
    }
    let folder = downloads?;
    let name = safe_name(&suggested.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    (1..=MAX_COPIES)
        .map(|n| folder.join(with_suffix(&name, n)))
        // A dangling link counts as taken: the webview would write through it.
        .find(|path| path.symlink_metadata().is_err())
}

#[cfg(test)]
mod tests {
    use super::*;

    const CORE: &str = "http://127.0.0.1:45817";

    /// A fresh, empty folder for one test, removed when it ends.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("krnl-downloads-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Scratch(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn only_a_blob_the_core_made_is_saved() {
        assert!(is_core_blob(CORE, "blob:http://127.0.0.1:45817/0b8e3a4c-6f2d-4c1a-9e57-2f7d0f1b9a11"));
        for url in [
            "blob:http://127.0.0.1:45818/0b8e3a4c-6f2d-4c1a-9e57-2f7d0f1b9a11",
            "blob:https://example.com/0b8e3a4c-6f2d-4c1a-9e57-2f7d0f1b9a11",
            "blob:null/0b8e3a4c-6f2d-4c1a-9e57-2f7d0f1b9a11",
            "http://127.0.0.1:45817/api/storage/abc?storageId=abc&token=t",
            "data:text/plain,hello",
            "https://example.com/board.png",
            "not a url",
        ] {
            assert!(!is_core_blob(CORE, url), "{url}");
        }
        assert!(!is_core_blob("not a url", "blob:http://127.0.0.1:45817/x"));
    }

    #[test]
    fn a_download_goes_into_downloads_under_a_free_safe_name() {
        let dir = Scratch::new("names");
        let blob = "blob:http://127.0.0.1:45817/0b8e3a4c";
        let to = |name: &str| destination(CORE, blob, Path::new(name), Some(dir.path()));
        assert_eq!(to("/somewhere/Retrospective.png"), Some(dir.path().join("Retrospective.png")));
        std::fs::write(dir.path().join("Retrospective.png"), b"one").unwrap();
        assert_eq!(to("Retrospective.png"), Some(dir.path().join("Retrospective (2).png")));
        assert_eq!(to("../../etc/passwd"), Some(dir.path().join("passwd")));
        assert_eq!(to("a:b?.pdf"), Some(dir.path().join("a_b_.pdf")));
        assert_eq!(to(""), Some(dir.path().join("download")));
        // The page's own name never replaces a file, nor a link the webview would follow.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path().join("missing"), dir.path().join("plan.pdf")).unwrap();
            assert_eq!(to("plan.pdf"), Some(dir.path().join("plan (2).pdf")));
        }
    }

    #[test]
    fn a_download_is_refused_from_elsewhere_or_with_no_downloads_folder() {
        let dir = Scratch::new("refused");
        let name = Path::new("board.png");
        assert_eq!(destination(CORE, "blob:http://127.0.0.1:1/x", name, Some(dir.path())), None);
        assert_eq!(destination(CORE, "https://example.com/board.png", name, Some(dir.path())), None);
        assert_eq!(destination(CORE, "blob:http://127.0.0.1:45817/x", name, None), None);
    }

    #[test]
    fn the_downloads_folder_is_the_system_setting_or_home_downloads_on_linux() {
        let dir = Scratch::new("folder");
        let system = dir.path().join("Fetched");
        std::fs::create_dir(&system).unwrap();
        assert_eq!(folder(Some(system.clone()), Some(dir.path().to_owned())), Some(system));
        // Without the setting, only Linux looks in the home folder, and only for a folder that is there.
        assert_eq!(folder(None, Some(dir.path().to_owned())), None);
        std::fs::create_dir(dir.path().join("Downloads")).unwrap();
        let home = folder(None, Some(dir.path().to_owned()));
        if cfg!(target_os = "linux") {
            assert_eq!(home, Some(dir.path().join("Downloads")));
        } else {
            assert_eq!(home, None);
        }
        assert_eq!(folder(Some(PathBuf::from("relative")), None), None);
        assert_eq!(folder(Some(dir.path().join("gone")), None), None);
    }
}
