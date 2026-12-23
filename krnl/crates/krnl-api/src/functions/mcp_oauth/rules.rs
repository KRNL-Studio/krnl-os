//! What an OAuth request to an MCP server of ours must hold, whoever runs the sign-in: this core, or KRNL
//! Cloud's control plane for all of a person's workspaces (krnl-cloud ais/oauth.rs). Neither keeps a copy.
use std::collections::BTreeSet;
use std::time::Duration;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::super::js::{js_len, js_slice, js_trim};
pub use super::super::keys::new_secret;
use super::super::mcp_config::valid_redirect;
pub use super::super::mcp_config::{known_scopes, same_resource, verified_app};

// TS: hub/convex/mcpOAuth.ts:252
pub const CODE_LIFE: Duration = Duration::from_secs(120);
pub const ACCESS_LIFE: Duration = Duration::from_secs(15 * 60);
pub const REFRESH_LIFE: Duration = Duration::from_secs(30 * 86_400);
/// A client that nobody has approved is a stranger's registration, so it lapses after a day: the connect
/// screen refuses it, and it is removed. Once someone has approved it, it stays. TS: mcpOAuth.ts:65
pub const CLIENT_LIFE: Duration = Duration::from_secs(86_400);
pub const ACCESS: &str = "atlas_mcp_";
pub const REFRESH: &str = "atlas_refresh_";
pub const CODE: &str = "atlas_code_";
pub const CLIENT: &str = "atlas_client_";

/// `typeof args[key] === 'string' ? args[key] : ''`. TS: mcpOAuth.ts:22 text
pub fn text<'a>(args: &'a Map<String, Value>, key: &str) -> &'a str {
    args.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// `/^${prefix}[A-Za-z0-9_-]{43}$/`: the shape `newSecret(prefix)` gives a secret.
pub fn is_secret(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|rest| {
        rest.len() == 43 && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// `/^[A-Za-z0-9._~-]{43,128}$/`: an RFC 7636 code verifier.
pub fn is_verifier(value: &str) -> bool {
    (43..=128).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-'))
}

/// The S256 challenge of a verifier.
pub fn challenge_of(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// The scope a token request names must be the grant's: none, or the same one. TS: mcpOAuth.ts:52 sameScope
pub fn same_scope(args: &Map<String, Value>, scope: &str) -> bool {
    match args.get("scope") {
        None => true,
        // TS: requestedScopes is knownScopes (mcpOAuth.ts:46).
        Some(Value::String(s)) => known_scopes(Some(s))
            .is_some_and(|requested| (if requested.contains("write") { "write" } else { "read" }) == scope),
        Some(_) => false,
    }
}

/// The name and the callbacks of a client that registers (RFC 7591), or None when they are not usable.
/// TS: mcpOAuth.ts:367 register
pub fn client_metadata(args: &Value) -> Option<(String, Vec<String>)> {
    let args = args.as_object()?;
    let (grants, responses) = (args.get("grant_types"), args.get("response_types"));
    let sent = args.get("redirect_uris")?.as_array()?;
    let redirects: Vec<String> =
        sent.iter().map(|r| r.as_str().filter(|r| valid_redirect(r)).map(str::to_owned)).collect::<Option<_>>()?;
    if redirects.is_empty()
        || redirects.len() > 10
        || redirects.iter().collect::<BTreeSet<_>>().len() != redirects.len()
        // Every client is public with PKCE. A requested secret-based method is answered with
        // "none" (RFC 7591 lets the server choose), which clients then use.
        || args.get("token_endpoint_auth_method").is_some_and(|m| !m.is_string())
        || grants.is_some_and(|g| !g.as_array().is_some_and(|g| g.iter().any(|v| v == "authorization_code")))
        || responses.is_some_and(|r| !r.as_array().is_some_and(|r| r.iter().any(|v| v == "code")))
    {
        return None;
    }
    // Display only the client's name and exact callback host; no arbitrary logos/URLs are fetched.
    let raw = js_trim(text(args, "client_name"));
    if js_len(raw) > 200 || raw.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}') {
        return None;
    }
    let name = Some(js_slice(raw, 120)).filter(|n| !n.is_empty()).unwrap_or("MCP client");
    Some((name.to_owned(), redirects))
}

/// What a client that registered is told. `at` is in seconds.
pub fn registered(client_id: &str, name: &str, redirects: &[String], at: i64) -> Value {
    json!({
        "client_id": client_id,
        "client_id_issued_at": at,
        "client_name": name,
        "redirect_uris": redirects,
        "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
    })
}

pub fn issued(access: &str, refresh: &str, scope: &str) -> Value {
    json!({
        "access_token": access,
        "token_type": "Bearer",
        "expires_in": ACCESS_LIFE.as_secs(),
        "refresh_token": refresh,
        "scope": scope,
    })
}

/// What an authorization request carries, as the connect screen relays it. TS: mcpOAuth.ts:14-22 requestArgs
pub struct AuthorizationRequest<'a> {
    pub redirect_uri: &'a str,
    pub resource: &'a str,
    pub challenge: &'a str,
    pub response_type: &'a str,
    pub challenge_method: &'a str,
    pub requested_scope: Option<&'a str>,
}

impl AuthorizationRequest<'_> {
    /// Whether a client with these callbacks may ask this of the server at `resource`.
    /// TS: mcpOAuth.ts:75-85 requestValid
    pub fn valid<'r>(&self, mut redirects: impl Iterator<Item = &'r str>, resource: &str) -> bool {
        self.response_type == "code"
            && self.challenge_method == "S256"
            // `/^[A-Za-z0-9_-]{43}$/`
            && is_secret(self.challenge, "")
            && redirects.any(|r| r == self.redirect_uri)
            && valid_redirect(self.redirect_uri)
            && same_resource(Some(self.resource), resource)
            && known_scopes(self.requested_scope).is_some()
    }

    /// `requestedScopes(args.requestedScope)!.has('write')`, asked once `valid` has passed.
    pub fn asks_to_write(&self) -> bool {
        known_scopes(self.requested_scope).is_some_and(|s| s.contains("write"))
    }
}
