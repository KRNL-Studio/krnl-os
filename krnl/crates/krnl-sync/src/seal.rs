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

use std::borrow::Borrow;
use std::collections::{BTreeMap, BTreeSet};

use anyhow::{anyhow, ensure, Context, Result};
use krnl_core::sync_types::{
    BatchProvenance, Change, Feature, Field, Operation, RowMutation, RowOrigin, Scope as V2Scope, WriteKind, FORMAT,
};
use krnl_core::{AppError, Table};
use krnl_identity::log::replay_at;
use krnl_identity::{
    Bootstrap, DeviceCard, DeviceId, DeviceKeys, Domain, Entry, Hash32, ScopeRight, Sig, State, WorkspaceId,
};
use krnl_store::Op;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::aead::{derive_for, open_once, seal_once};
use crate::cut_proof::{eligibility, uncapped_stream, Eligibility};
use crate::keys::{KeyId, ScopeKey};
use crate::scope::{
    v2_address, v2_export_operation, v2_scope_needs_rotation, v2_signed_cuts, v2_table, Scope, V2Routing,
};
use crate::store::{SyncDb, V2Head, V2Link, V2Stream};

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
        // device see a second origin and stop syncing (`profile::same_origin`). With no origin,
        // only the first device creates a workspace row: a device in a workspace holds one
        // (`profile::one_workspace`), and a member's second would stop every device sealing.
        if table == krnl_core::Table::Workspaces && op.field == "_creationTime" {
            let creates = match &state.origin {
                Some(o) => o.row == op.id && o.clock == hlc.device,
                None => state.devices.get(&header.author).is_some_and(|d| d.enrolled_by == state.workspace.0),
            };
            if !creates {
                return Err(Refusal::Never("a second creation of the workspace's row".into()));
            }
        }
    }
    Ok(Opened { header, hash, ops })
}

const V2_BATCH_DOMAIN: &[u8] = b"\0krnl/sync/2 batch\0";
const V2_HEADER_BYTES: usize = 256 * 1024;
const V2_BATCH_BYTES: usize = 8 * 1024 * 1024;

pub(crate) fn check_outbox(state: &State, local: DeviceId, groups: &BTreeMap<V2Scope, Vec<RowMutation>>) -> Result<()> {
    if groups.is_empty() {
        return Ok(());
    }
    ensure!(
        !state.heads.is_empty() && state.heads.len() <= krnl_identity::log::MAX_PARENTS,
        "invalid shared write frontier"
    );
    let bootstrap = v2_bootstrap(state).map_err(|error| anyhow!("shared write: {error:?}"))?;
    let author = V2Author::at(state, local, bootstrap)?;
    let mut total = 0;
    for (scope, mutations) in groups {
        // Captured imports are still local here. Sealing signs the exact envelope pin
        // before exposing it to another replica.
        author.validate_batch(scope, mutations, author.authority.is_some_and(|authority| authority.device == local))?;
        let wire = V2_HEADER_BYTES + serde_json::to_vec(mutations)?.len() + GCM_TAG_BYTES;
        if wire > V2_BATCH_BYTES {
            return Err(AppError::app("bad_request", "shared write exceeds the sync batch size limit").into());
        }
        // Postcard lengths and signature, in addition to signed header and ciphertext.
        total += wire + 128;
    }
    if groups.len() > crate::store::V2_ROUND_ITEMS || total > crate::store::V2_PEER_STAGING_BYTES {
        return Err(AppError::app("bad_request", "shared write exceeds the sync transaction size limit").into());
    }
    Ok(())
}
pub(crate) const SEED_PAYLOAD_BUDGET: usize = V2_BATCH_BYTES - V2_HEADER_BYTES - GCM_TAG_BYTES;

const GCM_TAG_BYTES: usize = 16;

/// Scoped key material. Including the full scope in the ID prevents a valid key from being
/// substituted for another place, feature, workspace or epoch.
pub struct V2BatchKey {
    scope: V2Scope,
    id: KeyId,
    secret: Zeroizing<[u8; 32]>,
}

impl V2BatchKey {
    pub fn new(scope: V2Scope, secret: &[u8; 32]) -> Result<Self> {
        scope.validate()?;
        ensure!(scope.epoch > 0, "invalid v2 key epoch");
        let identity = derive_for(secret, &serde_json::to_vec(&scope)?, "krnl scope key ID v2");
        Ok(Self { scope, id: KeyId(*identity), secret: Zeroizing::new(*secret) })
    }

    pub fn scope(&self) -> &V2Scope {
        &self.scope
    }

    pub fn id(&self) -> KeyId {
        self.id
    }

    pub(crate) fn secret_bytes(&self) -> &[u8; 32] {
        &self.secret
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct V2BatchHeader {
    pub format: u16,
    pub workspace: WorkspaceId,
    pub scope: V2Scope,
    pub author: DeviceId,
    pub sequence: u64,
    pub previous: Option<Hash32>,
    pub key: KeyId,
    /// Sorted unique membership and control DAG heads.
    pub frontier: Vec<Hash32>,
    pub salt: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct V2Batch {
    pub header: Vec<u8>,
    pub ciphertext: Vec<u8>,
    pub signature: Sig,
}

impl V2Batch {
    pub fn hash(&self) -> Hash32 {
        Hash32::of(&signed_v2_bytes(&self.header, &self.ciphertext))
    }

    pub fn seal(
        mut header: V2BatchHeader,
        mutations: &[RowMutation],
        key: &V2BatchKey,
        author: &DeviceKeys,
    ) -> Result<Self> {
        ensure!(
            header.scope == key.scope && header.key == key.id && header.author == author.id(),
            "v2 batch header disagrees with its key or signer"
        );
        ensure!(header.format == FORMAT, "unsupported v2 batch format");
        header.frontier.sort_unstable();
        header.frontier.dedup();
        header.salt = *krnl_identity::crypto::random32();
        let header = serde_json::to_vec(&header)?;
        let plain = Zeroizing::new(serde_json::to_vec(mutations)?);
        ensure!(
            header.len() <= V2_HEADER_BYTES && header.len() + plain.len() + GCM_TAG_BYTES <= V2_BATCH_BYTES,
            "v2 batch exceeds size limit"
        );
        let ciphertext = seal_once(&batch_key_v2(key, &header), &header, &plain)?;
        let signature = author.sign(Domain::Batch, &signed_v2_bytes(&header, &ciphertext));
        Ok(Self { header, ciphertext, signature })
    }

    /// Verify signed routing metadata before looking up any encryption key. The authenticated
    /// header can be retained as fork evidence even while opening it awaits dependencies.
    pub fn authenticate<'a>(
        &'a self,
        current: &State,
        log: &BTreeMap<Hash32, Entry>,
    ) -> std::result::Result<AuthenticatedV2Batch<'a>, V2Refusal> {
        self.authenticate_with(current, |frontier| replay_at(&current.workspace, log, frontier))
    }

    pub(crate) fn authenticate_with<'a, S: Borrow<State>>(
        &'a self,
        current: &State,
        replay_frontier: impl FnOnce(&[Hash32]) -> Result<Option<S>>,
    ) -> std::result::Result<AuthenticatedV2Batch<'a>, V2Refusal> {
        if self.header.len() > V2_HEADER_BYTES
            || self.ciphertext.len() < GCM_TAG_BYTES
            || self.ciphertext.len() > V2_BATCH_BYTES - self.header.len()
        {
            return Err(V2Refusal::Rejected("invalid v2 batch size".into()));
        }
        let signed = signed_v2_bytes(&self.header, &self.ciphertext);
        let header: V2BatchHeader = serde_json::from_slice(&self.header).map_err(V2Refusal::rejected)?;
        header.author.0.verify(Domain::Batch, &signed, &self.signature).map_err(V2Refusal::rejected)?;
        if header.format != FORMAT {
            return Err(V2Refusal::Rejected("unsupported batch format".into()));
        }
        if serde_json::to_vec(&header).map_err(V2Refusal::rejected)? != self.header
            || header.frontier.is_empty()
            || header.frontier.len() > krnl_identity::log::MAX_PARENTS
            || !header.frontier.windows(2).all(|heads| heads[0] < heads[1])
        {
            return Err(V2Refusal::Rejected("noncanonical v2 header or frontier".into()));
        }
        header.scope.validate().map_err(V2Refusal::rejected)?;
        let link = V2Link { sequence: header.sequence, hash: Hash32::of(&signed), previous: header.previous };
        link.validate().map_err(V2Refusal::rejected)?;
        let bootstrap = v2_bootstrap(current)?;
        if header.workspace != current.workspace || header.scope.workspace.id() != bootstrap.workspace_row {
            return Err(V2Refusal::Rejected("batch belongs to another workspace".into()));
        }
        let past = replay_frontier(&header.frontier).map_err(V2Refusal::rejected)?.ok_or(V2Refusal::WaitingFrontier)?;
        let past = past.borrow();
        if v2_bootstrap(past)? != bootstrap {
            return Err(V2Refusal::Rejected("batch uses another bootstrap".into()));
        }
        let address = v2_address(&header.scope);
        if past.scope_right(&header.author, &address, header.scope.epoch) != Some(ScopeRight::Edit) {
            return Err(V2Refusal::Rejected("author had no edit grant at the signed frontier".into()));
        }
        let author = V2Author::at(past, header.author, bootstrap).map_err(V2Refusal::rejected)?;
        let pinned_baseline = current
            .controls
            .baseline_batches
            .get(&link.hash)
            .is_some_and(|pin| Some(*pin) == author.authority && pin.device == header.author);
        Ok(AuthenticatedV2Batch { batch: self, header, link, author, pinned_baseline })
    }
}

#[derive(Debug)]
pub enum V2Refusal {
    WaitingFrontier,
    WaitingKey,
    WaitingRotation,
    WaitingProof(V2Head),
    Forked(u64),
    UpgradeRequired,
    ControlUnavailable,
    Rejected(String),
}

impl V2Refusal {
    fn rejected(error: impl std::fmt::Display) -> Self {
        Self::Rejected(error.to_string())
    }
}

fn v2_bootstrap(state: &State) -> std::result::Result<&Bootstrap, V2Refusal> {
    if !state.up_to_date() || state.controls.bootstrap.as_ref().is_some_and(|b| b.protocol_floor > FORMAT) {
        return Err(V2Refusal::UpgradeRequired);
    }
    state.shared_controls().and_then(|controls| controls.bootstrap.as_ref()).ok_or(V2Refusal::ControlUnavailable)
}

pub struct AuthenticatedV2Batch<'a> {
    batch: &'a V2Batch,
    header: V2BatchHeader,
    link: V2Link,
    author: V2Author,
    pinned_baseline: bool,
}

pub struct OpenedV2Batch {
    pub header: V2BatchHeader,
    pub provenance: BatchProvenance,
    /// Row admission must resolve and verify these mutations before any app-store apply.
    pub mutations: Vec<RowMutation>,
}

impl AuthenticatedV2Batch<'_> {
    pub fn header(&self) -> &V2BatchHeader {
        &self.header
    }

    pub fn link(&self) -> V2Link {
        self.link
    }

    pub fn stream(&self) -> V2Stream {
        V2Stream { scope: self.header.scope.clone(), author: self.header.author }
    }

    /// Enforce current cuts independently of the historical write grant, then decrypt and
    /// validate the operation vocabulary. Key lookup is deliberately after all policy checks.
    pub fn open(
        self,
        current: &State,
        log: &BTreeMap<Hash32, Entry>,
        history: &SyncDb,
        key_for: impl FnOnce(&V2Scope, KeyId) -> Option<V2BatchKey>,
    ) -> std::result::Result<OpenedV2Batch, V2Refusal> {
        if current.workspace != self.header.workspace || v2_bootstrap(current)? != &self.author.bootstrap {
            return Err(V2Refusal::Rejected("batch bootstrap changed".into()));
        }
        let stream = self.stream();
        match eligibility(history, current, &stream, self.link).map_err(V2Refusal::rejected)? {
            Eligibility::Eligible => {}
            Eligibility::Waiting(next) => return Err(V2Refusal::WaitingProof(next)),
            Eligibility::OutsideCut => return Err(V2Refusal::Rejected("batch is outside the signed cut".into())),
            Eligibility::PolicyBlocked => {
                return Err(V2Refusal::Rejected("the stream no longer has an edit grant or signed cut".into()));
            }
            Eligibility::Forked { first_ambiguous } => return Err(V2Refusal::Forked(first_ambiguous)),
        }
        if uncapped_stream(current, &stream) == Some(stream.scope.epoch)
            && v2_signed_cuts(current, &stream.scope, stream.author).is_empty()
            && v2_scope_needs_rotation(current, log, &stream.scope).map_err(V2Refusal::rejected)?
        {
            return Err(V2Refusal::WaitingRotation);
        }
        self.open_payload(key_for)
    }

    // Local recovery must associate a retained envelope before applying its current cut.
    pub(crate) fn open_payload(
        self,
        key_for: impl FnOnce(&V2Scope, KeyId) -> Option<V2BatchKey>,
    ) -> std::result::Result<OpenedV2Batch, V2Refusal> {
        let stream = self.stream();
        let key = key_for(&stream.scope, self.header.key).ok_or(V2Refusal::WaitingKey)?;
        if key.scope != stream.scope || key.id != self.header.key {
            return Err(V2Refusal::Rejected("batch and key scope or ID disagree".into()));
        }
        let aad = &self.batch.header;
        let payload = open_once(&batch_key_v2(&key, aad), aad, &self.batch.ciphertext).map_err(V2Refusal::rejected)?;
        let mutations: Vec<RowMutation> = serde_json::from_slice(&payload).map_err(V2Refusal::rejected)?;
        self.author.validate_batch(&stream.scope, &mutations, self.pinned_baseline).map_err(V2Refusal::rejected)?;
        Ok(OpenedV2Batch {
            provenance: BatchProvenance {
                scope: stream.scope,
                author: stream.author.0 .0,
                sequence: self.link.sequence,
                batch_hash: self.link.hash.0,
            },
            header: self.header,
            mutations,
        })
    }
}

/// Keep the target ID inside a separately encrypted operation value. A reader of the
/// enclosing batch sees a placeholder unless it can also open the target scope.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProtectedReference {
    target: V2Scope,
    key: KeyId,
    salt: [u8; 32],
    encrypted: Vec<u8>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct ReferencePlan {
    pub row: krnl_core::sync_types::TypedRowId,
    pub field: String,
    pub target: V2Scope,
}

pub(crate) type ResolvedReferences = BTreeMap<(krnl_core::sync_types::TypedRowId, String), V2Scope>;

fn reference_context(
    source: &V2Scope,
    row: &krnl_core::sync_types::TypedRowId,
    transaction: krnl_core::sync_types::TransactionId,
    field: &Field,
    clock: krnl_core::Hlc,
    reference: &ProtectedReference,
) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&(
        source,
        row,
        transaction,
        field,
        clock.encode(),
        &reference.target,
        reference.key,
        reference.salt,
    ))?)
}

const REF_LABEL: &str = "krnl protected sync reference v2";

pub(crate) fn protect_references(
    source: &V2Scope,
    mutations: &mut [RowMutation],
    plan: &[ReferencePlan],
    mut key_for: impl FnMut(&V2Scope) -> Result<V2BatchKey>,
) -> Result<()> {
    for mutation in mutations {
        for item in plan.iter().filter(|item| item.row == mutation.row) {
            let op = mutation
                .operations
                .iter_mut()
                .find(|op| {
                    matches!(&op.change,
                        Change::Set { field: Field::Column(field), .. } if field == &item.field
                    )
                })
                .context("protected reference has no captured operation")?;
            let Change::Set { field, value } = &mut op.change else { unreachable!() };
            let key = key_for(&item.target)?;
            let mut reference = ProtectedReference {
                target: item.target.clone(),
                key: key.id(),
                salt: *krnl_identity::crypto::random32(),
                encrypted: Vec::new(),
            };
            let aad = reference_context(source, &mutation.row, mutation.transaction, field, op.hlc, &reference)?;
            let subkey = derive_for(key.secret_bytes(), &Hash32::of(&aad).0, REF_LABEL);
            reference.encrypted = seal_once(&subkey, &aad, &Zeroizing::new(serde_json::to_vec(value)?))?;
            *value = serde_json::to_value(reference)?;
        }
    }
    Ok(())
}

impl OpenedV2Batch {
    pub(crate) fn resolve_references(
        &mut self,
        mut can_read: impl FnMut(&V2Scope) -> bool,
        mut key_for: impl FnMut(&V2Scope, KeyId) -> Result<Option<V2BatchKey>>,
    ) -> std::result::Result<ResolvedReferences, V2Refusal> {
        let mut resolved = BTreeMap::new();
        for mutation in &mut self.mutations {
            let relations = krnl_core::parents::sync_relations(mutation.row.table());
            for op in &mut mutation.operations {
                let Change::Set { field, value } = &mut op.change else { continue };
                let Field::Column(name) = field else { continue };
                let name = name.clone();
                let Some(relation) = relations.iter().find(|relation| relation.field == name) else { continue };
                if !value.is_object() {
                    continue;
                }
                let reference: ProtectedReference =
                    serde_json::from_value(value.clone()).map_err(V2Refusal::rejected)?;
                if reference.target.workspace != self.header.scope.workspace || reference.target == self.header.scope {
                    return Err(V2Refusal::Rejected("invalid protected reference scope".into()));
                }
                if !can_read(&reference.target) {
                    if relation.dependency == krnl_core::parents::SyncDependency::Required {
                        return Err(V2Refusal::WaitingKey);
                    }
                    op.change = Change::Clear { field: field.clone() };
                    continue;
                }
                let key = key_for(&reference.target, reference.key)
                    .map_err(V2Refusal::rejected)?
                    .ok_or(V2Refusal::WaitingKey)?;
                if key.scope() != &reference.target || key.id() != reference.key {
                    return Err(V2Refusal::Rejected("reference and target key disagree".into()));
                }
                let aad = reference_context(
                    &self.header.scope,
                    &mutation.row,
                    mutation.transaction,
                    field,
                    op.hlc,
                    &reference,
                )
                .map_err(V2Refusal::rejected)?;
                let subkey = derive_for(key.secret_bytes(), &Hash32::of(&aad).0, REF_LABEL);
                let plaintext = open_once(&subkey, &aad, &reference.encrypted).map_err(V2Refusal::rejected)?;
                let id: String = serde_json::from_slice(&plaintext).map_err(V2Refusal::rejected)?;
                krnl_core::sync_types::TypedRowId::new(relation.table, id.clone()).map_err(V2Refusal::rejected)?;
                resolved.insert((mutation.row.clone(), name), reference.target);
                *value = serde_json::Value::String(id);
            }
        }
        Ok(resolved)
    }
}

struct V2Author {
    device: DeviceId,
    clock: u64,
    authority: Option<krnl_identity::AuthorityEpoch>,
    role: krnl_identity::Role,
    principal: String,
    bootstrap: Bootstrap,
}

impl V2Author {
    fn at(state: &State, device: DeviceId, bootstrap: &Bootstrap) -> Result<Self> {
        let (card, member) = state.live_device(&device).context("batch author is not enrolled")?;
        let (_, principal) = state.shared_principal(&device).context("batch author is not bound")?;
        Ok(Self {
            device,
            clock: card.card.clock,
            authority: state.controls.authority,
            role: member.role,
            principal: principal.into(),
            bootstrap: bootstrap.clone(),
        })
    }

    fn validate_batch(&self, scope: &V2Scope, mutations: &[RowMutation], pinned_baseline: bool) -> Result<()> {
        ensure!(!mutations.is_empty(), "empty v2 batch");
        let mut rows = BTreeSet::new();
        for mutation in mutations {
            ensure!(rows.insert(&mutation.row), "v2 batch repeats a typed row ID");
            self.validate_mutation(scope, mutation, pinned_baseline)?;
        }
        Ok(())
    }

    fn validate_mutation(&self, scope: &V2Scope, mutation: &RowMutation, pinned_baseline: bool) -> Result<()> {
        let table = mutation.row.table();
        let routing = v2_table(table).context("device-local table in a v2 batch")?;
        if table == Table::Users && mutation.row.id() != self.principal {
            ensure!(
                self.authority.is_some_and(|authority| authority.device == self.device)
                    && (mutation.placement.before.is_none()
                        || mutation.operations.iter().all(|op| op.kind == WriteKind::Baseline)),
                "an author cannot publish another principal's app user data"
            );
        }
        ensure!(
            routing.feature == scope.feature || (routing.routing == V2Routing::Run && scope.feature == Feature::Chat),
            "table does not use this v2 feature"
        );
        let placement = &mutation.placement;
        ensure!(
            placement.before.iter().chain(placement.after.iter()).all(|address| address == scope)
                && placement.before.iter().chain(placement.after.iter()).next().is_some(),
            "claimed placement disagrees with batch scope"
        );
        ensure!(!mutation.operations.is_empty(), "empty v2 row mutation");
        let mut creation = false;
        let mut deletion = false;
        let mut fields = BTreeSet::new();
        for op in &mutation.operations {
            ensure!(v2_export_operation(table, op).as_ref() == Some(op), "device-local data in a v2 batch");
            match op.kind {
                WriteKind::User => ensure!(
                    op.hlc != Operation::BASELINE_CLOCK
                        && op.hlc.device == self.clock
                        && op.hlc.millis < 10_000_000_000_000
                        && op.hlc.counter <= 999_999,
                    "invalid v2 user clock"
                ),
                WriteKind::Baseline => {
                    ensure!(op.hlc == Operation::BASELINE_CLOCK && pinned_baseline, "baseline batch has no signed pin");
                    let matches_pin = match &mutation.origin {
                        RowOrigin::Imported(origin) => self.bootstrap.origin.as_ref().is_some_and(|pin| {
                            pin.archive_sha256 == origin.archive_sha256 && pin.importer_plan == origin.importer_plan
                        }),
                        RowOrigin::LegacyBaseline { manifest } => self.bootstrap.baseline.0 == *manifest,
                        RowOrigin::Created { .. } => false,
                    };
                    ensure!(matches_pin, "baseline does not match the signed workspace origin");
                }
            }
            let (field, value) = match &op.change {
                Change::Set { field, value } => (field, Some(value)),
                Change::Clear { field } => (field, None),
                Change::Delete => {
                    ensure!(mutation.operations.len() == 1, "a deletion must be the only operation");
                    if table == Table::Workspaces {
                        ensure!(self.role == krnl_identity::Role::Owner, "only an owner can delete the workspace");
                    }
                    deletion = true;
                    continue;
                }
            };
            ensure!(fields.insert(field), "v2 mutation repeats a field");
            let key = match field {
                Field::ValuesPresent => continue, // The export check above requires a database row and a boolean.
                Field::Cell(key) => key,
                Field::Column(key) if key == "_creationTime" => {
                    ensure!(
                        value.and_then(serde_json::Value::as_f64).is_some_and(|v| v.is_finite() && v >= 0.0),
                        "invalid row creation marker"
                    );
                    creation = true;
                    if op.kind == WriteKind::User {
                        ensure!(
                            matches!(&mutation.origin, RowOrigin::Created { device, transaction }
                                if *device == self.device.0.0 && *transaction == mutation.transaction),
                            "creation origin does not name its signer and transaction"
                        );
                    }
                    key
                }
                Field::Column(key) => {
                    ensure!(!key.starts_with('_'), "reserved column in a v2 batch");
                    if table == Table::Workspaces && op.kind == WriteKind::User {
                        // TS: hub/convex/workspaces.ts (updateWorkspace, setAgentTriage)
                        match key.as_str() {
                            "agentTriage" => ensure!(self.role.can_admin(), "only an owner or admin can change Triage"),
                            "name" | "color" => {
                                ensure!(self.role.can_admin(), "only an owner or admin can change workspace settings");
                            }
                            "createdBy" => anyhow::bail!("workspace creator is immutable"),
                            _ => {}
                        }
                    }
                    key
                }
            };
            ensure!(!key.contains('\0'), "U+0000 in v2 field name");
            if let Some(value) = value {
                ensure!(!contains_v2_nul_key(value), "U+0000 in v2 object key");
            }
        }
        ensure!(
            creation == placement.before.is_none() && deletion == placement.after.is_none(),
            "mutation kind disagrees with its placement"
        );
        if table == Table::Workspaces && creation {
            ensure!(
                mutation.operations.iter().all(|op| op.kind == WriteKind::Baseline),
                "the pinned workspace creation must come from its baseline"
            );
        }
        Ok(())
    }
}

fn signed_v2_bytes(header: &[u8], ciphertext: &[u8]) -> Vec<u8> {
    let mut signed = V2_BATCH_DOMAIN.to_vec();
    signed.extend(Batch::signed_bytes(header, ciphertext));
    signed
}

fn batch_key_v2(key: &V2BatchKey, header: &[u8]) -> Zeroizing<[u8; 32]> {
    derive_for(key.secret_bytes(), &Hash32::of(header).0, "krnl batch key v2")
}

fn contains_v2_nul_key(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Object(object) => {
            object.iter().any(|(key, value)| key.contains('\0') || contains_v2_nul_key(value))
        }
        serde_json::Value::Array(values) => values.iter().any(contains_v2_nul_key),
        _ => false,
    }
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
