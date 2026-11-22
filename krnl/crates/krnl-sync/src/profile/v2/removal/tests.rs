use super::*;
use crate::profile::v2::removal::Stage;
use crate::profile::RemovalTarget;
use crate::store::V2_FRAME_BYTES;

#[test]
fn authored_removal_recovers_the_exact_prepared_entries_and_wraps() {
    for interrupted in [Stage::Drafted, Stage::Prepared, Stage::Published] {
        let f = Fixture::new(true);
        let retained = f.issue(&f.b_profile, "retained contribution");
        f.b.seal_outbox().unwrap();
        let stream = f.stream(&f.b_profile);
        transfer_route(&f.b, &f.a, V2HistoryRoute::Batch(stream.clone())).unwrap();
        let accepted = f.a.db().v2_accepted_head(&stream).unwrap();
        let before = f.a.graph().unwrap().0;
        let target = RemovalTarget::Member(before.live_device(&stream.author).unwrap().0.card.user);
        let new_scope = Scope { epoch: 2, ..f.issues.clone() };
        let old_key =
            crate::keys::make_v2_epoch_key(&before, &f.a.graph().unwrap().1, &f.issues, &f.a_profile.device).unwrap();

        let capture = std::cell::RefCell::new(None);
        let stopped = f.a.author_removal_at(
            |_| Ok(target),
            |stage| {
                if stage == Stage::Prepared {
                    *capture.borrow_mut() = f.a.db().pending_v2_removal()?;
                }
                anyhow::ensure!(stage != interrupted, "interrupted authoring");
                Ok(())
            },
        );
        assert!(stopped.unwrap_err().to_string().contains("interrupted authoring"));
        let prepared = capture.into_inner();
        assert_eq!(f.a.db().pending_v2_removal().unwrap().is_some(), interrupted == Stage::Prepared);
        let entries = f.a.db().entries().unwrap();
        assert_eq!(
            replay(&before.workspace, &entries).unwrap().live_device(&stream.author).is_none(),
            interrupted == Stage::Published,
        );
        drop(f.a);
        drop(f.a_profile);
        let restored = f.a_disk.reopen(f.a_pub);
        assert_eq!(restored.recover().unwrap(), Onboarding::Active);
        let removed = restored.author_removal(|_| Ok(target)).unwrap();
        let stable = restored.db().entries().unwrap();
        assert_eq!(restored.author_removal(|_| Ok(target)).unwrap(), removed);
        assert_eq!(restored.db().entries().unwrap(), stable);
        let after = restored.graph().unwrap().0;
        assert!(after.live_device(&stream.author).is_none());
        assert_eq!(crate::cut_proof::cut_heads(&after, &stream).unwrap(), vec![accepted]);
        assert_eq!(after.controls.policies[&v2_address(&f.issues)].epoch, 2);
        assert!(restored.profile.store.read(|r| r.get(Table::Issues, &retained)).unwrap().is_some());
        let new_key =
            crate::keys::make_v2_epoch_key(&after, &restored.graph().unwrap().1, &new_scope, &restored.profile.device)
                .unwrap();
        assert_ne!(new_key.batch_key().secret_bytes(), old_key.batch_key().secret_bytes());
        let old_recipient = V2HistoryRoute::Key(new_scope, stream.author);
        assert!(!restored.db().v2_has_history(&old_recipient, Default::default()).unwrap());
        if let Some(intent) = prepared {
            assert!(intent.entries.iter().all(|entry| stable.contains(entry)));
            for rotation in intent.rotations {
                for (device, wrap) in rotation.wraps {
                    let route = V2HistoryRoute::Key(rotation.scope.clone(), device);
                    let chunk =
                        restored.db().v2_chunk_by_hash(&route, wrap.hash(), 0, V2_FRAME_BYTES).unwrap().unwrap();
                    assert_eq!(chunk.bytes, postcard::to_stdvec(&wrap).unwrap());
                }
            }
        }
    }
}

#[test]
fn only_the_pinned_owner_can_win_a_removal_race() {
    let f = Fixture::new(true);
    let state = f.a.graph().unwrap().0;
    let other = state.live_device(&f.b_profile.device.id()).unwrap().0.card.user;
    f.a.retain_controls(&[SignedEntry::sign(
        Some(state.workspace),
        state.heads,
        now_ms(),
        &Body::SetRole { user: other, role: Role::Owner },
        &f.a_profile.device,
    )])
    .unwrap();
    transfer_route(&f.a, &f.b, V2HistoryRoute::Control).unwrap();
    assert!(f.b.graph().unwrap().0.owners().count() == 2);
    let (first, duplicate, foreign) = std::thread::scope(|scope| {
        let remove = || f.a.author_removal(|_| Ok(RemovalTarget::Device(f.b_profile.device.id())));
        let other_remove = || f.b.author_removal(|_| Ok(RemovalTarget::Device(f.a_profile.device.id())));
        let first = scope.spawn(remove);
        let duplicate = scope.spawn(remove);
        let foreign = scope.spawn(other_remove);
        (first.join().unwrap(), duplicate.join().unwrap(), foreign.join().unwrap())
    });
    assert_eq!(first.unwrap(), duplicate.unwrap());
    assert!(foreign.unwrap_err().to_string().contains("pinned owner's device"));
    let state = f.a.graph().unwrap().0;
    assert!(state.member(&other).is_some());
    assert!(state.live_device(&f.b_profile.device.id()).is_none());
    assert_eq!(state.controls.policies[&v2_address(&f.issues)].epoch, 2);
}

#[tokio::test]
async fn offline_removed_endpoint_receives_only_missing_causal_controls() {
    use crate::net::framing::{PageRequest, Target};
    use crate::net::V2Node;

    let f = Fixture::new(true);
    let admission = Arc::new(JoinServer { expected: f.join.clone(), enrollment: f.enrollment.clone() });
    let a = f.a.start(Net::loopback(), admission.clone()).await.unwrap();
    let b = f.b.start(Net::loopback(), admission.clone()).await.unwrap();
    let before = f.b.graph().unwrap().0;
    let mut ended = false;
    for _ in 0..4 {
        let page = b.pull(a.addr(), V2Profile::control_request()).await.unwrap();
        if !page.more {
            ended = true;
            break;
        }
    }
    assert!(ended);
    b.shutdown().await.unwrap();

    let ancestor =
        SignedEntry::sign(Some(before.workspace), before.heads.clone(), now_ms(), &Body::Merge, &f.a_profile.device);
    f.a.retain_controls(std::slice::from_ref(&ancestor)).unwrap();
    let retained = f.issue(&f.b_profile, "retained after removal");
    f.b.seal_outbox().unwrap();
    let own_stream = f.stream(&f.b_profile);
    transfer_route(&f.b, &f.a, V2HistoryRoute::Batch(own_stream.clone())).unwrap();
    let cut = f.a.db().v2_accepted_head(&own_stream).unwrap();
    let excluded = f.issue(&f.b_profile, "past the cut");
    f.b.seal_outbox().unwrap();

    let retired = f.b_profile.device.id();
    let removal = f.a.author_removal(|_| Ok(RemovalTarget::Device(retired))).unwrap();
    assert!(transfer_route(&f.b, &f.a, V2HistoryRoute::Batch(own_stream.clone())).is_err());
    assert!(f.a_profile.store.read(|r| r.get(Table::Issues, &excluded)).unwrap().is_none());
    let rotations = f.a.graph().unwrap().0.controls.head.unwrap();
    let after = f.a.graph().unwrap().0;
    let stranger = SignedEntry::sign(Some(before.workspace), after.heads, now_ms(), &Body::Merge, &f.a_profile.device);
    f.a.retain_controls(std::slice::from_ref(&stranger)).unwrap();

    drop(f.b);
    drop(f.b_profile);
    let restored = f.b_disk.reopen(f.b_pub);
    let unknown = DeviceKeys::from_root(DeviceRoot::generate());
    let unregistered =
        V2Node::start(&unknown, restored.profile.db.clone(), Net::loopback(), restored.clone(), admission.clone())
            .await
            .unwrap();
    assert!(unregistered.pull(a.addr(), V2Profile::control_request()).await.is_err());
    unregistered.shutdown().await.unwrap();
    let b = restored.start(Net::loopback(), admission).await.unwrap();
    let stream = V2Stream { scope: f.issues.clone(), author: f.a_profile.device.id() };
    let hash = ancestor.hash();
    let payloads = [
        Target::History(V2HistoryRoute::Batch(stream.clone())),
        Target::History(V2HistoryRoute::Key(f.issues.clone(), retired)),
        Target::History(V2HistoryRoute::Blob(f.issues.clone())),
        Target::Proof { stream, hash, offset: 0 },
        Target::Inventory { scope: f.issues.clone(), after: 0 },
        Target::BlobPart { scope: f.issues, manifest: hash, offset: 0 },
    ];
    for target in payloads {
        let request = PageRequest { targets: vec![target.clone()], start_at: 0 };
        assert!(b.pull(a.addr(), request).await.is_err());
        let mixed = PageRequest { targets: vec![Target::History(V2HistoryRoute::Control), target], start_at: 0 };
        assert!(b.pull(a.addr(), mixed).await.is_err());
    }
    assert!(restored.graph().unwrap().0.live_device(&retired).is_some());
    let page = b.pull(a.addr(), V2Profile::control_request()).await.unwrap();
    assert_eq!(page.committed, 2, "the missing merge and removal are the only records");
    assert!(!page.more);
    let (state, entries) = restored.graph().unwrap();
    assert_eq!(state.devices[&retired].removed_by, Some(removal));
    assert!(entries.contains_key(&ancestor.hash()));
    assert!(!entries.contains_key(&rotations));
    assert!(!entries.contains_key(&stranger.hash()));
    assert_eq!(restored.db().v2_accepted_head(&own_stream).unwrap(), cut);
    assert!(restored.profile.store.read(|r| r.get(Table::Issues, &excluded)).unwrap().is_none());
    assert!(restored.profile.store.read(|r| r.get(Table::Issues, &retained)).unwrap().is_some());
    b.shutdown().await.unwrap();
    a.shutdown().await.unwrap();
}

#[test]
fn authored_downgrade_caps_old_writers_and_still_serves_the_new_epoch_to_viewers() {
    let f = Fixture::new(true);
    let row = f.issue(&f.b_profile, "before downgrade");
    f.b.seal_outbox().unwrap();
    let stream = f.stream(&f.b_profile);
    transfer_route(&f.b, &f.a, V2HistoryRoute::Batch(stream.clone())).unwrap();
    let cut = f.a.db().v2_accepted_head(&stream).unwrap();
    f.b_profile
        .store
        .write(|w| {
            w.patch(Table::Issues, &row, doc(json!({"title":"outside downgrade cut"})))?;
            Ok(())
        })
        .unwrap();
    f.b.seal_outbox().unwrap();

    let address = v2_address(&f.issues);
    let b = f.b_profile.device.id();
    let choose = |state: &State| {
        let mut policy = state.controls.policies[&address].clone();
        policy.grants.insert(state.live_device(&b).unwrap().0.card.user, ScopeRight::View);
        Ok(vec![policy])
    };
    assert!(f.a.author_scope_reduction(choose).unwrap());
    assert!(!f.a.author_scope_reduction(choose).unwrap());
    transfer_route(&f.a, &f.b, V2HistoryRoute::Control).unwrap();
    assert_eq!(f.b.db().v2_accepted_head(&stream).unwrap(), cut);
    assert_eq!(f.b_profile.store.read(|r| r.get(Table::Issues, &row)).unwrap().unwrap()["title"], "before downgrade");
    assert!(f
        .b_profile
        .store
        .write(|w| {
            w.patch(Table::Issues, &row, doc(json!({"title":"viewers cannot write"})))?;
            Ok(())
        })
        .is_err());

    let scope = Scope { epoch: 2, ..f.issues.clone() };
    transfer_route(&f.a, &f.b, V2HistoryRoute::Key(scope.clone(), b)).unwrap();
    let shared = f.issue(&f.a_profile, "fresh epoch");
    f.a.seal_outbox().unwrap();
    let stream = V2Stream { scope, author: f.a_profile.device.id() };
    transfer_route(&f.a, &f.b, V2HistoryRoute::Batch(stream)).unwrap();
    assert_eq!(f.b_profile.store.read(|r| r.get(Table::Issues, &shared)).unwrap().unwrap()["title"], "fresh epoch");
}

#[test]
fn signed_role_lowering_recovers_one_combined_change_and_refuses_a_second_writer() {
    use crate::profile::MemberAccessChange;
    use krnl_identity::{GrantLevels, MemberGrants};

    for interrupted in [Stage::Drafted, Stage::Prepared, Stage::Published] {
        let f = Fixture::new(true);
        let b = f.b_profile.device.id();
        let address = v2_address(&f.issues);
        let op = Hash32::of(b"role-cut-retry");
        let user = f.a.graph().unwrap().0.devices[&b].card.user;
        let select = |state: &State| {
            if state.controls.access_operations.contains(&op) {
                return Ok(None);
            }
            let mut policy = state.controls.policies[&address].clone();
            policy.grants.insert(user, ScopeRight::View);
            Ok(Some(MemberAccessChange {
                user,
                role: Some(Role::Guest),
                grants: MemberGrants {
                    workspace: Some(GrantLevels { issues: Some(ScopeRight::View), ..GrantLevels::default() }),
                    ..MemberGrants::default()
                },
                policies: vec![policy],
                operation: Some(op),
            }))
        };
        let prepared = std::cell::RefCell::new(None);
        let start = std::sync::Barrier::new(2);
        let stopped = std::thread::scope(|threads| {
            let competing = threads.spawn(|| {
                start.wait();
                f.b.author_member_access(select)
            });
            start.wait();
            let stopped = f.a.author_member_access_at(select, |stage| {
                if stage == Stage::Prepared {
                    *prepared.borrow_mut() = f.a.db().pending_v2_removal()?.map(|intent| intent.entries);
                }
                anyhow::ensure!(stage != interrupted, "interrupted access change");
                Ok(())
            });
            let error = competing.join().unwrap().unwrap_err();
            assert!(error.to_string().contains("active authority device"));
            stopped
        });
        assert!(stopped.unwrap_err().to_string().contains("interrupted access change"));
        assert_eq!(f.a.db().pending_v2_removal().unwrap().is_some(), interrupted == Stage::Prepared);
        drop(f.a);
        drop(f.a_profile);
        let restored = f.a_disk.reopen(f.a_pub);
        assert_eq!(restored.recover().unwrap(), Onboarding::Active);
        restored.author_member_access(select).unwrap();
        let entries = restored.db().entries().unwrap();
        restored.author_member_access(select).unwrap();
        assert_eq!(restored.db().entries().unwrap(), entries);
        if let Some(prepared) = prepared.into_inner() {
            assert!(prepared.iter().all(|entry| entries.contains(entry)));
        }

        transfer_route(&restored, &f.b, V2HistoryRoute::Control).unwrap();
        let state = f.b.graph().unwrap().0;
        assert!(state.controls.access_operations.contains(&op));
        assert_eq!(state.member(&user).unwrap().role, Role::Guest);
        assert_eq!(state.scope_right(&b, &address, 2), Some(ScopeRight::View));
        assert!(state.controls.cuts.keys().any(|cut| cut.address == address && cut.device == b));
    }
}
