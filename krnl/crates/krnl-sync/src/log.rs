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

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};

use crate::crypto::{Domain, Hash32, KemPub, Sig, SignPub, SignSecret};
use crate::keys::{DeviceId, UserId, UserKeys};
use crate::scope::Scope;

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
    Genesis { name: String, owner: UserCard },
    EnrolDevice { card: DeviceCard },
    Invite { key: SignPub, role: Role, expires_ms: u64 },
    Admit { join: Box<Join> },
    Remove { user: UserId, cuts: Vec<Cut> },
}

/// What a joiner sends: who they are, their first device, and proof they hold the invite's secret.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct Join {
    pub workspace: WorkspaceId,
    pub invite: SignPub,
    pub user: UserCard,
    pub device: DeviceCard,
    /// The invite key's signature over the workspace, the user card and the device card.
    pub proof: Sig,
    /// The joiner's user signature over the workspace and the device card.
    pub device_sig: Sig,
}

impl Join {
    pub fn proof_bytes(workspace: &WorkspaceId, user: &UserCard, device: &DeviceCard) -> Vec<u8> {
        postcard::to_stdvec(&(workspace, user, device)).expect("serialises")
    }

    pub fn device_bytes(workspace: &WorkspaceId, device: &DeviceCard) -> Vec<u8> {
        postcard::to_stdvec(&(workspace, device)).expect("serialises")
    }

    fn check(&self, workspace: &WorkspaceId) -> Result<()> {
        if &self.workspace != workspace {
            return Err(anyhow!("a join for another workspace"));
        }
        self.invite.verify(
            Domain::InviteProof,
            &Join::proof_bytes(workspace, &self.user, &self.device),
            &self.proof,
        )?;
        self.user.user.0.verify(Domain::DeviceCard, &Join::device_bytes(workspace, &self.device), &self.device_sig)?;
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

/// An entry as signed and sent: the exact bytes, so nothing is re-encoded before checking.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct SignedEntry {
    pub bytes: Vec<u8>,
    pub sig: Sig,
}

impl SignedEntry {
    pub fn sign(entry: &Entry, author: &SignSecret) -> SignedEntry {
        let bytes = postcard::to_stdvec(entry).expect("serialises");
        SignedEntry { sig: author.sign(Domain::LogEntry, &bytes), bytes }
    }

    pub fn hash(&self) -> Hash32 {
        Hash32::of(&self.bytes)
    }

    /// The entry, if its author signed it.
    pub fn open(&self) -> Result<Entry> {
        let entry: Entry = postcard::from_bytes(&self.bytes)?;
        entry.author.0.verify(Domain::LogEntry, &self.bytes, &self.sig)?;
        Ok(entry)
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn genesis(name: &str, owner: &UserKeys, owner_name: &str) -> SignedEntry {
    let body = Body::Genesis {
        name: name.into(),
        owner: UserCard { user: owner.id(), kem: owner.kem_pub.clone(), name: owner_name.into() },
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
    pub role: Role,
    pub expires_ms: u64,
    pub used_by: Option<UserId>,
}

/// The replayed log.
#[derive(Clone, Debug)]
pub struct State {
    pub workspace: WorkspaceId,
    pub name: String,
    pub members: BTreeMap<UserId, Member>,
    pub devices: BTreeMap<DeviceId, DeviceCard>,
    pub invites: BTreeMap<SignPub, InviteState>,
    pub cuts: BTreeMap<(DeviceId, Scope), Cut>,
    /// Entries no other entry names as a parent: what a new entry follows.
    pub heads: Vec<Hash32>,
    /// Entries kept but without effect, and why.
    pub refused: Vec<(Hash32, String)>,
    /// Entries whose parents this device does not have yet.
    pub waiting: Vec<Hash32>,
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
    let genesis =
        opened.get(&workspace.0).ok_or_else(|| anyhow!("this device does not have the workspace's first entry"))?;
    let Body::Genesis { name, owner } = &genesis.body else {
        return Err(anyhow!("the pinned entry is not a first entry"));
    };
    if genesis.workspace.is_some() || !genesis.parents.is_empty() || genesis.author != owner.user {
        return Err(anyhow!("the first entry is malformed"));
    }
    let mut state = State {
        workspace: *workspace,
        name: name.clone(),
        members: BTreeMap::new(),
        devices: BTreeMap::new(),
        invites: BTreeMap::new(),
        cuts: BTreeMap::new(),
        heads: vec![],
        refused,
        waiting: vec![],
    };

    let order = replay_order(workspace, &opened, &mut state);
    let ancestors = ancestors(&order, &opened);
    let removals: Vec<(Hash32, UserId)> = order
        .iter()
        .filter_map(|h| match &opened[h].body {
            Body::Remove { user, .. } => Some((*h, *user)),
            _ => None,
        })
        .collect();

    for hash in &order {
        let entry = &opened[hash];
        if let Err(why) = apply(&mut state, hash, entry, &ancestors, &removals) {
            state.refused.push((*hash, why.to_string()));
        }
    }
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
    removals: &[(Hash32, UserId)],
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
        Body::Invite { key, role, expires_ms } => {
            if !author_role.is_some_and(Role::can_admin) {
                return Err(anyhow!("an invite from someone who is not an owner or admin"));
            }
            if *role == Role::Owner {
                return Err(anyhow!("an invite cannot make an owner"));
            }
            if state.invites.contains_key(key) {
                return Err(anyhow!("an invite key used twice"));
            }
            state.invites.insert(*key, InviteState { role: *role, expires_ms: *expires_ms, used_by: None });
        }
        Body::Admit { join } => {
            if author_role.is_none() {
                return Err(anyhow!("an admit from someone not in the workspace"));
            }
            join.check(&state.workspace)?;
            let invite = state.invites.get(&join.invite).ok_or_else(|| anyhow!("an admit for an unknown invite"))?;
            if invite.used_by.is_some() {
                return Err(anyhow!("an invite used a second time"));
            }
            if entry.at_ms > invite.expires_ms {
                return Err(anyhow!("an admit after its invite expired"));
            }
            if state.member(&join.user.user).is_some() {
                return Err(anyhow!("an admit for someone already in"));
            }
            let mine = &ancestors[hash];
            let concurrent_removal = removals.iter().any(|(r, u)| {
                u == &join.user.user && !mine.contains(r) && !ancestors.get(r).is_some_and(|a| a.contains(hash))
            });
            if concurrent_removal {
                return Err(anyhow!("an admit concurrent with the same person's removal: removal wins"));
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
            for cut in cuts {
                state.cuts.insert((cut.device, cut.scope), cut.clone());
            }
        }
    }
    Ok(())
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
        let user = UserCard { user: who.id(), kem: who.kem_pub.clone(), name: "joiner".into() };
        let device = device_card(who, device);
        Join {
            workspace: *ws,
            invite: invite.public(),
            proof: invite.sign(Domain::InviteProof, &Join::proof_bytes(ws, &user, &device)),
            device_sig: who.sign.sign(Domain::DeviceCard, &Join::device_bytes(ws, &device)),
            user,
            device,
        }
    }

    /// An owner, an invite, an admit: the log every test below starts from.
    fn base() -> (WorkspaceId, UserKeys, UserKeys, Vec<SignedEntry>) {
        let owner = person(1);
        let g = genesis("KRNL", &owner, "Rohit");
        let ws = WorkspaceId(g.hash());
        let enrol = entry(&ws, vec![g.hash()], &owner, 2, Body::EnrolDevice { card: device_card(&owner, 1) });
        let invite_key = SignSecret::from_seed([50; 32]);
        let invite = entry(
            &ws,
            vec![enrol.hash()],
            &owner,
            3,
            Body::Invite { key: invite_key.public(), role: Role::Member, expires_ms: 1000 },
        );
        let alex = person(2);
        let admit = entry(
            &ws,
            vec![invite.hash()],
            &owner,
            4,
            Body::Admit { join: Box::new(join(&ws, &invite_key, &alex, 2)) },
        );
        (ws, owner, alex, vec![g, enrol, invite, admit])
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
        let again = entry(
            &ws,
            vec![entries[3].hash()],
            &owner,
            5,
            Body::Admit { join: Box::new(join(&ws, &invite_key, &eve, 3)) },
        );
        entries.push(again);
        let s = replay(&ws, &entries).unwrap();
        assert!(s.member(&eve.id()).is_none());
        assert!(s.refused.iter().any(|(_, why)| why.contains("second time")), "{:?}", s.refused);
    }

    #[test]
    fn a_member_cannot_invite_and_a_forged_entry_is_ignored() {
        let (ws, _, alex, mut entries) = base();
        let key = SignSecret::from_seed([60; 32]);
        entries.push(entry(
            &ws,
            vec![entries[3].hash()],
            &alex,
            5,
            Body::Invite { key: key.public(), role: Role::Admin, expires_ms: 9 },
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
        entries.push(entry(
            &ws,
            vec![entries[3].hash()],
            &owner,
            5,
            Body::Invite { key: invite_key.public(), role: Role::Member, expires_ms: 99 },
        ));
        let guess = SignSecret::from_seed([71; 32]);
        let mut j = join(&ws, &guess, &person(4), 4);
        j.invite = invite_key.public();
        entries.push(entry(&ws, vec![entries[4].hash()], &owner, 6, Body::Admit { join: Box::new(j) }));
        let s = replay(&ws, &entries).unwrap();
        assert!(s.member(&person(4).id()).is_none());
    }

    #[test]
    fn a_removal_wins_over_a_concurrent_admit_of_the_same_person() {
        let (ws, owner, alex, mut entries) = base();
        let tip = entries[3].hash();
        // The removal replays first, so without the rule the re-admit would bring Alex back.
        let remove = entry(&ws, vec![tip], &owner, 5, Body::Remove { user: alex.id(), cuts: vec![] });
        let key = SignSecret::from_seed([80; 32]);
        let invite =
            entry(&ws, vec![tip], &owner, 6, Body::Invite { key: key.public(), role: Role::Member, expires_ms: 99 });
        let readmit =
            entry(&ws, vec![invite.hash()], &owner, 7, Body::Admit { join: Box::new(join(&ws, &key, &alex, 9)) });
        entries.extend([remove, invite, readmit]);
        let s = replay(&ws, &entries).unwrap();
        assert!(s.member(&alex.id()).is_none(), "{:?}", s.refused);
        assert!(s.refused.iter().any(|(_, why)| why.contains("removal wins")), "{:?}", s.refused);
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
}
