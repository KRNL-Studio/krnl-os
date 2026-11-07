//! A welcome binds the receiving device to the app user row named by the admitting device.

mod common;

use common::{binding, owner, token, user_of, Device};
use krnl_core::Table;
use krnl_identity::{Asking, Pairing, Role};
use krnl_store::sign_in::{bind, Binding, Via};
use krnl_sync::profile::{now_ms, Profile, Welcome};

fn pair(a: &Profile, n: &Profile) -> Welcome {
    let mut pairing = Pairing::new(user_of(a), a.device.id(), now_ms(), 600_000);
    let offer = pairing.offer().clone();
    let card = n.pairing_card(offer.user, "phone").unwrap();
    let (mut asking, request) = Asking::new(offer, card);
    let challenged = pairing.receive(&request, now_ms()).unwrap();
    let (answer, phone_code) = asking.answer(challenged.challenge()).unwrap();
    let mut pending = challenged.reveal(&answer).unwrap();
    assert!(pending.code() == phone_code, "both devices show the same pairing code");
    let (approval, welcome) = a.approve_pairing(&mut pending).unwrap();
    n.accept_pairing(&asking, &approval, &welcome).unwrap();
    welcome
}

/// The admitted row replaces an app's ensure binding, and a retry keeps the first row named.
#[test]
fn a_joiner_signs_in_as_the_row_its_admit_named_and_a_retry_names_the_same() {
    let a = owner("admitter");
    let b = Device::new("joiner");
    let ensure_row = krnl_core::new_id(Table::Users);
    b.store.write(|w| bind(w, &token(&b), &ensure_row, Via::Ensure)).unwrap();
    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let (join, _words) = b.join_request(&link, "Alex", "b").unwrap();
    let row_one = krnl_core::new_id(Table::Users);
    let row_two = krnl_core::new_id(Table::Users);
    let welcome = a.admit(&join, &b.endpoint_id(), &row_one).unwrap();
    b.accept_welcome(&link, &welcome).unwrap();
    assert_eq!(binding(&b), Binding::Bound { user_id: row_one.clone(), via: Via::Sync });

    let retry = a.admit(&join, &b.endpoint_id(), &row_two).unwrap();
    assert_eq!(retry.user, Some(row_one));
}

/// A welcome for another person preserves the imported binding and keeps the device out.
#[test]
fn a_device_bound_to_someone_else_by_an_import_refuses_the_welcome() {
    let a = owner("owner");
    let c = Device::new("imported-person");
    let imported_row = krnl_core::new_id(Table::Users);
    c.store.write(|w| bind(w, &token(&c), &imported_row, Via::Import)).unwrap();
    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let (join, _words) = c.join_request(&link, "Alex", "c").unwrap();
    let other_row = krnl_core::new_id(Table::Users);
    let welcome = a.admit(&join, &c.endpoint_id(), &other_row).unwrap();
    let err = c.accept_welcome(&link, &welcome).expect_err("an imported binding must not change person");
    assert!(err.to_string().contains("already signs in as another person"), "{err:#}");
    assert!(c.workspace().unwrap().is_none());
    assert_eq!(binding(&c), Binding::Bound { user_id: imported_row, via: Via::Import });
}

/// A paired device joins as the same person and signs in as the existing device's app user row.
#[test]
fn a_paired_device_signs_in_as_its_persons_other_device() {
    let a = owner("laptop");
    let rohit_row = krnl_core::new_id(Table::Users);
    a.store.write(|w| bind(w, &token(&a), &rohit_row, Via::Ensure)).unwrap();
    let n = Device::new("phone");
    pair(&a, &n);

    assert!(a.state().unwrap().live_device(&n.device.id()).is_some());
    assert!(n.state().unwrap().live_device(&n.device.id()).is_some());
    assert_eq!(user_of(&n), user_of(&a));
    assert_eq!(binding(&n), Binding::Bound { user_id: rohit_row, via: Via::Sync });
}

/// Pairing from an unbound device enrols the same person without choosing an app user row.
#[test]
fn a_paired_device_of_an_unbound_device_stays_unbound() {
    let a = owner("unbound-laptop");
    let n = Device::new("unbound-phone");
    let welcome = pair(&a, &n);

    assert!(a.state().unwrap().live_device(&n.device.id()).is_some());
    assert!(n.state().unwrap().live_device(&n.device.id()).is_some());
    assert_eq!(user_of(&n), user_of(&a));
    assert!(welcome.user.is_none());
    assert_eq!(binding(&n), Binding::Unbound);
}
