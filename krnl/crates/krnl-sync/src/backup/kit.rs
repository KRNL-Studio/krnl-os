//! The owner's offline backup kit. Formatting creates a secret copy for the local UI only.

use anyhow::{ensure, Context, Result};
use krnl_identity::{Hash32, RecoveryWords, SignPub, WorkspaceId};
use zeroize::Zeroizing;

use super::client::Locator;
use super::format::{parse_hex, BackupKeys, Hex};

const HEADING: &str = "KRNL OS backup kit v1";

pub struct RecoveryKit {
    pub locator: Locator,
    pub workspace: WorkspaceId,
    pub pin: SignPub,
    pub activation: Hash32,
    pub words: RecoveryWords,
}

impl RecoveryKit {
    pub fn parse(text: &str) -> Result<Self> {
        let mut lines = text.trim().lines().map(str::trim);
        ensure!(lines.next() == Some(HEADING), "invalid backup kit version");
        let locator = Locator::from_kit(lines.next().context("backup kit locator is missing")?)?;
        let workspace = WorkspaceId(Hash32(parse_hex(lines.next().context("backup kit workspace is missing")?)?));
        let pin = SignPub(parse_hex(lines.next().context("backup kit receipt key is missing")?)?);
        let activation = Hash32(parse_hex(lines.next().context("backup kit activation is missing")?)?);
        let words = RecoveryWords::parse(lines.next().context("backup kit recovery words are missing")?)?;
        ensure!(lines.next().is_none(), "unexpected extra data in the backup kit");
        Ok(Self { locator, workspace, pin, activation, words })
    }

    pub fn encode(&self) -> Zeroizing<String> {
        Zeroizing::new(format!(
            "{HEADING}\n{}\n{}\n{}\n{}\n{}",
            self.locator.kit_value().as_str(),
            hex::encode(self.workspace.0 .0),
            hex::encode(self.pin.0),
            hex::encode(self.activation.0),
            self.words.phrase().as_str(),
        ))
    }
}

/// Material for unattended checkpoints, separate from the device and database roots.
/// The profile's keychain record contains the locator and both encryption keys together.
pub struct LocalBackupKeys {
    locator: Locator,
    keys: BackupKeys,
}

impl LocalBackupKeys {
    pub fn generate(words: &RecoveryWords, workspace: WorkspaceId) -> Self {
        Self { locator: Locator::generate(), keys: BackupKeys::generate(words, workspace) }
    }

    /// Retain the existing recovery locator while rotating the checkpoint encryption master.
    pub fn after_restore(kit: &RecoveryKit) -> Self {
        Self {
            locator: Locator::from_raw(Zeroizing::new(*kit.locator.raw_bytes())),
            keys: BackupKeys::generate(&kit.words, kit.workspace),
        }
    }

    pub fn read(read: impl FnOnce(&mut [u8; 96]) -> Result<bool>) -> Result<Option<Self>> {
        let mut record = Zeroizing::new([0; 96]);
        if !read(&mut record)? {
            return Ok(None);
        }
        let locator = Locator::from_raw(Zeroizing::new(record[..32].try_into()?));
        let master = Zeroizing::new(record[32..64].try_into()?);
        let wrapping = Zeroizing::new(record[64..].try_into()?);
        Ok(Some(Self { locator, keys: BackupKeys::from_keychain(master, wrapping) }))
    }

    pub fn save(&self, save: impl FnOnce(&[u8; 96]) -> Result<()>) -> Result<()> {
        let mut record = Zeroizing::new([0; 96]);
        let (master, wrapping) = self.keys.keychain_material();
        record[..32].copy_from_slice(self.locator.raw_bytes());
        record[32..64].copy_from_slice(master);
        record[64..].copy_from_slice(wrapping);
        save(&record)
    }

    pub fn locator(&self) -> Locator {
        Locator::from_raw(Zeroizing::new(*self.locator.raw_bytes()))
    }

    pub fn backup_id(&self) -> Hex<32> {
        self.locator.backup_id()
    }

    pub fn keys(&self) -> &BackupKeys {
        &self.keys
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_identity::crypto::{random32, SignSecret};
    use krnl_identity::UserKeys;

    #[test]
    fn backup_kit_round_trip_and_keychain_record_bind_the_same_locator() -> Result<()> {
        let (owner, words) = UserKeys::create();
        let workspace = WorkspaceId(Hash32(*random32()));
        let activation = Hash32(*random32());
        let keys = LocalBackupKeys::generate(&words, workspace);
        let pin = SignSecret::from_seed(&random32()).public();
        let kit = RecoveryKit { locator: keys.locator(), workspace, pin, activation, words };
        let parsed = RecoveryKit::parse(&kit.encode())?;
        assert_eq!(parsed.workspace, workspace);
        assert_eq!(parsed.pin, pin);
        assert_eq!(parsed.activation, activation);
        assert_eq!(UserKeys::from_words(&parsed.words).id(), owner.id());

        let mut record = Zeroizing::new([0; 96]);
        keys.save(|bytes| {
            record.copy_from_slice(bytes);
            Ok(())
        })?;
        let restored = LocalBackupKeys::read(|bytes| {
            bytes.copy_from_slice(record.as_slice());
            Ok(true)
        })?
        .context("keychain record missing")?;
        assert_eq!(restored.backup_id(), parsed.locator.backup_id());
        assert!(restored.keys().keychain_material() == keys.keys().keychain_material());
        assert!(RecoveryKit::parse("KRNL OS backup kit v1").is_err());
        let mut invalid = kit.encode();
        invalid.push_str("\nextra");
        assert!(RecoveryKit::parse(&invalid).is_err());
        Ok(())
    }
}
