//! Signing the desktop app in to KRNL Cloud: what the app (`client`) and the KRNL Cloud dashboard
//! (krnl-cloud `device.rs`) both need to agree on.
//!
//! The app signs in through the system browser, as RFC 8252 says a native app should: an authorization
//! code with PKCE (S256), returned to a loopback address the app listens on for this one sign-in
//! (`http://127.0.0.1:{port}/callback`). The dashboard is the authorization server, not WorkOS: the person
//! signs in to WorkOS on the dashboard as they would in a browser, and the WorkOS refresh token stays
//! sealed in the dashboard's control database. The app gets only a device grant (`GRANT_PREFIX`).
//!
//! The grant is bound to a key the app makes at sign-in and keeps beside the grant in the system keychain
//! (an ECDSA P-256 key). Every request the app makes with the grant carries a proof (`PROOF_HEADER`): a
//! signature over the method, path, time and the grant's SHA-256 (`proof_message`). A grant copied without
//! its key is no use. The dashboard lists each grant, and the owner can revoke it there, or the app can
//! sign itself out.
//!
//! With the grant the app asks the dashboard for a workspace token (`GATEWAY_PREFIX`) for one workspace it
//! owns. It lasts ten minutes at most and never longer than the WorkOS access token sealed inside it. Only
//! the KRNL Cloud gateway can open it. The gateway checks it against the workspace's host, the route's
//! generation and the grant (still live, still the owner's) on every request, then passes the WorkOS token
//! to the private core, as its browser handoff does. A raw WorkOS bearer is still refused at the gateway.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use sha2::{Digest, Sha256};
use url::Url;

pub mod client;

/// What a device grant starts with.
pub const GRANT_PREFIX: &str = "krnlcd1.";
/// A standalone core grant can never stand in for a Cloud grant.
pub const HOME_PREFIX: &str = "krnlhd1.";
/// What a workspace token the gateway opens starts with.
pub const GATEWAY_PREFIX: &str = "krnlgw1.";
/// A v1 proof is `{unix seconds}.{base64url signature}`. Standalone v2 uses
/// `v2.{unix seconds}.{hex body digest}.{base64url signature}`.
pub const PROOF_HEADER: &str = "x-krnl-device-proof";
/// How far a proof's time may be from the dashboard's clock.
pub const PROOF_SKEW_SECS: i64 = 120;
/// The `error` a 401 names when a proof's signature was good but its time was outside `PROOF_SKEW_SECS`.
/// The answer also gives the dashboard's clock (`now`, unix seconds), so the app can sign again with it
/// instead of taking the refusal as being signed out.
pub const PROOF_CLOCK_ERROR: &str = "proof_clock";
pub const CLOCK_HEADER: &str = "x-krnl-device-clock";

/// The dashboard's page the browser is sent to, and its routes for the app.
pub const AUTHORIZE: &str = "/device/authorize";
pub const TOKEN: &str = "/api/device/token";
pub const WORKSPACES: &str = "/api/device/workspaces";
pub const SIGN_OUT: &str = "/api/device/signout";
/// The loopback path the browser is sent back to.
pub const CALLBACK: &str = "/callback";

/// `POST` here for a workspace token for workspace `id`.
pub fn workspace_token_path(id: &str) -> String {
    format!("{WORKSPACES}/{id}/token")
}

/// What a device's key signs for one request: `credential` is the grant, or the authorization code while
/// the grant is being made.
pub fn proof_message(method: &str, path: &str, at: i64, credential: &str) -> String {
    format!("krnl-device-proof/v1\n{method}\n{path}\n{at}\n{}", hex::encode(Sha256::digest(credential.as_bytes())))
}

/// Standalone homes sign the exact bytes sent, including an empty body. The digest
/// travels in the header so the core can verify the signature before reading an upload.
pub fn proof_message_v2(method: &str, path: &str, at: i64, credential: &str, digest: &[u8; 32]) -> String {
    format!(
        "krnl-device-proof/v2\n{method}\n{path}\n{at}\n{}\n{}",
        hex::encode(Sha256::digest(credential)),
        hex::encode(digest)
    )
}

/// A request's one bearer token, read as the core reads it.
pub fn bearer(headers: &axum::http::HeaderMap) -> Option<String> {
    crate::functions::bearer_token(headers)
}

/// PKCE's S256 challenge for `verifier`.
pub fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Whether `text` is a PKCE verifier or challenge, a state or a code as this flow makes them: 43 to 128
/// unreserved characters (RFC 7636).
pub fn plain_secret(text: &str) -> bool {
    (43..=128).contains(&text.len())
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

/// Whether `url` is a loopback redirect the app listens on: `http`, the IP literal `127.0.0.1` or `[::1]`
/// (never the name `localhost`, which can resolve elsewhere), a port, the path `/callback`, and nothing else.
pub fn loopback_redirect(url: &Url) -> bool {
    let host = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() && ip == std::net::Ipv4Addr::LOCALHOST,
        Some(url::Host::Ipv6(ip)) => ip == std::net::Ipv6Addr::LOCALHOST,
        _ => false,
    };
    url.scheme() == "http"
        && host
        && url.port().is_some_and(|p| p != 0)
        && url.path() == CALLBACK
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

/// A device's name as the dashboard shows it: printable, trimmed, at most 80 characters.
pub fn clean_device_name(name: &str) -> String {
    let name: String = name.chars().filter(|c| !c.is_control()).take(80).collect();
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        "KRNL OS app".into()
    } else {
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_exact_loopback_ip_callback_is_a_redirect() {
        for good in ["http://127.0.0.1:4711/callback", "http://[::1]:4711/callback"] {
            assert!(loopback_redirect(&Url::parse(good).unwrap()), "{good}");
        }
        for bad in [
            "https://127.0.0.1:4711/callback",
            "http://localhost:4711/callback",
            "http://127.0.0.2:4711/callback",
            "http://127.0.0.1/callback",
            "http://127.0.0.1:4711/other",
            "http://127.0.0.1:4711/callback?x=1",
            "http://127.0.0.1:4711/callback#x",
            "http://user@127.0.0.1:4711/callback",
            "http://10.0.0.1:4711/callback",
            "http://evil.test:4711/callback",
        ] {
            assert!(!loopback_redirect(&Url::parse(bad).unwrap()), "{bad}");
        }
    }

    #[test]
    fn a_proof_names_the_request_and_the_credential() {
        let one = proof_message("POST", "/api/device/token", 10, "code");
        assert_ne!(one, proof_message("GET", "/api/device/token", 10, "code"));
        assert_ne!(one, proof_message("POST", "/api/device/workspaces", 10, "code"));
        assert_ne!(one, proof_message("POST", "/api/device/token", 11, "code"));
        assert_ne!(one, proof_message("POST", "/api/device/token", 10, "other"));
        assert!(!one.contains("code\n") && !one.ends_with("code"));
    }

    #[test]
    fn names_and_secrets_are_checked() {
        assert_eq!(clean_device_name("  Rohan's\u{7}  MacBook \n"), "Rohan's MacBook");
        assert_eq!(clean_device_name(""), "KRNL OS app");
        assert!(plain_secret(&"a".repeat(43)));
        assert!(!plain_secret(&"a".repeat(42)));
        assert!(!plain_secret(&format!("{}=", "a".repeat(43))));
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }
}
