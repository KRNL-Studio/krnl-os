//! What a device held before it was in the workspace stays on it (review-309).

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

/// Changes a joiner made before it joined are never sealed; those made after are.
#[test]
fn a_joiners_changes_from_before_it_joined_stay_on_it() {
    let a = owner("admitter");
    let b = Device::new("joiner");
    let early = b.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "made alone"})))).unwrap();
    b.join_direct(&a, Role::Member, "b");
    let late = b.store.write(|w| w.insert(Table::Issues, obj(json!({"title": "made in the workspace"})))).unwrap();
    send(&b, &a);
    assert!(issue(&a, &early).is_none(), "a change from before the join travelled");
    assert_eq!(issue(&a, &late).unwrap()["title"], "made in the workspace");
}
