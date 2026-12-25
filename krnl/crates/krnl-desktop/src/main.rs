//! KRNL OS on the desktop. It opens the encrypted database with the key from the OS keychain,
//! starts the core on 127.0.0.1 at a free port, and opens a window on it. The window is the same
//! React UI as the hosted app, given the core's launch token before any page script runs.
//!
//!   krnl-desktop [--windows N] [--profile NAME [--check-updates]] [--db PATH] [--import FILE --as EMAIL]
//!   krnl-desktop [--profile NAME] [--db PATH] --restore-backup NAME
//!
//! `--restore-backup` checks and restores a copy from the local backups folder, then exits.
//! `--profile` launches a profile other than the person's, with its own keys, data folder, port file,
//! log and window storage (src/profile.rs), so a real window can be driven without touching theirs. It
//! never looks for updates unless `--check-updates` asks, as only the update test does (src/update.rs).
//! `--import` moves a workspace exported from os.krnl.studio into the database before the window
//! opens (krnl-import), as the person with that email, and prints what went where.
//!
//! The UI talks to the core the way it talks to today's backend. Its native commands set the app
//! appearance, reach the remote homes in the sidebar (src/remote_homes.rs) and run krnld, the runner,
//! for this core (src/local_runner.rs), and save files into Downloads (src/save_file.rs, src/page_file.rs),
//! all scoped to the core's loopback origin. Rust calls the updater and dialog plugins directly (src/update.rs).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// The launch token opens the whole core to whoever holds it, so the build that can print it is never
// one that ships.
#[cfg(all(feature = "smoke", not(debug_assertions)))]
compile_error!("the `smoke` feature prints the launch token: it is for the smoke test's debug builds, never a release");

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result};
use krnl_api::{App, Identity};
use krnl_keys::KeySource;
use krnl_store::{DbLock, Store};
use startup::{At, Failure, Step};
use tauri::webview::{DownloadEvent, PageLoadEvent};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "macos")]
mod asleep;
mod connectors;
mod core_socket;
mod executable;
mod focus;
mod local_backup;
mod local_runner;
#[cfg(target_os = "macos")]
mod macos;
mod menu;
mod native_auth;
mod navigation;
mod notice;
mod page_file;
mod port;
mod profile;
mod prompt;
mod remote_homes;
mod save_file;
mod startup;
mod system_open;
mod update;
mod window_drag;
mod window_theme;

// The window serves exactly one person, the one whose profile this is: a core that signs others in
// is for the side-by-side check only (krnl-api's `test-identities` feature).
const _: () =
    assert!(!krnl_api::SERVES_TEST_PEOPLE, "krnl-desktop must not be built with krnl-api's test-identities feature");
// GitHub's requests go to github.com, never to a local stand-in.
const _: () = assert!(!krnl_api::GITHUB_STUB, "krnl-desktop must not be built with krnl-api's github-stub feature");

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

/// The smoke test's launch (krnl/tools/smoke.mjs), compiled only into a debug build with the `smoke`
/// feature, and only when asked for: `--smoke PROFILE`. It is a launch on that profile (src/profile.rs),
/// refuses to start without `--db`, and prints the core's address and launch token for the test.
/// Launched without `--smoke`, the build behaves as the app ships.
#[cfg(feature = "smoke")]
mod smoke {
    use anyhow::{ensure, Result};

    pub fn check() -> Result<()> {
        if !std::env::args().any(|a| a == "--smoke") {
            return Ok(());
        }
        // A `--smoke` with no profile after it is refused below, never taken as an ordinary launch.
        let profile = super::arg("--smoke").unwrap_or_default();
        let named = profile
            .strip_prefix("smoke-")
            .is_some_and(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()));
        ensure!(named, "--smoke takes a keychain profile named smoke-<lowercase letters and digits>");
        ensure!(super::arg("--db").is_some(), "--smoke needs --db, so a smoke launch never opens your own database");
        Ok(())
    }

    pub fn announce(origin: &str, token: &str) {
        if super::arg("--smoke").is_some() {
            println!("{}", serde_json::json!({ "url": origin, "token": token }));
        }
    }
}

/// This launch's profile: the person's, one named with `--profile`, or a smoke launch's own.
fn launch_profile() -> Result<profile::Profile> {
    #[cfg(feature = "smoke")]
    smoke::check()?;
    profile::chosen()
}

/// The file `DbLock` locks for the database at `db`.
struct Opened {
    /// The database's real path, every link resolved.
    db: PathBuf,
    store: Store,
    /// Its key, for the fence and the copies a move takes (krnl-api moves.rs).
    key: [u8; 32],
}

/// Opens the database at `given` under its lock, with its key from `keys`.
fn open_database(given: &Path, keys: &KeySource, started: Instant) -> Result<Opened, Failure> {
    let found = |path: &Path| krnl_keys::real_path(path).at(Step::Find(given.to_owned()));
    // One path for the lock, the key and the store, so two names for one file (a link) share a lock.
    found(given)?;
    // The lock comes first: two launches at once must not both make a key.
    let lock = DbLock::take(given).at(Step::Lock(given.to_owned()))?;
    let db = lock.path().to_owned();
    lock.check_interrupted().at(Step::Open(db.clone()))?;
    // The key's step checks the files too; a database whose files don't add up fails here instead,
    // so that step fails only for the keychain.
    krnl_keys::database_is_new(&db).at(Step::Files(db.clone()))?;
    let key = krnl_keys::database_key_for(keys, &db).at(Step::Key(db.clone()))?;
    tracing::info!(target: "krnl::timing", "key from the keychain at {} ms", started.elapsed().as_millis());
    let lock = put_moved_copy_in_place(lock, &key);
    if !krnl_keys::database_is_new(&db).at(Step::Files(db.clone()))?
        && krnl_api::snapshot::local::needs_upgrade(&lock, &key).at(Step::Open(db.clone()))?
    {
        local_backup::before_upgrade(&db, key)?;
    }
    let store =
        open_store(lock, &db, &key).with_context(|| format!("opening {}", db.display())).at(Step::Open(db.clone()))?;
    tracing::info!(target: "krnl::timing", "database open at {} ms ({})", started.elapsed().as_millis(), db.display());
    Ok(Opened { db, store, key })
}

/// How many readers this app's store keeps. The core serves one person and their agents here. A reader for each of ten
/// processors kept 11 MB more, and a page's request took 3 ms either way.
const READERS: usize = 4;

fn open_store(lock: DbLock, db: &Path, key: &[u8; 32]) -> Result<Store> {
    Ok(Store::open_locked(lock, db, key)?.with_readers_at_most(READERS))
}

/// A workspace moved back here waits beside the database until the core starts again (krnl-api moves.rs),
/// so it goes in place first. One that does not open is rolled back, and the database there is opened as
/// it was, still read-only.
fn put_moved_copy_in_place(lock: DbLock, key: &[u8; 32]) -> DbLock {
    if !krnl_api::moves::pending(lock.path()) {
        return lock;
    }
    let (lock, done) = krnl_api::moves::install_pending(lock, key, false);
    match done {
        Ok(_) => tracing::info!("[move] the moved workspace is in place in {}", lock.path().display()),
        Err(e) => tracing::error!("[move] the moved workspace was not put in place: {e:#}"),
    }
    lock
}

/// The person's name, from the account they are signed in to the computer with.
fn os_name() -> String {
    if let Ok(n) = std::env::var("KRNL_NAME") {
        return n;
    }
    #[cfg(target_os = "macos")]
    if let Some(full) = macos::full_name() {
        return full;
    }
    let user = std::env::var("USER").or_else(|_| std::env::var("USERNAME")).unwrap_or_default();
    #[cfg(target_os = "linux")]
    if let Ok(passwd) = std::fs::read_to_string("/etc/passwd") {
        for line in passwd.lines() {
            let f: Vec<&str> = line.split(':').collect();
            if f.first() == Some(&user.as_str()) {
                if let Some(real) = f.get(4).and_then(|g| g.split(',').next()).filter(|g| !g.is_empty()) {
                    return real.to_owned();
                }
            }
        }
    }
    user
}

/// The launch token, window label and platform, injected before any page script on this origin. The platform
/// tells the page whether it draws under a Mac's traffic lights (window_drag.rs).
fn token_script(origin: &str, token: &str, name: &str, window_label: &str) -> String {
    let local = serde_json::json!({ "token": token, "name": name, "windowLabel": window_label, "platform": window_drag::PLATFORM });
    format!("if (window.location.origin === {}) {{ Object.defineProperty(window, '__KRNL_LOCAL__', {{ value: Object.freeze({local}), configurable: false }}); }}", serde_json::to_string(origin).unwrap())
}

/// What every window of the app needs: the core's address, and what its page is given before any of
/// its scripts run. Kept in Tauri's state for the windows opened later, from File > New Window or a
/// core page opened in a new window.
struct Windows {
    origin: String,
    token: String,
    name: String,
    started: Instant,
    /// The number in the next window's label, `main-N`.
    next: AtomicUsize,
    /// A named profile's own browser storage (profile.rs): a folder, and on a Mac a store's name.
    webview_dir: Option<PathBuf>,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    webview_store: Option<[u8; 16]>,
}

impl Windows {
    /// Open another window on `url`, a page of the core.
    fn open(self: &Arc<Self>, app: &tauri::AppHandle, url: tauri::Url) -> Result<()> {
        let label = format!("main-{}", self.next.fetch_add(1, Ordering::SeqCst));
        let script = token_script(&self.origin, &self.token, &self.name, &label);
        let (windows, opener) = (self.clone(), app.clone());
        let allowed = self.origin.clone();
        // A link the system did not open because too many are opening is said in this window (notice.rs).
        let (told_app, told, told_origin) = (app.clone(), label.clone(), self.origin.clone());
        let tell = move |text: &str| notice::tell(&told_app, &told, &told_origin, text);
        let tell_too = tell.clone();
        let started = self.started;
        let choice = window_theme::read(app);
        let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
            .title("KRNL OS")
            .inner_size(1280.0, 820.0)
            .min_inner_size(380.0, 560.0)
            .visible(false)
            .background_color(choice.ground());
        let builder = match &self.webview_dir {
            Some(dir) => builder.data_directory(dir.clone()),
            None => builder,
        };
        #[cfg(target_os = "macos")]
        let builder = match self.webview_store {
            Some(store) => builder.data_store_identifier(store),
            None => builder,
        };
        // On a Mac the page draws its own title bar under the traffic lights (spec 4.1).
        #[cfg(target_os = "macos")]
        let builder = {
            let (x, y) = window_drag::TRAFFIC_LIGHTS;
            builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(x, y))
        };
        let window = builder
            .initialization_script(choice.bootstrap(&self.origin))
            .initialization_script(&script)
            .initialization_script(navigation::link_script(&self.origin, &navigation::click_key(&self.token)))
            // The window stays on the core. A link elsewhere is not followed inside it, so no other
            // site ever runs where the launch token is.
            .on_navigation(move |url| {
                let ok = navigation::allow_navigation(url.as_str(), &allowed, |release| {
                    let opened = system_open::open_in_browser(release);
                    link_opened(opened, "the desktop release in the system browser", &tell);
                });
                if !ok {
                    tracing::info!("blocked navigation outside the core");
                }
                ok
            })
            // A link that opens in a new tab, or `window.open`. Another site opens in the system
            // browser and a page of the core in another window. This window stays where it is.
            .on_new_window(move |url, _| {
                match navigation::new_window(url.as_str(), &windows.origin, &navigation::click_key(&windows.token)) {
                    navigation::NewWindow::App => windows.open_later(&opener, url),
                    navigation::NewWindow::Browser(url) => {
                        link_opened(system_open::open_in_browser(&url), "a link in the system browser", &tell_too)
                    }
                    navigation::NewWindow::System(link) => {
                        let opened = system_open::open_in_system(&link);
                        link_opened(opened, "an email or phone link in the system", &tell_too)
                    }
                    navigation::NewWindow::Refused => tracing::info!("refused a new window that is not a web page"),
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .on_download(|_, event| refuse_download(&event))
            .on_page_load(move |w, payload| {
                page_loading(payload.event(), w.label(), |label| pages_gone(w.app_handle(), label));
                if payload.event() == PageLoadEvent::Finished {
                    tracing::info!(target: "krnl::timing", "window {} loaded at {} ms", w.label(), started.elapsed().as_millis());
                }
            })
            .build()?;
        choice.show(&window)?;
        Ok(())
    }

    /// Open another window once the event loop is free again, never inside the webview's own callback.
    fn open_later(self: &Arc<Self>, app: &tauri::AppHandle, url: tauri::Url) {
        let (windows, handle) = (self.clone(), app.clone());
        let queued = app.run_on_main_thread(move || {
            if let Err(error) = windows.open(&handle, url) {
                tracing::warn!(%error, "could not open another window");
            }
        });
        if let Err(error) = queued {
            tracing::warn!(%error, "could not open another window");
        }
    }

    /// Another window on the core's home page, as File > New Window opens it.
    fn open_new(self: &Arc<Self>, app: &tauri::AppHandle) {
        match format!("{}/", self.origin).parse() {
            Ok(url) => self.open_later(app, url),
            Err(error) => tracing::warn!(%error, "could not open another window"),
        }
    }
}

fn window_url(origin: &str, path: &str) -> Option<tauri::Url> {
    if !path.starts_with('/') {
        return None;
    }
    let core = tauri::Url::parse(origin).ok()?;
    let target = core.join(path).ok()?;
    (target.origin() == core.origin() && target.username().is_empty() && target.password().is_none()).then_some(target)
}

/// Open the core's page and show the app's first window on the main thread. Focus is best effort
/// on window managers that restrict it.
async fn show_in_window(handle: tauri::AppHandle, origin: String, path: String) -> bool {
    let Some(url) = window_url(&origin, &path) else { return false };
    let window = handle
        .get_webview_window("main-0")
        .or_else(|| handle.webview_windows().into_values().find(|window| window.label().starts_with("main-")));
    let Some(window) = window else { return false };
    let shown = window.clone();
    let (send, result) = tokio::sync::oneshot::channel();
    if window
        .run_on_main_thread(move || {
            if send.is_closed() {
                return;
            }
            // A sleeping page would load again at its old address as the window comes up.
            #[cfg(target_os = "macos")]
            asleep::forget(shown.label());
            let opened = shown.navigate(url).is_ok() && shown.show().is_ok();
            if opened {
                let _ = shown.unminimize();
                let _ = shown.set_focus();
            } else {
                tracing::warn!("could not show the MCP connection review");
            }
            let _ = send.send(opened);
        })
        .is_err()
    {
        return false;
    }
    result.await.unwrap_or(false)
}

/// The core's own async runtime, so a start that fails once the core is serving can stop it: dropping
/// this ends its tasks (the server, the scheduler), which lets go of the database, its lock and the
/// port. On Tauri's runtime they would run on until the process ends.
struct Core(Option<tokio::runtime::Runtime>);

impl Core {
    fn start() -> Result<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("krnl-core")
            .build()
            .context("starting the core's threads")?;
        Ok(Core(Some(runtime)))
    }

    fn block_on<F: std::future::Future>(&self, future: F) -> F::Output {
        self.runtime().block_on(future)
    }

    fn runtime(&self) -> &tokio::runtime::Runtime {
        self.0.as_ref().expect("the runtime goes only when the core is dropped")
    }

    fn handle(&self) -> tokio::runtime::Handle {
        self.runtime().handle().clone()
    }
}

/// How the core is made, kept so it can be made again on the same address and token when a move puts
/// another database in its place (krnl-api moves.rs).
#[derive(Clone)]
struct Maker {
    handle: tauri::AppHandle,
    profile: String,
    db: PathBuf,
    key: [u8; 32],
    ui: PathBuf,
    name: String,
    origin: String,
    /// Where the core was before its port moved, if it did (port.rs).
    moved_from: Option<String>,
    started: Instant,
    /// Settings, Connectors: one sidecar for the app's life, given to each core made.
    connectors: Arc<connectors::Host>,
}

impl Maker {
    fn app(&self, store: Store, token: Option<&str>) -> App {
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: self.name.clone(),
            email: String::new(),
        };
        let mut app = App::new(store, identity, Some(self.ui.clone()));
        app.started = self.started;
        if let Some(token) = token {
            app.token = token.to_owned();
        }
        // MCP clients on this computer (Claude Code, Codex) reach the core here, and every connection they
        // make is bound to this address (D7).
        app.set_mcp_origin(&self.origin);
        if let Some(from) = &self.moved_from {
            app.set_moved_from(from);
        }
        native_auth::install(&mut app);
        // Device Flow signs in with KRNL OS's own OAuth App, unless the build was given another App's
        // Client ID (docs/github.md).
        app.install_github_device(
            option_env!("KRNL_GITHUB_APP_CLIENT_ID"),
            option_env!("KRNL_GITHUB_APP_SLUG"),
            krnl_keys::GitHubEntry::new(&self.profile, &self.db),
            open_github_browser,
        );
        app.install_connectors(self.connectors.clone());
        let (opener_handle, opener_origin) = (self.handle.clone(), self.origin.clone());
        app.install_window_opener(move |path| show_in_window(opener_handle.clone(), opener_origin.clone(), path));
        // With the key the fence also holds the database's write lock, so nothing writes past it and a
        // move's copy is the last state (krnl-api hosted.rs).
        if let Err(error) = app.install_maintenance(self.key) {
            tracing::warn!("could not give the core its database key: {error:#}");
        }
        app
    }

    /// Open the database again, a moved copy put in place first.
    fn reopen(&self) -> Result<Store> {
        let lock = DbLock::take(&self.db)?;
        lock.check_interrupted()?;
        let lock = put_moved_copy_in_place(lock, &self.key);
        open_store(lock, &self.db, &self.key)
    }
}

/// How long a core being made again waits for the old one to let go of the database's lock.
const REOPEN_WAIT: std::time::Duration = std::time::Duration::from_secs(90);

/// Open the database again once the old core has let go of it: asked again while its lock is still held
/// (a request or task finishing with the old core), up to `REOPEN_WAIT`.
async fn reopen_when_free(maker: &Maker) -> Result<Store> {
    let deadline = tokio::time::Instant::now() + REOPEN_WAIT;
    loop {
        let made = maker.clone();
        let error = match tokio::task::spawn_blocking(move || made.reopen()).await {
            Ok(Ok(store)) => return Ok(store),
            Ok(Err(error)) => error,
            Err(error) => anyhow::anyhow!("the worker stopped: {error}"),
        };
        if tokio::time::Instant::now() >= deadline {
            return Err(error);
        }
        tracing::info!("[move] the database is not free yet ({error:#}); asking again");
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
}

/// Serve `app` until a move asks for the core again. Then stop it, let go of the database, put the moved
/// copy in place and serve a new core on the same port with the same launch token, so the windows and the
/// mover reach it as before, and reload the windows. Runs on the core's own runtime for as long as the
/// app does. Each core is served on `socket` too, krnld's way in (core_socket.rs).
async fn serve_moving(
    maker: Maker,
    mut app: Arc<App>,
    listener: tokio::net::TcpListener,
    socket: Option<core_socket::Bound>,
) {
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(_) => return,
    };
    let mut listener = Some(listener);
    while let Some(bound) = listener.take() {
        // Each core made renews the sidecar's workspace key; the last one's renewal ends with it.
        connectors::keep_key_fresh(&tokio::runtime::Handle::current(), &app);
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let mut task = match krnl_api::serve_on_until(app.clone(), bound, async {
            stopped.await.ok();
        }) {
            Ok((_, task)) => task,
            Err(error) => {
                tracing::error!("the core could not serve: {error:#}");
                return;
            }
        };
        app.start_moving_search();
        let mut on_socket = socket.as_ref().and_then(|s| s.serve(&app));
        tokio::select! {
            _ = &mut task => return,
            () = app.reload_requested() => {}
        }
        tracing::info!("[move] starting the core again to put the moved workspace in place");
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        app.begin_shutdown();
        stop.send(()).ok();
        if tokio::time::timeout_at(deadline, &mut task).await.is_err() {
            task.abort();
        }
        if let Some(on_socket) = on_socket.as_mut() {
            if tokio::time::timeout_at(deadline, &mut *on_socket).await.is_err() {
                on_socket.abort();
            }
        }
        app.finish_shutdown(deadline).await;
        let worker = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            worker.close_writes();
            worker.checkpoint()
        })
        .await;
        // The database and its lock go with the last hold on the core. A request or task still holding it
        // is waited for, and so is the lock, rather than failing the app while it lets go.
        let token = app.token.clone();
        let made = make_again(&maker.handle.state::<focus::Focus>(), app, || async {
            match reopen_when_free(&maker).await {
                Ok(store) => Some(Arc::new(maker.app(store, Some(&token)))),
                Err(error) => {
                    startup::fail(&maker.handle, Failure::from(error.context("opening the workspace after a move")));
                    None
                }
            }
        })
        .await;
        let Some(made) = made else { return };
        app = made;
        listener = match krnl_api::bind(port).await {
            Ok(l) => Some(l),
            Err(error) => {
                startup::fail(&maker.handle, Failure::from(error.context(format!("listening on port {port} again"))));
                None
            }
        };
        for window in maker.handle.webview_windows().into_values() {
            if window.label().starts_with("main-") {
                let _ = window.eval("window.location.reload()");
            }
        }
    }
}

impl Drop for Core {
    /// Runs only when a start fails: a core that started is kept in Tauri's state until the process
    /// exits, and the system lets go of its lock then. Here a task busy with the database gets a moment
    /// to finish, so the database is closed rather than cut off mid-write when the failed app exits. One
    /// that takes longer is left to run.
    fn drop(&mut self) {
        let Some(runtime) = self.0.take() else { return };
        // The wait blocks the thread, which tokio refuses inside async code: there it lets go at once.
        let in_async = tokio::runtime::Handle::try_current().is_ok();
        if in_async {
            runtime.shutdown_background();
        } else {
            runtime.shutdown_timeout(std::time::Duration::from_secs(5));
        }
        debug_assert!(!in_async, "the core was dropped inside async code, so its tasks had no moment to finish");
    }
}

/// How handing a link to the system went: the log hears it, and so does the person in the window (`tell`) when the
/// link was held back because too many are opening, so a click never vanishes without a word.
fn link_opened(opened: system_open::Opened, what: &str, tell: impl Fn(&str)) {
    match opened {
        system_open::Opened::Started => tracing::info!("opened {what}"),
        _ => tracing::warn!("could not open {what}"),
    }
    if let Some(text) = opened.notice() {
        tell(text);
    }
}

/// The window saves nothing itself, so every download it starts is refused. A file kept on the core is saved by
/// save_file.rs, and one the page made (a board's PNG, an export) by page_file.rs, so the page hears whether it was
/// saved.
fn refuse_download(event: &DownloadEvent<'_>) -> bool {
    if let DownloadEvent::Requested { .. } = event {
        tracing::warn!("refused a download in the window: files are saved through the app's commands");
    }
    false
}

/// A page starting to load in a window means the page before it went: what it began goes with it (`page_gone`).
fn page_loading(event: PageLoadEvent, label: &str, page_gone: impl FnOnce(&str)) {
    if event == PageLoadEvent::Started {
        page_gone(label);
    }
}

/// A window's page went: the remote homes' sockets it opened and the files it was saving go with it.
fn pages_gone(app: &tauri::AppHandle, label: &str) {
    remote_homes::page_gone(app, label);
    page_file::page_gone(app, label);
}

/// What a window's event means for the shell: its focus for the GitHub poller (focus.rs), and a window closed
/// takes its page's sockets and saves with it (`page_gone`). Each window says so for itself, so the order the
/// system sends focus and blur in does not matter.
fn window_event(focus: &focus::Focus, label: &str, event: &tauri::WindowEvent, page_gone: impl FnOnce(&str)) {
    match event {
        tauri::WindowEvent::Destroyed => {
            focus.changed(label, false);
            #[cfg(target_os = "macos")]
            asleep::forget(label);
            page_gone(label);
        }
        tauri::WindowEvent::Focused(focused) => focus.changed(label, *focused),
        _ => {}
    }
}

/// A move makes the core again (`serve_moving`). The old core hears nothing more about focus and is let go of,
/// so the database goes with its last hold, then the new one, if `make` makes it, is told which windows are in
/// front.
async fn make_again<S, F>(focus: &focus::Focus, old: Arc<S>, make: impl FnOnce() -> F) -> Option<Arc<S>>
where
    S: focus::Sink + 'static,
    F: std::future::Future<Output = Option<Arc<S>>>,
{
    focus.detach();
    drop(old);
    let made = make().await?;
    let sink: Arc<dyn focus::Sink> = made.clone();
    focus.attach(&sink);
    Some(made)
}

/// Open a fixed GitHub destination in the system browser. Signing in waits for the answer, off the UI thread,
/// so it can say when the browser did not open.
fn open_github_browser(url: &str) -> bool {
    system_open::open_in_browser_and_wait(url)
}

/// Everything from the shell being ready to the windows being open.
fn start(tauri_app: &mut tauri::App, windows: usize, started: Instant) -> Result<(), Failure> {
    tracing::info!(target: "krnl::timing", "shell ready at {} ms", started.elapsed().as_millis());
    let chosen = launch_profile()?;
    let profile = chosen.name().to_owned();
    let handle = tauri_app.handle().clone();
    let app_data = handle.path().app_data_dir().context("no app data folder")?;
    let data = chosen.data_dir(&app_data);
    std::fs::create_dir_all(&data)
        .with_context(|| format!("making {}", data.display()))
        .at(Step::Files(data.clone()))?;
    let given = arg("--db").map(PathBuf::from).unwrap_or_else(|| data.join("krnl.db"));
    chosen.check_database(&given, &app_data)?;
    tracing::info!("profile {profile}: data in {}, database {}", data.display(), given.display());
    let keys = KeySource::Keychain { profile: profile.clone() };
    if std::env::args().any(|a| a == "--restore-backup") {
        let name = arg("--restore-backup").context("--restore-backup needs a backup file name")?;
        let kept = local_backup::restore(&given, &keys, &name)?;
        println!("Restored {name}. Kept the previous database at {}", kept.display());
        handle.exit(0);
        return Ok(());
    }
    let Opened { db, store, key } = open_database(&given, &keys, started)?;
    if let Some(file) = arg("--import") {
        let email = arg("--as").context("--import needs --as EMAIL: which of the workspace's people you are")?;
        let report = krnl_import::import(&store, Path::new(&file), &email).at(Step::Files(PathBuf::from(&file)))?;
        print!("{report}");
        tracing::info!(target: "krnl::import", "moved in {} rows and {} files from {file}", report.rows(), report.files);
    }
    let resources = handle.path().resource_dir().ok();
    let bundled = resources.as_ref().map(|d| d.join("ui"));
    let ui = bundled.filter(|d| d.join("index.html").is_file()).or_else(|| {
        // Run from the source tree: the UI built next door.
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../hub/dist-desktop");
        dev.join("index.html").is_file().then_some(dev)
    });
    let ui = ui.context("the UI is not built: run `npm run build:desktop` in hub/")?;
    let name = os_name();
    let core = Core::start()?;
    let port::Listening { listener, port, moved } = core.block_on(port::listen(&db))?;
    let origin = format!("http://127.0.0.1:{port}");
    local_backup::install(&handle, &core.handle(), &origin, &db, key);
    if let Err(error) = window_theme::allow(&handle, &origin) {
        tracing::warn!(%error, "could not enable the native window theme");
    }
    if let Err(error) = update::allow(&handle, &origin) {
        tracing::warn!(%error, "could not enable looking for updates from the page");
    }
    if let Err(error) = window_drag::allow(&handle, &origin) {
        tracing::warn!(%error, "could not enable moving the window by its title row");
    }
    #[cfg(target_os = "macos")]
    if let Err(error) = asleep::install(&handle, &origin) {
        tracing::warn!(%error, "could not let the page of a window nobody sees sleep");
    }
    #[cfg(target_os = "linux")]
    if let Err(error) = native_auth::policy_install::allow(&handle, &origin) {
        tracing::warn!(%error, "could not enable installing the deletion policy");
    }
    // The first save of either kind looks for staging files a crash left, never the start (save_file.rs).
    let left = Arc::new(save_file::LeftBehind::default());
    if let Err(error) = save_file::install(&handle, &origin, left.clone()) {
        tracing::warn!(%error, "could not enable saving files");
    }
    if let Err(error) = page_file::install(&handle, &origin, left) {
        tracing::warn!(%error, "could not enable saving files the page makes");
    }
    // Settings, Connectors: the sidecar runs on the core's threads, and stops with the app (`main`).
    let connectors = connectors::host(&core.handle(), &profile, &db, &origin, resources);
    let maker = Maker {
        connectors: connectors.clone(),
        handle: handle.clone(),
        profile: profile.clone(),
        db: db.clone(),
        key,
        ui,
        name: name.clone(),
        origin: origin.clone(),
        moved_from: moved.map(|m| format!("http://127.0.0.1:{}", m.from)),
        started,
    };
    let app = Arc::new(maker.app(store, None));
    tell_focus(&handle, &app);
    if let Err(error) = remote_homes::install(&handle, &profile, &origin, &app.token, &db) {
        tracing::warn!(%error, "could not enable remote homes");
    }
    // krnld, the runner, for this core: started again if it ran with the app last time. It reaches the
    // core only through the core's socket.
    let socket = core_socket::bind_for(&db);
    let socket_path = socket.as_ref().map(|s| s.path().to_owned());
    if let Err(error) = local_runner::install(&handle, &origin, &db, &profile, socket_path.as_deref()) {
        tracing::warn!(%error, "could not enable running agents on this computer");
    }
    // The server runs until the core stops (`Core`), made again in place when a move asks.
    core.runtime().spawn(serve_moving(maker, app.clone(), listener, socket));
    tracing::info!(target: "krnl::timing", "core listening on {origin} at {} ms", started.elapsed().as_millis());
    #[cfg(feature = "smoke")]
    smoke::announce(&origin, &app.token);
    let home: tauri::Url = format!("{origin}/").parse().context("reading the core's address")?;
    let opener = Arc::new(Windows {
        origin,
        token: app.token.clone(),
        name,
        started,
        next: AtomicUsize::new(0),
        webview_dir: chosen.webview_dir(&app_data),
        webview_store: chosen.webview_store(),
    });
    for _ in 0..windows {
        opener.open(&handle, home.clone())?;
    }
    // Kept only now: a failure before this lets go of the core, the database and its locks. The core's
    // runtime holds the app (`serve_moving`), so a move can make it again.
    drop(app);
    tauri_app.manage(opener);
    tauri_app.manage(connectors);
    tauri_app.manage(core);
    let asked = std::env::args().any(|a| a == update::ASKED);
    if update::wanted(chosen.is_person(), asked) {
        update::look_in_background(handle);
    } else {
        tracing::info!(target: "krnl::update", "update: not looked for, as the profile {profile} is not your own");
    }
    Ok(())
}

/// The core hears which windows are in front from now on, for its GitHub poller (src/focus.rs).
fn tell_focus(handle: &tauri::AppHandle, app: &Arc<App>) {
    let sink: Arc<dyn focus::Sink> = app.clone();
    handle.state::<focus::Focus>().attach(&sink);
}

/// Stops the connectors sidecar before the app exits, so it is never left running on its own.
fn stop_connectors(handle: &tauri::AppHandle) {
    let (Some(host), Some(core)) = (handle.try_state::<Arc<connectors::Host>>(), handle.try_state::<Core>()) else {
        return;
    };
    core.block_on(host.shutdown());
}

fn main() -> Result<()> {
    let started = Instant::now();
    #[cfg(target_os = "macos")]
    macos::ignore_saved_state();
    krnl_api::limit_heaps();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let windows: usize = arg("--windows").map(|n| n.parse()).transpose()?.unwrap_or(1).max(1);

    let shell = tauri::Builder::default();
    let shell = if cfg!(target_os = "macos") { shell.menu(menu::build).on_menu_event(menu::handle) } else { shell };
    #[cfg(target_os = "macos")]
    let shell = shell.on_web_content_process_terminate(asleep::ended);
    let app = shell
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(focus::Focus::default())
        .manage(update::Updates::default())
        .invoke_handler(tauri::generate_handler![
            remote_homes::remote_home_save,
            remote_homes::remote_home_sign_in,
            remote_homes::remote_home_sign_in_cancel,
            remote_homes::remote_home_redeem,
            remote_homes::remote_home_forget,
            remote_homes::remote_home_status,
            remote_homes::remote_home_runner,
            remote_homes::remote_home_probe,
            remote_homes::remote_home_fetch,
            remote_homes::remote_home_cancel,
            remote_homes::remote_home_broadcast,
            remote_homes::remote_home_socket_open,
            remote_homes::remote_home_socket_next,
            remote_homes::remote_home_socket_send,
            remote_homes::remote_home_socket_close,
            remote_homes::remote_home_move,
            remote_homes::remote_home_move_status,
            remote_homes::remote_home_move_cancel,
            remote_homes::remote_home_move_finish,
            remote_homes::remote_home_move_interrupted,
            remote_homes::remote_home_move_resume,
            remote_homes::cloud_sign_in,
            remote_homes::cloud_sign_in_cancel,
            remote_homes::cloud_account,
            remote_homes::cloud_sign_out,
            remote_homes::cloud_home_save,
            remote_homes::cloud_open,
            #[cfg(target_os = "linux")]
            native_auth::policy_install::install_deletion_policy,
            save_file::save_core_file,
            page_file::save_page_file_begin,
            page_file::save_page_file_write,
            page_file::save_page_file_finish,
            page_file::save_page_file_cancel,
            page_file::save_page_file_show,
            window_theme::remember_theme,
            #[cfg(target_os = "macos")]
            asleep::window_sleep,
            #[cfg(target_os = "macos")]
            asleep::window_slept,
            #[cfg(target_os = "macos")]
            asleep::window_woken,
            update::update_status,
            update::look_for_update,
            update::restart_to_update,
            local_backup::local_backup,
            local_runner::local_runner_status,
            local_runner::local_runner_start,
            local_runner::local_runner_stop,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Focused(true) = event {
                window.state::<update::Updates>().window_in_front();
            }
            window_event(&window.state::<focus::Focus>(), window.label(), event, |label| {
                pages_gone(window.app_handle(), label)
            })
        })
        .setup(move |tauri_app| {
            // Never an error back to Tauri: it would panic, and the app would vanish without a word.
            if let Err(failure) = start(tauri_app, windows, started) {
                startup::fail(tauri_app.handle(), failure);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .context("building the app")?;
    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            local_runner::on_exit(handle);
            stop_connectors(handle);
            #[cfg(target_os = "macos")]
            update::on_exit(handle);
        }
        startup::on_event(handle, &event)
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use startup::notice;

    #[test]
    fn the_launch_script_names_the_platform_and_runs_only_on_the_core() {
        let script = token_script("http://127.0.0.1:4321", "tok", "Maya", "main-0");
        assert!(script.starts_with(r#"if (window.location.origin === "http://127.0.0.1:4321")"#));
        assert!(script.contains(&format!(r#""platform":"{}""#, window_drag::PLATFORM)));
        assert!(script.contains(r#""windowLabel":"main-0""#));
    }

    /// The core, as the shell's focus sees it: what it heard.
    #[derive(Default)]
    struct Heard(std::sync::Mutex<Vec<(String, bool)>>);

    impl focus::Sink for Heard {
        fn focus(&self, window: &str, focused: bool) {
            self.0.lock().unwrap().push((window.to_owned(), focused));
        }
    }

    impl Heard {
        fn take(&self) -> Vec<(String, bool)> {
            std::mem::take(&mut self.0.lock().unwrap())
        }
    }

    fn said(list: &[(&str, bool)]) -> Vec<(String, bool)> {
        list.iter().map(|(w, f)| (w.to_string(), *f)).collect()
    }

    #[test]
    fn a_windows_focus_reaches_the_core_and_a_window_closed_takes_its_page_with_it() {
        let focus = focus::Focus::default();
        let core = Arc::new(Heard::default());
        let sink: Arc<dyn focus::Sink> = core.clone();
        focus.attach(&sink);
        core.take();
        let gone = std::cell::RefCell::new(Vec::<String>::new());
        let note = |label: &str| gone.borrow_mut().push(label.to_owned());
        window_event(&focus, "main-0", &tauri::WindowEvent::Focused(true), note);
        window_event(&focus, "main-0", &tauri::WindowEvent::Focused(false), note);
        window_event(&focus, "main-1", &tauri::WindowEvent::Focused(true), note);
        window_event(&focus, "main-1", &tauri::WindowEvent::Moved(tauri::PhysicalPosition::new(4, 2)), note);
        assert!(gone.borrow().is_empty(), "only a window closed takes its page");
        // A window closed while in front is no longer in front, and its page's sockets and saves go.
        window_event(&focus, "main-1", &tauri::WindowEvent::Destroyed, note);
        assert_eq!(core.take(), said(&[("main-0", true), ("main-0", false), ("main-1", true), ("main-1", false)]));
        assert_eq!(*gone.borrow(), ["main-1"]);
    }

    #[test]
    fn a_page_starting_to_load_lets_go_of_what_the_page_before_it_began() {
        let mut gone = Vec::new();
        page_loading(PageLoadEvent::Finished, "main-0", |label| gone.push(label.to_owned()));
        assert!(gone.is_empty());
        page_loading(PageLoadEvent::Started, "main-0", |label| gone.push(label.to_owned()));
        assert_eq!(gone, ["main-0"]);
        // What goes is the page's saves: a save the page before began is over (page_file.rs).
        let dir = Scratch::new("page-load");
        let files = page_file::PageFiles::default();
        let id = files.begin(files.page("main-0"), Some(dir.path().to_owned()), "a.png", 1).unwrap();
        page_loading(PageLoadEvent::Started, "main-0", |label| files.close_window(label));
        assert_eq!(files.write("main-0", id, b"a").unwrap_err(), page_file::INTERRUPTED);
    }

    #[test]
    fn the_window_never_downloads_anything_itself() {
        let url: tauri::Url = "http://127.0.0.1:4321/board.png".parse().unwrap();
        let mut destination = PathBuf::from("/tmp/board.png");
        assert!(!refuse_download(&DownloadEvent::Requested { url: url.clone(), destination: &mut destination }));
        assert!(!refuse_download(&DownloadEvent::Finished { url, path: None, success: true }));
    }

    #[test]
    fn only_a_link_held_back_by_the_limit_is_said_in_the_window() {
        let told = std::cell::RefCell::new(Vec::<String>::new());
        let tell = |text: &str| told.borrow_mut().push(text.to_owned());
        link_opened(system_open::Opened::Started, "a link", tell);
        link_opened(system_open::Opened::Failed, "a link", tell);
        assert!(told.borrow().is_empty());
        link_opened(system_open::Opened::Busy, "a link", tell);
        assert_eq!(*told.borrow(), [system_open::TOO_MANY_LINKS]);
    }

    #[test]
    fn a_core_made_again_after_a_move_hears_focus_and_the_old_one_is_let_go_of() {
        let focus = focus::Focus::default();
        let old = Arc::new(Heard::default());
        let sink: Arc<dyn focus::Sink> = old.clone();
        focus.attach(&sink);
        drop(sink);
        focus.changed("main-0", true);
        old.take();
        let gone = Arc::downgrade(&old);
        let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let made = runtime.block_on(make_again(&focus, old, || async {
            // The old core is let go of before the new one is made, so the database's lock is free.
            assert!(gone.upgrade().is_none(), "the old core was still held while the new one was made");
            Some(Arc::new(Heard::default()))
        }));
        let made = made.unwrap();
        assert_eq!(made.take(), said(&[("main-0", true)]), "the new core was not told which window is in front");
        focus.changed("main-0", false);
        assert_eq!(made.take(), said(&[("main-0", false)]));
        // A core that could not be made again: the one before is let go of all the same, and hears no more.
        let before = Arc::downgrade(&made);
        let failed = runtime.block_on(make_again(&focus, made, || async { None::<Arc<Heard>> }));
        assert!(failed.is_none());
        assert!(before.upgrade().is_none(), "the shell held the core");
        // With no core, a window coming to the front goes nowhere, and nothing panics.
        focus.changed("main-0", true);
    }

    #[test]
    fn mcp_handoff_window_navigation_stays_on_the_core() {
        let origin = "http://127.0.0.1:12345";
        let to = window_url(origin, "/connect/mcp#review-mcp=request-id").unwrap();
        assert_eq!(to.path(), "/connect/mcp");
        assert_eq!(to.fragment(), Some("review-mcp=request-id"));
        for path in ["https://example.test", "//example.test/connect/mcp", r"/\example.test", "//user@127.0.0.1:12345"]
        {
            assert!(window_url(origin, path).is_none());
        }
    }

    /// A folder of a test's own in the temp folder, removed with everything in it when dropped.
    pub(crate) struct Scratch(PathBuf);

    impl Scratch {
        pub(crate) fn new(name: &str) -> Self {
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("krnl-desktop-{}-{name}-{nanos}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Scratch(dir)
        }

        pub(crate) fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            #[cfg(unix)]
            let_in(&self.0);
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// Gives back the permissions a test took from the folders under `path`, so they can be removed.
    #[cfg(unix)]
    fn let_in(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        if path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
            for entry in std::fs::read_dir(path).into_iter().flatten().flatten() {
                let_in(&entry.path());
            }
        }
    }

    /// A database path, `krnl.db` in a scratch folder that goes when the first is dropped.
    fn temp_db(name: &str) -> (Scratch, PathBuf) {
        let dir = Scratch::new(name);
        let db = dir.path().join("krnl.db");
        (dir, db)
    }

    /// Whether the system kept this account out (`tried` failed). Root is let in everywhere, and then
    /// `test` says on stderr, which the test harness leaves alone, that it checked nothing.
    #[cfg(unix)]
    fn kept_out<T>(test: &str, tried: std::io::Result<T>) -> bool {
        use std::io::Write;
        if tried.is_ok() {
            let _ = writeln!(
                std::io::stderr(),
                "{test}: checked nothing, as this account (root?) opens files and folders it has no permission to"
            );
        }
        tried.is_err()
    }

    /// The `n`th of a few test keys.
    fn key(n: u8) -> KeySource {
        KeySource::Hex(format!("{n:02x}").repeat(32))
    }

    fn open(db: &Path, n: u8) -> Result<Opened, Failure> {
        open_database(db, &key(n), Instant::now())
    }

    /// The dialog's title and message when opening `db` with key `n` fails.
    fn refused(db: &Path, n: u8) -> startup::Notice {
        let failure = open(db, n).err().expect("the database opened");
        notice(&failure, None)
    }

    #[test]
    fn a_database_from_a_newer_build_says_to_update_or_move_it() {
        let (_dir, named) = temp_db("newer-name");
        let opened = open(&named, 1).unwrap();
        opened
            .store
            .write(|w| {
                Ok(w.conn().execute("insert into migrations (name, at) values ('later/001-something', 0)", [])?)
            })
            .unwrap();
        drop(opened);
        let n = refused(&named, 1);
        assert_eq!(n.title, "This database needs a newer version of KRNL OS");
        assert!(n.message.contains("Install the latest version of KRNL OS"), "{}", n.message);
        let real = krnl_keys::real_path(&named).unwrap();
        assert!(n.message.contains(&format!("The database is {}.", real.display())), "{}", n.message);
        assert!(n.message.contains("whose name starts with \"krnl.db\""), "{}", n.message);
        assert!(n.message.contains("which this build does not know"), "{}", n.message);

        let (_dir, counted) = temp_db("newer-count");
        let opened = open(&counted, 1).unwrap();
        opened.store.write(|w| Ok(w.conn().execute_batch("pragma user_version = 4")?)).unwrap();
        drop(opened);
        assert_eq!(refused(&counted, 1).title, "This database needs a newer version of KRNL OS");
    }

    /// Says something only on a computer with more processors than that.
    #[test]
    fn the_apps_store_keeps_few_readers() {
        let (_dir, db) = temp_db("readers");
        assert!(open(&db, 1).unwrap().store.readers() <= READERS);
    }

    #[test]
    fn a_database_another_copy_holds_says_so() {
        let (_dir, db) = temp_db("held");
        let _held = open(&db, 2).unwrap();
        assert_eq!(refused(&db, 2).title, "KRNL OS is already open");
    }

    #[test]
    fn desktop_refuses_an_interrupted_replacement() {
        let (_dir, db) = temp_db("interrupted");
        drop(open(&db, 2).unwrap());
        let before = std::fs::read(&db).unwrap();
        std::fs::write(krnl_store::import_sentinel(&db), b"{}").unwrap();
        assert!(open(&db, 2).is_err());
        assert_eq!(std::fs::read(&db).unwrap(), before);
    }

    #[test]
    fn a_key_that_does_not_open_the_database_says_so() {
        let (_dir, db) = temp_db("wrong-key");
        drop(open(&db, 3).unwrap());
        let n = refused(&db, 4);
        assert_eq!(n.title, "The key on this computer doesn't open your database");
        assert!(
            n.message.contains("KRNL OS can't open this copy here, and nothing in it has been changed"),
            "{}",
            n.message
        );
        assert!(n.message.contains("To start again, move the database to another folder"), "{}", n.message);
    }

    #[test]
    fn a_key_that_cant_be_had_is_told_as_the_keychains() {
        let (_dir, db) = temp_db("no-key");
        let failure =
            open_database(&db, &KeySource::Hex("not hex".into()), Instant::now()).err().expect("opened without a key");
        assert_eq!(notice(&failure, None).title, "KRNL OS couldn't get your database key");
    }

    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "the core was dropped inside async code")]
    fn the_core_is_never_dropped_inside_async_code() {
        let core = Core::start().unwrap();
        let outer = tokio::runtime::Builder::new_current_thread().build().unwrap();
        outer.block_on(async move { drop(core) });
    }

    /// Names the database `keyless_launch` opens.
    #[cfg(target_os = "linux")]
    const KEYLESS: &str = "KRNL_TEST_KEYLESS_DB";

    #[cfg(target_os = "linux")]
    #[test]
    fn a_database_whose_key_is_nowhere_says_so() {
        let (_dir, db) = temp_db("keyless");
        // Its key given here, so it is kept nowhere: not in a key store, not beside it.
        drop(open(&db, 7).unwrap());
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "tests::keyless_launch", "--ignored", "--nocapture"])
            .env(KEYLESS, &db)
            // A bus that isn't there: krnl-keys finds no keyring to ask, so this account's is never asked.
            .env("DBUS_SESSION_BUS_ADDRESS", "unix:path=/nonexistent/krnl-desktop-test-bus")
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{said}\n{}", String::from_utf8_lossy(&out.stderr));
        assert!(said.contains("1 passed"), "keyless_launch did not run: {said}");
    }

    /// A launch on the database `KEYLESS` names with the key store out of reach, as
    /// `a_database_whose_key_is_nowhere_says_so` runs it.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "run by a_database_whose_key_is_nowhere_says_so, with no session bus"]
    fn keyless_launch() {
        let Ok(db) = std::env::var(KEYLESS) else { return };
        let keys = KeySource::Keychain { profile: "test-keyless".into() };
        let failure = open_database(Path::new(&db), &keys, Instant::now()).err().expect("opened with no key");
        let n = notice(&failure, None);
        assert_eq!(n.title, "KRNL OS can't find the key for your database", "{:#}", failure.error);
        assert!(n.message.contains("this computer's keyring, where it may be kept, isn't running"), "{}", n.message);
        let real = krnl_keys::real_path(Path::new(&db)).unwrap();
        assert!(n.message.contains(&format!("The database is {}.", real.display())), "{}", n.message);
    }

    #[test]
    fn files_that_dont_add_up_are_not_blamed_on_the_keychain() {
        let (_dir, db) = temp_db("lone-log");
        std::fs::write(&db, "").unwrap();
        std::fs::write(db.with_file_name("krnl.db-wal"), "pages").unwrap();
        let failure = open(&db, 5).err().expect("opened an empty file beside a log");
        let n = notice(&failure, Some(Path::new("/logs/startup.log")));
        assert_eq!(n.title, "Your database is incomplete");
        assert!(n.message.contains("next to it whose names start with \"krnl.db\""), "{}", n.message);
        assert!(!n.message.contains("SQLite") && !n.message.contains("try once more"), "{}", n.message);
    }

    #[test]
    fn a_database_in_a_folder_that_isnt_there_says_so() {
        let dir = Scratch::new("no-folder");
        let db = dir.path().join("not-there").join("krnl.db");
        let n = refused(&db, 9);
        assert_eq!(n.title, "The folder for your database isn't there");
        let folder = dir.path().join("not-there");
        assert!(
            n.message.contains(&format!("a database in {}, and there is no such folder", folder.display())),
            "{}",
            n.message
        );
        assert!(!n.message.contains("try once more"), "{}", n.message);
    }

    #[cfg(unix)]
    #[test]
    fn a_database_the_account_cant_read_says_so() {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, db) = temp_db("unreadable");
        drop(open(&db, 6).unwrap());
        std::fs::set_permissions(&db, std::fs::Permissions::from_mode(0o000)).unwrap();
        if kept_out("a_database_the_account_cant_read_says_so", std::fs::File::open(&db)) {
            let n = refused(&db, 6);
            assert_eq!(n.title, "KRNL OS isn't allowed to open a file it needs");
            // The path the app was given, not its real one: on a Mac the temporary folder is behind a link.
            assert!(n.message.contains(&format!("change {}, or the folder it is in", db.display())), "{}", n.message);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_whose_folder_the_account_cant_change_names_the_link() {
        use std::os::unix::fs::PermissionsExt;
        let dir = Scratch::new("link-folder");
        let (real, links) = (dir.path().join("real"), dir.path().join("links"));
        std::fs::create_dir(&real).unwrap();
        std::fs::create_dir(&links).unwrap();
        drop(open(&real.join("krnl.db"), 10).unwrap());
        let link = links.join("krnl.db");
        std::os::unix::fs::symlink(real.join("krnl.db"), &link).unwrap();
        std::fs::set_permissions(&links, std::fs::Permissions::from_mode(0o555)).unwrap();
        // The link's own lock is made beside it, in the folder the account can't change.
        if kept_out(
            "a_link_whose_folder_the_account_cant_change_names_the_link",
            std::fs::File::create(links.join("probe")),
        ) {
            let n = refused(&link, 10);
            assert_eq!(n.title, "KRNL OS isn't allowed to open a file it needs");
            assert!(n.message.contains(&format!("change {}, or the folder it is in", link.display())), "{}", n.message);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_the_account_cant_open_says_so() {
        use std::os::unix::fs::PermissionsExt;
        let dir = Scratch::new("closed-folder");
        let closed = dir.path().join("closed");
        std::fs::create_dir(&closed).unwrap();
        std::fs::set_permissions(&closed, std::fs::Permissions::from_mode(0o000)).unwrap();
        if kept_out("a_folder_the_account_cant_open_says_so", std::fs::read_dir(&closed)) {
            let db = closed.join("krnl.db");
            let n = refused(&db, 8);
            assert_eq!(n.title, "KRNL OS isn't allowed to open a file it needs");
            assert!(n.message.contains(&format!("change {}, or the folder it is in", db.display())), "{}", n.message);
        }
    }
}
