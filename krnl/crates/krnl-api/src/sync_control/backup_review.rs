//! Review only the durable work evidence that was present in the restored checkpoint.

use anyhow::{ensure, Context, Result};
use krnl_identity::Role;
use krnl_store::sync_authority_store::{AuthorityPin, BackupWorkDecision};
use serde::Serialize;

use super::Control;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecoveryReview {
    epoch: u64,
    items: Vec<ReviewItem>,
}

#[derive(Serialize)]
struct ReviewItem {
    index: usize,
    kind: &'static str,
    decision: Option<BackupWorkDecision>,
}

impl Control {
    fn recovery_review_authority(&self) -> Result<AuthorityPin> {
        let host = self.host()?;
        let state = host.enrollment().backup_state()?.context("recovery review has no workspace")?;
        let controls = state.shared_controls().context("recovery review has no verified policy")?;
        let authority = controls.authority.context("recovery review has no authority")?;
        ensure!(
            authority.device == host.profile().device.id()
                && state.live_device(&authority.device).is_some_and(|(_, member)| member.role == Role::Owner)
                && controls.backup.as_ref().is_some_and(|witness| witness.recovered),
            "recovery review requires the restored owner"
        );
        Ok(AuthorityPin { workspace: state.workspace.0 .0, device: authority.device.0 .0, epoch: authority.epoch })
    }

    pub(super) fn recovery_review(&self) -> Result<Option<RecoveryReview>> {
        let pin = self.recovery_review_authority()?;
        self.app.store.read(|read| {
            Ok(read.backup_work_for_review(pin)?.map(|items| RecoveryReview {
                epoch: pin.epoch,
                items: items
                    .into_iter()
                    .map(|item| ReviewItem {
                        index: item.index,
                        kind: effect_kind(&item.fence.resource),
                        decision: item.decision,
                    })
                    .collect(),
            }))
        })
    }

    pub(super) fn record_recovery_review(&self, epoch: u64, index: usize, decision: BackupWorkDecision) -> Result<()> {
        let pin = self.recovery_review_authority()?;
        ensure!(pin.epoch == epoch, "backup authority changed");
        self.app.store.write(|write| write.note_backup_work(pin, index, decision))
    }
}

fn effect_kind(resource: &[u8]) -> &'static str {
    if resource.starts_with(b"run:") || resource.starts_with(b"runner-") {
        "Runner work"
    } else if resource.starts_with(b"release-") || resource.starts_with(b"host-release-") {
        "Release work"
    } else if resource.starts_with(b"work-queue:") || resource.starts_with(b"host-work-queue:") {
        "Work queue"
    } else {
        "Workspace operation"
    }
}
