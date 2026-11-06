//! The signed membership log: who is in a workspace, with which role, on which devices.
//!
//! Every entry is signed by a person's user key and names the entries it follows (its parents), so
//! the log is a graph that devices can extend while apart. The state is the replay of every entry a
//! device holds, in one order every device computes the same way: an entry after its parents, and
//! among entries ready at once, the earlier author time first, then the lower hash. Two devices
//! holding the same entries hold the same members, whatever order the entries arrived in.
//!
//! An entry that is not allowed at its place in that order (an invite by someone who is not an
//! admin, a second use of an invite, an admit that is concurrent with the same person's removal) is
//! kept but has no effect, on every device alike.
//!
//! An invite names the one device that may admit with it, and the admit carries that device's
//! signature. Single use then rests on one device's own database, not on devices that may be apart.
//!
//! Formats. Every entry carries a format number, and its body is a byte string of its own. A later
//! version may only add: fields appended to the end of an entry or of a body, which this one skips,
//! and new kinds of entry. It never changes what an existing field means, and a device never drops
//! an entry for holding more than it knows. The number says what an older device must do with an
//! entry it cannot read in full:
//!
//! - At most `FORMAT`: ignoring what it does not know is safe. A new kind is kept and passed on
//!   without effect (`State::unknown`).
//! - Above `FORMAT`: the entry may change who may do what, so a device that cannot read it must not
//!   act on the log as it understands it. Until it is updated it seals nothing, admits, invites and
//!   makes keys for no one, and takes and serves no batches (`State::up_to_date`). It still keeps and
//!   passes on log entries, so it hears of removals and the entry spreads, and everything it holds
//!   stays readable and editable on it. Such an entry stops devices only while its author is a
//!   current member, so a member cannot stop everyone for good: removing them lifts it.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};

use crate::crypto::{Domain, Hash32, KemPub, Sig, SignPub, SignSecret};
use crate::keys::{DeviceId, UserId, UserKeys};
use crate::license::License;
use crate::scope::Scope;

/// The format this version writes.
pub const FORMAT: u16 = 1;

/// A workspace is named by the hash of its first entry, which every member pins.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct WorkspaceId(pub Hash32);

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub enum Role {
    Owner,
    Admin,
    Member,
    Viewer,
}

impl Role {
    pub fn can_admin(self) -> bool {
        matches!(self, Role::Owner | Role::Admin)
    }

    pub fn can_write(self) -> bool {
        !matches!(self, Role::Viewer)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct UserCard {
    pub user: UserId,
    pub kem: KemPub,
    pub name: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct DeviceCard {
    pub device: DeviceId,
    pub user: UserId,
    pub kem: KemPub,
    /// The iroh endpoint id other devices dial.
    pub endpoint: [u8; 32],
    /// The device number in this device's hybrid logical clock stamps. Every change in a batch must
    /// carry its author's number, so no one can write a change in someone else's name.
    pub hlc_device: u64,
    pub name: String,
}

/// The last batch a removed person's device may still have in a scope. Everything after it is
/// refused by every device, whenever it arrives, so removal needs nobody's clock.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct Cut {
    pub device: DeviceId,
    pub scope: Scope,
    pub seq: u64,
    pub head: Hash32,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub enum Body {
    /// `license`, if any, is a KRNL license for the workspace (see `license`); nothing checks it yet.
    Genesis {
        name: String,
        owner: UserCard,
        license: Option<License>,
    },
    EnrolDevice {
        card: DeviceCard,
    },
    /// `admitter` is the one device, the inviter's own, that may admit with this invite.
    Invite {
        key: SignPub,
        role: Role,
        expires_ms: u64,
        admitter: DeviceId,
        license: Option<License>,
    },
    /// `admitter_sig` is the invite's admitting device's signature over the join.
    Admit {
        join: Box<Join>,
        admitter_sig: Sig,
    },
    Remove {
        user: UserId,
        cuts: Vec<Cut>,
    },
    /// An entry this version cannot read in full. Never written: it is what reading one becomes, so
    /// the entry still counts in the graph but changes nothing. `must_update` when its format is
    /// above `FORMAT` (see the module notes).
    Unknown {
        must_update: bool,
    },
}

/// What a joiner sends: who they are, their first device, and proof they hold the invite's secret.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct Join {
    pub workspace: WorkspaceId,
    pub invite: SignPub,
    pub user: UserCard,
    pub device: DeviceCard,
    /// The invite key's signature over the join statement: proof the joiner holds the link.
    pub proof: Sig,
    /// The joiner's own user signature over the same statement, so no one who carries the request
    /// can swap the person's encryption key, name or device.
    pub user_sig: Sig,
}

impl Join {
    pub fn new(workspace: WorkspaceId, invite: &SignSecret, person: &UserKeys, name: &str, device: DeviceCard) -> Join {
        let user = UserCard { user: person.id(), kem: person.kem_pub.clone(), name: name.into() };
        let statement = Join::statement(&workspace, &invite.public(), &user, &device);
        Join {
            workspace,
            invite: invite.public(),
            proof: invite.sign(Domain::InviteProof, &statement),
            user_sig: person.sign.sign(Domain::JoinStatement, &statement),
            user,
            device,
        }
    }

    pub fn statement(workspace: &WorkspaceId, invite: &SignPub, user: &UserCard, device: &DeviceCard) -> Vec<u8> {
        postcard::to_stdvec(&(workspace, invite, user, device)).expect("serialises")
    }

    /// What the admitting device signs.
    pub fn admit_bytes(&self) -> Vec<u8> {
        postcard::to_stdvec(self).expect("serialises")
    }

    /// Whether the join is for `workspace` and both its signatures hold.
    pub fn check(&self, workspace: &WorkspaceId) -> Result<()> {
        if &self.workspace != workspace {
            return Err(anyhow!("a join for another workspace"));
        }
        let statement = Join::statement(workspace, &self.invite, &self.user, &self.device);
        self.invite.verify(Domain::InviteProof, &statement, &self.proof)?;
        self.user.user.0.verify(Domain::JoinStatement, &statement, &self.user_sig)?;
        if self.device.user != self.user.user {
            return Err(anyhow!("the device belongs to someone else"));
        }
        Ok(())
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct Entry {
    /// None only in the first entry, whose hash names the workspace.
    pub workspace: Option<WorkspaceId>,
    pub parents: Vec<Hash32>,
    pub author: UserId,
    /// The author's wall clock, used only to order concurrent entries the same way everywhere.
    pub at_ms: u64,
    pub body: Body,
}

/// An entry as written. Its fields up to `body` stay the same in every format, so any version can
/// read who wrote an entry and where it sits in the graph.
#[derive(Serialize, Deserialize)]
struct Wire {
    format: u16,
    workspace: Option<WorkspaceId>,
    parents: Vec<Hash32>,
    author: UserId,
    at_ms: u64,
    body: Vec<u8>,
}

/// An entry as signed and sent: the exact bytes, so nothing is re-encoded before checking.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct SignedEntry {
    pub bytes: Vec<u8>,
    pub sig: Sig,
}

impl SignedEntry {
    pub fn sign(entry: &Entry, author: &SignSecret) -> SignedEntry {
        let wire = Wire {
            format: FORMAT,
            workspace: entry.workspace,
            parents: entry.parents.clone(),
            author: entry.author,
            at_ms: entry.at_ms,
            body: postcard::to_stdvec(&entry.body).expect("serialises"),
        };
        let bytes = postcard::to_stdvec(&wire).expect("serialises");
        SignedEntry { sig: author.sign(Domain::LogEntry, &bytes), bytes }
    }

    pub fn hash(&self) -> Hash32 {
        Hash32::of(&self.bytes)
    }

    /// The entry, if its author signed it. An entry of a later format, or of a kind this version
    /// does not know, reads as `Body::Unknown`; fields appended after the ones it knows are skipped.
    pub fn open(&self) -> Result<Entry> {
        let wire: Wire = postcard::from_bytes(&self.bytes)?;
        wire.author.0.verify(Domain::LogEntry, &self.bytes, &self.sig)?;
        let body = if wire.format > FORMAT {
            Body::Unknown { must_update: true }
        } else {
            postcard::from_bytes(&wire.body).unwrap_or(Body::Unknown { must_update: false })
        };
        Ok(Entry { workspace: wire.workspace, parents: wire.parents, author: wire.author, at_ms: wire.at_ms, body })
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn genesis(name: &str, owner: &UserKeys, owner_name: &str, license: Option<License>) -> SignedEntry {
    let body = Body::Genesis {
        name: name.into(),
        owner: UserCard { user: owner.id(), kem: owner.kem_pub.clone(), name: owner_name.into() },
        license,
    };
    SignedEntry::sign(
        &Entry { workspace: None, parents: vec![], author: owner.id(), at_ms: now_ms(), body },
        &owner.sign,
    )
}

#[derive(Clone, Debug)]
pub struct Member {
    pub card: UserCard,
    pub role: Role,
    pub removed: bool,
}

#[derive(Clone, Debug)]
pub struct InviteState {
    pub by: UserId,
    pub admitter: DeviceId,
    pub role: Role,
    pub expires_ms: u64,
    pub used_by: Option<UserId>,
    pub license: Option<License>,
}

/// The replayed log.
#[derive(Clone, Debug)]
pub struct State {
    pub workspace: WorkspaceId,
    pub name: String,
    /// The license the first entry carries, if any. Nothing checks it yet.
    pub license: Option<License>,
    pub members: BTreeMap<UserId, Member>,
    pub devices: BTreeMap<DeviceId, DeviceCard>,
    pub invites: BTreeMap<SignPub, InviteState>,
    pub cuts: BTreeMap<(DeviceId, Scope), Cut>,
    /// The removals that took effect, per person: a person removed can be admitted again only by an
    /// admit that follows every one of them.
    pub removals: BTreeMap<UserId, Vec<Hash32>>,
    /// Entries no other entry names as a parent: what a new entry follows.
    pub heads: Vec<Hash32>,
    /// Entries kept but without effect, and why.
    pub refused: Vec<(Hash32, String)>,
    /// Entries whose parents this device does not have yet.
    pub waiting: Vec<Hash32>,
    /// Entries this version cannot read in full: kept and passed on, without effect here.
    pub unknown: Vec<Hash32>,
    /// Of those, the ones whose format says this device must be updated before it acts on the log
    /// (see the module notes), from authors who are still members.
    pub too_new: Vec<Hash32>,
}

impl State {
    /// A current member.
    pub fn member(&self, user: &UserId) -> Option<&Member> {
        self.members.get(user).filter(|m| !m.removed)
    }

    /// A device of a current member.
    pub fn live_device(&self, device: &DeviceId) -> Option<(&DeviceCard, &Member)> {
        let card = self.devices.get(device)?;
        Some((card, self.member(&card.user)?))
    }

    pub fn device_by_endpoint(&self, endpoint: &[u8; 32]) -> Option<&DeviceCard> {
        self.devices.values().find(|d| &d.endpoint == endpoint)
    }

    /// Whether a batch from `device` at `seq` in `scope` counts. A device of a current member who
    /// may write counts. A removed member's device counts only up to its cut, so what was accepted
    /// before the removal stays, and nothing later gets in.
    pub fn may_write(&self, device: &DeviceId, scope: Scope, seq: u64, hash: &Hash32) -> Result<&DeviceCard> {
        let card = self.devices.get(device).ok_or_else(|| anyhow!("a batch from a device not in the workspace"))?;
        let member =
            self.members.get(&card.user).ok_or_else(|| anyhow!("a batch from someone not in the workspace"))?;
        if let Some(cut) = self.cuts.get(&(*device, scope)) {
            if seq > cut.seq || (seq == cut.seq && hash != &cut.head) {
                return Err(anyhow!("a batch after its author was removed"));
            }
            return Ok(card);
        }
        if member.removed {
            return Err(anyhow!("a batch from a removed member"));
        }
        if !member.role.can_write() {
            return Err(anyhow!("a batch from a viewer, who may not write"));
        }
        Ok(card)
    }

    /// Whether this version understands enough of the log to act on it: seal, admit, invite, make
    /// keys, and take or serve batches.
    pub fn up_to_date(&self) -> bool {
        self.too_new.is_empty()
    }

    pub fn owners(&self) -> impl Iterator<Item = &Member> {
        self.members.values().filter(|m| !m.removed && m.role == Role::Owner)
    }
}

/// Replay `entries` for the workspace `workspace`. Entries with a bad signature, for another
/// workspace, or with parents not held yet are left out.
pub fn replay(workspace: &WorkspaceId, entries: &[SignedEntry]) -> Result<State> {
    let mut opened: BTreeMap<Hash32, Entry> = BTreeMap::new();
    let mut refused = Vec::new();
    for e in entries {
        let hash = e.hash();
        match e.open() {
            Ok(entry) => {
                opened.insert(hash, entry);
            }
            Err(err) => refused.push((hash, format!("not signed by its author: {err}"))),
        }
    }
    let mut state = replay_opened(workspace, &opened)?;
    state.refused.splice(0..0, refused);
    Ok(state)
}

/// Replay entries whose signatures have already been checked (a device checks each once, as it
/// arrives).
pub fn replay_opened(workspace: &WorkspaceId, opened: &BTreeMap<Hash32, Entry>) -> Result<State> {
    let genesis =
        opened.get(&workspace.0).ok_or_else(|| anyhow!("this device does not have the workspace's first entry"))?;
    let Body::Genesis { name, owner, license } = &genesis.body else {
        return Err(anyhow!("the pinned entry is not a first entry"));
    };
    if genesis.workspace.is_some() || !genesis.parents.is_empty() || genesis.author != owner.user {
        return Err(anyhow!("the first entry is malformed"));
    }
    let mut state = State {
        workspace: *workspace,
        name: name.clone(),
        license: license.clone(),
        members: BTreeMap::new(),
        devices: BTreeMap::new(),
        invites: BTreeMap::new(),
        cuts: BTreeMap::new(),
        removals: BTreeMap::new(),
        heads: vec![],
        refused: vec![],
        waiting: vec![],
        unknown: vec![],
        too_new: vec![],
    };

    let order = replay_order(workspace, opened, &mut state);
    let ancestors = ancestors(&order, opened);
    for hash in &order {
        let entry = &opened[hash];
        if let Err(why) = apply(&mut state, hash, entry, &ancestors) {
            state.refused.push((*hash, why.to_string()));
        }
    }
    let still_members: Vec<Hash32> =
        state.too_new.iter().filter(|h| state.member(&opened[*h].author).is_some()).copied().collect();
    state.too_new = still_members;
    let named: BTreeSet<Hash32> = order.iter().flat_map(|h| opened[h].parents.iter().copied()).collect();
    state.heads = order.iter().filter(|h| !named.contains(h)).copied().collect();
    Ok(state)
}

/// Parents before children; among entries ready together, earlier author time, then lower hash.
fn replay_order(workspace: &WorkspaceId, opened: &BTreeMap<Hash32, Entry>, state: &mut State) -> Vec<Hash32> {
    let member_of = |e: &Entry, h: &Hash32| h == &workspace.0 || e.workspace.as_ref() == Some(workspace);
    let ours: BTreeMap<&Hash32, &Entry> = opened.iter().filter(|(h, e)| member_of(e, h)).collect();
    let mut done: BTreeSet<Hash32> = BTreeSet::new();
    let mut order = Vec::new();
    let mut ready: BTreeSet<(u64, Hash32)> = BTreeSet::new();
    ready.insert((ours[&workspace.0].at_ms, workspace.0));
    let mut children: BTreeMap<Hash32, Vec<Hash32>> = BTreeMap::new();
    for (h, e) in &ours {
        for p in &e.parents {
            children.entry(*p).or_default().push(**h);
        }
    }
    while let Some(next) = ready.pop_first() {
        let (_, h) = next;
        if !done.insert(h) {
            continue;
        }
        order.push(h);
        for c in children.get(&h).into_iter().flatten() {
            let e = ours[c];
            if !e.parents.is_empty() && e.parents.iter().all(|p| done.contains(p)) {
                ready.insert((e.at_ms, *c));
            }
        }
    }
    state.waiting = ours.keys().filter(|h| !done.contains(**h)).map(|h| **h).collect();
    order
}

fn ancestors(order: &[Hash32], opened: &BTreeMap<Hash32, Entry>) -> BTreeMap<Hash32, BTreeSet<Hash32>> {
    let mut out: BTreeMap<Hash32, BTreeSet<Hash32>> = BTreeMap::new();
    for h in order {
        let mut set = BTreeSet::new();
        for p in &opened[h].parents {
            set.insert(*p);
            if let Some(a) = out.get(p) {
                set.extend(a.iter().copied());
            }
        }
        out.insert(*h, set);
    }
    out
}

fn apply(
    state: &mut State,
    hash: &Hash32,
    entry: &Entry,
    ancestors: &BTreeMap<Hash32, BTreeSet<Hash32>>,
) -> Result<()> {
    let author_role = state.member(&entry.author).map(|m| m.role);
    match &entry.body {
        Body::Genesis { owner, .. } => {
            if hash != &state.workspace.0 {
                return Err(anyhow!("a second first entry"));
            }
            state.members.insert(owner.user, Member { card: owner.clone(), role: Role::Owner, removed: false });
        }
        Body::EnrolDevice { card } => {
            if author_role.is_none() || card.user != entry.author {
                return Err(anyhow!("a device enrolled by someone other than its current-member owner"));
            }
            enrol(state, card)?;
        }
        Body::Invite { key, role, expires_ms, admitter, license } => {
            if !author_role.is_some_and(Role::can_admin) {
                return Err(anyhow!("an invite from someone who is not an owner or admin"));
            }
            if *role == Role::Owner {
                return Err(anyhow!("an invite cannot make an owner"));
            }
            if state.invites.contains_key(key) {
                return Err(anyhow!("an invite key used twice"));
            }
            if state.devices.get(admitter).map(|d| d.user) != Some(entry.author) {
                return Err(anyhow!("an invite whose admitting device is not the inviter's"));
            }
            state.invites.insert(
                *key,
                InviteState {
                    by: entry.author,
                    admitter: *admitter,
                    role: *role,
                    expires_ms: *expires_ms,
                    used_by: None,
                    license: license.clone(),
                },
            );
        }
        Body::Admit { join, admitter_sig } => {
            if author_role.is_none() {
                return Err(anyhow!("an admit from someone not in the workspace"));
            }
            join.check(&state.workspace)?;
            let invite = state.invites.get(&join.invite).ok_or_else(|| anyhow!("an admit for an unknown invite"))?;
            if entry.author != invite.by {
                return Err(anyhow!("an admit by someone other than the inviter"));
            }
            invite
                .admitter
                .0
                .verify(Domain::AdmitBy, &join.admit_bytes(), admitter_sig)
                .map_err(|_| anyhow!("an admit not made on the invite's admitting device"))?;
            if invite.used_by.is_some() {
                return Err(anyhow!("an invite used a second time"));
            }
            if entry.at_ms > invite.expires_ms {
                return Err(anyhow!("an admit after its invite expired"));
            }
            match state.members.get(&join.user.user) {
                Some(m) if !m.removed => return Err(anyhow!("an admit for someone already in")),
                Some(_) => {
                    let mine = &ancestors[hash];
                    let follows_every_removal =
                        state.removals.get(&join.user.user).is_some_and(|rs| rs.iter().all(|r| mine.contains(r)));
                    if !follows_every_removal {
                        return Err(anyhow!("an admit concurrent with the same person's removal: removal wins"));
                    }
                }
                None => {}
            }
            let role = invite.role;
            enrol(state, &join.device)?;
            state.invites.get_mut(&join.invite).unwrap().used_by = Some(join.user.user);
            state.members.insert(join.user.user, Member { card: join.user.clone(), role, removed: false });
        }
        Body::Remove { user, cuts } => {
            if !author_role.is_some_and(Role::can_admin) {
                return Err(anyhow!("a removal by someone who is not an owner or admin"));
            }
            let target = state.member(user).ok_or_else(|| anyhow!("a removal of someone not in the workspace"))?;
            if target.role == Role::Owner && state.owners().count() == 1 {
                return Err(anyhow!("the last owner cannot be removed"));
            }
            for cut in cuts {
                if state.devices.get(&cut.device).map(|d| d.user) != Some(*user) {
                    return Err(anyhow!("a cut for a device that is not the removed person's"));
                }
            }
            state.members.get_mut(user).unwrap().removed = true;
            state.removals.entry(*user).or_default().push(*hash);
            for cut in cuts {
                state.cuts.insert((cut.device, cut.scope), cut.clone());
            }
        }
        Body::Unknown { must_update } => {
            if author_role.is_none() {
                return Err(anyhow!("an entry from someone not in the workspace"));
            }
            state.unknown.push(*hash);
            if *must_update {
                state.too_new.push(*hash);
            }
        }
    }
    Ok(())
}

/// The state as it was at `heads`: the replay of those entries and their ancestors only. None if
/// this device lacks one of them.
pub fn replay_at(workspace: &WorkspaceId, opened: &BTreeMap<Hash32, Entry>, heads: &[Hash32]) -> Result<Option<State>> {
    let mut keep: BTreeMap<Hash32, Entry> = BTreeMap::new();
    let mut todo: Vec<Hash32> = heads.to_vec();
    while let Some(h) = todo.pop() {
        if keep.contains_key(&h) {
            continue;
        }
        let Some(e) = opened.get(&h) else { return Ok(None) };
        todo.extend(e.parents.iter().copied());
        keep.insert(h, e.clone());
    }
    if !keep.contains_key(&workspace.0) {
        return Ok(None);
    }
    Ok(Some(replay_opened(workspace, &keep)?))
}

fn enrol(state: &mut State, card: &DeviceCard) -> Result<()> {
    if state.devices.contains_key(&card.device) {
        return Err(anyhow!("a device enrolled twice"));
    }
    if state.devices.values().any(|d| d.hlc_device == card.hlc_device || d.endpoint == card.endpoint) {
        return Err(anyhow!("a device whose clock number or endpoint another device already has"));
    }
    state.devices.insert(card.device, card.clone());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::DeviceKeys;

    fn person(seed: u8) -> UserKeys {
        crate::keys::UserKeys::from_seeds(crate::keys::UserSeeds { sign: [seed; 32], kem: [seed + 100; 32] })
    }

    fn device_card(user: &UserKeys, seed: u8) -> DeviceCard {
        let d = DeviceKeys::from_root([seed; 32]);
        DeviceCard {
            device: d.id(),
            user: user.id(),
            kem: d.kem_pub.clone(),
            endpoint: *d.iroh_secret().public().as_bytes(),
            hlc_device: seed as u64,
            name: format!("device {seed}"),
        }
    }

    fn entry(ws: &WorkspaceId, parents: Vec<Hash32>, author: &UserKeys, at_ms: u64, body: Body) -> SignedEntry {
        SignedEntry::sign(&Entry { workspace: Some(*ws), parents, author: author.id(), at_ms, body }, &author.sign)
    }

    fn join(ws: &WorkspaceId, invite: &SignSecret, who: &UserKeys, device: u8) -> Join {
        Join::new(*ws, invite, who, "joiner", device_card(who, device))
    }

    fn invite(
        ws: &WorkspaceId,
        parents: Vec<Hash32>,
        by: &UserKeys,
        at: u64,
        key: &SignSecret,
        device: u8,
    ) -> SignedEntry {
        let admitter = DeviceKeys::from_root([device; 32]).id();
        let body = Body::Invite { key: key.public(), role: Role::Member, expires_ms: 1000, admitter, license: None };
        entry(ws, parents, by, at, body)
    }

    /// An admit by `by`, signed on the device made from seed `device`.
    fn admit(ws: &WorkspaceId, parents: Vec<Hash32>, by: &UserKeys, at: u64, device: u8, join: Join) -> SignedEntry {
        let admitter_sig = DeviceKeys::from_root([device; 32]).sign.sign(Domain::AdmitBy, &join.admit_bytes());
        entry(ws, parents, by, at, Body::Admit { join: Box::new(join), admitter_sig })
    }

    /// An owner on device 1, an invite only device 1 may admit with, Alex admitted on device 2.
    fn base() -> (WorkspaceId, UserKeys, UserKeys, Vec<SignedEntry>) {
        let owner = person(1);
        let g = genesis("KRNL", &owner, "Rohit", None);
        let ws = WorkspaceId(g.hash());
        let enrol = entry(&ws, vec![g.hash()], &owner, 2, Body::EnrolDevice { card: device_card(&owner, 1) });
        let invite_key = SignSecret::from_seed([50; 32]);
        let inv = invite(&ws, vec![enrol.hash()], &owner, 3, &invite_key, 1);
        let alex = person(2);
        let adm = admit(&ws, vec![inv.hash()], &owner, 4, 1, join(&ws, &invite_key, &alex, 2));
        (ws, owner, alex, vec![g, enrol, inv, adm])
    }

    #[test]
    fn any_arrival_order_gives_the_same_members() {
        let (ws, owner, alex, entries) = base();
        let forward = replay(&ws, &entries).unwrap();
        let mut backward = entries.clone();
        backward.reverse();
        let backward = replay(&ws, &backward).unwrap();
        for s in [&forward, &backward] {
            assert_eq!(s.member(&owner.id()).unwrap().role, Role::Owner);
            assert_eq!(s.member(&alex.id()).unwrap().role, Role::Member);
            assert_eq!(s.devices.len(), 2);
            assert!(s.refused.is_empty(), "{:?}", s.refused);
        }
        assert_eq!(forward.heads, backward.heads);
    }

    #[test]
    fn an_invite_works_once() {
        let (ws, owner, _, mut entries) = base();
        let invite_key = SignSecret::from_seed([50; 32]);
        let eve = person(3);
        entries.push(admit(&ws, vec![entries[3].hash()], &owner, 5, 1, join(&ws, &invite_key, &eve, 3)));
        let s = replay(&ws, &entries).unwrap();
        assert!(s.member(&eve.id()).is_none());
        assert!(s.refused.iter().any(|(_, why)| why.contains("second time")), "{:?}", s.refused);
    }

    /// Alex has the secret of an invite meant for Bob. An admit Alex signs, dated just before Bob's
    /// real one so it replays first, is refused, as is one the owner signs on a device the invite
    /// does not name; Bob's use stands.
    #[test]
    fn only_the_invites_own_device_can_admit_with_it() {
        let (ws, owner, alex, entries) = base();
        let key = SignSecret::from_seed([55; 32]);
        let inv = invite(&ws, vec![entries[3].hash()], &owner, 5, &key, 1);
        let (bob, mallory) = (person(6), person(5));
        let real = admit(&ws, vec![inv.hash()], &owner, 7, 1, join(&ws, &key, &bob, 6));
        let by_alex = admit(&ws, vec![inv.hash()], &alex, 6, 2, join(&ws, &key, &mallory, 5));
        let wrong_device = admit(&ws, vec![inv.hash()], &owner, 6, 9, join(&ws, &key, &mallory, 5));
        for (attempt, expect) in [(by_alex, "other than the inviter"), (wrong_device, "admitting device")] {
            let mut all = entries.clone();
            all.extend([inv.clone(), real.clone(), attempt.clone()]);
            let s = replay(&ws, &all).unwrap();
            assert!(s.member(&mallory.id()).is_none());
            assert!(s.member(&bob.id()).is_some(), "the real use stands");
            let why = &s.refused.iter().find(|(h, _)| h == &attempt.hash()).unwrap().1;
            assert!(why.contains(expect), "{why}");
        }
    }

    #[test]
    fn a_member_cannot_invite_and_a_forged_entry_is_ignored() {
        let (ws, _, alex, mut entries) = base();
        let key = SignSecret::from_seed([60; 32]);
        let admitter = DeviceKeys::from_root([2; 32]).id();
        entries.push(entry(
            &ws,
            vec![entries[3].hash()],
            &alex,
            5,
            Body::Invite { key: key.public(), role: Role::Admin, expires_ms: 9, admitter, license: None },
        ));
        let mut forged =
            entry(&ws, vec![entries[3].hash()], &alex, 6, Body::Remove { user: person(1).id(), cuts: vec![] });
        forged.bytes[3] ^= 1;
        entries.push(forged);
        let s = replay(&ws, &entries).unwrap();
        assert!(!s.invites.contains_key(&key.public()));
        assert_eq!(s.refused.len(), 2, "{:?}", s.refused);
    }

    #[test]
    fn an_admit_without_the_invite_secret_is_refused() {
        let (ws, owner, _, mut entries) = base();
        let invite_key = SignSecret::from_seed([70; 32]);
        entries.push(invite(&ws, vec![entries[3].hash()], &owner, 5, &invite_key, 1));
        let guess = SignSecret::from_seed([71; 32]);
        let mut j = join(&ws, &guess, &person(4), 4);
        j.invite = invite_key.public();
        entries.push(admit(&ws, vec![entries[4].hash()], &owner, 6, 1, j));
        let s = replay(&ws, &entries).unwrap();
        assert!(s.member(&person(4).id()).is_none());
    }

    /// Whoever carries a join request holds the link too, so it can make a fresh invite proof; it
    /// still cannot swap in its own encryption key, because the joiner signed the whole statement.
    #[test]
    fn a_joiners_encryption_key_cannot_be_swapped_in_transit() {
        let (ws, _, _, _) = base();
        let invite_key = SignSecret::from_seed([50; 32]);
        let mut j = join(&ws, &invite_key, &person(4), 4);
        j.user.kem = person(9).kem_pub.clone();
        j.proof = invite_key.sign(Domain::InviteProof, &Join::statement(&ws, &j.invite, &j.user, &j.device));
        assert!(j.check(&ws).is_err());
    }

    #[test]
    fn a_removal_wins_over_a_concurrent_admit_of_the_same_person() {
        let (ws, owner, alex, mut entries) = base();
        let tip = entries[3].hash();
        // The removal replays first, so without the rule the re-admit would bring Alex back.
        let remove = entry(&ws, vec![tip], &owner, 5, Body::Remove { user: alex.id(), cuts: vec![] });
        let key = SignSecret::from_seed([80; 32]);
        let inv = invite(&ws, vec![tip], &owner, 6, &key, 1);
        let readmit = admit(&ws, vec![inv.hash()], &owner, 7, 1, join(&ws, &key, &alex, 9));
        entries.extend([remove.clone(), inv, readmit]);
        let s = replay(&ws, &entries).unwrap();
        assert!(s.member(&alex.id()).is_none(), "{:?}", s.refused);
        assert!(s.refused.iter().any(|(_, why)| why.contains("removal wins")), "{:?}", s.refused);

        // An admit that follows the removal is a deliberate re-invite, and stands.
        let key2 = SignSecret::from_seed([81; 32]);
        let inv2 = invite(&ws, vec![remove.hash()], &owner, 8, &key2, 1);
        entries.push(inv2.clone());
        entries.push(admit(&ws, vec![inv2.hash()], &owner, 9, 1, join(&ws, &key2, &alex, 10)));
        assert!(replay(&ws, &entries).unwrap().member(&alex.id()).is_some());
    }

    /// A removal that does not take effect (here by a member, who may not remove) cannot block an
    /// admit, whichever replays first.
    #[test]
    fn a_removal_that_does_not_count_cannot_block_an_admit() {
        let (ws, owner, alex, mut entries) = base();
        let tip = entries[3].hash();
        let key = SignSecret::from_seed([90; 32]);
        let inv = invite(&ws, vec![tip], &owner, 5, &key, 1);
        let bob = person(6);
        let adm = admit(&ws, vec![inv.hash()], &owner, 7, 1, join(&ws, &key, &bob, 6));
        let spite = entry(&ws, vec![tip], &alex, 6, Body::Remove { user: bob.id(), cuts: vec![] });
        entries.extend([inv, spite, adm]);
        let s = replay(&ws, &entries).unwrap();
        assert!(s.member(&bob.id()).is_some(), "{:?}", s.refused);
    }

    #[test]
    fn an_entry_waits_until_its_parents_arrive() {
        let (ws, _, alex, entries) = base();
        let without_invite: Vec<SignedEntry> =
            entries.iter().enumerate().filter(|(i, _)| *i != 2).map(|(_, e)| e.clone()).collect();
        let s = replay(&ws, &without_invite).unwrap();
        assert!(s.member(&alex.id()).is_none());
        assert_eq!(s.waiting, vec![entries[3].hash()]);
    }

    #[test]
    fn the_state_at_earlier_heads_leaves_out_later_entries() {
        let (ws, _, alex, entries) = base();
        let opened: BTreeMap<Hash32, Entry> = entries.iter().map(|e| (e.hash(), e.open().unwrap())).collect();
        let before = replay_at(&ws, &opened, &[entries[2].hash()]).unwrap().unwrap();
        assert!(before.member(&alex.id()).is_none());
        assert!(replay_at(&ws, &opened, &[Hash32([7; 32])]).unwrap().is_none());
    }

    /// Entries from later versions. At this format: a field appended to an invite's body and one to
    /// the entry itself, and a kind this version lacks; the first is read for what it knows, the
    /// second kept without effect, and an admit that follows both still counts. Above this format:
    /// the device must be updated before it acts, until its author is removed.
    #[test]
    fn a_device_keeps_entries_from_later_versions_and_stops_for_one_it_must_understand() {
        let (ws, owner, alex, mut entries) = base();
        let later = |by: &UserKeys, format, parents: Vec<Hash32>, at_ms, body: Vec<u8>| {
            let wire = Wire { format, workspace: Some(ws), parents, author: by.id(), at_ms, body };
            let mut bytes = postcard::to_stdvec(&wire).unwrap();
            bytes.extend([1, 2, 3]);
            SignedEntry { sig: by.sign.sign(Domain::LogEntry, &bytes), bytes }
        };
        let key = SignSecret::from_seed([95; 32]);
        let admitter = DeviceKeys::from_root([1; 32]).id();
        let invite_body =
            Body::Invite { key: key.public(), role: Role::Member, expires_ms: 1000, admitter, license: None };
        let mut body = postcard::to_stdvec(&invite_body).unwrap();
        body.extend([7, 7]);
        let extended = later(&owner, FORMAT, vec![entries[3].hash()], 5, body);
        let new_kind = later(&owner, FORMAT, vec![extended.hash()], 6, vec![99, 1, 2]);
        let after = admit(&ws, vec![new_kind.hash()], &owner, 7, 1, join(&ws, &key, &person(7), 7));
        entries.extend([extended, new_kind.clone(), after.clone()]);
        let s = replay(&ws, &entries).unwrap();
        assert!(s.invites.contains_key(&key.public()), "the fields it knows are read");
        assert_eq!(s.unknown, vec![new_kind.hash()]);
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        assert!(s.member(&person(7).id()).is_some(), "an entry after one it cannot read still counts");
        assert!(s.up_to_date());

        let must = later(&alex, FORMAT + 1, vec![after.hash()], 8, postcard::to_stdvec(&invite_body).unwrap());
        entries.push(must.clone());
        let s = replay(&ws, &entries).unwrap();
        assert_eq!(s.too_new, vec![must.hash()]);
        assert!(!s.up_to_date(), "even a body it could read, under a format it does not know");

        let stranger = later(&person(9), FORMAT + 1, vec![after.hash()], 8, vec![]);
        assert!(replay(&ws, &[entries.clone(), vec![stranger.clone()]].concat()).unwrap().too_new == vec![must.hash()]);

        let removal = entry(&ws, vec![must.hash()], &owner, 9, Body::Remove { user: alex.id(), cuts: vec![] });
        entries.push(removal);
        assert!(replay(&ws, &entries).unwrap().up_to_date(), "removing its author lifts it");
    }
}
