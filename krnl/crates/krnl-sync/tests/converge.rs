//! Devices that share a workspace with no server: they pair by invite link, exchange sealed
//! batches, edit while apart and end with the same rows.

use std::sync::Arc;
use std::time::Duration;

use krnl_core::Table;
use krnl_sync::{InviteLink, Net, Node, Profile, Role};
use serde_json::{json, Map, Value};

fn dir(name: &str) -> std::path::PathBuf {
    let d = std::env::temp_dir().join(format!("krnl-sync-it-{}-{name}-{}", std::process::id(), rand::random::<u32>()));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn obj(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}

fn issue(p: &Profile, id: &str) -> Option<Map<String, Value>> {
    p.store.read(|r| r.get(Table::Issues, id)).unwrap()
}

fn owner(name: &str) -> Arc<Profile> {
    let p = Profile::open(&dir(name)).unwrap();
    p.create_workspace("KRNL", "Rohit", name, None).unwrap();
    Arc::new(p)
}

/// Join without a network: the joiner's request handed straight to a member device.
fn join_direct(member: &Profile, role: Role, name: &str) -> Arc<Profile> {
    let link = member.invite(role, 600_000, None).unwrap();
    let joiner = Profile::open(&dir(name)).unwrap();
    let (join, words) = joiner.join_request(&link, name, name).unwrap();
    assert!(words.is_some());
    let welcome = member.admit(&join, &joiner.endpoint_id()).unwrap();
    joiner.accept_welcome(&link, &welcome).unwrap();
    Arc::new(joiner)
}

/// `to` takes in everything `from` has that it lacks.
fn send(from: &Profile, to: &Profile) -> krnl_sync::Report {
    from.seal_new().unwrap();
    to.receive(&from.pack_for(&to.hello().unwrap()).unwrap()).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn two_profiles_pair_by_invite_link_edit_apart_and_converge_over_iroh() {
    let a = owner("rog");
    let node_a = Node::start(a.clone(), Net::Loopback).await.unwrap();
    let link = InviteLink::parse(&a.invite(Role::Member, 600_000, None).unwrap().encode()).unwrap();

    let b = Arc::new(Profile::open(&dir("macbook")).unwrap());
    let node_b = Node::start(b.clone(), Net::Loopback).await.unwrap();
    let words = node_b.join(&link, "Alex", "macbook", Some(node_a.addr())).await.unwrap().unwrap();
    assert_eq!(words.phrase().split(' ').count(), 24);
    // Joining again after being admitted only catches up, and the words still come back.
    let again = node_b.join(&link, "Alex", "macbook", Some(node_a.addr())).await.unwrap();
    assert_eq!(again.unwrap().phrase(), words.phrase());
    let alex = b.user().unwrap().unwrap().id();
    assert_eq!(a.state().unwrap().member(&alex).unwrap().role, Role::Member, "the owner's device admitted Alex");

    // The same link a second time, from someone else, is refused.
    let eve = Arc::new(Profile::open(&dir("eve")).unwrap());
    let node_e = Node::start(eve.clone(), Net::Loopback).await.unwrap();
    let refused = node_e.join(&link, "Eve", "eve", Some(node_a.addr())).await.err().expect("a second use of the link");
    assert!(refused.to_string().contains("already been used"), "{refused:#}");

    let id = a
        .store
        .write(|w| w.insert(Table::Issues, obj(json!({"title": "Ship it", "status": "todo", "priority": 3}))))
        .unwrap();
    node_b.sync_with(node_a.addr()).await.unwrap();
    assert_eq!(issue(&b, &id).unwrap()["title"], "Ship it");

    // Apart: no sync while both edit the same issue.
    a.store.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "Ship it on Friday"})))).unwrap();
    tokio::time::sleep(Duration::from_millis(3)).await;
    b.store.write(|w| w.patch(Table::Issues, &id, obj(json!({"status": "in_progress"})))).unwrap();
    tokio::time::sleep(Duration::from_millis(3)).await;
    b.store.write(|w| w.patch(Table::Issues, &id, obj(json!({"title": "Ship it on Monday"})))).unwrap();
    let b_only = b.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "Written on the train"})))).unwrap();

    let (got, sent) = node_b.sync_with(node_a.addr()).await.unwrap();
    assert!(got.batches >= 1 && sent.batches >= 1, "{got:?} {sent:?}");
    let (again, _) = node_a.sync_with(node_b.addr()).await.unwrap();
    assert_eq!(again.rows_changed, 0, "a second round changes nothing");

    let on_a = issue(&a, &id).unwrap();
    assert_eq!(on_a, issue(&b, &id).unwrap());
    assert_eq!(on_a["title"], "Ship it on Monday");
    assert_eq!(on_a["status"], "in_progress");
    assert_eq!(on_a["priority"], 3);
    assert_eq!(issue(&a, &b_only).unwrap()["title"], "Written on the train");

    for n in [node_a, node_b, node_e] {
        n.shutdown().await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_third_device_catches_up_through_a_member_while_the_author_is_away() {
    let a = owner("author");
    let b = join_direct(&a, Role::Member, "always-on");
    let c = join_direct(&a, Role::Member, "late");
    // B and C learn of each other through A's log.
    send(&a, &b);
    send(&a, &c);

    let node_a = Node::start(a.clone(), Net::Loopback).await.unwrap();
    let node_b = Node::start(b.clone(), Net::Loopback).await.unwrap();
    let id = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "Written before the flight"})))).unwrap();
    node_a.sync_with(node_b.addr()).await.unwrap();
    node_a.shutdown().await.unwrap();

    let node_c = Node::start(c.clone(), Net::Loopback).await.unwrap();
    let (got, _) = node_c.sync_with(node_b.addr()).await.unwrap();
    assert!(got.batches >= 1, "{got:?}");
    assert_eq!(issue(&c, &id).unwrap()["title"], "Written before the flight", "C has A's change, passed on by B");
    node_b.shutdown().await.unwrap();
    node_c.shutdown().await.unwrap();
}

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

#[test]
fn every_device_refuses_a_viewers_writes_and_a_removed_members_later_writes() {
    let a = owner("admin");
    let viewer = join_direct(&a, Role::Viewer, "viewer");
    let member = join_direct(&a, Role::Member, "member");
    send(&a, &viewer);
    send(&a, &member);

    viewer.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "a viewer's edit"})))).unwrap();
    let r = send(&viewer, &a);
    assert!(r.refused.iter().any(|why| why.contains("viewer")), "{r:?}");

    let kept = member.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "before removal"})))).unwrap();
    assert_eq!(send(&member, &a).batches, 1);
    a.remove(&member.user().unwrap().unwrap().id()).unwrap();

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

/// The join answer goes only to the device the request enrols; a retry, as long as the person is
/// in, gets the same answer; and the recovery words survive a join that fails before they are shown.
#[test]
fn a_join_answer_goes_only_to_the_joining_device_and_the_words_survive_a_retry() {
    let a = owner("door");
    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let joiner = Profile::open(&dir("sam")).unwrap();
    let (join, words) = joiner.join_request(&link, "Sam", "sam").unwrap();
    // The first answer is lost. The retry still has the words, which the keys cannot make again.
    let (again, words_again) = joiner.join_request(&link, "Sam", "sam").unwrap();
    assert_eq!(words.unwrap().phrase(), words_again.unwrap().phrase());

    let stranger = Profile::open(&dir("stranger")).unwrap();
    let err = a.admit(&join, &stranger.endpoint_id()).expect_err("a request from another device");
    assert!(err.to_string().contains("must come from the device it enrols"), "{err:#}");

    a.admit(&join, &joiner.endpoint_id()).unwrap();
    let welcome = a.admit(&again, &joiner.endpoint_id()).unwrap();
    joiner.accept_welcome(&link, &welcome).unwrap();
    joiner.words_shown().unwrap();
    assert!(joiner.pending_words().unwrap().is_none());

    a.remove(&joiner.user().unwrap().unwrap().id()).unwrap();
    let err = a.admit(&join, &joiner.endpoint_id()).expect_err("a retry after removal");
    assert!(err.to_string().contains("already been used"), "{err:#}");
}

/// Two admins apart each remove someone. Every key either made was made before it heard of the
/// other removal, so each is one a removed person can open: no device seals under them. A member
/// keeps its change until an admin's device makes a key for the people left.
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
    a.remove(&r.user().unwrap().unwrap().id()).unwrap();
    b.remove(&s.user().unwrap().unwrap().id()).unwrap();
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

fn copy_dir(from: &std::path::Path, to: &std::path::Path) {
    for f in std::fs::read_dir(from).unwrap() {
        let f = f.unwrap();
        std::fs::copy(f.path(), to.join(f.file_name())).unwrap();
    }
}

/// A removed person's device kept a copy of itself from before its first batch and seals a
/// different first batch from it. A device that has the removal but not the real batches does not
/// take the other version, because it is not on the chain the removal recorded.
#[test]
fn a_removed_device_cannot_slip_in_another_version_of_its_earlier_work() {
    let a = owner("keeper");
    let viewer = join_direct(&a, Role::Viewer, "late-viewer");
    let member = join_direct(&a, Role::Member, "forker");
    send(&a, &viewer);
    send(&a, &member);
    let id = member.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "the real first"})))).unwrap();
    let member_dir = member.dir.clone();
    drop(member);
    let copy_at = dir("forker-copy");
    copy_dir(&member_dir, &copy_at);
    let member = Profile::open(&member_dir).unwrap();
    let copy = Profile::open(&copy_at).unwrap();

    member.seal_new().unwrap();
    member.store.write(|w| w.patch(Table::Issues, &id, obj(json!({"status": "todo"})))).unwrap();
    member.seal_new().unwrap();
    assert_eq!(send(&member, &a).batches, 2);
    a.remove(&member.user().unwrap().unwrap().id()).unwrap();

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

/// A removed person asks again on their own old device, in the name of a current member who joined
/// with the same kind of request. They get nothing.
#[test]
fn a_removed_person_cannot_ask_again_in_a_members_name() {
    let a = owner("gate");
    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let member = Profile::open(&dir("vic")).unwrap();
    let (join, _) = member.join_request(&link, "Vic", "vic").unwrap();
    a.admit(&join, &member.endpoint_id()).unwrap();
    let gone = join_direct(&a, Role::Member, "gone");
    a.remove(&gone.user().unwrap().unwrap().id()).unwrap();
    let mut forged = join.clone();
    forged.device = a.state().unwrap().devices[&gone.device.id()].clone();
    let err = a.admit(&forged, &gone.endpoint_id()).expect_err("a retry from a removed person's device");
    assert!(err.to_string().contains("already been used"), "{err:#}");
}

/// A member hears of a removal, but not of the record by which another admin passed the old key to
/// the person removed. It still seals nothing under a key made before the removal, and seals as soon
/// as the key made after it arrives.
#[test]
fn a_key_made_before_a_removal_is_never_used_after_it_even_without_every_record() {
    let a = owner("head");
    let b = join_direct(&a, Role::Admin, "deputy");
    let m = join_direct(&a, Role::Member, "member");
    send(&a, &b);
    send(&a, &m);
    let r = join_direct(&b, Role::Member, "leaver");
    send(&b, &a);
    a.remove(&r.user().unwrap().unwrap().id()).unwrap();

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

/// One admin's device admits someone before it hears of a key another admin made. The key reaches
/// the newcomer once a device that holds it hears of them, so they can read what was sealed under it.
#[test]
fn a_key_reaches_a_newcomer_admitted_before_it_was_made() {
    let a = owner("first");
    let b = join_direct(&a, Role::Admin, "second");
    let x = join_direct(&a, Role::Member, "leaving");
    send(&a, &b);
    a.remove(&x.user().unwrap().unwrap().id()).unwrap();
    let id = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "under the new key"})))).unwrap();
    assert_eq!(a.seal_new().unwrap(), 1);

    let newcomer = join_direct(&b, Role::Member, "newcomer");
    send(&b, &a);
    let rep = send(&a, &newcomer);
    assert_eq!(issue(&newcomer, &id).unwrap()["title"], "under the new key", "{rep:?}");
}
