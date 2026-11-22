//! A windowless member profile. Public forms are an optional, separate listener.
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{ensure, Context, Result};
use krnl_api::public_ingress::PublicIngress;
use krnl_api::sync_control::{self, Control, Status};
use krnl_keys::KeySource;
use krnl_store::{DbLock, Store};
use krnld::public_tunnel::{self, PublicTunnel};
use serde::Deserialize;

use crate::Args;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TunnelConfig {
    directory: PathBuf,
    hostname: String,
    workspace: String,
    executable: PathBuf,
    tunnel: String,
    credentials_file: PathBuf,
}

struct Tunnel {
    ingress: Arc<Mutex<(PublicIngress, bool)>>,
    connector: PublicTunnel,
    workspace: String,
}

impl Tunnel {
    fn start(config: TunnelConfig, control: &Arc<Control>) -> Result<Self> {
        let tunnel = config.tunnel.parse().context("tunnel must be a UUID")?;
        let ingress = PublicIngress::bind(&config.directory, &config.hostname, &config.workspace)?;
        let connector = public_tunnel::start(
            public_tunnel::Config { executable: config.executable, tunnel, credentials_file: config.credentials_file },
            ingress.socket_path(),
            ingress.hostname(),
        )?;
        let ingress = Arc::new(Mutex::new((ingress, false)));
        let cleanup = Arc::downgrade(&ingress);
        control.on_withdraw(move || {
            if let Some(ingress) = cleanup.upgrade() {
                let (ingress, attached) = &mut *ingress.lock().unwrap();
                ingress.set_profile(None);
                *attached = false;
            }
        });
        Ok(Self { ingress, connector, workspace: config.workspace })
    }

    fn set_profile(&self, control: &Control) {
        let (ingress, attached) = &mut *self.ingress.lock().unwrap();
        let status = control.status();
        let ready = Self::ready(&status, &self.workspace);
        if ready != *attached {
            ingress.set_profile(ready.then(|| control.app.clone()));
            *attached = ready;
        }
    }

    fn ready(status: &Status, workspace: &str) -> bool {
        status.active && status.address.is_some() && status.workspace_id.as_deref() == Some(workspace)
    }

    async fn shutdown(self) {
        self.ingress.lock().unwrap().0.set_profile(None);
        self.connector.shutdown().await;
    }
}

/// The database lock is held across sync recovery, HTTP serving and connector shutdown.
pub(super) async fn run(args: &Args) -> Result<()> {
    let db = Path::new(args.flag("--db").context("member-sync needs --db PATH")?);
    let folder = db.parent().context("database needs a parent directory")?;
    std::fs::create_dir_all(folder)?;
    let lock = DbLock::take(db)?;
    let keys = args.flag("--keychain").map(|profile| KeySource::Keychain { profile: profile.into() });
    let override_key = args.flag("--key-hex").map(|hex| KeySource::Hex(hex.into()));
    let database_key = krnl_keys::database_key_for(
        override_key.as_ref().or(keys.as_ref()).context("member-sync requires a database key source")?,
        db,
    )?;
    let root_key = args.flag("--device-root-hex").map(|hex| KeySource::Hex(hex.into()));
    let store = Store::open_locked(lock, db, &database_key)?;
    let identity = krnl_api::Identity {
        token_identifier: format!("local|{}", store.device()),
        name: args.flag("--display-name").unwrap_or_default().into(),
        email: String::new(),
    };
    let ui = args.flag("--ui").map(PathBuf::from);
    let app = sync_control::build_app(store, identity, ui, |dir, may_create| {
        sync_control::device_root(
            root_key.as_ref().or(keys.as_ref()).context("member-sync requires a device root source")?,
            dir,
            may_create,
        )
    })?;
    let control = Control::open(
        Arc::new(app),
        if args.has("--sync-loopback") { krnl_sync::net::Net::loopback() } else { Default::default() },
        keys.is_some() || root_key.is_some(),
        sync_control::rollout_enabled(),
    )
    .await?;
    // The optional local console has its own launch credential. The public ingress
    // is a separate allowlisted listener and never receives that credential.
    let result = serve(args, &control).await;
    let shutdown = control.shutdown().await;
    result.and(shutdown)
}

async fn serve(args: &Args, control: &Arc<Control>) -> Result<()> {
    let config: Option<TunnelConfig> = args
        .flag("--tunnel-config")
        .map(|file| -> Result<_> { Ok(serde_json::from_slice(&std::fs::read(file)?)?) })
        .transpose()?;
    let mut updates = control.subscribe();
    let mut console = None;
    if let Some(port) = args.flag("--port") {
        let file = args.flag("--local-session").context("--port needs --local-session PATH")?;
        let listener = krnl_api::bind(port.parse()?).await?;
        let (port, server) = control.serve_on(listener)?;
        match publish_session(Path::new(file), port, &control.app.token) {
            Ok(session_file) => console = Some((server, session_file)),
            Err(error) => {
                server.abort();
                let _ = server.await;
                return Err(error);
            }
        }
    }
    let signal = sync_control::shutdown_signal();
    tokio::pin!(signal);
    let result = manage_tunnel(config, control, &mut updates, signal.as_mut()).await;
    if let Some((task, _session_file)) = console {
        task.abort();
        let _ = task.await;
    }
    result
}

async fn manage_tunnel(
    mut config: Option<TunnelConfig>,
    control: &Arc<Control>,
    updates: &mut tokio::sync::watch::Receiver<Status>,
    mut signal: std::pin::Pin<&mut impl std::future::Future<Output = ()>>,
) -> Result<()> {
    let mut tunnel = None;
    loop {
        if let Some(candidate) = config.as_ref() {
            if Tunnel::ready(&control.status(), &candidate.workspace) {
                tunnel = Some(Tunnel::start(config.take().expect("configuration was present"), control)?);
            }
        }
        if let Some(tunnel) = tunnel.as_ref() {
            tunnel.set_profile(control);
        }
        tokio::select! {
            _ = signal.as_mut() => break,
            change = updates.changed() => {
                if change.is_err() { break; }
            }
        }
    }
    if let Some(tunnel) = tunnel {
        tunnel.shutdown().await;
    }
    Ok(())
}

struct SessionFile(PathBuf);

impl Drop for SessionFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn publish_session(path: &Path, port: u16, token: &str) -> Result<SessionFile> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    ensure!(path.is_absolute(), "local session file needs an absolute path");
    // create_new prevents writing through a symlink or replacing an unrelated file.
    let mut file = std::fs::OpenOptions::new().create_new(true).write(true).mode(0o600).open(path)?;
    let session = SessionFile(path.to_owned());
    let reply = serde_json::json!({"url":format!("http://127.0.0.1:{port}"), "token":token});
    writeln!(file, "{reply}")?;
    Ok(session)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_member_launch_without_tunnel_configuration_has_no_ingress() {
        let dir = std::env::temp_dir().join(format!("krnl-member-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("krnl.db");
        let store = Store::open(&db, &[7; 32]).unwrap();
        let identity = krnl_api::Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Test member".into(),
            email: String::new(),
        };
        let app = sync_control::build_app(store, identity, None, |_, _| panic!("off profile used keychain")).unwrap();
        let control = Control::open(Arc::new(app), krnl_sync::net::Net::loopback(), true, true).await.unwrap();
        let before = std::fs::read_dir(&dir).unwrap().count();
        let mut updates = control.subscribe();
        let signal = std::future::ready(());
        tokio::pin!(signal);
        manage_tunnel(None, &control, &mut updates, signal.as_mut()).await.unwrap();
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), before);
        assert!(control.status().address.is_none());
        control.shutdown().await.unwrap();
    }
}
