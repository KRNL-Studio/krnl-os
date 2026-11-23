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
//!    role voids only the person's concurrent owner and admin acts (not removing their own
//!    devices). When two such entries void each other (two admins removing each other at once),
//!    the one by the longer-held role stands: an owner over an admin, and of two admins, the one
//!    made admin first. "First" is read from the entries, never from times written in them, since
//!    anyone can write any time: a role held since an entry that another grant follows is the
//!    longer-held. Two grants neither of which follows the other stand equal, and so do two devices
//!    of one person, whatever each had seen (the person a device is in the log as, not whom its
//!    cards name). Two entries of equal standing that take each other's rights away are a pair, and
//!    both take effect (both people, or both devices, go), unless together they would leave no
//!    owner, when neither does. A person's removal of one of their devices is no pair with what that
//!    device did at once (its leaving, say): that goes with the device, so a stolen laptop cannot
//!    take its person, and the phone that removed it, out. Entries that may take rights away are
//!    settled highest first, each checked against the log without what the ones before it voided
//!    and without the lower ones its author had not seen, so a lower one never gets in first. In a
//!    tangle this cannot settle (one standing entry undoing what let a higher one act), the entry
//!    left without effect is void too, and the app shows it, so an admin can make it again.
//! 3. **The state** is the replay of every entry not voided.
//!
//! What someone does as an owner or admin counts only if it follows the entry that made them one,
//! so nothing signed before a promotion takes effect after it, whatever time it claims.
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
//! device, or bind a device id to a key that is not its own. No two cards share a sealing key, even
//! with a removed device, nor name keys that come down to the same one (`KemPub::effective`); a key
//! of small order is refused. No device key is a person's key.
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

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{anyhow, ensure, Context, Result};
use serde::{Deserialize, Serialize};

use crate::backup::{self, ControlReceipt, ReceiptKind, Witness};
use crate::crypto::{Domain, Hash32, KemPub, Sig, SignPub, SignSecret};
use crate::device::{DeviceId, DeviceKeys};
use crate::license::License;
use crate::user::{UserId, UserKeys};

/// Legacy membership entries retain their original format and hash.
pub const FORMAT: u16 = 1;
/// Signed native controls use a required format so a v1 reader blocks instead of ignoring them.
pub const CONTROL_FORMAT: u16 = 2;
pub const BACKUP_FORMAT: u16 = 3;
const BACKUP_UPGRADE_BODY: &[u8] = b"KRNL backup upgrade v1\0";
const RECEIPT_PREFIX: &[u8] = b"\xff\xff\xff\xff\xff\xff\xff\xff\xff\xffKRNL receipt v1\0";
/// A permission change publishes all of its scope changes in one signed record.
const ACCESS_FORMAT: u16 = 4;
const BULK_ROLE_FORMAT: u16 = 5;
const ACCOUNT_ERASURE_FORMAT: u16 = 6;
const AGENT_ALIAS_FORMAT: u16 = 7;
const MAX_BULK_ROLES: usize = 100;

/// The most entries one entry may follow. An entry follows the heads its author held, which are
/// few even in a large team. Someone who signs more entries at once than this leaves more heads,
/// and a new entry must still follow every one of them: an entry it does not follow is concurrent
/// with it, so a removal that missed one of its target's entries would void that entry (the Terra
/// review of PR 295). So a writer first signs merge entries that each follow at most this many
/// (`State::follow_all`).
pub const MAX_PARENTS: usize = 1024;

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
        SignedCard::of(DeviceCard::new(keys, user, name), keys)
    }

    /// `card`, signed by the device it names (a card whose clock number the app's store chose).
    pub fn of(card: DeviceCard, keys: &DeviceKeys) -> SignedCard {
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

/// The full origin of an imported workspace, independent of the legacy clock suffix.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct ImportPin {
    pub archive_sha256: [u8; 32],
    pub importer_plan: u32,
}

/// Postcard addresses within the pinned workspace. The sync crate maps these to core typed IDs.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Debug)]
pub enum ControlPlace {
    Workspace,
    Project(String),
    RestrictedFolder(String),
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Debug)]
pub enum ControlFeature {
    Workspace,
    Chat,
    Issues,
    Docs,
    Boards,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Debug)]
pub struct PolicyAddress {
    pub place: ControlPlace,
    pub feature: ControlFeature,
}

impl PolicyAddress {
    fn validate(&self) -> Result<()> {
        match &self.place {
            ControlPlace::Workspace => Ok(()),
            ControlPlace::Project(id) => check_app_id(id, 10012),
            ControlPlace::RestrictedFolder(id) => check_app_id(id, 10100),
        }
    }
}

/// Ordered by capability. An absent grant conveys neither capability.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Debug)]
pub enum ScopeRight {
    View,
    Edit,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct ScopePolicy {
    pub address: PolicyAddress,
    pub epoch: u64,
    pub grants: BTreeMap<UserId, ScopeRight>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct Bootstrap {
    pub workspace_row: String,
    pub origin: Option<ImportPin>,
    pub baseline: Hash32,
    pub authority: DeviceId,
    pub protocol_floor: u16,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct AuthorityEpoch {
    pub device: DeviceId,
    pub epoch: u64,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Debug)]
pub struct CutStream {
    pub address: PolicyAddress,
    pub epoch: u64,
    pub device: DeviceId,
}

/// The exact retained head. Zero sequence and zero hash name the empty prefix.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct ScopeCut {
    pub stream: CutStream,
    pub sequence: u64,
    pub head: Hash32,
}

/// Uncombined app grants, preserving project grants masked by wider access.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct MemberGrants {
    /// None preserves the implicit workspace rights from old admissions.
    pub workspace: Option<GrantLevels>,
    pub projects: BTreeMap<String, GrantLevels>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct GrantLevels {
    pub chat: Option<ScopeRight>,
    pub issues: Option<ScopeRight>,
    pub docs: Option<ScopeRight>,
    pub boards: Option<ScopeRight>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct PolicyUpdate {
    pub policy: ScopePolicy,
    pub cuts: Vec<ScopeCut>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct MemberRoleChange {
    pub user: UserId,
    pub before: Role,
    pub grants: MemberGrants,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub enum Control {
    Bootstrap(Bootstrap),
    BindPrincipal {
        user: UserId,
        user_row: String,
    },
    SetPolicy {
        policy: ScopePolicy,
        cuts: Vec<ScopeCut>,
    },
    AdvanceAuthority(AuthorityEpoch),
    ResolveStream(ScopeCut),
    PinBaselineBatch(Hash32),
    SetMemberAccess {
        user: UserId,
        role: Option<Role>,
        grants: MemberGrants,
        policies: Vec<PolicyUpdate>,
        operation: Option<Hash32>,
    },
    RetireAgent {
        member: String,
    },
    SetMemberRoles {
        members: Vec<MemberRoleChange>,
        role: Role,
        policies: Vec<PolicyUpdate>,
        operation: Hash32,
    },
    /// Commit to redacting retained attribution once this admission ends.
    EraseAccount {
        user: UserId,
        admission: Hash32,
    },
    MergeAgentAliases {
        into: String,
        from: Vec<String>,
        operation: Hash32,
    },
    Backup(Box<backup::Change>),
}

impl Control {
    pub fn policies(&self) -> impl Iterator<Item = &ScopePolicy> {
        let (one, many) = match self {
            Self::SetPolicy { policy, .. } => (Some(policy), &[][..]),
            Self::SetMemberAccess { policies, .. } | Self::SetMemberRoles { policies, .. } => {
                (None, policies.as_slice())
            }
            _ => (None, &[][..]),
        };
        one.into_iter().chain(many.iter().map(|update| &update.policy))
    }

    fn format(&self) -> u16 {
        match self {
            Self::EraseAccount { .. } => ACCOUNT_ERASURE_FORMAT,
            Self::MergeAgentAliases { .. } => AGENT_ALIAS_FORMAT,
            Self::SetMemberAccess { .. } | Self::RetireAgent { .. } => ACCESS_FORMAT,
            Self::SetMemberRoles { .. } => BULK_ROLE_FORMAT,
            Self::Backup(_) => BACKUP_FORMAT,
            _ => CONTROL_FORMAT,
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct ControlRecord {
    /// Genesis for bootstrap, otherwise the exact previous accepted control.
    pub predecessor: Hash32,
    pub change: Control,
}

// V2 used tag 5 for a baseline pin. V3 already used tag 5 for the backup transition.
#[derive(Serialize, Deserialize)]
struct WitnessedControlRecord {
    predecessor: Hash32,
    change: WitnessedControl,
}

#[derive(Serialize, Deserialize)]
enum WitnessedControl {
    Bootstrap(Bootstrap),
    BindPrincipal { user: UserId, user_row: String },
    SetPolicy { policy: ScopePolicy, cuts: Vec<ScopeCut> },
    AdvanceAuthority(AuthorityEpoch),
    ResolveStream(ScopeCut),
    Backup(Box<backup::Change>),
    PinBaselineBatch(Hash32),
}

impl TryFrom<ControlRecord> for WitnessedControlRecord {
    type Error = anyhow::Error;

    fn try_from(record: ControlRecord) -> Result<Self> {
        let change = match record.change {
            Control::Bootstrap(value) => WitnessedControl::Bootstrap(value),
            Control::BindPrincipal { user, user_row } => WitnessedControl::BindPrincipal { user, user_row },
            Control::SetPolicy { policy, cuts } => WitnessedControl::SetPolicy { policy, cuts },
            Control::AdvanceAuthority(value) => WitnessedControl::AdvanceAuthority(value),
            Control::ResolveStream(value) => WitnessedControl::ResolveStream(value),
            Control::Backup(value) => WitnessedControl::Backup(value),
            Control::PinBaselineBatch(value) => WitnessedControl::PinBaselineBatch(value),
            Control::SetMemberAccess { .. }
            | Control::SetMemberRoles { .. }
            | Control::EraseAccount { .. }
            | Control::MergeAgentAliases { .. }
            | Control::RetireAgent { .. } => {
                anyhow::bail!("hosted backup does not support combined member changes")
            }
        };
        Ok(Self { predecessor: record.predecessor, change })
    }
}

impl From<WitnessedControlRecord> for ControlRecord {
    fn from(record: WitnessedControlRecord) -> Self {
        let change = match record.change {
            WitnessedControl::Bootstrap(value) => Control::Bootstrap(value),
            WitnessedControl::BindPrincipal { user, user_row } => Control::BindPrincipal { user, user_row },
            WitnessedControl::SetPolicy { policy, cuts } => Control::SetPolicy { policy, cuts },
            WitnessedControl::AdvanceAuthority(value) => Control::AdvanceAuthority(value),
            WitnessedControl::ResolveStream(value) => Control::ResolveStream(value),
            WitnessedControl::Backup(value) => Control::Backup(value),
            WitnessedControl::PinBaselineBatch(value) => Control::PinBaselineBatch(value),
        };
        Self { predecessor: record.predecessor, change }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Controls {
    pub bootstrap: Option<Bootstrap>,
    pub head: Option<Hash32>,
    pub authority: Option<AuthorityEpoch>,
    pub bindings: BTreeMap<UserId, String>,
    pub policies: BTreeMap<PolicyAddress, ScopePolicy>,
    pub member_grants: BTreeMap<UserId, (Hash32, MemberGrants)>,
    pub access_operations: BTreeSet<Hash32>,
    pub retired_agents: BTreeMap<String, Hash32>,
    pub account_erasures: BTreeSet<(UserId, Hash32)>,
    pub agent_aliases: BTreeMap<String, (String, Hash32)>,
    grant_admissions: BTreeMap<PolicyAddress, BTreeMap<UserId, Hash32>>,
    edit_admissions: BTreeMap<(PolicyAddress, u64), BTreeMap<UserId, Hash32>>,
    pub cuts: BTreeMap<CutStream, ScopeCut>,
    pub baseline_batches: BTreeMap<Hash32, AuthorityEpoch>,
    pub backup: Option<Witness>,
    /// Valid siblings freeze activation at their common predecessor.
    pub fork: Vec<Hash32>,
}

impl Controls {
    fn validate(&self, workspace: WorkspaceId, author: DeviceId, record: &ControlRecord) -> Result<()> {
        match &record.change {
            Control::Bootstrap(bootstrap) => {
                ensure!(record.predecessor == workspace.0, "bootstrap must follow genesis");
                ensure!(self.bootstrap.is_none(), "workspace already bootstrapped");
                ensure!(bootstrap.authority == author, "bootstrap must pin its signer");
                check_app_id(&bootstrap.workspace_row, 10017)?;
                ensure!(bootstrap.protocol_floor >= CONTROL_FORMAT, "control protocol floor is too low");
                ensure!(bootstrap.baseline != Hash32([0; 32]), "empty baseline pin");
                return Ok(());
            }
            _ => ensure!(
                self.authority.is_some_and(|authority| authority.device == author),
                "control is not from the pinned authority"
            ),
        }
        match &record.change {
            Control::Bootstrap(_) => unreachable!("handled above"),
            Control::BindPrincipal { user, user_row } => {
                check_app_id(user_row, 10016)?;
                ensure!(!self.bindings.contains_key(user), "person already bound");
                ensure!(!self.bindings.values().any(|row| row == user_row), "app user row already bound");
            }
            Control::SetPolicy { policy, cuts } => {
                self.validate_policy(policy, cuts)?;
            }
            Control::SetMemberAccess { user, grants, policies, operation, .. } => {
                if let Some(operation) = operation {
                    ensure!(!self.access_operations.contains(operation), "access operation already applied");
                }
                self.validate_member_grants(*user, grants)?;
                self.validate_policy_set(policies)?;
            }
            Control::SetMemberRoles { members, role, policies, operation } => {
                ensure!((1..=MAX_BULK_ROLES).contains(&members.len()), "invalid role batch length");
                ensure!(!self.access_operations.contains(operation), "access operation already applied");
                let mut seen = BTreeSet::new();
                for member in members {
                    ensure!(seen.insert(member.user) && member.before != *role, "invalid member role change");
                    self.validate_member_grants(member.user, &member.grants)?;
                }
                self.validate_policy_set(policies)?;
            }
            Control::MergeAgentAliases { into, from, operation } => {
                check_app_id(into, 10009)?;
                ensure!(!self.access_operations.contains(operation), "agent merge operation already applied");
                ensure!(!self.retired_agents.contains_key(into), "agent merge target is already retired");
                ensure!(!from.is_empty(), "agent merge names no sources");
                let mut seen = BTreeSet::new();
                for source in from {
                    check_app_id(source, 10009)?;
                    ensure!(source != into && seen.insert(source), "invalid agent merge source");
                    ensure!(!self.retired_agents.contains_key(source), "agent merge source is already retired");
                }
            }
            Control::EraseAccount { user, admission } => {
                ensure!(self.bindings.contains_key(user), "unbound account erasure principal");
                ensure!(!self.account_erasures.contains(&(*user, *admission)), "account erasure already sealed");
            }
            Control::RetireAgent { member } => {
                check_app_id(member, 10009)?;
                ensure!(!self.retired_agents.contains_key(member), "agent already retired");
            }
            Control::AdvanceAuthority(next) => {
                let previous = self.authority.expect("checked above");
                ensure!(
                    previous.epoch.checked_add(1) == Some(next.epoch) && previous.device != next.device,
                    "invalid authority epoch transition"
                );
            }
            Control::ResolveStream(cut) => self.check_cut(cut)?,
            Control::PinBaselineBatch(batch) => {
                ensure!(
                    *batch != Hash32([0; 32]) && !self.baseline_batches.contains_key(batch),
                    "invalid baseline batch pin"
                );
            }
            Control::Backup(_) => anyhow::bail!("backup change requires a witnessed control"),
        }
        Ok(())
    }

    fn validate_member_grants(&self, user: UserId, grants: &MemberGrants) -> Result<()> {
        ensure!(self.bindings.contains_key(&user), "unbound app grant principal");
        for project in grants.projects.keys() {
            check_app_id(project, 10012)?;
        }
        Ok(())
    }

    fn validate_policy_set(&self, policies: &[PolicyUpdate]) -> Result<()> {
        let mut addresses = BTreeSet::new();
        for PolicyUpdate { policy, cuts } in policies {
            ensure!(addresses.insert(&policy.address), "duplicate scope policy");
            self.validate_policy(policy, cuts)?;
        }
        Ok(())
    }

    fn validate_policy(&self, policy: &ScopePolicy, cuts: &[ScopeCut]) -> Result<()> {
        policy.address.validate()?;
        ensure!(policy.grants.keys().all(|user| self.bindings.contains_key(user)), "unbound policy principal");
        if let Some(previous) = self.policies.get(&policy.address) {
            let reduced = previous.grants.iter().any(|(user, right)| policy.grants.get(user) < Some(right));
            ensure!(
                (!reduced && policy.epoch == previous.epoch) || previous.epoch.checked_add(1) == Some(policy.epoch),
                "invalid scope epoch transition"
            );
            let mut streams = BTreeSet::new();
            for cut in cuts {
                ensure!(
                    cut.stream.address == policy.address
                        && cut.stream.epoch <= previous.epoch
                        && policy.epoch != previous.epoch,
                    "policy cut must name a retiring scope epoch"
                );
                ensure!(streams.insert(&cut.stream), "duplicate stream cut");
                self.check_cut(cut)?;
            }
        } else {
            ensure!(policy.epoch == 1 && cuts.is_empty(), "first scope policy must start at epoch one");
        }
        Ok(())
    }

    fn validate_policy_retirements(
        &self,
        frontier: &State,
        policy: &ScopePolicy,
        cuts: &[ScopeCut],
        admissions: &BTreeMap<UserId, Hash32>,
    ) -> Result<()> {
        let Some(previous) = self.policies.get(&policy.address) else { return Ok(()) };
        let old_admissions = &self.grant_admissions[&policy.address];
        let retained = |user: &UserId, admission: &Hash32, right| {
            admissions.get(user) == Some(admission) && policy.grants.get(user) >= Some(&right)
        };
        if old_admissions.iter().any(|(user, admission)| !retained(user, admission, previous.grants[user])) {
            ensure!(policy.epoch != previous.epoch, "a grant loss must rotate the scope");
        }

        let supplied: BTreeSet<_> = cuts.iter().map(|cut| &cut.stream).collect();
        for stream in self.retiring_edit_streams(frontier, policy, admissions) {
            ensure!(supplied.contains(&stream), "losing edit access requires a signed cut for every affected stream");
        }
        Ok(())
    }

    fn retiring_edit_streams<'a>(
        &'a self,
        frontier: &'a State,
        policy: &'a ScopePolicy,
        admissions: &'a BTreeMap<UserId, Hash32>,
    ) -> impl Iterator<Item = CutStream> + 'a {
        let address = &policy.address;
        let epochs = self.policies.get(address).map_or(0, |p| p.epoch);
        self.edit_admissions.range((address.clone(), 0)..=(address.clone(), epochs)).flat_map(
            move |((address, epoch), editors)| {
                frontier.devices.iter().filter_map(move |(device, card)| {
                    let user = &card.card.user;
                    let admission = editors.get(user)?;
                    let retained =
                        admissions.get(user) == Some(admission) && policy.grants.get(user) == Some(&ScopeRight::Edit);
                    if card.removed || retained {
                        return None;
                    }
                    let stream = CutStream { address: address.clone(), epoch: *epoch, device: *device };
                    (!self.cuts.contains_key(&stream)).then_some(stream)
                })
            },
        )
    }

    fn check_cut(&self, cut: &ScopeCut) -> Result<()> {
        cut.stream.address.validate()?;
        ensure!(
            self.policies.get(&cut.stream.address).is_some_and(|p| (1..=p.epoch).contains(&cut.stream.epoch)),
            "cut for unknown scope epoch"
        );
        ensure!((cut.sequence == 0) == (cut.head == Hash32([0; 32])), "invalid cut head");
        ensure!(!self.cuts.contains_key(&cut.stream), "stream already has a signed cut");
        Ok(())
    }

    fn apply(&mut self, hash: Hash32, change: &Control, admissions: BTreeMap<UserId, Hash32>) {
        self.head = Some(hash);
        match change {
            Control::Bootstrap(bootstrap) => {
                self.bootstrap = Some(bootstrap.clone());
                self.authority = Some(AuthorityEpoch { device: bootstrap.authority, epoch: 1 });
            }
            Control::BindPrincipal { user, user_row } => {
                self.bindings.insert(*user, user_row.clone());
            }
            Control::SetPolicy { policy, cuts } => {
                self.apply_policy(policy, cuts, admissions);
            }
            Control::SetMemberAccess { user, grants, policies, operation, .. } => {
                self.access_operations.extend(*operation);
                self.member_grants.insert(*user, (admissions[user], grants.clone()));
                self.apply_policy_set(policies, &admissions);
            }
            Control::SetMemberRoles { members, policies, operation, .. } => {
                self.access_operations.insert(*operation);
                for member in members {
                    self.member_grants.insert(member.user, (admissions[&member.user], member.grants.clone()));
                }
                self.apply_policy_set(policies, &admissions);
            }
            Control::MergeAgentAliases { into, from, operation } => {
                self.access_operations.insert(*operation);
                for (target, _) in self.agent_aliases.values_mut() {
                    if from.contains(target) {
                        target.clone_from(into);
                    }
                }
                for source in from {
                    self.agent_aliases.insert(source.clone(), (into.clone(), hash));
                    self.retired_agents.insert(source.clone(), hash);
                }
            }
            Control::EraseAccount { user, admission } => {
                self.account_erasures.insert((*user, *admission));
            }
            Control::RetireAgent { member } => {
                self.retired_agents.insert(member.clone(), hash);
            }
            Control::AdvanceAuthority(next) => self.authority = Some(*next),
            Control::PinBaselineBatch(batch) => {
                self.baseline_batches.insert(*batch, self.authority.expect("validated authority"));
            }
            Control::Backup(_) => unreachable!("witnessed backup changes use signed replay"),
            Control::ResolveStream(cut) => {
                self.cuts.insert(cut.stream.clone(), cut.clone());
            }
        }
    }

    fn apply_policy_set(&mut self, policies: &[PolicyUpdate], admissions: &BTreeMap<UserId, Hash32>) {
        for PolicyUpdate { policy, cuts } in policies {
            let scope_admissions = policy.grants.keys().map(|user| (*user, admissions[user])).collect();
            self.apply_policy(policy, cuts, scope_admissions);
        }
    }

    fn apply_policy(&mut self, policy: &ScopePolicy, cuts: &[ScopeCut], admissions: BTreeMap<UserId, Hash32>) {
        self.policies.insert(policy.address.clone(), policy.clone());
        self.edit_admissions.entry((policy.address.clone(), policy.epoch)).or_default().extend(
            admissions.iter().filter_map(|(user, admission)| {
                (policy.grants[user] == ScopeRight::Edit).then_some((*user, *admission))
            }),
        );
        self.grant_admissions.insert(policy.address.clone(), admissions);
        self.cuts.extend(cuts.iter().map(|cut| (cut.stream.clone(), cut.clone())));
    }
}

// All four app tables in the control format have two-byte varints and 32-character IDs.
// Check the entire ID, including its footer, without adding a dependency to the identity crate.
fn check_app_id(id: &str, table: u32) -> Result<()> {
    const ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
    ensure!(id.len() == 32, "invalid control row ID length");
    let mut bytes = [0u8; 20];
    for (i, chunk) in id.as_bytes().chunks_exact(8).enumerate() {
        let mut word = 0u64;
        for character in chunk {
            let digit =
                ALPHABET.iter().position(|c| c == character).ok_or_else(|| anyhow!("invalid control row ID"))?;
            word = (word << 5) | digit as u64;
        }
        bytes[i * 5..(i + 1) * 5].copy_from_slice(&word.to_be_bytes()[3..]);
    }
    ensure!(bytes[..2] == [(table as u8 & 0x7f) | 0x80, (table >> 7) as u8], "control row ID belongs to another table");
    let (a, b) = bytes[..18].iter().fold((0u16, 0u16), |(a, b), byte| {
        let a = (a + u16::from(*byte)) % 255;
        (a, (a + b) % 255)
    });
    ensure!(bytes[18..] == [a as u8, b as u8], "invalid control row ID footer");
    Ok(())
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
        origin: Option<Origin>,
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
    /// Changes nothing: it follows up to `MAX_PARENTS` heads, so the entry after it can follow
    /// more (`State::follow_all`). Any member's device signs one, and the words sign one before a
    /// recovery. A version that does not know it reads it as `Unknown`, which also changes nothing.
    Merge,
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
    /// A v2 control has no legacy membership effect.
    pub control: Option<ControlRecord>,
    witnessed: bool,
    pub(crate) receipt: Option<(SignPub, ControlReceipt)>,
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
    /// Signs an entry of `workspace`, after `parents`, with `key`. A parent named twice is named
    /// once. More than `MAX_PARENTS` are all kept, and every device refuses the entry: cutting one
    /// would make the entry concurrent with it. A writer passes `State::follow_all`'s parents, which
    /// always fit.
    pub fn sign(
        workspace: Option<WorkspaceId>,
        parents: Vec<Hash32>,
        at_ms: u64,
        body: &Body,
        key: &impl Signs,
    ) -> SignedEntry {
        Self::sign_wire(
            Wire {
                format: FORMAT,
                workspace,
                parents,
                signer: key.signer(),
                at_ms,
                body: postcard::to_stdvec(body).expect("serialises"),
            },
            key,
        )
    }

    pub fn sign_control(
        workspace: WorkspaceId,
        parents: Vec<Hash32>,
        at_ms: u64,
        control: &ControlRecord,
        key: &DeviceKeys,
    ) -> SignedEntry {
        Self::sign_wire(
            Wire {
                format: control.change.format(),
                workspace: Some(workspace),
                parents,
                signer: key.signer(),
                at_ms,
                body: postcard::to_stdvec(control).expect("serialises"),
            },
            key,
        )
    }

    /// A format barrier signed by the current authority. A V2 reader that accepts
    /// upgrade signals only from its pinned device also stops before the owner opt-in.
    pub fn sign_backup_upgrade(
        workspace: WorkspaceId,
        parents: Vec<Hash32>,
        at_ms: u64,
        key: &DeviceKeys,
    ) -> SignedEntry {
        Self::sign_wire(
            Wire {
                format: BACKUP_FORMAT,
                workspace: Some(workspace),
                parents,
                signer: key.signer(),
                at_ms,
                body: BACKUP_UPGRADE_BODY.to_vec(),
            },
            key,
        )
    }

    pub fn sign_witnessed_control(
        workspace: WorkspaceId,
        parents: Vec<Hash32>,
        at_ms: u64,
        control: &ControlRecord,
        key: &impl Signs,
    ) -> Result<SignedEntry> {
        let control = WitnessedControlRecord::try_from(control.clone())?;
        Ok(Self::sign_wire(
            Wire {
                format: BACKUP_FORMAT,
                workspace: Some(workspace),
                parents,
                signer: key.signer(),
                at_ms,
                body: postcard::to_stdvec(&control)?,
            },
            key,
        ))
    }

    /// Receipts travel separately so they can arrive before or after the signed successor.
    /// The key carried here authenticates bytes only. Replay checks the owner-approved pin.
    pub fn from_backup_receipt(key: SignPub, receipt: ControlReceipt) -> Result<Self> {
        receipt.verify(key)?;
        let sig = receipt.signature;
        let mut bytes = RECEIPT_PREFIX.to_vec();
        bytes.extend(postcard::to_stdvec(&(key, receipt))?);
        Ok(Self { bytes, sig })
    }

    fn sign_wire(mut wire: Wire, key: &impl Signs) -> SignedEntry {
        let mut named = BTreeSet::new();
        wire.parents.retain(|p| named.insert(*p));
        let bytes = postcard::to_stdvec(&wire).expect("serialises");
        SignedEntry { sig: key.sign_entry(&bytes), bytes }
    }

    pub fn hash(&self) -> Hash32 {
        Hash32::of(&self.bytes)
    }

    /// The entry, if its signer signed it. An entry of a later format, or of a kind this version
    /// does not know, reads as `Body::Unknown`. V2 controls have an exact canonical encoding.
    /// One naming a parent twice, or more than `MAX_PARENTS`, is refused before anything else
    /// looks at it, so no single entry can make replay slow.
    pub fn open(&self) -> Result<Entry> {
        if let Some(bytes) = self.bytes.strip_prefix(RECEIPT_PREFIX) {
            let ((key, receipt), rest) = postcard::take_from_bytes::<(SignPub, ControlReceipt)>(bytes)?;
            ensure!(
                rest.is_empty() && self.sig == receipt.signature && postcard::to_stdvec(&(key, &receipt))? == bytes,
                "invalid backup receipt envelope"
            );
            receipt.verify(key)?;
            return Ok(Entry {
                workspace: Some(receipt.workspace),
                parents: vec![],
                signer: Signer::Person(UserId(key)),
                at_ms: receipt.at_ms,
                body: Body::Merge,
                control: None,
                witnessed: false,
                receipt: Some((key, receipt)),
            });
        }
        SignedEntry::read(self.verified()?)
    }

    /// The entry's fields, if its signer signed them.
    fn verified(&self) -> Result<Wire> {
        let wire: Wire = postcard::from_bytes(&self.bytes)?;
        wire.signer.key().verify(Domain::LogEntry, &self.bytes, &self.sig)?;
        let recognized_backup = wire.format == BACKUP_FORMAT
            && (wire.body == BACKUP_UPGRADE_BODY
                || matches!(postcard::take_from_bytes::<WitnessedControlRecord>(&wire.body), Ok((_, []))));
        if matches!(
            wire.format,
            CONTROL_FORMAT | ACCESS_FORMAT | BULK_ROLE_FORMAT | ACCOUNT_ERASURE_FORMAT | AGENT_ALIAS_FORMAT
        ) || recognized_backup
        {
            ensure!(postcard::to_stdvec(&wire)? == self.bytes, "noncanonical control envelope");
        }
        Ok(wire)
    }

    /// The entry from fields whose signature holds.
    fn read(wire: Wire) -> Result<Entry> {
        if wire.parents.len() > MAX_PARENTS {
            return Err(anyhow!("an entry with more than {MAX_PARENTS} parents"));
        }
        if wire.parents.iter().collect::<BTreeSet<_>>().len() != wire.parents.len() {
            return Err(anyhow!("an entry naming a parent twice"));
        }
        let (body, control) = match wire.format {
            CONTROL_FORMAT | ACCESS_FORMAT | BULK_ROLE_FORMAT | ACCOUNT_ERASURE_FORMAT | AGENT_ALIAS_FORMAT => {
                let control: ControlRecord = postcard::from_bytes(&wire.body)?;
                ensure!(control.change.format() == wire.format, "control is in the wrong format");
                ensure!(postcard::to_stdvec(&control)? == wire.body, "noncanonical control body");
                let body = match &control.change {
                    Control::SetMemberAccess { user, role: Some(role), .. } => {
                        Body::SetRole { user: *user, role: *role }
                    }
                    // Mark this as a membership change for callers that only need to
                    // distinguish role changes from merges. Replay uses the whole control.
                    Control::SetMemberRoles { members, role, .. } => {
                        let first = members.first().context("empty signed role batch")?;
                        ensure!(members.len() <= MAX_BULK_ROLES, "signed role batch exceeds member limit");
                        Body::SetRole { user: first.user, role: *role }
                    }
                    _ => Body::Merge,
                };
                (body, Some(control))
            }
            BACKUP_FORMAT if wire.body == BACKUP_UPGRADE_BODY && matches!(wire.signer, Signer::Device(_)) => {
                (Body::Merge, None)
            }
            BACKUP_FORMAT => match postcard::take_from_bytes::<WitnessedControlRecord>(&wire.body) {
                Ok((control, [])) if postcard::to_stdvec(&control)? == wire.body => (Body::Merge, Some(control.into())),
                _ => (Body::Unknown { must_update: true }, None),
            },
            0..=FORMAT => (postcard::from_bytes(&wire.body).unwrap_or(Body::Unknown { must_update: false }), None),
            _ => (Body::Unknown { must_update: true }, None),
        };
        Ok(Entry {
            workspace: wire.workspace,
            parents: wire.parents,
            signer: wire.signer,
            at_ms: wire.at_ms,
            body,
            control,
            witnessed: wire.format == BACKUP_FORMAT,
            receipt: None,
        })
    }
}

/// Where a workspace's rows were when its log began: the app's row for the workspace, and the device
/// number in the clock readings of that row's creation. For a workspace moved in from the hosted
/// app, that number is the import's own (made from the export file's digest), so two devices that
/// moved in two exports of one workspace carry two numbers, and sync refuses the second (KOB-298).
/// Pinned with the first entry, so no one changes it later.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct Origin {
    pub row: String,
    pub clock: u64,
}

/// A new workspace's first entry: the owner, signing with the user key their words make, their
/// first device, and where the workspace's rows came from.
pub fn genesis(
    name: &str,
    owner: &UserKeys,
    owner_name: &str,
    device: SignedCard,
    at_ms: u64,
    license: Option<License>,
    origin: Option<Origin>,
) -> SignedEntry {
    let card = UserCard { user: owner.id(), name: owner_name.into() };
    let body = Body::Genesis { name: name.into(), owner: card, device, license, origin };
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
    /// The signed creation time of that membership.
    pub admitted_at_ms: u64,
    /// The entry since which they have been an owner or admin without a break, if they are one.
    /// What they do as one must follow it, so nothing signed before a promotion counts after it.
    pub admin_since: Option<Hash32>,
    /// The entry that made them an owner, if they are one; what they do as one must follow it.
    pub owner_since: Option<Hash32>,
}

impl Member {
    /// The entry their standing dates from: when they became what they are now.
    fn since(&self) -> Hash32 {
        match self.role {
            Role::Owner => self.owner_since,
            Role::Admin => self.admin_since,
            Role::Member | Role::Guest => None,
        }
        .unwrap_or(self.admitted_by)
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Device {
    pub card: DeviceCard,
    /// The entry that enrolled it. Everything it signs must follow it.
    pub enrolled_by: Hash32,
    /// Removed on its own, or with its person. A removed device never comes back: its person
    /// enrols a new one.
    pub removed: bool,
    /// The removal in effect, if removed: what someone who must know the removal had seen
    /// (krnl-sync's fresh keys) checks for, since a removal voided later may have let the device
    /// back in for a while.
    pub removed_by: Option<Hash32>,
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

/// What a new entry follows: `State::follow_all`.
#[derive(Clone, Debug)]
pub struct Following {
    /// Merge entries to keep before the new entry; none unless the log has more than `MAX_PARENTS`
    /// heads.
    pub merges: Vec<SignedEntry>,
    /// The new entry's parents, at most `MAX_PARENTS`.
    pub parents: Vec<Hash32>,
}

/// The replayed log.
#[derive(Clone, Debug)]
pub struct State {
    pub workspace: WorkspaceId,
    pub name: String,
    /// The license the first entry carries, if any. Nothing checks it yet.
    pub license: Option<License>,
    /// Where the workspace's rows came from, as the first entry says.
    pub origin: Option<Origin>,
    pub members: BTreeMap<UserId, Member>,
    pub devices: BTreeMap<DeviceId, Device>,
    pub invites: BTreeMap<SignPub, InviteState>,
    pub cuts: BTreeMap<(DeviceId, Vec<u8>), Cut>,
    membership_cuts: BTreeMap<(DeviceId, Vec<u8>), Vec<Cut>>,
    witnessed_device_removals: BTreeSet<DeviceId>,
    pub controls: Controls,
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

    /// What a new entry by `key` at `at_ms` follows so that it follows every entry this device has:
    /// the heads, or, when there are more than `MAX_PARENTS`, merge entries signed by `key` that
    /// each follow at most `MAX_PARENTS` of them, as many rounds as it takes. Keep the merges
    /// (they are entries like any other) before the entry that names them.
    ///
    /// Each merge also names the entries its signer must have seen for it to count: the entry that
    /// let its person in, and its device's enrolment. So no merge is refused when those are heads
    /// that fall in another merge's share (review-295 fix-check).
    ///
    /// Entries still waiting for their parents are not followed, and must not be: what they do cannot
    /// be known until the parents arrive, and someone being removed could sign one naming a parent
    /// nobody holds, so a removal that followed it would wait on every device for ever and never take
    /// effect. A waiting entry counts as not seen, as one that has not arrived does. So a removal signed
    /// while the removed person's entry waits voids that entry once its parents arrive; sync closes
    /// that case by fetching the missing parents, with a time limit, before a removal is signed, and
    /// only then calling this (KOB-369, review-295 fix-check).
    pub fn follow_all(&self, key: &impl Signs, at_ms: u64) -> Following {
        let (device, user) = match key.signer() {
            Signer::Device(d) => {
                let device = self.devices.get(&d);
                (device, device.map(|d| d.card.user))
            }
            Signer::Person(u) => (None, Some(u)),
        };
        let mut seen: Vec<Hash32> = device.map(|d| d.enrolled_by).into_iter().collect();
        seen.extend(user.and_then(|u| self.members.get(&u)).map(|m| m.admitted_by));
        seen.sort();
        seen.dedup();
        let room = MAX_PARENTS - seen.len();
        let mut merges = Vec::new();
        let mut parents = self.heads.clone();
        while parents.len() > MAX_PARENTS {
            parents = parents
                .chunks(room)
                .map(|chunk| {
                    let named = seen.iter().chain(chunk).copied().collect();
                    let merge = SignedEntry::sign(Some(self.workspace), named, at_ms, &Body::Merge, key);
                    let hash = merge.hash();
                    merges.push(merge);
                    hash
                })
                .collect();
        }
        Following { merges, parents }
    }

    /// All distinct accepted membership cuts for this stream. V2 intersects their exact prefixes.
    pub fn membership_cuts(&self, device: DeviceId, stream: Vec<u8>) -> &[Cut] {
        self.membership_cuts.get(&(device, stream)).map(Vec::as_slice).unwrap_or_default()
    }

    /// Receipted backup removals carry stream cuts in the signed control chain.
    pub fn witnessed_device_removal(&self, device: &DeviceId) -> bool {
        self.witnessed_device_removals.contains(device)
    }

    /// Whether this version understands enough of the log to act on it.
    pub fn up_to_date(&self) -> bool {
        self.too_new.is_empty()
    }

    /// The pinned workspace policy usable at this frontier, if it is understood and unambiguous.
    pub fn shared_controls(&self) -> Option<&Controls> {
        let controls = &self.controls;
        (self.up_to_date()
            && controls.fork.is_empty()
            && controls.bootstrap.as_ref().is_some_and(|b| b.protocol_floor <= CONTROL_FORMAT))
        .then_some(controls)
    }

    /// A live signed principal bound to a single app user row. The caller still verifies that
    /// this precise row exists in the admitted app store before activating shared writes.
    pub fn shared_principal(&self, device: &DeviceId) -> Option<(UserId, &str)> {
        let (device, _) = self.live_device(device)?;
        let user = device.card.user;
        Some((user, self.shared_controls()?.bindings.get(&user)?.as_str()))
    }

    /// The historical streams a policy change must cut to retire edit grants.
    pub fn retiring_edit_streams(&self, policy: &ScopePolicy) -> Vec<CutStream> {
        let admissions = policy
            .grants
            .keys()
            .filter_map(|user| self.member(user).map(|member| (*user, member.admitted_by)))
            .collect();
        self.controls.retiring_edit_streams(self, policy, &admissions).collect()
    }

    /// A device's read or edit right at this frontier. A later admission needs a fresh grant.
    pub fn scope_right(&self, device: &DeviceId, address: &PolicyAddress, epoch: u64) -> Option<ScopeRight> {
        let (device, member) = self.live_device(device)?;
        let controls = self.shared_controls()?;
        let policy = controls.policies.get(address).filter(|p| p.epoch == epoch)?;
        let user = &device.card.user;
        (controls.grant_admissions.get(address)?.get(user) == Some(&member.admitted_by))
            .then(|| policy.grants.get(user).copied())
            .flatten()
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
    // Copies of one entry have its bytes, so its hash, and differ only in their signatures. The
    // copy whose signature holds is the one that counts; with none, the copy with the lowest
    // signature bytes says why it is refused. So the same entries make the same state, refusals
    // and their words included, whatever order they came in (review-268 fix-check, N8).
    let mut copies: BTreeMap<Hash32, Vec<&SignedEntry>> = BTreeMap::new();
    for e in entries {
        copies.entry(e.hash()).or_default().push(e);
    }
    let mut opened: BTreeMap<Hash32, Entry> = BTreeMap::new();
    let mut refused = Vec::new();
    for (hash, mut copies) in copies {
        copies.sort_by_key(|c| c.sig.0);
        let mut why = None;
        let read = copies.iter().find_map(|c| {
            if c.bytes.starts_with(RECEIPT_PREFIX) {
                return match c.open() {
                    Ok(entry) => Some(Ok(entry)),
                    Err(err) => {
                        why.get_or_insert(err);
                        None
                    }
                };
            }
            match c.verified() {
                Ok(wire) => Some(SignedEntry::read(wire)),
                Err(err) => {
                    why.get_or_insert(err);
                    None
                }
            }
        });
        match read.unwrap_or_else(|| Err(why.expect("every hash has a copy"))) {
            Ok(entry) => {
                opened.insert(hash, entry);
            }
            Err(err) => refused.push((hash, format!("unreadable or not signed by its signer: {err}"))),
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
    let witnesses: Vec<_> = opened
        .iter()
        .filter(|(_, e)| e.receipt.as_ref().is_some_and(|(_, receipt)| keep.contains_key(&receipt.successor)))
        .map(|(h, e)| (*h, e.clone()))
        .collect();
    keep.extend(witnesses);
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
        || device.card.device.0 == owner.user.0
        || device.check().is_err()
    {
        return Err(anyhow!("the first entry is malformed"));
    }
    let (mut state, mut ancestors) = replay_with_backup(workspace, opened);
    if !opened.values().any(is_access_role) {
        return Ok(state);
    }
    // A role from a combined record must never take effect by itself. Membership replay
    // may provisionally use it to resolve authority at a descendant. Recheck those descendants
    // after masking the refused ancestor before deciding whether they too must be masked.
    let mut filtered = None;
    let mut refused = BTreeMap::new();
    let mut forks = BTreeSet::new();
    loop {
        forks.extend(state.controls.fork.iter().copied());
        let rejected: BTreeMap<_, _> = state
            .refused
            .iter()
            .filter(|(hash, _)| !refused.contains_key(hash) && opened.get(hash).is_some_and(is_access_role))
            .cloned()
            .collect();
        if rejected.is_empty() {
            state.refused.extend(refused);
            state.controls.fork = forks.into_iter().collect();
            return Ok(state);
        }
        let filtered = filtered.get_or_insert_with(|| opened.clone());
        for (hash, reason) in &rejected {
            if ancestors[hash].iter().any(|parent| rejected.contains_key(parent)) {
                continue;
            }
            let entry = filtered.get_mut(hash).expect("rejected combined entry is known");
            entry.body = Body::Merge;
            entry.control = None;
            refused.insert(*hash, reason.clone());
        }
        (state, ancestors) = replay_with_backup(workspace, filtered);
    }
}

fn is_access_role(entry: &Entry) -> bool {
    matches!(
        entry.control.as_ref().map(|control| &control.change),
        Some(Control::SetMemberAccess { role: Some(_), .. } | Control::SetMemberRoles { .. })
    )
}

fn replay_with_backup(
    workspace: &WorkspaceId,
    opened: &BTreeMap<Hash32, Entry>,
) -> (State, BTreeMap<Hash32, BTreeSet<Hash32>>) {
    let mut graph = Graph::new(workspace, opened);
    loop {
        graph.activation = graph.verified_activation();
        let (mut state, authorities) = replay_graph(&mut graph);
        let terminal = state.controls.backup.as_ref().filter(|w| !w.enabled()).map(|w| w.receipt.successor);
        let Some(terminal) = terminal.filter(|hash| Some(*hash) == state.controls.head && graph.after_terminal(hash))
        else {
            return (state, graph.ancestors);
        };
        // An accepted terminal freezes the old epoch. Its descendants are replayed
        // from this membership, including devices changed by witnessed controls.
        // A descendant temporarily refused in the old epoch gets checked afresh.
        state.refused.retain(|(hash, _)| !graph.follows(hash, &terminal));
        state.unknown.retain(|hash| !graph.follows(hash, &terminal));
        state.too_new.retain(|hash| !graph.follows(hash, &terminal));
        graph.terminal = Some(Terminal { hash: terminal, state, authorities });
    }
}

fn replay_graph(graph: &mut Graph<'_>) -> (State, Vec<(Hash32, DeviceId)>) {
    let (run, voided) = settle_membership(graph);
    run.into_state(graph, voided)
}

fn settle_membership(graph: &mut Graph<'_>) -> (Run, BTreeMap<Hash32, String>) {
    graph.rank();
    let candidates = &graph.candidates;

    // Step 2: settle the entries that may take rights away, highest standing first. Each is checked
    // against the log without the voided entries and without the ones not settled yet that its
    // author had not seen, so a lower one cannot get in first. If one that stood has no effect in
    // the end, or one that did not stand takes effect, the settling runs again with that one
    // dropped (voided) or made to stand. A pair that cannot both take effect is dropped whole.
    // Each entry moves at most twice, so this ends.
    let mut how: BTreeMap<Hash32, Settle> = candidates.iter().map(|h| (*h, Settle::Check)).collect();
    loop {
        let mut voided: BTreeMap<Hash32, String> = how
            .iter()
            .filter(|(_, s)| **s == Settle::Drop)
            .map(|(h, _)| {
                (*h, "void: a removal or role change that cannot be settled with those made at the same time".into())
            })
            .collect();
        let mut stood: BTreeSet<Hash32> = BTreeSet::new();
        for (i, r) in candidates.iter().enumerate() {
            if voided.contains_key(r) {
                continue;
            }
            let unseen: BTreeSet<Hash32> =
                candidates[i + 1..].iter().copied().filter(|h| !graph.follows(r, h)).collect();
            let run = graph.run(|h| voided.contains_key(h) || unseen.contains(h));
            if !run.took.contains(r) && how[r] != Settle::Force {
                continue;
            }
            stood.insert(*r);
            for target in graph.targets(r) {
                for e in graph.concurrent_by(&target, r) {
                    // Spared: an entry by someone of strictly higher standing, and the other half
                    // of a pair, which takes effect too. Anything else by the person or device
                    // losing rights is void, at equal standing too.
                    let spared = graph.higher(&e, r) || graph.partners.get(r).is_some_and(|p| p.contains(&e));
                    if !spared && graph.voids(&target, &e) {
                        let why = format!("void: concurrent with {} taking its author's rights away", r.short());
                        voided.entry(e).or_insert(why);
                    }
                }
            }
        }
        // Step 3.
        let last = graph.run(|h| voided.contains_key(h));
        let mut moved = false;
        for r in candidates {
            let next = match (how[r], stood.contains(r), last.took.contains(r), last.fell.contains(r)) {
                (Settle::Drop, ..) => continue,
                (_, _, _, true) | (_, true, false, _) => Settle::Drop,
                (Settle::Check, false, true, _) => Settle::Force,
                _ => continue,
            };
            how.insert(*r, next);
            moved = true;
        }
        if !moved {
            return (last, voided);
        }
    }
}

/// How an entry's author stood where they wrote it, in the log as they had seen it: the person they
/// were in it as, their role, and the entry they have held it since (None if they were not in).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Standing {
    user: Option<UserId>,
    role: Role,
    since: Option<Hash32>,
}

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

#[derive(Clone)]
struct Terminal {
    hash: Hash32,
    state: State,
    authorities: Vec<(Hash32, DeviceId)>,
}

/// The entries in one order, with their ancestors and what can be checked once.
struct Graph<'a> {
    workspace: WorkspaceId,
    opened: &'a BTreeMap<Hash32, Entry>,
    order: Vec<Hash32>,
    ancestors: BTreeMap<Hash32, BTreeSet<Hash32>>,
    waiting: Vec<Hash32>,
    activation: Option<Hash32>,
    terminal: Option<Terminal>,
    receipts: BTreeMap<Hash32, Vec<(SignPub, ControlReceipt)>>,
    /// Signatures inside entries (device cards, joins), checked once per replay however many runs
    /// settling takes. They depend on nothing else in the log.
    sound: BTreeMap<Hash32, Result<(), String>>,
    /// Whose each device says it is, from every sound card for it, to find a person's entries. An
    /// honest device names one person; one whose cards name several counts as each of them, so
    /// none of its entries escapes a removal of any of them.
    owner_of: BTreeMap<DeviceId, BTreeSet<UserId>>,
    /// Each entry's place in `order`.
    place: BTreeMap<Hash32, usize>,
    /// The entries that may take rights away, highest standing first (see `rank`).
    candidates: Vec<Hash32>,
    /// How each of them stood where it was written.
    standing: BTreeMap<Hash32, Standing>,
    /// Of them, those that take rights away as their author saw the log: every removal, and a
    /// change to a lower role.
    takes: BTreeSet<Hash32>,
    /// For each of them, the other halves of its pairs (see `pair`).
    partners: BTreeMap<Hash32, BTreeSet<Hash32>>,
    /// What each sound card's sealing key comes down to (`KemPub::effective`), worked out once.
    sealing: BTreeMap<[u8; 32], Option<[u8; 32]>>,
}

impl<'a> Graph<'a> {
    /// Parents before children; among entries ready together, earlier author time, then lower hash.
    fn new(workspace: &WorkspaceId, opened: &'a BTreeMap<Hash32, Entry>) -> Graph<'a> {
        let ours: BTreeMap<&Hash32, &Entry> = opened
            .iter()
            .filter(|(h, e)| e.receipt.is_none() && (*h == &workspace.0 || e.workspace.as_ref() == Some(workspace)))
            .collect();
        let mut receipts: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for (key, receipt) in opened.values().filter_map(|e| e.receipt.as_ref()) {
            if &receipt.workspace == workspace {
                receipts.entry(receipt.successor).or_default().push((*key, receipt.clone()));
            }
        }
        // Each entry waits for its distinct parents, counted down as each is placed.
        let mut children: BTreeMap<Hash32, Vec<Hash32>> = BTreeMap::new();
        let mut waiting_for: BTreeMap<Hash32, usize> = BTreeMap::new();
        for (h, e) in &ours {
            let parents: BTreeSet<&Hash32> = e.parents.iter().collect();
            waiting_for.insert(**h, parents.len());
            for p in parents {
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
                let left = waiting_for.get_mut(c).expect("counted above");
                *left -= 1;
                if *left == 0 {
                    ready.insert((ours[c].at_ms, *c));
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
        let mut sealing = BTreeMap::new();
        for h in &order {
            let card = match &opened[h].body {
                Body::Genesis { device, .. } | Body::EnrolDevice { device } => device.check().map(|_| device),
                Body::Admit { join } => join.check(workspace).map(|_| &join.device),
                _ => continue,
            };
            if let Ok(card) = &card {
                owner_of.entry(card.card.device).or_insert_with(BTreeSet::new).insert(card.card.user);
                sealing.entry(card.card.kem.0).or_insert_with(|| card.card.kem.effective());
            }
            sound.insert(*h, card.map(|_| ()).map_err(|e| e.to_string()));
        }
        let place = order.iter().enumerate().map(|(i, h)| (*h, i)).collect();
        Graph {
            workspace: *workspace,
            opened,
            order,
            ancestors,
            waiting,
            activation: None,
            terminal: None,
            receipts,
            sound,
            owner_of,
            place,
            candidates: vec![],
            standing: BTreeMap::new(),
            takes: BTreeSet::new(),
            partners: BTreeMap::new(),
            sealing,
        }
    }

    fn after_terminal(&self, hash: &Hash32) -> bool {
        self.terminal.as_ref().is_none_or(|terminal| self.follows(hash, &terminal.hash))
    }

    /// Validate opt-in against its own ancestry. Concurrent legacy mutations cannot
    /// change the founder set or cross the next accepted activation.
    fn verified_activation(&self) -> Option<Hash32> {
        self.order.iter().copied().filter(|hash| self.after_terminal(hash)).find(|hash| {
            let entry = &self.opened[hash];
            let Some(ControlRecord { change: Control::Backup(change), .. }) = &entry.control else { return false };
            let backup::Change::Activate(opt_in) = change.as_ref() else { return false };
            if !self.receipts.get(hash).is_some_and(|receipts| {
                receipts.iter().any(|(key, r)| *key == opt_in.receipt_key && r.kind == ReceiptKind::Activate)
            }) {
                return false;
            }
            let ancestry = &self.ancestors[hash];
            let subset = self
                .opened
                .iter()
                .filter(|(h, e)| {
                    *h == hash
                        || ancestry.contains(h)
                        || e.receipt
                            .as_ref()
                            .is_some_and(|(_, r)| &r.successor == hash || ancestry.contains(&r.successor))
                })
                .map(|(h, e)| (*h, e.clone()))
                .collect();
            let mut historical = Graph::new(&self.workspace, &subset);
            historical.terminal = self.terminal.clone();
            replay_graph(&mut historical).0.controls.backup.is_some_and(|w| w.activation == *hash)
        })
    }

    /// Ranks the entries that may take rights away, from how each author stood in the log as they
    /// had seen it, and finds the pairs among them.
    fn unwitnessed_membership(&self, hash: &Hash32) -> bool {
        self.outside_backup_ancestry(hash)
            && matches!(
                self.opened[hash].body,
                Body::EnrolDevice { .. }
                    | Body::Invite { .. }
                    | Body::Admit { .. }
                    | Body::SetRole { .. }
                    | Body::Remove { .. }
                    | Body::RemoveDevice { .. }
            )
    }

    fn outside_backup_ancestry(&self, hash: &Hash32) -> bool {
        self.activation.is_some_and(|activation| !self.follows(&activation, hash))
    }

    fn rank(&mut self) {
        self.standing.clear();
        self.takes.clear();
        self.partners.clear();
        let candidates: Vec<Hash32> = self
            .order
            .iter()
            .filter(|h| self.after_terminal(h) && !self.unwitnessed_membership(h) && self.targets(h).next().is_some())
            .copied()
            .collect();
        for h in &candidates {
            let (standing, takes) = self.standing_of(h);
            self.standing.insert(*h, standing);
            if takes {
                self.takes.insert(*h);
            }
        }
        let mut partners: BTreeMap<Hash32, BTreeSet<Hash32>> = BTreeMap::new();
        for a in &candidates {
            for b in &candidates {
                if self.pair(a, b) {
                    partners.entry(*a).or_default().insert(*b);
                }
            }
        }
        self.partners = partners;
        // Highest first: the higher role, then the role held since an earlier entry, then the
        // entry's own place. Grants that neither follows rank equal (see `higher`); the order here
        // between them only says which is checked first.
        let key = |h: &Hash32| {
            let s = &self.standing[h];
            (s.role, s.since.map_or(usize::MAX, |g| self.place[&g]), self.place[h])
        };
        let mut sorted = candidates;
        sorted.sort_by_key(key);
        // A person's removal of one of their devices is checked before what it cuts off, so that
        // device's own leaving cannot take its person, and so the removal, out first.
        let mut i = 0;
        while i < sorted.len() {
            match (i + 1..sorted.len()).find(|&j| self.cuts_off(&sorted[j], &sorted[i])) {
                Some(j) => {
                    let r = sorted.remove(j);
                    sorted.insert(i, r);
                }
                None => i += 1,
            }
        }
        self.candidates = sorted;
    }

    /// How `h`'s author stood where they wrote it, from a plain replay of the entries before it,
    /// and whether `h` takes rights away as they saw it.
    fn standing_of(&self, h: &Hash32) -> (Standing, bool) {
        let past = &self.ancestors[h];
        let run = self.run(|e| !past.contains(e));
        let user = run.state.author(&self.opened[h].signer);
        let standing = match user.and_then(|u| run.state.member(&u)) {
            Some(m) => Standing { user, role: m.role, since: Some(m.since()) },
            None => Standing { user: None, role: Role::Guest, since: None },
        };
        let entry = &self.opened[h];
        let takes = match entry.control.as_ref().map(|record| &record.change) {
            Some(Control::SetMemberRoles { members, role, .. }) => members.iter().any(|change| {
                *role > change.before && run.state.member(&change.user).is_some_and(|m| m.role == change.before)
            }),
            _ => match entry.body {
                Body::SetRole { user, role } => run.state.member(&user).is_some_and(|m| role > m.role),
                _ => true,
            },
        };
        (standing, takes)
    }

    /// Whether `a`'s author stood strictly higher than `b`'s, each where they wrote: a higher role,
    /// or the same role held since an entry that `b`'s author's grant follows. Grants neither of
    /// which follows the other stand equal, whatever times they claim, and so do two entries by
    /// the same person, whatever each of their devices had seen.
    fn higher(&self, a: &Hash32, b: &Hash32) -> bool {
        let (Some(sa), Some(sb)) = (self.standing.get(a), self.standing.get(b)) else { return false };
        if self.same_person(a, b) {
            return false;
        }
        match sa.role.cmp(&sb.role) {
            Ordering::Less => true,
            Ordering::Greater => false,
            Ordering::Equal => match (sa.since, sb.since) {
                (Some(x), Some(y)) => x != y && self.follows(&y, &x),
                (Some(_), None) => true,
                (None, _) => false,
            },
        }
    }

    /// Whether the authors of `a` and `b` were in the log as the same person where each wrote. Only
    /// what the log let in counts: a card it refused makes no one the same person as anyone.
    fn same_person(&self, a: &Hash32, b: &Hash32) -> bool {
        let (Some(sa), Some(sb)) = (self.standing.get(a), self.standing.get(b)) else { return false };
        sa.user.is_some() && sa.user == sb.user
    }

    /// Whether `r`, a person's removal of one of their devices, cuts off `e`, a removal or role change
    /// that device made at once (anything but a device removal, which pairs instead). `e` goes with
    /// the device: a stolen laptop's leaving would take its person, and the phone that removed it,
    /// with it.
    fn cuts_off(&self, r: &Hash32, e: &Hash32) -> bool {
        let (Body::RemoveDevice { device, .. }, Signer::Device(signer)) = (&self.opened[r].body, self.opened[e].signer)
        else {
            return false;
        };
        *device == signer
            && !matches!(self.opened[e].body, Body::RemoveDevice { .. })
            && self.same_person(r, e)
            && self.concurrent(r, e)
    }

    /// Whether `target` losing rights voids entry `e` when the two are concurrent.
    fn voids(&self, target: &Target, e: &Hash32) -> bool {
        match (target, &self.opened[e].body) {
            (Target::Removed(_) | Target::Device(_), _) => true,
            (Target::Lowered(_), Body::Invite { .. } | Body::Admit { .. } | Body::SetRole { .. }) => true,
            // Removing one's own device is no owner's or admin's act, so a lower role leaves it.
            (Target::Lowered(user), Body::RemoveDevice { device, .. }) => {
                !self.owner_of.get(device).is_some_and(|users| users.contains(user))
            }
            (Target::Lowered(user), Body::Remove { user: removed, .. }) => removed != user,
            (Target::Lowered(_), _) => false,
        }
    }

    /// Whether `a` and `b` take each other's rights away at once from equal standing: two of a
    /// person's devices removing each other, or two people of equal standing removing or lowering
    /// each other. Both take effect, so neither the times they claim nor which is checked first
    /// picks one. A device's removal and what it cuts off are no pair (see `cuts_off`).
    fn pair(&self, a: &Hash32, b: &Hash32) -> bool {
        !self.cuts_off(a, b)
            && !self.cuts_off(b, a)
            && self.takes.contains(a)
            && self.takes.contains(b)
            && self.concurrent(a, b)
            && !self.higher(a, b)
            && !self.higher(b, a)
            && self.targets(a).any(|target| self.by(&target, b) && self.voids(&target, b))
            && self.targets(b).any(|target| self.by(&target, a) && self.voids(&target, a))
    }

    fn sound(&self, h: &Hash32) -> Result<()> {
        self.sound.get(h).cloned().unwrap_or(Ok(())).map_err(|e| anyhow!(e))
    }

    fn follows(&self, later: &Hash32, earlier: &Hash32) -> bool {
        self.ancestors[later].contains(earlier)
    }

    /// Whose rights entry `r` may take away, if it is a removal or a role change.
    fn targets(&self, r: &Hash32) -> impl Iterator<Item = Target> + '_ {
        let entry = &self.opened[r];
        let (one, members, role) = match entry.control.as_ref().map(|record| &record.change) {
            Some(Control::SetMemberRoles { members, role, .. }) => (None, members.as_slice(), *role),
            _ => {
                let target = match entry.body {
                    Body::Remove { user, .. } => Some(Target::Removed(user)),
                    Body::SetRole { user, .. } => Some(Target::Lowered(user)),
                    Body::RemoveDevice { device, .. } => Some(Target::Device(device)),
                    _ => None,
                };
                (target, &[][..], Role::Guest)
            }
        };
        one.into_iter()
            .chain(members.iter().filter(move |change| change.before < role).map(|change| Target::Lowered(change.user)))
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
        self.order
            .iter()
            .filter(|e| self.after_terminal(e) && self.by(target, e) && self.concurrent(e, r))
            .copied()
            .collect()
    }

    /// Replay in order, leaving out the entries `leave_out` names.
    fn run(&self, leave_out: impl Fn(&Hash32) -> bool) -> Run {
        let Body::Genesis { name, license, origin, .. } = &self.opened[&self.workspace.0].body else {
            unreachable!("checked before")
        };
        let mut state = self.terminal.as_ref().map_or_else(
            || State {
                workspace: self.workspace,
                name: name.clone(),
                license: license.clone(),
                origin: origin.clone(),
                members: BTreeMap::new(),
                devices: BTreeMap::new(),
                invites: BTreeMap::new(),
                cuts: BTreeMap::new(),
                membership_cuts: BTreeMap::new(),
                witnessed_device_removals: BTreeSet::new(),
                controls: Controls::default(),
                removals: BTreeMap::new(),
                heads: vec![],
                refused: vec![],
                waiting: self.waiting.clone(),
                unknown: vec![],
                too_new: vec![],
            },
            |terminal| terminal.state.clone(),
        );
        state.refused.retain(|(hash, _)| self.opened.contains_key(hash));
        state.unknown.retain(|hash| self.opened.contains_key(hash));
        state.too_new.retain(|hash| self.opened.contains_key(hash));
        state.waiting.clone_from(&self.waiting);
        let mut run = Run { state, took: BTreeSet::new(), before: BTreeMap::new(), fell: BTreeSet::new() };
        for h in &self.order {
            if !self.after_terminal(h) || leave_out(h) {
                continue;
            }
            if let Err(why) = run.apply(self, h) {
                run.state.refused.push((*h, why.to_string()));
            }
        }
        run
    }
}

/// What one entry took away: a person's record as it was before, and the devices it removed.
struct Taken {
    members: Vec<(UserId, Member)>,
    devices: Vec<DeviceId>,
}

struct Run {
    state: State,
    /// The removals, leavings and changes to a lower role that took effect.
    took: BTreeSet<Hash32>,
    /// What each of those changed: the person as they were before it (for a removal or a change of
    /// role), and the devices it removed. The other half of a pair is judged as if it had not
    /// happened, so both halves take effect whichever comes first.
    before: BTreeMap<Hash32, Taken>,
    /// Pairs that cannot both take effect, since together they would leave no owner: void, both.
    fell: BTreeSet<Hash32>,
}

impl Run {
    /// The state with what `hash`'s partners took away from its author put back, and those
    /// partners; None if no partner has taken effect.
    fn undo_partners(&self, graph: &Graph, hash: &Hash32) -> Option<(State, Vec<Hash32>)> {
        let mut undid: Vec<Hash32> =
            graph.partners.get(hash)?.iter().filter(|p| self.before.contains_key(p)).copied().collect();
        if undid.is_empty() {
            return None;
        }
        // The latest first, so where two partners changed the same person, the record from before
        // both is the one left.
        undid.sort_by_key(|p| std::cmp::Reverse(graph.place[p]));
        let mut state = self.state.clone();
        for p in &undid {
            let taken = &self.before[p];
            for (user, m) in &taken.members {
                state.members.insert(*user, m.clone());
            }
            for d in &taken.devices {
                let device = state.devices.get_mut(d).expect("removed, so known");
                device.removed = false;
                device.removed_by = None;
            }
        }
        Some((state, undid))
    }

    fn apply(&mut self, graph: &Graph, hash: &Hash32) -> Result<()> {
        let entry = &graph.opened[hash];
        ensure!(!graph.unwitnessed_membership(hash), "membership change requires a backup receipt");
        if entry.control.is_some() && !is_access_role(entry) {
            // The accepted control chain checks each signer's specific causal frontier.
            return Ok(());
        }
        if let Body::Genesis { owner, device, .. } = &entry.body {
            let state = &mut self.state;
            if hash != &state.workspace.0 {
                return Err(anyhow!("a second first entry"));
            }
            let member = Member {
                card: owner.clone(),
                role: Role::Owner,
                removed: false,
                admitted_by: *hash,
                admitted_at_ms: entry.at_ms,
                admin_since: Some(*hash),
                owner_since: Some(*hash),
            };
            state.members.insert(owner.user, member);
            return enrol(graph, state, &device.card, *hash, false);
        }
        let (user, author, enrolled_by, undid) = {
            let undone = self.undo_partners(graph, hash);
            let judge = undone.as_ref().map_or(&self.state, |(s, _)| s);
            let user = judge
                .author(&entry.signer)
                .ok_or_else(|| anyhow!("an entry by someone, or a device, not in the workspace"))?;
            let enrolled_by = match &entry.signer {
                Signer::Device(d) => Some(judge.devices[d].enrolled_by),
                Signer::Person(_) => None,
            };
            (user, judge.members[&user].clone(), enrolled_by, undone.map(|(_, undid)| undid).unwrap_or_default())
        };
        if !graph.follows(hash, &author.admitted_by) {
            return Err(anyhow!("an entry by someone who had not seen their own admission"));
        }
        if enrolled_by.is_some_and(|by| !graph.follows(hash, &by)) {
            return Err(anyhow!("an entry by a device that had not seen its own enrolment"));
        }
        if matches!(entry.signer, Signer::Person(_))
            && !matches!(entry.body, Body::EnrolDevice { .. } | Body::Unknown { .. } | Body::Merge)
        {
            return Err(anyhow!("only a first entry and a recovery are signed with the words"));
        }
        let role = author.role;
        // What someone does as an owner or admin counts only if it follows the entry that made them
        // one, so nothing signed before a promotion takes effect after it.
        let admin = role.can_admin() && author.admin_since.is_some_and(|g| graph.follows(hash, &g));
        let owner = role == Role::Owner && author.owner_since.is_some_and(|g| graph.follows(hash, &g));
        let state = &mut self.state;
        match &entry.body {
            Body::Genesis { .. } => unreachable!("handled above"),
            Body::EnrolDevice { device } => {
                graph.sound(hash)?;
                if device.card.user != user {
                    return Err(anyhow!("a device enrolled by someone other than its owner"));
                }
                enrol(graph, state, &device.card, *hash, matches!(entry.signer, Signer::Person(_)))?;
            }
            Body::Invite { key, role: invited, expires_ms, license } => {
                if !admin {
                    return Err(anyhow!("an invite from someone who was not an owner or admin where they wrote it"));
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
                if !admin {
                    return Err(anyhow!("an admit by someone who was not an owner or admin where they wrote it"));
                }
                if state.devices.keys().any(|d| d.0 == join.user.user.0) {
                    return Err(anyhow!("a person whose key is a device's key"));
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
                enrol(graph, state, &join.device.card, *hash, false)?;
                state.invites.get_mut(&join.invite).expect("checked above").used_by = Some(join.user.user);
                let member = Member {
                    card: join.user.clone(),
                    role: invited,
                    removed: false,
                    admitted_by: *hash,
                    admitted_at_ms: entry.at_ms,
                    admin_since: invited.can_admin().then_some(*hash),
                    owner_since: None,
                };
                state.members.insert(join.user.user, member);
            }
            // TS: hub/convex/members.ts:261 (setRoleFor). A person may change their own role by the
            // same rules, as there.
            Body::SetRole { user: target, role: to } => {
                if !admin {
                    return Err(anyhow!("a role change by someone who was not an owner or admin where they wrote it"));
                }
                let mut previous = Vec::new();
                let mut seen = BTreeSet::new();
                let changes = match entry.control.as_ref().map(|record| &record.change) {
                    Some(Control::SetMemberRoles { members, .. }) => members.as_slice(),
                    _ => &[],
                };
                let mut remember = |target, expected: Option<Role>| {
                    let before = state.member(&target).context("a role change for someone not in")?;
                    ensure!(seen.insert(target), "a role change names the same person twice");
                    ensure!(expected.is_none_or(|role| before.role == role), "a role change has a stale base");
                    ensure!(
                        (*to != Role::Owner && before.role != Role::Owner) || owner,
                        "only an owner makes or unmakes owners"
                    );
                    ensure!(before.role != *to, "a role change to the role they have");
                    previous.push((target, before.clone()));
                    Ok(())
                };
                if changes.is_empty() {
                    remember(*target, None)?;
                } else {
                    for change in changes {
                        remember(change.user, Some(change.before))?;
                    }
                }
                if *to != Role::Owner
                    && previous.iter().any(|(_, member)| member.role == Role::Owner)
                    && state.owners().all(|member| seen.contains(&member.card.user))
                {
                    if !undid.is_empty() {
                        // A pair that together would leave no owner: neither half takes effect.
                        self.fell.extend(undid.iter().copied().chain([*hash]));
                    }
                    return Err(anyhow!("the last owner cannot stop being one"));
                }
                let mut lowered = Vec::new();
                for (target, before) in previous {
                    let member = state.members.get_mut(&target).expect("checked above");
                    let from = before.role;
                    member.role = *to;
                    member.owner_since = (*to == Role::Owner).then_some(*hash);
                    member.admin_since = match (from.can_admin(), to.can_admin()) {
                        (true, true) => member.admin_since,
                        (false, true) => Some(*hash),
                        (_, false) => None,
                    };
                    if *to > from {
                        lowered.push((target, before));
                    }
                }
                if !lowered.is_empty() {
                    self.took.insert(*hash);
                    self.before.insert(*hash, Taken { members: lowered, devices: vec![] });
                }
            }
            // TS: hub/convex/members.ts:285 (removeMemberFor), :296 (leave)
            Body::Remove { user: target, cuts } => {
                let leaving = target == &user;
                if !leaving && !admin {
                    return Err(anyhow!("a removal by someone who was not an owner or admin where they wrote it"));
                }
                let removed = state.member(target).ok_or_else(|| anyhow!("a removal of someone not in"))?.clone();
                if removed.role == Role::Owner {
                    if !leaving && !owner {
                        return Err(anyhow!("only an owner removes an owner"));
                    }
                    if state.owners().count() == 1 {
                        if !undid.is_empty() {
                            // A pair that together would leave no owner: neither half takes effect.
                            self.fell.extend(undid.iter().copied().chain([*hash]));
                        }
                        return Err(anyhow!("the last owner cannot leave or be removed"));
                    }
                }
                check_cuts(state, cuts, |d| d.card.user == *target)?;
                state.members.get_mut(target).expect("checked above").removed = true;
                let mut gone = vec![];
                for (id, d) in state.devices.iter_mut().filter(|(_, d)| d.card.user == *target && !d.removed) {
                    d.removed = true;
                    d.removed_by = Some(*hash);
                    gone.push(*id);
                }
                state.removals.entry(*target).or_default().push(*hash);
                keep_cuts(state, cuts, *hash);
                self.took.insert(*hash);
                self.before.insert(*hash, Taken { members: vec![(*target, removed)], devices: gone });
            }
            // Two of a person's devices that remove each other at once are a pair (see
            // `Graph::pair`), so both go: neither can be told from a thief, and the person still
            // has their words.
            Body::RemoveDevice { device, cuts } => {
                let removed = state
                    .devices
                    .get(device)
                    .filter(|d| !d.removed)
                    .ok_or_else(|| anyhow!("a removal of a device not in"))?;
                let own = removed.card.user == user;
                if !own && !admin {
                    return Err(anyhow!(
                        "a removal of someone else's device by someone who was not an owner or admin where they wrote it"
                    ));
                }
                check_cuts(state, cuts, |d| d.card.device == *device)?;
                let gone = state.devices.get_mut(device).expect("checked above");
                gone.removed = true;
                gone.removed_by = Some(*hash);
                keep_cuts(state, cuts, *hash);
                self.took.insert(*hash);
                self.before.insert(*hash, Taken { members: vec![], devices: vec![*device] });
            }
            Body::Unknown { must_update } => {
                state.unknown.push(*hash);
                if *must_update {
                    state.too_new.push(*hash);
                }
            }
            Body::Merge => {}
        }
        Ok(())
    }

    fn into_state(mut self, graph: &Graph, voided: BTreeMap<Hash32, String>) -> (State, Vec<(Hash32, DeviceId)>) {
        let refused: BTreeSet<_> = self.state.refused.iter().map(|(hash, _)| *hash).collect();
        let mut successors = BTreeMap::<_, Vec<_>>::new();
        for hash in graph.order.iter().filter(|hash| graph.after_terminal(hash)) {
            let entry = &graph.opened[hash];
            if let Some(record) = &entry.control {
                if !refused.contains(hash) && !voided.contains_key(hash) {
                    successors.entry(record.predecessor).or_default().push((*hash, entry.signer, record));
                }
            }
        }
        let mut frontiers = BTreeMap::new();
        let mut authorities = graph.terminal.as_ref().map_or_else(Vec::new, |old| old.authorities.clone());
        let mut predecessor = graph.terminal.as_ref().map_or(self.state.workspace.0, |old| old.hash);
        while let Some(candidates) = successors.remove(&predecessor) {
            let mut valid = Vec::new();
            for (hash, signer, record) in candidates {
                if graph.opened[&hash].witnessed {
                    match apply_witnessed(&self.state, graph, hash, record, signer) {
                        Ok(state) => valid.push((hash, &record.change, BTreeMap::new(), Some(state))),
                        Err(why) => self.state.refused.push((hash, why.to_string())),
                    }
                    continue;
                }
                let checked = (|| {
                    ensure!(
                        self.state.controls.backup.as_ref().is_none_or(|w| !w.enabled())
                            && !graph.outside_backup_ancestry(&hash),
                        "control requires a backup receipt"
                    );
                    let Signer::Device(author) = signer else {
                        return Err(anyhow!("control must be signed by a device"));
                    };
                    ensure!(graph.follows(&hash, &record.predecessor), "control does not follow its predecessor");
                    self.state.controls.validate(self.state.workspace, author, record)?;
                    control_admissions(graph, &self.state.controls, &mut frontiers, &hash, author, &record.change)
                })();
                match checked {
                    Ok(admissions) => valid.push((hash, &record.change, admissions, None)),
                    Err(why) => self.state.refused.push((hash, why.to_string())),
                }
            }
            if valid.len() > 1 {
                self.state.controls.fork = valid.iter().map(|(hash, ..)| *hash).collect();
                for (hash, ..) in valid {
                    self.state.refused.push((hash, "forked workspace control".into()));
                }
                break;
            }
            let Some((hash, change, admissions, witnessed)) = valid.pop() else { break };
            let previous_authority = self.state.controls.authority;
            if let Some(mut witnessed) = witnessed {
                witnessed.refused = std::mem::take(&mut self.state.refused);
                self.state = witnessed;
            } else {
                self.state.controls.apply(hash, change, admissions);
            }
            if self.state.controls.authority != previous_authority {
                authorities.push((hash, self.state.controls.authority.expect("applied authority change").device));
            }
            predecessor = hash;
            if self.state.controls.backup.as_ref().is_some_and(|w| !w.enabled() && w.receipt.successor == hash) {
                break;
            }
        }
        self.state.refused.extend(
            successors.into_values().flatten().map(|(hash, ..)| (hash, "control predecessor was not accepted".into())),
        );
        let state = &mut self.state;
        state.refused.extend(voided);
        let required = std::mem::take(&mut state.too_new);
        for hash in required {
            let signer = &graph.opened[&hash].signer;
            if state.author(signer).is_none() {
                continue;
            }
            let authorized = authorities.is_empty()
                || authorities
                    .iter()
                    .rev()
                    .find(|(installed, _)| graph.follows(&hash, installed))
                    .is_some_and(|(_, device)| signer == &Signer::Device(*device));
            if authorized {
                state.too_new.push(hash);
            } else {
                state.refused.push((hash, "required format was not signed by the pinned authority".into()));
            }
        }
        let named: BTreeSet<Hash32> =
            graph.order.iter().flat_map(|h| graph.opened[h].parents.iter().copied()).collect();
        state.heads = graph.order.iter().filter(|h| !named.contains(h)).copied().collect();
        (self.state, authorities)
    }
}

fn control_admissions(
    graph: &Graph<'_>,
    controls: &Controls,
    frontiers: &mut BTreeMap<Vec<Hash32>, State>,
    hash: &Hash32,
    author: DeviceId,
    change: &Control,
) -> Result<BTreeMap<UserId, Hash32>> {
    if let Control::Bootstrap(bootstrap) = change {
        let Body::Genesis { device, origin, .. } = &graph.opened[&graph.workspace.0].body else {
            unreachable!("validated genesis")
        };
        ensure!(author == device.card.device, "bootstrap must be signed by the founding device");
        if let Some(origin) = origin {
            ensure!(origin.row == bootstrap.workspace_row, "bootstrap changes the legacy workspace row");
        }
        return Ok(BTreeMap::new());
    }

    // Cuts and grants describe the membership the authority saw. A concurrent removal may
    // disable a grantee today, but cannot invalidate an unrelated control and its successors.
    let ancestors = &graph.ancestors[hash];
    // A control or merge changes ancestry but leaves membership unchanged. Controls
    // with the same set of membership records share one causal membership replay.
    let membership = ancestors
        .iter()
        .filter(|h| !matches!(graph.opened[h].body, Body::Merge | Body::Unknown { .. }))
        .copied()
        .collect();
    let state = frontiers.entry(membership).or_insert_with(|| {
        if graph.candidates.iter().all(|h| !ancestors.contains(h)) {
            return graph.run(|h| !ancestors.contains(h)).state;
        }
        let subset = ancestors.iter().map(|h| (*h, graph.opened[h].clone())).collect();
        let mut historical = Graph::new(&graph.workspace, &subset);
        historical.terminal = graph.terminal.clone();
        historical.activation = graph.activation;
        if let Some(activation) = graph.activation {
            // The causal subset may omit the activation. Its ancestry remains
            // the same in the full graph, so prefilter excluded changes here.
            historical.ancestors.entry(activation).or_insert_with(|| graph.ancestors[&activation].clone());
        }
        settle_membership(&mut historical).0.state
    });
    ensure!(state.live_device(&author).is_some(), "control author was not enrolled at the frontier");

    let check_cut = |cut: &ScopeCut| {
        ensure!(state.devices.contains_key(&cut.stream.device), "cut does not follow the device's enrolment");
        Ok(())
    };
    let mut admissions = BTreeMap::new();
    match change {
        Control::Bootstrap(_) => unreachable!("handled above"),
        Control::BindPrincipal { user, .. } => {
            ensure!(state.member(user).is_some(), "binding does not follow a live admission");
        }
        Control::SetPolicy { policy, cuts } => {
            admissions = policy_admissions(state, controls, policy, cuts)?;
        }
        Control::SetMemberAccess { user, policies, .. } => {
            let member = state.member(user).context("app grant does not follow a live admission")?;
            admissions.insert(*user, member.admitted_by);
            for PolicyUpdate { policy, cuts } in policies {
                admissions.extend(policy_admissions(state, controls, policy, cuts)?);
            }
        }
        Control::SetMemberRoles { members, policies, .. } => {
            for change in members {
                let member = state.member(&change.user).context("role batch does not follow a live admission")?;
                ensure!(member.role == change.before, "role batch does not follow the signed previous role");
                admissions.insert(change.user, member.admitted_by);
            }
            for PolicyUpdate { policy, cuts } in policies {
                admissions.extend(policy_admissions(state, controls, policy, cuts)?);
            }
        }
        Control::EraseAccount { user, admission } => {
            ensure!(
                state.member(user).is_some_and(|member| member.admitted_by == *admission),
                "account erasure does not follow the target's live admission"
            );
        }
        Control::AdvanceAuthority(next) => {
            ensure!(state.live_device(&next.device).is_some(), "successor is not enrolled at the handoff");
        }
        Control::ResolveStream(cut) => check_cut(cut)?,
        Control::PinBaselineBatch(_) | Control::RetireAgent { .. } | Control::MergeAgentAliases { .. } => {}
        Control::Backup(_) => unreachable!("witnessed backup changes use signed replay"),
    }
    Ok(admissions)
}

/// The native bindings a hosted mutation must commit before a proposal can be published.
pub struct BackupIntent {
    pub kind: ReceiptKind,
    pub backup_id: Hash32,
    pub receipt_key: SignPub,
    pub generation: u64,
    pub owner: UserId,
    pub authority: Option<SignPub>,
    pub checkpoint: Option<backup::CheckpointRef>,
}

/// Check a staged successor against the current signed native frontier before sending it.
pub fn preview_backup(state: &State, history: &[SignedEntry], proposal: &[SignedEntry]) -> Result<BackupIntent> {
    let successor = proposal.last().ok_or_else(|| anyhow!("missing backup successor"))?;
    let hash = successor.hash();
    let entries = history
        .iter()
        .chain(proposal)
        .map(|entry| Ok((entry.hash(), entry.open()?)))
        .collect::<Result<BTreeMap<_, _>>>()?;
    let graph = Graph::new(&state.workspace, &entries);
    let entry = &entries[&hash];
    let record =
        entry.control.as_ref().filter(|_| entry.witnessed).ok_or_else(|| anyhow!("missing witnessed control"))?;
    ensure!(
        state.controls.head == Some(record.predecessor)
            && graph.ancestors.contains_key(&hash)
            && graph.follows(&hash, &record.predecessor),
        "stale or incomplete backup proposal"
    );
    checked_witnessed(state, &graph, hash, record, entry.signer).map(|(_, intent)| intent)
}

fn apply_witnessed(
    state: &State,
    graph: &Graph,
    hash: Hash32,
    record: &ControlRecord,
    signer: Signer,
) -> Result<State> {
    let (mut next, intent) = checked_witnessed(state, graph, hash, record, signer)?;
    let previous = state.controls.backup.as_ref();
    let matches = |(signer, receipt): &&(SignPub, ControlReceipt)| {
        *signer == intent.receipt_key
            && receipt.kind == intent.kind
            && receipt.backup_id == intent.backup_id
            && receipt.predecessor == record.predecessor
            && receipt.generation == intent.generation
            && receipt.authority == intent.authority
            && receipt.checkpoint == intent.checkpoint
    };
    let mut receipts = graph.receipts.get(&hash).into_iter().flatten().filter(matches);
    let (_, receipt) = receipts.next().ok_or_else(|| anyhow!("missing or mismatched backup receipt"))?;
    ensure!(receipts.next().is_none(), "conflicting backup receipts");
    next.controls.head = Some(hash);
    next.controls.backup = Some(Witness {
        owner: intent.owner,
        receipt_key: intent.receipt_key,
        activation: if intent.kind == ReceiptKind::Activate {
            hash
        } else {
            previous.expect("enabled backup").activation
        },
        recovered: intent.kind == ReceiptKind::Recover || previous.is_some_and(|w| w.recovered),
        receipt: receipt.clone(),
    });
    Ok(next)
}

fn checked_witnessed(
    state: &State,
    graph: &Graph,
    hash: Hash32,
    record: &ControlRecord,
    signer: Signer,
) -> Result<(State, BackupIntent)> {
    let current = state.controls.authority.ok_or_else(|| anyhow!("backup requires a pinned authority"))?;
    let witness = state.controls.backup.as_ref().filter(|witness| witness.enabled());
    let eligible = |device: DeviceId| {
        state.live_device(&device).is_some_and(|(d, member)| {
            graph.follows(&hash, &d.enrolled_by) && graph.follows(&hash, &member.admitted_by)
        })
    };
    let mut next = state.clone();
    let (kind, backup_id, key, generation, owner, checkpoint) = match &record.change {
        Control::Backup(change) => match change.as_ref() {
            backup::Change::Activate(opt_in) => {
                ensure!(witness.is_none(), "backup is already active");
                ensure!(
                    state.controls.backup.as_ref().is_none_or(|old| old.receipt.backup_id != opt_in.backup_id),
                    "a disabled backup locator cannot be reused"
                );
                let Signer::Person(owner) = signer else {
                    anyhow::bail!("backup activation must be signed by the owner")
                };
                ensure!(
                    state.members.values().filter(|member| !member.removed).count() == 1
                        && state
                            .member(&owner)
                            .is_some_and(|m| m.role == Role::Owner && graph.follows(&hash, &m.admitted_by))
                        && state.controls.bindings.contains_key(&owner)
                        && eligible(current.device),
                    "backup requires one bound owner and a live authority"
                );
                let bytes = opt_in.acknowledgement_bytes(state.workspace, record.predecessor);
                let mut acknowledged = BTreeSet::new();
                for (device, signature) in &opt_in.acknowledgements {
                    ensure!(
                        eligible(*device) && acknowledged.insert(*device),
                        "invalid backup upgrade acknowledgement"
                    );
                    device.0.verify(Domain::BackupAcknowledgement, &bytes, signature)?;
                }
                ensure!(
                    acknowledged.len() == state.sealing_to().count(),
                    "backup upgrade needs acknowledgement from every live device"
                );
                (ReceiptKind::Activate, opt_in.backup_id, opt_in.receipt_key, 1, owner, None)
            }
            change => {
                let w = witness.ok_or_else(|| anyhow!("backup is not enabled"))?;
                let (kind, checkpoint) = match change {
                    backup::Change::Recover { device, checkpoint, cuts } => {
                        ensure!(signer == Signer::Person(w.owner), "backup recovery must be signed by the owner");
                        ensure!(device.card.user == w.owner, "backup recovery card must belong to the owner");
                        let retired: BTreeSet<_> = state.sealing_to().map(|(device, _)| *device).collect();
                        ensure!(retired.contains(&current.device), "the previous authority is not enrolled");
                        apply_backup_cuts(&mut next, graph, &hash, cuts, &retired)?;
                        device.check()?;
                        enrol(graph, &mut next, &device.card, hash, true)?;
                        for old in retired {
                            let removed = next.devices.get_mut(&old).expect("known live device");
                            removed.removed = true;
                            removed.removed_by = Some(hash);
                            next.witnessed_device_removals.insert(old);
                        }
                        next.controls.authority = Some(AuthorityEpoch {
                            device: device.card.device,
                            epoch: current.epoch.checked_add(1).ok_or_else(|| anyhow!("authority epoch exhausted"))?,
                        });
                        (ReceiptKind::Recover, Some(*checkpoint))
                    }
                    backup::Change::Disable => {
                        ensure!(signer == Signer::Person(w.owner), "backup disable must be signed by the owner");
                        (ReceiptKind::Disable, None)
                    }
                    backup::Change::Enrol(card) => {
                        ensure!(
                            signer == Signer::Device(current.device) && eligible(current.device),
                            "backup membership requires the live authority"
                        );
                        ensure!(card.card.user == w.owner, "backup membership is limited to the owner");
                        card.check()?;
                        enrol(graph, &mut next, &card.card, hash, false)?;
                        (ReceiptKind::Control, None)
                    }
                    backup::Change::Remove { device, cuts } => {
                        ensure!(
                            signer == Signer::Device(current.device) && eligible(current.device),
                            "backup membership requires the live authority"
                        );
                        ensure!(
                            *device != current.device && eligible(*device),
                            "cannot remove the authority or an unknown device"
                        );
                        apply_backup_cuts(&mut next, graph, &hash, cuts, &BTreeSet::from([*device]))?;
                        let removed = next.devices.get_mut(device).expect("known live device");
                        removed.removed = true;
                        removed.removed_by = Some(hash);
                        next.witnessed_device_removals.insert(*device);
                        (ReceiptKind::Control, None)
                    }
                    backup::Change::Activate(_) => unreachable!("handled above"),
                };
                (kind, w.receipt.backup_id, w.receipt_key, w.receipt.generation + 1, w.owner, checkpoint)
            }
        },
        change => {
            let w = witness.ok_or_else(|| anyhow!("backup is not enabled"))?;
            ensure!(
                signer == Signer::Device(current.device) && eligible(current.device),
                "control requires the live authority"
            );
            next.controls.validate(state.workspace, current.device, record)?;
            let mut admissions = BTreeMap::new();
            match change {
                Control::Bootstrap(_) => anyhow::bail!("cannot bootstrap after backup activation"),
                Control::BindPrincipal { user, .. } => {
                    ensure!(*user == w.owner, "backup membership is limited to the owner")
                }
                Control::SetPolicy { policy, cuts } => {
                    for user in policy.grants.keys() {
                        let member = state
                            .member(user)
                            .filter(|m| graph.follows(&hash, &m.admitted_by))
                            .ok_or_else(|| anyhow!("policy grant does not follow a live admission"))?;
                        admissions.insert(*user, member.admitted_by);
                    }
                    for cut in cuts {
                        check_control_cut_device(state, graph, &hash, cut)?;
                    }
                    next.controls.validate_policy_retirements(state, policy, cuts, &admissions)?;
                }
                Control::AdvanceAuthority(authority) => {
                    ensure!(eligible(authority.device), "successor is not enrolled at the handoff")
                }
                Control::ResolveStream(cut) => check_control_cut_device(state, graph, &hash, cut)?,
                Control::PinBaselineBatch(_) => {}
                Control::SetMemberAccess { .. }
                | Control::SetMemberRoles { .. }
                | Control::EraseAccount { .. }
                | Control::MergeAgentAliases { .. }
                | Control::RetireAgent { .. } => {
                    anyhow::bail!("hosted backup does not support combined member changes")
                }
                Control::Backup(_) => unreachable!("handled above"),
            }
            next.controls.apply(hash, change, admissions);
            (ReceiptKind::Control, w.receipt.backup_id, w.receipt_key, w.receipt.generation + 1, w.owner, None)
        }
    };
    let authority = (kind != ReceiptKind::Disable).then(|| next.controls.authority.expect("pinned").device.0);
    Ok((next, BackupIntent { kind, backup_id, receipt_key: key, generation, owner, authority, checkpoint }))
}

fn apply_backup_cuts(
    state: &mut State,
    graph: &Graph,
    hash: &Hash32,
    cuts: &[ScopeCut],
    retired: &BTreeSet<DeviceId>,
) -> Result<()> {
    for cut in cuts {
        ensure!(retired.contains(&cut.stream.device), "backup cut must name a retired device");
        check_control_cut_device(state, graph, hash, cut)?;
        state.controls.check_cut(cut)?;
        state.controls.cuts.insert(cut.stream.clone(), cut.clone());
    }
    Ok(())
}

fn check_control_cut_device(state: &State, graph: &Graph, hash: &Hash32, cut: &ScopeCut) -> Result<()> {
    ensure!(
        state.devices.get(&cut.stream.device).is_some_and(|device| graph.follows(hash, &device.enrolled_by)),
        "cut does not follow the device's enrolment"
    );
    Ok(())
}

fn policy_admissions(
    state: &State,
    controls: &Controls,
    policy: &ScopePolicy,
    cuts: &[ScopeCut],
) -> Result<BTreeMap<UserId, Hash32>> {
    let admissions = policy
        .grants
        .keys()
        .map(|user| {
            let member = state.member(user).context("policy grant does not follow a live admission")?;
            Ok((*user, member.admitted_by))
        })
        .collect::<Result<_>>()?;
    for cut in cuts {
        ensure!(state.devices.contains_key(&cut.stream.device), "cut does not follow the device's enrolment");
    }
    controls.validate_policy_retirements(state, policy, cuts, &admissions)?;
    Ok(admissions)
}

fn enrol(graph: &Graph, state: &mut State, card: &DeviceCard, by: Hash32, by_words: bool) -> Result<()> {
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
    // A sealing key is one device's alone: a card naming another device's, even a removed one's, or
    // a key that comes down to the same, would let that device open what is sealed to this one.
    let effective = |kem: &KemPub| graph.sealing.get(&kem.0).copied().unwrap_or_else(|| kem.effective());
    let key = effective(&card.kem);
    if key.is_none() {
        return Err(anyhow!("a sealing key of small order, whose seals anyone could open"));
    }
    if state.devices.values().any(|d| effective(&d.card.kem) == key) {
        return Err(anyhow!("a device whose sealing key another device has"));
    }
    // A device key is never a person's key, so nothing a person signs passes for a device's act.
    if card.device.0 == card.user.0 || state.members.keys().any(|u| u.0 == card.device.0) {
        return Err(anyhow!("a device whose key is a person's key"));
    }
    state.devices.insert(
        card.device,
        Device { card: card.clone(), enrolled_by: by, removed: false, removed_by: None, by_words },
    );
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

fn keep_cuts(state: &mut State, cuts: &[Cut], removal: Hash32) {
    for cut in cuts {
        let key = (cut.device, cut.stream.clone());
        state.cuts.insert(key.clone(), cut.clone());
        // Legacy replay retains its existing cuts. A v2 removal cannot add evidence for a
        // device already retired by another entry, including an implicitly empty prefix.
        if state.devices[&cut.device].removed_by == Some(removal) {
            let membership = state.membership_cuts.entry(key).or_default();
            if !membership.contains(cut) {
                membership.push(cut.clone());
            }
        }
    }
}

/// People and logs for tests here, in the modules built on the log, and in crates built on this one
/// (feature `testkit`).
#[cfg(any(test, feature = "testkit"))]
pub mod testkit {
    use super::*;
    use crate::crypto::random32;
    use crate::device::DeviceRoot;

    /// A person with one device. The test keeps the user key, which an app would not.
    pub struct Person {
        pub keys: UserKeys,
        pub device: DeviceKeys,
        pub name: &'static str,
    }

    pub fn person(name: &'static str) -> Person {
        Person { keys: UserKeys::create().0, device: new_device(), name }
    }

    pub fn new_device() -> DeviceKeys {
        DeviceKeys::from_root(DeviceRoot::generate())
    }

    pub fn card(p: &Person) -> SignedCard {
        SignedCard::new(&p.device, p.keys.id(), &format!("{}'s laptop", p.name))
    }

    pub struct Log {
        pub ws: WorkspaceId,
        pub entries: Vec<SignedEntry>,
    }

    impl Log {
        pub fn new(owner: &Person) -> Log {
            let g = genesis("KRNL", &owner.keys, owner.name, card(owner), 0, None, None);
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

        /// An entry on `by`'s device, after everything so far (and the merges that takes).
        pub fn add(&mut self, by: &Person, body: Body) -> Hash32 {
            let at = self.entries.len() as u64 * 10;
            let Following { merges, parents } = self.state().follow_all(&by.device, at);
            self.entries.extend(merges);
            self.write(by, parents, at, body)
        }

        /// An entry signed with `parents` exactly as given, which `SignedEntry::sign` would not
        /// make: a parent named twice, or more than `MAX_PARENTS`.
        pub fn write_raw(&mut self, key: &impl Signs, parents: Vec<Hash32>, at_ms: u64, body: &Body) -> SignedEntry {
            let body = postcard::to_stdvec(body).expect("serialises");
            let wire = Wire { format: FORMAT, workspace: Some(self.ws), parents, signer: key.signer(), at_ms, body };
            let bytes = postcard::to_stdvec(&wire).expect("serialises");
            let signed = SignedEntry { sig: key.sign_entry(&bytes), bytes };
            self.entries.push(signed.clone());
            signed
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

        /// An invite and the admit on `admin`'s device, after everything so far (and the merges
        /// that takes).
        pub fn admit(&mut self, admin: &Person, who: &Person, role: Role) -> Hash32 {
            let at = self.entries.len() as u64 * 10;
            let Following { merges, parents } = self.state().follow_all(&admin.device, at);
            self.entries.extend(merges);
            self.admit_after(parents, at, admin, who, role)
        }

        /// An entry above this version's format on `by`, after everything so far: every device
        /// stops acting on the log until its author is removed.
        pub fn add_too_new(&mut self, by: &DeviceKeys) -> Hash32 {
            let at_ms = self.entries.len() as u64 * 10;
            let Following { merges, parents } = self.state().follow_all(by, at_ms);
            self.entries.extend(merges);
            let wire = Wire {
                format: CONTROL_FORMAT + 1,
                workspace: Some(self.ws),
                parents,
                signer: by.signer(),
                at_ms,
                body: vec![],
            };
            let bytes = postcard::to_stdvec(&wire).expect("serialises");
            let signed = SignedEntry { sig: by.sign_entry(&bytes), bytes };
            self.entries.push(signed.clone());
            signed.hash()
        }
    }

    pub fn removal(user: &Person) -> Body {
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
        // Each forged card's keys, clock and endpoint are its own and no other device's, so only the
        // signature can refuse it.
        let victim = new_device();
        let card = DeviceCard::new(&victim, alex.keys.id(), "not mine");
        let sig = alex.device.sign(Domain::DeviceCard, &postcard::to_stdvec(&card).unwrap());
        let squat = log.add(&alex, Body::EnrolDevice { device: SignedCard { card, sig } });
        let mut swapped = SignedCard::new(&victim, alex.keys.id(), "Alex's phone");
        swapped.card.kem = new_device().kem_pub().clone();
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
        // review-268 finding 9: refusals come out the same whatever order the bad entries came in.
        let mut forged2 = log.entries[0].clone();
        forged2.bytes.push(1);
        let one_way = replay(&log.ws, &[log.entries.clone(), vec![forged.clone(), forged2.clone()]].concat()).unwrap();
        let other_way = replay(&log.ws, &[log.entries.clone(), vec![forged2, forged]].concat()).unwrap();
        assert_eq!(one_way.refused, other_way.refused);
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

        let must =
            later(&alex.device, CONTROL_FORMAT + 1, log.state().heads, 900, postcard::to_stdvec(&invite).unwrap());
        log.entries.push(must.clone());
        let s = log.state();
        assert_eq!(s.too_new, vec![must.hash()]);
        assert!(!s.up_to_date(), "even a body it could read, under a format it does not know");

        let stranger = later(&new_device(), CONTROL_FORMAT + 1, log.state().heads, 901, vec![]);
        let with_stranger = replay(&ws, &[log.entries.clone(), vec![stranger]].concat()).unwrap();
        assert_eq!(with_stranger.too_new, vec![must.hash()], "only members can stop a device");

        log.add(&owner, removal(&alex));
        assert!(log.state().up_to_date(), "removing its author lifts it");
    }

    /// review-268 finding 1. Alex's two devices remove each other. The stolen laptop had seen less
    /// of the log: Alex made admin long ago. The phone had seen Alex demoted and made admin again
    /// since. Two devices of one person stand equal whatever each had seen, so both go.
    #[test]
    fn a_persons_devices_stand_equal_whatever_each_had_seen() {
        for laptop_first in [true, false] {
            let (owner, alex) = (person("Rohit"), person("Alex"));
            let mut log = Log::new(&owner);
            log.admit(&owner, &alex, Role::Admin);
            let phone = new_device();
            log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
            let stale = log.state().heads;
            log.add(&owner, Body::SetRole { user: alex.keys.id(), role: Role::Member });
            log.add(&owner, Body::SetRole { user: alex.keys.id(), role: Role::Admin });
            let fresh = log.state().heads;
            let (a, b) = if laptop_first { (1, 900) } else { (900, 1) };
            log.write(&alex, stale, a, Body::RemoveDevice { device: phone.id(), cuts: vec![] });
            log.write_with(&phone, fresh, b, Body::RemoveDevice { device: alex.device.id(), cuts: vec![] });
            let s = same_in_any_order(&log);
            assert!(s.live_device(&alex.device.id()).is_none(), "laptop first: {laptop_first}");
            assert!(s.live_device(&phone.id()).is_none() && is_in(&s, &alex));
        }
    }

    /// review-268 finding 2. A is made admin by an admin, and B by the owner, at once; then A and B
    /// remove each other. Neither was made admin first, so whatever times the four entries claim,
    /// both go.
    #[test]
    fn admins_made_at_once_stand_equal_and_removing_each_other_both_go() {
        let mut outcomes = BTreeSet::new();
        for (pa, pb, ra, rb) in [(1, 900, 1, 900), (900, 1, 1, 900), (1, 900, 900, 1), (900, 1, 900, 1)] {
            let (owner, x, a, b) = (person("Rohit"), person("X"), person("A"), person("B"));
            let mut log = Log::new(&owner);
            log.admit(&owner, &x, Role::Admin);
            log.admit(&owner, &a, Role::Member);
            log.admit(&owner, &b, Role::Member);
            let heads = log.state().heads;
            let made_a = log.write(&x, heads.clone(), pa, Body::SetRole { user: a.keys.id(), role: Role::Admin });
            let made_b = log.write(&owner, heads, pb, Body::SetRole { user: b.keys.id(), role: Role::Admin });
            log.write(&a, vec![made_a, made_b], ra, removal(&b));
            log.write(&b, vec![made_a, made_b], rb, removal(&a));
            let s = same_in_any_order(&log);
            outcomes.insert((is_in(&s, &a), is_in(&s, &b)));
            assert!(is_in(&s, &x) && is_in(&s, &owner));
        }
        assert_eq!(outcomes, BTreeSet::from([(false, false)]));
    }

    /// The last two owners, made owners at once, remove each other at once. Both going would leave
    /// no owner, and neither came first, so neither removal takes effect.
    #[test]
    fn the_last_two_owners_removing_each_other_both_stay() {
        for a_first in [true, false] {
            let (founder, a, b) = (person("Rohit"), person("A"), person("B"));
            let mut log = Log::new(&founder);
            log.admit(&founder, &a, Role::Admin);
            log.admit(&founder, &b, Role::Admin);
            let heads = log.state().heads;
            let made_a =
                log.write(&founder, heads.clone(), 100, Body::SetRole { user: a.keys.id(), role: Role::Owner });
            let made_b = log.write(&founder, heads, 101, Body::SetRole { user: b.keys.id(), role: Role::Owner });
            log.write(&founder, vec![made_a, made_b], 200, removal(&founder));
            let heads = log.state().heads;
            let (x, y) = if a_first { (300, 900) } else { (900, 300) };
            let by_a = log.write(&a, heads.clone(), x, removal(&b));
            let by_b = log.write(&b, heads, y, removal(&a));
            let s = same_in_any_order(&log);
            assert!(is_in(&s, &a) && is_in(&s, &b), "a first: {a_first}");
            assert!(refused(&s, &by_a) && refused(&s, &by_b));
            assert_eq!(s.owners().count(), 2);
        }
    }

    /// review-268 finding 3. An entry signed by the words in a format above this version's stops the
    /// device as any member's would; removing its author lifts it.
    #[test]
    fn a_later_format_entry_signed_by_the_words_stops_the_device_too() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Member);
        let wire = Wire {
            format: CONTROL_FORMAT + 1,
            workspace: Some(log.ws),
            parents: log.state().heads,
            signer: alex.keys.signer(),
            at_ms: 900,
            body: vec![1, 2, 3],
        };
        let bytes = postcard::to_stdvec(&wire).unwrap();
        let later = SignedEntry { sig: alex.keys.sign_entry(&bytes), bytes };
        log.entries.push(later.clone());
        let s = log.state();
        assert_eq!(s.too_new, vec![later.hash()]);
        assert!(!s.up_to_date() && !refused(&s, &later.hash()), "{:?}", s.refused);
        log.add(&owner, removal(&alex));
        assert!(log.state().up_to_date(), "removing its author lifts it");
    }

    /// review-268 finding 4. A member signs a removal, an invite and a role change, holds them back,
    /// and is made an admin meanwhile. None counts, however late they claim to be: what someone does
    /// as an admin must follow the entry that made them one.
    #[test]
    fn nothing_signed_before_a_promotion_counts_after_it() {
        let (owner, alice, bob) = (person("Rohit"), person("Alice"), person("Bob"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alice, Role::Member);
        log.admit(&owner, &bob, Role::Member);
        let before = log.state().heads;
        let removed_bob = log.write(&alice, before.clone(), u64::MAX - 2, removal(&bob));
        let invited = log.write(&alice, before.clone(), u64::MAX - 1, invite_body());
        let raise = Body::SetRole { user: bob.keys.id(), role: Role::Admin };
        let raised = log.write(&alice, before.clone(), u64::MAX, raise);
        let promotion = log.write(&owner, before, 500, Body::SetRole { user: alice.keys.id(), role: Role::Admin });
        let s = same_in_any_order(&log);
        assert!(refused(&s, &removed_bob) && refused(&s, &invited) && refused(&s, &raised), "{:?}", s.refused);
        assert!(is_in(&s, &bob) && s.member(&bob.keys.id()).unwrap().role == Role::Member);
        assert!(!refused(&s, &promotion));
        let after = log.add(&alice, invite_body());
        assert!(!refused(&log.state(), &after), "once she has seen it, she acts as one");
    }

    /// review-268 finding 5. A stolen laptop, before it is removed, enrols another device under its
    /// own sealing key; that card is refused, and so is one reusing the removed laptop's key after.
    /// A sealing key is one device's alone, so nothing sealed to a live device opens on a removed one.
    #[test]
    fn no_card_reuses_another_devices_sealing_key() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Member);
        let alias = |kem: &KemPub| {
            let other = new_device();
            let mut card = DeviceCard::new(&other, alex.keys.id(), "alias");
            card.kem = kem.clone();
            let sig = other.sign(Domain::DeviceCard, &postcard::to_stdvec(&card).unwrap());
            (other, SignedCard { card, sig })
        };
        let (live_alias, card) = alias(alex.device.kem_pub());
        let while_live = log.add(&alex, Body::EnrolDevice { device: card });
        let phone = new_device();
        log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
        log.write_with(&phone, log.state().heads, 900, Body::RemoveDevice { device: alex.device.id(), cuts: vec![] });
        let (dead_alias, card) = alias(alex.device.kem_pub());
        let after = log.write_with(&phone, log.state().heads, 901, Body::EnrolDevice { device: card });
        let s = same_in_any_order(&log);
        assert!(refused(&s, &while_live) && refused(&s, &after), "{:?}", s.refused);
        assert!(!s.devices.contains_key(&live_alias.id()) && !s.devices.contains_key(&dead_alias.id()));
        assert!(s.sealing_to().all(|(_, kem)| kem != alex.device.kem_pub()));
    }

    /// review-268 finding 6. Two of a person's devices remove each other, each with a cut for the
    /// other's work: both go, and both cuts are kept. A removal that is itself refused (here, the
    /// stolen laptop's, with a cut for a device it does not remove) takes no one with it.
    #[test]
    fn a_pair_keeps_both_cuts_and_a_refused_half_takes_no_one_with_it() {
        let cut = |d: &DeviceKeys| Cut { device: d.id(), stream: b"chat".to_vec(), seq: 3, head: Hash32::of(b"head") };
        for laptop_first in [true, false] {
            let (owner, alex) = (person("Rohit"), person("Alex"));
            let mut log = Log::new(&owner);
            log.admit(&owner, &alex, Role::Member);
            let phone = new_device();
            log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
            let heads = log.state().heads;
            let (a, b) = if laptop_first { (1, 900) } else { (900, 1) };
            let laptop_gone = Body::RemoveDevice { device: alex.device.id(), cuts: vec![cut(&alex.device)] };

            let mut both = Log { ws: log.ws, entries: log.entries.clone() };
            both.write(&alex, heads.clone(), a, Body::RemoveDevice { device: phone.id(), cuts: vec![cut(&phone)] });
            both.write_with(&phone, heads.clone(), b, laptop_gone.clone());
            let s = same_in_any_order(&both);
            assert!(s.live_device(&alex.device.id()).is_none() && s.live_device(&phone.id()).is_none());
            assert_eq!(s.cuts.len(), 2, "laptop first: {laptop_first}");

            let bad = Body::RemoveDevice { device: phone.id(), cuts: vec![cut(&owner.device)] };
            let bad = log.write(&alex, heads.clone(), a, bad);
            log.write_with(&phone, heads, b, laptop_gone);
            let s = same_in_any_order(&log);
            assert!(refused(&s, &bad) && s.live_device(&phone.id()).is_some(), "laptop first: {laptop_first}");
            assert!(s.live_device(&alex.device.id()).is_none());
        }
    }

    /// review-268 finding 7. An entry naming a parent twice, or more parents than any author holds,
    /// is refused before replay looks at it, so one entry cannot make every device's replay slow.
    #[test]
    fn an_entry_naming_a_parent_twice_or_too_many_is_refused_unread() {
        let owner = person("Rohit");
        let mut log = Log::new(&owner);
        let g = log.ws.0;
        let twice = log.write_raw(&owner.device, vec![g; 2], 10, &invite_body()).hash();
        let many: Vec<Hash32> = (0..=MAX_PARENTS as u32).map(|i| Hash32::of(&i.to_le_bytes())).collect();
        let too_many = log.write_raw(&owner.device, many, 20, &invite_body()).hash();
        let s = log.state();
        assert!(refused(&s, &twice) && refused(&s, &too_many));
        assert!(s.invites.is_empty() && s.heads == vec![g]);
    }

    /// review-268 finding 8. Whoever holds the words makes a card whose device key is the person's
    /// own key, or a person whose key is a device's: both are refused, so nothing the words sign can
    /// pass for a device's act, nor a device's for the person's.
    #[test]
    fn a_persons_key_is_never_a_device_key() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let mut card = DeviceCard::new(&new_device(), alex.keys.id(), "alias");
        card.device = DeviceId(alex.keys.id().0);
        let sig = alex.keys.sign(Domain::DeviceCard, &postcard::to_stdvec(&card).unwrap());
        let alias = Body::EnrolDevice { device: SignedCard { card, sig } };
        let alias = log.write_with(&alex.keys, log.state().heads, 900, alias);
        assert!(refused(&log.state(), &alias) && !log.state().devices.contains_key(&DeviceId(alex.keys.id().0)));

        let secret = SignSecret::from_seed(&random32());
        log.add(&owner, Body::Invite { key: secret.public(), role: Role::Member, expires_ms: u64::MAX, license: None });
        let user = UserCard { user: UserId(alex.device.id().0), name: "alias".into() };
        let device = SignedCard::new(&new_device(), user.user, "alias's laptop");
        let statement = Join::statement(&log.ws, &secret.public(), &user, &device);
        let join = Join {
            workspace: log.ws,
            invite: secret.public(),
            proof: secret.sign(Domain::InviteProof, &statement),
            user_sig: alex.device.sign(Domain::JoinStatement, &statement),
            user,
            device,
        };
        let admit = log.add(&owner, Body::Admit { join: Box::new(join) });
        assert!(refused(&log.state(), &admit));
    }

    /// The owner lowers Alex's role while Alex's phone removes Alex's stolen laptop. Removing one's
    /// own device is no admin's act, so the lower role leaves it: the laptop is still cut off.
    #[test]
    fn a_lower_role_leaves_removing_ones_own_device() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Admin);
        let phone = new_device();
        log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
        let heads = log.state().heads;
        log.write(&owner, heads.clone(), 500, Body::SetRole { user: alex.keys.id(), role: Role::Member });
        let gone = log.write_with(&phone, heads, 600, Body::RemoveDevice { device: alex.device.id(), cuts: vec![] });
        let s = same_in_any_order(&log);
        assert!(!refused(&s, &gone) && s.live_device(&alex.device.id()).is_none(), "{:?}", s.refused);
        assert_eq!(s.member(&alex.keys.id()).unwrap().role, Role::Member);
    }

    /// review-268 fix-check N1. Alex's phone removes the stolen laptop while the laptop has Alex
    /// leave, with cuts that would drop the phone's work. The leaving is the laptop's own act, so
    /// it goes with the laptop, whatever times the two claim: Alex stays, with the phone and its work.
    #[test]
    fn a_stolen_devices_leaving_goes_with_it() {
        let cut = |d: &DeviceKeys| Cut { device: d.id(), stream: b"chat".to_vec(), seq: 0, head: Hash32::of(b"start") };
        for laptop_first in [true, false] {
            let (owner, alex) = (person("Rohit"), person("Alex"));
            let mut log = Log::new(&owner);
            log.admit(&owner, &alex, Role::Admin);
            let phone = new_device();
            log.add(&alex, Body::EnrolDevice { device: SignedCard::new(&phone, alex.keys.id(), "Alex's phone") });
            let heads = log.state().heads;
            let (a, b) = if laptop_first { (1, 900) } else { (900, 1) };
            let leave = Body::Remove { user: alex.keys.id(), cuts: vec![cut(&phone), cut(&alex.device)] };
            let left = log.write(&alex, heads.clone(), a, leave);
            let gone = log.write_with(&phone, heads, b, Body::RemoveDevice { device: alex.device.id(), cuts: vec![] });
            let s = same_in_any_order(&log);
            assert!(is_in(&s, &alex) && refused(&s, &left) && !refused(&s, &gone), "laptop first: {laptop_first}");
            assert!(s.live_device(&alex.device.id()).is_none() && s.live_device(&phone.id()).is_some());
            assert!(s.cuts.is_empty(), "the laptop's cut for the phone is not kept");
        }
    }

    /// review-268 fix-check N2. Mallory, made admin after Alex, signs a card for her own laptop
    /// naming Alex; the log refuses it. Then Alex and Mallory remove each other. A refused card
    /// makes no one the same person as anyone, so Alex, admin first, stays, whatever times they claim.
    #[test]
    fn a_refused_card_makes_no_one_the_same_person() {
        for mallory_first in [true, false] {
            let (owner, alex, mallory) = (person("Rohit"), person("Alex"), person("Mallory"));
            let mut log = Log::new(&owner);
            log.admit(&owner, &alex, Role::Admin);
            log.admit(&owner, &mallory, Role::Admin);
            let claim = SignedCard::new(&mallory.device, alex.keys.id(), "Alex's laptop");
            let claim = log.add(&mallory, Body::EnrolDevice { device: claim });
            assert!(refused(&log.state(), &claim));
            let heads = log.state().heads;
            let (a, m) = if mallory_first { (900, 1) } else { (1, 900) };
            let by_alex = log.write(&alex, heads.clone(), a, removal(&mallory));
            let by_mallory = log.write(&mallory, heads, m, removal(&alex));
            let s = same_in_any_order(&log);
            assert!(is_in(&s, &alex) && !is_in(&s, &mallory), "mallory first: {mallory_first}");
            assert!(!refused(&s, &by_alex) && refused(&s, &by_mallory));
        }
    }

    /// review-268 fix-check N3. A and B, made admins at once, act against each other at once: A
    /// removes B, while B's laptop lowers A and B's phone removes A. A's removal is judged with both
    /// of B's acts undone, the later first, so A is judged as the admin A was: all three stand and
    /// both go, whichever of B's two entries has the lower hash.
    #[test]
    fn several_partners_are_undone_latest_first() {
        let mut seen = BTreeSet::new();
        for _ in 0..64 {
            let (owner, a, b) = (person("Rohit"), person("A"), person("B"));
            let mut log = Log::new(&owner);
            let heads = log.state().heads;
            let made_a = log.admit_after(heads.clone(), 10, &owner, &a, Role::Admin);
            let made_b = log.admit_after(heads, 10, &owner, &b, Role::Admin);
            let phone = new_device();
            let enrol = Body::EnrolDevice { device: SignedCard::new(&phone, b.keys.id(), "B's phone") };
            log.write(&b, vec![made_a, made_b], 20, enrol);
            let heads = log.state().heads;
            let lowered = log.write(&b, heads.clone(), 30, Body::SetRole { user: a.keys.id(), role: Role::Member });
            let removed_a = log.write_with(&phone, heads.clone(), 31, removal(&a));
            log.write(&a, heads, 32, removal(&b));
            if !seen.insert(lowered < removed_a) {
                continue;
            }
            let s = same_in_any_order(&log);
            assert!(!is_in(&s, &a) && !is_in(&s, &b) && is_in(&s, &owner), "{:?}", s.refused);
            if seen.len() == 2 {
                return;
            }
        }
        panic!("did not see both hash orders");
    }

    /// 1/u modulo 2^255 - 19 (u to the p - 2, by Fermat), to write a sealing key in other bytes.
    fn invert(u: [u8; 32]) -> [u8; 32] {
        const P: [u64; 4] = [0xffff_ffff_ffff_ffed, u64::MAX, u64::MAX, 0x7fff_ffff_ffff_ffff];
        const P_MINUS_2: [u64; 4] = [0xffff_ffff_ffff_ffeb, u64::MAX, u64::MAX, 0x7fff_ffff_ffff_ffff];
        // Products below 2^256, folding with 2^256 = 38 modulo p.
        fn mul(a: &[u64; 4], b: &[u64; 4]) -> [u64; 4] {
            let mut w = [0u64; 8];
            for (i, &x) in a.iter().enumerate() {
                let mut carry = 0u128;
                for (j, &y) in b.iter().enumerate() {
                    let t = w[i + j] as u128 + x as u128 * y as u128 + carry;
                    w[i + j] = t as u64;
                    carry = t >> 64;
                }
                w[i + 4] = carry as u64;
            }
            let mut r = [0u64; 4];
            let mut carry = 0u128;
            for (i, limb) in r.iter_mut().enumerate() {
                let t = w[i] as u128 + w[i + 4] as u128 * 38 + carry;
                *limb = t as u64;
                carry = t >> 64;
            }
            while carry > 0 {
                let mut c = carry * 38;
                for limb in r.iter_mut() {
                    let t = *limb as u128 + c;
                    *limb = t as u64;
                    c = t >> 64;
                }
                carry = c;
            }
            r
        }
        let mut bytes = u;
        bytes[31] &= 0x7f;
        let mut x = [0u64; 4];
        for (limb, chunk) in x.iter_mut().zip(bytes.chunks(8)) {
            *limb = u64::from_le_bytes(chunk.try_into().unwrap());
        }
        let mut r = [1u64, 0, 0, 0];
        for bit in (0..255).rev() {
            r = mul(&r, &r);
            if (P_MINUS_2[bit / 64] >> (bit % 64)) & 1 == 1 {
                r = mul(&r, &x);
            }
        }
        // Below 2^256 = 2p + 38: at most two subtractions of p.
        for _ in 0..2 {
            let at_least_p = match (0..4).rev().find(|&i| r[i] != P[i]) {
                Some(i) => r[i] > P[i],
                None => true,
            };
            if at_least_p {
                let mut borrow = false;
                for (limb, p) in r.iter_mut().zip(P) {
                    let (d, b1) = limb.overflowing_sub(p);
                    let (d, b2) = d.overflowing_sub(borrow as u64);
                    *limb = d;
                    borrow = b1 || b2;
                }
            }
        }
        let mut out = [0u8; 32];
        for (chunk, limb) in out.chunks_mut(8).zip(r) {
            chunk.copy_from_slice(&limb.to_le_bytes());
        }
        out
    }

    /// review-268 fix-check N4. X25519 ignores a key's top bit, and reads 1/u as u (the two differ by
    /// a point of order two, which it drops), so a card can name another device's sealing key in
    /// other bytes, which opens with that device's secret key. Such a card is refused like a copy,
    /// and so is a key of small order, whose seals anyone opens.
    #[test]
    fn no_card_names_another_devices_sealing_key_in_other_bytes() {
        let (owner, alex) = (person("Rohit"), person("Alex"));
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Member);
        let laptop = alex.device.kem_pub().0;
        let mut high = laptop;
        high[31] ^= 0x80;
        let inverse = invert(laptop);
        let secret = *random32();
        for alias in [high, inverse] {
            assert_ne!(alias, laptop);
            let same = x25519_dalek::x25519(secret, alias) == x25519_dalek::x25519(secret, laptop);
            assert!(same, "an alias seals to the same secret");
        }
        let mut one = [0u8; 32];
        one[0] = 1;
        let mut tried = vec![];
        for kem in [high, inverse, [0u8; 32], one] {
            let other = new_device();
            let mut card = DeviceCard::new(&other, alex.keys.id(), "alias");
            card.kem = KemPub(kem);
            let sig = other.sign(Domain::DeviceCard, &postcard::to_stdvec(&card).unwrap());
            tried.push((other.id(), log.add(&alex, Body::EnrolDevice { device: SignedCard { card, sig } })));
        }
        let s = same_in_any_order(&log);
        for (device, entry) in tried {
            assert!(refused(&s, &entry) && !s.devices.contains_key(&device), "{:?}", s.refused);
        }
        assert_eq!(s.devices.len(), 2);
    }

    /// Removing an admin follows their earlier removal too, so neither person comes back.
    #[test]
    fn a_removal_after_more_heads_than_an_entry_may_follow_still_counts() {
        let owner = person("Rohit");
        let mallory = person("Mallory");
        let bob = person("Bob");
        let mut log = Log::new(&owner);
        log.admit(&owner, &mallory, Role::Admin);
        log.admit(&owner, &bob, Role::Member);
        let before = log.state().heads;
        let bob_out = log.write(&mallory, before.clone(), 5_000, removal(&bob));
        for i in 0..=MAX_PARENTS {
            log.write(&mallory, before.clone(), 1_000 + i as u64, invite_body());
        }
        let s = log.state();
        assert!(s.heads.len() > MAX_PARENTS + 1);
        assert!(!is_in(&s, &bob));
        assert!(!s.heads[..MAX_PARENTS].contains(&bob_out));

        let mut cut = Log { ws: log.ws, entries: log.entries.clone() };
        cut.write(&owner, s.heads[..MAX_PARENTS].to_vec(), 9_000, removal(&mallory));
        assert!(is_in(&cut.state(), &bob), "leaving out Bob's removal brings him back");

        let after = s.follow_all(&owner.device, 9_000);
        assert!(!after.merges.is_empty());
        assert!(after.parents.len() <= MAX_PARENTS);
        for merge in &after.merges {
            assert!(merge.open().unwrap().parents.len() <= MAX_PARENTS);
        }
        log.add(&owner, removal(&mallory));

        let third = log.entries.len() / 3;
        for turn in 0..3 {
            let mut entries = log.entries.clone();
            entries.rotate_left(turn * third);
            if turn > 0 {
                entries.reverse();
            }
            let replayed = replay(&log.ws, &entries).unwrap();
            assert!(!is_in(&replayed, &mallory), "turn {turn}");
            assert!(!is_in(&replayed, &bob), "turn {turn}");
            assert!(replayed.refused.is_empty(), "turn {turn}: {:?}", replayed.refused);
        }
    }

    /// An owner follows both concurrent grants before removing an admin, however many heads there are.
    #[test]
    fn an_owners_removal_follows_both_their_grants_however_many_heads() {
        let owner = person("Rohit");
        let alex = person("Alex");
        let mallory = person("Mallory");
        let mut log = Log::new(&owner);
        log.admit(&owner, &alex, Role::Member);
        log.admit(&owner, &mallory, Role::Admin);
        let before = log.state().heads;
        // After every flood head below, so the first MAX_PARENTS heads leave both grants out.
        let admin = log.write(&owner, before.clone(), 5_000, Body::SetRole { user: alex.keys.id(), role: Role::Admin });
        let owner_grant =
            log.write(&owner, before.clone(), 5_001, Body::SetRole { user: alex.keys.id(), role: Role::Owner });
        let s = log.state();
        let member = s.member(&alex.keys.id()).unwrap();
        assert_eq!(member.role, Role::Owner, "{member:?}");
        assert!(member.admin_since.is_some(), "{member:?}");
        assert!(member.owner_since.is_some(), "{member:?}");
        assert_ne!(member.admin_since, member.owner_since, "{member:?}");

        for i in 0..=MAX_PARENTS {
            log.write(&mallory, before.clone(), 1_000 + i as u64, invite_body());
        }
        let s = log.state();
        assert!(s.heads.len() > MAX_PARENTS);
        assert!(!s.heads[..MAX_PARENTS].contains(&admin));
        assert!(!s.heads[..MAX_PARENTS].contains(&owner_grant));

        let mut cut = Log { ws: log.ws, entries: log.entries.clone() };
        let cut_removal = cut.write(&alex, s.heads[..MAX_PARENTS].to_vec(), 9_000, removal(&mallory));
        let c = cut.state();
        assert!(refused(&c, &cut_removal) && is_in(&c, &mallory), "leaving out the grants gets the removal refused");

        let removed = log.add(&alex, removal(&mallory));
        let s = log.state();
        assert!(!refused(&s, &removed), "{:?}", s.refused);
        assert!(!is_in(&s, &mallory));
    }

    /// The test kit's admit and later-format entry follow every head through merges too.
    #[test]
    fn the_test_kits_admit_and_later_format_entry_follow_every_head() {
        let owner = person("Rohit");
        let mallory = person("Mallory");
        let bob = person("Bob");
        let mut log = Log::new(&owner);
        log.admit(&owner, &mallory, Role::Admin);
        let before = log.state().heads;
        for i in 0..=MAX_PARENTS {
            log.write(&mallory, before.clone(), 1_000 + i as u64, invite_body());
        }
        assert!(log.state().heads.len() > MAX_PARENTS);
        let admitted = log.admit(&owner, &bob, Role::Member);
        let s = log.state();
        assert!(s.refused.is_empty() && s.waiting.is_empty(), "{:?} {:?}", s.refused, s.waiting);
        assert!(is_in(&s, &bob));
        assert_eq!(s.heads, vec![admitted]);

        for i in 0..=MAX_PARENTS {
            log.write(&mallory, vec![admitted], 20_000 + i as u64, invite_body());
        }
        let too_new = log.add_too_new(&mallory.device);
        let s = log.state();
        assert!(s.refused.is_empty() && s.waiting.is_empty(), "{:?} {:?}", s.refused, s.waiting);
        assert_eq!(s.heads, vec![too_new]);
        assert_eq!(s.too_new, vec![too_new]);
    }

    /// Repeated parents are named once, and merges let a new entry follow every head.
    #[test]
    fn an_entry_names_each_parent_once_and_follows_every_head() {
        let owner = person("Rohit");
        let mallory = person("Mallory");
        let mut log = Log::new(&owner);
        log.admit(&owner, &mallory, Role::Admin);
        let a = log.ws.0;
        let b = log.add(&mallory, invite_body());
        let signed = SignedEntry::sign(Some(log.ws), vec![a, a, b], 500, &invite_body(), &owner.device);
        assert_eq!(signed.open().unwrap().parents, vec![a, b]);

        let before = log.state().heads;
        for i in 0..=MAX_PARENTS {
            log.write(&mallory, before.clone(), 1_000 + i as u64, invite_body());
        }
        let s = log.state();
        assert!(s.heads.len() > MAX_PARENTS);
        let after = s.follow_all(&owner.device, 3_000);
        assert!(!after.merges.is_empty());
        assert!(after.parents.len() <= MAX_PARENTS);
        let merge_hashes: BTreeSet<_> = after.merges.iter().map(SignedEntry::hash).collect();
        let mut named: BTreeSet<_> = after.parents.iter().copied().collect();
        for merge in &after.merges {
            named.extend(merge.open().unwrap().parents);
        }
        named.retain(|hash| !merge_hashes.contains(hash));
        // Every head, and the entries the owner's merges must follow to count: the owner's
        // admission and their device's enrolment (both the first entry here).
        let mut expected: BTreeSet<_> = s.heads.iter().copied().collect();
        expected.insert(s.members[&owner.keys.id()].admitted_by);
        expected.insert(s.devices[&owner.device.id()].enrolled_by);
        assert_eq!(named, expected);

        log.entries.extend(after.merges);
        let written = log.write(&owner, after.parents, 3_000, invite_body());
        let s = log.state();
        assert!(s.refused.is_empty(), "{:?}", s.refused);
        assert!(s.waiting.is_empty(), "{:?}", s.waiting);
        assert_eq!(s.heads, vec![written]);
    }

    /// Copies with a bad signature cannot change why an entry is refused or hide a valid invite.
    #[test]
    fn copies_of_one_entry_are_refused_in_the_same_words_in_any_order() {
        let owner = person("Rohit");
        let mut log = Log::new(&owner);
        let g = log.entries[0].clone();
        let twice = log.write_raw(&owner.device, vec![g.hash(); 2], 10, &invite_body());
        let mut forged = twice.clone();
        forged.sig.0[0] ^= 1;
        log.entries.push(forged.clone());
        let s = same_in_any_order(&log);
        let hash = twice.hash();
        let refusals: Vec<_> = s.refused.iter().filter(|(h, _)| h == &hash).collect();
        assert_eq!(refusals.len(), 1);
        assert!(refusals[0].1.contains("naming a parent twice"), "{:?}", s.refused);
        assert!(!refusals[0].1.contains("bad signature"), "{:?}", s.refused);
        for entries in [[g.clone(), twice.clone(), forged.clone()], [g, forged, twice]] {
            let replayed = replay(&log.ws, &entries).unwrap();
            let replayed_refusals: Vec<_> = replayed.refused.iter().filter(|(h, _)| h == &hash).collect();
            assert_eq!(replayed_refusals.len(), 1);
            assert_eq!(replayed_refusals, refusals);
            assert!(replayed_refusals[0].1.contains("naming a parent twice"), "{:?}", replayed.refused);
        }

        let mut log = Log::new(&owner);
        let g = log.entries[0].clone();
        let invite = log.add(&owner, invite_body());
        let entry = log.entries.iter().find(|entry| entry.hash() == invite).unwrap().clone();
        let mut forged = entry.clone();
        forged.sig.0[0] ^= 1;
        log.entries.push(forged.clone());
        let s = same_in_any_order(&log);
        assert!(!refused(&s, &invite), "{:?}", s.refused);
        assert_eq!(s.invites.len(), 1);
        for entries in [[g.clone(), entry.clone(), forged.clone()], [g, forged, entry]] {
            let replayed = replay(&log.ws, &entries).unwrap();
            assert!(!refused(&replayed, &invite), "{:?}", replayed.refused);
            assert_eq!(replayed.refused, s.refused);
            assert_eq!(replayed.invites.len(), 1);
        }
    }
}

#[cfg(test)]
mod control_tests {
    use super::testkit::*;
    use super::*;

    const WORKSPACE: &str = "m5700000000000000000000000001vwg";
    const USER: &str = "m1700000000000000000000000001vky";
    const OTHER_USER: &str = "m1700000000000000000000000003vvz";

    fn bootstrap(owner: &Person) -> Control {
        Control::Bootstrap(Bootstrap {
            workspace_row: WORKSPACE.into(),
            origin: Some(ImportPin { archive_sha256: [3; 32], importer_plan: 4 }),
            baseline: Hash32([5; 32]),
            authority: owner.device.id(),
            protocol_floor: CONTROL_FORMAT,
        })
    }

    fn control(log: &mut Log, signer: &Person, predecessor: Hash32, change: Control) -> Hash32 {
        write_control(log, signer, log.state().heads, 8_000, predecessor, change)
    }

    fn write_control(
        log: &mut Log,
        signer: &Person,
        parents: Vec<Hash32>,
        time: u64,
        predecessor: Hash32,
        change: Control,
    ) -> Hash32 {
        let signed =
            SignedEntry::sign_control(log.ws, parents, time, &ControlRecord { predecessor, change }, &signer.device);
        let hash = signed.hash();
        log.entries.push(signed);
        hash
    }

    fn bind(user: &Person, row: &str) -> Control {
        Control::BindPrincipal { user: user.keys.id(), user_row: row.into() }
    }

    fn policy(user: &Person, right: ScopeRight, epoch: u64) -> ScopePolicy {
        ScopePolicy {
            address: PolicyAddress {
                place: ControlPlace::Project("kh700000000000000000000000001thp".into()),
                feature: ControlFeature::Issues,
            },
            epoch,
            grants: BTreeMap::from([(user.keys.id(), right)]),
        }
    }

    #[test]
    fn signed_binding_scope_and_handoff_replay_in_either_order() {
        let owner = person("Owner");
        let guest = person("Guest");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        log.admit_after(vec![boot], 5_000, &owner, &guest, Role::Guest);
        let bound = control(&mut log, &owner, boot, bind(&guest, USER));
        let first = policy(&guest, ScopeRight::Edit, 1);
        let scope = control(&mut log, &owner, bound, Control::SetPolicy { policy: first.clone(), cuts: vec![] });
        let authority = AuthorityEpoch { device: guest.device.id(), epoch: 2 };
        let advanced = control(&mut log, &owner, scope, Control::AdvanceAuthority(authority));
        let cut = ScopeCut {
            stream: CutStream { address: first.address.clone(), epoch: 1, device: guest.device.id() },
            sequence: 4,
            head: Hash32([8; 32]),
        };
        let reduced = control(
            &mut log,
            &guest,
            advanced,
            Control::SetPolicy { policy: policy(&guest, ScopeRight::View, 2), cuts: vec![cut.clone()] },
        );
        for _ in 0..2 {
            let current = log.state();
            assert!(current.refused.is_empty(), "{:?}", current.refused);
            let controls = current.shared_controls().unwrap();
            assert_eq!(controls.head, Some(reduced));
            assert_eq!(controls.authority, Some(authority));
            assert_eq!(controls.cuts[&cut.stream], cut);
            assert_eq!(current.shared_principal(&guest.device.id()), Some((guest.keys.id(), USER)));
            assert_eq!(current.scope_right(&guest.device.id(), &first.address, 2), Some(ScopeRight::View));
            assert_eq!(current.scope_right(&guest.device.id(), &first.address, 1), None);
            let opened = log.entries.iter().map(|e| (e.hash(), e.open().unwrap())).collect();
            let earlier = replay_at(&log.ws, &opened, &[scope]).unwrap().unwrap();
            assert_eq!(earlier.scope_right(&guest.device.id(), &first.address, 1), Some(ScopeRight::Edit));
            log.entries.reverse();
        }
        log.add(&owner, Body::Remove { user: guest.keys.id(), cuts: vec![] });
        assert!(log.state().shared_principal(&guest.device.id()).is_none());
    }

    #[test]
    fn a_combined_role_cannot_take_effect_when_the_scope_cut_is_refused() {
        let owner = person("Owner");
        let editor = person("Editor");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        log.admit_after(vec![boot], 5_000, &owner, &editor, Role::Member);
        let bound = control(&mut log, &owner, boot, bind(&editor, USER));
        let first = policy(&editor, ScopeRight::Edit, 1);
        let original = control(&mut log, &owner, bound, Control::SetPolicy { policy: first.clone(), cuts: vec![] });
        let change = |cuts| Control::SetMemberAccess {
            user: editor.keys.id(),
            role: Some(Role::Guest),
            grants: MemberGrants::default(),
            policies: vec![PolicyUpdate { policy: policy(&editor, ScopeRight::View, 2), cuts }],
            operation: None,
        };
        let invalid = control(&mut log, &owner, original, change(vec![]));
        let state = log.state();
        assert_eq!(state.member(&editor.keys.id()).unwrap().role, Role::Member);
        assert_eq!(state.scope_right(&editor.device.id(), &first.address, 1), Some(ScopeRight::Edit));
        assert!(state.refused.iter().any(|(hash, reason)| *hash == invalid && reason.contains("signed cut")));

        let cut = ScopeCut {
            stream: CutStream { address: first.address.clone(), epoch: 1, device: editor.device.id() },
            sequence: 0,
            head: Hash32([0; 32]),
        };
        let valid = control(&mut log, &owner, original, change(vec![cut]));
        let state = log.state();
        assert_eq!(state.controls.head, Some(valid));
        assert_eq!(state.member(&editor.keys.id()).unwrap().role, Role::Guest);
        assert_eq!(state.scope_right(&editor.device.id(), &first.address, 2), Some(ScopeRight::View));
        assert_eq!(state.controls.cuts.len(), 1);
    }

    #[test]
    fn a_refused_cut_does_not_apply_any_role_in_a_signed_batch() {
        let owner = person("Owner");
        let left = person("Left");
        let right = person("Right");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        log.admit_after(vec![boot], 5_000, &owner, &left, Role::Member);
        log.admit(&owner, &right, Role::Member);
        let bound = control(&mut log, &owner, boot, bind(&left, USER));
        let bound = control(&mut log, &owner, bound, bind(&right, OTHER_USER));
        let mut first = policy(&left, ScopeRight::Edit, 1);
        first.grants.insert(right.keys.id(), ScopeRight::Edit);
        let original = control(&mut log, &owner, bound, Control::SetPolicy { policy: first.clone(), cuts: vec![] });
        let mut next = first.clone();
        next.epoch = 2;
        for grant in next.grants.values_mut() {
            *grant = ScopeRight::View;
        }
        let members = [&left, &right]
            .map(|person| MemberRoleChange {
                user: person.keys.id(),
                before: Role::Member,
                grants: MemberGrants::default(),
            })
            .to_vec();
        let cut = |person: &Person| ScopeCut {
            stream: CutStream { address: first.address.clone(), epoch: 1, device: person.device.id() },
            sequence: 0,
            head: Hash32([0; 32]),
        };
        let change = |cuts| Control::SetMemberRoles {
            members: members.clone(),
            role: Role::Guest,
            policies: vec![PolicyUpdate { policy: next.clone(), cuts }],
            operation: Hash32([1; 32]),
        };
        let invalid = control(&mut log, &owner, original, change(vec![cut(&left)]));
        let state = log.state();
        assert!(state.refused.iter().any(|(hash, why)| *hash == invalid && why.contains("signed cut")));
        for person in [&left, &right] {
            assert_eq!(state.member(&person.keys.id()).unwrap().role, Role::Member);
            assert_eq!(state.scope_right(&person.device.id(), &first.address, 1), Some(ScopeRight::Edit));
        }

        let valid = control(&mut log, &owner, original, change(vec![cut(&left), cut(&right)]));
        for _ in 0..2 {
            let state = log.state();
            assert_eq!(state.controls.head, Some(valid));
            for person in [&left, &right] {
                assert_eq!(state.member(&person.keys.id()).unwrap().role, Role::Guest);
                assert_eq!(state.scope_right(&person.device.id(), &first.address, 2), Some(ScopeRight::View));
            }
            log.entries.reverse();
        }
    }

    #[test]
    fn concurrent_guest_leave_does_not_undo_an_unrelated_revocation() {
        let owner = person("Owner");
        let guest = person("Guest");
        let editor = person("Editor");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        log.admit_after(vec![boot], 100, &owner, &guest, Role::Guest);
        log.admit(&owner, &editor, Role::Member);
        let guest_bound = control(&mut log, &owner, boot, bind(&guest, USER));
        let editor_bound = control(&mut log, &owner, guest_bound, bind(&editor, OTHER_USER));
        let issues = policy(&editor, ScopeRight::Edit, 1);
        let issue_grant =
            control(&mut log, &owner, editor_bound, Control::SetPolicy { policy: issues.clone(), cuts: vec![] });
        let mut docs = policy(&guest, ScopeRight::View, 1);
        docs.address.feature = ControlFeature::Docs;
        let docs_grant = write_control(
            &mut log,
            &owner,
            vec![issue_grant],
            9_000,
            issue_grant,
            Control::SetPolicy { policy: docs.clone(), cuts: vec![] },
        );
        let mut revoked = issues.clone();
        revoked.epoch = 2;
        revoked.grants.clear();
        let cut = ScopeCut {
            stream: CutStream { address: issues.address.clone(), epoch: 1, device: editor.device.id() },
            sequence: 0,
            head: Hash32([0; 32]),
        };
        let revocation = control(&mut log, &owner, docs_grant, Control::SetPolicy { policy: revoked, cuts: vec![cut] });
        log.write(&guest, vec![issue_grant], 8_500, removal(&guest));
        for _ in 0..2 {
            let state = log.state();
            assert_eq!(state.shared_controls().unwrap().head, Some(revocation));
            assert_eq!(state.scope_right(&guest.device.id(), &docs.address, 1), None);
            assert_eq!(state.scope_right(&editor.device.id(), &issues.address, 1), None);
            assert_eq!(state.scope_right(&editor.device.id(), &issues.address, 2), None);
            assert!(state.member(&editor.keys.id()).is_some());
            log.entries.reverse();
        }
    }

    #[test]
    fn malformed_and_unauthorized_controls_cannot_block_a_workspace() {
        let owner = person("Owner");
        let guest = person("Guest");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        log.admit_after(vec![boot], 100, &owner, &guest, Role::Guest);
        let bound = control(&mut log, &owner, boot, bind(&guest, USER));
        let record = ControlRecord {
            predecessor: bound,
            change: Control::SetPolicy { policy: policy(&guest, ScopeRight::View, 1), cuts: vec![] },
        };
        let mut body = postcard::to_stdvec(&record).unwrap();
        body.push(0);
        let mut refused = Vec::new();
        for body in [vec![255], body] {
            let forged = SignedEntry::sign_wire(
                Wire {
                    format: CONTROL_FORMAT,
                    workspace: Some(log.ws),
                    parents: vec![bound],
                    signer: guest.device.signer(),
                    at_ms: 8_001,
                    body,
                },
                &guest.device,
            );
            refused.push(forged.hash());
            log.entries.push(forged);
        }
        refused.push(write_control(&mut log, &guest, vec![bound], 8_001, bound, record.change.clone()));
        refused.push(log.add(&guest, Body::Unknown { must_update: true }));
        refused.push(log.add_too_new(&guest.device));
        let installed = write_control(&mut log, &owner, vec![bound], 8_002, bound, record.change);
        let state = log.state();
        assert!(state.up_to_date());
        assert_eq!(state.shared_controls().unwrap().head, Some(installed));
        assert_eq!(
            state.scope_right(&guest.device.id(), &policy(&guest, ScopeRight::View, 1).address, 1),
            Some(ScopeRight::View)
        );
        for hash in refused {
            assert!(state.refused.iter().any(|(entry, _)| *entry == hash));
        }
        let required = log.add_too_new(&owner.device);
        let state = log.state();
        assert_eq!(state.too_new, [required]);
        assert!(state.shared_controls().is_none());
    }

    #[test]
    fn substitutions_duplicate_bindings_and_invalid_successors_are_refused() {
        let owner = person("Owner");
        let guest = person("Guest");
        let outsider = person("Outsider");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let mut bad_pin = bootstrap(&owner);
        let Control::Bootstrap(pin) = &mut bad_pin else { unreachable!() };
        pin.workspace_row = USER.into();
        let bad = control(&mut log, &owner, genesis, bad_pin);
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        log.admit_after(vec![boot, bad], 5_000, &owner, &guest, Role::Guest);
        let missing = control(&mut log, &owner, boot, bind(&outsider, USER));
        let unsigned = control(&mut log, &guest, boot, bind(&guest, USER));
        let bound = control(&mut log, &owner, boot, bind(&guest, USER));
        let changed = control(&mut log, &owner, bound, bind(&guest, OTHER_USER));
        let alias = control(&mut log, &owner, bound, bind(&owner, USER));
        let successor = control(
            &mut log,
            &owner,
            bound,
            Control::AdvanceAuthority(AuthorityEpoch { device: outsider.device.id(), epoch: 2 }),
        );
        let skip = control(
            &mut log,
            &owner,
            bound,
            Control::AdvanceAuthority(AuthorityEpoch { device: guest.device.id(), epoch: 3 }),
        );
        let policy = control(
            &mut log,
            &owner,
            bound,
            Control::SetPolicy { policy: policy(&guest, ScopeRight::View, 7), cuts: vec![] },
        );
        let state = log.state();
        assert_eq!(state.shared_controls().unwrap().head, Some(bound));
        for refused in [bad, missing, unsigned, changed, alias, successor, skip, policy] {
            assert!(state.refused.iter().any(|(hash, _)| *hash == refused), "{refused:?}: {:?}", state.refused);
        }
    }

    #[test]
    fn forked_controls_freeze_and_neither_branch_wins_by_arrival_or_time() {
        let owner = person("Owner");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        let a = write_control(&mut log, &owner, vec![boot], 100, boot, bind(&owner, USER));
        let b = write_control(&mut log, &owner, vec![boot], 99, boot, bind(&owner, OTHER_USER));
        let after_b = control(
            &mut log,
            &owner,
            b,
            Control::SetPolicy { policy: policy(&owner, ScopeRight::Edit, 1), cuts: vec![] },
        );
        for _ in 0..2 {
            let state = log.state();
            assert_eq!(state.controls.head, Some(boot));
            assert_eq!(state.controls.fork, [b, a]);
            assert!(state.shared_controls().is_none());
            assert!(state.controls.bindings.is_empty());
            assert!(state.refused.iter().any(|(h, _)| *h == after_b));
            log.entries.reverse();
        }
    }

    #[test]
    fn a_v2_reader_stops_when_the_owner_sends_a_backup_opt_in() {
        let owner = person("Owner");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        let fence = SignedEntry::sign_backup_upgrade(log.ws, vec![boot], 9000, &owner.device);
        let signed = SignedEntry::sign_witnessed_control(
            log.ws,
            vec![fence.hash()],
            9001,
            &ControlRecord {
                predecessor: boot,
                change: Control::Backup(Box::new(backup::Change::Activate(backup::OptIn {
                    backup_id: Hash32(*crate::crypto::random32()),
                    receipt_key: SignSecret::from_seed(&crate::crypto::random32()).public(),
                    acknowledgements: vec![],
                }))),
            },
            &owner.keys,
        )
        .unwrap();
        let wire = signed.verified().unwrap();
        assert_eq!(wire.format, BACKUP_FORMAT);
        assert_eq!(postcard::take_from_bytes::<Hash32>(&wire.body).unwrap().1[0], 5);
        let pin =
            ControlRecord { predecessor: boot, change: Control::PinBaselineBatch(Hash32(*crate::crypto::random32())) };
        let v2 = SignedEntry::sign_control(log.ws, vec![boot], 9002, &pin, &owner.device).verified().unwrap();
        assert_eq!(postcard::take_from_bytes::<Hash32>(&v2.body).unwrap().1[0], 5);

        // Format 4 uses its own tags. Keep both previously shipped envelopes readable.
        let access = ControlRecord {
            predecessor: boot,
            change: Control::SetMemberAccess {
                user: owner.keys.id(),
                role: None,
                grants: MemberGrants::default(),
                policies: vec![],
                operation: None,
            },
        };
        let signed_access = SignedEntry::sign_control(log.ws, vec![boot], 9003, &access, &owner.device);
        let wire = signed_access.verified().unwrap();
        assert_eq!(wire.format, ACCESS_FORMAT);
        assert_eq!(postcard::take_from_bytes::<Hash32>(&wire.body).unwrap().1[0], 6);
        assert_eq!(signed_access.open().unwrap().control, Some(access.clone()));
        assert!(SignedEntry::sign_witnessed_control(log.ws, vec![boot], 9003, &access, &owner.device).is_err());

        let mut entries: BTreeMap<_, _> =
            log.entries.iter().map(|entry| (entry.hash(), entry.open().unwrap())).collect();
        for sign in [&fence, &signed] {
            let wire = sign.verified().unwrap();
            let legacy = Entry {
                workspace: wire.workspace,
                parents: wire.parents,
                signer: wire.signer,
                at_ms: wire.at_ms,
                body: Body::Unknown { must_update: wire.format > CONTROL_FORMAT },
                control: None,
                witnessed: false,
                receipt: None,
            };
            entries.insert(sign.hash(), legacy);
        }
        let old = replay_opened(&log.ws, &entries).unwrap();
        assert!(!old.up_to_date());
        assert!(old.shared_controls().is_none());
        assert_eq!(old.too_new, [fence.hash()]);
    }

    #[test]
    fn legacy_reader_keeps_signed_bytes_and_blocks_on_controls() {
        let owner = person("Owner");
        let mut log = Log::new(&owner);
        let genesis = log.ws.0;
        let original = log.entries[0].clone();
        let boot = control(&mut log, &owner, genesis, bootstrap(&owner));
        let signed = log.entries.last().unwrap();
        let wire = signed.verified().unwrap();
        assert_eq!(wire.format, CONTROL_FORMAT);
        let v1_view = Entry {
            workspace: wire.workspace,
            parents: wire.parents,
            signer: wire.signer,
            at_ms: wire.at_ms,
            body: Body::Unknown { must_update: wire.format > FORMAT },
            control: None,
            witnessed: false,
            receipt: None,
        };
        let old =
            replay_opened(&log.ws, &BTreeMap::from([(genesis, original.open().unwrap()), (boot, v1_view)])).unwrap();
        assert!(!old.up_to_date());
        assert_eq!(old.unknown, [boot]);
        assert_eq!(old.heads, [boot]);
        assert_eq!(log.entries[0], original);
        assert_eq!(log.entries[0].hash(), genesis);
        assert!(log.state().shared_controls().is_some());

        let mut bootstrap = bootstrap(&owner);
        let Control::Bootstrap(pin) = &mut bootstrap else { unreachable!() };
        pin.protocol_floor = CONTROL_FORMAT + 1;
        let mut future = Log::new(&owner);
        let genesis = future.ws.0;
        control(&mut future, &owner, genesis, bootstrap);
        assert!(future.state().shared_controls().is_none());
    }
}
