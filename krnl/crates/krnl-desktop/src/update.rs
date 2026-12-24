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
//! Only release builds check. A Mac's .app and a Linux AppImage replace themselves quietly, and the
//! new version starts at the next launch. Until then every window of the app has "Update now"
//! at the foot of its sidebar (hub/src/shell/restartToUpdate.tsx). A .deb goes through the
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

use std::sync::OnceLock;
use std::time::Duration;

use anyhow::{Context, Result};
use reqwest::ClientBuilder;
use tauri::ipc::CapabilityBuilder;
use tauri::utils::config::BundleType;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::{Error, UpdaterExt};

/// How often a running app looks again: a window can stay open for days.
const EVERY: Duration = Duration::from_secs(12 * 60 * 60);

/// How long to try for a connection, shared out over the addresses a name has. GitHub's downloads have four,
/// and on some networks one of them never answers. Without a limit the system keeps trying that one for 75
/// seconds or more before the next.
const CONNECT: Duration = Duration::from_secs(20);

/// The flag a launch on a named profile gives to look for updates all the same: the update test's, on its
/// own installed copy.
pub const ASKED: &str = "--check-updates";

/// Whether this launch looks for updates: the person's own profile always, a named one only when asked.
pub fn wanted(person: bool, asked: bool) -> bool {
    person || asked
}

/// The version that is installed and starts with the next launch. There is only one: once an update is
/// installed the app stops looking.
#[derive(Default)]
pub struct Installed(OnceLock<String>);

/// The version a restart would start, if one is waiting. The page asks as it opens, and again on
/// `notice::update_installed`.
#[tauri::command]
pub fn installed_update(installed: State<'_, Installed>) -> Option<String> {
    installed.0.get().cloned()
}

/// Start the installed update. It does nothing when none is waiting, so no page can restart the app at will.
#[tauri::command]
pub fn restart_to_update(handle: AppHandle, installed: State<'_, Installed>) {
    if installed.0.get().is_some() {
        // Not `restart`: a command runs on the main thread, and from there that one skips the exit, which stops the
        // connectors and the background runner.
        handle.request_restart();
    }
}

fn capability(origin: &str) -> CapabilityBuilder {
    CapabilityBuilder::new("native-update")
        .local(false)
        .remote(format!("{origin}/*"))
        .window("main-*")
        .permission("allow-installed-update")
        .permission("allow-restart-to-update")
}

/// Grant the UI at this launch's loopback origin the two commands above.
pub fn allow(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    app.add_capability(capability(origin))
}

/// Look for an update now and then every [`EVERY`], in the background, until one is installed.
pub fn check_in_background(handle: AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tracing::info!(target: "krnl::update", "update: this is KRNL OS {}", handle.package_info().version);
        loop {
            match check(&handle).await {
                Ok(true) => return,
                Ok(false) => {}
                Err(e) => tracing::warn!(target: "krnl::update", "update: {e:#}"),
            }
            tokio::time::sleep(EVERY).await;
        }
    });
}

fn move_on_from_a_dead_address(client: ClientBuilder) -> ClientBuilder {
    client.connect_timeout(CONNECT)
}

/// One look. True when an update was installed, so there is nothing more to look for.
async fn check(handle: &AppHandle) -> Result<bool> {
    let updater = handle.updater_builder().configure_client(move_on_from_a_dead_address).build();
    let updater = updater.context("the updater is not set up")?;
    let Some(update) = updater.check().await.context("no answer from the release channel")? else {
        tracing::info!(target: "krnl::update", "update: up to date");
        return Ok(false);
    };
    let version = update.version.clone();
    tracing::info!(target: "krnl::update", "update: {version} is out");
    // `download` checks the signature and the version it was signed for before handing the bytes over.
    let bytes = match update.download(|_, _| {}, || {}).await {
        Ok(bytes) => bytes,
        Err(
            e @ (Error::Minisign(_)
            | Error::SignedVersionMismatch { .. }
            | Error::MissingSignedVersion
            | Error::Base64(_)
            | Error::SignatureUtf8(_)),
        ) => {
            tracing::warn!(target: "krnl::update", "update: {version} refused, its signature is not KRNL's: {e}");
            return Ok(false);
        }
        Err(e) => return Err(e).context(format!("downloading {version}")),
    };
    if let Some(question) = before_installing(tauri::utils::platform::bundle_type()) {
        if !ask(handle, &format!("KRNL OS {version} is out"), question, "Install").await {
            tracing::info!(target: "krnl::update", "update: {version} not installed for now");
            return Ok(false);
        }
    }
    // On Windows this hands over to the installer and does not return: the app closes, and the
    // installer opens the new version once it is done.
    if hands_over(tauri::utils::platform::bundle_type()) {
        tracing::info!(target: "krnl::update", "update: {version} goes to the installer, which closes KRNL OS and opens it again");
    }
    update.install(&bytes).with_context(|| format!("installing {version}"))?;
    tracing::info!(target: "krnl::update", "update: {version} installed; it starts with the next launch");
    let _ = handle.state::<Installed>().0.set(version);
    crate::notice::update_installed(handle);
    Ok(true)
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
        let client = move_on_from_a_dead_address(reqwest::Client::builder().no_proxy())
            .resolve_to_addrs("feed.test", &addresses)
            .build()
            .unwrap();
        let answer = tokio::time::timeout(CONNECT / 4, client.get("http://feed.test/").send()).await;
        assert_eq!(answer.expect("still waiting for the dead address").unwrap().status(), 204);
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
    fn only_the_apps_own_windows_may_ask_for_the_restart() {
        let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
            panic!("expected one capability");
        };
        assert!(!cap.local);
        assert_eq!(cap.windows, ["main-*"]);
        assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
        let allowed: Vec<_> = cap.permissions.iter().map(|p| p.identifier().get()).collect();
        assert_eq!(allowed, ["allow-installed-update", "allow-restart-to-update"]);
    }
}
