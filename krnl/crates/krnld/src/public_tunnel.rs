//! The member service owns this supervisor and the separate public ingress socket.
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;
use tokio::time::{self, Instant};
use uuid::Uuid;

pub struct Config {
    /// Absolute path of the owner's installed cloudflared binary.
    pub executable: PathBuf,
    /// UUID of a locally managed named tunnel.
    pub tunnel: Uuid,
    /// Absolute path to its credentials file. The supervisor never reads the contents.
    pub credentials_file: PathBuf,
}

pub struct PublicTunnel {
    stop: Option<oneshot::Sender<()>>,
    task: JoinHandle<()>,
}

impl PublicTunnel {
    /// Stop the connector and wait for it to be reaped before releasing the ingress.
    pub async fn shutdown(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let _ = (&mut self.task).await;
    }
}

struct ConnectorFile(PathBuf);

impl Drop for ConnectorFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn connector_config(config: &Config, socket: &Path, hostname: &str) -> Result<Value> {
    let socket = socket.to_str().context("Public ingress socket path must be UTF-8")?;
    let credentials = config.credentials_file.to_str().context("Tunnel credentials path must be UTF-8")?;
    Ok(json!({
        "tunnel": config.tunnel.to_string(),
        "credentials-file": credentials,
        "warp-routing": { "enabled": false },
        "ingress": [
            { "hostname": hostname, "service": format!("unix:{socket}") },
            { "service": "http_status:404" },
        ],
    }))
}

fn command(config: &Config, file: &Path) -> Command {
    let mut child = Command::new(&config.executable);
    child
        .env_clear()
        .arg("tunnel")
        .arg("--config")
        .arg(file)
        .args(["--no-autoupdate", "--loglevel", "fatal", "run"])
        .arg(config.tunnel.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    child
}

/// H3 calls this after binding the public ingress for the designated member device. It must pass that
/// listener's socket path and validated hostname. Without this explicit call no connector is started.
pub fn start(config: Config, socket: &Path, hostname: &str) -> Result<PublicTunnel> {
    // SAFETY: geteuid takes no arguments and reads the process's effective user ID.
    let uid = unsafe { libc::geteuid() };
    ensure!(uid != 0, "The public tunnel must run as an unprivileged account");
    ensure!(config.executable.is_absolute(), "The connector executable must have an absolute path");
    ensure!(config.credentials_file.is_absolute(), "The tunnel credentials must have an absolute path");
    let credentials = fs::symlink_metadata(&config.credentials_file).context("Cannot inspect tunnel credentials")?;
    ensure!(
        credentials.is_file() && credentials.uid() == uid && credentials.mode() & 0o477 == 0o400,
        "The tunnel credentials must be readable only by the connector account"
    );
    ensure!(socket.is_absolute(), "The public ingress socket must have an absolute path");
    let directory = socket.parent().context("Public ingress socket needs a parent directory")?;
    let parent = fs::symlink_metadata(directory).context("Cannot inspect the public ingress directory")?;
    ensure!(
        parent.is_dir() && parent.uid() == uid && parent.mode() & 0o777 == 0o700,
        "The public ingress directory must be owned by the connector account with mode 0700"
    );
    let origin = fs::symlink_metadata(socket).context("Public ingress socket is unavailable")?;
    ensure!(
        origin.file_type().is_socket() && origin.uid() == uid && origin.mode() & 0o777 == 0o600,
        "The public ingress socket must be owned by the connector account with mode 0600"
    );
    ensure!(
        !hostname.is_empty()
            && hostname.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-'),
        "Invalid public tunnel hostname"
    );
    let settings = connector_config(&config, socket, hostname)?;
    let path = directory.join(format!("cloudflared-{}.json", Uuid::new_v4()));
    let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)?;
    let file_guard = ConnectorFile(path);
    // JSON is a subset of YAML. Keep the owner's credentials in their original file.
    serde_json::to_writer(&mut file, &settings)?;
    file.flush()?;
    drop(file);
    let mut connector = command(&config, &file_guard.0);
    let first = connector.spawn().context("Could not launch the public tunnel connector")?;
    let (stop, stopped) = oneshot::channel();
    let task = tokio::spawn(async move {
        supervise(first, || connector.spawn(), stopped).await;
        drop(file_guard);
    });
    Ok(PublicTunnel { stop: Some(stop), task })
}

async fn supervise(first: Child, mut spawn: impl FnMut() -> std::io::Result<Child>, mut stop: oneshot::Receiver<()>) {
    let mut child = Some(first);
    let mut delay = Duration::from_secs(1);
    loop {
        if let Some(mut running) = child.take() {
            let started = Instant::now();
            tokio::select! {
                biased;
                _ = &mut stop => {
                    let _ = running.kill().await;
                    return;
                }
                result = running.wait() => {
                    if result.is_err() {
                        let _ = running.kill().await;
                    }
                }
            }
            if started.elapsed() >= Duration::from_secs(60) {
                delay = Duration::from_secs(1);
            }
        }
        tracing::warn!("Public tunnel connector stopped; restarting");
        tokio::select! {
            biased;
            _ = &mut stop => return,
            _ = time::sleep(delay) => {}
        }
        child = spawn().ok();
        delay = (delay * 2).min(Duration::from_secs(30));
    }
}

#[cfg(test)]
mod tests;
