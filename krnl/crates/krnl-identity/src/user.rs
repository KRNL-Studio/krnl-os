//! A person: a user key made from 24 recovery words.
//!
//! The words are 256 bits of entropy and a checksum (BIP39, English list). The user's signing and
//! HPKE keys are derived from that entropy under labels of their own, so the words make the same
//! person again on any device, and recovery needs nothing stored anywhere. The entropy is already
//! uniformly random, so it goes straight into HKDF; BIP39's slow passphrase hashing would add
//! nothing. A device keeps the two derived seeds (sealed to itself, see `transfer`), never the
//! words, once the person has seen them.

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::crypto::{derive, open_sealed, random32, Domain, KemPub, KemSecret, Sealed, Sig, SignPub, SignSecret};

const SIGN: &str = "krnl user sign v1";
const KEM: &str = "krnl user kem v1";

/// A person, named by their user signing key.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct UserId(pub SignPub);

/// The user's two secret seeds: what one of a person's devices seals to another, and keeps.
#[derive(Clone, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
pub(crate) struct UserSeeds {
    pub sign: [u8; 32],
    pub kem: [u8; 32],
}

pub struct UserKeys {
    seeds: UserSeeds,
    sign: SignSecret,
    kem: KemSecret,
    kem_pub: KemPub,
}

impl UserKeys {
    /// A new person: fresh entropy, and the 24 words to show them.
    pub fn create() -> (UserKeys, RecoveryWords) {
        let words = RecoveryWords::from_entropy(&random32());
        (UserKeys::from_words(&words), words)
    }

    pub fn from_words(words: &RecoveryWords) -> UserKeys {
        let entropy = words.entropy();
        UserKeys::from_seeds(UserSeeds { sign: *derive(entropy.as_ref(), SIGN), kem: *derive(entropy.as_ref(), KEM) })
    }

    pub(crate) fn from_seeds(seeds: UserSeeds) -> UserKeys {
        let (kem, kem_pub) = KemSecret::from_seed(&seeds.kem);
        UserKeys { sign: SignSecret::from_seed(&seeds.sign), kem, kem_pub, seeds }
    }

    pub(crate) fn seeds(&self) -> &UserSeeds {
        &self.seeds
    }

    pub fn id(&self) -> UserId {
        UserId(self.sign.public())
    }

    pub fn sign(&self, domain: Domain, msg: &[u8]) -> Sig {
        self.sign.sign(domain, msg)
    }

    /// The public key scope keys are sealed to for this person.
    pub fn kem_pub(&self) -> &KemPub {
        &self.kem_pub
    }

    /// Open a secret sealed to this person, such as a scope key.
    pub fn open(&self, domain: Domain, aad: &[u8], sealed: &Sealed) -> Result<Zeroizing<Vec<u8>>> {
        open_sealed(&self.kem, domain, aad, sealed)
    }
}

impl std::fmt::Debug for UserKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "UserKeys({:?})", self.id())
    }
}

/// 24 BIP39 English words: 256 bits and a checksum. Wiped when dropped, and never printed.
pub struct RecoveryWords(bip39::Mnemonic);

impl RecoveryWords {
    fn from_entropy(entropy: &[u8; 32]) -> RecoveryWords {
        RecoveryWords(bip39::Mnemonic::from_entropy(entropy).expect("32 bytes is a valid BIP39 length"))
    }

    /// Words as a person types them: any case, any spacing. The error says what is wrong in words
    /// they can act on, without repeating what they typed.
    pub fn parse(text: &str) -> Result<RecoveryWords> {
        let typed = Zeroizing::new(text.split_whitespace().map(str::to_lowercase).collect::<Vec<_>>().join(" "));
        let count = typed.split(' ').filter(|w| !w.is_empty()).count();
        if count != 24 {
            return Err(anyhow!("recovery words are 24 words; these are {count}"));
        }
        bip39::Mnemonic::parse_in_normalized(bip39::Language::English, &typed).map(RecoveryWords).map_err(|e| match e {
            bip39::Error::UnknownWord(i) => anyhow!("word {} is not one of the recovery words", i + 1),
            bip39::Error::InvalidChecksum => {
                anyhow!("these words do not fit together: one of them is probably mistyped or out of place")
            }
            _ => anyhow!("those are not valid recovery words"),
        })
    }

    fn entropy(&self) -> Zeroizing<[u8; 32]> {
        let (bytes, len) = self.0.to_entropy_array();
        let bytes = Zeroizing::new(bytes);
        Zeroizing::new(bytes[..len].try_into().expect("24 words hold 32 bytes"))
    }

    /// The words, to show the person.
    pub fn phrase(&self) -> Zeroizing<String> {
        Zeroizing::new(self.0.to_string())
    }
}

impl std::fmt::Debug for RecoveryWords {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RecoveryWords(..)")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words_of(w: &RecoveryWords) -> Vec<String> {
        w.phrase().split(' ').map(str::to_owned).collect()
    }

    #[test]
    fn the_recovery_words_make_the_same_person_every_time() {
        let (user, words) = UserKeys::create();
        assert_eq!(words_of(&words).len(), 24);
        for typed in [words.phrase().to_string(), format!("  {}  ", words.phrase().to_uppercase().replace(' ', "   "))]
        {
            let again = UserKeys::from_words(&RecoveryWords::parse(&typed).unwrap());
            assert_eq!(again.id(), user.id());
            assert_eq!(again.kem_pub(), user.kem_pub());
        }
        assert_ne!(UserKeys::create().0.id(), user.id());
    }

    #[test]
    fn a_wrong_word_a_broken_checksum_or_a_short_phrase_is_refused() {
        let (_, words) = UserKeys::create();
        let mut list = words_of(&words);
        list[3] = "notaword".into();
        let err = RecoveryWords::parse(&list.join(" ")).unwrap_err().to_string();
        assert!(err.contains("word 4"), "{err}");
        assert!(!err.contains("notaword"), "the error does not repeat the words");

        // Swapping two different words keeps every word valid but breaks the checksum, except by
        // chance (1 in 256); then it is someone else, never the same person.
        let mut list = words_of(&words);
        let j = (1..24).find(|j| list[*j] != list[0]).unwrap();
        list.swap(0, j);
        match RecoveryWords::parse(&list.join(" ")) {
            Err(e) => assert!(e.to_string().contains("do not fit together"), "{e}"),
            Ok(other) => assert_ne!(UserKeys::from_words(&other).id(), UserKeys::from_words(&words).id()),
        }

        let twelve = words_of(&words)[..12].join(" ");
        assert!(RecoveryWords::parse(&twelve).unwrap_err().to_string().contains("24 words"));
    }

    #[test]
    fn a_secret_sealed_to_a_person_opens_with_their_keys_from_the_words() {
        let (user, words) = UserKeys::create();
        let sealed = crate::crypto::seal_to(user.kem_pub(), Domain::UserKeyTransfer, b"here", b"a scope key").unwrap();
        let again = UserKeys::from_words(&RecoveryWords::parse(&words.phrase()).unwrap());
        assert_eq!(again.open(Domain::UserKeyTransfer, b"here", &sealed).unwrap().as_slice(), b"a scope key");
        assert!(UserKeys::create().0.open(Domain::UserKeyTransfer, b"here", &sealed).is_err());
    }

    #[test]
    fn the_words_and_keys_never_print() {
        let (user, words) = UserKeys::create();
        assert_eq!(format!("{words:?}"), "RecoveryWords(..)");
        let shown = format!("{user:?}");
        assert!(!shown.contains(&hex::encode(user.seeds().sign)) && !shown.contains(&hex::encode(user.seeds().kem)));
    }
}
