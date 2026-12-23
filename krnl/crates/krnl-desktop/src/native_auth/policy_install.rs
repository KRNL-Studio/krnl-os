//! One-time Linux setup. Only the bundled policy crosses the pipe to the privileged process.

use std::io;
use std::process::{Output, Stdio};
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use super::linux;

const LOOKUP_LIMIT: Duration = Duration::from_secs(3);
const POLICY: &[u8] = include_bytes!("../../policy/studio.krnl.os.delete-local-data.policy");
const DESTINATION: &str = "/usr/share/polkit-1/actions/studio.krnl.os.delete-local-data.policy";

// The arguments are fixed by this binary. Stage beside the destination, outside polkit's *.policy
// set. Check the whole pipe arrived before publishing. A hard link makes the complete file visible
// in one step and refuses to replace an administrator's file, even if it appeared during the prompt.
const INSTALL: &str = r#"
tmp=$(/usr/bin/mktemp "$1.XXXXXXXX")
trap '/usr/bin/rm -f -- "$tmp"' EXIT
/usr/bin/cat > "$tmp"
[ "$(/usr/bin/sha256sum < "$tmp")" = "$2  -" ]
/usr/bin/chown 0:0 "$tmp"
/usr/bin/chmod 0644 "$tmp"
/usr/bin/ln -T -- "$tmp" "$1"
"#;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Failure {
    MissingPkexec,
    NoAgent,
    Cancelled,
    ReadOnly,
    Failed,
    Unverified,
}

fn capability(origin: &str) -> CapabilityBuilder {
    CapabilityBuilder::new("install-deletion-policy")
        .local(false)
        .remote(format!("{origin}/*"))
        .window("main-*")
        .permission("allow-install-deletion-policy")
}

pub(crate) fn allow(app: &AppHandle, origin: &str) -> tauri::Result<()> {
    app.add_capability(capability(origin))
}

fn installer() -> Command {
    let mut command = Command::new("/usr/bin/pkexec");
    command
        .env_clear()
        .env("LC_ALL", "C")
        .args(["--disable-internal-agent", "/bin/sh", "-ec", INSTALL, "krnl-os", DESTINATION])
        .arg(hex::encode(Sha256::digest(POLICY)))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

async fn run(mut command: Command, bytes: &[u8]) -> io::Result<Output> {
    let mut child = command.spawn()?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let written = stdin.write_all(bytes).await;
    drop(stdin);
    let output = child.wait_with_output().await?;
    // An early refusal can close the pipe. Keep pkexec's reason in that case.
    if output.status.success() {
        written?;
    }
    Ok(output)
}

async fn install(
    root: impl AsyncFnOnce(Command, &[u8]) -> io::Result<Output>,
    read: impl AsyncFnOnce(&str) -> io::Result<Vec<u8>>,
    registered: impl AsyncFn() -> Result<bool, Failure>,
) -> Result<(), Failure> {
    if !tokio::time::timeout(LOOKUP_LIMIT, registered()).await.map_err(|_| Failure::Unverified)?? {
        let output = root(installer(), POLICY).await.map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => Failure::MissingPkexec,
            _ => Failure::Failed,
        })?;
        let message = String::from_utf8_lossy(&output.stderr);
        match output.status.code() {
            Some(0) => {}
            Some(126) => return Err(Failure::Cancelled),
            Some(127) if message.contains("No authentication agent found") => return Err(Failure::NoAgent),
            _ if message.contains("Read-only file system") => return Err(Failure::ReadOnly),
            _ => return Err(Failure::Failed),
        }
    }
    if read(DESTINATION).await.map_err(|_| Failure::Unverified)? != POLICY {
        return Err(Failure::Unverified);
    }

    // polkit reloads its actions asynchronously. Only retry a definite 'not registered' reply.
    tokio::time::timeout(LOOKUP_LIMIT, async {
        let mut poll = tokio::time::interval(Duration::from_millis(100));
        loop {
            poll.tick().await;
            if registered().await? {
                return Ok(());
            }
        }
    })
    .await
    .map_err(|_| Failure::Unverified)?
}

#[tauri::command]
pub(crate) async fn install_deletion_policy() -> Result<(), Failure> {
    let _guard = linux::OS_OPERATION.try_lock().map_err(|_| Failure::Failed)?;
    install(
        run,
        async |path| tokio::fs::read(path).await,
        async || linux::action_registered().await.map_err(|_| Failure::Unverified),
    )
    .await
}

#[cfg(test)]
mod tests;
