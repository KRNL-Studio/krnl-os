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
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use krnl_identity::crypto::{random32, SignSecret};
use krnl_identity::log::{genesis, replay, replay_opened, Cut, Device, Entry, Following};
use krnl_identity::{
    Asking, Body, DeviceCard, DeviceId, DeviceKeys, DeviceRoot, Hash32, Join, License, Origin, PairApproval, Pending,
    RecoveryWords, Role, SignedCard, SignedEntry, State, UserId, UserKeys, WorkspaceId,
};
use krnl_store::rusqlite::{self, params, OptionalExtension};
use krnl_store::sign_in::{self, Via};
use krnl_store::{Op, Store};
use serde::{Deserialize, Serialize};

use crate::invite::InviteLink;
use crate::keys::{unwrap_key, wrap_key, KeyId, KeyRecord, KeyView, Made, ScopeKey, SignedKeyRecord};
use crate::scope::Scope;
use crate::seal::{self, Batch, BatchHeader, Refusal};
use crate::store::SyncDb;

pub mod welcome_v2;
pub use v2::{ProfilePolicy, PullProgress, V2Profile};

pub struct Profile {
    pub store: Store,
    pub device: DeviceKeys,
    /// The token this device's app signs in with, as krnl-desktop and krnl-import name it:
    /// `local|` and the store's device id. Its binding (`deviceSignIns`) says who the app acts as.
    token: String,
    db: Arc<SyncDb>,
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
        let db = Arc::new(SyncDb::open(&dir.join("sync.db"), &device.sync_database_key())?);
        let token = format!("local|{}", store.device());
        let profile = Profile { store, device, token, db, busy: Mutex::new(()), opened: Mutex::new(None) };
        // Before the app writes anything, so a change it makes now is stamped after the kept ones.
        // A store holding another export of the workspace takes nothing (`receive` says why).
        if !profile.v2_pinned()? && profile.workspace()?.is_some() {
            let state = profile.state()?;
            if profile.store.read(|r| same_origin(r.conn(), &state)).is_ok() {
                profile.apply_kept(&state, &mut Report::default())?;
            }
        }
        Ok(profile)
    }

    fn v2_pinned(&self) -> Result<bool> {
        Ok(self.db.kv_get("workspace/2")?.is_some()
            || self.db.kv_get("source-intent/2")?.is_some()
            || welcome_v2::WelcomeOnboarding::new(&self.store, &self.db, &self.device).pending_welcome()?.is_some())
    }

    fn legacy_only(&self) -> Result<()> {
        anyhow::ensure!(!self.v2_pinned()?, "this workspace uses the v2 sync protocol");
        Ok(())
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
        self.legacy_only()?;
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
        self.legacy_only()?;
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
        self.legacy_only()?;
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
        self.legacy_only()?;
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
        self.legacy_only()?;
        if self.workspace()?.is_some_and(|ws| ws != link.workspace) {
            return Err(anyhow!("this device is already in another workspace"));
        }
        self.accept(link.workspace, welcome)
    }

    /// Remove a person: their devices' batches after what this device holds now are refused
    /// everywhere, and every scope key moves to a new version their devices never receive.
    pub fn remove(&self, user: &UserId) -> Result<()> {
        let _busy = self.busy.lock().unwrap();
        self.legacy_only()?;
        let cuts = self.cuts_for(&self.state()?, |d| d.card.user == *user)?;
        self.append(Body::Remove { user: *user, cuts })?;
        self.rotate_after_removal()
    }

    /// Remove one device (a stolen laptop, say): cut and rotate the same way.
    pub fn remove_device(&self, device: &DeviceId) -> Result<()> {
        let _busy = self.busy.lock().unwrap();
        self.legacy_only()?;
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
        self.legacy_only()?;
        let state = self.state()?;
        self.may_act(&state)?;
        // The new device will sign in as this person. Check the binding before enrolling it.
        let user = self.store.read(|r| sign_in::pairing_user(r, &self.token))?;
        let approval = pending.approve(&self.device, &[&state], now_ms())?;
        // The merges the enrolment follows go first, as the log keeps any entry's parents first.
        self.add_entries(&approval.merges)?;
        self.add_entries(&approval.enrols)?;
        Ok((approval, self.welcome(user)?))
    }

    /// On the new device: take the approval and the welcome, once the approval answers this
    /// device's own exchange and the log shows this device joined.
    pub fn accept_pairing(&self, asking: &Asking, approval: &PairApproval, welcome: &Welcome) -> Result<State> {
        let _busy = self.busy.lock().unwrap();
        self.legacy_only()?;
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
        self.legacy_only()?;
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
        self.legacy_only()?;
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
        self.legacy_only()?;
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
        self.legacy_only()?;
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

mod v2 {
    mod backup_replay;
    use super::welcome_v2::{Onboarding, WelcomeOnboarding, WelcomeV2};
    use super::*;
    use anyhow::{bail, ensure, Context};
    use krnl_core::sync_types::{Change, Feature, Field, Place, Placement, RowMutation, Scope, TypedRowId, FORMAT};
    use krnl_core::Table;
    use krnl_identity::log::replay_at;
    use krnl_identity::{Control, ControlFeature, ControlPlace, ControlRecord, ScopeRight};
    use krnl_store::sync_rebuild::{BatchEligibilityV2, SyncRowStateV2};
    use krnl_store::sync_seed::{BaselineManifestV2, BaselinePageV2, BaselineTargetV2};
    use krnl_store::{CapturedV2Mutation, Doc, Read, Scopes};
    use sha2::{Digest, Sha256};

    use crate::cut_proof::{
        advance_proof, cut_heads, eligibility, repair_limit, uncapped_stream, Eligibility, ProofStep, RepairLimit,
    };
    use crate::keys::{make_v2_epoch_key, v2_key_reader, wrap_v2_page, SignedScopedWrap};
    use crate::net::framing::{Direction, PageItem, PageRequest, Target, V2Admission, V2Host};
    use crate::net::{Net, V2Node};
    use crate::row_admission::{
        admit_row, candidate_row, page_pair_target, reciprocal_page, AdmissionError, AdmissionView, RowState,
    };
    use crate::scope::{v2_address, v2_export_operation, v2_scope_needs_rotation, v2_table};
    use crate::seal::{V2Batch, V2BatchHeader, V2BatchKey, V2Refusal};
    use crate::store::{V2Head, V2HistoryRoute, V2Link, V2OutboundBatch, V2Stream, V2_OUTBOUND_INTENT, V2_ROUND_ITEMS};

    const MODE: &str = "workspace/2";
    const CONTROL: V2HistoryRoute = V2HistoryRoute::Control;
    const SOURCE_INTENT: &str = "source-intent/2";
    const APPLY_INTENT: &str = "apply-intent/2";

    /// App-specific admission facts. These reads share the same app snapshot as batch admission.
    /// Attachments and optional data need separately verified scope evidence.
    pub trait ProfilePolicy: Send + Sync + 'static {
        fn computed_cell(&self, read: &Read<'_>, candidate: &Doc, key: &str) -> Result<bool>;
        fn attachment_scope(&self, _read: &Read<'_>, _row: &TypedRowId) -> Option<Scope> {
            None
        }
        fn optional_target_scope(&self, _read: &Read<'_>, _row: &TypedRowId) -> Option<Scope> {
            None
        }
        /// Called after the app-store and sync head commits. Consume durable dirty generations
        /// separately on startup and after successful apply/repair, including a lost callback.
        fn committed(&self, writes: Scopes);
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub struct PullProgress {
        pub committed: u16,
        pub more: bool,
    }

    #[derive(Default, Serialize, Deserialize)]
    struct PullCheckpoint {
        page: usize,
        route: u16,
        progressed: bool,
    }

    #[derive(Serialize, Deserialize)]
    struct SourceIntent {
        workspace: WorkspaceId,
        manifest: [u8; 32],
        entries: Vec<SignedEntry>,
    }

    #[derive(Serialize, Deserialize)]
    struct OutboxPlan {
        frontier: Vec<Hash32>,
        groups: Vec<(Scope, Vec<RowMutation>)>,
    }

    pub struct V2Profile {
        pub(super) profile: Arc<Profile>,
        policy: Arc<dyn ProfilePolicy>,
        #[cfg(test)]
        pub(super) interrupt: Mutex<Option<Boundary>>,
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    pub(super) enum Boundary {
        BeforeSource,
        AfterSource,
        BeforeOutbox,
        AfterOutbox,
        BeforeApply,
        AfterApply,
    }

    fn sha256(bytes: &[u8]) -> [u8; 32] {
        Sha256::digest(bytes).into()
    }

    impl V2Profile {
        pub fn new(profile: Arc<Profile>, policy: Arc<dyn ProfilePolicy>) -> Self {
            let weak = Arc::downgrade(&profile);
            let policy_check = policy.clone();
            profile.store.set_sync_write_check(move |tx, seq, rows| {
                if !rows.iter().any(shared_capture) {
                    return Ok(());
                }
                let profile = weak.upgrade().context("v2 profile was closed")?;
                let db = &profile.db;
                let (workspace, pending) = if let Some(bytes) = db.kv_get(MODE)? {
                    (postcard::from_bytes(&bytes)?, Vec::new())
                } else if let Some(bytes) = db.kv_get(SOURCE_INTENT)? {
                    let intent: SourceIntent = postcard::from_bytes(&bytes)?;
                    (intent.workspace, intent.entries)
                } else {
                    (WelcomeOnboarding::pending_workspace(db)?.context("v2 workspace is not pinned")?, Vec::new())
                };
                let mut log = profile.opened()?;
                for entry in pending {
                    log.insert(entry.hash(), entry.open()?);
                }
                let state = replay_opened(&workspace, &log)?;
                let plan = plan_outbox(tx, &state, &log, profile.device.id(), policy_check.as_ref(), rows, None)?;
                tx.save_sync_outbox_plan_v2(seq, &serde_json::to_vec(&plan)?)
            });
            Self {
                profile,
                policy,
                #[cfg(test)]
                interrupt: Mutex::new(None),
            }
        }

        fn boundary(&self, boundary: Boundary) -> Result<()> {
            #[cfg(test)]
            {
                let mut interrupt = self.interrupt.lock().unwrap();
                if *interrupt == Some(boundary) {
                    *interrupt = None;
                    bail!("interrupted at commit boundary");
                }
            }
            let _ = boundary;
            Ok(())
        }

        pub(super) fn db(&self) -> &SyncDb {
            &self.profile.db
        }

        fn onboarding(&self) -> WelcomeOnboarding<'_> {
            WelcomeOnboarding::new(&self.profile.store, self.db(), &self.profile.device)
        }

        fn workspace(&self) -> Result<WorkspaceId> {
            if let Some(bytes) = self.db().kv_get(MODE)? {
                return Ok(postcard::from_bytes(&bytes)?);
            }
            self.onboarding().pending_welcome()?.map(|pin| pin.workspace).context("v2 sync is not enabled")
        }

        pub(super) fn graph(&self) -> Result<(State, BTreeMap<Hash32, Entry>)> {
            let log = self.profile.opened()?;
            Ok((replay_opened(&self.workspace()?, &log)?, log))
        }

        /// Serialize join, pair and recovery acceptance with network and outbox activity.
        /// Acceptance inputs come from the authenticated admission flow. Persisted onboarding
        /// remains resumable even if the caller loses the original session.
        pub fn accept_onboarding(
            &self,
            accept: impl FnOnce(WelcomeOnboarding<'_>) -> Result<Onboarding>,
        ) -> Result<Onboarding> {
            let _gate = self.profile.busy.lock().unwrap();
            let result = accept(self.onboarding());
            *self.profile.opened.lock().unwrap() = None;
            result
        }

        /// Retain the signed bootstrap privately until the app snapshot and capture commit.
        /// Recovery completes publication only when that transaction committed.
        pub fn enable_source(
            &self,
            workspace: WorkspaceId,
            entries: &[SignedEntry],
            manifest: &BaselineManifestV2,
            pages: &[BaselinePageV2],
            legacy_head: i64,
        ) -> Result<()> {
            let _gate = self.profile.busy.lock().unwrap();
            self.recover_source()?;
            let mut combined = self.db().entries()?;
            combined.extend_from_slice(entries);
            let state = replay(&workspace, &combined)?;
            ensure!(state.waiting.is_empty(), "source is missing membership ancestors");
            let pin = WelcomeV2::from_state(&state, self.profile.device.id())?;
            ensure!(
                state.origin.as_ref().is_none_or(|original| original.row == pin.workspace_row.id()),
                "v2 bootstrap differs from the original workspace row"
            );
            ensure!(
                state.controls.authority.is_some_and(|authority| authority.device == self.profile.device.id()),
                "only the signed authority can seed the source"
            );
            ensure!(
                self.db()
                    .kv_get(MODE)?
                    .map(|bytes| postcard::from_bytes::<WorkspaceId>(&bytes))
                    .transpose()?
                    .is_none_or(|current| current == workspace)
                    && self.onboarding().pending_welcome()?.is_none(),
                "another v2 workspace or admission is pinned"
            );
            ensure!(
                self.profile.workspace()?.is_none_or(|existing| existing == workspace),
                "another workspace is pinned"
            );
            self.profile.store.read(|r| no_other_workspace(r.conn(), Some(pin.workspace_row.id())))?;
            let intent = SourceIntent { workspace, manifest: pin.baseline.0, entries: entries.to_vec() };
            self.db().kv_set(SOURCE_INTENT, &postcard::to_stdvec(&intent)?)?;
            self.boundary(Boundary::BeforeSource)?;
            let installed = self.profile.store.write(|tx| {
                WelcomeOnboarding::begin_pinned_baseline(
                    tx,
                    &pin,
                    manifest,
                    BaselineTargetV2::Source { legacy_head },
                    sha256,
                )?;
                for page in pages {
                    tx.install_baseline_page_v2(pin.baseline.0, page, sha256)?;
                }
                ensure!(
                    matches!(tx.sync_row_state_v2(&pin.user_row)?, SyncRowStateV2::Live(_))
                        && tx.get(Table::Users, pin.user_row.id())?.is_some(),
                    "source baseline lacks the signed user row"
                );
                if let sign_in::Binding::Bound { user_id, via } = sign_in::bound_user(tx, &self.profile.token)? {
                    ensure!(
                        user_id == pin.user_row.id() || via == Via::Ensure,
                        "source is signed in as another person"
                    );
                }
                ensure!(
                    !sign_in::needs_shared_reselection(tx, &self.profile.token)?,
                    "select the source sign-in before sharing"
                );
                tx.activate_baseline_v2(pin.baseline.0, self.profile.device.id().0 .0)?;
                sign_in::bind(tx, &self.profile.token, pin.user_row.id(), Via::Sync)
            });
            if let Err(error) = installed {
                self.recover_source()?;
                return Err(error);
            }
            self.boundary(Boundary::AfterSource)?;
            self.recover_source()
        }

        fn recover_source(&self) -> Result<()> {
            let Some(bytes) = self.db().kv_get(SOURCE_INTENT)? else {
                return self.recover_old_source_pin();
            };
            let intent: SourceIntent = postcard::from_bytes(&bytes)?;
            let committed = self.profile.store.read(|r| {
                Ok(r.sync_capture_device_v2()? == Some(self.profile.device.id().0 .0)
                    && r.baseline_progress_v2()?.is_some_and(|p| p.complete() && p.manifest_id == intent.manifest))
            })?;
            if committed {
                for entry in &intent.entries {
                    self.keep_control(intent.workspace, entry)?;
                }
                self.db().kv_set(MODE, &postcard::to_stdvec(&intent.workspace)?)?;
            }
            self.db().kv_delete(SOURCE_INTENT)
        }

        fn recover_old_source_pin(&self) -> Result<()> {
            let Some(mode) = self.db().kv_get(MODE)? else { return Ok(()) };
            let workspace: WorkspaceId = postcard::from_bytes(&mode)?;
            let uncommitted = self
                .profile
                .store
                .read(|r| Ok(r.sync_capture_device_v2()?.is_none() && r.baseline_progress_v2()?.is_none()))?;
            if !uncommitted || self.onboarding().pending_welcome()?.is_some() {
                return Ok(());
            }
            let log = self.profile.opened()?;
            let local: Vec<_> = log.iter().filter(|(_, entry)| entry.workspace == Some(workspace)).collect();
            let mut controls: BTreeSet<_> =
                local.iter().filter(|(_, entry)| entry.control.is_some()).map(|(hash, _)| **hash).collect();
            loop {
                let previous = controls.len();
                let dependants: Vec<_> = local
                    .iter()
                    .filter(|(_, entry)| entry.parents.iter().any(|parent| controls.contains(parent)))
                    .map(|(hash, _)| **hash)
                    .collect();
                controls.extend(dependants);
                if controls.len() == previous {
                    break;
                }
            }
            self.db().discard_uncommitted_source(MODE, &controls)?;
            *self.profile.opened.lock().unwrap() = None;
            Ok(())
        }

        fn keep_control(&self, workspace: WorkspaceId, signed: &SignedEntry) -> Result<()> {
            let hash = signed.hash();
            let item = signed.open()?;
            ensure!(item.workspace == Some(workspace) || hash == workspace.0, "control belongs to another workspace");
            self.db().add_entry(signed)?;
            *self.profile.opened.lock().unwrap() = None;
            self.db().keep_v2_history(&CONTROL, hash, &postcard::to_stdvec(signed)?, None)?;
            Ok(())
        }

        /// Append a signed local membership entry, including removals, under the same gate as
        /// receive. Pause shared app publication if the new graph requires upgrade or cut proofs.
        pub fn retain_controls(&self, entries: &[SignedEntry]) -> Result<()> {
            let _gate = self.profile.busy.lock().unwrap();
            let workspace = self.workspace()?;
            for signed in entries {
                self.keep_control(workspace, signed)?;
            }
            self.reconcile()
        }

        /// Store an authored successor and its request ID before asking the service to witness it.
        pub fn stage_backup_control(
            &self,
            change: Control,
            signer: &impl krnl_identity::log::Signs,
            at: u64,
        ) -> Result<crate::backup::Proposal> {
            let _gate = self.profile.busy.lock().unwrap();
            let (current, _) = self.graph()?;
            if let Some(bytes) = self.db().kv_get("backup/control-pending/1")? {
                let pending: crate::backup::Proposal = postcard::from_bytes(&bytes)?;
                let transition = pending.transition()?;
                if current.controls.head == Some(transition.predecessor) {
                    ensure!(transition.change == change, "another backup control is pending");
                    return Ok(pending);
                }
                ensure!(
                    current.shared_controls().is_some()
                        && current.waiting.is_empty()
                        && current
                            .controls
                            .backup
                            .as_ref()
                            .is_some_and(|w| { current.controls.head == Some(w.receipt.successor) }),
                    "backup control is pending without a witnessed successor"
                );
                // The hosted CAS has already chosen a successor. Recover local publication
                // before replacing the staged request, including after a crash before cleanup.
                self.reconcile()?;
                self.db().kv_delete("backup/control-pending/1")?;
            }
            let proposal = crate::backup::Proposal::prepare(&current, change, signer, at)?;
            proposal.preview(&current, &self.db().entries()?)?;
            self.db().kv_set("backup/control-pending/1", &postcard::to_stdvec(&proposal)?)?;
            Ok(proposal)
        }

        pub fn pending_backup_control(&self) -> Result<Option<crate::backup::Proposal>> {
            self.db().kv_get("backup/control-pending/1")?.map(|bytes| Ok(postcard::from_bytes(&bytes)?)).transpose()
        }

        /// Publish only once both the native successor and the matching host receipt verify.
        pub fn publish_backup_control(
            &self,
            proposal: &crate::backup::Proposal,
            pin: krnl_identity::SignPub,
            receipt: &krnl_identity::backup::ControlReceipt,
        ) -> Result<()> {
            let _gate = self.profile.busy.lock().unwrap();
            let (current, _) = self.graph()?;
            let additions = proposal.verified_entries(&current, &self.db().entries()?, pin, receipt)?;
            for signed in additions {
                self.keep_control(current.workspace, &signed)?;
            }
            self.reconcile()?;
            if self.pending_backup_control()?.as_ref() == Some(proposal) {
                self.db().kv_delete("backup/control-pending/1")?;
            }
            Ok(())
        }

        /// Keep the policy stable across the host's singleton ledger transaction. A freshly
        /// authenticated status is required while backup is enabled.
        pub fn with_backup_authority<R>(
            &self,
            status: Option<crate::backup::client::Status>,
            recovery_reconciled: bool,
            effect: impl FnOnce(&State) -> Result<R>,
        ) -> Result<R> {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, _) = self.graph()?;
            ensure!(state.shared_controls().is_some(), "backup authority policy is unavailable");
            if state.controls.backup.as_ref().is_none_or(|backup| !backup.enabled())
                && self.pending_backup_control()?.is_some()
            {
                anyhow::bail!("backup activation is pending");
            }
            crate::backup::require_current_authority(
                &state,
                self.profile.device.id(),
                status.as_ref().map(crate::backup::client::Status::receipt),
                recovery_reconciled,
            )?;
            effect(&state)
        }

        pub fn backup_control_intent(
            &self,
            proposal: &crate::backup::Proposal,
        ) -> Result<krnl_identity::log::BackupIntent> {
            let _gate = self.profile.busy.lock().unwrap();
            proposal.preview(&self.graph()?.0, &self.db().entries()?)
        }

        pub fn backup_floors(&self) -> Result<crate::backup::client::Floors> {
            use crate::backup::client::{Floors, Journal};
            let _gate = self.profile.busy.lock().unwrap();
            let (state, _) = self.graph()?;
            Ok(Floors {
                control: state.controls.backup.as_ref().map(|w| (w.receipt.generation, w.receipt.successor)),
                checkpoint: Journal(self.db()).floor()?.map(|receipt| receipt.checkpoint.into()),
            })
        }

        pub fn remember_backup_status(&self, status: &crate::backup::client::Status) -> Result<()> {
            use crate::backup::client::Journal;
            let _gate = self.profile.busy.lock().unwrap();
            let (state, _) = self.graph()?;
            ensure!(
                state.controls.backup.as_ref().is_some_and(|w| w.enabled() && &w.receipt == status.receipt()),
                "hosted status does not match the native backup head"
            );
            if let Some(entry) = status.checkpoints().first() {
                Journal(self.db()).remember(&entry.receipt)?;
            }
            Ok(())
        }

        pub fn pending_backup_upload(&self) -> Result<Option<crate::backup::client::Upload>> {
            crate::backup::client::Journal(self.db()).pending()
        }

        pub fn stage_backup_upload(
            &self,
            base: Option<krnl_identity::backup::CheckpointRef>,
            ciphertext: crate::backup::format::Ciphertext,
        ) -> Result<crate::backup::client::Upload> {
            use crate::backup::client::{Journal, Upload};
            let _gate = self.profile.busy.lock().unwrap();
            let journal = Journal(self.db());
            let (state, _) = self.graph()?;
            let w = state.controls.backup.as_ref().filter(|w| w.enabled()).context("backup is not enabled")?;
            ensure!(
                ciphertext.manifest.head.0 == w.receipt.successor.0
                    && ciphertext.manifest.control_generation == w.receipt.generation
                    && journal.floor()?.map(|receipt| receipt.checkpoint.into()) == base,
                "checkpoint or upload base is behind the verified backup state"
            );
            let upload = Upload::new(base, ciphertext)?;
            journal.stage(&upload)?;
            Ok(upload)
        }

        pub fn finish_backup_upload(&self, receipt: &crate::backup::client::CheckpointReceipt) -> Result<()> {
            use crate::backup::client::Journal;
            use crate::backup::format::{Hex, Target};
            let _gate = self.profile.busy.lock().unwrap();
            let journal = Journal(self.db());
            let Some(upload) = journal.pending()? else {
                ensure!(journal.floor()?.as_ref() == Some(receipt), "no matching staged backup upload");
                return Ok(());
            };
            let (state, _) = self.graph()?;
            let w = state.controls.backup.as_ref().filter(|w| w.enabled()).context("backup is not enabled")?;
            ensure!(
                receipt.head.0 == w.receipt.successor.0 && receipt.control_generation == w.receipt.generation,
                "checkpoint receipt is behind the native backup head"
            );
            let target = Target { workspace: state.workspace, backup_id: Hex(w.receipt.backup_id.0) };
            upload.verify_receipt(target, w.receipt_key, receipt)?;
            // Save the verified floor first. A crash before clearing the stage replays the
            // exact commit and observes the same floor.
            journal.remember(receipt)?;
            journal.clear(upload.ciphertext.manifest.upload_id)
        }

        /// The host uses this after a verified stale-base refusal or explicit cancellation.
        pub fn discard_backup_upload(&self, upload_id: crate::backup::format::Hex<16>) -> Result<()> {
            let _gate = self.profile.busy.lock().unwrap();
            crate::backup::client::Journal(self.db()).clear(upload_id)
        }

        /// Create policy records from the current exact frontier. The caller translates normal
        /// API authorization and membership/grant intents before entering this method.
        pub fn author_control(&self, change: Control, at: u64) -> Result<Hash32> {
            let _gate = self.profile.busy.lock().unwrap();
            let (current, _) = self.graph()?;
            ensure!(
                self.pending_backup_control()?.is_none(),
                "a staged backup control must settle before authoring a native control"
            );
            ensure!(
                current
                    .shared_controls()
                    .and_then(|c| c.authority)
                    .is_some_and(|p| p.device == self.profile.device.id()),
                "local device is not the pinned authority"
            );
            let following = current.follow_all(&self.profile.device, at);
            let entry = SignedEntry::sign_control(
                current.workspace,
                following.parents,
                at,
                &ControlRecord { predecessor: current.controls.head.unwrap_or(current.workspace.0), change },
                &self.profile.device,
            );
            let hash = entry.hash();
            let mut combined = self.db().entries()?;
            combined.extend(following.merges.iter().cloned());
            combined.push(entry.clone());
            let proposed = replay(&current.workspace, &combined)?;
            ensure!(proposed.controls.head == Some(hash), "signed control was not accepted");
            for signed in following.merges.iter().chain(std::iter::once(&entry)) {
                self.keep_control(current.workspace, signed)?;
            }
            self.reconcile()?;
            Ok(hash)
        }

        pub fn recover(&self) -> Result<Onboarding> {
            let _gate = self.profile.busy.lock().unwrap();
            *self.profile.opened.lock().unwrap() = None;
            self.recover_source()?;
            let progress = match self.workspace() {
                Ok(_) => {
                    let (state, _) = self.graph()?;
                    if state.live_device(&self.profile.device.id()).is_none() && state.waiting.is_empty() {
                        self.reconcile()?;
                        return Ok(Onboarding::NotStarted);
                    }
                    if self.is_active(&state)? {
                        Onboarding::Active
                    } else {
                        self.onboarding().resume_onboarding_v2()?
                    }
                }
                Err(_) => self.onboarding().resume_onboarding_v2()?,
            };
            *self.profile.opened.lock().unwrap() = None;
            if progress == Onboarding::AwaitingLog {
                return Ok(progress);
            }
            let workspace = match self.workspace() {
                Ok(workspace) => workspace,
                Err(_) if progress == Onboarding::NotStarted => return Ok(progress),
                Err(error) => return Err(error),
            };
            for signed in self.db().entries()? {
                if signed.open().is_ok_and(|entry| entry.workspace == Some(workspace) || signed.hash() == workspace.0) {
                    self.keep_control(workspace, &signed)?;
                }
            }
            self.reconcile()?;
            if progress == Onboarding::CatchingUp {
                return self.onboarding().resume_onboarding_v2();
            }
            if progress == Onboarding::NotStarted && self.is_active(&self.graph()?.0)? {
                return Ok(Onboarding::Active);
            }
            Ok(progress)
        }

        fn baseline_ready(&self, state: &State) -> Result<bool> {
            let Ok(pin) = WelcomeV2::from_state(state, self.profile.device.id()) else { return Ok(false) };
            self.profile.store.read(|r| {
                Ok(r.baseline_progress_v2()?.is_some_and(|p| p.complete() && p.manifest_id == pin.baseline.0)
                    && r.get(Table::Workspaces, pin.workspace_row.id())?.is_some())
            })
        }

        fn is_active(&self, state: &State) -> Result<bool> {
            if !self.baseline_ready(state)? {
                return Ok(false);
            }
            let pin = WelcomeV2::from_state(state, self.profile.device.id())?;
            self.profile.store.read(|r| {
                Ok(r.sync_capture_device_v2()? == Some(self.profile.device.id().0 .0)
                    && r.get(Table::Users, pin.user_row.id())?.is_some()
                    && matches!(sign_in::bound_user(r, &self.profile.token)?, sign_in::Binding::Bound { user_id, .. } if user_id == pin.user_row.id()))
            })
        }

        pub async fn start(self: &Arc<Self>, net: Net, admission: Arc<dyn V2Admission>) -> Result<V2Node> {
            self.recover()?;
            V2Node::start(&self.profile.device, self.profile.db.clone(), net, self.clone(), admission).await
        }

        /// Run host authentication and its app transaction against one stable signed graph.
        /// Callbacks may use the app store and must not re-enter this profile.
        pub fn with_active_policy<T>(&self, run: impl FnOnce(&State) -> Result<T>) -> Result<T> {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, _) = self.graph()?;
            ensure!(self.is_active(&state)? && state.waiting.is_empty(), "v2 policy is not ready for shared writes");
            self.reconcile()?;
            run(&state)
        }

        /// Give controls their own request so no data is pulled against stale membership.
        pub fn control_request() -> PageRequest {
            PageRequest { targets: vec![Target::History(CONTROL)], start_at: 0 }
        }

        /// Pull at most one control and one payload round. Controls always take the first
        /// round, and a completed sweep that made progress schedules a fresh inventory pass.
        /// The host serializes calls per peer and schedules the next call when `more` is true.
        pub async fn pull_next(self: &Arc<Self>, node: &V2Node, address: iroh::EndpointAddr) -> Result<PullProgress> {
            let control = node.pull(address.clone(), Self::control_request()).await?;
            if control.more || control.committed != 0 {
                return Ok(PullProgress { committed: control.committed, more: true });
            }
            let local = self.clone();
            let endpoint = address.id;
            let (key, pages, mut checkpoint) = tokio::task::spawn_blocking(move || {
                let peer = local.member(endpoint)?;
                let key = format!("pull-page/2/{}", hex::encode(peer.0 .0));
                let pages = local.requests(peer)?;
                let checkpoint = local
                    .db()
                    .kv_get(&key)?
                    .map(|bytes| serde_json::from_slice(&bytes))
                    .transpose()?
                    .unwrap_or_else(PullCheckpoint::default);
                Ok::<_, anyhow::Error>((key, pages, checkpoint))
            })
            .await??;
            if pages.is_empty() {
                self.db().kv_delete(&key)?;
                return Ok(PullProgress { committed: 0, more: false });
            }
            if checkpoint.page >= pages.len() {
                checkpoint = PullCheckpoint::default();
            }
            let mut request = pages[checkpoint.page].clone();
            if usize::from(checkpoint.route) < request.targets.len() {
                request.start_at = checkpoint.route;
            }
            let end = node.pull(address, request).await?;
            checkpoint.progressed |= end.committed != 0;
            if end.more {
                checkpoint.route = end.next_route;
            } else {
                checkpoint.page += 1;
                checkpoint.route = 0;
            }
            let more = checkpoint.page < pages.len() || checkpoint.progressed;
            if checkpoint.page == pages.len() {
                self.db().kv_delete(&key)?;
            } else {
                self.db().kv_set(&key, &serde_json::to_vec(&checkpoint)?)?;
            }
            Ok(PullProgress { committed: end.committed, more })
        }

        /// Derive bounded key, inventory, history and exact proof targets from current policy.
        /// Inventory continuations belong to the remote peer and are stored by commit().
        pub fn requests(&self, peer: DeviceId) -> Result<Vec<PageRequest>> {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, log) = self.graph()?;
            ensure!(state.live_device(&peer).is_some(), "peer is no longer enrolled");
            let mut keys = Vec::new();
            let mut proofs = Vec::new();
            let mut data = Vec::new();
            for scope in scopes(&state, &log)? {
                if !self.can_exchange(&state, peer, &scope) {
                    continue;
                }
                keys.push(Target::History(V2HistoryRoute::Key(scope.clone(), self.profile.device.id())));
                let after = self.inventory_cursor(peer, &scope)?;
                data.push(Target::Inventory { scope: scope.clone(), after });
                let mut seen = self.streams(&scope)?;
                let advertised = self.remote_streams(peer, &scope)?;
                seen.extend(advertised);
                seen.sort_by_key(|s| s.author);
                seen.dedup();
                for stream in seen {
                    for cut in cut_heads(&state, &stream)? {
                        if let ProofStep::Need(next) = advance_proof(self.db(), &stream, cut, V2_ROUND_ITEMS)? {
                            if let Some(hash) = next.hash {
                                proofs.push(Target::Proof { stream: stream.clone(), hash, offset: 0 });
                            }
                        }
                    }
                    data.push(Target::History(V2HistoryRoute::Batch(stream)));
                }
            }
            Ok([keys, proofs, data]
                .into_iter()
                .flat_map(|targets| {
                    targets
                        .chunks(V2_ROUND_ITEMS)
                        .map(|targets| PageRequest { targets: targets.to_vec(), start_at: 0 })
                        .collect::<Vec<_>>()
                })
                .collect())
        }
    }

    fn scopes(state: &State, log: &BTreeMap<Hash32, Entry>) -> Result<BTreeSet<Scope>> {
        let controls = state.shared_controls().context("shared policy unavailable")?;
        let workspace = TypedRowId::new(Table::Workspaces, controls.bootstrap.as_ref().unwrap().workspace_row.clone())?;
        log.values()
            .filter_map(|entry| {
                let Control::SetPolicy { policy, .. } = &entry.control.as_ref()?.change else { return None };
                controls.policies.get(&policy.address).filter(|current| policy.epoch <= current.epoch)?;
                Some((|| {
                    let place = match &policy.address.place {
                        ControlPlace::Workspace => Place::Workspace,
                        ControlPlace::Project(id) => Place::Project(TypedRowId::new(Table::Projects, id.clone())?),
                        ControlPlace::RestrictedFolder(id) => {
                            Place::RestrictedFolder(TypedRowId::new(Table::Folders, id.clone())?)
                        }
                    };
                    let feature = match policy.address.feature {
                        ControlFeature::Workspace => Feature::Workspace,
                        ControlFeature::Chat => Feature::Chat,
                        ControlFeature::Issues => Feature::Issues,
                        ControlFeature::Docs => Feature::Docs,
                        ControlFeature::Boards => Feature::Boards,
                    };
                    let scope = Scope { workspace: workspace.clone(), place, feature, epoch: policy.epoch };
                    Ok(crate::scope::v2_epoch_birth(state, log, &scope).map(|_| scope))
                })())
            })
            .collect::<Result<Vec<_>>>()
            .map(|scopes| scopes.into_iter().flatten().collect())
    }

    fn route_key(prefix: &str, scope: &Scope) -> Result<String> {
        Ok(format!("{prefix}/{}", hex::encode(sha256(&serde_json::to_vec(scope)?))))
    }

    fn staged_bytes(db: &SyncDb, peer: DeviceId, chunk: &crate::store::V2Chunk) -> Result<Vec<u8>> {
        let mut bytes = Vec::with_capacity(chunk.total);
        while bytes.len() < chunk.total {
            let part = db.v2_staged_chunk(peer, chunk.hash, bytes.len())?.context("missing durable fragment")?;
            bytes.extend_from_slice(&part.bytes);
        }
        ensure!(bytes.len() == chunk.total, "staged item size differs");
        Ok(bytes)
    }

    impl V2Profile {
        fn can_exchange(&self, state: &State, peer: DeviceId, scope: &Scope) -> bool {
            v2_key_reader(state, scope, peer) && v2_key_reader(state, scope, self.profile.device.id())
        }

        fn inventory_key(peer: DeviceId, scope: &Scope) -> Result<String> {
            route_key(&format!("inventory/2/{}", hex::encode(peer.0 .0)), scope)
        }

        fn remote_inventory(&self, peer: DeviceId, scope: &Scope) -> Result<(i64, BTreeSet<DeviceId>)> {
            let key = Self::inventory_key(peer, scope)?;
            self.db()
                .kv_get(&key)?
                .map(|b| serde_json::from_slice(&b).map_err(Into::into))
                .unwrap_or_else(|| Ok((0, BTreeSet::new())))
        }

        fn inventory_cursor(&self, peer: DeviceId, scope: &Scope) -> Result<i64> {
            Ok(self.remote_inventory(peer, scope)?.0)
        }

        fn remote_streams(&self, peer: DeviceId, scope: &Scope) -> Result<Vec<V2Stream>> {
            Ok(self
                .remote_inventory(peer, scope)?
                .1
                .into_iter()
                .map(|author| V2Stream { scope: scope.clone(), author })
                .collect())
        }

        fn streams(&self, scope: &Scope) -> Result<Vec<V2Stream>> {
            let mut streams = Vec::new();
            let mut after = 0;
            loop {
                let page = self.db().v2_inventory(scope, after, V2_ROUND_ITEMS)?;
                let Some(last) = page.last() else { break };
                after = last.position;
                streams.extend(page.into_iter().map(|row| row.stream));
            }
            Ok(streams)
        }

        fn save_key(&self, key: &V2BatchKey) -> Result<()> {
            let scope = route_key("scope-key/2", key.scope())?;
            if let Some(existing) = self.db().kv_get(&scope)? {
                ensure!(existing.as_slice() == key.id().0, "competing scoped epoch keys");
            }
            let secret = format!("batch-key/2/{}", hex::encode(key.id().0));
            self.db().kv_set_all(&[(&scope, &key.id().0), (&secret, key.secret_bytes())])
        }

        fn batch_key(&self, scope: &Scope, id: KeyId) -> Result<Option<V2BatchKey>> {
            let secret = format!("batch-key/2/{}", hex::encode(id.0));
            self.db()
                .kv_get(&secret)?
                .map(|bytes| {
                    let key = V2BatchKey::new(scope.clone(), bytes.as_slice().try_into()?)?;
                    ensure!(key.id() == id, "stored scoped key disagrees with its ID");
                    Ok(key)
                })
                .transpose()
        }

        /// The authority creates and wraps the exact signed current epoch key. Retries do not
        /// add a second wrap for the same eligible recipient in an epoch.
        pub fn publish_keys(&self, scope: &Scope) -> Result<()> {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, log) = self.graph()?;
            ensure!(
                self.is_active(&state)? || self.backup_rotation_allowed(&state, scope)?,
                "v2 profile is not active"
            );
            let key = match make_v2_epoch_key(&state, &log, scope, &self.profile.device) {
                Ok(key) => key,
                Err(error) => {
                    let route = V2HistoryRoute::Key(scope.clone(), self.profile.device.id());
                    let Some(mut chunk) =
                        self.db().v2_chunk(&route, Default::default(), crate::store::V2_FRAME_BYTES)?
                    else {
                        return Err(error);
                    };
                    let mut bytes = std::mem::take(&mut chunk.bytes);
                    while bytes.len() < chunk.total {
                        let part = self
                            .db()
                            .v2_chunk_by_hash(&route, chunk.hash, bytes.len(), crate::store::V2_FRAME_BYTES)?
                            .context("historical wrap is missing a fragment")?;
                        bytes.extend_from_slice(&part.bytes);
                    }
                    let wrap: SignedScopedWrap = postcard::from_bytes(&bytes)?;
                    wrap.verify(&state, &log)?.context("historical wrap lacks its signed frontier")?.open(
                        &state,
                        &log,
                        &self.profile.device,
                    )?
                }
            };
            self.save_key(key.batch_key())?;
            let mut after = None;
            loop {
                let page = wrap_v2_page(&state, &log, &key, &self.profile.device, after, 64)?;
                for (recipient, wrap) in page.records {
                    let route = V2HistoryRoute::Key(scope.clone(), recipient);
                    if !self.db().v2_has_history(&route, Default::default())? {
                        self.db().keep_v2_history(&route, wrap.hash(), &postcard::to_stdvec(&wrap)?, None)?;
                    }
                }
                after = page.continuation;
                if after.is_none() {
                    break;
                }
            }
            self.reconcile()
        }

        /// Capture the app snapshot and flush only its durable local transactions. The profile
        /// gate keeps inbound sync, control and key changes out of the capture boundary.
        pub fn capture_backup(
            &self,
            target: crate::backup::format::Target,
            base: Option<krnl_identity::backup::CheckpointRef>,
            keys: &crate::backup::format::BackupKeys,
            attachments: impl FnOnce(&Read<'_>, &State) -> Result<Vec<crate::backup::export::Attachment>>,
        ) -> Result<crate::backup::format::Ciphertext> {
            use crate::backup::export::{AcceptedBatch, CapturedApp, ReplayKey, Snapshot};
            use crate::backup::format::{PART_BYTES, PART_COUNT};

            let _gate = self.profile.busy.lock().unwrap();
            self.reconcile()?;
            let (state, log) = self.graph()?;
            let local = self.profile.device.id();
            let controls = state.shared_controls().context("backup signed policy is unavailable")?;
            ensure!(
                state.waiting.is_empty()
                    && self.is_active(&state)?
                    && state.workspace == target.workspace
                    && controls.authority.is_some_and(|authority| authority.device == local)
                    && controls
                        .backup
                        .as_ref()
                        .is_some_and(|w| w.enabled() && w.receipt.backup_id.0 == target.backup_id.0),
                "backup requires the active, witnessed local authority"
            );
            let heads_before = self.db().backup_stream_heads()?;
            let app = self.profile.store.read(|read| {
                let outbox_head = read.backup_outbox_head_v2()?;
                let blobs = attachments(read, &state)?;
                for attachment in &blobs {
                    let manifest = &attachment.manifest.body;
                    ensure!(
                        crate::backup::attachments::claim_scope(read, &state, &manifest.claim, &manifest.storage)?
                            == manifest.scope,
                        "backup attachment does not match the admitted claim scope"
                    );
                }
                Ok(CapturedApp {
                    outbox_head,
                    baseline: read.backup_baseline_v2(sha256)?,
                    fences: read.backup_authority_fences(state.workspace.0 .0)?,
                    attachments: blobs,
                })
            })?;
            ensure!(self.db().v2_outbound_cursor()? <= app.outbox_head, "backup outbox moved past the app snapshot");
            while self.db().v2_outbound_cursor()? < app.outbox_head {
                ensure!(
                    self.seal_outbox_through(Some(app.outbox_head))?.is_some(),
                    "backup could not seal up to the captured outbox frontier"
                );
            }

            let streams = self.db().backup_stream_heads()?;
            ensure!(
                heads_before
                    .iter()
                    .filter(|(stream, _)| stream.author != local)
                    .eq(streams.iter().filter(|(stream, _)| stream.author != local)),
                "remote stream advanced across the backup capture boundary"
            );
            let mut history = Vec::new();
            let mut replay_keys = BTreeMap::new();
            let mut history_bytes = 0usize;
            for (stream, tip) in &streams {
                ensure!(v2_key_reader(&state, &stream.scope, local), "backup authority cannot read accepted stream");
                let caps = cut_heads(&state, stream)?;
                if let Some(cap) = caps.iter().min_by_key(|cap| cap.sequence) {
                    ensure!(*cap == *tip, "accepted stream has an incomplete signed backup cut");
                }
                let mut branch = Vec::new();
                let mut hash = tip.hash;
                while let Some(at) = hash {
                    let batch = self.batch_bytes(stream, at)?;
                    history_bytes = history_bytes.saturating_add(batch.header.len() + batch.ciphertext.len());
                    ensure!(history_bytes < PART_BYTES * (PART_COUNT - 1), "backup history exceeds checkpoint limit");
                    let checked = batch.authenticate(&state, &log).map_err(batch_error)?;
                    let link = checked.link();
                    ensure!(
                        link.hash == at && checked.stream() == *stream,
                        "retained backup batch does not match its stream"
                    );
                    ensure!(
                        self.profile.store.read(|read| read.apply_receipt_v2(&at.0))?.is_some(),
                        "accepted backup batch lacks its durable app receipt"
                    );
                    let key_id = checked.header().key;
                    if let std::collections::btree_map::Entry::Vacant(key) = replay_keys.entry(key_id) {
                        let material = self
                            .batch_key(&stream.scope, key_id)?
                            .context("accepted backup batch is missing its scope key")?;
                        key.insert(ReplayKey::from_batch_key(&material));
                    }
                    hash = link.previous;
                    branch.push(AcceptedBatch { stream: stream.clone(), link, batch });
                }
                history.extend(branch.into_iter().rev());
            }
            for cut in controls.cuts.values().filter(|cut| cut.sequence > 0) {
                ensure!(
                    history.iter().any(|item| {
                        item.link.hash == cut.head
                            && item.link.sequence == cut.sequence
                            && v2_address(&item.stream.scope) == cut.stream.address
                            && item.stream.scope.epoch == cut.stream.epoch
                            && item.stream.author == cut.stream.device
                    }),
                    "backup signed cut is missing accepted history"
                );
            }
            Snapshot::from_capture(
                &state,
                self.db().entries()?,
                streams,
                history,
                replay_keys.into_values().collect(),
                app,
            )?
            .encrypt(target, base, keys)
        }

        /// Seal one complete captured local transaction. Repeating after interruption either
        /// uses the old cursor or observes all retained envelopes for the already advanced cursor.
        pub fn seal_outbox(&self) -> Result<Option<usize>> {
            let _gate = self.profile.busy.lock().unwrap();
            self.seal_outbox_through(None)
        }

        fn seal_outbox_through(&self, high_water: Option<u64>) -> Result<Option<usize>> {
            let (state, log) = self.graph()?;
            ensure!(self.is_active(&state)? && state.waiting.is_empty(), "v2 policy is not ready for shared writes");
            self.reconcile()?;
            let cursor = self.db().v2_outbound_cursor()?;
            let local = self.profile.device.id();
            let next = self.profile.store.read(|r| {
                let Some((next, rows)) = r.sync_outbox_v2(cursor.try_into()?, 1)?.into_iter().next() else {
                    return Ok(None);
                };
                if high_water.is_some_and(|max| next as u64 > max) {
                    return Ok(None);
                }
                let plan = match r.sync_outbox_plan_v2(next)? {
                    Some(plan) => serde_json::from_slice(&plan)?,
                    None => plan_outbox(r, &state, &log, local, self.policy.as_ref(), rows, Some(next))?,
                };
                Ok(Some((u64::try_from(next)?, plan)))
            })?;
            let Some((next, plan)) = next else { return Ok(None) };
            let mut sealed = Vec::new();
            for (scope, mutations) in plan.groups {
                if uncapped_stream(&state, &V2Stream { scope: scope.clone(), author: local }) == Some(scope.epoch) {
                    ensure!(!v2_scope_needs_rotation(&state, &log, &scope)?, "scope needs rotation before sealing");
                }
                let key = self.db().kv_get(&route_key("scope-key/2", &scope)?)?.context("scope key has not arrived")?;
                let key = self.batch_key(&scope, KeyId(key.as_slice().try_into()?))?.context("scope key is absent")?;
                let stream = V2Stream { scope, author: local };
                ensure!(
                    cut_heads(&state, &stream)?.is_empty() && self.db().v2_first_fork(&stream)?.is_none(),
                    "local author stream is fenced"
                );
                let head = self.db().v2_accepted_head(&stream)?;
                let batch = V2Batch::seal(
                    V2BatchHeader {
                        format: FORMAT,
                        workspace: state.workspace,
                        scope: stream.scope.clone(),
                        author: local,
                        sequence: head.sequence + 1,
                        previous: head.hash,
                        key: key.id(),
                        frontier: plan.frontier.clone(),
                        salt: [0; 32],
                    },
                    &mutations,
                    &key,
                    &self.profile.device,
                )?;
                let authenticated = batch.authenticate(&state, &log).map_err(batch_error)?;
                let link = authenticated.link();
                authenticated.open(&state, &log, self.db(), |_, _| Some(key)).map_err(batch_error)?;
                sealed.push((stream, link, postcard::to_stdvec(&batch)?));
            }
            let batches = sealed
                .iter()
                .map(|(stream, link, bytes)| V2OutboundBatch { stream, link: *link, bytes })
                .collect::<Vec<_>>();
            self.boundary(Boundary::BeforeOutbox)?;
            ensure!(self.db().keep_v2_outbound(cursor, next, &batches)?, "outbox cursor changed");
            self.boundary(Boundary::AfterOutbox)?;
            // Local materialization already committed with F4's transaction, so restart can
            // publish the durable local envelope without generating an apply receipt for itself.
            self.reconcile()?;
            Ok(Some(batches.len()))
        }

        fn keep_batch(
            &self,
            state: &State,
            log: &BTreeMap<Hash32, Entry>,
            stream: &V2Stream,
            hash: Hash32,
            bytes: &[u8],
        ) -> Result<()> {
            let batch: V2Batch = postcard::from_bytes(bytes)?;
            let authenticated = batch.authenticate(state, log).map_err(batch_error)?;
            let link = authenticated.link();
            ensure!(
                authenticated.stream() == *stream && link.hash == hash,
                "batch differs from requested route or hash"
            );
            self.db().keep_v2_history(&V2HistoryRoute::Batch(stream.clone()), hash, bytes, Some(link))?;
            Ok(())
        }

        fn batch_bytes(&self, stream: &V2Stream, hash: Hash32) -> Result<V2Batch> {
            let route = V2HistoryRoute::Batch(stream.clone());
            let mut bytes = Vec::new();
            loop {
                let chunk = self
                    .db()
                    .v2_chunk_by_hash(&route, hash, bytes.len(), crate::store::V2_FRAME_BYTES)?
                    .context("missing authenticated batch payload")?;
                bytes.extend_from_slice(&chunk.bytes);
                if bytes.len() == chunk.total {
                    break;
                }
            }
            Ok(postcard::from_bytes(&bytes)?)
        }

        fn associate_outbound(
            &self,
            state: &State,
            log: &BTreeMap<Hash32, Entry>,
            stream: &V2Stream,
            link: V2Link,
        ) -> Result<()> {
            if self.profile.store.read(|r| r.apply_receipt_v2(&link.hash.0))?.is_some() {
                return Ok(());
            }
            let batch = self.batch_bytes(stream, link.hash)?;
            let auth = batch.authenticate(state, log).map_err(batch_error)?;
            ensure!(auth.link() == link && auth.stream() == *stream, "outbound intent differs from the retained batch");
            let mut key_error = None;
            let opened = auth.open_payload(|scope, id| match self.batch_key(scope, id) {
                Ok(key) => key,
                Err(error) => {
                    key_error = Some(error);
                    None
                }
            });
            if let Some(error) = key_error {
                return Err(error);
            }
            let opened = opened.map_err(batch_error)?;
            self.profile
                .store
                .write(|tx| tx.associate_outbound_v2(&opened.provenance, &opened.mutations, v2_export_operation))
        }

        fn reconcile(&self) -> Result<()> {
            let (state, log) = self.graph()?;
            if state.shared_controls().is_none() {
                return Ok(());
            }
            if state.controls.backup.as_ref().is_some_and(|backup| !backup.enabled()) {
                crate::backup::client::Journal(self.db()).disable()?;
            }
            let mut writes = Scopes::default();
            let mut streams = Vec::new();
            for scope in scopes(&state, &log)? {
                streams.extend(self.streams(&scope)?);
            }
            let outbound: Option<Vec<(V2Stream, V2Link)>> =
                self.db().kv_get(V2_OUTBOUND_INTENT)?.map(|bytes| serde_json::from_slice(&bytes)).transpose()?;
            for (stream, link) in outbound.iter().flatten() {
                self.associate_outbound(&state, &log, stream, *link)?;
            }
            let mut repair = BTreeMap::new();
            let intent: Option<(V2Stream, V2Link)> =
                self.db().kv_get(APPLY_INTENT)?.map(|bytes| serde_json::from_slice(&bytes)).transpose()?;
            let mut heads = Vec::new();
            for stream in &streams {
                let cuts = cut_heads(&state, stream)?;
                for &cut in &cuts {
                    while matches!(advance_proof(self.db(), stream, cut, V2_ROUND_ITEMS)?, ProofStep::Continue(_)) {}
                }
                let before = self.db().v2_accepted_head(stream)?;
                if stream.author == self.profile.device.id() {
                    // Upgrade retained local heads from the older outbox which kept no app receipt.
                    let mut hash = before.hash;
                    while let Some(at) = hash {
                        if self.profile.store.read(|r| r.apply_receipt_v2(&at.0))?.is_some() {
                            break;
                        }
                        let link = self.db().v2_branch_link(stream, at)?.context("local head has no retained link")?;
                        self.associate_outbound(&state, &log, stream, link)?;
                        hash = link.previous;
                    }
                }
                let mut after = before;
                let mut link = before.hash;
                while let Some(hash) = link {
                    let node = self.db().v2_branch_link(stream, hash)?.context("accepted head has no retained link")?;
                    if eligibility(self.db(), &state, stream, node)? == Eligibility::Eligible {
                        break;
                    }
                    repair.insert(hash.0, BatchEligibilityV2::Excluded);
                    after = V2Head::checked(node.sequence - 1, node.previous)?;
                    link = node.previous;
                }
                if before != after {
                    heads.push((stream, before, after));
                }
            }
            for (stream, link) in outbound.iter().flatten() {
                if eligibility(self.db(), &state, stream, *link)? != Eligibility::Eligible {
                    repair.insert(link.hash.0, BatchEligibilityV2::Excluded);
                }
            }
            let exclude_intent = if let Some((stream, link)) = &intent {
                if eligibility(self.db(), &state, stream, *link)? != Eligibility::Eligible
                    || (!v2_key_reader(&state, &stream.scope, self.profile.device.id())
                        && !self.backup_can_replay(&state)?)
                {
                    repair.insert(link.hash.0, BatchEligibilityV2::Excluded);
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if !repair.is_empty() {
                let (_, affected) = self.profile.store.write_tracked(|tx| tx.repair_sync_batches_v2(&repair))?;
                for (stream, before, after) in heads {
                    ensure!(self.db().replace_v2_head(stream, before, after)?, "accepted head changed during repair");
                }
                if exclude_intent {
                    self.db().kv_delete(APPLY_INTENT)?;
                }
                writes.merge(affected);
            }
            if outbound.is_some() {
                self.db().kv_delete(V2_OUTBOUND_INTENT)?;
            }
            if let Some((stream, link)) = intent.filter(|_| !exclude_intent) {
                let head = self.db().v2_accepted_head(&stream)?;
                if head.hash == Some(link.hash)
                    || self.profile.store.read(|r| r.apply_receipt_v2(&link.hash.0))?.is_none()
                {
                    self.db().kv_delete(APPLY_INTENT)?;
                } else if let Some(affected) = self.apply_next(&state, &log, &stream)? {
                    writes.merge(affected);
                } else {
                    self.policy.committed(writes);
                    return Ok(());
                }
            }
            // Keep trying while any stream supplies a missing parent for another. Each pass
            // advances at least one durable stream head or stops.
            loop {
                let mut advanced = false;
                for stream in &streams {
                    if let Some(affected) = self.apply_next(&state, &log, stream)? {
                        advanced = true;
                        writes.merge(affected);
                    }
                }
                if !advanced {
                    if self.onboarding().pending_welcome()?.is_some()
                        && state.waiting.is_empty()
                        && self.baseline_ready(&state)?
                        && !self.is_active(&state)?
                    {
                        self.onboarding().resume_onboarding_v2()?;
                    }
                    self.policy.committed(writes);
                    return Ok(());
                }
            }
        }

        fn next_link(&self, state: &State, stream: &V2Stream, head: V2Head) -> Result<Option<V2Link>> {
            let sequence = head.sequence + 1;
            let cuts = cut_heads(state, stream)?;
            let limit = repair_limit(self.db(), state, stream)?;
            let link = match (limit, cuts.iter().min_by_key(|cut| cut.sequence)) {
                (RepairLimit::Exact(end), Some(cut)) if sequence <= end.sequence => {
                    let hash = self
                        .db()
                        .v2_proved_hash(stream, cut.proof_id(), sequence)?
                        .context("verified cut has no link")?;
                    self.db().v2_branch_link(stream, hash)?
                }
                (RepairLimit::Unbounded, None) => self.db().v2_unique_link_at(stream, sequence)?,
                (RepairLimit::Exact(end), None) if sequence <= end.sequence => {
                    self.db().v2_unique_link_at(stream, sequence)?
                }
                _ => None,
            };
            Ok(link.filter(|link| link.previous == head.hash))
        }

        fn apply_next(
            &self,
            state: &State,
            log: &BTreeMap<Hash32, Entry>,
            stream: &V2Stream,
        ) -> Result<Option<Scopes>> {
            let head = self.db().v2_accepted_head(stream)?;
            let Some(link) = self.next_link(state, stream, head)? else { return Ok(None) };
            if stream.author != self.profile.device.id()
                && !v2_key_reader(state, &stream.scope, self.profile.device.id())
                && !self.backup_can_replay(state)?
            {
                return Ok(None);
            }
            let batch = self.batch_bytes(stream, link.hash)?;
            let auth = match batch.authenticate(state, log) {
                Ok(auth) => auth,
                Err(error) => return self.wait_or_refuse(link.hash, error),
            };
            ensure!(auth.link() == link && auth.stream() == *stream, "retained batch disagrees with its link");
            let mut key_error = None;
            let opened = auth.open(state, log, self.db(), |scope, id| match self.batch_key(scope, id) {
                Ok(key) => key,
                Err(error) => {
                    key_error = Some(error);
                    None
                }
            });
            if let Some(error) = key_error {
                return Err(error);
            }
            let opened = match opened {
                Ok(opened) => opened,
                Err(error) => return self.wait_or_refuse(link.hash, error),
            };
            let writes = if stream.author == self.profile.device.id() {
                self.associate_outbound(state, log, stream, link)?;
                let (_, writes) = self.profile.store.write_tracked(|tx| {
                    tx.repair_sync_batches_v2(&BTreeMap::from([(link.hash.0, BatchEligibilityV2::Eligible)]))
                })?;
                writes
            } else {
                let past =
                    replay_at(&state.workspace, log, &opened.header.frontier)?.context("verified frontier vanished")?;
                let (applied, writes) = self.profile.store.write_tracked(|tx| {
                    if let Some(receipt) = tx.apply_receipt_v2(&link.hash.0)? {
                        ensure!(receipt.batch == opened.provenance, "receipt provenance differs from signed batch");
                        self.record_apply_intent(stream, link)?;
                        tx.repair_sync_batches_v2(&BTreeMap::from([(link.hash.0, BatchEligibilityV2::Eligible)]))?;
                        return Ok(true);
                    }
                    let mut view = View::new(tx, &past, self.policy.as_ref())?;
                    view.backup_attachments = self.backup_attachment_scopes(state)?;
                    let mut pending =
                        opened.mutations.iter().map(|mutation| (&mutation.row, mutation)).collect::<BTreeMap<_, _>>();
                    while !pending.is_empty() {
                        let count = pending.len();
                        for mutation in
                            opened.mutations.iter().filter(|row| pending.contains_key(&row.row)).collect::<Vec<_>>()
                        {
                            if !pending.contains_key(&mutation.row) {
                                continue;
                            }
                            let Some(before) = view.before_candidate(mutation)? else { continue };
                            let result = view.admit_page_pair(mutation, before.as_ref(), &pending, &stream.scope);
                            let admitted = match result.and_then(|other| {
                                if other.is_none() {
                                    admit_row(&view, mutation, before.as_ref(), &stream.scope)?;
                                }
                                Ok(other)
                            }) {
                                Ok(Some(other)) => {
                                    pending.remove(&other);
                                    true
                                }
                                Ok(None) => {
                                    view.overlay_mutation(mutation, before);
                                    true
                                }
                                Err(AdmissionError::MissingRow(_)) => false,
                                Err(AdmissionError::Store(error)) => return Err(error),
                                Err(error) => {
                                    self.db().refuse(&link.hash, &format!("row admission: {error:?}"))?;
                                    return Ok(false);
                                }
                            };
                            if admitted {
                                pending.remove(&mutation.row);
                            }
                        }
                        if count == pending.len() {
                            return Ok(false);
                        }
                    }
                    self.record_apply_intent(stream, link)?;
                    tx.apply_batch_v2(&opened.provenance, &opened.mutations)?;
                    Ok(true)
                })?;
                if !applied {
                    return Ok(None);
                }
                self.boundary(Boundary::AfterApply)?;
                writes
            };
            let next = V2Head::checked(link.sequence, Some(link.hash))?;
            ensure!(self.db().replace_v2_head(stream, head, next)?, "accepted head changed during apply");
            if stream.author != self.profile.device.id() {
                self.db().kv_delete(APPLY_INTENT)?;
            }
            Ok(Some(writes))
        }

        fn record_apply_intent(&self, stream: &V2Stream, link: V2Link) -> Result<()> {
            self.db().kv_set(APPLY_INTENT, &serde_json::to_vec(&(stream, link))?)?;
            self.boundary(Boundary::BeforeApply)
        }

        fn wait_or_refuse(&self, hash: Hash32, refusal: V2Refusal) -> Result<Option<Scopes>> {
            if let V2Refusal::Rejected(reason) = refusal {
                self.db().refuse(&hash, &reason)?;
            }
            Ok(None)
        }
    }

    fn shared_capture(row: &CapturedV2Mutation) -> bool {
        let table = row.mutation.row.table();
        v2_table(table).is_some()
            && row.before.iter().chain(row.after.iter()).any(|doc| {
                table != Table::DatabaseViews
                    || doc.get("visibility").and_then(serde_json::Value::as_str) != Some("personal")
            })
    }

    fn plan_outbox(
        read: &Read<'_>,
        state: &State,
        log: &BTreeMap<Hash32, Entry>,
        local: DeviceId,
        policy: &dyn ProfilePolicy,
        rows: Vec<CapturedV2Mutation>,
        legacy_at: Option<i64>,
    ) -> Result<OutboxPlan> {
        let mut groups = BTreeMap::<Scope, Vec<RowMutation>>::new();
        let current_scopes = scopes(state, log)?;
        let mut view = View::new(read, state, policy)?;
        view.legacy_at = legacy_at;
        // The app transaction already authorized all of these rows. Keep that snapshot's
        // dependency decisions, including the before images of rows deleted together.
        view.overlay.extend(
            rows.iter()
                .filter(|row| row.mutation.row.table() != Table::Members)
                .map(|row| (row.mutation.row.clone(), row.after.as_ref().or(row.before.as_ref()).cloned())),
        );
        for captured in rows.into_iter().filter(shared_capture) {
            let mut mutation = captured.mutation;
            let table = mutation.row.table();
            let candidate = captured.after.as_ref().or(captured.before.as_ref()).expect("shared capture has an image");
            let mut fields = BTreeMap::new();
            let mut deletion = None;
            for op in mutation.operations.iter().filter_map(|op| v2_export_operation(table, op)) {
                let field = match &op.change {
                    Change::Set { field, .. } | Change::Clear { field } => field,
                    Change::Delete => {
                        deletion = Some(op);
                        break;
                    }
                };
                if let Field::Cell(key) = field {
                    if view.computed_cell(candidate, key)? {
                        continue;
                    }
                }
                // F4 captures intervening writes for audit. Only the final value of
                // each field in the committed transaction participates on the wire.
                fields.insert(field.clone(), op);
            }
            mutation.operations = deletion.map_or_else(|| fields.into_values().collect(), |op| vec![op]);
            if mutation.operations.is_empty() {
                continue;
            }
            let mut admitted = None;
            for scope in &current_scopes {
                if state.scope_right(&local, &v2_address(scope), scope.epoch) != Some(ScopeRight::Edit) {
                    continue;
                }
                mutation.placement = Placement {
                    before: captured.before.as_ref().map(|_| scope.clone()),
                    after: captured.after.as_ref().map(|_| scope.clone()),
                };
                match admit_row(&view, &mutation, captured.before.as_ref(), scope) {
                    Ok(_) => {
                        admitted = Some(scope.clone());
                        break;
                    }
                    Err(AdmissionError::Store(error)) => return Err(error),
                    Err(_) => {}
                }
            }
            let scope = admitted.context("local mutation has no authorized, single-audience route")?;
            groups.entry(scope).or_default().push(mutation);
        }
        seal::check_outbox(state, local, &groups)?;
        Ok(OutboxPlan { frontier: state.heads.clone(), groups: groups.into_iter().collect() })
    }

    fn batch_error(error: V2Refusal) -> anyhow::Error {
        anyhow!("v2 batch: {error:?}")
    }

    #[derive(Clone)]
    struct View<'a, 'db> {
        read: &'a Read<'db>,
        state: &'a State,
        policy: &'a dyn ProfilePolicy,
        workspace: TypedRowId,
        overlay: BTreeMap<TypedRowId, Option<Doc>>,
        backup_attachments: BTreeMap<TypedRowId, Scope>,
        legacy_at: Option<i64>,
    }

    impl<'a, 'db> View<'a, 'db> {
        fn new(read: &'a Read<'db>, state: &'a State, policy: &'a dyn ProfilePolicy) -> Result<Self> {
            let bootstrap =
                state.shared_controls().and_then(|c| c.bootstrap.as_ref()).context("no signed bootstrap")?;
            Ok(Self {
                read,
                state,
                policy,
                workspace: TypedRowId::new(Table::Workspaces, bootstrap.workspace_row.clone())?,
                overlay: BTreeMap::new(),
                backup_attachments: BTreeMap::new(),
                legacy_at: None,
            })
        }

        fn address(&self, place: &Place, feature: Feature) -> krnl_identity::PolicyAddress {
            v2_address(&Scope { workspace: self.workspace.clone(), place: place.clone(), feature, epoch: 1 })
        }

        fn before(&self, mutation: &RowMutation) -> Result<Option<Doc>> {
            match self.read.sync_row_state_v2(&mutation.row)? {
                SyncRowStateV2::Live(origin) if origin == mutation.origin => {
                    return Ok(match self.row(&mutation.row)? {
                        RowState::Live(doc) => Some(doc),
                        _ => None,
                    });
                }
                SyncRowStateV2::Tombstoned(origin) if origin == mutation.origin => {}
                _ => return Ok(None),
            }
            let mut eligible = self.read.eligible_operations_v2(&mutation.row)?;
            eligible.sort_by(|left, right| {
                (&left.operation.kind, left.operation.hlc, &left.identity).cmp(&(
                    &right.operation.kind,
                    right.operation.hlc,
                    &right.identity,
                ))
            });
            let mut doc = Doc::new();
            for entry in eligible.into_iter().filter(|entry| entry.origin == mutation.origin) {
                match entry.operation.change {
                    Change::Set { field: Field::Column(field), value } => {
                        doc.insert(field, value);
                    }
                    Change::Clear { field: Field::Column(field) } => {
                        doc.remove(&field);
                    }
                    _ => {}
                }
            }
            Ok(Some(doc))
        }

        fn before_candidate(&self, mutation: &RowMutation) -> Result<Option<Option<Doc>>> {
            if mutation.operations.iter().any(
                |op| matches!(&op.change, Change::Set { field: Field::Column(field), .. } if field == "_creationTime"),
            ) {
                return Ok(Some(None));
            }
            Ok(self.before(mutation)?.map(Some))
        }

        fn admit_page_pair(
            &mut self,
            row: &RowMutation,
            before: Option<&Doc>,
            pending: &BTreeMap<&TypedRowId, &RowMutation>,
            scope: &Scope,
        ) -> std::result::Result<Option<TypedRowId>, AdmissionError> {
            if !matches!(row.row.table(), Table::Docs | Table::DatabaseRows | Table::DatabaseTemplates) {
                return Ok(None);
            }
            let Some(candidate) = candidate_row(self, row, before)? else { return Ok(None) };
            let Some(target) = page_pair_target(&row.row, &candidate)? else { return Ok(None) };
            let Some(other) = pending.get(&target) else { return Ok(None) };
            let Some(other_before) = self.before_candidate(other).map_err(AdmissionError::Store)? else {
                return Err(AdmissionError::MissingRow(target));
            };
            let Some(other_candidate) = candidate_row(self, other, other_before.as_ref())? else { return Ok(None) };
            if !reciprocal_page((&row.row, &candidate), (&other.row, &other_candidate)) {
                return Ok(None);
            }
            let mut trial = self.clone();
            trial.overlay.insert(row.row.clone(), Some(candidate));
            trial.overlay.insert(other.row.clone(), Some(other_candidate));
            for (mutation, prior) in [(row, before), (other, other_before.as_ref())] {
                admit_row(&trial, mutation, prior, scope)?;
            }
            self.overlay = trial.overlay;
            Ok(Some(target))
        }

        fn overlay_mutation(&mut self, mutation: &RowMutation, before: Option<Doc>) {
            let mut doc = before.unwrap_or_default();
            for op in &mutation.operations {
                match &op.change {
                    Change::Set { field: Field::Column(field), value } => {
                        doc.insert(field.clone(), value.clone());
                    }
                    Change::Clear { field: Field::Column(field) } => {
                        doc.remove(field);
                    }
                    Change::Delete => {
                        self.overlay.insert(mutation.row.clone(), None);
                        return;
                    }
                    _ => {}
                }
            }
            self.overlay.insert(mutation.row.clone(), Some(doc));
        }
    }

    impl AdmissionView for View<'_, '_> {
        fn workspace(&self) -> &TypedRowId {
            &self.workspace
        }

        fn row(&self, id: &TypedRowId) -> Result<RowState> {
            if let Some(doc) = self.overlay.get(id) {
                return Ok(doc.clone().map_or(RowState::Tombstoned, RowState::Live));
            }
            if id.table() == Table::Members {
                let doc = self.read.get(Table::Members, id.id())?;
                return Ok(doc
                    .filter(|doc| {
                        doc.get("workspaceId").and_then(serde_json::Value::as_str) == Some(self.workspace.id())
                            && doc.get("userId").and_then(serde_json::Value::as_str).is_some_and(|user_row| {
                                self.state.devices.keys().any(|device| {
                                    self.state.shared_principal(device).is_some_and(|(_, row)| row == user_row)
                                })
                            })
                    })
                    .map_or(RowState::Missing, RowState::Live));
            }
            if let Some(seq) = self.legacy_at {
                if let Some(before) = self.read.next_sync_before_v2(seq, id)? {
                    return Ok(before.map_or(RowState::Missing, RowState::Live));
                }
            }
            Ok(match self.read.sync_row_state_v2(id)? {
                SyncRowStateV2::Live(_) => {
                    self.read.get(id.table(), id.id())?.map_or(RowState::Missing, RowState::Live)
                }
                SyncRowStateV2::Tombstoned(_) => RowState::Tombstoned,
                _ => RowState::Missing,
            })
        }

        fn epoch(&self, place: &Place, feature: Feature) -> Option<u64> {
            self.state.shared_controls()?.policies.get(&self.address(place, feature)).map(|policy| policy.epoch)
        }

        fn restricted_folder(&self, folder: &TypedRowId) -> bool {
            self.state
                .controls
                .policies
                .keys()
                .any(|address| matches!(&address.place, ControlPlace::RestrictedFolder(id) if id == folder.id()))
        }

        fn is_bound_user(&self, user: &TypedRowId) -> bool {
            self.state.controls.bindings.values().any(|id| id == user.id())
        }

        fn audience_can_read(&self, source: &Scope, target: &Scope) -> bool {
            let policies = &self.state.controls.policies;
            policies
                .get(&v2_address(source))
                .zip(policies.get(&v2_address(target)))
                .is_some_and(|(source, target)| source.grants.keys().all(|user| target.grants.contains_key(user)))
        }

        fn computed_cell(&self, candidate: &Doc, key: &str) -> Result<bool> {
            self.policy.computed_cell(self.read, candidate, key)
        }

        fn attachment_scope(&self, id: &TypedRowId) -> Option<Scope> {
            self.backup_attachments.get(id).cloned().or_else(|| self.policy.attachment_scope(self.read, id))
        }

        fn optional_target_scope(&self, id: &TypedRowId) -> Option<Scope> {
            self.policy.optional_target_scope(self.read, id)
        }
    }

    impl V2Profile {
        fn check_route(&self, state: &State, peer: DeviceId, direction: Direction, target: &Target) -> Result<()> {
            ensure!(state.live_device(&peer).is_some(), "peer is no longer enrolled");
            if let Target::History(CONTROL) = target {
                return Ok(());
            }
            ensure!(
                match direction {
                    Direction::Send => self.is_active(state)?,
                    Direction::Receive => self.baseline_ready(state)?,
                },
                "v2 profile is not ready for this direction"
            );
            let scope = match target {
                Target::History(V2HistoryRoute::Key(scope, recipient)) => {
                    let expected = match direction {
                        Direction::Send => peer,
                        Direction::Receive => self.profile.device.id(),
                    };
                    ensure!(*recipient == expected, "scoped wrap names a different recipient");
                    scope
                }
                Target::History(V2HistoryRoute::Batch(stream)) | Target::Proof { stream, .. } => &stream.scope,
                Target::Inventory { scope, .. } => scope,
                _ => bail!("unsupported profile route"),
            };
            ensure!(self.can_exchange(state, peer, scope), "peer or local device cannot read the signed scope");
            Ok(())
        }
    }

    impl V2Host for V2Profile {
        fn ready(&self) -> Result<()> {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, _) = self.graph()?;
            ensure!(self.baseline_ready(&state)?, "v2 policy, baseline or enrollment is not ready");
            Ok(())
        }

        fn member(&self, endpoint: iroh::EndpointId) -> Result<DeviceId> {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, _) = self.graph()?;
            let device = state.device_by_endpoint(endpoint.as_bytes()).context("unknown authenticated endpoint")?;
            ensure!(state.live_device(&device.card.device).is_some(), "peer is no longer enrolled");
            Ok(device.card.device)
        }

        fn authorize(&self, peer: DeviceId, direction: Direction, target: &Target) -> Result<()> {
            let _gate = self.profile.busy.lock().unwrap();
            self.check_route(&self.graph()?.0, peer, direction, target)
        }

        fn committed(&self, peer: DeviceId, target: &Target, hash: Hash32) -> Result<bool> {
            let _gate = self.profile.busy.lock().unwrap();
            self.check_route(&self.graph()?.0, peer, Direction::Receive, target)?;
            let route = match target {
                Target::History(route) => route.clone(),
                Target::Proof { stream, .. } => V2HistoryRoute::Batch(stream.clone()),
                Target::Inventory { .. } => return Ok(false),
            };
            let exists = self.db().v2_chunk_by_hash(&route, hash, 0, 1)?.is_some();
            if exists {
                self.reconcile()?;
            }
            Ok(exists)
        }

        fn commit(&self, peer: DeviceId, target: &Target, item: &PageItem, staging: &SyncDb) -> Result<()> {
            let _gate = self.profile.busy.lock().unwrap();
            let (state, log) = self.graph()?;
            self.check_route(&state, peer, Direction::Receive, target)?;
            let PageItem::Chunk(chunk) = item else {
                match item {
                    PageItem::Inventory { position, stream, .. } => {
                        ensure!(state.devices.contains_key(&stream.author), "inventory author is unknown");
                        let (cursor, mut authors) = self.remote_inventory(peer, &stream.scope)?;
                        authors.insert(stream.author);
                        self.db().kv_set(
                            &Self::inventory_key(peer, &stream.scope)?,
                            &serde_json::to_vec(&(cursor.max(*position), authors))?,
                        )?;
                    }
                    PageItem::Oversized { hash, .. } => self.db().refuse(hash, "oversized framed item")?,
                    PageItem::Chunk(_) => unreachable!(),
                }
                return Ok(());
            };
            let bytes = staged_bytes(staging, peer, chunk)?;
            match target {
                Target::History(CONTROL) => {
                    let signed: SignedEntry = postcard::from_bytes(&bytes)?;
                    ensure!(signed.hash() == chunk.hash, "control hash differs from requested item");
                    self.keep_control(state.workspace, &signed)?;
                }
                Target::History(V2HistoryRoute::Key(scope, recipient)) => {
                    let wrap: SignedScopedWrap = postcard::from_bytes(&bytes)?;
                    ensure!(wrap.hash() == chunk.hash, "wrap hash differs from requested item");
                    let verified = wrap.verify(&state, &log)?.context("waiting for wrap frontier")?;
                    verified.serve(&state, &log, peer, *recipient)?;
                    let key = verified.open(&state, &log, &self.profile.device)?;
                    ensure!(key.batch_key().scope() == scope, "wrap belongs to a different scope");
                    self.save_key(key.batch_key())?;
                    self.db().keep_v2_history(
                        &V2HistoryRoute::Key(scope.clone(), *recipient),
                        chunk.hash,
                        &bytes,
                        None,
                    )?;
                }
                Target::History(V2HistoryRoute::Batch(stream)) | Target::Proof { stream, .. } => {
                    self.keep_batch(&state, &log, stream, chunk.hash, &bytes)?;
                }
                _ => bail!("unexpected v2 profile item"),
            }
            self.reconcile()
        }
    }
}

#[cfg(test)]
mod v2_tests {
    use std::future::Future;
    use std::path::PathBuf;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId, FORMAT};
    use krnl_core::Table;
    use krnl_identity::{Bootstrap, Control, ControlRecord, ScopePolicy, ScopeRight};
    use krnl_store::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2};
    use krnl_store::{Doc, Read, Scopes};
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use zeroize::Zeroizing;

    use super::v2::Boundary;
    use super::welcome_v2::{LocalWorkspace, Onboarding, WelcomeV2};
    use super::*;
    use crate::net::framing::{
        admission_round, AdmissionChannel, AdmissionKind, PageItem, RoundSlots, V2Admission, V2Host,
    };
    use crate::net::Net;
    use crate::scope::{v2_address, v2_stream};
    use crate::store::{V2Cursor, V2HistoryRoute, V2Stream};

    fn sha(bytes: &[u8]) -> [u8; 32] {
        Sha256::digest(bytes).into()
    }

    #[derive(Default)]
    struct App(AtomicUsize);

    impl ProfilePolicy for App {
        fn computed_cell(&self, _: &Read<'_>, _: &Doc, _: &str) -> Result<bool> {
            Ok(false)
        }

        fn committed(&self, writes: Scopes) {
            if !writes.0.is_empty() {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    struct Disk {
        dir: PathBuf,
        root: Zeroizing<[u8; 32]>,
        key: Zeroizing<[u8; 32]>,
    }

    impl Disk {
        fn new() -> Self {
            Self {
                dir: std::env::temp_dir().join(format!("krnl-profile-v2-{}", hex::encode(*random32()))),
                root: DeviceRoot::generate().to_bytes(),
                key: random32(),
            }
        }

        fn open(&self) -> Arc<Profile> {
            std::fs::create_dir_all(&self.dir).unwrap();
            let store = Store::open(&self.dir.join("krnl.db"), &self.key).unwrap();
            Arc::new(Profile::open(&self.dir, DeviceRoot::from_bytes(*self.root), store).unwrap())
        }

        fn reopen(&self, policy: Arc<App>) -> Arc<V2Profile> {
            Arc::new(V2Profile::new(self.open(), policy))
        }
    }

    impl Drop for Disk {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.dir).unwrap();
        }
    }

    #[derive(Clone, Serialize, Deserialize)]
    struct Enrollment {
        pin: WelcomeV2,
        entries: Vec<SignedEntry>,
        manifest: BaselineManifestV2,
        page: BaselinePageV2,
    }

    fn append(profile: &Profile, workspace: WorkspaceId, entries: &mut Vec<SignedEntry>, control: Control) {
        let state = replay(&workspace, entries).unwrap();
        let following = state.follow_all(&profile.device, now_ms());
        entries.extend(following.merges);
        entries.push(SignedEntry::sign_control(
            workspace,
            following.parents,
            now_ms(),
            &ControlRecord { predecessor: state.controls.head.unwrap_or(workspace.0), change: control },
            &profile.device,
        ));
    }

    struct Fixture {
        a: Arc<V2Profile>,
        b: Arc<V2Profile>,
        a_pub: Arc<App>,
        b_pub: Arc<App>,
        a_disk: Disk,
        b_disk: Disk,
        a_profile: Arc<Profile>,
        b_profile: Arc<Profile>,
        project: TypedRowId,
        issues: Scope,
        link: InviteLink,
        join: Join,
        enrollment: Enrollment,
    }

    impl Fixture {
        fn new(accept: bool) -> Self {
            let a_disk = Disk::new();
            let b_disk = Disk::new();
            let a_profile = a_disk.open();
            let b_profile = b_disk.open();
            let a_pub = Arc::<App>::default();
            let b_pub = Arc::<App>::default();
            let mut a = Arc::new(V2Profile::new(a_profile.clone(), a_pub.clone()));
            let b = Arc::new(V2Profile::new(b_profile.clone(), b_pub.clone()));
            let (workspace, a_user, b_user, project) = a_profile
                .store
                .write(|w| {
                    let workspace =
                        TypedRowId::new(Table::Workspaces, w.insert(Table::Workspaces, doc(json!({"name":"KRNL"})))?)?;
                    let a_user = TypedRowId::new(Table::Users, w.insert(Table::Users, doc(json!({"name":"Rohit"})))?)?;
                    let b_user = if accept {
                        Some(TypedRowId::new(Table::Users, w.insert(Table::Users, doc(json!({"name":"Alex"})))?)?)
                    } else {
                        None
                    };
                    let project = TypedRowId::new(
                        Table::Projects,
                        w.insert(Table::Projects, doc(json!({"workspaceId":workspace.id(),"name":"Sync"})))?,
                    )?;
                    Ok((workspace, a_user, b_user, project))
                })
                .unwrap();
            let (head, page) = a_profile
                .store
                .read(|r| {
                    let mut rows = [workspace.clone(), a_user.clone(), project.clone()]
                        .into_iter()
                        .chain(b_user.clone())
                        .map(|row| Ok(r.baseline_row_v2(row, BaselineOriginV2::Legacy, |_| true)?.unwrap()))
                        .collect::<Result<Vec<_>>>()?;
                    rows.sort_by(|left, right| left.row.cmp(&right.row));
                    Ok((r.baseline_legacy_head_v2()?, BaselinePageV2::new(0, rows)))
                })
                .unwrap();
            let manifest = BaselineManifestV2::new(workspace.clone(), None, vec![page.digest(sha).unwrap()]);
            a_profile.create_workspace("KRNL", "Rohit", "A", None, Some(workspace.id())).unwrap();
            let a_user_id = a_profile.state().unwrap().live_device(&a_profile.device.id()).unwrap().0.card.user;
            let link = a_profile.invite(Role::Member, 60_000, None).unwrap();
            let (join, _) = b_profile.join_request(&link, "Alex", "B").unwrap();
            let mut entries = a_profile
                .admit(&join, &b_profile.endpoint_id(), b_user.as_ref().map_or("", TypedRowId::id))
                .unwrap()
                .entries;
            let b_user_id = join.user.user;
            let issues = Scope {
                workspace: workspace.clone(),
                place: Place::Project(project.clone()),
                feature: Feature::Issues,
                epoch: 1,
            };
            let membership =
                Scope { workspace: workspace.clone(), place: Place::Workspace, feature: Feature::Workspace, epoch: 1 };
            for control in [
                Control::Bootstrap(Bootstrap {
                    workspace_row: workspace.id().into(),
                    origin: None,
                    baseline: Hash32(manifest.digest(sha).unwrap()),
                    authority: a_profile.device.id(),
                    protocol_floor: FORMAT,
                }),
                Control::BindPrincipal { user: a_user_id, user_row: a_user.id().into() },
            ] {
                append(&a_profile, link.workspace, &mut entries, control);
            }
            a.enable_source(link.workspace, &entries, &manifest, std::slice::from_ref(&page), head).unwrap();

            let missing_user = b_user.is_none();
            let b_user = match b_user {
                Some(row) => row,
                None => {
                    // Exercise the legacy outbox fallback for a captured user created
                    // before the authority installed its precommit check and binding.
                    a_profile.store.set_sync_write_check(|_, _, _| Ok(()));
                    let id = a_profile.store.write(|w| w.insert(Table::Users, doc(json!({"name":"Alex"})))).unwrap();
                    a = Arc::new(V2Profile::new(a_profile.clone(), a_pub.clone()));
                    TypedRowId::new(Table::Users, id).unwrap()
                }
            };
            a.author_control(Control::BindPrincipal { user: b_user_id, user_row: b_user.id().into() }, now_ms())
                .unwrap();
            for scope in [&membership, &issues] {
                a.author_control(
                    Control::SetPolicy {
                        policy: ScopePolicy {
                            address: v2_address(scope),
                            epoch: 1,
                            grants: BTreeMap::from([(a_user_id, ScopeRight::Edit), (b_user_id, ScopeRight::Edit)]),
                        },
                        cuts: vec![],
                    },
                    now_ms(),
                )
                .unwrap();
                a.publish_keys(scope).unwrap();
            }
            if missing_user {
                assert_eq!(a.seal_outbox().unwrap(), Some(1));
            }
            let state = a.graph().unwrap().0;
            let pin = WelcomeV2::from_state(&state, b_profile.device.id()).unwrap();
            let enrollment = Enrollment { pin, entries: a.db().entries().unwrap(), manifest, page };
            let fixture = Self {
                a,
                b,
                a_pub,
                b_pub,
                a_disk,
                b_disk,
                a_profile,
                b_profile,
                project,
                issues,
                link,
                join,
                enrollment,
            };
            if accept {
                assert_eq!(fixture.accept(&fixture.enrollment), Onboarding::Active);
                transfer_route(
                    &fixture.a,
                    &fixture.b,
                    V2HistoryRoute::Key(fixture.issues.clone(), fixture.b_profile.device.id()),
                )
                .unwrap();
            }
            fixture
        }

        fn accept(&self, enrollment: &Enrollment) -> Onboarding {
            assert_eq!(
                self.b
                    .accept_onboarding(|o| o.accept_join_v2(
                        &self.link,
                        &self.join,
                        &enrollment.pin,
                        &enrollment.entries,
                        LocalWorkspace::Empty,
                    ))
                    .unwrap(),
                Onboarding::CatchingUp
            );
            self.b
                .accept_onboarding(|o| {
                    o.begin_baseline(&enrollment.manifest, sha)?;
                    o.install_baseline_page(&enrollment.page, sha)?;
                    o.resume_onboarding_v2()
                })
                .unwrap();
            self.b.recover().unwrap()
        }

        fn issue(&self, profile: &Profile, title: &str) -> String {
            profile.store.write(|w| {
                let id = w.insert(Table::Issues, doc(json!({
                    "title":"intermediate title", "projectId":self.project.id(), "workspaceId":self.issues.workspace.id()
                })))?;
                w.patch(Table::Issues, &id, doc(json!({"title":title})))?;
                Ok(id)
            }).unwrap()
        }

        fn stream(&self, author: &Profile) -> V2Stream {
            V2Stream { scope: self.issues.clone(), author: author.device.id() }
        }

        fn removal(&self, author: &Profile, stream: &V2Stream, link: crate::store::V2Head) -> SignedEntry {
            let state = self.a.graph().unwrap().0;
            SignedEntry::sign(
                Some(state.workspace),
                state.heads,
                now_ms(),
                &Body::RemoveDevice {
                    device: author.device.id(),
                    cuts: vec![Cut {
                        device: author.device.id(),
                        stream: v2_stream(&stream.scope),
                        seq: link.sequence,
                        head: link.hash.unwrap_or(Hash32([0; 32])),
                    }],
                },
                &self.a_profile.device,
            )
        }
    }

    fn doc(value: serde_json::Value) -> Doc {
        value.as_object().unwrap().clone()
    }

    fn transfer_route(a: &V2Profile, b: &V2Profile, route: V2HistoryRoute) -> Result<()> {
        let mut cursor = V2Cursor::default();
        while let Some(chunk) = a.db().v2_chunk(&route, cursor, crate::store::V2_FRAME_BYTES)? {
            let peer = a.profile.device.id();
            let target = crate::net::framing::Target::History(route.clone());
            let done = chunk.continuation();
            if !b.committed(peer, &target, chunk.hash)? {
                b.db().stage_v2_chunk(peer, &chunk)?;
                if done.offset == 0 {
                    let hash = chunk.hash;
                    b.commit(peer, &target, &PageItem::Chunk(chunk), b.db())?;
                    b.db().clear_v2_staged(peer, hash)?;
                }
            }
            cursor = done;
        }
        Ok(())
    }

    #[test]
    fn backup_capture_restores_the_captured_frontier_while_new_writes_commit() {
        use crate::backup::export::Snapshot;
        use crate::backup::format::{BackupKeys, Hex, Target};
        use krnl_identity::backup::{Change as BackupChange, ControlReceipt, OptIn, ReceiptKind};
        use krnl_identity::{Domain, Sig, UserKeys};

        let disk = Disk::new();
        let profile = disk.open();
        let v2 = V2Profile::new(profile.clone(), Arc::<App>::default());
        let (workspace, user, project) = profile
            .store
            .write(|w| {
                let workspace =
                    TypedRowId::new(Table::Workspaces, w.insert(Table::Workspaces, doc(json!({"name":"Backup"})))?)?;
                let user = TypedRowId::new(Table::Users, w.insert(Table::Users, doc(json!({"name":"Owner"})))?)?;
                let project = TypedRowId::new(
                    Table::Projects,
                    w.insert(Table::Projects, doc(json!({"workspaceId":workspace.id(),"name":"Seed"})))?,
                )?;
                Ok((workspace, user, project))
            })
            .unwrap();
        let words = profile.create_workspace("Backup", "Owner", "Source", None, Some(workspace.id())).unwrap();
        let owner = UserKeys::from_words(&words);
        let workspace_id = profile.workspace().unwrap().unwrap();
        let (legacy_head, baseline) = profile
            .store
            .read(|r| {
                let mut rows = vec![workspace.clone(), user.clone(), project.clone()];
                rows.sort();
                let rows = rows
                    .into_iter()
                    .map(|row| Ok(r.baseline_row_v2(row, BaselineOriginV2::Legacy, |_| true)?.unwrap()))
                    .collect::<Result<Vec<_>>>()?;
                Ok((r.baseline_legacy_head_v2()?, BaselinePageV2::new(0, rows)))
            })
            .unwrap();
        let pinned = BaselineManifestV2::new(workspace.clone(), None, vec![baseline.digest(sha).unwrap()]);
        let scope = Scope {
            workspace: workspace.clone(),
            place: Place::Project(project.clone()),
            feature: Feature::Issues,
            epoch: 1,
        };
        let mut log = profile.entries().unwrap();
        for control in [
            Control::Bootstrap(Bootstrap {
                workspace_row: workspace.id().into(),
                origin: None,
                baseline: Hash32(pinned.digest(sha).unwrap()),
                authority: profile.device.id(),
                protocol_floor: FORMAT,
            }),
            Control::BindPrincipal { user: owner.id(), user_row: user.id().into() },
            Control::SetPolicy {
                policy: ScopePolicy {
                    address: v2_address(&scope),
                    epoch: 1,
                    grants: BTreeMap::from([(owner.id(), ScopeRight::Edit)]),
                },
                cuts: vec![],
            },
        ] {
            append(&profile, workspace_id, &mut log, control);
        }
        v2.enable_source(workspace_id, &log, &pinned, std::slice::from_ref(&baseline), legacy_head).unwrap();
        v2.publish_keys(&scope).unwrap();

        let signer = SignSecret::from_seed(&random32());
        let target = Target { workspace: workspace_id, backup_id: Hex(*random32()) };
        let predecessor = v2.graph().unwrap().0.controls.head.unwrap();
        let mut opt_in =
            OptIn { backup_id: Hash32(target.backup_id.0), receipt_key: signer.public(), acknowledgements: vec![] };
        opt_in.acknowledgements.push((
            profile.device.id(),
            profile
                .device
                .sign(Domain::BackupAcknowledgement, &opt_in.acknowledgement_bytes(workspace_id, predecessor)),
        ));
        let proposal = v2
            .stage_backup_control(Control::Backup(Box::new(BackupChange::Activate(opt_in))), &owner, now_ms())
            .unwrap();
        let mut receipt = ControlReceipt {
            kind: ReceiptKind::Activate,
            workspace: workspace_id,
            backup_id: Hash32(target.backup_id.0),
            predecessor,
            successor: proposal.successor(),
            generation: 1,
            authority: Some(profile.device.id().0),
            checkpoint: None,
            at_ms: now_ms(),
            request_id: proposal.request_id,
            signature: Sig([0; 64]),
        };
        receipt.signature = signer.sign(Domain::BackupControlReceipt, &receipt.signing_bytes());
        v2.publish_backup_control(&proposal, signer.public(), &receipt).unwrap();

        let insert_issue = |title: &str| {
            profile
                .store
                .write(|w| {
                    w.insert(
                        Table::Issues,
                        doc(json!({"title":title, "projectId":project.id(), "workspaceId":workspace.id()})),
                    )
                })
                .unwrap()
        };
        let captured = insert_issue("before frontier");
        let local_reply = "local singleton result must stay on its device";
        let resource = b"run:backup-fixture";
        profile
            .store
            .write(|w| {
                use krnl_store::sync_authority_store::{Action, AuthorityPin, Command};
                let pin = AuthorityPin { workspace: workspace_id.0 .0, device: profile.device.id().0 .0, epoch: 1 };
                w.activate_authority(pin, pin.device)?;
                let mut command = Command {
                    request: random32()[..16].try_into()?,
                    claimant: *random32(),
                    resource,
                    intent: *random32(),
                    action: Action::Reserve { expected_generation: 0 },
                };
                let reserved = w.execute_authority(pin, &command, |_, _| Ok(json!(local_reply)))?;
                command.request = random32()[..16].try_into()?;
                command.intent = *random32();
                command.action = Action::Start(reserved.reply.reservation.unwrap().fence);
                w.execute_authority(pin, &command, |_, _| Ok(json!(local_reply)))?;
                Ok(())
            })
            .unwrap();
        let keys = BackupKeys::generate(&words, workspace_id);
        let (ciphertext, later) = std::thread::scope(|scope| {
            let (start, begin) = std::sync::mpsc::channel();
            let (done, complete) = std::sync::mpsc::channel();
            scope.spawn(move || {
                begin.recv().unwrap();
                done.send(insert_issue("after frontier")).unwrap();
            });
            let mut later = None;
            let ciphertext = v2
                .capture_backup(target, None, &keys, |_, _| {
                    start.send(()).unwrap();
                    later = Some(complete.recv().unwrap());
                    Ok(Vec::new())
                })
                .unwrap();
            (ciphertext, later.unwrap())
        });
        let reference = ciphertext.manifest.reference().unwrap();
        let opened = Snapshot::open(target, &words, reference, &ciphertext).unwrap();
        assert_eq!(opened.baseline().unwrap(), (pinned.clone(), vec![baseline]));
        assert_eq!(opened.history().len(), 1);
        assert_eq!(opened.frontier.streams[0].1.sequence, 1);
        assert_eq!(opened.fences().len(), 1);
        assert_eq!(opened.fences()[0].resource, resource);
        assert_eq!(opened.fences()[0].reservation.phase, krnl_store::sync_authority_store::Phase::Started);
        let plaintext = crate::backup::format::decrypt(target, &words, &ciphertext).unwrap();
        assert!(!plaintext.payload.windows(local_reply.len()).any(|bytes| bytes == local_reply.as_bytes()));

        let restored_disk = Disk::new();
        let restored = restored_disk.open();
        restored
            .store
            .write(|w| {
                let (manifest, pages) = opened.baseline()?;
                w.begin_baseline_v2(
                    opened.frontier.baseline.0,
                    &manifest,
                    krnl_store::sync_seed::BaselineTargetV2::Replica,
                    sha,
                )?;
                for page in &pages {
                    w.install_baseline_page_v2(opened.frontier.baseline.0, page, sha)?;
                }
                let state = replay(&workspace_id, opened.entries())?;
                let log = opened
                    .entries()
                    .iter()
                    .map(|entry| Ok((entry.hash(), entry.open()?)))
                    .collect::<Result<BTreeMap<_, _>>>()?;
                let keys = opened
                    .keys()
                    .iter()
                    .map(|key| key.batch_key().map(|key| (key.id(), key)))
                    .collect::<Result<BTreeMap<_, _>>>()?;
                for accepted in opened.history() {
                    let batch = accepted.batch.authenticate(&state, &log).map_err(|err| anyhow::anyhow!("{err:?}"))?;
                    let batch = batch
                        .open_payload(|wanted, id| {
                            keys.get(&id)
                                .filter(|key| key.scope() == wanted)
                                .map(|key| crate::seal::V2BatchKey::new(wanted.clone(), key.secret_bytes()).unwrap())
                        })
                        .map_err(|err| anyhow::anyhow!("{err:?}"))?;
                    w.apply_batch_v2(&batch.provenance, &batch.mutations)?;
                }
                assert_eq!(w.get(Table::Issues, &captured)?.unwrap()["title"], "before frontier");
                assert!(w.get(Table::Issues, &later)?.is_none());
                Ok(())
            })
            .unwrap();
        assert_eq!(v2.seal_outbox().unwrap(), Some(1));
        let change = |epoch, right| Control::SetPolicy {
            policy: ScopePolicy { address: v2_address(&scope), epoch, grants: BTreeMap::from([(owner.id(), right)]) },
            cuts: vec![],
        };
        let stale = v2.stage_backup_control(change(2, ScopeRight::Edit), &profile.device, now_ms()).unwrap();
        let retry = v2.stage_backup_control(change(2, ScopeRight::Edit), &profile.device, now_ms()).unwrap();
        assert_eq!(stale, retry);
        let state = v2.graph().unwrap().0;
        let winner =
            crate::backup::Proposal::prepare(&state, change(2, ScopeRight::View), &profile.device, now_ms()).unwrap();
        let mut witnessed = ControlReceipt {
            kind: ReceiptKind::Control,
            predecessor: receipt.successor,
            successor: winner.successor(),
            generation: 2,
            request_id: winner.request_id,
            ..receipt
        };
        witnessed.signature = signer.sign(Domain::BackupControlReceipt, &witnessed.signing_bytes());
        v2.publish_backup_control(&winner, signer.public(), &witnessed).unwrap();
        assert_eq!(v2.pending_backup_control().unwrap(), Some(stale));
        let next = v2.stage_backup_control(change(3, ScopeRight::Edit), &profile.device, now_ms()).unwrap();
        assert_eq!(next.transition().unwrap().predecessor, winner.successor());
    }

    #[test]
    fn v2_profile_outbound_commits_cursor_and_envelopes_together_across_restart() {
        for boundary in [Boundary::BeforeOutbox, Boundary::AfterOutbox] {
            let f = Fixture::new(true);
            let id = f.issue(&f.a_profile, "one durable outbox item");
            let stream = f.stream(&f.a_profile);
            *f.a.interrupt.lock().unwrap() = Some(boundary);
            assert!(f.a.seal_outbox().is_err());
            assert_eq!(f.a.db().v2_outbound_cursor().unwrap() > 0, boundary == Boundary::AfterOutbox);
            assert_eq!(
                f.a.db()
                    .v2_branch_link(
                        &stream,
                        f.a.db().v2_unique_link_at(&stream, 1).unwrap().map_or(Hash32([0; 32]), |link| link.hash)
                    )
                    .unwrap()
                    .is_some(),
                boundary == Boundary::AfterOutbox
            );
            drop(f.a);
            drop(f.a_profile);
            let restarted = f.a_disk.reopen(f.a_pub.clone());
            assert_eq!(restarted.recover().unwrap(), Onboarding::Active);
            assert_eq!(restarted.seal_outbox().unwrap(), (boundary == Boundary::BeforeOutbox).then_some(1));
            assert_eq!(restarted.db().v2_accepted_head(&stream).unwrap().sequence, 1);
            transfer_route(&restarted, &f.b, V2HistoryRoute::Batch(stream)).unwrap();
            assert!(f.b_profile.store.read(|r| r.get(Table::Issues, &id)).unwrap().is_some());
        }
    }

    #[test]
    fn v2_profile_apply_receipt_and_head_recover_across_both_app_commit_boundaries() {
        for boundary in [Boundary::BeforeApply, Boundary::AfterApply] {
            let f = Fixture::new(true);
            let id = f.issue(&f.a_profile, "one receipt");
            f.a.seal_outbox().unwrap();
            let stream = f.stream(&f.a_profile);
            let hash = f.a.db().v2_accepted_head(&stream).unwrap().hash.unwrap();
            *f.b.interrupt.lock().unwrap() = Some(boundary);
            assert!(transfer_route(&f.a, &f.b, V2HistoryRoute::Batch(stream.clone())).is_err());
            assert_eq!(f.b.db().v2_accepted_head(&stream).unwrap().sequence, 0);
            assert_eq!(
                f.b_profile.store.read(|r| r.apply_receipt_v2(&hash.0)).unwrap().is_some(),
                boundary == Boundary::AfterApply
            );
            assert_eq!(f.b_pub.0.load(Ordering::SeqCst), 0);
            drop(f.b);
            drop(f.b_profile);
            let restarted = f.b_disk.reopen(f.b_pub.clone());
            assert_eq!(restarted.recover().unwrap(), Onboarding::Active);
            assert_eq!(restarted.db().v2_accepted_head(&stream).unwrap().hash, Some(hash));
            assert_eq!(
                restarted.profile.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["title"],
                "one receipt"
            );
            assert!(!restarted.profile.store.read(|r| r.pending_sync_dirty_v2(128)).unwrap().is_empty());
            assert!(restarted.seal_outbox().unwrap().is_none());
        }
    }

    #[test]
    fn v2_profile_removal_between_apply_and_ack_repairs_the_unpublished_receipt() {
        let f = Fixture::new(true);
        let first = f.issue(&f.b_profile, "within signed cut");
        f.b.seal_outbox().unwrap();
        let stream = f.stream(&f.b_profile);
        let cut = f.b.db().v2_accepted_head(&stream).unwrap();
        transfer_route(&f.b, &f.a, V2HistoryRoute::Batch(stream.clone())).unwrap();
        let late = f.issue(&f.b_profile, "after signed cut");
        f.b.seal_outbox().unwrap();
        *f.a.interrupt.lock().unwrap() = Some(Boundary::AfterApply);
        assert!(transfer_route(&f.b, &f.a, V2HistoryRoute::Batch(stream.clone())).is_err());
        assert!(f.a_profile.store.read(|r| r.get(Table::Issues, &late)).unwrap().is_some());
        f.a.retain_controls(&[f.removal(&f.b_profile, &stream, cut)]).unwrap();
        assert_eq!(f.a.db().v2_accepted_head(&stream).unwrap(), cut);
        assert!(f.a_profile.store.read(|r| r.get(Table::Issues, &late)).unwrap().is_none());
        assert!(f.a_profile.store.read(|r| r.get(Table::Issues, &first)).unwrap().is_some());
        assert!(transfer_route(&f.b, &f.a, V2HistoryRoute::Batch(stream)).is_err());
    }

    #[test]
    fn v2_profile_source_activation_recovers_only_the_committed_snapshot() {
        for (boundary, old_pin) in
            [(Boundary::BeforeSource, false), (Boundary::AfterSource, false), (Boundary::BeforeSource, true)]
        {
            let disk = Disk::new();
            let profile = disk.open();
            let app = Arc::<App>::default();
            let v2 = V2Profile::new(profile.clone(), app.clone());
            let (workspace, user) = profile
                .store
                .write(|w| {
                    let ws = w.insert(Table::Workspaces, doc(json!({"name":"KRNL"})))?;
                    let user = w.insert(Table::Users, doc(json!({"name":"Rohit"})))?;
                    Ok((TypedRowId::new(Table::Workspaces, ws)?, TypedRowId::new(Table::Users, user)?))
                })
                .unwrap();
            let snapshot = |profile: &Profile| {
                profile
                    .store
                    .read(|r| {
                        let rows = [user.clone(), workspace.clone()]
                            .into_iter()
                            .map(|row| Ok(r.baseline_row_v2(row, BaselineOriginV2::Legacy, |_| true)?.unwrap()))
                            .collect::<Result<Vec<_>>>()?;
                        Ok((r.baseline_legacy_head_v2()?, BaselinePageV2::new(0, rows)))
                    })
                    .unwrap()
            };
            profile.create_workspace("KRNL", "Rohit", "A", None, Some(workspace.id())).unwrap();
            let state = profile.state().unwrap();
            let enrollment = |profile: &Profile, page: &BaselinePageV2| {
                let manifest = BaselineManifestV2::new(workspace.clone(), None, vec![page.digest(sha).unwrap()]);
                let mut entries = profile.db.entries().unwrap();
                append(
                    profile,
                    state.workspace,
                    &mut entries,
                    Control::Bootstrap(Bootstrap {
                        workspace_row: workspace.id().into(),
                        origin: None,
                        baseline: Hash32(manifest.digest(sha).unwrap()),
                        authority: profile.device.id(),
                        protocol_floor: FORMAT,
                    }),
                );
                append(
                    profile,
                    state.workspace,
                    &mut entries,
                    Control::BindPrincipal {
                        user: state.live_device(&profile.device.id()).unwrap().0.card.user,
                        user_row: user.id().into(),
                    },
                );
                (manifest, entries)
            };
            let (head, page) = snapshot(&profile);
            let (manifest, entries) = enrollment(&profile, &page);
            *v2.interrupt.lock().unwrap() = Some(boundary);
            assert!(v2.enable_source(state.workspace, &entries, &manifest, &[page], head).is_err());
            if old_pin {
                // The original writer permanently pinned mode before its app-store commit.
                profile.db.kv_delete("source-intent/2").unwrap();
                profile.db.kv_set("workspace/2", &postcard::to_stdvec(&state.workspace).unwrap()).unwrap();
                for entry in &entries {
                    profile.db.add_entry(entry).unwrap();
                }
            }
            drop(v2);
            drop(profile);
            let restored = disk.reopen(app);
            if boundary == Boundary::BeforeSource {
                restored
                    .profile
                    .store
                    .write(|w| {
                        w.patch(Table::Workspaces, workspace.id(), doc(json!({"name":"edited while down"})))?;
                        Ok(())
                    })
                    .unwrap();
                assert_eq!(restored.recover().unwrap(), Onboarding::NotStarted);
                assert!(restored.profile.legacy_only().is_ok());
                let (head, page) = snapshot(&restored.profile);
                let (manifest, entries) = enrollment(&restored.profile, &page);
                restored.enable_source(state.workspace, &entries, &manifest, &[page], head).unwrap();
            }
            assert_eq!(restored.recover().unwrap(), Onboarding::Active);
        }
    }

    #[test]
    fn v2_profile_cut_retracts_the_authors_write_even_if_publication_was_interrupted() {
        for interrupted in [false, true] {
            let f = Fixture::new(true);
            let first = f.issue(&f.b_profile, "within cut");
            f.b.seal_outbox().unwrap();
            let stream = f.stream(&f.b_profile);
            let cut = f.b.db().v2_accepted_head(&stream).unwrap();
            f.b_profile
                .store
                .write(|w| {
                    w.patch(Table::Issues, &first, doc(json!({"title":"unpublished intermediate"})))?;
                    w.patch(Table::Issues, &first, doc(json!({"title":"excluded edit"})))?;
                    Ok(())
                })
                .unwrap();
            if interrupted {
                *f.b.interrupt.lock().unwrap() = Some(Boundary::AfterOutbox);
            }
            assert_eq!(f.b.seal_outbox().is_err(), interrupted);
            let removed = f.removal(&f.b_profile, &stream, cut);
            f.a.retain_controls(std::slice::from_ref(&removed)).unwrap();
            // Simulate a crash after the removal was durable but before local repair.
            f.b.db().add_entry(&removed).unwrap();
            drop(f.b);
            drop(f.b_profile);
            let restarted = f.b_disk.reopen(f.b_pub.clone());
            restarted.recover().unwrap();
            assert_eq!(restarted.db().v2_accepted_head(&stream).unwrap(), cut);
            assert_eq!(
                restarted.profile.store.read(|r| r.get(Table::Issues, &first)).unwrap().unwrap()["title"],
                "within cut"
            );
        }
    }

    #[test]
    fn v2_profile_rotation_without_cuts_keeps_the_same_history_in_either_delivery_order() {
        for history_first in [true, false] {
            let f = Fixture::new(true);
            let id = f.issue(&f.a_profile, "epoch one");
            f.a.seal_outbox().unwrap();
            let route = V2HistoryRoute::Batch(f.stream(&f.a_profile));
            if history_first {
                transfer_route(&f.a, &f.b, route.clone()).unwrap();
            }
            let address = v2_address(&f.issues);
            let grants = f.a.graph().unwrap().0.controls.policies[&address].grants.clone();
            f.a.author_control(
                Control::SetPolicy { policy: ScopePolicy { address, epoch: 2, grants }, cuts: vec![] },
                now_ms(),
            )
            .unwrap();
            transfer_route(&f.a, &f.b, V2HistoryRoute::Control).unwrap();
            transfer_route(&f.a, &f.b, route).unwrap();
            assert_eq!(f.b_profile.store.read(|r| r.get(Table::Issues, &id)).unwrap().unwrap()["title"], "epoch one");
        }
    }

    #[test]
    fn v2_profile_outbox_keeps_parent_dependencies_from_the_writing_transaction() {
        for legacy in [false, true] {
            let f = Fixture::new(true);
            if legacy {
                f.a_profile.store.set_sync_write_check(|_, _, _| Ok(()));
            }
            let parent = f.issue(&f.a_profile, "parent");
            f.a.seal_outbox().unwrap();
            let route = V2HistoryRoute::Batch(f.stream(&f.a_profile));
            transfer_route(&f.a, &f.b, route.clone()).unwrap();
            let (child, activity) = f
                .a_profile
                .store
                .write(|w| {
                    let child = w.insert(Table::Issues, doc(json!({
                    "title":"sub-issue","projectId":f.project.id(), "workspaceId":f.issues.workspace.id(),"parentId":parent
                })))?;
                    let activity = w.insert(
                        Table::IssueActivity,
                        doc(json!({
                            "issueId":parent,"kind":"sub-issue", "body":"created", "workspaceId":f.issues.workspace.id()
                        })),
                    )?;
                    Ok((child, activity))
                })
                .unwrap();
            f.a_profile
                .store
                .write(|w| {
                    w.delete(Table::Issues, &parent)?;
                    Ok(())
                })
                .unwrap();
            assert_eq!(f.a.seal_outbox().unwrap(), Some(1));
            transfer_route(&f.a, &f.b, route).unwrap();
            assert!(f.b_profile.store.read(|r| r.get(Table::Issues, &child)).unwrap().is_some());
            assert!(f.b_profile.store.read(|r| r.get(Table::IssueActivity, &activity)).unwrap().is_some());
            assert_eq!(f.a.seal_outbox().unwrap(), Some(1));
        }
    }

    #[test]
    fn v2_profile_oversized_app_transaction_rolls_back_without_blocking_the_next_write() {
        let f = Fixture::new(true);
        let description = "😀".repeat(24_000);
        let result = f.a_profile.store.write(|w| {
            for _ in 0..100 {
                w.insert(
                    Table::Issues,
                    doc(json!({
                        "title":"oversized", "description":description, "projectId":f.project.id(),
                        "workspaceId":f.issues.workspace.id()
                    })),
                )?;
            }
            Ok(())
        });
        assert!(result.unwrap_err().to_string().contains("sync batch size limit"));
        assert_eq!(f.a_profile.store.read(|r| r.count(Table::Issues, &[])).unwrap(), 0);
        let id = f.issue(&f.a_profile, "next write");
        assert_eq!(f.a.seal_outbox().unwrap(), Some(1));
        transfer_route(&f.a, &f.b, V2HistoryRoute::Batch(f.stream(&f.a_profile))).unwrap();
        assert!(f.b_profile.store.read(|r| r.get(Table::Issues, &id)).unwrap().is_some());
    }

    #[test]
    fn v2_profile_admits_reciprocal_row_page_in_one_transaction() {
        let f = Fixture::new(true);
        let scope = Scope { feature: Feature::Docs, ..f.issues.clone() };
        let address = v2_address(&scope);
        let grants = f.a.graph().unwrap().0.controls.policies[&v2_address(&f.issues)].grants.clone();
        f.a.author_control(
            Control::SetPolicy { policy: ScopePolicy { address, epoch: 1, grants }, cuts: vec![] },
            now_ms(),
        )
        .unwrap();
        f.a.publish_keys(&scope).unwrap();
        transfer_route(&f.a, &f.b, V2HistoryRoute::Control).unwrap();
        transfer_route(&f.a, &f.b, V2HistoryRoute::Key(scope.clone(), f.b_profile.device.id())).unwrap();
        let route = V2HistoryRoute::Batch(V2Stream { scope, author: f.a_profile.device.id() });
        let (database, row) = f
            .a_profile
            .store
            .write(|w| {
                let database = w.insert(
                    Table::Databases,
                    doc(json!({
                        "name":"Database","workspaceId":f.issues.workspace.id(),"projectId":f.project.id()
                    })),
                )?;
                let row = w.insert(
                    Table::DatabaseRows,
                    doc(json!({
                        "databaseId":database, "values":{}, "workspaceId":f.issues.workspace.id()
                    })),
                )?;
                Ok((database, row))
            })
            .unwrap();
        f.a.seal_outbox().unwrap();
        transfer_route(&f.a, &f.b, route.clone()).unwrap();
        assert!(f.b_profile.store.read(|r| r.get(Table::Databases, &database)).unwrap().is_some());
        let page = f
            .a_profile
            .store
            .write(|w| {
                let page = w.insert(Table::Docs, doc(json!({
                "title":"Row page", "databaseRowId":row,"projectId":f.project.id(),"workspaceId":f.issues.workspace.id()
            })))?;
                w.patch(Table::DatabaseRows, &row, doc(json!({"pageId":page})))?;
                Ok(page)
            })
            .unwrap();
        assert_eq!(f.a.seal_outbox().unwrap(), Some(1));
        transfer_route(&f.a, &f.b, route).unwrap();
        f.b_profile
            .store
            .read(|r| {
                assert_eq!(r.get(Table::DatabaseRows, &row)?.unwrap()["pageId"], page);
                assert_eq!(r.get(Table::Docs, &page)?.unwrap()["databaseRowId"], row);
                Ok(())
            })
            .unwrap();
    }

    #[tokio::test]
    async fn v2_profile_removal_interrupts_the_next_frame_in_an_open_round() {
        use crate::net::framing::{Direction, PageRequest, Target};

        struct RemoveAfterFirst {
            profile: Arc<V2Profile>,
            removal: Mutex<Option<SignedEntry>>,
        }

        impl V2Host for RemoveAfterFirst {
            fn ready(&self) -> Result<()> {
                self.profile.ready()
            }
            fn member(&self, endpoint: iroh::EndpointId) -> Result<DeviceId> {
                self.profile.member(endpoint)
            }
            fn authorize(&self, peer: DeviceId, direction: Direction, target: &Target) -> Result<()> {
                self.profile.authorize(peer, direction, target)
            }
            fn committed(&self, peer: DeviceId, target: &Target, hash: Hash32) -> Result<bool> {
                self.profile.committed(peer, target, hash)
            }
            fn commit(&self, peer: DeviceId, target: &Target, item: &PageItem, db: &SyncDb) -> Result<()> {
                self.profile.commit(peer, target, item, db)?;
                if let Some(removal) = self.removal.lock().unwrap().take() {
                    self.profile.retain_controls(&[removal])?;
                }
                Ok(())
            }
        }

        let f = Fixture::new(true);
        let first = f.issue(&f.b_profile, "the cut includes this");
        f.b.seal_outbox().unwrap();
        let stream = f.stream(&f.b_profile);
        let cut = f.b.db().v2_accepted_head(&stream).unwrap();
        let late = f.issue(&f.b_profile, "the next frame is revoked");
        f.b.seal_outbox().unwrap();
        let a_host = Arc::new(RemoveAfterFirst {
            profile: f.a.clone(),
            removal: Mutex::new(Some(f.removal(&f.b_profile, &stream, cut))),
        });
        let admission = Arc::new(JoinServer { expected: f.join.clone(), enrollment: f.enrollment.clone() });
        let a = crate::net::V2Node::start(
            &f.a_profile.device,
            f.a_profile.db.clone(),
            Net::loopback(),
            a_host,
            admission.clone(),
        )
        .await
        .unwrap();
        let b = f.b.start(Net::loopback(), admission).await.unwrap();
        let route = V2HistoryRoute::Batch(stream.clone());
        assert!(a
            .pull(b.addr(), PageRequest { targets: vec![Target::History(route.clone())], start_at: 0 })
            .await
            .is_err());
        assert_eq!(f.a.db().v2_accepted_head(&stream).unwrap(), cut);
        assert!(f.a_profile.store.read(|r| r.get(Table::Issues, &first)).unwrap().is_some());
        assert!(f.a_profile.store.read(|r| r.get(Table::Issues, &late)).unwrap().is_none());
        assert_eq!(f.b.db().v2_peer_cursor(f.a_profile.device.id(), &route).unwrap().offset, 0);
        a.shutdown().await.unwrap();
        b.shutdown().await.unwrap();
    }

    struct JoinServer {
        expected: Join,
        enrollment: Enrollment,
    }

    impl V2Admission for JoinServer {
        fn serve<'a>(
            &'a self,
            kind: AdmissionKind,
            peer: iroh::EndpointId,
            channel: &'a mut AdmissionChannel,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
            Box::pin(async move {
                anyhow::ensure!(kind == AdmissionKind::Join, "unexpected demo admission");
                let join: Join = postcard::from_bytes(&channel.read().await?)?;
                join.check(&self.enrollment.pin.workspace)?;
                anyhow::ensure!(
                    join.device.card.endpoint == *peer.as_bytes()
                        && join.device == self.expected.device
                        && join.invite == self.expected.invite,
                    "unexpected authenticated join"
                );
                channel.write(serde_json::to_vec(&self.enrollment)?).await
            })
        }
    }

    async fn catch_up(node: &crate::net::V2Node, remote: &crate::net::V2Node, local: &Arc<V2Profile>) -> Result<usize> {
        let mut frames = 0;
        for _ in 0..64 {
            let progress = local.pull_next(node, remote.addr()).await?;
            frames += usize::from(progress.committed);
            if !progress.more {
                return Ok(frames);
            }
        }
        anyhow::bail!("v2 prototype did not quiesce")
    }

    #[tokio::test]
    async fn v2_profile_two_profiles_smoke() {
        let f = Fixture::new(false);
        let hook = Arc::new(JoinServer { expected: f.join.clone(), enrollment: f.enrollment.clone() });
        let a = f.a.start(Net::loopback(), hook.clone()).await.unwrap();
        let newcomer = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
            .relay_mode(iroh::RelayMode::Disabled)
            .secret_key(iroh::SecretKey::from_bytes(&f.b_profile.device.endpoint_seed()))
            .bind_addr("127.0.0.1:0")
            .unwrap()
            .bind()
            .await
            .unwrap();
        let join = f.join.clone();
        let enrolled =
            admission_round(&newcomer, &Arc::<RoundSlots>::default(), a.addr(), AdmissionKind::Join, move |channel| {
                Box::pin(async move {
                    channel.write(postcard::to_stdvec(&join)?).await?;
                    Ok(serde_json::from_slice(&channel.read().await?)?)
                })
            })
            .await
            .unwrap();
        newcomer.close().await;
        assert_eq!(f.accept(&enrolled), Onboarding::CatchingUp);
        assert!(f.b.with_active_policy(|_| Ok(())).is_err());
        println!("v2 join accepted over iroh; signed baseline installed");

        let b = f.b.start(Net::loopback(), hook.clone()).await.unwrap();
        catch_up(&b, &a, &f.b).await.unwrap();
        assert_eq!(f.b.recover().unwrap(), Onboarding::Active);
        println!("v2 catch-up materialized the signed user row and activated sign-in");
        let id = f.issue(&f.b_profile, "Ship the sync prototype");
        f.b.seal_outbox().unwrap();
        let frames = catch_up(&a, &b, &f.a).await.unwrap();
        assert!(frames > 0);
        a.shutdown().await.unwrap();
        b.shutdown().await.unwrap();

        let patch = |profile: &Profile, id: &str, fields| {
            profile.store.write(|w| w.patch(Table::Issues, id, fields)).unwrap();
        };
        patch(&f.a_profile, &id, doc(json!({"title":"Ship the sync prototype on Friday"})));
        patch(&f.b_profile, &id, doc(json!({"status":"in_progress"})));
        std::thread::sleep(std::time::Duration::from_millis(15));
        patch(&f.b_profile, &id, doc(json!({"title":"Ship the sync prototype on Monday"})));
        let only_a = f.issue(&f.a_profile, "Written on A while apart");
        while f.a.seal_outbox().unwrap().is_some() {}
        while f.b.seal_outbox().unwrap().is_some() {}
        let a = f.a.start(Net::loopback(), hook.clone()).await.unwrap();
        let b = f.b.start(Net::loopback(), hook).await.unwrap();
        let b_frames = catch_up(&b, &a, &f.b).await.unwrap();
        let a_frames = catch_up(&a, &b, &f.a).await.unwrap();
        assert!(a_frames > 0 && b_frames > 0);
        // A can now forward the envelopes it just learned from B. Allow those
        // duplicate frames to drain, then require zero progress in both directions.
        let mut quiescent = false;
        for _ in 0..4 {
            let at_a = catch_up(&a, &b, &f.a).await.unwrap();
            let at_b = catch_up(&b, &a, &f.b).await.unwrap();
            if at_a == 0 && at_b == 0 {
                quiescent = true;
                break;
            }
        }
        assert!(quiescent, "both v2 profiles must quiesce");
        a.shutdown().await.unwrap();
        b.shutdown().await.unwrap();
        let issues = |p: &Profile| {
            p.store
                .read(|r| Ok([r.get(Table::Issues, &id)?.unwrap(), r.get(Table::Issues, &only_a)?.unwrap()]))
                .unwrap()
        };
        let rows = issues(&f.a_profile);
        assert_eq!(rows, issues(&f.b_profile));
        assert_eq!(rows[0]["title"], "Ship the sync prototype on Monday");
        assert_eq!(rows[0]["status"], "in_progress");
        assert_eq!(rows[1]["title"], "Written on A while apart");
        println!("v2 concurrent edits converged; both directions reached empty continuations");
        println!("  {} / {}", rows[0]["title"], rows[0]["status"]);
        println!("  {}", rows[1]["title"]);
        drop(f.a);
        drop(f.b);
        drop(f.a_profile);
        drop(f.b_profile);
        for (name, disk) in [("A", &f.a_disk), ("B", &f.b_disk)] {
            for file in ["krnl.db", "sync.db"] {
                let bytes = std::fs::read(disk.dir.join(file)).unwrap();
                let needle = b"Ship the sync";
                assert!(!bytes.windows(needle.len()).any(|window| window == needle));
                println!("no plaintext in profile {name}/{file}");
            }
        }
    }
}
