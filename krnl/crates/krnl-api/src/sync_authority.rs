//! Transaction boundary for native authority commands. The sync host supplies the current signed
//! policy and normal API authorization. Standalone API entry points keep their current paths.

use anyhow::{ensure, Result};
use krnl_store::sync_authority_store::{Action, AuthorityPin, AuthorityReceipt, Command, Refusal, Reservation};
use krnl_store::{Read, Scopes, Store, Write};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub struct Request<'a> {
    pub workspace: [u8; 32],
    pub epoch: u64,
    pub id: [u8; 16],
    /// A canonical key in the command's resource namespace, e.g. a run or a project.
    pub resource: &'a [u8],
    pub action: Action,
    pub parameters: &'a Value,
}

pub struct Authorized {
    pub pin: AuthorityPin,
    /// Derived from the verified principal and authenticated worker instance, independent of
    /// any claimant sent in the command.
    pub claimant: [u8; 32],
}

pub struct Committed {
    pub receipt: AuthorityReceipt,
    pub writes: Scopes,
    may_start: bool,
}

impl Committed {
    /// A lost reply can be recovered from the ledger. It cannot grant another process launch.
    pub fn may_start(&self) -> bool {
        self.may_start
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Authorization {
    Execute,
    Replay,
}

/// The host holds its signed-policy snapshot stable across this call. Authentication verifies
/// current signed principal and worker credentials. Replay authorizes the digest-verified resource
/// scope under current rights, including when the effect deleted its target. Execute checks the
/// normal mutation rights, and for finish also verifies outcome or stop evidence.
/// The effect writes app rows only. A start or send is driven by the committed reply.
pub fn execute(
    store: &Store,
    local_device: [u8; 32],
    request: Request<'_>,
    authenticate: impl FnOnce(&Read, &Request<'_>) -> Result<Authorized>,
    authorize: impl FnOnce(&Read, &Request<'_>, Authorization) -> Result<()>,
    effect: impl FnOnce(&Write, Option<Reservation>) -> Result<Value>,
) -> Result<Committed> {
    let (receipt, writes) = store.write_tracked(|tx| {
        let Authorized { pin, claimant } = authenticate(tx, &request)?;
        ensure!(
            pin.workspace == request.workspace
                && (1..=pin.epoch).contains(&request.epoch)
                && pin.device == local_device,
            Refusal::Unavailable
        );
        let mut parameters = request.parameters.clone();
        parameters.sort_all_objects();
        let intent = serde_json::to_vec(&(request.resource, request.action, parameters))?;
        let mut hash = Sha256::new();
        hash.update(b"krnl native authority request v2\0");
        hash.update(intent);
        let command = Command {
            request: request.id,
            claimant,
            resource: request.resource,
            intent: hash.finalize().into(),
            action: request.action,
        };
        if let Some(receipt) = tx.authority_receipt(pin.workspace, &command)? {
            authorize(tx, &request, Authorization::Replay)?;
            return Ok(receipt);
        }
        ensure!(pin.epoch == request.epoch, Refusal::Unavailable);
        authorize(tx, &request, Authorization::Execute)?;
        tx.execute_authority(pin, &command, effect)
    })?;
    let may_start = matches!(request.action, Action::Start(_)) && !receipt.replayed;
    Ok(Committed { receipt, writes, may_start })
}

/// The former authority may sign the handoff only after this permit is returned. The host
/// supplies the stable signed policy and checks the successor's current enrollment and the
/// caller's normal handoff rights. Keep the resulting signed control for publication retries.
pub fn retire(
    store: &Store,
    local_device: [u8; 32],
    authorize: impl FnOnce(&Read) -> Result<(AuthorityPin, AuthorityPin)>,
) -> Result<Retired> {
    let successor = store.write(|tx| {
        let (current, successor) = authorize(tx)?;
        ensure!(current.device == local_device, Refusal::Unavailable);
        tx.retire_authority(current, successor)?;
        Ok(successor)
    })?;
    Ok(Retired { successor })
}

pub struct Retired {
    successor: AuthorityPin,
}

impl Retired {
    pub fn successor(&self) -> AuthorityPin {
        self.successor
    }
}

#[cfg(test)]
mod tests {
    use krnl_store::test_support::{test_dir, TempDir};
    use super::*;
    use krnl_core::Table;
    use krnl_store::sync_authority_store::Phase;
    use serde_json::json;

    const PIN: AuthorityPin = AuthorityPin { workspace: [2; 32], device: [3; 32], epoch: 1 };
    static EMPTY: Value = Value::Null;

    fn test_store() -> (TempDir, Store) {
        let dir = test_dir("krnl-authority-");
        let store = Store::open_for_test(&dir.path().join("krnl.db"), &[8; 32]).unwrap();
        (dir, store)
    }

    fn request(n: u8, action: Action) -> Request<'static> {
        Request {
            workspace: PIN.workspace,
            epoch: PIN.epoch,
            id: [n; 16],
            resource: b"run:one",
            action,
            parameters: &EMPTY,
        }
    }

    fn allow(_: &Read, _: &Request<'_>) -> Result<Authorized> {
        Ok(Authorized { pin: PIN, claimant: [4; 32] })
    }

    fn permit(_: &Read, _: &Request<'_>, _: Authorization) -> Result<()> {
        Ok(())
    }

    #[test]
    fn a_lost_reply_recovers_the_same_run_and_only_one_start_permit() {
        let (_store_dir, store) = test_store();
        store.write(|w| w.activate_authority(PIN, PIN.device)).unwrap();
        let reserve = || request(1, Action::Reserve { expected_generation: 0 });
        let first = execute(&store, PIN.device, reserve(), allow, permit, |tx, _| {
            Ok(json!(tx.insert(Table::Users, json!({"name":"claim result"}).as_object().unwrap().clone())?))
        })
        .unwrap();
        let retry = execute(&store, PIN.device, reserve(), allow, permit, |_, _| panic!("second app effect")).unwrap();
        assert!(retry.receipt.replayed);
        assert_eq!(first.receipt.reply, retry.receipt.reply);
        let mut changed = reserve();
        let different = json!({"target": "different"});
        changed.parameters = &different;
        let refused = execute(&store, PIN.device, changed, allow, permit, |_, _| panic!("changed intent effect"));
        assert_eq!(refused.err().unwrap().downcast_ref::<Refusal>(), Some(&Refusal::RequestConflict));
        assert!(!first.may_start());
        let fence = first.receipt.reply.reservation.unwrap().fence;
        let start = || request(2, Action::Start(fence));
        let started = execute(&store, PIN.device, start(), allow, permit, |_, _| Ok(Value::Null)).unwrap();
        assert_eq!(started.receipt.reply.reservation.unwrap().phase, Phase::Started);
        assert!(started.may_start());
        let retry = execute(&store, PIN.device, start(), allow, permit, |_, _| panic!("second start")).unwrap();
        assert_eq!(started.receipt.reply, retry.receipt.reply);
        assert!(!retry.may_start());
        let recovered =
            execute(&store, PIN.device, request(3, Action::Check(fence)), allow, permit, |_, _| Ok(Value::Null))
                .unwrap();
        assert_eq!(recovered.receipt.reply.reservation.unwrap().phase, Phase::Started);
        assert!(!recovered.may_start());
    }

    #[test]
    fn current_rights_gate_receipt_replay_and_offline_editing_still_works() {
        let (_store_dir, store) = test_store();
        store.write(|w| w.activate_authority(PIN, PIN.device)).unwrap();
        execute(&store, PIN.device, request(1, Action::Control), allow, permit, |_, _| Ok(Value::Null)).unwrap();
        let denied = execute(
            &store,
            PIN.device,
            request(1, Action::Control),
            allow,
            |_, _, _| anyhow::bail!("permission removed"),
            |_, _| panic!("unauthorized effect"),
        );
        assert_eq!(denied.err().unwrap().to_string(), "permission removed");
        let offline =
            execute(&store, [7; 32], request(2, Action::Control), allow, permit, |_, _| panic!("remote effect"));
        assert_eq!(offline.err().unwrap().downcast_ref::<Refusal>(), Some(&Refusal::Unavailable));
        store.write(|w| w.insert(Table::Users, Default::default())).unwrap();
    }

    #[test]
    fn a_deleted_target_can_recover_its_reply_using_the_original_scope() {
        let (_store_dir, store) = test_store();
        let target = store
            .write(|w| {
                w.activate_authority(PIN, PIN.device)?;
                w.insert(Table::Users, Default::default())
            })
            .unwrap();
        let command = || Request { resource: target.as_bytes(), ..request(1, Action::Control) };
        let rights = |read: &Read, request: &Request<'_>, mode| -> Result<()> {
            ensure!(request.resource == target.as_bytes(), "wrong replay scope");
            if mode == Authorization::Execute {
                ensure!(read.get(Table::Users, &target)?.is_some(), "target missing");
            }
            Ok(())
        };
        let first = execute(&store, PIN.device, command(), allow, rights, |tx, _| {
            tx.delete(Table::Users, &target)?;
            Ok(json!({"deleted": true}))
        })
        .unwrap();
        let retry = execute(&store, PIN.device, command(), allow, rights, |_, _| panic!("repeated purge")).unwrap();
        assert!(retry.receipt.replayed);
        assert_eq!(first.receipt.reply, retry.receipt.reply);
        let changed = Request { resource: b"another target", ..command() };
        let denied = execute(&store, PIN.device, changed, allow, rights, |_, _| panic!("changed purge"));
        assert_eq!(denied.err().unwrap().downcast_ref::<Refusal>(), Some(&Refusal::RequestConflict));
    }
}
