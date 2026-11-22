//! The primitives, each from a reviewed crate: HKDF-SHA256 for derived keys, Ed25519 for
//! signatures, and HPKE (RFC 9180 base mode: DHKEM(X25519, HKDF-SHA256), HKDF-SHA256,
//! AES-256-GCM) to seal a secret to someone's public key. These are KOB-18's choices, so a browser
//! on WebCrypto can open the same bytes.
//!
//! Every signature and every sealed secret carries a `Domain`, so bytes made for one purpose never
//! verify or open as another.

use anyhow::{anyhow, Result};
use hpke::{Deserializable, Kem as _, OpModeR, OpModeS, Serializable};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

type Kem = hpke::kem::X25519HkdfSha256;
type Aead = hpke::aead::AesGcm256;
type Kdf = hpke::kdf::HkdfSha256;

/// What a signature or a sealed secret is for. Its label goes in front of every signed message and
/// is HPKE's `info` for every sealed one. Later parts of the stack (the membership log, adding a
/// device) add their own purposes here, so every label lives in one list.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Domain {
    /// A membership log entry, signed by its author's device key (or, to sign up or recover, the
    /// person's user key).
    LogEntry,
    /// A scope key, sealed to one member device.
    ScopeKey,
    /// A joiner's proof they hold an invite's secret, signed by the invite key.
    InviteProof,
    /// A joiner's own signature over what they send, so no one carrying it can swap a part.
    JoinStatement,
    /// A device's own signature over its card: only the device can say whose device it is.
    DeviceCard,
    /// A KRNL license's terms, signed by a license key.
    License,
    /// The existing device's approval of one pairing exchange.
    PairApproval,
    /// A batch of one device's changes in one scope, signed by that device (krnl-sync).
    Batch,
    /// A key record: a scope key sealed to member devices, signed by the device that sealed it
    /// (krnl-sync).
    KeyRecord,
    BackupControlReceipt,
    BackupCheckpointReceipt,
    BackupChallenge,
    BackupRequest,
    BackupAcknowledgement,
    BackupAuthorityRetirement,
}

impl Domain {
    fn label(self) -> &'static [u8] {
        match self {
            Domain::LogEntry => b"krnl v1 log entry",
            Domain::ScopeKey => b"krnl v1 scope key",
            Domain::InviteProof => b"krnl v1 invite proof",
            Domain::JoinStatement => b"krnl v1 join statement",
            Domain::DeviceCard => b"krnl v1 device card",
            Domain::License => b"krnl v1 license",
            Domain::PairApproval => b"krnl v1 pairing approval",
            Domain::Batch => b"krnl v1 sync batch",
            Domain::KeyRecord => b"krnl v1 key record",
            Domain::BackupControlReceipt => b"krnl backup v1 control receipt",
            Domain::BackupCheckpointReceipt => b"krnl backup v1 checkpoint receipt",
            Domain::BackupChallenge => b"krnl backup v1 challenge",
            Domain::BackupRequest => b"krnl backup v1 request",
            Domain::BackupAuthorityRetirement => b"krnl native backup authority retirement v1",
            Domain::BackupAcknowledgement => b"krnl native backup upgrade acknowledgement v1",
        }
    }
}

pub fn random32() -> Zeroizing<[u8; 32]> {
    let mut b = Zeroizing::new([0u8; 32]);
    rand::rngs::OsRng.fill_bytes(b.as_mut());
    b
}

/// A key derived from `ikm` for one purpose. Labels are fixed strings, never data.
pub fn derive(ikm: &[u8], label: &str) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    hkdf::Hkdf::<sha2::Sha256>::new(None, ikm)
        .expand(label.as_bytes(), out.as_mut())
        .expect("32 bytes is a valid HKDF length");
    out
}

/// A BLAKE3 hash: what names a log entry, and a workspace (the hash of its first entry).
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

/// An Ed25519 public key.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SignPub(pub [u8; 32]);

impl SignPub {
    /// Checks with `verify_strict`: a signature in other than its one canonical form, or a key of
    /// small order, is refused, so no one can make a second valid signature from a first.
    pub fn verify(&self, domain: Domain, msg: &[u8], sig: &Sig) -> Result<()> {
        let key = ed25519_dalek::VerifyingKey::from_bytes(&self.0).map_err(|_| anyhow!("not an Ed25519 public key"))?;
        key.verify_strict(&labelled(domain, msg), &ed25519_dalek::Signature::from_bytes(&sig.0))
            .map_err(|_| anyhow!("bad signature"))
    }

    pub fn hex(&self) -> String {
        hex::encode(self.0)
    }
}

impl std::fmt::Debug for SignPub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "key:{}", hex::encode(&self.0[..4]))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sig(#[serde(with = "bytes64")] pub [u8; 64]);

impl std::fmt::Debug for Sig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "sig:{}", hex::encode(&self.0[..4]))
    }
}

/// An Ed25519 secret key. Never serialised, copied or printed: it is derived again from its seed
/// when needed, and wiped when dropped.
pub struct SignSecret(ed25519_dalek::SigningKey);

impl SignSecret {
    pub fn from_seed(seed: &[u8; 32]) -> SignSecret {
        SignSecret(ed25519_dalek::SigningKey::from_bytes(seed))
    }

    pub fn public(&self) -> SignPub {
        SignPub(self.0.verifying_key().to_bytes())
    }

    pub fn sign(&self, domain: Domain, msg: &[u8]) -> Sig {
        use ed25519_dalek::Signer;
        Sig(self.0.sign(&labelled(domain, msg)).to_bytes())
    }
}

/// The label, a zero byte, then the message. No label holds a zero byte, so no message signed for
/// one purpose reads as one for another.
fn labelled(domain: Domain, msg: &[u8]) -> Vec<u8> {
    let label = domain.label();
    let mut out = Vec::with_capacity(label.len() + 1 + msg.len());
    out.extend_from_slice(label);
    out.push(0);
    out.extend_from_slice(msg);
    out
}

/// An X25519 public key that secrets are sealed to with HPKE.
#[derive(Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct KemPub(pub [u8; 32]);

impl std::fmt::Debug for KemPub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "kem:{}", hex::encode(&self.0[..4]))
    }
}

impl KemPub {
    /// The key a seal to this one comes down to. X25519 ignores a key's top bit and its small-order
    /// part, so keys in other bytes (u and 1/u, for one) seal to the same secret and open with the
    /// same secret key: such keys share this value. None for a key of small order, whose seals
    /// anyone can open.
    pub fn effective(&self) -> Option<[u8; 32]> {
        // Any fixed scalar does: X25519 clears its low three bits, which drops the small-order part.
        let out = x25519_dalek::x25519(*b"krnl: one sealing key per device", self.0);
        (out != [0; 32]).then_some(out)
    }
}

/// An X25519 secret key, derived from a seed (RFC 9180 DeriveKeyPair), so it can be made again.
pub struct KemSecret(<Kem as hpke::Kem>::PrivateKey);

impl KemSecret {
    pub fn from_seed(seed: &[u8; 32]) -> (KemSecret, KemPub) {
        let (sk, pk) = Kem::derive_keypair(seed);
        let mut public = [0u8; 32];
        public.copy_from_slice(&pk.to_bytes());
        (KemSecret(sk), KemPub(public))
    }
}

/// A secret sealed to one public key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sealed {
    pub enc: Vec<u8>,
    pub ct: Vec<u8>,
}

/// Seal `secret` to `to`. `aad` binds it to its place (whose secret, for which device), so it does
/// not open anywhere else.
pub fn seal_to(to: &KemPub, domain: Domain, aad: &[u8], secret: &[u8]) -> Result<Sealed> {
    let pk = <Kem as hpke::Kem>::PublicKey::from_bytes(&to.0).map_err(|_| anyhow!("not an X25519 public key"))?;
    let (enc, ct) = hpke::single_shot_seal::<Aead, Kdf, Kem>(&OpModeS::Base, &pk, domain.label(), secret, aad)
        .map_err(|e| anyhow!("sealing failed: {e}"))?;
    Ok(Sealed { enc: enc.to_bytes().to_vec(), ct })
}

pub fn open_sealed(sk: &KemSecret, domain: Domain, aad: &[u8], sealed: &Sealed) -> Result<Zeroizing<Vec<u8>>> {
    let enc = <Kem as hpke::Kem>::EncappedKey::from_bytes(&sealed.enc).map_err(|_| anyhow!("a damaged seal"))?;
    hpke::single_shot_open::<Aead, Kdf, Kem>(&OpModeR::Base, &sk.0, &enc, domain.label(), &sealed.ct, aad)
        .map(Zeroizing::new)
        .map_err(|_| anyhow!("this does not open with this key, here"))
}

mod bytes64 {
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
        let sk = SignSecret::from_seed(&[1; 32]);
        let sig = sk.sign(Domain::LogEntry, b"hello");
        sk.public().verify(Domain::LogEntry, b"hello", &sig).unwrap();
        assert!(sk.public().verify(Domain::ScopeKey, b"hello", &sig).is_err());
        assert!(sk.public().verify(Domain::LogEntry, b"hellp", &sig).is_err());
        assert!(SignSecret::from_seed(&[2; 32]).public().verify(Domain::LogEntry, b"hello", &sig).is_err());
    }

    /// Adding the group order to a signature's scalar gives the same point equation but another byte
    /// string; a small-order key would let one signature pass for many messages. Both are refused.
    #[test]
    fn a_signature_in_another_form_or_under_a_weak_key_is_refused() {
        let sk = SignSecret::from_seed(&[1; 32]);
        let sig = sk.sign(Domain::LogEntry, b"hello");
        const ORDER: [u8; 32] = [
            0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14, 0, 0, 0, 0,
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10,
        ];
        let mut other = sig;
        let mut carry = 0u16;
        for (i, b) in ORDER.iter().enumerate() {
            let sum = other.0[32 + i] as u16 + *b as u16 + carry;
            other.0[32 + i] = sum as u8;
            carry = sum >> 8;
        }
        assert_ne!(other, sig);
        assert!(sk.public().verify(Domain::LogEntry, b"hello", &other).is_err());

        // The identity point as the key, and as R with s = 0, satisfies the plain Ed25519 equation
        // for every message.
        let mut identity = [0u8; 32];
        identity[0] = 1;
        let mut forged = [0u8; 64];
        forged[..32].copy_from_slice(&identity);
        use ed25519_dalek::Verifier;
        let weak = ed25519_dalek::VerifyingKey::from_bytes(&identity).unwrap();
        assert!(weak
            .verify(&labelled(Domain::LogEntry, b"anything"), &ed25519_dalek::Signature::from_bytes(&forged))
            .is_ok());
        assert!(SignPub(identity).verify(Domain::LogEntry, b"anything", &Sig(forged)).is_err());
    }

    #[test]
    fn a_sealed_secret_opens_only_for_its_key_its_purpose_and_its_place() {
        let (sk, pk) = KemSecret::from_seed(&[2; 32]);
        let (other, _) = KemSecret::from_seed(&[3; 32]);
        let s = seal_to(&pk, Domain::ScopeKey, b"for Rohit's laptop", b"a secret").unwrap();
        assert_eq!(open_sealed(&sk, Domain::ScopeKey, b"for Rohit's laptop", &s).unwrap().as_slice(), b"a secret");
        assert!(open_sealed(&other, Domain::ScopeKey, b"for Rohit's laptop", &s).is_err());
        assert!(open_sealed(&sk, Domain::ScopeKey, b"for Alex's laptop", &s).is_err());
        assert!(open_sealed(&sk, Domain::LogEntry, b"for Rohit's laptop", &s).is_err());
    }

    #[test]
    fn the_same_seed_makes_the_same_keys() {
        assert_eq!(KemSecret::from_seed(&[4; 32]).1, KemSecret::from_seed(&[4; 32]).1);
        assert_eq!(SignSecret::from_seed(&[4; 32]).public(), SignSecret::from_seed(&[4; 32]).public());
        assert_ne!(*derive(&[4; 32], "one"), *derive(&[4; 32], "two"));
    }
}
