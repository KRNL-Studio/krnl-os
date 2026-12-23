//! Devices and store helpers shared by the integration tests.

// Each integration test crate uses a different part of these helpers.
#![allow(dead_code)]

use std::ops::Deref;
use std::path::PathBuf;
use std::sync::Arc;

use krnl_core::Table;
use krnl_identity::crypto::random32;
use krnl_identity::{DeviceRoot, Role, UserId};
use krnl_store::sign_in::{self, Binding};
use krnl_store::Store;
use krnl_sync::profile::{Profile, Report};
use serde_json::{Map, Value};
use zeroize::Zeroizing;

/// A device's files and keys, kept so its profile can be closed and opened again.
pub struct Device {
    pub dir: PathBuf,
    root_bytes: Zeroizing<[u8; 32]>,
    store_key: Zeroizing<[u8; 32]>,
    profile: Option<Arc<Profile>>,
}

fn dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("krnl-sync-{name}-{}", hex::encode(*random32())));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

impl Device {
    pub fn new(name: &str) -> Self {
        let root = DeviceRoot::generate();
        let mut device = Self { dir: dir(name), root_bytes: root.to_bytes(), store_key: random32(), profile: None };
        device.reopen();
        device
    }

    /// Close the profile, once every node holding it has stopped.
    pub fn close(&mut self) {
        drop(self.profile.take());
    }

    /// The open profile, to hand to a node.
    pub fn shared(&self) -> Arc<Profile> {
        self.profile.clone().expect("the device's profile is open")
    }

    pub fn reopen(&mut self) {
        assert!(self.profile.is_none(), "close the profile before opening it again");
        let path = self.dir.join("krnl.db");
        // Only seed an empty fixture. Restart and migration tests use the real opener.
        let store = if path.try_exists().unwrap() {
            Store::open_with_legacy_ops(&path, &self.store_key).unwrap()
        } else {
            Store::open_for_test(&path, &self.store_key).unwrap()
        };
        self.profile =
            Some(Arc::new(Profile::open(&self.dir, DeviceRoot::from_bytes(*self.root_bytes), store).unwrap()));
    }

    pub fn copy(&self, name: &str) -> Self {
        assert!(self.profile.is_none(), "close the profile before copying its files");
        let mut copy = Self {
            dir: dir(name),
            root_bytes: self.root_bytes.clone(),
            store_key: self.store_key.clone(),
            profile: None,
        };
        for file in std::fs::read_dir(&self.dir).unwrap() {
            let file = file.unwrap();
            std::fs::copy(file.path(), copy.dir.join(file.file_name())).unwrap();
        }
        copy.reopen();
        copy
    }

    /// Join an existing device, including one whose store already holds an export.
    pub fn join_direct(&self, member: &Profile, role: Role, name: &str) {
        let link = member.invite(role, 600_000, None).unwrap();
        let (join, _words) = self.join_request(&link, name, name).unwrap();
        let user_row = krnl_core::new_id(Table::Users);
        let welcome = member.admit(&join, &self.endpoint_id(), &user_row).unwrap();
        self.accept_welcome(&link, &welcome).unwrap();
    }
}

impl Deref for Device {
    type Target = Profile;

    fn deref(&self) -> &Self::Target {
        self.profile.as_ref().expect("the device's profile is open")
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        self.close();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub fn owner(name: &str) -> Device {
    let device = Device::new(name);
    device.create_workspace("KRNL", "Rohan", name, None, None).unwrap();
    device
}

pub fn join_direct(member: &Profile, role: Role, name: &str) -> Device {
    let joiner = Device::new(name);
    joiner.join_direct(member, role, name);
    joiner
}

pub fn token(p: &Profile) -> String {
    format!("local|{}", p.store.device())
}

pub fn binding(p: &Profile) -> Binding {
    p.store.read(|r| sign_in::bound_user(r, &token(p))).unwrap()
}

/// Take in everything the sending device has that the receiving device lacks.
pub fn send(from: &Profile, to: &Profile) -> Report {
    from.seal_new().unwrap();
    to.receive(&from.pack_for(&to.hello().unwrap()).unwrap()).unwrap()
}

pub fn user_of(p: &Profile) -> UserId {
    p.state().unwrap().devices[&p.device.id()].card.user
}

pub fn issue(p: &Profile, id: &str) -> Option<Map<String, Value>> {
    p.store.read(|r| r.get(Table::Issues, id)).unwrap()
}

pub fn obj(v: Value) -> Map<String, Value> {
    v.as_object().unwrap().clone()
}
