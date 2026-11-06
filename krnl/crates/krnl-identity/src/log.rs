//! The signed membership log: who is in a workspace, with which role, on which devices.
//!
//! Every entry is signed by one of its author's devices and names the entries it follows (its
//! parents), so the log is a graph that devices extend while apart. Only two kinds of entry are
//! signed with a person's user key instead, since no device keeps it: the first entry, and a device
//! enrolled by the 24 words (recovery). The state is the replay of every entry a device holds,
//! worked out the same way on every device, so two devices holding the same entries hold the same
//! members whatever order the entries arrived in.
//!
//! Replay, in three steps:
//!
//! 1. **One order.** An entry after its parents; among entries ready at once, the earlier author
//!    time, then the lower hash. Each entry is checked against the state the entries before it
//!    built, and must follow the entries that let its author and its device in: no one acts on a
//!    membership they had not seen.
//! 2. **Taking rights away wins over what was done meanwhile.** A removal voids the person's
//!    entries that are concurrent with it (neither follows the other), and removing one device
//!    voids that device's. So a removed admin cannot date an admit before their removal to slip
//!    someone in, and an admit concurrent with its admitter's removal is void. A change to a lower
//!    role voids only the person's concurrent owner and admin acts. When two such entries void each
//!    other (two admins removing each other at once), the one by the longer-held role stands: an
//!    owner over an admin, and of two admins, the one made admin first. Times written in entries
//!    never decide it, since anyone can write any time. Entries that may take rights away are
//!    settled in that order, each checked against the log without what the ones before it voided
//!    and without the lower ones its author had not seen, so a lower one never gets in first. In a
//!    tangle this cannot settle (one standing entry undoing what let a higher one act), the entry
//!    left without effect is void too, and the app shows it, so an admin can make it again.
//! 3. **The state** is the replay of every entry not voided.
//!
//! An entry that is not allowed at its place (an invite by someone who is not an admin, a second use
//! of an invite, an admit concurrent with the same person's removal) is kept but has no effect, on
//! every device alike.
//!
//! The roles follow the hosted app (hub/convex/members.ts): owners make and unmake owners and remove
//! them; owners and admins invite, change roles (their own too) and remove people; anyone may
//! leave; there is always at least one owner. A person removes their own devices; an owner or admin
//! removes anyone's. An invite can be used only on the device that made it, so single use rests on
//! one device's own database.
//!
//! Every device card carries the device's own signature, so no one can claim another person's
//! device, or bind a device id to a key that is not its own.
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
//!   act on the log as it understands it (`State::up_to_date`): until it is updated it admits,
//!   invites and makes keys for no one, and seals and moves no changes. It still keeps and passes on
//!   log entries, and everything it holds stays readable on it. Such an entry stops devices only
//!   while its author is a current member, so a member cannot stop everyone for good: removing them
//!   lifts it.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};

use crate::crypto::{Domain, Hash32, KemPub, Sig, SignPub, SignSecret};
use crate::device::{DeviceId, DeviceKeys};
use crate::license::License;
use crate::user::{UserId, UserKeys};

/// The format this version writes.
pub const FORMAT: u16 = 1;

/// A workspace is named by the hash of its first entry, which every member pins.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub struct WorkspaceId(pub Hash32);

/// Roles, highest first, as the hosted app has them. The order is the rank: a lower value
/// outranks a higher one. What a member or guest may reach inside the workspace is for grants, not
/// for the log.
// TS: hub/convex/schema.ts:35
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Debug)]
pub enum Role {
    Owner,
    Admin,
    Member,
    Guest,
}

impl Role {
    /// Invites, admits, changes roles and removes people.
    pub fn can_admin(self) -> bool {
        matches!(self, Role::Owner | Role::Admin)
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct UserCard {
    pub user: UserId,
    pub name: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct DeviceCard {
    pub device: DeviceId,
    pub user: UserId,
    /// What secrets for this device are sealed to.
    pub kem: KemPub,
    /// The iroh endpoint id other devices dial.
    pub endpoint: [u8; 32],
    /// The device number in this device's hybrid logical clock stamps, so no one can write a change
    /// in another device's name.
    pub clock: u64,
    pub name: String,
}

impl DeviceCard {
    /// The card for a device's own keys, for the person `user`. Its endpoint is the iroh endpoint id
    /// the device's endpoint seed makes (an Ed25519 public key), and its clock number comes from its
    /// device id, so no two devices share one in practice and nothing extra is stored.
    pub fn new(keys: &DeviceKeys, user: UserId, name: &str) -> DeviceCard {
        let device = keys.id();
        DeviceCard {
            device,
            user,
            kem: keys.kem_pub().clone(),
            endpoint: SignSecret::from_seed(&keys.endpoint_seed()).public().0,
            clock: u64::from_le_bytes(device.0 .0[..8].try_into().expect("8 bytes")),
            name: name.into(),
        }
    }
}

/// A device card with the device's own signature: only the device can say whose it is.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct SignedCard {
    pub card: DeviceCard,
    pub sig: Sig,
}

impl SignedCard {
    pub fn new(keys: &DeviceKeys, user: UserId, name: &str) -> SignedCard {
        let card = DeviceCard::new(keys, user, name);
        SignedCard { sig: keys.sign(Domain::DeviceCard, &postcard::to_stdvec(&card).expect("serialises")), card }
    }

    pub fn check(&self) -> Result<()> {
        let bytes = postcard::to_stdvec(&self.card).expect("serialises");
        self.card
            .device
            .0
            .verify(Domain::DeviceCard, &bytes, &self.sig)
            .map_err(|_| anyhow!("a device card its device did not sign"))
    }
}

/// Where a removed device's work ends in one stream of its changes (for sync, which names its
/// streams): the last number and hash the remover held.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct Cut {
    pub device: DeviceId,
    pub stream: Vec<u8>,
    pub seq: u64,
    pub head: Hash32,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub enum Body {
    /// Signed by the owner's user key. `license`, if any, is a KRNL license (see `license`);
    /// nothing checks it yet.
    Genesis {
        name: String,
        owner: UserCard,
        device: SignedCard,
        license: Option<License>,
    },
    /// Signed by another live device of the same person (pairing), or by the person's user key
    /// (recovery by the words).
    EnrolDevice {
        device: SignedCard,
    },
    /// The device that signs an invite is the one device that may admit with it.
    Invite {
        key: SignPub,
        role: Role,
        expires_ms: u64,
        license: Option<License>,
    },
    /// Signed by the invite's device.
    Admit {
        join: Box<Join>,
    },
    SetRole {
        user: UserId,
        role: Role,
    },
    /// A removal of a person and all their devices; by the person themselves, leaving.
    Remove {
        user: UserId,
        cuts: Vec<Cut>,
    },
    /// A removal of one device, by its person or an owner or admin.
    RemoveDevice {
        device: DeviceId,
        cuts: Vec<Cut>,
    },
    /// An entry this version cannot read in full. Never written: it is what reading one becomes, so
    /// the entry still counts in the graph but changes nothing. `must_update` when its format is
    /// above `FORMAT`.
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
    pub device: SignedCard,
    /// The invite key's signature over the join statement: proof the joiner holds the link.
    pub proof: Sig,
    /// The joiner's own user key's signature over the same statement, so no one who carries the
    /// request can swap the person's name or device.
    pub user_sig: Sig,
}

impl Join {
    /// A join, made where the person has just been shown or typed their words.
    pub fn new(workspace: WorkspaceId, invite: &SignSecret, person: &UserKeys, name: &str, device: SignedCard) -> Join {
        let user = UserCard { user: person.id(), name: name.into() };
        let statement = Join::statement(&workspace, &invite.public(), &user, &device);
        Join {
            workspace,
            invite: invite.public(),
            proof: invite.sign(Domain::InviteProof, &statement),
            user_sig: person.sign(Domain::JoinStatement, &statement),
            user,
            device,
        }
    }

    fn statement(workspace: &WorkspaceId, invite: &SignPub, user: &UserCard, device: &SignedCard) -> Vec<u8> {
        postcard::to_stdvec(&(workspace, invite, user, device)).expect("serialises")
    }

    /// Whether the join is for `workspace`, its signatures hold, and its device is the joiner's.
    pub fn check(&self, workspace: &WorkspaceId) -> Result<()> {
        if &self.workspace != workspace {
            return Err(anyhow!("a join for another workspace"));
        }
        let statement = Join::statement(workspace, &self.invite, &self.user, &self.device);
        self.invite.verify(Domain::InviteProof, &statement, &self.proof)?;
        self.user.user.0.verify(Domain::JoinStatement, &statement, &self.user_sig)?;
        self.device.check()?;
        if self.device.card.user != self.user.user {
            return Err(anyhow!("the device belongs to someone else"));
        }
        Ok(())
    }
}

/// Who signed an entry.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Debug)]
pub enum Signer {
    Device(DeviceId),
    /// A person's user key, made from their words: only for a first entry and for recovery.
    Person(UserId),
}

impl Signer {
    fn key(&self) -> &SignPub {
        match self {
            Signer::Device(d) => &d.0,
            Signer::Person(u) => &u.0,
        }
    }
}

/// A key that signs log entries: a device's, or a person's user key.
pub trait Signs {
    fn signer(&self) -> Signer;
    fn sign_entry(&self, bytes: &[u8]) -> Sig;
}

impl Signs for DeviceKeys {
    fn signer(&self) -> Signer {
        Signer::Device(self.id())
    }

    fn sign_entry(&self, bytes: &[u8]) -> Sig {
        self.sign(Domain::LogEntry, bytes)
    }
}

impl Signs for UserKeys {
    fn signer(&self) -> Signer {
        Signer::Person(self.id())
    }

    fn sign_entry(&self, bytes: &[u8]) -> Sig {
        self.sign(Domain::LogEntry, bytes)
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Entry {
    /// None only in the first entry, whose hash names the workspace.
    pub workspace: Option<WorkspaceId>,
    pub parents: Vec<Hash32>,
    pub signer: Signer,
    /// The author's wall clock, used only to order concurrent entries the same way everywhere.
    pub at_ms: u64,
    pub body: Body,
}

/// An entry as written. Its fields up to `body` stay the same in every format, so any version can
/// read who signed an entry and where it sits in the graph.
#[derive(Serialize, Deserialize)]
struct Wire {
    format: u16,
    workspace: Option<WorkspaceId>,
    parents: Vec<Hash32>,
    signer: Signer,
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
    /// Signs an entry of `workspace`, after `parents`, with `key`.
    pub fn sign(
        workspace: Option<WorkspaceId>,
        parents: Vec<Hash32>,
        at_ms: u64,
        body: &Body,
        key: &impl Signs,
    ) -> SignedEntry {
        let wire = Wire {
            format: FORMAT,
            workspace,
            parents,
            signer: key.signer(),
            at_ms,
            body: postcard::to_stdvec(body).expect("serialises"),
        };
        let bytes = postcard::to_stdvec(&wire).expect("serialises");
        SignedEntry { sig: key.sign_entry(&bytes), bytes }
    }

    pub fn hash(&self) -> Hash32 {
        Hash32::of(&self.bytes)
    }

    /// The entry, if its signer signed it. An entry of a later format, or of a kind this version
    /// does not know, reads as `Body::Unknown`; fields appended after the ones it knows are skipped.
    pub fn open(&self) -> Result<Entry> {
        let wire: Wire = postcard::from_bytes(&self.bytes)?;
        wire.signer.key().verify(Domain::LogEntry, &self.bytes, &self.sig)?;
        let body = if wire.format > FORMAT {
            Body::Unknown { must_update: true }
        } else {
            postcard::from_bytes(&wire.body).unwrap_or(Body::Unknown { must_update: false })
        };
        Ok(Entry { workspace: wire.workspace, parents: wire.parents, signer: wire.signer, at_ms: wire.at_ms, body })
    }
}

/// A new workspace's first entry: the owner, signing with the user key their words make, and their
/// first device.
pub fn genesis(
    name: &str,
    owner: &UserKeys,
    owner_name: &str,
    device: SignedCard,
    at_ms: u64,
    license: Option<License>,
) -> SignedEntry {
    let card = UserCard { user: owner.id(), name: owner_name.into() };
    let body = Body::Genesis { name: name.into(), owner: card, device, license };
    SignedEntry::sign(None, vec![], at_ms, &body, owner)
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Member {
    pub card: UserCard,
    pub role: Role,
    pub removed: bool,
    /// The entry that let them in last (the first entry, or an admit). Everything they write must
    /// follow it.
    pub admitted_by: Hash32,
    /// Where in the replay they got their current role: the earlier, the longer-held.
    pub role_since: usize,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Device {
    pub card: DeviceCard,
    /// The entry that enrolled it. Everything it signs must follow it.
    pub enrolled_by: Hash32,
    /// Removed on its own, or with its person. A removed device never comes back: its person
    /// enrols a new one.
    pub removed: bool,
    /// Enrolled by the person's words (a recovery), not by one of their devices. The app tells the
    /// person's other devices, since whoever holds leaked words can enrol a device.
    pub by_words: bool,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct InviteState {
    pub by: UserId,
    /// The device that made it, the only one that may admit with it.
    pub device: DeviceId,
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
    pub devices: BTreeMap<DeviceId, Device>,
    pub invites: BTreeMap<SignPub, InviteState>,
    pub cuts: BTreeMap<(DeviceId, Vec<u8>), Cut>,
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
    /// Of those, the ones whose format says this device must be updated before it acts on the log,
    /// from authors who are still members.
    pub too_new: Vec<Hash32>,
}

impl State {
    /// A current member.
    pub fn member(&self, user: &UserId) -> Option<&Member> {
        self.members.get(user).filter(|m| !m.removed)
    }

    /// A device not removed, of a current member.
    pub fn live_device(&self, device: &DeviceId) -> Option<(&Device, &Member)> {
        let d = self.devices.get(device).filter(|d| !d.removed)?;
        Some((d, self.member(&d.card.user)?))
    }

    /// The devices a new scope key is sealed to: every device not removed, of a current member,
    /// under the sealing key its own card names. A removed device is never among them.
    pub fn sealing_to(&self) -> impl Iterator<Item = (&DeviceId, &KemPub)> {
        self.devices.iter().filter(|(id, _)| self.live_device(id).is_some()).map(|(id, d)| (id, &d.card.kem))
    }

    pub fn device_by_endpoint(&self, endpoint: &[u8; 32]) -> Option<&Device> {
        self.devices.values().find(|d| &d.card.endpoint == endpoint)
    }

    pub fn owners(&self) -> impl Iterator<Item = &Member> {
        self.members.values().filter(|m| !m.removed && m.role == Role::Owner)
    }

    /// Whether this version understands enough of the log to act on it.
    pub fn up_to_date(&self) -> bool {
        self.too_new.is_empty()
    }

    /// The person an entry's signer acts for, if the signer may act now.
    fn author(&self, signer: &Signer) -> Option<UserId> {
        match signer {
            Signer::Device(d) => self.live_device(d).map(|(d, _)| d.card.user),
            Signer::Person(u) => self.member(u).map(|_| *u),
        }
    }
}

/// Replay `entries` for the workspace `workspace`. Entries with a bad signature, for another
/// workspace, or with parents not held yet are left out.
pub fn replay(workspace: &WorkspaceId, entries: &[SignedEntry]) -> Result<State> {
    let mut opened: BTreeMap<Hash32, Entry> = BTreeMap::new();
    let mut refused = Vec::new();
    for e in entries {
        match e.open() {
            Ok(entry) => {
                opened.insert(e.hash(), entry);
            }
            Err(err) => refused.push((e.hash(), format!("not signed by its signer: {err}"))),
        }
    }
    let mut state = replay_opened(workspace, &opened)?;
    state.refused.splice(0..0, refused);
    Ok(state)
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

/// Replay entries whose signatures have already been checked (a device checks each once, as it
/// arrives). See the module notes for the three steps.
pub fn replay_opened(workspace: &WorkspaceId, opened: &BTreeMap<Hash32, Entry>) -> Result<State> {
    let genesis =
        opened.get(&workspace.0).ok_or_else(|| anyhow!("this device does not have the workspace's first entry"))?;
    let Body::Genesis { owner, device, .. } = &genesis.body else {
        return Err(anyhow!("the pinned entry is not a first entry"));
    };
    if genesis.workspace.is_some()
        || !genesis.parents.is_empty()
        || genesis.signer != Signer::Person(owner.user)
        || device.card.user != owner.user
        || device.check().is_err()
    {
        return Err(anyhow!("the first entry is malformed"));
    }
    let graph = Graph::new(workspace, opened);

    // Step 2: settle the entries that may take rights away, highest standing first. Each is checked
    // against the log without the voided entries and without the ones not settled yet that its
    // author had not seen, so a lower one cannot get in first. If one that stood has no effect in
    // the end, or one that did not stand takes effect, the settling runs again with that one
    // dropped (voided) or made to stand. Each entry moves at most twice, so this ends.
    let mut candidates: Vec<(Standing, Hash32)> = graph
        .order
        .iter()
        .enumerate()
        .filter(|(_, h)| graph.target(h).is_some())
        .map(|(i, h)| (graph.standing(h, i), *h))
        .collect();
    candidates.sort();
    let rank: BTreeMap<Hash32, (Role, usize)> = candidates.iter().map(|(s, h)| (*h, (s.0, s.1))).collect();
    let mut how: BTreeMap<Hash32, Settle> = candidates.iter().map(|(_, h)| (*h, Settle::Check)).collect();
    loop {
        let mut voided: BTreeMap<Hash32, String> = how
            .iter()
            .filter(|(_, s)| **s == Settle::Drop)
            .map(|(h, _)| {
                (*h, "void: a removal or role change that cannot be settled with those made at the same time".into())
            })
            .collect();
        let mut stood: BTreeSet<Hash32> = BTreeSet::new();
        for (i, (standing, r)) in candidates.iter().enumerate() {
            if voided.contains_key(r) {
                continue;
            }
            let unseen: BTreeSet<Hash32> =
                candidates[i + 1..].iter().map(|(_, h)| *h).filter(|h| !graph.follows(r, h)).collect();
            let run = graph.run(|h| voided.contains_key(h) || unseen.contains(h));
            if !run.took.contains(r) && how[r] != Settle::Force {
                continue;
            }
            stood.insert(*r);
            let target = graph.target(r).expect("a candidate");
            for e in graph.concurrent_by(&target, r) {
                // Only a higher standing is spared. Two entries of equal standing are the same
                // person's, from two of their devices, and the order between them comes from the
                // times written in them, which a stolen device can choose. Of those, only two
                // devices removing each other are spared, so that both go.
                let spared = match rank.get(&e) {
                    Some(theirs) if *theirs < (standing.0, standing.1) => true,
                    Some(theirs) if *theirs == (standing.0, standing.1) => graph.mutual(r, &e),
                    _ => false,
                };
                if !spared && target.voids(&graph.opened[&e].body) {
                    let why = format!("void: concurrent with {} taking its author's rights away", r.short());
                    voided.entry(e).or_insert(why);
                }
            }
        }
        // Step 3.
        let last = graph.run(|h| voided.contains_key(h));
        let mut moved = false;
        for (_, r) in &candidates {
            let next = match (how[r], stood.contains(r), last.took.contains(r)) {
                (Settle::Drop, _, _) => continue,
                (_, true, false) => Settle::Drop,
                (Settle::Check, false, true) => Settle::Force,
                _ => continue,
            };
            how.insert(*r, next);
            moved = true;
        }
        if !moved {
            return Ok(last.into_state(&graph, voided));
        }
    }
}

/// How an entry's author stood where they wrote it, in the log as they had seen it: their role's
/// rank, then where they got it (earlier is longer-held), then the entry's place. Lowest first.
type Standing = (Role, usize, usize);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Settle {
    /// Stands if it takes effect at its turn.
    Check,
    /// Stands at its turn: it took effect in the end without standing.
    Force,
    /// Void: it stood but had no effect in the end.
    Drop,
}

/// Whose rights an entry may take away.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Target {
    /// A removal or leaving: everything the person did concurrently is void.
    Removed(UserId),
    /// A change of role: if it is to a lower one, what the person did concurrently as an owner or
    /// admin is void.
    Lowered(UserId),
    /// One device removed: everything it signed concurrently is void.
    Device(DeviceId),
}

impl Target {
    fn voids(&self, body: &Body) -> bool {
        match self {
            Target::Removed(_) | Target::Device(_) => true,
            Target::Lowered(user) => match body {
                Body::Invite { .. } | Body::Admit { .. } | Body::SetRole { .. } | Body::RemoveDevice { .. } => true,
                Body::Remove { user: removed, .. } => removed != user,
                _ => false,
            },
        }
    }
}

/// The entries in one order, with their ancestors and what can be checked once.
struct Graph<'a> {
    workspace: WorkspaceId,
    opened: &'a BTreeMap<Hash32, Entry>,
    order: Vec<Hash32>,
    ancestors: BTreeMap<Hash32, BTreeSet<Hash32>>,
    waiting: Vec<Hash32>,
    /// Signatures inside entries (device cards, joins), checked once per replay however many runs
    /// settling takes. They depend on nothing else in the log.
    sound: BTreeMap<Hash32, Result<(), String>>,
    /// Whose each device says it is, from every sound card for it, to find a person's entries. An
    /// honest device names one person; one whose cards name several counts as each of them, so
    /// none of its entries escapes a removal of any of them.
    owner_of: BTreeMap<DeviceId, BTreeSet<UserId>>,
}

impl<'a> Graph<'a> {
    /// Parents before children; among entries ready together, earlier author time, then lower hash.
    fn new(workspace: &WorkspaceId, opened: &'a BTreeMap<Hash32, Entry>) -> Graph<'a> {
        let ours: BTreeMap<&Hash32, &Entry> =
            opened.iter().filter(|(h, e)| *h == &workspace.0 || e.workspace.as_ref() == Some(workspace)).collect();
        let mut children: BTreeMap<Hash32, Vec<Hash32>> = BTreeMap::new();
        for (h, e) in &ours {
            for p in &e.parents {
                children.entry(*p).or_default().push(**h);
            }
        }
        let mut done: BTreeSet<Hash32> = BTreeSet::new();
        let mut order = Vec::new();
        let mut ready: BTreeSet<(u64, Hash32)> = BTreeSet::from([(ours[&workspace.0].at_ms, workspace.0)]);
        while let Some((_, h)) = ready.pop_first() {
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
        let waiting = ours.keys().filter(|h| !done.contains(**h)).map(|h| **h).collect();
        let mut ancestors: BTreeMap<Hash32, BTreeSet<Hash32>> = BTreeMap::new();
        for h in &order {
            let mut set = BTreeSet::new();
            for p in &opened[h].parents {
                set.insert(*p);
                set.extend(ancestors[p].iter().copied());
            }
            ancestors.insert(*h, set);
        }
        let mut sound = BTreeMap::new();
        let mut owner_of = BTreeMap::new();
        for h in &order {
            let card = match &opened[h].body {
                Body::Genesis { device, .. } | Body::EnrolDevice { device } => device.check().map(|_| device),
                Body::Admit { join } => join.check(workspace).map(|_| &join.device),
                _ => continue,
            };
            if let Ok(card) = &card {
                owner_of.entry(card.card.device).or_insert_with(BTreeSet::new).insert(card.card.user);
            }
            sound.insert(*h, card.map(|_| ()).map_err(|e| e.to_string()));
        }
        Graph { workspace: *workspace, opened, order, ancestors, waiting, sound, owner_of }
    }

    fn sound(&self, h: &Hash32) -> Result<()> {
        self.sound.get(h).cloned().unwrap_or(Ok(())).map_err(|e| anyhow!(e))
    }

    fn follows(&self, later: &Hash32, earlier: &Hash32) -> bool {
        self.ancestors[later].contains(earlier)
    }

    /// Whose rights entry `r` may take away, if it is a removal or a role change.
    fn target(&self, r: &Hash32) -> Option<Target> {
        match &self.opened[r].body {
            Body::Remove { user, .. } => Some(Target::Removed(*user)),
            Body::SetRole { user, .. } => Some(Target::Lowered(*user)),
            Body::RemoveDevice { device, .. } => Some(Target::Device(*device)),
            _ => None,
        }
    }

    /// Whether the person or device `target` names signed entry `e`.
    fn by(&self, target: &Target, e: &Hash32) -> bool {
        match (target, self.opened[e].signer) {
            (Target::Device(d), Signer::Device(s)) => *d == s,
            (Target::Device(_), Signer::Person(_)) => false,
            (Target::Removed(u) | Target::Lowered(u), Signer::Person(s)) => *u == s,
            (Target::Removed(u) | Target::Lowered(u), Signer::Device(s)) => {
                self.owner_of.get(&s).is_some_and(|users| users.contains(u))
            }
        }
    }

    /// Whether neither entry follows the other.
    fn concurrent(&self, a: &Hash32, b: &Hash32) -> bool {
        a != b && !self.follows(a, b) && !self.follows(b, a)
    }

    /// Entries by `target` that neither follow `r` nor are followed by it.
    fn concurrent_by(&self, target: &Target, r: &Hash32) -> Vec<Hash32> {
        self.order.iter().filter(|e| self.by(target, e) && self.concurrent(e, r)).copied().collect()
    }

    /// Whether `a` and `b` are two devices removing each other.
    fn mutual(&self, a: &Hash32, b: &Hash32) -> bool {
        let removal = |h: &Hash32| match &self.opened[h] {
            Entry { signer: Signer::Device(by), body: Body::RemoveDevice { device, .. }, .. } => Some((*by, *device)),
            _ => None,
        };
        matches!((removal(a), removal(b)), (Some((a_by, a_of)), Some((b_by, b_of))) if a_by == b_of && b_by == a_of)
    }

    /// The standing of `h`, at place `at`, from a plain replay of the entries before it.
    fn standing(&self, h: &Hash32, at: usize) -> Standing {
        let past = &self.ancestors[h];
        let run = self.run(|e| !past.contains(e));
        match run.state.author(&self.opened[h].signer).and_then(|u| run.state.member(&u)) {
            Some(m) => (m.role, m.role_since, at),
            None => (Role::Guest, usize::MAX, at),
        }
    }

    /// Replay in order, leaving out the entries `leave_out` names.
    fn run(&self, leave_out: impl Fn(&Hash32) -> bool) -> Run {
        let Body::Genesis { name, license, .. } = &self.opened[&self.workspace.0].body else {
            unreachable!("checked before")
        };
        let mut run = Run {
            state: State {
                workspace: self.workspace,
                name: name.clone(),
                license: license.clone(),
                members: BTreeMap::new(),
                devices: BTreeMap::new(),
                invites: BTreeMap::new(),
                cuts: BTreeMap::new(),
                removals: BTreeMap::new(),
                heads: vec![],
                refused: vec![],
                waiting: self.waiting.clone(),
                unknown: vec![],
                too_new: vec![],
            },
            took: BTreeSet::new(),
            kept: self.order.iter().filter(|h| !leave_out(h)).copied().collect(),
        };
        for (i, h) in self.order.iter().enumerate() {
            if leave_out(h) {
                continue;
            }
            if let Err(why) = run.apply(self, i, h) {
                run.state.refused.push((*h, why.to_string()));
            }
        }
        run
    }
}

struct Run {
    state: State,
    /// The removals, leavings and changes to a lower role that took effect.
    took: BTreeSet<Hash32>,
    /// The entries this run replays.
    kept: BTreeSet<Hash32>,
}

impl Run {
    fn apply(&mut self, graph: &Graph, at: usize, hash: &Hash32) -> Result<()> {
        let entry = &graph.opened[hash];
        let state = &mut self.state;
        if let Body::Genesis { owner, device, .. } = &entry.body {
            if hash != &state.workspace.0 {
                return Err(anyhow!("a second first entry"));
            }
            let member =
                Member { card: owner.clone(), role: Role::Owner, removed: false, admitted_by: *hash, role_since: at };
            state.members.insert(owner.user, member);
            return enrol(state, &device.card, *hash, false);
        }
        let user = state
            .author(&entry.signer)
            .ok_or_else(|| anyhow!("an entry by someone, or a device, not in the workspace"))?;
        let author = &state.members[&user];
        if !graph.follows(hash, &author.admitted_by) {
            return Err(anyhow!("an entry by someone who had not seen their own admission"));
        }
        if let Signer::Device(d) = &entry.signer {
            if !graph.follows(hash, &state.devices[d].enrolled_by) {
                return Err(anyhow!("an entry by a device that had not seen its own enrolment"));
            }
        }
        if matches!(entry.signer, Signer::Person(_)) && !matches!(entry.body, Body::EnrolDevice { .. }) {
            return Err(anyhow!("only a first entry and a recovery are signed with the words"));
        }
        let role = author.role;
        match &entry.body {
            Body::Genesis { .. } => unreachable!("handled above"),
            Body::EnrolDevice { device } => {
                graph.sound(hash)?;
                if device.card.user != user {
                    return Err(anyhow!("a device enrolled by someone other than its owner"));
                }
                enrol(state, &device.card, *hash, matches!(entry.signer, Signer::Person(_)))?;
            }
            Body::Invite { key, role: invited, expires_ms, license } => {
                if !role.can_admin() {
                    return Err(anyhow!("an invite from someone who is not an owner or admin"));
                }
                // TS: hub/convex/rooms.ts:68
                if *invited == Role::Owner {
                    return Err(anyhow!("an invite cannot make an owner"));
                }
                if state.invites.contains_key(key) {
                    return Err(anyhow!("an invite key used twice"));
                }
                let Signer::Device(device) = entry.signer else { unreachable!("checked above") };
                let invite = InviteState {
                    by: user,
                    device,
                    role: *invited,
                    expires_ms: *expires_ms,
                    used_by: None,
                    license: license.clone(),
                };
                state.invites.insert(*key, invite);
            }
            Body::Admit { join } => {
                graph.sound(hash)?;
                let invite =
                    state.invites.get(&join.invite).ok_or_else(|| anyhow!("an admit for an unknown invite"))?;
                if entry.signer != Signer::Device(invite.device) {
                    return Err(anyhow!("an admit not made on the invite's own device"));
                }
                if !role.can_admin() {
                    return Err(anyhow!("an admit by someone who is no longer an owner or admin"));
                }
                if invite.used_by.is_some() {
                    return Err(anyhow!("an invite used a second time"));
                }
                if entry.at_ms > invite.expires_ms {
                    return Err(anyhow!("an admit after its invite expired"));
                }
                match state.members.get(&join.user.user) {
                    Some(m) if !m.removed => return Err(anyhow!("an admit for someone already in")),
                    Some(_) => {
                        let every = state.removals.get(&join.user.user).into_iter().flatten();
                        if !every.clone().all(|r| graph.follows(hash, r)) {
                            return Err(anyhow!("an admit concurrent with the same person's removal: removal wins"));
                        }
                    }
                    None => {}
                }
                let invited = invite.role;
                enrol(state, &join.device.card, *hash, false)?;
                state.invites.get_mut(&join.invite).expect("checked above").used_by = Some(join.user.user);
                let member = Member {
                    card: join.user.clone(),
                    role: invited,
                    removed: false,
                    admitted_by: *hash,
                    role_since: at,
                };
                state.members.insert(join.user.user, member);
            }
            // TS: hub/convex/members.ts:261 (setRoleFor). A person may change their own role by the
            // same rules, as there.
            Body::SetRole { user: target, role: to } => {
                if !role.can_admin() {
                    return Err(anyhow!("a role change by someone who is not an owner or admin"));
                }
                let from = state.member(target).ok_or_else(|| anyhow!("a role change for someone not in"))?.role;
                if (*to == Role::Owner || from == Role::Owner) && role != Role::Owner {
                    return Err(anyhow!("only an owner makes or unmakes owners"));
                }
                if from == *to {
                    return Err(anyhow!("a role change to the role they have"));
                }
                if from == Role::Owner && state.owners().count() == 1 {
                    return Err(anyhow!("the last owner cannot stop being one"));
                }
                let member = state.members.get_mut(target).expect("checked above");
                member.role = *to;
                member.role_since = at;
                if to > &from {
                    self.took.insert(*hash);
                }
            }
            // TS: hub/convex/members.ts:285 (removeMemberFor), :296 (leave)
            Body::Remove { user: target, cuts } => {
                let leaving = target == &user;
                if !leaving && !role.can_admin() {
                    return Err(anyhow!("a removal by someone who is not an owner or admin"));
                }
                let removed = state.member(target).ok_or_else(|| anyhow!("a removal of someone not in"))?;
                if removed.role == Role::Owner {
                    if !leaving && role != Role::Owner {
                        return Err(anyhow!("only an owner removes an owner"));
                    }
                    if state.owners().count() == 1 {
                        return Err(anyhow!("the last owner cannot leave or be removed"));
                    }
                }
                check_cuts(state, cuts, |d| d.card.user == *target)?;
                state.members.get_mut(target).expect("checked above").removed = true;
                for d in state.devices.values_mut().filter(|d| d.card.user == *target) {
                    d.removed = true;
                }
                state.removals.entry(*target).or_default().push(*hash);
                keep_cuts(state, cuts);
                self.took.insert(*hash);
            }
            Body::RemoveDevice { device, cuts } => {
                let removed = state
                    .devices
                    .get(device)
                    .filter(|d| !d.removed)
                    .ok_or_else(|| anyhow!("a removal of a device not in"))?;
                let own = removed.card.user == user;
                if !own && !role.can_admin() {
                    return Err(anyhow!("a removal of someone else's device by someone who is not an owner or admin"));
                }
                check_cuts(state, cuts, |d| d.card.device == *device)?;
                state.devices.get_mut(device).expect("checked above").removed = true;
                // Two of a person's devices that remove each other at once are both removed: neither
                // can be told from a thief, and the person still has their words.
                let both = own && self.kept.iter().any(|e| graph.mutual(hash, e) && graph.concurrent(hash, e));
                if let (true, Signer::Device(signer)) = (both, entry.signer) {
                    state.devices.get_mut(&signer).expect("the signer is live").removed = true;
                }
                keep_cuts(state, cuts);
                self.took.insert(*hash);
            }
            Body::Unknown { must_update } => {
                state.unknown.push(*hash);
                if *must_update {
                    state.too_new.push(*hash);
                }
            }
        }
        Ok(())
    }

    fn into_state(mut self, graph: &Graph, voided: BTreeMap<Hash32, String>) -> State {
        let state = &mut self.state;
        state.refused.extend(voided);
        let still: Vec<Hash32> =
            state.too_new.iter().filter(|h| state.author(&graph.opened[*h].signer).is_some()).copied().collect();
        state.too_new = still;
        let named: BTreeSet<Hash32> =
            graph.order.iter().flat_map(|h| graph.opened[h].parents.iter().copied()).collect();
        state.heads = graph.order.iter().filter(|h| !named.contains(h)).copied().collect();
        self.state
    }
}

fn enrol(state: &mut State, card: &DeviceCard, by: Hash32, by_words: bool) -> Result<()> {
    if let Some(existing) = state.devices.get(&card.device) {
        return Err(if existing.removed {
            anyhow!("a device once removed cannot come back")
        } else {
            anyhow!("a device enrolled twice")
        });
    }
    if state.devices.values().any(|d| d.card.clock == card.clock || d.card.endpoint == card.endpoint) {
        return Err(anyhow!("a device whose clock number or endpoint another device has"));
    }
    state.devices.insert(card.device, Device { card: card.clone(), enrolled_by: by, removed: false, by_words });
    Ok(())
}

fn check_cuts(state: &State, cuts: &[Cut], belongs: impl Fn(&Device) -> bool) -> Result<()> {
    for cut in cuts {
        if !state.devices.get(&cut.device).is_some_and(&belongs) {
            return Err(anyhow!("a cut for a device the removal does not remove"));
        }
    }
    Ok(())
}

fn keep_cuts(state: &mut State, cuts: &[Cut]) {
    for cut in cuts {
        state.cuts.insert((cut.device, cut.stream.clone()), cut.clone());
    }
}

/// People and logs for tests here and in the modules built on the log.
#[cfg(test)]
pub(crate) mod testkit {
    use super::*;
    use crate::crypto::random32;
    use crate::device::DeviceRoot;

    /// A person with one device. The test keeps the user key, which an app would not.
    pub(crate) struct Person {
        pub keys: UserKeys,
        pub device: DeviceKeys,
        pub name: &'static str,
    }

    pub(crate) fn person(name: &'static str) -> Person {
        Person { keys: UserKeys::create().0, device: new_device(), name }
    }

    pub(crate) fn new_device() -> DeviceKeys {
        DeviceKeys::from_root(DeviceRoot::generate())
    }

    pub(crate) fn card(p: &Person) -> SignedCard {
        SignedCard::new(&p.device, p.keys.id(), &format!("{}'s laptop", p.name))
    }

    pub(crate) struct Log {
        pub ws: WorkspaceId,
        pub entries: Vec<SignedEntry>,
    }

    impl Log {
        pub fn new(owner: &Person) -> Log {
            let g = genesis("KRNL", &owner.keys, owner.name, card(owner), 0, None);
            Log { ws: WorkspaceId(g.hash()), entries: vec![g] }
        }

        pub fn state(&self) -> State {
            replay(&self.ws, &self.entries).unwrap()
        }

        pub fn write_with(&mut self, key: &impl Signs, parents: Vec<Hash32>, at_ms: u64, body: Body) -> Hash32 {
            let signed = SignedEntry::sign(Some(self.ws), parents, at_ms, &body, key);
            self.entries.push(signed.clone());
            signed.hash()
        }

        /// An entry on `by`'s device.
        pub fn write(&mut self, by: &Person, parents: Vec<Hash32>, at_ms: u64, body: Body) -> Hash32 {
            self.write_with(&by.device, parents, at_ms, body)
        }

        /// An entry on `by`'s device, after everything so far.
        pub fn add(&mut self, by: &Person, body: Body) -> Hash32 {
            let at = self.entries.len() as u64 * 10;
            self.write(by, self.state().heads, at, body)
        }

        /// An invite on `admin`'s device, and the admit, after `parents`.
        pub fn admit_after(
            &mut self,
            parents: Vec<Hash32>,
            at_ms: u64,
            admin: &Person,
            who: &Person,
            role: Role,
        ) -> Hash32 {
            let secret = SignSecret::from_seed(&random32());
            let invite = Body::Invite { key: secret.public(), role, expires_ms: u64::MAX, license: None };
            let invite = self.write(admin, parents, at_ms, invite);
            let join = Join::new(self.ws, &secret, &who.keys, who.name, card(who));
            self.write(admin, vec![invite], at_ms + 1, Body::Admit { join: Box::new(join) })
        }

        pub fn admit(&mut self, admin: &Person, who: &Person, role: Role) -> Hash32 {
            let at = self.entries.len() as u64 * 10;
            self.admit_after(self.state().heads, at, admin, who, role)
        }
    }

    pub(crate) fn removal(user: &Person) -> Body {
        Body::Remove { user: user.keys.id(), cuts: vec![] }
    }
}

#[cfg(test)]
mod tests {
    use super::testkit::*;
    use super::*;
    use crate::crypto::{random32, seal_to, Sealed};

    fn is_in(s: &State, p: &Person) -> bool {
        s.member(&p.keys.id()).is_some()
    }

    fn refused(s: &State, h: &Hash32) -> bool {
        s.refused.iter().any(|(r, _)| r == h)
    }

    fn invite_body() -> Body {
        let key = SignSecret::from_seed(&random32()).public();
        Body::Invite { key, role: Role::Member, expires_ms: u64::MAX, license: None }
    }

    /// Everything a replay decides, to compare replays.
    fn summary(s: &State) -> String {
        format!("{:?}", (&s.members, &s.devices, &s.invites, &s.heads, &s.refused, &s.removals))
    }

    /// The same entries in any order make the same state.
    fn same_in_any_order(log: &Log) -> State {
        let first = log.state();
        for turn in 1..log.entries.len() {
            let mut entries = log.entries.clone();
            entries.rotate_left(turn);
            if turn % 2 == 0 {
                entries.reverse();
            }
            assert_eq!(summary(&replay(&log.ws, &entries).unwrap()), summary(&first), "turn {turn}");
        }
        first
    }

    fn invite_on(log: &mut Log, by: &Person) -> (SignSecret, Hash32) {
        let secret = SignSecret::from_seed(&random32());
        let body = Body::Invite { key: secret.public(), role: Role::Member, expires_ms: u64::MAX, license: None };
        let h = log.add(by, body);
        (secret, h)
    }

    #[test]
    fn members_devices_and_invites_replay_the_same_in_any_order() {
        let (owner, alex, sam) = (person("Rohit"), person("Alex"), person("Sam"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        log.admit(&alex, &sam, Role::Member);
        log.add(&owner, Body::SetRole { user: sam.keys.id(), role: Role::Guest });
        let s = same_in_any_order(&log);
        assert_eq!(s.member(&sam.keys.id()).unwrap().role, Role::Guest);
        assert_eq!(s.member(&alex.keys.id()).unwrap().role, Role::Admin);
        assert_eq!(s.devices.len(), 3);
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        assert_eq!(s.heads.len(), 1);
    }

    /// Two admins remove each other at once. Whichever entry claims the earlier time, the admin made
    /// admin first stays.
    #[test]
    fn of_two_admins_removing_each_other_the_one_made_admin_first_stays() {
        for alex_first in [true, false] {
            let (owner, alex, sam) = (person("Rohit"), person("Alex"), person("Sam"));
            let mut log = Log::new(&owner);
            log.admit(&owner, &alex, Role::Admin);
            log.admit(&owner, &sam, Role::Admin);
            let heads = log.state().heads;
            let (a, b) = if alex_first { (100, 200) } else { (200, 100) };
            let by_alex = log.write(&alex, heads.clone(), a, removal(&sam));
            let by_sam = log.write(&sam, heads, b, removal(&alex));
            let s = same_in_any_order(&log);
            assert!(is_in(&s, &alex) && !is_in(&s, &sam), "alex first: {alex_first}");
            assert!(!refused(&s, &by_alex) && refused(&s, &by_sam));
        }
    }

    /// A removed admin's entries made while they were being removed are void, removals included,
    /// however early they claim to be.
    #[test]
    fn a_removed_admins_concurrent_entries_are_void_whatever_their_time() {
        let (owner, alex, sam, kim) = (person("Rohit"), person("Alex"), person("Sam"), person("Kim"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        log.admit(&owner, &sam, Role::Member);
        let heads = log.state().heads;
        log.write(&owner, heads.clone(), 1_000, removal(&alex));
        let slipped_in = log.admit_after(heads.clone(), 1, &alex, &kim, Role::Admin);
        let removed_sam = log.write(&alex, heads, 2, removal(&sam));
        let phone = SignedCard::new(&new_device(), kim.keys.id(), "Kim's phone");
        let kims = log.write(&kim, vec![slipped_in], 3, Body::EnrolDevice { device: phone });
        let s = same_in_any_order(&log);
        assert!(!is_in(&s, &alex) && is_in(&s, &sam) && !is_in(&s, &kim));
        assert!(refused(&s, &slipped_in) && refused(&s, &removed_sam) && refused(&s, &kims));
        assert!(s.live_device(&alex.device.id()).is_none(), "a removed person's devices go with them");
    }

    /// A change to a lower role voids what the person did as an admin meanwhile, not the rest.
    #[test]
    fn a_lower_role_voids_concurrent_admin_acts_only() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let heads = log.state().heads;
        log.write(&owner, heads.clone(), 50, Body::SetRole { user: alex.keys.id(), role: Role::Member });
        let secret = SignSecret::from_seed(&random32());
        let invite = Body::Invite { key: secret.public(), role: Role::Member, expires_ms: u64::MAX, license: None };
        let invite = log.write(&alex, heads.clone(), 60, invite);
        let phone = new_device();
        let enrol = Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") };
        let enrol = log.write(&alex, heads, 70, enrol);
        let s = same_in_any_order(&log);
        assert_eq!(s.member(&alex.keys.id()).unwrap().role, Role::Member);
        assert!(refused(&s, &invite) && !refused(&s, &enrol));
        assert!(s.live_device(&phone.id()).is_some());
    }

    #[test]
    fn only_owners_make_unmake_or_remove_owners_and_one_always_stays() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let made = log.add(&alex, Body::SetRole { user: alex.keys.id(), role: Role::Owner });
        let removed = log.add(&alex, removal(&owner));
        let left = log.add(&owner, removal(&owner));
        let stepped_down = log.add(&owner, Body::SetRole { user: owner.keys.id(), role: Role::Admin });
        let s = log.state();
        for h in [made, removed, left, stepped_down] {
            assert!(refused(&s, &h));
        }
        assert!(is_in(&s, &owner));

        log.add(&owner, Body::SetRole { user: alex.keys.id(), role: Role::Owner });
        let down = log.add(&owner, Body::SetRole { user: owner.keys.id(), role: Role::Admin });
        assert!(!refused(&log.state(), &down), "an owner steps down once another is an owner");
        let left = log.add(&owner, removal(&owner));
        let s = same_in_any_order(&log);
        assert!(!refused(&s, &left) && !is_in(&s, &owner));
        assert_eq!(s.owners().count(), 1);
        let last = log.add(&alex, removal(&alex));
        assert!(refused(&log.state(), &last), "the last owner cannot leave");
    }

    #[test]
    fn an_invite_admits_once_and_only_on_its_own_device() {
        let (owner, alex, sam) = (person("Rohit"), person("Alex"), person("Sam"));
        let mut log = Log::new(&owner);
        let phone = new_device();
        log.add(&owner, Body::EnrolDevice { device: SignedCard::new(&phone, owner.keys.id(), "Rohit's phone") });
        let (secret, _) = invite_on(&mut log, &owner);
        let join = |who: &Person| Join::new(log.ws, &secret, &who.keys, who.name, card(who));
        let (alex_join, sam_join) = (join(&alex), join(&sam));
        let at = log.entries.len() as u64 * 10;
        let elsewhere =
            log.write_with(&phone, log.state().heads, at, Body::Admit { join: Box::new(alex_join.clone()) });
        assert!(refused(&log.state(), &elsewhere), "the owner's other device cannot use it");
        log.add(&owner, Body::Admit { join: Box::new(alex_join) });
        let again = log.add(&owner, Body::Admit { join: Box::new(sam_join) });
        let s = log.state();
        assert!(is_in(&s, &alex) && !is_in(&s, &sam) && refused(&s, &again));
    }

    #[test]
    fn a_removed_person_comes_back_only_by_an_admit_after_their_removal_with_a_new_device() {
        let (owner, alex, sam) = (person("Rohit"), person("Alex"), person("Sam"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        log.admit(&owner, &sam, Role::Member);
        let heads = log.state().heads;
        log.write(&owner, heads.clone(), 100, removal(&sam));
        let back = log.admit_after(heads, 900, &alex, &sam, Role::Member);
        let s = same_in_any_order(&log);
        assert!(!is_in(&s, &sam) && refused(&s, &back));
        let old_device = log.admit(&alex, &sam, Role::Member);
        assert!(refused(&log.state(), &old_device), "a removed device never comes back");
        let sam_again = Person { device: new_device(), ..sam };
        log.admit(&alex, &sam_again, Role::Member);
        assert!(is_in(&same_in_any_order(&log), &sam_again));
    }

    #[test]
    fn no_one_acts_on_a_membership_they_had_not_seen() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        let before = log.state().heads;
        log.admit(&owner, &alex, Role::Admin);
        let phone = SignedCard::new(&new_device(), alex.keys.id(), "Alex's phone");
        let unseen = log.write(&alex, before, 999, Body::EnrolDevice { device: phone });
        let s = log.state();
        assert!(is_in(&s, &alex) && refused(&s, &unseen));
    }

    /// A stolen laptop, removed: what it signed meanwhile is void, it signs nothing after, and it
    /// cannot be enrolled again. The person's phone carries on.
    #[test]
    fn a_removed_device_is_cut_off_and_its_concurrent_entries_are_void() {
        let (owner, alex, kim) = (person("Rohit"), person("Alex"), person("Kim"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let alex_phone = new_device();
        log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&alex_phone, alex.keys.id(), "Alex's phone") });
        let heads = log.state().heads;
        log.write_with(&alex_phone, heads.clone(), 500, Body::RemoveDevice { device: alex.device.id(), cuts: vec![] });
        let thief = log.admit_after(heads, 1, &alex, &kim, Role::Admin);
        let after = log.add(&alex, invite_body());
        let back = Body::EnrolDevice { device: card(&alex) };
        let at = log.entries.len() as u64 * 10;
        let back = log.write_with(&alex_phone, log.state().heads, at, back);
        let (secret, _) = {
            let at = log.entries.len() as u64 * 10;
            let secret = SignSecret::from_seed(&random32());
            let body = Body::Invite { key: secret.public(), role: Role::Member, expires_ms: u64::MAX, license: None };
            let h = log.write_with(&alex_phone, log.state().heads, at, body);
            (secret, h)
        };
        let s = same_in_any_order(&log);
        assert!(is_in(&s, &alex) && !is_in(&s, &kim));
        assert!(refused(&s, &thief) && refused(&s, &after) && refused(&s, &back));
        assert!(s.live_device(&alex.device.id()).is_none() && s.live_device(&alex_phone.id()).is_some());
        assert!(s.invites.contains_key(&secret.public()), "the phone still acts");
    }

    /// An admin's stolen laptop, before the person's phone removes it, removes someone, raises an
    /// accomplice and invites. All void, whatever times it writes: its removal is concurrent.
    #[test]
    fn a_stolen_devices_acts_are_void_whatever_their_time() {
        for thief_first in [true, false] {
            let (owner, alex, bob, eve) = (person("Rohit"), person("Alex"), person("Bob"), person("Eve"));
            let mut log = Log::new(&owner);
            log.admit(&owner, &alex, Role::Admin);
            log.admit(&owner, &bob, Role::Member);
            log.admit(&owner, &eve, Role::Member);
            let phone = new_device();
            log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
            let heads = log.state().heads;
            let (stolen, cut) = if thief_first { (1, 500) } else { (500, 1) };
            let laptop_gone = Body::RemoveDevice { device: alex.device.id(), cuts: vec![] };
            log.write_with(&phone, heads.clone(), cut, laptop_gone);
            let removed_bob = log.write(&alex, heads.clone(), stolen, removal(&bob));
            let raise = Body::SetRole { user: eve.keys.id(), role: Role::Admin };
            let raised = log.write(&alex, heads.clone(), stolen + 1, raise);
            let invited = log.write(&alex, heads, stolen + 2, invite_body());
            let s = same_in_any_order(&log);
            assert!(is_in(&s, &bob), "thief first: {thief_first}");
            assert_eq!(s.member(&eve.keys.id()).unwrap().role, Role::Member);
            assert!(refused(&s, &removed_bob) && refused(&s, &raised) && refused(&s, &invited));
            assert!(s.live_device(&alex.device.id()).is_none() && s.live_device(&phone.id()).is_some());
        }
    }

    /// Two of a person's devices remove each other at once. Neither can be told from a thief, so
    /// both go, whatever times they write, and the person stays to enrol a new one with the words.
    #[test]
    fn two_of_a_persons_devices_removing_each_other_both_go() {
        for laptop_first in [true, false] {
            let (owner, alex) = (person("Rohit"), person("Alex"));
            let mut log = Log::new(&owner);
            log.admit(&owner, &alex, Role::Member);
            let phone = new_device();
            log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
            let heads = log.state().heads;
            let (a, b) = if laptop_first { (1, 500) } else { (500, 1) };
            log.write(&alex, heads.clone(), a, Body::RemoveDevice { device: phone.id(), cuts: vec![] });
            log.write_with(&phone, heads, b, Body::RemoveDevice { device: alex.device.id(), cuts: vec![] });
            let s = same_in_any_order(&log);
            assert!(s.live_device(&alex.device.id()).is_none(), "laptop first: {laptop_first}");
            assert!(s.live_device(&phone.id()).is_none() && is_in(&s, &alex));
            let laptop = new_device();
            let back = Body::EnrolDevice { device: SignedCard::new(&laptop, alex.keys.id(), "new laptop") };
            log.write_with(&alex.keys, log.state().heads, 900, back);
            assert!(log.state().live_device(&laptop.id()).is_some(), "the words enrol a new one");
        }
    }

    /// A member's device signs a card naming someone else, then is enrolled as the member's own. Its
    /// entries still count as the member's, so removing the member voids what it did meanwhile.
    #[test]
    fn a_device_whose_cards_name_two_people_counts_as_each() {
        let (owner, mallory, kim) = (person("Rohit"), person("Mallory"), person("Kim"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &mallory, Role::Admin);
        let spare = new_device();
        let false_card = SignedCard::new(&spare, owner.keys.id(), "Rohit's spare");
        let false_card = log.add(&mallory, Body::EnrolDevice { device: false_card });
        log.add(&mallory, Body::EnrolDevice { device: SignedCard::new(&spare, mallory.keys.id(), "spare") });
        assert!(refused(&log.state(), &false_card) && log.state().live_device(&spare.id()).is_some());
        let heads = log.state().heads;
        log.write(&owner, heads.clone(), 1_000, removal(&mallory));
        let secret = SignSecret::from_seed(&random32());
        let invite = Body::Invite { key: secret.public(), role: Role::Admin, expires_ms: u64::MAX, license: None };
        let invite = log.write_with(&spare, heads, 1, invite);
        let join = Join::new(log.ws, &secret, &kim.keys, kim.name, card(&kim));
        let admit = log.write_with(&spare, vec![invite], 2, Body::Admit { join: Box::new(join) });
        let s = same_in_any_order(&log);
        assert!(!is_in(&s, &mallory) && !is_in(&s, &kim) && refused(&s, &admit));
    }

    /// A stolen laptop, once removed: a key sealed after goes to every other device and not to it,
    /// and every device refuses what it signs after, of every kind.
    #[test]
    fn a_removed_device_opens_nothing_sealed_after_and_what_it_signs_after_is_refused() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let phone = new_device();
        log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
        assert!(log.state().sealing_to().any(|(d, _)| d == &alex.device.id()));
        let laptop_gone = Body::RemoveDevice { device: alex.device.id(), cuts: vec![] };
        log.write_with(&phone, log.state().heads, 500, laptop_gone);

        let s = log.state();
        let key = random32();
        let seal = |kem: &KemPub| seal_to(kem, Domain::ScopeKey, b"scope", key.as_ref()).unwrap();
        let sealed: Vec<(DeviceId, Sealed)> = s.sealing_to().map(|(d, kem)| (*d, seal(kem))).collect();
        let to: BTreeSet<DeviceId> = sealed.iter().map(|(d, _)| *d).collect();
        assert_eq!(to, BTreeSet::from([owner.device.id(), phone.id()]));
        for (_, wrap) in &sealed {
            assert!(alex.device.open(Domain::ScopeKey, b"scope", wrap).is_err(), "the laptop opens no wrap");
        }
        let (_, for_phone) = sealed.iter().find(|(d, _)| d == &phone.id()).unwrap();
        assert_eq!(phone.open(Domain::ScopeKey, b"scope", for_phone).unwrap().as_slice(), key.as_ref());

        let after = [
            invite_body(),
            Body::EnrolDevice { device: SignedCard::new(&new_device(), alex.keys.id(), "another laptop") },
            Body::SetRole { user: alex.keys.id(), role: Role::Member },
            Body::RemoveDevice { device: phone.id(), cuts: vec![] },
            removal(&alex),
        ];
        let signed: Vec<Hash32> = after.into_iter().map(|body| log.add(&alex, body)).collect();
        let s = same_in_any_order(&log);
        assert!(signed.iter().all(|h| refused(&s, h)), "{:?}", s.refused);
        assert!(is_in(&s, &alex) && s.live_device(&phone.id()).is_some());
        assert_eq!(s.member(&alex.keys.id()).unwrap().role, Role::Admin);
    }

    /// A device enrolled by the words is marked so, for the app to tell the person's other devices:
    /// whoever holds leaked words can enrol one, and the person must be able to notice.
    #[test]
    fn a_device_enrolled_by_the_words_is_marked_for_the_persons_other_devices() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Member);
        let (paired, recovered) = (new_device(), new_device());
        log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&paired, alex.keys.id(), "phone") });
        let by_words = Body::EnrolDevice { device: SignedCard::new(&recovered, alex.keys.id(), "unknown laptop") };
        log.write_with(&alex.keys, log.state().heads, 900, by_words);
        let s = log.state();
        let marked = |d: &DeviceKeys| s.devices[&d.id()].by_words;
        assert!(marked(&recovered) && !marked(&paired) && !marked(&alex.device) && !marked(&owner.device));
    }

    /// Only a device can say whose it is: a card it did not sign is refused, so no one can claim
    /// another person's device id or bind it to a key that is not its own.
    #[test]
    fn a_device_card_needs_its_own_devices_signature() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let victim = new_device();
        let mut claimed = SignedCard::new(&alex.device, alex.keys.id(), "not mine");
        claimed.card.device = victim.id();
        let squat = log.add(&alex, Body::EnrolDevice { device: claimed });
        let mut swapped = SignedCard::new(&victim, alex.keys.id(), "Alex's phone");
        swapped.card.kem = alex.device.kem_pub().clone();
        let swap = log.add(&alex, Body::EnrolDevice { device: swapped });
        let s = log.state();
        assert!(refused(&s, &squat) && refused(&s, &swap) && !s.devices.contains_key(&victim.id()));
    }

    /// The words sign a first entry and a recovery, nothing else: they live on no device.
    #[test]
    fn only_signing_up_and_recovery_use_the_words() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let secret = SignSecret::from_seed(&random32());
        let invite = Body::Invite { key: secret.public(), role: Role::Member, expires_ms: u64::MAX, license: None };
        let by_words = log.write_with(&alex.keys, log.state().heads, 900, invite);
        let laptop = new_device();
        let recovered = Body::EnrolDevice { device: SignedCard::new(&laptop, alex.keys.id(), "new laptop") };
        let recovered = log.write_with(&alex.keys, log.state().heads, 901, recovered);
        let s = log.state();
        assert!(refused(&s, &by_words) && !refused(&s, &recovered));
        assert!(s.live_device(&laptop.id()).is_some());
    }

    /// Four admins each remove the next at once. Settling ends, the same in every order, and the
    /// two longest-standing whose removals were not voided stay.
    #[test]
    fn a_ring_of_removals_settles_the_same_everywhere() {
        let people: Vec<Person> = ["A", "B", "C", "D"].into_iter().map(person).collect();
        let owner = person("Rohit");
        let mut log = Log::new(&owner);
        for p in &people {
            log.admit(&owner, p, Role::Admin);
        }
        let heads = log.state().heads;
        for i in 0..4 {
            log.write(&people[i], heads.clone(), 100 - i as u64, removal(&people[(i + 1) % 4]));
        }
        let s = same_in_any_order(&log);
        let stays: Vec<bool> = people.iter().map(|p| is_in(&s, p)).collect();
        assert_eq!(stays, vec![true, false, true, false]);
    }

    #[test]
    fn a_bad_signature_or_another_workspace_has_no_effect() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let mut forged = log.entries.last().unwrap().clone();
        forged.bytes.push(0);
        let other = Log::new(&person("Kim"));
        let s = replay(&log.ws, &[log.entries.clone(), vec![forged.clone()], other.entries].concat()).unwrap();
        let clean = log.state();
        assert_eq!(
            format!("{:?}", (&s.members, &s.devices, &s.heads)),
            format!("{:?}", (&clean.members, &clean.devices, &clean.heads))
        );
        assert!(refused(&s, &forged.hash()));
    }

    /// Fields and kinds a later version adds are kept without effect; an entry whose format is above
    /// this version's stops the device acting until its author is removed.
    #[test]
    fn a_device_keeps_entries_from_later_versions_and_stops_for_one_it_must_understand() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let ws = log.ws;
        let later = |by: &DeviceKeys, format, parents: Vec<Hash32>, at_ms, body: Vec<u8>| {
            let wire = Wire { format, workspace: Some(ws), parents, signer: by.signer(), at_ms, body };
            let mut bytes = postcard::to_stdvec(&wire).unwrap();
            bytes.extend([1, 2, 3]);
            SignedEntry { sig: by.sign_entry(&bytes), bytes }
        };
        let secret = SignSecret::from_seed(&random32());
        let invite = Body::Invite { key: secret.public(), role: Role::Member, expires_ms: u64::MAX, license: None };
        let mut body = postcard::to_stdvec(&invite).unwrap();
        body.extend([7, 7]);
        let extended = later(&owner.device, FORMAT, log.state().heads, 500, body);
        let new_kind = later(&owner.device, FORMAT, vec![extended.hash()], 501, vec![99, 1, 2]);
        log.entries.extend([extended, new_kind.clone()]);
        let sam = person("Sam");
        let join = Join::new(ws, &secret, &sam.keys, "Sam", card(&sam));
        log.add(&owner, Body::Admit { join: Box::new(join) });
        let s = same_in_any_order(&log);
        assert!(s.invites.contains_key(&secret.public()), "the fields it knows are read");
        assert_eq!(s.unknown, vec![new_kind.hash()]);
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        assert!(is_in(&s, &sam), "an entry after one it cannot read still counts");
        assert!(s.up_to_date());

        let must = later(&alex.device, FORMAT + 1, log.state().heads, 900, postcard::to_stdvec(&invite).unwrap());
        log.entries.push(must.clone());
        let s = log.state();
        assert_eq!(s.too_new, vec![must.hash()]);
        assert!(!s.up_to_date(), "even a body it could read, under a format it does not know");

        let stranger = later(&new_device(), FORMAT + 1, log.state().heads, 901, vec![]);
        let with_stranger = replay(&ws, &[log.entries.clone(), vec![stranger]].concat()).unwrap();
        assert_eq!(with_stranger.too_new, vec![must.hash()], "only members can stop a device");

        log.add(&owner, removal(&alex));
        assert!(log.state().up_to_date(), "removing its author lifts it");
    }
}
