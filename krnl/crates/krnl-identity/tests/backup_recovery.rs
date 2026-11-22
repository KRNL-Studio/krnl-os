#![cfg(feature = "testkit")]

use krnl_identity::backup::{Change, CheckpointRef, ControlReceipt, OptIn, ReceiptKind};
use krnl_identity::crypto::{random32, SignSecret};
use krnl_identity::log::testkit::{new_device, person, Log};
use krnl_identity::{
    replay, AuthorityEpoch, Body, Bootstrap, Control, ControlRecord, Domain, Hash32, Sig, SignedCard, SignedEntry,
    State,
};

fn receipt(state: &State, successor: &SignedEntry, kind: ReceiptKind, service: &SignSecret) -> ControlReceipt {
    let witness = state.controls.backup.as_ref();
    let mut receipt = ControlReceipt {
        kind,
        workspace: state.workspace,
        backup_id: witness.map_or(Hash32([1; 32]), |w| w.receipt.backup_id),
        predecessor: state.controls.head.unwrap(),
        successor: successor.hash(),
        generation: witness.map_or(1, |w| w.receipt.generation + 1),
        authority: Some(state.controls.authority.unwrap().device.0),
        checkpoint: None,
        at_ms: 30,
        request_id: random32()[..16].try_into().unwrap(),
        signature: Sig([0; 64]),
    };
    receipt.signature = service.sign(Domain::BackupControlReceipt, &receipt.signing_bytes());
    receipt
}

#[test]
fn only_the_receipted_owner_transition_can_replace_the_authority() {
    let owner = person("Owner");
    let mut log = Log::new(&owner);
    let mut predecessor = log.ws.0;
    for change in [
        Control::Bootstrap(Bootstrap {
            workspace_row: "m5700000000000000000000000001vwg".into(),
            origin: None,
            baseline: Hash32([5; 32]),
            authority: owner.device.id(),
            protocol_floor: 2,
        }),
        Control::BindPrincipal { user: owner.keys.id(), user_row: "m1700000000000000000000000001vky".into() },
    ] {
        let state = log.state();
        let entry =
            SignedEntry::sign_control(log.ws, state.heads, 10, &ControlRecord { predecessor, change }, &owner.device);
        predecessor = entry.hash();
        log.entries.push(entry);
    }
    let state = log.state();
    assert_eq!(state.controls.head, Some(predecessor), "{:?}", state.refused);
    let service = SignSecret::from_seed(&random32());
    let mut opt_in = OptIn { backup_id: Hash32([1; 32]), receipt_key: service.public(), acknowledgements: vec![] };
    let ack = owner.device.sign(Domain::BackupAcknowledgement, &opt_in.acknowledgement_bytes(log.ws, predecessor));
    opt_in.acknowledgements.push((owner.device.id(), ack));
    let activate = SignedEntry::sign_witnessed_control(
        log.ws,
        state.heads.clone(),
        20,
        &ControlRecord { predecessor, change: Control::Backup(Box::new(Change::Activate(opt_in))) },
        &owner.keys,
    )
    .unwrap();
    let activation_receipt = receipt(&state, &activate, ReceiptKind::Activate, &service);
    let witness = SignedEntry::from_backup_receipt(service.public(), activation_receipt.clone()).unwrap();
    log.entries.push(activate.clone());
    assert!(log.state().controls.backup.is_none());

    let side = new_device();
    let unapproved = SignedEntry::sign(
        Some(log.ws),
        state.heads,
        19,
        &Body::EnrolDevice { device: SignedCard::new(&side, owner.keys.id(), "unacknowledged") },
        &owner.device,
    );
    log.entries.push(unapproved);
    log.entries.push(witness);
    let active = log.state();
    assert_eq!(active.controls.head, Some(activate.hash()), "{:?}", active.refused);
    assert!(active.live_device(&side.id()).is_none());
    let checkpoint = CheckpointRef { generation: 1, digest: Hash32([9; 32]) };
    let fresh = new_device();
    let recovery = SignedEntry::sign_witnessed_control(
        log.ws,
        active.heads.clone(),
        40,
        &ControlRecord {
            predecessor: activate.hash(),
            change: Control::Backup(Box::new(Change::Recover {
                device: SignedCard::new(&fresh, owner.keys.id(), "fresh"),
                checkpoint,
                cuts: vec![],
            })),
        },
        &owner.keys,
    )
    .unwrap();
    let loser = new_device();
    let competing = SignedEntry::sign_witnessed_control(
        log.ws,
        active.heads.clone(),
        41,
        &ControlRecord {
            predecessor: activate.hash(),
            change: Control::Backup(Box::new(Change::Recover {
                device: SignedCard::new(&loser, owner.keys.id(), "other recovery"),
                checkpoint,
                cuts: vec![],
            })),
        },
        &owner.keys,
    )
    .unwrap();
    log.entries.extend([recovery.clone(), competing]);
    assert_eq!(log.state().controls.head, Some(activate.hash()));
    let mut recovered = receipt(&active, &recovery, ReceiptKind::Recover, &service);
    recovered.authority = Some(fresh.id().0);
    recovered.checkpoint = Some(checkpoint);
    recovered.signature = service.sign(Domain::BackupControlReceipt, &recovered.signing_bytes());
    log.entries.push(SignedEntry::from_backup_receipt(service.public(), recovered).unwrap());
    for _ in 0..2 {
        let result = replay(&log.ws, &log.entries).unwrap();
        assert_eq!(result.controls.authority, Some(AuthorityEpoch { device: fresh.id(), epoch: 2 }));
        assert!(result.controls.backup.as_ref().unwrap().recovered);
        assert!(result.live_device(&owner.device.id()).is_none());
        assert!(result.live_device(&loser.id()).is_none());
        assert!(result.live_device(&fresh.id()).is_some());
        log.entries.reverse();
    }

    let mut forged = activation_receipt;
    forged.generation = 2;
    assert!(SignedEntry::from_backup_receipt(service.public(), forged).unwrap_err().to_string().contains("signature"));
}

#[test]
fn a_terminal_disable_reopens_only_its_causal_legacy_frontier() {
    let owner = person("Owner");
    let mut log = Log::new(&owner);
    for change in [
        Control::Bootstrap(Bootstrap {
            workspace_row: "m5700000000000000000000000001vwg".into(),
            origin: None,
            baseline: Hash32([5; 32]),
            authority: owner.device.id(),
            protocol_floor: 2,
        }),
        Control::BindPrincipal { user: owner.keys.id(), user_row: "m1700000000000000000000000001vky".into() },
    ] {
        let state = log.state();
        let predecessor = state.controls.head.unwrap_or(log.ws.0);
        log.entries.push(SignedEntry::sign_control(
            log.ws,
            state.heads,
            10,
            &ControlRecord { predecessor, change },
            &owner.device,
        ));
    }

    let service = SignSecret::from_seed(&random32());
    let activate = |state: &State, backup_id: Hash32, at| {
        let predecessor = state.controls.head.unwrap();
        let mut opt_in = OptIn { backup_id, receipt_key: service.public(), acknowledgements: vec![] };
        let ack = owner
            .device
            .sign(Domain::BackupAcknowledgement, &opt_in.acknowledgement_bytes(state.workspace, predecessor));
        opt_in.acknowledgements.push((owner.device.id(), ack));
        let control = SignedEntry::sign_witnessed_control(
            state.workspace,
            state.heads.clone(),
            at,
            &ControlRecord { predecessor, change: Control::Backup(Box::new(Change::Activate(opt_in))) },
            &owner.keys,
        )
        .unwrap();
        let mut signed = receipt(state, &control, ReceiptKind::Activate, &service);
        signed.backup_id = backup_id;
        signed.generation = 1;
        signed.signature = service.sign(Domain::BackupControlReceipt, &signed.signing_bytes());
        let witness = SignedEntry::from_backup_receipt(service.public(), signed).unwrap();
        [control, witness]
    };
    let initial = activate(&log.state(), Hash32([1; 32]), 20);
    log.entries.extend(initial);
    let active = log.state();

    let witnessed_device = new_device();
    let enrolled = SignedEntry::sign_witnessed_control(
        log.ws,
        active.heads.clone(),
        22,
        &ControlRecord {
            predecessor: active.controls.head.unwrap(),
            change: Control::Backup(Box::new(Change::Enrol(SignedCard::new(
                &witnessed_device,
                owner.keys.id(),
                "Enrolled during backup",
            )))),
        },
        &owner.device,
    )
    .unwrap();
    let verified = receipt(&active, &enrolled, ReceiptKind::Control, &service);
    log.entries.extend([enrolled, SignedEntry::from_backup_receipt(service.public(), verified).unwrap()]);
    let active = log.state();
    assert!(active.live_device(&witnessed_device.id()).is_some());

    let disable = SignedEntry::sign_witnessed_control(
        log.ws,
        active.heads.clone(),
        40,
        &ControlRecord {
            predecessor: active.controls.head.unwrap(),
            change: Control::Backup(Box::new(Change::Disable)),
        },
        &owner.keys,
    )
    .unwrap();
    let mut terminal = receipt(&active, &disable, ReceiptKind::Disable, &service);
    terminal.authority = None;
    terminal.signature = service.sign(Domain::BackupControlReceipt, &terminal.signing_bytes());
    let terminal = SignedEntry::from_backup_receipt(service.public(), terminal).unwrap();

    let raw_enrol = |device, parent, at| {
        SignedEntry::sign(
            Some(log.ws),
            vec![parent],
            at,
            &Body::EnrolDevice { device: SignedCard::new(device, owner.keys.id(), "Legacy") },
            &owner.device,
        )
    };
    let pin = |parent, predecessor, marker, at| {
        SignedEntry::sign_control(
            log.ws,
            vec![parent],
            at,
            &ControlRecord { predecessor, change: Control::PinBaselineBatch(Hash32([marker; 32])) },
            &owner.device,
        )
    };
    let enabled = active.controls.head.unwrap();
    let during = new_device();
    let during = raw_enrol(&during, enabled, 29);
    let during_control = pin(enabled, enabled, 6, 29);
    let sibling = new_device();
    let sibling = raw_enrol(&sibling, enabled, 41);
    let sibling_control = pin(enabled, disable.hash(), 7, 41);
    let removed = SignedEntry::sign(
        Some(log.ws),
        vec![disable.hash()],
        42,
        &Body::RemoveDevice { device: witnessed_device.id(), cuts: vec![] },
        &owner.device,
    );
    let native = pin(removed.hash(), disable.hash(), 8, 43);
    log.entries.extend([
        disable.clone(),
        during.clone(),
        during_control.clone(),
        sibling.clone(),
        sibling_control.clone(),
        removed.clone(),
        native.clone(),
    ]);
    let without_receipt = log.state();
    assert_eq!(without_receipt.controls.head, Some(enabled));
    assert!(without_receipt.live_device(&witnessed_device.id()).is_some());

    log.entries.push(terminal);
    for _ in 0..2 {
        let state = log.state();
        assert_eq!(state.controls.head, Some(native.hash()), "{:?}", state.refused);
        assert!(state.live_device(&witnessed_device.id()).is_none());
        for rejected in [&during, &during_control, &sibling, &sibling_control] {
            assert!(state.refused.iter().any(|(hash, _)| *hash == rejected.hash()), "{:?}", state.refused);
        }
        log.entries.reverse();
    }

    let second = activate(&log.state(), Hash32([2; 32]), 60);
    let next = second[0].hash();
    let omitted = new_device();
    let omitted_entry = raw_enrol(&omitted, native.hash(), 51);
    let omitted_control = pin(native.hash(), native.hash(), 9, 51);
    // The newcomer and the alternative control each follow the terminal, but
    // neither belongs to the next activation's ancestry.
    log.entries.extend([omitted_entry.clone(), omitted_control.clone()]);
    log.entries.extend(second.into_iter().rev());
    for _ in 0..2 {
        let state = log.state();
        assert_eq!(state.controls.head, Some(next), "{:?}", state.refused);
        assert_eq!(state.controls.backup.unwrap().activation, next);
        assert!(state.devices.get(&witnessed_device.id()).unwrap().removed);
        assert!(!state.devices.contains_key(&omitted.id()));
        for rejected in [&omitted_entry, &omitted_control] {
            assert!(state.refused.iter().any(|(hash, _)| *hash == rejected.hash()), "{:?}", state.refused);
        }
        log.entries.reverse();
    }
}
