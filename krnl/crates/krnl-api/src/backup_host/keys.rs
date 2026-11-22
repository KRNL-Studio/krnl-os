//! Keep unattended backup keys in the OS keychain and reconstruct the kit only on request.

use anyhow::{ensure, Context, Result};
use krnl_identity::{DeviceId, Hash32, RecoveryWords, Sig, UserKeys};
use krnl_keys::BackupEntry;
use krnl_sync::backup::kit::{LocalBackupKeys, RecoveryKit};

use super::acknowledgements::{self, ApprovalDraft};
use super::{receipt_pin, BackupHost, HostedTransport};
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

pub(crate) enum EnableOutcome {
    Kit(RecoveryKit),
    Approvals(ApprovalDraft),
}

pub(crate) async fn enable(
    host: &SyncHost,
    entry: &BackupEntry,
    words: RecoveryWords,
    approvals: Vec<(DeviceId, Sig)>,
) -> Result<EnableOutcome> {
    let state = verify_owner(host, &words)?;
    let enrollment = host.enrollment();
    if state.controls.backup.as_ref().is_some_and(|w| w.enabled()) {
        return show_kit(host, entry, words).map(EnableOutcome::Kit);
    }
    ensure!(state.members.values().filter(|member| !member.removed).count() == 1, "backup requires one owner");
    let pin = receipt_pin()?;
    let pending = enrollment.pending_backup_control()?.is_some();
    let saved = load(entry)?;
    let keys = if pending {
        saved.context("the staged backup keys are missing from the keychain")?
    } else if let Some(keys) = saved.filter(|keys| {
        let old = state.controls.backup.as_ref();
        old.is_none_or(|witness| witness.receipt.backup_id.0 != keys.backup_id().0)
            && keys.keys().keychain_material().1 == &*words.backup_wrapping_key(state.workspace)
    }) {
        keys
    } else {
        let keys = LocalBackupKeys::generate(&words, state.workspace);
        keys.save(|record| entry.save(record))?;
        keys
    };
    let backup_id = Hash32(keys.backup_id().0);
    if !pending {
        let approved =
            acknowledgements::check_approvals(&state, host.profile().device.id(), backup_id, pin, &approvals)?;
        if approved.len() + 1 < state.sealing_to().count() {
            return acknowledgements::prepare(host, &state, backup_id, pin, &approved).map(EnableOutcome::Approvals);
        }
    }
    let client = BackupHost::new(host, HostedTransport, keys.locator(), state.workspace, pin);
    client.activate(&words, approvals).await?;
    show_kit(host, entry, words).map(EnableOutcome::Kit)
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
