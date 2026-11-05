//! Every primitive sync uses, in one place, each from a reviewed crate: BLAKE3 for hashes,
//! HKDF-SHA256 for derived keys, Ed25519 for signatures, HPKE (RFC 9180: DHKEM(X25519,
//! HKDF-SHA256), HKDF-SHA256, AES-256-GCM) to wrap a secret to someone's public key, and
//! AES-256-GCM to seal. These are the KOB-18 choices, so a browser on WebCrypto can open the same
//! bytes.
//!
//! Every signature, wrap and seal takes a `Domain`, so bytes made for one purpose never verify or
//! open as another.

use anyhow::{anyhow, Result};
use hpke::{Deserializable, Kem as _, OpModeR, OpModeS, Serializable};
use rand::RngCore;
use serde::{Deserialize, Serialize};

type Kem = hpke::kem::X25519HkdfSha256;
type Aead = hpke::aead::AesGcm256;
type Kdf = hpke::kdf::HkdfSha256;

/// What a signature, wrap or seal is for. The label goes into every signed or sealed byte string.
#[derive(Clone, Copy, Debug)]
pub enum Domain {
    LogEntry,
    Batch,
    KeyWrap,
    InviteProof,
    UserKeyTransfer,
    JoinStatement,
    AdmitBy,
    KeyRecord,
    License,
}

impl Domain {
    fn label(self) -> &'static [u8] {
        match self {
            Domain::LogEntry => b"krnl-sync v1 log entry",
            Domain::Batch => b"krnl-sync v1 batch",
            Domain::KeyWrap => b"krnl-sync v1 key wrap",
            Domain::InviteProof => b"krnl-sync v1 invite proof",
            Domain::UserKeyTransfer => b"krnl-sync v1 user key transfer",
            Domain::JoinStatement => b"krnl-sync v1 join statement",
            Domain::AdmitBy => b"krnl-sync v1 admitted by device",
            Domain::KeyRecord => b"krnl-sync v1 key record",
            Domain::License => b"krnl-sync v1 license",
        }
    }
}

static VERIFIED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<[u8; 32]>>> =
    std::sync::LazyLock::new(Default::default);

pub fn random32() -> [u8; 32] {
    let mut b = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut b);
    b
}

/// A key derived from `ikm` for one purpose. Labels are fixed strings, never data.
pub fn derive(ikm: &[u8], label: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(None, ikm)
        .expand(label.as_bytes(), &mut out)
        .expect("32 bytes is a valid HKDF length");
    out
}

/// A key derived from `ikm` for one item, such as one batch: HKDF with the item's id as salt.
pub fn derive_for(ikm: &[u8], item: &[u8], label: &str) -> [u8; 32] {
    let mut out = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(Some(item), ikm)
        .expand(label.as_bytes(), &mut out)
        .expect("32 bytes is a valid HKDF length");
    out
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct Hash32(pub [u8; 32]);

impl Hash32 {
    pub fn of(bytes: &[u8]) -> Hash32 {
        Hash32(*blake3::hash(bytes).as_bytes())
    }

    pub fn hex(&self) -> String {
        hex::encode(self.0)
    }

    pub fn short(&self) -> String {
        hex::encode(&self.0[..4])
    }
}

impl std::fmt::Debug for Hash32 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "#{}", self.short())
    }
}

/// An Ed25519 public key that signs.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SignPub(pub [u8; 32]);

impl SignPub {
    /// Replaying the log checks the same signatures again and again, so a check that passed is
    /// remembered by the hash of everything it covered (purpose, key, message, signature).
    pub fn verify(&self, domain: Domain, msg: &[u8], sig: &Sig) -> Result<()> {
        let seen = {
            let mut h = blake3::Hasher::new();
            h.update(domain.label()).update(&self.0).update(&(msg.len() as u64).to_le_bytes()).update(msg);
            *h.update(&sig.0).finalize().as_bytes()
        };
        if VERIFIED.lock().unwrap().contains(&seen) {
            return Ok(());
        }
        let key = ed25519_dalek::VerifyingKey::from_bytes(&self.0).map_err(|_| anyhow!("not an Ed25519 public key"))?;
        let ed_sig = ed25519_dalek::Signature::from_bytes(&sig.0);
        key.verify_strict(&domained(domain, msg), &ed_sig).map_err(|_| anyhow!("bad signature"))?;
        let mut verified = VERIFIED.lock().unwrap();
        if verified.len() >= 100_000 {
            verified.clear();
        }
        verified.insert(seen);
        Ok(())
    }

    pub fn short(&self) -> String {
        hex::encode(&self.0[..4])
    }
}

impl std::fmt::Debug for SignPub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "key:{}", self.short())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sig(#[serde(with = "serde_bytes64")] pub [u8; 64]);

impl std::fmt::Debug for Sig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "sig:{}", hex::encode(&self.0[..4]))
    }
}

/// An Ed25519 secret key. Never serialised: it is derived from a root secret each time.
pub struct SignSecret(ed25519_dalek::SigningKey);

impl SignSecret {
    pub fn from_seed(seed: [u8; 32]) -> SignSecret {
        SignSecret(ed25519_dalek::SigningKey::from_bytes(&seed))
    }

    pub fn public(&self) -> SignPub {
        SignPub(self.0.verifying_key().to_bytes())
    }

    pub fn sign(&self, domain: Domain, msg: &[u8]) -> Sig {
        use ed25519_dalek::Signer;
        Sig(self.0.sign(&domained(domain, msg)).to_bytes())
    }
}

fn domained(domain: Domain, msg: &[u8]) -> Vec<u8> {
    let label = domain.label();
    let mut out = Vec::with_capacity(label.len() + 1 + msg.len());
    out.extend_from_slice(label);
    out.push(0);
    out.extend_from_slice(msg);
    out
}

/// An X25519 public key that secrets are wrapped to with HPKE.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KemPub(pub [u8; 32]);

impl std::fmt::Debug for KemPub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "kem:{}", hex::encode(&self.0[..4]))
    }
}

pub struct KemSecret(<Kem as hpke::Kem>::PrivateKey);

impl KemSecret {
    /// The key pair for a 32-byte seed (RFC 9180 DeriveKeyPair), so it can be remade from a root.
    pub fn from_seed(seed: [u8; 32]) -> (KemSecret, KemPub) {
        let (sk, pk) = Kem::derive_keypair(&seed);
        let mut public = [0u8; 32];
        public.copy_from_slice(&pk.to_bytes());
        (KemSecret(sk), KemPub(public))
    }
}

/// A secret sealed to one public key with HPKE base mode.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Wrapped {
    pub enc: Vec<u8>,
    pub ct: Vec<u8>,
}

/// Seal `secret` to `to`. `aad` binds it to its place (whose key, which scope, which version).
pub fn wrap(to: &KemPub, domain: Domain, aad: &[u8], secret: &[u8]) -> Result<Wrapped> {
    let pk = <Kem as hpke::Kem>::PublicKey::from_bytes(&to.0).map_err(|_| anyhow!("not an X25519 public key"))?;
    let (enc, ct) = hpke::single_shot_seal::<Aead, Kdf, Kem>(&OpModeS::Base, &pk, domain.label(), secret, aad)
        .map_err(|e| anyhow!("wrapping failed: {e}"))?;
    Ok(Wrapped { enc: enc.to_bytes().to_vec(), ct })
}

pub fn unwrap(sk: &KemSecret, domain: Domain, aad: &[u8], w: &Wrapped) -> Result<Vec<u8>> {
    let enc = <Kem as hpke::Kem>::EncappedKey::from_bytes(&w.enc).map_err(|_| anyhow!("bad encapsulated key"))?;
    hpke::single_shot_open::<Aead, Kdf, Kem>(&OpModeR::Base, &sk.0, &enc, domain.label(), &w.ct, aad)
        .map_err(|_| anyhow!("this wrap does not open with this key"))
}

/// AES-256-GCM under a key used for exactly one message, so a fixed nonce is safe: every call site
/// derives `key` per item with `derive_for`, and an item is sealed once.
pub fn seal_once(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    use aes_gcm::aead::{Aead as _, KeyInit, Payload};
    let cipher = aes_gcm::Aes256Gcm::new(key.into());
    cipher.encrypt(&Default::default(), Payload { msg: plaintext, aad }).map_err(|_| anyhow!("sealing failed"))
}

pub fn open_once(key: &[u8; 32], aad: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>> {
    use aes_gcm::aead::{Aead as _, KeyInit, Payload};
    let cipher = aes_gcm::Aes256Gcm::new(key.into());
    cipher
        .decrypt(&Default::default(), Payload { msg: ciphertext, aad })
        .map_err(|_| anyhow!("this batch does not open: wrong key, or it was changed"))
}

mod serde_bytes64 {
    use serde::{Deserializer, Serializer};

    pub fn serialize<S: Serializer>(v: &[u8; 64], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bytes(v)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<[u8; 64], D::Error> {
        let v: Vec<u8> = serde::de::Deserialize::deserialize(d)?;
        v.try_into().map_err(|_| serde::de::Error::custom("a signature is 64 bytes"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_signature_for_one_purpose_does_not_verify_for_another() {
        let sk = SignSecret::from_seed([1; 32]);
        let sig = sk.sign(Domain::LogEntry, b"hello");
        sk.public().verify(Domain::LogEntry, b"hello", &sig).unwrap();
        assert!(sk.public().verify(Domain::Batch, b"hello", &sig).is_err());
        assert!(sk.public().verify(Domain::LogEntry, b"hellp", &sig).is_err());
    }

    #[test]
    fn a_wrap_opens_only_for_its_key_and_its_place() {
        let (sk, pk) = KemSecret::from_seed([2; 32]);
        let (other, _) = KemSecret::from_seed([3; 32]);
        let w = wrap(&pk, Domain::KeyWrap, b"scope a v1", b"the scope key").unwrap();
        assert_eq!(unwrap(&sk, Domain::KeyWrap, b"scope a v1", &w).unwrap(), b"the scope key");
        assert!(unwrap(&other, Domain::KeyWrap, b"scope a v1", &w).is_err());
        assert!(unwrap(&sk, Domain::KeyWrap, b"scope b v1", &w).is_err());
        assert!(unwrap(&sk, Domain::UserKeyTransfer, b"scope a v1", &w).is_err());
    }

    #[test]
    fn the_same_seed_makes_the_same_keys() {
        assert_eq!(KemSecret::from_seed([4; 32]).1, KemSecret::from_seed([4; 32]).1);
        assert_eq!(SignSecret::from_seed([4; 32]).public(), SignSecret::from_seed([4; 32]).public());
    }

    #[test]
    fn a_sealed_batch_fails_to_open_if_any_byte_or_its_place_changes() {
        let key = derive_for(&[9; 32], b"batch 1", "batch key");
        let mut ct = seal_once(&key, b"place", b"changes").unwrap();
        assert_eq!(open_once(&key, b"place", &ct).unwrap(), b"changes");
        assert!(open_once(&key, b"other place", &ct).is_err());
        ct[0] ^= 1;
        assert!(open_once(&key, b"place", &ct).is_err());
    }
}
