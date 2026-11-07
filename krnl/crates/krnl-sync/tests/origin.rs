//! A workspace's imported rows have one origin on every device.

mod common;

use common::{issue, join_direct, send, Device};
use krnl_core::{Hlc, Table};
use krnl_identity::{Origin, Role};
use krnl_store::{Op, Store};
use serde_json::json;

const X: u64 = 0x1111_2222_3333_4444;
const Y: u64 = 0x5555_6666_7777_8888;

fn moved_in(store: &Store, workspace_row: &str, issue_row: &str, clock: u64, title: &str) {
    let ops: Vec<_> = [
        (Table::Workspaces, workspace_row, "_creationTime", json!(1)),
        (Table::Workspaces, workspace_row, "name", json!("KRNL")),
        (Table::Issues, issue_row, "_creationTime", json!(1)),
        (Table::Issues, issue_row, "title", json!(title)),
    ]
    .into_iter()
    .enumerate()
    .map(|(n, (table, id, field, value))| Op {
        hlc: Hlc { millis: 1_793_927_000_000 + n as u64, counter: 0, device: clock }.encode(),
        table: table.number(),
        id: id.into(),
        field: field.into(),
        value: Some(value),
    })
    .collect();
    store.write(|w| w.apply(&ops)).unwrap();
}

/// Two exports with the same row ids cannot join one workspace, and a refusal keeps the joiner out.
#[test]
fn a_workspace_moved_in_on_two_devices_from_two_exports_never_meets() {
    let w = krnl_core::new_id(Table::Workspaces);
    let i = krnl_core::new_id(Table::Issues);
    let a = Device::new("export-one");
    moved_in(&a.store, &w, &i, X, "from export one");
    a.create_workspace("KRNL", "Rohit", "a", None, Some(&w)).unwrap();
    assert_eq!(a.state().unwrap().origin, Some(Origin { row: w.clone(), clock: X }));

    let b = Device::new("export-two");
    moved_in(&b.store, &w, &i, Y, "from export two");
    let link = a.invite(Role::Member, 600_000, None).unwrap();
    let (join, _words) = b.join_request(&link, "Alex", "b").unwrap();
    let user_row = krnl_core::new_id(Table::Users);
    let welcome = a.admit(&join, &b.endpoint_id(), &user_row).unwrap();
    let err = b.accept_welcome(&link, &welcome).expect_err("another export must not join");
    assert!(err.to_string().contains("moved in from another export"), "{err:#}");
    assert!(b.workspace().unwrap().is_none());
}

/// The same export can join, and the first device sends its imported rows to an empty device too.
#[test]
fn the_same_export_on_two_devices_joins_and_rows_moved_in_reach_every_device() {
    let w = krnl_core::new_id(Table::Workspaces);
    let i = krnl_core::new_id(Table::Issues);
    let a = Device::new("export-owner");
    moved_in(&a.store, &w, &i, X, "from export one");
    a.create_workspace("KRNL", "Rohit", "a", None, Some(&w)).unwrap();

    let c = Device::new("same-export");
    moved_in(&c.store, &w, &i, X, "from export one");
    c.join_direct(&a, Role::Member, "c");
    let d = join_direct(&a, Role::Member, "d");
    send(&a, &c);
    send(&a, &d);

    for p in [&c, &d] {
        assert_eq!(
            p.store.read(|r| r.get(Table::Workspaces, &w)).unwrap(),
            a.store.read(|r| r.get(Table::Workspaces, &w)).unwrap()
        );
        assert_eq!(
            p.store.read(|r| r.get(Table::Issues, &i)).unwrap(),
            a.store.read(|r| r.get(Table::Issues, &i)).unwrap()
        );
    }
    assert_eq!(issue(&d, &i).unwrap()["title"], "from export one");
}

/// Moving in a different export after joining refuses both receiving and sealing changes.
#[test]
fn a_device_that_moves_in_another_export_after_joining_stops_syncing() {
    let w = krnl_core::new_id(Table::Workspaces);
    let i = krnl_core::new_id(Table::Issues);
    let a = Device::new("first-export");
    moved_in(&a.store, &w, &i, X, "from export one");
    a.create_workspace("KRNL", "Rohit", "a", None, Some(&w)).unwrap();

    let e = join_direct(&a, Role::Member, "e");
    moved_in(&e.store, &w, &i, Y, "from export two");
    a.seal_new().unwrap();
    let err = e.receive(&a.pack_for(&e.hello().unwrap()).unwrap()).expect_err("another export must not receive");
    assert!(err.to_string().contains("moved in from another export"), "{err:#}");
    assert_eq!(issue(&e, &i).unwrap()["title"], "from export two");
    let err = e.seal_new().expect_err("another export must not seal");
    assert!(err.to_string().contains("moved in from another export"), "{err:#}");
}

/// Starting a workspace requires its row to have exactly one creation clock in this store.
#[test]
fn a_workspace_is_made_only_from_one_origin() {
    let w = krnl_core::new_id(Table::Workspaces);
    let i = krnl_core::new_id(Table::Issues);
    let missing = Device::new("missing-workspace");
    let err =
        missing.create_workspace("KRNL", "Rohit", "missing", None, Some(&w)).expect_err("the workspace row must exist");
    assert!(err.to_string().contains("holds no workspace"), "{err:#}");
    assert!(missing.workspace().unwrap().is_none());

    let mixed = Device::new("two-exports");
    moved_in(&mixed.store, &w, &i, X, "from export one");
    moved_in(&mixed.store, &w, &i, Y, "from export two");
    let err = mixed
        .create_workspace("KRNL", "Rohit", "mixed", None, Some(&w))
        .expect_err("two creation clocks must not start a workspace");
    assert!(err.to_string().contains("two exports"), "{err:#}");
    assert!(mixed.workspace().unwrap().is_none());
}
