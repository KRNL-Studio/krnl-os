//! Presence passes: the core signs "this member is on this topic" with a P-256 key, and windows
//! check each other's beats against the public key before showing someone as here (wire notes,
//! section 10). The key lives as long as the running core; nothing about presence is stored.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use serde_json::{json, Value};

pub struct Presence {
    key: SigningKey,
}

impl Presence {
    pub fn new() -> Self {
        Presence { key: SigningKey::random(&mut rand::rngs::OsRng) }
    }

    /// The public key as the JWK the UI imports.
    pub fn public_jwk(&self) -> Value {
        let point = self.key.verifying_key().to_encoded_point(false);
        json!({
            "crv": "P-256",
            "kty": "EC",
            "x": URL_SAFE_NO_PAD.encode(point.x().expect("uncompressed point")),
            "y": URL_SAFE_NO_PAD.encode(point.y().expect("uncompressed point")),
        })
    }

    /// The pass for `member` on `topic`: an IEEE P1363 (r||s) signature, base64url.
    pub fn pass(&self, topic: &str, member: &str) -> String {
        let sig: Signature = self.key.sign(format!("atlas-presence:{topic}:{member}").as_bytes());
        URL_SAFE_NO_PAD.encode(sig.to_bytes())
    }
}

impl Default for Presence {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::VerifyingKey;

    #[test]
    fn a_pass_verifies_with_the_published_key() {
        let p = Presence::new();
        let pass = p.pass("atlas-pW-x", "m1");
        let sig = Signature::from_slice(&URL_SAFE_NO_PAD.decode(pass).unwrap()).unwrap();
        let jwk = p.public_jwk();
        let mut point = vec![4u8];
        point.extend(URL_SAFE_NO_PAD.decode(jwk["x"].as_str().unwrap()).unwrap());
        point.extend(URL_SAFE_NO_PAD.decode(jwk["y"].as_str().unwrap()).unwrap());
        let key = VerifyingKey::from_sec1_bytes(&point).unwrap();
        assert!(key.verify(b"atlas-presence:atlas-pW-x:m1", &sig).is_ok());
        assert!(key.verify(b"atlas-presence:atlas-pW-x:m2", &sig).is_err());
    }
}
