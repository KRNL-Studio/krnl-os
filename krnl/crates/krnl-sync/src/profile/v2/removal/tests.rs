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
        let old_key = crate::keys::make_v2_epoch_key(
            &before, &f.a.graph().unwrap().1, &f.issues, &f.a_profile.device,
        ).unwrap();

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
        let new_key = crate::keys::make_v2_epoch_key(
            &after, &restored.graph().unwrap().1, &new_scope, &restored.profile.device,
        ).unwrap();
        assert_ne!(new_key.batch_key().secret_bytes(), old_key.batch_key().secret_bytes());
        let old_recipient = V2HistoryRoute::Key(new_scope, stream.author);
        assert!(!restored.db().v2_has_history(&old_recipient, Default::default()).unwrap());
        if let Some(intent) = prepared {
            assert!(intent.entries.iter().all(|entry| stable.contains(entry)));
            for rotation in intent.rotations {
                for (device, wrap) in rotation.wraps {
                    let route = V2HistoryRoute::Key(rotation.scope.clone(), device);
                    let chunk = restored.db().v2_chunk_by_hash(&route, wrap.hash(), 0, V2_FRAME_BYTES).unwrap().unwrap();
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
