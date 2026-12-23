use std::collections::BTreeMap;

use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId, FORMAT};
use krnl_core::{new_id, Table};
use krnl_identity::log::testkit::{new_device, person, Log, Person};
use krnl_identity::{
    Body, Bootstrap, Control, ControlRecord, DeviceId, Entry, Hash32, Role, ScopePolicy, ScopeRight, SignedCard,
    SignedEntry,
};
use krnl_sync::keys::{make_v2_epoch_key, v2_key_reader, v2_unique_key, wrap_v2_page, KeyId, V2_WRAP_PAGE_SIZE};
use krnl_sync::scope::v2_address;

struct Fixture {
    log: Log,
    owner: Person,
    guest: Person,
    other: Person,
    scope: Scope,
    control: Hash32,
}

impl Fixture {
    fn new() -> Self {
        let owner = person("Owner");
        let guest = person("Guest");
        let other = person("Other guest");
        let log = Log::new(&owner);
        let control = log.ws.0;
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
            place: Place::Project(TypedRowId::new(Table::Projects, new_id(Table::Projects)).unwrap()),
            feature: Feature::Issues,
            epoch: 1,
        };
        let mut f = Self { log, owner, guest, other, scope, control };
        f.add(Control::Bootstrap(Bootstrap {
            workspace_row: f.scope.workspace.id().into(),
            origin: None,
            baseline: Hash32([3; 32]),
            authority: f.owner.device.id(),
            protocol_floor: FORMAT,
        }));
        let heads = f.log.state().heads;
        let guest = f.log.admit_after(heads, 1000, &f.owner, &f.guest, Role::Guest);
        f.log.admit_after(vec![guest], 1002, &f.owner, &f.other, Role::Guest);
        for user in [f.owner.keys.id(), f.guest.keys.id(), f.other.keys.id()] {
            f.add(Control::BindPrincipal { user, user_row: new_id(Table::Users) });
        }
        f.set_policy(f.scope.clone(), None);
        f
    }

    fn opened(&self) -> BTreeMap<Hash32, Entry> {
        self.log.entries.iter().map(|entry| (entry.hash(), entry.open().unwrap())).collect()
    }

    fn add(&mut self, change: Control) {
        let signed = SignedEntry::sign_control(
            self.log.ws,
            self.log.state().heads,
            5000,
            &ControlRecord { predecessor: self.control, change },
            &self.owner.device,
        );
        self.control = signed.hash();
        self.log.entries.push(signed);
    }

    fn set_policy(&mut self, scope: Scope, guest: Option<ScopeRight>) {
        let mut grants = BTreeMap::from([(self.owner.keys.id(), ScopeRight::Edit)]);
        if let Some(guest) = guest {
            grants.insert(self.guest.keys.id(), guest);
        }
        self.add(Control::SetPolicy {
            policy: ScopePolicy { address: v2_address(&scope), epoch: scope.epoch, grants },
            cuts: vec![],
        });
    }
}

#[test]
fn grant_add_wraps_the_same_epoch_and_history_only_for_exact_place_and_feature() {
    let mut f = Fixture::new();
    let old = f.log.state();
    let key = make_v2_epoch_key(&old, &f.opened(), &f.scope, &f.owner.device).unwrap();
    let first = wrap_v2_page(&old, &f.opened(), &key, &f.owner.device, None, 64).unwrap();
    assert_eq!(first.records.len(), 1);
    assert_eq!(first.records[0].0, f.owner.device.id());

    f.set_policy(f.scope.clone(), Some(ScopeRight::View));
    let folder_scope = Scope {
        place: Place::RestrictedFolder(TypedRowId::new(Table::Folders, new_id(Table::Folders)).unwrap()),
        feature: Feature::Docs,
        ..f.scope.clone()
    };
    f.set_policy(folder_scope.clone(), None);

    let now = f.log.state();
    let log = f.opened();
    let current = make_v2_epoch_key(&now, &log, &f.scope, &f.owner.device).unwrap();
    assert_eq!(current.batch_key().id(), key.batch_key().id());
    assert!(!v2_key_reader(&now, &folder_scope, f.guest.device.id()));
    let page = wrap_v2_page(&now, &log, &key, &f.owner.device, None, 64).unwrap();
    assert_eq!(page.records.len(), 2);
    let (_, wrapped) = page.records.iter().find(|(to, _)| *to == f.guest.device.id()).unwrap();
    let verified = wrapped.verify(&now, &log).unwrap().unwrap();
    assert_eq!(verified.open(&now, &log, &f.guest.device).unwrap().batch_key().id(), key.batch_key().id());
    assert!(verified.serve(&now, &log, f.owner.device.id(), f.guest.device.id()).is_ok());
    assert!(verified.serve(&now, &log, f.owner.device.id(), f.other.device.id()).is_err());
    assert!(verified.serve(&now, &log, f.other.device.id(), f.guest.device.id()).is_err());
    assert!(verified.open(&now, &log, &f.other.device).is_err());
    assert!(wrap_v2_page(&now, &log, &key, &f.guest.device, None, 1).is_err());
}

#[test]
fn device_loss_blocks_new_keys_and_revoked_recipients_even_after_rotation() {
    let mut f = Fixture::new();
    f.set_policy(f.scope.clone(), Some(ScopeRight::Edit));
    let state = f.log.state();
    let key = make_v2_epoch_key(&state, &f.opened(), &f.scope, &f.owner.device).unwrap();
    let page = wrap_v2_page(&state, &f.opened(), &key, &f.owner.device, None, 64).unwrap();
    let (_, old_wrap) = page.records.into_iter().find(|(to, _)| *to == f.guest.device.id()).unwrap();

    f.log.add(&f.owner, Body::RemoveDevice { device: f.guest.device.id(), cuts: vec![] });
    let removed = f.log.state();
    let log = f.opened();
    assert!(make_v2_epoch_key(&removed, &log, &f.scope, &f.owner.device).is_err());
    assert!(wrap_v2_page(&removed, &log, &key, &f.owner.device, None, 64).is_err());
    let verified = old_wrap.verify(&removed, &log).unwrap().unwrap();
    assert!(verified.open(&removed, &log, &f.guest.device).is_err());
    assert!(verified.serve(&removed, &log, f.owner.device.id(), f.guest.device.id()).is_err());

    let old_scope = f.scope.clone();
    f.scope.epoch = 2;
    f.set_policy(f.scope.clone(), None);
    let now = f.log.state();
    let log = f.opened();
    let replacement = make_v2_epoch_key(&now, &log, &f.scope, &f.owner.device).unwrap();
    assert_ne!(replacement.batch_key().id(), key.batch_key().id());
    assert!(wrap_v2_page(&now, &log, &replacement, &f.owner.device, None, 64)
        .unwrap()
        .records
        .iter()
        .all(|(to, _)| *to != f.guest.device.id()));
    assert!(!v2_key_reader(&now, &old_scope, f.guest.device.id()));
    assert!(v2_key_reader(&now, &old_scope, f.owner.device.id()));
}

#[test]
fn concurrent_rotation_retries_derive_the_same_key_and_competing_ids_freeze() {
    let mut f = Fixture::new();
    f.scope.epoch = 2;
    f.set_policy(f.scope.clone(), None);
    let state = f.log.state();
    let log = f.opened();
    let derive = || make_v2_epoch_key(&state, &log, &f.scope, &f.owner.device).unwrap().batch_key().id();
    let (a, b) = std::thread::scope(|threads| {
        let a = threads.spawn(derive);
        let b = threads.spawn(derive);
        (a.join().unwrap(), b.join().unwrap())
    });
    assert_eq!(a, b);
    assert_eq!(v2_unique_key([a, b]).unwrap(), Some(a));
    assert!(v2_unique_key([a, KeyId([99; 32])]).is_err());
}

#[test]
fn large_recipient_lists_resume_without_mixing_recipients_or_scopes() {
    let mut f = Fixture::new();
    for i in 0..=V2_WRAP_PAGE_SIZE {
        let device = new_device();
        let card = SignedCard::new(&device, f.owner.keys.id(), "Paired device");
        f.log.write(&f.owner, vec![f.control], 6_000 + i as u64, Body::EnrolDevice { device: card });
    }
    let state = f.log.state();
    let log = f.opened();
    let key = make_v2_epoch_key(&state, &log, &f.scope, &f.owner.device).unwrap();
    let first = wrap_v2_page(&state, &log, &key, &f.owner.device, None, V2_WRAP_PAGE_SIZE).unwrap();
    assert_eq!(first.records.len(), V2_WRAP_PAGE_SIZE);
    let cursor = first.continuation.unwrap();
    let next = wrap_v2_page(&state, &log, &key, &f.owner.device, Some(cursor), V2_WRAP_PAGE_SIZE).unwrap();
    assert_eq!(next.records.len(), 2);
    assert!(next.continuation.is_none());
    let all: Vec<DeviceId> = first.records.into_iter().chain(next.records).map(|(to, _)| to).collect();
    assert_eq!(all.len(), V2_WRAP_PAGE_SIZE + 2);
    assert!(all.windows(2).all(|ids| ids[0] < ids[1]));
    assert!(!all.contains(&f.guest.device.id()));
    assert!(!all.contains(&f.other.device.id()));
}

#[test]
fn live_revoked_members_lose_wraps_and_new_readers_can_catch_up_across_epochs() {
    let mut f = Fixture::new();
    f.set_policy(f.scope.clone(), Some(ScopeRight::View));
    let old = f.log.state();
    let key = make_v2_epoch_key(&old, &f.opened(), &f.scope, &f.owner.device).unwrap();
    let old_wrap = wrap_v2_page(&old, &f.opened(), &key, &f.owner.device, None, 64)
        .unwrap()
        .records
        .into_iter()
        .find(|(to, _)| *to == f.guest.device.id())
        .unwrap()
        .1;

    f.scope.epoch = 2;
    f.set_policy(f.scope.clone(), None);
    f.add(Control::SetPolicy {
        policy: ScopePolicy {
            address: v2_address(&f.scope),
            epoch: f.scope.epoch,
            grants: BTreeMap::from([(f.owner.keys.id(), ScopeRight::Edit), (f.other.keys.id(), ScopeRight::View)]),
        },
        cuts: vec![],
    });

    let now = f.log.state();
    let log = f.opened();
    assert!(now.live_device(&f.guest.device.id()).is_some());
    assert!(old_wrap.verify(&now, &log).unwrap().unwrap().open(&now, &log, &f.guest.device).is_err());
    let history = wrap_v2_page(&now, &log, &key, &f.owner.device, None, 64).unwrap();
    assert!(history.records.iter().all(|(to, _)| *to != f.guest.device.id()));
    let wrap = &history.records.iter().find(|(to, _)| *to == f.other.device.id()).unwrap().1;
    let retained = wrap.verify(&now, &log).unwrap().unwrap().open(&now, &log, &f.other.device).unwrap();
    assert_eq!(retained.batch_key().id(), key.batch_key().id());
    assert_eq!(retained.batch_key().scope().epoch, 1);
}
