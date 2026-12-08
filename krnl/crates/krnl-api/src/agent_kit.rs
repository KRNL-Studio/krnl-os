//! The device kit a core on this computer vouches for (docs/agent-api.md, "How a device trusts its kit").
//!
//! os.krnl.studio publishes `/agent/kit.json`, signed with KRNL OS's own key at deploy. A desktop app has
//! no such key, and must not: anyone who unpacks the app would hold it. So a core that serves its UI
//! on 127.0.0.1 signs the kit it ships with a key of its own instead:
//!
//! - The key is an ed25519 key made from the database key (`Store::derive_secret`). Only this install
//!   holds it, it is the same after every restart and on any port, and no other core can make it.
//! - `GET /agent/kit-local.pub` gives its public half. The UI puts it in the setup command it shows, so
//!   the device learns it from the person, not from whatever answers on the port later.
//! - `GET /agent/kit-local.json` and `/agent/kit-local.sig` are the manifest of the kit files in this
//!   core's UI folder (the names in `agent/kit-files.json`), in kit.json's format, and its signature.
//!
//! A hosted core serves none of this: its devices check KRNL OS's signature, as before.
use std::path::Path;
use std::sync::{Arc, OnceLock};

use axum::extract::State;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use base64::Engine;
use ring::signature::{Ed25519KeyPair, KeyPair};
use sha2::{Digest, Sha256};

use crate::App;

/// The label the signing key is derived under. Changing it changes every install's key, and every
/// device would refuse its core's kit until it was set up again.
pub(crate) const KEY_LABEL: &str = "krnl-os agent kit signing key v1";
/// What lists the kit's files, beside them (hub/public/agent/kit-files.json).
const FILE_LIST: &str = "kit-files.json";
/// An ed25519 public key as SubjectPublicKeyInfo DER, before its 32 bytes: what node:crypto reads.
const SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
/// Every kit file is far smaller; devices refuse a bigger one too (atlas-kit.mjs MAX_FILE_BYTES).
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;

pub struct KitKey {
    pair: Ed25519KeyPair,
    public: String,
    /// When this process first signed the kit. Kept, so the manifest and its signature read in two
    /// requests are the same bytes.
    signed_at: OnceLock<String>,
}

impl KitKey {
    pub fn from_seed(seed: &[u8; 32]) -> Self {
        let pair = Ed25519KeyPair::from_seed_unchecked(seed).expect("any 32 bytes are an ed25519 seed");
        let mut spki = SPKI_PREFIX.to_vec();
        spki.extend_from_slice(pair.public_key().as_ref());
        let public = base64::engine::general_purpose::STANDARD.encode(spki);
        KitKey { pair, public, signed_at: OnceLock::new() }
    }

    /// The public half, base64 SPKI DER, as the setup command carries it.
    pub fn public(&self) -> &str {
        &self.public
    }

    fn signed_at(&self) -> &str {
        self.signed_at.get_or_init(|| format!("{:.3}", jiff::Timestamp::now()))
    }

    /// The manifest of the kit in `agent_dir` and its signature (base64), or why there is none.
    pub fn sign_kit(&self, agent_dir: &Path) -> anyhow::Result<(Vec<u8>, String)> {
        let json = manifest(agent_dir, self.signed_at())?;
        let sig = base64::engine::general_purpose::STANDARD.encode(self.pair.sign(&json).as_ref());
        Ok((json, format!("{sig}\n")))
    }
}

/// A kit file name: a plain name, never a path, and only a script (atlas-kit.mjs FILE_NAME).
fn plain_script(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && [".mjs", ".sh", ".ps1"].iter().any(|ext| name.ends_with(ext))
}

/// kit.json for the files in `dir`, as hub/scripts/kit-sign.mjs `manifestFor` makes it: each file's
/// sha-256, and a version that is the first 12 hex characters of one sha-256 over every name and its
/// contents, in name order. So the same files have the same version, hosted or here.
pub fn manifest(dir: &Path, signed_at: &str) -> anyhow::Result<Vec<u8>> {
    let list = std::fs::read(dir.join(FILE_LIST))?;
    let mut names: Vec<String> = serde_json::from_slice(&list)?;
    names.sort();
    names.dedup();
    anyhow::ensure!(!names.is_empty(), "{FILE_LIST} names no files");
    let mut all = Sha256::new();
    let mut files = serde_json::Map::new();
    for name in names {
        anyhow::ensure!(plain_script(&name), "{FILE_LIST} names {name:?}, which is not a kit script");
        let path = dir.join(&name);
        anyhow::ensure!(std::fs::metadata(&path)?.len() <= MAX_FILE_BYTES, "{name} is too large");
        let body = std::fs::read(&path)?;
        all.update(format!("{name}\n").as_bytes());
        all.update(&body);
        all.update(b"\n");
        files.insert(name, hex::encode(Sha256::digest(&body)).into());
    }
    let version = hex::encode(all.finalize())[..12].to_owned();
    let doc = serde_json::json!({ "version": version, "files": files, "signedAt": signed_at });
    let mut json = serde_json::to_vec_pretty(&doc)?;
    json.push(b'\n');
    Ok(json)
}

pub(crate) fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/agent/kit-local.pub", get(public_key))
        .route("/agent/kit-local.json", get(|s: State<Arc<App>>| signed(s, Part::Manifest)))
        .route("/agent/kit-local.sig", get(|s: State<Arc<App>>| signed(s, Part::Signature)))
}

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")], "Not found").into_response()
}

/// Only a core on this computer vouches for its kit; a hosted one's devices check KRNL OS's signature.
fn local(app: &App) -> bool {
    !app.remote_auth.is_remote()
}

async fn public_key(State(app): State<Arc<App>>) -> Response {
    if !local(&app) {
        return not_found();
    }
    let body = format!("{}\n", app.kit_key.public());
    ([(header::CONTENT_TYPE, "text/plain; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], body).into_response()
}

enum Part {
    Manifest,
    Signature,
}

async fn signed(State(app): State<Arc<App>>, part: Part) -> Response {
    let Some(ui) = app.ui.clone().filter(|_| local(&app)) else {
        return not_found();
    };
    let signer = app.clone();
    let made = tokio::task::spawn_blocking(move || signer.kit_key.sign_kit(&ui.join("agent"))).await;
    let Ok(Ok((json, sig))) = made else {
        if let Ok(Err(e)) = made {
            tracing::warn!("the agent kit could not be signed: {e:#}");
        }
        return not_found();
    };
    match part {
        Part::Manifest => {
            ([(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")], json).into_response()
        }
        Part::Signature => {
            ([(header::CONTENT_TYPE, "text/plain; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], sig)
                .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_store::test_support::test_dir;

    fn kit(dir: &Path, files: &[(&str, &str)]) {
        let names: Vec<_> = files.iter().map(|(n, _)| *n).collect();
        std::fs::write(dir.join(FILE_LIST), serde_json::to_vec(&names).unwrap()).unwrap();
        for (name, body) in files {
            std::fs::write(dir.join(name), body).unwrap();
        }
    }

    #[test]
    fn the_manifest_is_kit_signs_format_and_verifies_against_the_public_half() {
        let dir = test_dir("krnl-kit-sign-");
        kit(dir.path(), &[("b.mjs", "two"), ("a.sh", "one")]);
        let key = KitKey::from_seed(&[7; 32]);
        let (json, sig) = key.sign_kit(dir.path()).unwrap();
        let doc: serde_json::Value = serde_json::from_slice(&json).unwrap();
        // The version, as kit-sign.mjs computes it: names in order, each name, newline, body, newline.
        let mut all = Sha256::new();
        all.update(b"a.sh\none\nb.mjs\ntwo\n");
        assert_eq!(doc["version"], hex::encode(all.finalize())[..12]);
        assert_eq!(doc["files"]["a.sh"], hex::encode(Sha256::digest(b"one")));
        assert!(doc["signedAt"].as_str().unwrap().ends_with('Z'));
        // The same bytes on a second read, so a device fetching the manifest then the signature can check them.
        assert_eq!(key.sign_kit(dir.path()).unwrap(), (json.clone(), sig.clone()));
        let spki = base64::engine::general_purpose::STANDARD.decode(key.public()).unwrap();
        assert_eq!(spki[..12], SPKI_PREFIX);
        let sig = base64::engine::general_purpose::STANDARD.decode(sig.trim()).unwrap();
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &spki[12..]).verify(&json, &sig).unwrap();
        // Another install's key is another key.
        assert_ne!(KitKey::from_seed(&[8; 32]).public(), key.public());
    }

    #[test]
    fn a_kit_list_naming_a_path_or_a_missing_file_is_not_signed() {
        let dir = test_dir("krnl-kit-list-");
        kit(dir.path(), &[("a.mjs", "one")]);
        std::fs::write(dir.path().join(FILE_LIST), r#"["a.mjs","../agent.json"]"#).unwrap();
        assert!(manifest(dir.path(), "x").is_err());
        std::fs::write(dir.path().join(FILE_LIST), r#"["a.mjs","gone.mjs"]"#).unwrap();
        assert!(manifest(dir.path(), "x").is_err());
        std::fs::remove_file(dir.path().join(FILE_LIST)).unwrap();
        assert!(manifest(dir.path(), "x").is_err());
    }
}
