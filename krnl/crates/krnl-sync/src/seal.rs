//! Sealed change batches.
//!
//! A batch is one device's new changes in one scope, sealed with that scope's key and signed by the
//! device. Batches are numbered per (author device, scope) and each names the hash of the one
//! before it, so an author's batches in a scope form a chain. Every member device keeps the sealed
//! batches for the scopes it reads and passes them on unchanged: a device that catches you up never
//! becomes their author, and cannot change a byte without the author's signature failing.
//!
//! The header is in the clear (a relay or another member can route on it) and is the associated
//! data of the seal, so it cannot be moved onto other contents. Each batch has its own key, HKDF of
//! the scope key with the header's hash (which holds a random salt) as salt, so a crash that
//! reseals a batch number never reuses a key and nonce.

use std::collections::BTreeMap;

use anyhow::{anyhow, Result};
use krnl_identity::{DeviceCard, DeviceId, DeviceKeys, Domain, Hash32, Sig, State, WorkspaceId};
use krnl_store::Op;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::aead::{derive_for, open_once, seal_once};
use crate::keys::{KeyId, ScopeKey};
use crate::scope::Scope;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct BatchHeader {
    pub workspace: WorkspaceId,
    pub scope: Scope,
    pub author: DeviceId,
    pub seq: u64,
    pub prev: Option<Hash32>,
    pub key: KeyId,
    /// The membership log heads the author had when sealing.
    pub log_heads: Vec<Hash32>,
    pub salt: [u8; 32],
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct Batch {
    pub header: Vec<u8>,
    pub ct: Vec<u8>,
    pub sig: Sig,
}

impl Batch {
    fn signed_bytes(header: &[u8], ct: &[u8]) -> Vec<u8> {
        postcard::to_stdvec(&(header, ct)).expect("serialises")
    }

    pub fn hash(&self) -> Hash32 {
        Hash32::of(&Batch::signed_bytes(&self.header, &self.ct))
    }

    /// The header, unchecked. Routing may read it; nothing may trust it before `open`.
    pub fn peek(&self) -> Result<BatchHeader> {
        Ok(postcard::from_bytes(&self.header)?)
    }

    pub fn seal(header: &BatchHeader, ops: &[Op], key: &ScopeKey, device: &DeviceKeys) -> Result<Batch> {
        if header.key != key.id || header.author != device.id() {
            return Err(anyhow!("a batch header that does not match its key or author"));
        }
        let header = postcard::to_stdvec(header)?;
        let plain = Zeroizing::new(serde_json::to_vec(ops)?);
        let ct = seal_once(&batch_key(key, &header), &header, &plain)?;
        let sig = device.sign(Domain::Batch, &Batch::signed_bytes(&header, &ct));
        Ok(Batch { header, ct, sig })
    }
}

/// `0000000000000-000000-0000000000000000`: 13 digits of milliseconds, 6 of counter, 16 hex of device.
const CANONICAL_HLC_LEN: usize = 37;

fn batch_key(key: &ScopeKey, header: &[u8]) -> Zeroizing<[u8; 32]> {
    derive_for(key.secret(), &Hash32::of(header).0, "krnl batch key v1")
}

/// Why a batch was not applied. `Later` means it may count once more arrives (its key, or the log
/// entry that enrols its author); the rest are final.
#[derive(Debug)]
pub enum Refusal {
    Later(String),
    Never(String),
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Refusal::Later(why) => write!(f, "not yet: {why}"),
            Refusal::Never(why) => write!(f, "refused: {why}"),
        }
    }
}

/// A batch that passed every check, with its changes.
pub struct Opened {
    pub header: BatchHeader,
    pub hash: Hash32,
    pub ops: Vec<Op>,
}

/// The card of `author`, if it may write batch number `seq` (hash `hash`) in `scope`. A live device
/// of a current member whose role may write there may. A removed device may only up to the cut its
/// removal recorded in that scope, so what was accepted before the removal stays and nothing later
/// gets in; with no cut in that scope, nothing of it counts (GATE-SYNC question 3: a removed
/// person's work that no admin had seen is dropped).
pub fn may_write<'s>(
    state: &'s State,
    author: &DeviceId,
    scope: Scope,
    seq: u64,
    hash: &Hash32,
) -> Result<&'s DeviceCard> {
    let device = state.devices.get(author).ok_or_else(|| anyhow!("a batch from a device not in the workspace"))?;
    let member =
        state.members.get(&device.card.user).ok_or_else(|| anyhow!("a batch from someone not in the workspace"))?;
    // Before the cut: a guest who removes their own device must not make their batches count by
    // naming them in the removal's cut (review-309).
    if !scope.may_write(member.role) {
        return Err(anyhow!("a batch from someone who may not write in its scope"));
    }
    if let Some(cut) = state.cuts.get(&(*author, scope.stream())) {
        if seq > cut.seq || (seq == cut.seq && hash != &cut.head) {
            return Err(anyhow!("a batch after its author was removed"));
        }
        return Ok(&device.card);
    }
    if device.removed || member.removed {
        return Err(anyhow!("a batch from a removed device"));
    }
    Ok(&device.card)
}

/// The device numbers `author`'s changes may carry in their clock readings: its own (its card's),
/// and, on the workspace's first device, the number of the readings the workspace's rows came with
/// (`State::origin`). That is how rows moved in from the hosted app, stamped by the import, reach the
/// other devices as they are (KOB-298). No other device may send them, not even one whose card
/// claims that number as its own: it gets none (review-309).
pub fn clocks_of(state: &State, author: &DeviceId, card: &DeviceCard) -> Vec<u64> {
    let first = state.devices.get(author).is_some_and(|d| d.enrolled_by == state.workspace.0);
    match &state.origin {
        Some(origin) if first && origin.clock != card.clock => vec![card.clock, origin.clock],
        Some(origin) if !first && origin.clock == card.clock => vec![],
        _ => vec![card.clock],
    }
}

/// Check a batch against the replayed log and open it. This is the only way from received bytes to
/// changes the store applies: the author is a device in the log that may write in this scope (and,
/// if removed, only up to its cut), the signature is the author's, the scope key opens it, and every
/// change in it carries one of the author's clock numbers (`clocks_of`) in its one written form, in
/// rising order per number, on a row of a table in the batch's scope.
pub fn open(batch: &Batch, state: &State, key_for: impl Fn(&KeyId) -> Option<ScopeKey>) -> Result<Opened, Refusal> {
    let header = batch.peek().map_err(|e| Refusal::Never(format!("an unreadable header: {e}")))?;
    if header.workspace != state.workspace {
        return Err(Refusal::Never("a batch for another workspace".into()));
    }
    let hash = batch.hash();
    if header.seq == 0 || header.seq > i64::MAX as u64 {
        return Err(Refusal::Never("a batch number out of range".into()));
    }
    if !state.devices.contains_key(&header.author) {
        return Err(Refusal::Later("its author's device is not in the log this device has".into()));
    }
    let card =
        may_write(state, &header.author, header.scope, header.seq, &hash).map_err(|e| Refusal::Never(e.to_string()))?;
    header
        .author
        .0
        .verify(Domain::Batch, &Batch::signed_bytes(&batch.header, &batch.ct), &batch.sig)
        .map_err(|_| Refusal::Never("not signed by its author".into()))?;
    if (header.seq == 1) != header.prev.is_none() {
        return Err(Refusal::Never("a chain that does not start at 1".into()));
    }
    let key = key_for(&header.key).ok_or_else(|| Refusal::Later("this device does not hold its key".into()))?;
    let plain = open_once(&batch_key(&key, &batch.header), &batch.header, &batch.ct)
        .map_err(|e| Refusal::Never(e.to_string()))?;
    let ops: Vec<Op> =
        serde_json::from_slice(&plain).map_err(|e| Refusal::Never(format!("unreadable changes: {e}")))?;
    let clocks = clocks_of(state, &header.author, card);
    let mut last: BTreeMap<u64, krnl_core::Hlc> = BTreeMap::new();
    for op in &ops {
        let hlc = krnl_core::Hlc::decode(&op.hlc)
            .ok_or_else(|| Refusal::Never("a change with a bad clock reading".into()))?;
        // The store compares stamps as text, so only the one written form of a stamp may arrive.
        if hlc.encode() != op.hlc || op.hlc.len() != CANONICAL_HLC_LEN {
            return Err(Refusal::Never("a clock reading not in its one written form".into()));
        }
        if !clocks.contains(&hlc.device) {
            return Err(Refusal::Never("a change stamped with another device's clock".into()));
        }
        if last.insert(hlc.device, hlc).is_some_and(|l| l >= hlc) {
            return Err(Refusal::Never("changes whose clock readings do not rise".into()));
        }
        let table = krnl_core::Table::from_number(op.table)
            .ok_or_else(|| Refusal::Never("a change to an unknown table".into()))?;
        if Scope::of(table) != Some(header.scope) {
            return Err(Refusal::Never("a change outside the batch's scope".into()));
        }
        if !krnl_core::id::is_id_of(&op.id, table) {
            return Err(Refusal::Never("a change to a row of another table".into()));
        }
        // Only the origin's reading creates the workspace's row, so no member can make every
        // device see a second origin and stop syncing (`profile::same_origin`).
        let origin = state.origin.as_ref().filter(|o| table == krnl_core::Table::Workspaces && o.row == op.id);
        if op.field == "_creationTime" && origin.is_some_and(|o| o.clock != hlc.device) {
            return Err(Refusal::Never("a second creation of the workspace's row".into()));
        }
    }
    Ok(Opened { header, hash, ops })
}

/// The changes of a batch this device kept after it passed `open`: they are opened again, without
/// the checks, which the log may no longer pass (its author removed since, say).
pub fn reopen(batch: &Batch, key_for: impl Fn(&KeyId) -> Option<ScopeKey>) -> anyhow::Result<Vec<Op>> {
    let header = batch.peek()?;
    let key = key_for(&header.key).ok_or_else(|| anyhow!("this device no longer holds the key of a batch it kept"))?;
    let plain = open_once(&batch_key(&key, &batch.header), &batch.header, &batch.ct)?;
    Ok(serde_json::from_slice(&plain)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_identity::log::testkit::{card, person, Log};
    use krnl_identity::log::{genesis, Cut};
    use krnl_identity::{Origin, Role};

    /// An owner and a member, each on one device, and batches from the member's device that claim
    /// the owner's name or clock, or break the one written form.
    #[test]
    fn a_member_cannot_write_in_another_devices_name() {
        let owner = person("Rohit");
        let member = person("Alex");
        let mut log = Log::new(&owner);
        log.admit(&owner, &member, Role::Member);
        let state = log.state();
        let owner_clock = state.devices[&owner.device.id()].card.clock;
        let key = ScopeKey::create(1);

        let op = |clock: u64| Op {
            hlc: krnl_core::Hlc { millis: 5, counter: 0, device: clock }.encode(),
            table: krnl_core::Table::Issues.number(),
            id: krnl_core::new_id(krnl_core::Table::Issues),
            field: "title".into(),
            value: Some(serde_json::json!("written as the owner")),
        };
        let header = |author| BatchHeader {
            workspace: log.ws,
            scope: Scope::Issues,
            author,
            seq: 1,
            prev: None,
            key: key.id,
            log_heads: state.heads.clone(),
            salt: [7; 32],
        };

        let honest = Batch::seal(&header(owner.device.id()), &[op(owner_clock)], &key, &owner.device).unwrap();
        assert!(open(&honest, &state, |_| Some(key.clone())).is_ok());

        let header_bytes = postcard::to_stdvec(&header(owner.device.id())).unwrap();
        let plain = serde_json::to_vec(&[op(owner_clock)]).unwrap();
        let ct = seal_once(&batch_key(&key, &header_bytes), &header_bytes, &plain).unwrap();
        let sig = member.device.sign(Domain::Batch, &Batch::signed_bytes(&header_bytes, &ct));
        let forged = Batch { header: header_bytes, ct, sig };
        match open(&forged, &state, |_| Some(key.clone())) {
            Err(Refusal::Never(why)) => assert_eq!(why, "not signed by its author"),
            other => panic!("a forged author got through: {:?}", other.err()),
        }

        let stamped_as_owner =
            Batch::seal(&header(member.device.id()), &[op(owner_clock)], &key, &member.device).unwrap();
        match open(&stamped_as_owner, &state, |_| Some(key.clone())) {
            Err(Refusal::Never(why)) => assert_eq!(why, "a change stamped with another device's clock"),
            other => panic!("a change in another device's clock got through: {:?}", other.err()),
        }

        // The same stamp written another way, two changes with one stamp, a row of another table,
        // and a table sync never sends: each could make devices merge the same changes differently,
        // or send what stays on one device.
        let mut odd = op(owner_clock);
        odd.hlc = format!("5-0-{owner_clock:016x}");
        let mut docs_row = op(owner_clock);
        docs_row.id = krnl_core::new_id(krnl_core::Table::Docs);
        let mut api_key = op(owner_clock);
        api_key.table = krnl_core::Table::ApiKeys.number();
        api_key.id = krnl_core::new_id(krnl_core::Table::ApiKeys);
        for (ops, expect) in [
            (vec![odd], "a clock reading not in its one written form"),
            (vec![op(owner_clock), op(owner_clock)], "changes whose clock readings do not rise"),
            (vec![docs_row], "a change to a row of another table"),
            (vec![api_key], "a change outside the batch's scope"),
        ] {
            let b = Batch::seal(&header(owner.device.id()), &ops, &key, &owner.device).unwrap();
            match open(&b, &state, |_| Some(key.clone())) {
                Err(Refusal::Never(why)) => assert_eq!(why, expect),
                other => panic!("{expect}: got through: {:?}", other.err()),
            }
        }
    }

    /// Only the first device sends imported readings, in order per clock, and no device recreates the workspace row.
    #[test]
    fn the_first_device_alone_sends_the_rows_moved_in() {
        const X: u64 = 0x1111_2222_3333_4444;
        let owner = person("Rohit");
        let member = person("Alex");
        let w = krnl_core::new_id(krnl_core::Table::Workspaces);
        let g =
            genesis("KRNL", &owner.keys, owner.name, card(&owner), 0, None, Some(Origin { row: w.clone(), clock: X }));
        let mut log = Log { ws: WorkspaceId(g.hash()), entries: vec![g] };
        log.admit(&owner, &member, Role::Member);
        let state = log.state();
        let owner_clock = state.devices[&owner.device.id()].card.clock;
        let member_clock = state.devices[&member.device.id()].card.clock;
        let key = ScopeKey::create(1);
        let op = |clock, millis, field: &str| Op {
            hlc: krnl_core::Hlc { millis, counter: 0, device: clock }.encode(),
            table: krnl_core::Table::Workspaces.number(),
            id: w.clone(),
            field: field.into(),
            value: Some(if field == "_creationTime" { serde_json::json!(1) } else { serde_json::json!("KRNL") }),
        };
        let header = |state: &State, author| BatchHeader {
            workspace: state.workspace,
            scope: Scope::Workspace,
            author,
            seq: 1,
            prev: None,
            key: key.id,
            log_heads: state.heads.clone(),
            salt: [7; 32],
        };

        let honest = Batch::seal(
            &header(&state, owner.device.id()),
            &[op(X, 5, "_creationTime"), op(owner_clock, 3, "name"), op(X, 6, "name")],
            &key,
            &owner.device,
        )
        .unwrap();
        if let Err(why) = open(&honest, &state, |_| Some(key.clone())) {
            panic!("rising readings in each permitted clock must open: {why}");
        }

        for (author, ops, expect) in [
            (&owner.device, vec![op(X, 6, "name"), op(X, 5, "name")], "changes whose clock readings do not rise"),
            (&member.device, vec![op(X, 5, "name")], "a change stamped with another device's clock"),
            (&owner.device, vec![op(owner_clock, 5, "_creationTime")], "a second creation of the workspace's row"),
            (&member.device, vec![op(member_clock, 5, "_creationTime")], "a second creation of the workspace's row"),
        ] {
            let batch = Batch::seal(&header(&state, author.id()), &ops, &key, author).unwrap();
            match open(&batch, &state, |_| Some(key.clone())) {
                Err(Refusal::Never(why)) => assert_eq!(why, expect),
                other => panic!("{expect}: got {:?}", other.err()),
            }
        }

        let without_origin = Log::new(&owner).state();
        let batch =
            Batch::seal(&header(&without_origin, owner.device.id()), &[op(X, 5, "name")], &key, &owner.device).unwrap();
        match open(&batch, &without_origin, |_| Some(key.clone())) {
            Err(Refusal::Never(why)) => assert_eq!(why, "a change stamped with another device's clock"),
            other => panic!("an unclaimed import clock must be refused: got {:?}", other.err()),
        }
    }

    /// A joining device whose card claims the import's clock number as its own gets no clock at
    /// all: it cannot send changes stamped as the import, nor any other (review-309).
    #[test]
    fn a_device_that_claims_the_imports_clock_sends_nothing() {
        let owner = person("Rohit");
        let member = person("Alex");
        let claimed = card(&member).card.clock;
        let w = krnl_core::new_id(krnl_core::Table::Workspaces);
        let g = genesis(
            "KRNL",
            &owner.keys,
            owner.name,
            card(&owner),
            0,
            None,
            Some(Origin { row: w.clone(), clock: claimed }),
        );
        let mut log = Log { ws: WorkspaceId(g.hash()), entries: vec![g] };
        log.admit(&owner, &member, Role::Member);
        let state = log.state();
        let card = &state.devices[&member.device.id()].card;
        assert_eq!(card.clock, claimed);
        assert!(clocks_of(&state, &member.device.id(), card).is_empty());
        let key = ScopeKey::create(1);
        let op = Op {
            hlc: krnl_core::Hlc { millis: 5, counter: 0, device: claimed }.encode(),
            table: krnl_core::Table::Workspaces.number(),
            id: w,
            field: "name".into(),
            value: Some(serde_json::json!("renamed as the import")),
        };
        let header = BatchHeader {
            workspace: state.workspace,
            scope: Scope::Workspace,
            author: member.device.id(),
            seq: 1,
            prev: None,
            key: key.id,
            log_heads: state.heads.clone(),
            salt: [7; 32],
        };
        let batch = Batch::seal(&header, &[op], &key, &member.device).unwrap();
        match open(&batch, &state, |_| Some(key.clone())) {
            Err(Refusal::Never(why)) => assert_eq!(why, "a change stamped with another device's clock"),
            other => panic!("the import's clock on a joiner must be refused: got {:?}", other.err()),
        }
    }

    /// A guest who removes their own device, naming their batch in the removal's cut, still may
    /// not write: the role is checked before the cut (review-309).
    #[test]
    fn a_guest_cannot_make_a_batch_count_by_removing_their_own_device() {
        let owner = person("Rohit");
        let guest = person("Sam");
        let mut log = Log::new(&owner);
        log.admit(&owner, &guest, Role::Guest);
        let state = log.state();
        let key = ScopeKey::create(1);
        let op = Op {
            hlc: krnl_core::Hlc { millis: 5, counter: 0, device: state.devices[&guest.device.id()].card.clock }
                .encode(),
            table: krnl_core::Table::Issues.number(),
            id: krnl_core::new_id(krnl_core::Table::Issues),
            field: "title".into(),
            value: Some(serde_json::json!("written by a guest")),
        };
        let header = BatchHeader {
            workspace: log.ws,
            scope: Scope::Issues,
            author: guest.device.id(),
            seq: 1,
            prev: None,
            key: key.id,
            log_heads: state.heads.clone(),
            salt: [7; 32],
        };
        let batch = Batch::seal(&header, &[op], &key, &guest.device).unwrap();
        match open(&batch, &state, |_| Some(key.clone())) {
            Err(Refusal::Never(why)) => assert_eq!(why, "a batch from someone who may not write in its scope"),
            other => panic!("a guest's batch must be refused: got {:?}", other.err()),
        }
        let cut = Cut { device: guest.device.id(), stream: Scope::Issues.stream(), seq: 1, head: batch.hash() };
        log.add(&guest, krnl_identity::Body::RemoveDevice { device: guest.device.id(), cuts: vec![cut] });
        let after = log.state();
        assert!(after.cuts.contains_key(&(guest.device.id(), Scope::Issues.stream())), "the guest's cut must count");
        match open(&batch, &after, |_| Some(key.clone())) {
            Err(Refusal::Never(why)) => assert_eq!(why, "a batch from someone who may not write in its scope"),
            other => panic!("a guest's cut must not let their batch in: got {:?}", other.err()),
        }
    }
}
