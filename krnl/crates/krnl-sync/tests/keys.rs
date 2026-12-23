use std::collections::BTreeMap;

use krnl_identity::log::testkit::{new_device, person, removal, Log};
use krnl_identity::{Body, DeviceId, DeviceKeys, Domain, Entry, Hash32, Role, SignedCard, State};
use krnl_sync::keys::{unwrap_key, wrap_key};
use krnl_sync::{KeyView, Made, Scope, ScopeKey, SignedKeyRecord};

const SCOPE: Scope = Scope::Issues;

fn opened(log: &Log) -> BTreeMap<Hash32, Entry> {
    log.entries.iter().map(|e| (e.hash(), e.open().unwrap())).collect()
}

fn view(state: &State, opened: &BTreeMap<Hash32, Entry>, records: &[SignedKeyRecord], me: &DeviceId) -> KeyView {
    let records = records.iter().map(|r| r.open().unwrap()).collect::<Vec<_>>();
    KeyView::of(state, opened, &records, me).unwrap()
}

fn held(view: &KeyView, device: &DeviceKeys) -> Vec<ScopeKey> {
    view.mine
        .iter()
        .map(|record| {
            let (scope, key) = unwrap_key(record, device).unwrap().unwrap();
            assert_eq!(scope, SCOPE);
            key
        })
        .collect()
}

/// An owner's new key reaches every live device; a member's new key is left out of the view.
#[test]
fn a_key_an_admin_made_seals_and_a_members_new_key_does_not_count() {
    let owner = person("Rohan");
    let alex = person("Alex");
    let mut log = Log::new(&owner);
    log.admit(&owner, &alex, Role::Member);
    let state = log.state();
    let entries = opened(&log);
    let key = ScopeKey::create(1);
    let mut records = vec![wrap_key(&state, SCOPE, &key, Made::New, state.sealing_to(), &owner.device).unwrap()];
    for device in [&owner.device, &alex.device] {
        assert!(state.live_device(&device.id()).is_some());
        let view = view(&state, &entries, &records, &device.id());
        let held = held(&view, device);
        assert_eq!(held.len(), 1);
        assert_eq!(view.current(SCOPE, &state, &held).map(|k| k.id), Some(key.id));
    }

    let members_key = ScopeKey::create(2);
    records.push(wrap_key(&state, SCOPE, &members_key, Made::New, state.sealing_to(), &alex.device).unwrap());
    let view = view(&state, &entries, &records, &alex.device.id());
    assert!(!view.mine.iter().any(|r| r.key == members_key.id));
    assert!(view.current(SCOPE, &state, [&members_key]).is_none());
    let held = held(&view, &alex.device);
    assert_eq!(view.current(SCOPE, &state, &held).map(|k| k.id), Some(key.id));
}

/// A member's pass reaches Kim; an admin still finds Kim lacking and repairs the key's holding.
#[test]
fn a_key_passed_on_by_a_member_opens_but_does_not_make_a_key_held() {
    let owner = person("Rohan");
    let alex = person("Alex");
    let kim = person("Kim");
    let mut log = Log::new(&owner);
    log.admit(&owner, &alex, Role::Member);
    let before = log.state();
    let key = ScopeKey::create(1);
    let mut records = vec![wrap_key(&before, SCOPE, &key, Made::New, before.sealing_to(), &owner.device).unwrap()];
    let before_view = view(&before, &opened(&log), &records, &owner.device.id());
    let before_held = held(&before_view, &owner.device);
    assert_eq!(before_view.current(SCOPE, &before, &before_held).map(|k| k.id), Some(key.id));

    log.admit(&owner, &kim, Role::Member);
    let state = log.state();
    let entries = opened(&log);
    let alex_view = view(&state, &entries, &records, &alex.device.id());
    let alex_held = held(&alex_view, &alex.device);
    assert!(alex_view.current(SCOPE, &state, &alex_held).is_none());
    let lacking = alex_view.lacking(SCOPE, &key.id, &state);
    assert_eq!(lacking.iter().map(|(d, _)| **d).collect::<Vec<_>>(), vec![kim.device.id()]);
    records.push(wrap_key(&state, SCOPE, &key, Made::PassedOn, lacking, &alex.device).unwrap());
    let kim_view = view(&state, &entries, &records, &kim.device.id());
    let kim_held = held(&kim_view, &kim.device);
    assert_eq!(kim_held.len(), 1);
    assert_eq!(kim_held[0].id, key.id);
    assert!(kim_view.current(SCOPE, &state, &kim_held).is_none());

    let alex_after = view(&state, &entries, &records, &alex.device.id());
    assert!(alex_after.lacking(SCOPE, &key.id, &state).is_empty());
    let owner_view = view(&state, &entries, &records, &owner.device.id());
    let owner_held = held(&owner_view, &owner.device);
    assert!(owner_view.current(SCOPE, &state, &owner_held).is_none());
    let lacking = owner_view.lacking(SCOPE, &key.id, &state);
    assert_eq!(lacking.iter().map(|(d, _)| **d).collect::<Vec<_>>(), vec![kim.device.id()]);
    records.push(wrap_key(&state, SCOPE, &key, Made::PassedOn, lacking, &owner.device).unwrap());
    for device in [&owner.device, &alex.device, &kim.device] {
        let view = view(&state, &entries, &records, &device.id());
        let held = held(&view, device);
        assert_eq!(view.current(SCOPE, &state, &held).map(|k| k.id), Some(key.id));
        assert!(view.lacking(SCOPE, &key.id, &state).is_empty());
    }
}

/// Enrolling a member's phone leaves the laptop's key usable, and a member can pass it to the phone.
#[test]
fn a_new_device_of_a_member_does_not_stop_sealing() {
    let owner = person("Rohan");
    let alex = person("Alex");
    let phone = new_device();
    let mut log = Log::new(&owner);
    log.admit(&owner, &alex, Role::Member);
    let before = log.state();
    let key = ScopeKey::create(1);
    let mut records = vec![wrap_key(&before, SCOPE, &key, Made::New, before.sealing_to(), &owner.device).unwrap()];
    log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
    let state = log.state();
    assert!(state.live_device(&phone.id()).is_some());
    let entries = opened(&log);
    let alex_view = view(&state, &entries, &records, &alex.device.id());
    let alex_held = held(&alex_view, &alex.device);
    assert_eq!(alex_view.current(SCOPE, &state, &alex_held).map(|k| k.id), Some(key.id));
    let lacking = alex_view.lacking(SCOPE, &key.id, &state);
    assert_eq!(lacking.iter().map(|(d, _)| **d).collect::<Vec<_>>(), vec![phone.id()]);
    records.push(wrap_key(&state, SCOPE, &key, Made::PassedOn, lacking, &alex.device).unwrap());
    let phone_view = view(&state, &entries, &records, &phone.id());
    let phone_held = held(&phone_view, &phone);
    assert_eq!(phone_held.len(), 1);
    assert_eq!(phone_held[0].id, key.id);
    assert_eq!(phone_view.current(SCOPE, &state, &phone_held).map(|k| k.id), Some(key.id));
    assert!(phone_view.lacking(SCOPE, &key.id, &state).is_empty());
}

/// Removing a person or their sole device requires a new key, even with incomplete old records.
#[test]
fn a_key_made_before_a_removal_is_never_used_after_it() {
    for remove_person in [true, false] {
        let owner = person("Rohan");
        let alex = person("Alex");
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Member);
        let before = log.state();
        let first = ScopeKey::create(1);
        let mut records =
            vec![wrap_key(&before, SCOPE, &first, Made::New, before.sealing_to(), &owner.device).unwrap()];
        let owner_only = wrap_key(
            &before,
            SCOPE,
            &first,
            Made::New,
            before.sealing_to().filter(|(d, _)| **d == owner.device.id()),
            &owner.device,
        )
        .unwrap();
        let removal =
            if remove_person { removal(&alex) } else { Body::RemoveDevice { device: alex.device.id(), cuts: vec![] } };
        log.add(&owner, removal);
        let state = log.state();
        assert!(state.live_device(&alex.device.id()).is_none());
        let entries = opened(&log);
        let old_view = view(&state, &entries, &records, &owner.device.id());
        let old_held = held(&old_view, &owner.device);
        assert!(old_view.current(SCOPE, &state, &old_held).is_none());
        assert!(old_view.lacking(SCOPE, &first.id, &state).iter().all(|(d, _)| **d != alex.device.id()));

        let incomplete_view = view(&state, &entries, &[owner_only], &owner.device.id());
        let incomplete_held = held(&incomplete_view, &owner.device);
        assert_eq!(incomplete_held.len(), 1);
        assert!(incomplete_view.current(SCOPE, &state, &incomplete_held).is_none());
        assert!(incomplete_view.lacking(SCOPE, &first.id, &state).is_empty());

        let second = ScopeKey::create(2);
        records.push(wrap_key(&state, SCOPE, &second, Made::New, state.sealing_to(), &owner.device).unwrap());
        let new_view = view(&state, &entries, &records, &owner.device.id());
        let new_held = held(&new_view, &owner.device);
        assert_eq!(new_view.current(SCOPE, &state, &new_held).map(|k| k.id), Some(second.id));
        assert!(new_view.lacking(SCOPE, &second.id, &state).is_empty());
    }
}

/// A removed admin's earlier record remains readable by Kim but cannot keep its key usable.
#[test]
fn a_record_by_an_admin_removed_since_still_opens_what_it_sealed_but_no_longer_counts_as_held() {
    let owner = person("Rohan");
    let alex = person("Alex");
    let kim = person("Kim");
    let mut log = Log::new(&owner);
    log.admit(&owner, &alex, Role::Member);
    log.admit(&owner, &kim, Role::Member);
    log.add(&owner, Body::SetRole { user: alex.keys.id(), role: Role::Admin });
    let before = log.state();
    let key = ScopeKey::create(1);
    let records = [wrap_key(&before, SCOPE, &key, Made::New, before.sealing_to(), &alex.device).unwrap()];
    let before_view = view(&before, &opened(&log), &records, &kim.device.id());
    let before_held = held(&before_view, &kim.device);
    assert_eq!(before_view.current(SCOPE, &before, &before_held).map(|k| k.id), Some(key.id));

    log.add(&owner, removal(&alex));
    let state = log.state();
    let view = view(&state, &opened(&log), &records, &kim.device.id());
    assert_eq!(view.mine.len(), 1);
    assert_eq!(view.mine[0].by, alex.device.id());
    let held = held(&view, &kim.device);
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].id, key.id);
    assert!(view.current(SCOPE, &state, &held).is_none());
}

/// Two keys at one log state choose the lower id; a higher version takes precedence over both.
#[test]
fn the_highest_version_seals_and_of_two_at_once_the_lower_id() {
    let owner = person("Rohan");
    let log = Log::new(&owner);
    let state = log.state();
    let entries = opened(&log);
    let first = ScopeKey::create(1);
    let second = ScopeKey::create(1);
    let mut records = vec![
        wrap_key(&state, SCOPE, &first, Made::New, state.sealing_to(), &owner.device).unwrap(),
        wrap_key(&state, SCOPE, &second, Made::New, state.sealing_to(), &owner.device).unwrap(),
    ];
    let first_view = view(&state, &entries, &records, &owner.device.id());
    let mut first_held = held(&first_view, &owner.device);
    let expected = first.id.min(second.id);
    assert_eq!(first_view.current(SCOPE, &state, &first_held).map(|k| k.id), Some(expected));
    first_held.reverse();
    assert_eq!(first_view.current(SCOPE, &state, &first_held).map(|k| k.id), Some(expected));

    let third = ScopeKey::create(2);
    records.push(wrap_key(&state, SCOPE, &third, Made::New, state.sealing_to(), &owner.device).unwrap());
    let view = view(&state, &entries, &records, &owner.device.id());
    let held = held(&view, &owner.device);
    assert_eq!(view.current(SCOPE, &state, &held).map(|k| k.id), Some(third.id));
}

/// Recipient and version changes cannot open a seal, and altered signatures or extra bytes fail.
#[test]
fn a_sealed_key_opens_only_where_it_was_sealed_to_and_only_as_itself() {
    let owner = person("Rohan");
    let alex = person("Alex");
    let outsider = new_device();
    let mut log = Log::new(&owner);
    log.admit(&owner, &alex, Role::Member);
    let state = log.state();
    let key = ScopeKey::create(1);
    let signed = wrap_key(&state, SCOPE, &key, Made::New, state.sealing_to(), &owner.device).unwrap();
    let view = view(&state, &opened(&log), std::slice::from_ref(&signed), &alex.device.id());
    let held = held(&view, &alex.device);
    assert_eq!(view.current(SCOPE, &state, &held).map(|k| k.id), Some(key.id));
    let mut record = signed.open().unwrap();
    assert!(unwrap_key(&record, &outsider).unwrap().is_none());
    record.version += 1;
    assert!(unwrap_key(&record, &alex.device).is_err());

    let mut flipped = signed.clone();
    flipped.sig.0[0] ^= 1;
    assert!(flipped.open().is_err());
    let mut wrong_signer = signed.clone();
    wrong_signer.sig = alex.device.sign(Domain::KeyRecord, &wrong_signer.bytes);
    assert!(wrong_signer.open().is_err());
    let mut appended = signed;
    appended.bytes.push(0);
    appended.sig = owner.device.sign(Domain::KeyRecord, &appended.bytes);
    assert!(appended.open().is_err());
}

/// A key record stays out of the view until the log entry named by its heads arrives.
#[test]
fn a_record_waits_for_the_entries_it_follows() {
    let owner = person("Rohan");
    let alex = person("Alex");
    let mut log = Log::new(&owner);
    log.admit(&owner, &alex, Role::Member);
    let state = log.state();
    let key = ScopeKey::create(1);
    let records = [wrap_key(&state, SCOPE, &key, Made::New, state.sealing_to(), &owner.device).unwrap()];
    let mut entries = opened(&log);
    let head = state.heads[0];
    assert!(records[0].open().unwrap().log_heads.contains(&head));
    let missing = entries.remove(&head).unwrap();
    let waiting_view = view(&state, &entries, &records, &owner.device.id());
    assert!(waiting_view.mine.is_empty());
    assert!(waiting_view.current(SCOPE, &state, [&key]).is_none());

    entries.insert(head, missing);
    let ready_view = view(&state, &entries, &records, &owner.device.id());
    let held = held(&ready_view, &owner.device);
    assert_eq!(held.len(), 1);
    assert_eq!(ready_view.current(SCOPE, &state, &held).map(|k| k.id), Some(key.id));
}

/// A removal voided since (its admin made a member at the same time) and a later one: between the
/// two the device was live and a key made after the first may have reached it, so that key is never
/// used once the second removal is in (review-309).
#[test]
fn a_key_made_after_a_removal_voided_since_is_never_used_after_the_next_removal() {
    let owner = person("Rohan");
    let admin = person("Alex");
    let gone = person("Sam");
    let mut log = Log::new(&owner);
    log.admit(&owner, &admin, Role::Admin);
    log.admit(&owner, &gone, Role::Member);
    let heads = log.state().heads;
    log.write(&admin, heads.clone(), 1_000, removal(&gone));
    let then = log.state();
    assert!(then.live_device(&gone.device.id()).is_none());
    let key = ScopeKey::create(1);
    let records = vec![wrap_key(&then, SCOPE, &key, Made::New, then.sealing_to(), &owner.device).unwrap()];

    log.write(&owner, heads, 1_001, Body::SetRole { user: admin.keys.id(), role: Role::Member });
    let voided = log.state();
    assert!(voided.live_device(&gone.device.id()).is_some(), "the admin's removal is void");
    let entries = opened(&log);
    let live_view = view(&voided, &entries, &records, &owner.device.id());
    assert!(
        live_view.lacking(SCOPE, &key.id, &voided).iter().any(|(d, _)| **d == gone.device.id()),
        "while the removal is void, passing the key on reaches the device"
    );

    log.add(&owner, removal(&gone));
    let now = log.state();
    assert!(now.live_device(&gone.device.id()).is_none());
    let entries = opened(&log);
    let now_view = view(&now, &entries, &records, &owner.device.id());
    let now_held = held(&now_view, &owner.device);
    assert!(now_view.current(SCOPE, &now, &now_held).is_none(), "the key may have reached the removed device");
}

/// An admission voided since (its admin made a member at the same time): until the voiding arrived
/// the device was live, and a member may have passed it a key made before, so that key is never
/// used once the voiding is in, though the device is in no state at all (review-309's fix-check).
#[test]
fn a_key_made_before_an_admission_voided_since_is_never_used_after_it() {
    let owner = person("Rohan");
    let admin = person("Alex");
    let member = person("Kim");
    let voided = person("Sam");
    let mut log = Log::new(&owner);
    log.admit(&owner, &admin, Role::Admin);
    log.admit(&owner, &member, Role::Member);
    let then = log.state();
    let key = ScopeKey::create(1);
    let records = vec![wrap_key(&then, SCOPE, &key, Made::New, then.sealing_to(), &owner.device).unwrap()];
    let entries = opened(&log);
    let view_then = view(&then, &entries, &records, &owner.device.id());
    let held_then = held(&view_then, &owner.device);
    assert_eq!(view_then.current(SCOPE, &then, &held_then).map(|k| k.id), Some(key.id));

    let heads = then.heads.clone();
    log.admit_after(heads.clone(), 1_000, &admin, &voided, Role::Member);
    log.write(&owner, heads, 1_001, Body::SetRole { user: admin.keys.id(), role: Role::Member });
    let now = log.state();
    assert!(!now.devices.contains_key(&voided.device.id()), "the admission is void");
    let entries = opened(&log);
    let now_view = view(&now, &entries, &records, &owner.device.id());
    let now_held = held(&now_view, &owner.device);
    assert!(now_view.current(SCOPE, &now, &now_held).is_none(), "the key may have reached the voided device");
}
