//! A device in a workspace holds that workspace alone, so no other workspace's rows travel to its
//! members (review-309).

mod common;

use common::{issue, obj, owner, send, Device};
use krnl_core::Table;
use krnl_identity::Role;
use serde_json::json;

/// A device holding another workspace's rows can neither join a workspace nor start one without
/// that row, and a refused join keeps nothing.
#[test]
fn a_device_holding_another_workspace_neither_joins_nor_starts_one_beside_it() {
    let a = owner("admitter");
    let b = Device::new("private");
    let mine = b.store.write(|w| w.insert(Table::Workspaces, obj(json!({"name": "Private"})))).unwrap();
    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let (join, _words) = b.join_request(&link, "Alex", "b").unwrap();
    let welcome = a.admit(&join, &b.endpoint_id(), &krnl_core::new_id(Table::Users)).unwrap();
    let err = b.accept_welcome(&link, &welcome).expect_err("another workspace's rows must not travel");
    assert!(err.to_string().contains("another workspace"), "{err:#}");
    assert!(b.workspace().unwrap().is_none());

    let err = b.create_workspace("KRNL", "Alex", "b", None, None).expect_err("a new workspace beside it");
    assert!(err.to_string().contains("another workspace"), "{err:#}");
    assert!(b.workspace().unwrap().is_none());
    b.create_workspace("Private", "Alex", "b", None, Some(&mine)).unwrap();
}

/// A workspace made on a device after it joined another stops that device sealing, so none of its
/// rows travel; the first workspace's own rows did, before it.
#[test]
fn a_workspace_made_after_joining_never_travels() {
    let a = owner("admitter");
    let ws = a.store.write(|w| w.insert(Table::Workspaces, obj(json!({"name": "KRNL"})))).unwrap();
    let b = Device::new("joiner");
    b.join_direct(&a, Role::Member, "b");
    send(&a, &b);
    let before = b.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "in the workspace"})))).unwrap();
    send(&b, &a);
    assert!(issue(&a, &before).is_some());

    let private = b.store.write(|w| w.insert(Table::Workspaces, obj(json!({"name": "Private"})))).unwrap();
    let secret = b.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "private"})))).unwrap();
    let err = b.seal_new().expect_err("a second workspace must stop sealing");
    assert!(err.to_string().contains("another workspace"), "{err:#}");
    a.receive(&b.pack_for(&a.hello().unwrap()).unwrap()).unwrap();
    assert!(issue(&a, &secret).is_none());
    assert!(a.store.read(|r| r.get(Table::Workspaces, &private)).unwrap().is_none());
    assert!(a.store.read(|r| r.get(Table::Workspaces, &ws)).unwrap().is_some());
}
