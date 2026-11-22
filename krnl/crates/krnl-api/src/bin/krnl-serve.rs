//! The core without a window: for the side-by-side check, the measurements, and a browser.
//!
//!   krnl-serve --db PATH [--keychain PROFILE | --key-hex HEX] [--port N] [--ui DIR] [--token T]
//!
//!   [--device-root-hex HEX] [--sync-loopback]
//!
//! Prints one line of JSON, `{"url": ..., "token": ...}`, once it is listening.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{bail, Context, Result};
use krnl_api::{sync_control, Identity};
use krnl_keys::KeySource;
use krnl_store::{DbLock, Store};
use krnl_sync::net::Net;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn main() -> Result<()> {
    krnl_api::limit_heaps();
    tokio::runtime::Builder::new_multi_thread().enable_all().build()?.block_on(serve())
}

async fn serve() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env().add_directive("info".parse()?))
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = std::env::args().collect();
    let db = PathBuf::from(arg(&args, "--db").context("--db PATH is required")?);
    let port: u16 = arg(&args, "--port").map(|p| p.parse()).transpose()?.unwrap_or(0);
    if let Some(dir) = db.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let lock = DbLock::take(&db)?;
    let has_data = db.metadata().is_ok_and(|m| m.len() > 0);
    let profile = arg(&args, "--keychain");
    let key = match (arg(&args, "--key-hex"), profile.clone()) {
        (Some(hex), _) => krnl_keys::database_key(&KeySource::Hex(hex), !has_data)?,
        (None, Some(profile)) => krnl_keys::database_key(&KeySource::Keychain { profile }, !has_data)?,
        (None, None) => bail!("--keychain PROFILE or --key-hex HEX is required"),
    };
    let store = Store::open_locked(lock, &db, &key)?;
    let identity = Identity {
        token_identifier: format!("local|{}", store.device()),
        name: arg(&args, "--name").unwrap_or_default(),
        email: arg(&args, "--email").unwrap_or_default(),
    };
    let source = arg(&args, "--device-root-hex")
        .map(KeySource::Hex)
        .or_else(|| profile.map(|profile| KeySource::Keychain { profile }));
    let mut app = sync_control::build_app(store, identity, arg(&args, "--ui").map(PathBuf::from), |dir, create| {
        let source = source.as_ref().context("sync requires --device-root-hex HEX or --keychain PROFILE")?;
        sync_control::device_root(source, dir, create)
    })?;
    if let Some(t) = arg(&args, "--token") {
        app.token = t;
    }
    #[cfg(feature = "test-identities")]
    if args.iter().any(|arg| arg == "--h4-memory-github") {
        anyhow::ensure!(arg(&args, "--key-hex").is_some(), "H4 GitHub fixtures require an explicit database key");
        app.install_h4_github();
    }
    let app = Arc::new(app);
    let net = if args.iter().any(|arg| arg == "--sync-loopback") { Net::loopback() } else { Net::default() };
    let control =
        sync_control::Control::open(app.clone(), net, source.is_some(), sync_control::rollout_enabled()).await?;
    let (port, mut task) = match krnl_api::bind(port).await.and_then(|listener| control.serve_on(listener)) {
        Ok(result) => result,
        Err(error) => {
            control.shutdown().await?;
            return Err(error);
        }
    };
    println!("{}", serde_json::json!({ "url": format!("http://127.0.0.1:{port}"), "token": app.token }));
    tokio::select! {
        _ = &mut task => {}
        _ = sync_control::shutdown_signal() => {
            task.abort();
            let _ = task.await;
        }
    }
    control.shutdown().await
}
