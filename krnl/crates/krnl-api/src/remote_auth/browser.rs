//! Browser authentication helpers shared by the workspace core and the cloud dashboard.

use axum::http::{header, HeaderMap, HeaderValue};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use hmac::{Hmac, Mac};
use sha2::Sha256;

pub(super) fn mac(key: &[u8; 32], message: &str) -> String {
    URL_SAFE_NO_PAD.encode(keyed_hash(key, message.as_bytes()))
}

/// HMAC-SHA256 of a browser token or a labelled key derivation input.
pub fn keyed_hash(key: &[u8; 32], message: &[u8]) -> [u8; 32] {
    let mut m = Hmac::<Sha256>::new_from_slice(key).expect("any key length");
    m.update(message);
    m.finalize().into_bytes().into()
}

pub(super) fn random_key() -> [u8; 32] {
    let mut key = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut key);
    key
}

/// A 256-bit opaque browser token in unpadded base64url.
pub fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(random_key())
}

/// Build a cookie with no Domain attribute. Callers supply fixed ASCII attributes.
pub fn http_only_cookie(name: &str, value: &str, attrs: &str, age: u64) -> HeaderValue {
    let mut cookie =
        HeaderValue::from_str(&format!("{name}={value}; {attrs}; HttpOnly; Max-Age={age}")).expect("ASCII cookie");
    cookie.set_sensitive(true);
    cookie
}

/// Check browser origin metadata when present. Callers can also require an Origin or a CSRF token.
pub fn request_origin_allowed(headers: &HeaderMap, allowed: impl Fn(&str) -> bool) -> bool {
    headers.get_all("sec-fetch-site").iter().all(|v| matches!(v.to_str(), Ok("same-origin" | "none")))
        && headers.get_all(header::ORIGIN).iter().all(|v| v.to_str().is_ok_and(&allowed))
}

/// Every value of cookie `name` in a request's `Cookie` headers.
pub(super) fn cookies<'h>(headers: &'h HeaderMap, name: &str) -> Vec<&'h str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .filter(|(n, _)| *n == name)
        .map(|(_, v)| v.trim())
        .collect()
}

/// The value of cookie `name` in a request's `Cookie` headers, when it is there exactly once: a cookie
/// sent twice (one of them planted by another host) names no session.
pub fn cookie<'h>(headers: &'h HeaderMap, name: &str) -> Option<&'h str> {
    match cookies(headers, name).as_slice() {
        [one] => Some(one),
        _ => None,
    }
}
