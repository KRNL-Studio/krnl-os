//! KRNL Cloud homes: the app signs in to KRNL Cloud once (krnl-api `cloud_device` has the protocol), and
//! each of the account's workspaces is a home of its own at its own address.
//!
//! The sign-in runs in the system browser and comes back to a loopback port the app listens on for that one
//! sign-in. What it leaves is a device grant and the key it is bound to, kept together in the keychain
//! (`ACCOUNT_REF`), never given to the page. A Cloud home's own keychain record names its workspace instead
//! of holding a token (remote_homes.rs `Record`). When the page asks a Cloud home for something, a
//! workspace token is fetched with the grant (at most ten minutes long, kept in memory only) and only sent
//! to the address the dashboard names for that workspace, which must be the home's own.
//!
//! The dashboard is `https://app.krnlcloud.app`, or `KRNL_CLOUD_URL` (https, or http on a loopback address
//! for a KRNL Cloud run locally). The page never chooses it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use krnl_api::cloud_device::client::{Client, CloudWorkspace, DeviceKey, Direct, Net, Refused};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use url::Url;

use super::{origin_of, Keychain};

/// The keychain record the account's grant is kept in. A home's sign-in name can never be this one.
pub const ACCOUNT_REF: &str = "krnl_cloud_account";
pub const DEFAULT_DASHBOARD: &str = "https://app.krnlcloud.app";
/// How long the browser sign-in may take.
const SIGN_IN_WAIT: Duration = Duration::from_secs(10 * 60);
/// A workspace token this close to its end is fetched again.
const MARGIN_SECS: i64 = 60;

/// The dashboard this app signs in to.
pub fn dashboard() -> String {
    std::env::var("KRNL_CLOUD_URL")
        .ok()
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| DEFAULT_DASHBOARD.into())
}

/// The account's record in the keychain.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountRecord {
    dashboard: String,
    grant: String,
    /// The device key, PKCS#8, base64.
    key: String,
    grant_id: String,
    #[serde(default)]
    email: String,
}

/// What the page is told about the account: never the grant.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub email: String,
    pub dashboard: String,
    pub workspaces: Vec<CloudWorkspace>,
    /// Signed in, but KRNL Cloud could not be asked for the workspaces just now.
    pub error: Option<String>,
}

struct Cached {
    token: String,
    expires_at: i64,
    origin: String,
}

pub struct Cloud {
    net: Arc<dyn Net>,
    dashboard: String,
    tokens: Mutex<HashMap<String, Cached>>,
    /// One workspace token fetched at a time: each one refreshes the WorkOS session at the dashboard.
    minting: AsyncMutex<()>,
    /// The sign-in waiting on the browser, which `cancel` ends.
    signing_in: Mutex<Option<Arc<Notify>>>,
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

impl Default for Cloud {
    fn default() -> Self {
        Cloud::new(Arc::new(Direct), dashboard())
    }
}

impl Cloud {
    pub fn new(net: Arc<dyn Net>, dashboard: String) -> Cloud {
        Cloud {
            net,
            dashboard,
            tokens: Mutex::new(HashMap::new()),
            minting: AsyncMutex::new(()),
            signing_in: Mutex::new(None),
        }
    }

    fn client(&self, dashboard: &str) -> Result<Client, String> {
        Client::with_net(dashboard, self.net.clone()).map_err(|e| format!("{e:#}"))
    }

    fn load(keychain: &Arc<dyn Keychain>) -> Result<Option<(AccountRecord, DeviceKey)>, String> {
        let Some(raw) = keychain.load(ACCOUNT_REF)? else { return Ok(None) };
        let damaged = || "The saved KRNL Cloud sign-in is damaged. Sign in again.".to_owned();
        let record: AccountRecord = serde_json::from_str(&raw).map_err(|_| damaged())?;
        let pkcs8 = B64.decode(&record.key).map_err(|_| damaged())?;
        let key = DeviceKey::from_pkcs8(&pkcs8).map_err(|_| damaged())?;
        Ok(Some((record, key)))
    }

    async fn account(&self, keychain: &Arc<dyn Keychain>) -> Result<Option<(AccountRecord, DeviceKey)>, String> {
        let keychain = keychain.clone();
        tauri::async_runtime::spawn_blocking(move || Cloud::load(&keychain))
            .await
            .map_err(|_| "The keychain did not answer.".to_owned())?
    }

    /// The grant is gone at the dashboard: forget it here too.
    async fn signed_out(&self, keychain: &Arc<dyn Keychain>) {
        self.tokens.lock().unwrap().clear();
        let keychain = keychain.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || keychain.remove(ACCOUNT_REF)).await;
    }

    /// Sign in through the system browser (`open` sends it to the dashboard) and keep the grant. One sign-in
    /// at a time; `cancel` ends the one waiting.
    pub async fn sign_in(
        &self,
        keychain: &Arc<dyn Keychain>,
        device: &str,
        open: impl FnOnce(&Url) -> bool,
    ) -> Result<Account, String> {
        let cancelled = Arc::new(Notify::new());
        {
            let mut current = self.signing_in.lock().unwrap();
            if current.is_some() {
                return Err("A KRNL Cloud sign-in is already waiting in your browser.".into());
            }
            *current = Some(cancelled.clone());
        }
        let result = async {
            let client = self.client(&self.dashboard)?;
            let pending = client.begin(device).await.map_err(|e| format!("{e:#}"))?;
            if !open(&pending.authorize_url) {
                return Err("KRNL OS could not open your browser to sign in.".into());
            }
            let key = DeviceKey::generate().map_err(|e| format!("{e:#}"))?;
            let signed = tokio::select! {
                () = cancelled.notified() => return Err("The sign-in was cancelled.".into()),
                signed = client.finish(pending, &key, device, SIGN_IN_WAIT) => signed.map_err(|e| format!("{e:#}"))?,
            };
            let record = AccountRecord {
                dashboard: origin_of(client.dashboard()),
                grant: signed.grant,
                key: B64.encode(key.pkcs8()),
                grant_id: signed.grant_id,
                email: signed.email,
            };
            let text = serde_json::to_string(&record).map_err(|e| e.to_string())?;
            let keychain = keychain.clone();
            tauri::async_runtime::spawn_blocking(move || keychain.save(ACCOUNT_REF, &text))
                .await
                .map_err(|_| "The keychain did not answer.".to_owned())??;
            self.tokens.lock().unwrap().clear();
            self.listing(&client, &record, &key)
                .await
                .map_err(|()| "KRNL Cloud signed this device out straight away. Try again.".to_owned())
        }
        .await;
        *self.signing_in.lock().unwrap() = None;
        result
    }

    /// End the sign-in waiting on the browser, if one is.
    pub fn cancel(&self) {
        if let Some(waiting) = self.signing_in.lock().unwrap().as_ref() {
            waiting.notify_one();
        }
    }

    /// The account as the dashboard lists it now; `Err` when the dashboard has signed this device out.
    async fn listing(&self, client: &Client, record: &AccountRecord, key: &DeviceKey) -> Result<Account, ()> {
        let base = Account {
            email: record.email.clone(),
            dashboard: record.dashboard.clone(),
            workspaces: Vec::new(),
            error: None,
        };
        match client.workspaces(&record.grant, key).await {
            Ok(listing) => Ok(Account {
                email: if listing.email.is_empty() { base.email } else { listing.email },
                workspaces: listing.workspaces,
                ..base
            }),
            Err(e) if e.is::<Refused>() => Err(()),
            Err(e) => Ok(Account { error: Some(format!("{e:#}")), ..base }),
        }
    }

    /// The signed-in account and its workspaces, or None when this device is not signed in (or the
    /// dashboard has signed it out).
    pub async fn status(&self, keychain: &Arc<dyn Keychain>) -> Result<Option<Account>, String> {
        let Some((record, key)) = self.account(keychain).await? else { return Ok(None) };
        let client = self.client(&record.dashboard)?;
        let account = self.listing(&client, &record, &key).await;
        match account {
            Err(()) => {
                self.signed_out(keychain).await;
                Ok(None)
            }
            Ok(account) => Ok(Some(account)),
        }
    }

    /// Sign this device out: at the dashboard if it answers, and here whatever it says.
    pub async fn sign_out(&self, keychain: &Arc<dyn Keychain>) -> Result<(), String> {
        if let Ok(Some((record, key))) = self.account(keychain).await {
            if let Ok(client) = self.client(&record.dashboard) {
                let _ = client.sign_out(&record.grant, &key).await;
            }
        }
        self.tokens.lock().unwrap().clear();
        let keychain = keychain.clone();
        tauri::async_runtime::spawn_blocking(move || keychain.remove(ACCOUNT_REF))
            .await
            .map_err(|_| "The keychain did not answer.".to_owned())?
    }

    /// Forget a workspace token the gateway refused, so the next request fetches a new one.
    pub fn drop_token(&self, workspace: &str) {
        self.tokens.lock().unwrap().remove(workspace);
    }

    /// A workspace token for `workspace`, to be sent to `origin` only: the address the dashboard names for it
    /// must be `origin`.
    pub async fn token(&self, keychain: &Arc<dyn Keychain>, workspace: &str, origin: &Url) -> Result<String, String> {
        let want = origin_of(origin);
        let fresh = |tokens: &HashMap<String, Cached>| {
            tokens
                .get(workspace)
                .filter(|c| c.expires_at > now() + MARGIN_SECS && c.origin == want)
                .map(|c| c.token.clone())
        };
        if let Some(token) = fresh(&self.tokens.lock().unwrap()) {
            return Ok(token);
        }
        let _one = self.minting.lock().await;
        if let Some(token) = fresh(&self.tokens.lock().unwrap()) {
            return Ok(token);
        }
        let (record, key) =
            self.account(keychain).await?.ok_or("Sign in to KRNL Cloud on this device to open this home.")?;
        let client = self.client(&record.dashboard)?;
        let minted = match client.workspace_token(&record.grant, &key, workspace).await {
            Ok(minted) => minted,
            Err(e) if e.is::<Refused>() => {
                self.signed_out(keychain).await;
                return Err(e.to_string());
            }
            Err(e) => return Err(format!("{e:#}")),
        };
        if minted.origin != want {
            return Err(
                "KRNL Cloud names another address for this workspace. Remove this home and add it again.".into()
            );
        }
        self.tokens.lock().unwrap().insert(
            workspace.to_owned(),
            Cached { token: minted.token.clone(), expires_at: minted.expires_at, origin: minted.origin },
        );
        Ok(minted.token)
    }
}

/// Open `url` in the system browser: an https address, or http on this machine's loopback.
pub fn open_in_browser(url: &Url) -> bool {
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback)) {
        return false;
    }
    let url = url.as_str();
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

/// A page on the dashboard the person is sent to from Settings: the dashboard itself, or a workspace's
/// billing.
pub fn dashboard_page(dashboard: &str, page: &str, workspace: Option<&str>) -> Result<Url, String> {
    let base = Client::new(dashboard).map_err(|e| format!("{e:#}"))?.dashboard().clone();
    let workspace = workspace.map(|w| uuid_text(w).ok_or("Not a KRNL Cloud workspace.")).transpose()?;
    let path = match (page, workspace) {
        ("dashboard", _) => "/".to_owned(),
        ("billing", Some(id)) => format!("/workspaces/{id}/billing-portal"),
        _ => return Err("Not a KRNL Cloud page.".into()),
    };
    base.join(&path).map_err(|_| "Not a KRNL Cloud page.".to_owned())
}

/// A workspace id as the dashboard writes them: a lowercase hyphenated UUID.
pub fn uuid_text(text: &str) -> Option<String> {
    let ok = text.len() == 36
        && text.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        });
    ok.then(|| text.to_owned())
}
