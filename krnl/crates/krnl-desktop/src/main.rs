//! KRNL OS on the desktop. It opens the encrypted database with the key from the OS keychain,
//! starts the core on 127.0.0.1 at a free port, and opens a window on it. The window is the same
//! React UI as the hosted app, given the core's launch token before any page script runs.
//!
//!   krnl-desktop [--windows N] [--db PATH] [--import FILE --as EMAIL]
//!
//! `--import` moves a workspace exported from os.krnl.studio into the database before the window
//! opens (krnl-import), as the person with that email, and prints what went where.
//!
//! The UI talks to the core the way it talks to today's backend; it has no Tauri commands, so a
//! page in the window can do nothing a page in a browser holding the token could not. The updater
//! and dialog plugins add commands, but no capability grants them to a window (there is no
//! `capabilities/` folder), so only the Rust side calls them (src/update.rs).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// The launch token opens the whole core to whoever holds it, so the build that can print it is never
// one that ships.
#[cfg(all(feature = "smoke", not(debug_assertions)))]
compile_error!("the `smoke` feature prints the launch token: it is for the smoke test's debug builds, never a release");

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result};
use krnl_api::{App, Identity};
use krnl_keys::KeySource;
use krnl_store::{DbLock, Store};
use tauri::webview::PageLoadEvent;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

mod native_auth;
mod update;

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

/// The person's name, from the account they are signed in to the computer with.
fn os_name() -> String {
    if let Ok(n) = std::env::var("KRNL_NAME") {
        return n;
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
fn token_script(origin: &str, token: &str, name: &str) -> String {
    let local = serde_json::json!({ "token": token, "name": name });
    format!("if (window.location.origin === {}) {{ Object.defineProperty(window, '__KRNL_LOCAL__', {{ value: Object.freeze({local}), configurable: false }}); }}", serde_json::to_string(origin).unwrap())
}

fn open_window(app: &tauri::AppHandle, n: usize, origin: &str, script: &str, started: Instant) -> Result<()> {
    let url: tauri::Url = format!("{origin}/").parse()?;
    let allowed = origin.to_owned();
    WebviewWindowBuilder::new(app, format!("main-{n}"), WebviewUrl::External(url))
        .title("KRNL OS")
        .inner_size(1280.0, 820.0)
        .min_inner_size(380.0, 560.0)
        .initialization_script(script)
        // The window stays on the core. A link elsewhere is not followed inside it, so no other
        // site ever runs where the launch token is.
        .on_navigation(move |url| {
            let ok = url.as_str().starts_with(&format!("{allowed}/"));
            if !ok {
                tracing::info!("not following {url} inside the window");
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

/// Listen on the port this database used last time, so the window keeps its origin and with it
/// everything the UI saved in the browser storage (the theme, view choices, unsent drafts). Only
/// when that port is taken does it move to a new one, and remember that.
async fn listen(app: &Arc<App>, db: &Path) -> Result<u16> {
    let mut name = db.as_os_str().to_owned();
    name.push(".port");
    let file = PathBuf::from(name);
    let last: Option<u16> = std::fs::read_to_string(&file).ok().and_then(|p| p.trim().parse().ok());
    let served = match last {
        Some(p) => match krnl_api::serve(app.clone(), p).await {
            Ok(s) => s,
            Err(_) => krnl_api::serve(app.clone(), 0).await?,
        },
        None => krnl_api::serve(app.clone(), 0).await?,
    };
    // The server task runs for the life of the process; its handle is not needed.
    let (port, _task) = served;
    if last != Some(port) {
        std::fs::write(&file, port.to_string())?;
    }
    Ok(port)
}

fn main() -> Result<()> {
    let started = Instant::now();
    krnl_api::limit_heaps();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let windows: usize = arg("--windows").map(|n| n.parse()).transpose()?.unwrap_or(1).max(1);

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |tauri_app| {
            tracing::info!(target: "krnl::timing", "shell ready at {} ms", started.elapsed().as_millis());
            let profile = key_profile()?;
            let handle = tauri_app.handle().clone();
            let data = handle.path().app_data_dir().context("no app data folder")?;
            std::fs::create_dir_all(&data)?;
            let given = arg("--db").map(PathBuf::from).unwrap_or_else(|| data.join("krnl.db"));
            // One path for the lock, the key and the store, so two names for one file (a link) share a lock.
            let db = krnl_keys::real_path(&given)?;
            // The lock comes first: two launches at once must not both make a key.
            let lock = DbLock::take(&db)?;
            // krnl-serve locks the name it is given (KOB-243), so a link is locked under its own name too.
            if krnl_keys::real_path(&lock_file(&given))? != krnl_keys::real_path(&lock_file(&db))? {
                tauri_app.manage(LinkLock(DbLock::take(&given)?));
            }
            let key = krnl_keys::database_key_for(&KeySource::Keychain { profile }, &db)?;
            tracing::info!(target: "krnl::timing", "key from the keychain at {} ms", started.elapsed().as_millis());
            let store = Store::open_locked(lock, &db, &key).with_context(|| format!("opening {}", db.display()))?;
            tracing::info!(target: "krnl::timing", "database open at {} ms ({})", started.elapsed().as_millis(), db.display());
            if let Some(file) = arg("--import") {
                let email = arg("--as").context("--import needs --as EMAIL: which of the workspace's people you are")?;
                let report = krnl_import::import(&store, Path::new(&file), &email)?;
                print!("{report}");
                tracing::info!(target: "krnl::import", "moved in {} rows and {} files from {file}", report.rows(), report.files);
            }
            let ui = handle.path().resource_dir().map(|d| d.join("ui")).ok().filter(|d| d.join("index.html").is_file()).or_else(|| {
                // Run from the source tree: the UI built next door.
                let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../hub/dist-desktop");
                dev.join("index.html").is_file().then_some(dev)
            });
            let ui = ui.context("the UI is not built: run `npm run build:desktop` in hub/")?;
            let identity = Identity { token_identifier: format!("local|{}", store.device()), name: os_name(), email: String::new() };
            let name = identity.name.clone();
            let mut app = App::new(store, identity, Some(ui));
            app.started = started;
            native_auth::install(&mut app);
            let app = Arc::new(app);
            let port = tauri::async_runtime::block_on(listen(&app, &db))?;
            let origin = format!("http://127.0.0.1:{port}");
            tracing::info!(target: "krnl::timing", "core listening on {origin} at {} ms", started.elapsed().as_millis());
            #[cfg(feature = "smoke")]
            smoke::announce(&origin, &app.token);
            let script = token_script(&origin, &app.token, &name);
            for n in 0..windows {
                open_window(&handle, n, &origin, &script, started)?;
            }
            tauri_app.manage(app);
            update::check_in_background(handle);
            Ok(())
        })
        .run(tauri::generate_context!())
        .context("running the window")?;
    Ok(())
}
