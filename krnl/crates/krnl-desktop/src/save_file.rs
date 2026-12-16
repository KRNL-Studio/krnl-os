//! "Open file" on an attachment in the desktop app (hub/src/lib/openFile.ts). The webview makes no new windows,
//! so the page asks this command to save the file instead: the native side reads the core's own signed file
//! link, writes it into the Downloads folder, shows it in the file manager, and answers with the name it saved
//! under or the reason it refused. The webview's own download machinery is not used, so there are no download
//! events to match up, and the window never leaves the core.
//!
//! - Only the exact shape of a signed file link is read (`is_core_file`), with redirects off, so the request
//!   reaches nothing but `storage::serve_file`.
//! - The bytes go to a staging file of our own in Downloads, made with `create_new`. They are then published
//!   under the safe name with a hard link, which never replaces a file: on a name already taken, by any
//!   process and in whatever case the volume folds, the link fails and the next ` (n)` is tried. A volume
//!   without hard links gets a `create_new` copy instead, which never replaces a file either. The staging file
//!   always goes.
//! - Files saved to Downloads carry the system's mark for a file that came from elsewhere
//!   (`mark_from_elsewhere`), as a browser's downloads do.
//! - Nothing is opened or run: the file manager only shows the file.
//! - The Downloads folder is first read when the person saves a file, never at start (`LeftBehind`). On a Mac,
//!   reading it makes the system ask whether KRNL OS may, and that question belongs with a save.
//!
//! A file the page makes itself (a board's PNG, an export) is saved the same way, from its bytes
//! (page_file.rs).

use std::hash::{BuildHasher, Hasher};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, State, Url};
use tokio::io::AsyncWriteExt;

const STORAGE: &str = "/api/storage/";
/// The longest file name saved, in bytes, with room under the 255 of ext4 and APFS.
const NAME_BYTES: usize = 240;
/// The longest ` (n)` added to a name taken.
const MAX_COPIES: u32 = 9999;
const SUFFIX_BYTES: usize = " (9999)".len();
/// An extension longer than this is not one: the name is cut as a whole.
const EXTENSION_BYTES: usize = 20;

pub const NOT_A_CORE_FILE: &str = "The app can only save files kept on this computer.";
pub const NO_DOWNLOADS: &str =
    "There is no Downloads folder to save the file in. Make one in your home folder, then try again.";
pub const NO_ACCESS: &str = "This file is unavailable, or its link expired. Open it again.";
pub const NOT_READ: &str = "The file could not be read. Try again.";
pub const NOT_WRITTEN: &str = "Writing to your Downloads folder failed. Try again.";
pub const NO_SPACE: &str = "There is not enough space in your Downloads folder. Free some space, then try again.";
/// Each system's own place to let the app in.
#[cfg(target_os = "macos")]
pub const NOT_ALLOWED: &str = "KRNL OS is not allowed to save in your Downloads folder. Allow it in System Settings, Privacy and Security, Files and Folders, then try again.";
#[cfg(target_os = "windows")]
pub const NOT_ALLOWED: &str = "KRNL OS is not allowed to save in your Downloads folder. Allow it through Controlled folder access in Windows Security, then try again.";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub const NOT_ALLOWED: &str =
    "KRNL OS is not allowed to save in your Downloads folder. Make sure your account can write to it, then try again.";
/// A disk that holds no file this big, such as a FAT32 drive's 4 GB, whatever space it has.
pub const TOO_BIG_FOR_DISK: &str =
    "This file is too big for the disk your Downloads folder is on. Move your Downloads folder to another disk, then try again.";

/// What to tell the person when writing in the Downloads folder failed with `error`.
pub fn write_error(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => NO_SPACE,
        io::ErrorKind::FileTooLarge => TOO_BIG_FOR_DISK,
        io::ErrorKind::PermissionDenied | io::ErrorKind::ReadOnlyFilesystem => NOT_ALLOWED,
        _ => NOT_WRITTEN,
    }
}

/// The Downloads folder: the system's own setting, or on Linux `~/Downloads` when the desktop session never
/// wrote `user-dirs.dirs` (a bare window manager). None when there is no such folder.
pub fn downloads_folder(system: Option<PathBuf>, home: Option<PathBuf>) -> Option<PathBuf> {
    let usable = |d: &PathBuf| d.is_absolute() && d.is_dir();
    system.filter(usable).or_else(|| {
        if cfg!(target_os = "linux") {
            home.map(|h| h.join("Downloads")).filter(usable)
        } else {
            None
        }
    })
}

/// This computer's Downloads folder, as the app finds it.
pub fn downloads<R: tauri::Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    downloads_folder(app.path().download_dir().ok(), app.path().home_dir().ok())
}

/// Whether `url` is a signed file link of this core: the core's own origin, no user info or fragment, one path
/// segment under `/api/storage/`, and a query of exactly one `storageId` and one `token`, so no `__path`
/// routing override (krnl-api lib.rs `EffectivePath`).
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

/// The file name a `Content-Disposition` gives: `filename*` (UTF-8, percent-encoded) first, then `filename`.
pub fn disposition_name(header: &str) -> Option<String> {
    let parts: Vec<&str> = header.split(';').map(str::trim).collect();
    let value = |key: &str| {
        parts.iter().find_map(|p| {
            let (k, v) = p.split_once('=')?;
            k.trim().eq_ignore_ascii_case(key).then(|| v.trim())
        })
    };
    if let Some(v) = value("filename*") {
        let encoded = v.get(..7).filter(|p| p.eq_ignore_ascii_case("utf-8''")).map(|_| &v[7..]);
        if let Some(name) = encoded.and_then(percent_decode) {
            return Some(name);
        }
    }
    value("filename").map(|v| v.trim_matches('"').replace("\\\"", "\"").replace("\\\\", "\\"))
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// At most `max` bytes of `text`, cut on a character boundary.
fn cut(text: &str, max: usize) -> &str {
    let mut end = max.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn trim_ends(text: &str) -> &str {
    text.trim_matches(|c: char| c == '.' || c.is_whitespace())
}

/// Windows' device names, which are no file whatever extension follows.
fn reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") {
        return true;
    }
    let digit = |rest: &str| {
        let mut chars = rest.chars();
        matches!((chars.next(), chars.next()), (Some('0'..='9' | '¹' | '²' | '³'), None))
    };
    stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(digit)
}

/// A character that changes how a name reads without showing itself: the direction marks and overrides, which
/// can make `report\u{202E}fdp.exe` show as `reportexe.pdf`, the line and paragraph separators, and every other
/// character Unicode says to draw as nothing (Default_Ignorable_Code_Point), which can make two names look alike.
/// The joiners U+200C and U+200D and the variation selectors (Mongolian's too) stay: some scripts and emoji need
/// them, and they move nothing.
fn invisible(c: char) -> bool {
    matches!(c,
        '\u{00AD}' // soft hyphen
        | '\u{034F}' // combining grapheme joiner
        | '\u{061C}' // Arabic letter mark
        | '\u{115F}' | '\u{1160}' | '\u{3164}' | '\u{FFA0}' // Hangul fillers, drawn as blanks
        | '\u{17B4}' | '\u{17B5}' // Khmer inherent vowels
        | '\u{180E}' // Mongolian vowel separator
        | '\u{200B}' // zero width space
        | '\u{200E}' | '\u{200F}' // left-to-right and right-to-left marks
        | '\u{2028}' | '\u{2029}' // line and paragraph separators
        | '\u{202A}'..='\u{202E}' // embeddings and overrides
        | '\u{2060}'..='\u{206F}' // word joiner, invisible operators, isolates, deprecated format characters
        | '\u{FEFF}' // zero width no-break space
        | '\u{FFF0}'..='\u{FFFB}' // unassigned specials and interlinear annotation
        | '\u{1BCA0}'..='\u{1BCA3}' // shorthand format controls
        | '\u{1D173}'..='\u{1D17A}' // musical format controls
        | '\u{E0000}'..='\u{E00FF}' // tags
        | '\u{E01F0}'..='\u{E0FFF}' // unassigned, to be drawn as nothing
    )
}

/// A file name that stays inside its folder on every system: no separators or characters Windows refuses, no
/// control characters, no invisible or direction characters (`invisible`), no leading dot (a hidden file) or
/// trailing dot or space, not `.` or `..`, not a device name, and short enough in bytes for a ` (n)` to fit. A
/// long name keeps its extension.
pub fn safe_name(name: &str) -> String {
    let cleaned: String =
        name.chars()
            .filter(|&c| !invisible(c))
            .map(|c| {
                if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                    '_'
                } else {
                    c
                }
            })
            .collect();
    let whole = trim_ends(&cleaned);
    // One byte kept for the `_` a device name gets.
    let budget = NAME_BYTES - SUFFIX_BYTES - 1;
    let (stem, ext) = match whole.rfind('.') {
        Some(dot) if dot > 0 && whole.len() - dot - 1 <= EXTENSION_BYTES => (&whole[..dot], &whole[dot..]),
        _ => (whole, ""),
    };
    let stem = trim_ends(cut(stem, budget.saturating_sub(ext.len())));
    let mut out = if stem.is_empty() { "download".to_owned() } else { stem.to_owned() };
    out.push_str(ext);
    if reserved(&out) {
        out.insert(0, '_');
    }
    out
}

/// `name` for its `n`th copy: `report.pdf`, `report (2).pdf`, `report (3).pdf`.
pub fn with_suffix(name: &str, n: u32) -> String {
    if n <= 1 {
        return name.to_owned();
    }
    match name.rfind('.') {
        Some(dot) if dot > 0 => format!("{} ({n}){}", &name[..dot], &name[dot..]),
        _ => format!("{name} ({n})"),
    }
}

/// Publish the finished `staging` file in `folder` under `name`, or its next free ` (n)`, never replacing a
/// file. The staging file is removed once published. The file carries the mark of one from elsewhere
/// (`mark_from_elsewhere`) before it shows under its name: a hard link shares the staging file's, and a copy is
/// marked before its bytes go in.
pub fn publish(staging: &Path, folder: &Path, name: &str) -> io::Result<PathBuf> {
    mark_quietly(staging);
    for n in 1..=MAX_COPIES {
        let target = folder.join(with_suffix(name, n));
        let placed = match std::fs::hard_link(staging, &target) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            // A volume without hard links (FAT, some network shares): a copy into a new file.
            Err(_) => copy_new(staging, &target),
            ok => ok,
        };
        match placed {
            Ok(()) => {
                let _ = std::fs::remove_file(staging);
                return Ok(target);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(io::ErrorKind::AlreadyExists, "every name for this file is taken"))
}

fn copy_new(from: &Path, to: &Path) -> io::Result<()> {
    let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(to)?;
    mark_quietly(to);
    let copied =
        std::fs::File::open(from).and_then(|mut input| io::copy(&mut input, &mut out)).and_then(|_| out.sync_all());
    if copied.is_err() {
        drop(out);
        let _ = std::fs::remove_file(to);
    }
    copied
}

/// The value of a Mac's quarantine mark at `at`: flags, the time in hex seconds, and the app that saved it. The
/// flags are those a browser's download carries, so the system asks before such a file is run.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn quarantine_value(at: SystemTime) -> String {
    let seconds = at.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or_default();
    format!("0081;{seconds:08x};KRNL OS;")
}

/// Mark `file` as one that came from elsewhere, as a browser marks what it downloads, so the system treats it
/// with the same care: on a Mac the `com.apple.quarantine` attribute, which Gatekeeper reads before a program
/// or app in it runs; on Windows the `Zone.Identifier` stream with the internet zone (3), which SmartScreen
/// and Office read. A volume that keeps neither (FAT, some network shares) refuses, and the file is saved
/// without it.
#[cfg(target_os = "macos")]
pub fn mark_from_elsewhere(file: &Path) -> io::Result<()> {
    use std::os::raw::{c_char, c_int, c_void};
    use std::os::unix::ffi::OsStrExt;
    extern "C" {
        fn setxattr(
            path: *const c_char,
            name: *const c_char,
            value: *const c_void,
            size: usize,
            position: u32,
            options: c_int,
        ) -> c_int;
    }
    const XATTR_NOFOLLOW: c_int = 0x0001;
    let path = std::ffi::CString::new(file.as_os_str().as_bytes()).map_err(|_| io::ErrorKind::InvalidInput)?;
    let value = quarantine_value(SystemTime::now());
    // SAFETY: both strings are NUL-terminated and outlive the call, and `value` is `size` bytes long. setxattr(2)
    // only reads them, and never follows a link at `path`.
    let done = unsafe {
        setxattr(path.as_ptr(), c"com.apple.quarantine".as_ptr(), value.as_ptr().cast(), value.len(), 0, XATTR_NOFOLLOW)
    };
    if done == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(target_os = "windows")]
pub fn mark_from_elsewhere(file: &Path) -> io::Result<()> {
    let mut stream = file.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    std::fs::write(stream, "[ZoneTransfer]\r\nZoneId=3\r\n")
}

/// Linux has no such mark that desktops agree on.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn mark_from_elsewhere(_file: &Path) -> io::Result<()> {
    Ok(())
}

fn mark_quietly(file: &Path) {
    if let Err(error) = mark_from_elsewhere(file) {
        tracing::debug!(%error, "could not mark a saved file as one from elsewhere");
    }
}

/// A staging file in the Downloads folder, hidden by its leading dot on a Mac and Linux, removed when this goes
/// whatever happened. Windows shows it: its hidden attribute would go with the file's hard link when it is
/// published.
pub struct Staging(pub PathBuf);

impl Staging {
    /// A new staging file in `folder`, made with `create_new` under a name nothing else holds.
    pub fn create(folder: &Path) -> io::Result<(Self, std::fs::File)> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        loop {
            let mut random = std::collections::hash_map::RandomState::new().build_hasher();
            random.write_u64(NEXT.fetch_add(1, Ordering::Relaxed));
            random.write_u32(std::process::id());
            let path = folder.join(format!(".krnl-{:016x}.download", random.finish()));
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(file) => return Ok((Staging(path), file)),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e),
            }
        }
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// How long a staging file goes untouched before a later launch's first save takes it for one left behind.
/// Another copy of the app (another profile) may be saving into the same folder, so only an old one goes.
pub const STALE: Duration = Duration::from_secs(24 * 60 * 60);

/// A name `Staging::create` makes, and nothing else: `.krnl-`, 16 hex digits, `.download`.
pub fn is_staging(name: &str) -> bool {
    name.strip_prefix(".krnl-")
        .and_then(|rest| rest.strip_suffix(".download"))
        .is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// Remove the staging files a crash or a forced quit left in `folder`: ours by name, untouched for `STALE`
/// by `now`. A save the page makes can be 4 GB (page_file.rs), so one left behind matters. Answers whether
/// the folder could be read.
pub fn sweep_staging(folder: &Path, now: std::time::SystemTime) -> bool {
    let Ok(entries) = std::fs::read_dir(folder) else { return false };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_str().is_some_and(is_staging) {
            continue;
        }
        // Never through a link, and only a plain file.
        let Ok(meta) = entry.path().symlink_metadata() else { continue };
        let stale = meta.modified().ok().and_then(|at| now.duration_since(at).ok()).is_some_and(|age| age >= STALE);
        if meta.is_file() && stale {
            match std::fs::remove_file(entry.path()) {
                Ok(()) => tracing::info!("removed a staging file left in the Downloads folder"),
                Err(error) => tracing::debug!(%error, "could not remove an old staging file"),
            }
        }
    }
    true
}

/// Looks for the staging files a crash or a forced quit left in the Downloads folder, once a launch, when the
/// first file is saved: never at start, because reading the folder can make the system ask the person whether
/// KRNL OS may, and that question belongs with a save they asked for.
#[derive(Default)]
pub struct LeftBehind {
    swept: AtomicBool,
}

impl LeftBehind {
    /// Sweep `folder` (`sweep_staging`) if no save of this launch has yet. Answers whether this one tried. A
    /// folder that could not be read (the person had not yet allowed it) is tried again at the next save.
    pub fn sweep(&self, folder: &Path, now: SystemTime) -> bool {
        if self.swept.swap(true, Ordering::AcqRel) {
            return false;
        }
        if !sweep_staging(folder, now) {
            self.swept.store(false, Ordering::Release);
        }
        true
    }

    /// Whether a save of this launch has swept the folder.
    #[cfg(test)]
    pub fn swept(&self) -> bool {
        self.swept.load(Ordering::Acquire)
    }
}

/// Save the file `link` names into `downloads`, and say where, or why not in words for the person. The first save
/// of a launch sweeps the folder (`LeftBehind`).
pub async fn save(
    origin: &str,
    http: &reqwest::Client,
    left: &Arc<LeftBehind>,
    downloads: Option<PathBuf>,
    link: &str,
) -> Result<PathBuf, String> {
    let url = Url::parse(link).ok().filter(|url| is_core_file(origin, url)).ok_or(NOT_A_CORE_FILE)?;
    let folder = downloads.filter(|d| d.is_absolute() && d.is_dir()).ok_or(NO_DOWNLOADS)?;
    let (sweeper, swept) = (left.clone(), folder.clone());
    let _ = tokio::task::spawn_blocking(move || sweeper.sweep(&swept, SystemTime::now())).await;
    let mut answer = http.get(url).send().await.map_err(|_| NOT_READ)?;
    let status = answer.status();
    if status != reqwest::StatusCode::OK {
        tracing::info!(%status, "the core did not give the file");
        let refused = matches!(status.as_u16(), 403 | 404 | 410);
        return Err(if refused { NO_ACCESS } else { NOT_READ }.to_owned());
    }
    let header = answer.headers().get(reqwest::header::CONTENT_DISPOSITION).and_then(|v| v.to_str().ok());
    let name = safe_name(&header.and_then(disposition_name).unwrap_or_default());
    let (staging, file) = Staging::create(&folder).map_err(|e| write_error(&e))?;
    let mut file = tokio::fs::File::from_std(file);
    let mut received: u64 = 0;
    while let Some(chunk) = answer.chunk().await.map_err(|_| NOT_READ)? {
        file.write_all(&chunk).await.map_err(|e| write_error(&e))?;
        received += chunk.len() as u64;
    }
    // Tokio's write_all can return before its last OS write finishes, and sync_all keeps that write's
    // error for a later call. Flush first so a failed final write refuses the save, then check the size
    // on disk, so a short file is never published as saved.
    file.flush().await.map_err(|e| write_error(&e))?;
    file.sync_all().await.map_err(|e| write_error(&e))?;
    let on_disk = file.metadata().await.map_err(|_| NOT_WRITTEN)?.len();
    if on_disk != received {
        tracing::warn!(on_disk, received, "a saved file is shorter than what the core sent");
        return Err(NOT_WRITTEN.to_owned());
    }
    drop(file);
    let from = staging.0.clone();
    let published = tokio::task::spawn_blocking(move || publish(&from, &folder, &name)).await;
    drop(staging);
    published.map_err(|_| NOT_WRITTEN)?.map_err(|error| {
        tracing::warn!(%error, "could not publish a saved file");
        write_error(&error).to_owned()
    })
}

/// The command's state: the core's origin, a client that never follows a redirect or uses a proxy, and the sweep
/// it shares with the page's saves (page_file.rs).
pub struct FileSaver {
    origin: String,
    pub(crate) http: reqwest::Client,
    pub(crate) left: Arc<LeftBehind>,
}

impl FileSaver {
    pub fn new(origin: &str, left: Arc<LeftBehind>) -> Self {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let http = reqwest::Client::builder()
            .user_agent(concat!("krnl-desktop/", env!("CARGO_PKG_VERSION")))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("the HTTP client builds with fixed settings");
        FileSaver { origin: origin.to_owned(), http, left }
    }
}

/// Save a core file to Downloads and show it. Answers the name it was saved under.
#[tauri::command]
pub async fn save_core_file(app: AppHandle, saver: State<'_, FileSaver>, link: String) -> Result<String, String> {
    let file = save(&saver.origin, &saver.http, &saver.left, downloads(&app), &link).await?;
    reveal(&file);
    Ok(file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

fn capability(origin: &str) -> CapabilityBuilder {
    CapabilityBuilder::new("save-file")
        .local(false)
        .remote(format!("{origin}/*"))
        .window("main-*")
        .permission("allow-save-core-file")
}

/// Keep the saver, and grant its command to the main windows on this launch's loopback origin only. Nothing here
/// reads the Downloads folder: the first save does (`LeftBehind`).
pub fn install(app: &AppHandle, origin: &str, left: Arc<LeftBehind>) -> tauri::Result<()> {
    app.manage(FileSaver::new(origin, left));
    app.add_capability(capability(origin))
}

/// Show a saved file in the file manager, selected. Only shows it: the file is never opened.
pub fn reveal(file: &Path) {
    let file = file.to_owned();
    std::thread::spawn(move || {
        #[cfg(target_os = "macos")]
        let command = std::process::Command::new("/usr/bin/open").arg("-R").arg(&file).status();
        #[cfg(target_os = "linux")]
        let command = match file.parent() {
            Some(folder) => std::process::Command::new("xdg-open").arg(folder).status(),
            None => Err(io::ErrorKind::NotFound.into()),
        };
        #[cfg(target_os = "windows")]
        let command = std::process::Command::new("explorer.exe").arg("/select,").arg(&file).status();
        #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
        let command: io::Result<std::process::ExitStatus> = Err(io::ErrorKind::Unsupported.into());
        if let Err(error) = command {
            tracing::warn!(%error, "could not show the saved file");
        }
    });
}

#[cfg(test)]
pub(crate) mod tests;
