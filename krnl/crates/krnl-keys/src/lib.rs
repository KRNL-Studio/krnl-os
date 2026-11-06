//! The keys a device holds. For now, the key that opens the local database. It is 32 random bytes
//! made on first launch and kept only in the OS keychain: the macOS Keychain, the Windows Credential
//! Manager, or the Secret Service (GNOME Keyring, KWallet) on Linux. It never touches the disk in the
//! clear, and nothing in KRNL OS's servers ever sees it.
//!
//! A Linux machine with no Secret Service running (a headless box, a desktop without GNOME Keyring or
//! KWallet) keeps it as a systemd credential instead (`systemd_creds`): encrypted by systemd with the
//! machine's own key, in its TPM when it has one, and bound to this user, so another user, or a copy
//! of the file on another machine, can't open it. That needs systemd 256 or newer. The fallback is
//! used only when the Secret Service can't be reached at all, not when it is there but locked, and
//! a key it holds is read before the keychain's, since that key opened the database from then on.
//!
//! Later (the KOB-18 design) the keychain also holds the device key that unwraps the user key, and
//! the database key is derived under it, so a new device is enrolled once rather than per database.

use anyhow::{anyhow, Context, Result};
use rand::RngCore;

#[cfg(target_os = "linux")]
mod systemd_creds;

const SERVICE: &str = "KRNL OS";

/// Where the database key comes from.
pub enum KeySource {
    /// The OS keychain, under this profile name (one key per local profile).
    Keychain { profile: String },
    /// A key given as 64 hex digits, for tests and headless machines with no keychain.
    Hex(String),
}

/// The database key, made and stored on first use. With `may_create` false (the database already
/// has data), a missing key is an error: a new key could never open that file.
pub fn database_key(source: &KeySource, may_create: bool) -> Result<[u8; 32]> {
    match source {
        KeySource::Hex(hex) => decode(hex),
        KeySource::Keychain { profile } => {
            let keychain = OsKeychain::new(profile)?;
            #[cfg(target_os = "linux")]
            let credential = systemd_creds::Credential::for_profile(profile)?;
            #[cfg(target_os = "linux")]
            let fallback = Some(&credential as &dyn Store);
            #[cfg(not(target_os = "linux"))]
            let fallback = None;
            key_from(&keychain, fallback, may_create)
        }
    }
}

/// Why a store gave no key.
enum Fault {
    /// The store isn't there at all (no Secret Service on the bus): the fallback may stand in.
    Unreachable(anyhow::Error),
    /// Anything else (locked, refused, broken): an error, never a reason to make a key elsewhere.
    Failed(anyhow::Error),
}

/// Somewhere a key is kept: the OS keychain, or the Linux fallback.
trait Store {
    /// The key it holds, or `None` when it holds none.
    fn get(&self) -> Result<Option<String>, Fault>;
    /// Keep a new key. Called only after `get` found none.
    fn set(&self, hex: &str) -> Result<()>;
    /// What to call it in a message.
    fn name(&self) -> &'static str;
}

/// The rules, apart from where the keys live (tested below with stand-ins).
fn key_from(keychain: &dyn Store, fallback: Option<&dyn Store>, may_create: bool) -> Result<[u8; 32]> {
    // A key in the fallback was made because there was no keychain, and that key has opened this
    // profile's database since, so it comes first even once a keychain appears.
    if let Some(fallback) = fallback {
        match fallback.get() {
            Ok(Some(hex)) => return decode(&hex),
            Ok(None) => {}
            Err(Fault::Unreachable(e) | Fault::Failed(e)) => {
                return Err(e.context(format!("reading the database key from the {}", fallback.name())))
            }
        }
    }
    match keychain.get() {
        Ok(Some(hex)) => decode(&hex),
        Ok(None) if !may_create => {
            Err(anyhow!("the database already exists, but its key is not in the {}", keychain.name()))
        }
        Ok(None) => create(keychain),
        Err(Fault::Unreachable(e)) => match fallback {
            Some(fallback) if may_create => create(fallback).with_context(|| {
                format!(
                    "there is no {} ({e:#}), so the key went to the {}, which failed",
                    keychain.name(),
                    fallback.name()
                )
            }),
            Some(fallback) => Err(e.context(format!(
                "the database already exists, its key is not in the {}, and the {} can't be reached",
                fallback.name(),
                keychain.name()
            ))),
            None => Err(e.context(format!("reading the database key from the {}", keychain.name()))),
        },
        Err(Fault::Failed(e)) => Err(e.context(format!("reading the database key from the {}", keychain.name()))),
    }
}

/// A new random key, kept in `store` and read back.
fn create(store: &dyn Store) -> Result<[u8; 32]> {
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    store.set(&hex::encode(key)).with_context(|| format!("saving the database key in the {}", store.name()))?;
    // Read it back: a store that accepts a write and drops it would lock the data out on the next launch.
    let stored = match store.get() {
        Ok(Some(hex)) => decode(&hex)?,
        Ok(None) => return Err(anyhow!("the {} lost the database key it was given", store.name())),
        Err(Fault::Unreachable(e) | Fault::Failed(e)) => return Err(e.context("reading back the database key")),
    };
    if stored != key {
        return Err(anyhow!("the {} returned a different key than it was given", store.name()));
    }
    Ok(key)
}

/// The OS keychain, through the `keyring` crate.
struct OsKeychain(keyring::Entry);

impl OsKeychain {
    fn new(profile: &str) -> Result<Self> {
        Ok(Self(keyring::Entry::new(SERVICE, &format!("database-key:{profile}")).context("opening the OS keychain")?))
    }
}

impl Store for OsKeychain {
    fn get(&self) -> Result<Option<String>, Fault> {
        match self.0.get_password() {
            Ok(hex) => Ok(Some(hex)),
            Err(keyring::Error::NoEntry) => Ok(None),
            // The Secret Service is absent (no session bus, or nothing on it owns the name). A locked
            // keyring or a refused prompt is NoStorageAccess, and stays an error.
            Err(e @ keyring::Error::PlatformFailure(_)) if cfg!(target_os = "linux") => {
                Err(Fault::Unreachable(anyhow!(e)))
            }
            Err(e) => Err(Fault::Failed(anyhow!(e))),
        }
    }

    fn set(&self, hex: &str) -> Result<()> {
        Ok(self.0.set_password(hex)?)
    }

    fn name(&self) -> &'static str {
        "OS keychain"
    }
}

fn decode(hex: &str) -> Result<[u8; 32]> {
    let bytes = hex::decode(hex.trim()).context("the database key is not hex")?;
    bytes.try_into().map_err(|_| anyhow!("the database key must be 32 bytes"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// A store that answers as told and remembers what it was given.
    struct Fake {
        held: RefCell<Option<String>>,
        reach: Reach,
        drops_writes: bool,
    }

    #[derive(Clone, Copy)]
    enum Reach {
        Up,
        Unreachable,
        Failing,
    }

    impl Fake {
        fn new(held: Option<[u8; 32]>, reach: Reach) -> Self {
            Fake { held: RefCell::new(held.map(hex::encode)), reach, drops_writes: false }
        }
        fn held(&self) -> Option<[u8; 32]> {
            self.held.borrow().as_deref().map(|h| decode(h).unwrap())
        }
    }

    impl Store for Fake {
        fn get(&self) -> Result<Option<String>, Fault> {
            match self.reach {
                Reach::Up => Ok(self.held.borrow().clone()),
                Reach::Unreachable => Err(Fault::Unreachable(anyhow!("not on the bus"))),
                Reach::Failing => Err(Fault::Failed(anyhow!("locked"))),
            }
        }
        fn set(&self, hex: &str) -> Result<()> {
            assert!(self.held.borrow().is_none(), "a store is never written over");
            if !self.drops_writes {
                *self.held.borrow_mut() = Some(hex.to_owned());
            }
            Ok(())
        }
        fn name(&self) -> &'static str {
            "fake"
        }
    }

    const A: [u8; 32] = [1; 32];
    const B: [u8; 32] = [2; 32];

    fn run(keychain: &Fake, fallback: &Fake, may_create: bool) -> Result<[u8; 32]> {
        key_from(keychain, Some(fallback), may_create)
    }

    #[test]
    fn the_keychain_key_is_used() {
        let (k, f) = (Fake::new(Some(A), Reach::Up), Fake::new(None, Reach::Up));
        assert_eq!(run(&k, &f, false).unwrap(), A);
        assert_eq!(f.held(), None);
    }

    #[test]
    fn a_first_launch_keeps_its_key_in_the_keychain_when_there_is_one() {
        let (k, f) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up));
        let key = run(&k, &f, true).unwrap();
        assert_eq!(k.held(), Some(key));
        assert_eq!(f.held(), None);
    }

    #[test]
    fn a_database_with_data_and_no_key_is_an_error() {
        let (k, f) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Up));
        assert!(run(&k, &f, false).is_err());
        assert_eq!((k.held(), f.held()), (None, None));
    }

    #[test]
    fn with_no_secret_service_a_first_launch_keeps_its_key_in_the_fallback() {
        let (k, f) = (Fake::new(None, Reach::Unreachable), Fake::new(None, Reach::Up));
        let key = run(&k, &f, true).unwrap();
        assert_eq!(f.held(), Some(key));
        // And the next launch, the database now holding data, reads the same key.
        assert_eq!(run(&k, &f, false).unwrap(), key);
    }

    #[test]
    fn with_no_secret_service_a_database_with_data_never_gets_a_new_key() {
        let (k, f) = (Fake::new(None, Reach::Unreachable), Fake::new(None, Reach::Up));
        let e = run(&k, &f, false).unwrap_err();
        assert!(format!("{e:#}").contains("can't be reached"), "{e:#}");
        assert_eq!(f.held(), None);
    }

    #[test]
    fn a_locked_keychain_is_an_error_not_a_reason_to_use_the_fallback() {
        let (k, f) = (Fake::new(Some(A), Reach::Failing), Fake::new(None, Reach::Up));
        assert!(run(&k, &f, true).is_err());
        assert_eq!(f.held(), None);
    }

    #[test]
    fn the_fallback_key_comes_first_once_a_keychain_appears() {
        // Made while there was no Secret Service; one has since started, holding another key.
        let (k, f) = (Fake::new(Some(B), Reach::Up), Fake::new(Some(A), Reach::Up));
        assert_eq!(run(&k, &f, false).unwrap(), A);
        assert_eq!(k.held(), Some(B));
    }

    #[test]
    fn a_fallback_that_cannot_decrypt_is_an_error_and_nothing_is_made() {
        let (k, f) = (Fake::new(None, Reach::Up), Fake::new(None, Reach::Failing));
        assert!(run(&k, &f, true).is_err());
        assert_eq!(k.held(), None);
    }

    #[test]
    fn a_store_that_drops_the_key_is_caught_on_the_first_launch() {
        let mut k = Fake::new(None, Reach::Up);
        k.drops_writes = true;
        let f = Fake::new(None, Reach::Up);
        let e = run(&k, &f, true).unwrap_err();
        assert!(format!("{e:#}").contains("lost the database key"), "{e:#}");
    }

    #[test]
    fn with_no_fallback_an_unreachable_keychain_is_an_error() {
        let k = Fake::new(None, Reach::Unreachable);
        assert!(key_from(&k, None, true).is_err());
    }
}
