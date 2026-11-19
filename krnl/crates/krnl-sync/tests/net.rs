//! Devices join, pair and catch up over iroh, on loopback with no relay.

mod common;

use std::sync::{Arc, Mutex};

use common::{issue, obj, owner, user_of, Device};
use krnl_core::Table;
use krnl_identity::Role;
use krnl_sync::net::{Hooks, Net, Node};
use serde_json::json;

/// Hooks as an app's: a `users` row named after the joiner, and pairing codes confirmed only when
/// they match the one the new device showed.
fn hooks(shown: Arc<Mutex<Option<String>>>) -> Hooks {
    Hooks {
        user_row: Box::new(|_join| Ok(krnl_core::new_id(Table::Users))),
        confirm: Box::new(move |code, _device| {
            let matches = shown.lock().unwrap().as_deref() == Some(code);
            Box::pin(async move { matches })
        }),
    }
}

async fn node(device: &Device, shown: &Arc<Mutex<Option<String>>>) -> Node {
    Node::start(device.shared(), Net::loopback(), hooks(shown.clone())).await.unwrap()
}

/// A joiner dials the inviting device, is let in, and catches up; both then exchange changes, and
/// a device outside the workspace is served nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_joiner_is_let_in_and_catches_up_over_the_network() {
    let shown = Arc::new(Mutex::new(None));
    let a = owner("admitter");
    let early = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "before the join"})))).unwrap();
    let b = Device::new("joiner");
    let (na, nb) = (node(&a, &shown).await, node(&b, &shown).await);

    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let words = nb.join(&link, "Alex", "b", Some(na.addr())).await.unwrap();
    assert!(words.is_some(), "the joiner's recovery words come back to be shown");
    assert_eq!(b.workspace().unwrap(), Some(link.workspace));
    assert_eq!(issue(&b, &early).unwrap()["title"], "before the join");
    // Again, once in: it only catches up, and nothing new is admitted.
    nb.join(&link, "Alex", "b", Some(na.addr())).await.unwrap();
    assert_eq!(a.state().unwrap().members.len(), 2);

    let late = b.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "from the joiner"})))).unwrap();
    let (got, sent) = nb.sync_with(na.addr()).await.unwrap();
    assert!(got.refused.is_empty() && sent.batches > 0, "{got:?} {sent:?}");
    assert_eq!(issue(&a, &late).unwrap()["title"], "from the joiner");

    // Removed: the removed device, not knowing yet, dials and is served nothing.
    a.remove(&user_of(&b)).unwrap();
    let after = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "after the removal"})))).unwrap();
    assert!(nb.sync_with(na.addr()).await.is_err(), "a removed device is not served");
    assert!(issue(&b, &after).is_none());
    assert!(b.state().unwrap().live_device(&b.device.id()).is_some(), "it did not even get the log");
    for n in [na, nb] {
        n.shutdown().await.unwrap();
    }
}

/// A person's new device pairs with one of theirs by the code, signs in as the same person, and
/// catches up; a second request on the same offer gets nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_device_pairs_by_the_code_over_the_network() {
    let shown = Arc::new(Mutex::new(None));
    let a = owner("laptop");
    let row = krnl_core::new_id(Table::Users);
    a.store
        .write(|w| krnl_store::sign_in::bind(w, &common::token(&a), &row, krnl_store::sign_in::Via::Import))
        .unwrap();
    let id = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "on the laptop"})))).unwrap();
    let n = Device::new("phone");
    let (na, nn) = (node(&a, &shown).await, node(&n, &shown).await);

    let offer = na.offer_pairing(600_000).await.unwrap();
    let again = offer.clone();
    let seen = shown.clone();
    nn.pair(offer, na.addr(), "phone", move |code| *seen.lock().unwrap() = Some(code.to_owned())).await.unwrap();
    assert_eq!(user_of(&n), user_of(&a));
    assert_eq!(
        common::binding(&n),
        krnl_store::sign_in::Binding::Bound { user_id: row, via: krnl_store::sign_in::Via::Sync }
    );
    assert_eq!(issue(&n, &id).unwrap()["title"], "on the laptop");

    let other = Device::new("tablet");
    let no = node(&other, &shown).await;
    let err = no.pair(again, na.addr(), "tablet", |_| {}).await.expect_err("an offer takes one request");
    assert!(err.to_string().contains("already used"), "no challenge for a second request: {err:#}");
    assert!(other.workspace().unwrap().is_none());
    for n in [na, nn, no] {
        n.shutdown().await.unwrap();
    }
}

/// A device that learns mid-round that its peer was removed sends that peer nothing, not even what
/// it sealed before it knew (review-334).
#[tokio::test(flavor = "multi_thread")]
async fn a_peer_found_removed_mid_round_is_sent_nothing() {
    let shown = Arc::new(Mutex::new(None));
    let a = owner("stays");
    let b = common::join_direct(&a, Role::Member, "leaves");
    let (na, nb) = (node(&a, &shown).await, node(&b, &shown).await);
    nb.sync_with(na.addr()).await.unwrap();
    b.remove_device(&b.device.id()).unwrap();
    let id = a.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "after it left"})))).unwrap();
    let err = na.sync_with(nb.addr()).await.expect_err("a removed peer is sent nothing");
    assert!(err.to_string().contains("removed"), "{err:#}");
    assert!(a.state().unwrap().live_device(&b.device.id()).is_none(), "the removal came in");
    assert!(issue(&b, &id).is_none());
    for n in [na, nb] {
        n.shutdown().await.unwrap();
    }
}
