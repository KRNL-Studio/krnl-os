//! When the app can't start: the person is told what happened and what to do in one dialog, the
//! details go to a log file, and the app ends with exit code 1. An error returned from Tauri's setup
//! hook would instead panic, and the app would vanish with a crash report and no word why.
//!
//! The bundled notice works without the core. If the webview cannot start, use the
//! platform dialog. Neither blocks the setup hook or the main event loop.
//!
//! A launch by a test or a script has nobody to answer a dialog, so it gets none (`shows_dialog`): the
//! failure goes to stderr and the app ends at once, still with code 1 and the log entry.
//!
//! A start can fail once windows are open. The failure closes them, and from then on the app ends
//! only through the dialog or its system's own Quit, and with code 1 either way (`on_event`).

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use krnl_store::rusqlite::ErrorCode;
use krnl_store::{ALREADY_OPEN, WRITTEN_BY_NEWER};
use tauri::{AppHandle, Manager, RunEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tracing_subscriber::fmt::format::Writer;
use tracing_subscriber::fmt::time::{FormatTime, SystemTime};

/// The step of start-up that failed, which says more about what went wrong than the error's words.
#[derive(Debug)]
pub enum Step {
    /// Finding where the database at this path really is: its folder, and where a link points.
    Find(PathBuf),
    /// Making the app's data folder, or reading or writing a file KRNL OS needs (the database's own,
    /// the port file beside it, a file to import), at this path.
    Files(PathBuf),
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

/// krnl-keys' words on Linux when the key's systemd credential beside the database can't be read
/// (`secret_from`), and when, with no keyring to reach, a new key could not be kept in one either.
const CREDENTIAL_UNREAD: &str = "reading the database key from the systemd credential";
const CREDENTIAL_UNMADE: &str = "so the key went to the systemd credential, which failed";

/// krnl-keys' words when the database file is empty but a log beside it holds pages
/// (`database_is_new`).
const LONE_LOG: &str = "is empty, but its ";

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
    notice_on(std::env::consts::OS, failure, log)
}

/// `notice` as it reads on `os` (`std::env::consts::OS`).
fn notice_on(os: &str, failure: &Failure, log: Option<&Path>) -> Notice {
    let error = &failure.error;
    let says = |words: &str| error.chain().any(|e| e.to_string().contains(words));
    let store = key_store(os);
    let (title, message) = match &failure.step {
        Step::Open(db) if says(WRITTEN_BY_NEWER) => (
            "This database needs a newer version of KRNL OS",
            format!(
                "Your database was last opened by a newer version of KRNL OS, so this version can't open it \
                 safely.\n\n\
                 Install the latest version of KRNL OS, then open it again.\n\n\
                 To use this version instead, first {}",
                set_aside(db)
            ),
        ),
        Step::Lock(_) if says(ALREADY_OPEN) => (
            "KRNL OS is already open",
            "Another copy of KRNL OS is using your database, so this one can't open it as well. Switch to the \
             KRNL OS window that is already open. If you can't find one, restart your computer and open KRNL OS \
             again."
                .to_owned(),
        ),
        Step::Find(db) if not_there(error) => (
            "The folder for your database isn't there",
            format!(
                "KRNL OS was asked to open a database in {}, and there is no such folder. Check the path, or make \
                 the folder, then open KRNL OS again. Nothing has been changed.",
                db.parent().unwrap_or(db).display()
            ),
        ),
        Step::Files(db) if says(LONE_LOG) => (
            "Your database is incomplete",
            format!(
                "Your database file is empty, but the file next to it that holds its latest changes is not. This \
                 happens when only some of the database's files were copied or restored. KRNL OS won't open it, \
                 so that those changes aren't lost, and nothing has been changed. Put back the database file from \
                 the same copy as the files next to it whose names start with \"{}\", then open KRNL OS again. The \
                 database is {}.",
                file_name(db),
                db.display()
            ),
        ),
        Step::Find(path) | Step::Files(path) | Step::Lock(path) | Step::Key(path) | Step::Open(path)
            if not_allowed(error) =>
        {
            (
                "KRNL OS isn't allowed to open a file it needs",
                format!(
                    "Your account isn't allowed to read or change {}, or the folder it is in, and KRNL OS needs to. \
                     Check that they belong to you and aren't on a read-only disk, then open KRNL OS again.",
                    path.display()
                ),
            )
        }
        // The key store goes unnamed: on Linux the key may be a systemd credential beside the database.
        Step::Open(db) if sqlite_says(error, ErrorCode::NotADatabase) => (
            "The key on this computer doesn't open your database",
            format!(
                "Your database is encrypted, and the key KRNL OS keeps for it on this computer doesn't open it. \
                 This happens when the database was copied from another computer, or when the file is damaged. \
                 KRNL OS can't open this copy here, and nothing in it has been changed.\n\n\
                 To start again, {}",
                set_aside(db)
            ),
        ),
        Step::Key(db) if says(KEY_OUT_OF_REACH) => (
            "KRNL OS can't find the key for your database",
            format!(
                "Your database is encrypted, and KRNL OS can't find its key. The key isn't saved next to the \
                 database, and this computer's {store}, where it may be kept, isn't running. Start the {store}, \
                 or sign in to your desktop so it starts, then open KRNL OS again. Nothing in the database has \
                 been changed.\n\n\
                 If the database was copied or restored from another computer, its key stayed there, and KRNL OS \
                 can't open this copy here. To start again, {}",
                set_aside(db)
            ),
        ),
        Step::Key(db) if says(KEY_NOT_KEPT) => (
            "The key for your database isn't on this computer",
            format!(
                "Your database is encrypted, and the key that opens it isn't in this computer's {store}. This \
                 usually means the database was copied or restored from another computer, and its key stayed \
                 there. KRNL OS can't open this copy here, and opening it again won't help. Nothing in the \
                 database has been changed.\n\n\
                 To start again, {}",
                set_aside(db)
            ),
        ),
        Step::Key(db) if says(CREDENTIAL_UNREAD) => (
            "KRNL OS can't read the key file next to your database",
            format!(
                "Your database is encrypted, and its key is kept in a file next to it that this computer couldn't \
                 read. That file opens only on the computer and for the account that made it, and only with \
                 systemd 256 or newer. If the database was copied or restored from another computer or account, \
                 KRNL OS can't open this copy here. Nothing in the database has been changed.\n\n\
                 To start again, {}",
                set_aside(db)
            ),
        ),
        Step::Key(_) if says(CREDENTIAL_UNMADE) => (
            "KRNL OS has nowhere to keep your database key",
            format!(
                "KRNL OS keeps your database's key in this computer's {store}, which isn't running. Without it, \
                 KRNL OS keeps the key in a file next to the database, and that failed too: it needs systemd 256 \
                 or newer, and a folder your account can write to. Start the {store}, or sign in to your desktop \
                 so it starts, then open KRNL OS again. Nothing has been changed."
            ),
        ),
        // The Credential Manager asks no one and is never locked.
        Step::Key(_) if os == "windows" => (
            "KRNL OS couldn't get your database key",
            format!(
                "Your database is encrypted with a key that KRNL OS keeps in this computer's {store}, and Windows \
                 didn't hand it over. Sign out of Windows, sign in again with the account you use KRNL OS with, \
                 then open KRNL OS again. Nothing in the database has been changed."
            ),
        ),
        Step::Key(_) => (
            "KRNL OS couldn't get your database key",
            format!(
                "Your database is encrypted with a key that KRNL OS keeps in this computer's {store}, and the \
                 {store} didn't hand it over. If you were asked whether KRNL OS may use the {store}, open KRNL OS \
                 again and allow it. If the {store} is locked, unlock it first. Nothing in the database has been \
                 changed."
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

fn file_name(db: &Path) -> std::borrow::Cow<'_, str> {
    db.file_name().unwrap_or_default().to_string_lossy()
}

/// How to set the database at `db` aside, every file of it, so KRNL OS starts with an empty one.
fn set_aside(db: &Path) -> String {
    format!(
        "move the database to another folder, and KRNL OS will start with an empty one. The database is {}. Move \
         every file next to it whose name starts with \"{}\" along with it.",
        db.display(),
        file_name(db)
    )
}

fn logged_in(log: &Path) -> String {
    format!("The details are in {}.", log.display())
}

/// Whether the error is the system finding no such file or folder.
fn not_there(error: &anyhow::Error) -> bool {
    error.chain().any(|e| e.downcast_ref::<std::io::Error>().is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound))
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

/// Adds `entry` to `startup.log` in `folder`, making the folder if need be, and gives the log's path.
fn write_log(folder: &Path, entry: &str) -> std::io::Result<PathBuf> {
    let file = folder.join("startup.log");
    std::fs::create_dir_all(folder)?;
    let mut log = std::fs::OpenOptions::new().create(true).append(true).open(&file)?;
    log.write_all(entry.as_bytes())?;
    Ok(file)
}

/// Whether a start-up failure is told in a dialog, given the launch's arguments and its
/// `KRNL_NO_DIALOG`. Not for a smoke launch (`--smoke`), nor with `KRNL_NO_DIALOG=1`, which
/// krnl/tools/smoke.mjs and startup.mjs set for their launches that have no argument to tell them by.
fn shows_dialog(args: &[String], no_dialog: Option<&str>) -> bool {
    no_dialog != Some("1") && !args.iter().any(|a| a == "--smoke")
}

/// Whether the dialog's message is a printf format: rfd's GTK dialog (Linux and the BSDs) hands it to
/// `gtk_message_dialog_format_secondary_text`. The title goes through "%s".
const MESSAGE_IS_A_FORMAT: bool = cfg!(not(any(target_os = "macos", target_os = "windows")));

/// `notice` as the dialog can take it. rfd's GTK dialog panics on a NUL in either text, and where the
/// message is a printf format (`format`), a `%` in a path or an error would be read as a conversion.
fn dialog_text(notice: Notice, format: bool) -> Notice {
    let title = notice.title.replace('\0', "");
    let message = notice.message.replace('\0', "");
    let message = if format { message.replace('%', "%%") } else { message };
    Notice { title, message }
}

/// What a failed start tells: the text for stderr, and the dialog when someone is there to answer it.
#[derive(Debug, PartialEq, Eq)]
struct Plan {
    stderr: String,
    dialog: Option<Notice>,
}

/// What `failure` tells, given where its log entry went, and the launch's arguments and
/// `KRNL_NO_DIALOG` (`shows_dialog`).
fn plan(failure: &Failure, log: Option<&Path>, args: &[String], no_dialog: Option<&str>) -> Plan {
    let notice = notice(failure, log);
    let stderr = format!("{}\n\n{}\n\n{:?}\n", notice.title, notice.message, failure.error);
    let dialog = shows_dialog(args, no_dialog).then(|| dialog_text(notice, MESSAGE_IS_A_FORMAT));
    Plan { stderr, dialog }
}

/// The exit code of an app whose start failed, however it then ends.
const EXIT_CODE: i32 = 1;

/// Set once start-up has failed.
static FAILED: AtomicBool = AtomicBool::new(false);

/// Logs `failure` and writes it to stderr, then tells the person in a dialog and ends the app with
/// exit code 1 once they have answered it, or, with no one to answer (`shows_dialog`), ends it at once.
/// Returns either way: the event loop runs on to show the dialog, or to exit.
pub fn fail(handle: &AppHandle, failure: Failure) {
    FAILED.store(true, Ordering::SeqCst);
    // A window opened before the failure would be left on a core that has stopped.
    for window in handle.webview_windows().into_values() {
        let _ = window.destroy();
    }
    // Writes to stderr are let fail (a closed pipe, say): what matters is that the app goes on to say so
    // in the dialog and exit.
    let entry = log_entry(&failure, &handle.package_info().version.to_string());
    // A named profile logs in a folder of its own (profile.rs), never in the person's log.
    let log = handle.path().app_log_dir().ok().map(|folder| crate::profile::log_dir(&folder)).and_then(|folder| {
        match write_log(&folder, &entry) {
            Ok(file) => Some(file),
            Err(e) => {
                let _ = writeln!(std::io::stderr(), "could not write the start-up log in {}: {e}", folder.display());
                None
            }
        }
    });
    let args: Vec<String> = std::env::args().collect();
    let plan = plan(&failure, log.as_deref(), &args, std::env::var("KRNL_NO_DIALOG").ok().as_deref());
    let _ = std::io::stderr().write_all(plan.stderr.as_bytes());
    let Some(notice) = plan.dialog else {
        handle.exit(EXIT_CODE);
        return;
    };
    let exit = handle.clone();
    let message = if MESSAGE_IS_A_FORMAT { notice.message.replace("%%", "%") } else { notice.message.clone() };
    if let Ok(answer) = crate::prompt::open(handle, &notice.title, &message, None) {
        tauri::async_runtime::spawn(async move {
            let _ = answer.await;
            exit.exit(EXIT_CODE);
        });
        return;
    }
    handle
        .dialog()
        .message(notice.message)
        .title(notice.title)
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok)
        .show(move |_| exit.exit(EXIT_CODE));
}

/// The run loop's events. Once start-up has failed, the last window closing (`fail` closes them) no
/// longer ends the app, and whatever does end it, the dialog's answer or a Mac's Quit (which has the
/// system end the process with 0 once the loop is done), ends it with `EXIT_CODE`.
pub fn on_event(handle: &AppHandle, event: &RunEvent) {
    if !FAILED.load(Ordering::SeqCst) {
        return;
    }
    match event {
        RunEvent::ExitRequested { code, api, .. } if keeps_running(*code) => api.prevent_exit(),
        RunEvent::Exit => {
            handle.cleanup_before_exit();
            std::process::exit(EXIT_CODE);
        }
        _ => {}
    }
}

/// Whether a failed app asked to exit with `code` keeps running: Tauri asks with no code when the
/// last window has closed, and with one when the app asks (`AppHandle::exit`).
fn keeps_running(code: Option<i32>) -> bool {
    code.is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::Scratch;
    use anyhow::anyhow;
    use krnl_store::rusqlite;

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
        assert!(
            n.message.contains("KRNL OS can't open this copy here, and opening it again won't help"),
            "{}",
            n.message
        );
        assert!(
            n.message.contains(
                "To start again, move the database to another folder, and KRNL OS will start with an empty one"
            ),
            "{}",
            n.message
        );
        assert!(n.message.contains("whose name starts with \"krnl.db\" along with it"), "{}", n.message);
        assert!(n.message.contains("Nothing in the database has been changed"), "{}", n.message);
        assert!(n.message.contains("The database is /data/krnl.db."), "{}", n.message);
    }

    #[test]
    fn a_key_file_this_computer_cant_read_is_not_blamed_on_the_keyring() {
        let failure = Failure {
            step: Step::Key(PathBuf::from("/data/krnl.db")),
            error: anyhow!("systemd-creds could not decrypt /data/krnl.db.key.cred: Failed to decrypt.")
                .context("reading the database key from the systemd credential"),
        };
        let n = notice_on("linux", &failure, None);
        assert_eq!(n.title, "KRNL OS can't read the key file next to your database");
        assert!(
            n.message.contains("its key is kept in a file next to it that this computer couldn't read"),
            "{}",
            n.message
        );
        assert!(n.message.contains("Nothing in the database has been changed"), "{}", n.message);
        assert!(n.message.contains("To start again, move the database to another folder"), "{}", n.message);
        assert!(!n.message.contains("keyring") && !n.message.contains("allow it"), "{}", n.message);
    }

    #[test]
    fn no_keyring_and_no_key_file_is_told_as_nowhere_to_keep_the_key() {
        let failure = Failure {
            step: Step::Key(PathBuf::from("/data/krnl.db")),
            error: anyhow!(
                "systemd-creds could not encrypt the key (a user's credentials need systemd 256 or newer): no"
            )
            .context("saving the database key in the systemd credential")
            .context(
                "there is no OS keychain (no session bus: none), so the key went to the systemd credential, which \
                     failed",
            ),
        };
        let n = notice_on("linux", &failure, None);
        assert_eq!(n.title, "KRNL OS has nowhere to keep your database key");
        assert!(n.message.contains("needs systemd 256 or newer"), "{}", n.message);
        assert!(n.message.contains("Start the keyring"), "{}", n.message);
        assert!(!n.message.contains("allow it") && !n.message.contains("unlock"), "{}", n.message);
    }

    #[test]
    fn on_windows_the_credential_manager_is_not_said_to_ask_or_lock() {
        let failure =
            Failure { step: Step::Key(PathBuf::from("C:\\data\\krnl.db")), error: anyhow!("Access is denied.") };
        let n = notice_on("windows", &failure, None);
        assert_eq!(n.title, "KRNL OS couldn't get your database key");
        assert!(
            n.message.contains("this computer's Credential Manager, and Windows didn't hand it over"),
            "{}",
            n.message
        );
        assert!(n.message.contains("Sign out of Windows"), "{}", n.message);
        for word in ["allow", "asked", "lock"] {
            assert!(!n.message.contains(word), "{word:?} in {}", n.message);
        }
        let mac = notice_on("macos", &failure, None);
        assert!(mac.message.contains("If the keychain is locked, unlock it first"), "{}", mac.message);
    }

    #[test]
    fn a_refused_file_is_named_at_every_step() {
        let denied = || anyhow::Error::from(std::io::Error::from(std::io::ErrorKind::PermissionDenied));
        let port = PathBuf::from("/data/krnl.db.port");
        let cases = [
            (Step::Files(port.clone()), denied().context("saving the port in /data/krnl.db.port"), port.clone()),
            (
                Step::Key(PathBuf::from("/data/krnl.db")),
                denied().context("looking for /data/krnl.db.key.cred"),
                PathBuf::from("/data/krnl.db"),
            ),
            (
                Step::Find(PathBuf::from("/links/krnl.db")),
                denied().context("finding /links"),
                PathBuf::from("/links/krnl.db"),
            ),
        ];
        for (step, error, path) in cases {
            let n = notice(&Failure { step, error }, None);
            assert_eq!(n.title, "KRNL OS isn't allowed to open a file it needs");
            assert!(
                n.message.contains(&format!("read or change {}, or the folder it is in", path.display())),
                "{}",
                n.message
            );
        }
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

    /// One failure of each kind the dialog tells apart, as krnl-store, krnl-keys and the system word them.
    fn every_kind() -> Vec<Failure> {
        let db = PathBuf::from("/data/krnl.db");
        let io = |kind| anyhow::Error::from(std::io::Error::from(kind));
        let sqlite = |code| anyhow::Error::from(rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(code), None));
        let key = |error| Failure { step: Step::Key(db.clone()), error };
        vec![
            Failure { step: Step::Open(db.clone()), error: anyhow!("{WRITTEN_BY_NEWER} (schema 4)") },
            Failure { step: Step::Lock(db.clone()), error: anyhow!("/data/krnl.db {ALREADY_OPEN}") },
            Failure {
                step: Step::Find(PathBuf::from("/nowhere/krnl.db")),
                error: io(std::io::ErrorKind::NotFound).context("finding /nowhere"),
            },
            Failure {
                step: Step::Files(db.clone()),
                error: anyhow!(
                    "/data/krnl.db is empty, but its write-ahead log holds 4120 bytes. SQLite would delete that log \
                     on opening the empty file, so KRNL OS won't open it: put the database and its log back together."
                ),
            },
            Failure { step: Step::Files(db.clone()), error: io(std::io::ErrorKind::PermissionDenied) },
            Failure { step: Step::Open(db.clone()), error: sqlite(rusqlite::ffi::SQLITE_NOTADB) },
            key(anyhow!("locked")),
            key(anyhow!("the database already exists, but its key is not in the OS keychain")),
            key(anyhow!("no session bus: none here").context(
                "the database already exists, its key is not in the systemd credential, and the OS keychain can't \
                 be reached",
            )),
            key(anyhow!("systemd-creds could not decrypt /data/krnl.db.key.cred: Failed to decrypt.")
                .context("reading the database key from the systemd credential")),
            key(anyhow!(
                "systemd-creds could not encrypt the key (a user's credentials need systemd 256 or newer): no"
            )
            .context("saving the database key in the systemd credential")
            .context(
                "there is no OS keychain (no session bus: none here), so the key went to the systemd credential, \
                     which failed",
            )),
            Failure::from(anyhow!("anything")),
        ]
    }

    #[test]
    fn the_wording_has_no_dashes_or_code_names() {
        let failures = every_kind();
        for os in ["linux", "macos", "windows"] {
            let mut titles = Vec::new();
            for failure in &failures {
                let n = notice_on(os, failure, Some(Path::new("/logs/startup.log")));
                for text in [&n.title, &n.message] {
                    assert!(!text.contains(['\u{2014}', '\u{2013}']), "a dash in {text:?}");
                    assert!(!text.contains("::") && !text.contains("Error"), "code words in {text:?}");
                    assert!(!text.contains("SQLite") && !text.contains("write-ahead"), "code words in {text:?}");
                    // The key store may be locked; the database is encrypted, never locked.
                    assert!(!text.contains("locked with") && !text.contains("unlock your"), "lock words in {text:?}");
                    assert!(!text.contains("send"), "an errand in {text:?}");
                }
                assert!(!n.title.ends_with('.'), "{}", n.title);
                // Only a failure nobody can name may go away by trying again.
                let generic = matches!(failure.step, Step::Other);
                assert_eq!(n.message.contains("try once more"), generic, "{os}: {}", n.message);
                titles.push(n.title);
            }
            titles.sort();
            titles.dedup();
            assert_eq!(titles.len(), failures.len(), "{os}: two failures share a title: {titles:?}");
        }
    }

    #[test]
    fn the_log_gains_an_entry_per_failure() {
        let scratch = Scratch::new("log");
        let dir = scratch.path().join("logs");
        let failure = Failure {
            step: Step::Open(PathBuf::from("/data/krnl.db")),
            error: anyhow!("{WRITTEN_BY_NEWER} (schema 4)").context("opening /data/krnl.db"),
        };
        let entry = log_entry(&failure, "1.2.3");
        assert!(entry.contains("KRNL OS 1.2.3 could not start"), "{entry}");
        assert!(entry.contains("opening /data/krnl.db") && entry.contains("newer KRNL OS (schema 4)"), "{entry}");
        assert!(entry.starts_with(|c: char| c.is_ascii_digit()), "no time first: {entry}");
        let file = write_log(&dir, &entry).expect("the log is not written, or its folder not made");
        write_log(&dir, "second\n").unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.starts_with(&entry) && text.ends_with("second\n"), "{text}");
    }

    #[test]
    fn the_dialog_gets_its_text_as_written() {
        let notice = || Notice { title: "100% \0full".into(), message: "/data/100%/krnl.db\0 %s %n".into() };
        // GTK reads the message as a format and the title as an argument.
        assert_eq!(
            dialog_text(notice(), true),
            Notice { title: "100% full".into(), message: "/data/100%%/krnl.db %%s %%n".into() }
        );
        assert_eq!(
            dialog_text(notice(), false),
            Notice { title: "100% full".into(), message: "/data/100%/krnl.db %s %n".into() }
        );
    }

    #[test]
    fn a_failed_start_tells_stderr_always_and_a_person_in_a_dialog() {
        let failure = Failure::from(anyhow!("the disk is 100% full").context("opening /data"));
        let log = Some(Path::new("/logs/startup.log"));
        let told = notice(&failure, log);
        let person = plan(&failure, log, &args(&["krnl-desktop"]), None);
        assert_eq!(person.stderr, format!("{}\n\n{}\n\n{:?}\n", told.title, told.message, failure.error));
        assert!(
            person.stderr.contains("Caused by:") && person.stderr.contains("/logs/startup.log"),
            "{}",
            person.stderr
        );
        assert_eq!(person.dialog, Some(dialog_text(notice(&failure, log), MESSAGE_IS_A_FORMAT)));
        let script = plan(&failure, log, &args(&["krnl-desktop"]), Some("1"));
        assert_eq!(script, Plan { stderr: person.stderr, dialog: None });
    }

    #[test]
    fn a_failed_app_ends_only_when_asked_and_with_code_one() {
        assert!(keeps_running(None), "the last window closing ended it");
        assert!(!keeps_running(Some(EXIT_CODE)), "the dialog's answer did not end it");
        assert_eq!(EXIT_CODE, 1);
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
    fn a_log_that_cant_be_written_is_an_error() {
        let scratch = Scratch::new("blocked");
        let blocked = scratch.path().join("a-file");
        std::fs::write(&blocked, "").unwrap();
        assert!(write_log(&blocked, "entry").is_err());
    }
}
