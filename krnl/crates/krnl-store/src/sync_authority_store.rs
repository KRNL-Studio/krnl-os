//! The native authority's encrypted ledger. Callers supply the verified signed pin and
//! authenticated claimant. This module does no I/O outside the app-store transaction.

use anyhow::{ensure, Result};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};

use crate::schema::Migration;
use crate::{Read, Write};

mod backup;
pub(crate) const BACKUP_RECOVERY: Migration = backup::RECOVERY;
pub(crate) const BACKUP_WORK_REVIEW: Migration = backup::review::REVIEW;
pub use backup::review::{BackupWorkDecision, BackupWorkItem};

pub(crate) const MIGRATION: Migration = Migration {
    name: "sync/004-authority-ledger-v2",
    sql: "create table sync_authority_epochs_v2 (
              workspace blob not null check (length(workspace) = 32),
              epoch integer not null check (epoch > 0),
              device blob not null check (length(device) = 32),
              state text not null check (state in ('active', 'draining', 'retired')),
              successor blob check (length(successor) = 32),
              check ((state = 'retired') = (successor is not null)),
              primary key (workspace, epoch)
          ) without rowid;
          create table sync_authority_resources_v2 (
              workspace blob not null,
              resource blob not null,
              epoch integer not null,
              generation integer not null check (generation > 0),
              claimant blob not null check (length(claimant) = 32),
              phase text not null check (phase in ('reserved', 'started', 'finished')),
              primary key (workspace, resource),
              foreign key (workspace, epoch) references sync_authority_epochs_v2
          ) without rowid;
          create index sync_authority_pending_v2 on sync_authority_resources_v2 (workspace, epoch)
              where phase != 'finished';
          create table sync_authority_requests_v2 (
              workspace blob not null,
              request blob not null check (length(request) = 16),
              epoch integer not null,
              claimant blob not null check (length(claimant) = 32),
              intent blob not null check (length(intent) = 32),
              reply blob not null,
              primary key (workspace, request),
              foreign key (workspace, epoch) references sync_authority_epochs_v2
          ) without rowid;",
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthorityPin {
    /// Genesis hash of the signed membership graph.
    pub workspace: [u8; 32],
    pub device: [u8; 32],
    pub epoch: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fence {
    pub epoch: u64,
    pub generation: u64,
    /// The authenticated runner or integration instance, including its caller namespace.
    pub claimant: [u8; 32],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Reserved,
    Started,
    Finished,
}

impl Phase {
    fn sql(self) -> &'static str {
        match self {
            Self::Reserved => "reserved",
            Self::Started => "started",
            Self::Finished => "finished",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reservation {
    pub fence: Fence,
    pub phase: Phase,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Reserve {
        expected_generation: u64,
    },
    Start(Fence),
    Report(Fence),
    /// Recover the current state for an exact fence without permitting a start.
    Check(Fence),
    CancelUnstarted(Fence),
    /// Authorization must verify proof of termination or a definitive outcome.
    FinishConfirmed(Fence),
    /// A short app-store operation serialized at the authority without external I/O.
    Control,
}

pub struct Command<'a> {
    pub request: [u8; 16],
    pub claimant: [u8; 32],
    pub resource: &'a [u8],
    /// A canonical digest binding the resource, action, caller and caller's exact parameters.
    pub intent: [u8; 32],
    pub action: Action,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthorityReply {
    pub reservation: Option<Reservation>,
    pub result: serde_json::Value,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuthorityReceipt {
    pub reply: AuthorityReply,
    pub replayed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    Unavailable,
    StaleFence,
    Busy,
    RequestConflict,
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Unavailable => "authority unavailable",
            Self::StaleFence => "stale authority fence",
            Self::Busy => "authority resource is held",
            Self::RequestConflict => "authority request ID already used",
        })
    }
}

impl std::error::Error for Refusal {}

impl Read<'_> {
    pub fn authority_reservation(&self, workspace: [u8; 32], resource: &[u8]) -> Result<Option<Reservation>> {
        if !self.has_v2_migration(&MIGRATION)? {
            return Ok(None);
        }
        self.conn()
            .prepare_cached(
                "select epoch, generation, claimant, phase from sync_authority_resources_v2
                 where workspace = ?1 and resource = ?2",
            )?
            .query_row((workspace, resource), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, String>(3)?)))
            .optional()?
            .map(|(epoch, generation, claimant, phase)| {
                let phase = match phase.as_str() {
                    "reserved" => Phase::Reserved,
                    "started" => Phase::Started,
                    "finished" => Phase::Finished,
                    _ => anyhow::bail!("invalid authority phase"),
                };
                Ok(Reservation { fence: Fence { epoch, generation, claimant }, phase })
            })
            .transpose()
    }
}

struct Epoch {
    number: u64,
    device: [u8; 32],
    state: String,
    successor: Option<[u8; 32]>,
}

/// Full ledger snapshot of a durably retired authority. Before installation the host
/// authenticates these exact bytes from the predecessor named by the signed control log.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthorityTransfer {
    format: u16,
    from: AuthorityPin,
    to: AuthorityPin,
    epochs: Vec<RetiredEpoch>,
    resources: Vec<FinishedResource>,
    receipts: Vec<SavedReceipt>,
}

impl AuthorityTransfer {
    pub fn predecessor(&self) -> AuthorityPin {
        self.from
    }

    pub fn successor(&self) -> AuthorityPin {
        self.to
    }
}

#[derive(Serialize, Deserialize)]
struct RetiredEpoch {
    epoch: u64,
    device: [u8; 32],
    successor: [u8; 32],
}

#[derive(Serialize, Deserialize)]
struct FinishedResource {
    resource: Vec<u8>,
    epoch: u64,
    generation: u64,
    claimant: [u8; 32],
}

#[derive(Serialize, Deserialize)]
struct SavedReceipt {
    request: [u8; 16],
    epoch: u64,
    claimant: [u8; 32],
    intent: [u8; 32],
    reply: Vec<u8>,
}

impl Read<'_> {
    /// The digest commits the command's resource, so a match authenticates the exact
    /// original scope even if the target row was deleted by the command.
    pub fn authority_receipt(&self, workspace: [u8; 32], command: &Command<'_>) -> Result<Option<AuthorityReceipt>> {
        if !self.has_v2_migration(&MIGRATION)? {
            return Ok(None);
        }
        self.conn()
            .prepare_cached(
                "select claimant, intent, reply from sync_authority_requests_v2
                 where workspace = ?1 and request = ?2",
            )?
            .query_row((workspace, command.request), |r| {
                Ok((r.get::<_, [u8; 32]>(0)?, r.get::<_, [u8; 32]>(1)?, r.get::<_, Vec<u8>>(2)?))
            })
            .optional()?
            .map(|(claimant, intent, reply)| {
                ensure!((claimant, intent) == (command.claimant, command.intent), Refusal::RequestConflict);
                Ok(AuthorityReceipt { reply: serde_json::from_slice(&reply)?, replayed: true })
            })
            .transpose()
    }
}

impl Write<'_> {
    fn latest_authority_epoch(&self, workspace: [u8; 32]) -> Result<Option<Epoch>> {
        Ok(self
            .conn()
            .prepare_cached(
                "select epoch, device, state, successor from sync_authority_epochs_v2
                 where workspace = ?1 order by epoch desc limit 1",
            )?
            .query_row([workspace], |r| {
                Ok(Epoch { number: r.get(0)?, device: r.get(1)?, state: r.get(2)?, successor: r.get(3)? })
            })
            .optional()?)
    }

    fn current_authority_epoch(&self, pin: AuthorityPin) -> Result<Epoch> {
        ensure!(self.has_v2_migration(&MIGRATION)?, Refusal::Unavailable);
        self.latest_authority_epoch(pin.workspace)?
            .filter(|epoch| epoch.number == pin.epoch && epoch.device == pin.device)
            .ok_or_else(|| Refusal::Unavailable.into())
    }

    /// Install the currently verified signed pin on its own device. Handoff may return to
    /// this device after intervening epochs. A local old epoch must already be retired.
    pub fn activate_authority(&self, pin: AuthorityPin, local_device: [u8; 32]) -> Result<()> {
        ensure!(pin.epoch == 1 && pin.device == local_device, Refusal::Unavailable);
        self.install_authority(pin, None)
    }

    /// Install only after verifying the predecessor's signature over the transfer bytes and
    /// matching both pins to the accepted authority transition. A missing transfer stalls
    /// successor activation, including when the predecessor is unreachable.
    pub fn accept_authority_transfer(
        &self,
        predecessor: AuthorityPin,
        pin: AuthorityPin,
        local_device: [u8; 32],
        transfer: &AuthorityTransfer,
    ) -> Result<()> {
        ensure!(
            transfer.format == krnl_core::sync_types::FORMAT
                && pin.device == local_device
                && transfer.from == predecessor
                && transfer.to == pin
                && predecessor.workspace == pin.workspace
                && predecessor.epoch.checked_add(1) == Some(pin.epoch)
                && pin.epoch <= i64::MAX as u64,
            Refusal::Unavailable
        );
        ensure!(
            transfer.epochs.len() as u64 == predecessor.epoch
                && transfer.epochs.iter().enumerate().all(|(index, epoch)| {
                    epoch.epoch == index as u64 + 1
                        && epoch.successor == transfer.epochs.get(index + 1).map_or(pin.device, |next| next.device)
                })
                && transfer.epochs.last().is_some_and(|epoch| epoch.device == predecessor.device),
            Refusal::Unavailable
        );
        self.install_authority(pin, Some(transfer))
    }

    fn install_authority(&self, pin: AuthorityPin, transfer: Option<&AuthorityTransfer>) -> Result<()> {
        self.sync_atomic(|| {
            self.install_v2_migration(&MIGRATION)?;
            if let Some(epoch) = self.latest_authority_epoch(pin.workspace)? {
                if epoch.number == pin.epoch && epoch.device == pin.device && epoch.state != "retired" {
                    return Ok(());
                }
                ensure!(epoch.state == "retired" && epoch.number < pin.epoch, Refusal::Unavailable);
            }
            if let Some(transfer) = transfer {
                for table in ["requests", "resources", "epochs"] {
                    self.conn().execute(
                        &format!("delete from sync_authority_{table}_v2 where workspace = ?1"),
                        [pin.workspace],
                    )?;
                }
                for r in &transfer.epochs {
                    self.conn().execute(
                        "insert into sync_authority_epochs_v2 values (?1, ?2, ?3, 'retired', ?4)",
                        (pin.workspace, r.epoch, r.device, r.successor),
                    )?;
                }
                for r in &transfer.resources {
                    self.conn().execute(
                        "insert into sync_authority_resources_v2 values (?1, ?2, ?3, ?4, ?5, 'finished')",
                        (pin.workspace, &r.resource, r.epoch, r.generation, r.claimant),
                    )?;
                }
                for r in &transfer.receipts {
                    self.conn().execute(
                        "insert into sync_authority_requests_v2 values (?1, ?2, ?3, ?4, ?5, ?6)",
                        (pin.workspace, r.request, r.epoch, r.claimant, r.intent, &r.reply),
                    )?;
                }
            }
            self.conn().execute(
                "insert into sync_authority_epochs_v2 values (?1, ?2, ?3, 'active', null)",
                (pin.workspace, pin.epoch, pin.device),
            )?;
            Ok(())
        })
    }

    /// Export only a durably retired epoch. The host can reconstruct and sign this same
    /// transfer after a crash and must send it only to its named successor.
    pub fn authority_transfer(&self, from: AuthorityPin, to: AuthorityPin) -> Result<AuthorityTransfer> {
        let epoch = self.current_authority_epoch(from)?;
        ensure!(
            epoch.state == "retired"
                && epoch.successor == Some(to.device)
                && from.workspace == to.workspace
                && from.epoch.checked_add(1) == Some(to.epoch),
            Refusal::Unavailable
        );
        let epochs = self
            .conn()
            .prepare_cached(
                "select epoch, device, successor from sync_authority_epochs_v2 where workspace = ?1 order by epoch",
            )?
            .query_map([from.workspace], |r| {
                Ok(RetiredEpoch { epoch: r.get(0)?, device: r.get(1)?, successor: r.get(2)? })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let resources = self
            .conn()
            .prepare_cached(
                "select resource, epoch, generation, claimant from sync_authority_resources_v2
             where workspace = ?1 and phase = 'finished' order by resource",
            )?
            .query_map([from.workspace], |r| {
                Ok(FinishedResource {
                    resource: r.get(0)?,
                    epoch: r.get(1)?,
                    generation: r.get(2)?,
                    claimant: r.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let receipts = self
            .conn()
            .prepare_cached(
                "select request, epoch, claimant, intent, reply from sync_authority_requests_v2
             where workspace = ?1 order by request",
            )?
            .query_map([from.workspace], |r| {
                Ok(SavedReceipt {
                    request: r.get(0)?,
                    epoch: r.get(1)?,
                    claimant: r.get(2)?,
                    intent: r.get(3)?,
                    reply: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(AuthorityTransfer { format: krnl_core::sync_types::FORMAT, from, to, epochs, resources, receipts })
    }

    /// Reserve or move a fence, apply any associated app rows, and retain the exact reply.
    /// A receipt replay never re-enters the effect, even if the original reply was lost.
    pub fn execute_authority(
        &self,
        pin: AuthorityPin,
        command: &Command<'_>,
        effect: impl FnOnce(&Write, Option<Reservation>) -> Result<serde_json::Value>,
    ) -> Result<AuthorityReceipt> {
        ensure!((1..=1024).contains(&command.resource.len()), "invalid authority resource key");
        if let Some(receipt) = self.authority_receipt(pin.workspace, command)? {
            return Ok(receipt);
        }
        let check = self.store.backup_authority_check.lock().unwrap().clone();
        let mut effect = Some(effect);
        let mut run = || {
            let effect = effect.take().expect("authority effect runs once");
            self.execute_authority_effect(pin, command, effect)
        };
        match check {
            Some(check) => check(self, pin, &mut run),
            None => run(),
        }
    }

    fn execute_authority_effect(
        &self,
        pin: AuthorityPin,
        command: &Command<'_>,
        effect: impl FnOnce(&Write, Option<Reservation>) -> Result<serde_json::Value>,
    ) -> Result<AuthorityReceipt> {
        let epoch = self.current_authority_epoch(pin)?;
        ensure!(epoch.state != "retired", Refusal::Unavailable);
        self.sync_atomic(|| {
            let reservation = self.advance_authority_resource(pin, command, epoch.state == "draining")?;
            let reply = AuthorityReply { reservation, result: effect(self, reservation)? };
            self.conn().execute(
                "insert into sync_authority_requests_v2 values (?1, ?2, ?3, ?4, ?5, ?6)",
                (
                    pin.workspace,
                    command.request,
                    pin.epoch,
                    command.claimant,
                    command.intent,
                    serde_json::to_vec(&reply)?,
                ),
            )?;
            Ok(AuthorityReceipt { reply, replayed: false })
        })
    }

    fn advance_authority_resource(
        &self,
        pin: AuthorityPin,
        command: &Command<'_>,
        draining: bool,
    ) -> Result<Option<Reservation>> {
        if command.action == Action::Control {
            ensure!(!draining, Refusal::Unavailable);
            return Ok(None);
        }
        let current = self.authority_reservation(pin.workspace, command.resource)?;
        let next = if let Action::Reserve { expected_generation } = command.action {
            ensure!(!draining, Refusal::Unavailable);
            let generation = current.map_or(0, |r| r.fence.generation);
            ensure!(generation == expected_generation, Refusal::StaleFence);
            ensure!(current.is_none_or(|r| r.phase == Phase::Finished), Refusal::Busy);
            let generation = generation.checked_add(1).filter(|&g| g <= i64::MAX as u64).ok_or(Refusal::Unavailable)?;
            Reservation {
                fence: Fence { epoch: pin.epoch, generation, claimant: command.claimant },
                phase: Phase::Reserved,
            }
        } else {
            let (fence, expected, phase) = match command.action {
                Action::Start(fence) => (fence, Some(Phase::Reserved), Some(Phase::Started)),
                Action::Report(fence) => (fence, Some(Phase::Started), None),
                Action::Check(fence) => (fence, None, None),
                Action::CancelUnstarted(fence) => (fence, Some(Phase::Reserved), Some(Phase::Finished)),
                Action::FinishConfirmed(fence) => (fence, Some(Phase::Started), Some(Phase::Finished)),
                Action::Reserve { .. } | Action::Control => unreachable!(),
            };
            let previous =
                current.filter(|r| r.fence == fence && fence.epoch == pin.epoch).ok_or(Refusal::StaleFence)?;
            // An authorized reconciler may finish a stopped holder. Only the claimant may
            // redeem a reservation or report its progress. Exact fencing applies to both.
            if matches!(command.action, Action::Start(_) | Action::Report(_)) {
                ensure!(fence.claimant == command.claimant, Refusal::StaleFence);
            }
            ensure!(expected.is_none_or(|expected| previous.phase == expected), Refusal::StaleFence);
            let Some(phase) = phase else { return Ok(Some(previous)) };
            Reservation { fence, phase }
        };
        self.conn().execute(
            "insert into sync_authority_resources_v2 values (?1, ?2, ?3, ?4, ?5, ?6)
             on conflict (workspace, resource) do update
             set epoch = excluded.epoch, generation = excluded.generation,
                 claimant = excluded.claimant, phase = excluded.phase",
            (
                pin.workspace,
                command.resource,
                next.fence.epoch,
                next.fence.generation,
                next.fence.claimant,
                next.phase.sql(),
            ),
        )?;
        Ok(Some(next))
    }

    pub fn drain_authority(&self, pin: AuthorityPin) -> Result<()> {
        let epoch = self.current_authority_epoch(pin)?;
        ensure!(epoch.state != "retired", Refusal::Unavailable);
        self.conn().execute(
            "update sync_authority_epochs_v2 set state = 'draining' where workspace = ?1 and epoch = ?2",
            (pin.workspace, pin.epoch),
        )?;
        Ok(())
    }

    /// Retire a quiescent ledger and export it. Failure leaves its previous state intact.
    /// The enclosing application write may still reject the full transfer before its commit.
    pub fn prepare_authority_transfer(&self, pin: AuthorityPin, successor: AuthorityPin) -> Result<AuthorityTransfer> {
        self.sync_atomic(|| {
            if self.current_authority_epoch(pin)?.state != "retired" {
                self.drain_authority(pin)?;
            }
            self.retire_authority(pin, successor)?;
            self.authority_transfer(pin, successor)
        })
    }

    /// Persist the only successor this epoch may sign. The host signs after the enclosing
    /// transaction commits. Repeated retirement to the same successor is idempotent.
    pub fn retire_authority(&self, pin: AuthorityPin, successor: AuthorityPin) -> Result<()> {
        ensure!(
            successor.workspace == pin.workspace
                && pin.epoch.checked_add(1) == Some(successor.epoch)
                && successor.epoch <= i64::MAX as u64
                && successor.device != pin.device,
            "invalid authority successor"
        );
        let epoch = self.current_authority_epoch(pin)?;
        if epoch.state == "retired" {
            ensure!(epoch.successor == Some(successor.device), Refusal::Unavailable);
            return Ok(());
        }
        ensure!(epoch.state == "draining", Refusal::Unavailable);
        let pending: bool = self.conn().query_row(
            "select exists (select 1 from sync_authority_resources_v2
                            where workspace = ?1 and epoch = ?2 and phase != 'finished')",
            (pin.workspace, pin.epoch),
            |r| r.get(0),
        )?;
        ensure!(!pending, Refusal::Busy);
        self.conn().execute(
            "update sync_authority_epochs_v2 set state = 'retired', successor = ?3 where workspace = ?1 and epoch = ?2",
            (pin.workspace, pin.epoch, successor.device),
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Barrier;

    use krnl_core::Table;
    use serde_json::{json, Value};

    use super::*;
    use crate::{temp_db, Store};

    const PIN: AuthorityPin = AuthorityPin { workspace: [1; 32], device: [2; 32], epoch: 1 };
    const KEY: [u8; 32] = [3; 32];

    fn command(n: u8, claimant: u8, action: Action) -> Command<'static> {
        Command { request: [n; 16], claimant: [claimant; 32], resource: b"run:one", intent: [n; 32], action }
    }

    fn perform(store: &Store, pin: AuthorityPin, n: u8, claimant: u8, action: Action) -> Result<AuthorityReceipt> {
        store.write(|tx| tx.execute_authority(pin, &command(n, claimant, action), |_, _| Ok(Value::Null)))
    }

    fn refuses<T>(result: Result<T>, expected: Refusal) {
        assert_eq!(result.err().unwrap().downcast_ref::<Refusal>(), Some(&expected));
    }

    #[test]
    fn simultaneous_reserves_compare_and_swap_one_generation() {
        let store = Store::open(&temp_db("authority-cas"), &KEY).unwrap();
        store.write(|tx| tx.activate_authority(PIN, PIN.device)).unwrap();
        let wait = Barrier::new(2);
        let attempts = std::thread::scope(|scope| {
            let race = |n| {
                let wait = &wait;
                let store = &store;
                scope.spawn(move || {
                    wait.wait();
                    perform(store, PIN, n, n, Action::Reserve { expected_generation: 0 })
                })
            };
            let first = race(5);
            let second = race(6);
            [first.join().unwrap(), second.join().unwrap()]
        });
        let [Ok(winner), loser] = (if attempts[0].is_ok() {
            attempts
        } else {
            let [first, second] = attempts;
            [second, first]
        }) else {
            panic!("one reservation must win")
        };
        refuses(loser, Refusal::StaleFence);
        let fence = winner.reply.reservation.unwrap().fence;
        assert_eq!(fence.generation, 1);
        refuses(perform(&store, PIN, 7, 8, Action::Start(fence)), Refusal::StaleFence);
        perform(&store, PIN, 8, fence.claimant[0], Action::Start(fence)).unwrap();
        refuses(perform(&store, PIN, 20, 8, Action::Report(fence)), Refusal::StaleFence);
        perform(&store, PIN, 21, fence.claimant[0], Action::Report(fence)).unwrap();
        refuses(perform(&store, PIN, 9, 8, Action::CancelUnstarted(fence)), Refusal::StaleFence);
        refuses(perform(&store, PIN, 10, 8, Action::Reserve { expected_generation: 1 }), Refusal::Busy);
        perform(&store, PIN, 11, 8, Action::FinishConfirmed(fence)).unwrap();
        refuses(perform(&store, PIN, 22, fence.claimant[0], Action::Report(fence)), Refusal::StaleFence);
        perform(&store, PIN, 12, 8, Action::Reserve { expected_generation: 1 }).unwrap();
        refuses(perform(&store, PIN, 13, 8, Action::FinishConfirmed(fence)), Refusal::StaleFence);
    }

    #[test]
    fn effect_failure_rolls_back_receipt_fence_and_app_rows() {
        let store = Store::open(&temp_db("authority-rollback"), &KEY).unwrap();
        store.write(|tx| tx.activate_authority(PIN, PIN.device)).unwrap();
        let request = command(1, 4, Action::Reserve { expected_generation: 0 });
        store
            .write(|tx| {
                assert!(tx
                    .execute_authority(PIN, &request, |w, _| {
                        w.insert(Table::Users, Default::default())?;
                        anyhow::bail!("rolled back")
                    })
                    .is_err());
                assert!(tx.authority_reservation(PIN.workspace, request.resource)?.is_none());
                assert_eq!(tx.count(Table::Users, &[])?, 0);
                Ok(())
            })
            .unwrap();
        let receipt = store.write(|tx| tx.execute_authority(PIN, &request, |_, _| Ok(json!({"ok": 1})))).unwrap();
        assert!(!receipt.replayed);
        refuses(perform(&store, PIN, 1, 9, request.action), Refusal::RequestConflict);
    }

    #[test]
    fn drain_waits_for_a_definitive_finish_and_retirement_survives_reopen() {
        let path = temp_db("authority-drain");
        let store = Store::open(&path, &KEY).unwrap();
        store.write(|tx| tx.activate_authority(PIN, PIN.device)).unwrap();
        let successor = AuthorityPin { device: [9; 32], epoch: 2, ..PIN };
        let reserved = perform(&store, PIN, 1, 4, Action::Reserve { expected_generation: 0 }).unwrap();
        let fence = reserved.reply.reservation.unwrap().fence;
        perform(&store, PIN, 2, 4, Action::Start(fence)).unwrap();
        store.write(|tx| tx.drain_authority(PIN)).unwrap();
        refuses(perform(&store, PIN, 3, 4, Action::Control), Refusal::Unavailable);
        refuses(store.write(|tx| tx.retire_authority(PIN, successor)), Refusal::Busy);
        drop(store);
        let store = Store::open(&path, &KEY).unwrap();
        assert!(perform(&store, PIN, 2, 4, Action::Start(fence)).unwrap().replayed);
        refuses(store.write(|tx| tx.retire_authority(PIN, successor)), Refusal::Busy);
        perform(&store, PIN, 4, 4, Action::FinishConfirmed(fence)).unwrap();
        store.write(|tx| tx.retire_authority(PIN, successor)).unwrap();
        drop(store);
        let store = Store::open(&path, &KEY).unwrap();
        store.write(|tx| tx.retire_authority(PIN, successor)).unwrap();
        refuses(
            store.write(|tx| tx.retire_authority(PIN, AuthorityPin { device: [7; 32], ..successor })),
            Refusal::Unavailable,
        );
        refuses(store.write(|tx| tx.activate_authority(PIN, PIN.device)), Refusal::Unavailable);
        assert!(perform(&store, PIN, 1, 4, Action::Reserve { expected_generation: 0 }).unwrap().replayed);
        refuses(perform(&store, PIN, 40, 4, Action::Control), Refusal::Unavailable);

        let next = Store::open(&temp_db("authority-successor"), &KEY).unwrap();
        refuses(next.write(|tx| tx.activate_authority(successor, successor.device)), Refusal::Unavailable);
        let transfer = store.write(|tx| tx.authority_transfer(PIN, successor)).unwrap();
        next.write(|tx| tx.accept_authority_transfer(PIN, successor, successor.device, &transfer)).unwrap();
        assert!(perform(&next, successor, 2, 4, Action::Start(fence)).unwrap().replayed);
        refuses(perform(&next, successor, 2, 8, Action::Start(fence)), Refusal::RequestConflict);
        refuses(perform(&next, successor, 5, 4, Action::Start(fence)), Refusal::StaleFence);
        let next_fence = perform(&next, successor, 6, 4, Action::Reserve { expected_generation: 1 })
            .unwrap()
            .reply
            .reservation
            .unwrap()
            .fence;
        assert_eq!((next_fence.epoch, next_fence.generation), (2, 2));
    }
}
