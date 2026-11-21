#![cfg(feature = "testkit")]

use krnl_identity::log::testkit::{new_device, person, Log};
use krnl_identity::log::MAX_PARENTS;
use krnl_identity::{replay, Body, Role, SignedCard};

#[test]
fn merges_follow_both_the_signers_admission_and_its_separate_enrolment() {
    let owner = person("Owner");
    let member = person("Member");
    let signer = new_device();
    let joining = new_device();
    let mut log = Log::new(&owner);
    let genesis = log.ws.0;
    let admission = log.admit_after(vec![genesis], 5_000, &owner, &member, Role::Member);
    let card = SignedCard::new(&signer, member.keys.id(), "Second device");
    let enrolment = log.write(&member, vec![admission], 5_002, Body::EnrolDevice { device: card });
    assert_ne!(admission, enrolment);

    // None of these heads follows the member's admission or enrolment. They sort ahead of the
    // enrolment head, so it cannot accidentally supply the ancestry to the first merge.
    for i in 0..=MAX_PARENTS {
        log.write(&owner, vec![genesis], 1_000 + i as u64, Body::Merge);
    }
    let before = log.state();
    assert!(before.refused.is_empty(), "{:?}", before.refused);
    assert_eq!(before.members[&member.keys.id()].admitted_by, admission);
    assert_eq!(before.devices[&signer.id()].enrolled_by, enrolment);
    assert!(before.heads.len() > MAX_PARENTS);

    let following = before.follow_all(&signer, 6_000);
    assert!(following.merges.len() >= 2);
    let mut covered = std::collections::BTreeSet::new();
    for signed in &following.merges {
        let merge = signed.open().unwrap();
        assert_eq!(merge.body, Body::Merge);
        assert!(merge.parents.len() <= MAX_PARENTS);
        assert!(merge.parents.contains(&admission), "merge omitted the person's admission");
        assert!(merge.parents.contains(&enrolment), "merge omitted the signer's enrolment");
        covered.extend(merge.parents);
    }
    assert!(before.heads.iter().all(|head| covered.contains(head)));
    log.entries.extend(following.merges);
    let card = SignedCard::new(&joining, member.keys.id(), "Joining device");
    let final_entry = log.write_with(&signer, following.parents, 6_001, Body::EnrolDevice { device: card });

    for _ in 0..2 {
        let after = replay(&log.ws, &log.entries).unwrap();
        assert!(after.refused.is_empty(), "{:?}", after.refused);
        assert!(after.waiting.is_empty(), "{:?}", after.waiting);
        assert_eq!(after.heads, [final_entry]);
        let (device, person) = after.live_device(&joining.id()).unwrap();
        assert_eq!(device.enrolled_by, final_entry);
        assert_eq!(device.card.user, member.keys.id());
        assert_eq!(person.admitted_by, admission);
        log.entries.reverse();
    }
}
