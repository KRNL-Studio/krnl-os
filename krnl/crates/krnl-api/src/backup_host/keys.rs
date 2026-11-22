//! Keep unattended backup keys in the OS keychain and reconstruct the kit only on request.

use anyhow::{ensure, Context, Result};
use krnl_identity::{RecoveryWords, UserKeys};
use krnl_keys::BackupEntry;
use krnl_sync::backup::kit::{LocalBackupKeys, RecoveryKit};

use super::{BackupHost, HostedTransport};
use crate::sync_host::SyncHost;

pub fn load(entry: &BackupEntry) -> Result<Option<LocalBackupKeys>> {
    LocalBackupKeys::read(|record| entry.read(record))
}

fn verify_owner(host: &SyncHost, words: &RecoveryWords) -> Result<krnl_identity::State> {
    let state = host.enrollment().backup_state()?.context("backup workspace is unavailable")?;
    let owner = UserKeys::from_words(words).id();
    ensure!(
        state.shared_controls().and_then(|controls| controls.authority).is_some_and(|pin| {
            pin.device == host.profile().device.id()
                && state.shared_principal(&pin.device).is_some_and(|(user, _)| user == owner)
                && state.member(&owner).is_some_and(|m| m.role == krnl_identity::Role::Owner)
        }),
        "backup words do not match the current workspace owner"
    );
    Ok(state)
}

pub async fn enable(host: &SyncHost, entry: &BackupEntry, words: RecoveryWords) -> Result<RecoveryKit> {
    let state = verify_owner(host, &words)?;
    let enrollment = host.enrollment();
    if state.controls.backup.as_ref().is_some_and(|w| w.enabled()) {
        return show_kit(host, entry, words);
    }
    let keys = if enrollment.pending_backup_control()?.is_some() {
        load(entry)?.context("the staged backup keys are missing from the keychain")?
    } else {
        let keys = LocalBackupKeys::generate(&words, state.workspace);
        keys.save(|record| entry.save(record))?;
        keys
    };
    let client = BackupHost::<HostedTransport>::hosted(host, keys.locator(), state.workspace)?;
    client.activate(&words, vec![]).await?;
    show_kit(host, entry, words)
}

pub fn show_kit(host: &SyncHost, entry: &BackupEntry, words: RecoveryWords) -> Result<RecoveryKit> {
    let state = verify_owner(host, &words)?;
    let witness = state.controls.backup.as_ref().filter(|w| w.enabled()).context("backup is off")?;
    ensure!(host.enrollment().backup_kit_pending(witness.activation)?, "the recovery kit was already acknowledged");
    let keys = load(entry)?.context("the backup keys are missing from the keychain")?;
    ensure!(keys.backup_id().0 == witness.receipt.backup_id.0, "the keychain contains keys for a different backup");
    Ok(RecoveryKit {
        locator: keys.locator(),
        workspace: state.workspace,
        pin: witness.receipt_key,
        activation: witness.activation,
        words,
    })
}

pub async fn disable(host: &SyncHost, entry: &BackupEntry, words: &RecoveryWords) -> Result<()> {
    let state = verify_owner(host, words)?;
    let keys = load(entry)?;
    if let Some(keys) = keys {
        let client = BackupHost::<HostedTransport>::hosted(host, keys.locator(), state.workspace)?;
        client.disable(words).await?;
        entry.clear()?;
    } else {
        ensure!(
            state.controls.backup.as_ref().is_none_or(|w| !w.enabled()),
            "backup keys are missing from the keychain"
        );
    }
    Ok(())
}
