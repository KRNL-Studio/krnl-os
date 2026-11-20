//! This device's sync database, encrypted with SQLCipher under the device's own sync database
//! key (`krnl_identity::DeviceKeys::sync_database_key`). It holds the membership log entries, key
//! records, scope keys this device opened, sealed batches it holds and passes on, batches it
//! refused, and a few settings. Storage only: what may be kept, and whether it counts, is the
//! profile's to judge. Until krnl-store has named migrations per module, sync keeps its tables in
//! this file of its own.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use anyhow::{anyhow, Context, Result};
use krnl_identity::{DeviceId, Hash32, SignedEntry};
use krnl_store::rusqlite::{self, params, OptionalExtension};
use zeroize::Zeroizing;

use crate::keys::{ScopeKey, SignedKeyRecord};
use crate::scope::Scope;
use crate::seal::{Batch, BatchHeader};

/// The log, keys, batches and settings this device keeps for sync.
pub struct SyncDb {
    db: Mutex<rusqlite::Connection>,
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
        Ok(SyncDb { db: Mutex::new(db) })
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

    /// Write a setting, replacing the value already kept for its name.
    pub fn kv_set(&self, k: &str, v: &[u8]) -> Result<()> {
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
        for &(k, v) in pairs {
            tx.execute("insert into kv (k, v) values (?1, ?2) on conflict (k) do update set v = ?2", params![k, v])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Forget a setting, if it is kept.
    pub fn kv_delete(&self, k: &str) -> Result<()> {
        self.db.lock().unwrap().execute("delete from kv where k = ?1", [k])?;
        Ok(())
    }

    /// Read the signed membership log entries kept by this device.
    pub fn entries(&self) -> Result<Vec<SignedEntry>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select body from entries")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Keep an entry by its hash, returning whether it was new.
    pub fn add_entry(&self, entry: &SignedEntry) -> Result<bool> {
        Ok(self.db.lock().unwrap().execute(
            "insert into entries (hash, body) values (?1, ?2) on conflict do nothing",
            params![entry.hash().0.as_slice(), postcard::to_stdvec(entry)?],
        )? != 0)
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
        self.db.lock().unwrap().execute_batch("delete from entries; delete from key_records;")?;
        Ok(())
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
}
