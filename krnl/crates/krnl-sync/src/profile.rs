//! One device's side of sync: its app database (krnl-store), its sync database (`store`) and its
//! keys. Everything here is transport-free: `hello`, `pack_for` and `receive` are the whole
//! catch-up protocol, and the network layer only carries them.
//!
//! No device keeps a person's user key. The recovery words make it to sign the first entry or a
//! join, and it is dropped; the device keeps the words only until the app says the person has seen
//! them. Everything else this device signs, it signs with its own device key.
//!
//! The GATE-SYNC answers this file carries, each in one place: question 3 in `receive` (a removed
//! device's batches count only on the chain its removal's cut ends), question 6 in `may_act`.
//!
//! A workspace's first entry names where its rows came from (`Origin`): the app's workspace row and
//! the device number of the reading that created it, which for a workspace moved in from the hosted
//! app is the import's own. A device whose store holds that row from another reading (the same
//! workspace moved in on two devices from two exports) neither joins nor syncs (`same_origin`,
//! KOB-298).

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use krnl_identity::crypto::{random32, SignSecret};
use krnl_identity::log::{genesis, replay, replay_opened, Cut, Device, Entry, Following};
use krnl_identity::{
    Asking, Body, DeviceCard, DeviceId, DeviceKeys, DeviceRoot, Hash32, Join, License, Origin, PairApproval, Pending,
    RecoveryWords, Role, SignedCard, SignedEntry, State, UserId, UserKeys, WorkspaceId,
};
use krnl_store::rusqlite::{self, params, OptionalExtension};
use krnl_store::sign_in::{self, Binding, Via};
use krnl_store::{Op, Store};
use serde::{Deserialize, Serialize};

use crate::invite::InviteLink;
use crate::keys::{unwrap_key, wrap_key, KeyId, KeyRecord, KeyView, Made, ScopeKey, SignedKeyRecord};
use crate::scope::Scope;
use crate::seal::{self, Batch, BatchHeader, Refusal};
use crate::store::SyncDb;

pub struct Profile {
    pub store: Store,
    pub device: DeviceKeys,
    /// The token this device's app signs in with, as krnl-desktop and krnl-import name it:
    /// `local|` and the store's device id. Its binding (`deviceSignIns`) says who the app acts as.
    token: String,
    db: SyncDb,
    /// Held by every step that reads this device's state and then writes on it (inviting,
    /// admitting, removing, sealing, receiving), so two connections served at once cannot both use
    /// one invite or one batch number, and sealing chooses its key on a log that holds still.
    busy: Mutex<()>,
    /// The log entries kept, each opened once with its signature checked as it arrived.
    opened: Mutex<Option<BTreeMap<Hash32, Entry>>>,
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

/// What a member device hands a device it has just let in (a joiner, or a person's new device):
/// the log, the key records, and the app's `users` row of the person it lets in, which the device
/// then signs in as (KOB-299).
#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Welcome {
    pub entries: Vec<SignedEntry>,
    pub keys: Vec<SignedKeyRecord>,
    pub user: Option<String>,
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

/// The setting that keeps the `users` row an admit named for a person, so a retry gets the same.
fn user_row_key(user: &UserId) -> String {
    format!("user_row/{}", hex::encode(user.0 .0))
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// The device numbers of the clock readings that created the app's workspace row `row`, as this
/// store holds them: one, unless two exports of one workspace were moved in here.
fn creation_clocks(conn: &rusqlite::Connection, row: &str) -> Result<BTreeSet<u64>> {
    let mut stmt = conn.prepare_cached(
        "select distinct substr(hlc, -16) from ops where tbl = ?1 and id = ?2 and field = '_creationTime'",
    )?;
    let clocks = stmt
        .query_map(params![krnl_core::Table::Workspaces.number(), row], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    clocks
        .iter()
        .map(|c| u64::from_str_radix(c, 16).map_err(|_| anyhow!("a clock reading with a bad device number")))
        .collect()
}

/// Refuses when this store holds the workspace's row created by another reading than the one its
/// first entry names: the same workspace moved in on two devices from two exports, whose rows must
/// never meet, or a grant revoked between the exports and a row deleted in one come back (KOB-298).
/// A store that holds no such row is fine: the rows arrive by sync.
fn same_origin(conn: &rusqlite::Connection, state: &State) -> Result<()> {
    let Some(origin) = &state.origin else { return Ok(()) };
    if creation_clocks(conn, &origin.row)?.iter().any(|c| *c != origin.clock) {
        return Err(anyhow!(
            "this device holds its own copy of {}, moved in from another export, and the two would mix: \
             join {} on a device that has not moved it in",
            state.name,
            state.name
        ));
    }
    Ok(())
}

/// Refuses when this store holds the app's row of a workspace other than `own`: its rows would
/// travel under this workspace's keys, to people never let into it (review-309).
fn no_other_workspace(conn: &rusqlite::Connection, own: Option<&str>) -> Result<()> {
    let other: Option<String> = conn
        .query_row(
            "select id from ops where tbl = ?1 and (?2 is null or id != ?2) limit 1",
            params![krnl_core::Table::Workspaces.number(), own],
            |r| r.get(0),
        )
        .optional()?;
    match other {
        Some(id) => Err(anyhow!("this device holds another workspace ({id}), whose rows must not travel here")),
        None => Ok(()),
    }
}

/// Refuses unless this store holds at most one workspace row, and that one the origin's if the
/// workspace has one: everything this device writes is sealed to the workspace's members, so a
/// second workspace made here after joining would travel to them (review-309's fix-check). Sync
/// is for one workspace per store until places are scopes (KOB-445).
fn one_workspace(conn: &rusqlite::Connection, state: &State) -> Result<()> {
    let mut stmt = conn.prepare_cached("select distinct id from ops where tbl = ?1")?;
    let rows = stmt
        .query_map([krnl_core::Table::Workspaces.number()], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let foreign = match &state.origin {
        Some(o) => rows.iter().any(|r| *r != o.row),
        None => rows.len() > 1,
    };
    if foreign {
        return Err(anyhow!(
            "this device holds another workspace besides {}, whose rows must not travel to its members",
            state.name
        ));
    }
    Ok(())
}

impl Profile {
    /// Open (or create) this device's sync side in `dir` (its `sync.db`). `root` is the device's
    /// root, which the app keeps in the OS keychain through krnl-keys; `store` is the app database
    /// this device's changes are read from and applied to.
    pub fn open(dir: &Path, root: DeviceRoot, store: Store) -> Result<Profile> {
        std::fs::create_dir_all(dir)?;
        let device = DeviceKeys::from_root(root);
        let db = SyncDb::open(&dir.join("sync.db"), &device.sync_database_key())?;
        let token = format!("local|{}", store.device());
        let profile = Profile { store, device, token, db, busy: Mutex::new(()), opened: Mutex::new(None) };
        // Before the app writes anything, so a change it makes now is stamped after the kept ones.
        // A store holding another export of the workspace takes nothing (`receive` says why).
        if profile.workspace()?.is_some() {
            let state = profile.state()?;
            if profile.store.read(|r| same_origin(r.conn(), &state)).is_ok() {
                profile.apply_kept(&state, &mut Report::default())?;
            }
        }
        Ok(profile)
    }

    /// The iroh endpoint id other devices dial this one at, as its card names it.
    pub fn endpoint_id(&self) -> [u8; 32] {
        SignSecret::from_seed(&self.device.endpoint_seed()).public().0
    }

    /// The device number this device's changes carry in the store's clock readings.
    fn clock(&self) -> Result<u64> {
        u64::from_str_radix(self.store.device(), 16).map_err(|_| anyhow!("the store's device id is not hex"))
    }

    /// This device's card for `user`, with the clock number the store stamps its changes with.
    fn card(&self, user: UserId, name: &str) -> Result<SignedCard> {
        let card = DeviceCard { clock: self.clock()?, ..DeviceCard::new(&self.device, user, name) };
        Ok(SignedCard::of(card, &self.device))
    }

    pub fn workspace(&self) -> Result<Option<WorkspaceId>> {
        Ok(match self.db.kv_get("workspace")? {
            Some(b) => Some(postcard::from_bytes(&b)?),
            None => None,
        })
    }

    fn workspace_id(&self) -> Result<WorkspaceId> {
        self.workspace()?.ok_or_else(|| anyhow!("this device is in no workspace yet"))
    }

    pub fn state(&self) -> Result<State> {
        replay_opened(&self.workspace_id()?, &self.opened()?)
    }

    fn opened(&self) -> Result<BTreeMap<Hash32, Entry>> {
        let mut cache = self.opened.lock().unwrap();
        if cache.is_none() {
            let entries = self.db.entries()?;
            *cache = Some(entries.iter().filter_map(|e| Some((e.hash(), e.open().ok()?))).collect());
        }
        Ok(cache.clone().unwrap_or_default())
    }

    /// Refuse to act on a log this version does not understand enough of: until it is updated, the
    /// device seals nothing, admits, invites and makes keys for no one, and takes and serves no
    /// batches (GATE-SYNC question 6). It still takes and passes on log entries, and may remove.
    fn may_act(&self, state: &State) -> Result<()> {
        if state.up_to_date() {
            Ok(())
        } else {
            Err(anyhow!("this device must be updated first: the log holds an entry from a later version of KRNL OS"))
        }
    }

    // The words.

    /// The recovery words, until the person has seen them. They are the person: a join or a crash
    /// that stops before they are shown must not lose them.
    pub fn pending_words(&self) -> Result<Option<RecoveryWords>> {
        match self.db.kv_get("pending_words")? {
            Some(b) => Ok(Some(RecoveryWords::parse(std::str::from_utf8(&b)?)?)),
            None => Ok(None),
        }
    }

    /// The person has seen and kept their words: forget them on this device.
    pub fn words_shown(&self) -> Result<()> {
        self.db.kv_delete("pending_words")
    }

    // The membership log.

    pub fn entries(&self) -> Result<Vec<SignedEntry>> {
        self.db.entries()
    }

    /// Keep the entries for this workspace whose signer signed them; a copy with a bad signature is
    /// never kept, so it cannot stand in for the real one.
    fn add_entries(&self, entries: &[SignedEntry]) -> Result<usize> {
        self.add_entries_to(self.workspace_id()?, entries)
    }

    /// Forget the log entries and key records of a workspace this device never got into (a start
    /// or join that stopped before naming it), so none reach another workspace's members.
    fn forget_log(&self) -> Result<()> {
        self.db.forget_log()?;
        *self.opened.lock().unwrap() = None;
        Ok(())
    }

    /// `add_entries` for `ws`, which a device starting or joining keeps before it names the
    /// workspace its own: a crash between the two leaves it in no workspace, free to try again.
    fn add_entries_to(&self, ws: WorkspaceId, entries: &[SignedEntry]) -> Result<usize> {
        let mut cache = self.opened.lock().unwrap();
        let mut added = 0;
        for e in entries {
            let hash = e.hash();
            let Ok(entry) = e.open() else { continue };
            if entry.workspace != Some(ws) && hash != ws.0 {
                continue;
            }
            if self.db.add_entry(e)? {
                added += 1;
            }
            if let Some(cache) = cache.as_mut() {
                cache.entry(hash).or_insert(entry);
            }
        }
        Ok(added)
    }

    /// Sign `body` with this device's key after every entry this device holds, and keep it: past
    /// `MAX_PARENTS` heads, after the merge entries that takes, kept first (`State::follow_all`). An
    /// entry the log refuses is kept and passed on, without effect, like any other; the caller hears
    /// why.
    fn append(&self, body: Body) -> Result<SignedEntry> {
        let state = self.state()?;
        let at = now_ms();
        let Following { mut merges, parents } = state.follow_all(&self.device, at);
        let e = SignedEntry::sign(Some(state.workspace), parents, at, &body, &self.device);
        merges.push(e.clone());
        self.add_entries(&merges)?;
        if let Some((_, why)) = self.state()?.refused.iter().find(|(h, _)| h == &e.hash()) {
            return Err(anyhow!("the log refused this change: {why}"));
        }
        Ok(e)
    }

    // Keys.

    fn key_records(&self) -> Result<Vec<KeyRecord>> {
        self.db.key_records()?.iter().map(SignedKeyRecord::read_kept).collect()
    }

    /// Keep key records whose signer signed them, for this workspace. Whether each counts is judged
    /// afresh against the log every time (`KeyView`).
    fn add_key_records(&self, records: &[SignedKeyRecord]) -> Result<usize> {
        let ws = self.workspace_id()?;
        let mut added = 0;
        for r in records {
            if r.open().is_ok_and(|k| k.workspace == ws) && self.db.add_key_record(r)? {
                added += 1;
            }
        }
        Ok(added)
    }

    fn key_view(&self, state: &State) -> Result<KeyView> {
        KeyView::of(state, &self.opened()?, &self.key_records()?, &self.device.id())
    }

    /// Open every counting record sealed to this device whose key it does not hold yet.
    fn refresh_keys(&self, state: &State) -> Result<()> {
        let view = self.key_view(state)?;
        let held: BTreeSet<KeyId> = self.db.scope_keys()?.iter().map(|(_, k)| k.id).collect();
        for r in view.mine.iter().filter(|r| !held.contains(&r.key)) {
            if let Ok(Some((scope, key))) = unwrap_key(r, &self.device) {
                self.db.keep_scope_key(scope, &key)?;
            }
        }
        Ok(())
    }

    fn key_by_id(&self, id: &KeyId) -> Option<ScopeKey> {
        self.db.scope_keys().ok()?.into_iter().map(|(_, k)| k).find(|k| &k.id == id)
    }

    /// Whether this is a current owner's or admin's device, which makes keys.
    fn may_make_keys(&self, state: &State) -> bool {
        state.live_device(&self.device.id()).is_some_and(|(_, m)| m.role.can_admin())
    }

    /// Seal every key this device holds to the live member devices no counting record seals it to:
    /// a person admitted on another device or before this device had the key, a device paired or
    /// recovered since. Any member's device does this (decided 6 November); only an owner's or
    /// admin's record also counts as who holds the key.
    fn pass_on(&self, state: &State) -> Result<()> {
        if state.live_device(&self.device.id()).is_none() {
            return Ok(());
        }
        let view = self.key_view(state)?;
        let mut records = Vec::new();
        for (scope, key) in self.db.scope_keys()? {
            let to = view.lacking(scope, &key.id, state);
            if !to.is_empty() {
                records.push(wrap_key(state, scope, &key, Made::PassedOn, to, &self.device)?);
            }
        }
        self.add_key_records(&records)?;
        Ok(())
    }

    /// Make a new version of the key of each of `scopes`, sealed to every live member device. The
    /// record is kept before the key is opened from it, so a crash in between leaves a key every
    /// member device can open, never one only this device holds.
    fn rotate(&self, state: &State, scopes: &[Scope]) -> Result<()> {
        let view = self.key_view(state)?;
        let mut records = Vec::new();
        for scope in scopes {
            let key = ScopeKey::create(view.top_version(*scope).map_or(1, |v| v.saturating_add(1)));
            records.push(wrap_key(state, *scope, &key, Made::New, state.sealing_to(), &self.device)?);
        }
        self.add_key_records(&records)?;
        self.refresh_keys(state)
    }

    // Starting, inviting, joining, removing.

    /// Make a workspace with a new person as its owner, on this device. Returns the recovery words,
    /// to show once. `license`, if any, rides in the first entry; nothing checks it yet. `row` is
    /// the app's workspace row it shares, if any: the first entry names the reading that created
    /// it, and this device seals its rows as they are, even those the import stamped.
    pub fn create_workspace(
        &self,
        name: &str,
        person: &str,
        device_name: &str,
        license: Option<License>,
        row: Option<&str>,
    ) -> Result<RecoveryWords> {
        let _busy = self.busy.lock().unwrap();
        if self.workspace()?.is_some() {
            return Err(anyhow!("this device is already in a workspace"));
        }
        let origin = match row {
            Some(row) => Some(self.origin_of(row)?),
            None => None,
        };
        self.store.read(|r| no_other_workspace(r.conn(), row))?;
        let (user, words) = UserKeys::create();
        let first = genesis(name, &user, person, self.card(user.id(), device_name)?, now_ms(), license, origin);
        drop(user);
        let ws = WorkspaceId(first.hash());
        self.forget_log()?;
        self.add_entries_to(ws, std::slice::from_ref(&first))?;
        self.db
            .kv_set_all(&[("pending_words", words.phrase().as_bytes()), ("workspace", &postcard::to_stdvec(&ws)?)])?;
        self.rotate(&self.state()?, &Scope::ALL)?;
        Ok(words)
    }

    /// Where the app's workspace row `row` here came from, for a new workspace's first entry.
    fn origin_of(&self, row: &str) -> Result<Origin> {
        let clocks: Vec<u64> = self.store.read(|r| creation_clocks(r.conn(), row))?.into_iter().collect();
        match clocks[..] {
            [clock] => Ok(Origin { row: row.to_owned(), clock }),
            [] => Err(anyhow!("this device holds no workspace {row}")),
            _ => Err(anyhow!("this device holds workspace {row} moved in from two exports of it")),
        }
    }

    /// An invite link for one person, valid for `valid_for_ms`. Only this device can admit with it,
    /// so its single use rests on this device's own database.
    pub fn invite(&self, role: Role, valid_for_ms: u64, license: Option<License>) -> Result<InviteLink> {
        let _busy = self.busy.lock().unwrap();
        let state = self.state()?;
        self.may_act(&state)?;
        let link = InviteLink::new(state.workspace, &state.name, self.endpoint_id(), now_ms() + valid_for_ms);
        self.append(Body::Invite { key: link.key().public(), role, expires_ms: link.expires_ms, license })?;
        Ok(link)
    }

    /// On the joiner's device: a new person and the request to send to the inviting device. A retry
    /// asks again as the same person, from the words kept until they are shown.
    pub fn join_request(&self, link: &InviteLink, person: &str, device_name: &str) -> Result<(Join, RecoveryWords)> {
        let _busy = self.busy.lock().unwrap();
        if self.workspace()?.is_some() {
            return Err(anyhow!("this device is already in a workspace"));
        }
        let words = match self.pending_words()? {
            Some(words) => words,
            None => {
                let (_, words) = UserKeys::create();
                self.db.kv_set("pending_words", words.phrase().as_bytes())?;
                words
            }
        };
        let user = UserKeys::from_words(&words);
        let join = Join::new(link.workspace, &link.key(), &user, person, self.card(user.id(), device_name)?);
        Ok((join, words))
    }

    /// On the invite's own device: admit a joiner who proved they hold the invite, and seal every
    /// scope key this device holds to the joiner's device. `from` is the endpoint the request came
    /// over, which iroh authenticated: it must be the device the request enrols, so only that device
    /// can ask, or ask again. `user` is the app's `users` row the joiner signs in as, which the app
    /// makes for them; the first admit keeps it, and the joiner's device binds its sign-in to it.
    /// Asking again returns the same welcome, with the row kept, and finishes sealing keys a crash
    /// left undone.
    pub fn admit(&self, join: &Join, from: &[u8; 32], user: &str) -> Result<Welcome> {
        let _busy = self.busy.lock().unwrap();
        let state = self.state()?;
        let again = self.join_checks(&state, join, from)?;
        if !again {
            // Kept before the admit, so a crash between the two still answers a retry the same way.
            if self.db.kv_get(&user_row_key(&join.user.user))?.is_none() {
                self.db.kv_set(&user_row_key(&join.user.user), user.as_bytes())?;
            }
            self.append(Body::Admit { join: Box::new(join.clone()) })?;
        }
        let state = self.state()?;
        if state.live_device(&join.device.card.device).is_none() {
            return Err(anyhow!("the admit did not take"));
        }
        self.pass_on(&state)?;
        let kept = self.db.kv_get(&user_row_key(&join.user.user))?;
        let user = kept.map(|b| String::from_utf8(b.to_vec())).transpose()?.unwrap_or_else(|| user.to_owned());
        self.welcome(Some(user))
    }

    /// Whether `admit` would take this request, without admitting: so the app makes the joiner's
    /// `users` row only for a request it lets in (`net`). Asking again gets the same answer.
    /// A new request is tried against the log as it would be with the admit added (signed, never
    /// kept), so every rule the log applies (a device key used twice, an admitter demoted
    /// meanwhile) answers here too.
    pub fn check_join(&self, join: &Join, from: &[u8; 32]) -> Result<()> {
        let _busy = self.busy.lock().unwrap();
        let state = self.state()?;
        if self.join_checks(&state, join, from)? {
            return Ok(());
        }
        let at = now_ms();
        let Following { mut merges, parents } = state.follow_all(&self.device, at);
        let body = Body::Admit { join: Box::new(join.clone()) };
        merges.push(SignedEntry::sign(Some(state.workspace), parents, at, &body, &self.device));
        let mut entries = self.db.entries()?;
        entries.extend(merges);
        match replay(&state.workspace, &entries)?.live_device(&join.device.card.device) {
            Some((d, m)) if d.card == join.device.card && m.card == join.user => Ok(()),
            _ => Err(anyhow!("the log would not let this request in")),
        }
    }

    /// The `users` row kept for `user` by an earlier admit on this device, if any.
    pub fn kept_user_row(&self, user: &UserId) -> Result<Option<String>> {
        self.db.kv_get(&user_row_key(user))?.map(|b| Ok(String::from_utf8(b.to_vec())?)).transpose()
    }

    /// `admit`'s checks: whether the request may be admitted, and whether it was already (a retry).
    fn join_checks(&self, state: &State, join: &Join, from: &[u8; 32]) -> Result<bool> {
        if &join.device.card.endpoint != from {
            return Err(anyhow!("a join request must come from the device it enrols"));
        }
        self.may_act(state)?;
        let invite =
            state.invites.get(&join.invite).ok_or_else(|| anyhow!("this invite is not one this device knows"))?;
        if invite.device != self.device.id() {
            return Err(anyhow!("this invite was made on another device"));
        }
        // Only the first device sends the readings rows moved in carry (`seal::clocks_of`).
        if state.origin.as_ref().is_some_and(|o| o.clock == join.device.card.clock) {
            return Err(anyhow!("a join request whose clock is the one the workspace's rows came with"));
        }
        let again = invite.used_by == Some(join.user.user)
            && join.check(&state.workspace).is_ok()
            && state
                .live_device(&join.device.card.device)
                .is_some_and(|(d, m)| d.card == join.device.card && m.card == join.user);
        if !again {
            if invite.used_by.is_some() {
                return Err(anyhow!("this invite has already been used"));
            }
            if now_ms() > invite.expires_ms {
                return Err(anyhow!("this invite has expired"));
            }
            if state.live_device(&join.device.card.device).is_some()
                || state.member(&join.user.user).is_some_and(|m| !m.removed)
            {
                return Err(anyhow!("this device or person is in the workspace already"));
            }
            join.check(&state.workspace)?;
        }
        Ok(again)
    }

    fn welcome(&self, user: Option<String>) -> Result<Welcome> {
        Ok(Welcome { entries: self.db.entries()?, keys: self.db.key_records()?, user })
    }

    /// On a device just let in (a joiner, or a person's new device): take the welcome, once it holds
    /// `workspace`'s log and that log has this device live, under the card only this device can
    /// sign. This device then signs in as the person's `users` row the welcome names, through its
    /// own binding (`deviceSignIns`, via "sync"): a binding the app made by itself (via "ensure")
    /// gives way, but one to another person made by an import or an earlier join refuses the
    /// welcome, so nothing is kept. Then keep the log and the key records, and open the keys sealed
    /// to this device. The first time, this device must hold no other workspace's rows: what it
    /// holds travels to the workspace's members (a moved-in copy of the same workspace merges).
    fn accept(&self, workspace: WorkspaceId, welcome: &Welcome) -> Result<State> {
        let state = replay(&workspace, &welcome.entries)?;
        let (device, _) =
            state.live_device(&self.device.id()).ok_or_else(|| anyhow!("the welcome does not let this device in"))?;
        if device.card.endpoint != self.endpoint_id() || device.card.clock != self.clock()? {
            return Err(anyhow!("the welcome lets in another card under this device's name"));
        }
        let first = self.workspace()?.is_none();
        self.store.write(|w| {
            same_origin(w.conn(), &state)?;
            if first {
                no_other_workspace(w.conn(), state.origin.as_ref().map(|o| o.row.as_str()))?;
            }
            match &welcome.user {
                Some(user) => sign_in::bind(w, &self.token, user, Via::Sync),
                None => Ok(()),
            }
        })?;
        if first {
            self.forget_log()?;
        }
        self.add_entries_to(workspace, &welcome.entries)?;
        self.db.kv_set("workspace", &postcard::to_stdvec(&workspace)?)?;
        self.add_key_records(&welcome.keys)?;
        let state = self.state()?;
        self.refresh_keys(&state)?;
        Ok(state)
    }

    /// On the joiner's device: take the welcome from the inviting device.
    pub fn accept_welcome(&self, link: &InviteLink, welcome: &Welcome) -> Result<State> {
        let _busy = self.busy.lock().unwrap();
        if self.workspace()?.is_some_and(|ws| ws != link.workspace) {
            return Err(anyhow!("this device is already in another workspace"));
        }
        self.accept(link.workspace, welcome)
    }

    /// Remove a person: their devices' batches after what this device holds now are refused
    /// everywhere, and every scope key moves to a new version their devices never receive.
    pub fn remove(&self, user: &UserId) -> Result<()> {
        let _busy = self.busy.lock().unwrap();
        let cuts = self.cuts_for(&self.state()?, |d| d.card.user == *user)?;
        self.append(Body::Remove { user: *user, cuts })?;
        self.rotate_after_removal()
    }

    /// Remove one device (a stolen laptop, say): cut and rotate the same way.
    pub fn remove_device(&self, device: &DeviceId) -> Result<()> {
        let _busy = self.busy.lock().unwrap();
        let cuts = self.cuts_for(&self.state()?, |d| d.card.device == *device)?;
        self.append(Body::RemoveDevice { device: *device, cuts })?;
        self.rotate_after_removal()
    }

    /// Where the removed devices' work ends: per scope, the last batch of each this device holds.
    fn cuts_for(&self, state: &State, removed: impl Fn(&Device) -> bool) -> Result<Vec<Cut>> {
        let devices: BTreeSet<DeviceId> =
            state.devices.iter().filter(|(_, d)| !d.removed && removed(d)).map(|(id, _)| *id).collect();
        Ok(self
            .db
            .heads()?
            .into_iter()
            .filter(|(_, d, _, _)| devices.contains(d))
            .map(|(scope, device, seq, head)| Cut { device, stream: scope.stream(), seq, head })
            .collect())
    }

    /// After a removal, an owner's or admin's device makes new keys at once. Until one arrives no
    /// device seals: every key held was made before the removal, so none may be used
    /// (`KeyView::current`). A device that must be updated first makes no keys.
    fn rotate_after_removal(&self) -> Result<()> {
        let after = self.state()?;
        if after.up_to_date() && self.may_make_keys(&after) {
            self.rotate(&after, &Scope::ALL)?;
        }
        Ok(())
    }

    // Adding a device of one's own (the network side carries the messages).

    /// On the existing device, once the person has confirmed the codes match: enrol the new device
    /// in this workspace, and hand it the welcome.
    pub fn approve_pairing(&self, pending: &mut Pending) -> Result<(PairApproval, Welcome)> {
        let _busy = self.busy.lock().unwrap();
        let state = self.state()?;
        self.may_act(&state)?;
        let approval = pending.approve(&self.device, &[&state], now_ms())?;
        // The merges the enrolment follows go first, as the log keeps any entry's parents first.
        self.add_entries(&approval.merges)?;
        self.add_entries(&approval.enrols)?;
        // The new device is this person's, so it signs in as whoever this device signs in as.
        let user = match self.store.read(|r| sign_in::bound_user(r, &self.token))? {
            Binding::Bound { user_id, .. } => Some(user_id),
            Binding::Unbound => None,
        };
        Ok((approval, self.welcome(user)?))
    }

    /// On the new device: take the approval and the welcome, once the approval answers this
    /// device's own exchange and the log shows this device joined.
    pub fn accept_pairing(&self, asking: &Asking, approval: &PairApproval, welcome: &Welcome) -> Result<State> {
        let _busy = self.busy.lock().unwrap();
        let workspaces = asking.check(approval)?;
        let [workspace] = workspaces[..] else {
            return Err(anyhow!("this device joins one workspace at a time"));
        };
        if self.workspace()?.is_some_and(|ws| ws != workspace) {
            return Err(anyhow!("this device is already in another workspace"));
        }
        let mut welcome = welcome.clone();
        welcome.entries.extend(approval.merges.iter().chain(&approval.enrols).cloned());
        // `accept` keeps nothing unless this device is live in the log under its own card; and that
        // card must be the one this exchange sent, of the person the offer names.
        if !asking.joined(&replay(&workspace, &welcome.entries)?) {
            return Err(anyhow!("the approval does not add this device as the person who made the offer"));
        }
        self.accept(workspace, &welcome)
    }

    /// This device's card for pairing, for the person the offer names.
    pub fn pairing_card(&self, user: UserId, device_name: &str) -> Result<SignedCard> {
        self.card(user, device_name)
    }

    // Sealing.

    /// This device's own changes in the store since the last sealing (those in the clock numbers
    /// it may send, `seal::clocks_of`), and the store's change number they run to.
    fn unsealed(&self, state: &State, card: &DeviceCard) -> Result<(Vec<Op>, i64)> {
        let from =
            self.db.kv_get("sealed_through")?.map_or(0, |b| i64::from_le_bytes(b[..].try_into().unwrap_or([0; 8])));
        let clocks = seal::clocks_of(state, &self.device.id(), card);
        let Some(own) = clocks.first().map(|c| format!("{c:016x}")) else { return Ok((vec![], from)) };
        let also = clocks.get(1).map_or_else(|| own.clone(), |c| format!("{c:016x}"));
        self.store.read(|r| {
            same_origin(r.conn(), state)?;
            one_workspace(r.conn(), state)?;
            let mut stmt = r.conn().prepare(
                "select seq, hlc, tbl, id, field, value from ops where seq > ?1 and substr(hlc, -16) in (?2, ?3) \
                 order by seq",
            )?;
            let mut last = from;
            let ops = stmt
                .query_map(params![from, own, also], |row| {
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
                    r.map(|(seq, op)| {
                        last = last.max(seq);
                        op
                    })
                })
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((ops, last))
        })
    }

    /// Seal this device's changes made since the last call, one batch per scope; changes to tables
    /// sync never sends stay here. First this device opens the keys sealed to it and passes on the
    /// ones others lack. A scope with no key that may be used gets a new one if this is an owner's
    /// or admin's device; any other device seals nothing this round and keeps its changes for the
    /// next.
    pub fn seal_new(&self) -> Result<usize> {
        let _busy = self.busy.lock().unwrap();
        let Some(ws) = self.workspace()? else { return Ok(0) };
        let state = self.state()?;
        let Some((me_live, _)) = state.live_device(&self.device.id()) else { return Ok(0) };
        if self.may_act(&state).is_err() {
            return Ok(0);
        }
        let card = me_live.card.clone();
        self.refresh_keys(&state)?;
        self.pass_on(&state)?;
        let (ops, last) = self.unsealed(&state, &card)?;
        let mut by_scope: BTreeMap<Scope, Vec<Op>> = BTreeMap::new();
        for op in ops {
            let table =
                krnl_core::Table::from_number(op.table).ok_or_else(|| anyhow!("a change to an unknown table"))?;
            if let Some(scope) = Scope::of(table) {
                by_scope.entry(scope).or_default().push(op);
            }
        }
        let missing = |view: &KeyView, held: &[(Scope, ScopeKey)]| -> Vec<Scope> {
            by_scope
                .keys()
                .filter(|s| view.current(**s, &state, held.iter().map(|(_, k)| k)).is_none())
                .copied()
                .collect()
        };
        let mut view = self.key_view(&state)?;
        let mut held = self.db.scope_keys()?;
        let lacking = missing(&view, &held);
        if !lacking.is_empty() {
            if !self.may_make_keys(&state) {
                return Ok(0);
            }
            self.rotate(&state, &lacking)?;
            view = self.key_view(&state)?;
            held = self.db.scope_keys()?;
        }
        let me = self.device.id();
        let heads = self.db.heads()?;
        let mut sealed = 0;
        for (scope, ops) in &by_scope {
            let key = view
                .current(*scope, &state, held.iter().map(|(_, k)| k))
                .ok_or_else(|| anyhow!("no key for {scope:?} even after making one"))?;
            let (seq, prev) = match heads.iter().find(|(s, d, _, _)| s == scope && *d == me) {
                Some((_, _, n, h)) => (n + 1, Some(*h)),
                None => (1, None),
            };
            let header = BatchHeader {
                workspace: ws,
                scope: *scope,
                author: me,
                seq,
                prev,
                key: key.id,
                log_heads: state.heads.clone(),
                salt: *random32(),
            };
            let batch = Batch::seal(&header, ops, key, &self.device)?;
            self.db.keep_batch(&header, &batch.hash(), &batch, true)?;
            sealed += 1;
        }
        self.db.kv_set("sealed_through", &last.to_le_bytes())?;
        Ok(sealed)
    }

    // Catch-up.

    pub fn hello(&self) -> Result<Hello> {
        Ok(Hello {
            workspace: self.workspace_id()?,
            entries: self.db.entries()?.iter().map(SignedEntry::hash).collect(),
            keys: self.db.key_records()?.iter().map(SignedKeyRecord::hash).collect(),
            have: self.db.heads()?.into_iter().map(|(s, d, n, _)| (s, d, n)).collect(),
        })
    }

    /// Everything this device holds that `peer` said it lacks (only the log, if this device must be
    /// updated first: the peer may be someone the entry it cannot read removed).
    pub fn pack_for(&self, peer: &Hello) -> Result<Pack> {
        if peer.workspace != self.workspace_id()? {
            return Err(anyhow!("that device is in another workspace"));
        }
        let their_entries: BTreeSet<&Hash32> = peer.entries.iter().collect();
        let their_keys: BTreeSet<&Hash32> = peer.keys.iter().collect();
        let their_have: BTreeMap<(Scope, DeviceId), u64> = peer.have.iter().map(|(s, d, n)| ((*s, *d), *n)).collect();
        let mut pack = Pack {
            entries: self.db.entries()?.into_iter().filter(|e| !their_entries.contains(&e.hash())).collect(),
            keys: vec![],
            batches: vec![],
        };
        if self.may_act(&self.state()?).is_err() {
            return Ok(pack);
        }
        pack.keys = self.db.key_records()?.into_iter().filter(|k| !their_keys.contains(&k.hash())).collect();
        for (scope, author, seq, _) in self.db.heads()? {
            let theirs = their_have.get(&(scope, author)).copied().unwrap_or(0);
            if seq > theirs {
                pack.batches.extend(self.db.batches_after(scope, &author, theirs)?);
            }
        }
        Ok(pack)
    }

    /// Take in what a peer sent: log entries first, then key records, then batches in order per
    /// author. A batch is applied only after the one before it, and a removed device's batches only
    /// if they lie on the chain that ends at the head its removal recorded (GATE-SYNC question 3:
    /// what no remover had seen is dropped). Holds `busy`, so a removal that arrives cannot slip in
    /// between sealing's reading the log and its choosing a key. A device that must be updated first
    /// takes the log and keys only.
    pub fn receive(&self, pack: &Pack) -> Result<Report> {
        let _busy = self.busy.lock().unwrap();
        let mut report = Report { entries: self.add_entries(&pack.entries)?, ..Default::default() };
        let state = self.state()?;
        report.keys = self.add_key_records(&pack.keys)?;
        self.refresh_keys(&state)?;
        if self.may_act(&state).is_err() {
            report.not_yet += pack.batches.len();
            return Ok(report);
        }
        self.apply_kept(&state, &mut report)?;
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
            match self.db.batch_at(header.scope, &header.author, header.seq)? {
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
            let cut = state.cuts.get(&(header.author, header.scope.stream()));
            if cut.is_some_and(|c| header.seq <= c.seq) && !on_cut_chain.contains(&hash) {
                report.not_yet += 1;
                continue;
            }
            let before = match header.seq {
                0 | 1 => None,
                n => match self.db.batch_at(header.scope, &header.author, n - 1)? {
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
                    // Kept first: a crash before the store takes it leaves a batch `apply_kept`
                    // applies, never changes held only in the store, which this device could not
                    // pass on (they carry the author's clock, not this device's).
                    self.db.keep_batch(&opened.header, &opened.hash, batch, false)?;
                    self.apply_batch(&state, &opened, &mut report)?;
                }
                Err(Refusal::Later(_)) => report.not_yet += 1,
                Err(Refusal::Never(why)) => {
                    self.db.refuse(&hash, &why)?;
                    report.refused.push(why);
                }
            }
        }
        Ok(report)
    }

    /// Apply the batches kept but not yet applied (a crash came between keeping and applying),
    /// checked again against the log as it is now: one a removal since excludes is dropped
    /// (review-309's fix-check), one whose author or key is not here yet waits. Applying a batch
    /// twice changes nothing.
    fn apply_kept(&self, state: &State, report: &mut Report) -> Result<()> {
        self.store.read(|r| same_origin(r.conn(), state))?;
        for batch in self.db.unapplied()? {
            match seal::open(&batch, state, |id| self.key_by_id(id)) {
                Ok(opened) => self.apply_batch(state, &opened, report)?,
                Err(Refusal::Later(_)) => report.not_yet += 1,
                Err(Refusal::Never(why)) => {
                    self.db.forget_batch(&batch.hash())?;
                    self.db.refuse(&batch.hash(), &why)?;
                    report.refused.push(why);
                }
            }
        }
        Ok(())
    }

    /// Apply a kept batch's changes, then mark it applied. Changes the app's store cannot take
    /// refuse the batch and drop it, so one batch never stops every later one; its author's later
    /// batches wait, and a peer may send it again.
    fn apply_batch(&self, state: &State, opened: &seal::Opened, report: &mut Report) -> Result<()> {
        let applied = self.store.write(|w| {
            same_origin(w.conn(), state)?;
            w.apply(&opened.ops)
        });
        match applied {
            Ok(rows) => {
                self.db.mark_applied(&opened.hash)?;
                report.rows_changed += rows;
                report.batches += 1;
            }
            Err(e) => {
                let why = format!("changes the app's store could not take: {e:#}");
                self.db.forget_batch(&opened.hash)?;
                self.db.refuse(&opened.hash, &why)?;
                report.refused.push(why);
            }
        }
        Ok(())
    }

    /// The batches in `batches` that a removed device may still have counted: walking back from its
    /// cut's head, each named by the one after it, down to what this device already holds.
    fn on_cut_chain(&self, state: &State, batches: &[(BatchHeader, &Batch)]) -> Result<BTreeSet<Hash32>> {
        let held: BTreeMap<(Scope, DeviceId), u64> =
            self.db.heads()?.into_iter().map(|(s, d, n, _)| ((s, d), n)).collect();
        let sent: BTreeMap<(Scope, DeviceId, u64), (Hash32, Option<Hash32>)> =
            batches.iter().map(|(h, b)| ((h.scope, h.author, h.seq), (b.hash(), h.prev))).collect();
        let mut out = BTreeSet::new();
        for scope in Scope::ALL {
            let stream = scope.stream();
            for ((device, _), cut) in state.cuts.iter().filter(|((_, s), _)| *s == stream) {
                let floor = held.get(&(scope, *device)).copied().unwrap_or(0);
                let (mut seq, mut want) = (cut.seq, Some(cut.head));
                while seq > floor {
                    let Some(w) = want else { break };
                    match sent.get(&(scope, *device, seq)) {
                        Some((hash, prev)) if *hash == w => {
                            out.insert(*hash);
                            want = *prev;
                            seq -= 1;
                        }
                        _ => break,
                    }
                }
            }
        }
        Ok(out)
    }

    /// The other live member devices this device can dial.
    pub fn peers(&self) -> Result<Vec<DeviceCard>> {
        let state = self.state()?;
        let me = self.device.id();
        Ok(state
            .devices
            .iter()
            .filter(|(id, _)| **id != me && state.live_device(id).is_some())
            .map(|(_, d)| d.card.clone())
            .collect())
    }
}
