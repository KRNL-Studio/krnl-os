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
        let database = real_path(database)?;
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
}
