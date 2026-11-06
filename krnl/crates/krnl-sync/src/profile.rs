//! One device's side of sync: its encrypted app database (krnl-store), its own sync database
//! (SQLCipher too, under a key derived from the device root) and its keys. Everything here is
//! transport-free: `hello`, `pack_for` and `receive` are the whole catch-up protocol, and the iroh
//! layer (`net`) only carries them.
//!
//! The sync database holds the membership log entries, the key records, the scope keys this person
//! can open, and the sealed batches for those scopes, which this device passes on to others.
//! (Until krnl-store has named migrations per module, sync keeps its tables in its own file.)

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{anyhow, Context, Result};
use krnl_store::rusqlite::{self, params, OptionalExtension};
use krnl_store::{Op, Store};
use serde::{Deserialize, Serialize};

use crate::crypto::{Domain, Hash32, KemPub};
use crate::invite::{invite_key, InviteLink};
use crate::keys::{
    load_or_create_root, DeviceId, DeviceKeys, KeyId, RecoveryWords, ScopeKey, UserId, UserKeys, UserSeeds,
};
use crate::license::License;
use crate::log::{self, now_ms, Body, Cut, DeviceCard, Entry, Join, Role, SignedEntry, State, WorkspaceId};
use crate::scope::Scope;
use crate::seal::{self, Batch, BatchHeader, KeyRecord, Made, Refusal, SignedKeyRecord};

pub struct Profile {
    pub dir: PathBuf,
    pub store: Store,
    pub device: DeviceKeys,
    db: Mutex<rusqlite::Connection>,
    /// Held by every step that reads this device's state and then writes on it (making the person,
    /// inviting, admitting, removing, sealing, receiving), so two connections served at once cannot
    /// both use one invite or one batch number, and sealing chooses its key on a log that holds still.
    busy: Mutex<()>,
    /// The log entries kept, each opened once with its signature checked as it arrived.
    opened: Mutex<Option<BTreeMap<Hash32, Entry>>>,
}

/// The key records that count, as this device's log stands.
struct KeyView {
    /// Per scope and key: its version, who a current owner's or admin's device has wrapped it to,
    /// and whether it is fresh.
    keys: BTreeMap<(Scope, KeyId), KeyFacts>,
    /// Records that count and are wrapped to this person.
    mine: Vec<KeyRecord>,
}

#[derive(Default)]
struct KeyFacts {
    version: u32,
    to: BTreeSet<UserId>,
    /// Made new by a current owner's or admin's device, for a log that held every removal that has
    /// taken effect since.
    fresh: bool,
}

/// What a device says it has, at the start of a catch-up.
#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Hello {
    pub workspace: WorkspaceId,
    pub entries: Vec<Hash32>,
    pub keys: Vec<Hash32>,
    /// Per scope and author device, the highest batch number held with none missing below it.
    pub have: Vec<(Scope, DeviceId, u64)>,
}

/// What one device sends another that it lacks.
#[derive(Clone, Default, Serialize, Deserialize, Debug)]
pub struct Pack {
    pub entries: Vec<SignedEntry>,
    pub keys: Vec<SignedKeyRecord>,
    pub batches: Vec<Batch>,
}

/// What a member device hands a person it has just admitted: the log and the key records.
#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Welcome {
    pub entries: Vec<SignedEntry>,
    pub keys: Vec<SignedKeyRecord>,
}

#[derive(Clone, Default, Debug)]
pub struct Report {
    pub entries: usize,
    pub keys: usize,
    pub batches: usize,
    pub rows_changed: usize,
    pub refused: Vec<String>,
    pub not_yet: usize,
}

impl Profile {
    /// Open (or create) the profile in `dir`: `root.key`, `krnl.db`, `sync.db`.
    pub fn open(dir: &Path) -> Result<Profile> {
        std::fs::create_dir_all(dir)?;
        let device = DeviceKeys::from_root(load_or_create_root(&dir.join("root.key"))?);
        let store = Store::open(&dir.join("krnl.db"), &device.database_key())?;
        let db = rusqlite::Connection::open(dir.join("sync.db"))?;
        db.execute_batch(&format!("pragma key = \"x'{}'\";", hex::encode(device.sync_db_key())))?;
        db.execute_batch(
            "pragma journal_mode = wal;
             pragma synchronous = full;
             create table if not exists kv (k text primary key, v blob not null);
             create table if not exists entries (hash blob primary key, body blob not null);
             create table if not exists key_records (hash blob primary key, body blob not null);
             create table if not exists scope_keys (id blob primary key, scope blob not null, version integer not null, body blob not null);
             create table if not exists batches (
               hash blob primary key, scope blob not null, author blob not null, seq integer not null, body blob not null,
               unique (scope, author, seq));
             create table if not exists refused (hash blob primary key, why text not null);",
        )
        .context("opening the sync database")?;
        Ok(Profile {
            dir: dir.to_owned(),
            store,
            device,
            db: Mutex::new(db),
            busy: Mutex::new(()),
            opened: Mutex::new(None),
        })
    }

    fn kv_get(&self, k: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.db.lock().unwrap().query_row("select v from kv where k = ?1", [k], |r| r.get(0)).optional()?)
    }

    fn kv_set(&self, k: &str, v: &[u8]) -> Result<()> {
        self.db
            .lock()
            .unwrap()
            .execute("insert into kv (k, v) values (?1, ?2) on conflict (k) do update set v = ?2", params![k, v])?;
        Ok(())
    }

    fn kv_delete(&self, k: &str) -> Result<()> {
        self.db.lock().unwrap().execute("delete from kv where k = ?1", [k])?;
        Ok(())
    }

    /// Make this device's person, keeping the words until the app says the person has seen them.
    /// The words and the keys are written together, so they always belong to one person. The
    /// caller holds `busy`, so two first joins at once cannot each make one.
    fn make_person(&self) -> Result<(UserKeys, RecoveryWords)> {
        let (user, words) = UserKeys::create();
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        let set = "insert into kv (k, v) values (?1, ?2) on conflict (k) do update set v = ?2";
        tx.execute(set, params!["pending_words", words.phrase().as_bytes()])?;
        tx.execute(set, params!["user", postcard::to_stdvec(&user.seeds)?])?;
        tx.commit()?;
        Ok((user, words))
    }

    /// The recovery words, until the person has seen them. They cannot be made again from the keys,
    /// so a join or a crash that stops before they are shown must not lose them.
    pub fn pending_words(&self) -> Result<Option<RecoveryWords>> {
        match self.kv_get("pending_words")? {
            Some(b) => Ok(Some(RecoveryWords::parse(std::str::from_utf8(&b)?)?)),
            None => Ok(None),
        }
    }

    /// The person has seen and kept their words: forget them on this device.
    pub fn words_shown(&self) -> Result<()> {
        self.kv_delete("pending_words")
    }

    pub fn user(&self) -> Result<Option<UserKeys>> {
        Ok(match self.kv_get("user")? {
            Some(b) => Some(UserKeys::from_seeds(postcard::from_bytes::<UserSeeds>(&b)?)),
            None => None,
        })
    }

    fn me(&self) -> Result<UserKeys> {
        self.user()?.ok_or_else(|| anyhow!("this device has no person yet"))
    }

    pub fn workspace(&self) -> Result<Option<WorkspaceId>> {
        Ok(match self.kv_get("workspace")? {
            Some(b) => Some(postcard::from_bytes(&b)?),
            None => None,
        })
    }

    fn workspace_id(&self) -> Result<WorkspaceId> {
        self.workspace()?.ok_or_else(|| anyhow!("this device is in no workspace yet"))
    }

    pub fn state(&self) -> Result<State> {
        log::replay_opened(&self.workspace_id()?, &self.opened()?)
    }

    fn opened(&self) -> Result<BTreeMap<Hash32, Entry>> {
        let mut cache = self.opened.lock().unwrap();
        if cache.is_none() {
            let entries = self.entries()?;
            *cache = Some(entries.iter().filter_map(|e| Some((e.hash(), e.open().ok()?))).collect());
        }
        Ok(cache.clone().unwrap_or_default())
    }

    pub fn endpoint_id(&self) -> [u8; 32] {
        *self.device.iroh_secret().public().as_bytes()
    }

    fn hlc_device(&self) -> u64 {
        u64::from_str_radix(self.store.device(), 16).expect("the store's device id is hex")
    }

    fn device_card(&self, user: &UserKeys, name: &str) -> DeviceCard {
        DeviceCard {
            device: self.device.id(),
            user: user.id(),
            kem: self.device.kem_pub.clone(),
            endpoint: self.endpoint_id(),
            hlc_device: self.hlc_device(),
            name: name.into(),
        }
    }

    // The membership log.

    pub fn entries(&self) -> Result<Vec<SignedEntry>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select body from entries")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Keep log entries whose author signed them; a copy with a bad signature is never kept, so it
    /// cannot stand in for the real one.
    fn add_entries(&self, entries: &[SignedEntry]) -> Result<usize> {
        let mut cache = self.opened.lock().unwrap();
        let db = self.db.lock().unwrap();
        let mut added = 0;
        for e in entries {
            let Ok(entry) = e.open() else { continue };
            added += db.execute(
                "insert into entries (hash, body) values (?1, ?2) on conflict do nothing",
                params![e.hash().0.to_vec(), postcard::to_stdvec(e)?],
            )?;
            if let Some(cache) = cache.as_mut() {
                cache.entry(e.hash()).or_insert(entry);
            }
        }
        Ok(added)
    }

    fn append(&self, author: &UserKeys, body: Body) -> Result<SignedEntry> {
        let state = self.state()?;
        let e = SignedEntry::sign(
            &Entry {
                workspace: Some(state.workspace),
                parents: state.heads.clone(),
                author: author.id(),
                at_ms: now_ms(),
                body,
            },
            &author.sign,
        );
        self.add_entries(std::slice::from_ref(&e))?;
        let after = self.state()?;
        if let Some((_, why)) = after.refused.iter().find(|(h, _)| h == &e.hash()) {
            return Err(anyhow!("the log refused this change: {why}"));
        }
        Ok(e)
    }

    // Keys.

    fn key_records(&self) -> Result<Vec<SignedKeyRecord>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select body from key_records")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Keep key records whose signer signed them, for this workspace. Whether each counts is judged
    /// afresh against the log every time (`key_view`), so a record that arrived before the entries it
    /// depends on counts once they arrive.
    fn add_key_records(&self, records: &[SignedKeyRecord]) -> Result<usize> {
        let ws = self.workspace_id()?;
        let mut added = 0;
        for r in records {
            if !r.open().is_ok_and(|k| k.workspace == ws) {
                continue;
            }
            added += self.db.lock().unwrap().execute(
                "insert into key_records (hash, body) values (?1, ?2) on conflict do nothing",
                params![r.hash().0.to_vec(), postcard::to_stdvec(r)?],
            )?;
        }
        Ok(added)
    }

    /// A record counts if its signer was an owner's or admin's device in the log as it stood at the
    /// record's heads; this person opens the keys of every record that counts and is wrapped to
    /// them. Who holds a key is judged only from records by current owners' and admins' devices, so
    /// someone removed since cannot make a key look shared when it is not.
    ///
    /// A key may be used for new changes (`current_key`) only if it is fresh, every current member
    /// holds it, and no removed person does. Fresh means a current owner's or admin's device made it
    /// for a log that held every removal now in effect: whoever got it, and however incomplete this
    /// device's records are, no one removed so far was meant to.
    fn key_view(&self, state: &State) -> Result<KeyView> {
        let opened = self.opened()?;
        let me = self.user()?.map(|u| u.id());
        let admin_now = |d: &DeviceId| state.live_device(d).is_some_and(|(_, m)| m.role.can_admin());
        let mut at: BTreeMap<Vec<Hash32>, Option<State>> = BTreeMap::new();
        let mut view = KeyView { keys: BTreeMap::new(), mine: vec![] };
        for signed in self.key_records()? {
            let Ok(r) = signed.read_kept() else { continue };
            if !at.contains_key(&r.log_heads) {
                at.insert(r.log_heads.clone(), log::replay_at(&state.workspace, &opened, &r.log_heads)?);
            }
            let Some(then) = &at[&r.log_heads] else { continue };
            if !then.live_device(&r.by).is_some_and(|(_, m)| m.role.can_admin()) {
                continue;
            }
            let facts = view.keys.entry((r.scope, r.key)).or_default();
            facts.version = r.version;
            if admin_now(&r.by) {
                facts.to.extend(r.wraps.iter().map(|(u, _)| *u));
                let held_every_removal = state
                    .removals
                    .iter()
                    .all(|(u, hs)| hs.iter().all(|h| then.removals.get(u).is_some_and(|t| t.contains(h))));
                if r.made == Made::New && held_every_removal {
                    facts.fresh = true;
                }
            }
            if me.is_some_and(|me| r.wraps.iter().any(|(u, _)| *u == me)) {
                view.mine.push(r);
            }
        }
        Ok(view)
    }

    /// Open every counting record wrapped to this person that this device has not opened yet.
    fn refresh_keys(&self, view: &KeyView) -> Result<()> {
        let Some(me) = self.user()? else { return Ok(()) };
        let held: BTreeSet<KeyId> = self.scope_keys()?.into_iter().map(|(_, k)| k.id).collect();
        for r in &view.mine {
            if held.contains(&r.key) {
                continue;
            }
            if let Ok(Some((scope, key))) = seal::unwrap_key(r, &me) {
                self.keep_scope_key(scope, &key)?;
            }
        }
        Ok(())
    }

    fn keep_scope_key(&self, scope: Scope, key: &ScopeKey) -> Result<()> {
        self.db.lock().unwrap().execute(
            "insert into scope_keys (id, scope, version, body) values (?1, ?2, ?3, ?4) on conflict do nothing",
            params![key.id.0.to_vec(), postcard::to_stdvec(&scope)?, key.version, postcard::to_stdvec(key)?],
        )?;
        Ok(())
    }

    fn scope_keys(&self) -> Result<Vec<(Scope, ScopeKey)>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select scope, body from scope_keys")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?)))?;
        rows.map(|row| {
            let (s, k) = row?;
            Ok((postcard::from_bytes(&s)?, postcard::from_bytes(&k)?))
        })
        .collect()
    }

    /// The key new changes in `scope` are sealed with: of the keys that may be used (see `key_view`)
    /// and this device holds, the highest version, and of two keys made at once for one version, the
    /// lower id. None if there is no such key yet.
    fn current_key(&self, scope: Scope, state: &State, view: &KeyView) -> Result<Option<ScopeKey>> {
        let members: BTreeSet<UserId> = state.members.iter().filter(|(_, m)| !m.removed).map(|(u, _)| *u).collect();
        let removed: BTreeSet<UserId> = state.members.iter().filter(|(_, m)| m.removed).map(|(u, _)| *u).collect();
        let usable: BTreeSet<KeyId> = view
            .keys
            .iter()
            .filter(|((s, _), f)| *s == scope && f.fresh && members.is_subset(&f.to) && f.to.is_disjoint(&removed))
            .map(|((_, k), _)| *k)
            .collect();
        Ok(self
            .scope_keys()?
            .into_iter()
            .filter(|(s, k)| *s == scope && usable.contains(&k.id))
            .map(|(_, k)| k)
            .min_by_key(|k| (std::cmp::Reverse(k.version), k.id)))
    }

    fn key_by_id(&self, id: &KeyId) -> Option<ScopeKey> {
        self.scope_keys().ok()?.into_iter().map(|(_, k)| k).find(|k| &k.id == id)
    }

    /// Whether this device belongs to a current owner or admin, who may make keys.
    fn may_make_keys(&self, state: &State) -> bool {
        state.live_device(&self.device.id()).is_some_and(|(_, m)| m.role.can_admin())
    }

    /// Wrap every key this device holds to the current members the records do not show holding it:
    /// someone admitted on another device, or before this device had the key, can then read what was
    /// sealed under it. Only an owner's or admin's device does this, as only their records count.
    /// Whether anything was wrapped.
    fn pass_on(&self, state: &State, view: &KeyView) -> Result<bool> {
        if !self.may_make_keys(state) {
            return Ok(false);
        }
        let members: Vec<(UserId, KemPub)> =
            state.members.iter().filter(|(_, m)| !m.removed).map(|(u, m)| (*u, m.card.kem.clone())).collect();
        let mut records = Vec::new();
        for (scope, key) in self.scope_keys()? {
            let Some(facts) = view.keys.get(&(scope, key.id)) else { continue };
            let to: Vec<(UserId, KemPub)> = members.iter().filter(|(u, _)| !facts.to.contains(u)).cloned().collect();
            if !to.is_empty() {
                records.push(seal::wrap_key(state, scope, &key, Made::PassedOn, &to, &self.device)?);
            }
        }
        self.add_key_records(&records)?;
        Ok(!records.is_empty())
    }

    /// Make a new version of the key for each of `scopes`, wrapped to every current member. The
    /// record is kept before the key is opened from it, so a crash in between leaves a key every
    /// member can open, never one only this device holds.
    fn rotate(&self, state: &State, scopes: &[Scope]) -> Result<()> {
        let members: Vec<(UserId, KemPub)> =
            state.members.iter().filter(|(_, m)| !m.removed).map(|(u, m)| (*u, m.card.kem.clone())).collect();
        let view = self.key_view(state)?;
        let mut records = Vec::new();
        for scope in scopes {
            let top = view.keys.iter().filter(|((s, _), _)| s == scope).map(|(_, f)| f.version).max();
            let key = ScopeKey::create(top.map_or(1, |v| v + 1));
            records.push(seal::wrap_key(state, *scope, &key, Made::New, &members, &self.device)?);
        }
        self.add_key_records(&records)?;
        self.refresh_keys(&self.key_view(state)?)
    }

    // Starting, inviting, joining, removing.

    /// Make a workspace with this device's person as its owner. Returns the recovery words, to show
    /// once.
    /// `license`, if any, rides in the first entry; nothing checks it yet.
    pub fn create_workspace(
        &self,
        name: &str,
        person: &str,
        device_name: &str,
        license: Option<License>,
    ) -> Result<RecoveryWords> {
        let _busy = self.busy.lock().unwrap();
        if self.workspace()?.is_some() {
            return Err(anyhow!("this device is already in a workspace"));
        }
        let (user, words) = self.make_person()?;
        let g = log::genesis(name, &user, person, license);
        self.add_entries(std::slice::from_ref(&g))?;
        self.kv_set("workspace", &postcard::to_stdvec(&WorkspaceId(g.hash()))?)?;
        self.append(&user, Body::EnrolDevice { card: self.device_card(&user, device_name) })?;
        self.rotate(&self.state()?, &Scope::ALL)?;
        Ok(words)
    }

    /// An invite link for one person. Only this device can admit with it, so its single use rests on
    /// this device's own database.
    pub fn invite(&self, role: Role, valid_for_ms: u64, license: Option<License>) -> Result<InviteLink> {
        let _busy = self.busy.lock().unwrap();
        up_to_date(&self.state()?)?;
        let me = self.me()?;
        let secret = crate::crypto::random32();
        let expires_ms = now_ms() + valid_for_ms;
        let key = invite_key(&secret).public();
        self.append(&me, Body::Invite { key, role, expires_ms, admitter: self.device.id(), license })?;
        Ok(InviteLink {
            workspace: self.workspace_id()?,
            name: self.state()?.name,
            secret,
            admit_by: self.endpoint_id(),
            expires_ms,
        })
    }

    /// On the joiner's device: make the person and the request to send to a member device.
    pub fn join_request(
        &self,
        link: &InviteLink,
        person: &str,
        device_name: &str,
    ) -> Result<(Join, Option<RecoveryWords>)> {
        let _busy = self.busy.lock().unwrap();
        if self.workspace()?.is_some() {
            return Err(anyhow!("this device is already in a workspace"));
        }
        // A retry reuses the person made the first time, and their words until they have been shown.
        let (user, words) = match self.user()? {
            Some(u) => (u, self.pending_words()?),
            None => {
                let (u, w) = self.make_person()?;
                (u, Some(w))
            }
        };
        let device = self.device_card(&user, device_name);
        Ok((Join::new(link.workspace, &link.key(), &user, person, device), words))
    }

    /// On the invite's own device: admit a joiner who proved they hold the invite, then wrap every
    /// scope key this device holds to them. `from` is the endpoint the request came over, which iroh
    /// has authenticated: it must be the device the request enrols, so only that device can ask, or
    /// ask again. Asking again gets the same welcome, and finishes any wraps a crash left undone; it
    /// must be the same person's signed request from that person's current device, so no one else
    /// (a removed person on their old device, say) can ask again in their name.
    pub fn admit(&self, join: &Join, from: &[u8; 32]) -> Result<Welcome> {
        let _busy = self.busy.lock().unwrap();
        if &join.device.endpoint != from {
            return Err(anyhow!("a join request must come from the device it enrols"));
        }
        let me = self.me()?;
        let state = self.state()?;
        up_to_date(&state)?;
        let invite =
            state.invites.get(&join.invite).ok_or_else(|| anyhow!("this invite is not one this device knows"))?;
        if invite.admitter != self.device.id() {
            return Err(anyhow!("this invite was made on another device"));
        }
        let again = invite.used_by == Some(join.user.user)
            && join.check(&state.workspace).is_ok()
            && state.live_device(&join.device.device).is_some_and(|(d, m)| d == &join.device && m.card == join.user);
        if !again {
            if invite.used_by.is_some() {
                return Err(anyhow!("this invite has already been used"));
            }
            if now_ms() > invite.expires_ms {
                return Err(anyhow!("this invite has expired"));
            }
            let admitter_sig = self.device.sign.sign(Domain::AdmitBy, &join.admit_bytes());
            self.append(&me, Body::Admit { join: Box::new(join.clone()), admitter_sig })?;
        }
        let state = self.state()?;
        let joiner = state.member(&join.user.user).ok_or_else(|| anyhow!("the admit did not take"))?;
        let to = [(join.user.user, joiner.card.kem.clone())];
        let view = self.key_view(&state)?;
        let mut records = Vec::new();
        for (scope, key) in self.scope_keys()? {
            let already = view.keys.get(&(scope, key.id)).is_some_and(|f| f.to.contains(&join.user.user));
            if !already {
                records.push(seal::wrap_key(&state, scope, &key, Made::PassedOn, &to, &self.device)?);
            }
        }
        self.add_key_records(&records)?;
        Ok(Welcome { entries: self.entries()?, keys: self.key_records()? })
    }

    /// On the joiner's device: take the welcome, after checking it is the workspace the link names
    /// and that it admits exactly this person and this device.
    pub fn accept_welcome(&self, link: &InviteLink, welcome: &Welcome) -> Result<State> {
        let me = self.me()?;
        let state = log::replay(&link.workspace, &welcome.entries)?;
        let member = state.member(&me.id()).ok_or_else(|| anyhow!("the welcome does not admit this person"))?;
        if member.card.kem != me.kem_pub
            || state.devices.get(&self.device.id()).map(|d| d.endpoint) != Some(self.endpoint_id())
        {
            return Err(anyhow!("the welcome admits someone else under this person's name"));
        }
        self.add_entries(&welcome.entries)?;
        self.kv_set("workspace", &postcard::to_stdvec(&link.workspace)?)?;
        self.add_key_records(&welcome.keys)?;
        self.refresh_keys(&self.key_view(&state)?)?;
        Ok(state)
    }

    /// Remove a person: their devices' batches after what this device holds now are refused
    /// everywhere, and every scope key moves to a new version they never receive. Until that version
    /// is here, no device seals new changes: every key it holds was made before the removal
    /// (`current_key`).
    pub fn remove(&self, user: &UserId) -> Result<()> {
        let _busy = self.busy.lock().unwrap();
        let me = self.me()?;
        let state = self.state()?;
        let devices: BTreeSet<DeviceId> =
            state.devices.values().filter(|d| &d.user == user).map(|d| d.device).collect();
        let cuts = self
            .heads()?
            .into_iter()
            .filter(|(_, d, _, _)| devices.contains(d))
            .map(|(scope, device, seq, head)| Cut { device, scope, seq, head })
            .collect();
        self.append(&me, Body::Remove { user: *user, cuts })?;
        // A device that must be updated first may still remove someone, which only takes access
        // away, but makes no keys; an updated admin's device makes them.
        let after = self.state()?;
        if after.up_to_date() {
            self.rotate(&after, &Scope::ALL)?;
        }
        Ok(())
    }

    // Batches.

    /// Per (scope, author): the highest contiguous batch number and its hash.
    fn heads(&self) -> Result<Vec<(Scope, DeviceId, u64, Hash32)>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select scope, author, seq, hash from batches order by scope, author, seq")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?, r.get::<_, i64>(2)?, r.get::<_, Vec<u8>>(3)?))
        })?;
        let mut out: BTreeMap<(Scope, DeviceId), (u64, Hash32)> = BTreeMap::new();
        for row in rows {
            let (s, a, seq, h) = row?;
            let key = (postcard::from_bytes(&s)?, postcard::from_bytes(&a)?);
            let seq = seq as u64;
            let hash = Hash32(h.try_into().map_err(|_| anyhow!("a bad hash"))?);
            let at = out.get(&key).map_or(0, |(n, _)| *n);
            if seq == at + 1 {
                out.insert(key, (seq, hash));
            }
        }
        Ok(out.into_iter().map(|((s, d), (n, h))| (s, d, n, h)).collect())
    }

    fn batches_after(&self, scope: Scope, author: &DeviceId, seq: u64) -> Result<Vec<Batch>> {
        let db = self.db.lock().unwrap();
        let mut stmt =
            db.prepare("select body from batches where scope = ?1 and author = ?2 and seq > ?3 order by seq")?;
        let rows = stmt
            .query_map(params![postcard::to_stdvec(&scope)?, postcard::to_stdvec(author)?, seq as i64], |r| {
                r.get::<_, Vec<u8>>(0)
            })?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Keep a batch. Its number must be free: a clash means two different batches for one number.
    fn keep_batch(&self, header: &BatchHeader, hash: &Hash32, batch: &Batch) -> Result<()> {
        self.db.lock().unwrap().execute(
            "insert into batches (hash, scope, author, seq, body) values (?1, ?2, ?3, ?4, ?5)",
            params![
                hash.0.to_vec(),
                postcard::to_stdvec(&header.scope)?,
                postcard::to_stdvec(&header.author)?,
                header.seq as i64,
                postcard::to_stdvec(batch)?
            ],
        )?;
        Ok(())
    }

    fn batch_at(&self, scope: Scope, author: &DeviceId, seq: u64) -> Result<Option<Hash32>> {
        let h: Option<Vec<u8>> = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "select hash from batches where scope = ?1 and author = ?2 and seq = ?3",
                params![postcard::to_stdvec(&scope)?, postcard::to_stdvec(author)?, seq as i64],
                |r| r.get(0),
            )
            .optional()?;
        Ok(h.map(|h| Hash32(h.try_into().expect("32 bytes"))))
    }

    /// Seal this device's changes made since the last call, one batch per scope. A scope with no key
    /// that may be used (see `current_key`) gets a new one if this is a current owner's or admin's
    /// device; any other device seals nothing this round and keeps its changes for the next. An
    /// owner's or admin's device first passes its keys on to members who lack them (`pass_on`).
    pub fn seal_new(&self) -> Result<usize> {
        let _busy = self.busy.lock().unwrap();
        let Some(ws) = self.workspace()? else { return Ok(0) };
        let state = self.state()?;
        if !state.up_to_date() {
            return Ok(0);
        }
        let mut view = self.key_view(&state)?;
        self.refresh_keys(&view)?;
        if self.pass_on(&state, &view)? {
            view = self.key_view(&state)?;
        }
        let from = self.kv_get("sealed_through")?.map_or(0, |b| i64::from_le_bytes(b.try_into().unwrap_or([0; 8])));
        let device_hex = self.store.device().to_owned();
        let (ops, last): (Vec<Op>, i64) = self.store.read(|r| {
            let mut stmt = r.conn().prepare(
                "select seq, hlc, tbl, id, field, value from ops where seq > ?1 and substr(hlc, -16) = ?2 order by seq",
            )?;
            let mut last = from;
            let ops = stmt
                .query_map(params![from, device_hex], |row| {
                    let seq: i64 = row.get(0)?;
                    let value: Option<String> = row.get(5)?;
                    Ok((
                        seq,
                        Op {
                            hlc: row.get(1)?,
                            table: row.get(2)?,
                            id: row.get(3)?,
                            field: row.get(4)?,
                            value: value.and_then(|v| serde_json::from_str(&v).ok()),
                        },
                    ))
                })?
                .map(|r| {
                    r.map(|(s, op)| {
                        last = last.max(s);
                        op
                    })
                })
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((ops, last))
        })?;
        if ops.is_empty() {
            return Ok(0);
        }
        let mut by_scope: BTreeMap<Scope, Vec<Op>> = BTreeMap::new();
        for op in ops {
            let table =
                krnl_core::Table::from_number(op.table).ok_or_else(|| anyhow!("a change to an unknown table"))?;
            by_scope.entry(Scope::of(table)).or_default().push(op);
        }
        let mut missing = Vec::new();
        for scope in by_scope.keys() {
            if self.current_key(*scope, &state, &view)?.is_none() {
                missing.push(*scope);
            }
        }
        if !missing.is_empty() {
            if !self.may_make_keys(&state) {
                return Ok(0);
            }
            self.rotate(&state, &missing)?;
            view = self.key_view(&state)?;
        }
        let me = self.device.id();
        let mut sealed = 0;
        for (scope, ops) in by_scope {
            let key = self
                .current_key(scope, &state, &view)?
                .ok_or_else(|| anyhow!("no key for {scope:?} even after making one"))?;
            let (seq, prev) = match self.heads()?.into_iter().find(|(s, d, _, _)| *s == scope && *d == me) {
                Some((_, _, n, h)) => (n + 1, Some(h)),
                None => (1, None),
            };
            let header = BatchHeader {
                workspace: ws,
                scope,
                author: me,
                seq,
                prev,
                key: key.id,
                log_heads: state.heads.clone(),
                salt: crate::crypto::random32(),
            };
            let batch = Batch::seal(&header, &ops, &key, &self.device)?;
            self.keep_batch(&header, &batch.hash(), &batch)?;
            sealed += 1;
        }
        self.kv_set("sealed_through", &last.to_le_bytes())?;
        Ok(sealed)
    }

    // Catch-up.

    pub fn hello(&self) -> Result<Hello> {
        Ok(Hello {
            workspace: self.workspace_id()?,
            entries: self.entries()?.iter().map(SignedEntry::hash).collect(),
            keys: self.key_records()?.iter().map(SignedKeyRecord::hash).collect(),
            have: self.heads()?.into_iter().map(|(s, d, n, _)| (s, d, n)).collect(),
        })
    }

    /// Everything this device holds that `peer` said it lacks (only the log, if this device must be
    /// updated first).
    pub fn pack_for(&self, peer: &Hello) -> Result<Pack> {
        if peer.workspace != self.workspace_id()? {
            return Err(anyhow!("that device is in another workspace"));
        }
        let their_entries: BTreeSet<&Hash32> = peer.entries.iter().collect();
        let their_keys: BTreeSet<&Hash32> = peer.keys.iter().collect();
        let their_have: BTreeMap<(Scope, DeviceId), u64> = peer.have.iter().map(|(s, d, n)| ((*s, *d), *n)).collect();
        let mut pack = Pack {
            entries: self.entries()?.into_iter().filter(|e| !their_entries.contains(&e.hash())).collect(),
            keys: vec![],
            batches: vec![],
        };
        // A device that must be updated first passes on the log only: the peer may be someone the
        // entry it cannot read removed.
        if !self.state()?.up_to_date() {
            return Ok(pack);
        }
        pack.keys = self.key_records()?.into_iter().filter(|k| !their_keys.contains(&k.hash())).collect();
        for (scope, author, seq, _) in self.heads()? {
            let theirs = their_have.get(&(scope, author)).copied().unwrap_or(0);
            if seq > theirs {
                pack.batches.extend(self.batches_after(scope, &author, theirs)?);
            }
        }
        Ok(pack)
    }

    /// Take in what a peer sent: log entries first, then keys, then batches in order per author. A
    /// batch is applied only after the one before it, and a removed person's device's batches only if
    /// they lie on the chain that ends at the head its removal recorded. Holds `busy`, so a removal
    /// that arrives cannot slip in between sealing's reading the log and its choosing a key. A device
    /// that must be updated first takes the log and keys only.
    pub fn receive(&self, pack: &Pack) -> Result<Report> {
        let _busy = self.busy.lock().unwrap();
        let mut report = Report { entries: self.add_entries(&pack.entries)?, ..Default::default() };
        let state = self.state()?;
        report.keys = self.add_key_records(&pack.keys)?;
        self.refresh_keys(&self.key_view(&state)?)?;
        if !state.up_to_date() {
            report.not_yet += pack.batches.len();
            return Ok(report);
        }
        let mut batches: Vec<(BatchHeader, &Batch)> = Vec::new();
        for b in &pack.batches {
            match b.peek() {
                Ok(h) => batches.push((h, b)),
                Err(e) => report.refused.push(format!("a batch with an unreadable header: {e}")),
            }
        }
        batches.sort_by(|(a, _), (b, _)| (a.scope, a.author, a.seq).cmp(&(b.scope, b.author, b.seq)));
        let on_cut_chain = self.on_cut_chain(&state, &batches)?;
        for (header, batch) in batches {
            let hash = batch.hash();
            match self.batch_at(header.scope, &header.author, header.seq)? {
                Some(h) if h == hash => continue,
                Some(_) => {
                    report.refused.push(format!(
                        "two different batches {} from {:?} in {:?}: its author's device is broken or lying",
                        header.seq, header.author, header.scope
                    ));
                    continue;
                }
                None => {}
            }
            let cut = state.cuts.get(&(header.author, header.scope));
            if cut.is_some_and(|c| header.seq <= c.seq) && !on_cut_chain.contains(&hash) {
                report.not_yet += 1;
                continue;
            }
            let before = match header.seq {
                0 | 1 => None,
                n => match self.batch_at(header.scope, &header.author, n - 1)? {
                    Some(h) => Some(h),
                    None => {
                        report.not_yet += 1;
                        continue;
                    }
                },
            };
            match seal::open(batch, &state, |id| self.key_by_id(id)) {
                Ok(opened) => {
                    if opened.header.prev != before {
                        report.refused.push(format!(
                            "batch {} from {:?} does not follow the one before it",
                            header.seq, header.author
                        ));
                        continue;
                    }
                    report.rows_changed += self.store.write(|w| w.apply(&opened.ops))?;
                    self.keep_batch(&opened.header, &opened.hash, batch)?;
                    report.batches += 1;
                }
                Err(Refusal::Later(_)) => report.not_yet += 1,
                Err(Refusal::Never(why)) => {
                    self.db.lock().unwrap().execute(
                        "insert into refused (hash, why) values (?1, ?2) on conflict do nothing",
                        params![hash.0.to_vec(), why],
                    )?;
                    report.refused.push(why);
                }
            }
        }
        Ok(report)
    }

    /// The batches in `batches` that a removed person's device may still have counted: walking back
    /// from its cut's head, each named by the one after it, down to what this device already holds.
    fn on_cut_chain(&self, state: &State, batches: &[(BatchHeader, &Batch)]) -> Result<BTreeSet<Hash32>> {
        let held: BTreeMap<(Scope, DeviceId), u64> =
            self.heads()?.into_iter().map(|(s, d, n, _)| ((s, d), n)).collect();
        let sent: BTreeMap<(Scope, DeviceId, u64), (Hash32, Option<Hash32>)> =
            batches.iter().map(|(h, b)| ((h.scope, h.author, h.seq), (b.hash(), h.prev))).collect();
        let mut out = BTreeSet::new();
        for ((device, scope), cut) in &state.cuts {
            let floor = held.get(&(*scope, *device)).copied().unwrap_or(0);
            let (mut seq, mut want) = (cut.seq, Some(cut.head));
            while seq > floor {
                let Some(w) = want else { break };
                match sent.get(&(*scope, *device, seq)) {
                    Some((hash, prev)) if *hash == w => {
                        out.insert(*hash);
                        want = *prev;
                        seq -= 1;
                    }
                    _ => break,
                }
            }
        }
        Ok(out)
    }

    /// The other member devices this device can dial.
    pub fn peers(&self) -> Result<Vec<DeviceCard>> {
        let state = self.state()?;
        let me = self.device.id();
        Ok(state.devices.values().filter(|d| d.device != me && state.member(&d.user).is_some()).cloned().collect())
    }
}

/// Refuse to act on a log this version does not understand enough of (see `log`).
fn up_to_date(state: &State) -> Result<()> {
    if state.up_to_date() {
        Ok(())
    } else {
        Err(anyhow!("this device must be updated first: the log holds an entry from a later version of KRNL OS"))
    }
}
