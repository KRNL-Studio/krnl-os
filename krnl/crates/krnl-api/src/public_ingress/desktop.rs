//! The desktop can own the profile while a separately supervised connector uses its socket.
use super::*;
use crate::sync_control::Control;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    directory: PathBuf,
    hostname: String,
    workspace: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WalkConfig {
    hostname: String,
    workspace: String,
}

/// Owns the attached ingress for as long as the desktop profile can serve.
pub struct DesktopPublication(JoinHandle<()>);

impl Drop for DesktopPublication {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl DesktopPublication {
    pub async fn start(config: &Path, control: Arc<Control>) -> Result<Self> {
        let Config { directory, hostname, workspace } = serde_json::from_slice(&tokio::fs::read(config).await?)
            .context("Invalid desktop publication configuration")?;
        Self::bind(&directory, &hostname, workspace, control)
    }

    /// The walk shell supplies its own runtime directory. Its JSON cannot redirect the socket.
    pub async fn start_walk(config: &Path, directory: &Path, control: Arc<Control>) -> Result<Self> {
        let WalkConfig { hostname, workspace } = serde_json::from_slice(&tokio::fs::read(config).await?)
            .context("Invalid walk publication configuration. Set only hostname and workspace")?;
        Self::bind(directory, &hostname, workspace, control)
    }

    fn bind(directory: &Path, hostname: &str, workspace: String, control: Arc<Control>) -> Result<Self> {
        let ingress = Arc::new(Mutex::new((PublicIngress::bind(directory, hostname, &workspace)?, false)));
        let weak = Arc::downgrade(&ingress);
        control.on_withdraw(move || {
            if let Some(ingress) = weak.upgrade() {
                let (ingress, attached) = &mut *ingress.lock().unwrap();
                ingress.set_profile(None);
                *attached = false;
            }
        });
        let mut changes = control.subscribe();
        let task = tokio::spawn(async move {
            loop {
                {
                    let (ingress, attached) = &mut *ingress.lock().unwrap();
                    let status = changes.borrow_and_update().clone();
                    let ready =
                        status.active && status.address.is_some() && status.workspace_id.as_deref() == Some(&workspace);
                    if *attached != ready {
                        ingress.set_profile(ready.then(|| control.app.clone()));
                        *attached = ready;
                    }
                }
                if changes.changed().await.is_err() {
                    break;
                }
            }
        });
        Ok(Self(task))
    }
}
