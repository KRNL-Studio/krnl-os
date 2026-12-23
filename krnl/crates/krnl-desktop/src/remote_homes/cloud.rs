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
//! The dashboard is `https://app.krnlcloud.app`. A debug or smoke build may name another with
//! `KRNL_CLOUD_URL` (https, or http on a loopback address for a KRNL Cloud run locally); a release build
//! takes it only for a dashboard on this computer, so nothing outside the app can send it elsewhere. The
//! page never chooses it.

use std::collections::HashMap;
use std::sync::atomic::AtomicI64;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use krnl_api::cloud_device::client::{
    is_clock, Client, CloudWorkspace, DeviceKey, Direct, Forbidden, Net, NotOpen, Refused,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex as AsyncMutex, Notify};
use url::Url;

use super::{origin_of, Keychain};

/// The keychain record the account's grant is kept in. A home's sign-in name can never be this one.
pub const ACCOUNT_REF: &str = "krnl_cloud_account";
pub const DEFAULT_DASHBOARD: &str = "https://app.krnlcloud.app";
/// How long the browser sign-in may take.
const SIGN_IN_WAIT: Duration = Duration::from_secs(10 * 60);
const SIGN_IN: &str = "Sign in to KRNL Cloud on this device to open this home.";
/// A workspace token this close to its end is fetched again.
const MARGIN_SECS: i64 = 60;

/// The dashboard this app signs in to.
pub fn dashboard() -> String {
    dashboard_from(std::env::var("KRNL_CLOUD_URL").ok().as_deref(), cfg!(any(debug_assertions, feature = "smoke")))
}

/// The dashboard `KRNL_CLOUD_URL` names, if this build may take it: any in a debug or smoke build, and only
/// one on this computer's loopback in a release build. Otherwise the default.
pub fn dashboard_from(named: Option<&str>, any: bool) -> String {
    named
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .filter(|v| {
            any || Url::parse(v).is_ok_and(|u| {
                matches!(u.host(), Some(url::Host::Ipv4(ip)) if ip.is_loopback())
                    || matches!(u.host(), Some(url::Host::Ipv6(ip)) if ip.is_loopback())
            })
        })
        .map_or_else(|| DEFAULT_DASHBOARD.into(), str::to_owned)
}

/// Why a workspace token could not be had. The kinds are the connection test's (remote_homes.rs `Probe`):
/// only `SignedOut` asks the person to sign in again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenError {
    /// Not signed in, or KRNL Cloud ended this device's sign-in: signing in again is the way on.
    SignedOut(String),
    /// The workspace is not running now (suspended, starting, being deleted), or the dashboard does not
    /// know it. The sign-in is fine.
    NotOpen(String),
    /// KRNL Cloud could not be reached or did not answer as it should. The sign-in is kept.
    Unavailable(String),
}

impl TokenError {
    /// The connection test's kind for this.
    pub fn kind(&self) -> &'static str {
        match self {
            TokenError::SignedOut(_) => "auth",
            TokenError::NotOpen(_) => "server",
            TokenError::Unavailable(_) => "unreachable",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            TokenError::SignedOut(m) | TokenError::NotOpen(m) | TokenError::Unavailable(m) => m,
        }
    }
}

impl From<TokenError> for String {
    fn from(error: TokenError) -> String {
        error.message().to_owned()
    }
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
    pub(super) runners: Option<Arc<super::Runners>>,
    net: Arc<dyn Net>,
    dashboard: String,
    tokens: Mutex<HashMap<String, Cached>>,
    /// One workspace token fetched at a time: each one refreshes the WorkOS session at the dashboard.
    minting: AsyncMutex<()>,
    /// How far this computer's clock is from the dashboard's, as the dashboard last said.
    clock: Arc<AtomicI64>,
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
            runners: None,
            net,
            dashboard,
            tokens: Mutex::new(HashMap::new()),
            minting: AsyncMutex::new(()),
            clock: Arc::new(AtomicI64::new(0)),
            signing_in: Mutex::new(None),
        }
    }

    fn client(&self, dashboard: &str) -> Result<Client, String> {
        Client::with_net(dashboard, self.net.clone())
            .map(|c| c.with_clock(self.clock.clone()))
            .map_err(|e| format!("{e:#}"))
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

    // Hold the write lock until the account record has changed. A concurrent start
    // then sees either the old account before cleanup or the new record afterwards.
    async fn stop_runners(&self) -> Result<Option<tokio::sync::RwLockWriteGuard<'_, ()>>, String> {
        let Some(runners) = &self.runners else { return Ok(None) };
        let held = runners.cloud_session.write().await;
        let children = runners.clone();
        tauri::async_runtime::spawn_blocking(move || children.forget_cloud())
            .await
            .map_err(|_| "Could not stop the Cloud runners.")??;
        Ok(Some(held))
    }

    /// The dashboard has revoked this grant. Forget it here too.
    async fn signed_out(&self, keychain: &Arc<dyn Keychain>) {
        let _held = self.stop_runners().await;
        self.tokens.lock().unwrap().clear();
        let keychain = keychain.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || keychain.remove(ACCOUNT_REF)).await;
    }

    /// Sign in through the system browser (`open` sends it to the dashboard) and keep the grant. One sign-in
    /// at a time: a new one ends the one still waiting (a page that reloaded, or a browser step that never came
    /// back), and `cancel` ends the one waiting.
    pub async fn sign_in(
        &self,
        keychain: &Arc<dyn Keychain>,
        device: &str,
        open: impl FnOnce(&Url) -> bool,
    ) -> Result<Account, String> {
        let cancelled = Arc::new(Notify::new());
        if let Some(earlier) = self.signing_in.lock().unwrap().replace(cancelled.clone()) {
            earlier.notify_one();
        }
        let result = async {
            let client = self.client(&self.dashboard)?;
            client
                .reachable()
                .await
                .map_err(|_| "KRNL Cloud cannot be reached just now. Try again later.".to_owned())?;
            let pending = client.begin(device).await.map_err(|e| format!("{e:#}"))?;
            if !open(&pending.authorize_url) {
                return Err("KRNL OS could not open your browser to sign in.".into());
            }
            let key = DeviceKey::generate().map_err(|e| format!("{e:#}"))?;
            let signed = tokio::select! {
                () = cancelled.notified() => return Err("The sign-in was cancelled.".into()),
                signed = client.finish(pending, &key, SIGN_IN_WAIT) => signed.map_err(|e| format!("{e:#}"))?,
            };
            let record = AccountRecord {
                dashboard: origin_of(client.dashboard()),
                grant: signed.grant,
                key: B64.encode(key.pkcs8()),
                grant_id: signed.grant_id,
                email: signed.email,
            };
            let _held = if self
                .saved(keychain)
                .await
                .ok()
                .flatten()
                .is_none_or(|old| old.email != record.email || old.dashboard != record.dashboard)
            {
                self.stop_runners().await?
            } else {
                None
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
        let mut current = self.signing_in.lock().unwrap();
        // A later sign-in may have taken the slot: it stays.
        if current.as_ref().is_some_and(|c| Arc::ptr_eq(c, &cancelled)) {
            *current = None;
        }
        drop(current);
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

    /// The signed-in account as this device keeps it, with no workspaces: KRNL Cloud is not asked.
    pub async fn saved(&self, keychain: &Arc<dyn Keychain>) -> Result<Option<Account>, String> {
        Ok(self.account(keychain).await?.map(|(record, _)| Account {
            email: record.email,
            dashboard: record.dashboard,
            workspaces: Vec::new(),
            error: None,
        }))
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
        let _held = self.stop_runners().await?;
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
    pub async fn token(
        &self,
        keychain: &Arc<dyn Keychain>,
        workspace: &str,
        origin: &Url,
    ) -> Result<String, TokenError> {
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
        let (record, key) = match self.account(keychain).await {
            Ok(Some(account)) => account,
            Ok(None) => return Err(TokenError::SignedOut(SIGN_IN.into())),
            // A damaged record is no sign-in; a keychain that did not answer may answer next time.
            Err(message) if message.contains("damaged") => return Err(TokenError::SignedOut(message)),
            Err(message) => return Err(TokenError::Unavailable(message)),
        };
        let client = self.client(&record.dashboard).map_err(TokenError::SignedOut)?;
        let minted = match client.workspace_token(&record.grant, &key, workspace).await {
            Ok(minted) => minted,
            Err(e) if e.is::<Refused>() => {
                self.signed_out(keychain).await;
                return Err(TokenError::SignedOut(e.to_string()));
            }
            Err(e) if e.is::<NotOpen>() => return Err(TokenError::NotOpen(e.to_string())),
            Err(e) if is_clock(&e) => return Err(TokenError::Unavailable(e.to_string())),
            // The account cannot open this workspace with the session it has (a Team workspace's
            // organisation): signing in again, to that organisation, is the way on.
            Err(e) if e.is::<Forbidden>() => return Err(TokenError::SignedOut(e.to_string())),
            Err(e) => return Err(TokenError::Unavailable(format!("{e:#}"))),
        };
        if minted.origin != want {
            return Err(TokenError::SignedOut(
                "KRNL Cloud names another address for this workspace. Remove this home and add it again.".into(),
            ));
        }
        self.tokens.lock().unwrap().insert(
            workspace.to_owned(),
            Cached { token: minted.token.clone(), expires_at: minted.expires_at, origin: minted.origin },
        );
        Ok(minted.token)
    }
}

/// Open `url` in the system browser: an https address, or http on this machine's loopback. Waits for the
/// opener's answer, so signing in can say when the browser did not open.
pub fn open_in_browser(url: &Url) -> bool {
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback)) {
        return false;
    }
    crate::system_open::open_in_browser_and_wait(url.as_str())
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
