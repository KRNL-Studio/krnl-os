//! The app's side of signing in to KRNL Cloud (see the parent module): the loopback sign-in, the device
//! key, and the dashboard's routes for a signed-in device. The desktop app keeps the grant and the key in
//! the system keychain; nothing here writes anything down.

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, ensure, Context as _, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use bytes::Bytes;
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use url::Url;
use zeroize::Zeroizing;

use super::{
    loopback_redirect, pkce_challenge, plain_secret, proof_message, AUTHORIZE, CALLBACK, GATEWAY_PREFIX, GRANT_PREFIX,
    PROOF_HEADER, SIGN_OUT, TOKEN, WORKSPACES,
};

/// One request to the dashboard, start to end.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
/// What the dashboard answers is small JSON.
const MAX_ANSWER: usize = 256 * 1024;
/// The browser's one request to the loopback listener.
const MAX_CALLBACK: usize = 16 * 1024;
const CALLBACK_READ: Duration = Duration::from_secs(5);

/// The dashboard refused the device's grant (or code): it was revoked, ran out, or never was. Signing in
/// again is the only way on.
#[derive(Debug)]
pub struct Refused(pub String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refused {}

/// The dashboard does not know the workspace, or it is not running now (suspended, starting, being
/// deleted). The grant is fine.
#[derive(Debug)]
pub struct NotOpen(pub String);

impl std::fmt::Display for NotOpen {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for NotOpen {}

/// The account is signed in, but its session cannot open this workspace (a Team workspace's organisation).
#[derive(Debug)]
pub struct Forbidden(pub String);

impl std::fmt::Display for Forbidden {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Forbidden {}

/// A 401 for a proof whose signature was good but whose time was too far from the dashboard's clock, with
/// that clock. Never a sign-out.
#[derive(Debug)]
struct Skewed(i64);

impl std::fmt::Display for Skewed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("This computer's clock is too far from KRNL Cloud's. Set the clock and try again.")
    }
}

impl std::error::Error for Skewed {}

/// Whether `error` says this computer's clock is off, not that the device was signed out.
pub fn is_clock(error: &anyhow::Error) -> bool {
    error.is::<Skewed>()
}

/// The key a device's grant is bound to: ECDSA P-256, kept as PKCS#8 beside the grant.
pub struct DeviceKey {
    pair: EcdsaKeyPair,
    pkcs8: Zeroizing<Vec<u8>>,
}

impl DeviceKey {
    pub fn generate() -> Result<DeviceKey> {
        let rng = SystemRandom::new();
        let doc = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng)
            .map_err(|_| anyhow!("could not make a device key"))?;
        DeviceKey::from_pkcs8(doc.as_ref())
    }

    pub fn from_pkcs8(pkcs8: &[u8]) -> Result<DeviceKey> {
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8, &SystemRandom::new())
            .map_err(|_| anyhow!("the saved device key is damaged"))?;
        Ok(DeviceKey { pair, pkcs8: Zeroizing::new(pkcs8.to_vec()) })
    }

    pub fn pkcs8(&self) -> &[u8] {
        &self.pkcs8
    }

    /// The public key as the dashboard keeps it: the uncompressed point, base64url.
    pub fn public(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.pair.public_key().as_ref())
    }

    /// The proof header's value for one request now.
    pub fn proof(&self, method: &str, path: &str, credential: &str) -> Result<String> {
        self.proof_at(method, path, credential, jiff::Timestamp::now().as_second())
    }

    pub fn proof_at(&self, method: &str, path: &str, credential: &str, at: i64) -> Result<String> {
        self.sign(&at.to_string(), &proof_message(method, path, at, credential))
    }

    pub fn body_proof_at(&self, method: &str, path: &str, credential: &str, at: i64, body: &[u8]) -> Result<String> {
        let digest = Sha256::digest(body).into();
        self.sign(
            &format!("v2.{at}.{}", hex::encode(digest)),
            &super::proof_message_v2(method, path, at, credential, &digest),
        )
    }

    fn sign(&self, prefix: &str, message: &str) -> Result<String> {
        let sig = self
            .pair
            .sign(&SystemRandom::new(), message.as_bytes())
            .map_err(|_| anyhow!("could not sign with the device key"))?;
        Ok(format!("{prefix}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref())))
    }
}

/// Where a request to a URL is sent. The network as it is, or, in tests, a local server named by host.
pub trait Net: Send + Sync {
    /// The URL to connect to, and the `Host` to name, for `url`.
    fn route(&self, url: &Url) -> (Url, Option<String>);
}

/// The network as it is.
pub struct Direct;

impl Net for Direct {
    fn route(&self, url: &Url) -> (Url, Option<String>) {
        (url.clone(), None)
    }
}

/// A sign-in under way: the browser is sent to `authorize_url`, which ends at the loopback listener.
pub struct Pending {
    pub authorize_url: Url,
    listener: TcpListener,
    redirect: Url,
    state: String,
    verifier: Zeroizing<String>,
}

/// A device signed in: its grant (secret) and who it is.
#[derive(Deserialize)]
pub struct Signed {
    pub grant: String,
    pub grant_id: String,
    #[serde(default)]
    pub email: String,
}

impl std::fmt::Debug for Signed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Signed").field("grant_id", &self.grant_id).field("email", &self.email).finish()
    }
}

/// A KRNL Cloud workspace the signed-in person owns.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct CloudWorkspace {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub slug: Option<String>,
    pub plan: String,
    pub status: String,
    /// Where it is reached, when it can be opened.
    #[serde(default)]
    pub origin: Option<String>,
    /// Whether the dashboard has a billing portal for it.
    #[serde(default)]
    pub billing_portal: bool,
}

/// What the dashboard says about the signed-in person.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Listing {
    #[serde(default)]
    pub email: String,
    pub dashboard: String,
    pub workspaces: Vec<CloudWorkspace>,
}

/// A workspace token (secret), until when it lasts (unix seconds), and the workspace's origin.
#[derive(Deserialize)]
pub struct WorkspaceToken {
    pub token: String,
    pub expires_at: i64,
    pub origin: String,
}

impl std::fmt::Debug for WorkspaceToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkspaceToken").field("expires_at", &self.expires_at).field("origin", &self.origin).finish()
    }
}

/// The dashboard at `dashboard`, as a signed-in device reaches it.
#[derive(Clone)]
pub struct Client {
    dashboard: Url,
    net: Arc<dyn Net>,
    /// Seconds to add to this computer's clock to read the dashboard's, learnt from a `Skewed` answer.
    clock: Arc<AtomicI64>,
    body_proof: bool,
}

fn random_secret() -> String {
    crate::remote_auth::browser::random_token()
}

impl Client {
    /// `dashboard` is `https://app.<domain>`, or `http` on a loopback address for local testing.
    pub fn new(dashboard: &str) -> Result<Client> {
        Self::with_net(dashboard, Arc::new(Direct))
    }

    pub fn with_net(dashboard: &str, net: Arc<dyn Net>) -> Result<Client> {
        let url = Url::parse(dashboard).context("the KRNL Cloud address is not a URL")?;
        let loopback = matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"));
        ensure!(url.scheme() == "https" || (url.scheme() == "http" && loopback), "KRNL Cloud is reached over https");
        ensure!(
            url.has_host() && url.username().is_empty() && url.password().is_none(),
            "the KRNL Cloud address has no host"
        );
        let dashboard = Url::parse(&url.origin().ascii_serialization())?;
        Ok(Client { dashboard, net, body_proof: false, clock: Arc::new(AtomicI64::new(0)) })
    }

    /// Share the clock correction with others: a caller that makes a client per request keeps what one
    /// learnt for the next.
    pub fn with_clock(mut self, clock: Arc<AtomicI64>) -> Client {
        self.clock = clock;
        self
    }

    /// Only a standalone home advertising v2 in its health response takes this format.
    pub fn with_body_proof(mut self, enabled: bool) -> Self {
        self.body_proof = enabled;
        self
    }

    fn proof_now(&self, key: &DeviceKey, method: &str, path: &str, credential: &str, body: &[u8]) -> Result<String> {
        let at = jiff::Timestamp::now().as_second() + self.clock.load(Ordering::Relaxed);
        if self.body_proof {
            key.body_proof_at(method, path, credential, at, body)
        } else {
            key.proof_at(method, path, credential, at)
        }
    }

    pub fn dashboard(&self) -> &Url {
        &self.dashboard
    }

    /// Start a sign-in: listen on a loopback port of this machine's own for the browser's return, and make
    /// the address to send the browser to.
    pub async fn begin(&self, device_name: &str) -> Result<Pending> {
        self.begin_on(device_name, 0).await
    }

    /// Reserve the callback port before opening the browser. Zero asks the OS for a free port.
    pub async fn begin_on(&self, device_name: &str, port: u16) -> Result<Pending> {
        let listener = TcpListener::bind(("127.0.0.1", port)).await.context("could not listen for the sign-in")?;
        let port = listener.local_addr()?.port();
        let redirect = Url::parse(&format!("http://127.0.0.1:{port}{CALLBACK}"))?;
        debug_assert!(loopback_redirect(&redirect));
        let state = random_secret();
        let verifier = Zeroizing::new(random_secret());
        let mut authorize_url = self.dashboard.join(AUTHORIZE)?;
        authorize_url
            .query_pairs_mut()
            .append_pair("redirect_uri", redirect.as_str())
            .append_pair("state", &state)
            .append_pair("code_challenge", &pkce_challenge(&verifier))
            .append_pair("code_challenge_method", "S256")
            .append_pair("device_name", &super::clean_device_name(device_name));
        Ok(Pending { authorize_url, listener, redirect, state, verifier })
    }

    /// Wait (at most `wait`) for the browser to come back with a code, then trade it, with the PKCE
    /// verifier and a proof of `key`, for a grant bound to `key`.
    /// The device keeps the name the person saw and approved in the browser (`begin`).
    pub async fn finish(&self, pending: Pending, key: &DeviceKey, wait: Duration) -> Result<Signed> {
        self.exchange(pending, key, wait, None).await
    }

    /// A standalone core must identify itself on the return to loopback. Otherwise a different
    /// server could send the browser there and collect its code and verifier from the app.
    pub async fn finish_home(&self, pending: Pending, key: &DeviceKey, wait: Duration) -> Result<Signed> {
        self.exchange(pending, key, wait, Some(self.dashboard.origin().ascii_serialization())).await
    }

    async fn exchange(
        &self,
        pending: Pending,
        key: &DeviceKey,
        wait: Duration,
        issuer: Option<String>,
    ) -> Result<Signed> {
        let code = tokio::time::timeout(wait, receive_from(&pending.listener, &pending.state, issuer.as_deref()))
            .await
            .map_err(|_| anyhow!("The sign-in was not finished in the browser in time. Try again."))??;
        drop(pending.listener);
        let body = json!({
            "code": code.as_str(),
            "code_verifier": pending.verifier.as_str(),
            "redirect_uri": pending.redirect.as_str(),
            "device_key": key.public(),
        });
        let answer = self.call("POST", TOKEN, None, Some((key, code.as_str())), Some(body)).await?;
        let signed: Signed = serde_json::from_value(answer).context("KRNL Cloud did not answer as expected")?;
        ensure!(
            signed.grant.starts_with(if issuer.is_some() { super::HOME_PREFIX } else { GRANT_PREFIX })
                && crate::remote_auth::check_token_syntax(&signed.grant, "the grant").is_ok(),
            "KRNL Cloud did not answer as expected"
        );
        Ok(signed)
    }

    /// Whether a KRNL Cloud dashboard answers here: its device routes refuse a request with no grant. Asked
    /// before the browser is sent anywhere, so a dashboard that is down (or not there) is said in the app
    /// instead of in a browser tab.
    pub async fn reachable(&self) -> Result<()> {
        match self.call_once("GET", WORKSPACES, None, None, None).await {
            Err(e) if e.is::<Refused>() => Ok(()),
            Ok(_) => bail!("KRNL Cloud did not answer as expected"),
            Err(e) => Err(e),
        }
    }

    /// The signed-in person's workspaces.
    pub async fn workspaces(&self, grant: &str, key: &DeviceKey) -> Result<Listing> {
        let answer = self.call("GET", WORKSPACES, Some(grant), Some((key, grant)), None).await?;
        serde_json::from_value(answer).context("KRNL Cloud did not answer as expected")
    }

    /// A workspace token for workspace `id`.
    pub async fn workspace_token(&self, grant: &str, key: &DeviceKey, id: &str) -> Result<WorkspaceToken> {
        ensure!(uuid::Uuid::parse_str(id).is_ok(), "not a KRNL Cloud workspace");
        let path = super::workspace_token_path(id);
        let answer = self.call("POST", &path, Some(grant), Some((key, grant)), Some(json!({}))).await?;
        let token: WorkspaceToken = serde_json::from_value(answer).context("KRNL Cloud did not answer as expected")?;
        ensure!(
            token.token.starts_with(GATEWAY_PREFIX)
                && crate::remote_auth::check_token_syntax(&token.token, "the workspace token").is_ok(),
            "KRNL Cloud did not answer as expected"
        );
        Ok(token)
    }

    /// End this device's grant at the dashboard.
    pub async fn sign_out(&self, grant: &str, key: &DeviceKey) -> Result<()> {
        let body = (!grant.starts_with(super::HOME_PREFIX)).then(|| json!({}));
        self.call("POST", SIGN_OUT, Some(grant), Some((key, grant)), body).await.map(|_| ())
    }

    /// One request, signed with `proof`'s key over its credential. A proof the dashboard finds too far from
    /// its clock is signed again once with the dashboard's time; it is never taken as a sign-out.
    async fn call(
        &self,
        method: &str,
        path: &str,
        grant: Option<&str>,
        proof: Option<(&DeviceKey, &str)>,
        body: Option<Value>,
    ) -> Result<Value> {
        match self.call_once(method, path, grant, proof, body.clone()).await {
            Err(e) if proof.is_some() && e.is::<Skewed>() => {
                let Some(Skewed(theirs)) = e.downcast_ref::<Skewed>() else { unreachable!() };
                self.clock.store(theirs - jiff::Timestamp::now().as_second(), Ordering::Relaxed);
                self.call_once(method, path, grant, proof, body).await
            }
            other => other,
        }
    }

    async fn call_once(
        &self,
        method: &str,
        path: &str,
        grant: Option<&str>,
        proof: Option<(&DeviceKey, &str)>,
        body: Option<Value>,
    ) -> Result<Value> {
        let url = self.dashboard.join(path)?;
        let (to, host) = self.net.route(&url);
        let mut headers = vec![("accept".to_owned(), "application/json".to_owned())];
        if let Some(host) = host {
            headers.push(("host".into(), host));
        }
        if let Some(grant) = grant {
            headers.push(("authorization".into(), format!("Bearer {grant}")));
        }
        let body = match body {
            Some(body) => {
                headers.push(("content-type".into(), "application/json".into()));
                Bytes::from(body.to_string())
            }
            None => Bytes::new(),
        };
        if let Some((key, credential)) = proof {
            headers.push((PROOF_HEADER.into(), self.proof_now(key, method, path, credential, &body)?));
        }
        let answer = tokio::time::timeout(REQUEST_TIMEOUT, async {
            let response = crate::storage_s3::exchange(&to, method, &headers, body).await?;
            crate::storage_s3::read_whole(response, MAX_ANSWER).await
        })
        .await
        .map_err(|_| anyhow!("KRNL Cloud did not answer in time."))?
        .map_err(|e| anyhow!("Could not reach KRNL Cloud: {e:#}"))?;
        match answer.status {
            200..=299 if answer.body.is_empty() => Ok(Value::Null),
            200..=299 => serde_json::from_slice(&answer.body).context("KRNL Cloud did not answer as expected"),
            401 => match clock_of(&answer.body) {
                Some(theirs) => Err(Skewed(theirs).into()),
                None => Err(Refused("KRNL Cloud signed this device out. Sign in again.".into()).into()),
            },
            403 => Err(Forbidden("KRNL Cloud refused this request.".into()).into()),
            404 => Err(NotOpen("KRNL Cloud does not know this workspace, or it is not open now.".into()).into()),
            503 => bail!("KRNL Cloud is busy. Try again in a moment."),
            other => bail!("KRNL Cloud answered {other}."),
        }
    }
}

/// The dashboard's clock, from a 401 that says only the proof's time was wrong.
fn clock_of(body: &[u8]) -> Option<i64> {
    let answer: Value = serde_json::from_slice(body).ok()?;
    (answer["error"] == super::PROOF_CLOCK_ERROR).then(|| answer["now"].as_i64()).flatten()
}

const RETURN_PAGE: &str = "<h1 class=\"long\">Return to KRNL OS to finish signing in<i aria-hidden=\"true\">.</i></h1><p>You can close this tab.</p>";
const FAILED_PAGE: &str = "<h1>Not signed in<i aria-hidden=\"true\">.</i></h1><p>The sign-in did not finish. Go back to KRNL OS and try again.</p>";

/// The browser's return: the code from the first `/callback` request with this sign-in's state. Any other
/// request is answered and ignored; one that says the sign-in failed ends it.
#[cfg(test)]
async fn receive(listener: &TcpListener, state: &str) -> Result<Zeroizing<String>> {
    receive_from(listener, state, None).await
}

async fn receive_from(listener: &TcpListener, state: &str, issuer: Option<&str>) -> Result<Zeroizing<String>> {
    loop {
        let (mut socket, _) = listener.accept().await?;
        let mut raw = Vec::new();
        let read = tokio::time::timeout(CALLBACK_READ, async {
            let mut chunk = [0u8; 2048];
            while !raw.windows(4).any(|w| w == b"\r\n\r\n") && raw.len() < MAX_CALLBACK {
                let n = socket.read(&mut chunk).await?;
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&chunk[..n]);
            }
            std::io::Result::Ok(())
        })
        .await;
        if !matches!(read, Ok(Ok(()))) {
            continue;
        }
        let line = String::from_utf8_lossy(raw.split(|b| *b == b'\n').next().unwrap_or_default()).into_owned();
        let target = match line.trim_end().split(' ').collect::<Vec<_>>()[..] {
            ["GET", target, version] if version.starts_with("HTTP/1.") => target.to_owned(),
            _ => {
                let _ = respond(&mut socket, 400, FAILED_PAGE).await;
                continue;
            }
        };
        let Ok(url) = Url::parse(&format!("http://127.0.0.1{target}")) else {
            let _ = respond(&mut socket, 400, FAILED_PAGE).await;
            continue;
        };
        if url.path() != CALLBACK {
            let _ = respond(
                &mut socket,
                404,
                "<h1>Not found<i aria-hidden=\"true\">.</i></h1><p>Go back to KRNL OS and start the sign-in again.</p>",
            )
            .await;
            continue;
        }
        let param = |name: &str| url.query_pairs().find(|(k, _)| k == name).map(|(_, v)| v.into_owned());
        if param("state").as_deref() != Some(state) || issuer.is_some_and(|want| param("iss").as_deref() != Some(want))
        {
            // Another sign-in's return, or a page guessing: not this one.
            let _ = respond(&mut socket, 400, FAILED_PAGE).await;
            continue;
        }
        if let Some(error) = param("error") {
            let _ = respond(&mut socket, 200, FAILED_PAGE).await;
            let error: String = error.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(40).collect();
            bail!("The sign-in was not finished ({error}). Try again.");
        }
        match param("code").filter(|code| plain_secret(code)) {
            Some(code) => {
                let _ = respond(&mut socket, 200, RETURN_PAGE).await;
                return Ok(Zeroizing::new(code));
            }
            None => {
                let _ = respond(&mut socket, 400, FAILED_PAGE).await;
            }
        }
    }
}

async fn respond(socket: &mut tokio::net::TcpStream, status: u16, page: &str) -> std::io::Result<()> {
    let page = crate::theme::page("KRNL OS", "", page);
    let policy = crate::theme::policy("base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    let policy = policy.to_str().expect("ASCII style hash");
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        _ => "Bad Request",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\n\
cache-control: no-store\r\nreferrer-policy: no-referrer\r\ncontent-security-policy: {policy}\r\n\
connection: close\r\n\r\n",
        page.len()
    );
    socket.write_all(head.as_bytes()).await?;
    socket.write_all(page.as_bytes()).await?;
    socket.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn get(addr: std::net::SocketAddr, target: &str) -> String {
        let mut socket = tokio::net::TcpStream::connect(addr).await.unwrap();
        socket.write_all(format!("GET {target} HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n").as_bytes()).await.unwrap();
        let mut out = String::new();
        socket.read_to_string(&mut out).await.unwrap();
        out
    }

    #[tokio::test]
    async fn loopback_responses_authorise_the_shared_controls_by_hash() {
        for content in [FAILED_PAGE, RETURN_PAGE] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = [0; 256];
                let _ = socket.read(&mut request).await.unwrap();
                respond(&mut socket, 200, content).await.unwrap();
            });
            let response = get(addr, "/callback").await;
            server.await.unwrap();
            assert!(response.contains(*crate::theme::CONTROLS));
            let policy = crate::theme::policy("base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
            assert!(response.contains(policy.to_str().unwrap()));
        }
    }

    #[tokio::test]
    async fn the_loopback_listener_takes_only_its_own_state_and_a_plain_code() {
        let client = Client::new("https://app.krnlcloud.test").unwrap();
        let pending = client.begin("Test Mac").await.unwrap();
        let args: std::collections::HashMap<_, _> = pending.authorize_url.query_pairs().into_owned().collect();
        assert_eq!(pending.authorize_url.path(), AUTHORIZE);
        assert_eq!(args["code_challenge"], pkce_challenge(&pending.verifier));
        assert_eq!(args["code_challenge_method"], "S256");
        assert_eq!(args["device_name"], "Test Mac");
        let redirect = Url::parse(&args["redirect_uri"]).unwrap();
        assert!(loopback_redirect(&redirect));
        let addr = pending.listener.local_addr().unwrap();
        let state = pending.state.clone();
        let code = "c".repeat(43);
        let waiting =
            tokio::spawn(async move { receive(&pending.listener, &pending.state).await.map(|c| c.to_string()) });
        assert!(get(addr, "/other").await.starts_with("HTTP/1.1 404"));
        assert!(get(addr, &format!("/callback?code={code}&state=wrong")).await.starts_with("HTTP/1.1 400"));
        assert!(get(addr, &format!("/callback?code=short&state={state}")).await.starts_with("HTTP/1.1 400"));
        let done = get(addr, &format!("/callback?code={code}&state={state}")).await;
        assert!(done.starts_with("HTTP/1.1 200") && done.contains("Return to KRNL OS to finish signing in"));
        assert_eq!(waiting.await.unwrap().unwrap(), code);
    }

    #[tokio::test]
    async fn a_standalone_return_must_name_the_server_that_started_sign_in() {
        let client = Client::new("https://team.example.com").unwrap();
        let pending = client.begin("Laptop").await.unwrap();
        let addr = pending.listener.local_addr().unwrap();
        let target = format!("/callback?state={}&code={}", pending.state.as_str(), "c".repeat(43));
        let waiting = tokio::spawn(async move {
            receive_from(&pending.listener, &pending.state, Some("https://team.example.com")).await
        });
        assert!(get(addr, &target).await.starts_with("HTTP/1.1 400"));
        assert!(get(addr, &format!("{target}&iss=https://other.example.com")).await.starts_with("HTTP/1.1 400"));
        assert!(get(addr, &format!("{target}&iss=https://team.example.com")).await.starts_with("HTTP/1.1 200"));
        assert!(waiting.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn an_error_from_the_dashboard_ends_the_sign_in() {
        let client = Client::new("http://127.0.0.1:9").unwrap();
        let pending = client.begin("").await.unwrap();
        let addr = pending.listener.local_addr().unwrap();
        let state = pending.state.clone();
        let waiting = tokio::spawn(async move { receive(&pending.listener, &pending.state).await.map(|_| ()) });
        get(addr, &format!("/callback?error=access_denied&state={state}")).await;
        let error = waiting.await.unwrap().unwrap_err().to_string();
        assert!(error.contains("access_denied"), "{error}");
    }

    #[test]
    fn only_https_or_loopback_dashboards() {
        assert!(Client::new("http://app.krnlcloud.app").is_err());
        assert!(
            Client::new("https://app.krnlcloud.app/path").unwrap().dashboard().as_str() == "https://app.krnlcloud.app/"
        );
        assert!(Client::new("http://127.0.0.1:8080").is_ok());
    }

    #[test]
    fn a_proof_verifies_with_the_public_key_only() {
        let key = DeviceKey::generate().unwrap();
        let proof = key.proof_at("GET", WORKSPACES, "grant", 42).unwrap();
        let (at, sig) = proof.split_once('.').unwrap();
        assert_eq!(at, "42");
        let public = URL_SAFE_NO_PAD.decode(key.public()).unwrap();
        let verify = |message: &str| {
            ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_FIXED, &public)
                .verify(message.as_bytes(), &URL_SAFE_NO_PAD.decode(sig).unwrap())
                .is_ok()
        };
        assert!(verify(&proof_message("GET", WORKSPACES, 42, "grant")));
        assert!(!verify(&proof_message("GET", WORKSPACES, 42, "other grant")));
        let again = DeviceKey::from_pkcs8(key.pkcs8()).unwrap();
        assert_eq!(again.public(), key.public());
    }
}
