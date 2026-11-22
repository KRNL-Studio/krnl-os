//! Adopt recovery evidence in the native ledger while the restored app is closed.

pub(super) mod review;

use std::collections::BTreeMap;

use anyhow::{ensure, Result};
use rusqlite::OptionalExtension;

use crate::schema::Migration;
use crate::sync_seed::BackupFence;
use crate::{Read, Write};

use super::{AuthorityPin, AuthorityTransfer, Refusal};

pub(in crate::sync_authority_store) const RECOVERY: Migration = Migration {
    name: "sync/006-recovered-authority-v2",
    sql: "create table sync_authority_recovery_v2 (
        workspace blob not null check (length(workspace) = 32),
        epoch integer not null check (epoch > 1),
        device blob not null check (length(device) = 32),
        fences blob not null,
        reconciled integer not null default 0 check (reconciled in (0, 1)),
        primary key (workspace, epoch)
    ) without rowid;",
};

impl Read<'_> {
    pub fn backup_authority_reconciled(&self, pin: AuthorityPin) -> Result<bool> {
        if !self.has_v2_migration(&RECOVERY)? {
            return Ok(false);
        }
        Ok(self
            .conn()
            .query_row(
                "select reconciled from sync_authority_recovery_v2
             where workspace = ?1 and epoch = ?2 and device = ?3",
                (pin.workspace, pin.epoch, pin.device),
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(false))
    }
}

impl Write<'_> {
    pub fn drain_or_confirm_authority_retirement(&self, pin: AuthorityPin) -> Result<()> {
        if self.current_authority_epoch(pin)?.state != "retired" {
            self.drain_authority(pin)?;
        }
        Ok(())
    }

    pub fn adopt_backup_authority(&self, pin: AuthorityPin, fences: &[BackupFence]) -> Result<()> {
        ensure!(
            pin.epoch > 1
                && fences.iter().all(|f| {
                    (1..=1024).contains(&f.resource.len())
                        && f.reservation.fence.generation > 0
                        && (1..pin.epoch).contains(&f.reservation.fence.epoch)
                })
                && fences.windows(2).all(|pair| pair[0].resource < pair[1].resource),
            "invalid restored authority fences"
        );
        self.sync_atomic(|| {
            self.install_v2_migration(&RECOVERY)?;
            let evidence = serde_json::to_vec(fences)?;
            self.conn().execute(
                "insert or ignore into sync_authority_recovery_v2 (workspace, epoch, device, fences) values (?1, ?2, ?3, ?4)",
                (pin.workspace, pin.epoch, pin.device, &evidence),
            )?;
            let saved: ([u8; 32], Vec<u8>) = self.conn().query_row(
                "select device, fences from sync_authority_recovery_v2 where workspace = ?1 and epoch = ?2",
                (pin.workspace, pin.epoch),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            ensure!(saved == (pin.device, evidence), "restored authority evidence changed");
            Ok(())
        })
    }

    /// The caller authenticates the complete, retired ledger against the immediate predecessor's
    /// signed key. Its durable retirement covers work begun after the checkpoint as well.
    pub fn reconcile_backup_authority(
        &self,
        predecessor: AuthorityPin,
        pin: AuthorityPin,
        transfer: &AuthorityTransfer,
    ) -> Result<()> {
        self.sync_atomic(|| {
            ensure!(self.has_v2_migration(&RECOVERY)?, Refusal::Unavailable);
            let evidence: Vec<u8> = self
                .conn()
                .query_row(
                    "select fences from sync_authority_recovery_v2 where workspace = ?1 and epoch = ?2 and device = ?3",
                    (pin.workspace, pin.epoch, pin.device),
                    |row| row.get(0),
                )
                .optional()?
                .ok_or(Refusal::Unavailable)?;
            let observed: Vec<BackupFence> = serde_json::from_slice(&evidence)?;
            let resources: BTreeMap<_, _> =
                transfer.resources.iter().map(|entry| (entry.resource.as_slice(), entry)).collect();
            for item in observed {
                let fence = item.reservation.fence;
                ensure!(
                    resources.get(item.resource.as_slice()).is_some_and(|entry| entry.generation > fence.generation
                        || (entry.generation == fence.generation
                            && entry.epoch == fence.epoch
                            && entry.claimant == fence.claimant)),
                    "retired ledger does not resolve an observed backup fence"
                );
            }
            self.accept_authority_transfer(predecessor, pin, pin.device, transfer)?;
            self.conn().execute(
                "update sync_authority_recovery_v2 set reconciled = 1
                 where workspace = ?1 and epoch = ?2 and device = ?3",
                (pin.workspace, pin.epoch, pin.device),
            )?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync_authority_store::{Action, Command};
    use crate::{temp_db, Store};
    use serde_json::Value;

    #[test]
    fn backup_fences_need_outcomes_from_the_whole_retired_ledger() -> Result<()> {
        let old = Store::open(&temp_db("backup-fences-source"), &rand::random())?;
        let restored = Store::open(&temp_db("backup-fences-restored"), &rand::random())?;
        let from = AuthorityPin { workspace: [1; 32], device: [2; 32], epoch: 1 };
        let to = AuthorityPin { device: [3; 32], epoch: 2, ..from };
        let command = |id, action| Command {
            request: [id; 16],
            intent: [id; 32],
            resource: b"run:once",
            claimant: [4; 32],
            action,
        };
        old.write(|tx| tx.activate_authority(from, from.device))?;
        let reserved = old.write(|tx| {
            let receipt =
                tx.execute_authority(from, &command(1, Action::Reserve { expected_generation: 0 }), |_, _| {
                    Ok(Value::Null)
                })?;
            Ok(receipt.reply.reservation.unwrap().fence)
        })?;
        let checkpoint = old.read(|read| read.backup_authority_fences(from.workspace))?;
        old.write(|tx| {
            tx.execute_authority(from, &command(2, Action::Start(reserved)), |_, _| Ok(Value::Null))?;
            tx.drain_authority(from)
        })?;
        restored.write(|tx| tx.adopt_backup_authority(to, &checkpoint))?;
        assert!(!restored.read(|read| read.backup_authority_reconciled(to))?);
        assert!(old.write(|tx| tx.retire_authority(from, to)).is_err());
        assert!(restored
            .write(|tx| tx.execute_authority(to, &command(3, Action::Control), |_, _| {
                panic!("recovered authority opened before reconciliation")
            }))
            .is_err());
        let proof = old.write(|tx| {
            tx.execute_authority(from, &command(4, Action::FinishConfirmed(reserved)), |_, _| Ok(Value::Null))?;
            tx.retire_authority(from, to)?;
            tx.authority_transfer(from, to)
        })?;
        restored.write(|tx| tx.reconcile_backup_authority(from, to, &proof))?;
        assert!(restored.read(|read| read.backup_authority_reconciled(to))?);
        let next = restored.write(|tx| {
            tx.execute_authority(to, &command(5, Action::Reserve { expected_generation: 1 }), |_, _| Ok(Value::Null))
        })?;
        assert_eq!(next.reply.reservation.unwrap().fence.generation, 2);
        Ok(())
    }
}
