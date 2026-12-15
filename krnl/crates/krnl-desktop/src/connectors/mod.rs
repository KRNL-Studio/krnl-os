//! The connectors sidecar on the desktop (`packages/connectors`): Settings, Connectors.
//!
//! Everything a connector needs is kept in one OS keychain record (krnl-keys `ConnectorsEntry`), per
//! keychain profile and database: the sidecar vault's master key (made here, never shown to anyone),
//! the workspace key the core made for the sidecar (krnl-api `native_connectors`), and each
//! connector's options and the keys a person typed. Nothing of it is in the database, the browser's
//! storage or the log, and none of it goes back to the page: the page learns only which keys are set.
//!
//! Node is the person's own if they have 22.13 or newer, and otherwise one this app downloads the first
//! time a connector is turned on (`node_download`, a pinned release checked against its SHA-256).
//!
//! When a connector is set up and Node 22.13 or newer is on this computer, the sidecar runs as a
//! supervised child (`supervisor`): `node <bundled runtime>/dist/bin.js host --data-dir <db>.connectors`,
//! given its settings and keys on stdin, talking to this core over its public HTTP API on loopback
//! with that workspace key. A crash restarts it with backoff; quitting the app stops it.
//!
//! The runtime is the built `packages/connectors` (its `dist/` and `package.json`), bundled with the
//! app as a resource at `connectors/` (tauri.conf.json). A build from the source tree uses
//! `packages/connectors/dist` next door, once `npm run build` has made it there.

pub(crate) mod node;
pub(crate) mod node_download;
pub(crate) mod supervisor;

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use krnl_api::native_connectors::{
    ConnectorsHost, Credential, Held, HostError, HostFuture, HostReply, HostRequest, Setup,
};
use krnl_keys::KeychainEntryError;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use supervisor::{Backoff, Spec, State, Supervisor};

/// Where the keychain record lives. `ConnectorsEntry` in the app; memory in tests.
pub(crate) trait Keychain: Send + Sync + 'static {
    fn load(&self) -> Result<Option<String>, KeychainEntryError>;
    fn save(&self, record: &str) -> Result<(), KeychainEntryError>;
}

impl Keychain for krnl_keys::ConnectorsEntry {
    fn load(&self) -> Result<Option<String>, KeychainEntryError> {
        krnl_keys::ConnectorsEntry::load(self)
    }

    fn save(&self, record: &str) -> Result<(), KeychainEntryError> {
        krnl_keys::ConnectorsEntry::save(self, record)
    }
}

/// The keychain record. Not `Debug`: it holds every key.
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    #[serde(default)]
    master_key: String,
    #[serde(default)]
    workspace: Option<Workspace>,
    #[serde(default)]
    connectors: BTreeMap<String, Connector>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Workspace {
    id: String,
    project_id: String,
    project_name: String,
    key_id: String,
    key: String,
    expires_at: f64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connector {
    enabled: bool,
    #[serde(default)]
    config: Map<String, Value>,
    #[serde(default)]
    secrets: BTreeMap<String, String>,
}

/// What the app knows about each built-in connector.
struct Kind {
    id: &'static str,
    /// The keys it needs, by the sidecar's names.
    secrets: &'static [&'static str],
    /// Why it cannot run in the desktop app, if it cannot.
    unavailable: Option<&'static str>,
}

const KINDS: &[Kind] = &[
    Kind { id: "github", secrets: &["pat"], unavailable: None },
    Kind { id: "stripe", secrets: &["api_key"], unavailable: None },
    Kind { id: "burn-alerts", secrets: &[], unavailable: None },
    Kind {
        id: "webhooks",
        secrets: &[],
        unavailable: Some(
            "Webhooks need a public URL that providers can reach. They are available on a server or KRNL Cloud.",
        ),
    },
    Kind {
        id: "gmail",
        secrets: &[],
        unavailable: Some(
            "Gmail needs Google sign-in through a public URL. It is available on a server or KRNL Cloud.",
        ),
    },
    Kind {
        id: "calendar",
        secrets: &[],
        unavailable: Some(
            "Calendar needs Google sign-in through a public URL. It is available on a server or KRNL Cloud.",
        ),
    },
];

fn kind(id: &str) -> Result<&'static Kind, HostError> {
    KINDS
        .iter()
        .find(|k| k.id == id)
        .ok_or_else(|| HostError::new("bad_request", "There is no connector by that name."))
}

fn invalid(message: impl Into<String>) -> HostError {
    HostError::new("connector_invalid", message)
}

fn rate(config: &Map<String, Value>, required: Option<&str>) -> Result<Option<Value>, HostError> {
    match config.get("usdToInrRate") {
        None | Some(Value::Null) => match required {
            Some(why) => Err(invalid(why)),
            None => Ok(None),
        },
        Some(v) => match v.as_f64() {
            Some(n) if n.is_finite() && n > 0.0 && n < 100_000.0 => Ok(Some(v.clone())),
            _ => Err(invalid("The rate must be a positive number of rupees per US dollar, such as 84.")),
        },
    }
}

/// A GitHub user or organisation name, as the sidecar checks it.
fn github_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 39
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-')
}

fn short_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && b[0].is_ascii_alphanumeric()
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

/// Checks a connector's options from the page and returns the config the sidecar is given. Messages
/// name fields, never what was typed.
fn checked_config(id: &str, config: &Value) -> Result<Map<String, Value>, HostError> {
    let empty = Map::new();
    let given = match config {
        Value::Null => &empty,
        Value::Object(m) => m,
        _ => return Err(HostError::new("bad_request", "Invalid connector options.")),
    };
    let allowed: &[&str] = match id {
        "github" => &["owner", "ownerType", "usdToInrRate"],
        "stripe" => &["account", "usdToInrRate"],
        _ => &[],
    };
    if given.keys().any(|k| !allowed.contains(&k.as_str())) {
        return Err(HostError::new("bad_request", "Invalid connector options."));
    }
    let mut out = Map::new();
    match id {
        "github" => {
            let owner = given.get("owner").and_then(Value::as_str).map(str::trim).unwrap_or_default();
            if !github_name(owner) {
                return Err(invalid("Enter the GitHub user or organisation whose billing to read, such as acme."));
            }
            let owner_type = given.get("ownerType").and_then(Value::as_str).unwrap_or("user");
            if !matches!(owner_type, "user" | "org") {
                return Err(invalid("Choose whether the owner is a user or an organisation."));
            }
            let rate = rate(
                given,
                Some("Enter how many rupees one US dollar costs, such as 84. GitHub bills in US dollars and the ledger is kept in rupees."),
            )?;
            out.insert("owner".into(), json!(owner));
            out.insert("ownerType".into(), json!(owner_type));
            out.insert("usdToInrRate".into(), rate.unwrap_or(Value::Null));
        }
        "stripe" => {
            if let Some(account) = given.get("account").and_then(Value::as_str).map(str::trim).filter(|a| !a.is_empty())
            {
                if !short_name(account) {
                    return Err(invalid("The account name may use letters, digits, dots, dashes and underscores."));
                }
                out.insert("account".into(), json!(account));
            }
            if let Some(rate) = rate(given, None)? {
                out.insert("usdToInrRate".into(), rate);
            }
        }
        _ => {}
    }
    Ok(out)
}

/// Checks a key a person typed. Messages never repeat it.
fn checked_secret(id: &str, name: &str, value: &str) -> Result<String, HostError> {
    let value = value.trim();
    if value.len() < 6 || value.len() > 1024 || value.chars().any(char::is_whitespace) {
        return Err(invalid("That key does not look right: paste it again, on one line."));
    }
    if (id, name) == ("stripe", "api_key") {
        let rest = value.strip_prefix("rk_live_").or_else(|| value.strip_prefix("rk_test_"));
        let ok = rest
            .is_some_and(|r| (6..=256).contains(&r.len()) && r.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'));
        if !ok {
            return Err(invalid(
                "Use a restricted Stripe key (rk_live_ or rk_test_) with read access to balance transactions. A secret key (sk_) is refused.",
            ));
        }
    }
    Ok(value.to_owned())
}

/// The built sidecar: `<resources>/connectors/dist/bin.js`, or the source tree's in a build from it.
pub(crate) fn find_runtime(resources: Option<PathBuf>) -> Option<PathBuf> {
    let bundled = resources.map(|d| d.join("connectors"));
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../packages/connectors");
    [bundled, Some(dev)]
        .into_iter()
        .flatten()
        .map(|d| d.join("dist").join("bin.js"))
        .find(|bin| bin.is_file() && bin.with_file_name("host.js").is_file())
}

/// Node, looked for again at most this often (a person may install it while the app is open).
const NODE_RECHECK: Duration = Duration::from_secs(10);

pub(crate) struct Host {
    keychain: Arc<dyn Keychain>,
    /// The record as last loaded or saved. Loaded once, on first use.
    record: tokio::sync::Mutex<Option<Record>>,
    supervisor: Supervisor,
    /// The core's loopback origin, which the sidecar reaches it at.
    core: String,
    /// The sidecar's data folder.
    data_dir: PathBuf,
    runtime: Option<PathBuf>,
    find_node: Arc<dyn Fn() -> node::Found + Send + Sync>,
    node: Mutex<Option<(Instant, node::Found)>>,
    /// The sidecar admin API's token, made for this launch.
    admin_token: String,
    http: reqwest::Client,
    /// Where Node is downloaded from when this computer has none new enough, and how far it got.
    node_source: node_download::Source,
    download: Mutex<node_download::Progress>,
    runtime_handle: tokio::runtime::Handle,
    /// This host, for the download to start the sidecar once Node is in place.
    this: Weak<Host>,
}

impl Host {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        keychain: Arc<dyn Keychain>,
        runtime_handle: &tokio::runtime::Handle,
        core: String,
        data_dir: PathBuf,
        runtime: Option<PathBuf>,
        find_node: Arc<dyn Fn() -> node::Found + Send + Sync>,
        node_source: node_download::Source,
        backoff: Backoff,
    ) -> Arc<Self> {
        // reqwest is built without a TLS provider of its own (Cargo.toml); the sidecar is plain HTTP on
        // loopback, but a client still needs one installed, as remote_homes does.
        let _ = rustls::crypto::ring::default_provider().install_default();
        Arc::new_cyclic(|this| Host {
            keychain,
            record: tokio::sync::Mutex::new(None),
            supervisor: Supervisor::start(runtime_handle, backoff),
            core,
            data_dir,
            runtime,
            find_node,
            node: Mutex::new(None),
            admin_token: krnl_keys::new_hex_key(),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(5))
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .build()
                .expect("a plain HTTP client"),
            node_source,
            download: Mutex::new(node_download::Progress::Idle),
            runtime_handle: runtime_handle.clone(),
            this: this.clone(),
        })
    }

    /// Where the app keeps the Node it downloads: `<data>/node`.
    fn own_node_root(&self) -> PathBuf {
        self.data_dir.join("node")
    }

    /// Starts downloading Node, unless a download runs, this computer has no pinned release, or one
    /// failed and this is not a retry (a person pressing Try again). Once Node is in place, the
    /// sidecar starts.
    fn start_download(&self, retry: bool) {
        if self.node_source.release.is_none() {
            return;
        }
        {
            let mut download = self.download.lock().unwrap_or_else(|e| e.into_inner());
            match &*download {
                node_download::Progress::Running { .. } => return,
                node_download::Progress::Failed(_) if !retry => return,
                _ => {}
            }
            *download = node_download::Progress::Running { received: 0, total: None };
        }
        let Some(host) = self.this.upgrade() else { return };
        self.runtime_handle.spawn(async move {
            let http = node_download::client(&host.node_source.base);
            let root = host.own_node_root();
            let progress = |received, total| {
                *host.download.lock().unwrap_or_else(|e| e.into_inner()) =
                    node_download::Progress::Running { received, total };
            };
            // fetch answers a program already in place without looking at it again.
            let was_there = host.node_source.release.is_some_and(|r| node_download::program(&root, r.version).is_file());
            let fetched = node_download::fetch(&http, &host.node_source, &root, progress).await;
            let outcome = match fetched {
                Ok(_) if matches!(host.node(true).await, node::Found::Ready { .. }) => node_download::Progress::Idle,
                // One that was already there may have been damaged since (cut short by a power cut,
                // changed by another program), and would be answered again on every Try again. Remove
                // it, and the next try downloads it afresh. One just downloaded matched its checksum, so
                // it stays: a slow first start (a virus scan, say) is not helped by downloading again.
                Ok(program) if was_there => {
                    if let Some(folder) = node_download::version_folder(&root, &program) {
                        let _ = tokio::fs::remove_dir_all(folder).await;
                    }
                    node_download::Progress::Failed(format!(
                        "The Node.js KRNL OS downloaded before would not start, so it was removed. Try again, or install Node.js {} or newer yourself, then check again.",
                        node::MINIMUM
                    ))
                }
                Ok(_) => node_download::Progress::Failed(format!(
                    "The Node.js KRNL OS downloaded would not start. Try again, or install Node.js {} or newer yourself, then check again.",
                    node::MINIMUM
                )),
                Err(message) => node_download::Progress::Failed(message),
            };
            let ready = outcome == node_download::Progress::Idle;
            *host.download.lock().unwrap_or_else(|e| e.into_inner()) = outcome;
            if ready {
                let mut slot = host.record.lock().await;
                if let Ok(record) = host.loaded(&mut slot).await {
                    let record = record.clone();
                    host.apply(&record).await;
                }
            }
        });
    }

    async fn node(&self, fresh: bool) -> node::Found {
        if let Some((at, found)) = self.node.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            // A Node found once is kept while its program is still there. One removed or moved (an
            // upgrade through nvm, say) is looked for again, so a restart does not keep failing.
            let kept = match &found {
                node::Found::Ready { path, .. } => path.is_file(),
                _ => at.elapsed() < NODE_RECHECK,
            };
            if !fresh && kept {
                return found;
            }
        }
        let find = self.find_node.clone();
        // A few runs of Node to ask its version: off the async threads.
        let found = tokio::task::spawn_blocking(move || find()).await.unwrap_or(node::Found::Missing);
        *self.node.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), found.clone()));
        found
    }

    fn keychain_error(e: KeychainEntryError) -> HostError {
        match e {
            KeychainEntryError::Unavailable => HostError::new(
                "connectors_keychain_unavailable",
                "The system keychain is unavailable, so KRNL OS cannot keep connector keys.",
            ),
            KeychainEntryError::Refused => HostError::new(
                "connectors_keychain_locked",
                "The system keychain refused access. Unlock it or allow access, then try again.",
            ),
        }
    }

    /// The record, loaded from the keychain the first time.
    async fn loaded<'a>(&self, slot: &'a mut Option<Record>) -> Result<&'a mut Record, HostError> {
        if slot.is_none() {
            let keychain = self.keychain.clone();
            let text = tokio::task::spawn_blocking(move || keychain.load())
                .await
                .map_err(|_| HostError::new("connectors_failed", "Connectors could not answer. Try again."))?
                .map_err(Self::keychain_error)?;
            let record = match text {
                None => Record::default(),
                Some(text) => serde_json::from_str(&text).map_err(|_| {
                    HostError::new("connectors_keychain_damaged", "The connectors' keychain entry could not be read.")
                })?,
            };
            *slot = Some(record);
        }
        Ok(slot.as_mut().expect("just loaded"))
    }

    async fn save(&self, record: &Record) -> Result<(), HostError> {
        let text = serde_json::to_string(record).expect("a record serialises");
        let keychain = self.keychain.clone();
        tokio::task::spawn_blocking(move || keychain.save(&text))
            .await
            .map_err(|_| HostError::new("connectors_failed", "Connectors could not answer. Try again."))?
            .map_err(Self::keychain_error)
    }

    /// What the sidecar should be running now, if anything.
    async fn spec(&self, record: &Record) -> Option<Spec> {
        let workspace = record.workspace.as_ref()?;
        if record.master_key.is_empty() || !record.connectors.values().any(|c| c.enabled) {
            return None;
        }
        let script = self.runtime.clone()?;
        let node::Found::Ready { path: node, .. } = self.node(false).await else { return None };
        let mut connectors = Map::new();
        let mut secrets = Map::new();
        let mut scrub = vec![record.master_key.clone(), workspace.key.clone(), self.admin_token.clone()];
        for (id, c) in &record.connectors {
            connectors.insert(id.clone(), json!({ "enabled": c.enabled, "config": c.config }));
            if !c.secrets.is_empty() {
                secrets.insert(id.clone(), json!(c.secrets));
                scrub.extend(c.secrets.values().cloned());
            }
        }
        let line = json!({
            "masterKey": record.master_key,
            "workspaceId": workspace.id,
            "krnlUrl": self.core,
            "workspaceKey": workspace.key,
            "adminToken": self.admin_token,
            "project": workspace.project_id,
            "connectors": connectors,
            "secrets": secrets,
        });
        let mut env: Vec<(OsString, OsString)> = Vec::new();
        for name in ["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SystemRoot", "LANG"] {
            if let Some(value) = std::env::var_os(name) {
                env.push((name.into(), value));
            }
        }
        Some(Spec {
            program: node,
            args: vec![script.into(), "host".into(), "--data-dir".into(), self.data_dir.clone().into()],
            env,
            stdin_line: line.to_string(),
            scrub,
        })
    }

    /// Runs, restarts or stops the sidecar to match `record`. False when nothing runs now.
    async fn apply(&self, record: &Record) -> bool {
        let spec = self.spec(record).await;
        let runs = spec.is_some();
        // A connector is on, but this computer has no Node new enough: fetch one.
        let wanted =
            self.runtime.is_some() && record.workspace.is_some() && record.connectors.values().any(|c| c.enabled);
        if !runs && wanted && !matches!(self.node(false).await, node::Found::Ready { .. }) {
            self.start_download(false);
        }
        self.supervisor.set(spec);
        runs
    }

    /// Starts the sidecar if a connector is set up. Called once, when the app starts.
    pub(crate) async fn resume(&self) {
        let mut slot = self.record.lock().await;
        match self.loaded(&mut slot).await {
            Ok(record) => {
                let record = record.clone();
                self.apply(&record).await;
            }
            Err(e) => tracing::warn!(target: "krnl::connectors", "connectors not started: {}", e.message),
        }
    }

    pub(crate) async fn shutdown(&self) {
        self.supervisor.stop(Duration::from_secs(8)).await;
    }

    async fn sidecar_status(&self) -> Option<Value> {
        let State::Running { admin, .. } = self.supervisor.state() else { return None };
        let response = self.http.get(format!("http://127.0.0.1:{admin}/admin/status")).send().await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        serde_json::from_slice(&response.bytes().await.ok()?).ok()
    }

    async fn status(&self, record: &Record, fresh_node: bool) -> Value {
        let node = match self.node(fresh_node).await {
            node::Found::Ready { version, .. } => json!({ "state": "ready", "version": version.to_string() }),
            node::Found::TooOld { version, .. } => json!({ "state": "old", "version": version.to_string() }),
            node::Found::Missing => json!({ "state": "missing" }),
        };
        let sidecar = match self.supervisor.state() {
            State::Stopped => json!({ "state": "stopped" }),
            State::Starting => json!({ "state": "starting" }),
            State::Running { since_ms, .. } => json!({ "state": "running", "since": since_ms }),
            State::Waiting { attempt, retry_at_ms, last_exit, last_error } => json!({
                "state": "restarting", "attempt": attempt, "retryAt": retry_at_ms,
                "lastExit": last_exit, "lastError": last_error,
            }),
        };
        let live = self.sidecar_status().await;
        let reported = |id: &str| -> Option<Value> {
            live.as_ref()?.get("connectors")?.as_array()?.iter().find(|c| c["id"] == id).cloned()
        };
        let connectors: Vec<Value> = KINDS
            .iter()
            .map(|k| {
                let kept = record.connectors.get(k.id);
                let mut out = json!({
                    "id": k.id,
                    "available": k.unavailable.is_none(),
                    "note": k.unavailable,
                    "configured": kept.is_some(),
                    "enabled": kept.is_some_and(|c| c.enabled),
                    "config": kept.map(|c| Value::Object(c.config.clone())).unwrap_or(Value::Null),
                    "secrets": k.secrets.iter().map(|s| (s.to_string(), json!(kept.is_some_and(|c| c.secrets.contains_key(*s))))).collect::<Map<_, _>>(),
                });
                if let Some(r) = reported(k.id) {
                    let streams = r["streams"].as_array().cloned().unwrap_or_default();
                    let last_success = streams.iter().filter_map(|s| s["lastSuccessAt"].as_str()).max().map(str::to_owned);
                    let failing = streams.iter().find(|s| s["consecutiveFailures"].as_u64().unwrap_or(0) > 0);
                    out["loaded"] = r["loaded"].clone();
                    out["loadError"] = r["error"].clone();
                    out["lastSuccessAt"] = json!(last_success);
                    out["lastError"] = failing.map(|s| s["lastError"].clone()).unwrap_or(Value::Null);
                    out["failures"] = failing.map(|s| s["consecutiveFailures"].clone()).unwrap_or(json!(0));
                    let running = live.as_ref().and_then(|l| l["running"].as_array().cloned()).unwrap_or_default();
                    out["syncing"] = json!(running.iter().any(|r| r.as_str().is_some_and(|r| r.starts_with(&format!("{}/", k.id)))));
                }
                out
            })
            .collect();
        let download = match &*self.download.lock().unwrap_or_else(|e| e.into_inner()) {
            node_download::Progress::Idle => Value::Null,
            node_download::Progress::Running { received, total } => {
                json!({ "state": "downloading", "received": received, "total": total })
            }
            node_download::Progress::Failed(message) => json!({ "state": "failed", "message": message }),
        };
        json!({
            "runtime": {
                "node": node,
                "minimumNode": node::MINIMUM.to_string(),
                "bundled": self.runtime.is_some(),
                // The Node this app downloads when there is none new enough, if it can for this computer.
                "download": download,
                "downloadVersion": self.node_source.release.map(|r| r.version),
            },
            "sidecar": sidecar,
            "workspace": record.workspace.as_ref().map(|w| json!({ "id": w.id, "projectId": w.project_id, "projectName": w.project_name, "keyEndsAt": w.expires_at })),
            "connectors": connectors,
        })
    }

    async fn save_setup(&self, setup: Setup) -> Result<HostReply, HostError> {
        let kind = kind(&setup.connector)?;
        if let Some(why) = kind.unavailable {
            return Err(HostError::new("connector_unavailable", why));
        }
        let config = checked_config(kind.id, &setup.config)?;
        let mut slot = self.record.lock().await;
        let record = self.loaded(&mut slot).await?;
        let mut next = record.clone();
        let kept = next.connectors.get(kind.id);
        let mut secrets = kept.map(|c| c.secrets.clone()).unwrap_or_default();
        for (name, value) in &setup.secrets {
            if !kind.secrets.contains(&name.as_str()) {
                return Err(HostError::new("bad_request", "That connector has no key by that name."));
            }
            if !value.trim().is_empty() {
                secrets.insert(name.clone(), checked_secret(kind.id, name, value)?);
            }
        }
        if kind.secrets.iter().copied().any(|s| !secrets.contains_key(s)) {
            let what = match kind.id {
                "github" => "Paste a GitHub personal access token that can read billing.",
                "stripe" => "Paste a restricted Stripe key (rk_live_ or rk_test_).",
                _ => "Paste the connector's key.",
            };
            return Err(invalid(what));
        }
        if let Some(Credential { key_id, key, expires_at }) = setup.credential {
            next.workspace = Some(Workspace {
                id: setup.workspace_id,
                project_id: setup.project_id,
                project_name: setup.project_name,
                key_id,
                key,
                expires_at,
            });
        } else if let Some(w) = next.workspace.as_mut() {
            w.project_name = setup.project_name;
        } else {
            return Err(HostError::new("connectors_failed", "Connectors could not answer. Try again."));
        }
        if next.master_key.is_empty() {
            next.master_key = krnl_keys::new_hex_key();
        }
        next.connectors.insert(kind.id.to_owned(), Connector { enabled: setup.enabled, config, secrets });
        self.save(&next).await?;
        *record = next.clone();
        self.apply(&next).await;
        Ok(self.status(&next, false).await.into())
    }

    async fn handle_request(&self, request: HostRequest) -> Result<HostReply, HostError> {
        match request {
            HostRequest::Status => {
                let mut slot = self.record.lock().await;
                let record = self.loaded(&mut slot).await?.clone();
                drop(slot);
                // Asked again after Node was missing: look again, and start if it is there now.
                let was_missing = !matches!(self.node(false).await, node::Found::Ready { .. });
                if was_missing && matches!(self.node(true).await, node::Found::Ready { .. }) {
                    self.apply(&record).await;
                }
                Ok(self.status(&record, false).await.into())
            }
            HostRequest::Save(setup) => self.save_setup(setup).await,
            HostRequest::Enable { connector, enabled } => {
                kind(&connector)?;
                let mut slot = self.record.lock().await;
                let record = self.loaded(&mut slot).await?;
                let mut next = record.clone();
                let Some(c) = next.connectors.get_mut(&connector) else {
                    return Err(HostError::new("not_found", "Set this connector up first."));
                };
                c.enabled = enabled;
                self.save(&next).await?;
                *record = next.clone();
                self.apply(&next).await;
                Ok(self.status(&next, false).await.into())
            }
            HostRequest::Remove { connector } => {
                kind(&connector)?;
                let mut slot = self.record.lock().await;
                let record = self.loaded(&mut slot).await?;
                let mut next = record.clone();
                next.connectors.remove(&connector);
                let workspace_id = next.workspace.as_ref().map(|w| w.id.clone());
                // With nothing left, the sidecar's workspace key goes too. The master key stays, so
                // the vault on disk can still be opened if a connector is set up again.
                let gone = if next.connectors.is_empty() { next.workspace.take() } else { None };
                self.save(&next).await?;
                *record = next.clone();
                // A sidecar that starts again drops the removed connector's keys from its vault
                // (packages/connectors host.ts). One that does not (nothing left on, no Node, no
                // runtime) would leave them there, so the vault is deleted once it has stopped. The
                // keychain holds every key the vault is made from, and the next start makes it again.
                if !self.apply(&next).await {
                    self.supervisor.stop(Duration::from_secs(8)).await;
                    if let Some(id) = &workspace_id {
                        self.forget_vault(id);
                    }
                }
                Ok(HostReply { value: self.status(&next, false).await, release: gone.map(|w| w.key_id) })
            }
            HostRequest::Renew(Credential { key_id, key, expires_at }) => {
                let mut slot = self.record.lock().await;
                let record = self.loaded(&mut slot).await?;
                let mut next = record.clone();
                let Some(w) = next.workspace.as_mut() else {
                    return Err(HostError::new("not_found", "Connectors are not set up."));
                };
                let old = std::mem::replace(&mut w.key_id, key_id);
                w.key = key;
                w.expires_at = expires_at;
                self.save(&next).await?;
                *record = next.clone();
                // The sidecar starts again with the new key.
                self.apply(&next).await;
                Ok(HostReply { value: Value::Null, release: Some(old) })
            }
            HostRequest::InstallNode => {
                let mut slot = self.record.lock().await;
                let record = self.loaded(&mut slot).await?.clone();
                drop(slot);
                if !matches!(self.node(true).await, node::Found::Ready { .. }) {
                    self.start_download(true);
                }
                Ok(self.status(&record, false).await.into())
            }
            HostRequest::Sync { connector } => {
                let State::Running { admin, .. } = self.supervisor.state() else {
                    return Err(HostError::new("connectors_not_running", "Connectors are not running right now."));
                };
                if let Some(c) = &connector {
                    kind(c)?;
                }
                let query = connector.map(|c| format!("?connector={c}")).unwrap_or_default();
                let response = self
                    .http
                    .post(format!("http://127.0.0.1:{admin}/admin/sync{query}"))
                    .bearer_auth(&self.admin_token)
                    .send()
                    .await
                    .map_err(|_| HostError::new("connectors_not_running", "Connectors are not running right now."))?;
                if response.status() == reqwest::StatusCode::NOT_FOUND {
                    return Err(HostError::new("connector_not_running", "That connector is off or did not load."));
                }
                if !response.status().is_success() {
                    return Err(HostError::new("connectors_failed", "The sync could not start. Try again."));
                }
                let mut slot = self.record.lock().await;
                let record = self.loaded(&mut slot).await?.clone();
                Ok(self.status(&record, false).await.into())
            }
        }
    }

    /// Deletes the sidecar's vault for `workspace_id` (`<data>/connectors/<id>/vault.json`).
    fn forget_vault(&self, workspace_id: &str) {
        // An id from the core is plain letters and digits; anything else is not a folder of ours.
        if workspace_id.is_empty() || !workspace_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
            return;
        }
        let vault = self.data_dir.join("connectors").join(workspace_id).join("vault.json");
        match std::fs::remove_file(&vault) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                tracing::warn!(target: "krnl::connectors", "the connectors' vault was not deleted ({})", e.kind())
            }
        }
    }

    fn held_now(&self, record: &Record) -> Option<Held> {
        record.workspace.as_ref().map(|w| Held {
            workspace_id: w.id.clone(),
            project_id: w.project_id.clone(),
            key_id: w.key_id.clone(),
        })
    }
}

impl ConnectorsHost for Host {
    fn held(&self) -> HostFuture<'_, Option<Held>> {
        Box::pin(async move {
            let mut slot = self.record.lock().await;
            let record = self.loaded(&mut slot).await?;
            Ok(self.held_now(record))
        })
    }

    fn handle(&self, request: HostRequest) -> HostFuture<'_, HostReply> {
        Box::pin(self.handle_request(request))
    }
}

/// The sidecar's data folder for the database at `db`: `<db>.connectors`, beside it.
pub(crate) fn data_dir(db: &Path) -> PathBuf {
    let mut name = db.as_os_str().to_owned();
    name.push(".connectors");
    PathBuf::from(name)
}

/// Makes the connectors' host, and starts the sidecar on `runtime` if a connector is set up. Each core
/// made is given it (`App::install_connectors`), so a moved workspace's core keeps the same sidecar. The
/// host is stopped when the app exits (main.rs).
pub(crate) fn host(
    runtime: &tokio::runtime::Handle,
    profile: &str,
    db: &Path,
    origin: &str,
    resources: Option<PathBuf>,
) -> Arc<Host> {
    let data = data_dir(db);
    let source = node_download::Source::default();
    let own = source.release.map(|r| node_download::program(&data.join("node"), r.version));
    let host = Host::new(
        Arc::new(krnl_keys::ConnectorsEntry::new(profile, db)),
        runtime,
        origin.to_owned(),
        data,
        find_runtime(resources),
        Arc::new(move || node::find(own.clone())),
        source,
        Backoff::default(),
    );
    let resumed = host.clone();
    runtime.spawn(async move { resumed.resume().await });
    host
}

/// How often the app checks whether the sidecar's workspace key nears its end.
const RENEW_EVERY: Duration = Duration::from_secs(12 * 60 * 60);

/// Renews the sidecar's workspace key when it nears its end (krnl-api `renew_if_due`): now, and every
/// `RENEW_EVERY` while the app is open. Holds the app weakly, so it never keeps the core alive.
pub(crate) fn keep_key_fresh(runtime: &tokio::runtime::Handle, app: &Arc<krnl_api::App>) {
    let app = Arc::downgrade(app);
    runtime.spawn(async move {
        let mut every = tokio::time::interval(RENEW_EVERY);
        loop {
            every.tick().await;
            let Some(app) = app.upgrade() else { return };
            krnl_api::native_connectors::renew_if_due(&app).await;
        }
    });
}

#[cfg(test)]
mod tests;
