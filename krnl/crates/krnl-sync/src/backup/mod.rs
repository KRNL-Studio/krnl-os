//! Device-side hosted backup for a single-owner signed workspace.

pub mod attachments;
pub mod client;
pub mod export;
pub mod format;
pub mod kit;
pub mod restore;

use anyhow::{ensure, Context, Result};
use krnl_identity::backup::{Change, ControlReceipt, OptIn};
use krnl_identity::log::Signs;
use krnl_identity::{Control, ControlRecord, DeviceId, Hash32, SignPub, SignedEntry, State};
use serde::{Deserialize, Serialize};

/// Retain this in the encrypted sync store before making a hosted mutation. A lost reply can
/// then be attached to the same native successor, even after a restart.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Proposal {
    pub(crate) entries: Vec<SignedEntry>,
    pub request_id: [u8; 16],
}

impl Proposal {
    pub fn prepare(state: &State, change: Control, key: &impl Signs, now_ms: u64) -> Result<Self> {
        Self::prepare_inner(state, change, key, None, now_ms)
    }

    pub(crate) fn prepare_activation(
        state: &State,
        change: Control,
        key: &impl Signs,
        authority: &krnl_identity::DeviceKeys,
        now_ms: u64,
    ) -> Result<Self> {
        ensure!(
            state.controls.authority.is_some_and(|pin| pin.device == authority.id()),
            "backup upgrade requires the pinned authority"
        );
        Self::prepare_inner(state, change, key, Some(authority), now_ms)
    }

    fn prepare_inner(
        state: &State,
        change: Control,
        key: &impl Signs,
        upgrade: Option<&krnl_identity::DeviceKeys>,
        now_ms: u64,
    ) -> Result<Self> {
        ensure!(state.waiting.is_empty() && state.shared_controls().is_some(), "signed backup frontier is incomplete");
        let predecessor = state.controls.head.context("backup requires a native control head")?;
        let mut following = state.follow_all(key, now_ms);
        if let Some(authority) = upgrade {
            let marker = SignedEntry::sign_backup_upgrade(state.workspace, following.parents, now_ms, authority);
            following.parents = vec![marker.hash()];
            following.merges.push(marker);
        }
        let successor = SignedEntry::sign_witnessed_control(
            state.workspace,
            following.parents,
            now_ms,
            &ControlRecord { predecessor, change },
            key,
        )?;
        following.merges.push(successor);
        let request_id = krnl_identity::crypto::random32()[..16].try_into()?;
        Ok(Self { entries: following.merges, request_id })
    }

    pub fn successor(&self) -> Hash32 {
        self.entries.last().expect("backup proposal always has a successor").hash()
    }

    pub fn transition(&self) -> Result<ControlRecord> {
        self.entries.last().context("missing backup successor")?.open()?.control.context("missing backup control")
    }

    pub fn preview(&self, state: &State, history: &[SignedEntry]) -> Result<krnl_identity::log::BackupIntent> {
        krnl_identity::log::preview_backup(state, history, &self.entries)
    }

    /// Validate native signatures, ancestry and a matching witnessed transition before persistence.
    pub fn verified_entries(
        &self,
        current: &State,
        history: &[SignedEntry],
        trusted_receipt_key: SignPub,
        receipt: &ControlReceipt,
    ) -> Result<Vec<SignedEntry>> {
        let transition = self.transition()?;
        let key = match &transition.change {
            Control::Backup(change) if matches!(change.as_ref(), Change::Activate(_)) => {
                let Change::Activate(OptIn { receipt_key, .. }) = change.as_ref() else { unreachable!() };
                ensure!(*receipt_key == trusted_receipt_key, "backup activation receipt key is not trusted");
                trusted_receipt_key
            }
            _ => current.controls.backup.as_ref().context("backup is not enabled")?.receipt_key,
        };
        ensure!(
            receipt.request_id == self.request_id && receipt.successor == self.successor(),
            "backup receipt is for a different request"
        );
        ensure!(
            current.controls.head == Some(transition.predecessor) || current.controls.head == Some(receipt.successor),
            "stale backup receipt predecessor"
        );
        let mut additions = self.entries.clone();
        additions.push(SignedEntry::from_backup_receipt(key, receipt.clone())?);
        let combined = history.iter().chain(&additions).cloned().collect::<Vec<_>>();
        let next = krnl_identity::replay(&current.workspace, &combined)?;
        ensure!(
            next.controls.backup.as_ref().is_some_and(|w| w.receipt == *receipt)
                && next.controls.head == Some(receipt.successor)
                && next.shared_controls().is_some(),
            "backup successor refused: {}",
            next.refused.iter().find(|(h, _)| *h == receipt.successor).map_or("unresolved control", |(_, why)| why),
        );
        Ok(additions)
    }
}

/// Compare a fresh authenticated status response with the exact local pin before a singleton
/// start. A cached receipt is insufficient. A recovered profile also needs outcome
/// reconciliation before granting any new execution, including work absent from a checkpoint.
pub fn require_current_authority(
    state: &State,
    local: DeviceId,
    status_receipt: Option<&ControlReceipt>,
    recovery_reconciled: bool,
) -> Result<()> {
    let Some(witness) = &state.controls.backup else { return Ok(()) };
    ensure!(
        state.shared_controls().and_then(|controls| controls.authority).is_some_and(|pin| pin.device == local)
            && state.live_device(&local).is_some(),
        "backup authority was superseded"
    );
    if witness.enabled() {
        let status = status_receipt.context("backup authority eligibility is unavailable")?;
        status.verify(witness.receipt_key)?;
        ensure!(status == &witness.receipt, "backup authority status is stale or superseded");
    }
    ensure!(!witness.recovered || recovery_reconciled, "backup recovery has indeterminate singleton work");
    Ok(())
}
