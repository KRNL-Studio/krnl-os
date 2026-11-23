//! Device-local hosted backup material, scoped to the locked profile database.

use std::path::Path;

use anyhow::{ensure, Context, Result};
use sha2::{Digest, Sha256};

use crate::{no_session_bus, real_path, SERVICE};

pub struct BackupEntry {
    account: String,
}

impl BackupEntry {
    pub fn new(profile: &str, database: &Path) -> Result<Self> {
        Self::for_canonical_database(profile, &real_path(database)?)
    }

    /// Use a path already resolved by the profile owner. The directory may be gone when
    /// the owner retries credential removal.
    pub fn for_canonical_database(profile: &str, database: &Path) -> Result<Self> {
        ensure!(database.is_absolute() && database.file_name().is_some(), "backup needs a canonical database path");
        let mut scope = Sha256::new();
        scope.update((profile.len() as u64).to_be_bytes());
        scope.update(profile);
        scope.update(database.as_os_str().as_encoded_bytes());
        Ok(Self { account: format!("backup-v1:{}", hex::encode(scope.finalize())) })
    }

    fn entry(&self) -> Result<keyring::Entry> {
        ensure!(
            cfg!(any(target_os = "macos", target_os = "linux", target_os = "windows")) && no_session_bus().is_none(),
            "the OS keychain is unavailable"
        );
        keyring::Entry::new(SERVICE, &self.account).context("opening the backup key in the OS keychain")
    }

    pub fn read(&self, into: &mut [u8; 96]) -> Result<bool> {
        read(&self.entry()?, into)
    }

    pub fn save(&self, bytes: &[u8; 96]) -> Result<()> {
        save(&self.entry()?, bytes)
    }

    pub fn clear(&self) -> Result<()> {
        clear(&self.entry()?)
    }
}

fn read(entry: &keyring::Entry, into: &mut [u8; 96]) -> Result<bool> {
    let mut bytes = match entry.get_secret() {
        Ok(bytes) => bytes,
        Err(keyring::Error::NoEntry) => return Ok(false),
        Err(_) => anyhow::bail!("reading the backup key from the OS keychain failed"),
    };
    let valid = bytes.len() == into.len();
    if valid {
        into.copy_from_slice(&bytes);
    }
    bytes.fill(0);
    std::hint::black_box(&bytes);
    ensure!(valid, "the backup keychain record has the wrong size");
    Ok(true)
}

fn save(entry: &keyring::Entry, bytes: &[u8; 96]) -> Result<()> {
    entry.set_secret(bytes).map_err(|_| anyhow::anyhow!("saving the backup key in the OS keychain failed"))
}

fn clear(entry: &keyring::Entry) -> Result<()> {
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => anyhow::bail!("removing the backup key from the OS keychain failed"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::RngCore;

    #[test]
    fn backup_keychain_load_save_remove_use_the_isolated_credential_seam() -> Result<()> {
        let dir = std::env::temp_dir();
        let database = dir.join("smoke-backup-keychain.db");
        let backup = BackupEntry::new("smoke-backup-keys", &database)?;
        let other = BackupEntry::new("smoke-Backup-keys", &database)?;
        assert_ne!(backup.account, other.account);
        assert_ne!(backup.account, crate::Secret::DeviceRoot.account("smoke-backup-keys"));
        let entry = keyring::Entry::new_with_credential(Box::<keyring::mock::MockCredential>::default());
        let mut bytes = [0; 96];
        rand::thread_rng().fill_bytes(&mut bytes);
        let mut read_back = [0; 96];
        assert!(!read(&entry, &mut read_back)?);
        save(&entry, &bytes)?;
        assert!(read(&entry, &mut read_back)?);
        assert!(read_back == bytes);
        clear(&entry)?;
        clear(&entry)?;
        assert!(!read(&entry, &mut read_back)?);
        Ok(())
    }

    #[test]
    fn backup_keychain_removal_uses_the_same_account_after_the_profile_is_gone() -> Result<()> {
        let dir = std::env::temp_dir()
            .canonicalize()?
            .join(format!("smoke-backup-removal-{:016x}", rand::thread_rng().next_u64()));
        std::fs::create_dir(&dir)?;
        let database = dir.join("krnl.db");
        let profile = "smoke-backup-removal";
        let installed = BackupEntry::new(profile, &database)?;
        let entry = keyring::Entry::new_with_credential(Box::<keyring::mock::MockCredential>::default());
        let mut secret = [0; 96];
        rand::thread_rng().fill_bytes(&mut secret);
        save(&entry, &secret)?;
        std::fs::remove_dir(&dir)?;
        assert!(BackupEntry::new(profile, &database).is_err());
        let retry = BackupEntry::for_canonical_database(profile, &database)?;
        assert_eq!(retry.account, installed.account);
        clear(&entry)?;
        clear(&entry)?;
        assert!(!read(&entry, &mut secret)?);
        Ok(())
    }
}
