//! One app child per signed-in remote home. No login service, port moves or local core socket.
use super::*;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const FAILED: &str = "Could not run agents for this home.";

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Status,
    Start,
    Stop,
    #[serde(skip)]
    Resume,
}

pub struct Runners {
    root: PathBuf,
    krnld: Option<PathBuf>,
    computer: String,
    children: Mutex<HashMap<String, Arc<LocalRunner>>>,
    // A Cloud sign-out waits for any pairing in progress and prevents a late restart.
    pub cloud_session: tokio::sync::RwLock<()>,
}

impl Runners {
    pub fn new(db: &Path) -> Self {
        let host = Command::new("/bin/hostname")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .unwrap_or_default();
        let name: String = host
            .split('.')
            .next()
            .unwrap_or_default()
            .chars()
            .take(32)
            .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
            .collect();
        let name = name.trim_matches('-');
        Self {
            root: db.parent().unwrap_or(Path::new(".")).join("remote-runners"),
            krnld: find_krnld(),
            computer: if name.is_empty() { "computer" } else { name }.to_owned(),
            children: Mutex::default(),
            cloud_session: Default::default(),
        }
    }

    #[cfg(all(test, unix))]
    pub fn with_binary(db: &Path, bin: PathBuf) -> Self {
        Self { krnld: Some(bin), ..Self::new(db) }
    }

    fn dir(&self, reference: &str) -> PathBuf {
        // Even on a case-insensitive volume, two sign-in names cannot share a key.
        self.root.join(hex::encode(reference))
    }

    pub fn saved(&self) -> Vec<(String, Choice)> {
        let Ok(dirs) = std::fs::read_dir(&self.root) else { return Vec::new() };
        dirs.flatten()
            .filter_map(|entry| {
                if !entry.file_type().ok()?.is_dir() {
                    return None;
                }
                let reference = String::from_utf8(hex::decode(entry.file_name().to_str()?).ok()?).ok()?;
                let bytes = std::fs::read(self.dir(&reference).join("desktop.json")).ok()?;
                Some((reference, serde_json::from_slice(&bytes).ok()?))
            })
            .collect()
    }

    pub fn run(
        &self,
        reference: &str,
        origin: &str,
        cloud: bool,
        action: Action,
        code: Option<&str>,
        workspace: Option<&str>,
    ) -> Result<Status, String> {
        let Some(bin) = &self.krnld else { return Ok(Status::new("unavailable")) };
        let runner = self
            .children
            .lock()
            .unwrap()
            .entry(reference.into())
            .or_insert_with(|| {
                Arc::new(LocalRunner {
                    dir: self.dir(reference),
                    remote: true,
                    ..LocalRunner::with_krnld(origin, &self.root, Some(bin.clone()))
                })
            })
            .clone();
        let mut choice = runner.choice();
        if runner.origin() != origin
            || choice.origin.as_deref().is_some_and(|saved| saved != origin || choice.cloud != cloud)
        {
            return Err(FAILED.into());
        }
        // A lost choice file leaves no trusted workspace binding. Ask for a
        // fresh code and let krnld prove its existing key to the home.
        let status = || {
            if choice.workspace_id.is_some() {
                runner.status()
            } else {
                runner.stop_child();
                Status::new("not_installed")
            }
        };
        match action {
            Action::Status => {
                let mut status = status();
                if status.state == "revoked" && !choice.revoked {
                    // The daemon stays up after its polling loop ends. Retire it and
                    // remember to ask for a fresh code, even after an app restart.
                    runner.stop_child();
                    choice.enabled = false;
                    choice.revoked = true;
                    runner.save_choice(&choice)?;
                }
                if status.state == "not_installed" {
                    status.device = Some(self.computer.clone());
                }
                return Ok(status);
            }
            Action::Resume => {
                if choice.enabled && choice.workspace_id.is_some() && runner.home().is_some() {
                    runner.spawn(bin.clone());
                }
            }
            Action::Start => {
                let workspace = workspace.filter(|s| !s.is_empty()).ok_or(FAILED)?;
                let status = status();
                if status.state != "not_installed" && choice.workspace_id.as_deref() != Some(workspace) {
                    return Err(FAILED.into());
                }
                if matches!(status.state.as_str(), "not_installed" | "revoked") {
                    let code =
                        code.filter(|s| !s.is_empty() && s.len() <= 128 && !s.contains(['\n', '\r'])).ok_or(FAILED)?;
                    krnl_paths::private_dir(&self.root)
                        .and_then(|_| krnl_paths::private_dir(&runner.dir))
                        .map_err(|_| FAILED)?;
                    runner.stop_child();
                    // Save the owner before pairing so even an interrupted start can be forgotten.
                    choice = Choice {
                        cloud,
                        revoked: status.state == "revoked",
                        origin: Some(origin.into()),
                        workspace_id: choice.workspace_id,
                        ..Choice::default()
                    };
                    runner.save_choice(&choice)?;
                    // The home assigns the shortest free name when it spends the code. Older
                    // cores ignore the preference, so give them the old per-profile fallback.
                    let suffix = hex::encode(&Sha256::digest(reference.as_bytes())[..4]);
                    let fallback = format!("{}-desktop-{suffix}", self.computer);
                    runner
                        .krnld_fed(
                            &["pair", origin, "-", "--computer", &self.computer, "--device", &fallback],
                            Some(code),
                        )
                        .map_err(|_| FAILED)?;
                    choice.workspace_id = Some(workspace.into());
                }
                choice.revoked = false;
                choice.enabled = true;
                runner.save_choice(&choice)?;
                runner.spawn(bin.clone());
            }
            Action::Stop => {
                choice.enabled = false;
                let saved = runner.save_choice(&choice);
                runner.stop_child();
                saved?;
            }
        }
        Ok(runner.status())
    }

    pub fn forget(&self, reference: &str) -> Result<(), String> {
        if let Some(child) = self.children.lock().unwrap().remove(reference) {
            child.stop_child();
        }
        // Remove the key even if this build has no sidecar. Only the top-level
        // state/homes/*.json files are device configs. Leave sessions and run files alone.
        let dir = self.dir(reference);
        if !dir.exists() {
            return Ok(());
        }
        krnl_paths::private_dir(&dir).map_err(|_| FAILED)?;
        let state = dir.join("state");
        if state.exists() {
            krnl_paths::private_dir(&state).map_err(|_| FAILED)?;
        }
        let configs = state.join("homes");
        if configs.exists() {
            krnl_paths::private_dir(&configs).map_err(|_| FAILED)?;
            for entry in std::fs::read_dir(configs).map_err(|_| FAILED)? {
                let path = entry.map_err(|_| FAILED)?.path();
                if path.extension().is_some_and(|ext| ext == "json") {
                    std::fs::remove_file(path).map_err(|_| FAILED)?;
                }
            }
        }
        match std::fs::remove_file(dir.join("desktop.json")) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(FAILED.into()),
            _ => Ok(()),
        }
    }

    pub fn forget_cloud(&self) -> Result<(), String> {
        let mut result = Ok(());
        for (reference, choice) in self.saved() {
            if choice.cloud {
                result = result.and(self.forget(&reference));
            }
        }
        result
    }

    pub fn stop_all(&self) {
        for child in self.children.lock().unwrap().values() {
            child.stop_child();
        }
    }
}
