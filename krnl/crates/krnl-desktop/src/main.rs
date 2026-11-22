//! KRNL OS on the desktop. It opens the encrypted database with the key from the OS keychain,
//! starts the core on 127.0.0.1 at a free port, and opens a window on it. The window is the same
//! React UI as the hosted app, given the core's launch token before any page script runs.
//!
//!   krnl-desktop [--windows N] [--db PATH] [--import FILE --as EMAIL]
//!
//! `--import` moves a workspace exported from os.krnl.studio into the database before the window
//! opens (krnl-import), as the person with that email, and prints what went where.
//!
//! The UI talks to the core the way it talks to today's backend. Native appearance and archive
//! selection are scoped to this launch's loopback origin and main windows.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// The launch token opens the whole core to whoever holds it, so the build that can print it is never
// one that ships.
#[cfg(all(feature = "smoke", not(debug_assertions)))]
compile_error!("the `smoke` feature prints the launch token: it is for the smoke test's debug builds, never a release");

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result};
use krnl_api::{sync_control, App, Identity};
use krnl_keys::{KeySource, WalkProfile};
use krnl_store::{DbLock, Store};
use krnl_sync::net::Net;
use startup::{At, Failure, Step};
use tauri::webview::PageLoadEvent;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "macos")]
mod macos;
mod menu;
mod native_auth;
mod startup;
mod update;
mod walk_profile;
mod window_archive_picker;
mod window_theme;

// The window serves exactly one person, the one whose profile this is: a core that signs others in
// is for the side-by-side check only (krnl-api's `test-identities` feature).
const _: () =
    assert!(!krnl_api::SERVES_TEST_PEOPLE, "krnl-desktop must not be built with krnl-api's test-identities feature");

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

/// The smoke test's launch (krnl/tools/smoke.mjs), compiled only into a debug build with the `smoke`
/// feature, and only when asked for: `--smoke PROFILE`. It keeps the database key under that keychain
/// profile rather than the person's, refuses to start without `--db`, and prints the core's address
/// and launch token for the test. Launched without `--smoke`, the build behaves as the app ships.
#[cfg(feature = "smoke")]
mod smoke {
    use anyhow::{ensure, Result};

    pub fn profile() -> Result<Option<String>> {
        if !std::env::args().any(|a| a == "--smoke") {
            return Ok(None);
        }
        // A `--smoke` with no profile after it is refused below, never taken as an ordinary launch.
        let profile = super::arg("--smoke").unwrap_or_default();
        let named = profile
            .strip_prefix("smoke-")
            .is_some_and(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_alphanumeric()));
        ensure!(named, "--smoke takes a keychain profile named smoke-<letters and digits>");
        ensure!(super::arg("--db").is_some(), "--smoke needs --db, so a smoke launch never opens your own database");
        Ok(Some(profile))
    }

    pub fn announce(origin: &str, token: &str) {
        if super::arg("--smoke").is_some() {
            println!("{}", serde_json::json!({ "url": origin, "token": token }));
        }
    }
}

/// The keychain profile the database key is kept under: the person's, or a smoke launch's own.
fn key_profile() -> Result<String> {
    #[cfg(feature = "smoke")]
    if let Some(profile) = smoke::profile()? {
        return Ok(profile);
    }
    Ok("default".into())
}

/// The file `DbLock` locks for the database at `db`.
fn lock_file(db: &Path) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(".krnl-lock");
    PathBuf::from(name)
}

/// The lock on a link's own name, held as long as the app runs.
struct LinkLock(#[allow(dead_code)] DbLock);

struct Opened {
    /// The database's real path, every link resolved.
    db: PathBuf,
    store: Store,
    /// Held when the database was named through a link.
    link: Option<LinkLock>,
}

/// Opens the database at `given` under its lock, with its key from `keys`.
#[cfg(test)]
fn open_database(given: &Path, keys: &KeySource, started: Instant) -> Result<Opened, Failure> {
    open_database_with(given, started, |db| krnl_keys::database_key_for(keys, db))
}

fn open_database_with(
    given: &Path,
    started: Instant,
    key: impl FnOnce(&Path) -> Result<[u8; 32]>,
) -> Result<Opened, Failure> {
    let found = |path: &Path| krnl_keys::real_path(path).at(Step::Find(given.to_owned()));
    // One path for the lock, the key and the store, so two names for one file (a link) share a lock.
    let db = found(given)?;
    // The lock comes first: two launches at once must not both make a key.
    let lock = DbLock::take(&db).at(Step::Lock(db.clone()))?;
    // krnl-serve locks the name it is given (KOB-243), so a link is locked under its own name too.
    let link = if found(&lock_file(given))? != found(&lock_file(&db))? {
        Some(LinkLock(DbLock::take(given).at(Step::Lock(given.to_owned()))?))
    } else {
        None
    };
    // The key's step checks the files too; a database whose files don't add up fails here instead,
    // so that step fails only for the keychain.
    krnl_keys::database_is_new(&db).at(Step::Files(db.clone()))?;
    let key = key(&db).at(Step::Key(db.clone()))?;
    tracing::info!(target: "krnl::timing", "key from the keychain at {} ms", started.elapsed().as_millis());
    let store = Store::open_locked(lock, &db, &key)
        .with_context(|| format!("opening {}", db.display()))
        .at(Step::Open(db.clone()))?;
    tracing::info!(target: "krnl::timing", "database open at {} ms ({})", started.elapsed().as_millis(), db.display());
    Ok(Opened { db, store, link })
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

/// The script every page of the window runs first: the launch token, for this origin only.
fn token_script(origin: &str, token: &str, name: &str, walk: Option<&WalkProfile>) -> String {
    let mut local = serde_json::json!({ "token": token, "name": name });
    if let Some(profile) = walk {
        local["walkProfile"] = profile.name().into();
    }
    format!("if (window.location.origin === {}) {{ Object.defineProperty(window, '__KRNL_LOCAL__', {{ value: Object.freeze({local}), configurable: false }}); }}", serde_json::to_string(origin).unwrap())
}

fn open_window(
    app: &tauri::AppHandle,
    n: usize,
    origin: &str,
    script: &str,
    walk: Option<&WalkProfile>,
    started: Instant,
) -> Result<()> {
    let url: tauri::Url = format!("{origin}/").parse()?;
    let allowed = origin.to_owned();
    WebviewWindowBuilder::new(app, format!("main-{n}"), WebviewUrl::External(url))
        .title(walk_profile::title(walk))
        // WebKit's persistent store is owned by the bundle, not by an individual walk profile.
        .incognito(walk.is_some())
        .inner_size(1280.0, 820.0)
        .min_inner_size(380.0, 560.0)
        .initialization_script(script)
        // The window stays on the core. A link elsewhere is not followed inside it, so no other
        // site ever runs where the launch token is.
        .on_navigation(move |url| {
            let ok = url.as_str().starts_with(&format!("{allowed}/"));
            if !ok {
                tracing::info!("blocked navigation outside the core");
            }
            ok
        })
        .on_page_load(move |w, payload| {
            if payload.event() == PageLoadEvent::Finished {
                tracing::info!(target: "krnl::timing", "window {} loaded at {} ms", w.label(), started.elapsed().as_millis());
            }
        })
        .build()?;
    Ok(())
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
struct Core {
    runtime: Option<tokio::runtime::Runtime>,
    sync: Option<Arc<sync_control::Control>>,
}

impl Core {
    fn start() -> Result<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_name("krnl-core")
            .build()
            .context("starting the core's threads")?;
        Ok(Self { runtime: Some(runtime), sync: None })
    }

    fn block_on<F: std::future::Future>(&self, future: F) -> F::Output {
        self.runtime.as_ref().expect("the runtime goes only when the core is dropped").block_on(future)
    }

    fn stop_sync(&self) {
        if let Some(control) = &self.sync {
            if let Err(error) = self.block_on(control.shutdown()) {
                tracing::warn!(%error, "could not stop the sync profile");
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
        if tokio::runtime::Handle::try_current().is_err() {
            self.stop_sync();
        }
        let Some(runtime) = self.runtime.take() else { return };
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

/// Listen on the port this database used last time, so the window keeps its origin and with it
/// everything the UI saved in the browser storage (the theme, view choices, unsent drafts), and MCP
/// connections keep their address. Only when that port is taken does it move to a new one, and
/// remember that.
async fn listen(db: &Path) -> Result<(tokio::net::TcpListener, u16), Failure> {
    let mut name = db.as_os_str().to_owned();
    name.push(".port");
    let file = PathBuf::from(name);
    let last: Option<u16> = std::fs::read_to_string(&file).ok().and_then(|p| p.trim().parse().ok());
    let listener = match last {
        Some(p) => match krnl_api::bind(p).await {
            Ok(l) => l,
            Err(_) => krnl_api::bind(0).await?,
        },
        None => krnl_api::bind(0).await?,
    };
    let port = listener.local_addr().context("reading the port the core listens on")?.port();
    if last != Some(port) {
        std::fs::write(&file, port.to_string())
            .with_context(|| format!("saving the port in {}", file.display()))
            .at(Step::Files(file.clone()))?;
    }
    Ok((listener, port))
}

/// Native GitHub opens only fixed github.com destinations selected by krnl-api.
fn open_github_browser(url: &'static str) -> bool {
    #[cfg(target_os = "macos")]
    let command = std::process::Command::new("/usr/bin/open").arg(url).status();
    #[cfg(target_os = "linux")]
    let command = std::process::Command::new("xdg-open").arg(url).status();
    #[cfg(target_os = "windows")]
    let command = std::process::Command::new("rundll32.exe").args(["url.dll,FileProtocolHandler", url]).status();
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    let command: std::io::Result<std::process::ExitStatus> = Err(std::io::ErrorKind::Unsupported.into());
    command.is_ok_and(|status| status.success())
}

struct WalkShell {
    profile: WalkProfile,
    data: PathBuf,
    options: walk_profile::Options,
}

enum SyncProfile<'a> {
    Standard(&'a str),
    Walk(&'a WalkShell),
}

impl SyncProfile<'_> {
    fn network(&self, standard_rollout: impl FnOnce() -> bool) -> (Net, bool) {
        match self {
            Self::Standard(_) => (Net::default(), standard_rollout()),
            Self::Walk(walk) => (Net::loopback(), walk.options.sync),
        }
    }

    fn root_keys(&self, directory: &Path) -> Result<KeySource> {
        match self {
            Self::Standard(profile) => Ok(KeySource::Keychain { profile: (*profile).to_owned() }),
            Self::Walk(walk) => {
                anyhow::ensure!(
                    directory == sync_control::profile_dir(&walk.data.join("krnl.db")),
                    "sync attempted to open a directory outside the walk profile"
                );
                Ok(walk.profile.key_source())
            }
        }
    }
}

#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
enum Publication {
    Standard(PathBuf),
    Walk { config: PathBuf, directory: PathBuf },
}

#[cfg(unix)]
fn publication_for(walk: Option<&WalkShell>, standard: impl FnOnce() -> Option<String>) -> Result<Option<Publication>> {
    match walk {
        None => Ok(standard().map(|path| Publication::Standard(path.into()))),
        Some(walk) if walk.options.tunnel => {
            let (config, directory) = walk_profile::ingress_paths(&walk.data)?;
            Ok(Some(Publication::Walk { config, directory }))
        }
        Some(_) => Ok(None),
    }
}

fn open_profile_database(
    walk: Option<&WalkShell>,
    standard: impl FnOnce() -> Result<(PathBuf, String), Failure>,
    started: Instant,
    key: impl FnOnce(&KeySource, &Path) -> Result<[u8; 32]>,
) -> Result<(Opened, String), Failure> {
    let (given, keys) = match walk {
        Some(walk) => (walk.data.join("krnl.db"), walk.profile.key_source()),
        None => {
            let (given, profile) = standard()?;
            (given, KeySource::Keychain { profile })
        }
    };
    let opened = open_database_with(&given, started, |db| key(&keys, db))?;
    let KeySource::Keychain { profile } = keys else { unreachable!() };
    Ok((opened, profile))
}

struct Running {
    core: Core,
    app: Arc<App>,
    origin: String,
    name: String,
}

fn start_core(
    store: Store,
    ui: Option<PathBuf>,
    started: Instant,
    profile: SyncProfile<'_>,
    root_keys: impl FnOnce(KeySource, &Path) -> Result<KeySource>,
    configure: impl FnOnce(&mut App, &str),
    before_serve: impl FnOnce(&Core, &Arc<sync_control::Control>) -> Result<()>,
) -> Result<Running, Failure> {
    let identity =
        Identity { token_identifier: format!("local|{}", store.device()), name: os_name(), email: String::new() };
    let name = identity.name.clone();
    let mut core = Core::start()?;
    let (listener, port) = core.block_on(listen(store.path()))?;
    let origin = format!("http://127.0.0.1:{port}");
    let mut app = sync_control::build_app(store, identity, ui, |dir, create| {
        let keys = root_keys(profile.root_keys(dir)?, dir)?;
        sync_control::device_root(&keys, dir, create)
    })?;
    app.started = started;
    // MCP connections on this computer are bound to this address (D7).
    app.set_mcp_origin(&origin);
    configure(&mut app, &origin);
    let app = Arc::new(app);
    // The server task runs until the core stops (`Core`); its handle is not needed.
    let (network, rollout) = profile.network(sync_control::rollout_enabled);
    let control = core.block_on(sync_control::Control::open(app.clone(), network, true, rollout))?;
    core.sync = Some(control.clone());
    before_serve(&core, &control)?;
    core.block_on(async { control.serve_on(listener) })?;
    tracing::info!(target: "krnl::timing", "core listening on {origin} at {} ms", started.elapsed().as_millis());
    Ok(Running { core, app, origin, name })
}

/// Everything from the shell being ready to the windows being open.
fn start(
    tauri_app: &mut tauri::App,
    walk: Option<&WalkShell>,
    windows: usize,
    started: Instant,
) -> Result<(), Failure> {
    tracing::info!(target: "krnl::timing", "shell ready at {} ms", started.elapsed().as_millis());
    let handle = tauri_app.handle().clone();
    let standard = || {
        let profile = key_profile()?;
        let data = handle.path().app_data_dir().context("no app data folder")?;
        std::fs::create_dir_all(&data)
            .with_context(|| format!("making {}", data.display()))
            .at(Step::Files(data.clone()))?;
        Ok((arg("--db").map(PathBuf::from).unwrap_or_else(|| data.join("krnl.db")), profile))
    };
    let (Opened { db, store, link }, profile) =
        open_profile_database(walk, standard, started, krnl_keys::database_key_for)?;
    if let Some(file) = walk.is_none().then(|| arg("--import")).flatten() {
        if sync_control::has_opted_in(&store)? {
            return Err(anyhow::anyhow!("import before opting in to sync").into());
        }
        let email = arg("--as").context("--import needs --as EMAIL: which of the workspace's people you are")?;
        let report = krnl_import::import(&store, Path::new(&file), &email).at(Step::Files(PathBuf::from(&file)))?;
        print!("{report}");
        tracing::info!(target: "krnl::import", "moved in {} rows and {} files from {file}", report.rows(), report.files);
    }
    let bundled = handle.path().resource_dir().map(|d| d.join("ui")).ok();
    let ui = bundled.filter(|d| d.join("index.html").is_file()).or_else(|| {
        // The signed companion always uses the UI packaged in the candidate.
        if walk.is_some() {
            return None;
        }
        // Run from the source tree: the UI built next door.
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../hub/dist-desktop");
        dev.join("index.html").is_file().then_some(dev)
    });
    let ui = ui.context(if walk.is_some() {
        "the signed walk app is missing its bundled UI"
    } else {
        "the UI is not built: run `npm run build:desktop` in hub/"
    })?;
    let Running { core, app, origin, name } = start_core(
        store,
        Some(ui),
        started,
        walk.map_or(SyncProfile::Standard(&profile), SyncProfile::Walk),
        |keys, _| Ok(keys),
        |app, origin| {
            if let Err(error) = window_theme::allow(&handle, origin) {
                tracing::warn!(%error, "could not enable the native window theme");
            }
            if let Err(error) = window_archive_picker::allow(&handle, origin) {
                tracing::warn!(%error, "could not enable the native archive picker");
            }
            native_auth::install(app);
            app.install_github_device(
                option_env!("KRNL_GITHUB_APP_CLIENT_ID"),
                krnl_keys::GitHubEntry::new(&profile, &db),
                open_github_browser,
            );
            let (opener_handle, opener_origin) = (handle.clone(), origin.to_owned());
            app.install_window_opener(move |path| show_in_window(opener_handle.clone(), opener_origin.clone(), path));
        },
        |_core, _control| {
            if walk.is_none() {
                _core.block_on(async { _control.install_backup(&profile) })?;
            }
            #[cfg(unix)]
            if let Some(publication) = publication_for(walk, || arg("--public-ingress"))? {
                use krnl_api::public_ingress::DesktopPublication;
                let publication = match publication {
                    Publication::Standard(config) => {
                        _core.block_on(DesktopPublication::start(&config, _control.clone()))?
                    }
                    Publication::Walk { config, directory } => {
                        _core.block_on(DesktopPublication::start_walk(&config, &directory, _control.clone()))?
                    }
                };
                tauri_app.manage(publication);
            }
            Ok(())
        },
    )?;
    #[cfg(feature = "smoke")]
    if walk.is_none() {
        smoke::announce(&origin, &app.token);
    }
    let walk = walk.map(|walk| &walk.profile);
    let script = token_script(&origin, &app.token, &name, walk);
    for n in 0..windows {
        open_window(&handle, n, &origin, &script, walk, started)?;
    }
    // Kept only now: a failure before this lets go of the core, the database and its locks.
    tauri_app.manage(app);
    tauri_app.manage(core);
    if let Some(link) = link {
        tauri_app.manage(link);
    }
    if update_enabled(walk.is_some()) {
        update::check_in_background(handle);
    }
    Ok(())
}

/// Even release builds of the walk bundle have no updater plugin or background checks.
fn update_enabled(walk: bool) -> bool {
    !walk
}

fn run_shell(walk: Option<WalkShell>, windows: usize, started: Instant) -> Result<()> {
    let mut context = tauri::generate_context!();
    if walk.is_some() {
        let config = context.config_mut();
        config.identifier = walk_profile::BUNDLE_ID.into();
        config.plugins.0.remove("updater");
    }
    let shell = tauri::Builder::default();
    let shell = if cfg!(target_os = "macos") { shell.menu(menu::build).on_menu_event(menu::handle) } else { shell };
    let shell =
        if update_enabled(walk.is_some()) { shell.plugin(tauri_plugin_updater::Builder::new().build()) } else { shell };
    let app = shell
        .plugin(tauri_plugin_dialog::init())
        .setup(move |tauri_app| {
            // Never an error back to Tauri: it would panic, and the app would vanish without a word.
            if let Err(failure) = start(tauri_app, walk.as_ref(), windows, started) {
                startup::fail(tauri_app.handle(), failure, walk.as_ref().map(|walk| walk.data.as_path()));
            }
            Ok(())
        })
        .build(context)
        .context("building the app")?;
    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(core) = handle.try_state::<Core>() {
                core.stop_sync();
            }
        }
        startup::on_event(handle, &event);
    });
    Ok(())
}

#[cfg(target_os = "macos")]
fn init_walk_tracing(data: &Path) -> Result<()> {
    let log = std::fs::OpenOptions::new().create(true).append(true).open(data.join("desktop.log"))?;
    krnl_api::limit_heaps();
    tracing_subscriber::fmt()
        .with_ansi(false)
        .with_env_filter(tracing_subscriber::EnvFilter::new("krnl::timing=info"))
        .with_writer(log)
        .init();
    Ok(())
}

#[cfg(target_os = "macos")]
fn walk_shell(profile: WalkProfile, options: walk_profile::Options, started: Instant) -> Result<()> {
    let active = walk_profile::acquire(&macos::account_home()?, &profile)?;
    init_walk_tracing(&active.data)?;
    run_shell(Some(WalkShell { profile, data: active.data.clone(), options }), 1, started)
}

#[cfg(target_os = "macos")]
fn remove_walk(profile: &WalkProfile) -> Result<()> {
    walk_profile::remove(&macos::account_home()?, profile, |profile, db| {
        profile.remove_database_key()?;
        profile.remove_device_root()?;
        krnl_keys::BackupEntry::for_canonical_database(profile.name(), db)?.clear()?;
        krnl_keys::GitHubEntry::new(profile.name(), db)
            .remove()
            .map_err(|e| anyhow::anyhow!("could not remove the walk profile's GitHub credential: {e:?}"))
    })?;
    println!("Removed walk profile {}.", profile.name());
    Ok(())
}

#[cfg(all(target_os = "macos", feature = "smoke"))]
fn walk_headless(profile: WalkProfile, home: &Path, started: Instant) -> Result<(), Failure> {
    let active = walk_profile::acquire(home, &profile)?;
    init_walk_tracing(&active.data)?;
    let walk = WalkShell { profile, data: active.data.clone(), options: Default::default() };
    let (opened, _) = open_profile_database(
        Some(&walk),
        || panic!("headless walk reached the standard profile"),
        started,
        |source, db| {
            anyhow::ensure!(
                matches!(source, KeySource::Keychain { profile } if profile == walk.profile.name())
                    && db == walk.data.join("krnl.db"),
                "headless walk reached an unexpected key or database path"
            );
            krnl_keys::database_key_for(&KeySource::Hex("19".repeat(32)), db)
        },
    )?;
    let running = start_core(
        opened.store,
        None,
        started,
        SyncProfile::Walk(&walk),
        |_, _| anyhow::bail!("headless isolation check must start before sync opt-in"),
        |_, _| {},
        |_, _| Ok(()),
    )?;
    println!("{}: {} at {}", walk.profile.name(), opened.db.display(), running.origin);
    Ok(())
}

fn main() -> Result<()> {
    use walk_profile::Launch;
    let started = Instant::now();
    let launch = walk_profile::parse(&std::env::args_os().skip(1).collect::<Vec<_>>())?;
    #[cfg(target_os = "macos")]
    let (bundle_id, has_associations) = macos::bundle();
    #[cfg(not(target_os = "macos"))]
    let (bundle_id, has_associations) = (None::<String>, false);
    walk_profile::check_bundle(&launch, bundle_id.as_deref(), has_associations)?;

    #[cfg(target_os = "macos")]
    match launch {
        Launch::Walk(profile, options) => return walk_shell(profile, options, started),
        Launch::Remove(profile) => return remove_walk(&profile),
        #[cfg(feature = "smoke")]
        Launch::Headless(profile, home) => {
            return walk_headless(profile, &home, started).map_err(|failure| failure.error);
        }
        Launch::Standard => macos::ignore_saved_state(),
    }
    #[cfg(not(target_os = "macos"))]
    anyhow::ensure!(launch == Launch::Standard, "walk profiles are only available on macOS");

    krnl_api::limit_heaps();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let windows: usize = arg("--windows").map(|n| n.parse()).transpose()?.unwrap_or(1).max(1);
    run_shell(None, windows, started)
}

#[cfg(all(test, target_os = "macos"))]
mod walk_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use startup::notice;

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

    #[test]
    fn the_walk_is_named_in_the_title_and_only_injected_for_its_origin() {
        let profile = WalkProfile::parse("walk-visible").unwrap();
        let origin = "http://127.0.0.1:12345";
        assert_eq!(walk_profile::title(None), "KRNL OS");
        assert_eq!(walk_profile::title(Some(&profile)), "KRNL OS · Walk profile walk-visible");
        assert!(update_enabled(false));
        assert!(!update_enabled(true));
        let regular = token_script(origin, "fixture", "Someone", None);
        assert!(!regular.contains("walkProfile"));
        let walk = token_script(origin, "fixture", "Someone", Some(&profile));
        assert!(walk.starts_with("if (window.location.origin === \"http://127.0.0.1:12345\")"));
        assert!(walk.contains("\"walkProfile\":\"walk-visible\""));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_walk_core_never_resolves_the_standard_path_or_key_and_listens_separately() {
        use std::io::{Read, Write};
        let home = Scratch::new("walk-core");
        let fake_standard = home.path().join("standard.db");
        let standard = open(&fake_standard, 2).unwrap();
        let standard = start_core(
            standard.store,
            None,
            Instant::now(),
            SyncProfile::Standard("walk-control"),
            |_, _| panic!("a fresh test app asked for a device root"),
            |_, _| {},
            |_, _| Ok(()),
        )
        .unwrap();
        let profile = WalkProfile::parse("walk-core").unwrap();
        let active = walk_profile::acquire(home.path(), &profile).unwrap();
        assert!(walk_profile::acquire(home.path(), &profile).is_err());
        let walk = WalkShell { profile, data: active.data.clone(), options: Default::default() };
        let (opened, account) = open_profile_database(
            Some(&walk),
            || panic!("the walk opened the standard profile"),
            Instant::now(),
            |source, db| {
                assert!(matches!(source, KeySource::Keychain { profile } if profile == "walk-core"));
                assert_eq!(db, walk.data.join("krnl.db"));
                krnl_keys::database_key_for(&key(1), db)
            },
        )
        .unwrap();
        assert_eq!(account, "walk-core");
        let running = start_core(
            opened.store,
            None,
            Instant::now(),
            SyncProfile::Walk(&walk),
            |_, _| panic!("a walk without opt-in asked for a device root"),
            |_, _| {},
            |_, _| Ok(()),
        )
        .unwrap();
        assert_ne!(running.origin, standard.origin);
        assert!(walk.data.join("krnl.db.krnl-lock").is_file());
        assert!(walk.data.join("krnl.db.port").is_file());
        assert!(fake_standard.with_extension("db.port").is_file());
        assert!(running.app.token != standard.app.token);
        assert!(!std::fs::read_to_string(walk.data.join("krnl.db.port")).unwrap().contains(&running.app.token));
        for core in [running, standard] {
            let address = core.origin.strip_prefix("http://").unwrap();
            let mut stream = std::net::TcpStream::connect(address).unwrap();
            stream.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
            write!(stream, "GET /api/health HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n").unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            assert!(response.starts_with("HTTP/1.1 200"), "{response}");
            assert!(!response.contains(&core.app.token));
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

        #[cfg(target_os = "macos")]
        pub(crate) fn short_for_socket() -> Self {
            // macOS sockaddr_un has room for at most 103 path bytes.
            let dir = std::env::temp_dir().join(format!("s{}", std::process::id()));
            std::fs::create_dir(&dir).unwrap();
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

    #[test]
    fn a_database_another_copy_holds_says_so() {
        let (_dir, db) = temp_db("held");
        let _held = open(&db, 2).unwrap();
        assert_eq!(refused(&db, 2).title, "KRNL OS is already open");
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
            let real = krnl_keys::real_path(&db).unwrap();
            assert!(n.message.contains(&format!("change {}, or the folder it is in", real.display())), "{}", n.message);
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
