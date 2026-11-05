//! Sealed change batches and the key records that let members open them.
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

use anyhow::{anyhow, Result};
use krnl_store::Op;
use serde::{Deserialize, Serialize};

use crate::crypto::{self, Domain, Hash32, Sig, Wrapped};
use crate::keys::{DeviceId, DeviceKeys, KeyId, ScopeKey, UserId, UserKeys};
use crate::log::{State, WorkspaceId};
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
        let plain = serde_json::to_vec(ops)?;
        let ct = crypto::seal_once(&batch_key(key, &header), &header, &plain)?;
        let sig = device.sign.sign(Domain::Batch, &Batch::signed_bytes(&header, &ct));
        Ok(Batch { header, ct, sig })
    }
}

fn batch_key(key: &ScopeKey, header: &[u8]) -> [u8; 32] {
    crypto::derive_for(&key.secret, &Hash32::of(header).0, "krnl batch key v1")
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

/// Check a batch against the replayed log and open it. This is the only way from received bytes to
/// changes the store applies: the author is an enrolled device that may write in this scope (and,
/// if removed, only up to its cut), the signature is the author's, the scope key opens it, and every
/// change in it carries the author's clock number and belongs to the scope.
pub fn open(batch: &Batch, state: &State, key_for: impl Fn(&KeyId) -> Option<ScopeKey>) -> Result<Opened, Refusal> {
    let header = batch.peek().map_err(|e| Refusal::Never(format!("an unreadable header: {e}")))?;
    if header.workspace != state.workspace {
        return Err(Refusal::Never("a batch for another workspace".into()));
    }
    let hash = batch.hash();
    if !state.devices.contains_key(&header.author) {
        return Err(Refusal::Later("its author's device is not in the log this device has".into()));
    }
    let card =
        state.may_write(&header.author, header.scope, header.seq, &hash).map_err(|e| Refusal::Never(e.to_string()))?;
    header
        .author
        .0
        .verify(Domain::Batch, &Batch::signed_bytes(&batch.header, &batch.ct), &batch.sig)
        .map_err(|_| Refusal::Never("not signed by its author".into()))?;
    if (header.seq == 1) != header.prev.is_none() {
        return Err(Refusal::Never("a chain that does not start at 1".into()));
    }
    let key = key_for(&header.key).ok_or_else(|| Refusal::Later("this device does not hold its key".into()))?;
    let plain = crypto::open_once(&batch_key(&key, &batch.header), &batch.header, &batch.ct)
        .map_err(|e| Refusal::Never(e.to_string()))?;
    let ops: Vec<Op> =
        serde_json::from_slice(&plain).map_err(|e| Refusal::Never(format!("unreadable changes: {e}")))?;
    for op in &ops {
        let hlc = krnl_core::Hlc::decode(&op.hlc)
            .ok_or_else(|| Refusal::Never("a change with a bad clock reading".into()))?;
        if hlc.device != card.hlc_device {
            return Err(Refusal::Never("a change stamped with another device's clock".into()));
        }
        let table = krnl_core::Table::from_number(op.table)
            .ok_or_else(|| Refusal::Never("a change to an unknown table".into()))?;
        if Scope::of(table) != header.scope {
            return Err(Refusal::Never("a change outside the batch's scope".into()));
        }
    }
    Ok(Opened { header, hash, ops })
}

/// A scope key wrapped to some members' user keys, signed by the device that wrapped it. Each holder
/// checks the key it unwraps against the key id, which commits to it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Debug)]
pub struct KeyRecord {
    pub workspace: WorkspaceId,
    pub scope: Scope,
    pub key: KeyId,
    pub version: u32,
    pub by: DeviceId,
    pub wraps: Vec<(UserId, Wrapped)>,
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

    pub fn open(&self) -> Result<KeyRecord> {
        let r: KeyRecord = postcard::from_bytes(&self.bytes)?;
        r.by.0.verify(Domain::KeyRecord, &self.bytes, &self.sig)?;
        Ok(r)
    }
}

fn wrap_aad(workspace: &WorkspaceId, scope: Scope, key: &KeyId, version: u32, to: &UserId) -> Vec<u8> {
    postcard::to_stdvec(&(workspace, scope, key, version, to)).expect("serialises")
}

/// Wrap `key` to each of `to` (their user HPKE keys).
pub fn wrap_key(
    workspace: &WorkspaceId,
    scope: Scope,
    key: &ScopeKey,
    to: &[(UserId, crate::crypto::KemPub)],
    device: &DeviceKeys,
) -> Result<SignedKeyRecord> {
    let mut wraps = Vec::new();
    for (user, kem) in to {
        let aad = wrap_aad(workspace, scope, &key.id, key.version, user);
        wraps.push((*user, crypto::wrap(kem, Domain::KeyWrap, &aad, &key.secret)?));
    }
    let record = KeyRecord { workspace: *workspace, scope, key: key.id, version: key.version, by: device.id(), wraps };
    let bytes = postcard::to_stdvec(&record)?;
    Ok(SignedKeyRecord { sig: device.sign.sign(Domain::KeyRecord, &bytes), bytes })
}

/// The key in `record` wrapped to `me`, if any, checked against its id. A record counts only
/// if a current member's device made it.
pub fn unwrap_key(record: &SignedKeyRecord, state: &State, me: &UserKeys) -> Result<Option<(Scope, ScopeKey)>> {
    let r = record.open()?;
    if r.workspace != state.workspace || state.live_device(&r.by).is_none() {
        return Err(anyhow!("a key record from outside the workspace"));
    }
    let Some((_, w)) = r.wraps.iter().find(|(u, _)| u == &me.id()) else { return Ok(None) };
    let secret =
        crypto::unwrap(&me.kem, Domain::KeyWrap, &wrap_aad(&r.workspace, r.scope, &r.key, r.version, &me.id()), w)?;
    let key = ScopeKey {
        id: r.key,
        version: r.version,
        secret: secret.try_into().map_err(|_| anyhow!("a scope key is 32 bytes"))?,
    };
    if KeyId::of(&key.secret) != key.id {
        return Err(anyhow!("a wrapped key that does not match its id"));
    }
    Ok(Some((r.scope, key)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::SignSecret;
    use crate::keys::UserSeeds;
    use crate::log::{genesis, replay, Body, DeviceCard, Entry, Join, Role, SignedEntry, UserCard};

    fn device(user: &UserKeys, seed: u8) -> (DeviceKeys, DeviceCard) {
        let d = DeviceKeys::from_root([seed; 32]);
        let card = DeviceCard {
            device: d.id(),
            user: user.id(),
            kem: d.kem_pub.clone(),
            endpoint: *d.iroh_secret().public().as_bytes(),
            hlc_device: seed as u64,
            name: String::new(),
        };
        (d, card)
    }

    /// An owner on device 1 and a member on device 2, and a batch from the member's device whose
    /// header says it came from the owner's.
    #[test]
    fn a_member_cannot_write_in_another_devices_name() {
        let owner = UserKeys::from_seeds(UserSeeds { sign: [1; 32], kem: [2; 32] });
        let member = UserKeys::from_seeds(UserSeeds { sign: [3; 32], kem: [4; 32] });
        let g = genesis("KRNL", &owner, "Rohit");
        let ws = WorkspaceId(g.hash());
        let at = |parents, author: &UserKeys, at_ms, body| {
            SignedEntry::sign(&Entry { workspace: Some(ws), parents, author: author.id(), at_ms, body }, &author.sign)
        };
        let (owner_device, owner_card) = device(&owner, 1);
        let enrol = at(vec![g.hash()], &owner, 1, Body::EnrolDevice { card: owner_card.clone() });
        let invite = SignSecret::from_seed([9; 32]);
        let inv = at(
            vec![enrol.hash()],
            &owner,
            2,
            Body::Invite { key: invite.public(), role: Role::Member, expires_ms: 99 },
        );
        let (member_device, member_card) = device(&member, 2);
        let user = UserCard { user: member.id(), kem: member.kem_pub.clone(), name: String::new() };
        let join = Join {
            workspace: ws,
            invite: invite.public(),
            proof: invite.sign(Domain::InviteProof, &Join::proof_bytes(&ws, &user, &member_card)),
            device_sig: member.sign.sign(Domain::DeviceCard, &Join::device_bytes(&ws, &member_card)),
            user,
            device: member_card,
        };
        let admit = at(vec![inv.hash()], &owner, 3, Body::Admit { join: Box::new(join) });
        let state = replay(&ws, &[g, enrol, inv, admit]).unwrap();
        let key = ScopeKey::create(1);

        let op = |device: u64| Op {
            hlc: krnl_core::Hlc { millis: 5, counter: 0, device }.encode(),
            table: krnl_core::Table::Issues.number(),
            id: krnl_core::new_id(krnl_core::Table::Issues),
            field: "title".into(),
            value: Some(serde_json::json!("written as the owner")),
        };
        let header = |author| BatchHeader {
            workspace: ws,
            scope: Scope::Issues,
            author,
            seq: 1,
            prev: None,
            key: key.id,
            log_heads: state.heads.clone(),
            salt: [7; 32],
        };

        let honest =
            Batch::seal(&header(owner_device.id()), &[op(owner_card.hlc_device)], &key, &owner_device).unwrap();
        assert!(open(&honest, &state, |_| Some(key.clone())).is_ok());

        let header_bytes = postcard::to_stdvec(&header(owner_device.id())).unwrap();
        let plain = serde_json::to_vec(&[op(owner_card.hlc_device)]).unwrap();
        let ct = crypto::seal_once(&batch_key(&key, &header_bytes), &header_bytes, &plain).unwrap();
        let sig = member_device.sign.sign(Domain::Batch, &Batch::signed_bytes(&header_bytes, &ct));
        let forged = Batch { header: header_bytes, ct, sig };
        match open(&forged, &state, |_| Some(key.clone())) {
            Err(Refusal::Never(why)) => assert_eq!(why, "not signed by its author"),
            other => panic!("a forged author got through: {:?}", other.err()),
        }

        let stamped_as_owner =
            Batch::seal(&header(member_device.id()), &[op(owner_card.hlc_device)], &key, &member_device).unwrap();
        match open(&stamped_as_owner, &state, |_| Some(key.clone())) {
            Err(Refusal::Never(why)) => assert_eq!(why, "a change stamped with another device's clock"),
            other => panic!("a change in another device's clock got through: {:?}", other.err()),
        }
    }
}
