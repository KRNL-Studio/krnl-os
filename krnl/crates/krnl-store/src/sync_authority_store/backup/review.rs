//! Owner notes about uncertain checkpoint work. These are not authority receipts.

use anyhow::{ensure, Result};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::schema::Migration;
use crate::sync_authority_store::{AuthorityPin, Phase, Refusal};
use crate::sync_seed::BackupFence;
use crate::{Read, Write};

use super::RECOVERY;

pub(in crate::sync_authority_store) const REVIEW: Migration = Migration {
    name: "sync/007-backup-work-review",
    sql: "create table sync_backup_work_review (
        workspace blob not null,
        epoch integer not null,
        item integer not null,
        done integer not null check (done in (0, 1)),
        primary key (workspace, epoch, item)
    ) without rowid;",
};

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackupWorkDecision {
    MarkDone,
    DoNotRetry,
}

pub struct BackupWorkItem {
    pub index: usize,
    pub fence: BackupFence,
    pub decision: Option<BackupWorkDecision>,
}

impl Read<'_> {
    /// None means this epoch does not have an unresolved recovery ledger.
    pub fn backup_work_for_review(&self, pin: AuthorityPin) -> Result<Option<Vec<BackupWorkItem>>> {
        if !self.has_v2_migration(&RECOVERY)? {
            return Ok(None);
        }
        let fences: Option<Vec<u8>> = self
            .conn()
            .query_row(
                "select fences from sync_authority_recovery_v2 where workspace = ?1 and epoch = ?2 and device = ?3
             and reconciled = 0",
                (pin.workspace, pin.epoch, pin.device),
                |row| row.get(0),
            )
            .optional()?;
        let Some(fences) = fences else { return Ok(None) };
        let fences: Vec<BackupFence> = serde_json::from_slice(&fences)?;
        let decisions = if self.has_v2_migration(&REVIEW)? {
            let mut query = self
                .conn()
                .prepare_cached("select item, done from sync_backup_work_review where workspace = ?1 and epoch = ?2")?;
            let rows = query
                .query_map((pin.workspace, pin.epoch), |row| Ok((row.get::<_, usize>(0)?, row.get::<_, bool>(1)?)))?;
            rows.collect::<rusqlite::Result<std::collections::BTreeMap<_, _>>>()?
        } else {
            Default::default()
        };
        Ok(Some(
            fences
                .into_iter()
                .enumerate()
                .filter_map(|(index, fence)| {
                    (fence.reservation.phase != Phase::Finished).then(|| BackupWorkItem {
                        index,
                        fence,
                        decision: decisions.get(&index).map(|done| {
                            if *done {
                                BackupWorkDecision::MarkDone
                            } else {
                                BackupWorkDecision::DoNotRetry
                            }
                        }),
                    })
                })
                .collect(),
        ))
    }
}

impl Write<'_> {
    pub fn note_backup_work(&self, pin: AuthorityPin, index: usize, decision: BackupWorkDecision) -> Result<()> {
        self.sync_atomic(|| {
            let pending = self.backup_work_for_review(pin)?.ok_or(Refusal::Unavailable)?;
            ensure!(pending.iter().any(|item| item.index == index), "backup work item is no longer available");
            self.install_v2_migration(&REVIEW)?;
            self.conn().execute(
                "insert into sync_backup_work_review values (?1, ?2, ?3, ?4)
                 on conflict(workspace, epoch, item) do update set done = excluded.done",
                (pin.workspace, pin.epoch, index, matches!(decision, BackupWorkDecision::MarkDone)),
            )?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync_authority_store::{Fence, Reservation};
    use crate::{temp_db, Store};

    #[test]
    fn backup_review_notes_never_settle_the_authority_ledger() -> Result<()> {
        let path = temp_db("backup-recovery-review");
        let key = rand::random();
        let pin = AuthorityPin { workspace: [1; 32], device: [2; 32], epoch: 2 };
        let reservation =
            Reservation { fence: Fence { epoch: 1, generation: 1, claimant: [3; 32] }, phase: Phase::Started };
        let fences = [BackupFence { resource: b"run:review".to_vec(), reservation }];
        let store = Store::open(&path, &key)?;
        store.write(|write| write.adopt_backup_authority(pin, &fences))?;
        let before = store.read(|read| read.backup_work_for_review(pin))?.unwrap();
        assert_eq!(before.len(), 1);
        assert!(before[0].decision.is_none());
        store.write(|write| write.note_backup_work(pin, 0, BackupWorkDecision::MarkDone))?;
        drop(store);
        let store = Store::open(&path, &key)?;
        let after = store.read(|read| read.backup_work_for_review(pin))?.unwrap();
        assert!(matches!(after[0].decision, Some(BackupWorkDecision::MarkDone)));
        assert!(!store.read(|read| read.backup_authority_reconciled(pin))?);
        Ok(())
    }
}
