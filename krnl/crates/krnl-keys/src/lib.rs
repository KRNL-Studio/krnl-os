//! The keys a device holds. For now, the key that opens the local database. It is 32 random bytes
//! made on first launch and kept only in the OS keychain: the macOS Keychain, the Windows Credential
//! Manager, or the Secret Service (GNOME Keyring, KWallet) on Linux. It never touches the disk in the
//! clear, and nothing in KRNL OS's servers ever sees it.
//!
//! Later (the KOB-18 design) the keychain also holds the device key that unwraps the user key, and
//! the database key is derived under it, so a new device is enrolled once rather than per database.

use anyhow::{anyhow, Context, Result};
use rand::RngCore;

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
            let entry =
                keyring::Entry::new(SERVICE, &format!("database-key:{profile}")).context("opening the OS keychain")?;
            match entry.get_password() {
                Ok(hex) => decode(&hex),
                Err(keyring::Error::NoEntry) if !may_create => {
                    Err(anyhow!("the database already exists, but its key is not in the OS keychain"))
                }
                Err(keyring::Error::NoEntry) => {
                    let mut key = [0u8; 32];
                    rand::rngs::OsRng.fill_bytes(&mut key);
                    entry.set_password(&hex::encode(key)).context("saving the database key in the OS keychain")?;
                    // Read it back: a keychain that accepts a write and drops it would lock the data out on the next launch.
                    let stored = decode(&entry.get_password().context("reading back the database key")?)?;
                    if stored != key {
                        return Err(anyhow!("the OS keychain returned a different key than it was given"));
                    }
                    Ok(key)
                }
                Err(e) => Err(anyhow!(e).context("reading the database key from the OS keychain")),
            }
        }
    }
}

fn decode(hex: &str) -> Result<[u8; 32]> {
    let bytes = hex::decode(hex.trim()).context("the database key is not hex")?;
    bytes.try_into().map_err(|_| anyhow!("the database key must be 32 bytes"))
}
