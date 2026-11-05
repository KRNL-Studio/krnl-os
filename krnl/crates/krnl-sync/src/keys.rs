//! The keys a device and a person hold.
//!
//! A device has one random 32-byte root. Every device key is derived from it with its own label,
//! so no key serves two protocols: the iroh endpoint key (QUIC/TLS), the device signing key
//! (batches), the device HPKE key (receiving the user key from another of your devices) and the
//! database key. In the build the root lives in the OS keychain (krnl-keys); the prototype keeps it
//! in a 0600 file.
//!
//! A person is a user key. Its 256 bits of entropy are the 24 recovery words, and the user's
//! signing and HPKE keys are derived from them, so recovery needs nothing stored anywhere: the
//! words make the same user again. A device keeps the derived user secrets, never the words.

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};

use crate::crypto::{derive, KemPub, KemSecret, SignPub, SignSecret};

pub struct DeviceKeys {
    pub root: [u8; 32],
    pub sign: SignSecret,
    pub kem: KemSecret,
    pub kem_pub: KemPub,
}

impl DeviceKeys {
    pub fn from_root(root: [u8; 32]) -> DeviceKeys {
        let (kem, kem_pub) = KemSecret::from_seed(derive(&root, "krnl device kem v1"));
        DeviceKeys { root, sign: SignSecret::from_seed(derive(&root, "krnl device sign v1")), kem, kem_pub }
    }

    pub fn id(&self) -> DeviceId {
        DeviceId(self.sign.public())
    }

    pub fn iroh_secret(&self) -> iroh::SecretKey {
        iroh::SecretKey::from_bytes(&derive(&self.root, "krnl device iroh v1"))
    }

    pub fn database_key(&self) -> [u8; 32] {
        derive(&self.root, "krnl device database v1")
    }

    pub fn sync_db_key(&self) -> [u8; 32] {
        derive(&self.root, "krnl device sync database v1")
    }
}

/// A device, named by its signing key.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct DeviceId(pub SignPub);

/// A person, named by their user signing key.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct UserId(pub SignPub);

/// The user's two secret seeds. These, not the words, are what a device keeps and what one of your
/// devices sends to another when you add it.
#[derive(Clone, Serialize, Deserialize)]
pub struct UserSeeds {
    pub sign: [u8; 32],
    pub kem: [u8; 32],
}

pub struct UserKeys {
    pub seeds: UserSeeds,
    pub sign: SignSecret,
    pub kem: KemSecret,
    pub kem_pub: KemPub,
}

impl UserKeys {
    /// A new person: fresh entropy, and the 24 words to show them once.
    pub fn create() -> (UserKeys, RecoveryWords) {
        let words = RecoveryWords::from_entropy(crate::crypto::random32());
        (UserKeys::from_words(&words), words)
    }

    pub fn from_words(words: &RecoveryWords) -> UserKeys {
        let e = words.entropy();
        UserKeys::from_seeds(UserSeeds { sign: derive(&e, "krnl user sign v1"), kem: derive(&e, "krnl user kem v1") })
    }

    pub fn from_seeds(seeds: UserSeeds) -> UserKeys {
        let (kem, kem_pub) = KemSecret::from_seed(seeds.kem);
        UserKeys { sign: SignSecret::from_seed(seeds.sign), kem, kem_pub, seeds }
    }

    pub fn id(&self) -> UserId {
        UserId(self.sign.public())
    }
}

/// 24 BIP39 English words: 256 bits and a checksum.
pub struct RecoveryWords(bip39::Mnemonic);

impl RecoveryWords {
    fn from_entropy(entropy: [u8; 32]) -> RecoveryWords {
        RecoveryWords(bip39::Mnemonic::from_entropy(&entropy).expect("32 bytes is a valid BIP39 length"))
    }

    pub fn parse(text: &str) -> Result<RecoveryWords> {
        let m = bip39::Mnemonic::parse(text).map_err(|e| anyhow!("those are not valid recovery words: {e}"))?;
        if m.word_count() != 24 {
            return Err(anyhow!("recovery words are 24 words, not {}", m.word_count()));
        }
        Ok(RecoveryWords(m))
    }

    fn entropy(&self) -> [u8; 32] {
        let (bytes, len) = self.0.to_entropy_array();
        bytes[..len].try_into().expect("24 words hold 32 bytes")
    }

    pub fn phrase(&self) -> String {
        self.0.to_string()
    }
}

/// One version of one scope's key. Its id is a commitment to the secret, so an id names exactly one
/// key: a member cannot hand two people different keys under one id. The id, not the version
/// number, names it, so two devices that rotate at once both stay readable.
#[derive(Clone, Serialize, Deserialize)]
pub struct ScopeKey {
    pub id: KeyId,
    pub version: u32,
    pub secret: [u8; 32],
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct KeyId(pub [u8; 32]);

impl KeyId {
    pub fn of(secret: &[u8; 32]) -> KeyId {
        KeyId(crate::crypto::derive(secret, "krnl scope key id v1"))
    }
}

impl ScopeKey {
    pub fn create(version: u32) -> ScopeKey {
        let secret = crate::crypto::random32();
        ScopeKey { id: KeyId::of(&secret), version, secret }
    }
}

/// Read a device root from a file, or make one. The build keeps it in the OS keychain instead.
pub fn load_or_create_root(path: &std::path::Path) -> Result<[u8; 32]> {
    if path.exists() {
        let hex = std::fs::read_to_string(path).with_context(|| format!("reading {}", path.display()))?;
        let bytes = hex::decode(hex.trim()).context("the device root is not hex")?;
        return bytes.try_into().map_err(|_| anyhow!("the device root must be 32 bytes"));
    }
    let root = crate::crypto::random32();
    write_private(path, hex::encode(root).as_bytes())?;
    Ok(root)
}

fn write_private(path: &std::path::Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut f = options.open(path).with_context(|| format!("creating {}", path.display()))?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_recovery_words_make_the_same_person_again() {
        let (user, words) = UserKeys::create();
        assert_eq!(words.phrase().split(' ').count(), 24);
        let again = UserKeys::from_words(&RecoveryWords::parse(&words.phrase()).unwrap());
        assert_eq!(again.id(), user.id());
        assert_eq!(again.kem_pub, user.kem_pub);
    }

    #[test]
    fn a_mistyped_word_is_refused() {
        let (_, words) = UserKeys::create();
        let mut list: Vec<String> = words.phrase().split(' ').map(str::to_owned).collect();
        list[3] = if list[3] == "abandon" { "ability".into() } else { "abandon".into() };
        // A changed word almost always breaks the checksum; when it happens not to, it is another person.
        if let Ok(w) = RecoveryWords::parse(&list.join(" ")) {
            assert_ne!(UserKeys::from_words(&w).id(), UserKeys::from_words(&words).id());
        }
        assert!(RecoveryWords::parse("abandon abandon abandon").is_err());
    }

    #[test]
    fn device_keys_are_distinct_per_purpose_and_stable_per_root() {
        let d = DeviceKeys::from_root([7; 32]);
        let again = DeviceKeys::from_root([7; 32]);
        assert_eq!(d.id(), again.id());
        assert_eq!(d.iroh_secret().public(), again.iroh_secret().public());
        assert_ne!(d.iroh_secret().public().as_bytes(), &d.id().0 .0, "the endpoint key is not the signing key");
        assert_ne!(d.database_key(), d.sync_db_key());
    }
}
