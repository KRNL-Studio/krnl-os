//! A person: a user key made from 24 recovery words.
//!
//! The words are 256 bits of entropy and a checksum (BIP39, English list). The user's signing key
//! is derived from that entropy under a label of its own, so the words make the same person again
//! on any device, and recovery needs nothing stored anywhere. The entropy is already uniformly
//! random, so it goes straight into HKDF; BIP39's slow passphrase hashing would add nothing.
//!
//! No device keeps the user key. The words make it to sign up, and to recover onto a new device;
//! a device keeps the words only until the person has seen them. Everything else a device does, it
//! signs with its own device key, so a device that is removed never held the person's key.
//!
//! The checksum is 8 bits, so about one mistyped phrase in 256 still parses, as someone else. A
//! recovery checks the person it makes is a member before going on.
//!
//! The words and keys live in buffers that are wiped when dropped and made at their full size, so
//! they never move and leave a copy behind. The BIP39 crate's own parsing works in plain arrays on
//! the stack, which this cannot wipe.

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::crypto::{derive, random32, Domain, Sig, SignPub, SignSecret};

const SIGN: &str = "krnl user sign v1";

/// A person, named by their user signing key.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct UserId(pub SignPub);

/// The user key, made from the words. Wiped when dropped.
pub struct UserKeys {
    sign: SignSecret,
}

impl UserKeys {
    /// A new person: fresh entropy, and the 24 words to show them.
    pub fn create() -> (UserKeys, RecoveryWords) {
        let words = RecoveryWords::from_entropy(&random32());
        (UserKeys::from_words(&words), words)
    }

    /// The user key the words make. The caller signs what it needs (a first entry, a join, a
    /// recovery) and drops it at once; nothing may store it.
    pub fn from_words(words: &RecoveryWords) -> UserKeys {
        UserKeys { sign: SignSecret::from_seed(&derive(words.entropy().as_ref(), SIGN)) }
    }

    pub fn id(&self) -> UserId {
        UserId(self.sign.public())
    }

    pub fn sign(&self, domain: Domain, msg: &[u8]) -> Sig {
        self.sign.sign(domain, msg)
    }
}

impl std::fmt::Debug for UserKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "UserKeys({:?})", self.id())
    }
}

/// 24 BIP39 English words: 256 bits and a checksum. Wiped when dropped, and never printed.
pub struct RecoveryWords(bip39::Mnemonic);

/// The longest phrase: 24 words of at most 8 letters, and 23 spaces.
const MOST: usize = 24 * 8 + 23;

impl RecoveryWords {
    fn from_entropy(entropy: &[u8; 32]) -> RecoveryWords {
        RecoveryWords(bip39::Mnemonic::from_entropy(entropy).expect("32 bytes is a valid BIP39 length"))
    }

    /// Words as a person types them: any case, any spacing. The error says what is wrong in words
    /// they can act on, without repeating what they typed. The words are copied once, into a buffer
    /// that is wiped and never grows, so no stray copy is left behind.
    pub fn parse(text: &str) -> Result<RecoveryWords> {
        let count = text.split_whitespace().count();
        if count != 24 {
            return Err(anyhow!("recovery words are 24 words; these are {count}"));
        }
        let mut typed = Zeroizing::new(String::with_capacity(MOST));
        let mut lower = Zeroizing::new([0u8; 8]);
        for (i, word) in text.split_whitespace().enumerate() {
            let unknown = || anyhow!("word {} is not one of the recovery words", i + 1);
            if !word.is_ascii() || word.len() > lower.len() {
                return Err(unknown());
            }
            for (to, from) in lower.iter_mut().zip(word.bytes()) {
                *to = from.to_ascii_lowercase();
            }
            let word = std::str::from_utf8(&lower[..word.len()]).expect("ASCII is UTF-8");
            bip39::Language::English.find_word(word).ok_or_else(unknown)?;
            if i > 0 {
                typed.push(' ');
            }
            typed.push_str(word);
        }
        bip39::Mnemonic::parse_in_normalized(bip39::Language::English, &typed).map(RecoveryWords).map_err(|e| match e {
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

    /// Derive the backup wrapping key without exposing the recovery entropy.
    pub fn backup_wrapping_key(&self, workspace: crate::WorkspaceId) -> Zeroizing<[u8; 32]> {
        let mut key = Zeroizing::new([0; 32]);
        hkdf::Hkdf::<sha2::Sha256>::new(Some(&workspace.0 .0), self.entropy().as_ref())
            .expand(b"krnl backup v1 recovery wrapping key", key.as_mut())
            .expect("32 bytes is a valid HKDF length");
        key
    }

    /// The words, to show the person, in a buffer that is wiped and never grows.
    pub fn phrase(&self) -> Zeroizing<String> {
        let mut phrase = Zeroizing::new(String::with_capacity(MOST));
        for (i, word) in self.0.words().enumerate() {
            if i > 0 {
                phrase.push(' ');
            }
            phrase.push_str(word);
        }
        phrase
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
        }
        assert_ne!(UserKeys::create().0.id(), user.id());
    }

    /// The buffers the words pass through are made once at their full size, so they never move.
    #[test]
    fn the_words_never_outgrow_their_buffer() {
        let (_, words) = UserKeys::create();
        let phrase = words.phrase();
        assert!(phrase.len() <= MOST && phrase.capacity() == MOST);
        let longest = ["abstract"; 23].join(" ") + " " + "abstract";
        assert_eq!(longest.len(), MOST, "eight letters is the longest word");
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
    fn the_words_and_keys_never_print() {
        let (user, words) = UserKeys::create();
        assert_eq!(format!("{words:?}"), "RecoveryWords(..)");
        let seed = derive(words.entropy().as_ref(), SIGN);
        assert!(!format!("{user:?}").contains(&hex::encode(*seed)));
    }
}
