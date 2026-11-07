//! Scope keys, the key records that carry them to devices, and which key new changes use.
//!
//! A scope key seals one scope's batches. It reaches a device only in a key record: the key sealed
//! (HPKE, `Domain::ScopeKey`) to each recipient device's own sealing key, signed by the device that
//! made it or passed it on. Keys go to devices, never to a person, so a device once removed gets
//! nothing made after (review-261). `KeyView` holds the rules: which records count, who holds a
//! key, and which key may seal new changes.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{anyhow, Result};
use krnl_identity::crypto::{random32, seal_to, Sealed};
use krnl_identity::log::{replay_at, Entry};
use krnl_identity::{Body, DeviceId, DeviceKeys, Domain, Hash32, KemPub, Sig, State, WorkspaceId};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::aead::derive_for;
use crate::scope::Scope;

/// One version of one scope's key. Its id commits to the secret and the version, so an id names
/// exactly one key: no one can hand two devices different keys, or one key under two versions, by
/// one id. The id, not the version, names it, so two devices that rotate at once both stay
/// readable.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct ScopeKey {
    #[zeroize(skip)]
    pub id: KeyId,
    pub version: u32,
    secret: [u8; 32],
}

impl std::fmt::Debug for ScopeKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ScopeKey(v{} {:?})", self.version, self.id)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct KeyId(pub [u8; 32]);

impl KeyId {
    fn of(version: u32, secret: &[u8; 32]) -> KeyId {
        KeyId(*derive_for(secret, &version.to_le_bytes(), "krnl scope key id v1"))
    }
}

/// The length of a stored scope key: its version, then its secret.
const STORED_LEN: usize = 4 + 32;

impl ScopeKey {
    pub fn create(version: u32) -> ScopeKey {
        ScopeKey::from_secret(version, &random32())
    }

    fn from_secret(version: u32, secret: &[u8; 32]) -> ScopeKey {
        ScopeKey { id: KeyId::of(version, secret), version, secret: *secret }
    }

    pub(crate) fn secret(&self) -> &[u8; 32] {
        &self.secret
    }

    /// The key for this device's own encrypted sync database: version, then secret, in a buffer
    /// wiped when dropped. The id is made again on reading.
    pub fn encode(&self) -> Zeroizing<Vec<u8>> {
        let mut out = Zeroizing::new(Vec::with_capacity(STORED_LEN));
        out.extend_from_slice(&self.version.to_le_bytes());
        out.extend_from_slice(&self.secret);
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<ScopeKey> {
        if bytes.len() != STORED_LEN {
            return Err(anyhow!("a stored scope key is {STORED_LEN} bytes"));
        }
        let version = u32::from_le_bytes(bytes[..4].try_into().expect("4 bytes"));
        let mut secret = Zeroizing::new([0u8; 32]);
        secret.copy_from_slice(&bytes[4..]);
        Ok(ScopeKey::from_secret(version, &secret))
    }
}

/// A scope key sealed to some member devices, signed by the device `by` that sealed it, as the log
/// stood at `log_heads`. Each holder checks the key it opens against the key id, which commits to it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct KeyRecord {
    pub workspace: WorkspaceId,
    pub scope: Scope,
    pub key: KeyId,
    pub version: u32,
    pub by: DeviceId,
    pub made: Made,
    pub log_heads: Vec<Hash32>,
    pub wraps: Vec<(DeviceId, Sealed)>,
}

/// Whether a record brings in a key its signer made, or passes on a key its signer already held
/// (to a device admitted, paired or recovered since).
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub enum Made {
    New,
    PassedOn,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct SignedKeyRecord {
    pub bytes: Vec<u8>,
    pub sig: Sig,
}

impl SignedKeyRecord {
    pub fn hash(&self) -> Hash32 {
        Hash32::of(&self.bytes)
    }

    /// The record, if its signer signed exactly these bytes, written in their one form (so one record
    /// has one hash).
    pub fn open(&self) -> Result<KeyRecord> {
        let r: KeyRecord = postcard::from_bytes(&self.bytes)?;
        if postcard::to_stdvec(&r)? != self.bytes {
            return Err(anyhow!("a key record not in its one written form"));
        }
        r.by.0.verify(Domain::KeyRecord, &self.bytes, &self.sig)?;
        Ok(r)
    }

    /// The record without checking its signature again: only for records this device checked with
    /// `open` before it kept them.
    pub fn read_kept(&self) -> Result<KeyRecord> {
        Ok(postcard::from_bytes(&self.bytes)?)
    }
}

fn wrap_aad(workspace: &WorkspaceId, scope: Scope, key: &KeyId, version: u32, to: &DeviceId) -> Vec<u8> {
    postcard::to_stdvec(&(workspace, scope, key, version, to)).expect("serialises")
}

/// Seal `key` to each device in `to` (its sealing key from the log), as the log stands at `state`,
/// signed by `device`.
pub fn wrap_key<'a>(
    state: &State,
    scope: Scope,
    key: &ScopeKey,
    made: Made,
    to: impl IntoIterator<Item = (&'a DeviceId, &'a KemPub)>,
    device: &DeviceKeys,
) -> Result<SignedKeyRecord> {
    let workspace = &state.workspace;
    let mut wraps = Vec::new();
    for (to, kem) in to {
        let aad = wrap_aad(workspace, scope, &key.id, key.version, to);
        wraps.push((*to, seal_to(kem, Domain::ScopeKey, &aad, key.secret())?));
    }
    let record = KeyRecord {
        workspace: *workspace,
        scope,
        key: key.id,
        version: key.version,
        by: device.id(),
        made,
        log_heads: state.heads.clone(),
        wraps,
    };
    let bytes = postcard::to_stdvec(&record)?;
    Ok(SignedKeyRecord { sig: device.sign(Domain::KeyRecord, &bytes), bytes })
}

/// The key in `r` sealed to this device, if any, checked against its id. Whether the record counts
/// is `KeyView`'s question.
pub fn unwrap_key(r: &KeyRecord, device: &DeviceKeys) -> Result<Option<(Scope, ScopeKey)>> {
    let me = device.id();
    let Some((_, sealed)) = r.wraps.iter().find(|(to, _)| *to == me) else { return Ok(None) };
    let opened = device.open(Domain::ScopeKey, &wrap_aad(&r.workspace, r.scope, &r.key, r.version, &me), sealed)?;
    let secret: &[u8; 32] = opened.as_slice().try_into().map_err(|_| anyhow!("a scope key is 32 bytes"))?;
    let key = ScopeKey::from_secret(r.version, secret);
    if key.id != r.key {
        return Err(anyhow!("a sealed key that does not match its id"));
    }
    Ok(Some((r.scope, key)))
}

/// The key records that count, judged afresh against the log as this device has it now, so a
/// record that arrived before the entries it follows counts once they arrive.
///
/// - A record counts if its signer was a live device at the record's own log heads: an owner's or
///   admin's device for a key it made, any member's device for a key it passes on (decided 6
///   November: passing on grants nothing new, as the recipients come from the log every device
///   agrees on). A record by a device removed since still opens the old batches it covers.
/// - Who holds a key, for the usable-key rule, is read from records by current owners' and admins'
///   devices only, so no one removed since, and no member, can make a key look held when it is not.
/// - A key may seal new changes (`current`) only if it is fresh, every current member with a live
///   device holds it on one of them, and no removed device holds it. Fresh means a current owner's
///   or admin's device made it for a log that already held the removal of every device removed
///   now: however incomplete this device's records are, no device removed so far was meant to get
///   it, or got it passed on.
pub struct KeyView {
    keys: BTreeMap<(Scope, KeyId), KeyFacts>,
    /// Records that count and seal a key to this device.
    pub mine: Vec<KeyRecord>,
    /// Whether this is a current owner's or admin's device, whose records say who holds a key.
    admin: bool,
}

#[derive(Default)]
struct KeyFacts {
    version: u32,
    /// Devices a current owner's or admin's record seals it to.
    held_by: BTreeSet<DeviceId>,
    /// Devices any counting record seals it to: those a member's device passing it on leaves out.
    reached: BTreeSet<DeviceId>,
    fresh: bool,
}

impl KeyView {
    /// `opened` is every log entry this device holds, `records` every key record it kept, and `me`
    /// this device.
    pub fn of(
        state: &State,
        opened: &BTreeMap<Hash32, Entry>,
        records: &[KeyRecord],
        me: &DeviceId,
    ) -> Result<KeyView> {
        let admin_now = |d: &DeviceId| state.live_device(d).is_some_and(|(_, m)| m.role.can_admin());
        let mut at: BTreeMap<&[Hash32], Option<State>> = BTreeMap::new();
        let mut view = KeyView { keys: BTreeMap::new(), mine: vec![], admin: admin_now(me) };
        for r in records.iter().filter(|r| r.workspace == state.workspace) {
            if !at.contains_key(r.log_heads.as_slice()) {
                at.insert(&r.log_heads, replay_at(&state.workspace, opened, &r.log_heads)?);
            }
            // Missing an entry the record follows: judged again once it arrives.
            let Some(then) = &at[r.log_heads.as_slice()] else { continue };
            let Some((_, signer)) = then.live_device(&r.by) else { continue };
            let made_by_admin = signer.role.can_admin();
            if r.made == Made::New && !made_by_admin {
                continue;
            }
            let facts = view.keys.entry((r.scope, r.key)).or_default();
            facts.version = r.version;
            facts.reached.extend(r.wraps.iter().map(|(d, _)| *d));
            if made_by_admin && admin_now(&r.by) {
                facts.held_by.extend(r.wraps.iter().map(|(d, _)| *d));
                if r.made == Made::New
                    && held_every_removal(state, then)
                    && nothing_since_moves_holders(state, opened, &r.log_heads)
                {
                    facts.fresh = true;
                }
            }
            if r.wraps.iter().any(|(d, _)| d == me) {
                view.mine.push(r.clone());
            }
        }
        Ok(view)
    }

    /// The key new changes in `scope` are sealed with, of the keys this device holds: of those that
    /// may be used, the highest version, and of two made at once for one version, the lower id.
    /// None if there is none yet: an owner's or admin's device makes one, any other waits.
    pub fn current<'k>(
        &self,
        scope: Scope,
        state: &State,
        held: impl IntoIterator<Item = &'k ScopeKey>,
    ) -> Option<&'k ScopeKey> {
        held.into_iter()
            .filter(|k| self.keys.get(&(scope, k.id)).is_some_and(|f| usable(f, state)))
            .min_by_key(|k| (Reverse(k.version), k.id))
    }

    /// The live member devices passing `key` on reaches: on an owner's or admin's device, those no
    /// current owner's or admin's record seals it to, so its record makes the key held even where a
    /// member passed it on first; on any other device, those no counting record seals it to.
    pub fn lacking<'s>(&self, scope: Scope, key: &KeyId, state: &'s State) -> Vec<(&'s DeviceId, &'s KemPub)> {
        let Some(facts) = self.keys.get(&(scope, *key)) else { return vec![] };
        let has = if self.admin { &facts.held_by } else { &facts.reached };
        state.sealing_to().filter(|(d, _)| !has.contains(*d)).collect()
    }

    /// The highest version of `scope`'s key any counting record names, for the next to follow.
    pub fn top_version(&self, scope: Scope) -> Option<u32> {
        self.keys.iter().filter(|((s, _), _)| *s == scope).map(|(_, f)| f.version).max()
    }
}

/// Whether no entry this device holds outside the history of `heads` (where a key was made) can
/// have let a device that is not live now get that key in between: no removal and no change of
/// role there (either can void or restore a removal, so a device removed both then and now may
/// have been live meanwhile in some device's view), no entry this version cannot read, and every
/// device an admission or enrolment there adds is live now (one voided since was live, and passed
/// keys, until the voiding arrived: review-309's fix-check). Strict on purpose: such an entry costs
/// one new key, made by an owner's or admin's device.
fn nothing_since_moves_holders(state: &State, opened: &BTreeMap<Hash32, Entry>, heads: &[Hash32]) -> bool {
    let mut before = BTreeSet::new();
    let mut walk = heads.to_vec();
    while let Some(h) = walk.pop() {
        if before.insert(h) {
            walk.extend(opened.get(&h).map(|e| e.parents.clone()).unwrap_or_default());
        }
    }
    opened.iter().filter(|(h, _)| !before.contains(*h)).all(|(_, e)| match &e.body {
        Body::Remove { .. } | Body::RemoveDevice { .. } | Body::SetRole { .. } | Body::Unknown { .. } => false,
        Body::Admit { join } => state.live_device(&join.device.card.device).is_some(),
        Body::EnrolDevice { device } => state.live_device(&device.card.device).is_some(),
        Body::Genesis { .. } | Body::Invite { .. } | Body::Merge => true,
    })
}

/// Whether the log at `then` already held, in effect, the very removal that removes each device
/// removed `now`. Any member's device passes keys on to the live devices it knows, and this device
/// may lack the record that shows so. So a device the log did not know yet does not pass (a key
/// made before it came may have reached it), and neither does one removed `then` by a removal
/// voided since and removed now by a later one (between the two it was live, and a key may have
/// reached it: review-309). Removing a person removes each of their devices, so this covers people
/// too.
fn held_every_removal(now: &State, then: &State) -> bool {
    now.devices.iter().filter(|(_, d)| d.removed).all(|(id, d)| {
        then.devices.get(id).is_some_and(|t| t.removed && t.removed_by.is_some() && t.removed_by == d.removed_by)
    })
}

fn usable(facts: &KeyFacts, state: &State) -> bool {
    let removed_holds = facts.held_by.iter().any(|d| state.devices.get(d).is_none_or(|d| d.removed));
    let every_member_holds = state
        .members
        .iter()
        .filter(|(user, m)| !m.removed && state.devices.values().any(|d| !d.removed && d.card.user == **user))
        .all(|(user, _)| facts.held_by.iter().any(|d| state.live_device(d).is_some_and(|(_, m)| m.card.user == *user)));
    facts.fresh && every_member_holds && !removed_holds
}
