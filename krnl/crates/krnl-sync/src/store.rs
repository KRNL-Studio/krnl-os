//! This device's sync database, encrypted with SQLCipher under the device's own sync database
//! key (`krnl_identity::DeviceKeys::sync_database_key`). It holds the membership log entries, key
//! records, scope keys this device opened, sealed batches it holds and passes on, batches it
//! refused, and a few settings. Storage only: what may be kept, and whether it counts, is the
//! profile's to judge. Until krnl-store has named migrations per module, sync keeps its tables in
//! this file of its own.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, RwLock};

use anyhow::{anyhow, ensure, Context, Result};
use krnl_core::sync_types::{Scope as V2Scope, TypedRowId};
use krnl_identity::{DeviceId, Hash32, SignedEntry};
use krnl_store::rusqlite::{self, params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::blob_transfer::SignedBlobManifest;
use crate::keys::{ScopeKey, SignedKeyRecord};
use crate::scope::Scope;
use crate::seal::{Batch, BatchHeader, V2BatchKey};

mod removal;
pub(crate) use removal::{RemovalIntent, RemovalRotation};

pub const V2_FRAME_BYTES: usize = 256 * 1024;
pub const V2_ROUND_BYTES: usize = 8 * 1024 * 1024;
pub const V2_ROUND_ITEMS: usize = 512;
pub const V2_PEER_STAGING_BYTES: usize = 64 * 1024 * 1024;
pub const V2_CORE_STAGING_BYTES: usize = 256 * 1024 * 1024;
const V2_AUTHOR_PENDING_BYTES: usize = 32 * 1024 * 1024;
const V2_CORE_PENDING_BYTES: usize = 128 * 1024 * 1024;
const V2_PENDING_EVIDENCE_BYTES: usize = 32 * 1024 * 1024;
const V2_PENDING_OVERHEAD: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct V2Stream {
    pub scope: V2Scope,
    pub author: DeviceId,
}

/// A branch link whose signed header was independently verified by the caller.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct V2Link {
    pub sequence: u64,
    pub hash: Hash32,
    pub previous: Option<Hash32>,
}

impl V2Link {
    pub fn validate(self) -> Result<()> {
        ensure!(
            (1..=i64::MAX as u64).contains(&self.sequence)
                && (self.sequence == 1) == self.previous.is_none()
                && self.hash != Hash32([0; 32])
                && self.previous != Some(Hash32([0; 32])),
            "invalid v2 history link"
        );
        Ok(())
    }
}

pub(crate) const V2_OUTBOUND_INTENT: &str = "outbound-intent/2";
pub(crate) const V2_APPLY_INTENT: &str = "apply-intent/2";

/// A newly sealed item accompanying an outbound journal scan.
pub struct V2OutboundBatch<'a> {
    pub stream: &'a V2Stream,
    pub link: V2Link,
    pub bytes: &'a [u8],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum V2HistoryRoute {
    Control,
    Key(V2Scope, DeviceId),
    Batch(V2Stream),
    Blob(V2Scope),
}

impl V2HistoryRoute {
    fn encoded(&self) -> Result<Vec<u8>> {
        match self {
            Self::Control => {}
            Self::Key(scope, _) | Self::Blob(scope) | Self::Batch(V2Stream { scope, .. }) => scope.validate()?,
        }
        Ok(serde_json::to_vec(self)?)
    }
}

/// This route-local cursor has offset zero after a complete item. A positive offset resumes
/// the item at this exact position. Newly inserted items always get a greater position.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct V2Cursor {
    pub position: i64,
    pub offset: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct V2Chunk {
    pub position: i64,
    pub hash: Hash32,
    pub offset: usize,
    pub total: usize,
    pub bytes: Vec<u8>,
}

impl V2Chunk {
    pub fn continuation(&self) -> V2Cursor {
        let end = self.offset + self.bytes.len();
        V2Cursor { position: self.position, offset: if end < self.total { end } else { 0 } }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct V2Head {
    pub sequence: u64,
    pub hash: Option<Hash32>,
}

impl V2Head {
    pub fn checked(sequence: u64, hash: Option<Hash32>) -> Result<Self> {
        ensure!(
            sequence <= i64::MAX as u64 && (sequence == 0) == hash.is_none() && hash != Some(Hash32([0; 32])),
            "invalid v2 stream head"
        );
        Ok(Self { sequence, hash })
    }

    pub fn from_cut(sequence: u64, hash: Hash32) -> Result<Self> {
        Self::checked(sequence, (hash != Hash32([0; 32])).then_some(hash))
    }

    pub fn proof_id(self) -> Hash32 {
        let mut bytes = [0; 40];
        bytes[..8].copy_from_slice(&self.sequence.to_le_bytes());
        bytes[8..].copy_from_slice(&self.hash.unwrap_or(Hash32([0; 32])).0);
        Hash32::of(&bytes)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum V2CutVerdict {
    OnBranch,
    Outside,
    Waiting(V2Head),
}

#[derive(Clone, Debug)]
pub struct V2InventoryItem {
    pub position: i64,
    pub stream: V2Stream,
    pub head: V2Head,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2ProofProgress {
    pub anchor: V2Head,
    /// The next exact node to prove while walking backward. Empty means complete.
    pub next: V2Head,
}

const V2_STORE_SCHEMA: &str = "
    create table if not exists v2_history (
        position integer primary key autoincrement, route blob not null, hash blob not null,
        seq integer not null, prev blob, bytes integer not null,
        unique (route, hash)
    );
    create table if not exists v2_batch_pending (
        route blob not null, hash blob not null, author blob not null, bytes integer not null,
        evidence integer not null, primary key (route, hash)
    ) without rowid;
    create index if not exists v2_batch_pending_author on v2_batch_pending(evidence, author);
    create table if not exists v2_history_payload (
        position integer not null, part integer not null, body blob not null,
        primary key (position, part)
    ) without rowid;
    create index if not exists v2_history_position on v2_history(route, position);
    create index if not exists v2_history_seq on v2_history(route, seq, hash);
    create table if not exists v2_streams (
        position integer primary key autoincrement, route blob not null unique, scope blob not null,
        seq integer not null default 0, hash blob, fork integer
    );
    create index if not exists v2_stream_scope on v2_streams(scope, position);
    create table if not exists v2_blob_manifests (
        hash blob primary key, route blob not null, storage text not null, claim text not null, body blob not null,
        unique (route, storage, claim)
    ) without rowid;
    create table if not exists v2_peer_inventory (
        peer blob not null, scope blob not null, position integer not null, author blob not null,
        primary key (peer, scope, position),
        unique (peer, scope, author)
    ) without rowid;
    create table if not exists v2_peer_cursor (
        peer blob not null, route blob not null, position integer not null, offset integer not null,
        primary key (peer, route)
    ) without rowid;
    create table if not exists v2_outbound_cursor (
        singleton integer primary key check (singleton = 1), position integer not null
    );
    insert or ignore into v2_outbound_cursor values (1, 0);
    create table if not exists v2_stage (
        peer blob not null, hash blob not null, offset integer not null, total integer not null,
        body blob not null, primary key (peer, hash, offset)
    ) without rowid;
    create table if not exists v2_stage_usage (
        peer blob primary key, bytes integer not null
    ) without rowid;
    create table if not exists v2_stage_total (
        singleton integer primary key check (singleton = 1), bytes integer not null
    );
    insert or ignore into v2_stage_total values (1, 0);
    create table if not exists v2_proofs (
        route blob not null, control blob not null, anchor_seq integer not null, anchor_hash blob,
        next_seq integer not null, next_hash blob, primary key (route, control)
    ) without rowid;
    create table if not exists v2_proved (
        route blob not null, control blob not null, seq integer not null, hash blob not null,
        primary key (route, control, seq)
    ) without rowid;
";

fn v2_hash(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<Hash32> {
    let bytes: [u8; 32] = row.get(column)?;
    Ok(Hash32(bytes))
}

fn v2_optional_hash(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<Option<Hash32>> {
    let bytes: Option<[u8; 32]> = row.get(column)?;
    Ok(bytes.map(Hash32))
}

fn v2_head(row: &rusqlite::Row<'_>, first: usize) -> rusqlite::Result<V2Head> {
    Ok(V2Head { sequence: row.get(first)?, hash: v2_optional_hash(row, first + 1)? })
}

fn v2_link(conn: &rusqlite::Connection, route: &[u8], hash: Hash32) -> Result<Option<V2Link>> {
    Ok(conn
        .query_row("select seq, prev from v2_history where route = ? and hash = ?", params![route, hash.0], |r| {
            Ok(V2Link { sequence: r.get(0)?, hash, previous: v2_optional_hash(r, 1)? })
        })
        .optional()?)
}

fn v2_accepted(conn: &rusqlite::Connection, route: &[u8]) -> Result<V2Head> {
    Ok(conn
        .query_row("select seq, hash from v2_streams where route = ?", [route], |r| v2_head(r, 0))
        .optional()?
        .unwrap_or_default())
}

fn v2_proof(conn: &rusqlite::Connection, route: &[u8], control: Hash32) -> Result<Option<V2ProofProgress>> {
    Ok(conn
        .query_row(
            "select anchor_seq, anchor_hash, next_seq, next_hash from v2_proofs where route = ? and control = ?",
            params![route, control.0],
            |r| Ok(V2ProofProgress { anchor: v2_head(r, 0)?, next: v2_head(r, 2)? }),
        )
        .optional()?)
}

// One physical payload part is bounded even when SQLite loads the whole cell for substr().
const V2_STORED_PART: usize = V2_FRAME_BYTES - 128;

fn v2_payload_chunk(
    db: &rusqlite::Connection,
    position: i64,
    hash: Hash32,
    total: usize,
    offset: usize,
    limit: usize,
) -> Result<V2Chunk> {
    ensure!(offset < total, "invalid v2 payload offset");
    let bytes = db.query_row(
        "select substr(body, ?3 + 1, ?4) from v2_history_payload where position = ?1 and part = ?2",
        params![position, offset / V2_STORED_PART, offset % V2_STORED_PART, limit],
        |r| r.get(0),
    )?;
    Ok(V2Chunk { position, hash, offset, total, bytes })
}

/// The log, keys, batches and settings this device keeps for sync.
pub struct SyncDb {
    db: Mutex<rusqlite::Connection>,
    capture_generation: AtomicU64,
    data_version: AtomicU64,
    capture_commit: RwLock<()>,
}

fn capture_setting(key: &str) -> bool {
    matches!(key, "workspace/2" | "source-intent/2" | "onboarding/2")
}

impl SyncDb {
    /// Open or create the database under the SQLCipher raw `key`, with WAL, full synchronisation
    /// and any missing sync tables.
    pub fn open(path: &Path, key: &[u8; 32]) -> Result<SyncDb> {
        let db = rusqlite::Connection::open(path)?;
        let encoded_key = Zeroizing::new(hex::encode(key));
        let key_pragma = Zeroizing::new(format!("pragma key = \"x'{}'\";", encoded_key.as_str()));
        db.execute_batch(&key_pragma).map_err(|_| anyhow!("setting the sync database key failed"))?;
        db.execute_batch(
            "pragma journal_mode = wal;
             pragma synchronous = full;
             create table if not exists kv (k text primary key, v blob not null);
             create table if not exists entries (hash blob primary key, body blob not null);
             create table if not exists key_records (hash blob primary key, body blob not null);
             create table if not exists scope_keys (id blob primary key, scope blob not null, version integer not null, body blob not null);
             create table if not exists batches (
               hash blob primary key, scope blob not null, author blob not null, seq integer not null, body blob not null,
               applied integer not null default 1, unique (scope, author, seq));
             create table if not exists refused (hash blob primary key, why text not null);",
        )
        .context("opening the sync database")?;
        db.execute_batch(V2_STORE_SCHEMA).context("opening native v2 sync history")?;
        let data_version = db.pragma_query_value(None, "data_version", |r| r.get(0))?;
        Ok(SyncDb {
            db: Mutex::new(db),
            capture_generation: AtomicU64::new(0),
            data_version: AtomicU64::new(data_version),
            capture_commit: RwLock::new(()),
        })
    }

    pub(crate) fn capture_generation(&self) -> u64 {
        self.capture_generation.load(Ordering::Acquire)
    }

    /// Preserve recovery's fresh view if another connection changed the file. This connection's
    /// own control writes use the normal capture generation fence.
    pub(crate) fn observe_external_changes(&self) -> Result<()> {
        let db = self.db.lock().unwrap();
        let version = db.pragma_query_value(None, "data_version", |r| r.get(0))?;
        let changed = self.data_version.load(Ordering::Relaxed) != version;
        self.publish_capture_change(changed, || {
            self.data_version.store(version, Ordering::Relaxed);
            Ok(())
        })
    }

    /// Only a durable control change competes with the local capture commit.
    fn publish_capture_change<T>(&self, changed: bool, publish: impl FnOnce() -> Result<T>) -> Result<T> {
        if !changed {
            return publish();
        }
        let _publication = self.capture_commit.write().unwrap();
        let result = publish()?;
        self.capture_generation.fetch_add(1, Ordering::Release);
        Ok(result)
    }

    pub(crate) fn commit_capture(&self, generation: u64, commit: impl FnOnce() -> Result<()>) -> Result<()> {
        let _capture = self.capture_guard(generation)?;
        commit()
    }

    pub(crate) fn capture_guard(&self, generation: u64) -> Result<std::sync::RwLockReadGuard<'_, ()>> {
        let capture = self.capture_commit.try_read().map_err(|_| anyhow!("signed capture policy is changing"))?;
        ensure!(generation == self.capture_generation(), "signed capture policy changed before commit");
        Ok(capture)
    }

    #[cfg(test)]
    pub(crate) fn hold_write_transaction<T>(&self, run: impl FnOnce() -> T) -> T {
        let mut db = self.db.lock().unwrap();
        let _transaction = db.transaction_with_behavior(TransactionBehavior::Immediate).unwrap();
        run()
    }

    /// Read a setting into a buffer wiped when dropped.
    pub fn kv_get(&self, k: &str) -> Result<Option<Zeroizing<Vec<u8>>>> {
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row("select v from kv where k = ?1", [k], |r| r.get::<_, Vec<u8>>(0).map(Zeroizing::new))
            .optional()?)
    }

    pub(crate) fn kv_has(&self, key: &str) -> Result<bool> {
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row("select exists(select 1 from kv where k = ?1)", [key], |row| row.get(0))?)
    }

    /// Write a setting, replacing the value already kept for its name.
    pub fn kv_set(&self, k: &str, v: &[u8]) -> Result<()> {
        if capture_setting(k) {
            return self.kv_set_all(&[(k, v)]);
        }
        self.db
            .lock()
            .unwrap()
            .execute("insert into kv (k, v) values (?1, ?2) on conflict (k) do update set v = ?2", params![k, v])?;
        Ok(())
    }

    /// Write several settings in one transaction: all or none.
    pub fn kv_set_all(&self, pairs: &[(&str, &[u8])]) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        let mut changed = false;
        for &(k, v) in pairs {
            let updated = tx.execute(
                "insert into kv (k, v) values (?1, ?2) on conflict (k) do update set v = ?2 where v != ?2",
                params![k, v],
            )?;
            changed |= updated != 0 && capture_setting(k);
        }
        self.publish_capture_change(changed, || Ok(tx.commit()?))
    }

    /// Forget a setting, if it is kept.
    pub fn kv_delete(&self, k: &str) -> Result<()> {
        let db = self.db.lock().unwrap();
        let changed =
            capture_setting(k) && db.query_row("select exists(select 1 from kv where k = ?1)", [k], |r| r.get(0))?;
        self.publish_capture_change(changed, || {
            db.execute("delete from kv where k = ?1", [k])?;
            Ok(())
        })
    }

    /// Revert a source pin written by the old activation code before its app commit.
    pub(crate) fn discard_uncommitted_source(
        &self,
        mode: &str,
        revoked: &std::collections::BTreeSet<Hash32>,
    ) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let control = V2HistoryRoute::Control.encoded()?;
        for hash in revoked {
            tx.execute("delete from entries where hash = ?1", [hash.0])?;
            tx.execute(
                "delete from v2_history_payload where position in
                 (select position from v2_history where route = ?1 and hash = ?2)",
                params![control, hash.0],
            )?;
            tx.execute("delete from v2_history where route = ?1 and hash = ?2", params![control, hash.0])?;
        }
        tx.execute("delete from kv where k = ?1", [mode])?;
        self.publish_capture_change(true, || Ok(tx.commit()?))
    }

    /// Read the signed membership log entries kept by this device.
    pub fn entries(&self) -> Result<Vec<SignedEntry>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select body from entries")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Pre-v2 rows must be checked and indexed once before they can be sent to peers.
    pub(crate) fn unindexed_v2_controls(&self) -> Result<Vec<SignedEntry>> {
        let route = V2HistoryRoute::Control.encoded()?;
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare_cached(
            "select e.body from entries e where not exists
             (select 1 from v2_history h where h.route = ?1 and h.hash = e.hash)",
        )?;
        let rows = stmt.query_map([route], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Keep an entry by its hash, returning whether it was new.
    pub fn add_entry(&self, entry: &SignedEntry) -> Result<bool> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        let added = tx.execute(
            "insert into entries (hash, body) values (?1, ?2) on conflict do nothing",
            params![entry.hash().0.as_slice(), postcard::to_stdvec(entry)?],
        )? != 0;
        self.publish_capture_change(added, || {
            tx.commit()?;
            Ok(added)
        })
    }

    /// Read the signed key records kept by this device.
    pub fn key_records(&self) -> Result<Vec<SignedKeyRecord>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select body from key_records")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Keep a key record by its hash, returning whether it was new.
    pub fn add_key_record(&self, record: &SignedKeyRecord) -> Result<bool> {
        Ok(self.db.lock().unwrap().execute(
            "insert into key_records (hash, body) values (?1, ?2) on conflict do nothing",
            params![record.hash().0.as_slice(), postcard::to_stdvec(record)?],
        )? != 0)
    }

    /// Read the scope keys this device has opened.
    pub fn scope_keys(&self) -> Result<Vec<(Scope, ScopeKey)>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select scope, body from scope_keys")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, Vec<u8>>(0)?, Zeroizing::new(r.get::<_, Vec<u8>>(1)?))))?;
        rows.map(|row| {
            let (scope, key) = row?;
            Ok((postcard::from_bytes(&scope)?, ScopeKey::decode(&key)?))
        })
        .collect()
    }

    /// Keep a scope key by its id; a key kept already stays as it is.
    pub fn keep_scope_key(&self, scope: Scope, key: &ScopeKey) -> Result<()> {
        let body = key.encode();
        self.db.lock().unwrap().execute(
            "insert into scope_keys (id, scope, version, body) values (?1, ?2, ?3, ?4) on conflict do nothing",
            params![key.id.0.as_slice(), postcard::to_stdvec(&scope)?, key.version, body.as_slice()],
        )?;
        Ok(())
    }

    /// Per scope and author, read the highest batch number with none missing below it and its hash.
    pub fn heads(&self) -> Result<Vec<(Scope, DeviceId, u64, Hash32)>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select scope, author, seq, hash from batches order by scope, author, seq")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?, r.get::<_, i64>(2)?, r.get::<_, Vec<u8>>(3)?))
        })?;
        let mut out: BTreeMap<(Scope, DeviceId), (u64, Hash32)> = BTreeMap::new();
        for row in rows {
            let (scope, author, seq, hash) = row?;
            let key = (postcard::from_bytes(&scope)?, postcard::from_bytes(&author)?);
            let seq = seq as u64;
            let hash = Hash32(hash.try_into().map_err(|_| anyhow!("a bad hash"))?);
            let at = out.get(&key).map_or(0, |(n, _)| *n);
            if seq == at + 1 {
                out.insert(key, (seq, hash));
            }
        }
        Ok(out.into_iter().map(|((scope, author), (seq, hash))| (scope, author, seq, hash)).collect())
    }

    /// Read an author's batches in a scope numbered above `seq`, in order.
    pub fn batches_after(&self, scope: Scope, author: &DeviceId, seq: u64) -> Result<Vec<Batch>> {
        let db = self.db.lock().unwrap();
        let mut stmt =
            db.prepare("select body from batches where scope = ?1 and author = ?2 and seq > ?3 order by seq")?;
        let rows = stmt
            .query_map(params![postcard::to_stdvec(&scope)?, postcard::to_stdvec(author)?, seq as i64], |r| {
                r.get::<_, Vec<u8>>(0)
            })?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Keep a batch at a free number; a clash is an error, never a silent skip. `applied` says
    /// whether the app's store already holds its changes (`mark_applied` once it does).
    pub fn keep_batch(&self, header: &BatchHeader, hash: &Hash32, batch: &Batch, applied: bool) -> Result<()> {
        self.db.lock().unwrap().execute(
            "insert into batches (hash, scope, author, seq, body, applied) values (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                hash.0.as_slice(),
                postcard::to_stdvec(&header.scope)?,
                postcard::to_stdvec(&header.author)?,
                header.seq as i64,
                postcard::to_stdvec(batch)?,
                applied
            ],
        )?;
        Ok(())
    }

    /// Forget every log entry and key record: the device is in no workspace.
    pub fn forget_log(&self) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute_batch("delete from entries; delete from key_records;")?;
        self.publish_capture_change(true, || Ok(tx.commit()?))
    }

    /// Forget a kept batch: one refused after it was kept.
    pub fn forget_batch(&self, hash: &Hash32) -> Result<()> {
        self.db.lock().unwrap().execute("delete from batches where hash = ?1", [hash.0.as_slice()])?;
        Ok(())
    }

    /// Record that the app's store holds a kept batch's changes.
    pub fn mark_applied(&self, hash: &Hash32) -> Result<()> {
        self.db.lock().unwrap().execute("update batches set applied = 1 where hash = ?1", [hash.0.as_slice()])?;
        Ok(())
    }

    /// Read the kept batches whose changes the app's store may not hold yet, in order per author.
    pub fn unapplied(&self) -> Result<Vec<Batch>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select body from batches where applied = 0 order by scope, author, seq")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Read the hash of the batch held at this number, if any.
    pub fn batch_at(&self, scope: Scope, author: &DeviceId, seq: u64) -> Result<Option<Hash32>> {
        let hash: Option<Vec<u8>> = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "select hash from batches where scope = ?1 and author = ?2 and seq = ?3",
                params![postcard::to_stdvec(&scope)?, postcard::to_stdvec(author)?, seq as i64],
                |r| r.get(0),
            )
            .optional()?;
        hash.map(|h| h.try_into().map(Hash32).map_err(|_| anyhow!("a bad hash"))).transpose()
    }

    /// Record that a batch was refused and why; the first reason stays.
    pub fn refuse(&self, hash: &Hash32, why: &str) -> Result<()> {
        self.db.lock().unwrap().execute(
            "insert into refused (hash, why) values (?1, ?2) on conflict do nothing",
            params![hash.0.as_slice(), why],
        )?;
        Ok(())
    }

    /// Read the hashes of refused batches and their first reasons.
    pub fn refused(&self) -> Result<Vec<(Hash32, String)>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select hash, why from refused")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, String>(1)?)))?;
        rows.map(|row| {
            let (hash, why) = row?;
            Ok((Hash32(hash.try_into().map_err(|_| anyhow!("a bad hash"))?), why))
        })
        .collect()
    }
}

impl SyncDb {
    /// Durable heads, including retired prefixes. Hold the profile gate between this read and
    /// walking the corresponding append-only branch links.
    pub(crate) fn backup_stream_heads(&self) -> Result<Vec<(V2Stream, V2Head)>> {
        let db = self.db.lock().unwrap();
        let mut statement =
            db.prepare_cached("select route, seq, hash from v2_streams where seq != 0 order by route")?;
        let mut rows = statement.query([])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            let route: Vec<u8> = row.get(0)?;
            let V2HistoryRoute::Batch(stream) = serde_json::from_slice(&route)? else {
                anyhow::bail!("backup stream has a non-batch route");
            };
            result.push((stream, v2_head(row, 1)?));
        }
        result.sort_unstable_by(|left, right| left.0.cmp(&right.0));
        Ok(result)
    }

    /// Keep signed controls and their transport history together.
    pub(crate) fn keep_v2_controls(&self, entries: &[SignedEntry]) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = Self::put_v2_controls(&tx, entries)?;
        self.publish_capture_change(changed, || Ok(tx.commit()?))
    }

    /// Retain signed payloads unchanged. A competing verified batch is kept as evidence.
    pub fn keep_v2_history(
        &self,
        route: &V2HistoryRoute,
        hash: Hash32,
        body: &[u8],
        link: Option<V2Link>,
    ) -> Result<bool> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let inserted = Self::put_v2_history(&tx, route, hash, body, link)?;
        tx.commit()?;
        Ok(inserted)
    }

    /// Keep the signed evidence and update key availability in one database transaction.
    /// Two distinct wraps suffice to fence the epoch indefinitely, including after restart.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn keep_v2_scoped_key(
        &self,
        slot: &str,
        conflict: &str,
        secret: &str,
        key: &V2BatchKey,
        recipient: DeviceId,
        hash: Hash32,
        bytes: &[u8],
    ) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<Vec<u8>> =
            tx.query_row("select v from kv where k = ?1", [slot], |r| r.get(0)).optional()?;
        let blocked: bool = tx.query_row("select exists(select 1 from kv where k = ?1)", [conflict], |r| r.get(0))?;
        if blocked {
            return Ok(());
        }
        if existing.as_deref() != Some(&key.id().0)
            || !tx.query_row(
                "select exists(select 1 from v2_history where route = ?1)",
                [V2HistoryRoute::Key(key.scope().clone(), recipient).encoded()?],
                |r| r.get::<_, bool>(0),
            )?
        {
            Self::put_v2_history(&tx, &V2HistoryRoute::Key(key.scope().clone(), recipient), hash, bytes, None)?;
        }
        if let Some(previous) = existing.filter(|previous| previous.as_slice() != key.id().0) {
            let mut ids = [previous, key.id().0.to_vec()];
            ids.sort_unstable();
            tx.execute("insert into kv (k, v) values (?1, ?2)", (conflict, ids.concat()))?;
        } else {
            tx.execute(
                "insert or ignore into kv (k, v) values (?1, ?2), (?3, ?4)",
                (slot, key.id().0, secret, key.secret_bytes()),
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Reserve authenticated but unapplied ciphertext independently of transport staging.
    /// Exact cut and fork evidence has its own bounded partition.
    pub(crate) fn keep_v2_pending_batch(
        &self,
        stream: &V2Stream,
        link: V2Link,
        body: &[u8],
        exact_proof: bool,
    ) -> Result<()> {
        let route = V2HistoryRoute::Batch(stream.clone());
        let key = route.encoded()?;
        let author = stream.author.0 .0;
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if v2_link(&tx, &key, link.hash)?.is_some() {
            return Ok(());
        }
        let evidence = exact_proof
            || tx.query_row(
                "select exists(select 1 from v2_history where route = ?1 and seq = ?2)",
                params![key, link.sequence],
                |r| r.get::<_, bool>(0),
            )?;
        let charge = body.len() + V2_PENDING_OVERHEAD;
        let (total, used): (usize, usize) = tx.query_row(
            "select coalesce(sum(bytes), 0), coalesce(sum(case when author = ?2 then bytes end), 0)
             from v2_batch_pending where evidence = ?1",
            params![evidence, author],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let limit = if evidence { V2_PENDING_EVIDENCE_BYTES } else { V2_CORE_PENDING_BYTES };
        ensure!(
            total + charge <= limit && used + charge <= V2_AUTHOR_PENDING_BYTES,
            "unapplied sync batch quota exceeded"
        );
        Self::put_v2_history(&tx, &route, link.hash, body, Some(link))?;
        tx.execute(
            "insert into v2_batch_pending values (?1, ?2, ?3, ?4, ?5)",
            params![key, link.hash.0, author, charge, evidence],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn keep_v2_blob_manifest(&self, manifest: &SignedBlobManifest) -> Result<()> {
        let body = &manifest.body;
        let route = V2HistoryRoute::Blob(body.scope.clone());
        let key = route.encoded()?;
        let hash = manifest.id()?;
        let bytes = serde_json::to_vec(manifest)?;
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = tx
            .query_row(
                "select hash from v2_blob_manifests where route = ?1 and storage = ?2 and claim = ?3",
                params![key, body.storage.id(), body.claim.id()],
                |row| v2_hash(row, 0),
            )
            .optional()?;
        if let Some(existing) = existing {
            ensure!(existing == hash, "attachment claim has competing signed manifests");
            return Ok(());
        }
        tx.execute(
            "insert into v2_blob_manifests values (?1, ?2, ?3, ?4, ?5)",
            params![hash.0, key, body.storage.id(), body.claim.id(), bytes],
        )?;
        Self::put_v2_history(&tx, &route, hash, &bytes, None)?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn v2_blob_manifest(&self, scope: &V2Scope, hash: Hash32) -> Result<Option<SignedBlobManifest>> {
        let route = V2HistoryRoute::Blob(scope.clone()).encoded()?;
        let bytes: Option<Vec<u8>> = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "select body from v2_blob_manifests where hash = ?1 and route = ?2",
                params![hash.0, route],
                |row| row.get(0),
            )
            .optional()?;
        bytes.map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into)).transpose()
    }

    pub(crate) fn v2_blob_for_claim(
        &self,
        scope: &V2Scope,
        storage: &TypedRowId,
        claim: &TypedRowId,
    ) -> Result<Option<SignedBlobManifest>> {
        let route = V2HistoryRoute::Blob(scope.clone()).encoded()?;
        let bytes: Option<Vec<u8>> = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "select body from v2_blob_manifests where route = ?1 and storage = ?2 and claim = ?3",
                params![route, storage.id(), claim.id()],
                |row| row.get(0),
            )
            .optional()?;
        bytes.map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into)).transpose()
    }

    pub fn v2_outbound_cursor(&self) -> Result<u64> {
        let db = self.db.lock().unwrap();
        Ok(db.query_row("select position from v2_outbound_cursor where singleton = 1", [], |r| r.get(0))?)
    }

    /// Publish all batches for a local scan and its exact continuation together. A racing or
    /// retried scan with a stale cursor publishes no competing envelopes.
    pub fn keep_v2_outbound(&self, expected: u64, next: u64, batches: &[V2OutboundBatch<'_>]) -> Result<bool> {
        self.keep_v2_outbound_with_controls(expected, next, batches, &[])
    }

    pub(crate) fn keep_v2_outbound_with_controls(
        &self,
        expected: u64,
        next: u64,
        batches: &[V2OutboundBatch<'_>],
        controls: &[SignedEntry],
    ) -> Result<bool> {
        ensure!(next > expected && next <= i64::MAX as u64, "invalid v2 outbound cursor");
        ensure!(
            batches.len() <= V2_ROUND_ITEMS
                && batches
                    .iter()
                    .try_fold(0usize, |total, batch| total.checked_add(batch.bytes.len()))
                    .is_some_and(|total| total <= V2_PEER_STAGING_BYTES),
            "v2 outbound scan exceeds its item or byte limit"
        );
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let updated = tx.execute(
            "update v2_outbound_cursor set position = ?2 where singleton = 1 and position = ?1",
            params![expected, next],
        )? > 0;
        if !updated {
            return Ok(false);
        }
        let changed = Self::put_v2_controls(&tx, controls)?;
        for batch in batches {
            Self::put_v2_history(
                &tx,
                &V2HistoryRoute::Batch(batch.stream.clone()),
                batch.link.hash,
                batch.bytes,
                Some(batch.link),
            )?;
        }
        if !batches.is_empty() {
            let links = batches.iter().map(|batch| (batch.stream, batch.link)).collect::<Vec<_>>();
            tx.execute("insert into kv (k, v) values (?1, ?2)", (V2_OUTBOUND_INTENT, serde_json::to_vec(&links)?))?;
        }
        self.publish_capture_change(changed, || {
            tx.commit()?;
            Ok(true)
        })
    }

    /// Keep a scoped source seed's exact signed pin and envelope together.
    pub(crate) fn keep_v2_scoped_baseline(
        &self,
        position_key: &str,
        position: i64,
        entries: &[SignedEntry],
        batch: &V2OutboundBatch<'_>,
    ) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = Self::put_v2_controls(&tx, entries)?;
        Self::put_v2_history(
            &tx,
            &V2HistoryRoute::Batch(batch.stream.clone()),
            batch.link.hash,
            batch.bytes,
            Some(batch.link),
        )?;
        tx.execute(
            "insert into kv (k, v) values (?1, ?2) on conflict(k) do update set v = excluded.v",
            (position_key, postcard::to_stdvec(&position)?),
        )?;
        self.publish_capture_change(changed, || Ok(tx.commit()?))
    }

    fn put_v2_controls(tx: &rusqlite::Transaction<'_>, entries: &[SignedEntry]) -> Result<bool> {
        let mut changed = false;
        for signed in entries {
            let bytes = postcard::to_stdvec(signed)?;
            changed |= tx.execute("insert or ignore into entries values (?1, ?2)", (signed.hash().0, &bytes))? != 0;
            Self::put_v2_history(tx, &V2HistoryRoute::Control, signed.hash(), &bytes, None)?;
        }
        Ok(changed)
    }

    fn put_v2_history(
        tx: &rusqlite::Transaction<'_>,
        route: &V2HistoryRoute,
        hash: Hash32,
        body: &[u8],
        link: Option<V2Link>,
    ) -> Result<bool> {
        ensure!(!body.is_empty() && body.len() <= V2_PEER_STAGING_BYTES, "invalid v2 history item size");
        ensure!(matches!(route, V2HistoryRoute::Batch(_)) == link.is_some(), "missing or unexpected batch link");
        let scope =
            if let V2HistoryRoute::Batch(stream) = route { Some(serde_json::to_vec(&stream.scope)?) } else { None };
        let key = route.encoded()?;
        if let Some(link) = link {
            link.validate()?;
            ensure!(link.hash == hash, "history hash disagrees with the batch link");
        }
        let seq = link.map_or(0, |link| link.sequence);
        let prev = link.and_then(|link| link.previous).map(|hash| hash.0);
        let inserted = tx.execute(
            "insert into v2_history (route, hash, seq, prev, bytes) values (?1, ?2, ?3, ?4, ?5)
             on conflict (route, hash) do nothing",
            params![key, hash.0, seq, prev, body.len()],
        )? > 0;
        let position = if inserted {
            tx.last_insert_rowid()
        } else {
            tx.query_row(
                "select position from v2_history
                 where route = ?1 and hash = ?2 and seq = ?3 and prev is ?4 and bytes = ?5",
                params![key, hash.0, seq, prev, body.len()],
                |r| r.get(0),
            )
            .optional()?
            .context("v2 history hash identifies different metadata")?
        };
        if inserted {
            let mut parts = tx.prepare_cached("insert into v2_history_payload values (?1, ?2, ?3)")?;
            for (part, bytes) in body.chunks(V2_STORED_PART).enumerate() {
                parts.execute(params![position, part, bytes])?;
            }
        } else {
            let mut parts =
                tx.prepare_cached("select body = ?3 from v2_history_payload where position = ?1 and part = ?2")?;
            for (part, bytes) in body.chunks(V2_STORED_PART).enumerate() {
                ensure!(
                    parts.query_row(params![position, part, bytes], |r| r.get::<_, bool>(0))?,
                    "v2 history hash identifies different payload bytes"
                );
            }
        }
        if let Some(scope) = scope.filter(|_| inserted) {
            tx.execute(
                "insert into v2_streams (route, scope) values (?1, ?2) on conflict (route) do nothing",
                params![key, scope],
            )?;
            let competing: bool = tx.query_row(
                "select exists (select 1 from v2_history where route = ?1 and seq = ?2 and hash <> ?3)",
                params![key, seq, hash.0],
                |r| r.get(0),
            )?;
            if competing {
                tx.execute(
                    "update v2_streams set fork = min(coalesce(fork, ?2), ?2) where route = ?1",
                    params![key, seq],
                )?;
            }
        }
        Ok(inserted)
    }

    pub fn v2_branch_link(&self, stream: &V2Stream, hash: Hash32) -> Result<Option<V2Link>> {
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        v2_link(&self.db.lock().unwrap(), &key, hash)
    }

    pub fn v2_first_fork(&self, stream: &V2Stream) -> Result<Option<u64>> {
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row("select fork from v2_streams where route = ?", [&key], |r| r.get::<_, Option<u64>>(0))
            .optional()?
            .flatten())
    }

    pub fn v2_unique_link_at(&self, stream: &V2Stream, sequence: u64) -> Result<Option<V2Link>> {
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        let db = self.db.lock().unwrap();
        let mut statement =
            db.prepare_cached("select hash, prev from v2_history where route = ?1 and seq = ?2 order by hash limit 2")?;
        let mut rows = statement.query(params![key, sequence])?;
        let Some(row) = rows.next()? else { return Ok(None) };
        let link = V2Link { sequence, hash: v2_hash(row, 0)?, previous: v2_optional_hash(row, 1)? };
        ensure!(rows.next()?.is_none(), "v2 history has multiple links at this sequence");
        Ok(Some(link))
    }

    pub fn v2_accepted_head(&self, stream: &V2Stream) -> Result<V2Head> {
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        v2_accepted(&self.db.lock().unwrap(), &key)
    }

    /// The caller has committed the app-store receipt. Retrying the same head is harmless.
    /// A rewound or changed branch is published only after repair, via `replace_v2_head`.
    pub fn accept_v2_head(&self, stream: &V2Stream, link: V2Link) -> Result<bool> {
        link.validate()?;
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        let before = V2Head::checked(link.sequence - 1, link.previous)?;
        let after = V2Head::checked(link.sequence, Some(link.hash))?;
        ensure!(v2_link(&self.db.lock().unwrap(), &key, link.hash)? == Some(link), "batch link is not retained");
        self.replace_v2_head_at(&key, before, after, true, None)
    }

    /// Publish the accepted head after the corresponding app-store row repair is durable.
    pub fn replace_v2_head(&self, stream: &V2Stream, before: V2Head, after: V2Head) -> Result<bool> {
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        self.replace_v2_head_at(&key, before, after, false, None)
    }

    /// Publish a received batch's head and clear its recovery intent together.
    /// The corresponding app-store receipt must already be durable.
    pub(crate) fn finish_v2_apply(&self, stream: &V2Stream, before: V2Head, link: V2Link) -> Result<bool> {
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        let after = V2Head::checked(link.sequence, Some(link.hash))?;
        self.replace_v2_head_at(&key, before, after, false, Some((stream, link)))
    }

    fn replace_v2_head_at(
        &self,
        key: &[u8],
        before: V2Head,
        after: V2Head,
        check_fork: bool,
        applied: Option<(&V2Stream, V2Link)>,
    ) -> Result<bool> {
        V2Head::checked(before.sequence, before.hash)?;
        V2Head::checked(after.sequence, after.hash)?;
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = v2_accepted(&tx, key)?;
        if check_fork {
            let fork: Option<u64> = tx.query_row("select fork from v2_streams where route = ?", [key], |r| r.get(0))?;
            ensure!(fork.is_none_or(|fork| after.sequence < fork), "v2 stream has an unresolved fork");
        }
        if current == after || current != before {
            return Ok(false);
        }
        if let Some((stream, link)) = applied {
            let intent: Vec<u8> =
                tx.query_row("delete from kv where k = ?1 returning v", [V2_APPLY_INTENT], |r| r.get(0))?;
            let (pending_stream, pending_link): (V2Stream, V2Link) = serde_json::from_slice(&intent)?;
            ensure!(&pending_stream == stream && pending_link == link, "apply intent differs from accepted link");
        }
        if let Some(hash) = after.hash {
            ensure!(
                v2_link(&tx, key, hash)?.is_some_and(|link| link.sequence == after.sequence),
                "head is not retained"
            );
        }
        tx.execute(
            "update v2_streams set seq = ?2, hash = ?3 where route = ?1",
            params![key, after.sequence, after.hash.map(|hash| hash.0)],
        )?;
        if after.sequence > before.sequence {
            let hash = after.hash.expect("a nonempty head has a hash").0;
            if tx.execute("delete from v2_batch_pending where route = ?1 and hash = ?2", params![key, hash])? > 0 {
                let (position, seq, prev, bytes): (i64, i64, Option<Vec<u8>>, i64) = tx.query_row(
                    "delete from v2_history where route = ?1 and hash = ?2 returning position, seq, prev, bytes",
                    params![key, hash],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
                tx.execute(
                    "insert into v2_history (route, hash, seq, prev, bytes) values (?1, ?2, ?3, ?4, ?5)",
                    params![key, hash, seq, prev, bytes],
                )?;
                let published = tx.last_insert_rowid();
                tx.execute("update v2_history_payload set position = ?2 where position = ?1", (position, published))?;
            }
        }
        tx.commit()?;
        Ok(true)
    }

    /// Fetch an exact signed branch item for a cut proof without walking unrelated history.
    pub fn v2_chunk_by_hash(
        &self,
        route: &V2HistoryRoute,
        hash: Hash32,
        offset: usize,
        limit: usize,
    ) -> Result<Option<V2Chunk>> {
        ensure!((1..=V2_FRAME_BYTES).contains(&limit), "invalid v2 fragment limit");
        let key = route.encoded()?;
        let db = self.db.lock().unwrap();
        let item = db
            .query_row(
                "select position, bytes from v2_history where route = ?1 and hash = ?2",
                params![key, hash.0],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        item.map(|(position, total)| v2_payload_chunk(&db, position, hash, total, offset, limit)).transpose()
    }

    /// Read only the next bounded fragment on an already authorized history route.
    pub fn v2_chunk(&self, route: &V2HistoryRoute, cursor: V2Cursor, limit: usize) -> Result<Option<V2Chunk>> {
        ensure!((1..=V2_FRAME_BYTES).contains(&limit) && cursor.position >= 0, "invalid v2 page request");
        let key = route.encoded()?;
        let db = self.db.lock().unwrap();
        let sql = if cursor.offset == 0 {
            "select position, hash, bytes from v2_history h where route = ?1 and position > ?2
             and not exists(select 1 from v2_batch_pending p where p.route = h.route and p.hash = h.hash)
             order by position limit 1"
        } else {
            "select position, hash, bytes from v2_history where route = ?1 and position = ?2"
        };
        let item = db
            .query_row(sql, params![key, cursor.position], |row| Ok((row.get(0)?, v2_hash(row, 1)?, row.get(2)?)))
            .optional()?;
        ensure!(cursor.offset == 0 || item.is_some(), "invalid partial v2 history cursor");
        item.map(|(position, hash, total)| v2_payload_chunk(&db, position, hash, total, cursor.offset, limit))
            .transpose()
    }

    pub fn v2_has_history(&self, route: &V2HistoryRoute, cursor: V2Cursor) -> Result<bool> {
        if cursor.offset > 0 {
            return Ok(true);
        }
        let key = route.encoded()?;
        Ok(self.db.lock().unwrap().query_row(
            "select exists (select 1 from v2_history h where route = ?1 and position > ?2
                and not exists(select 1 from v2_batch_pending p where p.route = h.route and p.hash = h.hash))",
            params![key, cursor.position],
            |r| r.get(0),
        )?)
    }

    /// Pages accepted stream inventory for one readable scope, using the stream's stable first
    /// insertion position. Callers choose which scopes the peer may enumerate.
    pub fn v2_inventory(&self, scope: &V2Scope, after: i64, limit: usize) -> Result<Vec<V2InventoryItem>> {
        ensure!((1..=V2_ROUND_ITEMS).contains(&limit) && after >= 0, "invalid v2 inventory request");
        scope.validate()?;
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare_cached(
            "select position, route, seq, hash from v2_streams where scope = ?1 and position > ?2
             order by position limit ?3",
        )?;
        let rows = stmt.query_map(params![serde_json::to_vec(scope)?, after, limit], |r| {
            Ok((r.get(0)?, r.get::<_, Vec<u8>>(1)?, v2_head(r, 2)?))
        })?;
        rows.map(|item| {
            let (position, route, head) = item?;
            let V2HistoryRoute::Batch(stream) = serde_json::from_slice(&route)? else {
                return Err(anyhow!("unreadable v2 stream inventory"));
            };
            Ok(V2InventoryItem { position, stream, head })
        })
        .collect()
    }

    pub(crate) fn v2_record_peer_stream(&self, peer: DeviceId, stream: &V2Stream, position: i64) -> Result<()> {
        ensure!(position > 0, "invalid peer inventory position");
        let db = self.db.lock().unwrap();
        let scope = serde_json::to_vec(&stream.scope)?;
        if db.execute(
            "insert or ignore into v2_peer_inventory values (?1, ?2, ?3, ?4)",
            params![peer.0 .0, scope, position, stream.author.0 .0],
        )? == 0
        {
            ensure!(
                db.query_row(
                    "select exists(select 1 from v2_peer_inventory
                 where peer = ?1 and scope = ?2 and position = ?3 and author = ?4)",
                    params![peer.0 .0, scope, position, stream.author.0 .0],
                    |r| r.get::<_, bool>(0),
                )?,
                "peer changed a stream's inventory position"
            );
        }
        Ok(())
    }

    pub(crate) fn v2_peer_inventory_head(&self, peer: DeviceId, scope: &V2Scope) -> Result<i64> {
        Ok(self.db.lock().unwrap().query_row(
            "select coalesce(max(position), 0) from v2_peer_inventory where peer = ?1 and scope = ?2",
            params![peer.0 .0, serde_json::to_vec(scope)?],
            |r| r.get(0),
        )?)
    }

    pub(crate) fn v2_peer_stream_page(
        &self,
        peer: DeviceId,
        scope: &V2Scope,
        after: i64,
        limit: usize,
    ) -> Result<Vec<(i64, V2Stream)>> {
        ensure!((1..=V2_ROUND_ITEMS).contains(&limit), "invalid peer stream page size");
        let db = self.db.lock().unwrap();
        let mut query = db.prepare_cached(
            "select position, author from v2_peer_inventory where peer = ?1 and scope = ?2
             and position > ?3 order by position limit ?4",
        )?;
        let rows = query.query_map(params![peer.0 .0, serde_json::to_vec(scope)?, after, limit], |r| {
            let id: [u8; 32] = r.get(1)?;
            Ok((r.get(0)?, V2Stream { scope: scope.clone(), author: DeviceId(krnl_identity::crypto::SignPub(id)) }))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub(crate) fn v2_stream_page(&self, after: i64, limit: usize) -> Result<Vec<(i64, V2Stream)>> {
        ensure!((1..=V2_ROUND_ITEMS).contains(&limit), "invalid stream page size");
        let db = self.db.lock().unwrap();
        let mut query =
            db.prepare_cached("select position, route from v2_streams where position > ?1 order by position limit ?2")?;
        let rows = query.query_map((after, limit), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?)))?;
        rows.map(|row| {
            let (position, route) = row?;
            let V2HistoryRoute::Batch(stream) = serde_json::from_slice(&route)? else {
                return Err(anyhow!("unreadable v2 stream inventory"));
            };
            Ok((position, stream))
        })
        .collect()
    }

    pub fn v2_peer_cursor(&self, peer: DeviceId, route: &V2HistoryRoute) -> Result<V2Cursor> {
        let key = route.encoded()?;
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row(
                "select position, offset from v2_peer_cursor where peer = ?1 and route = ?2",
                params![peer.0 .0, key],
                |r| Ok(V2Cursor { position: r.get(0)?, offset: r.get(1)? }),
            )
            .optional()?
            .unwrap_or_default())
    }

    /// Acknowledge replay-safe progress only after the receiver durably staged or accepted it.
    /// A stale ACK cannot rewind a sender's progress.
    pub fn ack_v2_cursor(&self, peer: DeviceId, route: &V2HistoryRoute, cursor: V2Cursor) -> Result<bool> {
        ensure!(cursor.position > 0 && cursor.offset <= V2_PEER_STAGING_BYTES, "invalid v2 cursor");
        let key = route.encoded()?;
        let offset = if cursor.offset == 0 { (V2_PEER_STAGING_BYTES + 1) as i64 } else { cursor.offset as i64 };
        Ok(self.db.lock().unwrap().execute(
            "insert into v2_peer_cursor (peer, route, position, offset) values (?1, ?2, ?3, ?4)
             on conflict (peer, route) do update set position = excluded.position, offset = excluded.offset
             where excluded.position > v2_peer_cursor.position
                or (excluded.position = v2_peer_cursor.position
                    and v2_peer_cursor.offset <> 0 and ?5 > v2_peer_cursor.offset)",
            params![peer.0 .0, key, cursor.position, cursor.offset, offset],
        )? > 0)
    }

    /// Stage a transport fragment in SQLCipher. A durable duplicate does not charge quota twice.
    pub fn stage_v2_chunk(&self, peer: DeviceId, chunk: &V2Chunk) -> Result<bool> {
        let end = chunk.offset.checked_add(chunk.bytes.len()).context("v2 fragment offset overflow")?;
        ensure!(
            !chunk.bytes.is_empty()
                && chunk.bytes.len() <= V2_FRAME_BYTES
                && end <= chunk.total
                && chunk.total <= V2_PEER_STAGING_BYTES,
            "invalid v2 fragment size"
        );
        let peer = peer.0 .0;
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let duplicate: Option<bool> = tx
            .query_row(
                "select total = ?4 and body = ?5 from v2_stage where peer = ?1 and hash = ?2 and offset = ?3",
                params![peer, chunk.hash.0, chunk.offset, chunk.total, chunk.bytes],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(equal) = duplicate {
            ensure!(equal, "v2 fragment conflicts with staged bytes");
            return Ok(false);
        }
        let preceding = tx.query_row(
            "select offset + length(body), total from v2_stage where peer = ?1 and hash = ?2 order by offset desc limit 1",
            params![peer, chunk.hash.0], |r| Ok((r.get::<_, usize>(0)?, r.get::<_, usize>(1)?)),
        ).optional()?;
        ensure!(
            preceding.map_or(chunk.offset == 0, |seen| seen == (chunk.offset, chunk.total)),
            "v2 fragment does not continue the staged item"
        );
        let charge = chunk.bytes.len() + V2_STAGE_OVERHEAD;
        let used: usize = tx
            .query_row("select bytes from v2_stage_usage where peer = ?1", [peer], |r| r.get(0))
            .optional()?
            .unwrap_or_default();
        let total: usize = tx.query_row("select bytes from v2_stage_total where singleton = 1", [], |r| r.get(0))?;
        ensure!(
            used + charge <= V2_PEER_STAGING_BYTES && total + charge <= V2_CORE_STAGING_BYTES,
            "v2 staging quota exceeded"
        );
        tx.execute(
            "insert into v2_stage (peer, hash, offset, total, body) values (?1, ?2, ?3, ?4, ?5)",
            params![peer, chunk.hash.0, chunk.offset, chunk.total, chunk.bytes],
        )?;
        tx.execute(
            "insert into v2_stage_usage (peer, bytes) values (?1, ?2)
             on conflict (peer) do update set bytes = bytes + excluded.bytes",
            params![peer, charge],
        )?;
        tx.execute("update v2_stage_total set bytes = bytes + ?1 where singleton = 1", [charge])?;
        tx.commit()?;
        Ok(true)
    }

    pub fn v2_staged_chunk(&self, peer: DeviceId, hash: Hash32, offset: usize) -> Result<Option<V2Chunk>> {
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row(
                "select total, body from v2_stage where peer = ?1 and hash = ?2 and offset = ?3",
                params![peer.0 .0, hash.0, offset],
                |r| Ok(V2Chunk { position: 0, hash, offset, total: r.get(0)?, bytes: r.get(1)? }),
            )
            .optional()?)
    }

    /// Free finished staging only after processing is durable. An idempotent retry frees zero.
    pub fn clear_v2_staged(&self, peer: DeviceId, hash: Hash32) -> Result<()> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let charge: usize = tx.query_row(
            "select coalesce(sum(length(body) + ?3), 0) from v2_stage where peer = ?1 and hash = ?2",
            params![peer.0 .0, hash.0, V2_STAGE_OVERHEAD],
            |r| r.get(0),
        )?;
        tx.execute("delete from v2_stage where peer = ?1 and hash = ?2", params![peer.0 .0, hash.0])?;
        tx.execute("update v2_stage_total set bytes = bytes - ?1 where singleton = 1", [charge])?;
        tx.execute("update v2_stage_usage set bytes = bytes - ?2 where peer = ?1", params![peer.0 .0, charge])?;
        tx.execute("delete from v2_stage_usage where peer = ?1 and bytes = 0", [peer.0 .0])?;
        tx.commit()?;
        Ok(())
    }

    /// Start or resume proof for this exact signed control or removal. Other cuts keep separate
    /// progress so replay that voids or restores a control can safely pick its own proof.
    pub fn begin_v2_proof(&self, stream: &V2Stream, control: Hash32, anchor: V2Head) -> Result<V2ProofProgress> {
        V2Head::checked(anchor.sequence, anchor.hash)?;
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        let db = self.db.lock().unwrap();
        db.execute(
            "insert into v2_proofs values (?1, ?2, ?3, ?4, ?3, ?4)
             on conflict (route, control) do nothing",
            params![key, control.0, anchor.sequence, anchor.hash.map(|hash| hash.0)],
        )?;
        let progress = v2_proof(&db, &key, control)?.context("missing v2 proof after insertion")?;
        ensure!(progress.anchor == anchor, "signed cut changed its anchor");
        Ok(progress)
    }

    /// Atomically retain a verified backward segment and advance its durable continuation.
    pub fn commit_v2_proof_page(
        &self,
        stream: &V2Stream,
        control: Hash32,
        expected: V2Head,
        nodes: &[V2Link],
    ) -> Result<V2ProofProgress> {
        ensure!((1..=V2_ROUND_ITEMS).contains(&nodes.len()), "invalid v2 proof page size");
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut progress = v2_proof(&tx, &key, control)?.context("proof was not started")?;
        if progress.next != expected {
            return Ok(progress);
        }
        for node in nodes {
            node.validate()?;
            ensure!(
                progress.next == V2Head::checked(node.sequence, Some(node.hash))?,
                "proof is off the signed branch"
            );
            ensure!(v2_link(&tx, &key, node.hash)? == Some(*node), "proof node is not retained or verified");
            tx.execute(
                "insert into v2_proved values (?1, ?2, ?3, ?4)",
                params![key, control.0, node.sequence, node.hash.0],
            )?;
            progress.next = V2Head::checked(node.sequence - 1, node.previous)?;
        }
        tx.execute(
            "update v2_proofs set next_seq = ?3, next_hash = ?4 where route = ?1 and control = ?2",
            params![key, control.0, progress.next.sequence, progress.next.hash.map(|hash| hash.0)],
        )?;
        tx.commit()?;
        Ok(progress)
    }

    pub fn v2_cut_verdict(&self, stream: &V2Stream, anchor: V2Head, link: V2Link) -> Result<V2CutVerdict> {
        if link.sequence > anchor.sequence || (link.sequence == anchor.sequence && anchor.hash != Some(link.hash)) {
            return Ok(V2CutVerdict::Outside);
        }
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        let control = anchor.proof_id();
        let db = self.db.lock().unwrap();
        let Some(proof) = v2_proof(&db, &key, control)? else {
            return Ok(V2CutVerdict::Waiting(anchor));
        };
        if proof.next.hash.is_some() {
            return Ok(V2CutVerdict::Waiting(proof.next));
        }
        let hash = db
            .query_row(
                "select hash from v2_proved where route = ?1 and control = ?2 and seq = ?3",
                params![key, control.0, link.sequence],
                |r| v2_hash(r, 0),
            )
            .optional()?;
        Ok(if hash == Some(link.hash) { V2CutVerdict::OnBranch } else { V2CutVerdict::Outside })
    }

    pub fn v2_proved_hash(&self, stream: &V2Stream, control: Hash32, seq: u64) -> Result<Option<Hash32>> {
        let key = V2HistoryRoute::Batch(stream.clone()).encoded()?;
        Ok(self
            .db
            .lock()
            .unwrap()
            .query_row(
                "select hash from v2_proved where route = ?1 and control = ?2 and seq = ?3",
                params![key, control.0, seq],
                |r| v2_hash(r, 0),
            )
            .optional()?)
    }
}

const V2_STAGE_OVERHEAD: usize = 128;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::{wrap_key, Made};
    use krnl_identity::crypto::random32;
    use krnl_identity::log::testkit::{new_device, person, Log};
    use krnl_identity::DeviceKeys;
    use std::path::PathBuf;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> TestDir {
            let path = std::env::temp_dir().join(format!("krnl-sync-store-{}", hex::encode(*random32())));
            std::fs::create_dir(&path).unwrap();
            TestDir(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn batch(
        log: &Log,
        device: &DeviceKeys,
        key: &ScopeKey,
        scope: Scope,
        seq: u64,
        prev: Option<Hash32>,
    ) -> (BatchHeader, Batch) {
        let header = BatchHeader {
            workspace: log.ws,
            scope,
            author: device.id(),
            seq,
            prev,
            key: key.id,
            log_heads: log.state().heads,
            salt: *random32(),
        };
        let batch = Batch::seal(&header, &[], key, device).unwrap();
        (header, batch)
    }

    #[test]
    fn unapplied_batches_have_a_durable_author_quota_and_a_separate_evidence_allowance() {
        let db = SyncDb::open(Path::new(":memory:"), &[3; 32]).unwrap();
        let scope = V2Scope {
            workspace: krnl_core::sync_types::TypedRowId::new(
                krnl_core::Table::Workspaces,
                krnl_core::new_id(krnl_core::Table::Workspaces),
            )
            .unwrap(),
            place: krnl_core::sync_types::Place::Workspace,
            feature: krnl_core::sync_types::Feature::Workspace,
            epoch: 1,
        };
        let stream = V2Stream { scope, author: new_device().id() };
        let route = V2HistoryRoute::Batch(stream.clone());
        let body = vec![7; V2_AUTHOR_PENDING_BYTES / 4];
        for sequence in 1..=5u64 {
            let hash = Hash32::of(&sequence.to_le_bytes());
            let previous = (sequence > 1).then(|| Hash32::of(&(sequence - 1).to_le_bytes()));
            let link = V2Link { sequence, hash, previous };
            if sequence > 3 {
                assert!(db.keep_v2_pending_batch(&stream, link, &body, false).is_err());
                assert!(db.v2_branch_link(&stream, hash).unwrap().is_none());
            } else {
                db.keep_v2_pending_batch(&stream, link, &body, false).unwrap();
                db.keep_v2_pending_batch(&stream, link, &body, false).unwrap();
            }
        }
        let evidence =
            V2Link { sequence: 4, hash: Hash32::of(b"exact proof"), previous: Some(Hash32::of(&3u64.to_le_bytes())) };
        db.keep_v2_pending_batch(&stream, evidence, &body, true).unwrap();
        assert_eq!(db.v2_branch_link(&stream, evidence.hash).unwrap(), Some(evidence));
        assert!(db.v2_chunk(&route, V2Cursor::default(), 1).unwrap().is_none());
        let first = db.v2_unique_link_at(&stream, 1).unwrap().unwrap();
        assert!(db.accept_v2_head(&stream, first).unwrap());
        assert_eq!(db.v2_chunk(&route, V2Cursor::default(), 1).unwrap().unwrap().hash, first.hash);
    }

    /// A fresh database keeps a value in every table and preserves the first refusal reason.
    #[test]
    fn every_table_keeps_what_was_written() {
        let dir = TestDir::new();
        let owner = person("Rohit");
        let log = Log::new(&owner);
        let db = SyncDb::open(&dir.0.join("sync.db"), &owner.device.sync_database_key()).unwrap();
        let state = log.state();
        let key = ScopeKey::create(1);
        let record = wrap_key(&state, Scope::Issues, &key, Made::New, state.sealing_to(), &owner.device).unwrap();
        let (header, batch) = batch(&log, &owner.device, &key, Scope::Issues, 1, None);

        assert!(db.kv_get("setting").unwrap().is_none());
        db.kv_set("setting", b"first").unwrap();
        db.kv_set("setting", b"second").unwrap();
        assert_eq!(db.kv_get("setting").unwrap().unwrap().as_slice(), b"second");
        db.kv_delete("setting").unwrap();
        db.kv_delete("setting").unwrap();
        assert!(db.kv_get("setting").unwrap().is_none());

        assert!(db.add_entry(&log.entries[0]).unwrap());
        assert!(!db.add_entry(&log.entries[0]).unwrap());
        assert_eq!(db.entries().unwrap(), log.entries);
        assert!(db.add_key_record(&record).unwrap());
        assert!(!db.add_key_record(&record).unwrap());
        assert_eq!(db.key_records().unwrap(), vec![record]);

        db.keep_scope_key(Scope::Issues, &key).unwrap();
        let stored = db.scope_keys().unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!((stored[0].0, stored[0].1.id, stored[0].1.version), (Scope::Issues, key.id, key.version));

        assert!(db.heads().unwrap().is_empty());
        assert!(db.batch_at(Scope::Issues, &owner.device.id(), 1).unwrap().is_none());
        db.keep_batch(&header, &batch.hash(), &batch, true).unwrap();
        assert_eq!(db.batch_at(Scope::Issues, &owner.device.id(), 1).unwrap(), Some(batch.hash()));
        assert_eq!(db.batches_after(Scope::Issues, &owner.device.id(), 0).unwrap(), vec![batch.clone()]);
        assert!(db.batches_after(Scope::Issues, &owner.device.id(), 1).unwrap().is_empty());
        assert_eq!(db.heads().unwrap(), vec![(Scope::Issues, owner.device.id(), 1, batch.hash())]);

        db.refuse(&batch.hash(), "first reason").unwrap();
        db.refuse(&batch.hash(), "later reason").unwrap();
        assert_eq!(db.refused().unwrap(), vec![(batch.hash(), "first reason".into())]);
    }

    /// Batches arriving out of order leave the head at two when batch three is missing.
    #[test]
    fn a_head_stops_at_the_first_missing_batch() {
        let dir = TestDir::new();
        let owner = person("Rohit");
        let log = Log::new(&owner);
        let db = SyncDb::open(&dir.0.join("sync.db"), &owner.device.sync_database_key()).unwrap();
        let key = ScopeKey::create(1);
        let (first_header, first) = batch(&log, &owner.device, &key, Scope::Issues, 1, None);
        let (second_header, second) = batch(&log, &owner.device, &key, Scope::Issues, 2, Some(first.hash()));
        let (fourth_header, fourth) =
            batch(&log, &owner.device, &key, Scope::Issues, 4, Some(Hash32::of(b"missing third batch")));
        db.keep_batch(&fourth_header, &fourth.hash(), &fourth, true).unwrap();
        assert!(db.heads().unwrap().is_empty());
        db.keep_batch(&second_header, &second.hash(), &second, true).unwrap();
        db.keep_batch(&first_header, &first.hash(), &first, true).unwrap();
        assert_eq!(db.heads().unwrap(), vec![(Scope::Issues, owner.device.id(), 2, second.hash())]);
        assert_eq!(db.batches_after(Scope::Issues, &owner.device.id(), 1).unwrap(), vec![second, fourth]);
    }

    /// Keeping the same batch twice, or a different batch at its number, reports an error.
    #[test]
    fn a_batch_number_cannot_be_kept_twice() {
        let dir = TestDir::new();
        let owner = person("Rohit");
        let log = Log::new(&owner);
        let db = SyncDb::open(&dir.0.join("sync.db"), &owner.device.sync_database_key()).unwrap();
        let key = ScopeKey::create(1);
        let (header, first) = batch(&log, &owner.device, &key, Scope::Issues, 1, None);
        let (other_header, other) = batch(&log, &owner.device, &key, Scope::Issues, 1, None);
        db.keep_batch(&header, &first.hash(), &first, true).unwrap();
        assert!(db.keep_batch(&header, &first.hash(), &first, true).is_err());
        assert!(db.keep_batch(&other_header, &other.hash(), &other, true).is_err());
        assert_eq!(db.batch_at(Scope::Issues, &owner.device.id(), 1).unwrap(), Some(first.hash()));
    }

    /// A settings transaction writes every pair and rolls back earlier pairs if a later one fails.
    #[test]
    fn several_settings_are_written_together_or_not_at_all() {
        let dir = TestDir::new();
        let device = new_device();
        let db = SyncDb::open(&dir.0.join("sync.db"), &device.sync_database_key()).unwrap();
        db.kv_set("first", b"old").unwrap();
        db.kv_set_all(&[("first", b"new"), ("second", b"also new")]).unwrap();
        assert_eq!(db.kv_get("first").unwrap().unwrap().as_slice(), b"new");
        assert_eq!(db.kv_get("second").unwrap().unwrap().as_slice(), b"also new");
        db.db
            .lock()
            .unwrap()
            .execute_batch(
                "create trigger refuse_setting before insert on kv when new.k = 'blocked'
                 begin select raise(abort, 'a setting was refused'); end;",
            )
            .unwrap();
        assert!(db.kv_set_all(&[("first", b"changed"), ("third", b"new"), ("blocked", b"refused")]).is_err());
        assert_eq!(db.kv_get("first").unwrap().unwrap().as_slice(), b"new");
        assert!(db.kv_get("third").unwrap().is_none());
        assert!(db.kv_get("blocked").unwrap().is_none());
    }

    /// Reopening preserves settings with the same database key and refuses another key.
    #[test]
    fn a_database_reopens_only_under_its_own_key() {
        let dir = TestDir::new();
        let device = new_device();
        let key = device.sync_database_key();
        let path = dir.0.join("sync.db");
        let db = SyncDb::open(&path, &key).unwrap();
        db.kv_set("setting", b"kept").unwrap();
        drop(db);
        let db = SyncDb::open(&path, &key).unwrap();
        assert_eq!(db.kv_get("setting").unwrap().unwrap().as_slice(), b"kept");
        let mode: String = db.db.lock().unwrap().query_row("pragma journal_mode", [], |r| r.get(0)).unwrap();
        let synchronous: i64 = db.db.lock().unwrap().query_row("pragma synchronous", [], |r| r.get(0)).unwrap();
        assert_eq!(mode, "wal");
        assert_eq!(synchronous, 2);
        drop(db);
        assert!(SyncDb::open(&path, &new_device().sync_database_key()).is_err());
    }

    /// A scope key reads back with its id and version, and a later keep cannot change its scope.
    #[test]
    fn a_scope_key_keeps_its_id_version_and_first_scope() {
        let dir = TestDir::new();
        let device = new_device();
        let db = SyncDb::open(&dir.0.join("sync.db"), &device.sync_database_key()).unwrap();
        let key = ScopeKey::create(7);
        db.keep_scope_key(Scope::Issues, &key).unwrap();
        db.keep_scope_key(Scope::Docs, &key).unwrap();
        let stored = db.scope_keys().unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].0, Scope::Issues);
        assert_eq!(stored[0].1.id, key.id);
        assert_eq!(stored[0].1.version, key.version);
    }

    /// A batch kept before the app's store takes it stays listed until it is marked applied.
    #[test]
    fn a_batch_kept_unapplied_is_listed_until_marked() {
        let dir = TestDir::new();
        let owner = person("Rohit");
        let log = Log::new(&owner);
        let db = SyncDb::open(&dir.0.join("sync.db"), &owner.device.sync_database_key()).unwrap();
        let (header, batch) = batch(&log, &owner.device, &ScopeKey::create(1), Scope::Issues, 1, None);
        db.keep_batch(&header, &batch.hash(), &batch, false).unwrap();
        assert_eq!(db.unapplied().unwrap().iter().map(Batch::hash).collect::<Vec<_>>(), vec![batch.hash()]);
        db.mark_applied(&batch.hash()).unwrap();
        assert!(db.unapplied().unwrap().is_empty());
        assert_eq!(db.batch_at(header.scope, &header.author, 1).unwrap(), Some(batch.hash()));
    }

    mod v2_tests {
        use super::*;
        use krnl_core::sync_types::{Feature, Place, TypedRowId};
        use krnl_core::{new_id, Table};
        use krnl_identity::SignPub;

        fn peer(id: u8) -> DeviceId {
            DeviceId(SignPub([id; 32]))
        }

        fn stream() -> V2Stream {
            V2Stream {
                scope: V2Scope {
                    workspace: TypedRowId::new(Table::Workspaces, new_id(Table::Workspaces)).unwrap(),
                    place: Place::Workspace,
                    feature: Feature::Issues,
                    epoch: 1,
                },
                author: peer(1),
            }
        }

        #[test]
        fn received_head_and_pending_apply_intent_commit_together() {
            let dir = TestDir::new();
            let path = dir.0.join("v2-apply.db");
            let key = [9; 32];
            let db = SyncDb::open(&path, &key).unwrap();
            let stream = stream();
            let body = b"received batch";
            let link = V2Link { sequence: 1, hash: Hash32::of(body), previous: None };
            db.keep_v2_pending_batch(&stream, link, body, false).unwrap();
            let intent = serde_json::to_vec(&(&stream, link)).unwrap();
            db.kv_set(V2_APPLY_INTENT, &intent).unwrap();
            db.db
                .lock()
                .unwrap()
                .execute_batch(
                    "create trigger reject_intent_cleanup before delete on kv when old.k = 'apply-intent/2'
                     begin select raise(abort, 'interrupted cleanup'); end;",
                )
                .unwrap();

            assert!(db.finish_v2_apply(&stream, V2Head::default(), link).is_err());
            assert_eq!(db.v2_accepted_head(&stream).unwrap(), V2Head::default());
            assert_eq!(db.kv_get(V2_APPLY_INTENT).unwrap().unwrap().as_slice(), intent.as_slice());

            db.db.lock().unwrap().execute_batch("drop trigger reject_intent_cleanup").unwrap();
            assert!(db.finish_v2_apply(&stream, V2Head::default(), link).unwrap());
            drop(db);
            let db = SyncDb::open(&path, &key).unwrap();
            assert_eq!(db.v2_accepted_head(&stream).unwrap(), V2Head::checked(1, Some(link.hash)).unwrap());
            assert!(db.kv_get(V2_APPLY_INTENT).unwrap().is_none());
        }

        #[test]
        fn staged_fragments_are_durable_and_cannot_be_replaced_after_restart() {
            let dir = TestDir::new();
            let path = dir.0.join("v2-stage.db");
            let key = [9; 32];
            let db = SyncDb::open(&path, &key).unwrap();
            let first = V2Chunk { position: 3, hash: Hash32([5; 32]), offset: 0, total: 5, bytes: vec![1, 2] };
            assert!(db.stage_v2_chunk(peer(1), &first).unwrap());
            assert!(!db.stage_v2_chunk(peer(1), &first).unwrap());
            let route = V2HistoryRoute::Control;
            assert!(db.ack_v2_cursor(peer(1), &route, first.continuation()).unwrap());
            drop(db);
            let db = SyncDb::open(&path, &key).unwrap();
            assert_eq!(db.v2_peer_cursor(peer(1), &route).unwrap(), V2Cursor { position: 3, offset: 2 });
            let earlier = V2Cursor { position: 2, offset: 0 };
            assert!(!db.ack_v2_cursor(peer(1), &route, earlier).unwrap());
            assert_eq!(db.v2_staged_chunk(peer(1), first.hash, 0).unwrap().unwrap().bytes, [1, 2]);
            let mut conflict = first.clone();
            conflict.bytes[1] = 9;
            assert!(db.stage_v2_chunk(peer(1), &conflict).is_err());
            let second = V2Chunk { offset: 2, bytes: vec![3, 4, 5], ..first };
            assert!(db.stage_v2_chunk(peer(1), &second).unwrap());
            assert!(db.ack_v2_cursor(peer(1), &route, second.continuation()).unwrap());
            assert!(!db.ack_v2_cursor(peer(1), &route, V2Cursor { position: 3, offset: 2 }).unwrap());
            db.clear_v2_staged(peer(1), second.hash).unwrap();
            db.clear_v2_staged(peer(1), second.hash).unwrap();
            assert!(db.v2_staged_chunk(peer(1), second.hash, 0).unwrap().is_none());
            assert_eq!(
                db.db
                    .lock()
                    .unwrap()
                    .query_row("select bytes from v2_stage_total", [], |r| r.get::<_, usize>(0))
                    .unwrap(),
                0
            );
        }

        #[test]
        fn staging_checks_peer_core_frame_and_gap_limits_before_persisting() {
            let db = SyncDb::open(Path::new(":memory:"), &[1; 32]).unwrap();
            let mut fragment = V2Chunk { position: 1, hash: Hash32([1; 32]), offset: 0, total: 4, bytes: vec![2; 4] };
            // Seed the committed quota accounting at its boundary so no large fixture is needed.
            {
                let conn = db.db.lock().unwrap();
                conn.execute(
                    "insert into v2_stage_usage values (?1, ?2)",
                    params![peer(1).0 .0, V2_PEER_STAGING_BYTES - V2_STAGE_OVERHEAD - 3],
                )
                .unwrap();
                conn.execute("update v2_stage_total set bytes = ?1", [V2_CORE_STAGING_BYTES - V2_STAGE_OVERHEAD - 3])
                    .unwrap();
            }
            assert!(db.stage_v2_chunk(peer(1), &fragment).is_err());
            assert!(db.stage_v2_chunk(peer(2), &fragment).is_err());
            assert!(db.v2_staged_chunk(peer(2), fragment.hash, 0).unwrap().is_none());
            fragment.offset = 1;
            fragment.total = 5;
            assert!(db.stage_v2_chunk(peer(3), &fragment).is_err());
            fragment.offset = 0;
            fragment.bytes = vec![0; V2_FRAME_BYTES + 1];
            fragment.total = fragment.bytes.len();
            assert!(db.stage_v2_chunk(peer(3), &fragment).is_err());
        }

        #[test]
        fn outbound_cursor_and_every_sealed_item_commit_or_rollback_together() {
            let db = SyncDb::open(Path::new(":memory:"), &[1; 32]).unwrap();
            let stream = stream();
            let a = V2Link { sequence: 1, hash: Hash32([1; 32]), previous: None };
            let b = V2Link { sequence: 2, hash: Hash32([2; 32]), previous: Some(a.hash) };
            let mut batches = [
                V2OutboundBatch { stream: &stream, link: a, bytes: &[1] },
                V2OutboundBatch { stream: &stream, link: b, bytes: &[] },
            ];
            assert!(db.keep_v2_outbound(0, 4, &batches).is_err());
            assert_eq!(db.v2_outbound_cursor().unwrap(), 0);
            assert!(db.v2_branch_link(&stream, a.hash).unwrap().is_none());

            batches[1].bytes = &[2];
            assert!(db.keep_v2_outbound(0, 4, &batches).unwrap());
            assert_eq!(db.v2_outbound_cursor().unwrap(), 4);
            assert_eq!(db.v2_branch_link(&stream, a.hash).unwrap(), Some(a));
            assert_eq!(db.v2_branch_link(&stream, b.hash).unwrap(), Some(b));
            assert!(!db.keep_v2_outbound(0, 4, &batches).unwrap());
        }

        #[test]
        fn accepted_head_requires_the_exact_durable_link_and_detects_forks() {
            let db = SyncDb::open(Path::new(":memory:"), &[1; 32]).unwrap();
            let stream = stream();
            let route = V2HistoryRoute::Batch(stream.clone());
            let a = V2Link { sequence: 1, hash: Hash32([1; 32]), previous: None };
            let b = V2Link { sequence: 2, hash: Hash32([2; 32]), previous: Some(a.hash) };
            let c = V2Link { sequence: 2, hash: Hash32([3; 32]), previous: Some(a.hash) };
            db.keep_v2_history(&route, a.hash, &[1], Some(a)).unwrap();
            assert!(db.accept_v2_head(&stream, a).unwrap());
            assert!(!db.accept_v2_head(&stream, a).unwrap());
            db.keep_v2_history(&route, b.hash, &[2], Some(b)).unwrap();
            assert!(db.accept_v2_head(&stream, V2Link { hash: b.hash, previous: Some(Hash32([4; 32])), ..b }).is_err());
            assert!(db.accept_v2_head(&stream, b).unwrap());
            db.keep_v2_history(&route, c.hash, &[3], Some(c)).unwrap();
            assert_eq!(db.v2_first_fork(&stream).unwrap(), Some(2));
            assert!(db.accept_v2_head(&stream, c).is_err());
            assert_eq!(db.v2_accepted_head(&stream).unwrap(), V2Head { sequence: 2, hash: Some(b.hash) });
            assert!(db.keep_v2_history(&route, c.hash, &[8], Some(c)).is_err());
        }
    }
}
