//! The app updates itself from signed releases (KOB-190), with Tauri's updater. Its one address
//! (`plugins.updater.endpoints` in tauri.conf.json) is `app.json` on the rolling `updates` release,
//! beside krnld's `krnld.json`: one release channel for both. app.json names a package and its
//! minisign signature for each platform, and a package is installed only when it carries a signature
//! by the key pinned in tauri.conf.json (`plugins.updater.pubkey`, the same key krnld pins), bound to
//! the version it announces (`requireSignedVersion`), so an old release can't be passed off as a new
//! one.
//!
//! The pinned key is KRNL's release key, minisign key 0D5AD7D70F58B556 (GATE-RELEASES, 8 Nov 2026).
//! Its private half and password are the repository secrets TAURI_SIGNING_PRIVATE_KEY and
//! TAURI_SIGNING_PRIVATE_KEY_PASSWORD, which only the release workflows' sign jobs read, and the vault
//! keys KRNL_RELEASES_SIGNING_KEY and KRNL_RELEASES_SIGNING_KEY_PASSWORD (project "KRNL OS"). Releases
//! and the `updates` release live in the public repository KRNL-Studio/krnl-os-releases, as this
//! repository is private. Changing the key is that one line of tauri.conf.json, with krnld's
//! PUBLIC_KEY, and every app installed before it then has to be updated by hand.
//!
//! Only release builds check: at the start, every hour, and as soon as the computer wakes or a window comes
//! back when an hour has gone by meanwhile. A person can also ask, from Settings, the menu under their name, Find
//! and a Mac's app menu (hub/src/shell/appUpdate.tsx), and the page says how it goes ([`Stage`]).
//!
//! A Mac's .app and a Linux AppImage replace themselves quietly, and the
//! new version starts at the next launch. Until then every window of the app has "Update now"
//! at the foot of its sidebar. On a Mac that one opens the new version once this one has gone
//! (`start_again`). A .deb goes through the
//! system's package tool, which asks for an administrator's password, so it asks first. So does the
//! Windows installer: it closes KRNL OS while it installs (`plugins.updater.windows.installMode` is
//! passive: a progress bar and no questions) and opens it again after. The updater starts it and
//! ends this process at once, so nothing after `install` runs on Windows: the hand-over is logged
//! first. The connectors sidecar stops by itself once this process has gone (its input closes), and
//! there is no krnld beside the app on Windows, so nothing the app started holds the install folder.
//! The installer closes every KRNL OS window of this Windows user, so another profile open beside
//! this one closes too, without having been asked.
//!
//! Only the person's own launch looks. A launch on a named profile (`--profile`, src/profile.rs) is an agent's
//! or a test's, and runs the installed app, so it must never replace that app under the person. The update
//! test, which installs a copy of its own, asks for it with `--check-updates` (krnl/tools/update-test.sh).
//!
//! Every outcome goes to the log as an `update:` line on stderr, which the release workflow's update
//! test waits for (krnl/tools/smoke.mjs --expect). A Windows release build has no console, so there
//! these lines go nowhere.

#[cfg(target_os = "macos")]
mod start_again;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use reqwest::ClientBuilder;
use serde::Serialize;
use tauri::ipc::CapabilityBuilder;
use tauri::utils::config::BundleType;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::{Error, Update, UpdaterExt};
use tokio::sync::Notify;

/// How often a running app looks again: a window can stay open for days. The channel is one file of 2 KB.
const EVERY: Duration = Duration::from_secs(60 * 60);

/// How soon it looks again when the channel gave no answer.
const RETRY: Duration = Duration::from_secs(10 * 60);

/// How often it sees whether a look is due. A timer stands still while the computer sleeps and the clock does
/// not, so a look that fell due in the meantime is made within this time of waking.
const TICK: Duration = Duration::from_secs(5 * 60);

/// How long a version that was put off, refused or not installed is left alone. Looking is light, and fetching the
/// whole package again, or asking again, is not. A person who asks for a look has it tried at once.
const LEAVE: Duration = Duration::from_secs(12 * 60 * 60);

/// How long to try for a connection, shared out over the addresses a name has. GitHub's downloads have four,
/// and on some networks one of them never answers. Without a limit the system keeps trying that one for 75
/// seconds or more before the next.
const CONNECT: Duration = Duration::from_secs(20);

/// How long a connection may say nothing before it is given up: some networks keep one open that nobody is at the
/// other end of, and a look that never ends would be the last one. It counts from the start until an answer comes,
/// with every address and redirect in it, and then again for each piece, so a slow download goes on.
const QUIET: Duration = Duration::from_secs(60);

/// The flag a launch on a named profile gives to look for updates all the same: the update test's, on its
/// own installed copy.
pub const ASKED: &str = "--check-updates";

/// Whether this launch looks for updates: the person's own profile always, a named one only when asked.
pub fn wanted(person: bool, asked: bool) -> bool {
    person || asked
}

/// How the app stands with updates, as the page says it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "is", rename_all = "camelCase")]
pub enum Stage {
    /// This launch does not update the app: a development build, or an agent's or a test's profile.
    Off,
    Looking,
    UpToDate,
    /// The release channel gave no answer.
    Unreachable,
    Downloading {
        version: String,
        percent: Option<u8>,
    },
    /// Installing it interrupts, so the app asks first, in a window of its own.
    Asking {
        version: String,
    },
    Installing {
        version: String,
    },
    /// The person chose Later.
    PutOff {
        version: String,
    },
    /// The package is not signed with KRNL's key for this version.
    Refused {
        version: String,
    },
    /// It could not be fetched whole.
    NotFetched {
        version: String,
    },
    /// It could not be put in place.
    Failed {
        version: String,
    },
    /// It is in place, and starts with the next launch. Then the app looks no further.
    Ready {
        version: String,
    },
}

/// What the page is told: the version that runs, how the app stands, and when the channel last answered.
#[derive(Debug, Serialize)]
pub struct Status {
    current: String,
    /// In milliseconds since 1970, as the page counts.
    answered: Option<u64>,
    #[serde(flatten)]
    stage: Stage,
}

pub struct Updates {
    now: Mutex<(Stage, Option<SystemTime>)>,
    /// A person asks for a look.
    asked: Notify,
    /// A person asked while the app was looking by itself: that look is theirs too.
    asked_meanwhile: AtomicBool,
    /// A window has come to the front.
    back: Notify,
    /// The app is on its way out to start the installed update ([`on_exit`]).
    #[cfg(target_os = "macos")]
    starting_again: AtomicBool,
}

impl Default for Updates {
    fn default() -> Self {
        Self {
            now: Mutex::new((Stage::Off, None)),
            asked: Notify::new(),
            asked_meanwhile: AtomicBool::new(false),
            back: Notify::new(),
            #[cfg(target_os = "macos")]
            starting_again: AtomicBool::new(false),
        }
    }
}

impl Updates {
    fn stage(&self) -> Stage {
        self.now.lock().unwrap_or_else(|e| e.into_inner()).0.clone()
    }

    /// True when `stage` is news.
    fn set(&self, stage: Stage, answered: Option<SystemTime>) -> bool {
        let mut now = self.now.lock().unwrap_or_else(|e| e.into_inner());
        let news = now.0 != stage || answered.is_some();
        *now = (stage, answered.or(now.1));
        news
    }

    fn status(&self, current: String) -> Status {
        let (stage, answered) = self.now.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let answered = answered.and_then(|at| Some(at.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64));
        Status { current, answered, stage }
    }

    /// A look, unless one is under way, an update waits for its restart, or this launch makes none.
    fn ask(&self) {
        use Stage::*;
        match self.stage() {
            Looking => self.asked_meanwhile.store(true, Ordering::Relaxed),
            Off | Downloading { .. } | Asking { .. } | Installing { .. } | Ready { .. } => {}
            UpToDate | Unreachable | PutOff { .. } | Refused { .. } | NotFetched { .. } | Failed { .. } => {
                self.asked.notify_one()
            }
        }
    }

    /// Whether a person has asked since the last time this was read.
    fn asked_meanwhile(&self) -> bool {
        self.asked_meanwhile.swap(false, Ordering::Relaxed)
    }

    /// A window is in front again: a look that fell due meanwhile is made now.
    pub fn window_in_front(&self) {
        self.back.notify_one();
    }

    /// Waits until `after` has gone by since `last`, or a person asks. True when they did.
    async fn wait(&self, last: SystemTime, after: Duration, tick: Duration, clock: impl Fn() -> SystemTime) -> bool {
        loop {
            tokio::select! {
                () = self.asked.notified() => return true,
                () = self.back.notified() => {}
                () = tokio::time::sleep(tick) => {}
            }
            if due(last, after, clock()) {
                return false;
            }
        }
    }
}

/// Whether `after` has gone by on the clock. A clock that was set back says nothing, so then it has.
fn due(last: SystemTime, after: Duration, now: SystemTime) -> bool {
    now.duration_since(last).map_or(true, |gone| gone >= after)
}

/// A version that came to nothing, when, and how: it is left alone for a while ([`LEAVE`]).
struct Left {
    version: String,
    at: SystemTime,
    stage: Stage,
}

/// How the app stands with updates. The page asks as it opens, and again on `notice::update_changed`.
#[tauri::command]
pub fn update_status(handle: AppHandle, updates: State<'_, Updates>) -> Status {
    updates.status(handle.package_info().version.to_string())
}

/// Look for an update now. It only starts the look the app makes by itself: what it finds has to pass the same
/// checks, and nothing restarts.
#[tauri::command]
pub fn look_for_update(updates: State<'_, Updates>) {
    updates.ask();
}

/// Start the installed update. It does nothing when none is waiting, so no page can restart the app at will.
#[tauri::command]
pub fn restart_to_update(handle: AppHandle, updates: State<'_, Updates>) {
    if matches!(updates.stage(), Stage::Ready { .. }) {
        // Not `restart`: a command runs on the main thread, and from there that one skips the exit, which stops the
        // connectors and the background runner.
        #[cfg(not(target_os = "macos"))]
        handle.request_restart();
        #[cfg(target_os = "macos")]
        {
            updates.starting_again.store(true, Ordering::Relaxed);
            handle.exit(0);
        }
    }
}

/// The last thing the app does before it goes. When it goes for the installed update, have that opened.
#[cfg(target_os = "macos")]
pub fn on_exit(handle: &AppHandle) {
    if !handle.state::<Updates>().starting_again.load(Ordering::Relaxed) {
        return;
    }
    if let Err(e) = start_again::once_this_has_gone() {
        tracing::warn!(target: "krnl::update", "update: restarting at once, as nothing can wait for this version to go: {e:#}");
        handle.cleanup_before_exit();
        tauri::process::restart(&handle.env());
    }
}

fn capability(origin: &str) -> CapabilityBuilder {
    CapabilityBuilder::new("native-update")
        .local(false)
        .remote(format!("{origin}/*"))
        .window("main-*")
        .permission("allow-update-status")
        .permission("allow-look-for-update")
        .permission("allow-restart-to-update")
}

/// Grant the UI at this launch's loopback origin the three commands above.
pub fn allow(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    app.add_capability(capability(origin))
}

/// Look for an update now, and again whenever one is due or asked for, in the background, until one is installed.
pub fn look_in_background(handle: AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    tell(&handle, Stage::Looking, None);
    tauri::async_runtime::spawn(async move {
        tracing::info!(target: "krnl::update", "update: this is KRNL OS {}", handle.package_info().version);
        let updates = handle.state::<Updates>();
        let mut asked = false;
        let mut left = None;
        loop {
            let answered = match look(&handle, asked, &mut left).await {
                Ok(Stage::Ready { .. }) => return,
                Ok(_) => true,
                Err(e) => {
                    tracing::warn!(target: "krnl::update", "update: {e:#}");
                    tell(&handle, Stage::Unreachable, None);
                    false
                }
            };
            asked = updates.wait(SystemTime::now(), if answered { EVERY } else { RETRY }, TICK, SystemTime::now).await;
        }
    });
}

/// The app now stands at `stage`. `answered`: the release channel has just said so.
fn tell(handle: &AppHandle, stage: Stage, answered: Option<SystemTime>) {
    if handle.state::<Updates>().set(stage, answered) {
        crate::notice::update_changed(handle);
    }
}

fn patient_but_not_for_ever(client: ClientBuilder) -> ClientBuilder {
    client.connect_timeout(CONNECT).read_timeout(QUIET)
}

/// One look, and what it came to. An error when the release channel gave no answer.
async fn look(handle: &AppHandle, asked: bool, left: &mut Option<Left>) -> Result<Stage> {
    let updates = handle.state::<Updates>();
    updates.asked_meanwhile();
    tell(handle, Stage::Looking, None);
    let updater = handle.updater_builder().configure_client(patient_but_not_for_ever).build();
    let updater = updater.context("the updater is not set up")?;
    let found = for_this_system(updater.check().await).context("no answer from the release channel")?;
    let now = SystemTime::now();
    let asked = updates.asked_meanwhile() || asked;
    let Some(update) = found else {
        tracing::info!(target: "krnl::update", "update: up to date");
        tell(handle, Stage::UpToDate, Some(now));
        return Ok(Stage::UpToDate);
    };
    let version = update.version.clone();
    if let Some(stage) = left_alone(left.as_ref(), &version, asked, now) {
        tell(handle, stage.clone(), Some(now));
        return Ok(stage);
    }
    tracing::info!(target: "krnl::update", "update: {version} is out");
    let stage = take(handle, &update).await;
    if !matches!(stage, Stage::Ready { .. }) {
        *left = Some(Left { version, at: SystemTime::now(), stage: stage.clone() });
    }
    tell(handle, stage.clone(), Some(now));
    Ok(stage)
}

/// What the release channel has for this system. A new version that came out without a package for it is none: the one
/// that runs is the newest there is here.
fn for_this_system<T>(found: tauri_plugin_updater::Result<Option<T>>) -> tauri_plugin_updater::Result<Option<T>> {
    match found {
        Err(e @ (Error::TargetNotFound(_) | Error::TargetsNotFound(_))) => {
            tracing::info!(target: "krnl::update", "update: the new version has no package for this system: {e}");
            Ok(None)
        }
        found => found,
    }
}

/// How `version` was left, if it is to stay so: it came to nothing a short while ago, and nobody asks for it now.
fn left_alone(left: Option<&Left>, version: &str, asked: bool, now: SystemTime) -> Option<Stage> {
    let left = left.filter(|left| left.version == version && !asked && !due(left.at, LEAVE, now))?;
    Some(left.stage.clone())
}

/// Fetch, check and install `update`.
async fn take(handle: &AppHandle, update: &Update) -> Stage {
    let version = update.version.clone();
    let mut fetched = 0;
    let mut said = None;
    tell(handle, Stage::Downloading { version: version.clone(), percent: None }, None);
    let progress = |chunk: usize, whole: Option<u64>| {
        fetched += chunk as u64;
        let percent = whole.and_then(|whole| in_fives(fetched, whole));
        if percent != said {
            said = percent;
            tell(handle, Stage::Downloading { version: version.clone(), percent }, None);
        }
    };
    // `download` checks the signature and the version it was signed for before handing the bytes over.
    let bytes = match update.download(progress, || {}).await {
        Ok(bytes) => bytes,
        Err(
            e @ (Error::Minisign(_)
            | Error::SignedVersionMismatch { .. }
            | Error::MissingSignedVersion
            | Error::Base64(_)
            | Error::SignatureUtf8(_)),
        ) => {
            tracing::warn!(target: "krnl::update", "update: {version} refused, its signature is not KRNL's: {e}");
            return Stage::Refused { version };
        }
        Err(e) => {
            tracing::warn!(target: "krnl::update", "update: {version} could not be downloaded: {e}");
            return Stage::NotFetched { version };
        }
    };
    if let Some(question) = before_installing(tauri::utils::platform::bundle_type()) {
        tell(handle, Stage::Asking { version: version.clone() }, None);
        if !ask(handle, &format!("KRNL OS {version} is out"), question, "Install").await {
            tracing::info!(target: "krnl::update", "update: {version} not installed for now");
            return Stage::PutOff { version };
        }
    }
    tell(handle, Stage::Installing { version: version.clone() }, None);
    // On Windows this hands over to the installer and does not return: the app closes, and the
    // installer opens the new version once it is done.
    if hands_over(tauri::utils::platform::bundle_type()) {
        tracing::info!(target: "krnl::update", "update: {version} goes to the installer, which closes KRNL OS and opens it again");
    }
    // A page that starts after this gets the new version's files, and this core still runs.
    #[cfg(target_os = "macos")]
    crate::asleep::all_up(handle).await;
    if let Err(e) = update.install(&bytes) {
        #[cfg(target_os = "macos")]
        crate::asleep::may_sleep(handle);
        tracing::warn!(target: "krnl::update", "update: {version} could not be installed: {e}");
        return Stage::Failed { version };
    }
    tracing::info!(target: "krnl::update", "update: {version} installed; it starts with the next launch");
    Stage::Ready { version }
}

/// How much of it is here, in steps of five: each step is told to every window.
fn in_fives(fetched: u64, whole: u64) -> Option<u8> {
    Some((fetched.min(whole) * 20).checked_div(whole)? as u8 * 5)
}

/// What to ask before installing, for the packages that cannot replace themselves quietly.
fn before_installing(bundle: Option<BundleType>) -> Option<&'static str> {
    match bundle? {
        BundleType::Deb | BundleType::Rpm => Some("Installing it needs your computer's password."),
        BundleType::Nsis | BundleType::Msi => Some("Installing it closes KRNL OS and opens it again."),
        _ => None,
    }
}

/// Whether installing hands over to a Windows installer, which ends this process.
fn hands_over(bundle: Option<BundleType>) -> bool {
    matches!(bundle, Some(BundleType::Nsis | BundleType::Msi))
}

/// A question in a window of its own, answered with `yes` or Later. Never on the main thread.
async fn ask(handle: &AppHandle, title: &str, message: &str, yes: &str) -> bool {
    if let Ok(answer) = crate::prompt::open(handle, title, message, Some(yes)) {
        let accepted = answer.await.unwrap_or(false);
        if let Some(prompt) = handle.get_webview_window("update") {
            let _ = prompt.destroy();
        }
        return accepted;
    }
    // If the webview itself failed, keep the platform's fallback.
    let dialog = handle
        .dialog()
        .message(message)
        .title(title)
        .buttons(MessageDialogButtons::OkCancelCustom(yes.into(), "Later".into()));
    tauri::async_runtime::spawn_blocking(move || dialog.blocking_show()).await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::RuntimeCapability;
    use tauri::utils::acl::capability::CapabilityFile;

    #[test]
    fn only_the_persons_own_launch_updates_unless_a_named_one_asks() {
        assert!(wanted(true, false));
        assert!(wanted(true, true));
        assert!(!wanted(false, false), "a test or agent profile must never replace the installed app");
        assert!(wanted(false, true));
        assert_eq!(ASKED, "--check-updates");
    }

    fn version(version: &str) -> String {
        version.to_owned()
    }

    #[test]
    fn the_page_is_told_the_version_the_stage_and_when_the_channel_answered() {
        let updates = Updates::default();
        let status = |updates: &Updates| serde_json::to_value(updates.status(version("0.1.6"))).unwrap();
        assert_eq!(status(&updates), serde_json::json!({ "current": "0.1.6", "answered": null, "is": "off" }));
        assert!(updates.set(Stage::UpToDate, Some(UNIX_EPOCH + Duration::from_millis(1_700))));
        assert_eq!(status(&updates), serde_json::json!({ "current": "0.1.6", "answered": 1_700, "is": "upToDate" }));
        // A look without an answer keeps the time of the last one.
        assert!(updates.set(Stage::Unreachable, None));
        assert!(!updates.set(Stage::Unreachable, None), "no news");
        assert_eq!(status(&updates), serde_json::json!({ "current": "0.1.6", "answered": 1_700, "is": "unreachable" }));
        updates.set(Stage::Downloading { version: version("0.1.7"), percent: Some(45) }, None);
        let downloading = serde_json::json!({ "current": "0.1.6", "answered": 1_700, "is": "downloading", "version": "0.1.7", "percent": 45 });
        assert_eq!(status(&updates), downloading);
    }

    /// The names the page knows them by (hub/src/shell/appUpdate.tsx).
    #[test]
    fn every_stage_has_the_name_the_page_reads() {
        let v = || version("1");
        let stages = [
            Stage::Off,
            Stage::Looking,
            Stage::UpToDate,
            Stage::Unreachable,
            Stage::Downloading { version: v(), percent: None },
            Stage::Asking { version: v() },
            Stage::Installing { version: v() },
            Stage::PutOff { version: v() },
            Stage::Refused { version: v() },
            Stage::NotFetched { version: v() },
            Stage::Failed { version: v() },
            Stage::Ready { version: v() },
        ];
        let names: Vec<_> =
            stages.iter().map(|s| serde_json::to_value(s).unwrap()["is"].as_str().unwrap().to_owned()).collect();
        assert_eq!(
            names,
            [
                "off",
                "looking",
                "upToDate",
                "unreachable",
                "downloading",
                "asking",
                "installing",
                "putOff",
                "refused",
                "notFetched",
                "failed",
                "ready"
            ]
        );
    }

    /// True when a page's request made it to the loop.
    async fn heard(updates: &Updates) -> bool {
        tokio::time::timeout(Duration::from_millis(20), updates.asked.notified()).await.is_ok()
    }

    #[tokio::test]
    async fn a_page_can_ask_for_a_look_only_where_the_app_looks_and_not_twice_at_once() {
        let updates = Updates::default();
        let v = || version("1");
        for busy in [
            Stage::Off,
            Stage::Looking,
            Stage::Downloading { version: v(), percent: None },
            Stage::Asking { version: v() },
            Stage::Installing { version: v() },
            Stage::Ready { version: v() },
        ] {
            updates.set(busy.clone(), None);
            updates.ask();
            assert!(!heard(&updates).await, "{busy:?}");
            // The look that is under way counts as theirs, so a version that was left alone is tried again.
            assert_eq!(updates.asked_meanwhile(), busy == Stage::Looking, "{busy:?}");
            assert!(!updates.asked_meanwhile(), "asked once, and read once");
        }
        for free in
            [Stage::UpToDate, Stage::Unreachable, Stage::PutOff { version: v() }, Stage::Failed { version: v() }]
        {
            updates.set(free.clone(), None);
            updates.ask();
            updates.ask();
            assert!(heard(&updates).await, "{free:?}");
            assert!(!heard(&updates).await, "asked twice, looked for once");
        }
    }

    #[tokio::test]
    async fn it_looks_again_when_asked_and_once_the_clock_says_so_however_long_the_computer_slept() {
        let updates = Updates::default();
        let start = SystemTime::now();
        let never = Duration::from_secs(24 * 60 * 60);
        updates.asked.notify_one();
        assert!(updates.wait(start, EVERY, never, || start).await);
        // The computer wakes: hardly a tick has gone by, and hours on the clock.
        let woke = || start + EVERY * 9;
        assert!(!updates.wait(start, EVERY, Duration::from_millis(1), woke).await);
        // A window comes to the front: too soon, and then not.
        updates.window_in_front();
        let early =
            tokio::time::timeout(Duration::from_millis(20), updates.wait(start, EVERY, never, || start + EVERY / 2));
        assert!(early.await.is_err(), "it was not due");
        updates.window_in_front();
        assert!(!updates.wait(start, EVERY, never, woke).await);
        // A clock that was set back says nothing.
        assert!(due(start, EVERY, start - EVERY));
    }

    #[test]
    fn a_version_that_came_to_nothing_is_left_alone_for_a_while_unless_a_person_asks() {
        let at = SystemTime::now();
        let stage = Stage::PutOff { version: version("0.1.7") };
        let left = Left { version: version("0.1.7"), at, stage: stage.clone() };
        assert_eq!(left_alone(Some(&left), "0.1.7", false, at + EVERY), Some(stage));
        assert_eq!(left_alone(Some(&left), "0.1.7", true, at + EVERY), None);
        assert_eq!(left_alone(Some(&left), "0.1.7", false, at + LEAVE), None);
        assert_eq!(left_alone(Some(&left), "0.1.8", false, at + EVERY), None);
        assert_eq!(left_alone(None, "0.1.7", false, at), None);
    }

    #[test]
    fn a_release_without_a_package_for_this_system_is_an_answer_and_not_a_fault() {
        for none in [Error::TargetNotFound("x".into()), Error::TargetsNotFound(vec!["x".into()])] {
            assert_eq!(for_this_system::<()>(Err(none)).unwrap(), None);
        }
        assert!(for_this_system::<()>(Err(Error::ReleaseNotFound)).is_err());
        assert_eq!(for_this_system(Ok(Some(1))).unwrap(), Some(1));
    }

    #[test]
    fn progress_goes_up_in_fives() {
        assert_eq!(in_fives(0, 200), Some(0));
        assert_eq!(in_fives(9, 200), Some(0));
        assert_eq!(in_fives(90, 200), Some(45));
        assert_eq!(in_fives(200, 200), Some(100));
        assert_eq!(in_fives(300, 200), Some(100));
        assert_eq!(in_fives(5, 0), None);
    }

    /// A listener whose queue is full answers nobody, as an address does that a network drops.
    #[tokio::test]
    async fn an_address_that_never_answers_does_not_hold_up_the_look() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let loopback = || "127.0.0.1:0".parse().unwrap();
        let dead = tokio::net::TcpSocket::new_v4().unwrap();
        dead.bind(loopback()).unwrap();
        let dead = dead.listen(1).unwrap();
        let dead_at = dead.local_addr().unwrap();
        let mut queued = Vec::new();
        while let Ok(joined) =
            tokio::time::timeout(Duration::from_millis(300), tokio::net::TcpStream::connect(dead_at)).await
        {
            queued.push(joined.unwrap());
            assert!(queued.len() < 1000, "the queue never filled");
        }
        let live = tokio::net::TcpListener::bind(loopback()).await.unwrap();
        let live_at = live.local_addr().unwrap();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut peer, _) = live.accept().await.unwrap();
            let _ = peer.read(&mut [0; 1024]).await;
            peer.write_all(b"HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n").await.unwrap();
        });
        // Twenty addresses share the time, so each has a second of it. The first one is dead. A system left to
        // itself gives up on it only after several seconds (a Mac), or minutes (Linux).
        let addresses: Vec<_> = std::iter::once(dead_at).chain(std::iter::repeat_n(live_at, 19)).collect();
        let client = patient_but_not_for_ever(reqwest::Client::builder().no_proxy())
            .resolve_to_addrs("feed.test", &addresses)
            .build()
            .unwrap();
        let answer = tokio::time::timeout(CONNECT / 4, client.get("http://feed.test/").send()).await;
        assert_eq!(answer.expect("still waiting for the dead address").unwrap().status(), 204);
    }

    /// It takes the question and says nothing, with the connection open.
    #[tokio::test]
    async fn a_connection_that_goes_quiet_does_not_hold_up_the_look_for_ever() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let quiet = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = quiet.local_addr().unwrap();
        let peer = tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let (mut peer, _) = quiet.accept().await.unwrap();
            let _ = peer.read(&mut [0; 1024]).await;
            // From here the clock goes straight to the next timer, as nothing else is left to happen.
            tokio::time::pause();
            peer
        });
        let client = patient_but_not_for_ever(reqwest::Client::builder().no_proxy()).build().unwrap();
        let answer = tokio::time::timeout(QUIET * 2, client.get(format!("http://{address}/")).send()).await;
        assert!(answer.expect("still waiting").unwrap_err().is_timeout());
        drop(peer.await);
    }

    #[test]
    fn asks_first_only_where_installing_interrupts() {
        for system in [BundleType::Deb, BundleType::Rpm] {
            let asked = before_installing(Some(system)).unwrap();
            assert!(asked.contains("password"), "{asked}");
        }
        for windows in [BundleType::Nsis, BundleType::Msi] {
            let asked = before_installing(Some(windows.clone())).unwrap();
            assert!(asked.contains("closes KRNL OS"), "{asked}");
            assert!(hands_over(Some(windows)));
        }
        for quiet in [Some(BundleType::AppImage), Some(BundleType::App), None] {
            assert_eq!(before_installing(quiet.clone()), None);
            assert!(!hands_over(quiet));
        }
        assert!(!hands_over(Some(BundleType::Deb)));
    }

    #[test]
    fn only_the_apps_own_windows_may_ask_for_a_look_or_the_restart() {
        let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
            panic!("expected one capability");
        };
        assert!(!cap.local);
        assert_eq!(cap.windows, ["main-*"]);
        assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
        let allowed: Vec<_> = cap.permissions.iter().map(|p| p.identifier().get()).collect();
        assert_eq!(allowed, ["allow-update-status", "allow-look-for-update", "allow-restart-to-update"]);
    }
}
