//! Devices exchange sealed changes directly, without a network.

mod common;

use common::{issue, join_direct, obj, owner, send, user_of, Device};
use krnl_core::Table;
use krnl_identity::{Role, SignedCard};
use serde_json::json;

#[test]
fn legacy_text_upgrade_matches_replay_and_keeps_signed_history() {
    let mut a = owner("legacy-text");
    let b = join_direct(&a, Role::Member, "replay-text");
    let legacy = obj(json!({
        "title": "re\0lease",
        "description": {"lines": ["a\0b", "\\u0000", null]},
        // Search keeps the words of a workspace's rows.
        "workspaceId": "w"
    }));
    let id = a
        .store
        .write(|w| {
            let id = w.insert(Table::Issues, legacy.clone())?;
            // Model the pre-upgrade writer, which kept these values in both stores of the data.
            w.conn().execute("delete from migrations where name = 'normalizeText/001-strip-nul'", [])?;
            w.conn().execute("update issues set doc = ?2 where id = ?1", [&id, &serde_json::to_string(&legacy)?])?;
            for (field, value) in &legacy {
                w.conn().execute(
                    "update ops set value = ?3 where id = ?1 and field = ?2",
                    [&id, field, &value.to_string()],
                )?;
            }
            Ok(id)
        })
        .unwrap();
    let row = |device: &Device| {
        device
            .store
            .read(|r| {
                Ok(r.conn().query_row("select created, cast(doc as blob) from issues where id = ?1", [&id], |row| {
                    Ok((row.get::<_, f64>(0)?, row.get::<_, Vec<u8>>(1)?))
                })?)
            })
            .unwrap()
    };
    let words = |device: &Device| {
        device
            .store
            .read(|r| {
                let mut stmt = r.conn().prepare(
                    "select w.lexeme from find_words_issues_search_title w
                         join find_rows_issues r on r.n = w.n where r.id = ?1 order by w.lexeme",
                )?;
                let words = stmt.query_map([&id], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(words)
            })
            .unwrap()
    };
    let unupgraded_words = words(&a);
    let before = a.store.ops_since(0, 100_000).unwrap();
    a.seal_new().unwrap();
    let hello = b.hello().unwrap();
    let original = a.pack_for(&hello).unwrap();
    assert!(original.batches.iter().any(|batch| batch.peek().unwrap().scope == krnl_sync::Scope::Issues));
    assert_eq!(issue(&a, &id).unwrap()["title"], "re\0lease");
    a.close();
    a.reopen();

    assert_eq!(a.store.ops_since(0, 100_000).unwrap(), before);
    assert_eq!(a.seal_new().unwrap(), 0);
    assert_eq!(a.pack_for(&hello).unwrap().batches, original.batches);
    let replayed = b.receive(&original).unwrap();
    assert!(replayed.refused.is_empty(), "{replayed:?}");
    assert_eq!(row(&a), row(&b));
    let replayed = issue(&b, &id).unwrap();
    assert_eq!(replayed["title"], "release");
    assert_eq!(replayed["description"], json!({"lines": ["ab", "\\u0000", null]}));
    assert_ne!(words(&b), unupgraded_words);
    assert_eq!(words(&a), words(&b));
}

#[test]
fn legacy_nul_keys_are_dropped_from_values_without_losing_edits_or_the_batch_chain() {
    let mut a = owner("legacy-key");
    let b = join_direct(&a, Role::Member, "replay-key");
    let id =
        a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "before", "description": "keep me"})))).unwrap();
    send(&a, &b);
    let hello = b.hello().unwrap();

    let earlier = json!({"nested": [{"bad\0key": 1, "keep": "first"}]});
    let latest = json!({"nested": [{"bad\0key": 1, "keep": "latest", "bad": "valid"}], "also\0bad": 2});
    a.store
        .write(|w| {
            w.patch(Table::Issues, &id, obj(json!({"title": "first"})))?;
            w.patch(Table::Issues, &id, obj(json!({"description": "placeholder"})))?;
            w.conn()
                .execute("update ops set value = ?1 where seq = (select max(seq) from ops)", [earlier.to_string()])?;
            w.patch(Table::Issues, &id, obj(json!({"status": "third"})))?;
            w.conn().execute_batch(
                "delete from migrations where name = 'normalizeText/002-skip-nul-keys';
                 drop view merge_ops;
                 drop table ignored_nul_ops;",
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(a.seal_new().unwrap(), 1);
    a.store
        .write(|w| {
            w.patch(Table::Issues, &id, obj(json!({"priority": 2})))?;
            w.patch(Table::Issues, &id, obj(json!({"description": "later placeholder"})))?;
            w.conn()
                .execute("update ops set value = ?1 where seq = (select max(seq) from ops)", [latest.to_string()])?;
            let legacy = json!({"title": "first", "description": latest, "status": "third", "priority": 2});
            w.conn().execute("update issues set doc = ?2 where id = ?1", [&id, &legacy.to_string()])?;
            Ok(())
        })
        .unwrap();
    assert_eq!(a.seal_new().unwrap(), 1);
    let original = a.pack_for(&hello).unwrap();
    assert_eq!(original.batches.len(), 2);
    let history = a.store.ops_since(0, 100_000).unwrap();
    a.close();
    a.reopen();

    let mut later = original.clone();
    later.batches.remove(0);
    let waiting = b.receive(&later).unwrap();
    assert_eq!((waiting.batches, waiting.not_yet), (0, 1), "{waiting:?}");
    let report = b.receive(&original).unwrap();
    assert!(report.refused.is_empty(), "{report:?}");
    assert_eq!((report.batches, report.rows_changed, report.not_yet), (2, 5, 0), "{report:?}");
    assert_eq!(b.receive(&original).unwrap().rows_changed, 0);
    assert_eq!(b.pack_for(&hello).unwrap().batches, original.batches);
    assert_eq!(a.store.ops_since(0, 100_000).unwrap(), history);
    assert!(b.store.ops_since(0, 100_000).unwrap().0.iter().any(|op| op.value.as_ref() == Some(&latest)));
    let replayed = issue(&b, &id).unwrap();
    assert_eq!(replayed["title"], "first");
    assert_eq!(replayed["description"], json!({"nested": [{"keep": "latest", "bad": "valid"}]}));
    assert_eq!(replayed["status"], "third");
    assert_eq!(replayed["priority"], 2);
    assert_eq!(issue(&a, &id).unwrap(), replayed);
}

/// Changed batches are refused, gaps wait, and receiving the same batches twice changes nothing.
#[test]
fn batches_arriving_out_of_order_twice_or_changed_in_transit() {
    let a = owner("writer");
    let b = join_direct(&a, Role::Member, "reader");
    let id = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "one"})))).unwrap();
    a.seal_new().unwrap();
    a.store.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "two", "priority": 2})))).unwrap();
    a.seal_new().unwrap();
    let pack = a.pack_for(&b.hello().unwrap()).unwrap();
    let issues: Vec<_> =
        pack.batches.iter().filter(|x| x.peek().unwrap().scope == krnl_sync::Scope::Issues).cloned().collect();
    assert_eq!(issues.len(), 2);

    // Changed by whoever passed it on: refused, and the rows are untouched.
    let mut changed = pack.clone();
    for batch in &mut changed.batches {
        let last = batch.ct.len() - 1;
        batch.ct[last] ^= 1;
    }
    let r = b.receive(&changed).unwrap();
    assert_eq!(r.batches, 0);
    assert!(r.refused.iter().all(|why| why.contains("not signed by its author")), "{:?}", r.refused);
    assert!(issue(&b, &id).is_none());

    // The second batch alone waits for the first, so a chain is never applied with a hole in it.
    let mut part = pack.clone();
    part.batches = vec![issues[1].clone()];
    let r = b.receive(&part).unwrap();
    assert_eq!((r.batches, r.not_yet), (0, 1), "{r:?}");
    assert!(issue(&b, &id).is_none());
    part.batches = vec![issues[0].clone()];
    b.receive(&part).unwrap();
    assert_eq!(issue(&b, &id).unwrap()["title"], "one");
    // Then everything, twice.
    assert_eq!(b.receive(&pack).unwrap().batches, 1);
    assert_eq!(issue(&b, &id).unwrap()["title"], "two");
    assert_eq!(b.receive(&pack).unwrap().rows_changed, 0);
    assert_eq!(issue(&a, &id), issue(&b, &id));
}

/// A guest cannot write, and a removed member's work stops at the recorded cut on every device.
#[test]
fn every_device_refuses_a_viewers_writes_and_a_removed_members_later_writes() {
    let a = owner("admin");
    let viewer = join_direct(&a, Role::Guest, "viewer");
    let member = join_direct(&a, Role::Member, "member");
    send(&a, &viewer);
    send(&a, &member);

    viewer.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "a viewer's edit"})))).unwrap();
    let r = send(&viewer, &a);
    assert!(r.refused.iter().any(|why| why.contains("may not write")), "{r:?}");

    let kept = member.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "before removal"})))).unwrap();
    assert_eq!(send(&member, &a).batches, 1);
    a.remove(&user_of(&member)).unwrap();

    // The removed member, not knowing yet, keeps writing.
    let late = member.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "after removal"})))).unwrap();
    let r = send(&member, &a);
    assert!(r.refused.iter().any(|why| why.contains("after its author was removed")), "{r:?}");
    assert!(issue(&a, &late).is_none());
    assert_eq!(issue(&a, &kept).unwrap()["title"], "before removal", "what came before the cut stays");

    // New changes use a key the removed member never gets.
    let secret = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "after the rotation"})))).unwrap();
    let r = send(&a, &member);
    assert!(r.not_yet >= 1, "{r:?}");
    assert!(issue(&member, &secret).is_none());

    // A third device that hears it all from A ends the same as A.
    send(&a, &viewer);
    send(&member, &viewer);
    for id in [&kept, &late, &secret] {
        assert_eq!(issue(&viewer, id), issue(&a, id), "{id}");
    }
}

/// Only the joining device gets its answer, and a retry keeps the words until they have been seen.
#[test]
fn a_join_answer_goes_only_to_the_joining_device_and_the_words_survive_a_retry() {
    let a = owner("door");
    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let joiner = Device::new("sam");
    let (join, words) = joiner.join_request(&link, "Sam", "sam").unwrap();
    // The first answer is lost. The retry still has the words, which the keys cannot make again.
    let (again, words_again) = joiner.join_request(&link, "Sam", "sam").unwrap();
    assert!(words.phrase() == words_again.phrase(), "a retry returns the same recovery words");

    let stranger = Device::new("stranger");
    let user_row = krnl_core::new_id(Table::Users);
    let err = a.admit(&join, &stranger.endpoint_id(), &user_row).expect_err("a request from another device");
    assert!(err.to_string().contains("must come from the device it enrols"), "{err:#}");

    a.admit(&join, &joiner.endpoint_id(), &user_row).unwrap();
    let welcome = a.admit(&again, &joiner.endpoint_id(), &user_row).unwrap();
    joiner.accept_welcome(&link, &welcome).unwrap();
    joiner.words_shown().unwrap();
    assert!(joiner.pending_words().unwrap().is_none());

    a.remove(&user_of(&joiner)).unwrap();
    let err = a.admit(&join, &joiner.endpoint_id(), &user_row).expect_err("a retry after removal");
    assert!(err.to_string().contains("already been used"), "{err:#}");
}

/// Concurrent removals leave a member waiting until an admin makes a key both removed people lack.
#[test]
fn after_two_admins_remove_two_people_at_once_no_one_seals_under_a_key_either_can_open() {
    let a = owner("owner");
    let b = join_direct(&a, Role::Admin, "admin");
    let r = join_direct(&a, Role::Member, "first-to-go");
    let s = join_direct(&a, Role::Member, "second-to-go");
    let m = join_direct(&a, Role::Member, "stays");
    for p in [&b, &r, &s, &m] {
        send(&a, p);
    }
    a.remove(&user_of(&r)).unwrap();
    b.remove(&user_of(&s)).unwrap();
    send(&a, &b);
    send(&b, &a);
    send(&a, &m);

    let id = m.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "after both removals"})))).unwrap();
    assert_eq!(m.seal_new().unwrap(), 0, "no key yet that both removed people lack");

    a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "from the owner"})))).unwrap();
    assert_eq!(a.seal_new().unwrap(), 1);
    send(&a, &m);
    assert_eq!(send(&m, &a).batches, 1);
    assert_eq!(issue(&a, &id).unwrap()["title"], "after both removals");
    for gone in [&r, &s] {
        let rep = send(&m, gone);
        assert!(rep.not_yet >= 1, "{rep:?}");
        assert!(issue(gone, &id).is_none());
    }
}

/// A removed device's copied database cannot replace the batch chain named by its removal.
#[test]
fn a_removed_device_cannot_slip_in_another_version_of_its_earlier_work() {
    let a = owner("keeper");
    let viewer = join_direct(&a, Role::Guest, "late-viewer");
    let mut member = join_direct(&a, Role::Member, "forker");
    send(&a, &viewer);
    send(&a, &member);
    let id = member.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "the real first"})))).unwrap();
    member.close();
    let copy = member.copy("forker-copy");
    member.reopen();

    member.seal_new().unwrap();
    member.store.write(|w| w.patch(Table::Issues, &id, obj(json!({"status": "todo"})))).unwrap();
    member.seal_new().unwrap();
    assert_eq!(send(&member, &a).batches, 2);
    a.remove(&user_of(&member)).unwrap();

    let mut log_only = a.pack_for(&viewer.hello().unwrap()).unwrap();
    log_only.batches.clear();
    viewer.receive(&log_only).unwrap();

    copy.store.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "a rewritten first"})))).unwrap();
    let r = send(&copy, &viewer);
    assert_eq!(r.batches, 0, "{r:?}");
    assert!(issue(&viewer, &id).is_none());

    assert_eq!(send(&a, &viewer).batches, 2);
    assert_eq!(issue(&viewer, &id), issue(&a, &id));
    assert_eq!(issue(&viewer, &id).unwrap()["title"], "the real first");
}

/// A removed person gets no answer when they retry another member's join with their own card.
#[test]
fn a_removed_person_cannot_ask_again_in_a_members_name() {
    let a = owner("gate");
    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let member = Device::new("vic");
    let (join, _) = member.join_request(&link, "Vic", "vic").unwrap();
    let user_row = krnl_core::new_id(Table::Users);
    a.admit(&join, &member.endpoint_id(), &user_row).unwrap();
    let gone = join_direct(&a, Role::Member, "gone");
    a.remove(&user_of(&gone)).unwrap();
    let mut forged = join;
    forged.device = SignedCard::of(a.state().unwrap().devices[&gone.device.id()].card.clone(), &gone.device);
    let err = a.admit(&forged, &gone.endpoint_id(), &user_row).expect_err("a retry from a removed person's device");
    assert!(err.to_string().contains("already been used"), "{err:#}");
}

/// A member with an incomplete key record still waits for a key made after the removal.
#[test]
fn a_key_made_before_a_removal_is_never_used_after_it_even_without_every_record() {
    let a = owner("head");
    let b = join_direct(&a, Role::Admin, "deputy");
    let m = join_direct(&a, Role::Member, "member");
    send(&a, &b);
    send(&a, &m);
    let r = join_direct(&b, Role::Member, "leaver");
    send(&b, &a);
    a.remove(&user_of(&r)).unwrap();

    let mut log_only = a.pack_for(&m.hello().unwrap()).unwrap();
    log_only.keys.clear();
    log_only.batches.clear();
    m.receive(&log_only).unwrap();
    let id = m.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "after the removal"})))).unwrap();
    assert_eq!(m.seal_new().unwrap(), 0, "the only key it holds was made before the removal");

    send(&a, &m);
    assert_eq!(m.seal_new().unwrap(), 1);
    assert_eq!(send(&m, &a).batches, 1);
    assert_eq!(issue(&a, &id).unwrap()["title"], "after the removal");
    let rep = send(&m, &r);
    assert!(rep.not_yet >= 1 && issue(&r, &id).is_none(), "{rep:?}");
}

/// A newcomer admitted by an admin who has not heard of a new key receives it through the owner.
#[test]
fn a_key_reaches_a_newcomer_admitted_before_it_was_made() {
    let a = owner("first");
    let b = join_direct(&a, Role::Admin, "second");
    let x = join_direct(&a, Role::Member, "leaving");
    send(&a, &b);
    a.remove(&user_of(&x)).unwrap();
    let id = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "under the new key"})))).unwrap();
    assert_eq!(a.seal_new().unwrap(), 1);

    let newcomer = join_direct(&b, Role::Member, "newcomer");
    send(&b, &a);
    let rep = send(&a, &newcomer);
    assert_eq!(issue(&newcomer, &id).unwrap()["title"], "under the new key", "{rep:?}");
}

#[test]
fn a_logged_change_whose_value_does_not_read_is_refused_not_sealed_as_a_clear() {
    let a = owner("unreadable-value");
    let b = join_direct(&a, Role::Member, "unreadable-peer");
    let id = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "keep me"})))).unwrap();
    send(&a, &b);
    a.store
        .write(|w| {
            w.patch(Table::Issues, &id, obj(json!({"title": "newer"})))?;
            w.conn().execute("update ops set value = '{ damaged' where seq = (select max(seq) from ops)", [])?;
            Ok(())
        })
        .unwrap();
    // Sealed as no value, every peer would clear the title.
    let err = a.seal_new().expect_err("a change whose value does not read is not sealed");
    assert!(format!("{err:#}").contains("Conversion error"), "{err:#}");
    b.receive(&a.pack_for(&b.hello().unwrap()).unwrap()).unwrap();
    assert_eq!(issue(&b, &id).unwrap()["title"], "keep me");
}
