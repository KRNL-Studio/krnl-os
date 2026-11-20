//! When the app can't start: the person is told what happened and what to do in one dialog, the
//! details go to a log file, and the app ends with exit code 1. An error returned from Tauri's setup
//! hook would instead panic, and the app would vanish with a crash report and no word why.
//!
//! The dialog is the dialog plugin's non-blocking one, shown from the setup hook, which then returns
//! so the event loop goes on and can draw it: on Linux the GTK dialog is drawn by that loop, so
//! waiting for it inside the hook would wait forever. On macOS it is a system alert drawn on a thread
//! of its own, on Windows a task dialog on a thread of its own. Answering it asks the event loop to
//! exit, which ends the process with that code.
//!
//! A launch by a test or a script has nobody to answer a dialog, so it gets none (`shows_dialog`): the
//! failure goes to stderr and the app ends at once, still with code 1 and the log entry.

use std::io::Write;
use std::path::{Path, PathBuf};

use krnl_store::rusqlite::ErrorCode;
use krnl_store::{ALREADY_OPEN, WRITTEN_BY_NEWER};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tracing_subscriber::fmt::format::Writer;
use tracing_subscriber::fmt::time::{FormatTime, SystemTime};

/// The step of start-up that failed, which says more about what went wrong than the error's words.
#[derive(Debug)]
pub enum Step {
    /// Taking the lock on the database at this path.
    Lock(PathBuf),
    /// Getting the key of the database at this path.
    Key(PathBuf),
    /// Opening the database at this path with its key.
    Open(PathBuf),
    /// Anything else before the first window.
    Other,
}

#[derive(Debug)]
pub struct Failure {
    pub step: Step,
    pub error: anyhow::Error,
}

impl From<anyhow::Error> for Failure {
    fn from(error: anyhow::Error) -> Self {
        Failure { step: Step::Other, error }
    }
}

pub trait At<T> {
    /// Names the step an error comes from.
    fn at(self, step: Step) -> Result<T, Failure>;
}

impl<T> At<T> for anyhow::Result<T> {
    fn at(self, step: Step) -> Result<T, Failure> {
        self.map_err(|error| Failure { step, error })
    }
}

/// krnl-keys' words when the database holds data but its key is nowhere krnl-keys looks: not in the key
/// store (`Secret::missing`), or on Linux not in the systemd credential, with the key store out of
/// reach (`Secret::out_of_reach`). krnl-keys' errors carry no type of their own. main.rs's tests make
/// the Linux one for real.
const KEY_NOT_KEPT: &str = "the database already exists, but its key is not in the";
const KEY_OUT_OF_REACH: &str = "the database already exists, its key is not in the";

#[derive(Debug, PartialEq, Eq)]
pub struct Notice {
    pub title: String,
    pub message: String,
}

/// What people call the system's store of passwords and keys on `os` (`std::env::consts::OS`), where
/// krnl-keys keeps the database key.
fn key_store(os: &str) -> &'static str {
    match os {
        "macos" => "keychain",
        "windows" => "Credential Manager",
        _ => "keyring",
    }
}

/// What the dialog says about `failure`, and where the details are when they reached the log.
pub fn notice(failure: &Failure, log: Option<&Path>) -> Notice {
    let error = &failure.error;
    let says = |words: &str| error.chain().any(|e| e.to_string().contains(words));
    let store = key_store(std::env::consts::OS);
    let (title, message) = match &failure.step {
        Step::Open(db) if says(WRITTEN_BY_NEWER) => (
            "This database needs a newer version of KRNL OS",
            format!(
                "Your database was last opened by a newer version of KRNL OS, so this version can't open it \
                 safely.\n\n\
                 Install the latest version of KRNL OS, then open it again.\n\n\
                 To use this version instead, first move the database to another folder, and KRNL OS will start \
                 with an empty one. The database is {}. Move every file next to it whose name starts with \"{}\" \
                 along with it.",
                db.display(),
                db.file_name().unwrap_or_default().to_string_lossy()
            ),
        ),
        Step::Lock(_) if says(ALREADY_OPEN) => (
            "KRNL OS is already open",
            "Another copy of KRNL OS is using your database, so this one can't open it as well. Switch to the \
             KRNL OS window that is already open. If you can't find one, restart your computer and open KRNL OS \
             again."
                .to_owned(),
        ),
        Step::Lock(db) | Step::Open(db) if not_allowed(error) => (
            "KRNL OS can't open your database file",
            format!(
                "KRNL OS isn't allowed to read or change your database at {}. Check that the file and the folder \
                 it is in belong to your account, then open KRNL OS again.",
                db.display()
            ),
        ),
        // The key store goes unnamed: on Linux the key may be a systemd credential beside the database.
        Step::Open(db) if sqlite_says(error, ErrorCode::NotADatabase) => (
            "The key on this computer doesn't open your database",
            format!(
                "Your database is encrypted, and the key KRNL OS keeps for it on this computer doesn't open it. \
                 This happens when the database was copied from another computer, or when the file is damaged. \
                 Nothing in it has been changed. The database is {}.",
                db.display()
            ),
        ),
        Step::Key(db) if says(KEY_OUT_OF_REACH) => (
            "KRNL OS can't find the key for your database",
            format!(
                "Your database is encrypted, and KRNL OS can't find its key. The key isn't saved next to the \
                 database, and this computer's {store}, where it may be kept, isn't running. Start the {store}, \
                 or sign in to your desktop so it starts, then open KRNL OS again. If the database was copied or \
                 restored from another computer, its key stayed on that computer, and opening KRNL OS again won't \
                 help. Nothing in the database has been changed. The database is {}.",
                db.display()
            ),
        ),
        Step::Key(db) if says(KEY_NOT_KEPT) => (
            "The key for your database isn't on this computer",
            format!(
                "Your database is encrypted, and the key that opens it isn't in this computer's {store}. This \
                 usually means the database was copied or restored from another computer, and its key stayed \
                 there. Opening KRNL OS again won't help. Nothing in the database has been changed. The database \
                 is {}.",
                db.display()
            ),
        ),
        Step::Key(_) => (
            "KRNL OS couldn't get your database key",
            format!(
                "Your database is encrypted with a key that KRNL OS keeps in this computer's {store}, and the \
                 {store} didn't hand it over. If you were asked whether KRNL OS may use the {store}, open KRNL OS \
                 again and allow it. If the {store} is locked, unlock it first."
            ),
        ),
        _ => {
            let mut message = format!(
                "Something went wrong while KRNL OS was starting:\n\n{error:#}\n\nOpen KRNL OS again to try once more."
            );
            if let Some(log) = log {
                message += &format!("\n\n{}", logged_in(log));
            }
            return Notice { title: "KRNL OS couldn't start".into(), message };
        }
    };
    let details = match log {
        Some(log) => logged_in(log),
        None => format!("What went wrong: {error:#}"),
    };
    Notice { title: title.into(), message: format!("{message}\n\n{details}") }
}

fn logged_in(log: &Path) -> String {
    format!("The details are in {}.", log.display())
}

/// Whether the error is the system refusing access to a file (its permissions, a read-only disk).
fn not_allowed(error: &anyhow::Error) -> bool {
    use std::io::ErrorKind;
    error.chain().any(|e| {
        e.downcast_ref::<std::io::Error>()
            .is_some_and(|e| matches!(e.kind(), ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem))
    }) || [ErrorCode::CannotOpen, ErrorCode::PermissionDenied, ErrorCode::ReadOnly]
        .into_iter()
        .any(|code| sqlite_says(error, code))
}

fn sqlite_says(error: &anyhow::Error, code: ErrorCode) -> bool {
    error
        .chain()
        .any(|e| e.downcast_ref::<krnl_store::rusqlite::Error>().and_then(|e| e.sqlite_error_code()) == Some(code))
}

/// The log's entry for `failure`: the time, the version, and every cause.
fn log_entry(failure: &Failure, version: &str) -> String {
    let mut time = String::new();
    // A clock that can't be written is no reason to lose the rest of the entry.
    SystemTime.format_time(&mut Writer::new(&mut time)).ok();
    format!("{time} KRNL OS {version} could not start ({:?})\n{:?}\n\n", failure.step, failure.error)
}

/// Adds `entry` to `startup.log` in `folder`, making the folder if need be. The log's path, or `None`
/// when it can't be written: start-up failing must still be told, whatever the disk does.
fn write_log(folder: &Path, entry: &str) -> Option<PathBuf> {
    let file = folder.join("startup.log");
    let written = std::fs::create_dir_all(folder).and_then(|()| {
        let mut log = std::fs::OpenOptions::new().create(true).append(true).open(&file)?;
        log.write_all(entry.as_bytes())
    });
    match written {
        Ok(()) => Some(file),
        Err(e) => {
            tracing::warn!("could not write {}: {e}", file.display());
            None
        }
    }
}

/// Whether a start-up failure is told in a dialog, given the launch's arguments and its
/// `KRNL_NO_DIALOG`. Not for a smoke launch (`--smoke`), nor with `KRNL_NO_DIALOG=1`, which
/// krnl/tools/smoke.mjs and startup.mjs set for their launches that have no argument to tell them by.
fn shows_dialog(args: &[String], no_dialog: Option<&str>) -> bool {
    no_dialog != Some("1") && !args.iter().any(|a| a == "--smoke")
}

/// Logs `failure` and writes it to stderr, then tells the person in a dialog and ends the app with
/// exit code 1 once they have answered it, or, with no one to answer (`shows_dialog`), ends it at once.
/// Returns either way: the event loop runs on to show the dialog, or to exit.
pub fn fail(handle: &AppHandle, failure: Failure) {
    let entry = log_entry(&failure, &handle.package_info().version.to_string());
    let log = handle.path().app_log_dir().ok().and_then(|folder| write_log(&folder, &entry));
    let notice = notice(&failure, log.as_deref());
    eprintln!("{}\n\n{}\n\n{:?}", notice.title, notice.message, failure.error);
    let args: Vec<String> = std::env::args().collect();
    if !shows_dialog(&args, std::env::var("KRNL_NO_DIALOG").ok().as_deref()) {
        handle.exit(1);
        return;
    }
    let exit = handle.clone();
    handle
        .dialog()
        .message(notice.message)
        .title(notice.title)
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok)
        .show(move |_| exit.exit(1));
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::anyhow;
    use krnl_store::rusqlite;

    fn folder(name: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("krnl-desktop-startup-{}-{name}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_keychain_failure_says_to_allow_or_unlock_it() {
        let failure = Failure {
            step: Step::Key(PathBuf::from("/data/krnl.db")),
            error: anyhow!("User canceled the operation.").context("reading the database key from the OS keychain"),
        };
        let n = notice(&failure, Some(Path::new("/logs/startup.log")));
        assert_eq!(n.title, "KRNL OS couldn't get your database key");
        let store = key_store(std::env::consts::OS);
        assert!(n.message.contains(&format!("may use the {store}, open KRNL OS again and allow it")), "{}", n.message);
        assert!(n.message.ends_with("The details are in /logs/startup.log."), "{}", n.message);
    }

    #[test]
    fn a_key_the_key_store_doesnt_have_is_told_as_not_on_this_computer() {
        // krnl-keys' words on a Mac and on Windows, where no test can empty the key store.
        let failure = Failure {
            step: Step::Key(PathBuf::from("/data/krnl.db")),
            error: anyhow!("the database already exists, but its key is not in the OS keychain"),
        };
        let n = notice(&failure, None);
        assert_eq!(n.title, "The key for your database isn't on this computer");
        let store = key_store(std::env::consts::OS);
        assert!(n.message.contains(&format!("isn't in this computer's {store}")), "{}", n.message);
        assert!(n.message.contains("Opening KRNL OS again won't help"), "{}", n.message);
        assert!(n.message.contains("Nothing in the database has been changed"), "{}", n.message);
        assert!(n.message.contains("The database is /data/krnl.db."), "{}", n.message);
    }

    #[test]
    fn the_key_store_goes_by_its_name_on_each_system() {
        assert_eq!(key_store("macos"), "keychain");
        assert_eq!(key_store("windows"), "Credential Manager");
        assert_eq!(key_store("linux"), "keyring");
    }

    #[test]
    fn anything_else_shows_what_went_wrong() {
        let failure = Failure::from(anyhow!("the UI is not built: run `npm run build:desktop` in hub/"));
        let n = notice(&failure, Some(Path::new("/logs/startup.log")));
        assert_eq!(n.title, "KRNL OS couldn't start");
        assert!(n.message.contains("the UI is not built"), "{}", n.message);
        assert!(n.message.ends_with("once more.\n\nThe details are in /logs/startup.log."), "{}", n.message);
    }

    #[test]
    fn without_a_log_the_dialog_keeps_the_details() {
        let failure =
            Failure { step: Step::Key(PathBuf::from("/data/krnl.db")), error: anyhow!("the keychain is locked") };
        let n = notice(&failure, None);
        assert!(n.message.ends_with("What went wrong: the keychain is locked"), "{}", n.message);
        let n = notice(&Failure::from(anyhow!("no app data folder")), None);
        assert!(n.message.contains("no app data folder") && !n.message.contains("log"), "{}", n.message);
    }

    #[test]
    fn a_newer_database_word_only_counts_when_opening() {
        let failure = Failure { step: Step::Other, error: anyhow!("{WRITTEN_BY_NEWER} (schema 4)") };
        assert_eq!(notice(&failure, None).title, "KRNL OS couldn't start");
    }

    #[test]
    fn the_wording_has_no_dashes_or_code_names() {
        let db = PathBuf::from("/data/krnl.db");
        let io = |kind| anyhow::Error::from(std::io::Error::from(kind));
        let sqlite = |code| anyhow::Error::from(rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), None));
        let failures = [
            Failure { step: Step::Open(db.clone()), error: anyhow!("{WRITTEN_BY_NEWER} (schema 4)") },
            Failure { step: Step::Lock(db.clone()), error: anyhow!("/data/krnl.db {ALREADY_OPEN}") },
            Failure { step: Step::Lock(db.clone()), error: io(std::io::ErrorKind::PermissionDenied) },
            Failure { step: Step::Open(db.clone()), error: sqlite(rusqlite::ffi::SQLITE_NOTADB) },
            Failure { step: Step::Key(db.clone()), error: anyhow!("locked") },
            Failure {
                step: Step::Key(db.clone()),
                error: anyhow!("the database already exists, but its key is not in the OS keychain"),
            },
            Failure {
                step: Step::Key(db.clone()),
                error: anyhow!("no session bus: none here").context(
                    "the database already exists, its key is not in the systemd credential, and the OS keychain \
                     can't be reached",
                ),
            },
            Failure::from(anyhow!("anything")),
        ];
        let mut titles = Vec::new();
        for failure in &failures {
            let n = notice(failure, Some(Path::new("/logs/startup.log")));
            for text in [&n.title, &n.message] {
                assert!(!text.contains(['\u{2014}', '\u{2013}']), "a dash in {text:?}");
                assert!(!text.contains("::") && !text.contains("Error"), "code words in {text:?}");
                // The key store may be locked; the database is encrypted, never locked.
                assert!(!text.contains("locked with") && !text.contains("unlock your"), "lock words in {text:?}");
                assert!(!text.contains("send"), "an errand in {text:?}");
            }
            assert!(!n.title.ends_with('.'), "{}", n.title);
            titles.push(n.title);
        }
        titles.sort();
        titles.dedup();
        assert_eq!(titles.len(), failures.len(), "two failures share a title: {titles:?}");
    }

    #[test]
    fn the_log_gains_an_entry_per_failure() {
        let dir = folder("log").join("logs");
        let failure = Failure {
            step: Step::Open(PathBuf::from("/data/krnl.db")),
            error: anyhow!("{WRITTEN_BY_NEWER} (schema 4)").context("opening /data/krnl.db"),
        };
        let entry = log_entry(&failure, "1.2.3");
        assert!(entry.contains("KRNL OS 1.2.3 could not start"), "{entry}");
        assert!(entry.contains("opening /data/krnl.db") && entry.contains("newer KRNL OS (schema 4)"), "{entry}");
        assert!(entry.starts_with(|c: char| c.is_ascii_digit()), "no time first: {entry}");
        let file = write_log(&dir, &entry).expect("the log is written, its folder made");
        write_log(&dir, "second\n").unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.starts_with(&entry) && text.ends_with("second\n"), "{text}");
    }

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|a| a.to_string()).collect()
    }

    #[test]
    fn a_launch_by_a_person_is_told_in_a_dialog() {
        assert!(shows_dialog(&args(&["krnl-desktop"]), None));
        assert!(shows_dialog(&args(&["krnl-desktop", "--db", "/data/krnl.db", "--windows", "2"]), None));
        // Only the switch's own value turns the dialog off.
        for value in ["0", "", "true", "yes"] {
            assert!(shows_dialog(&args(&["krnl-desktop"]), Some(value)), "KRNL_NO_DIALOG={value:?}");
        }
    }

    #[test]
    fn an_automated_launch_gets_no_dialog() {
        // smoke.mjs's smoke build, and a bad `--smoke` too: its refusal must end the launch at once.
        assert!(!shows_dialog(&args(&["krnl-desktop", "--db", "/tmp/krnl.db", "--smoke", "smoke-ab12"]), None));
        assert!(!shows_dialog(&args(&["krnl-desktop", "--smoke"]), None));
        // smoke.mjs --installed, and startup.mjs: release builds with no argument to tell them by.
        assert!(!shows_dialog(&args(&["krnl-desktop", "--db", "/tmp/krnl.db"]), Some("1")));
        assert!(!shows_dialog(&args(&["krnl-desktop", "--windows", "1"]), Some("1")));
    }

    #[test]
    fn a_log_that_cant_be_written_is_skipped() {
        let blocked = folder("blocked").join("a-file");
        std::fs::write(&blocked, "").unwrap();
        assert_eq!(write_log(&blocked, "entry"), None);
    }
}
