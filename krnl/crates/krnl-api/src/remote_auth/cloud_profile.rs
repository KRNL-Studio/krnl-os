//! Cloud signs the profile returned alongside a WorkOS access token. The token
//! still decides who can sign in and their role. When their access ends is the token's to say too,
//! unless Cloud signs that it keeps the session itself (`keep`, session.rs).

use axum::http::HeaderValue;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;

use super::{browser, sha256, RemoteAuth, Verified};
use crate::functions::js::{js_slice, js_trim};

pub const HEADER: &str = "x-krnl-cloud-profile";

#[derive(Serialize, Deserialize)]
struct Profile {
    name: String,
    email: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    keep: bool,
}

// The core keeps only the hash of its workspace's admin token. Derive a
// separate key for profiles and bind each one to the exact JWT, including
// its subject, session, organisation and expiry.
fn signature(admin_hash: &[u8; 32], token: &str, payload: &str) -> String {
    let key = browser::keyed_hash(admin_hash, b"krnl-cloud profile/v1");
    let digest = URL_SAFE_NO_PAD.encode(sha256(token.as_bytes()));
    browser::mac(&key, &format!("{digest}.{payload}"))
}

pub fn sign(admin: &str, token: &str, name: &str, verified_email: Option<&str>, keep: bool) -> String {
    let email = verified_email.unwrap_or_default().to_owned();
    let profile = Profile { name: js_slice(js_trim(name), 60).to_owned(), email, keep };
    let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&profile).expect("profile contains only strings"));
    let tag = signature(&sha256(admin.as_bytes()), token, &payload);
    format!("{payload}.{tag}")
}

impl RemoteAuth {
    /// Whether Cloud signed that it keeps the session made from `token`.
    pub(super) fn apply_cloud_profile(
        &self,
        verified: &mut Verified,
        token: &str,
        header: Option<&HeaderValue>,
    ) -> bool {
        let Some(profile) = self.cloud_profile(token, header) else { return false };
        verified.identity.name = profile.name;
        verified.identity.email = profile.email;
        profile.keep
    }

    fn cloud_profile(&self, token: &str, header: Option<&HeaderValue>) -> Option<Profile> {
        let (admin, _) = (self.admin_token.as_ref()?, self.workos.as_ref()?);
        let (payload, tag) = header?.to_str().ok()?.split_once('.')?;
        if !bool::from(signature(admin, token, payload).as_bytes().ct_eq(tag.as_bytes())) {
            return None;
        }
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()
    }
}
