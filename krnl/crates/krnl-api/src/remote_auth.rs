//! Who a request is from when the core is hosted for more than one machine: `--auth-mode token` (static
//! bearer tokens a self-hosted server is configured with) or `--auth-mode workos` (KRNL Cloud's WorkOS
//! access tokens, RS256 or ES256 JWTs checked against WorkOS's published keys). `--auth-mode local`, the
//! default and what the desktop runs, is the single launch token and nothing in here runs.
//!
//! In a hosted mode the middleware here (`layer`) runs before every route. It checks the caller's bearer
//! token and, for one it verifies, stands the launch token in for it and names the caller in a header only
//! it can set (`VERIFIED`), which `crate::caller` reads. So every route that answers a signed-in caller
//! answers this one as who they are, and a route only the app's own window may use (`crate::authorized`)
//! answers no hosted caller. The launch token itself is never accepted from outside in a hosted mode.
//!
//! # Tenancy
//!
//! A WorkOS core serves one tenant, and is told which at start: `--workos-org-id` (a team's organization)
//! and/or `--workos-subject` (one person's Solo Cloud, with no organization). It refuses to start with
//! neither. A token is accepted only when its `org_id` and `sub` are the ones configured, before anything
//! else is read from it, so a token WorkOS issued for another organization, admin role and all, signs no
//! one in here. A role (`--admin-role`) makes a caller an admin only with an organization bound; with a
//! subject bound, that person is the admin.
//!
//! # Static tokens
//!
//! Each `--auth-mode token` entry is RFC 6750 token characters, at least 32 of them, and may be limited
//! to one workspace (`workspace_id`): its caller is then a member of that workspace only, whatever other
//! memberships their account has (`workspace_scope`, read by the membership checks).
//!
//! # Invites
//!
//! A token core also lets an admin invite a device (invites.rs): the invite is used once, for a device
//! token of its own, which the admin can revoke on its own. A person invited is limited to the workspace
//! a static token for them is limited to, if there is one.
//!
//! # Browser sessions
//!
//! A browser signs in at `/auth/sign-in` (session.rs): with a static token typed there, or, on a WorkOS
//! core given its client (`--workos-client-id`, `KRNL_WORKOS_API_KEY`), through WorkOS AuthKit, which this
//! core runs itself (authkit.rs). Either way the token is checked once, and the browser keeps only an
//! HttpOnly session cookie, which `/api/auth/token` trades for short-lived access tokens this layer
//! verifies like any other bearer token. Sessions are kept in the workspace database, so a restart signs
//! no one out.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, PoisonError, RwLock};
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ring::signature;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use url::Url;

use crate::{App, Identity};

/// The header `layer` names a verified caller in. Any a request arrives with is removed first.
pub(crate) const VERIFIED: &str = "x-krnl-verified-caller";
/// The header `layer` names the device a device token belongs to in (invites.rs). Any a request arrives
/// with is removed first.
pub(crate) const VERIFIED_DEVICE: &str = "x-krnl-verified-device";

/// How the core tells who a request is from.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AuthMode {
    /// The launch token, for one person: the desktop.
    #[default]
    Local,
    /// Static bearer tokens (`KRNL_AUTH_TOKENS` or `--tokens-file`), for a self-hosted server.
    Token,
    /// WorkOS access tokens, for KRNL Cloud.
    Workos,
}

impl std::str::FromStr for AuthMode {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "local" => Ok(AuthMode::Local),
            "token" | "tokens" => Ok(AuthMode::Token),
            "workos" => Ok(AuthMode::Workos),
            other => bail!("--auth-mode must be local, token or workos, not {other:?}"),
        }
    }
}

/// A caller `RemoteAuth` verified.
#[derive(Clone, Debug)]
pub struct Verified {
    pub identity: Identity,
    /// May use the admin routes (`/api/admin/*`).
    pub is_admin: bool,
    /// When the sign-in it came from runs out (unix seconds): a WorkOS token's `exp`, a session's end.
    /// Nothing derived from it (a realtime pass, a session) outlives it.
    pub expires_at: Option<u64>,
    /// The one workspace a static token is limited to.
    pub workspace_id: Option<String>,
}

/// One configured static token. Only its hash is kept.
struct TokenEntry {
    hash: [u8; 32],
    verified: Verified,
}

/// One entry of `KRNL_AUTH_TOKENS` / `--tokens-file`: `token` (at least 32 characters) or `sha256` (its
/// SHA-256, hex, so the file need not hold the secret), and who it signs in.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TokenSpec {
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    email: String,
    #[serde(default)]
    admin: bool,
    #[serde(default, alias = "workspaceId")]
    workspace_id: Option<String>,
}

/// The settings for `--auth-mode workos`.
#[derive(Clone, Debug)]
pub struct WorkosConfig {
    pub jwks_url: Url,
    pub issuer: String,
    /// Checked against `aud` when set. WorkOS access tokens may carry none.
    pub audience: Option<String>,
    /// A token whose `role` (or one of its `roles`) is one of these may use the admin routes.
    pub admin_roles: Vec<String>,
    /// The most often a key id the core does not know makes it fetch the key set again
    /// (`REFRESH_AT_MOST_EVERY`).
    pub refresh_at_most_every: Duration,
    /// The organization this core serves: a token for any other is refused.
    pub org_id: Option<String>,
    /// The one person this core serves (Solo Cloud): a token for anyone else is refused.
    pub subject: Option<String>,
    /// The longest fetched keys are used for when the key set cannot be fetched again (`MAX_STALE`):
    /// past it every token is refused until a fetch works, so a retired key cannot stay good forever.
    pub max_stale: Duration,
    /// This core's own WorkOS client, for browser sign-in with AuthKit (authkit.rs).
    pub authkit: Option<AuthKitConfig>,
}

/// The WorkOS client a core signs browsers in with (authkit.rs): `--workos-client-id` and
/// `KRNL_WORKOS_API_KEY`. The key is a secret, so it is never printed, `Debug` included.
#[derive(Clone)]
pub struct AuthKitConfig {
    pub client_id: String,
    pub api_key: String,
}

impl std::fmt::Debug for AuthKitConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthKitConfig").field("client_id", &self.client_id).field("api_key", &"(secret)").finish()
    }
}

impl AuthKitConfig {
    fn validate(&self) -> Result<()> {
        ensure!(
            (1..=128).contains(&self.client_id.len())
                && self.client_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
            "--workos-client-id is not a WorkOS client id"
        );
        ensure!(
            !self.api_key.trim().is_empty() && self.api_key.trim() == self.api_key,
            "--workos-client-id needs KRNL_WORKOS_API_KEY, the WorkOS API key"
        );
        Ok(())
    }

    /// WorkOS's key set for this client, and the issuer its access tokens name, as WorkOS publishes
    /// them (https://workos.com/docs/reference/authkit/session-tokens): the defaults when no
    /// `--jwks-url` or `--issuer` is given.
    pub fn default_jwks_url(client_id: &str) -> String {
        format!("{}/sso/jwks/{client_id}", authkit::API)
    }

    pub fn default_issuer(client_id: &str) -> String {
        format!("{}/user_management/{client_id}", authkit::API)
    }
}

impl WorkosConfig {
    /// The settings with the usual refresh limits.
    pub fn new(jwks_url: Url, issuer: impl Into<String>) -> WorkosConfig {
        WorkosConfig {
            jwks_url,
            issuer: issuer.into(),
            audience: None,
            admin_roles: Vec::new(),
            refresh_at_most_every: REFRESH_AT_MOST_EVERY,
            org_id: None,
            subject: None,
            max_stale: MAX_STALE,
            authkit: None,
        }
    }
}

/// The people besides its owner whom a core for one person (Solo Cloud) signs in: its guests, by
/// their sign-in (`workos|user_...`). Read from the database at the start and after each change KRNL
/// Cloud makes, so letting the first guest in needs no new settings and no restart.
#[derive(Clone, Default)]
pub(crate) struct Guests(Arc<RwLock<BTreeSet<String>>>);

impl Guests {
    #[cfg(test)]
    pub(crate) fn all(&self) -> Vec<String> {
        self.0.read().unwrap().iter().cloned().collect()
    }

    pub(crate) fn replace(&self, all: BTreeSet<String>) {
        *self.0.write().unwrap_or_else(PoisonError::into_inner) = all;
    }

    pub(crate) fn forget(&self, sign_in: &str) {
        self.0.write().unwrap_or_else(PoisonError::into_inner).remove(sign_in);
    }

    fn has(&self, subject: &str) -> bool {
        self.0.read().unwrap_or_else(PoisonError::into_inner).contains(&format!("workos|{subject}"))
    }
}

/// How a hosted core verifies its callers.
pub struct RemoteAuth {
    mode: AuthMode,
    tokens: Vec<TokenEntry>,
    workos: Option<Workos>,
    pub(crate) guests: Guests,
    /// `KRNL_ADMIN_TOKEN`'s hash: a token for the admin routes only, in any mode.
    admin_token: Option<[u8; 32]>,
    /// Browser sessions (session.rs).
    pub(crate) sessions: session::Sessions,
    /// Browser sign-in through WorkOS AuthKit, when this core has a WorkOS client (authkit.rs).
    pub(crate) authkit: Option<authkit::AuthKit>,
    /// Invites and the device tokens made from them (`--auth-mode token`, invites.rs).
    pub(crate) invites: invites::Invites,
    pub(crate) desktop: desktop::Devices,
}

impl Default for RemoteAuth {
    fn default() -> Self {
        RemoteAuth {
            mode: AuthMode::Local,
            tokens: Vec::new(),
            workos: None,
            guests: Default::default(),
            admin_token: None,
            sessions: Default::default(),
            authkit: None,
            invites: Default::default(),
            desktop: Default::default(),
        }
    }
}

/// The fewest characters a static or admin token may have.
pub const MIN_TOKEN_LEN: usize = 32;

/// Whether `token` is a bearer token as RFC 6750 writes one (`b64token`: letters, digits, `-._~+/`, then
/// any `=`), of at least `MIN_TOKEN_LEN` characters and at most 4096.
pub fn check_token_syntax(token: &str, what: &str) -> Result<()> {
    ensure!(!token.is_empty() && token.trim() == token, "{what} is empty or has spaces around it");
    ensure!(
        (MIN_TOKEN_LEN..=4096).contains(&token.len()),
        "{what} is shorter than {MIN_TOKEN_LEN} characters (or longer than 4096)"
    );
    let body = token.trim_end_matches('=');
    ensure!(
        !body.is_empty()
            && body.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~' | b'+' | b'/')),
        "{what} may hold only letters, digits and - . _ ~ + / (then =), as a bearer token does"
    );
    Ok(())
}

/// Whether a token a caller presents has a bearer token's form (`check_token_syntax`): every presented
/// token, a hash-backed one included, is checked before it is compared or decoded.
pub(crate) fn presented_token_ok(token: &str) -> bool {
    check_token_syntax(token, "a bearer token").is_ok()
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn safe_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'@' | b'+'))
}

/// The admin token, if one is configured: a bearer token of at least 32 characters.
pub fn admin_token_hash(token: Option<&str>) -> Result<Option<[u8; 32]>> {
    let Some(token) = token.map(str::trim).filter(|t| !t.is_empty()) else { return Ok(None) };
    check_token_syntax(token, "KRNL_ADMIN_TOKEN")?;
    Ok(Some(sha256(token.as_bytes())))
}

impl RemoteAuth {
    /// `--auth-mode token`: `json` is a JSON array of token entries. It may be empty when there is an
    /// admin token, which invites devices (invites.rs).
    pub fn tokens(json: &str, admin_token: Option<&str>) -> Result<RemoteAuth> {
        let specs: Vec<TokenSpec> =
            serde_json::from_str(json).context("KRNL_AUTH_TOKENS is not a JSON array of tokens")?;
        let admin_token = admin_token_hash(admin_token)?;
        ensure!(
            !specs.is_empty() || admin_token.is_some(),
            "--auth-mode token needs at least one token, or KRNL_ADMIN_TOKEN to invite devices with"
        );
        let mut tokens = Vec::new();
        for (i, spec) in specs.into_iter().enumerate() {
            let hash = match (spec.token.as_deref(), spec.sha256.as_deref()) {
                (Some(token), None) => {
                    check_token_syntax(token, &format!("token {i}"))?;
                    sha256(token.as_bytes())
                }
                (None, Some(hex)) => hex::decode(hex.trim())
                    .ok()
                    .and_then(|b| <[u8; 32]>::try_from(b).ok())
                    .with_context(|| format!("token {i}'s sha256 is not 64 hex digits"))?,
                _ => bail!("token {i} needs exactly one of token and sha256"),
            };
            let id = spec.id.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| spec.email.clone());
            ensure!(safe_id(&id), "token {i} needs an id (or email) of letters, digits and . _ - @ +");
            let workspace_id = spec.workspace_id.map(|w| w.trim().to_owned()).filter(|w| !w.is_empty());
            if let Some(w) = &workspace_id {
                ensure!(
                    w.len() <= 64 && w.bytes().all(|b| b.is_ascii_alphanumeric()),
                    "token {i}'s workspace_id is not a workspace id"
                );
            }
            ensure!(!tokens.iter().any(|t: &TokenEntry| t.hash == hash), "token {i} is listed twice");
            ensure!(
                !tokens.iter().any(|t: &TokenEntry| t.verified.identity.token_identifier == format!("token|{id}")),
                "token {i}'s id is listed twice"
            );
            tokens.push(TokenEntry {
                hash,
                verified: Verified {
                    identity: Identity {
                        token_identifier: format!("token|{id}"),
                        name: if spec.name.is_empty() { id.clone() } else { spec.name },
                        email: spec.email,
                    },
                    is_admin: spec.admin,
                    expires_at: None,
                    workspace_id,
                },
            });
        }
        Ok(RemoteAuth {
            mode: AuthMode::Token,
            tokens,
            workos: None,
            guests: Default::default(),
            admin_token,
            sessions: Default::default(),
            authkit: None,
            invites: Default::default(),
            desktop: Default::default(),
        })
    }

    /// `--auth-mode workos`.
    pub fn workos(config: WorkosConfig, admin_token: Option<&str>) -> Result<RemoteAuth> {
        let host = config.jwks_url.host_str().unwrap_or_default();
        ensure!(
            config.jwks_url.scheme() == "https" || (config.jwks_url.scheme() == "http" && is_loopback(host)),
            "the WorkOS JWKS URL must be https"
        );
        ensure!(!config.issuer.is_empty(), "--auth-mode workos needs KRNL_WORKOS_ISSUER");
        let bound = |v: &Option<String>| v.as_deref().map(str::trim).is_some_and(|v| !v.is_empty());
        ensure!(
            bound(&config.org_id) || bound(&config.subject),
            "--auth-mode workos serves one tenant: set --workos-org-id (KRNL_WORKOS_ORG_ID) and/or --workos-subject (KRNL_WORKOS_SUBJECT)"
        );
        ensure!(config.max_stale >= KEYS_LIVE_FOR, "the JWKS max-stale time must be at least an hour");
        let authkit = match &config.authkit {
            Some(kit) => {
                kit.validate()?;
                Some(authkit::AuthKit::new(kit.clone()))
            }
            None => None,
        };
        let guests = Guests::default();
        Ok(RemoteAuth {
            mode: AuthMode::Workos,
            tokens: Vec::new(),
            workos: Some(Workos::new(config, guests.clone())),
            guests,
            admin_token: admin_token_hash(admin_token)?,
            sessions: Default::default(),
            authkit,
            invites: Default::default(),
            desktop: Default::default(),
        })
    }

    /// The organization a WorkOS core serves, if one is bound.
    pub(crate) fn workos_org(&self) -> Option<&str> {
        self.workos.as_ref()?.config.org_id.as_deref().map(str::trim).filter(|o| !o.is_empty())
    }

    pub(crate) fn matches_provisioned_owner(&self, subject: &str, organisation: Option<&str>) -> bool {
        let Some(workos) = &self.workos else { return false };
        let bound_subject = workos.config.subject.as_deref();
        self.workos_org() == organisation
            && match organisation {
                Some(_) => bound_subject.is_none(),
                None => bound_subject == Some(subject),
            }
    }

    /// Whether KRNL Cloud let this person in, so their membership and account are its to end: anyone
    /// on a Team core, and anyone but the owner on a Solo one.
    pub(crate) fn cloud_person(&self, token_identifier: &str) -> bool {
        let Some(workos) = &self.workos else { return false };
        let Some(subject) = token_identifier.strip_prefix("workos|") else { return false };
        self.workos_org().is_some() || workos.config.subject.as_deref().map(str::trim) != Some(subject)
    }

    /// Whether browsers sign in here through WorkOS AuthKit (authkit.rs).
    pub fn has_authkit(&self) -> bool {
        self.authkit.is_some()
    }

    /// Reach WorkOS through `api` instead of over the network (tests).
    #[cfg(test)]
    pub(crate) fn set_workos_api(&mut self, api: Arc<dyn authkit::WorkosApi>) {
        if let Some(kit) = self.authkit.as_mut() {
            kit.api = api;
        }
    }

    /// `--auth-mode local` with an admin token, for the admin routes of a core on one machine.
    pub fn local(admin_token: Option<&str>) -> Result<RemoteAuth> {
        Ok(RemoteAuth { admin_token: admin_token_hash(admin_token)?, ..RemoteAuth::default() })
    }

    pub fn mode(&self) -> AuthMode {
        self.mode
    }

    /// Whether callers are verified here rather than by the launch token.
    pub fn is_remote(&self) -> bool {
        self.mode != AuthMode::Local
    }

    /// What a statement of KRNL Cloud's control plane is signed with comes from this
    /// (hosted/provisioning/spaces.rs).
    pub(crate) fn admin_hash(&self) -> Option<&[u8; 32]> {
        self.admin_token.as_ref()
    }

    /// Whether `token` is the admin token.
    pub fn is_admin_token(&self, token: &str) -> bool {
        presented_token_ok(token)
            && self.admin_token.is_some_and(|want| bool::from(want.ct_eq(&sha256(token.as_bytes()))))
    }

    /// The one workspace the caller signed in as `token_identifier` is limited to, if they are. A device
    /// invited for them is limited as their static token is (invites.rs): an invite names no workspace.
    pub fn workspace_scope(&self, token_identifier: &str) -> Option<&str> {
        self.static_person(token_identifier).and_then(|v| v.workspace_id.as_deref())
    }

    /// Who a static token signs in as `token_identifier`, if the tokens file names them.
    pub(crate) fn static_person(&self, token_identifier: &str) -> Option<&Verified> {
        if self.mode != AuthMode::Token {
            return None;
        }
        self.tokens.iter().map(|t| &t.verified).find(|v| v.identity.token_identifier == token_identifier)
    }

    /// The rights a device has now (invites.rs). When the tokens file names its person, the rights it
    /// gives them, as they are today. When it named them at the invite and no longer does, none: the
    /// device no longer signs in. Otherwise, for a person only ever invited, the rights the invite gave.
    pub(crate) fn device_rights(&self, verified: Verified, of_token: bool) -> Option<Verified> {
        match self.static_person(&verified.identity.token_identifier) {
            Some(person) => {
                Some(Verified { is_admin: person.is_admin, workspace_id: person.workspace_id.clone(), ..verified })
            }
            None if of_token => None,
            None => Some(verified),
        }
    }

    /// Who `token` signs in, if anyone: a configured token or WorkOS token, or a browser session's access
    /// token (session.rs).
    pub async fn verify(&self, token: &str) -> Option<Verified> {
        if !presented_token_ok(token) {
            return None;
        }
        if token.starts_with(session::ACCESS_PREFIX) {
            return self.is_remote().then(|| self.sessions.verify_access(token)).flatten();
        }
        // A device token signs in to the API only, never a browser session (`verify_sign_in`): so a revoked
        // device leaves no session behind.
        if token.starts_with(invites::DEVICE_PREFIX) {
            if self.mode != AuthMode::Token {
                return None;
            }
            let (verified, of_token) = self.invites.verify(token)?;
            return self.device_rights(verified, of_token);
        }
        self.verify_sign_in(token).await
    }

    /// Who a configured or WorkOS `token` signs in: what a session may be made from.
    pub async fn verify_sign_in(&self, token: &str) -> Option<Verified> {
        if !presented_token_ok(token) {
            return None;
        }
        match self.mode {
            AuthMode::Local => None,
            AuthMode::Token => self.verify_static(token),
            AuthMode::Workos => match self.workos.as_ref()?.verify(token).await {
                Ok(v) => Some(v),
                Err(e) => {
                    tracing::debug!("[auth] refused a WorkOS token: {e:#}");
                    None
                }
            },
        }
    }

    fn verify_static(&self, token: &str) -> Option<Verified> {
        // A configured hash (`sha256`) says nothing of the token's form: the token presented is checked
        // as a configured one is, so a short or malformed one is refused before any comparison.
        if !presented_token_ok(token) {
            return None;
        }
        self.configured(&sha256(token.as_bytes()))
    }

    /// Who the configured token with this hash signs in. Compares against every one, without stopping at a
    /// match.
    pub(crate) fn configured(&self, hash: &[u8; 32]) -> Option<Verified> {
        let mut found = None;
        for entry in &self.tokens {
            if bool::from(entry.hash.ct_eq(hash)) {
                found = Some(&entry.verified);
            }
        }
        found.cloned()
    }

    /// What a session for `token`, which `verify_sign_in` accepted, is made from.
    fn made_from(&self, token: &str) -> session::MadeFrom {
        match self.mode {
            AuthMode::Token => session::MadeFrom::Configured(sha256(token.as_bytes())),
            _ => session::MadeFrom::AccessToken,
        }
    }
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

// ----- WorkOS: JWTs against a JWKS -----

/// The most often unknown key ids make the core fetch the key set again.
pub const REFRESH_AT_MOST_EVERY: Duration = Duration::from_secs(30);
/// How long a fetched key set is used before it is fetched again.
const KEYS_LIVE_FOR: Duration = Duration::from_secs(60 * 60);
/// The most often a key set past `KEYS_LIVE_FOR` is fetched again while fetches fail.
const STALE_RETRY_EVERY: Duration = Duration::from_secs(60);
/// The longest fetched keys are used when no fetch has worked since (`WorkosConfig::max_stale`).
pub const MAX_STALE: Duration = Duration::from_secs(24 * 60 * 60);
/// The only signature algorithms taken, checked before any key is looked up.
const ALGORITHMS: [&str; 2] = ["RS256", "ES256"];
/// Clock skew allowed on `exp` and `nbf`.
const LEEWAY_SECS: f64 = 60.0;

#[derive(Clone, Debug)]
enum Key {
    Rsa {
        n: Vec<u8>,
        e: Vec<u8>,
    },
    /// An uncompressed P-256 point: 0x04, x, y.
    P256(Vec<u8>),
}

#[derive(Default)]
struct Jwks {
    keys: HashMap<String, Key>,
    /// When the keys held were fetched.
    fetched: Option<Instant>,
    /// When a fetch for a key id not held was last started, whether or not it worked.
    unknown_attempted: Option<Instant>,
    /// When a fetch because the keys held were old was last started.
    stale_attempted: Option<Instant>,
}

struct Workos {
    config: WorkosConfig,
    guests: Guests,
    keys: RwLock<Jwks>,
    /// One fetch at a time.
    refresh: tokio::sync::Mutex<()>,
    #[cfg(feature = "workos-testkit")]
    fixture_jwks: Option<Vec<u8>>,
}

/// The keys of a JWKS document this core can use: RSA keys for RS256 and P-256 keys for ES256, each
/// with a `kid`, and none marked for anything but signatures.
fn parse_jwks(body: &[u8]) -> Result<HashMap<String, Key>> {
    let doc: Value = serde_json::from_slice(body).context("the JWKS is not JSON")?;
    let mut keys = HashMap::new();
    for jwk in doc["keys"].as_array().context("the JWKS has no keys")? {
        let text = |name: &str| jwk.get(name).and_then(Value::as_str);
        let bytes = |name: &str| text(name).and_then(|v| URL_SAFE_NO_PAD.decode(v.trim_end_matches('=')).ok());
        let Some(kid) = text("kid") else { continue };
        if text("use").is_some_and(|u| u != "sig") {
            continue;
        }
        let key = match (text("kty"), text("alg")) {
            (Some("RSA"), None | Some("RS256")) => match (bytes("n"), bytes("e")) {
                (Some(n), Some(e)) if n.len() >= 256 => Key::Rsa { n, e },
                _ => continue,
            },
            (Some("EC"), None | Some("ES256")) if text("crv") == Some("P-256") => match (bytes("x"), bytes("y")) {
                (Some(x), Some(y)) if x.len() == 32 && y.len() == 32 => {
                    let mut point = vec![4u8];
                    point.extend(x);
                    point.extend(y);
                    Key::P256(point)
                }
                _ => continue,
            },
            _ => continue,
        };
        keys.insert(kid.to_owned(), key);
    }
    Ok(keys)
}

impl Workos {
    fn new(config: WorkosConfig, guests: Guests) -> Self {
        Self {
            config,
            guests,
            keys: RwLock::new(Jwks::default()),
            refresh: tokio::sync::Mutex::new(()),
            #[cfg(feature = "workos-testkit")]
            fixture_jwks: None,
        }
    }

    async fn fetch(&self) -> Result<HashMap<String, Key>> {
        #[cfg(feature = "workos-testkit")]
        if let Some(jwks) = &self.fixture_jwks {
            return parse_jwks(jwks);
        }
        let url = self.config.jwks_url.clone();
        let response = tokio::time::timeout(Duration::from_secs(10), async {
            let headers = vec![("accept".to_owned(), "application/json".to_owned())];
            let response = crate::storage_s3::exchange(&url, "GET", &headers, bytes::Bytes::new()).await?;
            crate::storage_s3::read_whole(response, 1024 * 1024).await
        })
        .await
        .map_err(|_| anyhow::anyhow!("the JWKS did not arrive in time"))??;
        ensure!(response.status == 200, "the JWKS answered {}", response.status);
        parse_jwks(&response.body)
    }

    /// The key named `kid`. Keys held are used for `KEYS_LIVE_FOR`; past that a fetch is tried (at most
    /// every `STALE_RETRY_EVERY`) and the old keys kept while fetches fail, but never past `max_stale`,
    /// after which nothing is verified until a fetch works. A key id not held makes a fetch at most every
    /// `refresh_at_most_every`, on a timer of its own, so made-up key ids cannot hold off the refresh of
    /// old keys, nor old keys the finding of a new one.
    async fn key(&self, kid: &str) -> Result<Key> {
        let missing = || anyhow::anyhow!("no key {kid:?} in the JWKS");
        let every = self.config.refresh_at_most_every;
        let max_stale = self.config.max_stale;
        let due = |at: Option<Instant>, every: Duration| at.is_none_or(|at| at.elapsed() >= every);
        // What to do: use a key held, or fetch because the keys are old or because this one is not held.
        enum Need {
            Use(Key),
            Stale,
            Unknown,
        }
        let decide = |jwks: &Jwks| -> Result<Need> {
            let age = jwks.fetched.map(|at| at.elapsed());
            // The first load is the keys' own refresh, not an unknown key id's: it spends nothing a
            // made-up id could then be refused for. Tried again no more often than `every`.
            if age.is_none() {
                return if due(jwks.stale_attempted, every) { Ok(Need::Stale) } else { Err(missing()) };
            }
            let usable = age.is_some_and(|age| age < max_stale);
            match jwks.keys.get(kid).filter(|_| usable) {
                Some(key) if age.is_some_and(|age| age < KEYS_LIVE_FOR) => Ok(Need::Use(key.clone())),
                Some(key) if !due(jwks.stale_attempted, STALE_RETRY_EVERY) => Ok(Need::Use(key.clone())),
                Some(_) => Ok(Need::Stale),
                None if jwks.keys.contains_key(kid) || due(jwks.unknown_attempted, every) => Ok(Need::Unknown),
                None => Err(missing()),
            }
        };
        let need = decide(&self.keys.read().unwrap_or_else(|e| e.into_inner()))?;
        if let Need::Use(key) = need {
            return Ok(key);
        }
        let _one = self.refresh.lock().await;
        {
            // Another request may have fetched while this one waited.
            let mut jwks = self.keys.write().unwrap_or_else(|e| e.into_inner());
            match decide(&jwks)? {
                Need::Use(key) => return Ok(key),
                Need::Stale => jwks.stale_attempted = Some(Instant::now()),
                Need::Unknown => {
                    if !due(jwks.unknown_attempted, every) {
                        return Err(missing());
                    }
                    jwks.unknown_attempted = Some(Instant::now());
                }
            }
        }
        match self.fetch().await {
            Ok(keys) => {
                let mut jwks = self.keys.write().unwrap_or_else(|e| e.into_inner());
                jwks.keys = keys;
                jwks.fetched = Some(Instant::now());
                // The stale retry waits only after a failure: keys fetched fine are refreshed on time.
                jwks.stale_attempted = None;
                jwks.keys.get(kid).cloned().ok_or_else(missing)
            }
            Err(e) => {
                tracing::warn!("[auth] could not fetch the WorkOS JWKS: {e:#}");
                let jwks = self.keys.read().unwrap_or_else(|e| e.into_inner());
                let usable = jwks.fetched.is_some_and(|at| at.elapsed() < max_stale);
                jwks.keys.get(kid).filter(|_| usable).cloned().ok_or_else(|| {
                    anyhow::anyhow!("the WorkOS keys could not be fetched, and those held are too old to trust")
                })
            }
        }
    }

    async fn verify(&self, token: &str) -> Result<Verified> {
        self.verify_with_claims(token).await.map(|(identity, _)| identity)
    }

    async fn verify_with_claims(&self, token: &str) -> Result<(Verified, Value)> {
        let mut parts = token.split('.');
        let (Some(head), Some(body), Some(sig), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            bail!("not a JWT");
        };
        let decode = |s: &str| URL_SAFE_NO_PAD.decode(s).context("not base64url");
        let header: Value = serde_json::from_slice(&decode(head)?)?;
        let alg = header["alg"].as_str().context("no alg")?;
        // Before any key is looked up, so no other algorithm can make the core fetch keys.
        ensure!(ALGORITHMS.contains(&alg), "alg {alg:?} is not taken");
        let kid = header["kid"].as_str().filter(|k| (1..=256).contains(&k.len())).context("no kid")?;
        let signed = &token[..head.len() + 1 + body.len()];
        let sig = decode(sig)?;
        let key = self.key(kid).await?;
        match (alg, &key) {
            ("RS256", Key::Rsa { n, e }) => signature::RsaPublicKeyComponents { n, e }
                .verify(&signature::RSA_PKCS1_2048_8192_SHA256, signed.as_bytes(), &sig)
                .map_err(|_| anyhow::anyhow!("bad signature"))?,
            ("ES256", Key::P256(point)) => {
                signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, point)
                    .verify(signed.as_bytes(), &sig)
                    .map_err(|_| anyhow::anyhow!("bad signature"))?
            }
            _ => bail!("alg {alg:?} does not fit key {kid:?}"),
        }
        let claims: Value = serde_json::from_slice(&decode(body)?)?;
        let verified = self.check_claims(&claims, jiff::Timestamp::now().as_second() as f64)?;
        Ok((verified, claims))
    }

    fn check_claims(&self, claims: &Value, now: f64) -> Result<Verified> {
        ensure!(claims["iss"].as_str() == Some(self.config.issuer.as_str()), "wrong issuer");
        // The tenant first: a token for another organization or person is nobody here.
        if let Some(org) = self.config.org_id.as_deref().map(str::trim).filter(|o| !o.is_empty()) {
            ensure!(claims["org_id"].as_str() == Some(org), "a token for another organization");
        }
        let bound_subject = self.config.subject.as_deref().map(str::trim).filter(|s| !s.is_empty());
        if let Some(subject) = bound_subject {
            let sub = claims["sub"].as_str().unwrap_or_default();
            ensure!(sub == subject || self.guests.has(sub), "a token for another person");
        }
        let exp = claims["exp"].as_f64().context("no exp")?;
        ensure!(exp + LEEWAY_SECS > now, "expired");
        if let Some(nbf) = claims.get("nbf").and_then(Value::as_f64) {
            ensure!(nbf - LEEWAY_SECS <= now, "not valid yet");
        }
        if let Some(want) = &self.config.audience {
            let ok = match &claims["aud"] {
                Value::String(aud) => aud == want,
                Value::Array(auds) => auds.iter().any(|a| a.as_str() == Some(want)),
                _ => false,
            };
            ensure!(ok, "wrong audience");
        }
        let sub = claims["sub"].as_str().filter(|s| !s.is_empty() && s.len() <= 256).context("no sub")?;
        let text = |name: &str| claims.get(name).and_then(Value::as_str).unwrap_or_default().trim().to_owned();
        let email = text("email");
        let mut name = text("name");
        if name.is_empty() {
            name = format!("{} {}", text("first_name"), text("last_name")).trim().to_owned();
        }
        if name.is_empty() {
            name = email.clone();
        }
        // A role means something only in the organization it was given in, which must be this core's.
        let org_bound = self.config.org_id.as_deref().is_some_and(|o| !o.trim().is_empty());
        let role_of = |v: &Value| v.as_str().is_some_and(|r| self.config.admin_roles.iter().any(|a| a == r));
        let by_role = org_bound
            && (role_of(&claims["role"]) || claims["roles"].as_array().is_some_and(|roles| roles.iter().any(role_of)));
        let is_admin = by_role || bound_subject == Some(sub);
        Ok(Verified {
            identity: Identity { token_identifier: format!("workos|{sub}"), name, email },
            is_admin,
            expires_at: Some(exp.max(0.0) as u64),
            workspace_id: None,
        })
    }
}

// ----- The middleware -----

/// A verified caller as JSON: what `VERIFIED` carries, and what a session keeps (session.rs).
pub(crate) fn caller_value(v: &Verified) -> Value {
    serde_json::json!({
        "t": v.identity.token_identifier, "n": v.identity.name, "e": v.identity.email, "a": v.is_admin,
        "x": v.expires_at, "w": v.workspace_id,
    })
}

fn encode_caller(v: &Verified) -> Option<HeaderValue> {
    HeaderValue::from_str(&URL_SAFE_NO_PAD.encode(caller_value(v).to_string())).ok()
}

/// The caller `layer` verified for this request, read from the header it set.
pub(crate) fn verified_caller(headers: &axum::http::HeaderMap) -> Option<Verified> {
    let raw = URL_SAFE_NO_PAD.decode(headers.get(VERIFIED)?.as_bytes()).ok()?;
    caller_from_value(&serde_json::from_slice(&raw).ok()?)
}

/// `caller_value` read back.
pub(crate) fn caller_from_value(v: &Value) -> Option<Verified> {
    Some(Verified {
        identity: Identity {
            token_identifier: v["t"].as_str()?.to_owned(),
            name: v["n"].as_str().unwrap_or_default().to_owned(),
            email: v["e"].as_str().unwrap_or_default().to_owned(),
        },
        is_admin: v["a"].as_bool().unwrap_or(false),
        expires_at: v["x"].as_u64(),
        workspace_id: v["w"].as_str().map(str::to_owned),
    })
}

/// A bearer with a WorkOS signing algorithm could sign in directly through WorkOS.
/// The paid gateway only delivers those credentials through its workspace-bound session handoff.
pub fn has_workos_bearer(headers: &HeaderMap) -> bool {
    let Some(token) = crate::functions::bearer_token(headers) else { return false };
    let Some((head, _)) = token.split_once('.') else { return false };
    let Ok(head) = URL_SAFE_NO_PAD.decode(head) else { return false };
    let Ok(header) = serde_json::from_slice::<Value>(&head) else { return false };
    header["alg"].as_str().is_some_and(|alg| ALGORITHMS.contains(&alg))
}

/// Before every route, in a hosted mode: see the module's documentation.
pub(crate) async fn layer(State(app): State<Arc<App>>, mut req: Request, next: Next) -> Response {
    req.headers_mut().remove(VERIFIED);
    req.headers_mut().remove(VERIFIED_DEVICE);
    // One request, one credential. Sent twice, this layer reads neither (`bearer_token` reads them joined),
    // while a route that reads the first (`bearer` in lib.rs) would take whatever came first, the launch
    // token included, which only this layer may ever stand in. Both are dropped: the request has no sign-in.
    if req.headers().get_all(header::AUTHORIZATION).iter().nth(1).is_some() {
        req.headers_mut().remove(header::AUTHORIZATION);
    }
    if let Some(token) = crate::functions::bearer_token(req.headers()) {
        if bool::from(token.as_bytes().ct_eq(app.token.as_bytes())) {
            // Never from outside: the launch token is only ever stood in by this layer.
            req.headers_mut().remove(header::AUTHORIZATION);
        } else {
            let verified = if token.starts_with(crate::cloud_device::HOME_PREFIX) && desktop::enabled(&app) {
                match desktop::authenticate(&app, &mut req, &token).await {
                    Ok(caller) => Some(caller),
                    Err(answer) => return answer,
                }
            } else {
                app.remote_auth.verify(&token).await
            };
            let Some(mut verified) = verified else { return next.run(req).await };
            let profile = req.headers_mut().remove(cloud_profile::HEADER);
            app.remote_auth.apply_cloud_profile(&mut verified, &token, profile.as_ref());
            if let (Some(caller), Ok(launch)) =
                (encode_caller(&verified), HeaderValue::from_str(&format!("Bearer {}", app.token)))
            {
                if let Some(browser) = session::BrowserSession::from_verified(&app, req.headers(), &token, &verified) {
                    req.extensions_mut().insert(browser);
                }
                req.headers_mut().insert(VERIFIED, caller);
                req.headers_mut().insert(header::AUTHORIZATION, launch);
            }
            if token.starts_with(invites::DEVICE_PREFIX) {
                if let Some(id) = app.remote_auth.invites.id_of(&token).and_then(|id| HeaderValue::from_str(&id).ok()) {
                    req.headers_mut().insert(VERIFIED_DEVICE, id);
                }
                invites::note_use(&app, &token);
            }
        }
    }
    next.run(req).await
}

pub(crate) mod authkit;
pub mod browser;
pub mod cloud_profile;
pub(crate) mod desktop;
pub mod invites;
#[cfg(feature = "workos-testkit")]
pub use authkit::{Answer, WorkosApi};
pub use authkit::{DashboardAuth, DashboardAuthError, DashboardIdentity, CALLBACK};
pub(crate) mod session;
pub use session::parse_allowed_origin;

#[cfg(test)]
mod tests;
