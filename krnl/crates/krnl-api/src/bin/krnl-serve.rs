//! The core without a window: for the side-by-side check, the measurements, and a browser.
//!
//!   krnl-serve --db PATH [--keychain PROFILE | --key-hex HEX] [--port N] [--ui DIR] [--token T]
//!
//! Prints one line of JSON, `{"url": ..., "token": ...}`, once it is listening.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::{bail, Context, Result};
use krnl_api::{App, Identity};
use krnl_keys::KeySource;
use krnl_store::{DbLock, Store};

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
    let key = match (arg(&args, "--key-hex"), arg(&args, "--keychain")) {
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
    let mut app = App::new(store, identity, arg(&args, "--ui").map(PathBuf::from));
    if let Some(t) = arg(&args, "--token") {
        app.token = t;
    }
    let app = Arc::new(app);
    let (port, task) = krnl_api::serve(app.clone(), port).await?;
    println!("{}", serde_json::json!({ "url": format!("http://127.0.0.1:{port}"), "token": app.token }));
    tokio::select! {
        _ = task => {}
        _ = tokio::signal::ctrl_c() => {}
    }
    Ok(())
}
